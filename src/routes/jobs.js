const express = require('express');
const router = express.Router();
const jobController = require('../controllers/jobController');
const { verifyToken } = require('../middlewares/authMiddleware');
const { userApiLimiter } = require('../middlewares/rateLimiter');

// All job routes require the user to be logged in
router.use(verifyToken);

// Apply our Redis user-based rate limiter to all job routes
router.use(userApiLimiter);

// POST /api/jobs        → Create a new job (User clicks "Start Analysis")
router.post('/', jobController.createJob);

// GET  /api/jobs        → Get all jobs for the logged-in user
router.get('/', jobController.getUserJobs);

// GET  /api/jobs/:jobId       → Get the live status of a single job
router.get('/:jobId', jobController.getJobStatus);

// POST /api/jobs/:jobId/rerun → Re-run an existing job with the same configuration
router.post('/:jobId/rerun', jobController.rerunJob);

// POST /api/jobs/:jobId/approve-pr → Human-in-the-loop: user approves creating the PR and starting CI watch
router.post('/:jobId/approve-pr', jobController.approvePR);

// POST /api/jobs/:jobId/reject-pr → Human-in-the-loop: user declines PR creation and cancels the job
router.post('/:jobId/reject-pr', jobController.rejectPR);

// POST /api/jobs/:jobId/publish-upstream → User confirms publishing upstream PR & optional issue comment after fork CI passes
router.post('/:jobId/publish-upstream', jobController.publishUpstream);

module.exports = router;
