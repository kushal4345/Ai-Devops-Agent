const { StateGraph, END, START } = require("@langchain/langgraph");
const { ChatGroq } = require("@langchain/groq");
const { DynamicStructuredTool } = require("@langchain/core/tools");
const { ToolNode } = require("@langchain/langgraph/prebuilt");
const { z } = require("zod");
const axios = require("axios");
const { HumanMessage, SystemMessage, ToolMessage, AIMessage } = require("@langchain/core/messages");
const {
  shellQuote,
  UNTRUSTED_DATA_SECURITY_RULE,
  wrapUntrustedData,
} = require("../utils/shellSafety");

const MAX_ATTEMPTS = 5;
const REPO_DIR = "/home/user/repo";

// Verified live tool-calling Gemini models ordered by coding capability & speed.
// Docs list gemini-helium (not gemini-4-helium). All flash-lite models are strictly LAST.
const DEFAULT_GEMINI_MODELS = [
  "gemini-helium",
  "gemini-4-neon",
  "gemini-4-carbon",
  "gemini-4-hydrogen",
  "gemini-3.1-pro-preview-customtools",
  "gemini-3.1-pro-preview",
  "gemini-3-flash-preview",
  "gemini-3.8-flash",
  "gemini-3.7-flash",
  "gemini-3.6-flash",
  "gemini-3.5-flash",
  "gemini-2.5-pro",
  "gemini-2.5-flash",
  "gemini-3.5-flash-lite",
  "gemini-3.1-flash-lite",
];

// Verified active Groq tool-calling models (fallback ONLY when context fits without shrinking)
const DEFAULT_GROQ_MODELS = [
  "openai/gpt-oss-120b",
  "qwen/qwen3.8-27b",
  "openai/gpt-oss-20b",
];

// Provider-specific token budgets: generous 28k input + 32768 output for Gemini, 3.4k for Groq 8k TPM
const GEMINI_INPUT_TOKEN_BUDGET = 28000;
const GEMINI_COMPLETION_TOKENS = 32768;
const MAX_INPUT_TOKEN_BUDGET = 3400;
const MAX_COMPLETION_TOKENS = 1536;
const MAX_TOOL_STEPS_PER_ATTEMPT = 16;

// Cache of live Gemini model IDs per API key prefix so startup/first-run validates once
const _liveGeminiModelsCache = new Map();

/**
 * Fetch live Gemini model IDs from /v1beta/models and drop any configured model IDs
 * that do not exist in the live API catalog. Fails open (keeps list) if API is unreachable.
 */
const validateGeminiModelsLive = async ({
  models = getGeminiModelChain(),
  apiKey = (process.env.GEMINI_API_KEY || "").trim(),
  httpClient = axios,
  forceRefresh = false,
  log = null,
} = {}) => {
  if (!apiKey || !Array.isArray(models) || models.length === 0) return models;
  const cacheKey = apiKey.slice(0, 12);
  let liveSet = !forceRefresh ? _liveGeminiModelsCache.get(cacheKey) : null;

  if (!liveSet) {
    try {
      const url = `https://generativelanguage.googleapis.com/v1beta/models?key=${encodeURIComponent(apiKey)}&pageSize=200`;
      const res = await httpClient.get(url, { timeout: 10000 });
      const items = res?.data?.models;
      if (Array.isArray(items) && items.length > 0) {
        liveSet = new Set(
          items
            .map((m) => String(m?.name || "").replace(/^models\//, "").trim())
            .filter(Boolean)
        );
        _liveGeminiModelsCache.set(cacheKey, liveSet);
      }
    } catch {
      return models;
    }
  }

  if (!liveSet || liveSet.size === 0) return models;
  const valid = models.filter((m) => liveSet.has(m));
  const dropped = models.filter((m) => !liveSet.has(m));
  if (dropped.length > 0 && log) {
    await log(`Dropped unavailable Gemini model(s) not in live catalog: ${dropped.join(", ")}`, "warning");
  }
  return valid.length > 0 ? valid : models;
};

const getReasoningEffortForModel = (modelName) => {
  if (modelName.startsWith("openai/gpt-oss")) return "low";
  if (modelName.startsWith("qwen/qwen3")) return "none";
  return null;
};

const getGeminiModelChain = () => {
  const primary = (process.env.GEMINI_MODEL || "").trim();
  const extra = (process.env.GEMINI_FALLBACK_MODELS || "")
    .split(",")
    .map((m) => m.trim())
    .filter(Boolean);
  const ordered = [primary, ...extra, ...DEFAULT_GEMINI_MODELS].filter(Boolean);
  return Array.from(new Set(ordered));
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

const hasGeminiKey = () => Boolean((process.env.GEMINI_API_KEY || "").trim());
const hasGroqKey = () => Boolean((process.env.GROQ_API_KEY || "").trim());

const getUnifiedModelSpecs = () => {
  const specs = [];
  if (hasGeminiKey()) {
    for (const model of getGeminiModelChain()) {
      specs.push({
        id: `gemini/${model}`,
        provider: "gemini",
        model,
        maxInputTokens: GEMINI_INPUT_TOKEN_BUDGET,
        maxOutputTokens: GEMINI_COMPLETION_TOKENS,
        tpmSoftCap: 200000,
      });
    }
  }
  if (hasGroqKey() || specs.length === 0) {
    for (const model of getModelChain()) {
      specs.push({
        id: `groq/${model}`,
        provider: "groq",
        model,
        maxInputTokens: MAX_INPUT_TOKEN_BUDGET,
        maxOutputTokens: MAX_COMPLETION_TOKENS,
        tpmSoftCap: 7200,
      });
    }
  }
  return specs;
};

/**
 * Sanitize a JSON Schema generated by Zod v4 so it conforms cleanly to
 * Gemini REST API's OpenAPI-subset Schema object.
 */
const sanitizeGeminiSchema = (schema) => {
  if (!schema || typeof schema !== "object") return { type: "object", properties: {} };
  const out = {};
  if (schema.type) out.type = Array.isArray(schema.type) ? schema.type[0] : schema.type;
  if (schema.description) out.description = String(schema.description);
  if (Array.isArray(schema.enum)) out.enum = schema.enum;
  if (schema.properties && typeof schema.properties === "object") {
    out.properties = {};
    for (const [k, v] of Object.entries(schema.properties)) {
      out.properties[k] = sanitizeGeminiSchema(v);
    }
  }
  if (Array.isArray(schema.required) && schema.required.length > 0) {
    out.required = schema.required;
  }
  if (schema.items) {
    out.items = sanitizeGeminiSchema(schema.items);
  }
  return out;
};

/**
 * Convert LangChain DynamicStructuredTool[] into Gemini REST functionDeclarations.
 */
const toGeminiTools = (tools = []) => {
  if (!tools || tools.length === 0) return undefined;
  const declarations = tools.map((tool) => {
    let parameters = { type: "object", properties: {} };
    try {
      if (tool.schema) {
        const raw = typeof z.toJSONSchema === "function" ? z.toJSONSchema(tool.schema) : tool.schema;
        parameters = sanitizeGeminiSchema(raw);
      }
    } catch {
      parameters = { type: "object", properties: {} };
    }
    return {
      name: tool.name,
      description: tool.description || tool.name,
      parameters,
    };
  });
  return [{ functionDeclarations: declarations }];
};

/**
 * Convert LangChain messages to Gemini REST { systemInstruction, contents }.
 * Preserves thought_signature on Gemini tool calls and injects Google's
 * documented validator-skip token for historical turns from other providers.
 */
const toGeminiPayloadMessages = (messages) => {
  const systemParts = [];
  const contents = [];

  const pushTurn = (role, parts) => {
    if (!parts || parts.length === 0) return;
    const prev = contents[contents.length - 1];
    if (prev && prev.role === role) {
      prev.parts.push(...parts);
    } else {
      contents.push({ role, parts: [...parts] });
    }
  };

  for (const msg of messages) {
    const type = getMessageType(msg);
    if (type === "system") {
      const text = extractTextContent(msg.content).trim();
      if (text) systemParts.push({ text });
    } else if (type === "human") {
      const text = extractTextContent(msg.content);
      pushTurn("user", [{ text: text || "Continue." }]);
    } else if (type === "ai") {
      const parts = [];
      const text = extractTextContent(msg.content).trim();
      if (text) parts.push({ text });

      const sigMap = msg?.additional_kwargs?.gemini_thought_signatures || {};
      if (Array.isArray(msg.tool_calls) && msg.tool_calls.length > 0) {
        for (const tc of msg.tool_calls) {
          const sig = (tc.id && sigMap[tc.id]) || "skip_thought_signature_validator";
          parts.push({
            functionCall: {
              name: tc.name,
              args: tc.args && typeof tc.args === "object" ? tc.args : {},
              ...(tc.id ? { id: tc.id } : {}),
            },
            thoughtSignature: sig,
          });
        }
      }
      if (parts.length > 0) pushTurn("model", parts);
    } else if (type === "tool") {
      const text = extractTextContent(msg.content);
      pushTurn("user", [
        {
          functionResponse: {
            name: msg.name || "tool",
            response: { result: text },
            ...(msg.tool_call_id ? { id: msg.tool_call_id } : {}),
          },
        },
      ]);
    }
  }

  return {
    systemInstruction: systemParts.length > 0 ? { parts: systemParts } : undefined,
    contents,
  };
};

/**
 * Native Gemini REST client returning standard LangChain AIMessage objects.
 * Zero extra npm dependencies; preserves thoughtSignature across multi-turn tool calls.
 */
const createGeminiClient = ({
  model,
  apiKey = (process.env.GEMINI_API_KEY || "").trim(),
  temperature = 0.2,
  maxOutputTokens = GEMINI_COMPLETION_TOKENS,
  thinkingLevel = null,
  tools = [],
}) => {
  const supportsThinkingLevel = !/^gemini-2\./i.test(model);
  const resolvedThinking =
    thinkingLevel ||
    (model.includes("-pro") ||
    model.includes("helium") ||
    model.includes("neon") ||
    model.includes("carbon")
      ? "HIGH"
      : "MEDIUM");
  return {
    invoke: async (messages) => {
      const { systemInstruction, contents } = toGeminiPayloadMessages(messages);
      const generationConfig = {
        temperature,
        maxOutputTokens,
        ...(supportsThinkingLevel ? { thinkingConfig: { thinkingLevel: resolvedThinking } } : {}),
      };
      const body = {
        ...(systemInstruction ? { systemInstruction } : {}),
        contents,
        ...(tools.length > 0 ? { tools: toGeminiTools(tools) } : {}),
        generationConfig,
      };

      const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(apiKey)}`;
      const reqTimeoutMs =
        model.includes("-pro") || model.includes("gemini-4") || model.includes("helium") ? 90000 : 45000;
      let res;
      try {
        res = await axios.post(url, body, { timeout: reqTimeoutMs });
      } catch (e) {
        const status = e.response?.status;
        const dataStr = e.response?.data ? JSON.stringify(e.response.data) : e.message;
        const err = new Error(`Gemini ${status || "network"} error: ${dataStr.slice(0, 600)}`);
        err.status = status;
        err.response = e.response;
        throw err;
      }

      const candidate = res.data?.candidates?.[0];
      const finishReason = candidate?.finishReason || null;
      const parts = candidate?.content?.parts || [];
      const textChunks = [];
      const toolCalls = [];
      const thoughtSignatures = {};

      let callIdx = 0;
      for (const part of parts) {
        if (typeof part.text === "string" && part.text.length > 0 && !part.thought) {
          textChunks.push(part.text);
        }
        if (part.functionCall) {
          const id = part.functionCall.id || `gemini_call_${Date.now()}_${callIdx++}`;
          toolCalls.push({
            id,
            name: part.functionCall.name,
            args: part.functionCall.args && typeof part.functionCall.args === "object" ? part.functionCall.args : {},
            type: "tool_call",
          });
          if (part.thoughtSignature) {
            thoughtSignatures[id] = part.thoughtSignature;
          }
        }
      }

      const usage = res.data?.usageMetadata || {};
      return new AIMessage({
        content: textChunks.join("\n"),
        tool_calls: toolCalls,
        additional_kwargs: {
          gemini_thought_signatures: thoughtSignatures,
          ...(finishReason ? { finishReason } : {}),
        },
        response_metadata: {
          ...(finishReason ? { finishReason } : {}),
        },
        usage_metadata: {
          input_tokens: usage.promptTokenCount || 0,
          output_tokens: (usage.candidatesTokenCount || 0) + (usage.thoughtsTokenCount || 0),
          total_tokens: usage.totalTokenCount || 0,
        },
      });
    },
  };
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
    const errText = `${err?.stderr || ""} ${err?.message || ""}`;
    if (/not running anymore|sandbox.*not found/i.test(errText)) {
      throw new Error(`E2B Sandbox stopped unexpectedly: ${err.message || errText.trim()}`);
    }
    return {
      exitCode: err.exitCode ?? 1,
      stdout: err.stdout || "",
      stderr: err.stderr || err.message || "",
      error: err,
    };
  }
};

/**
 * Parse REAL test counts from common test runner outputs (Jest, Vitest, Pytest, Go, Mocha, Django/unittest).
 * NEVER fabricates fake "1/1 passed" counts when only a syntax check or git diff ran —
 * returns totalTests: 0 with parsedFromRunner: false so callers and UI stay 100% honest.
 */
const parseTestCounts = (logs = "", _passed = false) => {
  const text = String(logs || "");
  let totalTests = 0;
  let passedTests = 0;
  let failedTests = 0;
  let skippedTests = 0;

  // 1. Jest / Vitest summary: "Tests: 1 failed, 4 passed, 5 total"
  const jestMatch = text.match(/Tests:\s+(?:(\d+)\s+failed,\s*)?(?:(\d+)\s+skipped,\s*)?(?:(\d+)\s+passed,\s*)?(\d+)\s+total/i);
  if (jestMatch) {
    failedTests = parseInt(jestMatch[1] || "0", 10);
    skippedTests = parseInt(jestMatch[2] || "0", 10);
    passedTests = parseInt(jestMatch[3] || "0", 10);
    totalTests = parseInt(jestMatch[4] || "0", 10);
    return { totalTests, passedTests, failedTests, skippedTests, parsedFromRunner: true };
  }

  // 2. Pytest summary: "2 failed, 3 passed, 1 skipped in 0.12s"
  const pytestLine = text.match(/={2,}\s*[^\n]*\b\d+\s+(?:passed|failed)[^\n]*={2,}/i)?.[0] || text;
  const pytestFailed = pytestLine.match(/(\d+)\s+failed/i);
  const pytestPassed = pytestLine.match(/(\d+)\s+passed/i);
  const pytestSkipped = pytestLine.match(/(\d+)\s+skipped/i);
  if (pytestFailed || pytestPassed) {
    failedTests = pytestFailed ? parseInt(pytestFailed[1], 10) : 0;
    passedTests = pytestPassed ? parseInt(pytestPassed[1], 10) : 0;
    skippedTests = pytestSkipped ? parseInt(pytestSkipped[1], 10) : 0;
    totalTests = failedTests + passedTests + skippedTests;
    return { totalTests, passedTests, failedTests, skippedTests, parsedFromRunner: true };
  }

  // 3. Python unittest / Django: "Ran 12 tests in 0.431s" + OK / FAILED (failures=2, errors=1)
  const unittestRan = text.match(/Ran\s+(\d+)\s+tests?\s+in\s+[\d.]+s/i);
  if (unittestRan) {
    totalTests = parseInt(unittestRan[1], 10);
    const failMatch = text.match(/failures=(\d+)/i);
    const errMatch = text.match(/errors=(\d+)/i);
    const skipMatch = text.match(/skipped=(\d+)/i);
    failedTests = (failMatch ? parseInt(failMatch[1], 10) : 0) + (errMatch ? parseInt(errMatch[1], 10) : 0);
    skippedTests = skipMatch ? parseInt(skipMatch[1], 10) : 0;
    passedTests = Math.max(0, totalTests - failedTests - skippedTests);
    return { totalTests, passedTests, failedTests, skippedTests, parsedFromRunner: true };
  }

  // 4. Mocha: "5 passing (120ms)" / "2 failing" / "1 pending"
  const mochaPass = text.match(/(\d+)\s+passing\b/i);
  const mochaFail = text.match(/(\d+)\s+failing\b/i);
  const mochaPend = text.match(/(\d+)\s+pending\b/i);
  if (mochaPass || mochaFail) {
    passedTests = mochaPass ? parseInt(mochaPass[1], 10) : 0;
    failedTests = mochaFail ? parseInt(mochaFail[1], 10) : 0;
    skippedTests = mochaPend ? parseInt(mochaPend[1], 10) : 0;
    totalTests = passedTests + failedTests + skippedTests;
    return { totalTests, passedTests, failedTests, skippedTests, parsedFromRunner: true };
  }

  // 5. Go test verbose output: "--- PASS:" / "--- FAIL:" / "--- SKIP:"
  const goPass = (text.match(/---\s+PASS:/g) || []).length;
  const goFail = (text.match(/---\s+FAIL:/g) || []).length;
  const goSkip = (text.match(/---\s+SKIP:/g) || []).length;
  if (goPass + goFail + goSkip > 0) {
    passedTests = goPass;
    failedTests = goFail;
    skippedTests = goSkip;
    totalTests = goPass + goFail + goSkip;
    return { totalTests, passedTests, failedTests, skippedTests, parsedFromRunner: true };
  }

  // No real unit test runner output found — return honest zeros (never fabricate 1/1 passed!)
  return { totalTests: 0, passedTests: 0, failedTests: 0, skippedTests: 0, parsedFromRunner: false };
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

  const fullWindow = maxTokens >= 20000 ? 8 : maxTokens >= 8000 ? 4 : 2;
  const keepFullFromTurn = Math.max(1, turns.length - fullWindow);

  const compactedTurns = turns.map((group, turnIdx) => {
    if (turnIdx >= keepFullFromTurn || turnIdx === 0) {
      return group;
    }

    return group.map((msg) => {
      const type = getMessageType(msg);
      if (type === "tool") {
        const text = extractTextContent(msg.content);
        if (text.length > 160) {
          const firstLine = text.split("\n")[0].slice(0, 100);
          return new ToolMessage({
            tool_call_id: msg.tool_call_id,
            name: msg.name,
            content: `[Earlier ${msg.name || "tool"} compacted (${text.length}c): ${firstLine}]`,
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
            additional_kwargs: msg.additional_kwargs || {},
          });
        }
      }
      return msg;
    });
  });

  // Always retain turn 0 (initial HumanMessage) + latest turns within token budget.
  // When compacting for tight budgets (e.g. Groq 8k TPM fallback), trim turn 0 so the agent
  // ALWAYS retains room for its latest read_file outputs instead of wiping them and re-reading in a loop!
  const systemTokens = estimateMessageTokens(systemPrompt) + 450; // include tool schema overhead
  let firstTurn = compactedTurns[0];
  if (maxTokens <= 4000 && firstTurn.length === 1 && getMessageType(firstTurn[0]) === "human") {
    const rawFirst = extractTextContent(firstTurn[0].content);
    if (rawFirst.length > 2200) {
      firstTurn = [new HumanMessage(`${rawFirst.slice(0, 2150)}\n...[issue context trimmed for compact model]`)];
    }
  }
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
 * Multi-provider LLM pool (Gemini primary -> Groq fallback) with per-model
 * cooldown tracking, provider-aware compaction, and instant failover.
 */
const createModelPool = ({
  modelSpecs,
  models,
  temperature = 0.2,
  maxTokens,
  modelFactory,
  sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
  validateLive = !modelFactory,
} = {}) => {
  let specs =
    modelSpecs ||
    (Array.isArray(models)
      ? models.map((m) =>
          typeof m === "string"
            ? {
                id: m,
                provider: m.startsWith("gemini") ? "gemini" : "groq",
                model: m,
                maxInputTokens: m.startsWith("gemini") ? GEMINI_INPUT_TOKEN_BUDGET : MAX_INPUT_TOKEN_BUDGET,
                maxOutputTokens: maxTokens || (m.startsWith("gemini") ? GEMINI_COMPLETION_TOKENS : MAX_COMPLETION_TOKENS),
                tpmSoftCap: m.startsWith("gemini") ? 200000 : 7200,
              }
            : m
        )
      : getUnifiedModelSpecs());

  let validatedLiveOnce = !validateLive;
  const state = new Map();
  for (const s of specs) {
    state.set(s.id, { cooldownUntil: 0, recentUsage: [], consecutive429s: 0 });
  }
  let currentIndex = 0;

  const ensureLiveModelsValidated = async (log) => {
    if (validatedLiveOnce) return;
    validatedLiveOnce = true;
    const geminiModels = specs.filter((s) => s.provider === "gemini").map((s) => s.model);
    if (geminiModels.length === 0 || !hasGeminiKey()) return;
    const validGemini = new Set(await validateGeminiModelsLive({ models: geminiModels, log }));
    const filtered = specs.filter((s) => s.provider !== "gemini" || validGemini.has(s.model));
    if (filtered.length > 0 && filtered.length !== specs.length) {
      specs.splice(0, specs.length, ...filtered);
      currentIndex = 0;
    }
  };

  const recordUsage = (specId, tokens) => {
    const entry = state.get(specId);
    if (!entry) return;
    const now = Date.now();
    entry.recentUsage = entry.recentUsage.filter((u) => now - u.ts < 60000);
    entry.recentUsage.push({ ts: now, tokens });
  };

  const getRecentTokens = (specId) => {
    const entry = state.get(specId);
    if (!entry) return 0;
    const now = Date.now();
    entry.recentUsage = entry.recentUsage.filter((u) => now - u.ts < 60000);
    return entry.recentUsage.reduce((sum, u) => sum + u.tokens, 0);
  };

  const pickBestModel = (estimatedInputTokens) => {
    const now = Date.now();
    const geminiIndices = specs.map((s, i) => (s.provider === "gemini" ? i : -1)).filter((i) => i >= 0);
    const tooLargeForGroq = geminiIndices.length > 0 && estimatedInputTokens > MAX_INPUT_TOKEN_BUDGET;

    // 1. Sticky affinity: if current model is ready, fits context without shrinking, and has headroom, stay on it
    if (specs[currentIndex]) {
      const cur = specs[currentIndex];
      const curInfo = state.get(cur.id);
      const curFits = !(tooLargeForGroq && cur.provider === "groq");
      if (curFits && curInfo.cooldownUntil <= now && getRecentTokens(cur.id) + estimatedInputTokens < cur.tpmSoftCap) {
        if (cur.provider === "groq" && geminiIndices.length > 0) {
          for (const gIdx of geminiIndices) {
            const g = specs[gIdx];
            if (state.get(g.id).cooldownUntil <= now && getRecentTokens(g.id) + estimatedInputTokens < g.tpmSoftCap) {
              currentIndex = gIdx;
              return { spec: g, waitMs: 0 };
            }
          }
        }
        return { spec: cur, waitMs: 0 };
      }
    }

    // 2. Prefer any ready Gemini model before considering Groq
    if (geminiIndices.length > 0) {
      const curPosInGemini = Math.max(0, geminiIndices.indexOf(currentIndex));
      for (let offset = 0; offset < geminiIndices.length; offset++) {
        const gIdx = geminiIndices[(offset + curPosInGemini) % geminiIndices.length];
        const g = specs[gIdx];
        if (state.get(g.id).cooldownUntil <= now && getRecentTokens(g.id) + estimatedInputTokens < g.tpmSoftCap) {
          currentIndex = gIdx;
          return { spec: g, waitMs: 0 };
        }
      }
      // Do NOT shrink a large context to fit Groq — wait for the soonest Gemini model instead!
      if (tooLargeForGroq) {
        let soonestGemini = { idx: geminiIndices[0], spec: specs[geminiIndices[0]], until: Infinity };
        for (const gIdx of geminiIndices) {
          const until = state.get(specs[gIdx].id).cooldownUntil;
          if (until < soonestGemini.until) {
            soonestGemini = { idx: gIdx, spec: specs[gIdx], until };
          }
        }
        currentIndex = soonestGemini.idx;
        return { spec: soonestGemini.spec, waitMs: Math.max(1000, soonestGemini.until - now) };
      }
    }

    // 3. Otherwise (context fits Groq without shrinking, or Gemini-only pool), pick any non-cooling model with TPM headroom
    for (let offset = 0; offset < specs.length; offset++) {
      const idx = (currentIndex + offset) % specs.length;
      const s = specs[idx];
      const info = state.get(s.id);
      if (info.cooldownUntil <= now && getRecentTokens(s.id) + estimatedInputTokens < s.tpmSoftCap) {
        currentIndex = idx;
        return { spec: s, waitMs: 0 };
      }
    }
    // 4. Otherwise rotate across any non-cooling model with lowest recent usage
    let bestReady = null;
    for (let offset = 0; offset < specs.length; offset++) {
      const idx = (currentIndex + offset) % specs.length;
      const s = specs[idx];
      const info = state.get(s.id);
      if (info.cooldownUntil <= now) {
        const used = getRecentTokens(s.id);
        if (!bestReady || used < bestReady.used) {
          bestReady = { idx, spec: s, used };
        }
      }
    }
    if (bestReady) {
      currentIndex = bestReady.idx;
      return { spec: bestReady.spec, waitMs: 0 };
    }
    // 5. All models cooling down — wait for the earliest one
    let soonest = { idx: 0, spec: specs[0], until: Infinity };
    for (let idx = 0; idx < specs.length; idx++) {
      const s = specs[idx];
      const until = state.get(s.id).cooldownUntil;
      if (until < soonest.until) {
        soonest = { idx, spec: s, until };
      }
    }
    currentIndex = soonest.idx;
    return { spec: soonest.spec, waitMs: Math.max(1000, soonest.until - now) };
  };

  const invoke = async ({ messages, tools = [], log }) => {
    await ensureLiveModelsValidated(log);
    let activeMessages = messages;
    const maxAttempts = Math.max(specs.length * 3, 6);

    let lastErr;
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      const estTokens = activeMessages.reduce((sum, m) => sum + estimateMessageTokens(m), 0);
      const { spec, waitMs } = pickBestModel(estTokens);
      if (waitMs > 0) {
        const cappedWait = Math.min(waitMs, 40000);
        if (log) {
          await log(
            `LLM buckets cooling down — waiting ${Math.round(cappedWait / 1000)}s for ${spec.id} (preserving full context)...`,
            "warning"
          );
        }
        await sleep(cappedWait);
      }

      let callMessages = activeMessages;
      if (estTokens > spec.maxInputTokens && activeMessages.length >= 2) {
        callMessages = compactMessages(activeMessages[0], activeMessages.slice(1), spec.maxInputTokens);
      }

      const client = modelFactory
        ? modelFactory(spec.model, tools, spec)
        : spec.provider === "gemini"
          ? createGeminiClient({
              model: spec.model,
              temperature,
              maxOutputTokens: maxTokens || spec.maxOutputTokens,
              tools,
            })
          : (() => {
              const reasoningEffort = getReasoningEffortForModel(spec.model);
              const base = new ChatGroq({
                model: spec.model,
                temperature,
                maxTokens: maxTokens || spec.maxOutputTokens,
                ...(reasoningEffort ? { modelKwargs: { reasoning_effort: reasoningEffort } } : {}),
              });
              return tools.length > 0 ? base.bindTools(tools) : base;
            })();

      try {
        const response = await client.invoke(callMessages);
        const actualTokens = response?.usage_metadata?.total_tokens;
        const outTokens = estimateMessageTokens(response);
        recordUsage(spec.id, actualTokens || estTokens + outTokens);
        state.get(spec.id).consecutive429s = 0;

        const rawText = extractTextContent(response?.content || "").trim();
        const hasToolCalls = Array.isArray(response?.tool_calls) && response.tool_calls.length > 0;
        const finishReason = String(
          response?.response_metadata?.finishReason || response?.additional_kwargs?.finishReason || ""
        ).toUpperCase();

        // Treat empty replies, MAX_TOKENS truncation, and MALFORMED_FUNCTION_CALL as retryable without burning an attempt
        if (finishReason === "MALFORMED_FUNCTION_CALL") {
          const glitchErr = new Error("MALFORMED_FUNCTION_CALL: model emitted malformed function call");
          glitchErr.status = 400;
          glitchErr.isBadReply = true;
          throw glitchErr;
        }
        if (finishReason === "MAX_TOKENS") {
          const truncErr = new Error("MAX_TOKENS: model reply was truncated at output token limit");
          truncErr.status = 400;
          truncErr.isBadReply = true;
          throw truncErr;
        }
        if (!rawText && !hasToolCalls) {
          const emptyErr = new Error("EMPTY_REPLY: model returned neither text nor tool calls");
          emptyErr.status = 400;
          emptyErr.isBadReply = true;
          throw emptyErr;
        }
        // Guard against models (e.g. Qwen/Groq) emitting raw <tool_call> XML text instead of structured tool calls
        if (tools.length > 0 && !hasToolCalls && /<tool_call\b|<function\s*=/i.test(rawText)) {
          const glitchErr = new Error("MALFORMED_FUNCTION_CALL: model emitted raw <tool_call> XML text");
          glitchErr.status = 400;
          glitchErr.isBadReply = true;
          throw glitchErr;
        }
        return response;
      } catch (err) {
        lastErr = err;
        const msg = err?.message || "";
        const status = err?.status || err?.response?.status;
        const isRateLimit =
          status === 429 ||
          status === 413 ||
          msg.includes("429") ||
          msg.includes("RESOURCE_EXHAUSTED") ||
          msg.includes("rate_limit_exceeded") ||
          msg.includes("tokens per minute") ||
          msg.includes("Request too large");
        const isParseGlitch =
          Boolean(err?.isBadReply) ||
          (status === 400 &&
            (msg.includes("output_parse_failed") ||
              msg.includes("tool_use_failed") ||
              msg.includes("Parsing failed") ||
              msg.includes("Failed to call a function") ||
              msg.includes("MALFORMED_FUNCTION_CALL") ||
              msg.includes("MAX_TOKENS") ||
              msg.includes("EMPTY_REPLY")));
        const isModelUnavailable = status === 404 || msg.includes("NOT_FOUND") || msg.includes("no longer available");
        const isTransient =
          status === 503 ||
          status === 502 ||
          status === 500 ||
          msg.includes("UNAVAILABLE") ||
          msg.includes("overloaded") ||
          msg.includes("ECONNRESET") ||
          msg.includes("timeout");

        if ((isRateLimit || isParseGlitch || isModelUnavailable || isTransient) && attempt < maxAttempts - 1) {
          const waitMatch = msg.match(/try again in ([\d.]+)s/i) || msg.match(/retryDelay["']?\s*:\s*["']?([\d.]+)s/i);
          const usageMatch = msg.match(/Limit (\d+),\s*Used (\d+),\s*Requested (\d+)/i);
          const reqTooBig =
            status === 413 ||
            (usageMatch && parseInt(usageMatch[3], 10) >= parseInt(usageMatch[1], 10));

          // If a single request itself is too large, aggressively re-compact to 1500 tokens
          if (reqTooBig && activeMessages.length > 2) {
            activeMessages = compactMessages(activeMessages[0], activeMessages.slice(1), 1500);
          }

          const isHighDemand = status === 503 || msg.includes("UNAVAILABLE") || msg.includes("overloaded");
          const isTimeout = msg.includes("timeout") || msg.includes("ECONNABORTED");
          // Detect daily request/token quota exhaustion (e.g. Groq "Limit 100, Used 100, Requested 1" or "per day")
          const isDailyQuotaExhausted =
            /per day|\bRPD\b|\bTPD\b|PerDay/i.test(msg) ||
            (usageMatch &&
              parseInt(usageMatch[3], 10) <= 2 &&
              parseInt(usageMatch[2], 10) >= parseInt(usageMatch[1], 10));

          const modelEntry = state.get(spec.id);
          if (isRateLimit) {
            modelEntry.consecutive429s = (modelEntry.consecutive429s || 0) + 1;
          }

          let cooldownSec;
          if (isDailyQuotaExhausted) {
            cooldownSec = 900; // 15 min: don't hammer an exhausted daily RPD cap 20 times in a row!
          } else if (isModelUnavailable) {
            cooldownSec = 600;
          } else if (isTimeout) {
            cooldownSec = 180;
          } else if (isHighDemand) {
            cooldownSec = 90;
          } else if (err?.isBadReply) {
            cooldownSec = 1;
          } else if (isParseGlitch) {
            cooldownSec = 5;
          } else if (waitMatch) {
            cooldownSec = Math.ceil(parseFloat(waitMatch[1])) + 3;
          } else if (spec.provider === "gemini" && isRateLimit) {
            // Escalate cooldown on consecutive 429s (60s -> 300s -> 900s) so exhausted Gemini daily quotas don't burn 4 minutes
            cooldownSec = modelEntry.consecutive429s >= 3 ? 900 : modelEntry.consecutive429s === 2 ? 300 : 60;
          } else {
            cooldownSec = 20;
          }
          modelEntry.cooldownUntil = Date.now() + Math.min(cooldownSec, 900) * 1000;
          currentIndex = (specs.indexOf(spec) + 1) % specs.length;
          const nextReady = pickBestModel(estTokens);

          if (log) {
            const providerLabel = spec.provider === "gemini" ? "Gemini" : "Groq";
            const detail = usageMatch
              ? ` (Used ${usageMatch[2]} + Req ${usageMatch[3]} / ${usageMatch[1]})`
              : "";
            let transientDetail = "";
            if (!isModelUnavailable && !isParseGlitch && !isRateLimit) {
              const apiMsg =
                err?.response?.data?.error?.message ||
                (msg.includes("timeout") ? "request timeout" : msg.slice(0, 100));
              transientDetail = ` (${status ? `HTTP ${status}: ` : ""}${String(apiMsg).slice(0, 110)})`;
            }
            const reasonLabel = isModelUnavailable
              ? "model unavailable"
              : isParseGlitch
                ? "output parse glitch"
                : isRateLimit
                  ? `rate limit${detail}`
                  : `transient error${transientDetail}`;
            await log(
              nextReady.waitMs === 0 && nextReady.spec.id !== spec.id
                ? `${providerLabel} ${reasonLabel} on ${spec.model} — switching immediately to ${nextReady.spec.id}`
                : `${providerLabel} ${reasonLabel} on ${spec.model} — cooling down ${cooldownSec}s`,
              "warning"
            );
          }
          continue;
        }
        throw err;
      }
    }
    throw lastErr || new Error("All LLM models failed after retries.");
  };

  return {
    invoke,
    specs,
    models: specs.map((s) => s.model),
    primaryBudget: specs[0]?.maxInputTokens || MAX_INPUT_TOKEN_BUDGET,
  };
};

// Backwards-compatible alias
const createGroqModelPool = createModelPool;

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
 * Build a fast, compact top-level directory map (0 LLM calls, <150ms) so the agent
 * immediately knows the monorepo layout (e.g. apps/web, apiserver, packages) on Turn 1.
 */
const buildRepoMap = async (sandbox) => {
  try {
    const res = await runSandboxCommand(
      sandbox,
      `find ${shellQuote(REPO_DIR)} -maxdepth 3 -type d -not -path '*/node_modules*' -not -path '*/.git*' -not -path '*/dist*' -not -path '*/.next*' -not -path '*/__pycache__*' -not -path '*/migrations*' -not -path '*/locales*' | sed 's|^${REPO_DIR}/||' | grep -v '^${REPO_DIR}$' | sort | head -n 65`
    );
    const out = (res.stdout || "").trim();
    return out ? out.slice(0, 1600) : "";
  } catch {
    return "";
  }
};

const ISSUE_STOPWORDS = new Set([
  "this", "that", "with", "from", "have", "been", "were", "will", "would", "could", "should",
  "into", "when", "where", "what", "which", "there", "their", "them", "they", "then", "than",
  "only", "more", "some", "also", "just", "like", "does", "dont", "cant", "issue", "issues",
  "bug", "feature", "existing", "current", "behavior", "expected", "steps", "reproduce",
  "please", "summary", "description", "about", "after", "before", "trying", "unable", "working",
  "work", "item", "items", "make", "need", "needs", "want", "request", "requests", "same",
  "other", "another", "each", "many", "most", "using", "used", "while", "during", "self", "hosted",
  "searched", "search", "image", "images", "https", "http", "github", "assets", "browser",
  "chrome", "google", "firefox", "safari", "edge", "cloud", "version", "actual", "screenshot",
  "video", "attached", "clicking", "click", "select", "selecting", "selected", "moves", "moving",
  "back", "original", "create", "edit", "changing", "change", "trying", "across",
]);

/**
 * Extract high-signal code identifiers, quoted error messages, file paths, route segments,
 * and domain keywords from an issue or failure log for zero-LLM pre-localization.
 */
const extractIssueSignals = (title = "", body = "", logs = "") => {
  // Strip markdown images, URLs, and issue-template checkbox boilerplate before extracting signals
  const cleanBody = String(body || "")
    .replace(/!\[[^\]]*\]\([^)]*\)/g, " ")
    .replace(/https?:\/\/\S+/gi, " ")
    .replace(/^-\s*\[[xX ]\]\s*I have searched.*$/gim, " ")
    .replace(/^###\s*(Is there an existing issue|Browser|Version|Steps to reproduce|Current behavior|Expected behavior).*$/gim, " ");
  const combined = `${title}\n${cleanBody}\n${String(logs || "").slice(-800)}`;
  const signals = [];
  const seen = new Set();
  const add = (term) => {
    const clean = String(term || "").trim().replace(/^['"`(\[]+|['"`)\],.:;?!]+$/g, "");
    if (!clean || clean.length < 3 || clean.length > 48) return;
    const lower = clean.toLowerCase();
    if (seen.has(lower) || ISSUE_STOPWORDS.has(lower)) return;
    if (/^\d+$/.test(clean) || /^https?:\/\//i.test(clean)) return;
    seen.add(lower);
    signals.push(clean);
  };

  // 1. Explicit file paths (e.g. apps/api/views/issue.py, src/auth.ts)
  for (const m of combined.matchAll(/\b([a-zA-Z0-9_.-]+\/[a-zA-Z0-9_./-]+\.[a-zA-Z]{1,5})\b/g)) {
    const base = m[1].split("/").pop();
    add(base);
  }

  // 2. Quoted error strings (e.g. "Unknown expand")
  for (const m of combined.matchAll(/["']([A-Za-z][A-Za-z0-9 _-]{4,36})["']/g)) {
    const phrase = m[1].trim();
    if (phrase.split(/\s+/).length <= 4) add(phrase);
  }

  // 3. Backticked code tokens (`expand=relations`, `project_id`, `GET .../work-items/{id}/relations/`)
  for (const m of combined.matchAll(/`([^`\n]{2,64})`/g)) {
    const inner = m[1];
    for (const part of inner.split(/[^A-Za-z0-9_-]+/)) {
      if (part.length >= 4 && !/^(GET|POST|PUT|PATCH|DELETE|HTTP)$/i.test(part)) {
        add(part);
      }
    }
  }

  // 4. CamelCase or snake_case identifiers
  for (const m of combined.matchAll(/\b([a-z]+[A-Z][A-Za-z0-9]+|[a-z0-9]+_[a-z0-9_]+)\b/g)) {
    add(m[1]);
  }

  // 5. High-value domain words from title (prioritized) then cleaned body
  for (const src of [title, cleanBody.slice(0, 800)]) {
    for (const word of src.split(/[^A-Za-z0-9_-]+/)) {
      if (word.length >= 5) add(word);
    }
  }

  return signals.slice(0, 7);
};

/**
 * Zero-LLM Pre-Localization Engine (inspired by Cursor / Antigravity):
 * Scores files across the repo by matching issue signals (filename + content hits)
 * in <1.5s and returns a ranked shortlist with line numbers on Turn 1.
 */
const preLocalizeIssueFiles = async (sandbox, { title = "", body = "", logs = "", log } = {}) => {
  const signals = extractIssueSignals(title, body, logs);
  if (signals.length === 0) return "";

  const t0 = Date.now();
  const scores = new Map(); // relPath -> { score, hits: Set, sampleLine: string }
  const excludes = `--exclude-dir=node_modules --exclude-dir=.git --exclude-dir=dist --exclude-dir=build --exclude-dir=.next --exclude-dir=__pycache__ --exclude-dir=.turbo --exclude-dir=migrations --exclude-dir=locales --exclude-dir=i18n --exclude='*.lock' --exclude='package-lock.json' --exclude='pnpm-lock.yaml' --exclude='*.min.js' --exclude='*.map' --exclude='*.svg' --exclude='*.snap' --exclude='*.md' --exclude='*.json' --exclude='*.css' --exclude='*.html' --exclude='*.po'`;

  const topSignals = signals.slice(0, 6);
  await Promise.all(
    topSignals.map(async (sig) => {
      const cleanedSig = sig.replace(/[*?[\]]/g, "");
      if (!cleanedSig) return;

      // Content search (first 20 files with 1 matching line each)
      const grepCmd = `grep -rn -I -m 1 ${excludes} -F ${shellQuote(cleanedSig)} ${shellQuote(REPO_DIR)} 2>/dev/null | sed 's|^${REPO_DIR}/||' | head -n 20`;
      const grepRes = await runSandboxCommand(sandbox, grepCmd, 15000);
      for (const line of (grepRes.stdout || "").split("\n")) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        const idx1 = trimmed.indexOf(":");
        if (idx1 <= 0) continue;
        const relPath = trimmed.slice(0, idx1);
        const rest = trimmed.slice(idx1 + 1);
        const idx2 = rest.indexOf(":");
        const lineNum = idx2 > 0 ? rest.slice(0, idx2) : "";
        const snippet = idx2 > 0 ? rest.slice(idx2 + 1).trim().slice(0, 90) : "";

        const cur = scores.get(relPath) || { score: 0, hits: new Set(), samples: [] };
        if (!cur.hits.has(sig)) {
          cur.hits.add(sig);
          cur.score += sig.includes(" ") ? 3 : 2;
          if (lineNum && cur.samples.length < 2) {
            cur.samples.push(`L${lineNum}: ${snippet}`);
          }
        }
        scores.set(relPath, cur);
      }

      // Filename match bonus (only for single-word tokens; no -maxdepth 6 cap!)
      if (!cleanedSig.includes(" ") && cleanedSig.length >= 4) {
        const findCmd = `find ${shellQuote(REPO_DIR)} -type f -iname ${shellQuote(`*${cleanedSig}*`)} -not -path '*/node_modules*' -not -path '*/.git*' -not -path '*/dist*' -not -path '*/.next*' -not -path '*/__pycache__*' -not -name '*.lock' -not -name '*.md' 2>/dev/null | sed 's|^${REPO_DIR}/||' | head -n 12`;
        const findRes = await runSandboxCommand(sandbox, findCmd, 10000);
        for (const f of (findRes.stdout || "").split("\n")) {
          const relPath = f.trim();
          if (!relPath) continue;
          const cur = scores.get(relPath) || { score: 0, hits: new Set(), samples: [] };
          cur.hits.add(`file:${sig}`);
          cur.score += 2;
          scores.set(relPath, cur);
        }
      }
    })
  );

  // Stratify across top-level layers (e.g. apps/api AND apps/web) so full-stack issues surface both backend & frontend candidates
  const allSorted = Array.from(scores.entries()).sort((a, b) => b[1].score - a[1].score);
  const byLayer = new Map();
  for (const entry of allSorted) {
    const parts = entry[0].split("/");
    const layer = parts.length >= 2 ? `${parts[0]}/${parts[1]}` : parts[0];
    if (!byLayer.has(layer)) byLayer.set(layer, []);
    byLayer.get(layer).push(entry);
  }

  const ranked = [];
  const picked = new Set();
  // Round-robin top hits across distinct layers first (up to 10 total)
  for (let round = 0; round < 4 && ranked.length < 10; round++) {
    for (const entries of byLayer.values()) {
      if (ranked.length >= 10) break;
      const item = entries[round];
      if (item && !picked.has(item[0])) {
        picked.add(item[0]);
        ranked.push(item);
      }
    }
  }

  if (ranked.length === 0) return "";

  if (log) {
    await log(
      `Pre-localized ${ranked.length} candidate files across ${byLayer.size} layer(s) in ${Date.now() - t0}ms (signals: ${topSignals.join(", ")})`,
      "info"
    );
  }

  return ranked
    .map(([file, info], i) => {
      const hitsLabel = Array.from(info.hits).slice(0, 4).join(", ");
      const sampleStr = info.samples.length > 0 ? `\n   ${info.samples.join(" | ")}` : "";
      return `${i + 1}. ${file} [${hitsLabel}]${sampleStr}`;
    })
    .join("\n")
    .slice(0, 2200);
};

/**
 * Build a complete diff string for code review, including BOTH modified tracked files
 * (`git diff`) AND newly created untracked files (`git ls-files --others --exclude-standard`).
 */
const buildFullDiffForReview = async (sandbox) => {
  const diffRes = await runSandboxCommand(sandbox, `cd ${shellQuote(REPO_DIR)} && git diff`, 15000);
  const parts = [];
  const trackedDiff = (diffRes.stdout || "").trim();
  if (trackedDiff) parts.push(trackedDiff);

  const untrackedRes = await runSandboxCommand(
    sandbox,
    `cd ${shellQuote(REPO_DIR)} && git ls-files --others --exclude-standard`,
    15000
  );
  const untrackedFiles = (untrackedRes.stdout || "")
    .split("\n")
    .map((f) => f.trim())
    .filter(Boolean)
    .slice(0, 15);

  for (const rel of untrackedFiles) {
    const abs = resolveRepoPath(rel);
    const catRes = await runSandboxCommand(sandbox, `cat ${shellQuote(abs)}`, 10000);
    if (catRes.exitCode !== 0) continue;
    const raw = String(catRes.stdout || "");
    if (!raw || raw.includes("\0")) continue; // skip empty/binary
    const addedLines = raw
      .slice(0, 4000)
      .replace(/\r\n/g, "\n")
      .split("\n")
      .map((l) => `+${l}`)
      .join("\n");
    parts.push(
      `diff --git a/${rel} b/${rel}\nnew file mode 100644\n--- /dev/null\n+++ b/${rel}\n@@ -0,0 +1 @@\n${addedLines}`
    );
  }

  return parts.join("\n\n").trim();
};

/**
 * Senior Code-Review Completeness Gate:
 * Reviews the actual `git diff` (including newly created untracked files) against the reported issue.
 * Blocks ONLY for concrete defects (wrong layer, broken logic, security flaw, syntax/lint bug, broken test) —
 * NEVER for extra/out-of-scope features.
 * On reviewer error / unparseable reply, returns status: "NOT_REVIEWED" (never "APPROVED"!).
 */
const reviewPatchWithCritic = async ({ modelPool, issueContext, diffText, modifiedFiles = [], log }) => {
  if (!modelPool || !issueContext || !diffText || !diffText.trim()) {
    return { status: "NOT_REVIEWED", approved: null, missing: [], reason: "Missing reviewer inputs or empty diff" };
  }

  const systemPrompt = new SystemMessage(
    `You are a strict Principal Software Engineer reviewing a Pull Request diff before it is opened.
Decide whether the diff is a COMPLETE, SAFE, PRODUCTION-READY fix for the reported issue — NOT a half-baked or wrong-layer patch.

${UNTRUSTED_DATA_SECURITY_RULE}

BLOCKING POLICY (CRITICAL):
- Block ONLY for CONCRETE DEFECTS in the proposed patch:
  1. WRONG LAYER / INCOMPLETE CORE FIX: Edited the wrong code path (e.g. external API instead of Web App API, or skipped an explicitly reported UI/backend half of the bug).
  2. BROKEN LOGIC OR RUNTIME BUG: Null dereference, wrong condition, broken coupled relation/cache causing the bug to still reproduce, or broken test.
  3. SECURITY / PERMISSION FLAW: Missing authorization, membership, tenant/workspace check, or command/SQL injection on newly writable fields.
  4. SYNTAX / LINT DEFECT: Unused imports, syntax errors, debug prints, or no-op changes.
- DO NOT block for extra scope, out-of-scope features, refactoring wishes, or nice-to-have improvements not requested by the issue.

Respond ONLY with strict JSON (no markdown prose outside JSON):
{"approved": true, "missing": []}
OR if a concrete defect exists:
{"approved": false, "missing": ["Concrete defect #1 with exact file/logic", "Concrete defect #2"]}`
  );

  const userPrompt = new HumanMessage(
    [
      `Issue ${issueContext.issueNumber ? `#${issueContext.issueNumber}` : ""}:`,
      wrapUntrustedData("issue_title", issueContext.issueTitle || "Issue"),
      wrapUntrustedData("issue_body", (issueContext.issueBody || "").slice(0, 2000)),
      `Modified files: ${modifiedFiles.join(", ") || "(none)"}`,
      wrapUntrustedData("git_diff", diffText.slice(0, 12000)),
    ].join("\n\n")
  );

  try {
    const res = await modelPool.invoke({
      messages: [systemPrompt, userPrompt],
      tools: [],
      log,
    });
    const raw = extractTextContent(res?.content || "").trim();
    const jsonCandidate = raw.match(/```(?:json)?\s*([\s\S]*?)```/i)?.[1] || raw;
    const start = jsonCandidate.indexOf("{");
    const end = jsonCandidate.lastIndexOf("}");
    if (start === -1 || end === -1 || end <= start) {
      return {
        status: "NOT_REVIEWED",
        approved: null,
        missing: [],
        reason: "Reviewer response contained no JSON object",
      };
    }
    const parsed = JSON.parse(jsonCandidate.slice(start, end + 1));
    if (typeof parsed.approved === "boolean") {
      const missing = Array.isArray(parsed.missing)
        ? parsed.missing.map((x) => String(x || "").trim()).filter(Boolean).slice(0, 6)
        : [];
      const isApproved = parsed.approved || missing.length === 0;
      return {
        status: isApproved ? "APPROVED" : "REJECTED",
        approved: isApproved,
        missing: isApproved ? [] : missing,
      };
    }
    return {
      status: "NOT_REVIEWED",
      approved: null,
      missing: [],
      reason: "Reviewer JSON missing boolean `approved` field",
    };
  } catch (err) {
    return {
      status: "NOT_REVIEWED",
      approved: null,
      missing: [],
      reason: err?.message || "Reviewer invocation failed",
    };
  }
};

/**
 * Strip pasted line-number prefixes (e.g. `   42\tcode`, `42: code`, `42 | code`)
 * when EVERY non-empty line carries a line-number prefix.
 */
const stripPastedLineNumbers = (text) => {
  const lines = String(text ?? "").split("\n");
  const nonEmpty = lines.filter((l) => l.trim().length > 0);
  if (nonEmpty.length === 0) return { stripped: text, changed: false };
  const lineNumRegex = /^\s*\d+(?:\t|:\s?|\s\|\s)/;
  if (!nonEmpty.every((l) => lineNumRegex.test(l))) {
    return { stripped: text, changed: false };
  }
  const stripped = lines.map((l) => (l.trim().length === 0 ? l : l.replace(lineNumRegex, ""))).join("\n");
  return { stripped, changed: true };
};

/**
 * Find the closest matching code window in a file so failed edit_file calls return
 * the exact current code with line numbers.
 */
const findClosestSnippet = (fileLines, targetLines) => {
  if (!fileLines.length) return "(empty file)";
  const cleanTarget = targetLines.map((l) => l.trim()).filter(Boolean);
  if (cleanTarget.length === 0) {
    return fileLines
      .slice(0, 12)
      .map((l, idx) => `${idx + 1}\t${l}`)
      .join("\n");
  }
  const windowSize = Math.max(1, Math.min(targetLines.length, fileLines.length));
  const targetTokens = new Set(cleanTarget.join(" ").toLowerCase().split(/[^a-z0-9_]+/).filter((t) => t.length >= 2));

  let bestStart = 0;
  let bestScore = -1;
  const maxStart = Math.max(0, fileLines.length - windowSize);

  for (let i = 0; i <= maxStart; i++) {
    let score = 0;
    const winSlice = fileLines.slice(i, i + windowSize);
    for (let j = 0; j < winSlice.length; j++) {
      const ft = winSlice[j].trim();
      const tt = (targetLines[j] || "").trim();
      if (ft && tt && ft === tt) {
        score += 10;
      } else if (ft && cleanTarget.includes(ft)) {
        score += 5;
      }
    }
    const winTokens = winSlice.join(" ").toLowerCase().split(/[^a-z0-9_]+/);
    for (const tok of winTokens) {
      if (targetTokens.has(tok)) score += 1;
    }
    if (score > bestScore) {
      bestScore = score;
      bestStart = i;
    }
  }

  const snippetStart = Math.max(0, bestStart - 2);
  const snippetEnd = Math.min(fileLines.length, bestStart + windowSize + 3);
  return fileLines
    .slice(snippetStart, snippetEnd)
    .map((l, idx) => `${snippetStart + idx + 1}\t${l}`)
    .join("\n");
};

/**
 * Smart surgical edit engine:
 * - Tolerates CRLF vs LF differences (preserving the file's original EOL style).
 * - Tolerates pasted line numbers from `read_file` / `nl -ba` / `grep`.
 * - Tolerates minor uniform indentation offsets while preserving the file's true indentation.
 * - REJECTS ambiguous multi-matches cleanly.
 * - On not-found failure, returns the closest current code snippet with line numbers.
 */
const applySmartEdit = (existingContent, rawOldText, rawNewText) => {
  const original = String(existingContent ?? "");
  const usesCRLF = original.includes("\r\n");
  const normFile = original.replace(/\r\n/g, "\n");
  let normOld = String(rawOldText ?? "").replace(/\r\n/g, "\n");
  let normNew = String(rawNewText ?? "").replace(/\r\n/g, "\n");

  const finalize = (updatedLf) => {
    const restored = usesCRLF ? updatedLf.replace(/\n/g, "\r\n") : updatedLf;
    return { ok: true, content: restored };
  };

  // Helper: exact unique substring replacement on LF-normalized strings
  const tryExact = (needle, replacement) => {
    if (!needle) return { status: "none" };
    const count = normFile.split(needle).length - 1;
    if (count === 1) {
      return { status: "ok", content: normFile.replace(needle, () => replacement) };
    }
    if (count > 1) {
      return { status: "ambiguous", count };
    }
    return { status: "none" };
  };

  // Stage 1: Exact LF-normalized match (handles exact match + CRLF/LF tolerance)
  const s1 = tryExact(normOld, normNew);
  if (s1.status === "ok") return finalize(s1.content);
  if (s1.status === "ambiguous") {
    return {
      ok: false,
      error: `Error: oldText matched ${s1.count} places (ambiguous match rejected). Include 2-3 surrounding lines so the match is unique.`,
    };
  }

  // Stage 2: Strip pasted line numbers (if every non-empty line in oldText has them)
  const strippedOld = stripPastedLineNumbers(normOld);
  if (strippedOld.changed) {
    normOld = strippedOld.stripped;
    const strippedNew = stripPastedLineNumbers(normNew);
    if (strippedNew.changed) normNew = strippedNew.stripped;

    const s2 = tryExact(normOld, normNew);
    if (s2.status === "ok") return finalize(s2.content);
    if (s2.status === "ambiguous") {
      return {
        ok: false,
        error: `Error: oldText matched ${s2.count} places (ambiguous match rejected). Include 2-3 surrounding lines so the match is unique.`,
      };
    }
  }

  // Stage 3: Line-by-line indentation-tolerant match (trims leading whitespace per line,
  // verifies uniqueness, and re-indents replacement by the exact file indentation delta)
  const fileLines = normFile.split("\n");
  const oldLines = normOld.split("\n");
  const newLines = normNew.split("\n");
  const trimmedOld = oldLines.map((l) => l.trim());
  const matchIndices = [];

  if (oldLines.length > 0 && trimmedOld.some((l) => l.length > 0)) {
    for (let i = 0; i <= fileLines.length - oldLines.length; i++) {
      let allMatch = true;
      for (let j = 0; j < oldLines.length; j++) {
        if (fileLines[i + j].trim() !== trimmedOld[j]) {
          allMatch = false;
          break;
        }
      }
      if (allMatch) matchIndices.push(i);
    }
  }

  if (matchIndices.length > 1) {
    return {
      ok: false,
      error: `Error: oldText matched ${matchIndices.length} places (ambiguous indentation-tolerant match rejected). Include 2-3 surrounding lines so the match is unique.`,
    };
  }

  if (matchIndices.length === 1) {
    const startIdx = matchIndices[0];
    // Compute indentation delta from first non-empty line in matched block
    const firstNonEmptyOffset = oldLines.findIndex((l) => l.trim().length > 0);
    const fileIndent = (fileLines[startIdx + firstNonEmptyOffset].match(/^(\s*)/) || ["", ""])[1];
    const oldIndent = (oldLines[firstNonEmptyOffset].match(/^(\s*)/) || ["", ""])[1];

    const reindentedNew = newLines.map((line) => {
      if (line.trim().length === 0) return "";
      if (oldIndent && line.startsWith(oldIndent)) {
        return fileIndent + line.slice(oldIndent.length);
      }
      if (!oldIndent) {
        return fileIndent + line;
      }
      const lineIndent = (line.match(/^(\s*)/) || ["", ""])[1];
      const delta = lineIndent.length - oldIndent.length;
      if (delta >= 0) {
        return fileIndent + line.slice(oldIndent.length);
      }
      return line;
    });

    const updatedLines = [
      ...fileLines.slice(0, startIdx),
      ...reindentedNew,
      ...fileLines.slice(startIdx + oldLines.length),
    ];
    return finalize(updatedLines.join("\n"));
  }

  // Not found — return closest matching current code snippet with line numbers!
  const closest = findClosestSnippet(fileLines, oldLines);
  return {
    ok: false,
    error: `Error: oldText was not found in file. Closest current code in file:\n${closest}`,
  };
};

/**
 * Instant IDE-style post-edit syntax diagnostic (Python, JS, JSON).
 */
const runQuickDiagnostics = async (sandbox, targetPath) => {
  if (/\.py$/i.test(targetPath)) {
    const res = await runSandboxCommand(sandbox, `python3 -m py_compile ${shellQuote(targetPath)} 2>&1`, 15000);
    return res.exitCode === 0 ? { ok: true } : { ok: false, error: (res.stdout || res.stderr || "Python syntax error").trim().slice(0, 400) };
  }
  if (/\.(js|mjs|cjs)$/i.test(targetPath)) {
    const res = await runSandboxCommand(sandbox, `node --check ${shellQuote(targetPath)} 2>&1`, 15000);
    return res.exitCode === 0 ? { ok: true } : { ok: false, error: (res.stdout || res.stderr || "JS syntax error").trim().slice(0, 400) };
  }
  if (/\.json$/i.test(targetPath)) {
    const res = await runSandboxCommand(
      sandbox,
      `node -e "JSON.parse(require('fs').readFileSync(process.argv[1],'utf8'))" ${shellQuote(targetPath)} 2>&1`,
      15000
    );
    return res.exitCode === 0 ? { ok: true } : { ok: false, error: (res.stdout || res.stderr || "Invalid JSON").trim().slice(0, 400) };
  }
  return { ok: true, skipped: true };
};

/**
 * Create surgical, token-efficient codebase inspection tools (shared by solver & auditor).
 * Includes filename search (`find_files`), symbol outline (`file_outline`), per-file-capped
 * grep (`search_code` with -m 3), diff self-review (`get_git_diff`), duplicate-search
 * prevention, and a shared investigation ledger.
 */
const createReadTools = (log, { sandbox: boundSandbox, highContext = false, ledger = null } = {}) => {
  const maxListLines = highContext ? 60 : 35;
  const maxListChars = highContext ? 2400 : 850;
  const maxFindFiles = highContext ? 50 : 25;
  const maxSearchMatches = highContext ? 35 : 18;
  const maxSearchChars = highContext ? 3500 : 1200;
  const maxReadLines = highContext ? 350 : 120;
  const maxReadChars = highContext ? 14000 : 4000;
  const maxCmdChars = highContext ? 3500 : 1200;

  const getSandbox = (config) => boundSandbox || config?.configurable?.sandbox;

  const fileOutlineTool = new DynamicStructuredTool({
    name: "file_outline",
    description: "List all class, function, method, and type declarations with line numbers (ideal before reading large files).",
    schema: z.object({
      path: z.string(),
    }),
    func: async ({ path }, _runManager, config) => {
      const sandbox = getSandbox(config);
      const target = resolveRepoPath(path);
      const rel = target.replace(`${REPO_DIR}/`, "");
      if (log) await log(`Tool: file_outline("${rel}")`, "info");
      const countRes = await runSandboxCommand(sandbox, `wc -l < ${shellQuote(target)} 2>/dev/null || echo 0`);
      const totalLines = parseInt((countRes.stdout || "0").trim(), 10) || 0;
      const pattern = "^[[:space:]]*((export[[:space:]]+)?(default[[:space:]]+)?(async[[:space:]]+)?(class|def|function|interface|type|enum)[[:space:]]+|(export[[:space:]]+)?(const|let)[[:space:]]+[A-Za-z0-9_]+[[:space:]]*=[[:space:]]*(async[[:space:]]*)?\\(|func[[:space:]]+)";
      const cmd = `grep -nE ${shellQuote(pattern)} ${shellQuote(target)} 2>/dev/null | head -n 75`;
      const result = await runSandboxCommand(sandbox, cmd);
      const out = (result.stdout || "").trim();
      if (!out) return `File: ${rel} (${totalLines || "?"} lines) — no top-level declarations found; use read_file.`;
      return `Outline of ${rel} (${totalLines || "?"} lines):\n${wrapUntrustedData("repo_file", out.slice(0, maxReadChars))}`;
    },
  });

  const getGitDiffTool = new DynamicStructuredTool({
    name: "get_git_diff",
    description: "Review your current git diff across modified files before finishing.",
    schema: z.object({}),
    func: async (_input, _runManager, config) => {
      const sandbox = getSandbox(config);
      if (log) await log(`Tool: get_git_diff()`, "info");
      const result = await runSandboxCommand(sandbox, `cd ${shellQuote(REPO_DIR)} && git diff --stat && echo "---" && git diff | head -n 120`);
      const out = (result.stdout || "").trim();
      if (!out || out === "---") return "No uncommitted changes in git diff yet.";
      return wrapUntrustedData("git_diff", out.slice(0, 2800));
    },
  });

  const findFilesTool = new DynamicStructuredTool({
    name: "find_files",
    description: "Find files by case-insensitive filename substring (best first step in large repos).",
    schema: z.object({
      pattern: z.string(),
      path: z.string().optional(),
    }),
    func: async ({ pattern, path }, _runManager, config) => {
      const sandbox = getSandbox(config);
      const target = resolveRepoPath(path || REPO_DIR);
      const relTarget = target.replace(`${REPO_DIR}/`, "") || ".";
      const queryKey = `find_files("${pattern}"${path ? `, "${path}"` : ""})`;
      if (ledger?.searches?.has(queryKey)) {
        return `You already ran ${queryKey} earlier. Pick a file from those results and call read_file, or refine the pattern.`;
      }
      if (ledger?.searches) ledger.searches.add(queryKey);
      if (log) await log(`Tool: ${queryKey}`, "info");
      const cleanPattern = pattern.replace(/[*?]/g, "");
      const cmd = `find ${shellQuote(target)} -type f -iname ${shellQuote(`*${cleanPattern}*`)} -not -path '*/node_modules*' -not -path '*/.git*' -not -path '*/dist*' -not -path '*/.next*' -not -path '*/build*' -not -path '*/__pycache__*' -not -name '*.lock' -not -name '*.map' | sed 's|^${REPO_DIR}/||' | sort | head -n ${maxFindFiles}`;
      const result = await runSandboxCommand(sandbox, cmd);
      const out = (result.stdout || "").trim();
      if (!out) return `No files matching "*${pattern}*" under ${relTarget}`;
      return out.slice(0, maxListChars);
    },
  });

  const listDirTool = new DynamicStructuredTool({
    name: "list_directory",
    description: "List files in a directory.",
    schema: z.object({
      path: z.string().default(REPO_DIR),
    }),
    func: async ({ path }, _runManager, config) => {
      const sandbox = getSandbox(config);
      const target = resolveRepoPath(path);
      if (log) await log(`Tool: list_directory("${target.replace(`${REPO_DIR}/`, "") || "."}")`, "info");
      const result = await runSandboxCommand(
        sandbox,
        `find ${shellQuote(target)} -maxdepth 2 -not -path '*/node_modules*' -not -path '*/.git*' -not -path '*/dist*' -not -path '*/.next*' | sed 's|^${REPO_DIR}/||' | head -n ${maxListLines}`
      );
      const out = (result.stdout || result.stderr || "(empty)").trim();
      return out.slice(0, maxListChars);
    },
  });

  const searchCodeTool = new DynamicStructuredTool({
    name: "search_code",
    description: "Grep across files (max 3 matches/file so many files appear; set filesOnly=true to list matching files).",
    schema: z.object({
      pattern: z.string(),
      path: z.string().optional(),
      filesOnly: z.boolean().optional(),
    }),
    func: async ({ pattern, path, filesOnly }, _runManager, config) => {
      const sandbox = getSandbox(config);
      const target = resolveRepoPath(path || REPO_DIR);
      const queryKey = `search_code("${pattern}"${path ? `, "${path}"` : ""}${filesOnly ? ", filesOnly" : ""})`;
      if (ledger?.searches?.has(queryKey)) {
        return `You already ran ${queryKey} earlier. Do NOT repeat identical searches — use find_files, read_file on a candidate file, or edit_file.`;
      }
      if (ledger?.searches) ledger.searches.add(queryKey);
      if (log) await log(`Tool: ${queryKey}`, "info");
      const excludes = `--exclude-dir=node_modules --exclude-dir=.git --exclude-dir=dist --exclude-dir=build --exclude-dir=.next --exclude-dir=__pycache__ --exclude='*.lock' --exclude='package-lock.json' --exclude='pnpm-lock.yaml' --exclude='*.min.js' --exclude='*.map' --exclude='*.svg' --exclude='*.snap'`;
      const grepFlags = filesOnly ? `-rl -I` : `-rn -I -m 3`;
      const cmd = `grep ${grepFlags} ${excludes} -E ${shellQuote(pattern)} ${shellQuote(target)} 2>/dev/null | sed 's|^${REPO_DIR}/||' | head -n ${maxSearchMatches}`;
      const result = await runSandboxCommand(sandbox, cmd);
      const out = (result.stdout || "").trim();
      if (!out) return `No matches for "${pattern}"`;
      return wrapUntrustedData("search_results", out.slice(0, maxSearchChars));
    },
  });

  const readFileTool = new DynamicStructuredTool({
    name: "read_file",
    description: `Read numbered whole lines of a file (up to ${maxReadLines} lines / ~${maxReadChars} chars per call; reports exact last line returned and nextStartLine when more lines remain).`,
    schema: z.object({
      path: z.string(),
      startLine: z.number().int().min(1).default(1),
      endLine: z.number().int().min(1).default(maxReadLines),
    }),
    func: async ({ path, startLine = 1, endLine = maxReadLines }, _runManager, config) => {
      const sandbox = getSandbox(config);
      const target = resolveRepoPath(path);
      const start = Math.max(1, startLine);
      const requestedEnd = Math.min(start + (maxReadLines - 1), Math.max(start, endLine));
      const rel = target.replace(`${REPO_DIR}/`, "");
      if (ledger?.reads) ledger.reads.add(`${rel}:${start}-${requestedEnd}`);
      if (log) await log(`Tool: read_file("${rel}", lines ${start}-${requestedEnd})`, "info");

      const countRes = await runSandboxCommand(sandbox, `wc -l < ${shellQuote(target)} 2>/dev/null || echo 0`);
      const totalLines = parseInt((countRes.stdout || "0").trim(), 10) || 0;
      const result = await runSandboxCommand(sandbox, `nl -ba ${shellQuote(target)} | sed -n '${start},${requestedEnd}p'`);
      if (result.exitCode !== 0 && !result.stdout) {
        return `Error reading ${rel}: ${(result.stderr || "file not found").trim()}`;
      }

      const rawOut = String(result.stdout || "").replace(/\r\n/g, "\n");
      const rawLines = rawOut.endsWith("\n") ? rawOut.slice(0, -1).split("\n") : rawOut ? rawOut.split("\n") : [];

      if (rawLines.length === 0) {
        return `File: ${rel} (${totalLines || 0} lines) — no lines in range ${start}-${requestedEnd}.`;
      }

      // Accumulate WHOLE lines cleanly up to maxReadChars (never slice mid-line!)
      const keptLines = [];
      let usedChars = 0;
      let truncatedByBudget = false;
      for (const line of rawLines) {
        const lineCost = line.length + 1;
        if (keptLines.length > 0 && usedChars + lineCost > maxReadChars) {
          truncatedByBudget = true;
          break;
        }
        // Only if a single solitary line alone exceeds maxReadChars, cap that one line safely
        const safeLine = keptLines.length === 0 && line.length > maxReadChars ? line.slice(0, maxReadChars) : line;
        keptLines.push(safeLine);
        usedChars += safeLine.length + 1;
      }

      const realEnd = start + keptLines.length - 1;
      const hasMore = truncatedByBudget || (totalLines > 0 && realEnd < totalLines);
      const nextHint = hasMore ? `, nextStartLine=${realEnd + 1}` : "";
      const header = `File: ${rel} (lines ${start}-${realEnd} of ${totalLines || "?"}${nextHint})`;
      return wrapUntrustedData("repo_file", `${header}\n${keptLines.join("\n")}`);
    },
  });

  const runCommandTool = new DynamicStructuredTool({
    name: "run_command",
    description: "Run a short shell command in repo root.",
    schema: z.object({ command: z.string() }),
    func: async ({ command }, _runManager, config) => {
      const sandbox = getSandbox(config);
      if (log) await log(`Tool: run_command("${command.slice(0, 80)}")`, "info");
      const result = await runSandboxCommand(sandbox, `cd ${REPO_DIR} && ${command}`);
      const output = `${result.stdout || ""}\n${result.stderr || ""}`.trim();
      if (output.length > maxCmdChars) {
        return `...[truncated]...\n${output.slice(-maxCmdChars)}`;
      }
      return output || `Exit ${result.exitCode}`;
    },
  });

  return [findFilesTool, searchCodeTool, fileOutlineTool, listDirTool, readFileTool, runCommandTool, getGitDiffTool];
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
  nudges: {
    value: (x, y) => (y !== undefined ? y : x),
    default: () => 0,
  },
  sandbox: {
    value: (x) => x,
  },
};

const buildAgentGraph = ({
  sandbox: boundSandbox,
  modifiedFiles: boundModifiedFiles,
  allModifiedFiles: boundAllModifiedFiles,
  modelPool: customModelPool,
  testCommand,
  startWithDeveloper,
  issueContext,
  ciFailureContext,
  enableReviewGate = Boolean(issueContext && !ciFailureContext),
  onLog,
  onAttempt,
  verifyFn,
}) => {
  const isOssIssueMode = Boolean(issueContext);
  const isCiRepairMode = Boolean(ciFailureContext);
  const requireRealChanges = Boolean(isOssIssueMode || isCiRepairMode);
  const modelPool = customModelPool || createModelPool({ temperature: 0.2 });
  const highContext = modelPool.specs?.[0]?.provider === "gemini";
  const maxToolSteps = highContext ? 22 : MAX_TOOL_STEPS_PER_ATTEMPT;
  let loggedPoolInfo = false;
  const ledger = { searches: new Set(), reads: new Set(), readCounts: new Map() };

  const log = async (msg, level = "info") => {
    console.log(`[AIAgent] ${msg}`);
    if (onLog) await onLog(msg, level);
  };

  // 1. Define Surgical Tools (closed over sandbox directly so LangChain tool arity can never lose it)
  const readTools = createReadTools(log, { sandbox: boundSandbox, highContext, ledger });

  const editFileTool = new DynamicStructuredTool({
    name: "edit_file",
    description: "Replace exact oldText with newText in an existing file.",
    schema: z.object({
      path: z.string(),
      oldText: z.string(),
      newText: z.string(),
      reason: z.string().optional(),
    }),
    func: async ({ path, oldText, newText, reason }, _runManager, config) => {
      if (oldText === newText) {
        return "Error: newText is identical to oldText (no-op edit rejected). You MUST make an actual code change that implements the fix.";
      }
      const sandbox = boundSandbox || config?.configurable?.sandbox;
      const modifiedFiles = boundModifiedFiles || config?.configurable?.modifiedFiles;
      const allModifiedFiles = boundAllModifiedFiles || config?.configurable?.allModifiedFiles;
      const target = resolveRepoPath(path);
      const readRes = await runSandboxCommand(sandbox, `cat ${shellQuote(target)}`);
      if (readRes.exitCode !== 0) {
        return `Error: Could not read ${target}: ${readRes.stderr || "file not found"}`;
      }
      const existing = readRes.stdout || "";
      const smart = applySmartEdit(existing, oldText, newText);
      if (!smart.ok) {
        return smart.error;
      }
      const updated = smart.content;
      if (updated === existing) {
        return "Error: File content did not change (no-op edit rejected). Apply a real code change.";
      }
      await sandbox.files.write(target, updated);
      const relPath = target.replace(`${REPO_DIR}/`, "");
      if (modifiedFiles) {
        modifiedFiles.set(relPath, reason || "AI code fix");
      }
      if (allModifiedFiles) {
        allModifiedFiles.set(relPath, reason || "AI code fix");
      }
      const diag = await runQuickDiagnostics(sandbox, target);
      if (!diag.ok) {
        await log(`Patched ${relPath} — syntax error detected: ${diag.error.slice(0, 140)}`, "warning");
        return `Patched ${relPath}, BUT instant syntax check FAILED:\n${diag.error}\nFix this syntax error immediately with edit_file!`;
      }
      await log(`Patched file: ${relPath}${reason ? ` (${reason})` : ""}`, "info");
      return `Successfully patched ${relPath}${diag.skipped ? "" : " (syntax check: OK)"}`;
    },
  });

  const writeFileTool = new DynamicStructuredTool({
    name: "write_file",
    description: "Create a new file (use edit_file for existing files).",
    schema: z.object({
      path: z.string(),
      content: z.string(),
      reason: z.string().optional(),
    }),
    func: async ({ path, content, reason }, _runManager, config) => {
      const sandbox = boundSandbox || config?.configurable?.sandbox;
      const modifiedFiles = boundModifiedFiles || config?.configurable?.modifiedFiles;
      const allModifiedFiles = boundAllModifiedFiles || config?.configurable?.allModifiedFiles;
      const target = resolveRepoPath(path);
      const existingRes = await runSandboxCommand(sandbox, `test -f ${shellQuote(target)} && cat ${shellQuote(target)}`);
      if (existingRes.exitCode === 0 && (existingRes.stdout || "") === content) {
        return "Error: File already has identical content (no-op write rejected). Make an actual code change.";
      }
      await sandbox.files.write(target, content);
      const relPath = target.replace(`${REPO_DIR}/`, "");
      if (modifiedFiles) {
        modifiedFiles.set(relPath, reason || "AI code fix");
      }
      if (allModifiedFiles) {
        allModifiedFiles.set(relPath, reason || "AI code fix");
      }
      const diag = await runQuickDiagnostics(sandbox, target);
      if (!diag.ok) {
        await log(`Wrote ${relPath} — syntax error detected: ${diag.error.slice(0, 140)}`, "warning");
        return `Wrote ${relPath}, BUT instant syntax check FAILED:\n${diag.error}\nFix this syntax error immediately!`;
      }
      await log(`Wrote file: ${relPath}${reason ? ` (${reason})` : ""}`, "info");
      return `Successfully wrote to ${relPath}${diag.skipped ? "" : " (syntax check: OK)"}`;
    },
  });

  const tools = [...readTools, editFileTool, writeFileTool];
  const toolMap = new Map(tools.map((t) => [t.name, t]));
  const MUTATING_TOOLS = new Set(["edit_file", "write_file", "run_command"]);
  const readFileOnlyTool = readTools.find((t) => t.name === "read_file");
  const fileOutlineOnlyTool = readTools.find((t) => t.name === "file_outline");
  const gitDiffOnlyTool = readTools.find((t) => t.name === "get_git_diff");
  const implToolsWithRead = [fileOutlineOnlyTool, readFileOnlyTool, editFileTool, writeFileTool, gitDiffOnlyTool].filter(Boolean);
  // Zero escape hatches in FINAL IMPLEMENTATION PHASE — only edit_file and write_file allowed!
  const editOnlyTools = [editFileTool, writeFileTool].filter(Boolean);
  let activeAllowedToolNames = new Set(tools.map((t) => t.name));
  let lastLoggedImplAttempt = -1;

  // Custom Tool Executor:
  // 1. Enforces active tool locks AT EXECUTION TIME (blocks rogue calls to unoffered tools!)
  // 2. Runs contiguous read-only tool calls in parallel, while executing mutating tools
  //    (edit_file, write_file, run_command) strictly ONE AT A TIME in exact order!
  const executeToolsNode = async (state, config) => {
    const lastMessage = state.messages[state.messages.length - 1];
    const toolCalls = Array.isArray(lastMessage?.tool_calls) ? lastMessage.tool_calls : [];
    if (toolCalls.length === 0) return { messages: [] };

    const invokeSingleCall = async (tc) => {
      const toolId = tc.id || `call_${Date.now()}`;
      if (!activeAllowedToolNames.has(tc.name)) {
        const allowedList = Array.from(activeAllowedToolNames).join(", ") || "(none)";
        await log(`Blocked locked tool call "${tc.name}" (allowed right now: ${allowedList})`, "warning");
        return new ToolMessage({
          tool_call_id: toolId,
          name: tc.name || "unknown",
          content: `Error: Tool "${tc.name}" is locked in this phase and not allowed. Allowed tools right now: ${allowedList}.`,
        });
      }
      const toolObj = toolMap.get(tc.name);
      if (!toolObj) {
        return new ToolMessage({
          tool_call_id: toolId,
          name: tc.name || "unknown",
          content: `Error: Unknown tool "${tc.name}".`,
        });
      }
      try {
        const output = await toolObj.invoke(tc.args || {}, config);
        return new ToolMessage({
          tool_call_id: toolId,
          name: tc.name,
          content: typeof output === "string" ? output : JSON.stringify(output),
        });
      } catch (err) {
        return new ToolMessage({
          tool_call_id: toolId,
          name: tc.name,
          content: `Error executing ${tc.name}: ${err?.message || String(err)}`,
        });
      }
    };

    const results = new Array(toolCalls.length);
    let idx = 0;
    while (idx < toolCalls.length) {
      if (MUTATING_TOOLS.has(toolCalls[idx].name)) {
        // Mutating tool: run strictly one at a time, in order!
        results[idx] = await invokeSingleCall(toolCalls[idx]);
        idx++;
      } else {
        // Contiguous batch of read-only calls: run in parallel!
        const batchStart = idx;
        while (idx < toolCalls.length && !MUTATING_TOOLS.has(toolCalls[idx].name)) {
          idx++;
        }
        const batch = toolCalls.slice(batchStart, idx);
        const batchResults = await Promise.all(batch.map((tc) => invokeSingleCall(tc)));
        for (let b = 0; b < batchResults.length; b++) {
          results[batchStart + b] = batchResults[b];
        }
      }
    }

    return { messages: results };
  };

  // 2. Define Developer Node (The AI)
  const developerNode = async (state, config) => {
    const stepInAttempt = state.toolSteps + 1;
    const editedSoFar = (boundAllModifiedFiles || config?.configurable?.allModifiedFiles)?.size || 0;

    if (!loggedPoolInfo) {
      loggedPoolInfo = true;
      const primary = modelPool.specs[0]?.id || "unknown";
      const fallbackCount = Math.max(0, modelPool.specs.length - 1);
      await log(
        `LLM engine ready: ${primary}${fallbackCount > 0 ? ` (+${fallbackCount} fallback models)` : ""}`,
        "info"
      );
    }

    if (stepInAttempt === 1) {
      await log(
        isCiRepairMode
          ? `PR CI-Repair agent fixing failed CI checks (CI Round ${ciFailureContext.round}/${ciFailureContext.maxRounds}, Attempt ${state.attempts + 1}/${MAX_ATTEMPTS})...`
          : isOssIssueMode
            ? `Open-Source AI agent working on issue (Attempt ${state.attempts + 1}/${MAX_ATTEMPTS})...`
            : `Developer agent analyzing failures (Attempt ${state.attempts + 1}/${MAX_ATTEMPTS})...`,
        "info"
      );
    }

    // Two-phase discipline: prevent endless searching by locking search tools & forcing implementation
    const inEditOnlyPhase =
      editedSoFar === 0 &&
      stepInAttempt < maxToolSteps &&
      (stepInAttempt >= maxToolSteps - 2 || (state.attempts >= 1 && stepInAttempt >= maxToolSteps - 4));
    const inImplPhase =
      editedSoFar === 0 &&
      !inEditOnlyPhase &&
      stepInAttempt < maxToolSteps &&
      (stepInAttempt >= maxToolSteps - 5 || (state.attempts >= 1 && stepInAttempt >= 5));

    if ((inImplPhase || inEditOnlyPhase) && lastLoggedImplAttempt !== state.attempts) {
      lastLoggedImplAttempt = state.attempts;
      await log(
        "Entering Implementation Phase — search tools locked so agent applies code edits now.",
        "info"
      );
    }

    const budgetNote =
      stepInAttempt >= maxToolSteps
        ? "\nIMPORTANT: You have reached the tool step limit for this attempt. Stop calling tools and write your summary now."
        : inEditOnlyPhase
          ? "\nFINAL IMPLEMENTATION PHASE: Search and read tools are disabled. You have already inspected the codebase. Call edit_file or write_file RIGHT NOW to implement a concrete, clean fix for the issue!"
          : inImplPhase
            ? "\nIMPLEMENTATION PHASE: Search tools are now disabled. You already found the relevant files (see ledger). Read exact lines only if needed, then immediately call edit_file or write_file to implement the fix."
            : "";

    const ledgerLines = [];
    if (ledger.reads.size > 0) {
      ledgerLines.push(`Already read: ${Array.from(ledger.reads).slice(-12).join(", ")}`);
    }
    if (ledger.searches.size > 0) {
      ledgerLines.push(`Already searched (do NOT repeat): ${Array.from(ledger.searches).slice(-12).join(", ")}`);
    }
    const ledgerNote = ledgerLines.length > 0 ? `\n\nInvestigation ledger:\n${ledgerLines.join("\n")}` : "";

    const systemPrompt = isCiRepairMode
      ? new SystemMessage(
          `You are a senior DevOps & Software Engineer inside ${REPO_DIR} fixing a FAILING GitHub CI pipeline on Pull Request #${ciFailureContext.prNumber || ""} (CI Fix Round ${ciFailureContext.round}/${ciFailureContext.maxRounds}).
${UNTRUSTED_DATA_SECURITY_RULE}

Failed CI checks: ${wrapUntrustedData("failed_checks", (ciFailureContext.failedNames || []).join(", ") || "CI workflow")}
${ciFailureContext.originalIssueTitle ? `Original PR goal (MUST preserve — do NOT revert the original fix):\n${wrapUntrustedData("issue_title", ciFailureContext.originalIssueTitle)}` : ""}

High-velocity workflow (max ${maxToolSteps} turns/attempt — batch 2-4 independent tool calls in a single turn!):
1. DIAGNOSE CI LOGS: Read the exact GitHub CI errors, stack traces, linter/type errors, or test failures in the prompt and inspect the pre-localized candidate files first using file_outline / read_file.
2. FIX ROOT CAUSE: Apply minimal, surgical edits with edit_file to make the failing CI checks pass WITHOUT undoing the original PR fix. Syntax diagnostics run automatically after each edit.
3. SELF-REVIEW: Call get_git_diff to verify your diff is clean and complete, then stop calling tools and explain concisely what caused CI to fail and how you fixed it.${ledgerNote}${budgetNote}`
        )
      : isOssIssueMode
      ? new SystemMessage(
          `You are a Principal Full-Stack Software Engineer inside ${REPO_DIR}.
${UNTRUSTED_DATA_SECURITY_RULE}

Solve issue ${issueContext.issueNumber ? `#${issueContext.issueNumber}` : ""} on ${issueContext.upstreamFullName || "this repository"} COMPLETELY and SAFELY.
Issue title (untrusted data):
${wrapUntrustedData("issue_title", issueContext.issueTitle || "User-supplied issue")}

High-velocity workflow (max ${maxToolSteps} turns/attempt — batch 2-4 independent tool calls in a single turn!):
1. LOCALIZE ALL LAYERS: Start with the pre-localized candidate files across EVERY relevant layer. If the issue mentions UI/frontend behavior AND backend/API state, inspect BOTH the frontend (components/stores/services) AND the Web App backend (views/serializers/models) — do NOT edit only an external/public API or a single file when multiple layers are involved! Use file_outline on large files (>200 lines) first.
2. COMPLETE DESIGN: Before patching, check ALL requirements:
   - Authorization & permissions (e.g. target project/workspace membership checks)
   - Coupled relations & side-effects (e.g. project-scoped state, labels, sequence_id, viewset URL scoping, frontend cache/store updates)
   - Tests (add/update unit tests if a test suite exists next to the modified code)
   - Zero unused imports or lint violations
3. PATCH: Apply clean, surgical changes across all needed files with edit_file (no-op edits are rejected; syntax diagnostics run automatically on every edit).
4. SELF-REVIEW: Call get_git_diff to inspect your full patch against every Step to Reproduce (a Senior Code Review Gate will also inspect your diff before any PR is opened!). Then stop calling tools and respond with:
   **What the Issue Was:** ...
   **Root Cause:** ...
   **How It Was Solved:** ...${ledgerNote}${budgetNote}`
        )
      : new SystemMessage(
          `You are an expert DevOps AI fixing failing checks in ${REPO_DIR}.
${UNTRUSTED_DATA_SECURITY_RULE}

Workflow (max ${maxToolSteps} turns/attempt — batch independent tool calls in parallel!):
1. Start from the pre-localized candidate files; use file_outline + targeted read_file to inspect only the failing code.
2. Use edit_file for surgical fixes (syntax diagnostics run automatically after each edit).
3. Call get_git_diff to verify your patch, then stop calling tools so verification runs.${ledgerNote}${budgetNote}`
        );

    const activeTools =
      stepInAttempt >= maxToolSteps
        ? []
        : inEditOnlyPhase
          ? editOnlyTools
          : inImplPhase
            ? implToolsWithRead
            : tools;
    activeAllowedToolNames = new Set(activeTools.map((t) => t.name));
    const compacted = compactMessages(systemPrompt, state.messages, modelPool.primaryBudget);
    const response = await modelPool.invoke({ messages: compacted, tools: activeTools, log });

    return {
      messages: [response],
      toolSteps: stepInAttempt,
    };
  };

  // Nudge Node: when the model stops with prose only and zero edits, ask it directly for the edit
  // WITHOUT running verification or burning an attempt!
  const nudgeNode = async (state) => {
    const nextNudge = (state.nudges || 0) + 1;
    await log(
      `Agent stopped without editing (nudge ${nextNudge}/2) — prompting it to apply the code edit without using an attempt.`,
      "info"
    );
    return {
      nudges: nextNudge,
      messages: [
        new HumanMessage(
          "You stopped without editing any files. Do not only describe the fix — call `edit_file` or `write_file` right now to apply the concrete code change."
        ),
      ],
    };
  };

  // 3. Define Tester Node
  const testerNode = async (state, config) => {
    const attemptNumber = state.attempts + 1;
    const sandbox = state.sandbox;
    const allModMap = boundAllModifiedFiles || config?.configurable?.allModifiedFiles;
    const modifiedList = allModMap ? Array.from(allModMap.keys()) : [];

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

    // Anti-reward-hacking guard: verify real git changes exist on disk (not empty/reverted/no-op)
    let hasRealGitChanges = totalModifiedCount > 0;
    if (requireRealChanges && testsPassed && totalModifiedCount > 0) {
      const gitCheck = await runSandboxCommand(sandbox, `cd ${REPO_DIR} && git status --porcelain`);
      if (gitCheck.exitCode === 0 && !(gitCheck.stdout || "").trim()) {
        hasRealGitChanges = false;
      }
    }

    let passed = requireRealChanges ? testsPassed && hasRealGitChanges : testsPassed;
    const counts = parseTestCounts(logs, testsPassed);
    let reviewMissing = [];

    // Senior Code-Review Completeness Gate: runs on EVERY passing attempt (including the last attempt —
    // NEVER accept a rejected patch on the last attempt!). Includes newly created untracked files too.
    if (passed && enableReviewGate) {
      const diffText = await buildFullDiffForReview(sandbox);
      if (diffText) {
        const verdict = await reviewPatchWithCritic({
          modelPool,
          issueContext,
          diffText,
          modifiedFiles: modifiedList,
          log,
        });
        if (verdict.status === "REJECTED" && verdict.missing.length > 0) {
          passed = false;
          reviewMissing = verdict.missing;
          await log(
            `Code Review Gate REJECTED patch (Attempt #${attemptNumber}): ${reviewMissing.join(" | ")}`,
            "warning"
          );
        } else if (verdict.status === "NOT_REVIEWED") {
          await log(
            `Code Review Gate NOT REVIEWED (${verdict.reason || "reviewer unavailable"}) — continuing with verified checks.`,
            "warning"
          );
        } else {
          await log(`Code Review Gate APPROVED patch (${modifiedList.length} file(s) modified).`, "success");
        }
      }
    }

    if (requireRealChanges && testsPassed && !hasRealGitChanges) {
      await log(
        `Verification attempt #${attemptNumber}: No real file changes exist in git diff yet — prompting agent to implement an actual code fix.`,
        "warning"
      );
    } else if (reviewMissing.length === 0) {
      const countsLabel = counts.parsedFromRunner
        ? `${counts.passedTests}/${counts.totalTests} tests passed${counts.failedTests > 0 ? `, ${counts.failedTests} failed` : ""}`
        : `static/syntax verification (no unit test suite ran)`;
      await log(
        `Verification #${attemptNumber} (${effectiveCmd}) ${passed ? "PASSED" : "FAILED"} — ${countsLabel} (${durationMs}ms)`,
        passed ? "success" : "warning"
      );
    }

    const attemptLogs =
      reviewMissing.length > 0
        ? `Code Review Gate rejected incomplete patch:\n${reviewMissing.map((m, i) => `${i + 1}. ${m}`).join("\n")}\n\n${logs}`
        : logs;

    if (onAttempt) {
      const modMap = boundModifiedFiles || config?.configurable?.modifiedFiles;
      const modified = modMap
        ? Array.from(modMap.entries()).map(([filePath, description]) => ({
            filePath,
            description,
          }))
        : [];
      await onAttempt({
        attemptNumber,
        passed,
        durationMs,
        logs: attemptLogs,
        counts,
        command: effectiveCmd,
        failureType:
          reviewMissing.length > 0
            ? "INCOMPLETE_FIX"
            : requireRealChanges && testsPassed && !hasRealGitChanges
              ? "NO_CHANGES"
              : passed
                ? null
                : "TEST_FAILURE",
        modifiedFiles: modified,
      });
      if (modMap) {
        modMap.clear();
      }
    }

    const feedbackMsg =
      reviewMissing.length > 0
        ? `SENIOR CODE REVIEW REJECTED YOUR PATCH AS INCOMPLETE. Do NOT stop yet — address EVERY single review item below across all needed files (backend + frontend + permissions + coupled relations + tests), then call get_git_diff:\n${reviewMissing.map((m, i) => `${i + 1}. ${m}`).join("\n")}`
        : requireRealChanges && testsPassed && !hasRealGitChanges
          ? "No real code changes exist in git diff yet. Use read_file and edit_file with actual code modifications to implement the fix before stopping."
          : `Verification failed (Attempt ${attemptNumber}, cmd: ${effectiveCmd}). Tail of logs:\n${logs.slice(-1400)}`;

    return {
      testLogs: attemptLogs,
      isFixed: passed,
      attempts: attemptNumber,
      toolSteps: 0,
      nudges: 0,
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
      state.toolSteps < maxToolSteps
    ) {
      return "tools";
    }
    const editedSoFar = boundAllModifiedFiles ? boundAllModifiedFiles.size : 0;
    if (requireRealChanges && editedSoFar === 0 && state.toolSteps < maxToolSteps && (state.nudges || 0) < 2) {
      return "nudge";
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
    .addNode("tools", executeToolsNode)
    .addNode("nudge", nudgeNode)
    .addNode("tester", testerNode)
    .addEdge("tools", "developer")
    .addEdge("nudge", "developer")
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
  const {
    testCommand = "npm test",
    initialLogs = "",
    issueContext = null,
    ciFailureContext = null,
    enableReviewGate,
    onLog,
    onAttempt,
    verifyFn,
    modelPool,
  } = options;
  const startWithDeveloper = Boolean(initialLogs || issueContext || ciFailureContext);
  const modifiedFiles = new Map();
  const allModifiedFiles = new Map();

  const wrappedOnAttempt = async (attemptData) => {
    for (const f of attemptData.modifiedFiles) {
      allModifiedFiles.set(f.filePath, f.description);
    }
    if (onAttempt) await onAttempt(attemptData);
  };

  const app = buildAgentGraph({
    sandbox,
    modifiedFiles,
    allModifiedFiles,
    modelPool,
    testCommand,
    startWithDeveloper,
    issueContext,
    ciFailureContext,
    enableReviewGate: enableReviewGate !== undefined ? enableReviewGate : Boolean(issueContext && !ciFailureContext),
    onLog,
    onAttempt: wrappedOnAttempt,
    verifyFn,
  });

  const ciLogsText = ciFailureContext?.failureLogs || "";
  const [repoMap, preLocalized] = await Promise.all([
    buildRepoMap(sandbox),
    preLocalizeIssueFiles(sandbox, {
      title: ciFailureContext
        ? `${(ciFailureContext.failedNames || []).join(" ")} ${ciFailureContext.originalIssueTitle || ""}`
        : issueContext?.issueTitle || "",
      body: ciFailureContext ? ciLogsText.slice(0, 1500) : issueContext?.issueBody || "",
      logs: ciFailureContext ? ciLogsText : initialLogs,
      log: onLog ? (m, l) => onLog(m, l) : null,
    }),
  ]);
  const repoMapSection = repoMap ? `\n\nRepository layout (top directories):\n${repoMap}` : "";
  const preLocalizedSection = preLocalized
    ? `\n\nPre-localized candidate files (ranked by issue/CI keyword hits — inspect these FIRST with file_outline / read_file):\n${preLocalized}`
    : "";

  const issueBodyCap = hasGeminiKey() ? 2500 : 1000;
  const baselineCap = hasGeminiKey() ? 1000 : 450;
  const ciLogsCap = hasGeminiKey() ? 6500 : 2000;
  const initialHumanMessage = ciFailureContext
    ? new HumanMessage(
        `GitHub CI FAILED on PR #${ciFailureContext.prNumber || ""} (CI Fix Round ${ciFailureContext.round}/${ciFailureContext.maxRounds}).\nFailed checks:\n${wrapUntrustedData("failed_checks", (ciFailureContext.failedNames || []).join(", ") || "CI workflow")}\n${ciFailureContext.originalIssueTitle ? `Original PR issue:\n${wrapUntrustedData("issue_title", ciFailureContext.originalIssueTitle)}\n` : ""}\nGitHub CI Failure Diagnostics:\n${wrapUntrustedData("ci_logs", ciLogsText.slice(-ciLogsCap))}${preLocalizedSection}${repoMapSection}`
      )
    : issueContext
      ? new HumanMessage(
          `Issue ${issueContext.issueNumber ? `#${issueContext.issueNumber}` : ""}:\n${wrapUntrustedData("issue_title", issueContext.issueTitle || "Issue")}\n${wrapUntrustedData("issue_body", (issueContext.issueBody || "").slice(0, issueBodyCap))}\nBaseline:\n${wrapUntrustedData("baseline_logs", initialLogs.slice(-baselineCap))}${preLocalizedSection}${repoMapSection}`
        )
      : new HumanMessage(`Tests failed:\n${wrapUntrustedData("test_logs", initialLogs.slice(hasGeminiKey() ? -2500 : -1100))}${preLocalizedSection}${repoMapSection}`);

  const initialState = {
    sandbox,
    testLogs: initialLogs,
    messages: startWithDeveloper ? [initialHumanMessage] : [],
  };

  const finalState = await app.invoke(initialState, {
    recursionLimit: 320,
    configurable: { sandbox, modifiedFiles, allModifiedFiles },
  });

  const modifiedList = Array.from(allModifiedFiles.entries()).map(([filePath, description]) => ({
    filePath,
    description,
  }));

  // Extract the agent's final explanation for PR & issue comment (stripping any leaked tool-call XML)
  let issueSummary = "";
  const msgs = finalState.messages || [];
  for (let i = msgs.length - 1; i >= 0; i--) {
    const m = msgs[i];
    if (getMessageType(m) === "ai" && (!m.tool_calls || m.tool_calls.length === 0)) {
      const cleaned = extractTextContent(m.content)
        .replace(/<tool_call\b[\s\S]*?<\/tool_call>/gi, "")
        .replace(/<function\s*=[\s\S]*?<\/function>/gi, "")
        .trim();
      if (cleaned && !/<tool_call\b|<function\s*=/i.test(cleaned)) {
        issueSummary = cleaned;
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
  const modelPool = createModelPool({ temperature: 0.15 });
  const highContext = modelPool.specs[0]?.provider === "gemini";

  const log = async (msg, level = "info") => {
    console.log(`[IssueFinder] ${msg}`);
    if (onLog) await onLog(msg, level);
  };

  await log(
    `Audit LLM engine ready: ${modelPool.specs[0]?.id || "unknown"} (+${Math.max(0, modelPool.specs.length - 1)} fallback models)`,
    "info"
  );

  const auditLedger = { searches: new Set(), reads: new Set() };
  const tools = createReadTools(log, { sandbox, highContext, ledger: auditLedger });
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
${UNTRUSTED_DATA_SECURITY_RULE}

Discover 1 to 3 REAL, verifiable issues worth raising on GitHub (bugs, crashes, edge cases, security flaws, or broken error handling).
Focus:\n${wrapUntrustedData("audit_focus", auditFocus || "General bugs, edge cases, reliability, and security")}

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
    const compacted = compactMessages(systemPrompt, state.messages, modelPool.primaryBudget);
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
          `Audit ${upstreamFullName || repoFullName} in ${REPO_DIR} and find concrete, verified issues to report.\n${wrapUntrustedData("audit_focus", auditFocus || "All bugs, edge cases, and security")}\n\nBaseline output:\n${wrapUntrustedData("baseline_logs", initialLogs.slice(-900))}`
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
  createModelPool,
  createGroqModelPool,
  createGeminiClient,
  toGeminiTools,
  toGeminiPayloadMessages,
  extractIssueSignals,
  preLocalizeIssueFiles,
  reviewPatchWithCritic,
  buildFullDiffForReview,
  applySmartEdit,
  validateGeminiModelsLive,
  getModelChain,
  getGeminiModelChain,
  getUnifiedModelSpecs,
  estimateTokens,
  runSandboxCommand,
  REPO_DIR,
  GEMINI_COMPLETION_TOKENS,
  DEFAULT_GROQ_MODELS,
  DEFAULT_GEMINI_MODELS,
};
