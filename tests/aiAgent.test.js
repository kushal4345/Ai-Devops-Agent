const { parseTestCounts, parseDiscoveredIssues } = require('../src/workers/aiAgent');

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

describe('parseDiscoveredIssues', () => {
  test('parses fenced JSON issue array and normalizes fields', () => {
    const raw = [
      'Here are the discovered issues:',
      '```json',
      JSON.stringify([
        {
          title: 'Unhandled null token in authMiddleware',
          severity: 'HIGH',
          category: 'security',
          files: ['src/middlewares/authMiddleware.js'],
          summary: 'Missing null guard crashes server when header is malformed.',
          reproduction: 'Send Authorization: Bearer with empty token.',
          suggestedFix: 'Validate token presence before jwt.verify.',
        },
      ]),
      '```',
    ].join('\n');

    const parsed = parseDiscoveredIssues(raw);
    expect(parsed).toHaveLength(1);
    expect(parsed[0].title).toBe('Unhandled null token in authMiddleware');
    expect(parsed[0].severity).toBe('high');
    expect(parsed[0].files).toEqual(['src/middlewares/authMiddleware.js']);
    expect(parsed[0].body).toContain('### Summary');
    expect(parsed[0].labels).toEqual(['security']);
  });

  test('returns empty array on unparseable output', () => {
    expect(parseDiscoveredIssues('No JSON here')).toEqual([]);
  });
});
