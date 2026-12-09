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
  },
}));

jest.mock('../src/utils/prismaClient', () => ({
  repository: {
    upsert: jest.fn().mockResolvedValue({ id: 'repo-1' }),
  },
  job: {
    create: jest.fn().mockResolvedValue({ id: 'job-1', status: 'QUEUED' }),
    findFirst: jest.fn(),
    findMany: jest.fn().mockResolvedValue([]),
  },
}));

const app = require('../src/app');
const prisma = require('../src/utils/prismaClient');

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

  test('GET /api/jobs/:jobId returns job with parsed Redis logs', async () => {
    prisma.job.findFirst.mockResolvedValueOnce({
      id: 'job-1',
      status: 'TESTING',
      branch: 'main',
      repository: { name: 'demo', fullName: 'user/demo', htmlUrl: 'https://github.com/user/demo' },
      jobAttempts: [],
      ciRuns: [],
    });

    const res = await request(app)
      .get('/api/jobs/job-1')
      .set('Authorization', `Bearer ${validToken}`);

    expect(res.status).toBe(200);
    expect(res.body.logs).toHaveLength(1);
    expect(res.body.logs[0].message).toBe('Test log');
  });
});
