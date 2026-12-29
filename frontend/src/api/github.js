import { apiClient } from './client';

/**
 * Fetch a page of repositories for the authenticated user.
 * Supports pagination and optional search query.
 */
export const getRepositories = async ({ page = 1, search = '', perPage = 5 }) => {
  const params = new URLSearchParams({ page, perPage });
  if (search) params.append('search', search);
  const res = await apiClient.get(`/github/repos?${params.toString()}`);
  return res.data;
};

/**
 * Fetch the user's forked repositories enriched with upstream parent info.
 */
export const getForkedRepositories = async ({ search = '' } = {}) => {
  const params = new URLSearchParams();
  if (search) params.append('search', search);
  const query = params.toString();
  const res = await apiClient.get(`/github/forks${query ? `?${query}` : ''}`);
  return res.data;
};

/**
 * Fetch branches for a specific repository.
 */
export const getBranches = async (owner, repoName) => {
  const res = await apiClient.get(`/github/repos/${owner}/${repoName}/branches`);
  return res.data;
};

/**
 * Fetch open issues from the upstream (parent) repository of a fork (or the repo itself).
 */
export const getUpstreamIssues = async (owner, repoName, { search = '', page = 1 } = {}) => {
  const params = new URLSearchParams({ page });
  if (search) params.append('search', search);
  const res = await apiClient.get(
    `/github/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repoName)}/upstream-issues?${params.toString()}`
  );
  return res.data;
};

/**
 * Raise/create a GitHub issue on the specified repository.
 */
export const createGitHubIssue = async (owner, repoName, { title, body, labels, jobId, issueIndex }) => {
  const res = await apiClient.post(
    `/github/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repoName)}/issues`,
    { title, body, labels, jobId, issueIndex }
  );
  return res.data;
};
