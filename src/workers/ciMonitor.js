const crypto = require('crypto');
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

const CI_STATES = {
  CI_PASSED: 'CI_PASSED',
  CI_FAILED: 'CI_FAILED',
  NO_CI: 'NO_CI',
  NEEDS_APPROVAL: 'NEEDS_APPROVAL',
  CI_TIMEOUT: 'CI_TIMEOUT',
  CI_CANCELLED: 'CI_CANCELLED',
  CI_UNKNOWN: 'CI_UNKNOWN',
};

const DEFAULT_MAX_CI_FIX_ROUNDS = Math.max(1, parseInt(process.env.MAX_CI_FIX_ROUNDS || '5', 10) || 5);
const DEFAULT_CI_POLL_INTERVAL_MS = Math.max(1000, parseInt(process.env.CI_POLL_INTERVAL_MS || '15000', 10) || 15000);
const DEFAULT_CI_STABILITY_WINDOW_MS = Math.max(
  0,
  parseInt(process.env.CI_STABILITY_WINDOW_MS || '60000', 10)
);
const DEFAULT_CI_INITIAL_APPEAR_TIMEOUT_MS = Math.max(
  5000,
  parseInt(process.env.CI_INITIAL_APPEAR_TIMEOUT_MS || '75000', 10) || 75000
);
const DEFAULT_CI_MAX_WAIT_MS = Math.max(
  15000,
  parseInt(process.env.CI_MAX_WAIT_MS || String(12 * 60 * 1000), 10) || 12 * 60 * 1000
);
const CI_STATE_TTL_SECONDS = 60 * 60 * 24; // 24h crash-recovery TTL

const defaultSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const normalizeCIState = (rawState) => {
  const s = String(rawState || '').toUpperCase();
  if (s === 'SUCCESS' || s === CI_STATES.CI_PASSED) return CI_STATES.CI_PASSED;
  if (s === 'FAILURE' || s === CI_STATES.CI_FAILED) return CI_STATES.CI_FAILED;
  if (s === 'NONE' || s === CI_STATES.NO_CI) return CI_STATES.NO_CI;
  if (s === 'ACTION_REQUIRED' || s === CI_STATES.NEEDS_APPROVAL) return CI_STATES.NEEDS_APPROVAL;
  if (s === 'TIMEOUT' || s === CI_STATES.CI_TIMEOUT) return CI_STATES.CI_TIMEOUT;
  if (s === 'CANCELLED' || s === CI_STATES.CI_CANCELLED) return CI_STATES.CI_CANCELLED;
  if (s === CI_STATES.CI_UNKNOWN) return CI_STATES.CI_UNKNOWN;
  if (s === 'PENDING') return 'PENDING';
  return CI_STATES.CI_UNKNOWN;
};

/**
 * Deterministic fingerprint of the set of observed checks/workflows/statuses on a SHA.
 * Used for Item 22 (60-second check stability window so a fast bot check cannot end the watch early).
 */
const buildCheckListSignature = (ciStatus = {}) => {
  const entries = [];
  for (const r of ciStatus.workflowRuns || []) {
    entries.push(`wf:${r.name || ''}:${r.id ?? ''}`);
  }
  for (const c of ciStatus.checkRuns || []) {
    entries.push(`cr:${c.name || ''}:${c.id ?? ''}`);
  }
  for (const s of ciStatus.commitStatuses || []) {
    entries.push(`cs:${s.context || ''}`);
  }
  return entries.sort().join('|');
};

/**
 * Item 26: Stable error fingerprint for duplicate-error early stopping.
 * Normalizes timestamps, commit SHAs, durations, and runner IDs so identical errors match cleanly.
 */
const computeErrorFingerprint = (failureDetails = {}) => {
  const names = [...(failureDetails.failedNames || [])]
    .map((n) => String(n || '').trim().toLowerCase())
    .sort()
    .join(',');

  const rawLogs = String(failureDetails.logs || failureDetails.summary || '');
  const normalizedLines = rawLogs
    .replace(/\r\n/g, '\n')
    .split('\n')
    .map((line) =>
      line
        .replace(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z?\s*/g, '') // ISO timestamps
        .replace(/\b[0-9a-f]{7,40}\b/gi, '<sha>') // git SHAs / hex IDs
        .replace(/\b\d+(?:\.\d+)?\s*(?:ms|s|sec|seconds)\b/gi, '<dur>') // durations
        .replace(/run[_ -]?id[:=\s]*\d+/gi, 'run_id:<id>')
        .trim()
    )
    .filter((l) => l && !l.startsWith('===') && !l.startsWith('URL:'))
    .slice(0, 40)
    .join('\n');

  return crypto.createHash('sha256').update(`${names}\n${normalizedLines}`).digest('hex').slice(0, 16);
};

/**
 * Item 25: Compare failing checks against base-commit CI status and classify each failure:
 *   - ALREADY_FAILING: check was already failing on baseSha (do not blame/chase our change)
 *   - INFRA_OR_SECRET: missing secret, env var, registry auth, or runner infra outage
 *   - FLAKY: transient network/timeout/5xx error (re-run failed jobs ONCE)
 *   - CAUSED_BY_CHANGE: real code/test/lint/typecheck failure caused by our patch
 */
const classifyCIFailures = ({ baseStatus = null, currentStatus = {}, failureDetails = {} }) => {
  const baseFailedNames = new Set();
  if (baseStatus) {
    for (const r of baseStatus.failedWorkflowRuns || []) {
      if (r?.name) baseFailedNames.add(String(r.name).toLowerCase().trim());
    }
    for (const c of baseStatus.failedCheckRuns || []) {
      if (c?.name) baseFailedNames.add(String(c.name).toLowerCase().trim());
    }
    for (const s of baseStatus.failedStatuses || []) {
      if (s?.context) baseFailedNames.add(String(s.context).toLowerCase().trim());
    }
  }

  const logs = String(failureDetails?.logs || '');
  const failedNames = Array.isArray(failureDetails?.failedNames) ? failureDetails.failedNames : [];
  const currentFailedWorkflows = currentStatus?.failedWorkflowRuns || [];

  const infraRegex =
    /secret\s+[A-Z0-9_]+\s+(?:is\s+)?not\s+set|missing\s+(?:required\s+)?(?:secret|token|api[_ ]?key|credentials?|env(?:ironment)?\s+var)|environment\s+variable\s+[A-Z0-9_]+\s+(?:is\s+)?(?:missing|required|not\s+set)|The runner has received a shutdown signal|No space left on device|Unable to resolve action|actions\/cache.*service.*error|API rate limit exceeded/i;
  const flakyRegex =
    /\bECONNRESET\b|\bETIMEDOUT\b|\bEAI_AGAIN\b|socket hang up|502 Bad Gateway|503 Service Unavailable|504 Gateway Timeout|network error|test timed out|Timeout.*exceeded|flaky/i;

  const classifications = [];
  const namesToInspect =
    failedNames.length > 0
      ? failedNames
      : [
          ...currentFailedWorkflows.map((r) => r.name || `Workflow #${r.id}`),
          ...(currentStatus?.failedCheckRuns || []).map((c) => c.name || `Check #${c.id}`),
          ...(currentStatus?.failedStatuses || []).map((s) => s.context || 'CI status'),
        ];

  for (const name of namesToInspect) {
    const key = String(name || '').toLowerCase().trim();
    const matchedRun = currentFailedWorkflows.find((r) => String(r.name || '').toLowerCase().trim() === key);

    let category = 'CAUSED_BY_CHANGE';
    let reason = 'Failure appears introduced by our change';

    if (baseFailedNames.has(key)) {
      category = 'ALREADY_FAILING';
      reason = `"${name}" was already failing on the base commit`;
    } else if (infraRegex.test(logs)) {
      category = 'INFRA_OR_SECRET';
      reason = `CI failure looks like missing secret/credentials or runner infrastructure error`;
    } else if (flakyRegex.test(logs) || matchedRun?.conclusion === 'timed_out') {
      category = 'FLAKY';
      reason = `Transient network/timeout error detected in "${name}"`;
    }

    classifications.push({
      name,
      category,
      reason,
      runId: matchedRun?.id || null,
    });
  }

  // Primary decision order: if ANY check is CAUSED_BY_CHANGE -> fix it;
  // else if ANY is FLAKY -> re-run once;
  // else if ANY is INFRA_OR_SECRET -> stop with infra reason;
  // else ALREADY_FAILING.
  const hasCaused = classifications.some((c) => c.category === 'CAUSED_BY_CHANGE');
  const hasFlaky = classifications.some((c) => c.category === 'FLAKY');
  const hasInfra = classifications.some((c) => c.category === 'INFRA_OR_SECRET');
  const hasAlready = classifications.some((c) => c.category === 'ALREADY_FAILING');

  let primaryCategory = 'CAUSED_BY_CHANGE';
  if (hasCaused) primaryCategory = 'CAUSED_BY_CHANGE';
  else if (hasFlaky) primaryCategory = 'FLAKY';
  else if (hasInfra) primaryCategory = 'INFRA_OR_SECRET';
  else if (hasAlready) primaryCategory = 'ALREADY_FAILING';

  return {
    primaryCategory,
    classifications,
    flakyRunIds: classifications
      .filter((c) => c.category === 'FLAKY' && c.runId)
      .map((c) => c.runId),
  };
};

/**
 * Item 26: Infer a concrete local reproduction command from CI failure logs/step names
 * so each CI fix round reproduces the failure locally, fixes it, and re-runs that SAME command.
 */
const inferLocalReproCommand = (failureDetails = {}, fallbackTestCmd = 'npm test') => {
  const logs = String(failureDetails?.logs || '');
  const names = (failureDetails?.failedNames || []).join(' ');
  const combined = `${names}\n${logs}`;

  // Look for explicit command lines in GitHub Actions logs (e.g. "Run npm run lint", "Run pytest ...")
  const explicitMatch = logs.match(
    /(?:^|\n)(?:##\[group\])?Run\s+((?:npm|pnpm|yarn|npx|pytest|ruff|flake8|mypy|go|node|python3?)\s+[^\n]{2,100})/i
  );
  if (explicitMatch && explicitMatch[1]) {
    const candidate = explicitMatch[1].trim();
    if (!/\b(install|ci|publish|deploy|checkout)\b/i.test(candidate)) {
      return candidate;
    }
  }

  if (/\beslint\b|npm run lint/i.test(combined)) return 'npm run lint';
  if (/\btsc\b|typecheck|TS\d{4}:/i.test(combined)) return 'npm run typecheck';
  if (/\bruff\b/i.test(combined)) return 'ruff check .';
  if (/\bmypy\b/i.test(combined)) return 'mypy .';
  if (/\bpytest\b|FAILED\s+\S+\.py::/i.test(combined)) return 'pytest';
  if (/\bgo test\b|---\s+FAIL:/i.test(combined)) return 'go test ./...';

  return fallbackTestCmd || 'npm test';
};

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
      console.warn(`[CIMonitor] Could not upsert CIRun ${rec.githubRunId}: ${err.message}`);
    }
  }
};

/**
 * Item 22 & 23: Poll GitHub CI status for a commit SHA until:
 * - Every check finishes green AND check list is unchanged for >= `stabilityWindowMs` (60s default) -> CI_PASSED
 * - Any check fails -> CI_FAILED
 * - Cancelled -> CI_CANCELLED
 * - Fork maintainer approval needed -> NEEDS_APPROVAL
 * - API error after retries -> CI_UNKNOWN (never NO_CI!)
 * - Zero checks after `initialAppearTimeoutMs` with zero API errors -> NO_CI
 * - `maxWaitMs` elapsed -> CI_TIMEOUT (or CI_FAILED if failures already present)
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
  now = Date.now,
  pollIntervalMs = DEFAULT_CI_POLL_INTERVAL_MS,
  stabilityWindowMs = DEFAULT_CI_STABILITY_WINDOW_MS,
  initialAppearTimeoutMs = DEFAULT_CI_INITIAL_APPEAR_TIMEOUT_MS,
  maxWaitMs = DEFAULT_CI_MAX_WAIT_MS,
}) => {
  const startTime = now();
  let sawAnyChecks = false;
  let lastProgressMsg = '';
  let lastCheckSignature = '';
  let stableSinceMs = null;

  while (true) {
    let ciStatus;
    try {
      ciStatus = await githubService.getCombinedCIStatus({ token, owner, repo, sha });
    } catch (apiErr) {
      return {
        state: CI_STATES.CI_UNKNOWN,
        workflowRuns: [],
        checkRuns: [],
        commitStatuses: [],
        failedWorkflowRuns: [],
        failedCheckRuns: [],
        failedStatuses: [],
        apiErrors: [apiErr?.message || 'GitHub CI API request failed'],
        pendingCount: 0,
        totalCount: 0,
      };
    }

    const normState = normalizeCIState(ciStatus?.state);
    ciStatus = { ...ciStatus, state: normState };

    if (ciStatus.totalCount > 0) {
      sawAnyChecks = true;
      await syncCIRunsToDb({ prisma, jobId, branch, ciStatus });
    }

    const currentNow = now();
    const elapsedMs = currentNow - startTime;
    const checkSig = buildCheckListSignature(ciStatus);

    if (normState === CI_STATES.CI_FAILED) {
      return ciStatus;
    }
    if (normState === CI_STATES.CI_UNKNOWN) {
      return ciStatus;
    }
    if (normState === CI_STATES.CI_CANCELLED) {
      return ciStatus;
    }
    if (normState === CI_STATES.NEEDS_APPROVAL) {
      return ciStatus;
    }
    if (normState === CI_STATES.NO_CI && elapsedMs >= initialAppearTimeoutMs) {
      return ciStatus;
    }

    // Item 22: 60-second check stability window!
    if (normState === CI_STATES.CI_PASSED && ciStatus.pendingCount === 0 && ciStatus.totalCount > 0) {
      if (checkSig !== lastCheckSignature || stableSinceMs === null) {
        lastCheckSignature = checkSig;
        stableSinceMs = currentNow;
      }
      const stableForMs = currentNow - stableSinceMs;
      if (stableForMs >= stabilityWindowMs) {
        return ciStatus;
      }
      if (log) {
        const remainSec = Math.max(1, Math.ceil((stabilityWindowMs - stableForMs) / 1000));
        const msg = `All ${ciStatus.totalCount} CI check(s) green${roundLabel} — verifying check list stability (${remainSec}s remaining in ${Math.round(stabilityWindowMs / 1000)}s window)...`;
        if (msg !== lastProgressMsg) {
          lastProgressMsg = msg;
          await log(msg, 'info');
        }
      }
    } else {
      // Any pending check or list change resets the stability timer!
      lastCheckSignature = checkSig;
      stableSinceMs = null;
    }

    if (elapsedMs >= maxWaitMs) {
      const hasFailures =
        (ciStatus.failedWorkflowRuns?.length || 0) > 0 ||
        (ciStatus.failedCheckRuns?.length || 0) > 0 ||
        (ciStatus.failedStatuses?.length || 0) > 0;
      return {
        ...ciStatus,
        state: hasFailures ? CI_STATES.CI_FAILED : CI_STATES.CI_TIMEOUT,
      };
    }

    if (log && normState !== CI_STATES.CI_PASSED) {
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

    const waitMs =
      normState === CI_STATES.CI_PASSED && stableSinceMs !== null
        ? Math.min(pollIntervalMs, Math.max(1, stabilityWindowMs - (currentNow - stableSinceMs)))
        : sawAnyChecks
          ? pollIntervalMs
          : Math.min(pollIntervalMs, 10000);
    await sleep(waitMs);
  }
};

/**
 * Item 27: Non-blocking single-tick CI poll handler for BullMQ delayed jobs.
 * Never sleeps or blocks the worker — checks CI once, persists state in Redis for
 * crash recovery (no duplicate branch/PR after restart), and schedules the next delayed
 * `'poll-ci'` job if CI is still pending or inside the 60-second stability window.
 */
const processCIPollTick = async ({
  state,
  token,
  githubService = defaultGithubService,
  jobQueue,
  redis = null,
  prisma = defaultPrisma,
  log = null,
  now = Date.now,
  pollIntervalMs = DEFAULT_CI_POLL_INTERVAL_MS,
  stabilityWindowMs = DEFAULT_CI_STABILITY_WINDOW_MS,
  initialAppearTimeoutMs = DEFAULT_CI_INITIAL_APPEAR_TIMEOUT_MS,
  maxWaitMs = DEFAULT_CI_MAX_WAIT_MS,
}) => {
  const currentNow = now();
  const nextState = {
    ...state,
    startedAtMs: state.startedAtMs || currentNow,
    roundsUsed: state.roundsUsed || 0,
    seenFingerprints: Array.isArray(state.seenFingerprints) ? [...state.seenFingerprints] : [],
    rerunRunIds: Array.isArray(state.rerunRunIds) ? [...state.rerunRunIds] : [],
  };

  const stateKey = `job:${nextState.jobId}:ci_state`;
  const saveState = async (st) => {
    if (redis && typeof redis.set === 'function') {
      await redis.set(stateKey, JSON.stringify(st), 'EX', CI_STATE_TTL_SECONDS);
    }
  };
  const clearState = async () => {
    if (redis && typeof redis.del === 'function') {
      await redis.del(stateKey);
    }
  };

  let ciStatus;
  try {
    ciStatus = await githubService.getCombinedCIStatus({
      token,
      owner: nextState.prOwner,
      repo: nextState.prRepoName,
      sha: nextState.currentSha,
    });
  } catch (apiErr) {
    await clearState();
    return {
      action: 'DONE',
      ciPassed: false,
      ciState: CI_STATES.CI_UNKNOWN,
      reason: `GitHub API error while checking CI: ${apiErr?.message || 'unknown error'}`,
      state: nextState,
    };
  }

  const normState = normalizeCIState(ciStatus?.state);
  ciStatus = { ...ciStatus, state: normState };
  if (ciStatus.totalCount > 0) {
    await syncCIRunsToDb({
      prisma,
      jobId: nextState.jobId,
      branch: nextState.fixBranch,
      ciStatus,
    });
  }

  const elapsedMs = currentNow - nextState.startedAtMs;
  const checkSig = buildCheckListSignature(ciStatus);

  // Terminal non-passing states
  if (
    normState === CI_STATES.CI_UNKNOWN ||
    normState === CI_STATES.CI_CANCELLED ||
    normState === CI_STATES.NEEDS_APPROVAL ||
    (normState === CI_STATES.NO_CI && elapsedMs >= initialAppearTimeoutMs)
  ) {
    await clearState();
    return {
      action: 'DONE',
      ciPassed: false,
      ciState: normState,
      ciStatus,
      state: nextState,
    };
  }

  // Green check -> enforce 60s stability window!
  if (normState === CI_STATES.CI_PASSED && ciStatus.pendingCount === 0 && ciStatus.totalCount > 0) {
    if (checkSig !== nextState.lastCheckSignature || !nextState.stableSinceMs) {
      nextState.lastCheckSignature = checkSig;
      nextState.stableSinceMs = currentNow;
    }
    const stableForMs = currentNow - nextState.stableSinceMs;
    if (stableForMs >= stabilityWindowMs) {
      await clearState();
      return {
        action: 'DONE',
        ciPassed: true,
        ciState: CI_STATES.CI_PASSED,
        ciStatus,
        state: nextState,
      };
    }

    const remainingMs = Math.max(1000, stabilityWindowMs - stableForMs);
    const delayMs = Math.min(pollIntervalMs, remainingMs);
    await saveState(nextState);
    if (log) {
      await log(
        `All ${ciStatus.totalCount} CI check(s) green — waiting ${Math.ceil(remainingMs / 1000)}s more to confirm check list stability...`,
        'info'
      );
    }
    await jobQueue.add(
      'poll-ci',
      { jobId: nextState.jobId, state: nextState },
      { delay: delayMs, jobId: `poll-ci-${nextState.jobId}-${currentNow}` }
    );
    return { action: 'RESCHEDULED', nextDelayMs: delayMs, ciStatus, state: nextState };
  }

  // Failed check -> return FIX_REQUIRED so caller can classify/rerun/fix
  if (normState === CI_STATES.CI_FAILED) {
    nextState.stableSinceMs = null;
    nextState.lastCheckSignature = checkSig;
    await saveState(nextState);
    return {
      action: 'FIX_REQUIRED',
      ciPassed: false,
      ciState: CI_STATES.CI_FAILED,
      ciStatus,
      state: nextState,
    };
  }

  // Timeout check
  if (elapsedMs >= maxWaitMs) {
    await clearState();
    return {
      action: 'DONE',
      ciPassed: false,
      ciState: CI_STATES.CI_TIMEOUT,
      ciStatus,
      state: nextState,
    };
  }

  // Still PENDING or waiting for initial checks to appear -> reschedule delayed poll!
  nextState.stableSinceMs = null;
  nextState.lastCheckSignature = checkSig;
  const delayMs = ciStatus.totalCount > 0 ? pollIntervalMs : Math.min(pollIntervalMs, 10000);
  await saveState(nextState);
  await jobQueue.add(
    'poll-ci',
    { jobId: nextState.jobId, state: nextState },
    { delay: delayMs, jobId: `poll-ci-${nextState.jobId}-${currentNow}` }
  );
  return { action: 'RESCHEDULED', nextDelayMs: delayMs, ciStatus, state: nextState };
};

/**
 * Closed-Loop PR CI Watch & Auto-Fix Engine:
 * Monitors GitHub Actions / Check Runs / Commit Statuses with 60s stability window,
 * honest 7-state classification, base-commit comparison, flaky one-time re-run,
 * local failure reproduction, duplicate-error early stop, selective git staging,
 * and `git commit -F` — up to `maxRounds` (default 5).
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
  now = Date.now,
  pollIntervalMs = DEFAULT_CI_POLL_INTERVAL_MS,
  stabilityWindowMs = DEFAULT_CI_STABILITY_WINDOW_MS,
  initialAppearTimeoutMs = DEFAULT_CI_INITIAL_APPEAR_TIMEOUT_MS,
  maxWaitMs = DEFAULT_CI_MAX_WAIT_MS,
}) => {
  let sandbox = initialSandbox;
  let currentSha = initialSha;
  let ciFixRoundsUsed = 0;
  let currentAttemptOffset = attemptOffset;
  let pendingCiFailureDetails = null;
  let pendingCiStatus = null;
  let activeInteractionId = previousInteractionId || null;
  let activeEnvironmentId = environmentId || null;
  const seenErrorFingerprints = new Set();
  const rerunRunIds = new Set();
  let cachedBaseStatus = null;
  let fetchedBaseStatus = false;

  const ensureSandboxAlive = async () => {
    try {
      const ping = await runSandboxCommand(sandbox, `cd ${shellQuote(REPO_DIR)} && git rev-parse --is-inside-work-tree`, 15000);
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
    let currentCiStatus = pendingCiStatus;
    pendingCiFailureDetails = null;
    pendingCiStatus = null;

    if (!failureDetails) {
      if (prisma?.job?.update) {
        await prisma.job.update({
          where: { id: jobId },
          data: { status: 'CI_RUNNING' },
        });
      }

      const roundLabel = ciFixRoundsUsed > 0 ? ` [after CI fix ${ciFixRoundsUsed}/${maxRounds}]` : '';
      currentCiStatus = await pollPRCIStatus({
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
        now,
        pollIntervalMs,
        stabilityWindowMs,
        initialAppearTimeoutMs,
        maxWaitMs,
      });

      const finalState = normalizeCIState(currentCiStatus.state);

      // ONLY CI_PASSED may ever be reported as ciPassed: true ("CI passed")!
      if (finalState === CI_STATES.CI_PASSED) {
        if (log) {
          await log(
            ciFixRoundsUsed > 0
              ? `GitHub CI PASSED on PR #${prNumber} after ${ciFixRoundsUsed}/${maxRounds} automated CI fix round(s)!`
              : `GitHub CI PASSED on PR #${prNumber} (${currentCiStatus.totalCount} check(s) green & stable)!`,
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

        return {
          ciPassed: true,
          ciState: CI_STATES.CI_PASSED,
          roundsUsed: ciFixRoundsUsed,
          finalSha: currentSha,
        };
      }

      // Honest non-passing terminal states — NEVER falsely report ciPassed: true!
      if (finalState === CI_STATES.NO_CI) {
        if (log) {
          await log(
            `NO_CI: No GitHub CI checks detected on ${prOwner}/${prRepoName}#${prNumber} after waiting — CI was not verified.`,
            'warning'
          );
        }
        return { ciPassed: false, ciState: CI_STATES.NO_CI, roundsUsed: ciFixRoundsUsed, finalSha: currentSha };
      }

      if (finalState === CI_STATES.NEEDS_APPROVAL) {
        if (log) {
          await log(
            `NEEDS_APPROVAL: GitHub Actions on ${prOwner}/${prRepoName}#${prNumber} require maintainer approval to run.`,
            'warning'
          );
        }
        return { ciPassed: false, ciState: CI_STATES.NEEDS_APPROVAL, roundsUsed: ciFixRoundsUsed, finalSha: currentSha };
      }

      if (finalState === CI_STATES.CI_TIMEOUT) {
        if (log) {
          await log(
            `CI_TIMEOUT: Timed out waiting for GitHub CI checks on PR #${prNumber} (${currentCiStatus.pendingCount} still pending).`,
            'warning'
          );
        }
        return { ciPassed: false, ciState: CI_STATES.CI_TIMEOUT, roundsUsed: ciFixRoundsUsed, finalSha: currentSha };
      }

      if (finalState === CI_STATES.CI_CANCELLED) {
        if (log) {
          await log(
            `CI_CANCELLED: GitHub CI workflow(s) on PR #${prNumber} were cancelled.`,
            'warning'
          );
        }
        return { ciPassed: false, ciState: CI_STATES.CI_CANCELLED, roundsUsed: ciFixRoundsUsed, finalSha: currentSha };
      }

      if (finalState === CI_STATES.CI_UNKNOWN) {
        if (log) {
          await log(
            `CI_UNKNOWN: Could not determine CI status on PR #${prNumber} due to GitHub API error(s): ${(currentCiStatus.apiErrors || []).join('; ') || 'unknown error'}.`,
            'error'
          );
        }
        return { ciPassed: false, ciState: CI_STATES.CI_UNKNOWN, roundsUsed: ciFixRoundsUsed, finalSha: currentSha };
      }

      // CI_FAILED: fetch full extracted diagnostics
      failureDetails = await githubService.getCIFailureDetails({
        token,
        owner: prOwner,
        repo: prRepoName,
        sha: currentSha,
        ciStatus: currentCiStatus,
      });

      // Item 25: Compare against base commit CI status once & classify failures
      if (baseSha && baseSha !== currentSha && !fetchedBaseStatus) {
        fetchedBaseStatus = true;
        try {
          cachedBaseStatus = await githubService.getCombinedCIStatus({
            token,
            owner: prOwner,
            repo: prRepoName,
            sha: baseSha,
          });
        } catch {
          cachedBaseStatus = null;
        }
      }

      const classification = classifyCIFailures({
        baseStatus: cachedBaseStatus,
        currentStatus: currentCiStatus,
        failureDetails,
      });

      if (classification.primaryCategory === 'ALREADY_FAILING') {
        const msg = `CI_FAILED (already failing on base commit ${baseSha?.slice(0, 7) || ''}): ${failureDetails.summary} — not modifying code for pre-existing base failure.`;
        if (log) await log(msg, 'warning');
        return {
          ciPassed: false,
          ciState: CI_STATES.CI_FAILED,
          failureCategory: 'ALREADY_FAILING',
          reason: msg,
          roundsUsed: ciFixRoundsUsed,
          finalSha: currentSha,
        };
      }

      if (classification.primaryCategory === 'INFRA_OR_SECRET') {
        const msg = `CI_FAILED (missing secret / runner infrastructure error): ${failureDetails.summary} — cannot fix via code edit.`;
        if (log) await log(msg, 'error');
        return {
          ciPassed: false,
          ciState: CI_STATES.CI_FAILED,
          failureCategory: 'INFRA_OR_SECRET',
          reason: msg,
          roundsUsed: ciFixRoundsUsed,
          finalSha: currentSha,
        };
      }

      if (classification.primaryCategory === 'FLAKY' && typeof githubService.rerunFailedWorkflowJobs === 'function') {
        const unretriedRunIds = classification.flakyRunIds.filter((id) => !rerunRunIds.has(id));
        if (unretriedRunIds.length > 0) {
          for (const runId of unretriedRunIds) {
            rerunRunIds.add(runId);
            try {
              if (log) {
                await log(`Detected transient/flaky CI failure in run #${runId} — re-running failed jobs once...`, 'warning');
              }
              await githubService.rerunFailedWorkflowJobs({
                token,
                owner: prOwner,
                repo: prRepoName,
                runId,
              });
            } catch (rerunErr) {
              if (log) {
                await log(`Could not re-run flaky workflow #${runId}: ${rerunErr.message}`, 'warning');
              }
            }
          }
          continue;
        }
      }

      // Item 26: Stop early if the exact same CI error repeats across rounds!
      const fingerprint = computeErrorFingerprint(failureDetails);
      if (seenErrorFingerprints.has(fingerprint)) {
        const dupMsg = `Stopping CI fix loop early: same CI error repeated twice (${failureDetails.summary}, fingerprint ${fingerprint}).`;
        if (log) await log(dupMsg, 'error');
        throw new Error(dupMsg);
      }
      seenErrorFingerprints.add(fingerprint);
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

    // Item 26: Reproduce failure locally where possible before fixing, and verify with that SAME command!
    const reproCmd = inferLocalReproCommand(failureDetails, testCmd);
    let localReproOutput = '';
    if (reproCmd && sandbox?.commands?.run) {
      if (log) await log(`Reproducing CI failure locally (${reproCmd})...`, 'info');
      const reproRes = await runSandboxCommand(sandbox, `cd ${shellQuote(REPO_DIR)} && ${reproCmd}`, 120000);
      localReproOutput = `${reproRes.stdout || ''}\n${reproRes.stderr || ''}`.trim();
    }

    const enrichedLogs = localReproOutput
      ? `${failureDetails.logs}\n\n=== Local Reproduction (${reproCmd}) ===\n${localReproOutput.slice(-2500)}`
      : failureDetails.logs;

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
      logs: enrichedLogs,
      failureLogs: enrichedLogs,
      reproCommand: reproCmd,
      originalIssueTitle: issueContext?.issueTitle || '',
    };

    // Wrap verifyFn so the exact local reproCmd ALSO runs & passes before pushing!
    const ciRoundVerifyFn = verifyFn
      ? async (sb, modList, vLog) => {
          const baseVer = await verifyFn(sb, modList, vLog);
          if (baseVer?.execution?.exitCode !== 0) return baseVer;
          if (reproCmd && reproCmd !== testCmd && !String(baseVer.command || '').includes(reproCmd)) {
            const reRun = await runSandboxCommand(sb, `cd ${shellQuote(REPO_DIR)} && ${reproCmd}`, 180000);
            if (reRun.exitCode !== 0) {
              return {
                execution: reRun,
                command: reproCmd,
              };
            }
          }
          return baseVer;
        }
      : null;

    try {
      const useCustomRunAgentDirectly = runAgent !== defaultRunAgent && !solveFn;
      if (useCustomRunAgentDirectly) {
        fixResult = await runAgent(sandbox, {
          testCommand: reproCmd || testCmd,
          initialLogs: enrichedLogs,
          verifyFn: ciRoundVerifyFn || verifyFn,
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
          testCommand: reproCmd || testCmd,
          initialLogs: enrichedLogs,
          verifyFn: ciRoundVerifyFn || verifyFn,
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
      pendingCiStatus = currentCiStatus;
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
      pendingCiStatus = currentCiStatus;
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
      pendingCiStatus = currentCiStatus;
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
      pendingCiStatus = currentCiStatus;
      continue;
    }

    const shaRes = await runSandboxCommand(sandbox, `cd ${shellQuote(REPO_DIR)} && git rev-parse HEAD`);
    const newSha = (shaRes.stdout || '').trim();
    const safeFixBranch = validateGitRef(fixBranch);
    const pushRes = await runAuthenticatedGit(sandbox, {
      repoDir: REPO_DIR,
      args: ['push', 'origin', safeFixBranch],
      token,
      runCmd: runSandboxCommand,
    });
    if (pushRes.exitCode !== 0) {
      const pushErr = redactSecrets(pushRes.stderr || pushRes.stdout || 'Unknown git push error', [token]);
      throw new Error(`Failed to push CI fix commit in round ${ciFixRoundsUsed}/${maxRounds}: ${pushErr.slice(0, 220)}`);
    }

    currentSha = newSha || currentSha;

    if (prisma?.aIFix?.updateMany && newSha) {
      try {
        await prisma.aIFix.updateMany({
          where: { jobAttempt: { jobId }, commitSha: null },
          data: { commitSha: newSha },
        });
      } catch {
        // Non-fatal DB update error
      }
    }

    if (log) {
      await log(
        `Pushed CI fix round ${ciFixRoundsUsed}/${maxRounds} (${currentSha.slice(0, 7)}) to "${fixBranch}" — re-checking GitHub CI...`,
        'success'
      );
    }

    if (prNumber && githubService.createIssueComment) {
      const touched = (fixResult.modifiedFiles || [])
        .map((f) => `- \`${f.filePath}\`: ${f.description}`)
        .join('\n');
      try {
        await githubService.createIssueComment({
          token,
          owner: prOwner,
          repo: prRepoName,
          issueNumber: prNumber,
          body: [
            `AutoOps AI detected CI failure (\`${failureDetails.summary}\`) and pushed automated fix **round ${ciFixRoundsUsed}/${maxRounds}** (\`${currentSha.slice(0, 7)}\`).`,
            fixResult.issueSummary ? `\n${fixResult.issueSummary}` : '',
            touched ? `\n### Updated Files\n${touched}` : '',
          ]
            .filter(Boolean)
            .join('\n'),
        });
      } catch {
        // Non-fatal PR comment failure
      }
    }
  }
};

module.exports = {
  CI_STATES,
  normalizeCIState,
  buildCheckListSignature,
  computeErrorFingerprint,
  classifyCIFailures,
  inferLocalReproCommand,
  watchAndFixPullRequestCI,
  pollPRCIStatus,
  processCIPollTick,
  syncCIRunsToDb,
  DEFAULT_MAX_CI_FIX_ROUNDS,
  DEFAULT_CI_STABILITY_WINDOW_MS,
};
