const crypto = require('crypto');
const jwt = require('jsonwebtoken');
const prisma = require('../utils/prismaClient');

const safeEqual = (a, b) => {
  const bufA = Buffer.from(String(a || ''), 'utf8');
  const bufB = Buffer.from(String(b || ''), 'utf8');
  if (bufA.length === 0 || bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
};

/**
 * Resolve the AutoOps user record for an API-key or stdio MCP session.
 * Priority: explicit userId -> explicit githubUsername -> MCP_DEFAULT_GITHUB_USERNAME -> most recent user with GitHub token.
 */
const resolveDefaultMcpUser = async ({ userId = null, githubUsername = null } = {}) => {
  if (userId) {
    const byId = await prisma.user.findUnique({
      where: { id: userId },
      select: { id: true, username: true, githubAccessToken: true },
    });
    if (byId) return byId;
  }

  const targetUsername = String(githubUsername || process.env.MCP_DEFAULT_GITHUB_USERNAME || '').trim();
  if (targetUsername) {
    const byUsername = await prisma.user.findFirst({
      where: {
        username: { equals: targetUsername, mode: 'insensitive' },
      },
      select: { id: true, username: true, githubAccessToken: true },
    });
    if (byUsername) return byUsername;
  }

  // Only auto-select a fallback user when the database is single-tenant (exact 1 user with a GitHub token).
  // If multiple users exist, fail closed so API-key / stdio callers never accidentally act as another user!
  if (typeof prisma.user.findMany === 'function') {
    const candidates = await prisma.user.findMany({
      where: {
        githubAccessToken: { not: null },
      },
      take: 2,
      select: { id: true, username: true, githubAccessToken: true },
    });
    if (candidates.length === 1) {
      return candidates[0];
    }
    if (candidates.length > 1) {
      const err = new Error(
        'Multiple AutoOps users exist in PostgreSQL. Set MCP_DEFAULT_GITHUB_USERNAME=<your-github-username> (or pass x-autoops-github-username header / user JWT) so MCP does not pick the wrong account.'
      );
      err.code = 'AMBIGUOUS_MCP_USER';
      throw err;
    }
    return null;
  }

  const fallbackUser = await prisma.user.findFirst({
    where: {
      githubAccessToken: { not: null },
    },
    orderBy: { updatedAt: 'desc' },
    select: { id: true, username: true, githubAccessToken: true },
  });
  return fallbackUser || null;
};

/**
 * Extract bearer token or API key from incoming HTTP request headers.
 */
const extractTokenFromRequest = (req) => {
  const authHeader = String(req.headers?.authorization || '').trim();
  if (authHeader.toLowerCase().startsWith('bearer ')) {
    return authHeader.slice(7).trim();
  }
  const mcpHeader = String(req.headers?.['x-mcp-api-key'] || req.headers?.['x-api-key'] || '').trim();
  return mcpHeader || null;
};

/**
 * Fail-closed Express middleware authenticating Streamable HTTP /mcp requests.
 * Supports:
 * 1. Dedicated MCP_API_KEY (via Authorization: Bearer <key> or x-mcp-api-key / x-api-key)
 * 2. Standard AutoOps JWT access token (via Authorization: Bearer <jwt>)
 */
const authenticateMcpRequest = async (req, res, next) => {
  try {
    const token = extractTokenFromRequest(req);
    if (!token) {
      return res.status(401).json({
        jsonrpc: '2.0',
        error: {
          code: -32001,
          message:
            'Unauthorized: provide Authorization: Bearer <MCP_API_KEY or AutoOps JWT> or x-mcp-api-key header.',
        },
        id: null,
      });
    }

    const configuredApiKey = String(process.env.MCP_API_KEY || '').trim();

    // Path 1: Dedicated MCP API Key
    if (configuredApiKey && safeEqual(token, configuredApiKey)) {
      const requestedUsername = String(req.headers?.['x-autoops-github-username'] || '').trim() || null;
      let user;
      try {
        user = await resolveDefaultMcpUser({ githubUsername: requestedUsername });
      } catch (resolveErr) {
        if (resolveErr.code === 'AMBIGUOUS_MCP_USER') {
          return res.status(400).json({
            jsonrpc: '2.0',
            error: { code: -32001, message: resolveErr.message },
            id: null,
          });
        }
        throw resolveErr;
      }
      if (!user) {
        return res.status(401).json({
          jsonrpc: '2.0',
          error: {
            code: -32001,
            message:
              'No AutoOps GitHub user found in database. Sign in via GitHub OAuth in AutoOps AI once, or set MCP_DEFAULT_GITHUB_USERNAME.',
          },
          id: null,
        });
      }
      req.mcpUser = {
        userId: user.id,
        username: user.username,
        authMethod: 'api_key',
      };
      return next();
    }

    // Path 2: Standard AutoOps JWT Access Token
    if (process.env.JWT_ACCESS_SECRET) {
      try {
        const decoded = jwt.verify(token, process.env.JWT_ACCESS_SECRET);
        if (decoded?.userId) {
          const user = await prisma.user.findUnique({
            where: { id: decoded.userId },
            select: { id: true, username: true },
          });
          if (user) {
            req.mcpUser = {
              userId: user.id,
              username: user.username,
              authMethod: 'jwt',
            };
            return next();
          }
        }
      } catch {
        // Fall through to 401
      }
    }

    return res.status(401).json({
      jsonrpc: '2.0',
      error: {
        code: -32001,
        message: 'Unauthorized: invalid MCP API key or expired AutoOps access token.',
      },
      id: null,
    });
  } catch (err) {
    console.error('[MCP Auth] Error:', err);
    return res.status(500).json({
      jsonrpc: '2.0',
      error: { code: -32603, message: 'Internal authentication error' },
      id: null,
    });
  }
};

module.exports = {
  safeEqual,
  resolveDefaultMcpUser,
  extractTokenFromRequest,
  authenticateMcpRequest,
};
