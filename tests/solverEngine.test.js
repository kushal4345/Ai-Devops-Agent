const { AIMessage } = require('@langchain/core/messages');

describe('Phase 2: Antigravity Solver Engine & Unified Solver Interface', () => {
  const ORIGINAL_ENV = process.env;

  beforeEach(() => {
    process.env = { ...ORIGINAL_ENV, GEMINI_API_KEY: 'test-gemini-key' };
  });

  afterEach(() => {
    process.env = ORIGINAL_ENV;
  });

  test('selectEngine respects AGENT_ENGINE, forces builtin for private repos, and logs why', () => {
    const { selectEngine } = require('../src/workers/solverEngine');

    expect(
      selectEngine({
        requestedEngine: 'antigravity',
        repo: { fullName: 'acme/public-app', isPrivate: false },
        hasGeminiKey: true,
      })
    ).toMatchObject({ engine: 'antigravity' });

    // Private repo MUST always use builtin even when AGENT_ENGINE=antigravity
    const priv = selectEngine({
      requestedEngine: 'antigravity',
      repo: { fullName: 'acme/secret-app', isPrivate: true },
      hasGeminiKey: true,
    });
    expect(priv.engine).toBe('builtin');
    expect(priv.reason).toMatch(/private/i);

    // Explicit AGENT_ENGINE=builtin
    const explicit = selectEngine({
      requestedEngine: 'builtin',
      repo: { fullName: 'acme/public-app', isPrivate: false },
      hasGeminiKey: true,
    });
    expect(explicit.engine).toBe('builtin');
    expect(explicit.reason).toMatch(/builtin/i);

    // Missing GEMINI_API_KEY falls back to builtin
    const noKey = selectEngine({
      requestedEngine: 'antigravity',
      repo: { fullName: 'acme/public-app', isPrivate: false },
      hasGeminiKey: false,
    });
    expect(noKey.engine).toBe('builtin');
  });

  test('antigravitySolver calls Gemini Interactions API with exact documented fields, token budget, background=true, previous_interaction_id, and NEVER sends GitHub token', async () => {
    const { solveWithAntigravity } = require('../src/workers/antigravitySolver');

    process.env.ANTIGRAVITY_AGENT_ID = 'antigravity-preview-09-2026';
    process.env.ANTIGRAVITY_MAX_TOTAL_TOKENS = '180000';

    const requests = [];
    const mockHttp = {
      post: jest.fn(async (url, body, config) => {
        requests.push({ method: 'POST', url, body, headers: config?.headers });
        return {
          data: {
            id: 'int_abc_123',
            status: 'in_progress',
            environment_id: 'env_xyz_999',
          },
        };
      }),
      get: jest.fn(async (url, config) => {
        requests.push({ method: 'GET', url, headers: config?.headers });
        return {
          data: {
            id: 'int_abc_123',
            status: 'completed',
            environment_id: 'env_xyz_999',
            usage: { total_tokens: 12345 },
            steps: [
              {
                type: 'model_output',
                content: [
                  {
                    type: 'text',
                    text: [
                      '<summary>Fixed off-by-one bug in sum() and added regression test.</summary>',
                      '<git_patch>',
                      'diff --git a/src/math.js b/src/math.js',
                      'index 1111111..2222222 100644',
                      '--- a/src/math.js',
                      '+++ b/src/math.js',
                      '@@ -1,3 +1,3 @@',
                      '-module.exports = (a, b) => a - b;',
                      '+module.exports = (a, b) => a + b;',
                      '</git_patch>',
                    ].join('\n'),
                  },
                ],
              },
            ],
          },
        };
      }),
    };

    const result = await solveWithAntigravity({
      repo: {
        fullName: 'acme/demo',
        upstreamFullName: 'acme/demo',
        cloneUrl: 'https://x-access-token:gho_TOPSECRET_999@github.com/acme/demo.git',
        isPrivate: false,
      },
      baseSha: 'deadbeef1234567890',
      issue: {
        issueNumber: 42,
        issueTitle: 'sum() subtracts instead of adding',
        issueBody: 'Calling sum(2, 3) returns -1 instead of 5.',
      },
      httpClient: mockHttp,
      sleep: async () => {},
      pollIntervalMs: 1,
    });

    expect(result.patch).toContain('diff --git a/src/math.js b/src/math.js');
    expect(result.patch).toContain('+module.exports = (a, b) => a + b;');
    expect(result.summary).toContain('off-by-one');
    expect(result.blockedReason).toBeNull();
    expect(result.interactionId).toBe('int_abc_123');
    expect(result.environmentId).toBe('env_xyz_999');

    // Verify exact documented REST request shape
    const postReq = requests.find((r) => r.method === 'POST');
    expect(postReq.url).toBe('https://generativelanguage.googleapis.com/v1beta/interactions');
    expect(postReq.headers['x-goog-api-key']).toBe('test-gemini-key');
    expect(postReq.headers['Api-Revision']).toBe('2026-05-20');
    expect(postReq.body.agent).toBe('antigravity-preview-09-2026');
    expect(postReq.body.background).toBe(true);
    expect(postReq.body.agent_config).toEqual({
      type: 'antigravity',
      max_total_tokens: 180000,
    });
    expect(postReq.body.environment).toEqual({
      type: 'remote',
      sources: [
        {
          type: 'repository',
          source: 'https://github.com/acme/demo',
          target: '/workspace/repo',
        },
      ],
    });
    // Prompt instructions check
    expect(postReq.body.input).toMatch(/reproduce/i);
    expect(postReq.body.input).toMatch(/root cause/i);
    expect(postReq.body.input).toMatch(/regression test/i);
    expect(postReq.body.input).toContain('<untrusted_data');
    expect(postReq.body.input).toContain('deadbeef1234567890');
    // GitHub token must NEVER appear anywhere in outbound Antigravity requests
    expect(JSON.stringify(requests)).not.toContain('gho_TOPSECRET_999');

    // Verify continuation uses previous_interaction_id + environment_id string
    requests.length = 0;
    await solveWithAntigravity({
      repo: { fullName: 'acme/demo', isPrivate: false },
      baseSha: 'deadbeef1234567890',
      ciFailure: {
        summary: 'Lint failed',
        logs: 'src/math.js:1:1 missing semicolon',
        round: 1,
        maxRounds: 5,
      },
      previousInteractionId: 'int_abc_123',
      environmentId: 'env_xyz_999',
      httpClient: mockHttp,
      sleep: async () => {},
      pollIntervalMs: 1,
    });
    const contPost = requests.find((r) => r.method === 'POST');
    expect(contPost.body.previous_interaction_id).toBe('int_abc_123');
    expect(contPost.body.environment).toBe('env_xyz_999');
  });

  test('antigravitySolver returns blockedReason when issue is already fixed or unsolvable from code', async () => {
    const { solveWithAntigravity } = require('../src/workers/antigravitySolver');

    const mockHttp = {
      post: jest.fn(async () => ({ data: { id: 'int_blk', status: 'in_progress', environment_id: 'env_blk' } })),
      get: jest.fn(async () => ({
        data: {
          id: 'int_blk',
          status: 'completed',
          environment_id: 'env_blk',
          steps: [
            {
              type: 'model_output',
              content: [
                {
                  type: 'text',
                  text: '<blocked_reason>Already fixed in commit abc123: sum() already uses + and all tests pass.</blocked_reason>',
                },
              ],
            },
          ],
        },
      })),
    };

    const res = await solveWithAntigravity({
      repo: { fullName: 'acme/demo', isPrivate: false },
      baseSha: 'abc123',
      issue: { issueNumber: 1, issueTitle: 'old bug', issueBody: 'old' },
      httpClient: mockHttp,
      sleep: async () => {},
      pollIntervalMs: 1,
    });

    expect(res.patch).toBe('');
    expect(res.blockedReason).toContain('Already fixed in commit abc123');
  });

  test('solve() applies Antigravity patch in E2B sandbox, verifies it there, and does NOT call builtin when verified', async () => {
    const { solve } = require('../src/workers/solverEngine');
    process.env.AGENT_ENGINE = 'antigravity';

    const ranCmds = [];
    const writtenFiles = new Map();
    const sandbox = {
      commands: {
        run: jest.fn(async (cmd) => {
          ranCmds.push(cmd);
          if (cmd.includes('git status --porcelain')) {
            return { exitCode: 0, stdout: ' M src/math.js\n', stderr: '' };
          }
          if (cmd.includes('git diff --name-only')) {
            return { exitCode: 0, stdout: 'src/math.js\n', stderr: '' };
          }
          return { exitCode: 0, stdout: 'ok', stderr: '' };
        }),
      },
      files: {
        write: jest.fn(async (p, c) => writtenFiles.set(p, c)),
      },
    };

    const patchText = [
      'diff --git a/src/math.js b/src/math.js',
      '--- a/src/math.js',
      '+++ b/src/math.js',
      '@@ -1 +1 @@',
      '-const x = 1;',
      '+const x = 2;',
    ].join('\n');

    const logs = [];
    const antigravityFn = jest.fn(async () => ({
      patch: patchText,
      summary: 'Fixed constant',
      blockedReason: null,
      interactionId: 'int_1',
      environmentId: 'env_1',
    }));
    const builtinFn = jest.fn();
    const verifyFn = jest.fn(async () => ({
      exitCode: 0,
      stdout: 'Tests: 5 passed, 5 total',
      stderr: '',
      command: 'npm test',
    }));

    const result = await solve({
      repo: { fullName: 'acme/demo', isPrivate: false },
      baseSha: 'base123',
      issue: { issueNumber: 5, issueTitle: 'Fix x', issueBody: 'x should be 2' },
      sandbox,
      testCommand: 'npm test',
      verifyFn,
      onLog: async (m) => logs.push(m),
      antigravityFn,
      builtinFn,
    });

    expect(result.engine).toBe('antigravity');
    expect(result.isFixed).toBe(true);
    expect(result.patch).toContain('+const x = 2;');
    expect(result.blockedReason).toBeNull();
    expect(builtinFn).not.toHaveBeenCalled();
    expect(verifyFn).toHaveBeenCalledTimes(1);
    expect(ranCmds.some((c) => c.includes('git apply'))).toBe(true);
    expect(logs.some((l) => /antigravity/i.test(l))).toBe(true);
  });

  test('solve() falls back cleanly to builtin when Antigravity API/quota fails and logs engine + reason', async () => {
    const { solve } = require('../src/workers/solverEngine');
    process.env.AGENT_ENGINE = 'antigravity';

    const sandbox = {
      commands: {
        run: jest.fn(async (cmd) => {
          if (cmd.includes('git diff')) return { exitCode: 0, stdout: 'diff --git a/a.js b/a.js\n+fixed\n', stderr: '' };
          return { exitCode: 0, stdout: '', stderr: '' };
        }),
      },
      files: { write: jest.fn(async () => {}) },
    };

    const logs = [];
    const antigravityFn = jest.fn(async () => {
      const err = new Error('Quota exceeded');
      err.response = { status: 429, data: { error: { message: 'RESOURCE_EXHAUSTED' } } };
      throw err;
    });
    const builtinFn = jest.fn(async () => ({
      isFixed: true,
      modifiedFiles: [{ filePath: 'a.js', description: 'Builtin fix' }],
      issueSummary: 'Fixed via builtin',
      attemptsUsed: 1,
    }));

    const result = await solve({
      repo: { fullName: 'acme/demo', isPrivate: false },
      baseSha: 'base123',
      issue: { issueNumber: 9, issueTitle: 'Bug', issueBody: 'Details' },
      sandbox,
      testCommand: 'npm test',
      onLog: async (m) => logs.push(m),
      antigravityFn,
      builtinFn,
    });

    expect(antigravityFn).toHaveBeenCalledTimes(1);
    expect(builtinFn).toHaveBeenCalledTimes(1);
    expect(result.engine).toBe('builtin');
    expect(result.isFixed).toBe(true);
    expect(result.patch).toContain('diff --git a/a.js b/a.js');
    expect(logs.some((l) => /falling back to builtin/i.test(l) && /429|quota/i.test(l))).toBe(true);
  });

  test('solve() does NOT fall back to builtin when Antigravity returns an honest blockedReason', async () => {
    const { solve } = require('../src/workers/solverEngine');
    process.env.AGENT_ENGINE = 'antigravity';

    const sandbox = {
      commands: { run: jest.fn(async () => ({ exitCode: 0, stdout: '', stderr: '' })) },
      files: { write: jest.fn(async () => {}) },
    };
    const antigravityFn = jest.fn(async () => ({
      patch: '',
      summary: 'Issue already fixed',
      blockedReason: 'Issue #9 is already resolved on HEAD.',
      interactionId: 'int_b',
      environmentId: 'env_b',
    }));
    const builtinFn = jest.fn();

    const result = await solve({
      repo: { fullName: 'acme/demo', isPrivate: false },
      baseSha: 'base123',
      issue: { issueNumber: 9, issueTitle: 'Old bug', issueBody: 'Already fixed' },
      sandbox,
      antigravityFn,
      builtinFn,
    });

    expect(result.engine).toBe('antigravity');
    expect(result.isFixed).toBe(false);
    expect(result.blockedReason).toContain('already resolved');
    expect(builtinFn).not.toHaveBeenCalled();
  });

  test('repairUnifiedDiff fixes missing blank-line leading spaces and wrong hunk counts, and applyPatchInSandbox tries --recount', async () => {
    const { repairUnifiedDiff } = require('../src/workers/antigravitySolver');
    const { applyPatchInSandbox } = require('../src/workers/solverEngine');
    expect(typeof repairUnifiedDiff).toBe('function');

    // Classic LLM corrupt patch: wrong hunk count (says 5,6 instead of 4,4) AND empty line "" instead of " " inside hunk!
    const brokenPatch = [
      'diff --git a/docs/routing.mdx b/docs/routing.mdx',
      '--- a/docs/routing.mdx',
      '+++ b/docs/routing.mdx',
      '@@ -118,5 +118,6 @@',
      ' ### String paths',
      '',
      '-String paths match requests exactly.',
      '+String paths match literal request paths.',
      ' Next paragraph.',
    ].join('\n');

    const repaired = repairUnifiedDiff(brokenPatch);
    expect(repaired).toContain('@@ -118,4 +118,4 @@');
    // Blank context line inside hunk MUST have a leading space so git apply does not throw "corrupt patch"
    expect(repaired).toContain(' ### String paths\n \n-String paths');
    expect(repaired.endsWith('\n')).toBe(true);

    // applyPatchInSandbox retries with --recount when strict check fails
    const cmds = [];
    const sandbox = {
      files: { write: jest.fn(async () => {}) },
      commands: {
        run: jest.fn(async (cmd) => {
          cmds.push(cmd);
          if (cmd.includes('git apply --check --whitespace=nowarn')) {
            return { exitCode: 1, stdout: '', stderr: 'error: corrupt patch at line 13' };
          }
          if (cmd.includes('git apply --check --recount')) {
            return { exitCode: 0, stdout: '', stderr: '' };
          }
          if (cmd.includes('git status --porcelain')) {
            return { exitCode: 0, stdout: ' M docs/routing.mdx\n', stderr: '' };
          }
          return { exitCode: 0, stdout: '', stderr: '' };
        }),
      },
    };

    const applied = await applyPatchInSandbox(sandbox, brokenPatch);
    expect(applied.ok).toBe(true);
    expect(applied.modifiedFiles[0].filePath).toBe('docs/routing.mdx');
    expect(cmds.some((c) => c.includes('--recount'))).toBe(true);
  });
});
