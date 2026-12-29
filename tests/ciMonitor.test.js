const { watchAndFixPullRequestCI } = require('../src/workers/ciMonitor');

const makeMockSandbox = (shaSequence = []) => {
  let shaIdx = 0;
  const commands = [];
  return {
    commandsLog: commands,
    commands: {
      run: jest.fn(async (cmd) => {
        commands.push(cmd);
        if (cmd.includes('git rev-parse HEAD')) {
          const sha = shaSequence[Math.min(shaIdx, shaSequence.length - 1)] || `sha_fix_${shaIdx + 1}`;
          shaIdx += 1;
          return { exitCode: 0, stdout: `${sha}\n`, stderr: '' };
        }
        return { exitCode: 0, stdout: 'ok', stderr: '' };
      }),
    },
  };
};

const makeMockPrisma = () => ({
  job: { update: jest.fn().mockResolvedValue({}) },
  jobAttempt: { create: jest.fn().mockResolvedValue({}) },
  aIFix: { updateMany: jest.fn().mockResolvedValue({}) },
  cIRun: { upsert: jest.fn().mockResolvedValue({}) },
});

describe('PR CI Watch & Auto-Fix Loop (ciMonitor)', () => {
  test('succeeds immediately when PR CI passes on first check (0 fix rounds)', async () => {
    const sandbox = makeMockSandbox();
    const prisma = makeMockPrisma();
    const runAgent = jest.fn();
    const logs = [];

    const githubService = {
      getCombinedCIStatus: jest
        .fn()
        .mockResolvedValueOnce({
          state: 'PENDING',
          workflowRuns: [{ id: 1001, name: 'CI', status: 'in_progress', conclusion: null, head_branch: 'autoops/fix-1' }],
          checkRuns: [],
          commitStatuses: [],
          failedWorkflowRuns: [],
          failedCheckRuns: [],
          failedStatuses: [],
          pendingCount: 1,
          totalCount: 1,
        })
        .mockResolvedValueOnce({
          state: 'SUCCESS',
          workflowRuns: [{ id: 1001, name: 'CI', status: 'completed', conclusion: 'success', head_branch: 'autoops/fix-1' }],
          checkRuns: [],
          commitStatuses: [],
          failedWorkflowRuns: [],
          failedCheckRuns: [],
          failedStatuses: [],
          pendingCount: 0,
          totalCount: 1,
        }),
      getCIFailureDetails: jest.fn(),
      createIssueComment: jest.fn(),
    };

    const result = await watchAndFixPullRequestCI({
      sandbox,
      jobId: 'job-1',
      token: 'gho_test',
      prOwner: 'acme',
      prRepoName: 'app',
      prNumber: 42,
      prUrl: 'https://github.com/acme/app/pull/42',
      fixBranch: 'autoops/fix-1',
      initialSha: 'sha_initial_000',
      testCmd: 'npm test',
      log: async (m, l) => logs.push({ m, l }),
      prisma,
      githubService,
      runAgent,
      sleep: async () => {},
      pollIntervalMs: 10,
      stabilityWindowMs: 0,
      initialAppearTimeoutMs: 50,
    });

    expect(result).toEqual({
      ciPassed: true,
      ciState: 'CI_PASSED',
      roundsUsed: 0,
      finalSha: 'sha_initial_000',
    });
    expect(runAgent).not.toHaveBeenCalled();
    expect(prisma.cIRun.upsert).toHaveBeenCalledTimes(2);
    expect(prisma.job.update).toHaveBeenCalledWith({
      where: { id: 'job-1' },
      data: { status: 'CI_RUNNING' },
    });
  });

  test('re-runs agent, commits & pushes fixes on CI failure until CI passes (2 rounds)', async () => {
    const sandbox = makeMockSandbox(['sha_fix_round1', 'sha_fix_round2']);
    const prisma = makeMockPrisma();
    const logs = [];

    const githubService = {
      getCombinedCIStatus: jest.fn(async ({ sha }) => {
        if (sha === 'sha_initial') {
          return {
            state: 'FAILURE',
            workflowRuns: [{ id: 2001, name: 'Lint & Test', status: 'completed', conclusion: 'failure', head_branch: 'autoops/issue-9' }],
            checkRuns: [],
            commitStatuses: [],
            failedWorkflowRuns: [{ id: 2001, name: 'Lint & Test', conclusion: 'failure' }],
            failedCheckRuns: [],
            failedStatuses: [],
            pendingCount: 0,
            totalCount: 1,
          };
        }
        if (sha === 'sha_fix_round1') {
          return {
            state: 'FAILURE',
            workflowRuns: [{ id: 2002, name: 'Unit Tests', status: 'completed', conclusion: 'failure', head_branch: 'autoops/issue-9' }],
            checkRuns: [],
            commitStatuses: [],
            failedWorkflowRuns: [{ id: 2002, name: 'Unit Tests', conclusion: 'failure' }],
            failedCheckRuns: [],
            failedStatuses: [],
            pendingCount: 0,
            totalCount: 1,
          };
        }
        return {
          state: 'SUCCESS',
          workflowRuns: [{ id: 2003, name: 'Unit Tests', status: 'completed', conclusion: 'success', head_branch: 'autoops/issue-9' }],
          checkRuns: [],
          commitStatuses: [],
          failedWorkflowRuns: [],
          failedCheckRuns: [],
          failedStatuses: [],
          pendingCount: 0,
          totalCount: 1,
        };
      }),
      getCIFailureDetails: jest
        .fn()
        .mockResolvedValueOnce({
          summary: 'Failed CI checks: Lint & Test',
          failedNames: ['Lint & Test'],
          logs: 'ESLint error: unused variable foo in src/app.js:12',
        })
        .mockResolvedValueOnce({
          summary: 'Failed CI checks: Unit Tests',
          failedNames: ['Unit Tests'],
          logs: 'FAIL tests/app.test.js: expected 200 got 500',
        }),
      createIssueComment: jest.fn().mockResolvedValue({ html_url: 'https://github.com/acme/app/pull/7#issuecomment-1' }),
    };

    const runAgent = jest.fn(async (_sb, opts) => {
      if (opts.onAttempt) {
        await opts.onAttempt({
          attemptNumber: 1,
          passed: true,
          durationMs: 120,
          logs: 'ok',
          counts: { totalTests: 1, passedTests: 1, failedTests: 0, skippedTests: 0 },
          modifiedFiles: [{ filePath: 'src/app.js', description: `Fix CI round ${opts.ciFailureContext.round}` }],
        });
      }
      return {
        isFixed: true,
        modifiedFiles: [{ filePath: 'src/app.js', description: `Fix CI round ${opts.ciFailureContext.round}` }],
        issueSummary: `Fixed CI error in round ${opts.ciFailureContext.round}`,
      };
    });

    const result = await watchAndFixPullRequestCI({
      sandbox,
      jobId: 'job-2',
      token: 'gho_test',
      prOwner: 'acme',
      prRepoName: 'app',
      prNumber: 7,
      prUrl: 'https://github.com/acme/app/pull/7',
      fixBranch: 'autoops/issue-9',
      initialSha: 'sha_initial',
      testCmd: 'npm test',
      issueContext: { issueNumber: 9, issueTitle: 'Fix login crash' },
      attemptOffset: 2,
      maxRounds: 5,
      log: async (m, l) => logs.push({ m, l }),
      prisma,
      githubService,
      runAgent,
      sleep: async () => {},
      pollIntervalMs: 10,
      stabilityWindowMs: 0,
      initialAppearTimeoutMs: 50,
    });

    expect(result).toEqual({
      ciPassed: true,
      ciState: 'CI_PASSED',
      roundsUsed: 2,
      finalSha: 'sha_fix_round2',
    });
    expect(runAgent).toHaveBeenCalledTimes(2);
    expect(runAgent.mock.calls[0][1].ciFailureContext).toMatchObject({
      prNumber: 7,
      round: 1,
      maxRounds: 5,
      failedNames: ['Lint & Test'],
    });
    expect(runAgent.mock.calls[1][1].ciFailureContext).toMatchObject({
      prNumber: 7,
      round: 2,
      maxRounds: 5,
      failedNames: ['Unit Tests'],
    });
    // Pushed twice + posted 2 fix comments + 1 final green comment
    expect(sandbox.commandsLog.filter((c) => /git(?:\s+-c\s+\S+)*\s+push origin/.test(c))).toHaveLength(2);
    expect(githubService.createIssueComment).toHaveBeenCalledTimes(3);
    // Attempt numbers continued cleanly from offset 2 -> 3 and 4
    expect(prisma.jobAttempt.create.mock.calls[0][0].data.attemptNumber).toBe(3);
    expect(prisma.jobAttempt.create.mock.calls[1][0].data.attemptNumber).toBe(4);
  });

  test('stops and throws after reaching maximum limit of 5 automated CI fix rounds', async () => {
    const sandbox = makeMockSandbox(['sha_1', 'sha_2', 'sha_3', 'sha_4', 'sha_5']);
    const prisma = makeMockPrisma();
    let runIdSeq = 3000;

    const githubService = {
      getCombinedCIStatus: jest.fn(async () => {
        runIdSeq += 1;
        return {
          state: 'FAILURE',
          workflowRuns: [{ id: runIdSeq, name: 'Build', status: 'completed', conclusion: 'failure', head_branch: 'autoops/fix-5' }],
          checkRuns: [],
          commitStatuses: [],
          failedWorkflowRuns: [{ id: runIdSeq, name: 'Build', conclusion: 'failure' }],
          failedCheckRuns: [],
          failedStatuses: [],
          pendingCount: 0,
          totalCount: 1,
        };
      }),
      getCIFailureDetails: jest.fn(async () => ({
        summary: `Failed CI checks: Build #${runIdSeq}`,
        failedNames: ['Build'],
        logs: `TypeError: broken build step ${runIdSeq}`,
      })),
      createIssueComment: jest.fn().mockResolvedValue({}),
    };

    const runAgent = jest.fn(async () => ({
      isFixed: true,
      modifiedFiles: [{ filePath: 'src/index.js', description: 'Attempted CI fix' }],
      issueSummary: 'Attempted fix',
    }));

    await expect(
      watchAndFixPullRequestCI({
        sandbox,
        jobId: 'job-limit',
        token: 'gho_test',
        prOwner: 'acme',
        prRepoName: 'app',
        prNumber: 99,
        prUrl: 'https://github.com/acme/app/pull/99',
        fixBranch: 'autoops/fix-5',
        initialSha: 'sha_0',
        testCmd: 'npm test',
        maxRounds: 5,
        prisma,
        githubService,
        runAgent,
        sleep: async () => {},
        pollIntervalMs: 5,
        stabilityWindowMs: 0,
        initialAppearTimeoutMs: 20,
      })
    ).rejects.toThrow(/maximum limit of 5 automated fix rounds/i);

    expect(runAgent).toHaveBeenCalledTimes(5);
    expect(sandbox.commandsLog.filter((c) => /git(?:\s+-c\s+\S+)*\s+push origin/.test(c))).toHaveLength(5);
    // Checked initial SHA + 5 pushed fix SHAs = 6 CI polls total
    expect(githubService.getCombinedCIStatus).toHaveBeenCalledTimes(6);
  });

  test('exits gracefully when repository has no CI workflows configured (state NONE)', async () => {
    const sandbox = makeMockSandbox();
    const prisma = makeMockPrisma();
    const runAgent = jest.fn();

    const githubService = {
      getCombinedCIStatus: jest.fn().mockResolvedValue({
        state: 'NONE',
        workflowRuns: [],
        checkRuns: [],
        commitStatuses: [],
        failedWorkflowRuns: [],
        failedCheckRuns: [],
        failedStatuses: [],
        pendingCount: 0,
        totalCount: 0,
      }),
      getCIFailureDetails: jest.fn(),
      createIssueComment: jest.fn(),
    };

    const result = await watchAndFixPullRequestCI({
      sandbox,
      jobId: 'job-noci',
      token: 'gho_test',
      prOwner: 'acme',
      prRepoName: 'no-ci-repo',
      prNumber: 3,
      prUrl: 'https://github.com/acme/no-ci-repo/pull/3',
      fixBranch: 'autoops/fix-3',
      initialSha: 'sha_noci',
      testCmd: 'npm test',
      prisma,
      githubService,
      runAgent,
      sleep: (ms) => new Promise((r) => setTimeout(r, Math.min(ms, 5))),
      pollIntervalMs: 5,
      stabilityWindowMs: 0,
      initialAppearTimeoutMs: 15,
    });

    expect(result).toEqual({
      ciPassed: false,
      ciState: 'NO_CI',
      roundsUsed: 0,
      finalSha: 'sha_noci',
    });
    expect(runAgent).not.toHaveBeenCalled();
  });

  test('exits gracefully when upstream fork PR requires maintainer approval (ACTION_REQUIRED)', async () => {
    const sandbox = makeMockSandbox();
    const prisma = makeMockPrisma();
    const runAgent = jest.fn();

    const githubService = {
      getCombinedCIStatus: jest.fn().mockResolvedValue({
        state: 'ACTION_REQUIRED',
        workflowRuns: [{ id: 5001, name: 'CI', status: 'action_required', conclusion: 'action_required', head_branch: 'autoops/fix-4' }],
        checkRuns: [],
        commitStatuses: [],
        failedWorkflowRuns: [],
        failedCheckRuns: [],
        failedStatuses: [],
        actionRequiredRuns: [{ id: 5001, name: 'CI' }],
        pendingCount: 0,
        totalCount: 1,
      }),
      getCIFailureDetails: jest.fn(),
      createIssueComment: jest.fn(),
    };

    const result = await watchAndFixPullRequestCI({
      sandbox,
      jobId: 'job-fork',
      token: 'gho_test',
      prOwner: 'upstream-org',
      prRepoName: 'big-repo',
      prNumber: 120,
      prUrl: 'https://github.com/upstream-org/big-repo/pull/120',
      fixBranch: 'autoops/fix-4',
      initialSha: 'sha_fork',
      testCmd: 'npm test',
      prisma,
      githubService,
      runAgent,
      sleep: async () => {},
      pollIntervalMs: 5,
      stabilityWindowMs: 0,
      initialAppearTimeoutMs: 20,
    });

    expect(result).toEqual({
      ciPassed: false,
      ciState: 'NEEDS_APPROVAL',
      roundsUsed: 0,
      finalSha: 'sha_fork',
    });
    expect(runAgent).not.toHaveBeenCalled();
  });

  test('auto-recreates expired sandbox during long CI wait and retries across round failures up to limit', async () => {
    const expiredSandbox = {
      commands: {
        run: jest.fn(async () => {
          throw new Error('Sandbox is probably not running anymore');
        }),
      },
    };
    const freshSandbox = makeMockSandbox(['sha_recovered_fix']);
    const recreateSandbox = jest.fn(async () => freshSandbox);
    const prisma = makeMockPrisma();

    const githubService = {
      getCombinedCIStatus: jest.fn(async ({ sha }) => {
        if (sha === 'sha_recovered_fix') {
          return {
            state: 'SUCCESS',
            workflowRuns: [{ id: 6002, name: 'Lint API', status: 'completed', conclusion: 'success', head_branch: 'autoops/fix-r' }],
            checkRuns: [],
            commitStatuses: [],
            failedWorkflowRuns: [],
            failedCheckRuns: [],
            failedStatuses: [],
            pendingCount: 0,
            totalCount: 1,
          };
        }
        return {
          state: 'FAILURE',
          workflowRuns: [{ id: 6001, name: 'Lint API', status: 'completed', conclusion: 'failure', head_branch: 'autoops/fix-r' }],
          checkRuns: [],
          commitStatuses: [],
          failedWorkflowRuns: [{ id: 6001, name: 'Lint API', conclusion: 'failure' }],
          failedCheckRuns: [],
          failedStatuses: [],
          pendingCount: 0,
          totalCount: 1,
        };
      }),
      getCIFailureDetails: jest.fn(async () => ({
        summary: 'Failed CI checks: Lint API',
        failedNames: ['Lint API'],
        logs: 'F401 unused import Project',
      })),
      createIssueComment: jest.fn().mockResolvedValue({}),
    };

    let agentCalls = 0;
    const runAgent = jest.fn(async () => {
      agentCalls += 1;
      // Round 1 fails transiently; ciMonitor must NOT abort early and must retry Round 2!
      if (agentCalls === 1) {
        return { isFixed: false, modifiedFiles: [] };
      }
      return {
        isFixed: true,
        modifiedFiles: [{ filePath: 'apps/api/issue.py', description: 'Remove unused import' }],
        issueSummary: 'Removed unused import.',
      };
    });

    const result = await watchAndFixPullRequestCI({
      sandbox: expiredSandbox,
      recreateSandbox,
      jobId: 'job-recover',
      token: 'gho_test',
      prOwner: 'acme',
      prRepoName: 'app',
      prNumber: 55,
      prUrl: 'https://github.com/acme/app/pull/55',
      fixBranch: 'autoops/fix-r',
      initialSha: 'sha_start',
      testCmd: 'npm test',
      maxRounds: 5,
      prisma,
      githubService,
      runAgent,
      sleep: async () => {},
      pollIntervalMs: 5,
      stabilityWindowMs: 0,
      initialAppearTimeoutMs: 20,
    });

    expect(recreateSandbox).toHaveBeenCalledWith('autoops/fix-r');
    expect(agentCalls).toBe(2);
    expect(result).toEqual({
      ciPassed: true,
      ciState: 'CI_PASSED',
      roundsUsed: 2,
      finalSha: 'sha_recovered_fix',
    });
  });
});
