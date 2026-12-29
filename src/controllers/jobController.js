const prisma = require('../utils/prismaClient');
const { jobQueue, redisConnection } = require('../workers/jobQueue');
const { createPullRequest, createIssueComment } = require('../services/githubService');

const VALID_JOB_TYPES = ['CI_FIX', 'OSS_SOLVE_ISSUE', 'OSS_FIND_ISSUE'];

// POST /api/jobs
// Called when the user starts CI analysis, OSS issue solving, or OSS issue discovery
const createJob = async (req, res) => {
  const {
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
  } = req.body;
  const userId = req.user.userId; // Comes from verifyToken middleware

  // --- Validation ---
  if (!githubRepoId || !name || !fullName || !branch) {
    return res.status(400).json({ error: 'Missing required repository details or branch.' });
  }

  if (!VALID_JOB_TYPES.includes(jobType)) {
    return res.status(400).json({ error: `Invalid jobType. Must be one of: ${VALID_JOB_TYPES.join(', ')}` });
  }

  if (jobType === 'OSS_SOLVE_ISSUE' && !issueTitle && !issueBody) {
    return res.status(400).json({ error: 'An issue title or description is required to solve an open-source issue.' });
  }

  const parsedIssueNumber =
    issueNumber !== undefined && issueNumber !== null && issueNumber !== ''
      ? parseInt(issueNumber, 10)
      : null;

  try {
    // Step 1: Upsert the repository in PostgreSQL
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

    // Step 2: Create the Job record in PostgreSQL with status QUEUED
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

    // Step 3: Push the job into Redis via BullMQ
    await jobQueue.add('process-repo-job', {
      jobId: job.id,
      repositoryId: repository.id,
      branch,
      jobType,
    });

    console.log(`[JobController] Job ${job.id} pushed to BullMQ (Redis)`);

    // Step 4: Respond immediately to the user with the jobId
    return res.status(201).json({
      message: 'Job created successfully! Agent execution has started in the background.',
      jobId: job.id,
      jobType,
      status: job.status,
    });
  } catch (err) {
    console.error('[JobController] Error creating job:', err);
    return res.status(500).json({ error: 'Failed to create job.' });
  }
};

// GET /api/jobs/:jobId
// Called by the frontend to check the current status of a job
const getJobStatus = async (req, res) => {
  const { jobId } = req.params;
  const userId = req.user.userId;

  try {
    const job = await prisma.job.findFirst({
      where: { id: jobId, userId }, // Only allow users to see their own jobs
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
      return res.status(404).json({ error: 'Job not found.' });
    }

    let logs = [];
    let ciResult = null;
    let upstreamDraft = null;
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
        const [rawCiResult, rawDraft] = await Promise.all([
          redisConnection.get(`job:${jobId}:ci_result`),
          redisConnection.get(`job:${jobId}:upstream_draft`),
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
      }
    } catch (redisErr) {
      console.error('[JobController] Failed to read Redis logs:', redisErr.message);
    }

    // Convert Prisma BigInt githubRunId to string so Express res.json() never throws on BigInt serialization
    const serializedCiRuns = Array.isArray(job.ciRuns)
      ? job.ciRuns.map((run) => ({
          ...run,
          githubRunId: run.githubRunId != null ? String(run.githubRunId) : null,
        }))
      : [];

    return res.json({ ...job, ciRuns: serializedCiRuns, logs, ciResult, upstreamDraft });
  } catch (err) {
    console.error('[JobController] Error fetching job status:', err);
    return res.status(500).json({ error: 'Failed to fetch job status.' });
  }
};

// GET /api/jobs
// Get all jobs for the logged-in user
const getUserJobs = async (req, res) => {
  const userId = req.user.userId;

  try {
    const jobs = await prisma.job.findMany({
      where: { userId },
      include: {
        repository: { select: { name: true, fullName: true } },
      },
      orderBy: { createdAt: 'desc' }, // Most recent jobs first
    });

    return res.json(jobs);
  } catch (err) {
    console.error('[JobController] Error fetching jobs:', err);
    return res.status(500).json({ error: 'Failed to fetch jobs.' });
  }
};

// POST /api/jobs/:jobId/rerun
// Clone an existing job's full configuration into a fresh QUEUED pipeline run
const rerunJob = async (req, res) => {
  const { jobId } = req.params;
  const userId = req.user.userId;

  try {
    const original = await prisma.job.findFirst({
      where: { id: jobId, userId },
      include: { repository: true },
    });

    if (!original) {
      return res.status(404).json({ error: 'Job not found.' });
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

    return res.status(201).json({
      message: 'Pipeline re-run queued successfully!',
      jobId: newJob.id,
      rerunOfJobId: original.id,
      jobType: newJob.jobType,
      status: newJob.status,
    });
  } catch (err) {
    console.error('[JobController] Error re-running job:', err);
    return res.status(500).json({ error: 'Failed to re-run pipeline.' });
  }
};

// POST /api/jobs/:jobId/publish-upstream
// Item 21: Explicitly confirm and publish an upstream PR (and optional upstream issue comment)
// ONLY after fork CI has passed and the user approves.
const publishUpstream = async (req, res) => {
  const { jobId } = req.params;
  const userId = req.user.userId;
  const { title, body, postIssueComment } = req.body || {};

  try {
    const job = await prisma.job.findFirst({
      where: { id: jobId, userId },
      include: { repository: true },
    });

    if (!job) {
      return res.status(404).json({ error: 'Job not found.' });
    }

    const rawDraft =
      typeof redisConnection.get === 'function'
        ? await redisConnection.get(`job:${jobId}:upstream_draft`)
        : null;
    if (!rawDraft) {
      return res.status(404).json({
        error: 'No pending upstream PR draft found. Wait for fork CI to pass first.',
      });
    }

    const draft = JSON.parse(rawDraft);
    if (!draft.ciPassed) {
      return res.status(400).json({
        error: 'Fork CI has not passed yet — cannot publish upstream PR.',
      });
    }

    const user = await prisma.user.findUnique({
      where: { id: userId },
      select: { githubAccessToken: true },
    });
    const token = user?.githubAccessToken;
    if (!token) {
      return res.status(400).json({ error: 'GitHub access token not found for this user.' });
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

    return res.status(201).json({
      message: 'Upstream Pull Request published successfully!',
      prUrl: pr.html_url,
      prNumber: pr.number,
      issueCommentUrl,
    });
  } catch (err) {
    console.error('[JobController] Error publishing upstream PR:', err);
    return res.status(500).json({
      error: err?.response?.data?.message || 'Failed to publish upstream Pull Request.',
    });
  }
};

module.exports = { createJob, getJobStatus, getUserJobs, rerunJob, publishUpstream };
