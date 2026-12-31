#!/usr/bin/env node
// CRITICAL for MCP stdio transport: stdout MUST contain ONLY JSON-RPC frames!
// Redirect console.log to stderr BEFORE importing dotenv or any app modules.
console.log = console.error;

require('dotenv').config({ quiet: true });

const { StdioServerTransport } = require('@modelcontextprotocol/sdk/server/stdio.js');
const { resolveDefaultMcpUser } = require('./mcpAuth');
const { createAutoOpsMcpServer } = require('./mcpServer');

async function main() {
  const user = await resolveDefaultMcpUser({
    userId: process.env.MCP_USER_ID || null,
    githubUsername: process.env.MCP_DEFAULT_GITHUB_USERNAME || null,
  });

  if (!user) {
    console.error(
      '[AutoOps MCP stdio] No AutoOps user with a GitHub token found in PostgreSQL. Sign in once via GitHub OAuth in AutoOps AI or set MCP_DEFAULT_GITHUB_USERNAME.'
    );
    process.exit(1);
  }

  const server = createAutoOpsMcpServer({
    userId: user.id,
    username: user.username,
  });

  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.error(`[AutoOps MCP stdio] Ready (authenticated as GitHub user "${user.username}")`);
}

main().catch((err) => {
  console.error('[AutoOps MCP stdio] Fatal startup error:', err);
  process.exit(1);
});
