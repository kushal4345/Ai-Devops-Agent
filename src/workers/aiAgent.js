const { StateGraph, END, START } = require("@langchain/langgraph");
const { ChatGroq } = require("@langchain/groq");
const { DynamicStructuredTool } = require("@langchain/core/tools");
const { ToolNode } = require("@langchain/langgraph/prebuilt");
const { z } = require("zod");
const { HumanMessage, SystemMessage, ToolMessage, AIMessage } = require("@langchain/core/messages");

const MAX_ATTEMPTS = 5;
const REPO_DIR = "/home/user/repo";

// Verified active Groq tool-calling models (each has its own independent TPM bucket)
const DEFAULT_GROQ_MODELS = [
  "openai/gpt-oss-20b",
  "openai/gpt-oss-120b",
  "qwen/qwen3.8-27b",
];

// Conservative per-call input budget so prompt + completion stays safely under Groq's 8,000 TPM limit
const MAX_INPUT_TOKEN_BUDGET = 4800;
const MAX_COMPLETION_TOKENS = 3072;
const MAX_TOOL_STEPS_PER_ATTEMPT = 10;

const getReasoningEffortForModel = (modelName) => {
  if (modelName.startsWith("openai/gpt-oss")) return "low";
  if (modelName.startsWith("qwen/qwen3")) return "none";
  return null;
};

const getModelChain = () => {
  const primary = (process.env.GROQ_MODEL || "").trim();
  const extra = (process.env.GROQ_FALLBACK_MODELS || "")
    .split(",")
    .map((m) => m.trim())
    .filter(Boolean);

  const ordered = [primary, ...extra, ...DEFAULT_GROQ_MODELS].filter(Boolean);
  return Array.from(new Set(ordered));
};

/**
 * Rough token estimator (~3.5 chars per token for code + English).
 */
const estimateTokens = (text) => {
  if (!text) return 0;
  return Math.ceil(String(text).length / 3.5);
};

/**
 * Run a command in E2B sandbox without throwing on non-zero exit codes.
 */
const runSandboxCommand = async (sandbox, command, timeoutMs = 300000) => {
  try {
    const res = await sandbox.commands.run(command, { timeoutMs });
    return {
      exitCode: res.exitCode ?? 0,
      stdout: res.stdout || "",
      stderr: res.stderr || "",
      error: res.error || null,
    };
  } catch (err) {
    return {
      exitCode: err.exitCode ?? 1,
      stdout: err.stdout || "",
      stderr: err.stderr || err.message || "",
      error: err,
    };
  }
};

/**
 * Parse basic test counts from common test runner outputs (Jest, Vitest, Pytest, Go).
 */
const parseTestCounts = (logs, passed) => {
  let totalTests = 0;
  let passedTests = 0;
  let failedTests = 0;
  let skippedTests = 0;

  // Jest / Vitest summary: "Tests: 1 failed, 4 passed, 5 total"
  const jestMatch = logs.match(/Tests:\s+(?:(\d+)\s+failed,\s*)?(?:(\d+)\s+skipped,\s*)?(?:(\d+)\s+passed,\s*)?(\d+)\s+total/i);
  if (jestMatch) {
    failedTests = parseInt(jestMatch[1] || "0", 10);
    skippedTests = parseInt(jestMatch[2] || "0", 10);
    passedTests = parseInt(jestMatch[3] || "0", 10);
    totalTests = parseInt(jestMatch[4] || "0", 10);
    return { totalTests, passedTests, failedTests, skippedTests };
  }

  // Pytest summary: "2 failed, 3 passed in 0.12s"
  const pytestFailed = logs.match(/(\d+)\s+failed/i);
  const pytestPassed = logs.match(/(\d+)\s+passed/i);
  const pytestSkipped = logs.match(/(\d+)\s+skipped/i);
  if (pytestFailed || pytestPassed) {
    failedTests = pytestFailed ? parseInt(pytestFailed[1], 10) : 0;
    passedTests = pytestPassed ? parseInt(pytestPassed[1], 10) : 0;
    skippedTests = pytestSkipped ? parseInt(pytestSkipped[1], 10) : 0;
    totalTests = failedTests + passedTests + skippedTests;
    return { totalTests, passedTests, failedTests, skippedTests };
  }

  // Fallback when counts cannot be parsed
  totalTests = 1;
  passedTests = passed ? 1 : 0;
  failedTests = passed ? 0 : 1;
  return { totalTests, passedTests, failedTests, skippedTests };
};

const extractTextContent = (content) => {
  if (!content) return "";
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => (typeof part === "string" ? part : part?.text || ""))
      .join("\n");
  }
  return String(content);
};

/**
 * Parse a JSON array of discovered issues from an LLM response.
 * Handles fenced code blocks, leading/trailing prose, and normalizes fields.
 */
const parseDiscoveredIssues = (rawText) => {
  const text = extractTextContent(rawText).trim();
  if (!text) return [];

  let candidate = text;
  const fencedMatch = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fencedMatch) {
    candidate = fencedMatch[1].trim();
  }

  let parsed = null;
  try {
    parsed = JSON.parse(candidate);
  } catch {
    const startIdx = candidate.indexOf("[");
    const endIdx = candidate.lastIndexOf("]");
    if (startIdx !== -1 && endIdx > startIdx) {
      try {
        parsed = JSON.parse(candidate.slice(startIdx, endIdx + 1));
      } catch {
        return [];
      }
    } else {
      return [];
    }
  }

  const list = Array.isArray(parsed)
    ? parsed
    : Array.isArray(parsed?.issues)
      ? parsed.issues
      : [];

  return list
    .filter((item) => item && typeof item === "object" && (item.title || item.summary))
    .slice(0, 5)
    .map((item) => {
      const files = Array.isArray(item.files)
        ? item.files.map(String)
        : item.file
          ? [String(item.file)]
          : [];
      const severityRaw = String(item.severity || "medium").toLowerCase();
      const severity = ["high", "medium", "low"].includes(severityRaw) ? severityRaw : "medium";
      const category = String(item.category || "bug").toLowerCase();
      const title = String(item.title || "Potential issue discovered in repository").trim();
      const summary = String(item.summary || "").trim();
      const reproduction = String(item.reproduction || "").trim();
      const suggestedFix = String(item.suggestedFix || "").trim();

      const fallbackBody = [
        "### Summary",
        summary || title,
        files.length > 0 ? `\n### Affected Files\n${files.map((f) => `- \`${f}\``).join("\n")}` : "",
        reproduction ? `\n### Reproduction / Evidence\n${reproduction}` : "",
        suggestedFix ? `\n### Suggested Fix\n${suggestedFix}` : "",
      ]
        .filter(Boolean)
        .join("\n");

      return {
        title,
        severity,
        category,
        files,
        summary: summary || title,
        reproduction,
        suggestedFix,
        body: String(item.body || fallbackBody).trim(),
        labels: Array.isArray(item.labels) ? item.labels.map(String) : [category === "security" ? "security" : "bug"],
      };
    });
};

const getMessageType = (msg) => {
  if (!msg) return "unknown";
  if (typeof msg._getType === "function") return msg._getType();
  if (typeof msg.getType === "function") return msg.getType();
  return msg.type || "unknown";
};

const estimateMessageTokens = (msg) => {
  let chars = extractTextContent(msg?.content).length;
  if (Array.isArray(msg?.tool_calls) && msg.tool_calls.length > 0) {
    try {
      chars += JSON.stringify(msg.tool_calls).length;
    } catch {
      chars += 200;
    }
  }
  return estimateTokens("x".repeat(chars)) + 16;
};

/**
 * Group messages into atomic turns so an AIMessage with tool_calls is NEVER
 * separated from its matching ToolMessage responses.
 */
const groupMessageTurns = (messages) => {
  const turns = [];
  let i = 0;
  while (i < messages.length) {
    const msg = messages[i];
    const type = getMessageType(msg);
    if (type === "ai" && Array.isArray(msg.tool_calls) && msg.tool_calls.length > 0) {
      const group = [msg];
      i++;
      while (i < messages.length && getMessageType(messages[i]) === "tool") {
        group.push(messages[i]);
        i++;
      }
      turns.push(group);
    } else if (type === "tool") {
      // Skip stray orphaned tool messages defensively
      i++;
    } else {
      turns.push([msg]);
      i++;
    }
  }
  return turns;
};

/**
 * Compact conversation history while preserving accuracy and tool-call pairing:
 * - Always keeps the initial HumanMessage (task/issue specification).
 * - Keeps the most recent 2 tool turns in full detail.
 * - Replaces older bulky ToolMessage contents (>240 chars) with a compact 1-line stub.
 * - Drops oldest intermediate turns if total estimated input tokens exceed budget.
 */
const compactMessages = (systemPrompt, messages, maxTokens = MAX_INPUT_TOKEN_BUDGET) => {
  const turns = groupMessageTurns(messages);
  if (turns.length === 0) return [systemPrompt];

  const keepFullFromTurn = Math.max(1, turns.length - 4);

  const compactedTurns = turns.map((group, turnIdx) => {
    if (turnIdx >= keepFullFromTurn || turnIdx === 0) {
      return group;
    }

    return group.map((msg) => {
      const type = getMessageType(msg);
      if (type === "tool") {
        const text = extractTextContent(msg.content);
        if (text.length > 240) {
          const firstLine = text.split("\n")[0].slice(0, 120);
          return new ToolMessage({
            tool_call_id: msg.tool_call_id,
            name: msg.name,
            content: `[Earlier ${msg.name || "tool"} output compacted (${text.length} chars): ${firstLine} — re-run tool if needed]`,
          });
        }
      }
      if (type === "ai" && Array.isArray(msg.tool_calls) && msg.tool_calls.length > 0) {
        // Trim giant write_file/edit_file payloads from older turns so they aren't resent repeatedly
        const hasHugeArgs = msg.tool_calls.some((tc) => {
          try {
            return JSON.stringify(tc.args || {}).length > 600;
          } catch {
            return false;
          }
        });
        if (hasHugeArgs) {
          const compactCalls = msg.tool_calls.map((tc) => {
            if (tc.name === "write_file" && tc.args?.content && tc.args.content.length > 200) {
              return {
                ...tc,
                args: { path: tc.args.path, reason: tc.args.reason || "", content: "[omitted from history]" },
              };
            }
            if (tc.name === "edit_file" && tc.args) {
              return {
                ...tc,
                args: {
                  path: tc.args.path,
                  reason: tc.args.reason || "",
                  oldText: String(tc.args.oldText || "").slice(0, 120),
                  newText: String(tc.args.newText || "").slice(0, 120),
                },
              };
            }
            return tc;
          });
          return new AIMessage({
            content: extractTextContent(msg.content).slice(0, 300),
            tool_calls: compactCalls,
          });
        }
      }
      return msg;
    });
  });

  // Always retain turn 0 (initial HumanMessage) + latest turns within token budget
  const systemTokens = estimateMessageTokens(systemPrompt) + 450; // include tool schema overhead
  const firstTurn = compactedTurns[0];
  const firstTurnTokens = firstTurn.reduce((sum, m) => sum + estimateMessageTokens(m), 0);

  let usedTokens = systemTokens + firstTurnTokens;
  const selectedTail = [];

  for (let idx = compactedTurns.length - 1; idx >= 1; idx--) {
    const group = compactedTurns[idx];
    const groupTokens = group.reduce((sum, m) => sum + estimateMessageTokens(m), 0);
    // Always keep at least the very latest turn even if tight
    if (selectedTail.length === 0 || usedTokens + groupTokens <= maxTokens) {
      selectedTail.unshift(group);
      usedTokens += groupTokens;
    } else {
      break;
    }
  }

  return [systemPrompt, ...firstTurn, ...selectedTail.flat()];
};

/**
 * Multi-model Groq pool with per-model cooldown tracking and instant failover.
 * Because each Groq model has its own independent TPM bucket, rotating on 429
 * triples effective throughput (e.g. 3 x 8,000 = 24,000 TPM) with zero wait!
 */
const createGroqModelPool = ({
  models = getModelChain(),
  temperature = 0.2,
  maxTokens = MAX_COMPLETION_TOKENS,
  modelFactory,
} = {}) => {
  const state = new Map();
  for (const m of models) {
    state.set(m, { cooldownUntil: 0, recentUsage: [] });
  }
  let currentIndex = 0;

  const recordUsage = (modelName, tokens) => {
    const entry = state.get(modelName);
    if (!entry) return;
    const now = Date.now();
    entry.recentUsage = entry.recentUsage.filter((u) => now - u.ts < 60000);
    entry.recentUsage.push({ ts: now, tokens });
  };

  const getRecentTokens = (modelName) => {
    const entry = state.get(modelName);
    if (!entry) return 0;
    const now = Date.now();
    entry.recentUsage = entry.recentUsage.filter((u) => now - u.ts < 60000);
    return entry.recentUsage.reduce((sum, u) => sum + u.tokens, 0);
  };

  const pickBestModel = (estimatedInputTokens) => {
    const now = Date.now();
    // 1. Prefer a non-cooling model whose rolling 60s usage has headroom
    for (let offset = 0; offset < models.length; offset++) {
      const idx = (currentIndex + offset) % models.length;
      const name = models[idx];
      const info = state.get(name);
      if (info.cooldownUntil <= now && getRecentTokens(name) + estimatedInputTokens < 7200) {
        currentIndex = idx;
        return { modelName: name, waitMs: 0 };
      }
    }
    // 2. Otherwise pick any non-cooling model with the lowest recent usage
    let bestReady = null;
    for (let idx = 0; idx < models.length; idx++) {
      const name = models[idx];
      const info = state.get(name);
      if (info.cooldownUntil <= now) {
        const used = getRecentTokens(name);
        if (!bestReady || used < bestReady.used) {
          bestReady = { idx, modelName: name, used };
        }
      }
    }
    if (bestReady) {
      currentIndex = bestReady.idx;
      return { modelName: bestReady.modelName, waitMs: 0 };
    }
    // 3. All models cooling down — wait for the earliest one
    let soonest = { idx: 0, modelName: models[0], until: Infinity };
    for (let idx = 0; idx < models.length; idx++) {
      const name = models[idx];
      const until = state.get(name).cooldownUntil;
      if (until < soonest.until) {
        soonest = { idx, modelName: name, until };
      }
    }
    currentIndex = soonest.idx;
    return { modelName: soonest.modelName, waitMs: Math.max(1000, soonest.until - now) };
  };

  const invoke = async ({ messages, tools = [], log }) => {
    const estTokens = messages.reduce((sum, m) => sum + estimateMessageTokens(m), 0);
    const maxAttempts = Math.max(models.length * 2, 4);

    let lastErr;
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      const { modelName, waitMs } = pickBestModel(estTokens);
      if (waitMs > 0) {
        const cappedWait = Math.min(waitMs, 35000);
        if (log) {
          await log(
            `All Groq model buckets busy — pausing ${Math.round(cappedWait / 1000)}s before retrying ${modelName}...`,
            "warning"
          );
        }
        await new Promise((r) => setTimeout(r, cappedWait));
      }

      const client = modelFactory
        ? modelFactory(modelName, tools)
        : (() => {
            const reasoningEffort = getReasoningEffortForModel(modelName);
            const base = new ChatGroq({
              model: modelName,
              temperature,
              maxTokens,
              ...(reasoningEffort ? { modelKwargs: { reasoning_effort: reasoningEffort } } : {}),
            });
            return tools.length > 0 ? base.bindTools(tools) : base;
          })();

      try {
        const response = await client.invoke(messages);
        const actualTokens = response?.usage_metadata?.total_tokens;
        const outTokens = estimateMessageTokens(response);
        recordUsage(modelName, actualTokens || estTokens + outTokens);
        return response;
      } catch (err) {
        lastErr = err;
        const msg = err?.message || "";
        const status = err?.status || err?.response?.status;
        const isRateLimit =
          status === 429 ||
          status === 413 ||
          msg.includes("429") ||
          msg.includes("rate_limit_exceeded") ||
          msg.includes("tokens per minute") ||
          msg.includes("Request too large");
        const isParseGlitch =
          status === 400 &&
          (msg.includes("output_parse_failed") ||
            msg.includes("tool_use_failed") ||
            msg.includes("Parsing failed") ||
            msg.includes("Failed to call a function"));
        const isTransient = status === 503 || status === 502 || msg.includes("overloaded");

        if ((isRateLimit || isParseGlitch || isTransient) && attempt < maxAttempts - 1) {
          const match = msg.match(/try again in ([\d.]+)s/i);
          const cooldownSec = isParseGlitch ? 5 : match ? Math.ceil(parseFloat(match[1])) + 2 : 20;
          state.get(modelName).cooldownUntil = Date.now() + Math.min(cooldownSec, 45) * 1000;
          // Rotate index to next model
          currentIndex = (currentIndex + 1) % models.length;
          const nextCandidate = models[currentIndex];
          if (log) {
            const reasonLabel = isParseGlitch ? "output parse glitch" : "rate limit";
            await log(
              nextCandidate !== modelName
                ? `Groq ${reasonLabel} on ${modelName} — switching immediately to fallback model ${nextCandidate}`
                : `Groq ${reasonLabel} on ${modelName} — retrying in ${cooldownSec}s...`,
              "warning"
            );
          }
          continue;
        }
        throw err;
      }
    }
    throw lastErr || new Error("All Groq models failed after retries.");
  };

  return { invoke, models };
};

/**
 * Resolve a file path safely relative to REPO_DIR.
 */
const resolveRepoPath = (inputPath) => {
  if (!inputPath || inputPath === "." || inputPath === "./") return REPO_DIR;
  if (inputPath.startsWith(REPO_DIR)) return inputPath;
  if (inputPath.startsWith("/")) return inputPath;
  return `${REPO_DIR}/${inputPath.replace(/^\.\//, "")}`;
};

/**
 * Create surgical, token-efficient codebase inspection tools (shared by solver & auditor).
 */
const createReadTools = (log) => {
  const listDirTool = new DynamicStructuredTool({
    name: "list_directory",
    description: "List files and folders in a directory (excluding node_modules and .git)",
    schema: z.object({
      path: z.string().default(REPO_DIR).describe("Directory path relative to repo root or absolute"),
    }),
    func: async ({ path }, config) => {
      const sandbox = config.configurable.sandbox;
      const target = resolveRepoPath(path);
      if (log) await log(`Tool: list_directory("${target.replace(`${REPO_DIR}/`, "") || "."}")`, "info");
      const result = await runSandboxCommand(
        sandbox,
        `find "${target}" -maxdepth 2 -not -path '*/node_modules*' -not -path '*/.git*' -not -path '*/dist*' -not -path '*/.next*' | sed 's|^${REPO_DIR}/||' | head -n 50`
      );
      const out = (result.stdout || result.stderr || "(empty directory)").trim();
      return out.slice(0, 1200);
    },
  });

  const searchCodeTool = new DynamicStructuredTool({
    name: "search_code",
    description:
      "Search for a keyword, function name, error message, or regex across the codebase. Always use this BEFORE read_file to locate exact files and line numbers with minimal tokens.",
    schema: z.object({
      pattern: z.string().describe("Text or regex pattern to search for"),
      path: z.string().optional().describe("Optional subdirectory or file to narrow search"),
    }),
    func: async ({ pattern, path }, config) => {
      const sandbox = config.configurable.sandbox;
      const target = resolveRepoPath(path || REPO_DIR);
      if (log) await log(`Tool: search_code("${pattern}"${path ? `, "${path}"` : ""})`, "info");
      const safePattern = pattern.replace(/'/g, "'\\''");
      const cmd = `grep -rn -I --exclude-dir=node_modules --exclude-dir=.git --exclude-dir=dist --exclude-dir=build --exclude-dir=.next --exclude='*.lock' --exclude='package-lock.json' --exclude='pnpm-lock.yaml' -E '${safePattern}' "${target}" 2>/dev/null | sed 's|^${REPO_DIR}/||' | head -n 20`;
      const result = await runSandboxCommand(sandbox, cmd);
      const out = (result.stdout || "").trim();
      if (!out) return `No matches found for "${pattern}" in ${path || "."}`;
      return out.slice(0, 1500);
    },
  });

  const readFileTool = new DynamicStructuredTool({
    name: "read_file",
    description:
      "Read a numbered line range of a file (max 100 lines per call). Prefer reading only the relevant line range found by search_code instead of dumping whole files.",
    schema: z.object({
      path: z.string().describe("File path relative to repo root or absolute"),
      startLine: z.number().int().min(1).default(1).describe("1-indexed start line"),
      endLine: z.number().int().min(1).default(100).describe("1-indexed end line (max 100 lines per call)"),
    }),
    func: async ({ path, startLine = 1, endLine = 100 }, config) => {
      const sandbox = config.configurable.sandbox;
      const target = resolveRepoPath(path);
      const start = Math.max(1, startLine);
      const end = Math.min(start + 99, Math.max(start, endLine));
      const rel = target.replace(`${REPO_DIR}/`, "");
      if (log) await log(`Tool: read_file("${rel}", lines ${start}-${end})`, "info");
      const countRes = await runSandboxCommand(sandbox, `wc -l < "${target}" 2>/dev/null || echo 0`);
      const totalLines = parseInt((countRes.stdout || "0").trim(), 10) || 0;
      const result = await runSandboxCommand(sandbox, `nl -ba "${target}" | sed -n '${start},${end}p'`);
      const out = (result.stdout || result.stderr || "(empty file)").trim();
      const header = `File: ${rel} (lines ${start}-${Math.min(end, totalLines || end)} of ${totalLines || "?"})`;
      return `${header}\n${out}`.slice(0, 2600);
    },
  });

  const runCommandTool = new DynamicStructuredTool({
    name: "run_command",
    description: `Run a focused shell command inside ${REPO_DIR} (e.g., targeted single-file test, linter, git diff)`,
    schema: z.object({ command: z.string() }),
    func: async ({ command }, config) => {
      const sandbox = config.configurable.sandbox;
      if (log) await log(`Tool: run_command("${command.slice(0, 80)}")`, "info");
      const result = await runSandboxCommand(sandbox, `cd ${REPO_DIR} && ${command}`);
      const output = `${result.stdout || ""}\n${result.stderr || ""}`.trim();
      // Keep the tail of command output since errors/test summaries appear at the end
      if (output.length > 1800) {
        return `...[truncated ${output.length - 1800} chars]...\n${output.slice(-1800)}`;
      }
      return output || `Command exited with code ${result.exitCode}`;
    },
  });

  return [searchCodeTool, listDirTool, readFileTool, runCommandTool];
};

// Define the State for our AI Agent
const agentState = {
  messages: {
    value: (x, y) => x.concat(y),
    default: () => [],
  },
  testLogs: {
    value: (x, y) => y,
    default: () => "",
  },
  isFixed: {
    value: (x, y) => y,
    default: () => false,
  },
  attempts: {
    value: (x, y) => (y !== undefined ? y : x),
    default: () => 0,
  },
  toolSteps: {
    value: (x, y) => (y !== undefined ? y : x),
    default: () => 0,
  },
  sandbox: {
    value: (x) => x,
  },
};

const buildAgentGraph = ({ testCommand, startWithDeveloper, issueContext, onLog, onAttempt, verifyFn }) => {
  const isOssIssueMode = Boolean(issueContext);
  const modelPool = createGroqModelPool({ temperature: 0.2, maxTokens: MAX_COMPLETION_TOKENS });

  const log = async (msg, level = "info") => {
    console.log(`[AIAgent] ${msg}`);
    if (onLog) await onLog(msg, level);
  };

  // 1. Define Surgical Tools
  const readTools = createReadTools(log);

  const editFileTool = new DynamicStructuredTool({
    name: "edit_file",
    description:
      "Make a targeted search-and-replace edit to an existing file (PREFERRED over write_file — saves tokens and preserves untouched lines). oldText must match the existing file exactly.",
    schema: z.object({
      path: z.string().describe("File path relative to repo root or absolute"),
      oldText: z.string().describe("Exact snippet currently in the file to replace"),
      newText: z.string().describe("Replacement code snippet"),
      reason: z.string().optional().describe("Short explanation of why this edit was made"),
    }),
    func: async ({ path, oldText, newText, reason }, config) => {
      const sandbox = config.configurable.sandbox;
      const target = resolveRepoPath(path);
      const readRes = await runSandboxCommand(sandbox, `cat "${target}"`);
      if (readRes.exitCode !== 0) {
        return `Error: Could not read ${target}: ${readRes.stderr || "file not found"}`;
      }
      const existing = readRes.stdout || "";
      const occurrences = existing.split(oldText).length - 1;
      if (occurrences === 0) {
        return `Error: oldText was not found in ${target}. Call read_file around the target lines and copy oldText verbatim.`;
      }
      if (occurrences > 1) {
        return `Error: oldText matched ${occurrences} places in ${target}. Include 2-3 surrounding lines so the match is unique.`;
      }
      const updated = existing.replace(oldText, () => newText);
      await sandbox.files.write(target, updated);
      const relPath = target.replace(`${REPO_DIR}/`, "");
      if (config.configurable.modifiedFiles) {
        config.configurable.modifiedFiles.set(relPath, reason || "AI code fix");
      }
      if (config.configurable.allModifiedFiles) {
        config.configurable.allModifiedFiles.set(relPath, reason || "AI code fix");
      }
      await log(`Patched file: ${relPath}${reason ? ` (${reason})` : ""}`, "info");
      return `Successfully patched ${relPath}`;
    },
  });

  const writeFileTool = new DynamicStructuredTool({
    name: "write_file",
    description:
      "Create a brand-new file or overwrite a very small file (<80 lines). For editing existing files, ALWAYS prefer edit_file.",
    schema: z.object({
      path: z.string(),
      content: z.string(),
      reason: z.string().optional().describe("Short explanation of why this file was created/updated"),
    }),
    func: async ({ path, content, reason }, config) => {
      const sandbox = config.configurable.sandbox;
      const target = resolveRepoPath(path);
      await sandbox.files.write(target, content);
      const relPath = target.replace(`${REPO_DIR}/`, "");
      if (config.configurable.modifiedFiles) {
        config.configurable.modifiedFiles.set(relPath, reason || "AI code fix");
      }
      if (config.configurable.allModifiedFiles) {
        config.configurable.allModifiedFiles.set(relPath, reason || "AI code fix");
      }
      await log(`Wrote file: ${relPath}${reason ? ` (${reason})` : ""}`, "info");
      return `Successfully wrote to ${relPath}`;
    },
  });

  const tools = [...readTools, editFileTool, writeFileTool];
  const toolNode = new ToolNode(tools);

  // 2. Define Developer Node (The AI)
  const developerNode = async (state, config) => {
    const stepInAttempt = state.toolSteps + 1;
    const editedSoFar = config?.configurable?.allModifiedFiles?.size || 0;

    if (stepInAttempt === 1) {
      await log(
        isOssIssueMode
          ? `Open-Source AI agent working on issue (Attempt ${state.attempts + 1}/${MAX_ATTEMPTS})...`
          : `Developer agent analyzing failures (Attempt ${state.attempts + 1}/${MAX_ATTEMPTS})...`,
        "info"
      );
    }

    const budgetNote =
      stepInAttempt >= MAX_TOOL_STEPS_PER_ATTEMPT
        ? "\nIMPORTANT: You have reached the tool step limit for this attempt. Stop calling tools and write your summary now."
        : stepInAttempt >= MAX_TOOL_STEPS_PER_ATTEMPT - 3 && editedSoFar === 0
          ? `\nIMPORTANT: You have used ${stepInAttempt - 1}/${MAX_TOOL_STEPS_PER_ATTEMPT} tool steps and have NOT edited any files yet. Apply your fix right now with edit_file or write_file instead of continuing to browse.`
          : "";

    const systemPrompt = isOssIssueMode
      ? new SystemMessage(
          `You are a senior Open-Source Software Engineer inside ${REPO_DIR}.
Solve issue ${issueContext.issueNumber ? `#${issueContext.issueNumber}` : ""} on ${issueContext.upstreamFullName || "this repository"}:
Title: ${issueContext.issueTitle || "User-supplied issue"}

Workflow rules (follow strictly — max ${MAX_TOOL_STEPS_PER_ATTEMPT} tool calls per attempt):
1. Use search_code FIRST to find relevant files and line numbers. Do NOT repeatedly search or re-read files you already saw.
2. Use read_file with startLine/endLine (max 100 lines) only on the exact target lines.
3. Apply your fix quickly using edit_file (exact search-and-replace) once you understand the cause.
4. When done, stop calling tools and respond with:
   **What the Issue Was:** ...
   **Root Cause:** ...
   **How It Was Solved:** ...${budgetNote}`
        )
      : new SystemMessage(
          `You are an expert DevOps AI fixing failing checks in ${REPO_DIR}.
Workflow rules (max ${MAX_TOOL_STEPS_PER_ATTEMPT} tool calls per attempt):
1. Use search_code and targeted line-range read_file to inspect only the failing code.
2. Use edit_file for surgical fixes instead of rewriting whole files.
3. When fixed, stop calling tools so verification runs.${budgetNote}`
        );

    const activeTools = stepInAttempt >= MAX_TOOL_STEPS_PER_ATTEMPT ? [] : tools;
    const compacted = compactMessages(systemPrompt, state.messages, MAX_INPUT_TOKEN_BUDGET);
    const response = await modelPool.invoke({ messages: compacted, tools: activeTools, log });

    return {
      messages: [response],
      toolSteps: stepInAttempt,
    };
  };

  // 3. Define Tester Node
  const testerNode = async (state, config) => {
    const attemptNumber = state.attempts + 1;
    const sandbox = state.sandbox;
    const modifiedList = config?.configurable?.allModifiedFiles
      ? Array.from(config.configurable.allModifiedFiles.keys())
      : [];

    const startTime = Date.now();
    let execution;
    let effectiveCmd = testCommand;

    if (verifyFn) {
      const verifyResult = await verifyFn(sandbox, modifiedList, log);
      execution = verifyResult.execution;
      effectiveCmd = verifyResult.command || testCommand;
    } else {
      await log(`Running verification suite (${testCommand}) — Attempt ${attemptNumber}...`, "info");
      execution = await runSandboxCommand(sandbox, `cd ${REPO_DIR} && ${testCommand}`);
    }

    const durationMs = Date.now() - startTime;
    const logs = `${execution.stdout || ""}\n${execution.stderr || ""}`.trim();
    const testsPassed = execution.exitCode === 0;
    const totalModifiedCount = modifiedList.length;
    const passed = isOssIssueMode ? testsPassed && totalModifiedCount > 0 : testsPassed;
    const counts = parseTestCounts(logs, testsPassed);

    if (isOssIssueMode && testsPassed && totalModifiedCount === 0) {
      await log(
        `Verification attempt #${attemptNumber}: Checks pass, but no files were modified yet — prompting agent to implement the issue fix.`,
        "warning"
      );
    } else {
      await log(
        `Verification #${attemptNumber} (${effectiveCmd}) ${passed ? "PASSED" : "FAILED"} (${counts.passedTests}/${counts.totalTests} passed, ${durationMs}ms)`,
        passed ? "success" : "warning"
      );
    }

    if (onAttempt) {
      const modified = config?.configurable?.modifiedFiles
        ? Array.from(config.configurable.modifiedFiles.entries()).map(([filePath, description]) => ({
            filePath,
            description,
          }))
        : [];
      await onAttempt({
        attemptNumber,
        passed,
        durationMs,
        logs,
        counts,
        modifiedFiles: modified,
      });
      if (config?.configurable?.modifiedFiles) {
        config.configurable.modifiedFiles.clear();
      }
    }

    const feedbackMsg =
      isOssIssueMode && testsPassed && totalModifiedCount === 0
        ? "No files have been modified yet. Use search_code, read_file, and edit_file to implement the fix for the issue before stopping."
        : `Verification failed (Attempt ${attemptNumber}, cmd: ${effectiveCmd}). Tail of logs:\n${logs.slice(-1400)}`;

    return {
      testLogs: logs,
      isFixed: passed,
      attempts: attemptNumber,
      toolSteps: 0,
      messages: !passed ? [new HumanMessage(feedbackMsg)] : [],
    };
  };

  // 4. Define Routing Logic
  const shouldContinue = (state) => {
    const lastMessage = state.messages[state.messages.length - 1];
    if (
      lastMessage &&
      lastMessage.tool_calls &&
      lastMessage.tool_calls.length > 0 &&
      state.toolSteps < MAX_TOOL_STEPS_PER_ATTEMPT
    ) {
      return "tools";
    }
    return "tester";
  };

  const testRouter = (state) => {
    if (state.isFixed) return END;
    if (state.attempts >= MAX_ATTEMPTS) return END;
    return "developer";
  };

  // 5. Build Graph
  const workflow = new StateGraph({ channels: agentState })
    .addNode("developer", developerNode)
    .addNode("tools", toolNode)
    .addNode("tester", testerNode)
    .addEdge("tools", "developer")
    .addConditionalEdges("developer", shouldContinue)
    .addConditionalEdges("tester", testRouter)
    .addEdge(START, startWithDeveloper ? "developer" : "tester");

  return workflow.compile();
};

/**
 * Run the LangGraph AI agent inside an existing E2B sandbox.
 * Supports both CI test-fix mode and Open-Source issue solving mode.
 */
const runAgent = async (sandbox, options = {}) => {
  const { testCommand = "npm test", initialLogs = "", issueContext = null, onLog, onAttempt, verifyFn } = options;
  const startWithDeveloper = Boolean(initialLogs || issueContext);
  const modifiedFiles = new Map();
  const allModifiedFiles = new Map();

  const wrappedOnAttempt = async (attemptData) => {
    for (const f of attemptData.modifiedFiles) {
      allModifiedFiles.set(f.filePath, f.description);
    }
    if (onAttempt) await onAttempt(attemptData);
  };

  const app = buildAgentGraph({
    testCommand,
    startWithDeveloper,
    issueContext,
    onLog,
    onAttempt: wrappedOnAttempt,
    verifyFn,
  });

  const initialHumanMessage = issueContext
    ? new HumanMessage(
        `Solve issue ${issueContext.issueNumber ? `#${issueContext.issueNumber}` : ""}: "${issueContext.issueTitle || "Issue"}".\n\nDescription:\n${(issueContext.issueBody || "").slice(0, 2200)}\n\nBaseline status:\n${initialLogs.slice(-900)}`
      )
    : new HumanMessage(`Initial tests failed. Tail of logs:\n${initialLogs.slice(-1600)}`);

  const initialState = {
    sandbox,
    testLogs: initialLogs,
    messages: startWithDeveloper ? [initialHumanMessage] : [],
  };

  const finalState = await app.invoke(initialState, {
    recursionLimit: 80,
    configurable: { sandbox, modifiedFiles, allModifiedFiles },
  });

  const modifiedList = Array.from(allModifiedFiles.entries()).map(([filePath, description]) => ({
    filePath,
    description,
  }));

  // Extract the agent's final explanation for PR & issue comment
  let issueSummary = "";
  const msgs = finalState.messages || [];
  for (let i = msgs.length - 1; i >= 0; i--) {
    const m = msgs[i];
    if (getMessageType(m) === "ai" && (!m.tool_calls || m.tool_calls.length === 0)) {
      const text = extractTextContent(m.content).trim();
      if (text) {
        issueSummary = text;
        break;
      }
    }
  }

  if (!issueSummary && issueContext) {
    const changes = modifiedList.map((f) => `- \`${f.filePath}\`: ${f.description}`).join("\n");
    issueSummary = `**What the Issue Was:** ${issueContext.issueTitle || "Reported repository issue"}\n\n**How It Was Solved:**\n${changes || "Applied fix and verified all checks pass."}`;
  }

  return {
    ...finalState,
    modifiedFiles: modifiedList,
    issueSummary,
  };
};

/**
 * Run a read-only LangGraph audit agent to discover real, actionable issues
 * in a repository that can be raised on GitHub.
 */
const runIssueFinderAgent = async (sandbox, options = {}) => {
  const { repoFullName = "", upstreamFullName = "", auditFocus = "", initialLogs = "", onLog } = options;
  const modelPool = createGroqModelPool({ temperature: 0.15, maxTokens: MAX_COMPLETION_TOKENS });

  const log = async (msg, level = "info") => {
    console.log(`[IssueFinder] ${msg}`);
    if (onLog) await onLog(msg, level);
  };

  const tools = createReadTools(log);
  const toolNode = new ToolNode(tools);

  const finderState = {
    messages: {
      value: (x, y) => x.concat(y),
      default: () => [],
    },
    steps: {
      value: (x, y) => (y !== undefined ? y : x),
      default: () => 0,
    },
  };

  const auditorNode = async (state) => {
    const step = state.steps + 1;
    await log(`Codebase auditor inspecting repository (step ${step})...`, "info");

    const systemPrompt = new SystemMessage(
      `You are a senior open-source security & reliability auditor inspecting ${upstreamFullName || repoFullName} in ${REPO_DIR}.
Discover 1 to 3 REAL, verifiable issues worth raising on GitHub (bugs, crashes, edge cases, security flaws, or broken error handling).
Focus: ${auditFocus || "General bugs, edge cases, reliability, and security"}

Rules:
- Use list_directory and search_code first, then read_file with startLine/endLine on specific suspicious code. Never guess file paths.
- After 3-6 focused tool calls, STOP calling tools and output ONLY a valid JSON array:
[
  {
    "title": "Concise GitHub issue title",
    "severity": "high" | "medium" | "low",
    "category": "bug" | "security" | "edge-case" | "performance" | "reliability",
    "files": ["relative/path/to/file.js"],
    "summary": "Clear explanation of the bug and why it happens",
    "reproduction": "Concrete steps or code path triggering it",
    "suggestedFix": "Recommended fix",
    "body": "GitHub Markdown issue body with Summary, Affected Code, Reproduction, and Suggested Fix",
    "labels": ["bug"]
  }
]`
    );

    const activeTools = step >= 8 ? [] : tools;
    const compacted = compactMessages(systemPrompt, state.messages, MAX_INPUT_TOKEN_BUDGET);
    const response = await modelPool.invoke({ messages: compacted, tools: activeTools, log });

    return {
      messages: [response],
      steps: step,
    };
  };

  const shouldContinue = (state) => {
    const lastMessage = state.messages[state.messages.length - 1];
    if (lastMessage && lastMessage.tool_calls && lastMessage.tool_calls.length > 0 && state.steps < 10) {
      return "tools";
    }
    return END;
  };

  const workflow = new StateGraph({ channels: finderState })
    .addNode("auditor", auditorNode)
    .addNode("tools", toolNode)
    .addEdge("tools", "auditor")
    .addConditionalEdges("auditor", shouldContinue)
    .addEdge(START, "auditor")
    .compile();

  const finalState = await workflow.invoke(
    {
      messages: [
        new HumanMessage(
          `Audit ${upstreamFullName || repoFullName} in ${REPO_DIR} and find concrete, verified issues to report. Focus: ${auditFocus || "All bugs, edge cases, and security"}.\n\nBaseline output:\n${initialLogs.slice(-900)}`
        ),
      ],
    },
    {
      recursionLimit: 35,
      configurable: { sandbox },
    }
  );

  const msgs = finalState.messages || [];
  let rawFinal = "";
  for (let i = msgs.length - 1; i >= 0; i--) {
    const text = extractTextContent(msgs[i]?.content).trim();
    if (text) {
      rawFinal = text;
      break;
    }
  }

  const discoveredIssues = parseDiscoveredIssues(rawFinal);
  await log(
    discoveredIssues.length > 0
      ? `Audit complete — discovered ${discoveredIssues.length} actionable issue(s).`
      : "Audit complete — no high-confidence issues could be parsed from agent output.",
    discoveredIssues.length > 0 ? "success" : "warning"
  );

  return {
    discoveredIssues,
    rawReport: rawFinal,
  };
};

module.exports = {
  runAgent,
  runIssueFinderAgent,
  parseTestCounts,
  parseDiscoveredIssues,
  compactMessages,
  createGroqModelPool,
  getModelChain,
  estimateTokens,
  runSandboxCommand,
  REPO_DIR,
  DEFAULT_GROQ_MODELS,
};
