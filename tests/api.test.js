const request = require('supertest');
const jwt = require('jsonwebtoken');

process.env.JWT_ACCESS_SECRET = 'test-access-secret';
process.env.RESEND_API_KEY = process.env.RESEND_API_KEY || 're_test_key';

jest.mock('../src/middlewares/rateLimiter', () => ({
  authLimiter: (req, res, next) => next(),
  userApiLimiter: (req, res, next) => next(),
}));

jest.mock('../src/workers/emailQueue', () => ({
  emailQueue: { add: jest.fn().mockResolvedValue({ id: 'email-1' }) },
  redisConnection: { on: jest.fn(), disconnect: jest.fn() },
}));

jest.mock('../src/workers/jobQueue', () => ({
  jobQueue: { add: jest.fn().mockResolvedValue({ id: 'bull-1' }) },
  redisConnection: {
    lrange: jest.fn().mockResolvedValue([
      JSON.stringify({ timestamp: '2026-01-01T00:00:00.000Z', level: 'info', message: 'Test log' }),
    ]),
    get: jest.fn().mockResolvedValue(null),
    set: jest.fn().mockResolvedValue('OK'),
    del: jest.fn().mockResolvedValue(1),
    rpush: jest.fn().mockResolvedValue(1),
  },
}));

jest.mock('../src/utils/prismaClient', () => ({
  user: {
    findUnique: jest.fn().mockResolvedValue({ githubAccessToken: 'gho_test_token' }),
  },
  repository: {
    upsert: jest.fn().mockResolvedValue({ id: 'repo-1' }),
  },
  job: {
    create: jest.fn().mockResolvedValue({ id: 'job-1', status: 'QUEUED' }),
    findFirst: jest.fn(),
    findMany: jest.fn().mockResolvedValue([]),
    update: jest.fn().mockResolvedValue({ id: 'job-1' }),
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

const app = require('../src/app');
const prisma = require('../src/utils/prismaClient');
const githubService = require('../src/services/githubService');

describe('Backend API', () => {
  const validToken = jwt.sign({ userId: 'user-1' }, process.env.JWT_ACCESS_SECRET, { expiresIn: '15m' });

  test('GET /health returns 200 OK', async () => {
    const res = await request(app).get('/health');
    expect(res.status).toBe(200);
    expect(res.body.status).toBe('OK');
  });

  test('GET /api/jobs requires authentication', async () => {
    const res = await request(app).get('/api/jobs');
    expect(res.status).toBe(401);
  });

  test('POST /api/jobs validates required fields', async () => {
    const res = await request(app)
      .post('/api/jobs')
      .set('Authorization', `Bearer ${validToken}`)
      .send({ name: 'only-name' });

    expect(res.status).toBe(400);
  });

  test('POST /api/jobs creates and queues job', async () => {
    const res = await request(app)
      .post('/api/jobs')
      .set('Authorization', `Bearer ${validToken}`)
      .send({
        githubRepoId: 123,
        name: 'demo',
        fullName: 'user/demo',
        branch: 'main',
        htmlUrl: 'https://github.com/user/demo',
      });

    expect(res.status).toBe(201);
    expect(res.body.jobId).toBe('job-1');
    expect(res.body.status).toBe('QUEUED');
  });

  test('GET /api/jobs/:jobId returns job with parsed Redis logs and serialized BigInt ciRuns', async () => {
    prisma.job.findFirst.mockResolvedValueOnce({
      id: 'job-1',
      status: 'CI_RUNNING',
      branch: 'main',
      repository: { name: 'demo', fullName: 'user/demo', htmlUrl: 'https://github.com/user/demo' },
      jobAttempts: [],
      ciRuns: [
        {
          id: 'ci-1',
          jobId: 'job-1',
          githubRunId: BigInt('9876543210123'),
          workflowName: 'CI Pipeline',
          status: 'COMPLETED',
          conclusion: 'SUCCESS',
          branch: 'autoops/fix-1',
        },
      ],
    });

    const res = await request(app)
      .get('/api/jobs/job-1')
      .set('Authorization', `Bearer ${validToken}`);

    expect(res.status).toBe(200);
    expect(res.body.logs).toHaveLength(1);
    expect(res.body.logs[0].message).toBe('Test log');
    expect(res.body.ciRuns).toHaveLength(1);
    expect(res.body.ciRuns[0].githubRunId).toBe('9876543210123');
  });

  test('POST /api/jobs validates OSS_SOLVE_ISSUE requires issueTitle or issueBody', async () => {
    const res = await request(app)
      .post('/api/jobs')
      .set('Authorization', `Bearer ${validToken}`)
      .send({
        githubRepoId: 456,
        name: 'oss-repo',
        fullName: 'forkuser/oss-repo',
        branch: 'main',
        jobType: 'OSS_SOLVE_ISSUE',
      });

    expect(res.status).toBe(400);
  });

  test('POST /api/jobs creates OSS_SOLVE_ISSUE job with upstream & comment options', async () => {
    const res = await request(app)
      .post('/api/jobs')
      .set('Authorization', `Bearer ${validToken}`)
      .send({
        githubRepoId: 456,
        name: 'oss-repo',
        fullName: 'forkuser/oss-repo',
        branch: 'main',
        htmlUrl: 'https://github.com/forkuser/oss-repo',
        jobType: 'OSS_SOLVE_ISSUE',
        upstreamFullName: 'maintainer/oss-repo',
        upstreamDefaultBranch: 'main',
        targetPrRepo: 'upstream',
        autoCommentIssue: true,
        issueNumber: 42,
        issueTitle: 'Fix crash on empty config',
        issueBody: 'App throws TypeError when config is missing',
      });

    expect(res.status).toBe(201);
    expect(res.body.jobType).toBe('OSS_SOLVE_ISSUE');
    expect(prisma.job.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          jobType: 'OSS_SOLVE_ISSUE',
          upstreamFullName: 'maintainer/oss-repo',
          issueNumber: 42,
          autoCommentIssue: true,
        }),
      })
    );
  });

  test('POST /api/jobs creates OSS_FIND_ISSUE job with auditFocus', async () => {
    const res = await request(app)
      .post('/api/jobs')
      .set('Authorization', `Bearer ${validToken}`)
      .send({
        githubRepoId: 789,
        name: 'oss-repo',
        fullName: 'forkuser/oss-repo',
        branch: 'main',
        jobType: 'OSS_FIND_ISSUE',
        upstreamFullName: 'maintainer/oss-repo',
        auditFocus: 'Security vulnerabilities and auth bypasses',
        autoCreateIssue: false,
      });

    expect(res.status).toBe(201);
    expect(res.body.jobType).toBe('OSS_FIND_ISSUE');
  });

  test('GET /api/github/repos/:owner/:repoName/upstream-issues returns upstream parent issues', async () => {
    githubService.getRepositoryDetails.mockResolvedValueOnce({
      id: 200,
      name: 'oss-repo',
      full_name: 'forkuser/oss-repo',
      default_branch: 'main',
      html_url: 'https://github.com/forkuser/oss-repo',
      fork: true,
      owner: { login: 'forkuser' },
      parent: {
        id: 100,
        name: 'oss-repo',
        full_name: 'maintainer/oss-repo',
        default_branch: 'main',
        html_url: 'https://github.com/maintainer/oss-repo',
        description: 'Upstream OSS repo',
        open_issues_count: 5,
        stargazers_count: 120,
        owner: { login: 'maintainer' },
      },
    });

    githubService.getRepositoryIssues.mockResolvedValueOnce([
      {
        id: 1,
        number: 17,
        title: 'Handle missing env variable gracefully',
        body: 'Crashes on startup when REDIS_URL is omitted.',
        state: 'open',
        html_url: 'https://github.com/maintainer/oss-repo/issues/17',
        user: { login: 'reporter', avatar_url: null },
        comments: 2,
        created_at: '2026-01-01T00:00:00Z',
        updated_at: '2026-01-02T00:00:00Z',
        labels: [{ name: 'bug', color: 'd73a4a' }],
      },
    ]);

    const res = await request(app)
      .get('/api/github/repos/forkuser/oss-repo/upstream-issues')
      .set('Authorization', `Bearer ${validToken}`);

    expect(res.status).toBe(200);
    expect(res.body.upstream.fullName).toBe('maintainer/oss-repo');
    expect(res.body.issues).toHaveLength(1);
    expect(res.body.issues[0].number).toBe(17);
  });

  test('GET /api/github/repos/:owner/:repoName/upstream-issues falls back to source if parent has issues disabled', async () => {
    githubService.getRepositoryDetails.mockResolvedValueOnce({
      id: 300,
      name: 'oss-repo',
      full_name: 'forkuser/oss-repo',
      default_branch: 'main',
      html_url: 'https://github.com/forkuser/oss-repo',
      fork: true,
      owner: { login: 'forkuser' },
      parent: {
        id: 200,
        name: 'oss-repo',
        full_name: 'middle-fork/oss-repo',
        default_branch: 'main',
        html_url: 'https://github.com/middle-fork/oss-repo',
        has_issues: false,
        owner: { login: 'middle-fork' },
      },
      source: {
        id: 100,
        name: 'oss-repo',
        full_name: 'root-org/oss-repo',
        default_branch: 'main',
        html_url: 'https://github.com/root-org/oss-repo',
        has_issues: true,
        open_issues_count: 10,
        owner: { login: 'root-org' },
      },
    });

    githubService.getRepositoryIssues.mockResolvedValueOnce([]);

    const res = await request(app)
      .get('/api/github/repos/forkuser/oss-repo/upstream-issues')
      .set('Authorization', `Bearer ${validToken}`);

    expect(res.status).toBe(200);
    expect(res.body.upstream.fullName).toBe('root-org/oss-repo');
    expect(res.body.issuesDisabled).toBe(false);
  });

  test('POST /api/github/repos/:owner/:repoName/issues creates issue and updates job', async () => {
    githubService.createIssue.mockResolvedValueOnce({
      number: 99,
      title: 'Unhandled null check in auth',
      html_url: 'https://github.com/maintainer/oss-repo/issues/99',
      state: 'open',
    });

    prisma.job.findFirst.mockResolvedValueOnce({
      id: 'job-find-1',
      issueUrl: null,
      discoveredIssues: [{ title: 'Unhandled null check in auth', severity: 'high' }],
    });

    const res = await request(app)
      .post('/api/github/repos/maintainer/oss-repo/issues')
      .set('Authorization', `Bearer ${validToken}`)
      .send({
        title: 'Unhandled null check in auth',
        body: 'Detailed bug report body',
        labels: ['bug'],
        jobId: 'job-find-1',
        issueIndex: 0,
      });

    expect(res.status).toBe(201);
    expect(res.body.number).toBe(99);
    expect(prisma.job.update).toHaveBeenCalled();
  });

  test('POST /api/jobs/:jobId/rerun returns 404 when job does not exist', async () => {
    prisma.job.findFirst.mockResolvedValueOnce(null);

    const res = await request(app)
      .post('/api/jobs/nonexistent-job/rerun')
      .set('Authorization', `Bearer ${validToken}`);

    expect(res.status).toBe(404);
    expect(res.body.error).toMatch(/not found/i);
  });

  test('POST /api/jobs/:jobId/rerun clones original job config and queues a fresh run', async () => {
    prisma.job.findFirst.mockResolvedValueOnce({
      id: 'job-old-1',
      userId: 'user-1',
      repositoryId: 'repo-1',
      branch: 'preview',
      jobType: 'OSS_SOLVE_ISSUE',
      upstreamFullName: 'makeplane/plane',
      upstreamDefaultBranch: 'preview',
      targetPrRepo: 'upstream',
      autoCommentIssue: true,
      autoCreateIssue: false,
      auditFocus: null,
      issueNumber: 2733,
      issueTitle: '[bug]: Unable to transfer or update a task to another project',
      issueBody: 'Steps to reproduce...',
      issueUrl: 'https://github.com/makeplane/plane/issues/2733',
      repository: { id: 'repo-1', fullName: 'kushal4345/plane' },
    });

    prisma.job.create.mockResolvedValueOnce({
      id: 'job-rerun-2',
      jobType: 'OSS_SOLVE_ISSUE',
      status: 'QUEUED',
    });

    const res = await request(app)
      .post('/api/jobs/job-old-1/rerun')
      .set('Authorization', `Bearer ${validToken}`);

    expect(res.status).toBe(201);
    expect(res.body.jobId).toBe('job-rerun-2');
    expect(res.body.rerunOfJobId).toBe('job-old-1');
    expect(res.body.status).toBe('QUEUED');
    expect(prisma.job.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          userId: 'user-1',
          repositoryId: 'repo-1',
          branch: 'preview',
          jobType: 'OSS_SOLVE_ISSUE',
          status: 'QUEUED',
          upstreamFullName: 'makeplane/plane',
          issueNumber: 2733,
          issueTitle: '[bug]: Unable to transfer or update a task to another project',
        }),
      })
    );
  });

  test('POST /api/jobs/:jobId/publish-upstream publishes upstream PR & issue comment only after fork CI passed', async () => {
    const { redisConnection } = require('../src/workers/jobQueue');
    prisma.job.findFirst.mockResolvedValueOnce({
      id: 'job-up-1',
      userId: 'user-1',
      repository: { id: 'repo-1', fullName: 'forkuser/oss-repo' },
    });
    redisConnection.get.mockResolvedValueOnce(
      JSON.stringify({
        ciPassed: true,
        upstreamFullName: 'maintainer/oss-repo',
        upstreamOwner: 'maintainer',
        upstreamRepoName: 'oss-repo',
        head: 'forkuser:autoops/issue-42-abc',
        base: 'main',
        title: 'fix: resolve #42',
        body: 'Closes #42',
        autoCommentIssue: true,
        issueNumber: 42,
        issueCommentBodyTemplate: 'Opened verified PR: {{PR_URL}}',
      })
    );
    githubService.createPullRequest.mockResolvedValueOnce({
      number: 108,
      html_url: 'https://github.com/maintainer/oss-repo/pull/108',
    });
    githubService.createIssueComment.mockResolvedValueOnce({
      html_url: 'https://github.com/maintainer/oss-repo/issues/42#issuecomment-99',
    });

    const res = await request(app)
      .post('/api/jobs/job-up-1/publish-upstream')
      .set('Authorization', `Bearer ${validToken}`)
      .send({ postIssueComment: true });

    expect(res.status).toBe(201);
    expect(res.body.prUrl).toBe('https://github.com/maintainer/oss-repo/pull/108');
    expect(res.body.issueCommentUrl).toBe('https://github.com/maintainer/oss-repo/issues/42#issuecomment-99');
    expect(githubService.createPullRequest).toHaveBeenCalledWith(
      expect.objectContaining({
        owner: 'maintainer',
        repo: 'oss-repo',
        head: 'forkuser:autoops/issue-42-abc',
        base: 'main',
      })
    );
    expect(redisConnection.del).toHaveBeenCalledWith('job:job-up-1:upstream_draft');
  });

  test('HITL: POST /api/jobs/:jobId/approve-pr creates PR only after user approval and schedules poll-ci', async () => {
    const { redisConnection, jobQueue } = require('../src/workers/jobQueue');
    prisma.job.findFirst.mockResolvedValueOnce({
      id: 'job-hitl-1',
      userId: 'user-1',
      status: 'VERIFYING',
      repository: { id: 'repo-1', fullName: 'kushal4345/demo' },
    });
    redisConnection.get.mockResolvedValueOnce(
      JSON.stringify({
        jobId: 'job-hitl-1',
        repositoryId: 'repo-1',
        forkOwner: 'kushal4345',
        forkRepoName: 'demo',
        forkFullName: 'kushal4345/demo',
        head: 'autoops/issue-5-abc',
        base: 'main',
        commitSha: 'deadbeef123',
        baseSha: 'base000',
        title: 'fix: resolve #5',
        body: 'Closes #5',
        diff: 'diff --git a/a.js b/a.js\n-const x = 1;\n+const x = 2;',
        modifiedFiles: [{ filePath: 'a.js', description: 'Fix x' }],
        ciStateTemplate: {
          jobId: 'job-hitl-1',
          repositoryId: 'repo-1',
          branch: 'main',
          prOwner: 'kushal4345',
          prRepoName: 'demo',
          fixBranch: 'autoops/issue-5-abc',
          baseSha: 'base000',
          currentSha: 'deadbeef123',
          testCmd: 'npm test',
          isOssSolve: true,
          hasDistinctUpstream: false,
          attemptOffset: 1,
          roundsUsed: 0,
          seenFingerprints: [],
          rerunRunIds: [],
        },
      })
    );
    githubService.getActionsPermissions.mockResolvedValueOnce({ enabled: true, instructions: null });
    githubService.createPullRequest.mockResolvedValueOnce({
      number: 14,
      html_url: 'https://github.com/kushal4345/demo/pull/14',
    });

    const res = await request(app)
      .post('/api/jobs/job-hitl-1/approve-pr')
      .set('Authorization', `Bearer ${validToken}`)
      .send({ title: 'fix: edited title by human' });

    expect(res.status).toBe(201);
    expect(res.body.prUrl).toBe('https://github.com/kushal4345/demo/pull/14');
    expect(res.body.prNumber).toBe(14);
    expect(res.body.status).toBe('CI_RUNNING');
    expect(githubService.createPullRequest).toHaveBeenCalledWith(
      expect.objectContaining({
        owner: 'kushal4345',
        repo: 'demo',
        title: 'fix: edited title by human',
        head: 'autoops/issue-5-abc',
        base: 'main',
      })
    );
    expect(redisConnection.del).toHaveBeenCalledWith('job:job-hitl-1:pr_approval');
    expect(redisConnection.set).toHaveBeenCalledWith(
      'job:job-hitl-1:ci_state',
      expect.any(String),
      'EX',
      expect.any(Number)
    );
    expect(jobQueue.add).toHaveBeenCalledWith(
      'poll-ci',
      expect.objectContaining({ jobId: 'job-hitl-1' }),
      expect.objectContaining({ delay: 15000 })
    );
  });

  test('HITL: POST /api/jobs/:jobId/reject-pr cancels job without creating a PR', async () => {
    const { redisConnection } = require('../src/workers/jobQueue');
    githubService.createPullRequest.mockClear();
    prisma.job.findFirst.mockResolvedValueOnce({
      id: 'job-hitl-2',
      userId: 'user-1',
      status: 'VERIFYING',
    });
    redisConnection.get.mockResolvedValueOnce(
      JSON.stringify({ jobId: 'job-hitl-2', head: 'autoops/issue-6-def', base: 'main' })
    );

    const res = await request(app)
      .post('/api/jobs/job-hitl-2/reject-pr')
      .set('Authorization', `Bearer ${validToken}`)
      .send({ reason: 'Wrong approach' });

    expect(res.status).toBe(200);
    expect(res.body.status).toBe('CANCELLED');
    expect(githubService.createPullRequest).not.toHaveBeenCalled();
    expect(redisConnection.del).toHaveBeenCalledWith('job:job-hitl-2:pr_approval');
    expect(prisma.job.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 'job-hitl-2' },
        data: expect.objectContaining({ status: 'CANCELLED' }),
      })
    );
  });
});
