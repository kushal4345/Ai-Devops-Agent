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
  const { data: emails } = await axios.get('https://api.github.com/user/emails', {
    headers: {
      Authorization: `Bearer ${accessToken}`,
    },
  });

  const primaryEmail = emails.find((email) => email.primary)?.email;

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

const getWorkflowRunsForSha = async ({ token, owner, repo, sha }) => {
  const url = `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/actions/runs`;
  try {
    const data = await githubGetWithPublicFallback(url, {
      token,
      params: { head_sha: sha, per_page: 30 },
    });
    return Array.isArray(data?.workflow_runs) ? data.workflow_runs : [];
  } catch {
    return [];
  }
};

const getCheckRunsForSha = async ({ token, owner, repo, sha }) => {
  const url = `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/commits/${encodeURIComponent(sha)}/check-runs`;
  try {
    const data = await githubGetWithPublicFallback(url, {
      token,
      params: { per_page: 50 },
    });
    return Array.isArray(data?.check_runs) ? data.check_runs : [];
  } catch {
    return [];
  }
};

const getCommitStatusForSha = async ({ token, owner, repo, sha }) => {
  const url = `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/commits/${encodeURIComponent(sha)}/status`;
  try {
    const data = await githubGetWithPublicFallback(url, { token });
    return Array.isArray(data?.statuses) ? data.statuses : [];
  } catch {
    return [];
  }
};

const getWorkflowRunJobs = async ({ token, owner, repo, runId }) => {
  const url = `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/actions/runs/${encodeURIComponent(runId)}/jobs`;
  try {
    const data = await githubGetWithPublicFallback(url, {
      token,
      params: { per_page: 50 },
    });
    return Array.isArray(data?.jobs) ? data.jobs : [];
  } catch {
    return [];
  }
};

const getJobLogs = async ({ token, owner, repo, jobId, maxChars = 6000 }) => {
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

    const cleaned = stripAnsi(rawText).trim();
    return cleaned.length > maxChars ? `...[log truncated]...\n${cleaned.slice(-maxChars)}` : cleaned;
  } catch {
    return '';
  }
};

const getCheckRunAnnotations = async ({ token, owner, repo, checkRunId }) => {
  const url = `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/check-runs/${encodeURIComponent(checkRunId)}/annotations`;
  try {
    const data = await githubGetWithPublicFallback(url, {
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
 * Inspect GitHub Actions workflow runs, Check Runs, and legacy Commit Statuses
 * for a commit SHA and return a unified status classification.
 */
const getCombinedCIStatus = async ({ token, owner, repo, sha }) => {
  const [workflowRuns, checkRuns, commitStatuses] = await Promise.all([
    getWorkflowRunsForSha({ token, owner, repo, sha }),
    getCheckRunsForSha({ token, owner, repo, sha }),
    getCommitStatusForSha({ token, owner, repo, sha }),
  ]);

  const totalCount = workflowRuns.length + checkRuns.length + commitStatuses.length;
  if (totalCount === 0) {
    return {
      state: 'NONE',
      workflowRuns,
      checkRuns,
      commitStatuses,
      failedWorkflowRuns: [],
      failedCheckRuns: [],
      failedStatuses: [],
      actionRequiredRuns: [],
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

  // Exclude action_required runs from pending so fork-approval workflows don't hang forever
  const activePendingWorkflows = pendingWorkflows.filter((r) => r.status !== 'action_required');
  const pendingCount = activePendingWorkflows.length + pendingChecks.length + pendingStatuses.length;

  const failedWorkflowRuns = workflowRuns.filter(
    (r) => r.status === 'completed' && FAILURE_CONCLUSIONS.has(r.conclusion)
  );
  const failedCheckRuns = checkRuns.filter(
    (c) => c.status === 'completed' && FAILURE_CONCLUSIONS.has(c.conclusion)
  );
  const failedStatuses = commitStatuses.filter((s) => s.state === 'failure' || s.state === 'error');

  let state = 'SUCCESS';
  if (pendingCount > 0) {
    state = 'PENDING';
  } else if (failedWorkflowRuns.length > 0 || failedCheckRuns.length > 0 || failedStatuses.length > 0) {
    state = 'FAILURE';
  } else if (actionRequiredRuns.length > 0) {
    state = 'ACTION_REQUIRED';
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
    pendingCount,
    totalCount,
  };
};

/**
 * Fetch detailed diagnostics (failed workflows, jobs, steps, raw job logs,
 * check-run output & file annotations) so the AI agent can pinpoint why CI failed.
 */
const getCIFailureDetails = async ({ token, owner, repo, sha, ciStatus }) => {
  const status = ciStatus || (await getCombinedCIStatus({ token, owner, repo, sha }));
  const sections = [];
  const failedNames = [];

  // 1. Failed GitHub Actions workflow runs -> fetch failed jobs, failed steps & raw job logs
  for (const run of (status.failedWorkflowRuns || []).slice(0, 4)) {
    const runName = run.name || `Workflow #${run.id}`;
    failedNames.push(runName);
    const jobs = await getWorkflowRunJobs({ token, owner, repo, runId: run.id });
    const failedJobs = jobs.filter(
      (j) => FAILURE_CONCLUSIONS.has(j.conclusion) || j.conclusion === 'failure'
    );

    if (failedJobs.length === 0) {
      sections.push(`=== Failed Workflow: ${runName} (conclusion: ${run.conclusion}) ===\nURL: ${run.html_url || ''}`);
      continue;
    }

    for (const j of failedJobs.slice(0, 3)) {
      const failedSteps = (j.steps || [])
        .filter((s) => FAILURE_CONCLUSIONS.has(s.conclusion) || s.conclusion === 'failure')
        .map((s) => `  - Step "${s.name}" (${s.conclusion})`);

      const rawLog = await getJobLogs({ token, owner, repo, jobId: j.id, maxChars: 4500 });
      sections.push(
        [
          `=== Failed GitHub Actions Job: ${runName} / ${j.name} ===`,
          failedSteps.length > 0 ? `Failed steps:\n${failedSteps.join('\n')}` : '',
          rawLog ? `Job log (tail):\n${rawLog}` : '(Job log unavailable — check annotations/steps above)',
        ]
          .filter(Boolean)
          .join('\n')
      );
    }
  }

  // 2. Failed Check Runs -> include output summary/text & line annotations
  for (const check of (status.failedCheckRuns || []).slice(0, 5)) {
    const checkName = check.name || `Check #${check.id}`;
    if (!failedNames.includes(checkName)) failedNames.push(checkName);

    const annotations = await getCheckRunAnnotations({ token, owner, repo, checkRunId: check.id });
    const annotationLines = annotations
      .filter((a) => a.annotation_level === 'failure' || a.annotation_level === 'warning')
      .slice(0, 15)
      .map((a) => `  - ${a.path}:${a.start_line}: [${a.annotation_level}] ${a.message}`);

    const outParts = [
      check.output?.title ? `Title: ${check.output.title}` : '',
      check.output?.summary ? `Summary: ${String(check.output.summary).slice(0, 1200)}` : '',
      check.output?.text ? `Details: ${String(check.output.text).slice(0, 2000)}` : '',
      annotationLines.length > 0 ? `Annotations:\n${annotationLines.join('\n')}` : '',
    ].filter(Boolean);

    if (outParts.length > 0) {
      sections.push(`=== Failed Check Run: ${checkName} (${check.conclusion}) ===\n${outParts.join('\n')}`);
    }
  }

  // 3. Failed legacy Commit Statuses
  for (const st of (status.failedStatuses || []).slice(0, 5)) {
    const ctx = st.context || 'CI status';
    if (!failedNames.includes(ctx)) failedNames.push(ctx);
    sections.push(
      `=== Failed Commit Status: ${ctx} (${st.state}) ===\n${st.description || 'No description provided'}${st.target_url ? `\nURL: ${st.target_url}` : ''}`
    );
  }

  const combinedLogs = sections.join('\n\n').slice(0, 14000);
  const summary =
    failedNames.length > 0
      ? `Failed CI checks: ${failedNames.join(', ')}`
      : 'CI pipeline failed (no check names returned).';

  return {
    summary,
    failedNames,
    logs: combinedLogs || summary,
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
  getWorkflowRunsForSha,
  getCheckRunsForSha,
  getCommitStatusForSha,
  getWorkflowRunJobs,
  getJobLogs,
  getCheckRunAnnotations,
  getCombinedCIStatus,
  getCIFailureDetails,
};
