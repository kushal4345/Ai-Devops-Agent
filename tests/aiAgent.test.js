const { HumanMessage, SystemMessage, AIMessage, ToolMessage } = require('@langchain/core/messages');
const { DynamicStructuredTool } = require('@langchain/core/tools');
const { z } = require('zod');
const {
  parseTestCounts,
  parseDiscoveredIssues,
  compactMessages,
  createModelPool,
  createGroqModelPool,
  toGeminiTools,
  toGeminiPayloadMessages,
  getUnifiedModelSpecs,
  DEFAULT_GROQ_MODELS,
  DEFAULT_GEMINI_MODELS,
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

describe('Gemini native integration & multi-provider pool', () => {
  test('toGeminiTools sanitizes Zod v4 schemas cleanly for Gemini REST API', () => {
    const readTool = new DynamicStructuredTool({
      name: 'read_file',
      description: 'Read file lines',
      schema: z.object({
        path: z.string(),
        startLine: z.number().int().min(1).default(1),
      }),
      func: async () => '',
    });

    const geminiTools = toGeminiTools([readTool]);
    expect(geminiTools).toHaveLength(1);
    const decl = geminiTools[0].functionDeclarations[0];
    expect(decl.name).toBe('read_file');
    expect(decl.parameters.$schema).toBeUndefined();
    expect(decl.parameters.additionalProperties).toBeUndefined();
    expect(decl.parameters.properties.path.type).toBe('string');
    expect(decl.parameters.properties.startLine.type).toBe('integer');
    expect(decl.parameters.properties.startLine.default).toBeUndefined();
  });

  test('toGeminiPayloadMessages preserves thoughtSignature and groups consecutive tool responses', () => {
    const messages = [
      new SystemMessage('You are a coder.'),
      new HumanMessage('Inspect files'),
      new AIMessage({
        content: '',
        tool_calls: [
          { id: 'c1', name: 'search_code', args: { pattern: 'foo' } },
          { id: 'c2', name: 'read_file', args: { path: 'a.js' } },
        ],
        additional_kwargs: {
          gemini_thought_signatures: { c1: 'real_sig_1' },
        },
      }),
      new ToolMessage({ tool_call_id: 'c1', name: 'search_code', content: 'a.js:1:foo' }),
      new ToolMessage({ tool_call_id: 'c2', name: 'read_file', content: 'const foo = 1;' }),
    ];

    const payload = toGeminiPayloadMessages(messages);
    expect(payload.systemInstruction.parts[0].text).toBe('You are a coder.');
    // user -> model -> user (both functionResponses merged into one user turn)
    expect(payload.contents).toHaveLength(3);
    expect(payload.contents[1].role).toBe('model');
    expect(payload.contents[1].parts[0].thoughtSignature).toBe('real_sig_1');
    expect(payload.contents[1].parts[1].thoughtSignature).toBe('skip_thought_signature_validator');
    expect(payload.contents[2].role).toBe('user');
    expect(payload.contents[2].parts).toHaveLength(2);
    expect(payload.contents[2].parts[0].functionResponse.name).toBe('search_code');
    expect(payload.contents[2].parts[1].functionResponse.name).toBe('read_file');
  });

  test('getUnifiedModelSpecs prioritizes Gemini models before Groq when GEMINI_API_KEY is set', () => {
    const origGemini = process.env.GEMINI_API_KEY;
    const origGroq = process.env.GROQ_API_KEY;
    try {
      process.env.GEMINI_API_KEY = 'test-gemini-key';
      process.env.GROQ_API_KEY = 'test-groq-key';
      const specs = getUnifiedModelSpecs();
      expect(specs[0].provider).toBe('gemini');
      expect(specs[0].model).toBe(DEFAULT_GEMINI_MODELS[0]);
      expect(specs[0].maxInputTokens).toBeGreaterThanOrEqual(12000);
      expect(specs.some((s) => s.provider === 'groq')).toBe(true);
    } finally {
      if (origGemini === undefined) delete process.env.GEMINI_API_KEY;
      else process.env.GEMINI_API_KEY = origGemini;
      if (origGroq === undefined) delete process.env.GROQ_API_KEY;
      else process.env.GROQ_API_KEY = origGroq;
    }
  });

  test('fails over from Gemini to Groq and auto-compacts for Groq token budget', async () => {
    const seen = [];
    const pool = createModelPool({
      models: ['gemini-3.5-flash', 'openai/gpt-oss-20b'],
      modelFactory: (modelName, _tools, spec) => ({
        invoke: async (msgs) => {
          seen.push({ modelName, provider: spec.provider, msgCount: msgs.length });
          if (spec.provider === 'gemini') {
            const err = new Error('Gemini 429 error: RESOURCE_EXHAUSTED');
            err.status = 429;
            throw err;
          }
          return new AIMessage('Recovered on Groq fallback');
        },
      }),
    });

    const bulky = 'line\n'.repeat(800);
    const msgs = [
      new SystemMessage('Sys'),
      new HumanMessage('Solve bug'),
      new AIMessage({ content: '', tool_calls: [{ id: '1', name: 'read_file', args: { path: 'a.js' } }] }),
      new ToolMessage({ tool_call_id: '1', name: 'read_file', content: bulky }),
      new AIMessage({ content: '', tool_calls: [{ id: '2', name: 'read_file', args: { path: 'b.js' } }] }),
      new ToolMessage({ tool_call_id: '2', name: 'read_file', content: bulky }),
      new AIMessage({ content: '', tool_calls: [{ id: '3', name: 'read_file', args: { path: 'c.js' } }] }),
      new ToolMessage({ tool_call_id: '3', name: 'read_file', content: bulky }),
    ];

    const res = await pool.invoke({ messages: msgs, tools: [] });
    expect(res.content).toBe('Recovered on Groq fallback');
    expect(seen[0].provider).toBe('gemini');
    expect(seen[1].provider).toBe('groq');
    expect(seen[1].msgCount).toBeLessThan(seen[0].msgCount);
  });
});
