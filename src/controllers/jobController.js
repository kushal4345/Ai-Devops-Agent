const {
  ServiceError,
  createJobForUser,
  getJobStatusForUser,
  getUserJobsForUser,
  rerunJobForUser,
  approvePRForUser,
  rejectPRForUser,
  publishUpstreamForUser,
} = require('../services/jobService');

const handleError = (res, err, fallbackMessage, logLabel) => {
  if (err instanceof ServiceError) {
    return res.status(err.statusCode).json({ error: err.message, ...err.extras });
  }
  console.error(`[JobController] ${logLabel}:`, err);
  return res.status(500).json({
    error: err?.response?.data?.message || fallbackMessage,
  });
};

// POST /api/jobs
const createJob = async (req, res) => {
  try {
    const result = await createJobForUser({
      ...(req.body || {}),
      userId: req.user.userId,
    });
    return res.status(201).json({
      message: result.message,
      jobId: result.jobId,
      jobType: result.jobType,
      status: result.status,
    });
  } catch (err) {
    return handleError(res, err, 'Failed to create job.', 'Error creating job');
  }
};

// GET /api/jobs/:jobId
const getJobStatus = async (req, res) => {
  try {
    const result = await getJobStatusForUser({
      userId: req.user.userId,
      jobId: req.params.jobId,
    });
    return res.json(result);
  } catch (err) {
    return handleError(res, err, 'Failed to fetch job status.', 'Error fetching job status');
  }
};

// GET /api/jobs
const getUserJobs = async (req, res) => {
  try {
    const jobs = await getUserJobsForUser({ userId: req.user.userId });
    return res.json(jobs);
  } catch (err) {
    return handleError(res, err, 'Failed to fetch jobs.', 'Error fetching jobs');
  }
};

// POST /api/jobs/:jobId/rerun
const rerunJob = async (req, res) => {
  try {
    const result = await rerunJobForUser({
      userId: req.user.userId,
      jobId: req.params.jobId,
    });
    return res.status(201).json(result);
  } catch (err) {
    return handleError(res, err, 'Failed to re-run pipeline.', 'Error re-running job');
  }
};

// POST /api/jobs/:jobId/publish-upstream
const publishUpstream = async (req, res) => {
  try {
    const result = await publishUpstreamForUser({
      userId: req.user.userId,
      jobId: req.params.jobId,
      ...(req.body || {}),
    });
    return res.status(201).json(result);
  } catch (err) {
    return handleError(res, err, 'Failed to publish upstream Pull Request.', 'Error publishing upstream PR');
  }
};

// POST /api/jobs/:jobId/approve-pr
const approvePR = async (req, res) => {
  try {
    const result = await approvePRForUser({
      userId: req.user.userId,
      jobId: req.params.jobId,
      ...(req.body || {}),
    });
    return res.status(201).json(result);
  } catch (err) {
    return handleError(res, err, 'Failed to create Pull Request after approval.', 'Error approving PR');
  }
};

// POST /api/jobs/:jobId/reject-pr
const rejectPR = async (req, res) => {
  try {
    const result = await rejectPRForUser({
      userId: req.user.userId,
      jobId: req.params.jobId,
      ...(req.body || {}),
    });
    return res.status(200).json(result);
  } catch (err) {
    return handleError(res, err, 'Failed to reject Pull Request.', 'Error rejecting PR');
  }
};

module.exports = { createJob, getJobStatus, getUserJobs, rerunJob, approvePR, rejectPR, publishUpstream };
