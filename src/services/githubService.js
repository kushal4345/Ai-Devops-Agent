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

const githubHeaders = (token) => ({
  Authorization: `Bearer ${token}`,
  Accept: 'application/vnd.github.v3+json',
});

const getRepositoryDetails = async ({ token, owner, repo }) => {
  const { data } = await axios.get(
    `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`,
    { headers: githubHeaders(token) }
  );
  return data;
};

const getRepositoryIssues = async ({ token, owner, repo, state = 'open', page = 1, perPage = 30 }) => {
  const { data } = await axios.get(
    `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/issues`,
    {
      params: {
        state,
        sort: 'updated',
        direction: 'desc',
        per_page: perPage,
        page,
      },
      headers: githubHeaders(token),
    }
  );

  // GitHub's /issues endpoint includes pull requests — filter them out
  return data.filter((item) => !item.pull_request);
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
