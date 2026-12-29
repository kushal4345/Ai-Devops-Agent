const axios = require('axios');
const {
  UNTRUSTED_DATA_SECURITY_RULE,
  wrapUntrustedData,
  redactSecrets,
} = require('../utils/shellSafety');

const INTERACTIONS_API_BASE = 'https://generativelanguage.googleapis.com/v1beta';
const INTERACTIONS_API_REVISION = '2026-05-20';
const DEFAULT_ANTIGRAVITY_AGENT_ID = 'antigravity-preview-09-2026';
const DEFAULT_ANTIGRAVITY_MAX_TOTAL_TOKENS = 250000;
const DEFAULT_POLL_INTERVAL_MS = 5000;
const DEFAULT_MAX_WAIT_MS = 10 * 60 * 1000; // 10 minutes
const REMOTE_REPO_TARGET = '/workspace/repo';

const defaultSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Derive a clean, credential-free public HTTPS GitHub repository URL.
 * NEVER sends or embeds any GitHub token or authentication credentials.
 */
const buildCleanPublicRepoUrl = (repo = {}) => {
  const fullName = repo.upstreamFullName || repo.fullName;
  if (fullName && /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(fullName)) {
    return `https://github.com/${fullName}`;
  }
  const rawUrl = String(repo.cloneUrl || repo.htmlUrl || '').trim();
  if (!rawUrl) {
    throw new Error('Cannot determine public repository URL for Antigravity remote environment.');
  }
  return rawUrl
    .replace(/\/\/[^/@]+@/, '//')
    .replace(/\.git$/i, '');
};

/**
 * Extract all assistant text from a Gemini Interactions API response object.
 * Handles `steps` (documented REST format: step.type === 'model_output' -> content[].text),
 * `outputs`, and `output_text`.
 */
const extractInteractionText = (interaction = {}) => {
  const chunks = [];

  if (Array.isArray(interaction.steps)) {
    for (const step of interaction.steps) {
      if (step?.type !== 'model_output') continue;
      if (typeof step.text === 'string' && step.text.trim()) {
        chunks.push(step.text);
      } else if (Array.isArray(step.content)) {
        for (const item of step.content) {
          if (item?.type === 'text' && typeof item.text === 'string') {
            chunks.push(item.text);
          }
        }
      }
    }
  }

  if (chunks.length === 0 && Array.isArray(interaction.outputs)) {
    for (const out of interaction.outputs) {
      if (out?.type === 'text' && typeof out.text === 'string') {
        chunks.push(out.text);
      } else if (typeof out?.content === 'string') {
        chunks.push(out.content);
      }
    }
  }

  if (chunks.length === 0 && typeof interaction.output_text === 'string') {
    chunks.push(interaction.output_text);
  }

  return chunks.join('\n').trim();
};

/**
 * Repair common formatting defects in LLM-emitted unified diffs so `git apply` succeeds cleanly:
 * - Converts completely empty lines inside hunks into single-space context lines (" ")
 * - Recomputes accurate @@ -oldStart,oldCount +newStart,newCount @@ hunk line counts
 * - Strips stray prose outside diff sections and guarantees a trailing newline
 */
const repairUnifiedDiff = (rawPatch) => {
  let text = String(rawPatch || '').replace(/\r\n/g, '\n').trim();
  const fence = text.match(/^```(?:diff|patch)?\s*\n([\s\S]*?)\n```$/i);
  if (fence) text = fence[1].trim();
  if (!text) return '';

  const rawLines = text.split('\n');
  const startIdx = rawLines.findIndex((l) => l.startsWith('diff --git ') || l.startsWith('--- '));
  if (startIdx === -1) return '';

  const lines = rawLines.slice(startIdx);
  const out = [];
  let i = 0;

  const isHeaderLine = (l) =>
    l.startsWith('diff --git ') ||
    l.startsWith('index ') ||
    l.startsWith('--- ') ||
    l.startsWith('+++ ') ||
    l.startsWith('new file mode ') ||
    l.startsWith('deleted file mode ') ||
    l.startsWith('old mode ') ||
    l.startsWith('new mode ') ||
    l.startsWith('similarity index ') ||
    l.startsWith('rename from ') ||
    l.startsWith('rename to ') ||
    l.startsWith('copy from ') ||
    l.startsWith('copy to ') ||
    l.startsWith('Binary files ');

  while (i < lines.length) {
    const line = lines[i];
    if (isHeaderLine(line)) {
      out.push(line);
      i++;
      continue;
    }

    const hunkMatch = line.match(/^@@\s+-(\d+)(?:,(\d+))?\s+\+(\d+)(?:,(\d+))?\s+@@(.*)$/);
    if (hunkMatch) {
      const oldStart = parseInt(hunkMatch[1], 10);
      const newStart = parseInt(hunkMatch[3], 10);
      const heading = hunkMatch[5] || '';
      i++;

      const body = [];
      while (i < lines.length) {
        const cur = lines[i];
        if (cur.startsWith('diff --git ') || cur.startsWith('@@ ')) break;
        if (cur.startsWith('--- ') && i + 1 < lines.length && lines[i + 1].startsWith('+++ ')) break;

        if (cur === '') {
          // Empty line inside hunk: only keep as blank context line (" ") if another hunk line follows
          let k = i + 1;
          while (k < lines.length && lines[k] === '') k++;
          const nextNonEmpty = lines[k];
          const moreHunkLinesFollow =
            nextNonEmpty !== undefined &&
            !nextNonEmpty.startsWith('diff --git ') &&
            !nextNonEmpty.startsWith('@@ ') &&
            !(nextNonEmpty.startsWith('--- ') && lines[k + 1]?.startsWith('+++ ')) &&
            (nextNonEmpty.startsWith(' ') ||
              nextNonEmpty.startsWith('+') ||
              nextNonEmpty.startsWith('-') ||
              nextNonEmpty.startsWith('\\ No newline at end of file'));
          if (moreHunkLinesFollow) {
            body.push(' ');
          }
          i++;
          continue;
        }

        if (
          cur.startsWith(' ') ||
          cur.startsWith('+') ||
          cur.startsWith('-') ||
          cur.startsWith('\\ No newline at end of file')
        ) {
          body.push(cur);
          i++;
          continue;
        }

        // Stop if trailing prose appeared after the diff
        break;
      }

      let oldCount = 0;
      let newCount = 0;
      for (const b of body) {
        if (b.startsWith(' ')) {
          oldCount++;
          newCount++;
        } else if (b.startsWith('-')) {
          oldCount++;
        } else if (b.startsWith('+')) {
          newCount++;
        }
      }

      out.push(`@@ -${oldStart},${oldCount} +${newStart},${newCount} @@${heading}`);
      out.push(...body);
      continue;
    }

    // Skip blank separator lines between file diffs
    if (line === '') {
      i++;
      continue;
    }
    i++;
  }

  return out.length > 0 ? `${out.join('\n')}\n` : '';
};

/**
 * Normalize a unified git diff patch returned by the agent.
 */
const normalizePatchText = (rawPatch) => repairUnifiedDiff(rawPatch);

/**
 * Parse `{ patch, summary, blockedReason }` from Antigravity's final response text.
 */
const parseAntigravityResponse = (rawText = '') => {
  const text = String(rawText || '').trim();
  if (!text) {
    return { patch: '', summary: '', blockedReason: null };
  }

  const tagExtract = (tagName) => {
    const re = new RegExp(`<${tagName}>([\\s\\S]*?)<\\/${tagName}>`, 'i');
    const m = text.match(re);
    return m ? m[1].trim() : '';
  };

  let blockedReason = tagExtract('blocked_reason') || null;
  let summary = tagExtract('summary') || '';
  let patch = normalizePatchText(tagExtract('git_patch'));

  // Fallback: fenced ```diff or ```patch block
  if (!patch && !blockedReason) {
    const diffMatch = text.match(/```(?:diff|patch)\s*\n(diff --git[\s\S]*?)\n```/i) ||
      text.match(/```(?:diff|patch)\s*\n(--- [\s\S]*?)\n```/i);
    if (diffMatch) {
      patch = normalizePatchText(diffMatch[1]);
    }
  }

  // Fallback: raw JSON block with { patch, summary, blockedReason }
  if (!patch && !blockedReason) {
    const jsonCandidate = text.match(/```(?:json)?\s*([\s\S]*?)```/i)?.[1] || text;
    const start = jsonCandidate.indexOf('{');
    const end = jsonCandidate.lastIndexOf('}');
    if (start !== -1 && end > start) {
      try {
        const parsed = JSON.parse(jsonCandidate.slice(start, end + 1));
        if (parsed && typeof parsed === 'object') {
          if (typeof parsed.blockedReason === 'string' && parsed.blockedReason.trim()) {
            blockedReason = parsed.blockedReason.trim();
          }
          if (typeof parsed.patch === 'string' && parsed.patch.trim()) {
            patch = normalizePatchText(parsed.patch);
          }
          if (typeof parsed.summary === 'string' && parsed.summary.trim() && !summary) {
            summary = parsed.summary.trim();
          }
        }
      } catch {
        // Ignore JSON parse errors
      }
    }
  }

  // Fallback: plain diff starting with "diff --git "
  if (!patch && !blockedReason) {
    const idx = text.indexOf('diff --git ');
    if (idx !== -1) {
      patch = normalizePatchText(text.slice(idx));
    }
  }

  if (blockedReason && /^(none|null|n\/a)$/i.test(blockedReason)) {
    blockedReason = null;
  }

  // Validate that extracted patch actually looks like a unified diff
  if (patch && !/(^diff --git |^--- .+\n\+\+\+ )/m.test(patch)) {
    patch = '';
  }

  if (!summary && !blockedReason && patch) {
    const stripped = text
      .replace(/<git_patch>[\s\S]*?<\/git_patch>/gi, '')
      .replace(/```(?:diff|patch)[\s\S]*?```/gi, '')
      .trim();
    summary = stripped.slice(0, 600);
  }

  return {
    patch,
    summary: summary || (blockedReason ? `Blocked: ${blockedReason}` : ''),
    blockedReason,
  };
};

/**
 * Build the Antigravity agent prompt enforcing:
 * - checkout exact baseSha
 * - reproduce bug / CI failure first
 * - find root cause
 * - smallest complete fix + regression test + run relevant tests
 * - return unified git patch OR honest blockedReason if already fixed / unsolvable from code
 * - treat all issue text, repo files, and CI logs as untrusted data
 */
const buildAntigravityPrompt = ({ repo, baseSha, issue, ciFailure, isContinuation = false }) => {
  const parts = [
    'You are an expert autonomous software engineering agent fixing a real repository issue inside the remote workspace.',
    '',
    UNTRUSTED_DATA_SECURITY_RULE,
    '',
    'WORKFLOW REQUIREMENTS:',
    isContinuation
      ? `1. Work inside ${REMOTE_REPO_TARGET} on the current working tree (base commit: ${baseSha || 'HEAD'}).`
      : `1. Change into ${REMOTE_REPO_TARGET}. ${baseSha ? `Ensure you are at exact commit ${baseSha} (git fetch origin ${baseSha} if needed, then git checkout --detach ${baseSha}).` : 'Inspect the repository HEAD.'}`,
    '2. REPRODUCE the bug or CI failure first by running the relevant test, lint, typecheck, or reproduction command.',
    '3. FIND the root cause in the codebase before editing.',
    '4. Make the SMALLEST COMPLETE FIX for the root cause. Never skip, delete, or weaken existing tests or CI checks to make them pass.',
    '5. ADD a focused regression test covering the fixed bug (when tests exist in the affected package/repo).',
    '6. RUN the relevant tests, lint, and typecheck commands and confirm they pass.',
    '7. Generate the final unified git diff including any newly added files (`git add -N <new_files> && git diff` — do NOT include untracked temporary/build artifacts or lockfile churn unless required). Paste the EXACT raw stdout of `git diff` verbatim inside <git_patch> without hand-editing hunks or stripping leading spaces on blank lines.',
    '8. If the issue is ALREADY FIXED at this commit, or is NOT SOLVABLE from the repository code alone (e.g., requires missing external credentials, private service, or non-code action), do NOT invent a fake patch — return a concise explanation inside <blocked_reason>...</blocked_reason> instead.',
    '',
    'OUTPUT FORMAT (strictly follow one of these two formats at the end of your final message):',
    'When solved:',
    '<summary>Concise 1-3 sentence summary of root cause, fix, and verification commands run.</summary>',
    '<git_patch>',
    '(exact unified `git diff` output here)',
    '</git_patch>',
    '',
    'When already fixed or not solvable from the code:',
    '<blocked_reason>Exact, honest reason why no patch should be applied.</blocked_reason>',
  ];

  const repoName = repo?.upstreamFullName || repo?.fullName || 'repository';
  parts.push('', `Repository: ${repoName}`);
  if (baseSha) parts.push(`Base Commit SHA: ${baseSha}`);

  if (issue) {
    parts.push(
      '',
      `GitHub Issue${issue.issueNumber ? ` #${issue.issueNumber}` : ''}:`,
      wrapUntrustedData('issue_title', issue.issueTitle || 'Issue'),
      wrapUntrustedData('issue_body', String(issue.issueBody || '(No description)').slice(0, 12000))
    );
  }

  if (ciFailure) {
    parts.push(
      '',
      `CI Failure to diagnose and fix (Round ${ciFailure.round || 1}/${ciFailure.maxRounds || 5}):`,
      wrapUntrustedData('ci_summary', ciFailure.summary || 'CI failed'),
      wrapUntrustedData('ci_logs', String(ciFailure.logs || '').slice(0, 14000))
    );
  }

  return parts.join('\n');
};

/**
 * Best-effort cancellation of a timed-out background interaction.
 */
const cancelAntigravityInteraction = async ({
  interactionId,
  apiKey,
  httpClient = axios,
}) => {
  if (!interactionId || !apiKey) return;
  try {
    await httpClient.post(
      `${INTERACTIONS_API_BASE}/interactions/${encodeURIComponent(interactionId)}:cancel`,
      {},
      {
        headers: {
          'x-goog-api-key': apiKey,
        },
        timeout: 15000,
      }
    );
  } catch {
    // Best-effort cancellation
  }
};

/**
 * Best-effort cleanup of a remote Antigravity environment when a job finishes.
 */
const deleteAntigravityEnvironment = async ({
  environmentId,
  apiKey = process.env.GEMINI_API_KEY,
  httpClient = axios,
}) => {
  if (!environmentId || !apiKey) return;
  try {
    await httpClient.delete(
      `${INTERACTIONS_API_BASE}/environments/${encodeURIComponent(environmentId)}`,
      {
        headers: {
          'x-goog-api-key': apiKey,
        },
        timeout: 15000,
      }
    );
  } catch {
    // Best-effort cleanup
  }
};

/**
 * Run the Gemini Interactions API Antigravity agent in a remote sandbox.
 * Returns `{ patch, summary, blockedReason, interactionId, environmentId, usage, status, rawText }`.
 */
const solveWithAntigravity = async ({
  repo,
  baseSha = null,
  issue = null,
  ciFailure = null,
  previousInteractionId = null,
  environmentId = null,
  apiKey = process.env.GEMINI_API_KEY,
  agentId = process.env.ANTIGRAVITY_AGENT_ID || DEFAULT_ANTIGRAVITY_AGENT_ID,
  model = process.env.ANTIGRAVITY_MODEL || null,
  maxTotalTokens = parseInt(
    process.env.ANTIGRAVITY_MAX_TOTAL_TOKENS || String(DEFAULT_ANTIGRAVITY_MAX_TOTAL_TOKENS),
    10
  ),
  pollIntervalMs = DEFAULT_POLL_INTERVAL_MS,
  maxWaitMs = DEFAULT_MAX_WAIT_MS,
  onLog = null,
  httpClient = axios,
  sleep = defaultSleep,
}) => {
  if (!apiKey) {
    throw new Error('GEMINI_API_KEY is not configured for Antigravity engine.');
  }
  if (repo?.isPrivate) {
    throw new Error('Refusing to run Antigravity on a private repository (GitHub tokens are never sent to Antigravity).');
  }

  const isContinuation = Boolean(previousInteractionId && environmentId);
  const input = buildAntigravityPrompt({
    repo,
    baseSha,
    issue,
    ciFailure,
    isContinuation,
  });

  const agentConfig = {
    type: 'antigravity',
    max_total_tokens: Number.isFinite(maxTotalTokens) && maxTotalTokens > 0
      ? maxTotalTokens
      : DEFAULT_ANTIGRAVITY_MAX_TOTAL_TOKENS,
  };
  if (model && String(model).trim()) {
    agentConfig.model = String(model).trim();
  }

  const requestBody = {
    agent: agentId,
    input,
    background: true,
    agent_config: agentConfig,
  };

  if (isContinuation) {
    requestBody.previous_interaction_id = previousInteractionId;
    requestBody.environment = environmentId;
  } else {
    const cleanRepoUrl = buildCleanPublicRepoUrl(repo);
    requestBody.environment = {
      type: 'remote',
      sources: [
        {
          type: 'repository',
          source: cleanRepoUrl,
          target: REMOTE_REPO_TARGET,
        },
      ],
    };
  }

  if (onLog) {
    await onLog(
      isContinuation
        ? `Starting Antigravity (${agentId}) continuation in remote environment ${environmentId} (token budget: ${agentConfig.max_total_tokens})...`
        : `Starting Antigravity (${agentId}) remote sandbox interaction (token budget: ${agentConfig.max_total_tokens})...`,
      'info'
    );
  }

  const createRes = await httpClient.post(
    `${INTERACTIONS_API_BASE}/interactions`,
    requestBody,
    {
      headers: {
        'Content-Type': 'application/json',
        'x-goog-api-key': apiKey,
        'Api-Revision': INTERACTIONS_API_REVISION,
      },
      timeout: 60000,
    }
  );

  let interaction = createRes?.data || {};
  const interactionId = interaction.id;
  if (!interactionId) {
    throw new Error('Gemini Interactions API did not return an interaction id.');
  }

  const deadline = Date.now() + maxWaitMs;
  let lastStatus = interaction.status || 'in_progress';

  while (lastStatus === 'in_progress' || lastStatus === 'queued' || !lastStatus) {
    if (Date.now() > deadline) {
      await cancelAntigravityInteraction({ interactionId, apiKey, httpClient });
      throw new Error(`Antigravity interaction ${interactionId} timed out after ${Math.round(maxWaitMs / 1000)}s.`);
    }
    await sleep(pollIntervalMs);
    const pollRes = await httpClient.get(
      `${INTERACTIONS_API_BASE}/interactions/${encodeURIComponent(interactionId)}`,
      {
        headers: {
          'x-goog-api-key': apiKey,
        },
        timeout: 30000,
      }
    );
    interaction = pollRes?.data || interaction;
    lastStatus = interaction.status;
  }

  const finalEnvId = interaction.environment_id || environmentId || null;
  const rawText = extractInteractionText(interaction);
  const parsed = parseAntigravityResponse(rawText);

  if (lastStatus === 'failed' || lastStatus === 'cancelled') {
    const errDetail = redactSecrets(
      interaction?.error?.message || interaction?.status || 'Antigravity interaction failed'
    );
    throw new Error(`Antigravity interaction ${interactionId} ended with status "${lastStatus}": ${errDetail}`);
  }

  if (lastStatus === 'incomplete' && !parsed.patch && !parsed.blockedReason) {
    throw new Error(
      `Antigravity interaction ${interactionId} stopped early (status: incomplete — token budget ${agentConfig.max_total_tokens} reached) without producing a patch.`
    );
  }

  if (onLog) {
    const usedTokens = interaction?.usage?.total_tokens;
    const tokenNote = usedTokens ? ` (${usedTokens} tokens used)` : '';
    await onLog(
      `Antigravity interaction ${interactionId} finished with status "${lastStatus}"${tokenNote}.`,
      parsed.patch ? 'success' : parsed.blockedReason ? 'warning' : 'info'
    );
  }

  return {
    patch: parsed.patch,
    summary: parsed.summary,
    blockedReason: parsed.blockedReason,
    interactionId,
    environmentId: finalEnvId,
    usage: interaction.usage || null,
    status: lastStatus,
    rawText,
  };
};

module.exports = {
  INTERACTIONS_API_BASE,
  INTERACTIONS_API_REVISION,
  DEFAULT_ANTIGRAVITY_AGENT_ID,
  DEFAULT_ANTIGRAVITY_MAX_TOTAL_TOKENS,
  buildCleanPublicRepoUrl,
  extractInteractionText,
  repairUnifiedDiff,
  parseAntigravityResponse,
  buildAntigravityPrompt,
  solveWithAntigravity,
  cancelAntigravityInteraction,
  deleteAntigravityEnvironment,
};
