const fs = require('fs');
const path = require('path');
const request = require('supertest');
const jwt = require('jsonwebtoken');

process.env.JWT_ACCESS_SECRET = 'test-access-secret';
process.env.JWT_REFRESH_SECRET = 'test-refresh-secret';
process.env.FRONTEND_URL = 'https://autoops-demo.vercel.app/';
process.env.GITHUB_CALLBACK_URL = 'https://autoops-api.onrender.com/api/auth/github/callback';
process.env.NODE_ENV = 'test'; // Intentionally NOT 'production' to test HTTPS detection!

jest.mock('../src/middlewares/rateLimiter', () => ({
  authLimiter: (req, res, next) => next(),
  userApiLimiter: (req, res, next) => next(),
}));

jest.mock('../src/services/emailService', () => ({
  queueWelcomeEmail: jest.fn().mockResolvedValue(undefined),
  sendWelcomeEmail: jest.fn().mockResolvedValue({ success: true }),
}));

jest.mock('../src/services/githubService', () => ({
  getAccessToken: jest.fn(),
  getUserProfile: jest.fn(),
  getRepositoryDetails: jest.fn(),
  getRepositoryIssues: jest.fn(),
  createPullRequest: jest.fn(),
  createIssueComment: jest.fn(),
  createIssue: jest.fn(),
  getActionsPermissions: jest.fn(),
}));

jest.mock('../src/utils/prismaClient', () => ({
  user: {
    findUnique: jest.fn(),
    create: jest.fn(),
    update: jest.fn(),
  },
  repository: {
    upsert: jest.fn(),
  },
  job: {
    create: jest.fn(),
    findFirst: jest.fn(),
    findMany: jest.fn(),
    update: jest.fn(),
  },
}));

jest.mock('../src/workers/jobQueue', () => ({
  jobQueue: { add: jest.fn().mockResolvedValue({ id: 'bull-1' }) },
  redisConnection: {
    get: jest.fn().mockResolvedValue(null),
    set: jest.fn().mockResolvedValue('OK'),
    del: jest.fn().mockResolvedValue(1),
    lrange: jest.fn().mockResolvedValue([]),
    rpush: jest.fn().mockResolvedValue(1),
  },
}));

const app = require('../src/app');
const prisma = require('../src/utils/prismaClient');
const githubService = require('../src/services/githubService');
const emailService = require('../src/services/emailService');

describe('GitHub OAuth & Cross-Site Session Auth Regression Suite', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  test('CORS allows Origin without trailing slash even when FRONTEND_URL has a trailing slash', async () => {
    const res = await request(app)
      .get('/health')
      .set('Origin', 'https://autoops-demo.vercel.app');

    expect(res.status).toBe(200);
    expect(res.headers['access-control-allow-origin']).toBe('https://autoops-demo.vercel.app');
    expect(res.headers['access-control-allow-credentials']).toBe('true');
  });

  test('githubCallback redirects with one-time auth_code, sets SameSite=None; Secure cookie on HTTPS, and survives welcome email errors', async () => {
    githubService.getAccessToken.mockResolvedValueOnce('gho_friend_token');
    githubService.getUserProfile.mockResolvedValueOnce({
      githubId: '998877',
      username: 'friend_dev',
      email: 'friend@example.com',
      avatarUrl: 'https://avatars.githubusercontent.com/u/998877',
    });

    prisma.user.findUnique.mockResolvedValueOnce(null);
    prisma.user.create.mockResolvedValueOnce({
      id: 'user-friend-1',
      githubId: '998877',
      username: 'friend_dev',
      email: 'friend@example.com',
      avatarUrl: 'https://avatars.githubusercontent.com/u/998877',
      githubAccessToken: 'gho_friend_token',
    });
    prisma.user.update.mockResolvedValueOnce({ id: 'user-friend-1' });
    emailService.queueWelcomeEmail.mockRejectedValueOnce(new Error('Redis momentarily unreachable'));

    const res = await request(app).get('/api/auth/github/callback?code=gh_oauth_code_123');

    expect(res.status).toBe(302);
    const location = res.headers.location || '';
    expect(location).toMatch(/^https:\/\/autoops-demo\.vercel\.app\/\?auth_code=/);
    expect(location).not.toContain('access_token=');

    const setCookies = res.headers['set-cookie'] || [];
    const refreshCookie = setCookies.find((c) => c.startsWith('refreshToken='));
    expect(refreshCookie).toBeDefined();
    expect(refreshCookie).toMatch(/HttpOnly/i);
    expect(refreshCookie).toMatch(/Secure/i);
    expect(refreshCookie).toMatch(/SameSite=None/i);
  });

  test('POST /api/auth/exchange swaps one-time auth_code for { accessToken, refreshToken } and rejects replay', async () => {
    githubService.getAccessToken.mockResolvedValueOnce('gho_friend_token');
    githubService.getUserProfile.mockResolvedValueOnce({
      githubId: '998877',
      username: 'friend_dev',
      email: 'friend@example.com',
      avatarUrl: null,
    });

    const userRecord = {
      id: 'user-friend-2',
      githubId: '998877',
      username: 'friend_dev',
      email: 'friend@example.com',
      refreshToken: null,
    };

    prisma.user.findUnique.mockResolvedValueOnce(userRecord);
    prisma.user.update.mockImplementation(async ({ data }) => {
      if (data.refreshToken !== undefined) userRecord.refreshToken = data.refreshToken;
      return userRecord;
    });

    const cbRes = await request(app).get('/api/auth/github/callback?code=gh_code_abc');
    expect(cbRes.status).toBe(302);
    const urlObj = new URL(cbRes.headers.location);
    const authCode = urlObj.searchParams.get('auth_code');
    expect(authCode).toBeTruthy();

    prisma.user.findUnique.mockResolvedValueOnce(userRecord);
    const exRes = await request(app)
      .post('/api/auth/exchange')
      .send({ code: authCode });

    expect(exRes.status).toBe(200);
    expect(typeof exRes.body.accessToken).toBe('string');
    expect(typeof exRes.body.refreshToken).toBe('string');

    const decodedAccess = jwt.verify(exRes.body.accessToken, process.env.JWT_ACCESS_SECRET);
    expect(decodedAccess.userId).toBe('user-friend-2');

    // Replaying the same one-time code must be rejected!
    const replayRes = await request(app)
      .post('/api/auth/exchange')
      .send({ code: authCode });
    expect(replayRes.status).toBe(401);
  });

  test('POST /api/auth/refresh succeeds with JSON body refreshToken when browser blocks third-party cookies', async () => {
    const validRefresh = jwt.sign({ userId: 'user-safari-1' }, process.env.JWT_REFRESH_SECRET, {
      expiresIn: '7d',
    });
    prisma.user.findUnique.mockResolvedValueOnce({
      id: 'user-safari-1',
      refreshToken: validRefresh,
    });

    // No Cookie header sent at all (simulating Safari ITP / Brave / Firefox ETP / Chrome Incognito)
    const res = await request(app)
      .post('/api/auth/refresh')
      .send({ refreshToken: validRefresh });

    expect(res.status).toBe(200);
    expect(typeof res.body.accessToken).toBe('string');
    const decoded = jwt.verify(res.body.accessToken, process.env.JWT_ACCESS_SECRET);
    expect(decoded.userId).toBe('user-safari-1');
  });

  test('POST /api/auth/logout clears DB refreshToken from body fallback and sets matching cookie clear attrs', async () => {
    const validRefresh = jwt.sign({ userId: 'user-logout-1' }, process.env.JWT_REFRESH_SECRET, {
      expiresIn: '7d',
    });
    prisma.user.update.mockResolvedValueOnce({ id: 'user-logout-1', refreshToken: null });

    const res = await request(app)
      .post('/api/auth/logout')
      .send({ refreshToken: validRefresh });

    expect(res.status).toBe(200);
    expect(prisma.user.update).toHaveBeenCalledWith({
      where: { id: 'user-logout-1' },
      data: { refreshToken: null },
    });
    const clearHeader = (res.headers['set-cookie'] || []).find((c) => c.startsWith('refreshToken='));
    expect(clearHeader).toBeDefined();
    expect(clearHeader).toMatch(/SameSite=None/i);
    expect(clearHeader).toMatch(/Secure/i);
  });

  test('Frontend AuthContext & App never use window.location.href=/dashboard reload trap and support auth_code + fallback refresh', () => {
    const authCtxSrc = fs.readFileSync(
      path.join(__dirname, '..', 'frontend', 'src', 'context', 'AuthContext.jsx'),
      'utf8'
    );
    const appSrc = fs.readFileSync(
      path.join(__dirname, '..', 'frontend', 'src', 'App.jsx'),
      'utf8'
    );
    const clientSrc = fs.readFileSync(
      path.join(__dirname, '..', 'frontend', 'src', 'api', 'client.js'),
      'utf8'
    );

    // Must NOT do a full page reload to /dashboard (which destroys in-memory access token)
    expect(authCtxSrc).not.toMatch(/window\.location\.href\s*=\s*['"]\/dashboard['"]/);
    expect(authCtxSrc).toMatch(/auth_code/);
    expect(authCtxSrc).toMatch(/\/auth\/exchange/);
    expect(authCtxSrc).toMatch(/navigate(?:Ref\.current)?\(\s*['"]\/dashboard['"]/);

    // Router must wrap AuthProvider so AuthProvider can call useNavigate()
    expect(appSrc.indexOf('<Router>')).toBeLessThan(appSrc.indexOf('<AuthProvider>'));

    // apiClient must not infinitely retry /auth/refresh 401s
    expect(clientSrc).toMatch(/\/auth\/refresh/);
    expect(clientSrc).toMatch(/originalRequest\.url/);
  });
});
