const defaultPrisma = require('../utils/prismaClient');
const defaultGithubService = require('../services/githubService');
const { runAgent: defaultRunAgent, runSandboxCommand, REPO_DIR } = require('./aiAgent');
const { solve: defaultSolve } = require('./solverEngine');
const { stageFixFilesOnly } = require('./verifier');
const {
  shellQuote,
  validateGitRef,
  redactSecrets,
  gitCommitWithFile,
  runAuthenticatedGit,
} = require('../utils/shellSafety');

const DEFAULT_MAX_CI_FIX_ROUNDS = Math.max(1, parseInt(process.env.MAX_CI_FIX_ROUNDS || '5', 10) || 5);
const DEFAULT_CI_POLL_INTERVAL_MS = Math.max(1000, parseInt(process.env.CI_POLL_INTERVAL_MS || '15000', 10) || 15000);
const DEFAULT_CI_INITIAL_APPEAR_TIMEOUT_MS = Math.max(
  5000,
  parseInt(process.env.CI_INITIAL_APPEAR_TIMEOUT_MS || '75000', 10) || 75000
);
const DEFAULT_CI_MAX_WAIT_MS = Math.max(
  15000,
  parseInt(process.env.CI_MAX_WAIT_MS || String(12 * 60 * 1000), 10) || 12 * 60 * 1000
);

const defaultSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const mapToDbCIRunStatus = (ghStatus) => {
  const s = String(ghStatus || '').toLowerCase();
  if (s === 'completed') return 'COMPLETED';
  if (s === 'in_progress') return 'IN_PROGRESS';
  return 'PENDING';
};

const mapToDbCIRunConclusion = (ghConclusion) => {
  if (!ghConclusion) return null;
  const c = String(ghConclusion).toLowerCase();
  if (c === 'success') return 'SUCCESS';
  if (c === 'failure' || c === 'timed_out' || c === 'action_required' || c === 'startup_failure' || c === 'error') {
    return 'FAILURE';
  }
  if (c === 'cancelled') return 'CANCELLED';
  return 'SKIPPED';
};

/**
 * Sync GitHub workflow runs (or check runs when no Actions workflow runs exist)
 * into the Prisma CIRun table so the UI shows real-time CI pipeline history.
 */
const syncCIRunsToDb = async ({ prisma, jobId, branch, ciStatus }) => {
  if (!prisma?.cIRun?.upsert || !ciStatus) return;

  const records = [];
  if (Array.isArray(ciStatus.workflowRuns) && ciStatus.workflowRuns.length > 0) {
    for (const run of ciStatus.workflowRuns) {
      if (!run?.id) continue;
      records.push({
        githubRunId: BigInt(run.id),
        workflowName: run.name || `Workflow #${run.id}`,
        status: mapToDbCIRunStatus(run.status),
        conclusion: run.status === 'completed' ? mapToDbCIRunConclusion(run.conclusion) : null,
        branch: run.head_branch || branch,
        startedAt: run.run_started_at ? new Date(run.run_started_at) : null,
        completedAt: run.status === 'completed' && run.updated_at ? new Date(run.updated_at) : null,
      });
    }
  } else if (Array.isArray(ciStatus.checkRuns) && ciStatus.checkRuns.length > 0) {
    for (const check of ciStatus.checkRuns) {
      if (!check?.id) continue;
      records.push({
        githubRunId: BigInt(check.id),
        workflowName: check.name || `Check #${check.id}`,
        status: mapToDbCIRunStatus(check.status),
        conclusion: check.status === 'completed' ? mapToDbCIRunConclusion(check.conclusion) : null,
        branch,
        startedAt: check.started_at ? new Date(check.started_at) : null,
        completedAt: check.completed_at ? new Date(check.completed_at) : null,
      });
    }
  }

  for (const rec of records) {
    try {
      await prisma.cIRun.upsert({
        where: { githubRunId: rec.githubRunId },
        update: {
          workflowName: rec.workflowName,
          status: rec.status,
          conclusion: rec.conclusion,
          branch: rec.branch,
          startedAt: rec.startedAt,
          completedAt: rec.completedAt,
        },
        create: {
          jobId,
          ...rec,
        },
      });
    } catch (err) {
      // Non-fatal: e.g., duplicate githubRunId across re-runs of same SHA
      console.warn(`[CIMonitor] Could not upsert CIRun ${rec.githubRunId}: ${err.message}`);
    }
  }
};

/**
 * Poll GitHub CI status for a commit SHA until all workflows/checks finish,
 * no CI workflows appear within the initial grace period, or maxWaitMs elapses.
 */
const pollPRCIStatus = async ({
  token,
  owner,
  repo,
  sha,
  branch,
  jobId,
  roundLabel = '',
  log,
  prisma = defaultPrisma,
  githubService = defaultGithubService,
  sleep = defaultSleep,
  pollIntervalMs = DEFAULT_CI_POLL_INTERVAL_MS,
  initialAppearTimeoutMs = DEFAULT_CI_INITIAL_APPEAR_TIMEOUT_MS,
  maxWaitMs = DEFAULT_CI_MAX_WAIT_MS,
}) => {
  const startTime = Date.now();
  let sawAnyChecks = false;
  let lastProgressMsg = '';

  while (true) {
    const ciStatus = await githubService.getCombinedCIStatus({ token, owner, repo, sha });
    if (ciStatus.totalCount > 0) {
      sawAnyChecks = true;
      await syncCIRunsToDb({ prisma, jobId, branch, ciStatus });
    }

    const elapsedMs = Date.now() - startTime;

    if (ciStatus.state === 'SUCCESS') {
      return ciStatus;
    }
    if (ciStatus.state === 'FAILURE') {
      return ciStatus;
    }
    if (ciStatus.state === 'ACTION_REQUIRED') {
      return ciStatus;
    }
    if (ciStatus.state === 'NONE' && elapsedMs >= initialAppearTimeoutMs) {
      return ciStatus;
    }
    if (elapsedMs >= maxWaitMs) {
      // If any checks already failed before timeout, treat as FAILURE so the agent can fix them
      const hasFailures =
        (ciStatus.failedWorkflowRuns?.length || 0) > 0 ||
        (ciStatus.failedCheckRuns?.length || 0) > 0 ||
        (ciStatus.failedStatuses?.length || 0) > 0;
      return {
        ...ciStatus,
        state: hasFailures ? 'FAILURE' : 'TIMEOUT',
      };
    }

    if (log) {
      const doneCount = Math.max(0, ciStatus.totalCount - ciStatus.pendingCount);
      const runSummary = (ciStatus.workflowRuns || [])
        .slice(0, 5)
        .map((r) => `${r.name || 'CI'}:${r.conclusion || r.status}`)
        .join(', ');
      const progressMsg = sawAnyChecks
        ? `Watching PR CI${roundLabel} (${sha.slice(0, 7)}): ${doneCount}/${ciStatus.totalCount} check(s) completed, ${ciStatus.pendingCount} running${runSummary ? ` [${runSummary}]` : ''}...`
        : `Waiting for GitHub CI checks to start on commit ${sha.slice(0, 7)}${roundLabel}...`;
      if (progressMsg !== lastProgressMsg) {
        lastProgressMsg = progressMsg;
        await log(progressMsg, 'info');
      }
    }

    const waitMs = sawAnyChecks ? pollIntervalMs : Math.min(pollIntervalMs, 10000);
    await sleep(waitMs);
  }
};

/**
 * Closed-Loop PR CI Watch & Auto-Fix Engine:
 * After a PR is created, continuously monitors GitHub Actions / Check Runs / Commit Statuses.
 * Whenever CI fails, fetches exact failure logs & annotations, invokes the AI agent to fix
 * the failure on the PR branch, commits & pushes, and re-watches CI — up to `maxRounds` (default 5).
 */
const watchAndFixPullRequestCI = async ({
  sandbox: initialSandbox,
  recreateSandbox = null,
  jobId,
  token,
  prOwner,
  prRepoName,
  prNumber,
  prUrl,
  fixBranch,
  initialSha,
  baseSha = null,
  repoInfo = null,
  previousInteractionId = null,
  environmentId = null,
  testCmd,
  verifyFn,
  issueContext = null,
  attemptOffset = 1,
  maxRounds = DEFAULT_MAX_CI_FIX_ROUNDS,
  log,
  prisma = defaultPrisma,
  githubService = defaultGithubService,
  runAgent = defaultRunAgent,
  solveFn = null,
  sleep = defaultSleep,
  pollIntervalMs = DEFAULT_CI_POLL_INTERVAL_MS,
  initialAppearTimeoutMs = DEFAULT_CI_INITIAL_APPEAR_TIMEOUT_MS,
  maxWaitMs = DEFAULT_CI_MAX_WAIT_MS,
}) => {
  let sandbox = initialSandbox;
  let currentSha = initialSha;
  let ciFixRoundsUsed = 0;
  let currentAttemptOffset = attemptOffset;
  let pendingCiFailureDetails = null;
  let activeInteractionId = previousInteractionId || null;
  let activeEnvironmentId = environmentId || null;

  const ensureSandboxAlive = async () => {
    try {
      const ping = await runSandboxCommand(sandbox, `cd ${REPO_DIR} && git rev-parse --is-inside-work-tree`, 15000);
      if (ping.exitCode === 0) return sandbox;
    } catch {
      // Sandbox died during long CI wait — recreate below
    }
    if (!recreateSandbox) {
      throw new Error('E2B Sandbox expired during CI wait and no recreateSandbox handler was provided.');
    }
    if (log) {
      await log(`Re-initializing fresh E2B sandbox on branch "${fixBranch}" for CI fix round...`, 'info');
    }
    sandbox = await recreateSandbox(fixBranch);
    return sandbox;
  };

  if (log) {
    await log(
      `Starting automated PR CI watch for ${prOwner}/${prRepoName}#${prNumber} (commit ${currentSha.slice(0, 7)}, up to ${maxRounds} auto-fix rounds)...`,
      'info'
    );
  }

  while (true) {
    let failureDetails = pendingCiFailureDetails;
    pendingCiFailureDetails = null;

    if (!failureDetails) {
      if (prisma?.job?.update) {
        await prisma.job.update({
          where: { id: jobId },
          data: { status: 'CI_RUNNING' },
        });
      }

      const roundLabel = ciFixRoundsUsed > 0 ? ` [after CI fix ${ciFixRoundsUsed}/${maxRounds}]` : '';
      const ciStatus = await pollPRCIStatus({
        token,
        owner: prOwner,
        repo: prRepoName,
        sha: currentSha,
        branch: fixBranch,
        jobId,
        roundLabel,
        log,
        prisma,
        githubService,
        sleep,
        pollIntervalMs,
        initialAppearTimeoutMs,
        maxWaitMs,
      });

      // Case 1: Repo has no CI workflows/checks configured
      if (ciStatus.state === 'NONE') {
        if (log) {
          await log(
            `No GitHub CI checks detected on ${prOwner}/${prRepoName}#${prNumber} after waiting — PR is ready for review.`,
            'info'
          );
        }
        return { ciPassed: true, ciState: 'NONE', roundsUsed: ciFixRoundsUsed, finalSha: currentSha };
      }

      // Case 2: All CI checks passed!
      if (ciStatus.state === 'SUCCESS') {
        if (log) {
          await log(
            ciFixRoundsUsed > 0
              ? `GitHub CI PASSED on PR #${prNumber} after ${ciFixRoundsUsed}/${maxRounds} automated CI fix round(s)!`
              : `GitHub CI PASSED on PR #${prNumber} (${ciStatus.totalCount} check(s) green)!`,
            'success'
          );
        }

        if (ciFixRoundsUsed > 0 && prNumber && githubService.createIssueComment) {
          try {
            await githubService.createIssueComment({
              token,
              owner: prOwner,
              repo: prRepoName,
              issueNumber: prNumber,
              body: `All GitHub CI checks are now **green** on commit \`${currentSha.slice(0, 7)}\` after ${ciFixRoundsUsed} automated CI fix round(s).`,
            });
          } catch {
            // Non-fatal PR comment failure
          }
        }

        return { ciPassed: true, ciState: 'SUCCESS', roundsUsed: ciFixRoundsUsed, finalSha: currentSha };
      }

      // Case 3: Upstream fork PR waiting for maintainer approval to run Actions
      if (ciStatus.state === 'ACTION_REQUIRED') {
        if (log) {
          await log(
            `GitHub Actions on ${prOwner}/${prRepoName}#${prNumber} require maintainer approval to run on fork PRs — cannot auto-run CI, leaving PR open.`,
            'warning'
          );
        }
        return { ciPassed: true, ciState: 'ACTION_REQUIRED', roundsUsed: ciFixRoundsUsed, finalSha: currentSha };
      }

      // Case 4: CI timed out without failures
      if (ciStatus.state === 'TIMEOUT') {
        if (log) {
          await log(
            `Timed out waiting for GitHub CI checks on PR #${prNumber} (${ciStatus.pendingCount} still pending) — PR remains open.`,
            'warning'
          );
        }
        return { ciPassed: true, ciState: 'TIMEOUT', roundsUsed: ciFixRoundsUsed, finalSha: currentSha };
      }

      // Case 5: CI FAILED — fetch full diagnostics
      failureDetails = await githubService.getCIFailureDetails({
        token,
        owner: prOwner,
        repo: prRepoName,
        sha: currentSha,
        ciStatus,
      });
    }

    if (ciFixRoundsUsed >= maxRounds) {
      const msg = `PR #${prNumber} CI pipeline is still failing after reaching the maximum limit of ${maxRounds} automated fix rounds (${failureDetails.summary}).`;
      if (log) await log(msg, 'error');
      throw new Error(msg);
    }

    ciFixRoundsUsed += 1;
    if (log) {
      await log(
        `GitHub CI FAILED on PR #${prNumber} (${failureDetails.summary}). Starting automated CI fix round ${ciFixRoundsUsed}/${maxRounds}...`,
        'warning'
      );
    }

    if (prisma?.job?.update) {
      await prisma.job.update({
        where: { id: jobId },
        data: { status: 'FIXING' },
      });
    }

    await ensureSandboxAlive();

    let latestAttemptNum = currentAttemptOffset;
    let fixResult = null;
    const onAttempt = async ({ attemptNumber, passed, durationMs: runMs, logs, counts, failureType, modifiedFiles: files }) => {
      const dbAttemptNumber = currentAttemptOffset + attemptNumber;
      latestAttemptNum = dbAttemptNumber;
      if (prisma?.jobAttempt?.create) {
        await prisma.jobAttempt.create({
          data: {
            jobId,
            attemptNumber: dbAttemptNumber,
            status: passed ? 'SUCCESS' : 'FAILED',
            failureType: passed ? null : failureType || 'CI_FAILURE',
            errorSummary: passed ? null : `[CI Round ${ciFixRoundsUsed}/${maxRounds}] ${logs.slice(-900)}`,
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
                description: `[CI Round ${ciFixRoundsUsed}/${maxRounds}] ${f.description}`,
                status: passed ? 'APPLIED' : 'FAILED',
              })),
            },
          },
        });
      }
      if (prisma?.job?.update) {
        await prisma.job.update({
          where: { id: jobId },
          data: { attemptCount: dbAttemptNumber },
        });
      }
    };

    const ciFailurePayload = {
      prNumber,
      prUrl,
      round: ciFixRoundsUsed,
      maxRounds,
      summary: failureDetails.summary,
      failedNames: failureDetails.failedNames,
      logs: failureDetails.logs,
      failureLogs: failureDetails.logs,
      originalIssueTitle: issueContext?.issueTitle || '',
    };

    try {
      const useCustomRunAgentDirectly = runAgent !== defaultRunAgent && !solveFn;
      if (useCustomRunAgentDirectly) {
        fixResult = await runAgent(sandbox, {
          testCommand: testCmd,
          initialLogs: failureDetails.logs,
          verifyFn,
          issueContext,
          ciFailureContext: ciFailurePayload,
          onLog: log,
          onAttempt,
        });
      } else {
        const solver = solveFn || defaultSolve;
        const solved = await solver({
          repo: repoInfo || { fullName: `${prOwner}/${prRepoName}`, isPrivate: false },
          baseSha: baseSha || currentSha,
          issue: issueContext,
          ciFailure: ciFailurePayload,
          sandbox,
          testCommand: testCmd,
          initialLogs: failureDetails.logs,
          verifyFn,
          previousInteractionId: activeInteractionId,
          environmentId: activeEnvironmentId,
          onLog: log,
          onAttempt,
          builtinFn: runAgent,
        });
        activeInteractionId = solved?.interactionId || activeInteractionId;
        activeEnvironmentId = solved?.environmentId || activeEnvironmentId;
        fixResult = {
          isFixed: Boolean(solved?.isFixed),
          modifiedFiles: solved?.modifiedFiles || [],
          issueSummary: solved?.summary || '',
          blockedReason: solved?.blockedReason || null,
        };
      }
    } catch (agentErr) {
      currentAttemptOffset = latestAttemptNum;
      if (log) {
        await log(
          `CI fix round ${ciFixRoundsUsed}/${maxRounds} hit an error (${agentErr.message.slice(0, 180)})${ciFixRoundsUsed < maxRounds ? ' — retrying next round...' : '.'}`,
          'warning'
        );
      }
      if (ciFixRoundsUsed >= maxRounds) {
        throw new Error(`PR #${prNumber} CI pipeline is still failing after reaching the maximum limit of ${maxRounds} automated fix rounds (${failureDetails.summary}).`);
      }
      pendingCiFailureDetails = failureDetails;
      continue;
    }
    currentAttemptOffset = latestAttemptNum;

    if (!fixResult?.isFixed) {
      const errMsg = `AI agent could not verify a local fix in CI round ${ciFixRoundsUsed}/${maxRounds} (${failureDetails.summary}).`;
      if (log) await log(errMsg, 'warning');
      if (ciFixRoundsUsed >= maxRounds) {
        throw new Error(`PR #${prNumber} CI pipeline is still failing after reaching the maximum limit of ${maxRounds} automated fix rounds (${failureDetails.summary}).`);
      }
      pendingCiFailureDetails = failureDetails;
      continue;
    }

    if (prisma?.job?.update) {
      await prisma.job.update({
        where: { id: jobId },
        data: { status: 'VERIFYING' },
      });
    }

    const stageRes = await stageFixFilesOnly(
      sandbox,
      REPO_DIR,
      fixResult?.modifiedFiles || [],
      runSandboxCommand
    );
    if (!stageRes.ok) {
      const errMsg = `CI fix round ${ciFixRoundsUsed}/${maxRounds} had no valid fix files to stage (${stageRes.error}).`;
      if (log) await log(errMsg, 'warning');
      if (ciFixRoundsUsed >= maxRounds) {
        throw new Error(`PR #${prNumber} CI pipeline is still failing after reaching the maximum limit of ${maxRounds} automated fix rounds (${failureDetails.summary}).`);
      }
      pendingCiFailureDetails = failureDetails;
      continue;
    }
    const safeCheckList = (failureDetails.failedNames || [])
      .join(', ')
      .replace(/[\r\n]+/g, ' ')
      .trim()
      .slice(0, 60);
    const ciCommitMsg = `fix(ci): resolve ${safeCheckList || 'CI failure'} (round ${ciFixRoundsUsed}/${maxRounds})`;
    const commitRes = await gitCommitWithFile(sandbox, REPO_DIR, ciCommitMsg, runSandboxCommand);
    if (commitRes.exitCode !== 0) {
      const commitErr = (commitRes.stderr || commitRes.stdout || 'nothing to commit').trim();
      const errMsg = `CI fix round ${ciFixRoundsUsed}/${maxRounds} produced no committable changes (${commitErr.slice(0, 160)}).`;
      if (log) await log(errMsg, 'warning');
      if (ciFixRoundsUsed >= maxRounds) {
        throw new Error(`PR #${prNumber} CI pipeline is still failing after reaching the maximum limit of ${maxRounds} automated fix rounds (${failureDetails.summary}).`);
      }
      pendingCiFailureDetails = failureDetails;
      continue;
    }

    const shaRes = await runSandboxCommand(sandbox, `cd ${shellQuote(REPO_DIR)} && git rev-parse HEAD`);
    const newSha = (shaRes.stdout || '').trim();

    const safeFixBranch = validateGitRef(fixBranch);
    if (log) {
      await log(
        `Pushing CI fix commit ${newSha.slice(0, 7)} (round ${ciFixRoundsUsed}/${maxRounds}) to branch "${safeFixBranch}"...`,
        'info'
      );
    }
    const pushRes = await runAuthenticatedGit(sandbox, {
      repoDir: REPO_DIR,
      args: ['push', 'origin', safeFixBranch],
      token,
      runCmd: runSandboxCommand,
    });
    if (pushRes.exitCode !== 0) {
      const pushErr = redactSecrets(pushRes.stderr || pushRes.stdout || 'Unknown git push error', [token]);
      throw new Error(`Failed to push CI fix commit on round ${ciFixRoundsUsed}/${maxRounds}: ${pushErr.slice(0, 200)}`);
    }

    currentSha = newSha;

    if (prisma?.aIFix?.updateMany) {
      await prisma.aIFix.updateMany({
        where: { jobAttempt: { jobId }, commitSha: null },
        data: { commitSha: newSha },
      });
    }

    // Post a concise progress comment on the PR so reviewers can see the automated CI repair
    if (prNumber && githubService.createIssueComment) {
      const changedFiles = (fixResult.modifiedFiles || [])
        .map((f) => `- \`${f.filePath}\`: ${f.description}`)
        .join('\n');
      const commentBody = [
        `### Automated CI Fix — Round ${ciFixRoundsUsed}/${maxRounds} (\`${newSha.slice(0, 7)}\`)`,
        `**Failed CI checks:** ${failureDetails.failedNames.join(', ') || 'CI pipeline'}`,
        fixResult.issueSummary ? `**Diagnosis & Fix:**\n${fixResult.issueSummary.slice(0, 1500)}` : '',
        changedFiles ? `**Updated Files:**\n${changedFiles}` : '',
        '_Re-checking GitHub CI status automatically..._',
      ]
        .filter(Boolean)
        .join('\n\n');

      try {
        await githubService.createIssueComment({
          token,
          owner: prOwner,
          repo: prRepoName,
          issueNumber: prNumber,
          body: commentBody,
        });
      } catch {
        // Non-fatal PR comment failure
      }
    }

    if (log) {
      await log(
        `CI fix round ${ciFixRoundsUsed}/${maxRounds} pushed (${newSha.slice(0, 7)}). Re-checking GitHub CI pipeline...`,
        'success'
      );
    }
  }
};

module.exports = {
  watchAndFixPullRequestCI,
  pollPRCIStatus,
  syncCIRunsToDb,
  mapToDbCIRunStatus,
  mapToDbCIRunConclusion,
  DEFAULT_MAX_CI_FIX_ROUNDS,
};
