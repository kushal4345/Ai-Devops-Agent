const crypto = require('crypto');
const { runAgent: defaultRunAgent, parseTestCounts } = require('./aiAgent');
const {
  solveWithAntigravity: defaultSolveWithAntigravity,
  repairUnifiedDiff,
} = require('./antigravitySolver');
const { shellQuote, redactSecrets } = require('../utils/shellSafety');

const REPO_DIR = '/home/user/repo';

const runSandboxCmd = async (sandbox, cmd, timeoutMs = 120000) => {
  try {
    const res = await sandbox.commands.run(cmd, { timeoutMs });
    return {
      exitCode: res.exitCode ?? 0,
      stdout: res.stdout || '',
      stderr: res.stderr || '',
    };
  } catch (err) {
    if (err && typeof err.exitCode === 'number') {
      return {
        exitCode: err.exitCode,
        stdout: err.stdout || '',
        stderr: err.stderr || err.message || '',
      };
    }
    throw err;
  }
};

/**
 * Decide which solver engine (`antigravity` or `builtin`) should handle this run and why.
 */
const selectEngine = ({
  requestedEngine = process.env.AGENT_ENGINE,
  repo = {},
  hasGeminiKey = Boolean(process.env.GEMINI_API_KEY),
} = {}) => {
  const normalized = String(requestedEngine || 'antigravity').trim().toLowerCase();

  if (normalized === 'builtin') {
    return {
      engine: 'builtin',
      reason: 'AGENT_ENGINE=builtin configured',
    };
  }

  if (repo?.isPrivate) {
    return {
      engine: 'builtin',
      reason: 'Private repository detected — GitHub tokens are never sent to Antigravity; using builtin engine in E2B sandbox',
    };
  }

  if (!hasGeminiKey) {
    return {
      engine: 'builtin',
      reason: 'GEMINI_API_KEY is not set — falling back to builtin engine',
    };
  }

  return {
    engine: 'antigravity',
    reason: 'AGENT_ENGINE=antigravity selected for public repository',
  };
};

/**
 * Apply a unified git diff patch to our E2B sandbox clone safely and collect modified files.
 */
const applyPatchInSandbox = async (sandbox, patchText) => {
  const cleanedPatch = repairUnifiedDiff(patchText) || String(patchText || '');
  const id = crypto.randomBytes(6).toString('hex');
  const patchPath = `/tmp/autoops-patch-${id}.diff`;

  if (sandbox?.files && typeof sandbox.files.write === 'function') {
    await sandbox.files.write(patchPath, cleanedPatch);
  } else {
    let delim = `__AUTOOPS_PATCH_${id}__`;
    while (cleanedPatch.includes(delim)) delim += '_X';
    await runSandboxCmd(sandbox, `cat <<'${delim}' > ${shellQuote(patchPath)}\n${cleanedPatch}\n${delim}`, 15000);
  }

  try {
    // 1. Dry-run check in progressively more tolerant modes (strict -> --recount -> --recount --ignore-space-change --3way)
    const candidateModes = [
      '--whitespace=nowarn',
      '--recount --whitespace=nowarn',
      '--recount --ignore-space-change --3way --whitespace=nowarn',
    ];
    let applyMode = '';
    let lastErr = '';
    for (const mode of candidateModes) {
      const chk = await runSandboxCmd(
        sandbox,
        `cd ${shellQuote(REPO_DIR)} && git apply --check ${mode} ${shellQuote(patchPath)}`
      );
      if (chk.exitCode === 0) {
        applyMode = mode;
        break;
      }
      lastErr = (chk.stderr || chk.stdout || lastErr).trim();
    }

    if (!applyMode) {
      return {
        ok: false,
        error: (lastErr || 'git apply --check failed').slice(0, 600),
        modifiedFiles: [],
      };
    }

    const applied = await runSandboxCmd(
      sandbox,
      `cd ${shellQuote(REPO_DIR)} && git apply ${applyMode} ${shellQuote(patchPath)}`
    );
    if (applied.exitCode !== 0) {
      return {
        ok: false,
        error: (applied.stderr || applied.stdout || 'git apply failed').trim().slice(0, 600),
        modifiedFiles: [],
      };
    }

    const statusRes = await runSandboxCmd(sandbox, `cd ${shellQuote(REPO_DIR)} && git status --porcelain`);
    const files = (statusRes.stdout || '')
      .split('\n')
      .map((line) => line.trim())
      .filter(Boolean)
      .map((line) => line.replace(/^[A-Z?]{1,2}\s+/, '').replace(/^"(.*)"$/, '$1').trim())
      .filter(Boolean);

    return {
      ok: files.length > 0,
      error: files.length > 0 ? null : 'Patch applied cleanly but produced no file modifications.',
      modifiedFiles: files.map((filePath) => ({
        filePath,
        description: 'Applied verified Antigravity patch',
      })),
    };
  } finally {
    try {
      await runSandboxCmd(sandbox, `rm -f ${shellQuote(patchPath)}`, 10000);
    } catch {
      // Best-effort cleanup
    }
  }
};

/**
 * Reset sandbox working tree back to clean state before falling back to builtin solver.
 */
const resetSandboxWorkingTree = async (sandbox) => {
  try {
    await runSandboxCmd(sandbox, `cd ${shellQuote(REPO_DIR)} && git checkout -- . && git clean -fd`, 30000);
  } catch {
    // Best-effort reset
  }
};

/**
 * Extract unified git diff from sandbox working tree (used to populate `patch` for builtin engine).
 */
const extractSandboxPatch = async (sandbox) => {
  try {
    const res = await runSandboxCmd(sandbox, `cd ${shellQuote(REPO_DIR)} && git diff`, 30000);
    return (res.stdout || '').trim();
  } catch {
    return '';
  }
};

/**
 * Unified solver interface:
 *   solve({ repo, baseSha, issue, ciFailure, ... })
 *     -> { patch, summary, blockedReason, engine, engineReason, interactionId, environmentId, isFixed, modifiedFiles, attemptsUsed }
 *
 * Engine selection: AGENT_ENGINE=antigravity|builtin.
 * - Private repos always use builtin (never send GitHub token to Antigravity).
 * - Antigravity patches are ALWAYS applied and verified inside our own E2B sandbox clone.
 * - If Antigravity returns an honest `blockedReason` (already fixed / unsolvable), stop cleanly.
 * - If Antigravity API/quota fails, patch fails to apply, or E2B verification fails, fall back to builtin and log why.
 */
const solve = async ({
  repo = {},
  baseSha = null,
  issue = null,
  ciFailure = null,
  sandbox = null,
  testCommand = 'npm test',
  initialLogs = '',
  verifyFn = null,
  requireRealChanges = true,
  enableReviewGate = true,
  onLog = null,
  onAttempt = null,
  onAttemptComplete = null,
  previousInteractionId = null,
  environmentId = null,
  requestedEngine = process.env.AGENT_ENGINE,
  antigravityFn = defaultSolveWithAntigravity,
  builtinFn = defaultRunAgent,
}) => {
  const selection = selectEngine({
    requestedEngine,
    repo,
    hasGeminiKey: Boolean(process.env.GEMINI_API_KEY),
  });

  if (onLog) {
    await onLog(`Solver engine selected: ${selection.engine} (${selection.reason}).`, 'info');
  }

  let fallbackReason = null;
  let lastInteractionId = previousInteractionId || null;
  let lastEnvironmentId = environmentId || null;

  if (selection.engine === 'antigravity') {
    try {
      const agResult = await antigravityFn({
        repo,
        baseSha,
        issue,
        ciFailure,
        previousInteractionId,
        environmentId,
        onLog,
      });

      lastInteractionId = agResult?.interactionId || lastInteractionId;
      lastEnvironmentId = agResult?.environmentId || lastEnvironmentId;

      // Honest refusal: issue is already fixed or unsolvable from code — do NOT hallucinate a fallback fix
      if (agResult?.blockedReason) {
        if (onLog) {
          await onLog(`Antigravity reported issue blocked/not applicable: ${agResult.blockedReason}`, 'warning');
        }
        return {
          patch: '',
          summary: agResult.summary || agResult.blockedReason,
          blockedReason: agResult.blockedReason,
          engine: 'antigravity',
          engineReason: selection.reason,
          interactionId: lastInteractionId,
          environmentId: lastEnvironmentId,
          isFixed: false,
          modifiedFiles: [],
          attemptsUsed: 1,
        };
      }

      if (!agResult?.patch || !agResult.patch.trim()) {
        fallbackReason = 'Antigravity completed without returning a unified git patch';
      } else if (!sandbox) {
        // Pure unit / patch-only mode with no sandbox
        return {
          patch: agResult.patch,
          summary: agResult.summary || 'Patch produced by Antigravity',
          blockedReason: null,
          engine: 'antigravity',
          engineReason: selection.reason,
          interactionId: lastInteractionId,
          environmentId: lastEnvironmentId,
          isFixed: true,
          modifiedFiles: [],
          attemptsUsed: 1,
        };
      } else {
        // Apply patch in our own E2B clone and verify it there!
        const applied = await applyPatchInSandbox(sandbox, agResult.patch);
        if (!applied.ok) {
          fallbackReason = `Antigravity patch failed to apply cleanly in E2B clone (${applied.error})`;
          await resetSandboxWorkingTree(sandbox);
        } else {
          if (onLog) {
            await onLog(
              `Applied Antigravity patch cleanly to E2B sandbox (${applied.modifiedFiles.length} file(s)) — verifying in E2B...`,
              'info'
            );
          }

          let verifyRes;
          const started = Date.now();
          if (typeof verifyFn === 'function') {
            const pathList = applied.modifiedFiles.map((f) => (typeof f === 'string' ? f : f.filePath));
            verifyRes = await verifyFn(sandbox, pathList, onLog || (async () => {}));
          } else {
            const cmdRes = await runSandboxCmd(sandbox, `cd ${shellQuote(REPO_DIR)} && ${testCommand}`);
            verifyRes = { execution: cmdRes, command: testCommand };
          }
          const execRes = verifyRes?.execution || verifyRes || {};
          const durationMs = Date.now() - started;
          const verifyOutput = `${execRes.stdout || ''}\n${execRes.stderr || ''}`.trim();
          const passed = execRes.exitCode === 0;
          const counts = parseTestCounts(verifyOutput, passed);

          if (onAttempt) {
            await onAttempt({
              attemptNumber: 1,
              passed,
              durationMs,
              logs: verifyOutput,
              counts,
              failureType: passed ? null : 'TEST_FAILURE',
              modifiedFiles: applied.modifiedFiles,
            });
          } else if (onAttemptComplete) {
            await onAttemptComplete({
              attemptNumber: 1,
              passed,
              output: verifyOutput,
              durationMs,
              command: verifyRes?.command || testCommand,
              modifiedFiles: applied.modifiedFiles,
            });
          }

          if (passed) {
            if (onLog) {
              await onLog(
                `Antigravity patch VERIFIED in E2B sandbox (${verifyRes.command || testCommand}, ${durationMs}ms).`,
                'success'
              );
            }
            return {
              patch: agResult.patch,
              summary: agResult.summary || 'Fixed and verified via Antigravity engine',
              blockedReason: null,
              engine: 'antigravity',
              engineReason: selection.reason,
              interactionId: lastInteractionId,
              environmentId: lastEnvironmentId,
              isFixed: true,
              modifiedFiles: applied.modifiedFiles,
              attemptsUsed: 1,
            };
          }

          fallbackReason = `Antigravity patch failed E2B verification (${verifyRes?.command || testCommand} exited ${verifyRes?.exitCode})`;
          await resetSandboxWorkingTree(sandbox);
        }
      }
    } catch (err) {
      const status = err?.response?.status;
      const apiMsg = err?.response?.data?.error?.message || err.message || 'Unknown error';
      fallbackReason = redactSecrets(
        status ? `Antigravity API error (HTTP ${status}: ${apiMsg})` : `Antigravity error: ${apiMsg}`
      );
      if (sandbox) await resetSandboxWorkingTree(sandbox);
    }

    if (onLog) {
      await onLog(
        `Antigravity engine unusable (${fallbackReason}) — falling back to builtin engine in E2B sandbox.`,
        'warning'
      );
    }
  }

  // Builtin LangGraph engine inside our E2B sandbox
  const builtinResult = await builtinFn(sandbox, {
    testCommand,
    initialLogs,
    verifyFn,
    issueContext: issue || null,
    ciFailureContext: ciFailure || null,
    requireRealChanges,
    enableReviewGate,
    onLog,
    onAttempt: onAttempt || undefined,
  });

  const patch = builtinResult?.isFixed && sandbox ? await extractSandboxPatch(sandbox) : '';
  const engineReason = fallbackReason
    ? `Fallback from antigravity: ${fallbackReason}`
    : selection.reason;

  return {
    patch,
    summary: builtinResult?.issueSummary || '',
    blockedReason: builtinResult?.blockedReason || null,
    engine: 'builtin',
    engineReason,
    interactionId: lastInteractionId,
    environmentId: lastEnvironmentId,
    isFixed: Boolean(builtinResult?.isFixed),
    modifiedFiles: builtinResult?.modifiedFiles || [],
    attemptsUsed: builtinResult?.attemptsUsed || 1,
    agentResult: builtinResult,
  };
};

module.exports = {
  selectEngine,
  applyPatchInSandbox,
  solve,
};
