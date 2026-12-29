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
    `cd ${REPO_DIR} && ls -1 package.json requirements.txt pyproject.toml go.mod 2>/dev/null || true`
  );
  const files = (check.stdout || '').split('\n').map((f) => f.trim());

  if (files.includes('package.json')) {
    const pkgCheck = await runSandboxCommand(
      sandbox,
      `node -e "const p=require('${REPO_DIR}/package.json'); console.log(JSON.stringify({hasTest: !!(p.scripts && p.scripts.test && !p.scripts.test.includes('no test specified')), hasBuild: !!(p.scripts && p.scripts.build)}))"`
    );
    let info = { hasTest: false, hasBuild: false };
    try {
      info = JSON.parse((pkgCheck.stdout || '').trim());
    } catch { }

    if (info.hasTest) {
      return { language: 'Node.js', installCmd: 'npm install', testCmd: 'CI=true npm test', hasTests: true };
    }
    if (info.hasBuild) {
      return { language: 'Node.js', installCmd: 'npm install', testCmd: 'npm run build', hasTests: false };
    }
    return {
      language: 'Node.js',
      installCmd: 'npm install',
      testCmd: 'find . -maxdepth 3 -name "*.js" -not -path "./node_modules/*" -exec node --check {} +',
      hasTests: false,
    };
  }
  if (files.includes('requirements.txt') || files.includes('pyproject.toml')) {
    const installCmd = files.includes('requirements.txt') ? 'pip install -r requirements.txt' : 'pip install -e .';
    return { language: 'Python', installCmd, testCmd: 'pytest' };
  }
  if (files.includes('go.mod')) {
    return { language: 'Go', installCmd: 'go mod download', testCmd: 'go test ./...' };
  }
  return { language: 'Node.js', installCmd: 'npm install', testCmd: 'npm test' };
};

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
      const encodedFullName = repo.fullName.split('/').map(encodeURIComponent).join('/');
      const cloneUrl = token
        ? `https://x-access-token:${token}@github.com/${encodedFullName}.git`
        : `${encodeURI(repo.htmlUrl)}.git`;

      await appendJobLog(
        jobId,
        `Initializing E2B Cloud Sandbox for ${repo.fullName}${dbJob.upstreamFullName ? ` (upstream: ${dbJob.upstreamFullName})` : ''}...`
      );
      const sandbox = await Sandbox.create();

      try {
        await appendJobLog(jobId, `Cloning ${repo.fullName} (branch: ${branch})...`);
        const cloneRes = await runSandboxCommand(
          sandbox,
          `git clone --branch "${branch}" --single-branch "${cloneUrl}" ${REPO_DIR}`
        );
        if (cloneRes.exitCode !== 0) {
          const safeErr = (cloneRes.stderr || cloneRes.stdout || 'Unknown git clone error').replace(
            /x-access-token:[^@]+@/g,
            'x-access-token:***@'
          );
          throw new Error(`Git clone failed: ${safeErr}`);
        }

        await prisma.job.update({
          where: { id: jobId },
          data: { status: 'ANALYZING' },
        });
        const { language, installCmd, testCmd, hasTests = true } = await detectProjectCommands(sandbox);
        await appendJobLog(
          jobId,
          `Detected ${language} project${hasTests ? '' : ' (no test suite found — running build/syntax check)'}. Installing dependencies (${installCmd})...`
        );

        const installRes = await runSandboxCommand(sandbox, `cd ${REPO_DIR} && ${installCmd}`);
        if (installRes.exitCode !== 0) {
          await appendJobLog(jobId, `Dependency install warning: ${(installRes.stderr || '').slice(0, 300)}`, 'warning');
        }

        await prisma.job.update({
          where: { id: jobId },
          data: { status: 'TESTING' },
        });
        await appendJobLog(jobId, `Running baseline checks (${testCmd})...`);

        const startTime = Date.now();
        const execution = await runSandboxCommand(sandbox, `cd ${REPO_DIR} && ${testCmd}`);
        const durationMs = Date.now() - startTime;
        const initialLogs = `${execution.stdout || ''}\n${execution.stderr || ''}`.trim();
        let isFixed = execution.exitCode === 0;
        const initialCounts = parseTestCounts(initialLogs, isFixed);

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

          await appendJobLog(
            jobId,
            `Baseline tests ${isFixed ? 'PASSED' : 'FAILED'} (${initialCounts.passedTests}/${initialCounts.totalTests} passed, ${durationMs}ms).`,
            isFixed ? 'success' : 'warning'
          );

          let modifiedFiles = [];
          let issueSummary = '';

          // In OSS_SOLVE_ISSUE mode we ALWAYS run the agent to solve the requested issue.
          // In CI_FIX mode we only run the agent if initial tests failed.
          if (isOssSolve || !isFixed) {
            await prisma.job.update({
              where: { id: jobId },
              data: { status: 'FIXING' },
            });

            await appendJobLog(
              jobId,
              isOssSolve
                ? `Invoking Open-Source AI Agent to solve ${dbJob.issueNumber ? `issue #${dbJob.issueNumber}` : 'reported issue'}: "${dbJob.issueTitle || 'Issue'}"...`
                : 'Invoking LangGraph AI Agent to diagnose and fix failures...',
              'warning'
            );

            let attemptOffset = 1;
            const finalState = await runAgent(sandbox, {
              testCommand: testCmd,
              initialLogs,
              issueContext: isOssSolve
                ? {
                    upstreamFullName: dbJob.upstreamFullName || repo.fullName,
                    issueNumber: dbJob.issueNumber,
                    issueTitle: dbJob.issueTitle,
                    issueBody: dbJob.issueBody,
                  }
                : null,
              onLog: (msg, level) => appendJobLog(jobId, msg, level),
              onAttempt: async ({ attemptNumber, passed, durationMs: runMs, logs, counts, modifiedFiles: files }) => {
                const dbAttemptNumber = attemptOffset + attemptNumber;
                await prisma.jobAttempt.create({
                  data: {
                    jobId,
                    attemptNumber: dbAttemptNumber,
                    status: passed ? 'SUCCESS' : 'FAILED',
                    failureType: passed ? null : 'TEST_FAILURE',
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

            isFixed = finalState.isFixed;
            modifiedFiles = finalState.modifiedFiles || [];
            issueSummary = finalState.issueSummary || '';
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

            const slugPart = slugify(dbJob.issueTitle || '');
            const fixBranch = isOssSolve
              ? dbJob.issueNumber
                ? `autoops/issue-${dbJob.issueNumber}${slugPart ? `-${slugPart}` : ''}`
                : `autoops/oss-${slugPart || jobId.slice(0, 8)}`
              : `autoops/fix-${jobId.slice(0, 8)}`;

            await appendJobLog(jobId, `Creating branch "${fixBranch}", committing fixes, and pushing to ${repo.fullName}...`);

            const gitAuthor = repo.user?.username || 'AutoOps AI';
            await runSandboxCommand(
              sandbox,
              `cd ${REPO_DIR} && git config user.name "${gitAuthor}" && git config user.email "${gitAuthor}@users.noreply.github.com"`
            );
            await runSandboxCommand(sandbox, `cd ${REPO_DIR} && git checkout -b "${fixBranch}"`);
            await runSandboxCommand(sandbox, `cd ${REPO_DIR} && git add -A`);

            const safeCommitTitle = (dbJob.issueTitle || 'resolve failing tests').replace(/"/g, "'").slice(0, 72);
            const commitMessage = isOssSolve
              ? dbJob.issueNumber
                ? `fix: resolve #${dbJob.issueNumber} - ${safeCommitTitle}`
                : `fix: ${safeCommitTitle}`
              : 'fix: resolve failing tests via AutoOps AI';

            const commitRes = await runSandboxCommand(
              sandbox,
              `cd ${REPO_DIR} && git commit -m "${commitMessage}"`
            );

            if (commitRes.exitCode === 0) {
              const shaRes = await runSandboxCommand(sandbox, `cd ${REPO_DIR} && git rev-parse HEAD`);
              const commitSha = (shaRes.stdout || '').trim();

              const pushRes = await runSandboxCommand(sandbox, `cd ${REPO_DIR} && git push origin "${fixBranch}"`);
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
              } else {
                await appendJobLog(jobId, `Warning: Could not push fix branch (${pushRes.stderr})`, 'warning');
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
        await sandbox.kill();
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
  { connection: redisConnection }
);

jobWorker.on('completed', (job) => {
  console.log(`[JobWorker] Job ${job.id} finished successfully!`);
});

jobWorker.on('failed', (job, err) => {
  console.error(`[JobWorker] Job ${job.id} failed: ${err.message}`);
});

module.exports = { jobWorker, detectProjectCommands, appendJobLog, slugify };
