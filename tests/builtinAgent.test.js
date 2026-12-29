const { HumanMessage, SystemMessage, AIMessage } = require('@langchain/core/messages');
const axios = require('axios');

describe('Phase 3: Builtin Agent Overhaul (Items 8-16)', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  // Item 8: read_file whole lines, real last line, nextStartLine, ~14000 chars, no ALREADY read refusal
  test('Item 8: read_file returns whole lines, real last line, nextStartLine, ~14000 char budget, and never refuses re-reads', async () => {
    const { runAgent } = require('../src/workers/aiAgent');
    // Build 120 lines of 200 chars each (~24,000 chars total) so 14,000 char cap triggers mid-range
    const fileLines = Array.from({ length: 120 }, (_, i) => `const line_${String(i + 1).padStart(3, '0')} = "${'x'.repeat(170)}";`);
    const numberedOutput = fileLines.map((l, i) => `${i + 1}\t${l}`).join('\n');

    const mockSandbox = {
      commands: {
        run: jest.fn(async (cmd) => {
          if (cmd.includes('wc -l')) return { exitCode: 0, stdout: '120\n', stderr: '' };
          if (cmd.includes('nl -ba')) {
            const m = cmd.match(/sed -n '(\d+),(\d+)p'/);
            const s = m ? parseInt(m[1], 10) : 1;
            const e = m ? parseInt(m[2], 10) : 120;
            return {
              exitCode: 0,
              stdout: fileLines.slice(s - 1, e).map((l, idx) => `${s + idx}\t${l}`).join('\n'),
              stderr: '',
            };
          }
          if (cmd.includes('cat ')) return { exitCode: 0, stdout: fileLines.join('\n') + '\n', stderr: '' };
          if (cmd.includes('git status --porcelain')) return { exitCode: 0, stdout: ' M src/big.js\n', stderr: '' };
          return { exitCode: 0, stdout: 'ok', stderr: '' };
        }),
      },
      files: { write: jest.fn(async () => {}) },
    };

    const readOutputs = [];
    let turn = 0;
    const mockPool = {
      specs: [{ id: 'gemini/gemini-helium', provider: 'gemini', model: 'gemini-helium', maxInputTokens: 28000 }],
      primaryBudget: 28000,
      invoke: async ({ messages }) => {
        turn++;
        if (turn <= 4) {
          if (turn > 1) readOutputs.push(String(messages[messages.length - 1].content));
          return new AIMessage({
            content: '',
            tool_calls: [{ id: `r${turn}`, name: 'read_file', args: { path: 'src/big.js', startLine: 1, endLine: 120 }, type: 'tool_call' }],
          });
        }
        if (turn === 5) {
          readOutputs.push(String(messages[messages.length - 1].content));
          return new AIMessage({
            content: '',
            tool_calls: [{ id: 'e1', name: 'edit_file', args: { path: 'src/big.js', oldText: fileLines[0], newText: 'const line_001 = "fixed";' }, type: 'tool_call' }],
          });
        }
        return new AIMessage('Done.');
      },
    };

    await runAgent(mockSandbox, {
      testCommand: 'npm test',
      initialLogs: 'Test fail',
      modelPool: mockPool,
      enableReviewGate: false,
      issueContext: { upstreamFullName: 'acme/app', issueNumber: 1, issueTitle: 'Fix', issueBody: 'Fix line 1' },
    });

    const firstRead = readOutputs[0];
    // Budget around ~14,000 chars (much larger than old 4500!)
    expect(firstRead.length).toBeGreaterThan(8000);
    expect(firstRead.length).toBeLessThanOrEqual(15500);
    // Must report REAL last line (< 120) and nextStartLine
    const rangeMatch = firstRead.match(/lines 1-(\d+) of 120/);
    expect(rangeMatch).not.toBeNull();
    const realEnd = parseInt(rangeMatch[1], 10);
    expect(realEnd).toBeLessThan(120);
    expect(firstRead).toContain(`nextStartLine=${realEnd + 1}`);
    // Last returned code line must be a WHOLE line (ends with ";), never sliced mid-line!
    const contentLines = firstRead.split('\n').filter((l) => /^\d+\tconst line_/.test(l));
    expect(contentLines.length).toBe(realEnd);
    expect(contentLines[contentLines.length - 1].endsWith('";')).toBe(true);
    // Must NEVER refuse on 3rd or 4th identical read!
    expect(readOutputs[2]).not.toMatch(/ALREADY read/i);
    expect(readOutputs[3]).not.toMatch(/ALREADY read/i);
    expect(readOutputs[3]).toContain('const line_001');
  });

  // Item 9: Enforce tool locks at execution time
  test('Item 9: enforces tool locks at execution time when model calls an unoffered/locked tool', async () => {
    const { runAgent } = require('../src/workers/aiAgent');
    const grepExecutedAfterLock = [];
    let lockedPhaseEntered = false;

    const mockSandbox = {
      commands: {
        run: jest.fn(async (cmd) => {
          if (lockedPhaseEntered && cmd.includes('grep ')) {
            grepExecutedAfterLock.push(cmd);
          }
          if (cmd.includes('cat ')) return { exitCode: 0, stdout: 'const a = 1;\n', stderr: '' };
          if (cmd.includes('git status --porcelain')) return { exitCode: 0, stdout: ' M src/a.js\n', stderr: '' };
          return { exitCode: 0, stdout: 'ok', stderr: '' };
        }),
      },
      files: { write: jest.fn(async () => {}) },
    };

    let turn = 0;
    let lockRefusalMessage = '';
    const mockPool = {
      specs: [{ id: 'gemini/gemini-helium', provider: 'gemini', model: 'gemini-helium', maxInputTokens: 28000 }],
      primaryBudget: 28000,
      invoke: async ({ messages, tools }) => {
        turn++;
        const toolNames = (tools || []).map((t) => t.name);
        if (turn <= 16) {
          return new AIMessage({
            content: '',
            tool_calls: [{ id: `r${turn}`, name: 'read_file', args: { path: `src/f${turn}.js`, startLine: 1, endLine: 5 }, type: 'tool_call' }],
          });
        }
        // Step 17 is Implementation Phase: search_code is NOT offered, yet rogue model calls it anyway!
        if (turn === 17) {
          expect(toolNames).not.toContain('search_code');
          lockedPhaseEntered = true;
          return new AIMessage({
            content: '',
            tool_calls: [{ id: 'rogue1', name: 'search_code', args: { pattern: 'secret_rogue_search' }, type: 'tool_call' }],
          });
        }
        if (turn === 18) {
          lockRefusalMessage = String(messages[messages.length - 1].content);
          return new AIMessage({
            content: '',
            tool_calls: [{ id: 'e1', name: 'edit_file', args: { path: 'src/a.js', oldText: 'const a = 1;', newText: 'const a = 2;' }, type: 'tool_call' }],
          });
        }
        return new AIMessage('Fixed.');
      },
    };

    const res = await runAgent(mockSandbox, {
      testCommand: 'npm test',
      initialLogs: 'fail',
      modelPool: mockPool,
      enableReviewGate: false,
      issueContext: { upstreamFullName: 'acme/app', issueNumber: 2, issueTitle: 'Fix', issueBody: 'Fix' },
    });

    expect(res.isFixed).toBe(true);
    expect(grepExecutedAfterLock).toHaveLength(0);
    expect(lockRefusalMessage).toMatch(/locked|not allowed|not available/i);
  });

  // Item 10: Sequential edits in order; parallel reads
  test('Item 10: executes edit_file calls strictly sequentially in order while keeping read_file calls parallel', async () => {
    const { runAgent } = require('../src/workers/aiAgent');
    let fileContent = 'const a = 1;\nconst b = 2;\n';
    let activeEdits = 0;
    let maxConcurrentEdits = 0;
    let activeReads = 0;
    let maxConcurrentReads = 0;

    const mockSandbox = {
      commands: {
        run: jest.fn(async (cmd) => {
          if (cmd.includes('nl -ba')) {
            activeReads++;
            maxConcurrentReads = Math.max(maxConcurrentReads, activeReads);
            await new Promise((r) => setTimeout(r, 25));
            activeReads--;
            return { exitCode: 0, stdout: '1\tconst a = 1;\n2\tconst b = 2;', stderr: '' };
          }
          if (cmd.includes('wc -l')) return { exitCode: 0, stdout: '2\n', stderr: '' };
          if (cmd.includes('cat ')) return { exitCode: 0, stdout: fileContent, stderr: '' };
          if (cmd.includes('git status --porcelain')) return { exitCode: 0, stdout: ' M src/a.js\n', stderr: '' };
          return { exitCode: 0, stdout: 'ok', stderr: '' };
        }),
      },
      files: {
        write: jest.fn(async (_p, content) => {
          activeEdits++;
          maxConcurrentEdits = Math.max(maxConcurrentEdits, activeEdits);
          await new Promise((r) => setTimeout(r, 20));
          fileContent = content;
          activeEdits--;
        }),
      },
    };

    let turn = 0;
    const mockPool = {
      specs: [{ id: 'gemini/gemini-helium', provider: 'gemini', model: 'gemini-helium', maxInputTokens: 28000 }],
      primaryBudget: 28000,
      invoke: async () => {
        turn++;
        if (turn === 1) {
          // Two parallel reads
          return new AIMessage({
            content: '',
            tool_calls: [
              { id: 'r1', name: 'read_file', args: { path: 'src/a.js', startLine: 1, endLine: 2 }, type: 'tool_call' },
              { id: 'r2', name: 'read_file', args: { path: 'src/b.js', startLine: 1, endLine: 2 }, type: 'tool_call' },
            ],
          });
        }
        if (turn === 2) {
          // Two chained edits to the SAME file in one turn! Must run sequentially so edit 2 sees edit 1!
          return new AIMessage({
            content: '',
            tool_calls: [
              { id: 'e1', name: 'edit_file', args: { path: 'src/a.js', oldText: 'const a = 1;', newText: 'const a = 10;' }, type: 'tool_call' },
              { id: 'e2', name: 'edit_file', args: { path: 'src/a.js', oldText: 'const a = 10;\nconst b = 2;', newText: 'const a = 10;\nconst b = 20;' }, type: 'tool_call' },
            ],
          });
        }
        return new AIMessage('Done.');
      },
    };

    const res = await runAgent(mockSandbox, {
      testCommand: 'npm test',
      initialLogs: 'fail',
      modelPool: mockPool,
      enableReviewGate: false,
      issueContext: { upstreamFullName: 'acme/app', issueNumber: 3, issueTitle: 'Fix', issueBody: 'Fix' },
    });

    expect(res.isFixed).toBe(true);
    expect(maxConcurrentReads).toBeGreaterThanOrEqual(2);
    expect(maxConcurrentEdits).toBe(1);
    expect(fileContent).toBe('const a = 10;\nconst b = 20;\n');
  });

  // Item 11: Empty, MAX_TOKENS, MALFORMED_FUNCTION_CALL are retryable; maxOutputTokens=32768
  test('Item 11: retries empty, MAX_TOKENS, and MALFORMED_FUNCTION_CALL inside modelPool and raises Gemini maxOutputTokens to 32768', async () => {
    const { createModelPool, GEMINI_COMPLETION_TOKENS } = require('../src/workers/aiAgent');
    expect(GEMINI_COMPLETION_TOKENS).toBe(32768);

    let calls = 0;
    const pool = createModelPool({
      models: ['gemini-helium', 'gemini-4-neon'],
      sleep: async () => {},
      modelFactory: () => ({
        invoke: async () => {
          calls++;
          if (calls === 1) {
            return new AIMessage({ content: '', tool_calls: [] }); // empty reply
          }
          if (calls === 2) {
            return new AIMessage({
              content: 'partial cut off...',
              tool_calls: [],
              response_metadata: { finishReason: 'MAX_TOKENS' },
            });
          }
          if (calls === 3) {
            return new AIMessage({
              content: '',
              tool_calls: [],
              response_metadata: { finishReason: 'MALFORMED_FUNCTION_CALL' },
            });
          }
          return new AIMessage({ content: 'Valid final reply', tool_calls: [] });
        },
      }),
    });

    const reply = await pool.invoke({
      messages: [new SystemMessage('Sys'), new HumanMessage('Fix')],
      tools: [],
    });
    expect(calls).toBe(4);
    expect(reply.content).toBe('Valid final reply');
  });

  // Item 12: Live model validation, gemini-helium, flash-lite last, MEDIUM/HIGH thinking, no Groq shrink on large context
  test('Item 12: validates models against live list, uses gemini-helium, puts flash-lite last, uses MEDIUM/HIGH thinking, and waits instead of shrinking large context for Groq', async () => {
    const {
      DEFAULT_GEMINI_MODELS,
      validateGeminiModelsLive,
      createGeminiClient,
      createModelPool,
    } = require('../src/workers/aiAgent');

    // gemini-helium (not gemini-4-helium)
    expect(DEFAULT_GEMINI_MODELS).toContain('gemini-helium');
    expect(DEFAULT_GEMINI_MODELS).not.toContain('gemini-4-helium');

    // All flash-lite models must appear AFTER every non-lite model
    const firstLiteIdx = DEFAULT_GEMINI_MODELS.findIndex((m) => m.includes('flash-lite'));
    const lastNonLiteIdx = DEFAULT_GEMINI_MODELS.reduce((acc, m, i) => (m.includes('flash-lite') ? acc : i), -1);
    expect(firstLiteIdx).toBeGreaterThan(lastNonLiteIdx);
    // Reliable Gemini 2.5 Pro/Flash fallbacks included ahead of flash-lite
    expect(DEFAULT_GEMINI_MODELS).toContain('gemini-2.5-pro');
    expect(DEFAULT_GEMINI_MODELS).toContain('gemini-2.5-flash');
    expect(DEFAULT_GEMINI_MODELS.indexOf('gemini-2.5-pro')).toBeLessThan(firstLiteIdx);
    expect(DEFAULT_GEMINI_MODELS.indexOf('gemini-2.5-flash')).toBeLessThan(firstLiteIdx);

    // Live model validation drops invalid models
    const mockHttp = {
      get: jest.fn(async () => ({
        data: {
          models: [{ name: 'models/gemini-helium' }, { name: 'models/gemini-3.6-flash' }],
        },
      })),
    };
    const filtered = await validateGeminiModelsLive({
      models: ['gemini-helium', 'gemini-nonexistent-99', 'gemini-3.6-flash'],
      apiKey: 'test-key',
      httpClient: mockHttp,
      forceRefresh: true,
    });
    expect(filtered).toEqual(['gemini-helium', 'gemini-3.6-flash']);

    // Thinking level must be MEDIUM or HIGH (never LOW!) and maxOutputTokens defaults to 32768
    let postedBody = null;
    jest.spyOn(axios, 'post').mockImplementation(async (_url, body) => {
      postedBody = body;
      return {
        data: {
          candidates: [
            {
              finishReason: 'STOP',
              content: { parts: [{ text: 'ok' }] },
            },
          ],
        },
      };
    });
    const client = createGeminiClient({ model: 'gemini-3.6-flash', apiKey: 'k' });
    await client.invoke([new HumanMessage('hello')]);
    expect(['MEDIUM', 'HIGH']).toContain(postedBody.generationConfig.thinkingConfig.thinkingLevel);
    expect(postedBody.generationConfig.maxOutputTokens).toBe(32768);

    // Gemini 2.5 models must NOT receive thinkingLevel (uses thinkingBudget / default thinking instead)
    const client25 = createGeminiClient({ model: 'gemini-2.5-pro', apiKey: 'k' });
    await client25.invoke([new HumanMessage('hello')]);
    expect(postedBody.generationConfig.thinkingConfig?.thinkingLevel).toBeUndefined();

    // Large context must NOT shrink to Groq when Gemini is cooling down — wait for Gemini instead!
    const calledProviders = [];
    let geminiCalls = 0;
    const pool = createModelPool({
      models: ['gemini-helium', 'openai/gpt-oss-120b'],
      sleep: async () => {}, // instant wait in test
      modelFactory: (_name, _tools, spec) => ({
        invoke: async () => {
          calledProviders.push(spec.provider);
          if (spec.provider === 'gemini' && geminiCalls === 0) {
            geminiCalls++;
            const err = new Error('429 RESOURCE_EXHAUSTED: try again in 2s');
            err.status = 429;
            throw err;
          }
          return new AIMessage('Answered by Gemini without shrinking to Groq');
        },
      }),
    });

    const largeContext = 'x'.repeat(18000); // > 5000 tokens (> Groq 3400 budget)
    const res = await pool.invoke({
      messages: [new SystemMessage('Sys'), new HumanMessage(largeContext)],
      tools: [],
    });
    expect(res.content).toContain('without shrinking');
    expect(calledProviders).toEqual(['gemini', 'gemini']);
    expect(calledProviders).not.toContain('groq');
  });

  // Item 13: Remove -maxdepth 6 from file searches
  test('Item 13: file searches (find_files and preLocalizeIssueFiles) do not use -maxdepth 6', async () => {
    const { preLocalizeIssueFiles, runAgent } = require('../src/workers/aiAgent');
    const cmds = [];
    const mockSandbox = {
      commands: {
        run: jest.fn(async (cmd) => {
          cmds.push(cmd);
          if (cmd.includes('cat ')) return { exitCode: 0, stdout: 'const a = 1;\n', stderr: '' };
          if (cmd.includes('git status --porcelain')) return { exitCode: 0, stdout: ' M a.js\n', stderr: '' };
          return { exitCode: 0, stdout: 'deep/a/b/c/d/e/f/g/target.js', stderr: '' };
        }),
      },
      files: { write: jest.fn(async () => {}) },
    };

    await preLocalizeIssueFiles(mockSandbox, { title: 'Deep target file bug', body: 'Check `target_helper` in deep dir' });

    let turn = 0;
    await runAgent(mockSandbox, {
      testCommand: 'npm test',
      initialLogs: 'fail',
      enableReviewGate: false,
      modelPool: {
        specs: [{ id: 'gemini/gemini-helium', provider: 'gemini', model: 'gemini-helium', maxInputTokens: 28000 }],
        primaryBudget: 28000,
        invoke: async () => {
          turn++;
          if (turn === 1) {
            return new AIMessage({
              content: '',
              tool_calls: [{ id: 'f1', name: 'find_files', args: { pattern: 'target' }, type: 'tool_call' }],
            });
          }
          if (turn === 2) {
            return new AIMessage({
              content: '',
              tool_calls: [{ id: 'e1', name: 'edit_file', args: { path: 'a.js', oldText: 'const a = 1;', newText: 'const a = 2;' }, type: 'tool_call' }],
            });
          }
          return new AIMessage('Done.');
        },
      },
      issueContext: { upstreamFullName: 'acme/app', issueNumber: 4, issueTitle: 'Deep', issueBody: 'Deep' },
    });

    const findCmds = cmds.filter((c) => c.includes('-iname'));
    expect(findCmds.length).toBeGreaterThan(0);
    for (const c of findCmds) {
      expect(c).not.toContain('-maxdepth 6');
    }
  });

  // Item 14: Nudge without burning a tester attempt when model stops without editing
  test('Item 14: nudges model for an edit when it stops without editing, without burning a tester attempt', async () => {
    const { runAgent } = require('../src/workers/aiAgent');
    const attempts = [];
    const mockSandbox = {
      commands: {
        run: jest.fn(async (cmd) => {
          if (cmd.includes('cat ')) return { exitCode: 0, stdout: 'const x = 1;\n', stderr: '' };
          if (cmd.includes('git status --porcelain')) return { exitCode: 0, stdout: ' M src/x.js\n', stderr: '' };
          return { exitCode: 0, stdout: 'Tests: 1 passed, 1 total', stderr: '' };
        }),
      },
      files: { write: jest.fn(async () => {}) },
    };

    let turn = 0;
    const mockPool = {
      specs: [{ id: 'gemini/gemini-helium', provider: 'gemini', model: 'gemini-helium', maxInputTokens: 28000 }],
      primaryBudget: 28000,
      invoke: async () => {
        turn++;
        if (turn === 1) {
          // Stops with prose only and NO edits!
          return new AIMessage('I found the bug in src/x.js, it should be 2.');
        }
        if (turn === 2) {
          // After nudge, applies the edit!
          return new AIMessage({
            content: '',
            tool_calls: [{ id: 'e1', name: 'edit_file', args: { path: 'src/x.js', oldText: 'const x = 1;', newText: 'const x = 2;' }, type: 'tool_call' }],
          });
        }
        return new AIMessage('Applied fix.');
      },
    };

    const res = await runAgent(mockSandbox, {
      testCommand: 'npm test',
      initialLogs: 'fail',
      modelPool: mockPool,
      enableReviewGate: false,
      issueContext: { upstreamFullName: 'acme/app', issueNumber: 5, issueTitle: 'Fix x', issueBody: 'x=2' },
      onAttempt: async (a) => attempts.push(a),
    });

    expect(res.isFixed).toBe(true);
    // Only 1 tester attempt used (the prose-only stop did NOT burn an attempt!)
    expect(attempts).toHaveLength(1);
    expect(attempts[0].attemptNumber).toBe(1);
    expect(attempts[0].passed).toBe(true);
  });

  // Item 15: edit_file tolerates pasted line numbers, CRLF, indentation; rejects ambiguous; returns closest code on failure
  test('Item 15: applySmartEdit tolerates line numbers, CRLF, indentation, rejects ambiguous matches, and returns closest code on failure', () => {
    const { applySmartEdit } = require('../src/workers/aiAgent');

    // 1. Tolerates CRLF file when oldText uses LF and preserves CRLF
    const crlfFile = 'function add(a, b) {\r\n  return a - b;\r\n}\r\n';
    const r1 = applySmartEdit(crlfFile, 'function add(a, b) {\n  return a - b;\n}', 'function add(a, b) {\n  return a + b;\n}');
    expect(r1.ok).toBe(true);
    expect(r1.content).toBe('function add(a, b) {\r\n  return a + b;\r\n}\r\n');

    // 2. Tolerates pasted line numbers (e.g. from nl -ba or grep)
    const nlFile = 'const a = 1;\nconst b = 2;\nconst c = 3;\n';
    const r2 = applySmartEdit(nlFile, '     2\tconst b = 2;\n     3\tconst c = 3;', '     2\tconst b = 20;\n     3\tconst c = 3;');
    expect(r2.ok).toBe(true);
    expect(r2.content).toBe('const a = 1;\nconst b = 20;\nconst c = 3;\n');

    // 3. Tolerates indentation offset while preserving real file indentation
    const indFile = 'class Calc {\n    add(a, b) {\n        return a - b;\n    }\n}\n';
    const r3 = applySmartEdit(indFile, 'add(a, b) {\n    return a - b;\n}', 'add(a, b) {\n    return a + b;\n}');
    expect(r3.ok).toBe(true);
    expect(r3.content).toBe('class Calc {\n    add(a, b) {\n        return a + b;\n    }\n}\n');

    // 4. Rejects ambiguous matches even under indentation-tolerant matching
    const ambFile = 'function f() {\n  return 1;\n}\nfunction g() {\n    return 1;\n}\n';
    const r4 = applySmartEdit(ambFile, 'return 1;', 'return 2;');
    expect(r4.ok).toBe(false);
    expect(r4.error).toMatch(/matched 2 places|ambiguous/i);

    // 5. On not-found failure, returns closest current code snippet with line numbers
    const bigFile = 'const alpha = 1;\nfunction computeTotal(items) {\n  return items.reduce((s, x) => s + x.price, 0);\n}\nconst omega = 9;\n';
    const r5 = applySmartEdit(bigFile, 'function computeTotal(items) {\n  return items.reduce((s, x) => s + x.cost, 0);\n}', 'x');
    expect(r5.ok).toBe(false);
    expect(r5.error).toContain('computeTotal');
    expect(r5.error).toContain('x.price');
  });

  // Item 16: Reviewer includes new untracked files, never accepts rejected patch on last attempt,
  // reviewer error -> NOT_REVIEWED (not approved), and blocks only concrete defects
  test('Item 16: reviewer includes untracked files, rejects on last attempt too, reports NOT_REVIEWED on error, and blocks only concrete defects', async () => {
    const { reviewPatchWithCritic, runAgent } = require('../src/workers/aiAgent');

    // 16a: Reviewer error -> status NOT_REVIEWED (NEVER approved: true!)
    const errRes = await reviewPatchWithCritic({
      modelPool: {
        invoke: async () => {
          throw new Error('Reviewer service down');
        },
      },
      issueContext: { issueNumber: 1, issueTitle: 'Bug', issueBody: 'Body' },
      diffText: 'diff --git a/a.js b/a.js\n+const x = 1;',
      modifiedFiles: ['a.js'],
    });
    expect(errRes.status).toBe('NOT_REVIEWED');
    expect(errRes.approved).not.toBe(true);

    // 16b: Unparseable JSON -> NOT_REVIEWED
    const badJsonRes = await reviewPatchWithCritic({
      modelPool: { invoke: async () => new AIMessage('Sorry, I cannot review this.') },
      issueContext: { issueNumber: 1, issueTitle: 'Bug', issueBody: 'Body' },
      diffText: 'diff --git a/a.js b/a.js\n+const x = 1;',
      modifiedFiles: ['a.js'],
    });
    expect(badJsonRes.status).toBe('NOT_REVIEWED');
    expect(badJsonRes.approved).not.toBe(true);

    // 16c: Prompt instructs blocking ONLY for concrete defects, not extra scope
    let capturedCriticPrompt = '';
    await reviewPatchWithCritic({
      modelPool: {
        invoke: async ({ messages }) => {
          capturedCriticPrompt = messages.map((m) => String(m.content || '')).join('\n');
          return new AIMessage('{"approved": true, "missing": []}');
        },
      },
      issueContext: { issueNumber: 1, issueTitle: 'Bug', issueBody: 'Body' },
      diffText: 'diff --git a/a.js b/a.js\n+const x = 1;',
      modifiedFiles: ['a.js'],
    });
    expect(capturedCriticPrompt).toMatch(/concrete defect/i);
    expect(capturedCriticPrompt).toMatch(/not.*extra scope|do not block.*scope|out-of-scope/i);

    // 16d: Includes untracked files in diff sent to critic AND never accepts a rejected patch on the LAST attempt (attempt 5)!
    const files = {};
    const diffsSeenByCritic = [];
    const mockSandbox = {
      commands: {
        run: jest.fn(async (cmd) => {
          if (cmd.includes('git ls-files --others --exclude-standard')) {
            return { exitCode: 0, stdout: files['/home/user/repo/src/newFile.js'] ? 'src/newFile.js\n' : '', stderr: '' };
          }
          if (cmd.includes('test -f') && cmd.includes('src/newFile.js')) {
            return files['/home/user/repo/src/newFile.js']
              ? { exitCode: 0, stdout: files['/home/user/repo/src/newFile.js'], stderr: '' }
              : { exitCode: 1, stdout: '', stderr: '' };
          }
          if (cmd.includes('cat ') && cmd.includes('src/newFile.js')) {
            return { exitCode: 0, stdout: files['/home/user/repo/src/newFile.js'] || '', stderr: '' };
          }
          if (cmd.includes('git status --porcelain')) {
            return { exitCode: 0, stdout: files['/home/user/repo/src/newFile.js'] ? '?? src/newFile.js\n' : '', stderr: '' };
          }
          if (cmd.includes('git diff')) return { exitCode: 0, stdout: '', stderr: '' }; // untracked file NOT in plain git diff!
          return { exitCode: 0, stdout: 'ok', stderr: '' };
        }),
      },
      files: {
        write: jest.fn(async (p, c) => {
          files[p] = c;
        }),
      },
    };

    let devCall = 0;
    const mockPool = {
      specs: [{ id: 'gemini/gemini-helium', provider: 'gemini', model: 'gemini-helium', maxInputTokens: 28000 }],
      primaryBudget: 28000,
      invoke: async ({ messages, tools }) => {
        if (!tools || tools.length === 0) {
          // Critic sees the untracked new file and rejects on EVERY attempt (including attempt 5!)
          diffsSeenByCritic.push(messages.map((m) => String(m.content || '')).join('\n'));
          return new AIMessage(JSON.stringify({ approved: false, missing: ['Concrete defect: buggy() returns null'] }));
        }
        devCall++;
        if (devCall === 1) {
          return new AIMessage({
            content: '',
            tool_calls: [{ id: 'w1', name: 'write_file', args: { path: 'src/newFile.js', content: 'export const buggy = () => null;\n' }, type: 'tool_call' }],
          });
        }
        return new AIMessage('Still done.');
      },
    };

    const res = await runAgent(mockSandbox, {
      testCommand: 'npm test',
      initialLogs: 'fail',
      modelPool: mockPool,
      enableReviewGate: true,
      issueContext: { upstreamFullName: 'acme/app', issueNumber: 6, issueTitle: 'Fix', issueBody: 'Return value' },
    });

    // Critic ran all 5 attempts (including the last attempt!) and saw the untracked new file!
    expect(diffsSeenByCritic).toHaveLength(5);
    expect(diffsSeenByCritic[0]).toContain('src/newFile.js');
    expect(diffsSeenByCritic[0]).toContain('export const buggy = () => null;');
    // Must NOT accept a rejected patch on the last attempt!
    expect(res.isFixed).toBe(false);
  });
});
