const prisma = require('../utils/prismaClient');
const { jobQueue, redisConnection } = require('../workers/jobQueue');
const {
  getRepositoryDetails,
  createPullRequest,
  createIssueComment,
  getActionsPermissions,
} = require('./githubService');

const CI_STATE_TTL_SECONDS = 60 * 60 * 24; // 24 hours
const VALID_JOB_TYPES = ['CI_FIX', 'OSS_SOLVE_ISSUE', 'OSS_FIND_ISSUE'];

class ServiceError extends Error {
  constructor(message, statusCode = 400, extras = {}) {
    super(message);
    this.name = 'ServiceError';
    this.statusCode = statusCode;
    this.extras = extras;
  }
}

/**
 * Parse a repository identifier into { owner, repo, fullName, branchFromUrl, filePathFromUrl }.
 * Accepts:
 * - "owner/repo"
 * - "https://github.com/owner/repo" or ".git"
 * - "https://github.com/owner/repo/blob/<branch>/<path/to/file>"
 */
const parseRepoTarget = (input) => {
  const raw = String(input || '').trim();
  if (!raw) {
    throw new ServiceError('Repository is required (e.g. "owner/repo" or a GitHub URL).', 400);
  }

  // GitHub URL (repo root or blob/tree URL)
  const urlMatch = raw.match(
    /^https?:\/\/(?:www\.)?github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?(?:\/(?:blob|tree)\/([^/]+)\/(.+))?(?:[?#].*)?\/?$/i
  );
  if (urlMatch) {
    const owner = urlMatch[1];
    const repo = urlMatch[2].replace(/\.git$/i, '');
    return {
      owner,
      repo,
      fullName: `${owner}/${repo}`,
      branchFromUrl: urlMatch[3] ? decodeURIComponent(urlMatch[3]) : null,
      filePathFromUrl: urlMatch[4] ? decodeURIComponent(urlMatch[4]) : null,
    };
  }

  // Shorthand "owner/repo"
  const shortMatch = raw.replace(/\.git$/i, '').match(/^([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)$/);
  if (shortMatch) {
    return {
      owner: shortMatch[1],
      repo: shortMatch[2],
      fullName: `${shortMatch[1]}/${shortMatch[2]}`,
      branchFromUrl: null,
      filePathFromUrl: null,
    };
  }

  throw new ServiceError(
    `Invalid repository format "${raw}". Provide "owner/repo" or a GitHub URL like "https://github.com/owner/repo".`,
    400
  );
};

const getDashboardJobUrl = (jobId) => {
  const base = (process.env.FRONTEND_URL || 'http://localhost:5173')
    .split(',')[0]
    .trim()
    .replace(/\/+$/, '');
  return `${base}/jobs/${jobId}`;
};

const createJobForUser = async ({
  userId,
  githubRepoId,
  name,
  fullName,
  defaultBranch,
  isPrivate,
  htmlUrl,
  branch,
  jobType = 'CI_FIX',
  upstreamFullName,
  upstreamDefaultBranch,
  targetPrRepo,
  autoCommentIssue = true,
  autoCreateIssue = false,
  auditFocus,
  issueNumber,
  issueTitle,
  issueBody,
  issueUrl,
  autoApprovePr = false,
}) => {
  if (!githubRepoId || !name || !fullName || !branch) {
    throw new ServiceError('Missing required repository details or branch.', 400);
  }

  if (!VALID_JOB_TYPES.includes(jobType)) {
    throw new ServiceError(`Invalid jobType. Must be one of: ${VALID_JOB_TYPES.join(', ')}`, 400);
  }

  if (jobType === 'OSS_SOLVE_ISSUE' && !issueTitle && !issueBody) {
    throw new ServiceError('An issue title or description is required to solve an open-source issue.', 400);
  }

  const parsedIssueNumber =
    issueNumber !== undefined && issueNumber !== null && issueNumber !== ''
      ? parseInt(issueNumber, 10)
      : null;

  const repository = await prisma.repository.upsert({
    where: { githubRepoId },
    update: {
      name,
      fullName,
      defaultBranch: defaultBranch || 'main',
      isPrivate: !!isPrivate,
      htmlUrl: htmlUrl || `https://github.com/${fullName}`,
    },
    create: {
      userId,
      githubRepoId,
      name,
      fullName,
      defaultBranch: defaultBranch || 'main',
      isPrivate: !!isPrivate,
      htmlUrl: htmlUrl || `https://github.com/${fullName}`,
    },
  });

  const job = await prisma.job.create({
    data: {
      userId,
      repositoryId: repository.id,
      branch,
      jobType,
      status: 'QUEUED',
      upstreamFullName: upstreamFullName || null,
      upstreamDefaultBranch: upstreamDefaultBranch || null,
      targetPrRepo: targetPrRepo === 'fork' ? 'fork' : 'upstream',
      autoCommentIssue: Boolean(autoCommentIssue),
      autoCreateIssue: Boolean(autoCreateIssue),
      auditFocus: auditFocus ? String(auditFocus).slice(0, 500) : null,
      issueNumber: Number.isNaN(parsedIssueNumber) ? null : parsedIssueNumber,
      issueTitle: issueTitle ? String(issueTitle).trim() : null,
      issueBody: issueBody ? String(issueBody).trim() : null,
      issueUrl: issueUrl || null,
    },
  });

  console.log(`[JobController] Job ${job.id} (${jobType}) created in PostgreSQL with status QUEUED`);

  const queuePayload = {
    jobId: job.id,
    repositoryId: repository.id,
    branch,
    jobType,
  };
  if (autoApprovePr) {
    queuePayload.autoApprovePr = true;
  }

  await jobQueue.add('process-repo-job', queuePayload);
  console.log(`[JobController] Job ${job.id} pushed to BullMQ (Redis)`);

  return {
    message: 'Job created successfully! Agent execution has started in the background.',
    jobId: job.id,
    jobType,
    status: job.status,
    repository: fullName,
    branch,
    autoApprovePr: Boolean(autoApprovePr),
    dashboardUrl: getDashboardJobUrl(job.id),
  };
};

/**
 * High-level helper for MCP clients (e.g. DocChat AI) that report an issue discovered while reading a file.
 * Resolves GitHub repository metadata automatically and queues an OSS_SOLVE_ISSUE job anchored to the file.
 */
const createFileIssueJobFromMcp = async ({
  userId,
  repo,
  filePath,
  issueTitle,
  issueDescription,
  branch,
  lineNumbers,
  codeSnippet,
  issueNumber,
  upstreamRepo,
  targetPrRepo,
  autoCommentIssue = false,
  autoApprovePr = false,
}) => {
  const parsed = parseRepoTarget(repo);
  const resolvedFilePath = String(filePath || parsed.filePathFromUrl || '').trim();
  const cleanTitle = String(issueTitle || '').trim();
  const cleanDescription = String(issueDescription || '').trim();

  if (!cleanTitle && !cleanDescription) {
    throw new ServiceError('Provide at least issueTitle or issueDescription.', 400);
  }

  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: { id: true, username: true, githubAccessToken: true },
  });
  const token = user?.githubAccessToken;
  if (!token) {
    throw new ServiceError(
      'GitHub access token not found for this AutoOps user. Sign in once via GitHub OAuth in AutoOps AI first.',
      400
    );
  }

  let repoDetails;
  try {
    repoDetails = await getRepositoryDetails({
      token,
      owner: parsed.owner,
      repo: parsed.repo,
    });
  } catch (err) {
    const status = err?.response?.status || 502;
    const msg = err?.response?.data?.message || err.message;
    throw new ServiceError(`Could not fetch GitHub repository ${parsed.fullName}: ${msg}`, status >= 400 && status < 500 ? status : 502);
  }

  const resolvedBranch =
    String(branch || parsed.branchFromUrl || repoDetails.default_branch || 'main').trim();

  let resolvedUpstreamFullName = upstreamRepo ? parseRepoTarget(upstreamRepo).fullName : null;
  let resolvedUpstreamBranch = null;
  if (!resolvedUpstreamFullName && repoDetails.fork && repoDetails.parent) {
    resolvedUpstreamFullName = repoDetails.parent.full_name;
    resolvedUpstreamBranch = repoDetails.parent.default_branch || resolvedBranch;
  }

  const resolvedTargetPrRepo =
    targetPrRepo || (resolvedUpstreamFullName ? 'upstream' : 'fork');

  const bodySections = [];
  if (resolvedFilePath) {
    bodySections.push(`**Target File:** \`${resolvedFilePath}\``);
  }
  if (lineNumbers) {
    bodySections.push(`**Line(s):** ${String(lineNumbers).trim()}`);
  }
  if (cleanDescription) {
    bodySections.push(`### Issue Details (Reported via MCP)\n${cleanDescription}`);
  }
  if (codeSnippet) {
    bodySections.push(`### Relevant Code Snippet\n\`\`\`\n${String(codeSnippet).slice(0, 4000)}\n\`\`\``);
  }
  if (resolvedFilePath) {
    bodySections.push(
      `### Instructions\nInspect \`${resolvedFilePath}\` (and any closely related tests/callers), reproduce or verify the issue, apply a minimal clean fix, and run the repository's real checks/tests.`
    );
  }

  const finalTitle =
    cleanTitle ||
    (resolvedFilePath ? `Fix issue in ${resolvedFilePath}` : 'Fix issue reported via MCP');

  const created = await createJobForUser({
    userId,
    githubRepoId: repoDetails.id,
    name: repoDetails.name,
    fullName: repoDetails.full_name || parsed.fullName,
    defaultBranch: repoDetails.default_branch || 'main',
    isPrivate: Boolean(repoDetails.private),
    htmlUrl: repoDetails.html_url || `https://github.com/${parsed.fullName}`,
    branch: resolvedBranch,
    jobType: 'OSS_SOLVE_ISSUE',
    upstreamFullName: resolvedUpstreamFullName,
    upstreamDefaultBranch: resolvedUpstreamBranch,
    targetPrRepo: resolvedTargetPrRepo,
    autoCommentIssue: Boolean(autoCommentIssue && issueNumber),
    autoCreateIssue: false,
    issueNumber: issueNumber ?? null,
    issueTitle: finalTitle,
    issueBody: bodySections.join('\n\n'),
    issueUrl:
      issueNumber && (resolvedUpstreamFullName || repoDetails.full_name)
        ? `https://github.com/${resolvedUpstreamFullName || repoDetails.full_name}/issues/${issueNumber}`
        : null,
    autoApprovePr: Boolean(autoApprovePr),
  });

  return {
    ...created,
    filePath: resolvedFilePath || null,
    lineNumbers: lineNumbers ? String(lineNumbers).trim() : null,
    upstreamFullName: resolvedUpstreamFullName,
    nextStep: autoApprovePr
      ? `Poll get_job_status("${created.jobId}") to track fix verification, PR creation, and GitHub CI.`
      : `Poll get_job_status("${created.jobId}"). Once awaitingApproval is true, inspect the diff and call approve_job_pr("${created.jobId}") (or approve in the dashboard) to create the PR and start CI monitoring.`,
  };
};

const getJobStatusForUser = async ({ userId, jobId }) => {
  const job = await prisma.job.findFirst({
    where: { id: jobId, userId },
    include: {
      repository: {
        select: {
          githubRepoId: true,
          name: true,
          fullName: true,
          defaultBranch: true,
          isPrivate: true,
          htmlUrl: true,
        },
      },
      jobAttempts: {
        orderBy: { attemptNumber: 'asc' },
        include: {
          testRuns: true,
          aiFixes: true,
        },
      },
      ciRuns: true,
    },
  });

  if (!job) {
    throw new ServiceError('Job not found.', 404);
  }

  let logs = [];
  let ciResult = null;
  let upstreamDraft = null;
  let prApprovalDraft = null;
  try {
    const rawLogs = await redisConnection.lrange(`job:${jobId}:logs`, 0, -1);
    logs = rawLogs.map((entry) => {
      try {
        return JSON.parse(entry);
      } catch {
        return { timestamp: null, level: 'info', message: entry };
      }
    });
    if (typeof redisConnection.get === 'function') {
      const [rawCiResult, rawDraft, rawApproval] = await Promise.all([
        redisConnection.get(`job:${jobId}:ci_result`),
        redisConnection.get(`job:${jobId}:upstream_draft`),
        redisConnection.get(`job:${jobId}:pr_approval`),
      ]);
      if (rawCiResult) {
        try {
          ciResult = JSON.parse(rawCiResult);
        } catch {}
      }
      if (rawDraft) {
        try {
          upstreamDraft = JSON.parse(rawDraft);
        } catch {}
      }
      if (rawApproval) {
        try {
          const parsed = JSON.parse(rawApproval);
          const { ciStateTemplate: _internal, ...publicDraft } = parsed;
          prApprovalDraft = publicDraft;
        } catch {}
      }
    }
  } catch (redisErr) {
    console.error('[JobController] Failed to read Redis logs:', redisErr.message);
  }

  const serializedCiRuns = Array.isArray(job.ciRuns)
    ? job.ciRuns.map((run) => ({
        ...run,
        githubRunId: run.githubRunId != null ? String(run.githubRunId) : null,
      }))
    : [];

  return {
    ...job,
    ciRuns: serializedCiRuns,
    logs,
    ciResult,
    upstreamDraft,
    prApprovalDraft,
    awaitingApproval: Boolean(prApprovalDraft),
    dashboardUrl: getDashboardJobUrl(jobId),
  };
};

const getUserJobsForUser = async ({ userId, limit, status } = {}) => {
  const where = { userId };
  if (status) where.status = status;
  const query = {
    where,
    include: {
      repository: { select: { name: true, fullName: true } },
    },
    orderBy: { createdAt: 'desc' },
  };
  if (limit && Number.isFinite(Number(limit))) {
    query.take = Math.min(Math.max(parseInt(limit, 10), 1), 100);
  }
  return prisma.job.findMany(query);
};

const rerunJobForUser = async ({ userId, jobId }) => {
  const original = await prisma.job.findFirst({
    where: { id: jobId, userId },
    include: { repository: true },
  });

  if (!original) {
    throw new ServiceError('Job not found.', 404);
  }

  const newJob = await prisma.job.create({
    data: {
      userId,
      repositoryId: original.repositoryId,
      branch: original.branch,
      jobType: original.jobType || 'CI_FIX',
      status: 'QUEUED',
      upstreamFullName: original.upstreamFullName || null,
      upstreamDefaultBranch: original.upstreamDefaultBranch || null,
      targetPrRepo: original.targetPrRepo || 'upstream',
      autoCommentIssue: Boolean(original.autoCommentIssue),
      autoCreateIssue: Boolean(original.autoCreateIssue),
      auditFocus: original.auditFocus || null,
      issueNumber: original.issueNumber ?? null,
      issueTitle: original.issueTitle || null,
      issueBody: original.issueBody || null,
      issueUrl: original.issueUrl || null,
    },
  });

  console.log(`[JobController] Re-run Job ${newJob.id} (${newJob.jobType}) cloned from ${original.id}`);

  await jobQueue.add('process-repo-job', {
    jobId: newJob.id,
    repositoryId: original.repositoryId,
    branch: original.branch,
    jobType: newJob.jobType,
  });

  return {
    message: 'Pipeline re-run queued successfully!',
    jobId: newJob.id,
    rerunOfJobId: original.id,
    jobType: newJob.jobType,
    status: newJob.status,
  };
};

const publishUpstreamForUser = async ({ userId, jobId, title, body, postIssueComment }) => {
  const job = await prisma.job.findFirst({
    where: { id: jobId, userId },
    include: { repository: true },
  });

  if (!job) {
    throw new ServiceError('Job not found.', 404);
  }

  const rawDraft =
    typeof redisConnection.get === 'function'
      ? await redisConnection.get(`job:${jobId}:upstream_draft`)
      : null;
  if (!rawDraft) {
    throw new ServiceError('No pending upstream PR draft found. Wait for fork CI to pass first.', 404);
  }

  const draft = JSON.parse(rawDraft);
  if (!draft.ciPassed) {
    throw new ServiceError('Fork CI has not passed yet — cannot publish upstream PR.', 400);
  }

  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: { githubAccessToken: true },
  });
  const token = user?.githubAccessToken;
  if (!token) {
    throw new ServiceError('GitHub access token not found for this user.', 400);
  }

  const pr = await createPullRequest({
    token,
    owner: draft.upstreamOwner,
    repo: draft.upstreamRepoName,
    title: title || draft.title,
    body: body || draft.body,
    head: draft.head,
    base: draft.base,
  });

  let issueCommentUrl = null;
  const shouldComment =
    postIssueComment !== undefined ? Boolean(postIssueComment) : Boolean(draft.autoCommentIssue);

  if (shouldComment && draft.issueNumber) {
    const commentBody = (draft.issueCommentBodyTemplate || `Opened PR: {{PR_URL}}`).replace(
      '{{PR_URL}}',
      pr.html_url
    );
    try {
      const comment = await createIssueComment({
        token,
        owner: draft.upstreamOwner,
        repo: draft.upstreamRepoName,
        issueNumber: draft.issueNumber,
        body: commentBody,
      });
      issueCommentUrl = comment.html_url;
    } catch (commentErr) {
      console.warn(`[JobController] Upstream PR opened, but issue comment failed: ${commentErr.message}`);
    }
  }

  await prisma.job.update({
    where: { id: jobId },
    data: {
      prUrl: pr.html_url,
      prNumber: pr.number,
      issueCommentUrl: issueCommentUrl || job.issueCommentUrl,
    },
  });

  if (typeof redisConnection.del === 'function') {
    await redisConnection.del(`job:${jobId}:upstream_draft`);
  }
  if (typeof redisConnection.rpush === 'function') {
    await redisConnection.rpush(
      `job:${jobId}:logs`,
      JSON.stringify({
        timestamp: new Date().toISOString(),
        level: 'success',
        message: `User confirmed upstream submission — opened upstream PR ${pr.html_url}${issueCommentUrl ? ` and posted issue comment ${issueCommentUrl}` : ''}.`,
      })
    );
  }

  return {
    message: 'Upstream Pull Request published successfully!',
    prUrl: pr.html_url,
    prNumber: pr.number,
    issueCommentUrl,
  };
};

const approvePRForUser = async ({ userId, jobId, title, body, allowWithoutActions = false }) => {
  const job = await prisma.job.findFirst({
    where: { id: jobId, userId },
    include: { repository: true },
  });

  if (!job) {
    throw new ServiceError('Job not found.', 404);
  }

  const rawApproval =
    typeof redisConnection.get === 'function'
      ? await redisConnection.get(`job:${jobId}:pr_approval`)
      : null;
  if (!rawApproval) {
    throw new ServiceError('No pending Pull Request approval found for this job.', 404);
  }

  const draft = JSON.parse(rawApproval);
  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: { githubAccessToken: true },
  });
  const token = user?.githubAccessToken;
  if (!token) {
    throw new ServiceError('GitHub access token not found for this user.', 400);
  }

  if (!allowWithoutActions && typeof getActionsPermissions === 'function') {
    const actionsPerms = await getActionsPermissions({
      token,
      owner: draft.forkOwner,
      repo: draft.forkRepoName,
    });
    if (actionsPerms?.enabled === false) {
      throw new ServiceError(actionsPerms.instructions, 400, { actionsDisabled: true });
    }
  }

  const finalTitle = (title && String(title).trim()) || draft.title;
  const finalBody = body !== undefined && String(body).trim() ? String(body) : draft.body;

  const pr = await createPullRequest({
    token,
    owner: draft.forkOwner,
    repo: draft.forkRepoName,
    title: finalTitle,
    body: finalBody,
    head: draft.head,
    base: draft.base,
  });

  await prisma.job.update({
    where: { id: jobId },
    data: {
      prUrl: pr.html_url,
      prNumber: pr.number,
      prBranch: draft.head,
      status: 'CI_RUNNING',
    },
  });

  const baseTemplate = draft.ciStateTemplate || {
    jobId,
    repositoryId: draft.repositoryId,
    branch: draft.base,
    prOwner: draft.forkOwner,
    prRepoName: draft.forkRepoName,
    fixBranch: draft.head,
    baseSha: draft.baseSha,
    currentSha: draft.commitSha,
    roundsUsed: 0,
    seenFingerprints: [],
    rerunRunIds: [],
  };

  const ciState = {
    ...baseTemplate,
    prNumber: pr.number,
    prUrl: pr.html_url,
    upstreamDraft: baseTemplate.upstreamDraft
      ? {
          ...baseTemplate.upstreamDraft,
          forkPrUrl: pr.html_url,
          forkPrNumber: pr.number,
        }
      : null,
    ownRepoIssueComment: baseTemplate.ownRepoIssueComment
      ? {
          owner: baseTemplate.ownRepoIssueComment.owner,
          repo: baseTemplate.ownRepoIssueComment.repo,
          issueNumber: baseTemplate.ownRepoIssueComment.issueNumber,
          body: (baseTemplate.ownRepoIssueComment.bodyTemplate || baseTemplate.ownRepoIssueComment.body || '').replace(
            '{{PR_URL}}',
            pr.html_url
          ),
        }
      : null,
    startedAtMs: Date.now(),
  };

  if (typeof redisConnection.del === 'function') {
    await redisConnection.del(`job:${jobId}:pr_approval`);
  }
  if (typeof redisConnection.set === 'function') {
    await redisConnection.set(`job:${jobId}:ci_state`, JSON.stringify(ciState), 'EX', CI_STATE_TTL_SECONDS);
  }
  if (typeof redisConnection.rpush === 'function') {
    await redisConnection.rpush(
      `job:${jobId}:logs`,
      JSON.stringify({
        timestamp: new Date().toISOString(),
        level: 'success',
        message: `User approved Pull Request creation — opened ${pr.html_url}. Starting automated GitHub CI monitoring...`,
      })
    );
  }

  await jobQueue.add(
    'poll-ci',
    { jobId, state: ciState },
    { delay: 15000, jobId: `poll-ci-${jobId}-approved-${Date.now()}` }
  );

  return {
    message: 'Pull Request approved and created! Automated CI monitoring has started.',
    prUrl: pr.html_url,
    prNumber: pr.number,
    status: 'CI_RUNNING',
  };
};

const rejectPRForUser = async ({ userId, jobId, reason }) => {
  const job = await prisma.job.findFirst({
    where: { id: jobId, userId },
  });

  if (!job) {
    throw new ServiceError('Job not found.', 404);
  }

  const rawApproval =
    typeof redisConnection.get === 'function'
      ? await redisConnection.get(`job:${jobId}:pr_approval`)
      : null;
  if (!rawApproval) {
    throw new ServiceError('No pending Pull Request approval found for this job.', 404);
  }

  if (typeof redisConnection.del === 'function') {
    await redisConnection.del(`job:${jobId}:pr_approval`);
  }

  await prisma.job.update({
    where: { id: jobId },
    data: { status: 'CANCELLED', completedAt: new Date() },
  });

  if (typeof redisConnection.rpush === 'function') {
    const suffix = reason ? ` (Reason: ${String(reason).slice(0, 200)})` : '';
    await redisConnection.rpush(
      `job:${jobId}:logs`,
      JSON.stringify({
        timestamp: new Date().toISOString(),
        level: 'warning',
        message: `User declined Pull Request creation${suffix} — job cancelled without creating a PR.`,
      })
    );
  }

  return {
    message: 'Pull Request creation rejected. Job cancelled without creating a PR.',
    status: 'CANCELLED',
  };
};

module.exports = {
  ServiceError,
  VALID_JOB_TYPES,
  parseRepoTarget,
  getDashboardJobUrl,
  createJobForUser,
  createFileIssueJobFromMcp,
  getJobStatusForUser,
  getUserJobsForUser,
  rerunJobForUser,
  approvePRForUser,
  rejectPRForUser,
  publishUpstreamForUser,
};
