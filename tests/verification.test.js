const fs = require('fs');
const path = require('path');

describe('Phase 4: Real Verification Pipeline (Items 17-20)', () => {
  // Item 17: Start from latest upstream default branch, not a stale fork branch
  test('Item 17: syncFromLatestUpstream fetches and resets onto upstream/<upstreamDefaultBranch> instead of stale fork branch', async () => {
    const { syncFromLatestUpstream } = require('../src/workers/verifier');

    const cmds = [];
    const sandbox = {
      files: { write: jest.fn(async () => {}) },
    };
    const runCmd = jest.fn(async (_sb, cmd) => {
      cmds.push(cmd);
      if (cmd.includes('git rev-parse HEAD')) {
        return { exitCode: 0, stdout: 'upstream_latest_sha_999\n', stderr: '' };
      }
      return { exitCode: 0, stdout: 'ok', stderr: '' };
    });

    const res = await syncFromLatestUpstream(sandbox, {
      repoFullName: 'kushal4345/plane',
      upstreamFullName: 'makeplane/plane',
      upstreamDefaultBranch: 'preview',
      branch: 'preview',
      token: 'gho_secret_tok_123',
      runCmd,
    });

    expect(res.syncedFromUpstream).toBe(true);
    expect(res.baseSha).toBe('upstream_latest_sha_999');
    expect(res.baseBranch).toBe('preview');

    const joined = cmds.join('\n');
    expect(joined).toContain('https://github.com/makeplane/plane.git');
    expect(joined).toContain('fetch --depth 1');
    expect(joined).toContain('FETCH_HEAD');
    // Must NEVER expose token in git remote URL or shell commands
    expect(joined).not.toContain('gho_secret_tok_123');
  });

  // Item 18a: Discover lint, typecheck, and test commands from .github/workflows, package.json, pyproject.toml, CONTRIBUTING
  test('Item 18a: discoverVerificationCommands extracts real commands from .github/workflows, package.json, pyproject.toml, and CONTRIBUTING', async () => {
    const { discoverVerificationCommands } = require('../src/workers/verifier');

    const files = {
      'package.json': JSON.stringify({
        name: 'demo-mono',
        workspaces: ['packages/*'],
        scripts: {
          lint: 'eslint .',
          typecheck: 'tsc --noEmit',
          test: 'jest',
        },
      }),
      '.github/workflows/ci.yml': [
        'name: CI',
        'jobs:',
        '  test:',
        '    steps:',
        '      - uses: actions/checkout@v4',
        '      - run: npm run lint',
        '      - run: npm run typecheck',
        '      - run: pytest apps/api/tests',
      ].join('\n'),
      'pyproject.toml': [
        '[tool.pytest.ini_options]',
        'testpaths = ["apps/api/tests"]',
        '[tool.ruff]',
        'line-length = 100',
        '[tool.mypy]',
        'strict = true',
      ].join('\n'),
      'CONTRIBUTING.md': 'Run `npm test` and `ruff check apps/api` before opening a PR.\n',
    };

    const mockSandbox = {
      commands: {
        run: jest.fn(async (cmd) => {
          if (cmd.includes('ls -1 .github/workflows')) {
            return { exitCode: 0, stdout: '.github/workflows/ci.yml\n', stderr: '' };
          }
          for (const [rel, content] of Object.entries(files)) {
            if (cmd.includes(rel)) {
              return { exitCode: 0, stdout: content, stderr: '' };
            }
          }
          return { exitCode: 1, stdout: '', stderr: 'not found' };
        }),
      },
    };

    const discovered = await discoverVerificationCommands(mockSandbox);
    expect(discovered.js.lint.some((c) => c.includes('lint'))).toBe(true);
    expect(discovered.js.typecheck.some((c) => c.includes('typecheck') || c.includes('tsc'))).toBe(true);
    expect(discovered.js.test.some((c) => c.includes('test') || c.includes('jest'))).toBe(true);
    expect(discovered.python.lint.some((c) => c.includes('ruff'))).toBe(true);
    expect(discovered.python.typecheck.some((c) => c.includes('mypy'))).toBe(true);
    expect(discovered.python.test.some((c) => c.includes('pytest'))).toBe(true);
  });

  // Item 18b: Monorepo installs & tests ONLY affected package + runs checks for EVERY changed language + NEVER accepts git diff --stat
  test('Item 18b: monorepo verifier installs/tests only affected package, checks EVERY changed language (JS+Python), and refuses git diff --stat as verification', async () => {
    const { createRealVerifier } = require('../src/workers/verifier');

    const ranCmds = [];
    const mockSandbox = {
      commands: {
        run: jest.fn(async (cmd) => {
          ranCmds.push(cmd);
          // Lookup nearest package.json for packages/web/src/App.tsx
          if (cmd.includes('packages/web/src/App.tsx') && cmd.includes('package.json')) {
            return {
              exitCode: 0,
              stdout: JSON.stringify({
                dir: '/home/user/repo/packages/web',
                relDir: 'packages/web',
                name: '@mono/web',
                scripts: { lint: 'eslint .', typecheck: 'tsc --noEmit', test: 'vitest run' },
              }),
              stderr: '',
            };
          }
          if (cmd.includes('test -d') && cmd.includes('node_modules')) {
            return { exitCode: 1, stdout: '', stderr: '' }; // needs affected-package install
          }
          if (cmd.includes('command -v ruff')) {
            return { exitCode: 0, stdout: '/usr/bin/ruff\n', stderr: '' };
          }
          if (cmd.includes('command -v pytest')) {
            return { exitCode: 0, stdout: '/usr/bin/pytest\n', stderr: '' };
          }
          if (cmd.includes('py_compile') || cmd.includes('ruff') || cmd.includes('pytest')) {
            return { exitCode: 0, stdout: '=== 3 passed in 0.12s ===', stderr: '' };
          }
          if (cmd.includes('vitest') || cmd.includes('pnpm --filter')) {
            return { exitCode: 0, stdout: 'Tests: 4 passed, 4 total', stderr: '' };
          }
          return { exitCode: 0, stdout: 'ok', stderr: '' };
        }),
      },
    };

    const verifier = createRealVerifier({
      projectInfo: {
        language: 'Node.js',
        packageManager: 'pnpm',
        isMonorepo: true,
        testCmd: 'CI=true pnpm test',
      },
      discoveredCommands: {
        js: { lint: ['pnpm run lint'], typecheck: ['pnpm run typecheck'], test: ['pnpm test'] },
        python: { lint: ['ruff check'], typecheck: [], test: ['pytest'] },
        go: { lint: [], typecheck: [], test: [] },
      },
    });

    const result = await verifier(
      mockSandbox,
      ['packages/web/src/App.tsx', 'apps/api/views/issue.py'],
      async () => {}
    );

    expect(result.execution.exitCode).toBe(0);
    // Installed ONLY affected package (@mono/web), NEVER full workspace!
    expect(ranCmds.some((c) => c.includes('--filter') && c.includes('@mono/web') && c.includes('install'))).toBe(true);
    // Ran lint, typecheck, AND test for JS/TS package
    expect(ranCmds.some((c) => c.includes('@mono/web') && c.includes('lint'))).toBe(true);
    expect(ranCmds.some((c) => c.includes('@mono/web') && c.includes('typecheck'))).toBe(true);
    expect(ranCmds.some((c) => c.includes('@mono/web') && c.includes('test'))).toBe(true);
    // ALSO ran Python checks (both changed languages checked, not just the first!)
    expect(ranCmds.some((c) => c.includes('py_compile') && c.includes('apps/api/views/issue.py'))).toBe(true);
    expect(ranCmds.some((c) => c.includes('ruff') && c.includes('apps/api/views/issue.py'))).toBe(true);
    expect(ranCmds.some((c) => c.includes('pytest'))).toBe(true);
    // NEVER used git diff --stat as verification!
    expect(ranCmds.some((c) => c.includes('git diff --stat'))).toBe(false);

    // When only an uncheckable file (e.g. docs/notes.txt) is changed and no real runner exists,
    // verifier must NOT pass via `git diff --stat`!
    const noRunnerSandbox = {
      commands: {
        run: jest.fn(async () => ({ exitCode: 1, stdout: '', stderr: 'not found' })),
      },
    };
    const unverifiedRes = await createRealVerifier({
      projectInfo: { language: 'Unknown', packageManager: 'npm', isMonorepo: true, testCmd: 'git diff --stat' },
      discoveredCommands: { js: { lint: [], typecheck: [], test: [] }, python: { lint: [], typecheck: [], test: [] }, go: { lint: [], typecheck: [], test: [] } },
    })(noRunnerSandbox, ['README.txt'], async () => {});

    expect(unverifiedRes.execution.exitCode).not.toBe(0);
    expect(unverifiedRes.execution.stderr || unverifiedRes.execution.stdout).toMatch(/no real verification|git diff --stat/i);
  });

  // Item 19: Record baseline failures before fix; reject ONLY NEW failures
  test('Item 19: extractFailureSignatures and compareWithBaselineFailures allow pre-existing baseline failures and reject NEW failures', () => {
    const { extractFailureSignatures, compareWithBaselineFailures } = require('../src/workers/verifier');

    const baselineLog = [
      'FAIL tests/legacy.test.js',
      '  ● Legacy Suite › old flaky endpoint',
      'FAILED apps/api/tests/test_legacy.py::test_old_bug',
    ].join('\n');

    const baselineSet = extractFailureSignatures(baselineLog);
    expect(baselineSet.size).toBeGreaterThanOrEqual(2);

    // Case A: After fix, ONLY the same pre-existing legacy failures remain -> 0 NEW failures -> PASS!
    const afterSame = compareWithBaselineFailures(baselineSet, baselineLog);
    expect(afterSame.hasNewFailures).toBe(false);
    expect(afterSame.newFailures).toHaveLength(0);
    expect(afterSame.preExistingFailures.length).toBeGreaterThanOrEqual(2);

    // Case B: After fix, a brand-new failure appears -> REJECT!
    const afterNewLog = [
      baselineLog,
      '  ● Auth Suite › rejects invalid token',
    ].join('\n');
    const afterNew = compareWithBaselineFailures(baselineSet, afterNewLog);
    expect(afterNew.hasNewFailures).toBe(true);
    expect(afterNew.newFailures.some((f) => f.includes('rejects invalid token'))).toBe(true);
  });

  // Item 20: Commit ONLY files that belong to the fix, NEVER `git add -A`
  test('Item 20: stageFixFilesOnly stages only tracked fix files (ignoring stray files) and jobWorker/ciMonitor never use git add -A', async () => {
    const { stageFixFilesOnly } = require('../src/workers/verifier');

    const cmds = [];
    const runCmd = jest.fn(async (_sb, cmd) => {
      cmds.push(cmd);
      if (cmd.includes('git status --porcelain')) {
        return {
          exitCode: 0,
          stdout: [
            ' M src/math.js',
            '?? tests/math.test.js',
            '?? debug-output.log',
            ' M unrelated.tmp',
          ].join('\n'),
          stderr: '',
        };
      }
      return { exitCode: 0, stdout: '', stderr: '' };
    });

    const staged = await stageFixFilesOnly(
      {},
      '/home/user/repo',
      [
        { filePath: 'src/math.js', description: 'Fix add' },
        { filePath: 'tests/math.test.js', description: 'Add test' },
      ],
      runCmd
    );

    expect(staged.ok).toBe(true);
    expect(staged.stagedFiles).toEqual(['src/math.js', 'tests/math.test.js']);
    const addCmd = cmds.find((c) => c.includes('git add --'));
    expect(addCmd).toBeDefined();
    expect(addCmd).toContain("'src/math.js'");
    expect(addCmd).toContain("'tests/math.test.js'");
    expect(addCmd).not.toContain('debug-output.log');
    expect(addCmd).not.toContain('unrelated.tmp');
    expect(cmds.join('\n')).not.toContain('git add -A');

    // Static check: neither jobWorker.js nor ciMonitor.js may contain `git add -A`!
    const workerSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'workers', 'jobWorker.js'), 'utf8');
    const ciSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'workers', 'ciMonitor.js'), 'utf8');
    expect(workerSrc).not.toMatch(/git add -A/);
    expect(ciSrc).not.toMatch(/git add -A/);
  });

  test('ensureRequiredNodeVersion detects package.json engines.node >=22.23.4 and upgrades older sandbox Node v20.20.2', async () => {
    const {
      parseRequiredNodeVersion,
      isNodeVersionSatisfied,
      detectNodeVersionRequirementFromLogs,
      ensureRequiredNodeVersion,
    } = require('../src/workers/verifier');

    expect(typeof parseRequiredNodeVersion).toBe('function');
    expect(typeof isNodeVersionSatisfied).toBe('function');
    expect(typeof detectNodeVersionRequirementFromLogs).toBe('function');
    expect(typeof ensureRequiredNodeVersion).toBe('function');

    expect(
      detectNodeVersionRequirementFromLogs(
        'Node.js v20.20.2 is not supported by Astro!\nPlease upgrade Node.js to a supported version: ">=22.23.4"'
      )
    ).toBe('>=22.23.4');

    expect(parseRequiredNodeVersion('>=22.23.4')).toEqual({ major: 22, minor: 23, patch: 4 });
    expect(parseRequiredNodeVersion('^22.12.0')).toEqual({ major: 22, minor: 12, patch: 0 });
    expect(parseRequiredNodeVersion('v24')).toEqual({ major: 24, minor: 0, patch: 0 });

    expect(isNodeVersionSatisfied('v20.20.2', '>=22.23.4')).toBe(false);
    expect(isNodeVersionSatisfied('v22.23.4', '>=22.23.4')).toBe(true);
    expect(isNodeVersionSatisfied('v22.24.0', '>=22.23.4')).toBe(true);
    expect(isNodeVersionSatisfied('v20.20.2', '>=20.19.0 <21.0.0 || >=22.12.0')).toBe(true);

    const ranCmds = [];
    let nodeVer = 'v20.20.2';
    const runCmd = jest.fn(async (_sb, cmd) => {
      ranCmds.push(cmd);
      if (cmd.includes('nodejs.org/dist')) {
        nodeVer = 'v22.24.0';
        return { exitCode: 0, stdout: 'v22.24.0\n', stderr: '' };
      }
      if (cmd.trim().startsWith('node -v')) return { exitCode: 0, stdout: `${nodeVer}\n`, stderr: '' };
      if (cmd.includes('cat package.json')) {
        return { exitCode: 0, stdout: JSON.stringify({ engines: { node: '>=22.23.4' } }), stderr: '' };
      }
      return { exitCode: 1, stdout: '', stderr: '' };
    });

    const res = await ensureRequiredNodeVersion({}, { runCmd });
    expect(res.upgraded).toBe(true);
    expect(res.fromVersion).toBe('v20.20.2');
    expect(res.toVersion).toBe('v22.24.0');
    expect(ranCmds.some((c) => c.includes('nodejs.org/dist'))).toBe(true);
  });
});
