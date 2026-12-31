const axios = require('axios');
const prisma = require('../utils/prismaClient');
const githubService = require('../services/githubService');
const { getClearCookieOptions } = require('./authController');

// Helper function to handle GitHub API requests and handle 401s
const fetchFromGitHub = async (url, token, req, res) => {
  try {
    const response = await axios.get(url, {
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: 'application/vnd.github.v3+json',
      },
    });
    return response.data;
  } catch (error) {
    if (error.response && error.response.status === 401) {
      // Token is invalid/expired. Log the user out immediately.
      res.clearCookie('refreshToken', getClearCookieOptions(req));
      return res.status(401).json({
        error: 'GitHub token expired or invalid. Please log in again.',
        code: 'GITHUB_TOKEN_INVALID',
      });
    }
    throw error;
  }
};

const getUserGitHubToken = async (userId) => {
  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: { githubAccessToken: true },
  });
  return user?.githubAccessToken || null;
};

const getRepositories = async (req, res) => {
  try {
    const { userId } = req.user;
    const page = parseInt(req.query.page, 10) || 1;
    const perPage = parseInt(req.query.perPage, 10) || 5;

    const token = await getUserGitHubToken(userId);
    if (!token) {
      return res.status(400).json({ error: 'GitHub access token not found for this user.' });
    }

    // Sort by updated time, descending to show recent repos first
    const url = `https://api.github.com/user/repos?sort=updated&direction=desc&per_page=${perPage}&page=${page}`;
    const repos = await fetchFromGitHub(url, token, req, res);
    if (res.headersSent) return;

    // Filter by search term if provided
    const search = req.query.search;
    let filteredRepos = repos;
    if (search) {
      const lowerSearch = search.toLowerCase();
      filteredRepos = repos.filter((repo) =>
        repo.name.toLowerCase().includes(lowerSearch) ||
        repo.full_name.toLowerCase().includes(lowerSearch) ||
        (repo.description && repo.description.toLowerCase().includes(lowerSearch))
      );
    }

    // Map to just the fields we care about for the frontend
    const sanitizedRepos = filteredRepos.map((repo) => ({
      id: repo.id,
      name: repo.name,
      fullName: repo.full_name,
      description: repo.description,
      private: repo.private,
      isFork: Boolean(repo.fork),
      url: repo.html_url,
      language: repo.language,
      updatedAt: repo.updated_at,
      defaultBranch: repo.default_branch,
      owner: repo.owner.login,
      stargazersCount: repo.stargazers_count || 0,
      openIssuesCount: repo.open_issues_count || 0,
    }));

    res.json(sanitizedRepos);
  } catch (error) {
    console.error('Error fetching repositories:', error);
    res.status(500).json({ error: 'Failed to fetch repositories from GitHub.' });
  }
};

const getForkedRepositories = async (req, res) => {
  try {
    const { userId } = req.user;
    const search = (req.query.search || '').trim().toLowerCase();

    const token = await getUserGitHubToken(userId);
    if (!token) {
      return res.status(400).json({ error: 'GitHub access token not found for this user.' });
    }

    const url = `https://api.github.com/user/repos?sort=updated&direction=desc&per_page=100&type=owner`;
    const repos = await fetchFromGitHub(url, token, req, res);
    if (res.headersSent) return;

    let forked = repos.filter((repo) => repo.fork === true);

    if (search) {
      forked = forked.filter((repo) =>
        repo.name.toLowerCase().includes(search) ||
        repo.full_name.toLowerCase().includes(search) ||
        (repo.description && repo.description.toLowerCase().includes(search))
      );
    }

    // Enrich top 20 forks with upstream parent details via GET /repos/:owner/:repo
    const cappedForks = forked.slice(0, 20);
    const enriched = await Promise.all(
      cappedForks.map(async (repo) => {
        let parent = null;
        try {
          const fullDetails = await githubService.getRepositoryDetails({
            token,
            owner: repo.owner.login,
            repo: repo.name,
          });
          if (fullDetails.parent) {
            parent = {
              id: fullDetails.parent.id,
              name: fullDetails.parent.name,
              fullName: fullDetails.parent.full_name,
              owner: fullDetails.parent.owner?.login,
              description: fullDetails.parent.description,
              defaultBranch: fullDetails.parent.default_branch,
              url: fullDetails.parent.html_url,
              openIssuesCount: fullDetails.parent.open_issues_count || 0,
              stargazersCount: fullDetails.parent.stargazers_count || 0,
            };
          }
        } catch (err) {
          console.warn(`[GitHubController] Could not fetch parent for ${repo.full_name}:`, err.message);
        }

        return {
          id: repo.id,
          name: repo.name,
          fullName: repo.full_name,
          description: repo.description || parent?.description || '',
          private: repo.private,
          isFork: true,
          url: repo.html_url,
          language: repo.language,
          updatedAt: repo.updated_at,
          defaultBranch: repo.default_branch,
          owner: repo.owner.login,
          openIssuesCount: repo.open_issues_count || 0,
          parent,
        };
      })
    );

    res.json(enriched);
  } catch (error) {
    console.error('Error fetching forked repositories:', error);
    res.status(500).json({ error: 'Failed to fetch forked repositories from GitHub.' });
  }
};

const getUpstreamIssues = async (req, res) => {
  try {
    const { userId } = req.user;
    const { owner, repoName } = req.params;
    const page = parseInt(req.query.page, 10) || 1;
    const search = (req.query.search || '').trim().toLowerCase();

    if (!owner || !repoName) {
      return res.status(400).json({ error: 'Owner and repository name are required.' });
    }

    const token = await getUserGitHubToken(userId);
    if (!token) {
      return res.status(400).json({ error: 'GitHub access token not found for this user.' });
    }

    let repoDetails;
    try {
      repoDetails = await githubService.getRepositoryDetails({ token, owner, repo: repoName });
    } catch (error) {
      if (error.response?.status === 401) {
        res.clearCookie('refreshToken', getClearCookieOptions(req));
        return res.status(401).json({
          error: 'GitHub token expired or invalid. Please log in again.',
          code: 'GITHUB_TOKEN_INVALID',
        });
      }
      throw error;
    }

    // Resolve the upstream repository where open issues live:
    // Prefer immediate parent when issues are enabled; fall back to root source for fork-of-fork repos
    let targetRepo = repoDetails;
    if (repoDetails.fork) {
      if (repoDetails.parent && repoDetails.parent.has_issues !== false) {
        targetRepo = repoDetails.parent;
      } else if (repoDetails.source && repoDetails.source.has_issues !== false) {
        targetRepo = repoDetails.source;
      } else if (repoDetails.parent) {
        targetRepo = repoDetails.parent;
      }
    }

    const targetOwner = targetRepo.owner.login;
    const targetName = targetRepo.name;
    const issuesDisabled = targetRepo.has_issues === false;

    const rawIssues = issuesDisabled
      ? []
      : await githubService.getRepositoryIssues({
          token,
          owner: targetOwner,
          repo: targetName,
          state: 'open',
          page,
          perPage: 100,
        });

    let sanitizedIssues = rawIssues.map((issue) => ({
      id: issue.id,
      number: issue.number,
      title: issue.title,
      body: issue.body || '',
      state: issue.state,
      url: issue.html_url,
      author: issue.user?.login || 'unknown',
      authorAvatar: issue.user?.avatar_url || null,
      commentsCount: issue.comments || 0,
      createdAt: issue.created_at,
      updatedAt: issue.updated_at,
      labels: (issue.labels || []).map((l) => ({
        name: typeof l === 'string' ? l : l.name,
        color: typeof l === 'string' ? '64748b' : l.color || '64748b',
      })),
    }));

    if (search) {
      sanitizedIssues = sanitizedIssues.filter(
        (issue) =>
          issue.title.toLowerCase().includes(search) ||
          issue.body.toLowerCase().includes(search) ||
          String(issue.number).includes(search) ||
          issue.labels.some((l) => l.name.toLowerCase().includes(search))
      );
    }

    res.json({
      fork: {
        id: repoDetails.id,
        owner: repoDetails.owner.login,
        name: repoDetails.name,
        fullName: repoDetails.full_name,
        defaultBranch: repoDetails.default_branch,
        url: repoDetails.html_url,
        isFork: Boolean(repoDetails.fork),
      },
      upstream: {
        id: targetRepo.id,
        owner: targetOwner,
        name: targetName,
        fullName: targetRepo.full_name,
        defaultBranch: targetRepo.default_branch,
        url: targetRepo.html_url,
        description: targetRepo.description || '',
        openIssuesCount: targetRepo.open_issues_count || 0,
        stargazersCount: targetRepo.stargazers_count || 0,
        hasIssues: !issuesDisabled,
      },
      issuesDisabled,
      issues: sanitizedIssues,
    });
  } catch (error) {
    const status = error?.response?.status;
    const ghMessage = error?.response?.data?.message;
    console.error('Error fetching upstream issues:', status, ghMessage || error.message);
    res.status(status && status >= 400 && status < 500 ? status : 500).json({
      error: ghMessage
        ? `GitHub API error (${status}): ${ghMessage}`
        : 'Failed to fetch issues from upstream repository.',
    });
  }
};

const createGitHubIssue = async (req, res) => {
  try {
    const { userId } = req.user;
    const { owner, repoName } = req.params;
    const { title, body, labels, jobId, issueIndex } = req.body;

    if (!owner || !repoName || !title || !body) {
      return res.status(400).json({ error: 'Owner, repoName, title, and body are required.' });
    }

    const token = await getUserGitHubToken(userId);
    if (!token) {
      return res.status(400).json({ error: 'GitHub access token not found for this user.' });
    }

    let created;
    try {
      created = await githubService.createIssue({
        token,
        owner,
        repo: repoName,
        title: title.trim(),
        body: body.trim(),
        labels: Array.isArray(labels) ? labels : undefined,
      });
    } catch (error) {
      // Retry without labels if user doesn't have triage permission on upstream repo
      if (error.response?.status === 422 && Array.isArray(labels) && labels.length > 0) {
        created = await githubService.createIssue({
          token,
          owner,
          repo: repoName,
          title: title.trim(),
          body: body.trim(),
        });
      } else if (error.response?.status === 401) {
        res.clearCookie('refreshToken', getClearCookieOptions(req));
        return res.status(401).json({
          error: 'GitHub token expired or invalid. Please log in again.',
          code: 'GITHUB_TOKEN_INVALID',
        });
      } else {
        throw error;
      }
    }

    // Persist the created issue URL back onto the Job record if jobId is supplied
    if (jobId) {
      const existingJob = await prisma.job.findFirst({
        where: { id: jobId, userId },
      });

      if (existingJob) {
        const updateData = {};
        if (!existingJob.issueUrl) {
          updateData.issueUrl = created.html_url;
          updateData.issueNumber = created.number;
          updateData.issueTitle = created.title;
        }
        if (Array.isArray(existingJob.discoveredIssues) && typeof issueIndex === 'number') {
          const updatedList = existingJob.discoveredIssues.map((item, idx) =>
            idx === issueIndex
              ? { ...item, raisedUrl: created.html_url, raisedNumber: created.number, raisedRepo: `${owner}/${repoName}` }
              : item
          );
          updateData.discoveredIssues = updatedList;
        }
        if (Object.keys(updateData).length > 0) {
          await prisma.job.update({
            where: { id: existingJob.id },
            data: updateData,
          });
        }
      }
    }

    res.status(201).json({
      number: created.number,
      title: created.title,
      url: created.html_url,
      state: created.state,
    });
  } catch (error) {
    console.error('Error creating GitHub issue:', error?.response?.data || error.message);
    const ghMessage = error?.response?.data?.message;
    res.status(error?.response?.status || 500).json({
      error: ghMessage ? `GitHub API error: ${ghMessage}` : 'Failed to create GitHub issue.',
    });
  }
};

const getBranches = async (req, res) => {
  try {
    const { userId } = req.user;
    const { owner, repoName } = req.params;

    if (!owner || !repoName) {
      return res.status(400).json({ error: 'Owner and repository name are required.' });
    }

    const token = await getUserGitHubToken(userId);
    if (!token) {
      return res.status(400).json({ error: 'GitHub access token not found for this user.' });
    }

    const url = `https://api.github.com/repos/${owner}/${repoName}/branches?per_page=100`;
    const branches = await fetchFromGitHub(url, token, req, res);
    if (res.headersSent) return;

    const sanitizedBranches = branches.map((branch) => ({
      name: branch.name,
      commitSha: branch.commit.sha,
    }));

    res.json(sanitizedBranches);
  } catch (error) {
    console.error('Error fetching branches:', error);
    res.status(500).json({ error: 'Failed to fetch branches from GitHub.' });
  }
};

module.exports = {
  getRepositories,
  getForkedRepositories,
  getUpstreamIssues,
  createGitHubIssue,
  getBranches,
};
