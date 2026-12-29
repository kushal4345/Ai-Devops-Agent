const express = require('express');
const router = express.Router();
const githubController = require('../controllers/githubController');
const { verifyToken } = require('../middlewares/authMiddleware');

// All GitHub routes require the user to be authenticated
router.use(verifyToken);

router.get('/repos', githubController.getRepositories);
router.get('/forks', githubController.getForkedRepositories);
router.get('/repos/:owner/:repoName/branches', githubController.getBranches);
router.get('/repos/:owner/:repoName/upstream-issues', githubController.getUpstreamIssues);
router.post('/repos/:owner/:repoName/issues', githubController.createGitHubIssue);

module.exports = router;
