const axios = require('axios');
const { McpServer } = require('@modelcontextprotocol/sdk/server/mcp.js');
const { z } = require('zod');
const prisma = require('../utils/prismaClient');
const {
  ServiceError,
  createFileIssueJobFromMcp,
  getJobStatusForUser,
  getUserJobsForUser,
  approvePRForUser,
  rejectPRForUser,
  publishUpstreamForUser,
} = require('../services/jobService');

const jsonContent = (data) => ({
  content: [
    {
      type: 'text',
      text: JSON.stringify(data, null, 2),
    },
  ],
});

const errorContent = (err) => {
  const payload =
    err instanceof ServiceError
      ? { error: err.message, statusCode: err.statusCode, ...err.extras }
      : { error: err?.response?.data?.message || err?.message || 'Unexpected MCP tool error' };
  return {
    isError: true,
    content: [
      {
        type: 'text',
        text: JSON.stringify(payload, null, 2),
      },
    ],
  };
};

/**
 * Create a scoped AutoOps AI MCP Server instance bound to a specific authenticated AutoOps user.
 */
const createAutoOpsMcpServer = ({ userId, username = null }) => {
  const server = new McpServer({
    name: 'autoops-ai',
    version: '1.0.0',
  });

  // 1. solve_file_issue — Primary tool for DocChat AI & external MCP clients
  server.registerTool(
    'solve_file_issue',
    {
      title: 'Solve Issue in Repository File & Create PR',
      description:
        'Send a bug or issue found while reading a file (e.g. from DocChat AI) to AutoOps AI. AutoOps clones the repo in an isolated sandbox, fixes the issue in the target file, runs real verification checks, pushes a branch, and either pauses for PR approval (default, approvable via approve_job_pr or the AutoOps UI) or creates the PR and watches GitHub CI automatically if autoApprovePr is true.',
      inputSchema: {
        repo: z
          .string()
          .min(1)
          .describe(
            'GitHub repository ("owner/repo" or full GitHub URL, including blob URLs like "https://github.com/owner/repo/blob/main/src/file.js").'
          ),
        filePath: z
          .string()
          .optional()
          .describe('Path of the file in the repository where the issue was found (optional if repo is a GitHub blob URL).'),
        issueTitle: z.string().min(1).describe('Short, clear title describing the issue to fix.'),
        issueDescription: z
          .string()
          .min(1)
          .describe('Detailed description of the bug/issue found in the file, expected vs actual behavior, and what needs to be fixed.'),
        branch: z.string().optional().describe('Target branch name (defaults to the repository default branch or blob URL branch).'),
        lineNumbers: z.string().optional().describe('Optional line number or range where the issue occurs (e.g. "42-58").'),
        codeSnippet: z.string().optional().describe('Optional relevant code excerpt from the file.'),
        issueNumber: z.number().int().positive().optional().describe('Optional linked GitHub issue number.'),
        upstreamRepo: z
          .string()
          .optional()
          .describe('Optional upstream repository ("upstream-owner/repo") if fixing a forked repo.'),
        targetPrRepo: z
          .enum(['fork', 'upstream'])
          .optional()
          .describe('Where the final PR should target ("fork" or "upstream"). Defaults to "fork" for own repos and "upstream" for forks.'),
        autoCommentIssue: z
          .boolean()
          .optional()
          .default(false)
          .describe('Whether to post a comment on the linked GitHub issue after CI passes (requires issueNumber).'),
        autoApprovePr: z
          .boolean()
          .optional()
          .default(false)
          .describe(
            'When false (default), AutoOps pauses after verification so you can inspect the diff and call approve_job_pr (or approve in UI). Set true to create the PR immediately after verification passes.'
          ),
      },
    },
    async (args) => {
      try {
        const result = await createFileIssueJobFromMcp({
          userId,
          ...args,
        });
        return jsonContent({
          authenticatedUser: username || userId,
          ...result,
        });
      } catch (err) {
        return errorContent(err);
      }
    }
  );

  // 2. get_job_status — Poll live status, logs, diff preview, PR approval draft, and CI results
  server.registerTool(
    'get_job_status',
    {
      title: 'Get AutoOps Job Status & Diff Preview',
      description:
        'Check the current status, recent execution logs, proposed PR diff (when awaitingApproval is true), Pull Request URL, and GitHub CI status for an AutoOps job.',
      inputSchema: {
        jobId: z.string().min(1).describe('The AutoOps jobId returned by solve_file_issue or list_jobs.'),
        tailLogs: z
          .number()
          .int()
          .min(1)
          .max(200)
          .optional()
          .default(30)
          .describe('Number of most recent log lines to include (default 30).'),
      },
    },
    async ({ jobId, tailLogs = 30 }) => {
      try {
        const status = await getJobStatusForUser({ userId, jobId });
        const logs = Array.isArray(status.logs) ? status.logs.slice(-tailLogs) : [];
        return jsonContent({
          jobId: status.id,
          status: status.status,
          jobType: status.jobType,
          repository: status.repository?.fullName || null,
          branch: status.branch,
          attemptCount: status.attemptCount,
          awaitingApproval: status.awaitingApproval,
          prUrl: status.prUrl || null,
          prNumber: status.prNumber || null,
          prBranch: status.prBranch || null,
          issueTitle: status.issueTitle || null,
          issueSummary: status.issueSummary || null,
          ciResult: status.ciResult || null,
          prApprovalDraft: status.prApprovalDraft || null,
          upstreamDraft: status.upstreamDraft || null,
          recentLogs: logs,
          dashboardUrl: status.dashboardUrl,
        });
      } catch (err) {
        return errorContent(err);
      }
    }
  );

  // 3. approve_job_pr — Approve staged fix & create PR directly from MCP client
  server.registerTool(
    'approve_job_pr',
    {
      title: 'Approve Pull Request Creation',
      description:
        'Approve a resolved AutoOps job (when awaitingApproval is true) to create the GitHub Pull Request and start automated GitHub CI monitoring and self-healing.',
      inputSchema: {
        jobId: z.string().min(1).describe('The jobId awaiting PR approval.'),
        title: z.string().optional().describe('Optional custom PR title overriding the proposed title.'),
        body: z.string().optional().describe('Optional custom PR body overriding the proposed body.'),
        allowWithoutActions: z
          .boolean()
          .optional()
          .default(false)
          .describe('Set true to allow opening the PR even if GitHub Actions are disabled on the repo.'),
      },
    },
    async ({ jobId, title, body, allowWithoutActions }) => {
      try {
        const result = await approvePRForUser({
          userId,
          jobId,
          title,
          body,
          allowWithoutActions,
        });
        return jsonContent(result);
      } catch (err) {
        return errorContent(err);
      }
    }
  );

  // 4. reject_job_pr — Reject staged fix & cancel job cleanly
  server.registerTool(
    'reject_job_pr',
    {
      title: 'Reject Pull Request & Cancel Job',
      description: 'Decline creating a Pull Request for a job awaiting approval and cancel the job cleanly.',
      inputSchema: {
        jobId: z.string().min(1).describe('The jobId awaiting PR approval.'),
        reason: z.string().optional().describe('Optional explanation for rejecting the proposed fix.'),
      },
    },
    async ({ jobId, reason }) => {
      try {
        const result = await rejectPRForUser({ userId, jobId, reason });
        return jsonContent(result);
      } catch (err) {
        return errorContent(err);
      }
    }
  );

  // 5. publish_upstream_pr — Confirm upstream PR after fork CI passes
  server.registerTool(
    'publish_upstream_pr',
    {
      title: 'Publish Verified Upstream Pull Request',
      description:
        'After fork CI passes for a forked open-source repository, confirm and open the upstream Pull Request (and optional issue comment).',
      inputSchema: {
        jobId: z.string().min(1).describe('The jobId whose fork CI passed and has a staged upstreamDraft.'),
        title: z.string().optional().describe('Optional custom upstream PR title.'),
        body: z.string().optional().describe('Optional custom upstream PR description.'),
        postIssueComment: z
          .boolean()
          .optional()
          .describe('Whether to comment on the upstream GitHub issue with the PR link.'),
      },
    },
    async ({ jobId, title, body, postIssueComment }) => {
      try {
        const result = await publishUpstreamForUser({
          userId,
          jobId,
          title,
          body,
          postIssueComment,
        });
        return jsonContent(result);
      } catch (err) {
        return errorContent(err);
      }
    }
  );

  // 6. list_jobs — List recent AutoOps jobs
  server.registerTool(
    'list_jobs',
    {
      title: 'List AutoOps Jobs',
      description: 'List recent AutoOps AI jobs for the authenticated user, optionally filtered by status.',
      inputSchema: {
        limit: z.number().int().min(1).max(50).optional().default(10).describe('Max jobs to return (default 10).'),
        status: z
          .enum(['QUEUED', 'CLONING', 'ANALYZING', 'TESTING', 'FIXING', 'VERIFYING', 'CI_RUNNING', 'SUCCESS', 'FAILED', 'CANCELLED'])
          .optional()
          .describe('Optional job status filter.'),
      },
    },
    async ({ limit = 10, status }) => {
      try {
        const jobs = await getUserJobsForUser({ userId, limit, status });
        return jsonContent(
          jobs.map((j) => ({
            jobId: j.id,
            status: j.status,
            jobType: j.jobType,
            repository: j.repository?.fullName || null,
            branch: j.branch,
            issueTitle: j.issueTitle || null,
            prUrl: j.prUrl || null,
            createdAt: j.createdAt,
          }))
        );
      } catch (err) {
        return errorContent(err);
      }
    }
  );

  // 7. list_repositories — Discover connected GitHub repos for the authenticated user
  server.registerTool(
    'list_repositories',
    {
      title: 'List Connected GitHub Repositories',
      description:
        'List GitHub repositories accessible to the authenticated AutoOps user so you can find exact owner/repo names and default branches before calling solve_file_issue.',
      inputSchema: {
        search: z.string().optional().describe('Optional search filter on repository name or description.'),
        page: z.number().int().min(1).optional().default(1).describe('Page number (default 1).'),
        perPage: z.number().int().min(1).max(100).optional().default(20).describe('Results per page (default 20).'),
      },
    },
    async ({ search = '', page = 1, perPage = 20 }) => {
      try {
        const user = await prisma.user.findUnique({
          where: { id: userId },
          select: { githubAccessToken: true },
        });
        const token = user?.githubAccessToken;
        if (!token) {
          throw new ServiceError(
            'GitHub access token not found for this user. Sign in via GitHub OAuth in AutoOps AI first.',
            400
          );
        }

        const url = `https://api.github.com/user/repos?sort=updated&direction=desc&per_page=${perPage}&page=${page}`;
        const response = await axios.get(url, {
          headers: {
            Authorization: `Bearer ${token}`,
            Accept: 'application/vnd.github.v3+json',
          },
        });
        let repos = Array.isArray(response.data) ? response.data : [];
        const needle = String(search || '').trim().toLowerCase();
        if (needle) {
          repos = repos.filter(
            (r) =>
              String(r.name || '').toLowerCase().includes(needle) ||
              String(r.full_name || '').toLowerCase().includes(needle) ||
              String(r.description || '').toLowerCase().includes(needle)
          );
        }
        return jsonContent(
          repos.map((r) => ({
            id: r.id,
            fullName: r.full_name,
            defaultBranch: r.default_branch,
            isPrivate: Boolean(r.private),
            isFork: Boolean(r.fork),
            language: r.language || null,
            url: r.html_url,
            description: r.description || '',
          }))
        );
      } catch (err) {
        return errorContent(err);
      }
    }
  );

  return server;
};

module.exports = {
  createAutoOpsMcpServer,
};
