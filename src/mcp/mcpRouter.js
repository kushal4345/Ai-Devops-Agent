const express = require('express');
const { StreamableHTTPServerTransport } = require('@modelcontextprotocol/sdk/server/streamableHttp.js');
const { authenticateMcpRequest } = require('./mcpAuth');
const { createAutoOpsMcpServer } = require('./mcpServer');

const router = express.Router();

// Fail-closed auth on every /mcp request (MCP_API_KEY or AutoOps JWT Bearer)
router.use(authenticateMcpRequest);

// Stateless Streamable HTTP MCP handler (works cleanly across restarts & multi-instance deploys)
router.post('/', async (req, res) => {
  const mcpServer = createAutoOpsMcpServer(req.mcpUser);
  const transport = new StreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
    enableJsonResponse: true,
  });

  res.on('close', () => {
    transport.close().catch(() => {});
    mcpServer.close().catch(() => {});
  });

  try {
    await mcpServer.connect(transport);
    await transport.handleRequest(req, res, req.body);
  } catch (err) {
    console.error('[MCP HTTP] Error handling request:', err);
    if (!res.headersSent) {
      res.status(500).json({
        jsonrpc: '2.0',
        error: { code: -32603, message: 'Internal MCP server error' },
        id: null,
      });
    }
  }
});

// Stateless Streamable HTTP does not keep persistent GET SSE streams or DELETE sessions
router.get('/', (req, res) => {
  res.status(405).json({
    jsonrpc: '2.0',
    error: { code: -32000, message: 'Method not allowed: AutoOps MCP server uses stateless POST /mcp requests.' },
    id: null,
  });
});

router.delete('/', (req, res) => {
  res.status(405).json({
    jsonrpc: '2.0',
    error: { code: -32000, message: 'Method not allowed: AutoOps MCP server is stateless.' },
    id: null,
  });
});

module.exports = router;
