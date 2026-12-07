const { parseTestCounts } = require('../src/workers/aiAgent');

describe('parseTestCounts', () => {
  test('parses Jest test summary', () => {
    const logs = 'Test Suites: 1 failed, 1 passed, 2 total\nTests: 2 failed, 1 skipped, 5 passed, 8 total';
    expect(parseTestCounts(logs, false)).toEqual({
      totalTests: 8,
      passedTests: 5,
      failedTests: 2,
      skippedTests: 1,
    });
  });

  test('parses Pytest test summary', () => {
    const logs = '=== 1 failed, 4 passed, 2 skipped in 0.45s ===';
    expect(parseTestCounts(logs, false)).toEqual({
      totalTests: 7,
      passedTests: 4,
      failedTests: 1,
      skippedTests: 2,
    });
  });

  test('falls back gracefully for unknown test output', () => {
    expect(parseTestCounts('all good', true)).toEqual({
      totalTests: 1,
      passedTests: 1,
      failedTests: 0,
      skippedTests: 0,
    });
  });
});
