const fs = require('fs');
const path = require('path');
const request = require('supertest');
const jwt = require('jsonwebtoken');

process.env.JWT_ACCESS_SECRET = 'test-access-secret';
process.env.JWT_REFRESH_SECRET = 'test-refresh-secret';
process.env.MCP_API_KEY = 'test-mcp-secret-key-12345';
process.env.MCP_DEFAULT_GITHUB_USERNAME = 'kushal4345';
process.env.FRONTEND_URL = 'https://autoops.example.com';

jest.mock('../src/middlewares/rateLimiter', () => ({
  authLimiter: (req, res, next) => next(),
  userApiLimiter: (req, res, next) => next(),
}));

jest.mock('../src/services/emailService', () => ({
  queueWelcomeEmail: jest.fn().mockResolvedValue(undefined),
  sendWelcomeEmail: jest.fn().mockResolvedValue({ success: true }),
}));

jest.mock('../src/workers/jobQueue', () => ({
  jobQueue: { add: jest.fn().mockResolvedValue({ id: 'bull-mcp-1' }) },
  redisConnection: {
    lrange: jest.fn().mockResolvedValue([
      JSON.stringify({ timestamp: '2026-12-31T10:00:00.000Z', level: 'info', message: 'Verified fix in sandbox' }),
    ]),
    get: jest.fn().mockResolvedValue(null),
    set: jest.fn().mockResolvedValue('OK'),
    del: jest.fn().mockResolvedValue(1),
    rpush: jest.fn().mockResolvedValue(1),
  },
}));

jest.mock('../src/utils/prismaClient', () => ({
  user: {
    findUnique: jest.fn(),
    findFirst: jest.fn(),
    findMany: jest.fn(),
  },
  repository: {
    upsert: jest.fn().mockResolvedValue({ id: 'repo-mcp-1' }),
  },
  job: {
    create: jest.fn().mockResolvedValue({ id: 'job-mcp-1', status: 'QUEUED' }),
    findFirst: jest.fn(),
    findMany: jest.fn().mockResolvedValue([]),
    update: jest.fn().mockResolvedValue({ id: 'job-mcp-1' }),
  },
}));

jest.mock('../src/services/githubService', () => ({
  getAccessToken: jest.fn(),
  getUserProfile: jest.fn(),
  getRepositoryDetails: jest.fn(),
  getRepositoryIssues: jest.fn(),
  createPullRequest: jest.fn(),
  createIssueComment: jest.fn(),
  createIssue: jest.fn(),
  getActionsPermissions: jest.fn().mockResolvedValue({ enabled: true, instructions: null }),
}));

jest.mock('axios', () => ({
  get: jest.fn(),
  post: jest.fn(),
  create: jest.fn(),
}));

const axios = require('axios');
const app = require('../src/app');
const prisma = require('../src/utils/prismaClient');
const githubService = require('../src/services/githubService');
const { jobQueue, redisConnection } = require('../src/workers/jobQueue');

const MCP_HEADERS_API_KEY = {
  Authorization: `Bearer ${process.env.MCP_API_KEY}`,
  Accept: 'application/json, text/event-stream',
  'Content-Type': 'application/json',
};

const mcpRpc = (method, params = {}, id = 1) => ({
  jsonrpc: '2.0',
  id,
  method,
  params,
});

describe('AutoOps AI MCP Server (Streamable HTTP & Stdio)', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    prisma.user.findFirst.mockResolvedValue({
      id: 'user-kushal',
      username: 'kushal4345',
      githubAccessToken: 'gho_mcp_token',
    });
    prisma.user.findUnique.mockResolvedValue({
      id: 'user-kushal',
      username: 'kushal4345',
      githubAccessToken: 'gho_mcp_token',
    });
  });

  test('rejects unauthenticated or wrong-key POST /mcp requests with 401', async () => {
    const noAuth = await request(app)
      .post('/mcp')
      .set('Accept', 'application/json, text/event-stream')
      .send(mcpRpc('tools/list'));
    expect(noAuth.status).toBe(401);

    const badKey = await request(app)
      .post('/mcp')
      .set('Authorization', 'Bearer wrong-key-999')
      .set('Accept', 'application/json, text/event-stream')
      .send(mcpRpc('tools/list'));
    expect(badKey.status).toBe(401);
  });

  test('tools/list authenticates via MCP_API_KEY and exposes all AutoOps MCP tools', async () => {
    const res = await request(app)
      .post('/mcp')
      .set(MCP_HEADERS_API_KEY)
      .send(mcpRpc('tools/list'));

    expect(res.status).toBe(200);
    const tools = res.body?.result?.tools || [];
    const names = tools.map((t) => t.name);
    expect(names).toEqual(
      expect.arrayContaining([
        'solve_file_issue',
        'get_job_status',
        'approve_job_pr',
        'reject_job_pr',
        'publish_upstream_pr',
        'list_jobs',
        'list_repositories',
      ])
    );
  });

  test('authenticates via standard AutoOps JWT Bearer token', async () => {
    const userJwt = jwt.sign({ userId: 'user-jwt-42' }, process.env.JWT_ACCESS_SECRET, { expiresIn: '15m' });
    prisma.user.findUnique.mockResolvedValueOnce({
      id: 'user-jwt-42',
      username: 'jwt_user',
      githubAccessToken: 'gho_jwt_token',
    });
    prisma.job.findMany.mockResolvedValueOnce([
      { id: 'job-99', status: 'SUCCESS', branch: 'main', repository: { fullName: 'jwt_user/app' } },
    ]);

    const res = await request(app)
      .post('/mcp')
      .set({
        Authorization: `Bearer ${userJwt}`,
        Accept: 'application/json, text/event-stream',
        'Content-Type': 'application/json',
      })
      .send(mcpRpc('tools/call', { name: 'list_jobs', arguments: { limit: 5 } }));

    expect(res.status).toBe(200);
    expect(prisma.job.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { userId: 'user-jwt-42' },
        take: 5,
      })
    );
    const text = res.body?.result?.content?.[0]?.text || '';
    expect(text).toContain('job-99');
  });

  test('solve_file_issue parses GitHub blob URL, pins filePath into issueBody, and queues job with HITL by default and optional autoApprovePr', async () => {
    githubService.getRepositoryDetails.mockResolvedValueOnce({
      id: 777,
      name: 'docchat-ai',
      full_name: 'kushal4345/docchat-ai',
      default_branch: 'main',
      private: false,
      html_url: 'https://github.com/kushal4345/docchat-ai',
      fork: false,
    });

    const res = await request(app)
      .post('/mcp')
      .set(MCP_HEADERS_API_KEY)
      .send(
        mcpRpc('tools/call', {
          name: 'solve_file_issue',
          arguments: {
            repo: 'https://github.com/kushal4345/docchat-ai/blob/dev/src/parser.js',
            issueTitle: 'Null crash on empty markdown heading',
            issueDescription: 'parseHeading throws TypeError when line is blank.',
            lineNumbers: '42-55',
            codeSnippet: 'return line.trim().split(" ")[0];',
          },
        })
      );

    expect(res.status).toBe(200);
    expect(res.body?.result?.isError).not.toBe(true);
    const payload = JSON.parse(res.body.result.content[0].text);
    expect(payload.jobId).toBe('job-mcp-1');
    expect(payload.branch).toBe('dev');
    expect(payload.filePath).toBe('src/parser.js');
    expect(payload.autoApprovePr).toBe(false);

    expect(prisma.job.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          userId: 'user-kushal',
          branch: 'dev',
          jobType: 'OSS_SOLVE_ISSUE',
          issueTitle: 'Null crash on empty markdown heading',
          issueBody: expect.stringContaining('`src/parser.js`'),
        }),
      })
    );
    expect(jobQueue.add).toHaveBeenCalledWith(
      'process-repo-job',
      expect.not.objectContaining({ autoApprovePr: true })
    );

    // Now test explicit autoApprovePr: true
    githubService.getRepositoryDetails.mockResolvedValueOnce({
      id: 777,
      name: 'docchat-ai',
      full_name: 'kushal4345/docchat-ai',
      default_branch: 'main',
      private: false,
      html_url: 'https://github.com/kushal4345/docchat-ai',
      fork: false,
    });
    const resAuto = await request(app)
      .post('/mcp')
      .set(MCP_HEADERS_API_KEY)
      .send(
        mcpRpc('tools/call', {
          name: 'solve_file_issue',
          arguments: {
            repo: 'kushal4345/docchat-ai',
            filePath: 'src/parser.js',
            issueTitle: 'Auto approve test',
            issueDescription: 'Fix typo and open PR automatically.',
            autoApprovePr: true,
          },
        })
      );
    expect(resAuto.status).toBe(200);
    expect(jobQueue.add).toHaveBeenLastCalledWith(
      'process-repo-job',
      expect.objectContaining({ autoApprovePr: true })
    );
  });

  test('get_job_status and approve_job_pr allow reviewing diff and approving PR directly over MCP', async () => {
    prisma.job.findFirst.mockResolvedValueOnce({
      id: 'job-mcp-1',
      status: 'VERIFYING',
      branch: 'main',
      attemptCount: 1,
      repository: { fullName: 'kushal4345/docchat-ai', htmlUrl: 'https://github.com/kushal4345/docchat-ai' },
      jobAttempts: [],
      ciRuns: [],
    });
    redisConnection.get
      .mockResolvedValueOnce(null) // ci_result
      .mockResolvedValueOnce(null) // upstream_draft
      .mockResolvedValueOnce(
        JSON.stringify({
          jobId: 'job-mcp-1',
          forkOwner: 'kushal4345',
          forkRepoName: 'docchat-ai',
          head: 'autoops/issue-parser-abc',
          base: 'main',
          title: 'fix: handle empty markdown heading',
          body: 'Fixes TypeError in src/parser.js',
          diffStat: 'src/parser.js | 3 ++-',
          diff: 'diff --git a/src/parser.js b/src/parser.js\n+if (!line) return "";',
          ciStateTemplate: { jobId: 'job-mcp-1' },
        })
      );

    const statusRes = await request(app)
      .post('/mcp')
      .set(MCP_HEADERS_API_KEY)
      .send(mcpRpc('tools/call', { name: 'get_job_status', arguments: { jobId: 'job-mcp-1' } }));

    expect(statusRes.status).toBe(200);
    const statusJson = JSON.parse(statusRes.body.result.content[0].text);
    expect(statusJson.awaitingApproval).toBe(true);
    expect(statusJson.prApprovalDraft.diff).toContain('src/parser.js');

    // Now approve the PR via MCP tool
    prisma.job.findFirst.mockResolvedValueOnce({
      id: 'job-mcp-1',
      userId: 'user-kushal',
      status: 'VERIFYING',
      repository: { fullName: 'kushal4345/docchat-ai' },
    });
    redisConnection.get.mockResolvedValueOnce(
      JSON.stringify({
        jobId: 'job-mcp-1',
        forkOwner: 'kushal4345',
        forkRepoName: 'docchat-ai',
        head: 'autoops/issue-parser-abc',
        base: 'main',
        commitSha: 'abc1234',
        baseSha: '0000000',
        title: 'fix: handle empty markdown heading',
        body: 'Fixes TypeError in src/parser.js',
      })
    );
    githubService.createPullRequest.mockResolvedValueOnce({
      number: 5,
      html_url: 'https://github.com/kushal4345/docchat-ai/pull/5',
    });

    const approveRes = await request(app)
      .post('/mcp')
      .set(MCP_HEADERS_API_KEY)
      .send(mcpRpc('tools/call', { name: 'approve_job_pr', arguments: { jobId: 'job-mcp-1' } }));

    expect(approveRes.status).toBe(200);
    const approved = JSON.parse(approveRes.body.result.content[0].text);
    expect(approved.prUrl).toBe('https://github.com/kushal4345/docchat-ai/pull/5');
    expect(approved.status).toBe('CI_RUNNING');
  });

  test('list_repositories returns the authenticated user repositories', async () => {
    axios.get.mockResolvedValueOnce({
      data: [
        {
          id: 1,
          name: 'docchat-ai',
          full_name: 'kushal4345/docchat-ai',
          description: 'DocChat MCP app',
          private: false,
          fork: false,
          html_url: 'https://github.com/kushal4345/docchat-ai',
          default_branch: 'main',
          language: 'TypeScript',
          updated_at: '2026-12-31T00:00:00Z',
        },
      ],
    });

    const res = await request(app)
      .post('/mcp')
      .set(MCP_HEADERS_API_KEY)
      .send(mcpRpc('tools/call', { name: 'list_repositories', arguments: { search: 'docchat' } }));

    expect(res.status).toBe(200);
    const repos = JSON.parse(res.body.result.content[0].text);
    expect(repos).toHaveLength(1);
    expect(repos[0].fullName).toBe('kushal4345/docchat-ai');
  });

  test('fails closed with 400 if multiple users exist in DB and MCP_DEFAULT_GITHUB_USERNAME is unset', async () => {
    const prevDefault = process.env.MCP_DEFAULT_GITHUB_USERNAME;
    delete process.env.MCP_DEFAULT_GITHUB_USERNAME;
    prisma.user.findMany.mockResolvedValueOnce([
      { id: 'u1', username: 'kushal4345', githubAccessToken: 'tok1' },
      { id: 'u2', username: 'skyashish', githubAccessToken: 'tok2' },
    ]);

    try {
      const res = await request(app)
        .post('/mcp')
        .set(MCP_HEADERS_API_KEY)
        .send(mcpRpc('tools/list'));
      expect(res.status).toBe(400);
      expect(res.body?.error?.message).toMatch(/MCP_DEFAULT_GITHUB_USERNAME/i);
    } finally {
      process.env.MCP_DEFAULT_GITHUB_USERNAME = prevDefault;
    }
  });

  test('stdio MCP entrypoint exists, routes console.log to stderr, and package.json exposes npm run mcp', () => {
    const stdioPath = path.join(__dirname, '..', 'src', 'mcp', 'stdioServer.js');
    expect(fs.existsSync(stdioPath)).toBe(true);
    const stdioSrc = fs.readFileSync(stdioPath, 'utf8');
    expect(stdioSrc).toMatch(/StdioServerTransport/);
    expect(stdioSrc).toMatch(/console\.log\s*=\s*console\.error/);

    const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'package.json'), 'utf8'));
    expect(pkg.scripts.mcp).toBe('node src/mcp/stdioServer.js');
  });
});
