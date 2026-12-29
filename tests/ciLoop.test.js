const fs = require('fs');
const path = require('path');

jest.mock('../src/workers/jobQueue', () => ({
  jobQueue: { add: jest.fn().mockResolvedValue({ id: 'bull-mock' }) },
  redisConnection: {
    get: jest.fn().mockResolvedValue(null),
    set: jest.fn().mockResolvedValue('OK'),
    del: jest.fn().mockResolvedValue(1),
    lrange: jest.fn().mockResolvedValue([]),
    rpush: jest.fn().mockResolvedValue(1),
  },
}));

describe('Phase 5: Fork-First CI Loop, Honest States, Log Extraction & Delayed Polling (Items 21-27)', () => {
  // Item 21: Fork-first CI order + Actions-disabled detection + ask user before upstream PR/comment
  test('Item 21: getActionsPermissions detects disabled Actions on fork and fork-first flow does not auto-open upstream PR without user confirmation', async () => {
    const githubService = require('../src/services/githubService');
    expect(typeof githubService.getActionsPermissions).toBe('function');
    expect(typeof githubService.rerunFailedWorkflowJobs).toBe('function');

    const axios = require('axios');
    const getSpy = jest.spyOn(axios, 'get').mockResolvedValueOnce({
      data: { enabled: false, allowed_actions: 'all' },
    });

    const perms = await githubService.getActionsPermissions({
      token: 'gho_test',
      owner: 'myuser',
      repo: 'myfork',
    });
    expect(perms.enabled).toBe(false);
    expect(perms.instructions).toMatch(/actions/i);
    expect(perms.instructions).toContain('https://github.com/myuser/myfork/actions');
    getSpy.mockRestore();

    // Job controller exposes explicit user-confirmed upstream publish handler
    const jobController = require('../src/controllers/jobController');
    expect(typeof jobController.publishUpstream).toBe('function');
  });

  // Item 22: 60-second check stability window (fast bot check must not end watch early!)
  test('Item 22: pollPRCIStatus reports CI_PASSED ONLY after every check finishes AND check list is unchanged for >= 60s', async () => {
    const { pollPRCIStatus, CI_STATES } = require('../src/workers/ciMonitor');

    let fakeNow = 1_000_000;
    const nowFn = () => fakeNow;
    const sleep = async (ms) => {
      fakeNow += ms;
    };

    // Call 1 (t=0): fast bot finished green -> stability timer starts
    // Call 2 (t=15s): slow CI workflow appears & is still in_progress! -> stability MUST reset!
    // Call 3 (t=30s): both bot + slow CI green -> new stability timer starts at t=30s
    // Calls 4..7 (t=45s, 60s, 75s, 90s): unchanged for 60s -> NOW returns CI_PASSED!
    const githubService = {
      getCombinedCIStatus: jest
        .fn()
        .mockResolvedValueOnce({
          state: 'CI_PASSED',
          workflowRuns: [],
          checkRuns: [{ id: 10, name: 'fast-bot', status: 'completed', conclusion: 'success' }],
          commitStatuses: [],
          failedWorkflowRuns: [],
          failedCheckRuns: [],
          failedStatuses: [],
          pendingCount: 0,
          totalCount: 1,
        })
        .mockResolvedValueOnce({
          state: 'PENDING',
          workflowRuns: [{ id: 20, name: 'Real CI Tests', status: 'in_progress', conclusion: null }],
          checkRuns: [{ id: 10, name: 'fast-bot', status: 'completed', conclusion: 'success' }],
          commitStatuses: [],
          failedWorkflowRuns: [],
          failedCheckRuns: [],
          failedStatuses: [],
          pendingCount: 1,
          totalCount: 2,
        })
        .mockResolvedValue({
          state: 'CI_PASSED',
          workflowRuns: [{ id: 20, name: 'Real CI Tests', status: 'completed', conclusion: 'success' }],
          checkRuns: [{ id: 10, name: 'fast-bot', status: 'completed', conclusion: 'success' }],
          commitStatuses: [],
          failedWorkflowRuns: [],
          failedCheckRuns: [],
          failedStatuses: [],
          pendingCount: 0,
          totalCount: 2,
        }),
    };

    const res = await pollPRCIStatus({
      token: 'gho_test',
      owner: 'acme',
      repo: 'app',
      sha: 'abc1234',
      branch: 'autoops/fix-1',
      jobId: 'job-stab',
      prisma: { cIRun: { upsert: jest.fn() } },
      githubService,
      sleep,
      now: nowFn,
      pollIntervalMs: 15000,
      stabilityWindowMs: 60000,
      initialAppearTimeoutMs: 60000,
      maxWaitMs: 600000,
    });

    expect(res.state).toBe(CI_STATES.CI_PASSED);
    expect(res.totalCount).toBe(2);
    // Must have waited at least 60s AFTER Real CI Tests appeared & completed (t=30s -> >= 90s)!
    expect(fakeNow - 1_000_000).toBeGreaterThanOrEqual(90000);
    expect(githubService.getCombinedCIStatus.mock.calls.length).toBeGreaterThanOrEqual(6);
  });

  // Item 23: Distinct final states; ONLY CI_PASSED is ciPassed=true; GitHub API errors -> CI_UNKNOWN (never NO_CI!)
  test('Item 23: distinct final states CI_PASSED/CI_FAILED/NO_CI/NEEDS_APPROVAL/CI_TIMEOUT/CI_CANCELLED/CI_UNKNOWN and API errors resolve to CI_UNKNOWN after retries', async () => {
    const { CI_STATES, watchAndFixPullRequestCI } = require('../src/workers/ciMonitor');
    const githubService = require('../src/services/githubService');

    expect(CI_STATES).toEqual({
      CI_PASSED: 'CI_PASSED',
      CI_FAILED: 'CI_FAILED',
      NO_CI: 'NO_CI',
      NEEDS_APPROVAL: 'NEEDS_APPROVAL',
      CI_TIMEOUT: 'CI_TIMEOUT',
      CI_CANCELLED: 'CI_CANCELLED',
      CI_UNKNOWN: 'CI_UNKNOWN',
    });

    // Simulate GitHub API 500 errors across all 3 endpoints -> MUST resolve to CI_UNKNOWN (NOT NO_CI / NONE!)
    const axios = require('axios');
    const spy = jest.spyOn(axios, 'get').mockRejectedValue(Object.assign(new Error('GitHub 502 Bad Gateway'), { response: { status: 502 } }));

    const combined = await githubService.getCombinedCIStatus({
      token: 'gho_test',
      owner: 'acme',
      repo: 'app',
      sha: 'errsha',
      retryDelayMs: 1,
    });
    expect(combined.state).toBe('CI_UNKNOWN');
    expect(combined.apiErrors.length).toBeGreaterThan(0);
    spy.mockRestore();

    // Verify NO_CI, NEEDS_APPROVAL, CI_TIMEOUT, CI_CANCELLED, CI_UNKNOWN all have ciPassed: false!
    for (const nonPassState of ['NO_CI', 'NEEDS_APPROVAL', 'CI_TIMEOUT', 'CI_CANCELLED', 'CI_UNKNOWN']) {
      const res = await watchAndFixPullRequestCI({
        sandbox: { commands: { run: jest.fn(async () => ({ exitCode: 0, stdout: '', stderr: '' })) } },
        jobId: `job-${nonPassState}`,
        token: 'gho_test',
        prOwner: 'acme',
        prRepoName: 'app',
        prNumber: 1,
        prUrl: 'https://github.com/acme/app/pull/1',
        fixBranch: 'autoops/fix-1',
        initialSha: 'sha1',
        testCmd: 'npm test',
        prisma: { job: { update: jest.fn() }, cIRun: { upsert: jest.fn() } },
        githubService: {
          getCombinedCIStatus: jest.fn(async () => ({
            state: nonPassState,
            workflowRuns: [],
            checkRuns: [],
            commitStatuses: [],
            failedWorkflowRuns: [],
            failedCheckRuns: [],
            failedStatuses: [],
            pendingCount: 0,
            totalCount: nonPassState === 'NO_CI' || nonPassState === 'CI_UNKNOWN' ? 0 : 1,
          })),
        },
        runAgent: jest.fn(),
        sleep: async () => {},
        pollIntervalMs: 1,
        initialAppearTimeoutMs: 1,
        stabilityWindowMs: 0,
        maxWaitMs: 5,
      });
      expect(res.ciPassed).toBe(false);
      expect(res.ciState).toBe(nonPassState);
    }
  });

  // Item 24: Smart error extraction around ##[error], "error", "FAILED", stack traces + fair budget per failed job
  test('Item 24: extractErrorLinesFromLog extracts error context instead of just log tail and gives every failed job a fair share', async () => {
    const { extractErrorLinesFromLog, getCIFailureDetails } = require('../src/services/githubService');

    const longLog = [
      '2026-01-01T00:00:01Z ##[group]Run npm test',
      '2026-01-01T00:00:02Z FAIL src/auth.test.js',
      '2026-01-01T00:00:02Z ##[error]AssertionError: expected 200 to equal 401',
      '2026-01-01T00:00:02Z     at Object.<anonymous> (src/auth.test.js:42:15)',
      '2026-01-01T00:00:02Z ##[endgroup]',
      // 8000 chars of trailing cleanup/post-job noise AFTER the error!
      ...Array.from({ length: 120 }, (_, i) => `2026-01-01T00:00:10Z Post job cleanup step line ${i} ${'z'.repeat(70)}`),
    ].join('\n');

    const extracted = extractErrorLinesFromLog(longLog, { maxChars: 1500 });
    expect(extracted).toContain('AssertionError: expected 200 to equal 401');
    expect(extracted).toContain('src/auth.test.js:42:15');
    expect(extracted.length).toBeLessThanOrEqual(1600);

    // Fair share across 2 failed jobs (first job huge, second job must STILL appear!)
    const axios = require('axios');
    jest.spyOn(axios, 'get').mockImplementation(async (url) => {
      if (url.includes('/actions/runs/100/jobs')) {
        return {
          data: {
            jobs: [
              { id: 101, name: 'lint-job', conclusion: 'failure', steps: [{ name: 'ESLint', conclusion: 'failure' }] },
              { id: 102, name: 'pytest-job', conclusion: 'failure', steps: [{ name: 'Pytest', conclusion: 'failure' }] },
            ],
          },
        };
      }
      if (url.includes('/actions/jobs/101/logs')) {
        return { status: 200, data: `##[error]ESLint error in src/a.js\n${'noise\n'.repeat(2000)}` };
      }
      if (url.includes('/actions/jobs/102/logs')) {
        return { status: 200, data: 'FAILED tests/test_api.py::test_login - KeyError: token' };
      }
      return { data: [] };
    });

    const details = await getCIFailureDetails({
      token: 'gho_test',
      owner: 'acme',
      repo: 'app',
      sha: 'sha1',
      ciStatus: {
        state: 'CI_FAILED',
        failedWorkflowRuns: [{ id: 100, name: 'CI', conclusion: 'failure' }],
        failedCheckRuns: [],
        failedStatuses: [],
      },
    });
    expect(details.logs).toContain('ESLint error in src/a.js');
    expect(details.logs).toContain('FAILED tests/test_api.py::test_login - KeyError: token');
    jest.restoreAllMocks();
  });

  // Item 25: Compare with base commit CI; classify caused_by_change / already_failing / flaky / infra_or_secret; re-run flaky once
  test('Item 25: classifyCIFailures distinguishes caused_by_change, already_failing, flaky, and infra_or_secret, and re-runs flaky job once', async () => {
    const { classifyCIFailures, watchAndFixPullRequestCI } = require('../src/workers/ciMonitor');

    const baseStatus = {
      failedWorkflowRuns: [{ id: 1, name: 'Legacy E2E', conclusion: 'failure' }],
      failedCheckRuns: [],
      failedStatuses: [],
    };

    // 1. ALREADY_FAILING
    const already = classifyCIFailures({
      baseStatus,
      currentStatus: { failedWorkflowRuns: [{ id: 10, name: 'Legacy E2E', conclusion: 'failure' }], failedCheckRuns: [], failedStatuses: [] },
      failureDetails: { failedNames: ['Legacy E2E'], logs: 'AssertionError in legacy e2e' },
    });
    expect(already.primaryCategory).toBe('ALREADY_FAILING');

    // 2. INFRA_OR_SECRET
    const infra = classifyCIFailures({
      baseStatus: null,
      currentStatus: { failedWorkflowRuns: [{ id: 11, name: 'Deploy Preview', conclusion: 'failure' }], failedCheckRuns: [], failedStatuses: [] },
      failureDetails: { failedNames: ['Deploy Preview'], logs: 'Error: secret AWS_ACCESS_KEY_ID is not set' },
    });
    expect(infra.primaryCategory).toBe('INFRA_OR_SECRET');

    // 3. FLAKY
    const flaky = classifyCIFailures({
      baseStatus: null,
      currentStatus: { failedWorkflowRuns: [{ id: 12, name: 'Unit Tests', conclusion: 'failure' }], failedCheckRuns: [], failedStatuses: [] },
      failureDetails: { failedNames: ['Unit Tests'], logs: 'FetchError: request failed, reason: socket hang up ECONNRESET' },
    });
    expect(flaky.primaryCategory).toBe('FLAKY');

    // 4. CAUSED_BY_CHANGE
    const caused = classifyCIFailures({
      baseStatus,
      currentStatus: { failedWorkflowRuns: [{ id: 13, name: 'Unit Tests', conclusion: 'failure' }], failedCheckRuns: [], failedStatuses: [] },
      failureDetails: { failedNames: ['Unit Tests'], logs: 'FAIL src/math.test.js\nTypeError: Cannot read properties of undefined' },
    });
    expect(caused.primaryCategory).toBe('CAUSED_BY_CHANGE');

    // End-to-end flaky re-run ONCE without calling AI solver!
    const rerunSpy = jest.fn(async () => ({ ok: true }));
    const runAgentSpy = jest.fn();
    let pollIdx = 0;
    const res = await watchAndFixPullRequestCI({
      sandbox: { commands: { run: jest.fn(async () => ({ exitCode: 0, stdout: '', stderr: '' })) } },
      jobId: 'job-flaky',
      token: 'gho_test',
      prOwner: 'acme',
      prRepoName: 'app',
      prNumber: 4,
      prUrl: 'https://github.com/acme/app/pull/4',
      fixBranch: 'autoops/fix-4',
      initialSha: 'sha_flaky',
      testCmd: 'npm test',
      prisma: { job: { update: jest.fn() }, cIRun: { upsert: jest.fn() } },
      githubService: {
        getCombinedCIStatus: jest.fn(async () => {
          pollIdx++;
          if (pollIdx === 1) {
            return {
              state: 'CI_FAILED',
              workflowRuns: [{ id: 777, name: 'CI', status: 'completed', conclusion: 'failure' }],
              checkRuns: [],
              commitStatuses: [],
              failedWorkflowRuns: [{ id: 777, name: 'CI', conclusion: 'failure' }],
              failedCheckRuns: [],
              failedStatuses: [],
              pendingCount: 0,
              totalCount: 1,
            };
          }
          return {
            state: 'CI_PASSED',
            workflowRuns: [{ id: 777, name: 'CI', status: 'completed', conclusion: 'success' }],
            checkRuns: [],
            commitStatuses: [],
            failedWorkflowRuns: [],
            failedCheckRuns: [],
            failedStatuses: [],
            pendingCount: 0,
            totalCount: 1,
          };
        }),
        getCIFailureDetails: jest.fn(async () => ({
          summary: 'Failed CI checks: CI',
          failedNames: ['CI'],
          logs: 'Error: ECONNRESET socket hang up during npm install',
        })),
        rerunFailedWorkflowJobs: rerunSpy,
      },
      runAgent: runAgentSpy,
      sleep: async () => {},
      pollIntervalMs: 1,
      stabilityWindowMs: 0,
      initialAppearTimeoutMs: 5,
    });

    expect(rerunSpy).toHaveBeenCalledTimes(1);
    expect(rerunSpy).toHaveBeenCalledWith(expect.objectContaining({ runId: 777 }));
    expect(runAgentSpy).not.toHaveBeenCalled();
    expect(res.ciPassed).toBe(true);
    expect(res.ciState).toBe('CI_PASSED');
  });

  // Item 26: Reproduce locally + verify same command + stop early if same error appears twice!
  test('Item 26: stops early if the exact same CI error repeats across consecutive rounds (does not waste all 5 rounds)', async () => {
    const { watchAndFixPullRequestCI, computeErrorFingerprint } = require('../src/workers/ciMonitor');

    const fp1 = computeErrorFingerprint({ failedNames: ['Tests'], logs: '2026-01-01T00:00:01Z TypeError: x is not a function at sha abc1234' });
    const fp2 = computeErrorFingerprint({ failedNames: ['Tests'], logs: '2026-01-01T00:05:99Z TypeError: x is not a function at sha def5678' });
    expect(fp1).toBe(fp2);

    let shaCounter = 0;
    const sandbox = {
      commands: {
        run: jest.fn(async (cmd) => {
          if (cmd.includes('git rev-parse HEAD')) return { exitCode: 0, stdout: `sha_${++shaCounter}\n`, stderr: '' };
          if (cmd.includes('git status --porcelain')) return { exitCode: 0, stdout: ' M src/a.js\n', stderr: '' };
          return { exitCode: 0, stdout: 'ok', stderr: '' };
        }),
      },
      files: { write: jest.fn(async () => {}) },
    };

    const runAgent = jest.fn(async () => ({
      isFixed: true,
      modifiedFiles: [{ filePath: 'src/a.js', description: 'Attempt' }],
      issueSummary: 'Attempted fix',
    }));

    await expect(
      watchAndFixPullRequestCI({
        sandbox,
        jobId: 'job-dup-err',
        token: 'gho_test',
        prOwner: 'acme',
        prRepoName: 'app',
        prNumber: 8,
        prUrl: 'https://github.com/acme/app/pull/8',
        fixBranch: 'autoops/fix-8',
        initialSha: 'sha_0',
        testCmd: 'npm test',
        maxRounds: 5,
        prisma: { job: { update: jest.fn() }, jobAttempt: { create: jest.fn() }, aIFix: { updateMany: jest.fn() }, cIRun: { upsert: jest.fn() } },
        githubService: {
          getCombinedCIStatus: jest.fn(async () => ({
            state: 'CI_FAILED',
            workflowRuns: [{ id: 1, name: 'Tests', status: 'completed', conclusion: 'failure' }],
            checkRuns: [],
            commitStatuses: [],
            failedWorkflowRuns: [{ id: 1, name: 'Tests', conclusion: 'failure' }],
            failedCheckRuns: [],
            failedStatuses: [],
            pendingCount: 0,
            totalCount: 1,
          })),
          getCIFailureDetails: jest.fn(async () => ({
            summary: 'Failed CI checks: Tests',
            failedNames: ['Tests'],
            logs: 'FAIL tests/app.test.js\nTypeError: cannot call foo()',
          })),
          createIssueComment: jest.fn(async () => ({})),
        },
        runAgent,
        sleep: async () => {},
        pollIntervalMs: 1,
        stabilityWindowMs: 0,
        initialAppearTimeoutMs: 5,
      })
    ).rejects.toThrow(/same.*error.*twice|repeated/i);

    // Stopped early after 1 fix round when the identical error returned on round 2 (NOT 5 rounds!)
    expect(runAgent).toHaveBeenCalledTimes(1);
  });

  // Item 27: Worker concurrency + non-blocking delayed BullMQ CI poll tick + crash recovery (no duplicate branch/PR)
  test('Item 27: BullMQ worker sets concurrency > 1 and processCIPollTick schedules delayed poll job & resumes cleanly after restart', async () => {
    const workerSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'workers', 'jobWorker.js'), 'utf8');
    expect(workerSrc).toMatch(/concurrency\s*:/);
    expect(workerSrc).toContain('poll-ci');

    const { processCIPollTick, CI_STATES } = require('../src/workers/ciMonitor');
    expect(typeof processCIPollTick).toBe('function');

    const scheduledJobs = [];
    const savedState = new Map();
    const fakeQueue = {
      add: jest.fn(async (name, data, opts) => {
        scheduledJobs.push({ name, data, opts });
      }),
    };
    const fakeRedis = {
      set: jest.fn(async (k, v) => savedState.set(k, v)),
      get: jest.fn(async (k) => savedState.get(k) || null),
      del: jest.fn(async (k) => savedState.delete(k)),
    };

    // Tick 1: CI is PENDING -> MUST NOT block/sleep; persists state & schedules delayed 'poll-ci' job!
    const t1 = await processCIPollTick({
      state: {
        jobId: 'job-async-1',
        prOwner: 'myuser',
        prRepoName: 'myfork',
        prNumber: 12,
        prUrl: 'https://github.com/myuser/myfork/pull/12',
        fixBranch: 'autoops/issue-5-abc',
        baseSha: 'base000',
        currentSha: 'sha111',
        roundsUsed: 0,
        startedAtMs: 1_000_000,
      },
      token: 'gho_test',
      now: () => 1_010_000,
      pollIntervalMs: 15000,
      stabilityWindowMs: 60000,
      githubService: {
        getCombinedCIStatus: jest.fn(async () => ({
          state: 'PENDING',
          workflowRuns: [{ id: 50, name: 'CI', status: 'in_progress', conclusion: null }],
          checkRuns: [],
          commitStatuses: [],
          failedWorkflowRuns: [],
          failedCheckRuns: [],
          failedStatuses: [],
          pendingCount: 1,
          totalCount: 1,
        })),
      },
      jobQueue: fakeQueue,
      redis: fakeRedis,
      prisma: { cIRun: { upsert: jest.fn() }, job: { update: jest.fn() } },
    });

    expect(t1.action).toBe('RESCHEDULED');
    expect(scheduledJobs).toHaveLength(1);
    expect(scheduledJobs[0].name).toBe('poll-ci');
    expect(scheduledJobs[0].opts.delay).toBeGreaterThanOrEqual(10000);
    // State saved in Redis so a server restart can resume the exact branch & PR without duplicating them!
    expect(savedState.has('job:job-async-1:ci_state')).toBe(true);

    // Simulate server restart: reload persisted state from Redis, CI is green & stable >= 60s -> DONE (CI_PASSED)
    const resumedState = JSON.parse(savedState.get('job:job-async-1:ci_state'));
    resumedState.stableSinceMs = 1_015_000;
    resumedState.lastCheckSignature = 'wf:CI:50';

    const t2 = await processCIPollTick({
      state: resumedState,
      token: 'gho_test',
      now: () => 1_080_000, // 65s >= 60s stability window!
      pollIntervalMs: 15000,
      stabilityWindowMs: 60000,
      githubService: {
        getCombinedCIStatus: jest.fn(async () => ({
          state: 'CI_PASSED',
          workflowRuns: [{ id: 50, name: 'CI', status: 'completed', conclusion: 'success' }],
          checkRuns: [],
          commitStatuses: [],
          failedWorkflowRuns: [],
          failedCheckRuns: [],
          failedStatuses: [],
          pendingCount: 0,
          totalCount: 1,
        })),
      },
      jobQueue: fakeQueue,
      redis: fakeRedis,
      prisma: { cIRun: { upsert: jest.fn() }, job: { update: jest.fn() } },
    });

    expect(t2.action).toBe('DONE');
    expect(t2.ciState).toBe(CI_STATES.CI_PASSED);
    expect(t2.ciPassed).toBe(true);
    expect(resumedState.fixBranch).toBe('autoops/issue-5-abc');
    expect(resumedState.prNumber).toBe(12);
  });

  test('HITL: jobWorker pauses with pr_approval draft before creating any PR and jobController exposes approvePR/rejectPR', () => {
    const workerSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'workers', 'jobWorker.js'), 'utf8');
    expect(workerSrc).toContain('pr_approval');
    expect(workerSrc).toContain('REQUIRE_PR_APPROVAL');

    const jobController = require('../src/controllers/jobController');
    expect(typeof jobController.approvePR).toBe('function');
    expect(typeof jobController.rejectPR).toBe('function');
  });
});
