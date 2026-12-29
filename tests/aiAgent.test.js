const { HumanMessage, SystemMessage, AIMessage, ToolMessage } = require('@langchain/core/messages');
const {
  parseTestCounts,
  parseDiscoveredIssues,
  compactMessages,
  createGroqModelPool,
  DEFAULT_GROQ_MODELS,
} = require('../src/workers/aiAgent');

describe('parseTestCounts', () => {
  test('parses Jest test summary', () => {
    const logs = 'Test Suites: 1 failed, 1 passed, 2 total\nTests: 2 failed, 1 skipped, 5 passed, 8 total';
    expect(parseTestCounts(logs, false)).toEqual({
      totalTests: 8,
      passedTests: 5,
      failedTests: 2,
      skippedTests: 1,
    });
  });

  test('parses Pytest test summary', () => {
    const logs = '=== 1 failed, 4 passed, 2 skipped in 0.45s ===';
    expect(parseTestCounts(logs, false)).toEqual({
      totalTests: 7,
      passedTests: 4,
      failedTests: 1,
      skippedTests: 2,
    });
  });

  test('falls back gracefully for unknown test output', () => {
    expect(parseTestCounts('all good', true)).toEqual({
      totalTests: 1,
      passedTests: 1,
      failedTests: 0,
      skippedTests: 0,
    });
  });
});

describe('parseDiscoveredIssues', () => {
  test('parses fenced JSON issue array and normalizes fields', () => {
    const raw = [
      'Here are the discovered issues:',
      '```json',
      JSON.stringify([
        {
          title: 'Unhandled null token in authMiddleware',
          severity: 'HIGH',
          category: 'security',
          files: ['src/middlewares/authMiddleware.js'],
          summary: 'Missing null guard crashes server when header is malformed.',
          reproduction: 'Send Authorization: Bearer with empty token.',
          suggestedFix: 'Validate token presence before jwt.verify.',
        },
      ]),
      '```',
    ].join('\n');

    const parsed = parseDiscoveredIssues(raw);
    expect(parsed).toHaveLength(1);
    expect(parsed[0].title).toBe('Unhandled null token in authMiddleware');
    expect(parsed[0].severity).toBe('high');
    expect(parsed[0].files).toEqual(['src/middlewares/authMiddleware.js']);
    expect(parsed[0].body).toContain('### Summary');
    expect(parsed[0].labels).toEqual(['security']);
  });

  test('returns empty array on unparseable output', () => {
    expect(parseDiscoveredIssues('No JSON here')).toEqual([]);
  });
});

describe('compactMessages', () => {
  test('compacts older bulky tool outputs while preserving tool-call pairing and latest turns', () => {
    const sys = new SystemMessage('System instructions');
    const hugeBody = 'line of code\n'.repeat(250);
    const messages = [
      new HumanMessage('Solve issue #10'),
      new AIMessage({
        content: '',
        tool_calls: [{ id: 'tc1', name: 'read_file', args: { path: 'src/a.js', startLine: 1, endLine: 100 } }],
      }),
      new ToolMessage({ tool_call_id: 'tc1', name: 'read_file', content: hugeBody }),
      new AIMessage({
        content: '',
        tool_calls: [{ id: 'tc2', name: 'search_code', args: { pattern: 'foo' } }],
      }),
      new ToolMessage({ tool_call_id: 'tc2', name: 'search_code', content: 'src/b.js:12:foo()' }),
      new AIMessage({
        content: '',
        tool_calls: [{ id: 'tc3', name: 'search_code', args: { pattern: 'bar' } }],
      }),
      new ToolMessage({ tool_call_id: 'tc3', name: 'search_code', content: 'src/c.js:14:bar()' }),
      new AIMessage({
        content: '',
        tool_calls: [{ id: 'tc4', name: 'search_code', args: { pattern: 'baz' } }],
      }),
      new ToolMessage({ tool_call_id: 'tc4', name: 'search_code', content: 'src/d.js:18:baz()' }),
      new AIMessage({
        content: '',
        tool_calls: [{ id: 'tc5', name: 'read_file', args: { path: 'src/b.js', startLine: 1, endLine: 40 } }],
      }),
      new ToolMessage({ tool_call_id: 'tc5', name: 'read_file', content: 'latest file content here' }),
    ];

    const compacted = compactMessages(sys, messages, 5000);
    // System + Human + 5 turns (10 messages) = 12 messages
    expect(compacted).toHaveLength(12);
    // Turn 1 bulky ToolMessage (index 3) should be compacted into a short stub
    expect(compacted[3].content).toContain('[Earlier read_file compacted');
    expect(compacted[3].content.length).toBeLessThan(260);
    // Latest ToolMessage (last item) stays intact in full
    expect(compacted[compacted.length - 1].content).toBe('latest file content here');
  });
});

describe('createGroqModelPool', () => {
  test('immediately fails over across Groq models on 429 and 400 output_parse_failed without blocking', async () => {
    const calls = [];
    const pool = createGroqModelPool({
      models: ['openai/gpt-oss-20b', 'openai/gpt-oss-120b', 'qwen/qwen3.8-27b'],
      modelFactory: (modelName) => ({
        invoke: async () => {
          calls.push(modelName);
          if (modelName === 'openai/gpt-oss-20b') {
            const err = new Error('429 rate_limit_exceeded: try again in 14s');
            err.status = 429;
            throw err;
          }
          if (modelName === 'openai/gpt-oss-120b') {
            const err = new Error('400 {"error":{"code":"output_parse_failed","failed_generation":""}}');
            err.status = 400;
            throw err;
          }
          return new AIMessage('Fixed on fallback model!');
        },
      }),
    });

    const start = Date.now();
    const res = await pool.invoke({ messages: [new HumanMessage('hello')], tools: [] });
    const elapsed = Date.now() - start;

    expect(calls).toEqual(['openai/gpt-oss-20b', 'openai/gpt-oss-120b', 'qwen/qwen3.8-27b']);
    expect(res.content).toBe('Fixed on fallback model!');
    // Must switch instantaneously without sleeping
    expect(elapsed).toBeLessThan(1000);
    expect(DEFAULT_GROQ_MODELS).toContain('openai/gpt-oss-120b');
  });

  test('aggressively re-compacts oversized requests when Groq returns 413 or Requested >= Limit', async () => {
    const receivedLengths = [];
    const pool = createGroqModelPool({
      models: ['openai/gpt-oss-20b', 'openai/gpt-oss-120b'],
      modelFactory: (modelName) => ({
        invoke: async (msgs) => {
          receivedLengths.push(msgs.length);
          if (modelName === 'openai/gpt-oss-20b') {
            const err = new Error('413 Request too large: Limit 8000, Used 0, Requested 9200');
            err.status = 413;
            throw err;
          }
          return new AIMessage('Succeeded after compaction');
        },
      }),
    });

    const bulky = 'x'.repeat(2500);
    const msgs = [
      new SystemMessage('Sys'),
      new HumanMessage('Fix issue'),
      new AIMessage({ content: '', tool_calls: [{ id: '1', name: 'read_file', args: { path: 'a.js' } }] }),
      new ToolMessage({ tool_call_id: '1', name: 'read_file', content: bulky }),
      new AIMessage({ content: '', tool_calls: [{ id: '2', name: 'read_file', args: { path: 'b.js' } }] }),
      new ToolMessage({ tool_call_id: '2', name: 'read_file', content: bulky }),
      new AIMessage({ content: '', tool_calls: [{ id: '3', name: 'read_file', args: { path: 'c.js' } }] }),
      new ToolMessage({ tool_call_id: '3', name: 'read_file', content: bulky }),
    ];

    const res = await pool.invoke({ messages: msgs, tools: [] });
    expect(res.content).toBe('Succeeded after compaction');
    // Second call should have fewer messages after aggressive re-compaction to 1500 tokens
    expect(receivedLengths[1]).toBeLessThan(receivedLengths[0]);
  });
});
