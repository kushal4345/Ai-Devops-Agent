const {
  shellQuote,
  validateGitRef,
  redactSecrets,
  runAuthenticatedGit,
} = require('../utils/shellSafety');
const { runSandboxCommand: defaultRunSandboxCommand, REPO_DIR } = require('./aiAgent');

/**
 * Item 17: Sync the sandbox checkout onto the LATEST commit of the upstream default branch
 * (not a stale fork branch) when solving issues for an upstream repo.
 */
const syncFromLatestUpstream = async (
  sandbox,
  {
    repoFullName,
    upstreamFullName,
    upstreamDefaultBranch,
    branch,
    token = null,
    runCmd = defaultRunSandboxCommand,
    log = null,
  }
) => {
  const hasDistinctUpstream =
    Boolean(upstreamFullName) &&
    String(upstreamFullName).toLowerCase() !== String(repoFullName || '').toLowerCase();

  if (!hasDistinctUpstream) {
    const shaRes = await runCmd(sandbox, `cd ${shellQuote(REPO_DIR)} && git rev-parse HEAD`);
    return {
      syncedFromUpstream: false,
      baseSha: (shaRes.stdout || '').trim() || null,
      baseBranch: branch || 'main',
    };
  }

  const targetBranch = validateGitRef(upstreamDefaultBranch || branch || 'main');
  const encodedUpstream = String(upstreamFullName)
    .split('/')
    .map(encodeURIComponent)
    .join('/');
  const cleanUpstreamUrl = `https://github.com/${encodedUpstream}.git`;

  if (log) {
    await log(
      `Syncing sandbox to latest upstream commit (${upstreamFullName}@${targetBranch}) instead of stale fork branch...`,
      'info'
    );
  }

  // Add or update clean upstream remote (never embeds tokens in .git/config)
  await runCmd(
    sandbox,
    `cd ${shellQuote(REPO_DIR)} && (git remote set-url upstream ${shellQuote(cleanUpstreamUrl)} 2>/dev/null || git remote add upstream ${shellQuote(cleanUpstreamUrl)})`
  );

  const fetchRes = await runAuthenticatedGit(sandbox, {
    repoDir: REPO_DIR,
    args: ['fetch', '--depth', '1', 'upstream', targetBranch],
    token,
    runCmd,
  });

  if (fetchRes.exitCode !== 0) {
    const safeErr = redactSecrets(fetchRes.stderr || fetchRes.stdout || 'upstream fetch failed', [token]);
    throw new Error(`Failed to fetch latest upstream branch ${upstreamFullName}@${targetBranch}: ${safeErr.slice(0, 240)}`);
  }

  const safeLocalBranch = validateGitRef(branch || targetBranch);
  const checkoutRes = await runCmd(
    sandbox,
    `cd ${shellQuote(REPO_DIR)} && git checkout -B ${shellQuote(safeLocalBranch)} FETCH_HEAD`
  );
  if (checkoutRes.exitCode !== 0) {
    const errText = (checkoutRes.stderr || checkoutRes.stdout || 'checkout failed').trim();
    throw new Error(`Failed to reset working tree to upstream FETCH_HEAD: ${errText.slice(0, 240)}`);
  }

  const shaRes = await runCmd(sandbox, `cd ${shellQuote(REPO_DIR)} && git rev-parse HEAD`);
  const baseSha = (shaRes.stdout || '').trim() || null;

  if (log && baseSha) {
    await log(
      `Synced to latest upstream ${upstreamFullName}@${targetBranch} (commit ${baseSha.slice(0, 7)}).`,
      'success'
    );
  }

  return {
    syncedFromUpstream: true,
    baseSha,
    baseBranch: targetBranch,
  };
};

const addUnique = (arr, item) => {
  const clean = String(item || '').trim();
  if (!clean) return;
  if (!arr.includes(clean)) arr.push(clean);
};

const classifyCommand = (cmd, discovered) => {
  const c = String(cmd || '').trim();
  if (!c || c.length > 220) return;
  // Ignore setup/deploy/publish/checkout commands
  if (/^\s*(echo|export|cd|mkdir|rm|cp|mv|curl|wget|docker|gh|git\s+(config|push|tag|checkout|fetch)|npm\s+(ci|install|publish)|pnpm\s+(install|publish)|yarn\s+(install|publish)|pip\s+install|poetry\s+install|uv\s+sync)\b/i.test(c)) {
    return;
  }

  // Python commands
  if (/\b(ruff|flake8|pylint|black\s+--check|isort\s+--check)\b/i.test(c)) {
    addUnique(discovered.python.lint, c);
  } else if (/\b(mypy|pyright|pyre)\b/i.test(c)) {
    addUnique(discovered.python.typecheck, c);
  } else if (/\b(pytest|py\.test|python3?\s+-m\s+(pytest|unittest)|manage\.py\s+test)\b/i.test(c)) {
    addUnique(discovered.python.test, c);
  }

  // Go commands
  if (/\b(golangci-lint|go\s+vet)\b/i.test(c)) {
    addUnique(discovered.go.lint, c);
  } else if (/\bgo\s+test\b/i.test(c)) {
    addUnique(discovered.go.test, c);
  }

  // JS / TS commands
  if (/\b(eslint|biome\s+check|biome\s+lint|oxlint|standard)\b/i.test(c) || /\b(npm|pnpm|yarn|bun)\s+(run\s+)?lint\b/i.test(c)) {
    addUnique(discovered.js.lint, c);
  } else if (/\b(tsc\b|vue-tsc)\b/i.test(c) || /\b(npm|pnpm|yarn|bun)\s+(run\s+)?(typecheck|type-check|check-types|types)\b/i.test(c)) {
    addUnique(discovered.js.typecheck, c);
  } else if (/\b(jest|vitest|mocha|ava|tap|playwright|cypress)\b/i.test(c) || /\b(npm|pnpm|yarn|bun)\s+(run\s+)?test\b/i.test(c)) {
    addUnique(discovered.js.test, c);
  }
};

/**
 * Item 18: Discover real lint, typecheck, and test commands from:
 * - .github/workflows/*.yml / *.yaml
 * - package.json
 * - pyproject.toml
 * - CONTRIBUTING.md / CONTRIBUTING
 * - go.mod
 */
const discoverVerificationCommands = async (sandbox, runCmd = defaultRunSandboxCommand) => {
  const discovered = {
    js: { lint: [], typecheck: [], test: [] },
    python: { lint: [], typecheck: [], test: [] },
    go: { lint: [], typecheck: [], test: [] },
    sources: [],
  };

  // 1. Inspect .github/workflows/*.yml & *.yaml
  const wfListRes = await runCmd(
    sandbox,
    `cd ${shellQuote(REPO_DIR)} && ls -1 .github/workflows/*.yml .github/workflows/*.yaml 2>/dev/null || true`,
    15000
  );
  const wfFiles = (wfListRes.stdout || '')
    .split('\n')
    .map((f) => f.trim())
    .filter(Boolean)
    .slice(0, 10);

  for (const wf of wfFiles) {
    const contentRes = await runCmd(sandbox, `cd ${shellQuote(REPO_DIR)} && cat ${shellQuote(wf)}`, 10000);
    if (contentRes.exitCode !== 0 || !contentRes.stdout) continue;
    discovered.sources.push(wf);
    const lines = contentRes.stdout.replace(/\r\n/g, '\n').split('\n');
    let inRunBlock = false;
    let blockIndent = 0;
    for (const line of lines) {
      const runInline = line.match(/^(\s*)(?:-\s+)?run:\s*(.+)$/);
      if (runInline) {
        const val = runInline[2].trim();
        if (val === '|' || val === '>' || val === '|-' || val === '>-') {
          inRunBlock = true;
          blockIndent = runInline[1].length + 2;
        } else {
          inRunBlock = false;
          for (const part of val.split(/\s*&&\s*/)) {
            classifyCommand(part, discovered);
          }
        }
        continue;
      }
      if (inRunBlock) {
        if (!line.trim()) continue;
        const curIndent = (line.match(/^(\s*)/) || ['', ''])[1].length;
        if (curIndent < blockIndent) {
          inRunBlock = false;
        } else {
          for (const part of line.trim().split(/\s*&&\s*/)) {
            classifyCommand(part, discovered);
          }
        }
      }
    }
  }

  // 2. Inspect root package.json
  const pkgRes = await runCmd(sandbox, `cd ${shellQuote(REPO_DIR)} && cat package.json 2>/dev/null`, 10000);
  if (pkgRes.exitCode === 0 && pkgRes.stdout) {
    try {
      const pkg = JSON.parse(pkgRes.stdout);
      const scripts = pkg.scripts || {};
      discovered.sources.push('package.json');
      if (scripts.lint) addUnique(discovered.js.lint, 'npm run lint');
      if (scripts.typecheck) addUnique(discovered.js.typecheck, 'npm run typecheck');
      else if (scripts['type-check']) addUnique(discovered.js.typecheck, 'npm run type-check');
      else if (scripts['check-types']) addUnique(discovered.js.typecheck, 'npm run check-types');
      if (scripts.test && !String(scripts.test).includes('no test specified')) {
        addUnique(discovered.js.test, 'CI=true npm test');
      }
    } catch {
      // Ignore malformed package.json
    }
  }

  // 3. Inspect pyproject.toml
  const pyprojRes = await runCmd(sandbox, `cd ${shellQuote(REPO_DIR)} && cat pyproject.toml 2>/dev/null`, 10000);
  if (pyprojRes.exitCode === 0 && pyprojRes.stdout) {
    const raw = pyprojRes.stdout;
    discovered.sources.push('pyproject.toml');
    if (/\[tool\.ruff\b|ruff/i.test(raw)) addUnique(discovered.python.lint, 'ruff check .');
    if (/\[tool\.flake8\b|flake8/i.test(raw)) addUnique(discovered.python.lint, 'flake8');
    if (/\[tool\.mypy\b|mypy/i.test(raw)) addUnique(discovered.python.typecheck, 'mypy .');
    if (/\[tool\.pyright\b|pyright/i.test(raw)) addUnique(discovered.python.typecheck, 'pyright');
    if (/\[tool\.pytest\b|pytest/i.test(raw)) addUnique(discovered.python.test, 'pytest');
  }

  // 4. Inspect CONTRIBUTING.md / CONTRIBUTING
  const contribRes = await runCmd(
    sandbox,
    `cd ${shellQuote(REPO_DIR)} && (cat CONTRIBUTING.md 2>/dev/null || cat CONTRIBUTING 2>/dev/null || cat .github/CONTRIBUTING.md 2>/dev/null)`,
    10000
  );
  if (contribRes.exitCode === 0 && contribRes.stdout) {
    discovered.sources.push('CONTRIBUTING');
    const text = contribRes.stdout;
    for (const m of text.matchAll(/`([^`\n]{4,120})`/g)) {
      classifyCommand(m[1], discovered);
    }
    for (const m of text.matchAll(/```(?:sh|bash|shell|console)?\n([\s\S]*?)```/gi)) {
      for (const line of m[1].split('\n')) {
        const cleaned = line.replace(/^\s*\$\s*/, '').trim();
        classifyCommand(cleaned, discovered);
      }
    }
  }

  // 5. Inspect go.mod
  const goRes = await runCmd(sandbox, `cd ${shellQuote(REPO_DIR)} && test -f go.mod && echo yes`, 5000);
  if (goRes.exitCode === 0 && (goRes.stdout || '').includes('yes')) {
    discovered.sources.push('go.mod');
    addUnique(discovered.go.lint, 'go vet ./...');
    addUnique(discovered.go.test, 'go test ./...');
  }

  return discovered;
};

/**
 * Item 19: Extract normalized failing test/check signatures from verification logs
 * so pre-existing baseline failures can be distinguished from NEW regressions.
 */
const extractFailureSignatures = (logs = '') => {
  const sigs = new Set();
  const lines = String(logs || '').replace(/\r\n/g, '\n').split('\n');

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;

    // Jest / Vitest test case failure: "● Suite › test name" or "× test name (12 ms)"
    if (/^[●×✕✗]\s+/.test(line)) {
      sigs.add(line.replace(/\s*\(\d+\s*m?s\)\s*$/, '').trim());
      continue;
    }
    // Jest file line: "FAIL tests/foo.test.js (1.2 s)"
    const jestFile = line.match(/^FAIL\s+([^\s(]+)/);
    if (jestFile) {
      sigs.add(`FAIL ${jestFile[1]}`);
      continue;
    }
    // Pytest failure: "FAILED path/test_a.py::test_fn - AssertionError"
    const pytestFail = line.match(/^FAILED\s+([^\s-]+)/);
    if (pytestFail) {
      sigs.add(`PYTEST ${pytestFail[1]}`);
      continue;
    }
    // Go test failure: "--- FAIL: TestFoo (0.01s)"
    const goFail = line.match(/^---\s+FAIL:\s+([^\s(]+)/);
    if (goFail) {
      sigs.add(`GO ${goFail[1]}`);
      continue;
    }
    // Mocha numbered failure: "1) Suite does something:"
    const mochaFail = line.match(/^\d+\)\s+(.+)$/);
    if (mochaFail && !mochaFail[1].startsWith('http')) {
      sigs.add(`MOCHA ${mochaFail[1].replace(/:$/, '').trim()}`);
      continue;
    }
    // Compiler / linter diagnostics: "path/file.ts:12:5 - error TS2322: ..." or "file.py:4:1: F401 ..."
    const diagMatch = line.match(/^([A-Za-z0-9_./-]+\.[a-zA-Z]{1,5}):\d+(?::\d+)?\s*(?:-|\:)?\s*(?:error|F\d+|E\d+|TS\d+)\b.*$/i);
    if (diagMatch) {
      // Strip exact line numbers so minor shifts don't hide the same file+rule error
      sigs.add(`DIAG ${line.replace(/:\d+(?::\d+)?/, ':L')}`);
      continue;
    }
  }

  return sigs;
};

/**
 * Item 19: Compare post-fix failure signatures against baseline failure signatures.
 * Reject ONLY if NEW failures were introduced (or if command failed with no parseable signature).
 */
const compareWithBaselineFailures = (baselineSet, afterLogs) => {
  const baseline = baselineSet instanceof Set ? baselineSet : new Set(baselineSet || []);
  const afterSet = extractFailureSignatures(afterLogs);
  const newFailures = [];
  const preExistingFailures = [];

  for (const sig of afterSet) {
    if (baseline.has(sig)) {
      preExistingFailures.push(sig);
    } else {
      newFailures.push(sig);
    }
  }

  // If afterLogs had NO parseable failure signatures at all, treat non-zero exit as a new failure (e.g. crash/syntax)
  const hasNewFailures = afterSet.size === 0 ? true : newFailures.length > 0;
  return {
    hasNewFailures,
    newFailures,
    preExistingFailures,
    totalAfterFailures: afterSet.size,
  };
};

const isDiffStatOnlyCommand = (cmd) => /^\s*git\s+diff\s+--stat\b/i.test(String(cmd || '').trim());

const findNearestPackageForFile = async (sandbox, filePath, runCmd) => {
  const script = `
const fs = require('fs');
const path = require('path');
let dir = path.dirname(path.resolve(${JSON.stringify(REPO_DIR)}, ${JSON.stringify(filePath)}));
while (dir.startsWith(${JSON.stringify(REPO_DIR)}) && dir !== ${JSON.stringify(REPO_DIR)}) {
  const pkgPath = path.join(dir, 'package.json');
  if (fs.existsSync(pkgPath)) {
    const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
    console.log(JSON.stringify({
      dir,
      relDir: path.relative(${JSON.stringify(REPO_DIR)}, dir).replace(/\\\\/g, '/'),
      name: pkg.name || '',
      scripts: pkg.scripts || {}
    }));
    process.exit(0);
  }
  dir = path.dirname(dir);
}
`;
  const res = await runCmd(sandbox, `node -e ${shellQuote(script)}`, 15000);
  if (res.exitCode !== 0 || !(res.stdout || '').trim()) return null;
  try {
    return JSON.parse(res.stdout.trim());
  } catch {
    return null;
  }
};

/**
 * Item 18 & 19: Real multi-language, monorepo-aware verifier.
 * - Installs & tests ONLY affected package(s) in monorepos.
 * - Runs lint, typecheck, AND tests for EVERY changed language (JS/TS, Python, Go).
 * - NEVER accepts `git diff --stat` as verification.
 * - Compares failures against baseline failure signatures so only NEW failures are rejected.
 */
const createRealVerifier = ({
  projectInfo = {},
  discoveredCommands = null,
  baselineFailures = new Set(),
  isOssSolve = false,
  runCmd = defaultRunSandboxCommand,
}) => {
  const {
    language = 'Node.js',
    packageManager = 'npm',
    isMonorepo = false,
    testCmd = '',
  } = projectInfo;

  const installedPackages = new Set();
  const discovered = discoveredCommands || {
    js: { lint: [], typecheck: [], test: [] },
    python: { lint: [], typecheck: [], test: [] },
    go: { lint: [], typecheck: [], test: [] },
  };
  const baselineSet = baselineFailures instanceof Set ? baselineFailures : new Set(baselineFailures || []);

  return async (sandbox, modifiedFiles = [], log = async () => {}) => {
    const files = Array.isArray(modifiedFiles) ? modifiedFiles : [];
    const jsTsFiles = files.filter((f) => /\.(js|jsx|mjs|cjs|ts|tsx)$/i.test(f));
    const plainJsFiles = files.filter((f) => /\.(js|mjs|cjs)$/i.test(f));
    const pyFiles = files.filter((f) => /\.py$/i.test(f));
    const goFiles = files.filter((f) => /\.go$/i.test(f));

    const checksRun = [];
    const combinedOutputs = [];
    let anyNewFailure = false;
    let failedCmdLabel = null;

    const recordAndCheckResult = async (label, execRes) => {
      checksRun.push(label);
      const out = `${execRes.stdout || ''}\n${execRes.stderr || ''}`.trim();
      combinedOutputs.push(`=== [${label}] (exit ${execRes.exitCode}) ===\n${out}`);

      if (execRes.exitCode !== 0) {
        if (baselineSet.size > 0) {
          const diff = compareWithBaselineFailures(baselineSet, out);
          if (!diff.hasNewFailures) {
            await log(
              `Check "${label}" exited ${execRes.exitCode}, but all ${diff.preExistingFailures.length} failure(s) were ALREADY failing on baseline (0 new regressions).`,
              'info'
            );
            return true;
          }
          await log(
            `Check "${label}" introduced ${diff.newFailures.length || 1} NEW failure(s): ${diff.newFailures.slice(0, 3).join(' | ') || out.slice(-200)}`,
            'warning'
          );
        }
        anyNewFailure = true;
        if (!failedCmdLabel) failedCmdLabel = label;
        return false;
      }
      return true;
    };

    // --- 1. JS / TS Verification ---
    if (jsTsFiles.length > 0 || (!isMonorepo && language === 'Node.js' && files.length === 0)) {
      if (isMonorepo && jsTsFiles.length > 0) {
        // Resolve distinct affected packages
        const affectedPkgs = new Map();
        for (const f of jsTsFiles) {
          const pkg = await findNearestPackageForFile(sandbox, f, runCmd);
          if (pkg && pkg.relDir) {
            affectedPkgs.set(pkg.relDir, pkg);
          }
        }

        for (const [relDir, pkg] of affectedPkgs.entries()) {
          // Install ONLY this affected package once if node_modules missing
          if (!installedPackages.has(relDir)) {
            const nmCheck = await runCmd(
              sandbox,
              `cd ${shellQuote(REPO_DIR)} && (test -d ${shellQuote(`${relDir}/node_modules`)} || test -d node_modules)`,
              10000
            );
            if (nmCheck.exitCode !== 0) {
              const scopedInstall =
                packageManager === 'pnpm' && pkg.name
                  ? `(command -v pnpm >/dev/null 2>&1 || corepack enable 2>/dev/null || npm i -g pnpm) && pnpm --filter ${shellQuote(`${pkg.name}...`)} install --no-frozen-lockfile --ignore-scripts`
                  : packageManager === 'yarn'
                    ? `cd ${shellQuote(relDir)} && yarn install --ignore-scripts`
                    : `cd ${shellQuote(relDir)} && npm install`;
              await log(`Installing dependencies only for affected package "${pkg.name || relDir}"...`, 'info');
              await runCmd(sandbox, `cd ${shellQuote(REPO_DIR)} && ${scopedInstall}`, 180000);
            }
            installedPackages.add(relDir);
          }

          const scripts = pkg.scripts || {};
          const runPkgScript = async (scriptName) => {
            const cmd =
              packageManager === 'pnpm' && pkg.name
                ? `CI=true pnpm --filter ${shellQuote(pkg.name)} run ${shellQuote(scriptName)}`
                : `cd ${shellQuote(relDir)} && CI=true ${packageManager} run ${shellQuote(scriptName)}`;
            await log(`Running affected-package ${scriptName} (${cmd})...`, 'info');
            const res = await runCmd(sandbox, `cd ${shellQuote(REPO_DIR)} && ${cmd}`, 180000);
            return recordAndCheckResult(`${pkg.name || relDir}:${scriptName}`, res);
          };

          if (scripts.lint) await runPkgScript('lint');
          const tcScript = scripts.typecheck
            ? 'typecheck'
            : scripts['type-check']
              ? 'type-check'
              : scripts['check-types']
                ? 'check-types'
                : null;
          if (tcScript) await runPkgScript(tcScript);
          if (scripts.test && !String(scripts.test).includes('no test specified')) {
            await runPkgScript('test');
          }
        }
      } else {
        // Non-monorepo Node.js repo: run lint, typecheck, and tests
        for (const lintCmd of discovered.js.lint.slice(0, 1)) {
          await log(`Running JS/TS lint (${lintCmd})...`, 'info');
          const res = await runCmd(sandbox, `cd ${shellQuote(REPO_DIR)} && ${lintCmd}`, 120000);
          await recordAndCheckResult(lintCmd, res);
        }
        for (const tcCmd of discovered.js.typecheck.slice(0, 1)) {
          await log(`Running JS/TS typecheck (${tcCmd})...`, 'info');
          const res = await runCmd(sandbox, `cd ${shellQuote(REPO_DIR)} && ${tcCmd}`, 120000);
          await recordAndCheckResult(tcCmd, res);
        }
        const effectiveJsTest =
          (testCmd && !isDiffStatOnlyCommand(testCmd) ? testCmd : '') ||
          discovered.js.test[0] ||
          '';
        if (effectiveJsTest) {
          await log(`Running JS/TS tests (${effectiveJsTest})...`, 'info');
          const res = await runCmd(sandbox, `cd ${shellQuote(REPO_DIR)} && ${effectiveJsTest}`, 180000);
          await recordAndCheckResult(effectiveJsTest, res);
        }
      }

      // If no JS package scripts ran yet, at minimum run node --check on modified plain JS files
      if (checksRun.length === 0 && plainJsFiles.length > 0) {
        const syntaxCmd = plainJsFiles.map((f) => `node --check ${shellQuote(f)}`).join(' && ');
        await log(`Running JS syntax check (${syntaxCmd})...`, 'info');
        const res = await runCmd(sandbox, `cd ${shellQuote(REPO_DIR)} && ${syntaxCmd}`, 60000);
        await recordAndCheckResult(syntaxCmd, res);
      }
    }

    // --- 2. Python Verification (ALWAYS runs whenever any .py file changed, even in JS-root monorepos!) ---
    if (pyFiles.length > 0 || (!isMonorepo && language === 'Python' && files.length === 0)) {
      if (pyFiles.length > 0) {
        const quotedPy = pyFiles.map((f) => shellQuote(f)).join(' ');
        const compileCmd = `python3 -m py_compile ${quotedPy}`;
        await log(`Running Python compile check (${pyFiles.join(', ')})...`, 'info');
        const compileRes = await runCmd(sandbox, `cd ${shellQuote(REPO_DIR)} && ${compileCmd}`, 60000);
        await recordAndCheckResult('python:py_compile', compileRes);

        // Lint (ruff / flake8)
        const ruffAvail = await runCmd(sandbox, 'command -v ruff >/dev/null 2>&1', 5000);
        if (ruffAvail.exitCode === 0) {
          const ruffCmd = `ruff check ${quotedPy}`;
          await log(`Running Python lint (${ruffCmd})...`, 'info');
          const ruffRes = await runCmd(sandbox, `cd ${shellQuote(REPO_DIR)} && ${ruffCmd}`, 60000);
          await recordAndCheckResult('python:ruff', ruffRes);
        } else if (discovered.python.lint.length > 0) {
          const flakeAvail = await runCmd(sandbox, 'command -v flake8 >/dev/null 2>&1', 5000);
          if (flakeAvail.exitCode === 0) {
            const fCmd = `flake8 ${quotedPy}`;
            const fRes = await runCmd(sandbox, `cd ${shellQuote(REPO_DIR)} && ${fCmd}`, 60000);
            await recordAndCheckResult('python:flake8', fRes);
          }
        }

        // Typecheck (mypy / pyright if configured and installed)
        if (discovered.python.typecheck.length > 0) {
          const mypyAvail = await runCmd(sandbox, 'command -v mypy >/dev/null 2>&1', 5000);
          if (mypyAvail.exitCode === 0) {
            const mypyCmd = `mypy ${quotedPy}`;
            await log(`Running Python typecheck (${mypyCmd})...`, 'info');
            const mypyRes = await runCmd(sandbox, `cd ${shellQuote(REPO_DIR)} && ${mypyCmd}`, 120000);
            await recordAndCheckResult('python:mypy', mypyRes);
          }
        }
      }

      // Python tests (pytest if installed / configured)
      const pytestAvail = await runCmd(sandbox, 'command -v pytest >/dev/null 2>&1', 5000);
      if (pytestAvail.exitCode === 0) {
        const pyTestCmd = discovered.python.test[0] || (language === 'Python' && testCmd ? testCmd : 'pytest');
        if (pyTestCmd && !isDiffStatOnlyCommand(pyTestCmd)) {
          await log(`Running Python tests (${pyTestCmd})...`, 'info');
          const ptRes = await runCmd(sandbox, `cd ${shellQuote(REPO_DIR)} && ${pyTestCmd}`, 180000);
          await recordAndCheckResult(`python:${pyTestCmd}`, ptRes);
        }
      } else if (language === 'Python' && testCmd && !isDiffStatOnlyCommand(testCmd)) {
        const ptRes = await runCmd(sandbox, `cd ${shellQuote(REPO_DIR)} && ${testCmd}`, 180000);
        await recordAndCheckResult(testCmd, ptRes);
      }
    }

    // --- 3. Go Verification (runs whenever any .go file changed) ---
    if (goFiles.length > 0 || (!isMonorepo && language === 'Go' && files.length === 0)) {
      const goDirs = Array.from(
        new Set(
          goFiles.map((f) => {
            const idx = f.lastIndexOf('/');
            return idx > 0 ? `./${f.slice(0, idx)}/...` : './...';
          })
        )
      );
      const goTarget = goDirs.length > 0 ? goDirs.map(shellQuote).join(' ') : './...';
      const vetRes = await runCmd(sandbox, `cd ${shellQuote(REPO_DIR)} && go vet ${goTarget}`, 120000);
      await recordAndCheckResult(`go vet ${goTarget}`, vetRes);
      const testRes = await runCmd(sandbox, `cd ${shellQuote(REPO_DIR)} && go test ${goTarget}`, 180000);
      await recordAndCheckResult(`go test ${goTarget}`, testRes);
    }

    // --- 4. Non-monorepo fallback when non-code files changed but project has a real testCmd ---
    if (checksRun.length === 0 && !isMonorepo && testCmd && !isDiffStatOnlyCommand(testCmd)) {
      await log(`Running project verification (${testCmd})...`, 'info');
      const res = await runCmd(sandbox, `cd ${shellQuote(REPO_DIR)} && ${testCmd}`, 180000);
      await recordAndCheckResult(testCmd, res);
    }

    // --- 5. HARD RULE: `git diff --stat` is NEVER accepted as verification! ---
    if (checksRun.length === 0) {
      const errMsg =
        'No real verification check (tests, linter, typecheck, or compiler) could run for the modified files — refusing to accept `git diff --stat` as verification.';
      await log(errMsg, 'error');
      return {
        execution: { exitCode: 1, stdout: '', stderr: errMsg },
        command: 'unverified',
        unverified: true,
        checksRun: [],
      };
    }

    return {
      execution: {
        exitCode: anyNewFailure ? 1 : 0,
        stdout: combinedOutputs.join('\n\n'),
        stderr: anyNewFailure ? `Verification failed in: ${failedCmdLabel}` : '',
      },
      command: checksRun.join(' && '),
      checksRun,
      unverified: false,
    };
  };
};

/**
 * Item 20: Commit ONLY files that belong to the fix — NEVER `git add -A`.
 * Intersects tracked fix files against `git status --porcelain` (ignoring stray temp/log files)
 * and stages only the exact verified fix paths via `git add -- <files>`.
 */
const stageFixFilesOnly = async (sandbox, repoDir, modifiedFiles = [], runCmd = defaultRunSandboxCommand) => {
  const normalizeRel = (entry) => {
    const raw = typeof entry === 'string' ? entry : entry?.filePath || '';
    return raw
      .replace(/\\/g, '/')
      .replace(new RegExp(`^${repoDir.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}/`), '')
      .replace(/^\.\//, '')
      .trim();
  };

  const allowedSet = new Set(
    (Array.isArray(modifiedFiles) ? modifiedFiles : []).map(normalizeRel).filter(Boolean)
  );

  if (allowedSet.size === 0) {
    return { ok: false, stagedFiles: [], error: 'No fix files tracked for selective staging.' };
  }

  const statusRes = await runCmd(sandbox, `cd ${shellQuote(repoDir)} && git status --porcelain`);
  const porcelainLines = (statusRes.stdout || '')
    .split('\n')
    .filter((l) => /^[ MADRCU?!]{2}\s+/.test(l));

  let toStage = [];
  if (porcelainLines.length > 0) {
    const dirtyPaths = new Set();
    for (const line of porcelainLines) {
      let p = line.slice(3).trim();
      if (p.includes(' -> ')) p = p.split(' -> ').pop().trim();
      p = p.replace(/^"(.*)"$/, '$1');
      if (p) dirtyPaths.add(p);
    }
    toStage = Array.from(allowedSet).filter((f) => dirtyPaths.has(f));
  } else {
    // Fallback for lightweight unit test mocks that don't stub git status --porcelain
    toStage = Array.from(allowedSet);
  }

  if (toStage.length === 0) {
    return { ok: false, stagedFiles: [], error: 'None of the tracked fix files have uncommitted changes.' };
  }

  const quotedPaths = toStage.map((p) => shellQuote(p)).join(' ');
  const addRes = await runCmd(sandbox, `cd ${shellQuote(repoDir)} && git add -- ${quotedPaths}`);
  if (addRes.exitCode !== 0) {
    return {
      ok: false,
      stagedFiles: [],
      error: (addRes.stderr || addRes.stdout || 'git add failed').trim(),
    };
  }

  return { ok: true, stagedFiles: toStage };
};

const parseSemverTuple = (raw) => {
  const m = String(raw || '').trim().match(/v?(\d+)(?:\.(\d+))?(?:\.(\d+))?/i);
  if (!m) return null;
  return {
    major: parseInt(m[1], 10),
    minor: m[2] !== undefined ? parseInt(m[2], 10) : 0,
    patch: m[3] !== undefined ? parseInt(m[3], 10) : 0,
  };
};

const compareSemver = (a, b) => {
  if (a.major !== b.major) return a.major - b.major;
  if (a.minor !== b.minor) return a.minor - b.minor;
  return a.patch - b.patch;
};

/**
 * Parse the target minimum Node.js version from an engines.node / .nvmrc / .node-version spec.
 * For OR ranges (e.g. ">=20.19.0 <21 || >=22.12.0"), returns the highest branch minimum.
 */
const parseRequiredNodeVersion = (spec = '') => {
  const text = String(spec || '').trim();
  if (!text) return null;
  const branches = text.split('||').map((b) => b.trim()).filter(Boolean);
  let best = null;
  for (const branch of branches) {
    // Take the lower bound comparator (>=, ^, ~, >, or bare version), ignoring upper bounds (<, <=)
    const tokens = branch.split(/\s+/).filter((t) => !/^<=?/.test(t));
    const lowerToken = tokens.find((t) => /\d/.test(t)) || branch;
    const parsed = parseSemverTuple(lowerToken);
    if (parsed && (!best || compareSemver(parsed, best) > 0)) {
      best = parsed;
    }
  }
  return best;
};

/**
 * Check whether an installed Node.js version (e.g. "v20.20.2") satisfies an engines.node / .nvmrc range.
 */
const isNodeVersionSatisfied = (currentVersionStr, spec = '') => {
  const cur = parseSemverTuple(currentVersionStr);
  if (!cur) return true;
  const text = String(spec || '').trim();
  if (!text) return true;

  const branches = text.split('||').map((b) => b.trim()).filter(Boolean);
  for (const branch of branches) {
    const parts = branch.match(/(?:>=|<=|>|<|\^|~|=)?\s*v?\d+(?:\.\d+|\.x|\.\*){0,2}/gi);
    if (!parts || parts.length === 0) continue;

    let branchOk = true;
    for (const part of parts) {
      const cleaned = part.replace(/\s+/g, '');
      const opMatch = cleaned.match(/^(>=|<=|>|<|\^|~|=)?(.+)$/);
      const op = opMatch?.[1] || '';
      const target = parseSemverTuple(opMatch?.[2] || '');
      if (!target) continue;

      if (op === '>=') {
        if (compareSemver(cur, target) < 0) branchOk = false;
      } else if (op === '>') {
        if (compareSemver(cur, target) <= 0) branchOk = false;
      } else if (op === '<=') {
        if (compareSemver(cur, target) > 0) branchOk = false;
      } else if (op === '<') {
        if (compareSemver(cur, target) >= 0) branchOk = false;
      } else if (op === '^') {
        if (cur.major !== target.major || compareSemver(cur, target) < 0) branchOk = false;
      } else if (op === '~') {
        if (cur.major !== target.major || cur.minor !== target.minor || compareSemver(cur, target) < 0) {
          branchOk = false;
        }
      } else {
        // Bare major ("22" or "22.x") or exact version
        if (cur.major < target.major || compareSemver(cur, target) < 0) branchOk = false;
      }
    }
    if (branchOk) return true;
  }

  return false;
};

/**
 * Extract a required Node.js semver range from runtime error logs when a tool/framework
 * (e.g. Astro, Vite, Next, Yarn, npm) rejects the sandbox's installed Node.js version.
 */
const detectNodeVersionRequirementFromLogs = (logs = '') => {
  const text = String(logs || '');
  if (!text) return null;
  const patterns = [
    /upgrade\s+Node(?:\.js)?\s+to\s+a\s+supported\s+version:\s*["']?([^"'\n]+)["']?/i,
    /Node(?:\.js)?\s+version\s+(?:required|must be|of)\s*[: ]+["']?((?:>=|>|\^|~|v?\d)[^"'\n,;]+)["']?/i,
    /engine\s+["']?node["']?\s+is\s+incompatible[^\n]*Expected\s+version\s+["']([^"']+)["']/i,
    /wanted:\s*\{\s*["']node["']\s*:\s*["']([^"']+)["']\s*\}/i,
    /requires\s+Node(?:\.js)?\s+((?:>=|>|\^|~|v?\d)[^\s\n,;]+)/i,
  ];
  for (const re of patterns) {
    const m = text.match(re);
    if (m && m[1] && /\d/.test(m[1])) {
      return m[1].trim();
    }
  }
  return null;
};

/**
 * Inspect .nvmrc, .node-version, .tool-versions, and package.json (engines.node / volta.node) in the sandbox
 * (or use an explicit requirement extracted from runtime error output).
 * If the sandbox's Node.js runtime is older than required (e.g. E2B default v20.20.2 when a repo
 * requires >=22.23.4), automatically download & activate the matching official Node.js release.
 */
const ensureRequiredNodeVersion = async (
  sandbox,
  { explicitRequiredSpec = null, runCmd = defaultRunSandboxCommand, log = null } = {}
) => {
  const curRes = await runCmd(sandbox, 'node -v 2>/dev/null || true', 10000);
  const currentVersion = (curRes.stdout || '').trim();
  if (!currentVersion) {
    return { upgraded: false, fromVersion: null, toVersion: null, requiredSpec: null };
  }

  let requiredSpec = String(explicitRequiredSpec || '').trim();

  if (!requiredSpec) {
    const nvmrcRes = await runCmd(
      sandbox,
      `cd ${shellQuote(REPO_DIR)} && (cat .nvmrc 2>/dev/null || cat .node-version 2>/dev/null || true)`,
      10000
    );
    if (nvmrcRes.exitCode === 0 && (nvmrcRes.stdout || '').trim()) {
      requiredSpec = nvmrcRes.stdout.trim().split('\n')[0].trim();
    }
  }

  if (!requiredSpec) {
    const toolVerRes = await runCmd(sandbox, `cd ${shellQuote(REPO_DIR)} && cat .tool-versions 2>/dev/null || true`, 10000);
    const tvMatch = (toolVerRes.stdout || '').match(/^\s*nodejs\s+(\S+)/m);
    if (tvMatch) requiredSpec = tvMatch[1].trim();
  }

  if (!requiredSpec) {
    const pkgRes = await runCmd(sandbox, `cd ${shellQuote(REPO_DIR)} && cat package.json 2>/dev/null`, 10000);
    if (pkgRes.exitCode === 0 && (pkgRes.stdout || '').trim()) {
      try {
        const pkg = JSON.parse(pkgRes.stdout);
        requiredSpec = String(pkg?.engines?.node || pkg?.volta?.node || '').trim();
      } catch {
        // Ignore malformed package.json
      }
    }
  }

  if (!requiredSpec || isNodeVersionSatisfied(currentVersion, requiredSpec)) {
    return {
      upgraded: false,
      fromVersion: currentVersion,
      toVersion: currentVersion,
      requiredSpec: requiredSpec || null,
    };
  }

  const target = parseRequiredNodeVersion(requiredSpec);
  if (!target) {
    return { upgraded: false, fromVersion: currentVersion, toVersion: currentVersion, requiredSpec };
  }

  if (log) {
    await log(
      `Sandbox Node.js ${currentVersion} does not satisfy project requirement "${requiredSpec}" — installing Node.js >= v${target.major}.${target.minor}.${target.patch}...`,
      'info'
    );
  }

  // Resolve the latest matching official release from nodejs.org/dist/index.json using existing Node fetch()
  const resolverScript = [
    `const req = ${JSON.stringify(target)};`,
    `fetch('https://nodejs.org/dist/index.json').then(r => r.json()).then(list => {`,
    `  const parse = (v) => { const m = v.match(/v(\\d+)\\.(\\d+)\\.(\\d+)/); return m ? [+m[1], +m[2], +m[3]] : [0,0,0]; };`,
    `  const cmp = (a, b) => a[0]-b[0] || a[1]-b[1] || a[2]-b[2];`,
    `  const minT = [req.major, req.minor, req.patch];`,
    `  const sameMajor = list.find(x => { const t = parse(x.version); return t[0] === req.major && cmp(t, minT) >= 0; });`,
    `  const ltsHigher = list.find(x => x.lts && cmp(parse(x.version), minT) >= 0);`,
    `  const nextEven = list.find(x => { const t = parse(x.version); return t[0] > req.major && t[0] % 2 === 0 && cmp(t, minT) >= 0; });`,
    `  const anyHigher = list.find(x => cmp(parse(x.version), minT) >= 0);`,
    `  const picked = (sameMajor || ltsHigher || nextEven || anyHigher);`,
    `  if (!picked) process.exit(1);`,
    `  console.log(picked.version);`,
    `}).catch(() => process.exit(1));`,
  ].join(' ');

  const installScript = [
    'set -e',
    `TARGET_VER=$(node -e ${shellQuote(resolverScript)})`,
    'ARCH=$(uname -m)',
    'if [ "$ARCH" = "aarch64" ] || [ "$ARCH" = "arm64" ]; then NODE_ARCH="arm64"; else NODE_ARCH="x64"; fi',
    'URL="https://nodejs.org/dist/${TARGET_VER}/node-${TARGET_VER}-linux-${NODE_ARCH}.tar.gz"',
    'rm -rf /tmp/node-autoops && mkdir -p /tmp/node-autoops',
    'curl -fsSL "$URL" | tar -xz -C /tmp/node-autoops --strip-components=1',
    'SUDO=""; if command -v sudo >/dev/null 2>&1 && sudo -n true 2>/dev/null; then SUDO="sudo -n"; fi',
    'NODE_DIR=$(dirname "$(which node)")',
    'for BIN in node npm npx corepack; do',
    '  if [ -x "/tmp/node-autoops/bin/$BIN" ]; then',
    '    $SUDO ln -sf "/tmp/node-autoops/bin/$BIN" "/usr/local/bin/$BIN" 2>/dev/null || true',
    '    if [ -n "$NODE_DIR" ] && [ "$NODE_DIR" != "/usr/local/bin" ]; then',
    '      $SUDO ln -sf "/tmp/node-autoops/bin/$BIN" "$NODE_DIR/$BIN" 2>/dev/null || true',
    '    fi',
    '  fi',
    'done',
    'hash -r 2>/dev/null || true',
    'node -v',
  ].join('\n');

  const upgradeRes = await runCmd(sandbox, installScript, 120000);
  const newVerRes = await runCmd(sandbox, 'node -v 2>/dev/null || true', 10000);
  const toVersion = (newVerRes.stdout || '').trim() || (upgradeRes.stdout || '').trim().split('\n').pop();
  const upgraded = Boolean(toVersion && toVersion !== currentVersion && isNodeVersionSatisfied(toVersion, requiredSpec));

  if (log) {
    if (upgraded) {
      await log(
        `Upgraded sandbox Node.js ${currentVersion} -> ${toVersion} (satisfies "${requiredSpec}").`,
        'success'
      );
    } else {
      await log(
        `Warning: Could not upgrade sandbox Node.js from ${currentVersion} to satisfy "${requiredSpec}" (${(upgradeRes.stderr || upgradeRes.stdout || '').slice(0, 180)}).`,
        'warning'
      );
    }
  }

  return { upgraded, fromVersion: currentVersion, toVersion, requiredSpec };
};

module.exports = {
  syncFromLatestUpstream,
  discoverVerificationCommands,
  extractFailureSignatures,
  compareWithBaselineFailures,
  createRealVerifier,
  stageFixFilesOnly,
  parseRequiredNodeVersion,
  isNodeVersionSatisfied,
  detectNodeVersionRequirementFromLogs,
  ensureRequiredNodeVersion,
};
