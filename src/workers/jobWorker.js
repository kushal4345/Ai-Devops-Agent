const { Worker } = require('bullmq');
const { redisConnection } = require('./jobQueue');
const prisma = require('../utils/prismaClient');
const { Sandbox } = require('@e2b/code-interpreter');
const { runAgent, parseTestCounts, runSandboxCommand, REPO_DIR } = require('./aiAgent');
const { createPullRequest } = require('../services/githubService');

const LOG_TTL_SECONDS = 60 * 60 * 24; // 24 hours

const appendJobLog = async (jobId, message, level = 'info') => {
  try {
    const entry = JSON.stringify({
      timestamp: new Date().toISOString(),
      level,
      message,
    });
    const key = `job:${jobId}:logs`;
    await redisConnection.rpush(key, entry);
    await redisConnection.expire(key, LOG_TTL_SECONDS);
  } catch (err) {
    console.error(`[JobWorker] Failed to write Redis log for ${jobId}:`, err.message);
  }
};

const detectProjectCommands = async (sandbox) => {
  const check = await runSandboxCommand(
    sandbox,
    `cd ${REPO_DIR} && ls -1 package.json requirements.txt pyproject.toml go.mod 2>/dev/null || true`
  );
  const files = (check.stdout || '').split('\n').map((f) => f.trim());

  if (files.includes('package.json')) {
    const pkgCheck = await runSandboxCommand(
      sandbox,
      `node -e "const p=require('${REPO_DIR}/package.json'); console.log(JSON.stringify({hasTest: !!(p.scripts && p.scripts.test && !p.scripts.test.includes('no test specified')), hasBuild: !!(p.scripts && p.scripts.build)}))"`
    );
    let info = { hasTest: false, hasBuild: false };
    try {
      info = JSON.parse((pkgCheck.stdout || '').trim());
    } catch { }

    if (info.hasTest) {
      return { language: 'Node.js', installCmd: 'npm install', testCmd: 'CI=true npm test', hasTests: true };
    }
    if (info.hasBuild) {
      return { language: 'Node.js', installCmd: 'npm install', testCmd: 'npm run build', hasTests: false };
    }
    return {
      language: 'Node.js',
      installCmd: 'npm install',
      testCmd: 'find . -maxdepth 3 -name "*.js" -not -path "./node_modules/*" -exec node --check {} +',
      hasTests: false,
    };
  }
  if (files.includes('requirements.txt') || files.includes('pyproject.toml')) {
    const installCmd = files.includes('requirements.txt') ? 'pip install -r requirements.txt' : 'pip install -e .';
    return { language: 'Python', installCmd, testCmd: 'pytest' };
  }
  if (files.includes('go.mod')) {
    return { language: 'Go', installCmd: 'go mod download', testCmd: 'go test ./...' };
  }
  return { language: 'Node.js', installCmd: 'npm install', testCmd: 'npm test' };
};

const jobWorker = new Worker(
  'JobQueue',
  async (job) => {
    const { jobId, repositoryId, branch } = job.data;

    console.log(`[JobWorker] Picked up job ${jobId} for repo ${repositoryId} on branch ${branch}`);
    await appendJobLog(jobId, `Picked up job for branch "${branch}".`);

    try {
      await prisma.job.update({
        where: { id: jobId },
        data: { status: 'CLONING', startedAt: new Date() },
      });

      const repo = await prisma.repository.findUnique({
        where: { id: repositoryId },
        include: {
          user: { select: { githubAccessToken: true, username: true } },
        },
      });

      if (!repo) {
        throw new Error(`Repository ${repositoryId} not found.`);
      }

      const token = repo.user?.githubAccessToken;
      const encodedFullName = repo.fullName.split('/').map(encodeURIComponent).join('/');
      const cloneUrl = token
        ? `https://x-access-token:${token}@github.com/${encodedFullName}.git`
        : `${encodeURI(repo.htmlUrl)}.git`;

      await appendJobLog(jobId, `Initializing E2B Cloud Sandbox for ${repo.fullName}...`);
      const sandbox = await Sandbox.create();

      try {
        await appendJobLog(jobId, `Cloning ${repo.fullName} (branch: ${branch})...`);
        const cloneRes = await runSandboxCommand(
          sandbox,
          `git clone --branch "${branch}" --single-branch "${cloneUrl}" ${REPO_DIR}`
        );
        if (cloneRes.exitCode !== 0) {
          const safeErr = (cloneRes.stderr || cloneRes.stdout || 'Unknown git clone error').replace(
            /x-access-token:[^@]+@/g,
            'x-access-token:***@'
          );
          throw new Error(`Git clone failed: ${safeErr}`);
        }

        await prisma.job.update({
          where: { id: jobId },
          data: { status: 'ANALYZING' },
        });
        const { language, installCmd, testCmd, hasTests = true } = await detectProjectCommands(sandbox);
        await appendJobLog(
          jobId,
          `Detected ${language} project${hasTests ? '' : ' (no test suite found — running build/syntax check)'}. Installing dependencies (${installCmd})...`
        );

        const installRes = await runSandboxCommand(sandbox, `cd ${REPO_DIR} && ${installCmd}`);
        if (installRes.exitCode !== 0) {
          await appendJobLog(jobId, `Dependency install warning: ${(installRes.stderr || '').slice(0, 300)}`, 'warning');
        }

        await prisma.job.update({
          where: { id: jobId },
          data: { status: 'TESTING' },
        });
        await appendJobLog(jobId, `Running initial test suite (${testCmd})...`);

        const startTime = Date.now();
        const execution = await runSandboxCommand(sandbox, `cd ${REPO_DIR} && ${testCmd}`);
        const durationMs = Date.now() - startTime;
        const initialLogs = `${execution.stdout || ''}\n${execution.stderr || ''}`.trim();
        let isFixed = execution.exitCode === 0;
        const initialCounts = parseTestCounts(initialLogs, isFixed);

        // Record initial attempt + test run in PostgreSQL
        await prisma.jobAttempt.create({
          data: {
            jobId,
            attemptNumber: 1,
            status: isFixed ? 'SUCCESS' : 'FAILED',
            failureType: isFixed ? null : 'TEST_FAILURE',
            errorSummary: isFixed ? null : initialLogs.slice(-1000),
            completedAt: new Date(),
            testRuns: {
              create: {
                totalTests: initialCounts.totalTests,
                passedTests: initialCounts.passedTests,
                failedTests: initialCounts.failedTests,
                skippedTests: initialCounts.skippedTests,
                durationMs,
                status: isFixed ? 'PASSED' : 'FAILED',
              },
            },
          },
        });

        await prisma.job.update({
          where: { id: jobId },
          data: { attemptCount: 1 },
        });

        await appendJobLog(
          jobId,
          `Initial tests ${isFixed ? 'PASSED' : 'FAILED'} (${initialCounts.passedTests}/${initialCounts.totalTests} passed, ${durationMs}ms).`,
          isFixed ? 'success' : 'warning'
        );

        let modifiedFiles = [];

        if (!isFixed) {
          await prisma.job.update({
            where: { id: jobId },
            data: { status: 'FIXING' },
          });
          await appendJobLog(jobId, 'Invoking LangGraph AI Agent to diagnose and fix failures...', 'warning');

          let attemptOffset = 1;
          const finalState = await runAgent(sandbox, {
            testCommand: testCmd,
            initialLogs,
            onLog: (msg, level) => appendJobLog(jobId, msg, level),
            onAttempt: async ({ attemptNumber, passed, durationMs: runMs, logs, counts, modifiedFiles: files }) => {
              const dbAttemptNumber = attemptOffset + attemptNumber;
              await prisma.jobAttempt.create({
                data: {
                  jobId,
                  attemptNumber: dbAttemptNumber,
                  status: passed ? 'SUCCESS' : 'FAILED',
                  failureType: passed ? null : 'TEST_FAILURE',
                  errorSummary: passed ? null : logs.slice(-1000),
                  completedAt: new Date(),
                  testRuns: {
                    create: {
                      totalTests: counts.totalTests,
                      passedTests: counts.passedTests,
                      failedTests: counts.failedTests,
                      skippedTests: counts.skippedTests,
                      durationMs: runMs,
                      status: passed ? 'PASSED' : 'FAILED',
                    },
                  },
                  aiFixes: {
                    create: files.map((f) => ({
                      filePath: f.filePath,
                      description: f.description,
                      status: passed ? 'APPLIED' : 'FAILED',
                    })),
                  },
                },
              });

              await prisma.job.update({
                where: { id: jobId },
                data: { attemptCount: dbAttemptNumber },
              });
            },
          });

          isFixed = finalState.isFixed;
          modifiedFiles = finalState.modifiedFiles || [];
        }

        if (!isFixed) {
          throw new Error('AI failed to fix tests after maximum attempts.');
        }

        // Commit, push, and open PR if fixes were applied and GitHub token is present
        if (modifiedFiles.length > 0 && token) {
          await prisma.job.update({
            where: { id: jobId },
            data: { status: 'VERIFYING' },
          });

          const fixBranch = `autoops/fix-${jobId.slice(0, 8)}`;
          await appendJobLog(jobId, `Committing fixes to branch "${fixBranch}" and opening Pull Request...`);

          await runSandboxCommand(
            sandbox,
            `cd ${REPO_DIR} && git config user.name "AutoOps AI" && git config user.email "autoops@antigravity.dev"`
          );
          await runSandboxCommand(sandbox, `cd ${REPO_DIR} && git checkout -b "${fixBranch}"`);
          await runSandboxCommand(sandbox, `cd ${REPO_DIR} && git add -A`);

          const commitRes = await runSandboxCommand(
            sandbox,
            `cd ${REPO_DIR} && git commit -m "fix: resolve failing tests via AutoOps AI"`
          );

          if (commitRes.exitCode === 0) {
            const shaRes = await runSandboxCommand(sandbox, `cd ${REPO_DIR} && git rev-parse HEAD`);
            const commitSha = (shaRes.stdout || '').trim();

            const pushRes = await runSandboxCommand(sandbox, `cd ${REPO_DIR} && git push origin "${fixBranch}"`);
            if (pushRes.exitCode === 0) {
              const [owner, repoName] = repo.fullName.split('/');
              const fileList = modifiedFiles.map((f) => `- \`${f.filePath}\`: ${f.description}`).join('\n');
              const pr = await createPullRequest({
                token,
                owner,
                repo: repoName,
                title: `fix: AutoOps AI test fixes (${branch})`,
                body: `Automated test fixes generated by AutoOps AI for job \`${jobId}\`.\n\n### Modified Files\n${fileList}`,
                head: fixBranch,
                base: branch,
              });

              await prisma.aIFix.updateMany({
                where: { jobAttempt: { jobId }, commitSha: null },
                data: { commitSha },
              });

              await appendJobLog(jobId, `Pull Request created: ${pr.html_url}`, 'success');
            } else {
              await appendJobLog(jobId, `Warning: Could not push fix branch (${pushRes.stderr})`, 'warning');
            }
          }
        }

        await appendJobLog(jobId, 'Tests passed! Job completed successfully.', 'success');
      } finally {
        await sandbox.kill();
      }

      await prisma.job.update({
        where: { id: jobId },
        data: { status: 'SUCCESS', completedAt: new Date() },
      });

      console.log(`[JobWorker] Job ${jobId} completed successfully!`);
    } catch (err) {
      console.error(`[JobWorker] Job ${jobId} failed: ${err.message}`);
      await appendJobLog(jobId, `Pipeline failed: ${err.message}`, 'error');

      await prisma.job.update({
        where: { id: jobId },
        data: { status: 'FAILED', completedAt: new Date() },
      });

      throw err;
    }
  },
  { connection: redisConnection }
);

jobWorker.on('completed', (job) => {
  console.log(`[JobWorker] Job ${job.id} finished successfully!`);
});

jobWorker.on('failed', (job, err) => {
  console.error(`[JobWorker] Job ${job.id} failed: ${err.message}`);
});

module.exports = { jobWorker, detectProjectCommands, appendJobLog };
