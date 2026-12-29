import { apiClient } from './client';

/**
 * Create a new job (CI Fix, Open-Source Issue Solver, or Open-Source Issue Finder)
 * @param {Object} repoData - The repository data from GitHub API
 * @param {string} branch - The branch to clone/analyze
 * @param {Object} extraOptions - Optional OSS contribution parameters
 */
export const createJob = async (repoData, branch, extraOptions = {}) => {
  const payload = {
    githubRepoId: repoData.id || repoData.githubRepoId,
    name: repoData.name,
    fullName: repoData.fullName,
    defaultBranch: repoData.defaultBranch || 'main',
    isPrivate: Boolean(repoData.private ?? repoData.isPrivate),
    htmlUrl: repoData.url || repoData.htmlUrl || `https://github.com/${repoData.fullName}`,
    branch,
    ...extraOptions,
  };

  const response = await apiClient.post('/jobs', payload);
  return response.data;
};

/**
 * Get all jobs for the logged-in user
 */
export const getUserJobs = async () => {
  const response = await apiClient.get('/jobs');
  return response.data;
};

/**
 * Get live status of a single job
 * @param {string} jobId
 */
export const getJobStatus = async (jobId) => {
  const response = await apiClient.get(`/jobs/${jobId}`);
  return response.data;
};

/**
 * Re-run an existing job with the exact same configuration
 * @param {string} jobId
 */
export const rerunJob = async (jobId) => {
  const response = await apiClient.post(`/jobs/${jobId}/rerun`);
  return response.data;
};

/**
 * Human-in-the-Loop: Approve creating the PR after bug resolution (starts automated CI watch)
 * @param {string} jobId
 * @param {Object} options - Optional edited { title, body, allowWithoutActions }
 */
export const approveJobPR = async (jobId, options = {}) => {
  const response = await apiClient.post(`/jobs/${jobId}/approve-pr`, options);
  return response.data;
};

/**
 * Human-in-the-Loop: Reject creating the PR and cancel the job cleanly
 * @param {string} jobId
 * @param {Object} options - Optional { reason }
 */
export const rejectJobPR = async (jobId, options = {}) => {
  const response = await apiClient.post(`/jobs/${jobId}/reject-pr`, options);
  return response.data;
};

/**
 * Confirm and publish upstream PR (+ optional upstream issue comment) after fork CI passes
 * @param {string} jobId
 * @param {Object} options
 */
export const publishUpstreamPR = async (jobId, options = {}) => {
  const response = await apiClient.post(`/jobs/${jobId}/publish-upstream`, options);
  return response.data;
};
