const { Worker } = require('bullmq');
const { jobQueue, redisConnection } = require('./jobQueue');
const prisma = require('../utils/prismaClient');
const { Sandbox } = require('@e2b/code-interpreter');
const {
  runAgent,
  runIssueFinderAgent,
  parseTestCounts,
  runSandboxCommand,
  REPO_DIR,
} = require('./aiAgent');
const githubService = require('../services/githubService');
const {
  createPullRequest,
  createIssueComment,
  createIssue,
  getActionsPermissions,
  getCombinedCIStatus,
  getCIFailureDetails,
  rerunFailedWorkflowJobs,
} = githubService;
const {
  CI_STATES,
  processCIPollTick,
  classifyCIFailures,
  computeErrorFingerprint,
  inferLocalReproCommand,
  DEFAULT_MAX_CI_FIX_ROUNDS,
} = require('./ciMonitor');
const { solve: solveWithEngine } = require('./solverEngine');
const {
  syncFromLatestUpstream,
  discoverVerificationCommands,
  extractFailureSignatures,
  createRealVerifier,
  stageFixFilesOnly,
  detectNodeVersionRequirementFromLogs,
  ensureRequiredNodeVersion,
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
const CI_STATE_TTL_SECONDS = 60 * 60 * 24; // 24 hours
const UPSTREAM_DRAFT_TTL_SECONDS = 60 * 60 * 24 * 7; // 7 days
const WORKER_CONCURRENCY = Math.max(1, parseInt(process.env.WORKER_CONCURRENCY || '5', 10) || 5);
const SANDBOX_TIMEOUT_MS = 15 * 60 * 1000;

const saveCIResult = async (jobId, payload) => {
  try {
    await redisConnection.set(`job:${jobId}:ci_result`, JSON.stringify(payload), 'EX', UPSTREAM_DRAFT_TTL_SECONDS);
  } catch (err) {
    console.warn(`[JobWorker] Could not persist ci_result for ${jobId}: ${err.message}`);
  }
};

const clearCIState = async (jobId) => {
  try {
    await redisConnection.del(`job:${jobId}:ci_state`);
  } catch {}
};

const saveCIState = async (jobId, state) => {
  await redisConnection.set(`job:${jobId}:ci_state`, JSON.stringify(state), 'EX', CI_STATE_TTL_SECONDS);
};

const loadCIState = async (jobId) => {
  try {
    const raw = await redisConnection.get(`job:${jobId}:ci_state`);
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
};

const savePRApprovalDraft = async (jobId, draft) => {
  await redisConnection.set(`job:${jobId}:pr_approval`, JSON.stringify(draft), 'EX', UPSTREAM_DRAFT_TTL_SECONDS);
};

const loadPRApprovalDraft = async (jobId) => {
  try {
    const raw = await redisConnection.get(`job:${jobId}:pr_approval`);
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
};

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

const failJobWithReason = async (jobId, reason, ciState = CI_STATES.CI_FAILED, meta = {}) => {
  await clearCIState(jobId);
  await saveCIResult(jobId, {
    ciState,
    ciPassed: false,
    reason,
    ...meta,
  });
  await appendJobLog(jobId, reason, 'error');
  await prisma.job.update({
    where: { id: jobId },
    data: { status: 'FAILED', completedAt: new Date() },
  });
};

/**
 * Item 27: Non-blocking delayed BullMQ job handler for CI polling & auto-fix rounds.
 * Keeps worker slots free during CI waits and resumes cleanly after server restarts.
 */
const handleCIPollJob = async (job) => {
  const jobId = job.data?.jobId;
  if (!jobId) return;

  const state = (await loadCIState(jobId)) || job.data?.state;
  if (!state) {
    console.log(`[JobWorker] poll-ci skipped for ${jobId}: no active CI state found.`);
    return;
  }

  const dbJob = await prisma.job.findUnique({ where: { id: jobId } });
  if (!dbJob || ['SUCCESS', 'FAILED', 'CANCELLED'].includes(dbJob.status)) {
    await clearCIState(jobId);
    return;
  }

  const repo = await prisma.repository.findUnique({
    where: { id: state.repositoryId || dbJob.repositoryId },
    include: {
      user: { select: { githubAccessToken: true, username: true } },
    },
  });
  if (!repo || !repo.user?.githubAccessToken) {
    await failJobWithReason(jobId, 'CI_UNKNOWN: Missing repository or GitHub access token during CI watch.', CI_STATES.CI_UNKNOWN);
    return;
  }

  const token = repo.user.githubAccessToken;
  const log = (msg, level) => appendJobLog(jobId, msg, level);

  const tick = await processCIPollTick({
    state,
    token,
    githubService,
    jobQueue,
    redis: redisConnection,
    prisma,
    log,
  });

  if (tick.action === 'RESCHEDULED') {
    return;
  }

  if (tick.action === 'DONE') {
    const finalState = tick.ciState;
    const roundsUsed = tick.state?.roundsUsed || 0;
    const finalSha = tick.state?.currentSha || state.currentSha;

    // Item 23: ONLY CI_PASSED may ever be reported as CI passed!
    if (tick.ciPassed && finalState === CI_STATES.CI_PASSED) {
      await saveCIResult(jobId, {
        ciState: CI_STATES.CI_PASSED,
        ciPassed: true,
        roundsUsed,
        finalSha,
      });

      await appendJobLog(
        jobId,
        roundsUsed > 0
          ? `GitHub CI PASSED on ${state.prOwner}/${state.prRepoName}#${state.prNumber} after ${roundsUsed}/${DEFAULT_MAX_CI_FIX_ROUNDS} automated CI fix round(s)!`
          : `GitHub CI PASSED on ${state.prOwner}/${state.prRepoName}#${state.prNumber} (${tick.ciStatus?.totalCount || 0} check(s) green & stable)!`,
        'success'
      );

      if (roundsUsed > 0 && state.prNumber) {
        try {
          await createIssueComment({
            token,
            owner: state.prOwner,
            repo: state.prRepoName,
            issueNumber: state.prNumber,
            body: `All GitHub CI checks are now **green** on commit \`${finalSha.slice(0, 7)}\` after ${roundsUsed} automated CI fix round(s).`,
          });
        } catch {}
      }

      // Item 21: For distinct upstream repos, NEVER open upstream PR or comment upstream automatically —
      // store the verified draft and wait for explicit user confirmation via POST /api/jobs/:jobId/publish-upstream!
      if (state.hasDistinctUpstream && state.upstreamDraft) {
        const draftPayload = {
          ...state.upstreamDraft,
          ciPassed: true,
          commitSha: finalSha,
          roundsUsed,
          readyAt: new Date().toISOString(),
        };
        await redisConnection.set(
          `job:${jobId}:upstream_draft`,
          JSON.stringify(draftPayload),
          'EX',
          UPSTREAM_DRAFT_TTL_SECONDS
        );
        await appendJobLog(
          jobId,
          `Fork CI PASSED! Upstream PR to ${draftPayload.upstreamFullName} (${draftPayload.head} -> ${draftPayload.base}) is staged and awaiting your explicit confirmation before opening the upstream PR${draftPayload.autoCommentIssue && draftPayload.issueNumber ? ` or commenting on #${draftPayload.issueNumber}` : ''}.`,
          'success'
        );
      } else if (state.ownRepoIssueComment) {
        try {
          const comment = await createIssueComment({
            token,
            owner: state.ownRepoIssueComment.owner,
            repo: state.ownRepoIssueComment.repo,
            issueNumber: state.ownRepoIssueComment.issueNumber,
            body: state.ownRepoIssueComment.body,
          });
          await prisma.job.update({
            where: { id: jobId },
            data: { issueCommentUrl: comment.html_url },
          });
          await appendJobLog(jobId, `Posted issue comment after green CI: ${comment.html_url}`, 'success');
        } catch (commentErr) {
          await appendJobLog(
            jobId,
            `Warning: CI passed, but could not comment on issue #${state.ownRepoIssueComment.issueNumber} (${commentErr?.response?.data?.message || commentErr.message})`,
            'warning'
          );
        }
      }

      await prisma.job.update({
        where: { id: jobId },
        data: { status: 'SUCCESS', completedAt: new Date() },
      });
      return;
    }

    // Honest non-passing final states (NO_CI, NEEDS_APPROVAL, CI_TIMEOUT, CI_CANCELLED, CI_UNKNOWN)
    const stateMessages = {
      [CI_STATES.NO_CI]: `NO_CI: No GitHub CI checks ran on ${state.prOwner}/${state.prRepoName}#${state.prNumber}. Verify workflows exist and Actions are enabled at https://github.com/${state.prOwner}/${state.prRepoName}/actions.`,
      [CI_STATES.NEEDS_APPROVAL]: `NEEDS_APPROVAL: GitHub Actions on ${state.prOwner}/${state.prRepoName}#${state.prNumber} require maintainer approval before running.`,
      [CI_STATES.CI_TIMEOUT]: `CI_TIMEOUT: Timed out waiting for GitHub CI checks on ${state.prOwner}/${state.prRepoName}#${state.prNumber}.`,
      [CI_STATES.CI_CANCELLED]: `CI_CANCELLED: GitHub CI workflow(s) on ${state.prOwner}/${state.prRepoName}#${state.prNumber} were cancelled.`,
      [CI_STATES.CI_UNKNOWN]: `CI_UNKNOWN: Could not determine CI status on ${state.prOwner}/${state.prRepoName}#${state.prNumber} due to GitHub API error(s): ${(tick.ciStatus?.apiErrors || []).join('; ') || tick.reason || 'unknown error'}.`,
    };
    const honestMsg = stateMessages[finalState] || `${finalState}: CI did not pass on ${state.prOwner}/${state.prRepoName}#${state.prNumber}.`;
    await failJobWithReason(jobId, honestMsg, finalState, { roundsUsed, finalSha });
    return;
  }

  // tick.action === 'FIX_REQUIRED'
  const nextState = { ...tick.state };
  const failureDetails = await getCIFailureDetails({
    token,
    owner: nextState.prOwner,
    repo: nextState.prRepoName,
    sha: nextState.currentSha,
    ciStatus: tick.ciStatus,
  });

  // Item 25: Compare with CI on base commit once & classify failure
  if (nextState.baseSha && nextState.baseSha !== nextState.currentSha && !nextState.fetchedBaseStatus) {
    nextState.fetchedBaseStatus = true;
    try {
      nextState.cachedBaseStatus = await getCombinedCIStatus({
        token,
        owner: nextState.prOwner,
        repo: nextState.prRepoName,
        sha: nextState.baseSha,
      });
    } catch {
      nextState.cachedBaseStatus = null;
    }
  }

  const classification = classifyCIFailures({
    baseStatus: nextState.cachedBaseStatus || null,
    currentStatus: tick.ciStatus,
    failureDetails,
  });

  if (classification.primaryCategory === 'ALREADY_FAILING') {
    await failJobWithReason(
      jobId,
      `CI_FAILED (already failing on base commit ${(nextState.baseSha || '').slice(0, 7)}): ${failureDetails.summary} — not modifying code for pre-existing failure.`,
      CI_STATES.CI_FAILED,
      { failureCategory: 'ALREADY_FAILING', roundsUsed: nextState.roundsUsed, finalSha: nextState.currentSha }
    );
    return;
  }

  if (classification.primaryCategory === 'INFRA_OR_SECRET') {
    await failJobWithReason(
      jobId,
      `CI_FAILED (missing secret / runner infrastructure error): ${failureDetails.summary} — cannot fix via code edit.`,
      CI_STATES.CI_FAILED,
      { failureCategory: 'INFRA_OR_SECRET', roundsUsed: nextState.roundsUsed, finalSha: nextState.currentSha }
    );
    return;
  }

  if (classification.primaryCategory === 'FLAKY') {
    const unretriedRunIds = classification.flakyRunIds.filter((id) => !nextState.rerunRunIds.includes(id));
    if (unretriedRunIds.length > 0) {
      for (const runId of unretriedRunIds) {
        nextState.rerunRunIds.push(runId);
        try {
          await appendJobLog(
            jobId,
            `Detected transient/flaky CI failure in workflow run #${runId} — re-running failed jobs once...`,
            'warning'
          );
          await rerunFailedWorkflowJobs({
            token,
            owner: nextState.prOwner,
            repo: nextState.prRepoName,
            runId,
          });
        } catch (rerunErr) {
          await appendJobLog(jobId, `Could not re-run flaky workflow #${runId}: ${rerunErr.message}`, 'warning');
        }
      }
      nextState.stableSinceMs = null;
      nextState.startedAtMs = Date.now();
      await saveCIState(jobId, nextState);
      await jobQueue.add(
        'poll-ci',
        { jobId, state: nextState },
        { delay: 15000, jobId: `poll-ci-${jobId}-flaky-${Date.now()}` }
      );
      return;
    }
  }

  // Item 26: Stop early if the exact same CI error repeats across consecutive pushed fixes!
  const fingerprint = computeErrorFingerprint(failureDetails);
  if (nextState.seenFingerprints.includes(fingerprint)) {
    await failJobWithReason(
      jobId,
      `Stopping CI fix loop early: same CI error repeated twice (${failureDetails.summary}, fingerprint ${fingerprint}).`,
      CI_STATES.CI_FAILED,
      { roundsUsed: nextState.roundsUsed, finalSha: nextState.currentSha, duplicateFingerprint: fingerprint }
    );
    return;
  }

  const maxRounds = DEFAULT_MAX_CI_FIX_ROUNDS;
  if (nextState.roundsUsed >= maxRounds) {
    await failJobWithReason(
      jobId,
      `PR #${nextState.prNumber} CI pipeline is still failing after reaching the maximum limit of ${maxRounds} automated fix rounds (${failureDetails.summary}).`,
      CI_STATES.CI_FAILED,
      { roundsUsed: nextState.roundsUsed, finalSha: nextState.currentSha }
    );
    return;
  }

  nextState.roundsUsed += 1;
  const round = nextState.roundsUsed;
  await appendJobLog(
    jobId,
    `GitHub CI FAILED on ${nextState.prOwner}/${nextState.prRepoName}#${nextState.prNumber} (${failureDetails.summary}). Starting automated CI fix round ${round}/${maxRounds}...`,
    'warning'
  );
  await prisma.job.update({ where: { id: jobId }, data: { status: 'FIXING' } });

  const encodedFullName = repo.fullName.split('/').map(encodeURIComponent).join('/');
  const cleanCloneUrl = `https://github.com/${encodedFullName}.git`;
  const safeFixBranch = validateGitRef(nextState.fixBranch);
  const gitAuthor = String(repo.user?.username || 'AutoOps AI').replace(/[\r\n]/g, '');
  const gitEmail = `${gitAuthor.replace(/[^a-zA-Z0-9._-]/g, '') || 'autoops'}@users.noreply.github.com`;

  let sandbox = await Sandbox.create({ timeoutMs: SANDBOX_TIMEOUT_MS });
  const heartbeat = setInterval(() => {
    sandbox.setTimeout(SANDBOX_TIMEOUT_MS).catch(() => {});
  }, 2 * 60 * 1000);
  if (typeof heartbeat.unref === 'function') heartbeat.unref();

  try {
    const cloneRes = await runAuthenticatedGit(sandbox, {
      args: ['clone', '--depth', '1', '--branch', safeFixBranch, '--single-branch', cleanCloneUrl, REPO_DIR],
      token,
      runCmd: runSandboxCommand,
    });
    if (cloneRes.exitCode !== 0) {
      throw new Error(`Could not clone fix branch "${safeFixBranch}" for CI fix round: ${redactSecrets(cloneRes.stderr || cloneRes.stdout, [token])}`);
    }
    await stripRemoteToken(sandbox, REPO_DIR, cleanCloneUrl, runSandboxCommand);
    await runSandboxCommand(
      sandbox,
      `cd ${shellQuote(REPO_DIR)} && git config user.name ${shellQuote(gitAuthor)} && git config user.email ${shellQuote(gitEmail)}`
    );

    await ensureRequiredNodeVersion(sandbox, {
      runCmd: runSandboxCommand,
      log: (msg, level) => appendJobLog(jobId, msg, level),
    });

    const projectInfo = await detectProjectCommands(sandbox);
    const discoveredCommands = await discoverVerificationCommands(sandbox, runSandboxCommand);
    if (!projectInfo.isMonorepo && projectInfo.installCmd) {
      await runSandboxCommand(sandbox, `cd ${shellQuote(REPO_DIR)} && ${projectInfo.installCmd}`);
    }

    const baseVerifyFn = createRealVerifier({
      projectInfo,
      discoveredCommands,
      baselineFailures: new Set(),
      isOssSolve: Boolean(nextState.isOssSolve),
    });

    // Item 26: Reproduce failure locally where possible and verify with that SAME command before pushing!
    const reproCmd = inferLocalReproCommand(failureDetails, nextState.testCmd || projectInfo.testCmd);
    let localReproOutput = '';
    if (reproCmd) {
      await appendJobLog(jobId, `Reproducing CI failure locally (${reproCmd})...`, 'info');
      const reproRes = await runSandboxCommand(sandbox, `cd ${shellQuote(REPO_DIR)} && ${reproCmd}`, 120000);
      localReproOutput = `${reproRes.stdout || ''}\n${reproRes.stderr || ''}`.trim();
    }

    const enrichedLogs = localReproOutput
      ? `${failureDetails.logs}\n\n=== Local Reproduction (${reproCmd}) ===\n${localReproOutput.slice(-2500)}`
      : failureDetails.logs;

    const ciRoundVerifyFn = async (sb, modList, vLog) => {
      const baseVer = await baseVerifyFn(sb, modList, vLog);
      if (baseVer?.execution?.exitCode !== 0) return baseVer;
      if (reproCmd && reproCmd !== projectInfo.testCmd && !String(baseVer.command || '').includes(reproCmd)) {
        const reRun = await runSandboxCommand(sb, `cd ${shellQuote(REPO_DIR)} && ${reproCmd}`, 180000);
        if (reRun.exitCode !== 0) return { execution: reRun, command: reproCmd };
      }
      return baseVer;
    };

    let latestAttemptNum = nextState.attemptOffset || 1;
    const onAttempt = async ({ attemptNumber, passed, durationMs: runMs, logs, counts, failureType, modifiedFiles: files }) => {
      const dbAttemptNumber = (nextState.attemptOffset || 1) + attemptNumber;
      latestAttemptNum = dbAttemptNumber;
      await prisma.jobAttempt.create({
        data: {
          jobId,
          attemptNumber: dbAttemptNumber,
          status: passed ? 'SUCCESS' : 'FAILED',
          failureType: passed ? null : failureType || 'CI_FAILURE',
          errorSummary: passed ? null : `[CI Round ${round}/${maxRounds}] ${logs.slice(-900)}`,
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
              description: `[CI Round ${round}/${maxRounds}] ${f.description}`,
              status: passed ? 'APPLIED' : 'FAILED',
            })),
          },
        },
      });
      await prisma.job.update({ where: { id: jobId }, data: { attemptCount: dbAttemptNumber } });
    };

    const solved = await solveWithEngine({
      repo: {
        fullName: repo.fullName,
        upstreamFullName: dbJob.upstreamFullName || repo.fullName,
        cloneUrl: cleanCloneUrl,
        isPrivate: Boolean(repo.isPrivate),
      },
      baseSha: nextState.baseSha || nextState.currentSha,
      issue: nextState.issueContext || null,
      ciFailure: {
        prNumber: nextState.prNumber,
        prUrl: nextState.prUrl,
        round,
        maxRounds,
        summary: failureDetails.summary,
        failedNames: failureDetails.failedNames,
        logs: enrichedLogs,
        failureLogs: enrichedLogs,
        reproCommand: reproCmd,
        originalIssueTitle: nextState.issueContext?.issueTitle || '',
      },
      sandbox,
      testCommand: reproCmd || nextState.testCmd,
      initialLogs: enrichedLogs,
      verifyFn: ciRoundVerifyFn,
      previousInteractionId: nextState.solverInteractionId || null,
      environmentId: nextState.solverEnvironmentId || null,
      onLog: log,
      onAttempt,
    });

    nextState.attemptOffset = latestAttemptNum;
    nextState.solverInteractionId = solved?.interactionId || nextState.solverInteractionId;
    nextState.solverEnvironmentId = solved?.environmentId || nextState.solverEnvironmentId;

    if (solved?.blockedReason) {
      await failJobWithReason(
        jobId,
        `CI fix blocked: ${solved.blockedReason}`,
        CI_STATES.CI_FAILED,
        { roundsUsed: round, finalSha: nextState.currentSha }
      );
      return;
    }

    if (!solved?.isFixed) {
      if (round >= maxRounds) {
        await failJobWithReason(
          jobId,
          `PR #${nextState.prNumber} CI pipeline is still failing after ${maxRounds} automated fix rounds (${failureDetails.summary}).`,
          CI_STATES.CI_FAILED,
          { roundsUsed: round, finalSha: nextState.currentSha }
        );
        return;
      }
      await appendJobLog(jobId, `CI fix round ${round}/${maxRounds} could not verify a local fix — scheduling retry...`, 'warning');
      await saveCIState(jobId, nextState);
      await jobQueue.add('poll-ci', { jobId, state: nextState }, { delay: 5000, jobId: `poll-ci-${jobId}-retry-${Date.now()}` });
      return;
    }

    await prisma.job.update({ where: { id: jobId }, data: { status: 'VERIFYING' } });

    const stageRes = await stageFixFilesOnly(sandbox, REPO_DIR, solved.modifiedFiles || [], runSandboxCommand);
    if (!stageRes.ok) {
      if (round >= maxRounds) {
        await failJobWithReason(jobId, `CI fix round ${round}/${maxRounds} had no valid files to stage (${stageRes.error}).`, CI_STATES.CI_FAILED, { roundsUsed: round });
        return;
      }
      await saveCIState(jobId, nextState);
      await jobQueue.add('poll-ci', { jobId, state: nextState }, { delay: 5000, jobId: `poll-ci-${jobId}-stage-${Date.now()}` });
      return;
    }

    const safeCheckList = (failureDetails.failedNames || [])
      .join(', ')
      .replace(/[\r\n]+/g, ' ')
      .trim()
      .slice(0, 60);
    const ciCommitMsg = `fix(ci): resolve ${safeCheckList || 'CI failure'} (round ${round}/${maxRounds})`;
    const commitRes = await gitCommitWithFile(sandbox, REPO_DIR, ciCommitMsg, runSandboxCommand);
    if (commitRes.exitCode !== 0) {
      if (round >= maxRounds) {
        await failJobWithReason(jobId, `CI fix round ${round}/${maxRounds} produced no committable changes.`, CI_STATES.CI_FAILED, { roundsUsed: round });
        return;
      }
      await saveCIState(jobId, nextState);
      await jobQueue.add('poll-ci', { jobId, state: nextState }, { delay: 5000, jobId: `poll-ci-${jobId}-commit-${Date.now()}` });
      return;
    }

    const shaRes = await runSandboxCommand(sandbox, `cd ${shellQuote(REPO_DIR)} && git rev-parse HEAD`);
    const newSha = (shaRes.stdout || '').trim();
    const pushRes = await runAuthenticatedGit(sandbox, {
      repoDir: REPO_DIR,
      args: ['push', 'origin', safeFixBranch],
      token,
      runCmd: runSandboxCommand,
    });
    if (pushRes.exitCode !== 0) {
      throw new Error(`Failed to push CI fix commit in round ${round}/${maxRounds}: ${redactSecrets(pushRes.stderr || pushRes.stdout, [token]).slice(0, 220)}`);
    }

    nextState.seenFingerprints.push(fingerprint);
    nextState.currentSha = newSha || nextState.currentSha;
    nextState.stableSinceMs = null;
    nextState.lastCheckSignature = '';
    nextState.startedAtMs = Date.now();

    if (newSha) {
      await prisma.aIFix.updateMany({
        where: { jobAttempt: { jobId }, commitSha: null },
        data: { commitSha: newSha },
      }).catch(() => {});
    }

    await appendJobLog(
      jobId,
      `Pushed CI fix round ${round}/${maxRounds} (${nextState.currentSha.slice(0, 7)}) to "${safeFixBranch}" — re-checking GitHub CI asynchronously...`,
      'success'
    );

    try {
      const touched = (solved.modifiedFiles || []).map((f) => `- \`${f.filePath}\`: ${f.description}`).join('\n');
      await createIssueComment({
        token,
        owner: nextState.prOwner,
        repo: nextState.prRepoName,
        issueNumber: nextState.prNumber,
        body: [
          `AutoOps AI detected CI failure (\`${failureDetails.summary}\`) and pushed automated fix **round ${round}/${maxRounds}** (\`${nextState.currentSha.slice(0, 7)}\`).`,
          solved.summary ? `\n${solved.summary}` : '',
          touched ? `\n### Updated Files\n${touched}` : '',
        ]
          .filter(Boolean)
          .join('\n'),
      });
    } catch {}

    await prisma.job.update({ where: { id: jobId }, data: { status: 'CI_RUNNING' } });
    await saveCIState(jobId, nextState);
    await jobQueue.add(
      'poll-ci',
      { jobId, state: nextState },
      { delay: 15000, jobId: `poll-ci-${jobId}-r${round}-${Date.now()}` }
    );
  } finally {
    clearInterval(heartbeat);
    try {
      await sandbox.kill();
    } catch {}
  }
};

const jobWorker = new Worker(
  'JobQueue',
  async (job) => {
    if (job.name === 'poll-ci') {
      return handleCIPollJob(job);
    }

    const { jobId, repositoryId, branch, autoApprovePr = false } = job.data;

    console.log(`[JobWorker] Picked up job ${jobId} for repo ${repositoryId} on branch ${branch}`);
    await appendJobLog(jobId, `Picked up job for branch "${branch}".`);

    try {
      const dbJob = await prisma.job.findUnique({
        where: { id: jobId },
      });

      if (!dbJob) {
        throw new Error(`Job ${jobId} not found in database.`);
      }

      // Item 27: Crash recovery — if this job already created a branch & PR (or is awaiting human PR approval),
      // resume cleanly instead of cloning/solving/creating a duplicate branch or PR!
      const existingApproval = await loadPRApprovalDraft(jobId);
      if (existingApproval && existingApproval.head) {
        await appendJobLog(
          jobId,
          `Resuming existing fix on branch "${existingApproval.head}" — still awaiting your permission before creating a Pull Request.`,
          'info'
        );
        return;
      }

      const existingCIState = await loadCIState(jobId);
      if (existingCIState && existingCIState.prNumber && existingCIState.fixBranch) {
        await appendJobLog(
          jobId,
          `Resuming existing branch "${existingCIState.fixBranch}" and PR #${existingCIState.prNumber} after restart (no duplicate branch or PR created).`,
          'info'
        );
        await jobQueue.add(
          'poll-ci',
          { jobId, state: existingCIState },
          { delay: 2000, jobId: `poll-ci-${jobId}-resume-${Date.now()}` }
        );
        return;
      }

      const jobType = dbJob.jobType || 'CI_FIX';
      const isOssSolve = jobType === 'OSS_SOLVE_ISSUE';
      const isOssFind = jobType === 'OSS_FIND_ISSUE';
      let handedOffToCIPoll = false;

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
      let sandbox = await Sandbox.create({ timeoutMs: SANDBOX_TIMEOUT_MS });
      // Keep-alive heartbeat: extend active sandbox lifetime every 2 minutes so long jobs never expire mid-run
      const sandboxHeartbeat = setInterval(() => {
        sandbox.setTimeout(SANDBOX_TIMEOUT_MS).catch(() => {});
      }, 2 * 60 * 1000);
      if (typeof sandboxHeartbeat.unref === 'function') sandboxHeartbeat.unref();

      const gitAuthor = String(repo.user?.username || 'AutoOps AI').replace(/[\r\n]/g, '');
      const gitEmail = `${gitAuthor.replace(/[^a-zA-Z0-9._-]/g, '') || 'autoops'}@users.noreply.github.com`;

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
        await ensureRequiredNodeVersion(sandbox, {
          runCmd: runSandboxCommand,
          log: (msg, level) => appendJobLog(jobId, msg, level),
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
          let startTime = Date.now();
          let execution = await runSandboxCommand(sandbox, `cd ${REPO_DIR} && ${testCmd}`);
          durationMs = Date.now() - startTime;
          initialLogs = `${execution.stdout || ''}\n${execution.stderr || ''}`.trim();
          isFixed = execution.exitCode === 0;

          // If baseline failed because a framework/tool (e.g. Astro, Vite) requires a newer Node.js than E2B's default,
          // upgrade Node.js to the reported version and re-run baseline checks for real!
          if (!isFixed) {
            const detectedNodeSpec = detectNodeVersionRequirementFromLogs(initialLogs);
            if (detectedNodeSpec) {
              const upRes = await ensureRequiredNodeVersion(sandbox, {
                explicitRequiredSpec: detectedNodeSpec,
                runCmd: runSandboxCommand,
                log: (msg, level) => appendJobLog(jobId, msg, level),
              });
              if (upRes.upgraded) {
                await appendJobLog(jobId, `Re-running baseline checks (${testCmd}) with Node.js ${upRes.toVersion}...`);
                startTime = Date.now();
                execution = await runSandboxCommand(sandbox, `cd ${REPO_DIR} && ${testCmd}`);
                durationMs = Date.now() - startTime;
                initialLogs = `${execution.stdout || ''}\n${execution.stderr || ''}`.trim();
                isFixed = execution.exitCode === 0;
              }
            }
          }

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

              // When synced from upstream/<defaultBranch>, publish baseSha to a clean base ref on the fork
              // so the fork CI PR always shares common history & has a clean diff even if the fork's default
              // branch is stale or named differently (e.g. fork "gh-pages" vs upstream "main").
              let forkPrBase = safeBranch;
              if (syncInfo.syncedFromUpstream && baseSha) {
                const candidateBaseBranch = validateGitRef(`autoops/base-${shortJobId}`);
                const basePushRes = await runAuthenticatedGit(sandbox, {
                  repoDir: REPO_DIR,
                  args: ['push', 'origin', `${baseSha}:refs/heads/${candidateBaseBranch}`],
                  token,
                  runCmd: runSandboxCommand,
                });
                if (basePushRes.exitCode === 0) {
                  forkPrBase = candidateBaseBranch;
                }
              }

              const pushRes = await runAuthenticatedGit(sandbox, {
                repoDir: REPO_DIR,
                args: ['push', 'origin', safeFixBranch],
                token,
                runCmd: runSandboxCommand,
              });
              if (pushRes.exitCode === 0) {
                const [forkOwner, forkRepoName] = repo.fullName.split('/');
                const hasDistinctUpstream = Boolean(
                  isOssSolve &&
                    dbJob.targetPrRepo !== 'fork' &&
                    dbJob.upstreamFullName &&
                    dbJob.upstreamFullName !== repo.fullName
                );

                // Item 21: Check if GitHub Actions are enabled on the user's fork before waiting on CI
                const actionsPerms = await getActionsPermissions({
                  token,
                  owner: forkOwner,
                  repo: forkRepoName,
                });

                // Capture git diff & diffstat so the human reviewer can inspect every changed line before approving PR creation
                const [diffStatRes, fullDiffRes] = await Promise.all([
                  runSandboxCommand(sandbox, `cd ${shellQuote(REPO_DIR)} && git show --stat --format="" HEAD`),
                  runSandboxCommand(sandbox, `cd ${shellQuote(REPO_DIR)} && git diff HEAD~1..HEAD`),
                ]);
                const diffStat = (diffStatRes.stdout || '').trim().slice(0, 6000);
                const fullDiff = (fullDiffRes.stdout || '').trim().slice(0, 50000);

                const fileList = modifiedFiles.map((f) => `- \`${f.filePath}\`: ${f.description}`).join('\n');

                const upstreamPrTitle = isOssSolve
                  ? dbJob.issueNumber
                    ? `fix: resolve #${dbJob.issueNumber} — ${dbJob.issueTitle || 'Issue fix'}`
                    : `fix: ${dbJob.issueTitle || 'Open-source contribution fix'}`
                  : `fix: AutoOps AI test fixes (${safeBranch})`;

                const upstreamPrBody = isOssSolve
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

                // Item 21: ALWAYS open the PR inside the user's fork FIRST so pull_request workflows run on the fork!
                const forkPrTitle = hasDistinctUpstream
                  ? `[Fork CI Check] ${upstreamPrTitle}`
                  : upstreamPrTitle;
                const forkPrBody = hasDistinctUpstream
                  ? [
                      `Fork CI verification PR for \`${dbJob.upstreamFullName}\`${dbJob.issueNumber ? ` (issue #${dbJob.issueNumber})` : ''}.`,
                      'Once GitHub Actions pass on this fork, you will be asked to confirm before opening the upstream PR.',
                      '## Resolution Summary',
                      issueSummary || `Resolved issue: ${dbJob.issueTitle || 'Reported issue'}.`,
                      '## Modified Files',
                      fileList,
                    ].join('\n\n')
                  : upstreamPrBody;

                const commentBodyTemplate = [
                  `Hi! I investigated this issue and opened a Pull Request with a verified fix: {{PR_URL}}`,
                  '',
                  '### What the Issue Was & How It Was Solved',
                  issueSummary || `Resolved **${dbJob.issueTitle || `Issue #${dbJob.issueNumber}`}**.`,
                  '',
                  '### Files Updated',
                  fileList,
                ].join('\n');

                const [upOwner, upRepo] = hasDistinctUpstream ? dbJob.upstreamFullName.split('/') : [null, null];
                const ciStateTemplate = {
                  jobId,
                  repositoryId,
                  branch: forkPrBase,
                  prOwner: forkOwner,
                  prRepoName: forkRepoName,
                  fixBranch: safeFixBranch,
                  baseSha,
                  currentSha: commitSha,
                  testCmd,
                  isOssSolve,
                  hasDistinctUpstream,
                  upstreamDraft: hasDistinctUpstream
                    ? {
                        ciPassed: false,
                        upstreamFullName: dbJob.upstreamFullName,
                        upstreamOwner: upOwner,
                        upstreamRepoName: upRepo,
                        head: `${forkOwner}:${safeFixBranch}`,
                        base: dbJob.upstreamDefaultBranch || syncInfo.baseBranch || safeBranch,
                        title: upstreamPrTitle,
                        body: upstreamPrBody,
                        autoCommentIssue: Boolean(dbJob.autoCommentIssue && dbJob.issueNumber),
                        issueNumber: dbJob.issueNumber || null,
                        issueCommentBodyTemplate: commentBodyTemplate,
                      }
                    : null,
                  ownRepoIssueComment:
                    !hasDistinctUpstream && isOssSolve && dbJob.autoCommentIssue && dbJob.issueNumber
                      ? {
                          owner: forkOwner,
                          repo: forkRepoName,
                          issueNumber: dbJob.issueNumber,
                          bodyTemplate: commentBodyTemplate,
                        }
                      : null,
                  issueContext: isOssSolve
                    ? {
                        upstreamFullName: dbJob.upstreamFullName || repo.fullName,
                        issueNumber: dbJob.issueNumber,
                        issueTitle: dbJob.issueTitle,
                        issueBody: dbJob.issueBody,
                      }
                    : null,
                  solverInteractionId,
                  solverEnvironmentId,
                  attemptOffset: latestAttemptNumber,
                  roundsUsed: 0,
                  seenFingerprints: [],
                  rerunRunIds: [],
                };

                await prisma.aIFix.updateMany({
                  where: { jobAttempt: { jobId }, commitSha: null },
                  data: { commitSha },
                });

                // Human-in-the-Loop (HITL): By default, pause AFTER resolving & pushing the branch
                // and ask explicit human permission before creating ANY Pull Request!
                // Callers (e.g. MCP solve_file_issue) can opt-in to per-job autoApprovePr=true.
                const requirePrApproval =
                  !autoApprovePr &&
                  String(process.env.REQUIRE_PR_APPROVAL ?? 'true').toLowerCase() !== 'false';
                if (requirePrApproval) {
                  const prApprovalDraft = {
                    jobId,
                    repositoryId,
                    forkOwner,
                    forkRepoName,
                    forkFullName: repo.fullName,
                    head: safeFixBranch,
                    base: forkPrBase,
                    commitSha,
                    baseSha,
                    title: forkPrTitle,
                    body: forkPrBody,
                    diffStat,
                    diff: fullDiff,
                    modifiedFiles,
                    issueSummary: issueSummary || '',
                    hasDistinctUpstream,
                    upstreamFullName: dbJob.upstreamFullName || null,
                    actionsDisabled: actionsPerms.enabled === false,
                    actionsWarning: actionsPerms.enabled === false ? actionsPerms.instructions : null,
                    ciStateTemplate,
                    createdAt: new Date().toISOString(),
                  };

                  await savePRApprovalDraft(jobId, prApprovalDraft);
                  await prisma.job.update({
                    where: { id: jobId },
                    data: {
                      prBranch: safeFixBranch,
                      issueSummary: issueSummary || null,
                      status: 'VERIFYING',
                    },
                  });

                  if (actionsPerms.enabled === false) {
                    await appendJobLog(jobId, `Warning: ${actionsPerms.instructions}`, 'warning');
                  }
                  await appendJobLog(
                    jobId,
                    `Fix verified and committed on branch "${safeFixBranch}" (${commitSha.slice(0, 7)}). Awaiting your approval before creating Pull Request on ${forkOwner}/${forkRepoName} — review the diff and click "Approve & Create PR" (or Reject).`,
                    'warning'
                  );
                  handedOffToCIPoll = true;
                } else {
                  if (actionsPerms.enabled === false) {
                    await prisma.job.update({
                      where: { id: jobId },
                      data: {
                        prBranch: safeFixBranch,
                        issueSummary: issueSummary || null,
                      },
                    });
                    await saveCIResult(jobId, {
                      ciState: CI_STATES.NO_CI,
                      ciPassed: false,
                      reason: actionsPerms.instructions,
                      finalSha: commitSha,
                    });
                    throw new Error(actionsPerms.instructions);
                  }

                  await appendJobLog(
                    jobId,
                    `Opening Pull Request on ${forkOwner}/${forkRepoName} (${safeFixBranch} -> ${forkPrBase}) to trigger GitHub CI...`
                  );

                  const forkPr = await createPullRequest({
                    token,
                    owner: forkOwner,
                    repo: forkRepoName,
                    title: forkPrTitle,
                    body: forkPrBody,
                    head: safeFixBranch,
                    base: forkPrBase,
                  });

                  await prisma.job.update({
                    where: { id: jobId },
                    data: {
                      prUrl: forkPr.html_url,
                      prNumber: forkPr.number,
                      prBranch: safeFixBranch,
                      issueSummary: issueSummary || null,
                      status: 'CI_RUNNING',
                    },
                  });

                  await appendJobLog(
                    jobId,
                    `Pull Request created on ${forkOwner}/${forkRepoName}: ${forkPr.html_url}. Scheduling non-blocking GitHub CI watch...`,
                    'success'
                  );

                  const ciState = {
                    ...ciStateTemplate,
                    prNumber: forkPr.number,
                    prUrl: forkPr.html_url,
                    upstreamDraft: ciStateTemplate.upstreamDraft
                      ? {
                          ...ciStateTemplate.upstreamDraft,
                          forkPrUrl: forkPr.html_url,
                          forkPrNumber: forkPr.number,
                        }
                      : null,
                    ownRepoIssueComment: ciStateTemplate.ownRepoIssueComment
                      ? {
                          owner: ciStateTemplate.ownRepoIssueComment.owner,
                          repo: ciStateTemplate.ownRepoIssueComment.repo,
                          issueNumber: ciStateTemplate.ownRepoIssueComment.issueNumber,
                          body: ciStateTemplate.ownRepoIssueComment.bodyTemplate.replace('{{PR_URL}}', forkPr.html_url),
                        }
                      : null,
                    startedAtMs: Date.now(),
                  };

                  await saveCIState(jobId, ciState);
                  await jobQueue.add(
                    'poll-ci',
                    { jobId, state: ciState },
                    { delay: 15000, jobId: `poll-ci-${jobId}-init-${Date.now()}` }
                  );
                  handedOffToCIPoll = true;
                }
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

          if (!handedOffToCIPoll) {
            await appendJobLog(jobId, 'Local verification passed! Job completed.', 'success');
          }
        }
      } finally {
        clearInterval(sandboxHeartbeat);
        try {
          await sandbox.kill();
        } catch (killErr) {
          console.warn(`[JobWorker] Sandbox cleanup warning for ${jobId}: ${killErr.message}`);
        }
      }

      if (handedOffToCIPoll) {
        console.log(`[JobWorker] Job ${jobId} handed off to non-blocking poll-ci queue; worker slot released.`);
        return;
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
    concurrency: WORKER_CONCURRENCY,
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

module.exports = { jobWorker, handleCIPollJob, detectProjectCommands, appendJobLog, slugify };
