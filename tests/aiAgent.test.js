const { HumanMessage, SystemMessage, AIMessage, ToolMessage } = require('@langchain/core/messages');
const { DynamicStructuredTool } = require('@langchain/core/tools');
const { z } = require('zod');
const {
  runAgent,
  parseTestCounts,
  parseDiscoveredIssues,
  compactMessages,
  createModelPool,
  createGroqModelPool,
  toGeminiTools,
  toGeminiPayloadMessages,
  extractIssueSignals,
  preLocalizeIssueFiles,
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
      parsedFromRunner: true,
    });
  });

  test('parses Pytest test summary', () => {
    const logs = '=== 1 failed, 4 passed, 2 skipped in 0.45s ===';
    expect(parseTestCounts(logs, false)).toEqual({
      totalTests: 7,
      passedTests: 4,
      failedTests: 1,
      skippedTests: 2,
      parsedFromRunner: true,
    });
  });

  test('parses Django/unittest and Mocha test summaries', () => {
    expect(parseTestCounts('Ran 12 tests in 0.41s\n\nOK', true)).toEqual({
      totalTests: 12,
      passedTests: 12,
      failedTests: 0,
      skippedTests: 0,
      parsedFromRunner: true,
    });
    expect(parseTestCounts('  5 passing (90ms)\n  2 failing\n  1 pending', false)).toEqual({
      totalTests: 8,
      passedTests: 5,
      failedTests: 2,
      skippedTests: 1,
      parsedFromRunner: true,
    });
  });

  test('returns honest zeros (never fake 1/1 passed) when no real unit test runner output is present', () => {
    expect(parseTestCounts('apps/api/issue.py | 2 +-', true)).toEqual({
      totalTests: 0,
      passedTests: 0,
      failedTests: 0,
      skippedTests: 0,
      parsedFromRunner: false,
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
          const totalChars = msgs.reduce((sum, m) => sum + String(m.content || '').length, 0);
          seen.push({ modelName, provider: spec.provider, msgCount: msgs.length, totalChars });
          if (spec.provider === 'gemini') {
            const err = new Error('Gemini 429 error: RESOURCE_EXHAUSTED');
            err.status = 429;
            throw err;
          }
          return new AIMessage('Recovered on Groq fallback');
        },
      }),
    });

    const bulky = 'line\n'.repeat(1200);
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
    expect(seen[1].totalChars).toBeLessThan(seen[0].totalChars);
  });
});

describe('runAgent end-to-end ToolNode execution', () => {
  test('executes search_code, read_file, and edit_file against sandbox without losing sandbox context', async () => {
    const files = {
      '/home/user/repo/src/task.js': 'export function updateProject(task, nextId) {\n  return { ...task, project_id: task.project_id };\n}\n',
    };
    const executedCmds = [];
    const mockSandbox = {
      commands: {
        run: async (cmd) => {
          executedCmds.push(cmd);
          if (cmd.includes('grep ')) {
            return { exitCode: 0, stdout: 'src/task.js:2:  return { ...task, project_id: task.project_id };', stderr: '' };
          }
          if (cmd.includes('wc -l')) {
            return { exitCode: 0, stdout: '3', stderr: '' };
          }
          if (cmd.includes('nl -ba')) {
            return {
              exitCode: 0,
              stdout: '1\texport function updateProject(task, nextId) {\n2\t  return { ...task, project_id: task.project_id };\n3\t}',
              stderr: '',
            };
          }
          if (cmd.includes('cat ')) {
            return { exitCode: 0, stdout: files['/home/user/repo/src/task.js'], stderr: '' };
          }
          return { exitCode: 0, stdout: 'src/task.js | 2 +-', stderr: '' };
        },
      },
      files: {
        write: async (p, content) => {
          files[p] = content;
        },
      },
    };

    let turn = 0;
    const mockPool = {
      specs: [{ id: 'gemini/gemini-3.5-flash', provider: 'gemini', model: 'gemini-3.5-flash', maxInputTokens: 12000 }],
      primaryBudget: 12000,
      invoke: async ({ messages }) => {
        turn++;
        if (turn === 1) {
          return new AIMessage({
            content: '',
            tool_calls: [{ id: 'tc1', name: 'search_code', args: { pattern: 'updateProject' }, type: 'tool_call' }],
          });
        }
        if (turn === 2) {
          // Verify search_code actually returned grep output (not a sandbox TypeError!)
          const lastToolMsg = messages[messages.length - 1];
          expect(String(lastToolMsg.content)).toContain('src/task.js:2:');
          return new AIMessage({
            content: '',
            tool_calls: [{ id: 'tc2', name: 'read_file', args: { path: 'src/task.js', startLine: 1, endLine: 10 }, type: 'tool_call' }],
          });
        }
        if (turn === 3) {
          const lastToolMsg = messages[messages.length - 1];
          expect(String(lastToolMsg.content)).toContain('project_id: task.project_id');
          return new AIMessage({
            content: '',
            tool_calls: [
              {
                id: 'tc3',
                name: 'edit_file',
                args: {
                  path: 'src/task.js',
                  oldText: 'return { ...task, project_id: task.project_id };',
                  newText: 'return { ...task, project_id: nextId };',
                  reason: 'Use nextId when moving task to another project',
                },
                type: 'tool_call',
              },
            ],
          });
        }
        const lastToolMsg = messages[messages.length - 1];
        expect(String(lastToolMsg.content)).toContain('Successfully patched src/task.js');
        return new AIMessage('**What the Issue Was:** Project ID reverted.\n**How It Was Solved:** Updated `updateProject` to assign `nextId`.');
      },
    };

    const logs = [];
    const res = await runAgent(mockSandbox, {
      testCommand: 'git diff --stat',
      initialLogs: 'Monorepo baseline skipped.',
      modelPool: mockPool,
      enableReviewGate: false,
      issueContext: {
        upstreamFullName: 'makeplane/plane',
        issueNumber: 2733,
        issueTitle: 'Unable to transfer task to another project',
        issueBody: 'Project reverts back after selection.',
      },
      onLog: (m) => logs.push(m),
    });

    expect(res.isFixed).toBe(true);
    expect(res.modifiedFiles).toEqual([
      { filePath: 'src/task.js', description: 'Use nextId when moving task to another project' },
    ]);
    expect(files['/home/user/repo/src/task.js']).toContain('project_id: nextId');
    expect(logs.some((l) => l.includes('Tool: search_code("updateProject")'))).toBe(true);
    expect(logs.some((l) => l.includes('Patched file: src/task.js'))).toBe(true);
  });

  test('blocks duplicate identical search_code calls and supports find_files', async () => {
    const mockSandbox = {
      commands: {
        run: async (cmd) => {
          if (cmd.includes('-iname')) {
            return { exitCode: 0, stdout: 'apps/web/components/issue-modal.tsx', stderr: '' };
          }
          if (cmd.includes('grep ')) {
            return { exitCode: 0, stdout: 'apps/web/components/issue-modal.tsx:12:project_id', stderr: '' };
          }
          if (cmd.includes('cat ')) {
            return { exitCode: 0, stdout: 'const x = 1;\n', stderr: '' };
          }
          return { exitCode: 0, stdout: 'apps/web', stderr: '' };
        },
      },
      files: { write: async () => {} },
    };

    let turn = 0;
    let dupGuardMessage = '';
    const mockPool = {
      specs: [{ id: 'gemini/gemini-3.1-pro-preview-customtools', provider: 'gemini', model: 'gemini-3.1-pro-preview-customtools', maxInputTokens: 28000 }],
      primaryBudget: 28000,
      invoke: async ({ messages }) => {
        turn++;
        if (turn === 1) {
          return new AIMessage({
            content: '',
            tool_calls: [{ id: 'f1', name: 'find_files', args: { pattern: 'issue-modal', path: 'apps/web' }, type: 'tool_call' }],
          });
        }
        if (turn === 2) {
          return new AIMessage({
            content: '',
            tool_calls: [{ id: 's1', name: 'search_code', args: { pattern: 'project_id' }, type: 'tool_call' }],
          });
        }
        if (turn === 3) {
          // Repeat exact same search_code call
          return new AIMessage({
            content: '',
            tool_calls: [{ id: 's2', name: 'search_code', args: { pattern: 'project_id' }, type: 'tool_call' }],
          });
        }
        if (turn === 4) {
          dupGuardMessage = String(messages[messages.length - 1].content);
          return new AIMessage({
            content: '',
            tool_calls: [{ id: 'e1', name: 'edit_file', args: { path: 'apps/web/components/issue-modal.tsx', oldText: 'const x = 1;', newText: 'const x = 2;' }, type: 'tool_call' }],
          });
        }
        return new AIMessage('Fixed.');
      },
    };

    const res = await runAgent(mockSandbox, {
      testCommand: 'git diff --stat',
      initialLogs: 'Monorepo',
      modelPool: mockPool,
      issueContext: { upstreamFullName: 'makeplane/plane', issueNumber: 2733, issueTitle: 'Fix transfer', issueBody: 'Reverts' },
    });

    expect(res.isFixed).toBe(true);
    expect(dupGuardMessage).toContain('You already ran search_code("project_id") earlier');
  });

  test('enters Implementation Phase and locks search tools before step limit when no edits made yet', async () => {
    const mockSandbox = {
      commands: {
        run: async (cmd) => {
          if (cmd.includes('cat ')) return { exitCode: 0, stdout: 'const a = 1;\n', stderr: '' };
          return { exitCode: 0, stdout: 'src/a.js:1:const a = 1;', stderr: '' };
        },
      },
      files: { write: async () => {} },
    };

    const toolNamesPerStep = [];
    let turn = 0;
    const mockPool = {
      specs: [{ id: 'gemini/gemini-3.6-flash', provider: 'gemini', model: 'gemini-3.6-flash', maxInputTokens: 28000 }],
      primaryBudget: 28000,
      invoke: async ({ tools }) => {
        turn++;
        toolNamesPerStep.push(tools.map((t) => t.name));
        if (turn <= 17) {
          return new AIMessage({
            content: '',
            tool_calls: [{ id: `r${turn}`, name: 'read_file', args: { path: 'src/a.js', startLine: 1, endLine: 10 }, type: 'tool_call' }],
          });
        }
        if (turn === 18) {
          return new AIMessage({
            content: '',
            tool_calls: [{ id: 'e1', name: 'edit_file', args: { path: 'src/a.js', oldText: 'const a = 1;', newText: 'const a = 2;' }, type: 'tool_call' }],
          });
        }
        return new AIMessage('Applied fix.');
      },
    };

    const res = await runAgent(mockSandbox, {
      testCommand: 'git diff --stat',
      initialLogs: 'Monorepo',
      modelPool: mockPool,
      enableReviewGate: false,
      issueContext: { upstreamFullName: 'org/repo', issueNumber: 1, issueTitle: 'Fix a', issueBody: 'Change a' },
    });

    expect(res.isFixed).toBe(true);
    // Step 1 has all 7 tools including search_code & find_files
    expect(toolNamesPerStep[0]).toContain('search_code');
    expect(toolNamesPerStep[0]).toContain('find_files');
    // Step 17 (index 16) enters Implementation Phase -> search tools removed, edit_file kept!
    expect(toolNamesPerStep[16]).not.toContain('search_code');
    expect(toolNamesPerStep[16]).not.toContain('find_files');
    expect(toolNamesPerStep[16]).toContain('edit_file');
  });

  test('rejects no-op edit_file calls (oldText === newText) so agent cannot reward-hack verification', async () => {
    const files = { '/home/user/repo/src/a.js': 'const a = 1;\n' };
    const mockSandbox = {
      commands: {
        run: async (cmd) => {
          if (cmd.includes('cat ')) return { exitCode: 0, stdout: files['/home/user/repo/src/a.js'], stderr: '' };
          if (cmd.includes('git status --porcelain')) {
            return { exitCode: 0, stdout: files['/home/user/repo/src/a.js'] !== 'const a = 1;\n' ? ' M src/a.js' : '', stderr: '' };
          }
          return { exitCode: 0, stdout: 'src/a.js | 2 +-', stderr: '' };
        },
      },
      files: {
        write: async (p, content) => {
          files[p] = content;
        },
      },
    };

    let turn = 0;
    let noopErrorMsg = '';
    const mockPool = {
      specs: [{ id: 'gemini/gemini-3.6-flash', provider: 'gemini', model: 'gemini-3.6-flash', maxInputTokens: 28000 }],
      primaryBudget: 28000,
      invoke: async ({ messages }) => {
        turn++;
        if (turn === 1) {
          // Attempt a no-op edit
          return new AIMessage({
            content: '',
            tool_calls: [{ id: 'n1', name: 'edit_file', args: { path: 'src/a.js', oldText: 'const a = 1;', newText: 'const a = 1;', reason: 'no-op' }, type: 'tool_call' }],
          });
        }
        if (turn === 2) {
          noopErrorMsg = String(messages[messages.length - 1].content);
          return new AIMessage({
            content: '',
            tool_calls: [{ id: 'e1', name: 'edit_file', args: { path: 'src/a.js', oldText: 'const a = 1;', newText: 'const a = 2;', reason: 'real fix' }, type: 'tool_call' }],
          });
        }
        return new AIMessage('Applied real fix.');
      },
    };

    const res = await runAgent(mockSandbox, {
      testCommand: 'git diff --stat',
      initialLogs: 'Monorepo',
      modelPool: mockPool,
      issueContext: { upstreamFullName: 'org/repo', issueNumber: 2, issueTitle: 'Fix a', issueBody: 'Set a = 2' },
    });

    expect(noopErrorMsg).toContain('no-op edit rejected');
    expect(res.isFixed).toBe(true);
    expect(res.modifiedFiles).toEqual([{ filePath: 'src/a.js', description: 'real fix' }]);
    expect(files['/home/user/repo/src/a.js']).toBe('const a = 2;\n');
  });

  test('extractIssueSignals and preLocalizeIssueFiles rank top candidate files before Turn 1', async () => {
    const signals = extractIssueSignals(
      '[feature]: Read relations and dependencies of many work items',
      'On list endpoints, `expand=relations` and `expand=dependencies` return 400 "Unknown expand" in apps/api/serializers/issue.py.'
    );
    expect(signals).toContain('issue.py');
    expect(signals).toContain('Unknown expand');
    expect(signals).toContain('relations');
    expect(signals).toContain('dependencies');

    const mockSandbox = {
      commands: {
        run: async (cmd) => {
          if (cmd.includes("-F 'Unknown expand'")) {
            return { exitCode: 0, stdout: 'apps/api/serializers/base.py:92:raise ValidationError("Unknown expand")', stderr: '' };
          }
          if (cmd.includes("-F 'relations'")) {
            return { exitCode: 0, stdout: 'apps/api/serializers/base.py:40:relations = []\napps/api/views/issue.py:2510:def relations():', stderr: '' };
          }
          if (cmd.includes("-iname '*relations*'")) {
            return { exitCode: 0, stdout: 'apps/api/views/relations.py', stderr: '' };
          }
          return { exitCode: 0, stdout: '', stderr: '' };
        },
      },
    };

    const summary = await preLocalizeIssueFiles(mockSandbox, {
      title: 'Read relations',
      body: 'Returns "Unknown expand" for `relations`',
    });
    expect(summary).toContain('1. apps/api/serializers/base.py');
    expect(summary).toContain('L92:');
  });

  test('supports file_outline, get_git_diff, and returns instant post-edit syntax diagnostics', async () => {
    const files = { '/home/user/repo/src/calc.js': 'function add(a, b) {\n  return a - b;\n}\n' };
    let syntaxBroken = false;
    const mockSandbox = {
      commands: {
        run: async (cmd) => {
          if (cmd.includes('grep -nE')) {
            return { exitCode: 0, stdout: '1:function add(a, b) {', stderr: '' };
          }
          if (cmd.includes('wc -l')) return { exitCode: 0, stdout: '3', stderr: '' };
          if (cmd.includes('cat ')) return { exitCode: 0, stdout: files['/home/user/repo/src/calc.js'], stderr: '' };
          if (cmd.includes('node --check')) {
            return syntaxBroken
              ? { exitCode: 1, stdout: '', stderr: 'SyntaxError: Unexpected token' }
              : { exitCode: 0, stdout: '', stderr: '' };
          }
          if (cmd.includes('git diff --stat')) return { exitCode: 0, stdout: 'src/calc.js | 2 +-\n---\n+  return a + b;', stderr: '' };
          if (cmd.includes('git status --porcelain')) return { exitCode: 0, stdout: ' M src/calc.js', stderr: '' };
          return { exitCode: 0, stdout: '', stderr: '' };
        },
      },
      files: {
        write: async (p, content) => {
          files[p] = content;
          syntaxBroken = content.includes('return a + ;');
        },
      },
    };

    let turn = 0;
    let diagMsg = '';
    let outlineMsg = '';
    let diffMsg = '';
    const mockPool = {
      specs: [{ id: 'gemini/gemini-3.6-flash', provider: 'gemini', model: 'gemini-3.6-flash', maxInputTokens: 28000 }],
      primaryBudget: 28000,
      invoke: async ({ messages }) => {
        turn++;
        if (turn === 1) {
          return new AIMessage({
            content: '',
            tool_calls: [{ id: 'o1', name: 'file_outline', args: { path: 'src/calc.js' }, type: 'tool_call' }],
          });
        }
        if (turn === 2) {
          outlineMsg = String(messages[messages.length - 1].content);
          // Introduce an intentional syntax error first to verify instant diagnostics!
          return new AIMessage({
            content: '',
            tool_calls: [{ id: 'e1', name: 'edit_file', args: { path: 'src/calc.js', oldText: 'return a - b;', newText: 'return a + ;' }, type: 'tool_call' }],
          });
        }
        if (turn === 3) {
          diagMsg = String(messages[messages.length - 1].content);
          // Fix syntax error immediately
          return new AIMessage({
            content: '',
            tool_calls: [{ id: 'e2', name: 'edit_file', args: { path: 'src/calc.js', oldText: 'return a + ;', newText: 'return a + b;' }, type: 'tool_call' }],
          });
        }
        if (turn === 4) {
          return new AIMessage({
            content: '',
            tool_calls: [{ id: 'd1', name: 'get_git_diff', args: {}, type: 'tool_call' }],
          });
        }
        diffMsg = String(messages[messages.length - 1].content);
        return new AIMessage('Fixed addition bug and verified diff.');
      },
    };

    const res = await runAgent(mockSandbox, {
      testCommand: 'node --check src/calc.js',
      initialLogs: 'add(1,2) returned -1',
      modelPool: mockPool,
      issueContext: { upstreamFullName: 'org/calc', issueNumber: 5, issueTitle: 'add subtracts', issueBody: 'Fix add in src/calc.js' },
    });

    expect(res.isFixed).toBe(true);
    expect(outlineMsg).toContain('1:function add(a, b) {');
    expect(diagMsg).toContain('instant syntax check FAILED');
    expect(diagMsg).toContain('SyntaxError');
    expect(diffMsg).toContain('+  return a + b;');
    expect(files['/home/user/repo/src/calc.js']).toContain('return a + b;');
  });

  test('Senior Code-Review Completeness Gate rejects incomplete patch and sends agent back to finish missing layers', async () => {
    const files = {
      '/home/user/repo/apps/api/issue.py': 'read_only = ["project"]\n',
      '/home/user/repo/apps/web/store.ts': 'updateIssue(id) { return oldProject; }\n',
    };
    const attemptsSeen = [];
    const mockSandbox = {
      commands: {
        run: async (cmd) => {
          if (cmd.includes('cat ') && cmd.includes('/home/user/repo/apps/api/issue.py')) {
            return { exitCode: 0, stdout: files['/home/user/repo/apps/api/issue.py'], stderr: '' };
          }
          if (cmd.includes('cat ') && cmd.includes('/home/user/repo/apps/web/store.ts')) {
            return { exitCode: 0, stdout: files['/home/user/repo/apps/web/store.ts'], stderr: '' };
          }
          if (cmd.includes('git status --porcelain')) {
            return { exitCode: 0, stdout: ' M apps/api/issue.py', stderr: '' };
          }
          if (cmd.includes('git diff')) {
            return {
              exitCode: 0,
              stdout: `diff --git a/apps/api/issue.py\n+${files['/home/user/repo/apps/api/issue.py']}\n+${files['/home/user/repo/apps/web/store.ts']}`,
              stderr: '',
            };
          }
          return { exitCode: 0, stdout: '', stderr: '' };
        },
      },
      files: {
        write: async (p, content) => {
          files[p] = content;
        },
      },
    };

    let devTurn = 0;
    let criticCalls = 0;
    const mockPool = {
      specs: [{ id: 'gemini/gemini-3.6-flash', provider: 'gemini', model: 'gemini-3.6-flash', maxInputTokens: 28000 }],
      primaryBudget: 28000,
      invoke: async ({ tools }) => {
        // Critic calls have tools: []
        if (!tools || tools.length === 0) {
          criticCalls++;
          if (criticCalls === 1) {
            return new AIMessage(
              JSON.stringify({
                approved: false,
                missing: ['Frontend store in apps/web/store.ts still returns oldProject'],
              })
            );
          }
          return new AIMessage(JSON.stringify({ approved: true, missing: [] }));
        }
        devTurn++;
        if (devTurn === 1) {
          return new AIMessage({
            content: '',
            tool_calls: [{ id: 'e1', name: 'edit_file', args: { path: 'apps/api/issue.py', oldText: 'read_only = ["project"]', newText: 'read_only = []' }, type: 'tool_call' }],
          });
        }
        if (devTurn === 2) {
          return new AIMessage('Updated serializer.');
        }
        if (devTurn === 3) {
          return new AIMessage({
            content: '',
            tool_calls: [{ id: 'e2', name: 'edit_file', args: { path: 'apps/web/store.ts', oldText: 'return oldProject;', newText: 'return nextProject;' }, type: 'tool_call' }],
          });
        }
        return new AIMessage('Updated both backend serializer and frontend store.');
      },
    };

    const res = await runAgent(mockSandbox, {
      testCommand: 'git diff --stat',
      initialLogs: 'Monorepo',
      modelPool: mockPool,
      enableReviewGate: true,
      issueContext: {
        upstreamFullName: 'makeplane/plane',
        issueNumber: 2733,
        issueTitle: 'Unable to transfer task to another project',
        issueBody: 'Frontend re-renders back to original project after selecting another project.',
      },
      onAttempt: async (a) => attemptsSeen.push(a),
    });

    expect(criticCalls).toBe(2);
    expect(attemptsSeen).toHaveLength(2);
    expect(attemptsSeen[0].passed).toBe(false);
    expect(attemptsSeen[0].failureType).toBe('INCOMPLETE_FIX');
    expect(attemptsSeen[1].passed).toBe(true);
    expect(res.isFixed).toBe(true);
    expect(files['/home/user/repo/apps/web/store.ts']).toContain('return nextProject;');
  });

  test('extractIssueSignals strips Markdown images, URLs, and template checkboxes', () => {
    const signals = extractIssueSignals(
      '[bug]: Unable to transfer or update a task to another project',
      [
        '### Is there an existing issue for this?',
        '- [X] I have searched the existing issues',
        '### Current Behavior',
        'When transferring a task to another project via `project_id` update, it reverts back.',
        '![image](https://github.com/makeplane/plane/assets/12345/abcd-efgh.png)',
        '### Browser',
        'Google Chrome',
      ].join('\n')
    );

    expect(signals).toContain('project_id');
    expect(signals).toContain('transfer');
    expect(signals.map((s) => s.toLowerCase())).not.toContain('searched');
    expect(signals.map((s) => s.toLowerCase())).not.toContain('image');
    expect(signals.map((s) => s.toLowerCase())).not.toContain('https');
    expect(signals.map((s) => s.toLowerCase())).not.toContain('chrome');
    expect(signals.map((s) => s.toLowerCase())).not.toContain('github');
  });

  test('compactMessages trims oversized turn 0 under tight Groq budget so latest read_file is kept', () => {
    const sys = new SystemMessage('System prompt');
    const hugeInitial = new HumanMessage(`Issue details:\n${'A'.repeat(6000)}`);
    const readCall = new AIMessage({
      content: '',
      tool_calls: [{ id: 'r1', name: 'read_file', args: { path: 'apps/api/issue.py', startLine: 1, endLine: 100 } }],
    });
    const readResult = new ToolMessage({
      tool_call_id: 'r1',
      name: 'read_file',
      content: 'class IssueSerializer:\n    project_id = fields.UUIDField()',
    });

    const compacted = compactMessages(sys, [hugeInitial, readCall, readResult], 3400);
    // System + trimmed Human + latest readCall + latest readResult = 4 messages (NOT dropped!)
    expect(compacted).toHaveLength(4);
    expect(compacted[1].content).toContain('[issue context trimmed for compact model]');
    expect(compacted[3].content).toContain('class IssueSerializer');
  });

  test('createModelPool puts daily RPD-exhausted model on long cooldown and never hammers it', async () => {
    const calls = [];
    const logs = [];
    const pool = createModelPool({
      models: ['openai/gpt-oss-20b', 'openai/gpt-oss-120b'],
      modelFactory: (modelName) => ({
        invoke: async () => {
          calls.push(modelName);
          if (modelName === 'openai/gpt-oss-20b') {
            const err = new Error('429 rate_limit_exceeded: Limit 100, Used 100, Requested 1');
            err.status = 429;
            throw err;
          }
          return new AIMessage('Handled cleanly by fallback');
        },
      }),
    });

    // Two sequential calls: 20b should only be tried ONCE, never retried on second invoke!
    const res1 = await pool.invoke({
      messages: [new SystemMessage('Sys'), new HumanMessage('Turn 1')],
      tools: [],
      log: async (m) => logs.push(m),
    });
    const res2 = await pool.invoke({
      messages: [new SystemMessage('Sys'), new HumanMessage('Turn 2')],
      tools: [],
      log: async (m) => logs.push(m),
    });

    expect(res1.content).toBe('Handled cleanly by fallback');
    expect(res2.content).toBe('Handled cleanly by fallback');
    expect(calls).toEqual(['openai/gpt-oss-20b', 'openai/gpt-oss-120b', 'openai/gpt-oss-120b']);
  });

  test('blocks identical read_file loop after 2 repeats and resets after edit_file', async () => {
    const files = { '/home/user/repo/src/x.js': 'const x = 1;\n' };
    const mockSandbox = {
      commands: {
        run: async (cmd) => {
          if (cmd.includes('wc -l')) return { exitCode: 0, stdout: '1', stderr: '' };
          if (cmd.includes('nl -ba')) return { exitCode: 0, stdout: `1\t${files['/home/user/repo/src/x.js'].trim()}`, stderr: '' };
          if (cmd.includes('cat ')) return { exitCode: 0, stdout: files['/home/user/repo/src/x.js'], stderr: '' };
          if (cmd.includes('git status --porcelain')) return { exitCode: 0, stdout: ' M src/x.js', stderr: '' };
          return { exitCode: 0, stdout: 'src/x.js | 2 +-', stderr: '' };
        },
      },
      files: {
        write: async (p, content) => {
          files[p] = content;
        },
      },
    };

    let turn = 0;
    let thirdReadResp = '';
    let postEditReadResp = '';
    const mockPool = {
      specs: [{ id: 'gemini/gemini-4-helium', provider: 'gemini', model: 'gemini-4-helium', maxInputTokens: 28000 }],
      primaryBudget: 28000,
      invoke: async ({ messages }) => {
        turn++;
        if (turn <= 3) {
          return new AIMessage({
            content: '',
            tool_calls: [{ id: `r${turn}`, name: 'read_file', args: { path: 'src/x.js', startLine: 1, endLine: 20 }, type: 'tool_call' }],
          });
        }
        if (turn === 4) {
          thirdReadResp = String(messages[messages.length - 1].content);
          return new AIMessage({
            content: '',
            tool_calls: [{ id: 'e1', name: 'edit_file', args: { path: 'src/x.js', oldText: 'const x = 1;', newText: 'const x = 2;' }, type: 'tool_call' }],
          });
        }
        if (turn === 5) {
          // Re-reading after edit should be allowed again (counter reset!)
          return new AIMessage({
            content: '',
            tool_calls: [{ id: 'r4', name: 'read_file', args: { path: 'src/x.js', startLine: 1, endLine: 20 }, type: 'tool_call' }],
          });
        }
        postEditReadResp = String(messages[messages.length - 1].content);
        return new AIMessage('Fixed x to 2.');
      },
    };

    const res = await runAgent(mockSandbox, {
      testCommand: 'git diff --stat',
      initialLogs: 'Monorepo',
      modelPool: mockPool,
      enableReviewGate: false,
      issueContext: { upstreamFullName: 'org/repo', issueNumber: 9, issueTitle: 'Fix x', issueBody: 'Set x = 2' },
    });

    expect(res.isFixed).toBe(true);
    expect(thirdReadResp).toContain('You ALREADY read src/x.js:1-20 2 times earlier');
    expect(postEditReadResp).toContain('const x = 2;');
  });

  test('FINAL IMPLEMENTATION PHASE exposes ONLY edit_file and write_file (no get_git_diff escape hatch)', async () => {
    const mockSandbox = {
      commands: {
        run: async (cmd) => {
          if (cmd.includes('cat ')) return { exitCode: 0, stdout: 'const a = 1;\n', stderr: '' };
          if (cmd.includes('git status --porcelain')) return { exitCode: 0, stdout: ' M src/a.js', stderr: '' };
          return { exitCode: 0, stdout: 'src/a.js | 2 +-', stderr: '' };
        },
      },
      files: { write: async () => {} },
    };

    const toolNamesPerStep = [];
    let turn = 0;
    const mockPool = {
      specs: [{ id: 'gemini/gemini-4-helium', provider: 'gemini', model: 'gemini-4-helium', maxInputTokens: 28000 }],
      primaryBudget: 28000,
      invoke: async ({ tools }) => {
        turn++;
        toolNamesPerStep.push(tools.map((t) => t.name));
        // gemini maxToolSteps = 22 -> inEditOnlyPhase starts at step 20 (index 19)
        if (turn <= 19) {
          return new AIMessage({
            content: '',
            tool_calls: [{ id: `r${turn}`, name: 'read_file', args: { path: `src/f${turn}.js`, startLine: 1, endLine: 10 }, type: 'tool_call' }],
          });
        }
        if (turn === 20) {
          return new AIMessage({
            content: '',
            tool_calls: [{ id: 'e1', name: 'edit_file', args: { path: 'src/a.js', oldText: 'const a = 1;', newText: 'const a = 2;' }, type: 'tool_call' }],
          });
        }
        return new AIMessage('Applied fix.');
      },
    };

    const res = await runAgent(mockSandbox, {
      testCommand: 'git diff --stat',
      initialLogs: 'Monorepo',
      modelPool: mockPool,
      enableReviewGate: false,
      issueContext: { upstreamFullName: 'org/repo', issueNumber: 10, issueTitle: 'Fix a', issueBody: 'Set a = 2' },
    });

    expect(res.isFixed).toBe(true);
    expect(toolNamesPerStep[19]).toEqual(['edit_file', 'write_file']);
  });
});
