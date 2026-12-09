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

const buildAgentGraph = ({ testCommand, startWithDeveloper, onLog, onAttempt }) => {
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
    description: "Overwrites a file with new code to fix a bug",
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
      await log(`Modified file: ${path}${reason ? ` (${reason})` : ""}`, "info");
      return `Successfully wrote to ${path}`;
    },
  });

  const runCommandTool = new DynamicStructuredTool({
    name: "run_command",
    description: `Run a shell command inside ${REPO_DIR} (e.g., targeted test, linter, or git diff)`,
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
    await log(`Developer agent analyzing failures (Attempt ${state.attempts + 1}/${MAX_ATTEMPTS})...`, "info");

    const model = new ChatGroq({
      model: process.env.GROQ_MODEL || "openai/gpt-oss-20b",
      temperature: 0.2,
    }).bindTools(tools);

    const systemPrompt = new SystemMessage(
      `You are an expert DevOps AI. The tests in ${REPO_DIR} are failing.
Read the test logs carefully.
Use your tools (list_directory, read_file, write_file, run_command) to explore the codebase, read files, and write minimal, accurate fixes.
When you believe the issue is fixed, stop calling tools so the test suite can run and verify.
Current Test Logs:\n${state.testLogs.slice(-2000)}`
    );

    const recentMessages = state.messages.length > 10 ? state.messages.slice(-10) : state.messages;

    let response;
    for (let retry = 0; retry < 3; retry++) {
      try {
        response = await model.invoke([systemPrompt, ...recentMessages]);
        break;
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

    return { messages: [response] };
  };

  // 3. Define Tester Node
  const testerNode = async (state, config) => {
    const attemptNumber = state.attempts + 1;
    await log(`Running test suite (${testCommand}) — Attempt ${attemptNumber}...`, "info");
    const sandbox = state.sandbox;

    const startTime = Date.now();
    const execution = await runSandboxCommand(sandbox, `cd ${REPO_DIR} && ${testCommand}`);
    const durationMs = Date.now() - startTime;

    const logs = `${execution.stdout || ""}\n${execution.stderr || ""}`.trim();
    const passed = execution.exitCode === 0;
    const counts = parseTestCounts(logs, passed);

    await log(
      `Test run #${attemptNumber} ${passed ? "PASSED" : "FAILED"} (${counts.passedTests}/${counts.totalTests} passed, ${durationMs}ms)`,
      passed ? "success" : "warning"
    );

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

    return {
      testLogs: logs,
      isFixed: passed,
      attempts: attemptNumber,
      messages: !passed
        ? [new HumanMessage(`Tests failed (Attempt ${attemptNumber}). Logs:\n${logs.slice(-2000)}`)]
        : [],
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
 */
const runAgent = async (sandbox, options = {}) => {
  const { testCommand = "npm test", initialLogs = "", onLog, onAttempt } = options;
  const startWithDeveloper = Boolean(initialLogs);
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
    onLog,
    onAttempt: wrappedOnAttempt,
  });

  const initialState = {
    sandbox,
    testLogs: initialLogs,
    messages: startWithDeveloper
      ? [new HumanMessage(`Initial tests failed. Logs:\n${initialLogs.slice(-2000)}`)]
      : [],
  };

  const finalState = await app.invoke(initialState, {
    recursionLimit: 80,
    configurable: { sandbox, modifiedFiles },
  });

  return {
    ...finalState,
    modifiedFiles: Array.from(allModifiedFiles.entries()).map(([filePath, description]) => ({
      filePath,
      description,
    })),
  };
};

module.exports = { runAgent, parseTestCounts, runSandboxCommand, REPO_DIR };
