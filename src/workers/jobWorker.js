const { Worker } = require('bullmq');
const { redisConnection } = require('./jobQueue');
const prisma = require('../utils/prismaClient');
const { Sandbox } = require('@e2b/code-interpreter');
const {
  runAgent,
  runIssueFinderAgent,
  parseTestCounts,
  runSandboxCommand,
  REPO_DIR,
} = require('./aiAgent');
const {
  createPullRequest,
  createIssueComment,
  createIssue,
} = require('../services/githubService');
const { watchAndFixPullRequestCI } = require('./ciMonitor');
const { solve: solveWithEngine } = require('./solverEngine');
const {
  syncFromLatestUpstream,
  discoverVerificationCommands,
  extractFailureSignatures,
  createRealVerifier,
  stageFixFilesOnly,
} = require('./verifier');
const {
  shellQuote,
  validateGitRef,
  redactSecrets,
  gitCommitWithFile,
  stripRemoteToken,
  runAuthenticatedGit,
} = require('../utils/shellSafety');

const LOG_TTL_SECONDS = 60 * 60 * 24; // 24 hours

const slugify = (text = '') =>
  String(text)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 32);

const appendJobLog = async (jobId, message, level = 'info') => {
  try {
    const entry = JSON.stringify({
      timestamp: new Date().toISOString(),
      level,
      message,
    });
    const key = `job:${jobId}:logs`;
    await redisConnection.rpush(key, entry);
    await redisConnection.expire(key, LOG_TTL_SECONDS);
  } catch (err) {
    console.error(`[JobWorker] Failed to write Redis log for ${jobId}:`, err.message);
  }
};

const detectProjectCommands = async (sandbox) => {
  const check = await runSandboxCommand(
    sandbox,
    `cd ${REPO_DIR} && ls -1 package.json pnpm-lock.yaml pnpm-workspace.yaml yarn.lock bun.lockb bun.lock turbo.json requirements.txt pyproject.toml go.mod 2>/dev/null || true`
  );
  const files = (check.stdout || '').split('\n').map((f) => f.trim()).filter(Boolean);

  if (files.includes('package.json')) {
    const pkgCheck = await runSandboxCommand(
      sandbox,
      `node -e "const p=require('${REPO_DIR}/package.json'); console.log(JSON.stringify({testScript: (p.scripts && p.scripts.test) || '', hasTest: !!(p.scripts && p.scripts.test && !p.scripts.test.includes('no test specified')), hasBuild: !!(p.scripts && p.scripts.build), hasWorkspaces: !!p.workspaces, packageManager: p.packageManager || ''}))"`
    );
    let info = { testScript: '', hasTest: false, hasBuild: false, hasWorkspaces: false, packageManager: '' };
    try {
      info = JSON.parse((pkgCheck.stdout || '').trim());
    } catch { }

    const isPnpm =
      files.includes('pnpm-lock.yaml') ||
      files.includes('pnpm-workspace.yaml') ||
      info.packageManager.startsWith('pnpm');
    const isYarn = !isPnpm && (files.includes('yarn.lock') || info.packageManager.startsWith('yarn'));
    const isMonorepo = Boolean(
      files.includes('turbo.json') || files.includes('pnpm-workspace.yaml') || info.hasWorkspaces
    );
    const usesTurbo = /\bturbo\b/.test(info.testScript || '');

    const packageManager = isPnpm ? 'pnpm' : isYarn ? 'yarn' : 'npm';
    const installCmd = isPnpm
      ? '(command -v pnpm >/dev/null 2>&1 || corepack enable 2>/dev/null || npm i -g pnpm) && pnpm install --no-frozen-lockfile --ignore-scripts'
      : isYarn
        ? '(command -v yarn >/dev/null 2>&1 || corepack enable 2>/dev/null || npm i -g yarn) && yarn install --ignore-scripts'
        : 'npm install';

    if (info.hasTest) {
      const testCmd = isPnpm ? 'CI=true pnpm test' : isYarn ? 'CI=true yarn test' : 'CI=true npm test';
      return {
        language: 'Node.js',
        packageManager,
        installCmd,
        testCmd,
        hasTests: true,
        isMonorepo,
        usesTurbo,
      };
    }
    if (info.hasBuild) {
      const testCmd = isPnpm ? 'pnpm run build' : isYarn ? 'yarn build' : 'npm run build';
      return {
        language: 'Node.js',
        packageManager,
        installCmd,
        testCmd,
        hasTests: false,
        isMonorepo,
        usesTurbo,
      };
    }
    return {
      language: 'Node.js',
      packageManager,
      installCmd,
      testCmd: 'find . -maxdepth 3 -name "*.js" -not -path "./node_modules/*" -exec node --check {} +',
      hasTests: false,
      isMonorepo,
      usesTurbo: false,
    };
  }
  if (files.includes('requirements.txt') || files.includes('pyproject.toml')) {
    const installCmd = files.includes('requirements.txt') ? 'pip install -r requirements.txt' : 'pip install -e .';
    return { language: 'Python', packageManager: 'pip', installCmd, testCmd: 'pytest', hasTests: true, isMonorepo: false, usesTurbo: false };
  }
  if (files.includes('go.mod')) {
    return { language: 'Go', packageManager: 'go', installCmd: 'go mod download', testCmd: 'go test ./...', hasTests: true, isMonorepo: false, usesTurbo: false };
  }
  return { language: 'Node.js', packageManager: 'npm', installCmd: 'npm install', testCmd: 'npm test', hasTests: true, isMonorepo: false, usesTurbo: false };
};

/**
 * Verification now lives in ./verifier.js (createRealVerifier, syncFromLatestUpstream,
 * discoverVerificationCommands, extractFailureSignatures, stageFixFilesOnly).
 */

const jobWorker = new Worker(
  'JobQueue',
  async (job) => {
    const { jobId, repositoryId, branch } = job.data;

    console.log(`[JobWorker] Picked up job ${jobId} for repo ${repositoryId} on branch ${branch}`);
    await appendJobLog(jobId, `Picked up job for branch "${branch}".`);

    try {
      const dbJob = await prisma.job.findUnique({
        where: { id: jobId },
      });

      if (!dbJob) {
        throw new Error(`Job ${jobId} not found in database.`);
      }

      const jobType = dbJob.jobType || 'CI_FIX';
      const isOssSolve = jobType === 'OSS_SOLVE_ISSUE';
      const isOssFind = jobType === 'OSS_FIND_ISSUE';

      await prisma.job.update({
        where: { id: jobId },
        data: { status: 'CLONING', startedAt: new Date() },
      });

      const repo = await prisma.repository.findUnique({
        where: { id: repositoryId },
        include: {
          user: { select: { githubAccessToken: true, username: true } },
        },
      });

      if (!repo) {
        throw new Error(`Repository ${repositoryId} not found.`);
      }

      const token = repo.user?.githubAccessToken;
      const safeBranch = validateGitRef(branch);
      const encodedFullName = repo.fullName.split('/').map(encodeURIComponent).join('/');
      const cleanCloneUrl = `https://github.com/${encodedFullName}.git`;

      await appendJobLog(
        jobId,
        `Initializing E2B Cloud Sandbox (15m lifetime) for ${repo.fullName}${dbJob.upstreamFullName ? ` (upstream: ${dbJob.upstreamFullName})` : ''}...`
      );
      const SANDBOX_TIMEOUT_MS = 15 * 60 * 1000;
      let sandbox = await Sandbox.create({ timeoutMs: SANDBOX_TIMEOUT_MS });
      // Keep-alive heartbeat: extend active sandbox lifetime every 2 minutes so long jobs never expire mid-run
      const sandboxHeartbeat = setInterval(() => {
        sandbox.setTimeout(SANDBOX_TIMEOUT_MS).catch(() => {});
      }, 2 * 60 * 1000);
      if (typeof sandboxHeartbeat.unref === 'function') sandboxHeartbeat.unref();

      const gitAuthor = String(repo.user?.username || 'AutoOps AI').replace(/[\r\n]/g, '');
      const gitEmail = `${gitAuthor.replace(/[^a-zA-Z0-9._-]/g, '') || 'autoops'}@users.noreply.github.com`;
      const recreateSandboxForBranch = async (targetBranch) => {
        const safeTargetBranch = validateGitRef(targetBranch);
        try {
          await sandbox.kill();
        } catch {}
        const fresh = await Sandbox.create({ timeoutMs: SANDBOX_TIMEOUT_MS });
        sandbox = fresh;
        const reClone = await runAuthenticatedGit(fresh, {
          args: ['clone', '--depth', '1', '--branch', safeTargetBranch, '--single-branch', cleanCloneUrl, REPO_DIR],
          token,
          runCmd: runSandboxCommand,
        });
        if (reClone.exitCode !== 0) {
          throw new Error(`Could not re-clone branch ${safeTargetBranch} into fresh sandbox.`);
        }
        await stripRemoteToken(fresh, REPO_DIR, cleanCloneUrl, runSandboxCommand);
        await runSandboxCommand(
          fresh,
          `cd ${shellQuote(REPO_DIR)} && git config user.name ${shellQuote(gitAuthor)} && git config user.email ${shellQuote(gitEmail)}`
        );
        return fresh;
      };

      try {
        await appendJobLog(jobId, `Cloning ${repo.fullName} (branch: ${safeBranch}, shallow)...`);
        const cloneRes = await runAuthenticatedGit(sandbox, {
          args: ['clone', '--depth', '1', '--branch', safeBranch, '--single-branch', cleanCloneUrl, REPO_DIR],
          token,
          runCmd: runSandboxCommand,
        });
        if (cloneRes.exitCode !== 0) {
          const safeErr = redactSecrets(cloneRes.stderr || cloneRes.stdout || 'Unknown git clone error', [token]);
          throw new Error(`Git clone failed: ${safeErr}`);
        }
        // Always ensure origin URL inside sandbox has NO embedded credentials
        await stripRemoteToken(sandbox, REPO_DIR, cleanCloneUrl, runSandboxCommand);

        // Item 17: Start from the latest upstream default branch, not a stale fork branch
        const syncInfo = await syncFromLatestUpstream(sandbox, {
          repoFullName: repo.fullName,
          upstreamFullName: dbJob.upstreamFullName,
          upstreamDefaultBranch: dbJob.upstreamDefaultBranch,
          branch: safeBranch,
          token,
          runCmd: runSandboxCommand,
          log: (msg, level) => appendJobLog(jobId, msg, level),
        });
        const baseSha = syncInfo.baseSha;

        await prisma.job.update({
          where: { id: jobId },
          data: { status: 'ANALYZING' },
        });
        const projectInfo = await detectProjectCommands(sandbox);
        const discoveredCommands = await discoverVerificationCommands(sandbox, runSandboxCommand);
        const {
          language,
          packageManager = 'npm',
          installCmd,
          testCmd,
          hasTests = true,
          isMonorepo = false,
          usesTurbo = false,
        } = projectInfo;

        let skipRootBaseline = false;

        if ((isOssFind || isOssSolve) && isMonorepo) {
          skipRootBaseline = true;
          await appendJobLog(
            jobId,
            `Detected ${language} ${packageManager} monorepo — will install and verify ONLY affected package(s) (discovered config sources: ${discoveredCommands.sources.join(', ') || 'defaults'}).`
          );
        } else {
          await appendJobLog(
            jobId,
            `Detected ${language} project (${packageManager}${isMonorepo ? ', monorepo' : ''})${hasTests ? '' : ' — running build/syntax check'}. Installing dependencies...`
          );

          const installRes = await runSandboxCommand(sandbox, `cd ${REPO_DIR} && ${installCmd}`);
          if (installRes.exitCode !== 0) {
            await appendJobLog(
              jobId,
              `Dependency install warning: ${(installRes.stderr || installRes.stdout || '').slice(0, 300)}`,
              'warning'
            );
          }

          if (usesTurbo) {
            const turboCheck = await runSandboxCommand(
              sandbox,
              `cd ${REPO_DIR} && (test -x ./node_modules/.bin/turbo || command -v turbo >/dev/null 2>&1)`
            );
            if (turboCheck.exitCode !== 0) {
              skipRootBaseline = true;
              await appendJobLog(
                jobId,
                'Turborepo CLI (`turbo`) unavailable — switching to affected-package verification.',
                'warning'
              );
            }
          }

          if (isMonorepo && isOssSolve) {
            skipRootBaseline = true;
          }
        }

        await prisma.job.update({
          where: { id: jobId },
          data: { status: 'TESTING' },
        });

        let durationMs = 0;
        let initialLogs = '';
        let isFixed = true;
        let initialCounts = { totalTests: 0, passedTests: 0, failedTests: 0, skippedTests: 0, parsedFromRunner: false };
        let baselineFailures = new Set();

        if (skipRootBaseline) {
          await appendJobLog(
            jobId,
            'Monorepo detected — affected-package lint, typecheck, and test checks will run on touched packages.',
            'info'
          );
          initialLogs = `Monorepo (${packageManager}). Scoped affected-package verification will run after edits.`;
        } else {
          await appendJobLog(jobId, `Running baseline checks (${testCmd})...`);
          const startTime = Date.now();
          const execution = await runSandboxCommand(sandbox, `cd ${REPO_DIR} && ${testCmd}`);
          durationMs = Date.now() - startTime;
          initialLogs = `${execution.stdout || ''}\n${execution.stderr || ''}`.trim();
          isFixed = execution.exitCode === 0;
          initialCounts = parseTestCounts(initialLogs, isFixed);
          if (!isFixed) {
            baselineFailures = extractFailureSignatures(initialLogs);
            if (baselineFailures.size > 0) {
              await appendJobLog(
                jobId,
                `Recorded ${baselineFailures.size} pre-existing baseline failure signature(s) — only NEW regressions will be rejected.`,
                'info'
              );
            }
          }
        }

        const verifyFn = createRealVerifier({
          projectInfo,
          discoveredCommands,
          baselineFailures,
          isOssSolve,
        });

        // ============================================================
        // MODE A: OSS_FIND_ISSUE — Audit codebase & discover/raise issues
        // ============================================================
        if (isOssFind) {
          await appendJobLog(
            jobId,
            `Baseline check ${isFixed ? 'passed' : 'found existing failures'} (${durationMs}ms). Launching AI Codebase Auditor...`,
            'info'
          );

          await prisma.job.update({
            where: { id: jobId },
            data: { status: 'FIXING' },
          });

          const auditResult = await runIssueFinderAgent(sandbox, {
            repoFullName: repo.fullName,
            upstreamFullName: dbJob.upstreamFullName || repo.fullName,
            auditFocus: dbJob.auditFocus || '',
            initialLogs,
            onLog: (msg, level) => appendJobLog(jobId, msg, level),
          });

          const discovered = auditResult.discoveredIssues || [];
          let raisedIssueUrl = null;
          let raisedIssueNumber = null;
          let raisedIssueTitle = null;

          if (dbJob.autoCreateIssue && discovered.length > 0 && token) {
            await prisma.job.update({
              where: { id: jobId },
              data: { status: 'VERIFYING' },
            });

            const useUpstream = dbJob.targetPrRepo !== 'fork' && dbJob.upstreamFullName;
            const targetFullName = useUpstream ? dbJob.upstreamFullName : repo.fullName;
            const [targetOwner, targetRepo] = targetFullName.split('/');
            const topIssue = discovered[0];

            await appendJobLog(
              jobId,
              `Auto-raising top discovered issue on ${targetFullName}: "${topIssue.title}"...`,
              'info'
            );

            try {
              let created;
              try {
                created = await createIssue({
                  token,
                  owner: targetOwner,
                  repo: targetRepo,
                  title: topIssue.title,
                  body: topIssue.body,
                  labels: topIssue.labels,
                });
              } catch (labelErr) {
                if (labelErr.response?.status === 422) {
                  created = await createIssue({
                    token,
                    owner: targetOwner,
                    repo: targetRepo,
                    title: topIssue.title,
                    body: topIssue.body,
                  });
                } else {
                  throw labelErr;
                }
              }

              raisedIssueUrl = created.html_url;
              raisedIssueNumber = created.number;
              raisedIssueTitle = created.title;
              discovered[0] = {
                ...topIssue,
                raisedUrl: created.html_url,
                raisedNumber: created.number,
                raisedRepo: targetFullName,
              };
              await appendJobLog(jobId, `GitHub Issue #${created.number} raised: ${created.html_url}`, 'success');
            } catch (issueErr) {
              await appendJobLog(
                jobId,
                `Could not auto-raise issue on ${targetFullName}: ${issueErr?.response?.data?.message || issueErr.message}. You can still publish it manually below.`,
                'warning'
              );
            }
          }

          const summaryLines = discovered.length > 0
            ? `Discovered ${discovered.length} verified issue(s) in ${dbJob.upstreamFullName || repo.fullName}:\n` +
              discovered.map((d, i) => `${i + 1}. [${d.severity.toUpperCase()}] ${d.title}`).join('\n')
            : 'No high-confidence issues were detected during this audit.';

          await prisma.job.update({
            where: { id: jobId },
            data: {
              discoveredIssues: discovered,
              issueSummary: summaryLines,
              issueUrl: raisedIssueUrl || dbJob.issueUrl,
              issueNumber: raisedIssueNumber || dbJob.issueNumber,
              issueTitle: raisedIssueTitle || dbJob.issueTitle,
              attemptCount: 1,
            },
          });

          await appendJobLog(jobId, 'Codebase issue discovery completed!', 'success');
        } else {
          // ============================================================
          // MODE B & C: CI_FIX & OSS_SOLVE_ISSUE
          // ============================================================
          let latestAttemptNumber = 0;

          // Only record a baseline JobAttempt when real baseline checks actually ran (never fake a 0ms 1/1 passed row!)
          if (!skipRootBaseline) {
            latestAttemptNumber = 1;
            await prisma.jobAttempt.create({
              data: {
                jobId,
                attemptNumber: 1,
                status: isFixed ? 'SUCCESS' : 'FAILED',
                failureType: isFixed ? null : 'TEST_FAILURE',
                errorSummary: isFixed ? null : initialLogs.slice(-1000),
                completedAt: new Date(),
                testRuns: {
                  create: {
                    totalTests: initialCounts.totalTests,
                    passedTests: initialCounts.passedTests,
                    failedTests: initialCounts.failedTests,
                    skippedTests: initialCounts.skippedTests,
                    durationMs,
                    status: isFixed ? 'PASSED' : 'FAILED',
                  },
                },
              },
            });

            await prisma.job.update({
              where: { id: jobId },
              data: { attemptCount: 1 },
            });

            const baselineSummary = initialCounts.parsedFromRunner
              ? `${initialCounts.passedTests}/${initialCounts.totalTests} tests passed, ${durationMs}ms`
              : `${durationMs}ms`;
            await appendJobLog(
              jobId,
              `Baseline checks ${isFixed ? 'PASSED' : 'FAILED'} (${baselineSummary}).`,
              isFixed ? 'success' : 'warning'
            );
          }

          let modifiedFiles = [];
          let issueSummary = '';
          let blockedReason = null;
          let solverInteractionId = null;
          let solverEnvironmentId = null;

          // In OSS_SOLVE_ISSUE mode we ALWAYS run the solver to solve the requested issue.
          // In CI_FIX mode we only run the solver if initial tests failed.
          if (isOssSolve || !isFixed) {
            await prisma.job.update({
              where: { id: jobId },
              data: { status: 'FIXING' },
            });

            await appendJobLog(
              jobId,
              isOssSolve
                ? `Invoking solver engine for ${dbJob.issueNumber ? `issue #${dbJob.issueNumber}` : 'reported issue'}: "${dbJob.issueTitle || 'Issue'}"...`
                : 'Invoking solver engine to diagnose and fix failures...',
              'warning'
            );

            let attemptOffset = latestAttemptNumber;
            const solveResult = await solveWithEngine({
              repo: {
                fullName: repo.fullName,
                upstreamFullName: dbJob.upstreamFullName || repo.fullName,
                cloneUrl: cleanCloneUrl,
                isPrivate: Boolean(repo.isPrivate),
              },
              baseSha,
              issue: isOssSolve
                ? {
                    upstreamFullName: dbJob.upstreamFullName || repo.fullName,
                    issueNumber: dbJob.issueNumber,
                    issueTitle: dbJob.issueTitle,
                    issueBody: dbJob.issueBody,
                  }
                : null,
              sandbox,
              testCommand: testCmd,
              initialLogs,
              verifyFn,
              onLog: (msg, level) => appendJobLog(jobId, msg, level),
              onAttempt: async ({ attemptNumber, passed, durationMs: runMs, logs, counts, failureType, modifiedFiles: files }) => {
                const dbAttemptNumber = attemptOffset + attemptNumber;
                latestAttemptNumber = dbAttemptNumber;
                await prisma.jobAttempt.create({
                  data: {
                    jobId,
                    attemptNumber: dbAttemptNumber,
                    status: passed ? 'SUCCESS' : 'FAILED',
                    failureType: passed ? null : failureType || 'TEST_FAILURE',
                    errorSummary: passed ? null : logs.slice(-1000),
                    completedAt: new Date(),
                    testRuns: {
                      create: {
                        totalTests: counts.totalTests,
                        passedTests: counts.passedTests,
                        failedTests: counts.failedTests,
                        skippedTests: counts.skippedTests,
                        durationMs: runMs,
                        status: passed ? 'PASSED' : 'FAILED',
                      },
                    },
                    aiFixes: {
                      create: files.map((f) => ({
                        filePath: f.filePath,
                        description: f.description,
                        status: passed ? 'APPLIED' : 'FAILED',
                      })),
                    },
                  },
                });

                await prisma.job.update({
                  where: { id: jobId },
                  data: { attemptCount: dbAttemptNumber },
                });
              },
            });

            isFixed = solveResult.isFixed;
            modifiedFiles = solveResult.modifiedFiles || [];
            issueSummary = solveResult.summary || '';
            blockedReason = solveResult.blockedReason || null;
            solverInteractionId = solveResult.interactionId || null;
            solverEnvironmentId = solveResult.environmentId || null;
          }

          if (blockedReason) {
            await prisma.job.update({
              where: { id: jobId },
              data: { issueSummary: `Blocked: ${blockedReason}` },
            });
            throw new Error(`Issue blocked / not solvable from code: ${blockedReason}`);
          }

          if (!isFixed) {
            throw new Error(
              isOssSolve
                ? 'AI agent could not verify a passing fix for this issue after maximum attempts.'
                : 'AI failed to fix tests after maximum attempts.'
            );
          }

          // Commit, push, open PR, and optionally post an issue comment
          if (modifiedFiles.length > 0 && token) {
            await prisma.job.update({
              where: { id: jobId },
              data: { status: 'VERIFYING' },
            });

            const slugPart = slugify(dbJob.issueTitle || '').slice(0, 24);
            const shortJobId = jobId.slice(0, 6);
            const fixBranch = isOssSolve
              ? dbJob.issueNumber
                ? `autoops/issue-${dbJob.issueNumber}${slugPart ? `-${slugPart}` : ''}-${shortJobId}`
                : `autoops/oss-${slugPart ? `${slugPart}-` : ''}${shortJobId}`
              : `autoops/fix-${jobId.slice(0, 8)}`;

            const safeFixBranch = validateGitRef(fixBranch);
            await appendJobLog(jobId, `Creating branch "${safeFixBranch}", committing fixes, and pushing to ${repo.fullName}...`);

            await runSandboxCommand(
              sandbox,
              `cd ${shellQuote(REPO_DIR)} && git config user.name ${shellQuote(gitAuthor)} && git config user.email ${shellQuote(gitEmail)}`
            );
            await runSandboxCommand(sandbox, `cd ${shellQuote(REPO_DIR)} && git checkout -b ${shellQuote(safeFixBranch)}`);
            const stageRes = await stageFixFilesOnly(sandbox, REPO_DIR, modifiedFiles, runSandboxCommand);
            if (!stageRes.ok) {
              throw new Error(`Selective staging failed: ${stageRes.error}`);
            }

            const safeCommitTitle = String(dbJob.issueTitle || 'resolve failing tests').replace(/[\r\n]+/g, ' ').trim().slice(0, 72);
            const commitMessage = isOssSolve
              ? dbJob.issueNumber
                ? `fix: resolve #${dbJob.issueNumber} - ${safeCommitTitle}`
                : `fix: ${safeCommitTitle}`
              : 'fix: resolve failing tests via AutoOps AI';

            const commitRes = await gitCommitWithFile(sandbox, REPO_DIR, commitMessage, runSandboxCommand);

            if (commitRes.exitCode === 0) {
              const shaRes = await runSandboxCommand(sandbox, `cd ${shellQuote(REPO_DIR)} && git rev-parse HEAD`);
              const commitSha = (shaRes.stdout || '').trim();

              const pushRes = await runAuthenticatedGit(sandbox, {
                repoDir: REPO_DIR,
                args: ['push', 'origin', safeFixBranch],
                token,
                runCmd: runSandboxCommand,
              });
              if (pushRes.exitCode === 0) {
                const [forkOwner, forkRepoName] = repo.fullName.split('/');
                const useUpstreamPr = isOssSolve && dbJob.targetPrRepo !== 'fork' && dbJob.upstreamFullName;
                const [prOwner, prRepoName] = useUpstreamPr
                  ? dbJob.upstreamFullName.split('/')
                  : [forkOwner, forkRepoName];
                const prHead = useUpstreamPr ? `${forkOwner}:${fixBranch}` : fixBranch;
                const prBase = useUpstreamPr ? dbJob.upstreamDefaultBranch || branch : branch;

                const fileList = modifiedFiles.map((f) => `- \`${f.filePath}\`: ${f.description}`).join('\n');

                const prTitle = isOssSolve
                  ? dbJob.issueNumber
                    ? `fix: resolve #${dbJob.issueNumber} — ${dbJob.issueTitle || 'Issue fix'}`
                    : `fix: ${dbJob.issueTitle || 'Open-source contribution fix'}`
                  : `fix: AutoOps AI test fixes (${branch})`;

                const prBody = isOssSolve
                  ? [
                      dbJob.issueNumber ? `Closes #${dbJob.issueNumber}` : '',
                      '## Issue Explanation & Resolution',
                      issueSummary || `Resolved issue: ${dbJob.issueTitle || 'Reported issue'}.`,
                      '## Modified Files',
                      fileList,
                      `---\n*Verified and opened with AutoOps AI (Job \`${jobId}\`).*`,
                    ]
                      .filter(Boolean)
                      .join('\n\n')
                  : `Automated test fixes generated by AutoOps AI for job \`${jobId}\`.\n\n### Modified Files\n${fileList}`;

                await appendJobLog(
                  jobId,
                  `Opening Pull Request on ${prOwner}/${prRepoName} (${prHead} -> ${prBase})...`
                );

                const pr = await createPullRequest({
                  token,
                  owner: prOwner,
                  repo: prRepoName,
                  title: prTitle,
                  body: prBody,
                  head: prHead,
                  base: prBase,
                });

                await prisma.aIFix.updateMany({
                  where: { jobAttempt: { jobId }, commitSha: null },
                  data: { commitSha },
                });

                let issueCommentUrl = null;

                // Post a comment in the GitHub issue's comment section if requested
                if (isOssSolve && dbJob.autoCommentIssue && dbJob.issueNumber) {
                  const issueRepoFull = dbJob.upstreamFullName || repo.fullName;
                  const [issueOwner, issueRepoName] = issueRepoFull.split('/');

                  const commentBody = [
                    `Hi! I investigated this issue and opened a Pull Request with a fix: ${pr.html_url}`,
                    '',
                    '### What the Issue Was & How It Was Solved',
                    issueSummary || `Resolved **${dbJob.issueTitle || `Issue #${dbJob.issueNumber}`}**.`,
                    '',
                    '### Files Updated',
                    fileList,
                  ].join('\n');

                  try {
                    await appendJobLog(
                      jobId,
                      `Posting resolution comment on ${issueRepoFull}#${dbJob.issueNumber}...`
                    );
                    const comment = await createIssueComment({
                      token,
                      owner: issueOwner,
                      repo: issueRepoName,
                      issueNumber: dbJob.issueNumber,
                      body: commentBody,
                    });
                    issueCommentUrl = comment.html_url;
                    await appendJobLog(jobId, `Posted issue comment: ${issueCommentUrl}`, 'success');
                  } catch (commentErr) {
                    await appendJobLog(
                      jobId,
                      `Warning: PR created, but could not comment on issue #${dbJob.issueNumber} (${commentErr?.response?.data?.message || commentErr.message})`,
                      'warning'
                    );
                  }
                }

                await prisma.job.update({
                  where: { id: jobId },
                  data: {
                    prUrl: pr.html_url,
                    prNumber: pr.number,
                    prBranch: fixBranch,
                    issueSummary: issueSummary || null,
                    issueCommentUrl,
                  },
                });

                await appendJobLog(jobId, `Pull Request created: ${pr.html_url}`, 'success');

                // Post-PR Closed-Loop CI Watch & Auto-Fix (up to 5 rounds):
                // Monitor GitHub Actions / Check Runs on the PR; if CI fails, diagnose logs,
                // fix the code, commit & push to the same PR branch, and re-check CI until green or limit (5) reached.
                await watchAndFixPullRequestCI({
                  sandbox,
                  recreateSandbox: recreateSandboxForBranch,
                  jobId,
                  token,
                  prOwner,
                  prRepoName,
                  prNumber: pr.number,
                  prUrl: pr.html_url,
                  fixBranch,
                  initialSha: commitSha,
                  baseSha,
                  repoInfo: {
                    fullName: repo.fullName,
                    upstreamFullName: dbJob.upstreamFullName || repo.fullName,
                    cloneUrl: cleanCloneUrl,
                    isPrivate: Boolean(repo.isPrivate),
                  },
                  previousInteractionId: solverInteractionId,
                  environmentId: solverEnvironmentId,
                  testCmd,
                  verifyFn,
                  issueContext: isOssSolve
                    ? {
                        upstreamFullName: dbJob.upstreamFullName || repo.fullName,
                        issueNumber: dbJob.issueNumber,
                        issueTitle: dbJob.issueTitle,
                        issueBody: dbJob.issueBody,
                      }
                    : null,
                  attemptOffset: latestAttemptNumber,
                  log: (msg, level) => appendJobLog(jobId, msg, level),
                });
              } else {
                const pushErr = redactSecrets(pushRes.stderr || pushRes.stdout || 'Unknown git push error', [token]);
                await appendJobLog(jobId, `Failed to push fix branch: ${pushErr}`, 'error');
                if (isOssSolve) {
                  throw new Error(`Could not push fix branch to GitHub: ${pushErr.slice(0, 200)}`);
                }
              }
            } else {
              const commitErr = (commitRes.stderr || commitRes.stdout || 'nothing to commit').trim();
              await appendJobLog(jobId, `Git commit skipped/failed: ${commitErr.slice(0, 250)}`, 'error');
              if (isOssSolve) {
                throw new Error(`No real code changes were committed (${commitErr.slice(0, 160)}) — PR was not created.`);
              }
            }
          } else if (issueSummary) {
            await prisma.job.update({
              where: { id: jobId },
              data: { issueSummary },
            });
          }

          await appendJobLog(jobId, 'Tests passed! Job completed successfully.', 'success');
        }
      } finally {
        clearInterval(sandboxHeartbeat);
        try {
          await sandbox.kill();
        } catch (killErr) {
          console.warn(`[JobWorker] Sandbox cleanup warning for ${jobId}: ${killErr.message}`);
        }
      }

      await prisma.job.update({
        where: { id: jobId },
        data: { status: 'SUCCESS', completedAt: new Date() },
      });

      console.log(`[JobWorker] Job ${jobId} completed successfully!`);
    } catch (err) {
      console.error(`[JobWorker] Job ${jobId} failed: ${err.message}`);
      await appendJobLog(jobId, `Pipeline failed: ${err.message}`, 'error');

      await prisma.job.update({
        where: { id: jobId },
        data: { status: 'FAILED', completedAt: new Date() },
      });

      throw err;
    }
  },
  {
    connection: redisConnection,
    lockDuration: 180000,
    stalledInterval: 60000,
  }
);

jobWorker.on('completed', (job) => {
  console.log(`[JobWorker] Job ${job.id} finished successfully!`);
});

jobWorker.on('failed', (job, err) => {
  console.error(`[JobWorker] Job ${job.id} failed: ${err.message}`);
});

module.exports = { jobWorker, detectProjectCommands, appendJobLog, slugify };
