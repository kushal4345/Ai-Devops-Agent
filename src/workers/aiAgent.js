const { StateGraph, END, START } = require("@langchain/langgraph");
const { ChatGroq } = require("@langchain/groq");
const { DynamicStructuredTool } = require("@langchain/core/tools");
const { ToolNode } = require("@langchain/langgraph/prebuilt");
const { z } = require("zod");
const { HumanMessage, SystemMessage } = require("@langchain/core/messages");

const MAX_ATTEMPTS = 5;
const REPO_DIR = "/home/user/repo";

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

const invokeModelWithRetry = async (model, messages, log) => {
  for (let retry = 0; retry < 3; retry++) {
    try {
      return await model.invoke(messages);
    } catch (err) {
      const msg = err?.message || "";
      if ((err?.status === 429 || msg.includes("429") || msg.includes("rate_limit_exceeded")) && retry < 2) {
        const match = msg.match(/try again in ([\d.]+)s/i);
        const waitMs = Math.min(Math.ceil((match ? parseFloat(match[1]) : 15) * 1000) + 1000, 30000);
        await log(`Groq rate limit hit — waiting ${Math.round(waitMs / 1000)}s before retrying...`, "warning");
        await new Promise((r) => setTimeout(r, waitMs));
        continue;
      }
      throw err;
    }
  }
  throw new Error("Model invocation failed after retries.");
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
  sandbox: {
    value: (x) => x,
  },
};

const buildAgentGraph = ({ testCommand, startWithDeveloper, issueContext, onLog, onAttempt }) => {
  const isOssIssueMode = Boolean(issueContext);

  const log = async (msg, level = "info") => {
    console.log(`[AIAgent] ${msg}`);
    if (onLog) await onLog(msg, level);
  };

  // 1. Define Tools
  const readDirTool = new DynamicStructuredTool({
    name: "list_directory",
    description: "List files in a directory to explore the codebase",
    schema: z.object({ path: z.string().default(REPO_DIR) }),
    func: async ({ path }, config) => {
      const sandbox = config.configurable.sandbox;
      const result = await runSandboxCommand(sandbox, `ls -la "${path}"`);
      const out = result.stdout || result.stderr || "(empty directory)";
      return out.slice(0, 3000);
    },
  });

  const readFileTool = new DynamicStructuredTool({
    name: "read_file",
    description: "Read the contents of a file to understand the code",
    schema: z.object({ path: z.string() }),
    func: async ({ path }, config) => {
      const sandbox = config.configurable.sandbox;
      const result = await runSandboxCommand(sandbox, `cat "${path}"`);
      const out = result.stdout || result.stderr || "(empty file)";
      return out.slice(0, 6000);
    },
  });

  const writeFileTool = new DynamicStructuredTool({
    name: "write_file",
    description: "Overwrites a file with new code to fix a bug or implement an issue fix",
    schema: z.object({
      path: z.string(),
      content: z.string(),
      reason: z.string().optional().describe("Short explanation of why this file was changed"),
    }),
    func: async ({ path, content, reason }, config) => {
      const sandbox = config.configurable.sandbox;
      await sandbox.files.write(path, content);
      if (config.configurable.modifiedFiles) {
        config.configurable.modifiedFiles.set(path, reason || "AI code fix");
      }
      if (config.configurable.allModifiedFiles) {
        config.configurable.allModifiedFiles.set(path, reason || "AI code fix");
      }
      await log(`Modified file: ${path}${reason ? ` (${reason})` : ""}`, "info");
      return `Successfully wrote to ${path}`;
    },
  });

  const runCommandTool = new DynamicStructuredTool({
    name: "run_command",
    description: `Run a shell command inside ${REPO_DIR} (e.g., grep, find, targeted test, linter, or git diff)`,
    schema: z.object({ command: z.string() }),
    func: async ({ command }, config) => {
      const sandbox = config.configurable.sandbox;
      const result = await runSandboxCommand(sandbox, `cd ${REPO_DIR} && ${command}`);
      const output = `${result.stdout || ""}\n${result.stderr || ""}`.trim();
      return output.slice(0, 4000) || `Command exited with code ${result.exitCode}`;
    },
  });

  const tools = [readDirTool, readFileTool, writeFileTool, runCommandTool];
  const toolNode = new ToolNode(tools);

  // 2. Define Developer Node (The AI)
  const developerNode = async (state) => {
    await log(
      isOssIssueMode
        ? `Open-Source AI agent working on issue (Attempt ${state.attempts + 1}/${MAX_ATTEMPTS})...`
        : `Developer agent analyzing failures (Attempt ${state.attempts + 1}/${MAX_ATTEMPTS})...`,
      "info"
    );

    const model = new ChatGroq({
      model: process.env.GROQ_MODEL || "openai/gpt-oss-20b",
      temperature: 0.2,
    }).bindTools(tools);

    const systemPrompt = isOssIssueMode
      ? new SystemMessage(
          `You are an expert Open-Source Software Engineer working inside ${REPO_DIR}.
Your goal is to accurately solve the following GitHub issue on ${issueContext.upstreamFullName || "this repository"}:

Issue ${issueContext.issueNumber ? `#${issueContext.issueNumber}` : ""}: ${issueContext.issueTitle || "User-supplied issue"}
Description:
${(issueContext.issueBody || "No additional description provided.").slice(0, 3500)}

Instructions:
1. Use list_directory, read_file, and run_command (e.g. grep/find) to inspect the codebase and locate the exact root cause.
2. Implement a clean, minimal, idiomatic fix using write_file. Add or update unit tests if the repo has tests.
3. Do NOT leave the repository unchanged — you must actually apply the fix with write_file before stopping.
4. When your fix is ready, stop calling tools and provide a clear summary with these exact headings:
   **What the Issue Was:** ...
   **Root Cause:** ...
   **How It Was Solved:** ...

Latest test / build output:
${state.testLogs.slice(-2000)}`
        )
      : new SystemMessage(
          `You are an expert DevOps AI. The tests in ${REPO_DIR} are failing.
Read the test logs carefully.
Use your tools (list_directory, read_file, write_file, run_command) to explore the codebase, read files, and write minimal, accurate fixes.
When you believe the issue is fixed, stop calling tools so the test suite can run and verify.
Current Test Logs:\n${state.testLogs.slice(-2000)}`
        );

    const recentMessages = state.messages.length > 10 ? state.messages.slice(-10) : state.messages;
    const response = await invokeModelWithRetry(model, [systemPrompt, ...recentMessages], log);

    return { messages: [response] };
  };

  // 3. Define Tester Node
  const testerNode = async (state, config) => {
    const attemptNumber = state.attempts + 1;
    await log(`Running verification suite (${testCommand}) — Attempt ${attemptNumber}...`, "info");
    const sandbox = state.sandbox;

    const startTime = Date.now();
    const execution = await runSandboxCommand(sandbox, `cd ${REPO_DIR} && ${testCommand}`);
    const durationMs = Date.now() - startTime;

    const logs = `${execution.stdout || ""}\n${execution.stderr || ""}`.trim();
    const testsPassed = execution.exitCode === 0;
    const totalModifiedCount = config?.configurable?.allModifiedFiles?.size || 0;
    const passed = isOssIssueMode ? testsPassed && totalModifiedCount > 0 : testsPassed;
    const counts = parseTestCounts(logs, testsPassed);

    if (isOssIssueMode && testsPassed && totalModifiedCount === 0) {
      await log(
        `Verification attempt #${attemptNumber}: Tests pass, but no files were modified yet — prompting agent to implement the issue fix.`,
        "warning"
      );
    } else {
      await log(
        `Test run #${attemptNumber} ${passed ? "PASSED" : "FAILED"} (${counts.passedTests}/${counts.totalTests} passed, ${durationMs}ms)`,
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
        ? "You have not modified any files yet. Please use write_file to implement the fix for the GitHub issue before stopping."
        : `Tests failed (Attempt ${attemptNumber}). Logs:\n${logs.slice(-2000)}`;

    return {
      testLogs: logs,
      isFixed: passed,
      attempts: attemptNumber,
      messages: !passed ? [new HumanMessage(feedbackMsg)] : [],
    };
  };

  // 4. Define Routing Logic
  const shouldContinue = (state) => {
    const lastMessage = state.messages[state.messages.length - 1];
    if (lastMessage && lastMessage.tool_calls && lastMessage.tool_calls.length > 0) {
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
  const { testCommand = "npm test", initialLogs = "", issueContext = null, onLog, onAttempt } = options;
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
  });

  const initialHumanMessage = issueContext
    ? new HumanMessage(
        `Please solve issue ${issueContext.issueNumber ? `#${issueContext.issueNumber}` : ""}: "${issueContext.issueTitle || "Issue"}".\n\nDescription:\n${(issueContext.issueBody || "").slice(0, 3000)}\n\nBaseline test output:\n${initialLogs.slice(-1200)}`
      )
    : new HumanMessage(`Initial tests failed. Logs:\n${initialLogs.slice(-2000)}`);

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
    if (m?._getType?.() === "ai" && (!m.tool_calls || m.tool_calls.length === 0)) {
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

  const log = async (msg, level = "info") => {
    console.log(`[IssueFinder] ${msg}`);
    if (onLog) await onLog(msg, level);
  };

  const readDirTool = new DynamicStructuredTool({
    name: "list_directory",
    description: "List files in a directory to explore the codebase",
    schema: z.object({ path: z.string().default(REPO_DIR) }),
    func: async ({ path }, config) => {
      const sb = config.configurable.sandbox;
      const result = await runSandboxCommand(sb, `ls -la "${path}"`);
      return (result.stdout || result.stderr || "(empty directory)").slice(0, 3000);
    },
  });

  const readFileTool = new DynamicStructuredTool({
    name: "read_file",
    description: "Read the contents of a file to inspect code for real bugs or vulnerabilities",
    schema: z.object({ path: z.string() }),
    func: async ({ path }, config) => {
      const sb = config.configurable.sandbox;
      const result = await runSandboxCommand(sb, `cat -n "${path}"`);
      return (result.stdout || result.stderr || "(empty file)").slice(0, 6000);
    },
  });

  const runCommandTool = new DynamicStructuredTool({
    name: "run_command",
    description: `Run a read-only inspection command inside ${REPO_DIR} (e.g., find, grep, git status)`,
    schema: z.object({ command: z.string() }),
    func: async ({ command }, config) => {
      const sb = config.configurable.sandbox;
      const result = await runSandboxCommand(sb, `cd ${REPO_DIR} && ${command}`);
      const output = `${result.stdout || ""}\n${result.stderr || ""}`.trim();
      return output.slice(0, 4000) || `Command exited with code ${result.exitCode}`;
    },
  });

  const tools = [readDirTool, readFileTool, runCommandTool];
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

    const model = new ChatGroq({
      model: process.env.GROQ_MODEL || "openai/gpt-oss-20b",
      temperature: 0.15,
    }).bindTools(step >= 10 ? [] : tools);

    const systemPrompt = new SystemMessage(
      `You are a senior open-source security & reliability auditor inspecting ${upstreamFullName || repoFullName} in ${REPO_DIR}.
Your job is to discover 1 to 3 REAL, concrete, verifiable issues worth raising on GitHub (bugs, crashes, edge cases, security flaws, broken error handling, or failing tests).

Focus area requested by user: ${auditFocus || "General bugs, edge cases, reliability, and security"}

Rules:
- ALWAYS inspect actual source files with list_directory, read_file, or run_command before reporting anything. Never hallucinate file paths or line numbers.
- Only report genuine, high-signal issues that maintainers would appreciate — skip trivial nitpicks or formatting preferences.
- Once you have inspected the key files (usually 3–7 tool calls), STOP calling tools and output ONLY a valid JSON array (no extra prose) matching this exact schema:
[
  {
    "title": "Short, clear GitHub issue title",
    "severity": "high" | "medium" | "low",
    "category": "bug" | "security" | "edge-case" | "performance" | "reliability",
    "files": ["relative/path/to/file.js"],
    "summary": "Clear explanation of what the issue is and why it occurs",
    "reproduction": "Concrete steps or code snippet showing the bug",
    "suggestedFix": "Clear recommended fix",
    "body": "Well-structured GitHub Markdown issue body with Summary, Affected Code, Impact/Reproduction, and Suggested Fix",
    "labels": ["bug"]
  }
]

Baseline check output:
${initialLogs.slice(-1500)}`
    );

    const recentMessages = state.messages.length > 12 ? state.messages.slice(-12) : state.messages;
    const response = await invokeModelWithRetry(model, [systemPrompt, ...recentMessages], log);

    return {
      messages: [response],
      steps: step,
    };
  };

  const shouldContinue = (state) => {
    const lastMessage = state.messages[state.messages.length - 1];
    if (lastMessage && lastMessage.tool_calls && lastMessage.tool_calls.length > 0 && state.steps < 12) {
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
          `Audit ${upstreamFullName || repoFullName} in ${REPO_DIR} and find concrete, verified issues to report. Focus: ${auditFocus || "All bugs, edge cases, and security"}.`
        ),
      ],
    },
    {
      recursionLimit: 40,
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
  runSandboxCommand,
  REPO_DIR,
};
