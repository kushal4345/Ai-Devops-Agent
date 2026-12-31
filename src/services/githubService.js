const axios = require('axios');

const getAccessToken = async (code) => {
  const { data } = await axios.post(
    'https://github.com/login/oauth/access_token',
    {
      client_id: process.env.GITHUB_CLIENT_ID,
      client_secret: process.env.GITHUB_CLIENT_SECRET,
      code,
    },
    {
      headers: {
        Accept: 'application/json',
      },
    }
  );

  if (data.error) {
    throw new Error(data.error_description || 'Failed to get GitHub access token');
  }

  return data.access_token;
};

const getUserProfile = async (accessToken) => {
  const { data: profile } = await axios.get('https://api.github.com/user', {
    headers: {
      Authorization: `Bearer ${accessToken}`,
    },
  });

  // Fetch emails because the primary email might be hidden in the public profile
  let primaryEmail = profile.email || null;
  try {
    const { data: emails } = await axios.get('https://api.github.com/user/emails', {
      headers: {
        Authorization: `Bearer ${accessToken}`,
      },
    });
    if (Array.isArray(emails)) {
      primaryEmail = emails.find((email) => email.primary)?.email || emails[0]?.email || primaryEmail;
    }
  } catch {
    // Non-fatal: fall back to public profile.email (or null)
  }

  return {
    githubId: profile.id.toString(),
    username: profile.login,
    email: primaryEmail,
    avatarUrl: profile.avatar_url,
  };
};

const githubHeaders = (token) => {
  const headers = {
    Accept: 'application/vnd.github+json',
    'User-Agent': 'AutoOps-AI',
    'X-GitHub-Api-Version': '2022-11-28',
  };
  if (token) {
    headers.Authorization = `Bearer ${token}`;
  }
  return headers;
};

const getRepositoryDetails = async ({ token, owner, repo }) => {
  const url = `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`;
  try {
    const { data } = await axios.get(url, { headers: githubHeaders(token) });
    return data;
  } catch (error) {
    // Public org repos with OAuth App Access Restrictions can return 403 when sent an OAuth token
    if (token && error.response?.status === 403) {
      const { data } = await axios.get(url, { headers: githubHeaders(null) });
      return data;
    }
    throw error;
  }
};

const getRepositoryIssues = async ({ token, owner, repo, state = 'open', page = 1, perPage = 100 }) => {
  const url = `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/issues`;
  const params = {
    state,
    sort: 'updated',
    direction: 'desc',
    per_page: perPage,
    page,
  };

  let data;
  try {
    const res = await axios.get(url, { params, headers: githubHeaders(token) });
    data = res.data;
  } catch (error) {
    const status = error.response?.status;
    // 410 Gone means issues are disabled on this repository
    if (status === 410) {
      return [];
    }
    // 403 / 404 with OAuth token often means the upstream GitHub Org restricts OAuth Apps — retry public read
    if (token && (status === 403 || status === 404)) {
      const pubRes = await axios.get(url, { params, headers: githubHeaders(null) });
      data = pubRes.data;
    } else {
      throw error;
    }
  }

  // GitHub's /issues endpoint includes pull requests — filter them out
  return Array.isArray(data) ? data.filter((item) => !item.pull_request) : [];
};

const createPullRequest = async ({ token, owner, repo, title, body, head, base }) => {
  try {
    const { data } = await axios.post(
      `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/pulls`,
      { title, body, head, base },
      { headers: githubHeaders(token) }
    );
    return data;
  } catch (err) {
    // If a PR already exists for this head branch (HTTP 422), return the open PR instead of failing
    if (err.response?.status === 422) {
      const headQuery = head.includes(':') ? head : `${owner}:${head}`;
      try {
        const { data: existing } = await axios.get(
          `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/pulls`,
          {
            params: { state: 'open', head: headQuery, per_page: 1 },
            headers: githubHeaders(token),
          }
        );
        if (Array.isArray(existing) && existing[0]) {
          return existing[0];
        }
      } catch {
        // Fall through to throw original 422 error
      }
    }
    throw err;
  }
};

const createIssueComment = async ({ token, owner, repo, issueNumber, body }) => {
  const { data } = await axios.post(
    `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/issues/${issueNumber}/comments`,
    { body },
    { headers: githubHeaders(token) }
  );
  return data;
};

const createIssue = async ({ token, owner, repo, title, body, labels }) => {
  const payload = { title, body };
  if (Array.isArray(labels) && labels.length > 0) {
    payload.labels = labels;
  }
  const { data } = await axios.post(
    `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/issues`,
    payload,
    { headers: githubHeaders(token) }
  );
  return data;
};

// =====================================================================
// GITHUB CI / ACTIONS / CHECK RUNS INSPECTION
// =====================================================================

const stripAnsi = (str = '') =>
  String(str).replace(/\x1B\[[0-?]*[ -/]*[@-~]/g, '').replace(/\r\n/g, '\n');

const defaultSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const githubGetWithPublicFallback = async (url, { token, params } = {}) => {
  try {
    const { data } = await axios.get(url, { params, headers: githubHeaders(token), timeout: 20000 });
    return data;
  } catch (error) {
    const status = error.response?.status;
    if (token && (status === 403 || status === 404)) {
      const { data } = await axios.get(url, { params, headers: githubHeaders(null), timeout: 20000 });
      return data;
    }
    throw error;
  }
};

const githubGetWithRetry = async (
  url,
  { token, params, retries = 3, retryDelayMs = 800, sleep = defaultSleep } = {}
) => {
  let lastErr;
  for (let attempt = 0; attempt < retries; attempt++) {
    try {
      return await githubGetWithPublicFallback(url, { token, params });
    } catch (err) {
      lastErr = err;
      const status = err?.response?.status;
      // Don't retry hard 404/401/422 client errors
      if (status && status >= 400 && status < 500 && status !== 429 && status !== 403) {
        throw err;
      }
      if (attempt < retries - 1) {
        await sleep(retryDelayMs * Math.pow(2, attempt));
      }
    }
  }
  throw lastErr;
};

/**
 * Item 21: Check whether GitHub Actions are enabled on a repository (e.g. user's fork).
 * If disabled, returns actionable step-by-step instructions to enable them.
 */
const getActionsPermissions = async ({ token, owner, repo }) => {
  const url = `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/actions/permissions`;
  const actionsUrl = `https://github.com/${owner}/${repo}/actions`;
  const settingsUrl = `https://github.com/${owner}/${repo}/settings/actions`;
  try {
    const { data } = await axios.get(url, { headers: githubHeaders(token), timeout: 15000 });
    const enabled = data?.enabled !== false;
    return {
      enabled,
      allowedActions: data?.allowed_actions || null,
      instructions: enabled
        ? null
        : `GitHub Actions are disabled on ${owner}/${repo}. Enable them at ${actionsUrl} (click "I understand my workflows, go ahead and enable them") or at ${settingsUrl} -> "Allow all actions and reusable workflows", then re-run this pipeline.`,
    };
  } catch (err) {
    // Some tokens lack administration:read; don't falsely claim disabled on 403/404
    return {
      enabled: null,
      allowedActions: null,
      error: err?.response?.data?.message || err.message,
      instructions: null,
    };
  }
};

/**
 * Item 25: Re-run ONLY failed jobs of a GitHub Actions workflow run (used once for flaky failures).
 */
const rerunFailedWorkflowJobs = async ({ token, owner, repo, runId }) => {
  const url = `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/actions/runs/${encodeURIComponent(runId)}/rerun-failed-jobs`;
  await axios.post(url, {}, { headers: githubHeaders(token), timeout: 20000 });
  return { ok: true, runId };
};

const getWorkflowRunsForSha = async ({ token, owner, repo, sha, retryDelayMs, sleep, returnMeta = false }) => {
  const url = `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/actions/runs`;
  try {
    const data = await githubGetWithRetry(url, {
      token,
      params: { head_sha: sha, per_page: 30 },
      retryDelayMs,
      sleep,
    });
    const items = Array.isArray(data?.workflow_runs) ? data.workflow_runs : [];
    return returnMeta ? { items, error: null } : items;
  } catch (err) {
    return returnMeta ? { items: [], error: err?.message || 'workflow_runs API error' } : [];
  }
};

const getCheckRunsForSha = async ({ token, owner, repo, sha, retryDelayMs, sleep, returnMeta = false }) => {
  const url = `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/commits/${encodeURIComponent(sha)}/check-runs`;
  try {
    const data = await githubGetWithRetry(url, {
      token,
      params: { per_page: 50 },
      retryDelayMs,
      sleep,
    });
    const items = Array.isArray(data?.check_runs) ? data.check_runs : [];
    return returnMeta ? { items, error: null } : items;
  } catch (err) {
    return returnMeta ? { items: [], error: err?.message || 'check_runs API error' } : [];
  }
};

const getCommitStatusForSha = async ({ token, owner, repo, sha, retryDelayMs, sleep, returnMeta = false }) => {
  const url = `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/commits/${encodeURIComponent(sha)}/status`;
  try {
    const data = await githubGetWithRetry(url, { token, retryDelayMs, sleep });
    const items = Array.isArray(data?.statuses) ? data.statuses : [];
    return returnMeta ? { items, error: null } : items;
  } catch (err) {
    return returnMeta ? { items: [], error: err?.message || 'commit_status API error' } : [];
  }
};

const getWorkflowRunJobs = async ({ token, owner, repo, runId }) => {
  const url = `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/actions/runs/${encodeURIComponent(runId)}/jobs`;
  try {
    const data = await githubGetWithRetry(url, {
      token,
      params: { per_page: 50 },
    });
    return Array.isArray(data?.jobs) ? data.jobs : [];
  } catch {
    return [];
  }
};

/**
 * Item 24: Extract high-signal error lines & surrounding context (##[error], "error",
 * "FAILED", stack traces, failed step boundaries) instead of blindly slicing the log tail.
 */
const extractErrorLinesFromLog = (rawLog = '', { failedStepNames = [], maxChars = 4000 } = {}) => {
  const cleaned = stripAnsi(rawLog).trim();
  if (!cleaned) return '';
  if (cleaned.length <= maxChars) return cleaned;

  const lines = cleaned.split('\n');
  const errorPattern =
    /##\[error\]|\berror\b|\bFAILED\b|^FAIL\s|AssertionError|TypeError|ReferenceError|SyntaxError|Traceback|Exception:|panic:|^\s+at\s+\S+.*:\d+|^\s*File\s+"[^"]+",\s+line\s+\d+|Process completed with exit code [1-9]|npm ERR!|ELIFECYCLE|✖|✕|● /i;

  const normalizedSteps = (failedStepNames || []).map((s) => String(s || '').toLowerCase()).filter(Boolean);
  const selectedIndices = new Set();

  // Prioritize lines inside failed step groups if markers exist
  let inFailedGroup = false;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (line.includes('##[group]')) {
      const lower = line.toLowerCase();
      inFailedGroup = normalizedSteps.some((step) => lower.includes(step));
    } else if (line.includes('##[endgroup]')) {
      inFailedGroup = false;
    }

    if (errorPattern.test(line)) {
      const before = inFailedGroup ? 4 : 2;
      const after = inFailedGroup ? 8 : 5;
      const start = Math.max(0, i - before);
      const end = Math.min(lines.length - 1, i + after);
      for (let j = start; j <= end; j++) {
        selectedIndices.add(j);
      }
    }
  }

  if (selectedIndices.size === 0) {
    return `...[no explicit error markers found; tail]...\n${cleaned.slice(-maxChars)}`;
  }

  const sorted = Array.from(selectedIndices).sort((a, b) => a - b);
  const outChunks = [];
  let usedChars = 0;
  let prevIdx = -2;

  for (const idx of sorted) {
    const sep = prevIdx >= 0 && idx > prevIdx + 1 ? '...\n' : '';
    const piece = `${sep}${lines[idx]}\n`;
    if (usedChars + piece.length > maxChars) {
      if (outChunks.length === 0) {
        outChunks.push(piece.slice(0, maxChars));
      }
      break;
    }
    outChunks.push(piece);
    usedChars += piece.length;
    prevIdx = idx;
  }

  return outChunks.join('').trim();
};

const getJobLogs = async ({ token, owner, repo, jobId, failedStepNames = [], maxChars = 4500 }) => {
  const url = `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/actions/jobs/${encodeURIComponent(jobId)}/logs`;
  try {
    // GitHub responds with 302 redirect to a pre-signed blob URL; follow without forwarding the GitHub Bearer token
    const res = await axios.get(url, {
      headers: githubHeaders(token),
      maxRedirects: 0,
      timeout: 20000,
      responseType: 'text',
      validateStatus: (s) => s >= 200 && s < 400,
    });

    let rawText = '';
    if (res.status >= 300 && res.status < 400 && res.headers?.location) {
      const logRes = await axios.get(res.headers.location, {
        responseType: 'text',
        timeout: 25000,
      });
      rawText = typeof logRes.data === 'string' ? logRes.data : String(logRes.data || '');
    } else if (typeof res.data === 'string') {
      rawText = res.data;
    }

    return extractErrorLinesFromLog(rawText, { failedStepNames, maxChars });
  } catch {
    return '';
  }
};

const getCheckRunAnnotations = async ({ token, owner, repo, checkRunId }) => {
  const url = `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/check-runs/${encodeURIComponent(checkRunId)}/annotations`;
  try {
    const data = await githubGetWithRetry(url, {
      token,
      params: { per_page: 25 },
    });
    return Array.isArray(data) ? data : [];
  } catch {
    return [];
  }
};

const PENDING_RUN_STATUSES = new Set(['queued', 'in_progress', 'waiting', 'requested', 'pending']);
const FAILURE_CONCLUSIONS = new Set(['failure', 'timed_out', 'startup_failure']);

/**
 * Item 23: Inspect GitHub Actions workflow runs, Check Runs, and legacy Commit Statuses
 * for a commit SHA and return an honest state:
 *   PENDING | CI_PASSED | CI_FAILED | NO_CI | NEEDS_APPROVAL | CI_CANCELLED | CI_UNKNOWN
 * GitHub API errors after retries ALWAYS resolve to CI_UNKNOWN — NEVER NO_CI!
 */
const getCombinedCIStatus = async ({ token, owner, repo, sha, retryDelayMs, sleep }) => {
  const [wfMeta, crMeta, csMeta] = await Promise.all([
    getWorkflowRunsForSha({ token, owner, repo, sha, retryDelayMs, sleep, returnMeta: true }),
    getCheckRunsForSha({ token, owner, repo, sha, retryDelayMs, sleep, returnMeta: true }),
    getCommitStatusForSha({ token, owner, repo, sha, retryDelayMs, sleep, returnMeta: true }),
  ]);

  const workflowRuns = wfMeta.items;
  const checkRuns = crMeta.items;
  const commitStatuses = csMeta.items;
  const apiErrors = [wfMeta.error, crMeta.error, csMeta.error].filter(Boolean);

  const totalCount = workflowRuns.length + checkRuns.length + commitStatuses.length;
  if (totalCount === 0) {
    return {
      state: apiErrors.length > 0 ? 'CI_UNKNOWN' : 'NO_CI',
      workflowRuns,
      checkRuns,
      commitStatuses,
      failedWorkflowRuns: [],
      failedCheckRuns: [],
      failedStatuses: [],
      actionRequiredRuns: [],
      cancelledRuns: [],
      apiErrors,
      pendingCount: 0,
      totalCount: 0,
    };
  }

  const pendingWorkflows = workflowRuns.filter(
    (r) => PENDING_RUN_STATUSES.has(r.status) || r.status !== 'completed'
  );
  const pendingChecks = checkRuns.filter(
    (c) => PENDING_RUN_STATUSES.has(c.status) || c.status !== 'completed'
  );
  const pendingStatuses = commitStatuses.filter((s) => s.state === 'pending');

  const actionRequiredRuns = [
    ...workflowRuns.filter((r) => r.status === 'action_required' || r.conclusion === 'action_required'),
    ...checkRuns.filter((c) => c.conclusion === 'action_required'),
  ];

  const cancelledRuns = [
    ...workflowRuns.filter((r) => r.status === 'completed' && r.conclusion === 'cancelled'),
    ...checkRuns.filter((c) => c.status === 'completed' && c.conclusion === 'cancelled'),
  ];

  const activePendingWorkflows = pendingWorkflows.filter((r) => r.status !== 'action_required');
  const pendingCount = activePendingWorkflows.length + pendingChecks.length + pendingStatuses.length;

  const failedWorkflowRuns = workflowRuns.filter(
    (r) => r.status === 'completed' && FAILURE_CONCLUSIONS.has(r.conclusion)
  );
  const failedCheckRuns = checkRuns.filter(
    (c) => c.status === 'completed' && FAILURE_CONCLUSIONS.has(c.conclusion)
  );
  const failedStatuses = commitStatuses.filter((s) => s.state === 'failure' || s.state === 'error');

  let state = 'CI_PASSED';
  if (pendingCount > 0) {
    state = 'PENDING';
  } else if (failedWorkflowRuns.length > 0 || failedCheckRuns.length > 0 || failedStatuses.length > 0) {
    state = 'CI_FAILED';
  } else if (actionRequiredRuns.length > 0) {
    state = 'NEEDS_APPROVAL';
  } else if (cancelledRuns.length > 0) {
    state = 'CI_CANCELLED';
  } else if (apiErrors.length > 0) {
    // Partial API failure: we cannot safely claim every check passed!
    state = 'CI_UNKNOWN';
  }

  return {
    state,
    workflowRuns,
    checkRuns,
    commitStatuses,
    failedWorkflowRuns,
    failedCheckRuns,
    failedStatuses,
    actionRequiredRuns,
    cancelledRuns,
    apiErrors,
    pendingCount,
    totalCount,
  };
};

/**
 * Item 24: Fetch detailed diagnostics with smart error-line extraction and a FAIR character
 * budget allocated across EVERY failed job/check so one verbose job never crowds out others.
 */
const getCIFailureDetails = async ({ token, owner, repo, sha, ciStatus, totalBudget = 14000 }) => {
  const status = ciStatus || (await getCombinedCIStatus({ token, owner, repo, sha }));
  const failedNames = [];
  const jobItems = [];

  // 1. Collect ALL failed jobs across failed workflow runs first so we can allocate fair budgets
  for (const run of (status.failedWorkflowRuns || []).slice(0, 6)) {
    const runName = run.name || `Workflow #${run.id}`;
    if (!failedNames.includes(runName)) failedNames.push(runName);
    const jobs = await getWorkflowRunJobs({ token, owner, repo, runId: run.id });
    const failedJobs = jobs.filter(
      (j) => FAILURE_CONCLUSIONS.has(j.conclusion) || j.conclusion === 'failure'
    );
    if (failedJobs.length === 0) {
      jobItems.push({ kind: 'workflow_only', run, runName });
    } else {
      for (const j of failedJobs.slice(0, 5)) {
        jobItems.push({ kind: 'job', run, runName, job: j });
      }
    }
  }

  const checkItems = (status.failedCheckRuns || []).slice(0, 6);
  const statusItems = (status.failedStatuses || []).slice(0, 6);
  const totalFailedUnits = Math.max(1, jobItems.length + checkItems.length + statusItems.length);
  const perItemBudget = Math.max(1000, Math.floor(totalBudget / totalFailedUnits));

  const sections = [];

  for (const item of jobItems) {
    if (item.kind === 'workflow_only') {
      sections.push(
        `=== Failed Workflow: ${item.runName} (conclusion: ${item.run.conclusion}) ===\nURL: ${item.run.html_url || ''}`.slice(
          0,
          perItemBudget
        )
      );
      continue;
    }
    const j = item.job;
    const failedStepsObjs = (j.steps || []).filter(
      (s) => FAILURE_CONCLUSIONS.has(s.conclusion) || s.conclusion === 'failure'
    );
    const failedStepNames = failedStepsObjs.map((s) => s.name).filter(Boolean);
    const failedStepsLines = failedStepsObjs.map((s) => `  - Step "${s.name}" (${s.conclusion})`);

    const header = [
      `=== Failed GitHub Actions Job: ${item.runName} / ${j.name} ===`,
      failedStepsLines.length > 0 ? `Failed steps:\n${failedStepsLines.join('\n')}` : '',
    ]
      .filter(Boolean)
      .join('\n');

    const logBudget = Math.max(600, perItemBudget - header.length - 40);
    const extractedLog = await getJobLogs({
      token,
      owner,
      repo,
      jobId: j.id,
      failedStepNames,
      maxChars: logBudget,
    });

    sections.push(
      [
        header,
        extractedLog ? `Extracted errors:\n${extractedLog}` : '(Job log unavailable — check annotations/steps above)',
      ].join('\n')
    );
  }

  for (const check of checkItems) {
    const checkName = check.name || `Check #${check.id}`;
    if (!failedNames.includes(checkName)) failedNames.push(checkName);

    const annotations = await getCheckRunAnnotations({ token, owner, repo, checkRunId: check.id });
    const annotationLines = annotations
      .filter((a) => a.annotation_level === 'failure' || a.annotation_level === 'warning')
      .slice(0, 15)
      .map((a) => `  - ${a.path}:${a.start_line}: [${a.annotation_level}] ${a.message}`);

    const rawText = [
      check.output?.title ? `Title: ${check.output.title}` : '',
      check.output?.summary ? `Summary: ${String(check.output.summary).slice(0, 800)}` : '',
      check.output?.text
        ? `Details:\n${extractErrorLinesFromLog(String(check.output.text), { maxChars: Math.max(500, perItemBudget - 500) })}`
        : '',
      annotationLines.length > 0 ? `Annotations:\n${annotationLines.join('\n')}` : '',
    ]
      .filter(Boolean)
      .join('\n');

    if (rawText) {
      sections.push(`=== Failed Check Run: ${checkName} (${check.conclusion}) ===\n${rawText}`.slice(0, perItemBudget));
    }
  }

  for (const st of statusItems) {
    const ctx = st.context || 'CI status';
    if (!failedNames.includes(ctx)) failedNames.push(ctx);
    sections.push(
      `=== Failed Commit Status: ${ctx} (${st.state}) ===\n${st.description || 'No description provided'}${st.target_url ? `\nURL: ${st.target_url}` : ''}`.slice(
        0,
        perItemBudget
      )
    );
  }

  const combinedLogs = sections.join('\n\n').slice(0, totalBudget);
  const summary =
    failedNames.length > 0
      ? `Failed CI checks: ${failedNames.join(', ')}`
      : 'CI pipeline failed (no check names returned).';

  return {
    summary,
    failedNames,
    logs: combinedLogs || summary,
    failedJobsCount: jobItems.length,
  };
};

module.exports = {
  getAccessToken,
  getUserProfile,
  getRepositoryDetails,
  getRepositoryIssues,
  createPullRequest,
  createIssueComment,
  createIssue,
  getActionsPermissions,
  rerunFailedWorkflowJobs,
  getWorkflowRunsForSha,
  getCheckRunsForSha,
  getCommitStatusForSha,
  getWorkflowRunJobs,
  getJobLogs,
  extractErrorLinesFromLog,
  getCheckRunAnnotations,
  getCombinedCIStatus,
  getCIFailureDetails,
};
