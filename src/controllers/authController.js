const crypto = require('crypto');
const jwt = require('jsonwebtoken');
const prisma = require('../utils/prismaClient');
const githubService = require('../services/githubService');
const emailService = require('../services/emailService');

// Track single-use OAuth exchange code JTIs in memory (auto-pruned after TTL)
const usedExchangeJtis = new Map();
const EXCHANGE_CODE_TTL_MS = 3 * 60 * 1000;

const pruneUsedExchangeJtis = () => {
  const now = Date.now();
  for (const [jti, expiresAt] of usedExchangeJtis.entries()) {
    if (expiresAt <= now) usedExchangeJtis.delete(jti);
  }
};

const getPrimaryFrontendUrl = () => {
  const raw = process.env.FRONTEND_URL || 'http://localhost:3000';
  const first = raw.split(',')[0].trim();
  return (first || 'http://localhost:3000').replace(/\/+$/, '');
};

const isCrossSiteOrHttps = (req) => {
  if (process.env.NODE_ENV === 'production') return true;
  if (String(process.env.FRONTEND_URL || '').trim().toLowerCase().startsWith('https://')) return true;
  if (String(process.env.GITHUB_CALLBACK_URL || '').trim().toLowerCase().startsWith('https://')) return true;
  if (req?.secure) return true;
  const proto = String(req?.headers?.['x-forwarded-proto'] || '').split(',')[0].trim().toLowerCase();
  return proto === 'https';
};

const getClearCookieOptions = (req) => {
  const secure = isCrossSiteOrHttps(req);
  return {
    httpOnly: true,
    secure,
    sameSite: secure ? 'none' : 'lax',
    path: '/',
  };
};

const getRefreshCookieOptions = (req) => ({
  ...getClearCookieOptions(req),
  maxAge: 7 * 24 * 60 * 60 * 1000, // 7 days
});

const generateTokens = (userId) => {
  const accessToken = jwt.sign({ userId }, process.env.JWT_ACCESS_SECRET, {
    expiresIn: '15m',
  });

  const refreshToken = jwt.sign({ userId }, process.env.JWT_REFRESH_SECRET, {
    expiresIn: '7d',
  });

  return { accessToken, refreshToken };
};

const generateExchangeCode = (userId) => {
  const jti = crypto.randomUUID();
  return jwt.sign({ userId, type: 'oauth_exchange', jti }, process.env.JWT_ACCESS_SECRET, {
    expiresIn: '2m',
  });
};

const githubLogin = (req, res) => {
  const params = new URLSearchParams({
    client_id: process.env.GITHUB_CLIENT_ID,
    redirect_uri: process.env.GITHUB_CALLBACK_URL,
    scope: 'user:email repo',
  });

  const githubAuthUrl = `https://github.com/login/oauth/authorize?${params.toString()}`;

  console.log('\n========== GITHUB OAUTH ==========');
  console.log('CALLBACK FROM ENV:', process.env.GITHUB_CALLBACK_URL);
  console.log('FULL GITHUB URL:', githubAuthUrl);
  console.log('==================================\n');

  res.redirect(githubAuthUrl);
};

const githubCallback = async (req, res) => {
  try {
    const { code } = req.query;
    if (!code) {
      return res.status(400).json({ error: 'No code provided' });
    }

    // 1. Get Access Token from GitHub
    const githubAccessToken = await githubService.getAccessToken(code);

    // 2. Fetch User Profile from GitHub
    const profile = await githubService.getUserProfile(githubAccessToken);

    // 3. Find or Create User in PostgreSQL (Prisma)
    let user = await prisma.user.findUnique({
      where: { githubId: profile.githubId },
    });

    let isNewUser = false;
    if (!user) {
      isNewUser = true;
      user = await prisma.user.create({
        data: {
          githubId: profile.githubId,
          username: profile.username,
          email: profile.email,
          avatarUrl: profile.avatarUrl,
          githubAccessToken: githubAccessToken,
        },
      });
    } else {
      // Update existing user with fresh GitHub token & latest profile info
      user = await prisma.user.update({
        where: { id: user.id },
        data: {
          githubAccessToken: githubAccessToken,
          username: profile.username || user.username,
          avatarUrl: profile.avatarUrl || user.avatarUrl,
        },
      });
    }

    // 4. Generate JWTs & one-time OAuth exchange code
    const { refreshToken } = generateTokens(user.id);
    const exchangeCode = generateExchangeCode(user.id);

    // 5. Save Refresh Token to Database
    await prisma.user.update({
      where: { id: user.id },
      data: { refreshToken },
    });

    // 6. Send Welcome Email via Message Queue (never fail OAuth sign-in if email queue hiccups)
    if (isNewUser && user.email) {
      try {
        await emailService.queueWelcomeEmail(user.email, user.username);
      } catch (emailErr) {
        console.warn('[Auth] Welcome email enqueue failed (non-fatal):', emailErr.message);
      }
    }

    // 7. Set Refresh Token as HttpOnly Cookie with cross-site HTTPS attributes
    res.cookie('refreshToken', refreshToken, getRefreshCookieOptions(req));

    // 8. Redirect to Frontend with short-lived one-time auth_code (never leak JWTs in URL)
    const frontendUrl = getPrimaryFrontendUrl();
    res.redirect(`${frontendUrl}/?auth_code=${encodeURIComponent(exchangeCode)}`);
  } catch (error) {
    console.error('GitHub Auth Error:', error);
    res.status(500).json({ error: 'Authentication failed' });
  }
};

const exchangeCode = async (req, res) => {
  try {
    const code = String(req.body?.code || '').trim();
    if (!code) {
      return res.status(400).json({ error: 'Missing auth code' });
    }

    let payload;
    try {
      payload = jwt.verify(code, process.env.JWT_ACCESS_SECRET);
    } catch {
      return res.status(401).json({ error: 'Invalid or expired auth code' });
    }

    if (payload?.type !== 'oauth_exchange' || !payload?.userId || !payload?.jti) {
      return res.status(401).json({ error: 'Invalid auth code payload' });
    }

    pruneUsedExchangeJtis();
    if (usedExchangeJtis.has(payload.jti)) {
      return res.status(401).json({ error: 'Auth code already used' });
    }
    usedExchangeJtis.set(payload.jti, Date.now() + EXCHANGE_CODE_TTL_MS);

    const user = await prisma.user.findUnique({
      where: { id: payload.userId },
    });
    if (!user) {
      return res.status(401).json({ error: 'User not found' });
    }

    const { accessToken, refreshToken } = generateTokens(user.id);
    await prisma.user.update({
      where: { id: user.id },
      data: { refreshToken },
    });

    res.cookie('refreshToken', refreshToken, getRefreshCookieOptions(req));
    return res.json({ accessToken, refreshToken });
  } catch (error) {
    console.error('Auth Exchange Error:', error);
    return res.status(500).json({ error: 'Token exchange failed' });
  }
};

const refresh = async (req, res) => {
  try {
    // Support BOTH HttpOnly cookie AND JSON body fallback for browsers blocking cross-site cookies
    const refreshToken = req.cookies?.refreshToken || req.body?.refreshToken;

    if (!refreshToken) {
      return res.status(401).json({ error: 'Refresh token not found' });
    }

    // Verify token signature & expiry
    const payload = jwt.verify(refreshToken, process.env.JWT_REFRESH_SECRET);

    // Check if token exists in database (hasn't been revoked/logged out)
    const user = await prisma.user.findUnique({
      where: { id: payload.userId },
    });

    if (!user || user.refreshToken !== refreshToken) {
      return res.status(403).json({ error: 'Invalid refresh token' });
    }

    // Issue new Access Token
    const accessToken = jwt.sign({ userId: user.id }, process.env.JWT_ACCESS_SECRET, {
      expiresIn: '15m',
    });

    // Keep cookie fresh for browsers that accept it
    res.cookie('refreshToken', refreshToken, getRefreshCookieOptions(req));
    res.json({ accessToken });
  } catch (error) {
    console.error('Refresh Error:', error);
    res.status(403).json({ error: 'Invalid or expired refresh token' });
  }
};

const logout = async (req, res) => {
  try {
    const refreshToken = req.cookies?.refreshToken || req.body?.refreshToken;

    if (refreshToken) {
      // Decode to get userId without throwing if expired
      const decoded = jwt.decode(refreshToken);
      if (decoded && decoded.userId) {
        // Clear refresh token from DB
        await prisma.user.update({
          where: { id: decoded.userId },
          data: { refreshToken: null },
        });
      }
    }

    res.clearCookie('refreshToken', getClearCookieOptions(req));
    res.json({ message: 'Logged out successfully' });
  } catch (error) {
    console.error('Logout Error:', error);
    res.status(500).json({ error: 'Logout failed' });
  }
};

module.exports = {
  githubLogin,
  githubCallback,
  exchangeCode,
  refresh,
  logout,
  getClearCookieOptions,
};
