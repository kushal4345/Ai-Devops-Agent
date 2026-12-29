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
  const { data } = await axios.post(
    `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/pulls`,
    { title, body, head, base },
    { headers: githubHeaders(token) }
  );
  return data;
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

module.exports = {
  getAccessToken,
  getUserProfile,
  getRepositoryDetails,
  getRepositoryIssues,
  createPullRequest,
  createIssueComment,
  createIssue,
};
