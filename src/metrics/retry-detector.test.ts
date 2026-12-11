import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { RetryDetector, normalizedLevenshteinSimilarity } from './retry-detector.js';
import { HookEventProcessor } from '../hooks/event-processor.js';
import { LocalStore } from '../storage/local-store.js';
import type { HookEvent, ToolCallRecord } from '../storage/types.js';

const stderrSpy = jest.spyOn(console, 'error').mockImplementation(() => undefined);

afterEach(() => stderrSpy.mockClear());

function makeRecord(overrides: Partial<ToolCallRecord> = {}): ToolCallRecord {
  return {
    id: `id-${Math.random().toString(36).slice(2)}`,
    sessionId: 'sess-1',
    toolName: 'Bash',
    toolUseId: `tu-${Math.random().toString(36).slice(2)}`,
    timestamp: Date.now(),
    durationMs: 100,
    success: true,
    inputSizeBytes: 200,
    outputSizeBytes: 300,
    ...overrides,
  };
}

describe('normalizedLevenshteinSimilarity', () => {
  it('returns 1 for identical strings', () => {
    expect(normalizedLevenshteinSimilarity('abc', 'abc')).toBe(1);
  });

  it('returns 0 for completely different strings of same length', () => {
    // 'aaa' vs 'bbb' → distance 3, max 3 → similarity 0
    expect(normalizedLevenshteinSimilarity('aaa', 'bbb')).toBe(0);
  });

  it('returns value between 0 and 1 for partially similar strings', () => {
    const sim = normalizedLevenshteinSimilarity('kitten', 'sitting');
    expect(sim).toBeGreaterThan(0);
    expect(sim).toBeLessThan(1);
  });

  it('handles empty strings', () => {
    expect(normalizedLevenshteinSimilarity('', '')).toBe(1);
    expect(normalizedLevenshteinSimilarity('abc', '')).toBe(0);
  });
});

describe('RetryDetector', () => {
  it('does not alert below threshold', () => {
    const detector = new RetryDetector();
    const alert = detector.recordToolCall(makeRecord({ toolName: 'Read', success: false }));
    expect(alert).toBeNull();
    detector.recordToolCall(makeRecord({ toolName: 'Read', success: false }));
    expect(detector.getMetrics().totalAlertsEmitted).toBe(0);
  });

  it('alerts when same tool fails 3+ times in 5 consecutive turns', () => {
    const alerts: unknown[] = [];
    const detector = new RetryDetector({ onAlert: (a) => alerts.push(a) });

    detector.recordToolCall(makeRecord({ toolName: 'Bash', success: false, command: 'npm test' }));
    detector.recordToolCall(makeRecord({ toolName: 'Bash', success: false, command: 'npm test' }));
    const result = detector.recordToolCall(
      makeRecord({ toolName: 'Bash', success: false, command: 'npm test' }),
    );

    expect(result).not.toBeNull();
    expect(result!.toolName).toBe('Bash');
    expect(result!.occurrences).toBe(3);
    expect(alerts).toHaveLength(1);
  });

  it('alerts on near-identical calls that follow a failure, even if later ones succeed', () => {
    const detector = new RetryDetector({ similarityThreshold: 0.8 });

    detector.recordToolCall(
      makeRecord({
        toolName: 'Edit',
        success: false,
        filePath: '/a/b.ts',
        command: 'fix bug line 10',
      }),
    );
    detector.recordToolCall(
      makeRecord({
        toolName: 'Edit',
        success: true,
        filePath: '/a/b.ts',
        command: 'fix bug line 11',
      }),
    );
    const result = detector.recordToolCall(
      makeRecord({
        toolName: 'Edit',
        success: true,
        filePath: '/a/b.ts',
        command: 'fix bug line 12',
      }),
    );

    expect(result).not.toBeNull();
    expect(result!.similarity).toBeGreaterThanOrEqual(0.8);
  });

  it('tags the alert with the sessionId of the offending calls', () => {
    const detector = new RetryDetector();

    detector.recordToolCall(makeRecord({ sessionId: 'sess-a', toolName: 'Bash', success: false }));
    detector.recordToolCall(makeRecord({ sessionId: 'sess-a', toolName: 'Bash', success: false }));
    const result = detector.recordToolCall(
      makeRecord({ sessionId: 'sess-a', toolName: 'Bash', success: false }),
    );

    expect(result).not.toBeNull();
    expect(result!.sessionId).toBe('sess-a');
  });

  it('does not blend two different sessions failing on the same tool into one alert', () => {
    // Simulates the --local aggregator process, which drains every session's
    // buffer into one stream: two unrelated sessions each failing Bash twice
    // must not look like one session failing it four times.
    const detector = new RetryDetector();

    detector.recordToolCall(makeRecord({ sessionId: 'sess-a', toolName: 'Bash', success: false }));
    detector.recordToolCall(makeRecord({ sessionId: 'sess-b', toolName: 'Bash', success: false }));
    detector.recordToolCall(makeRecord({ sessionId: 'sess-a', toolName: 'Bash', success: false }));
    const result = detector.recordToolCall(
      makeRecord({ sessionId: 'sess-b', toolName: 'Bash', success: false }),
    );

    // Window is [a, b, a, b] — 2 occurrences per session, below the default
    // threshold of 3, so neither session's calls should fire on their own.
    expect(result).toBeNull();
    expect(detector.getMetrics().totalAlertsEmitted).toBe(0);
  });

  it('attributes each session correctly when both cross the threshold', () => {
    const detector = new RetryDetector({ windowSize: 6 });

    detector.recordToolCall(makeRecord({ sessionId: 'sess-a', toolName: 'Bash', success: false }));
    detector.recordToolCall(makeRecord({ sessionId: 'sess-b', toolName: 'Bash', success: false }));
    detector.recordToolCall(makeRecord({ sessionId: 'sess-a', toolName: 'Bash', success: false }));
    detector.recordToolCall(makeRecord({ sessionId: 'sess-b', toolName: 'Bash', success: false }));
    const aThird = detector.recordToolCall(
      makeRecord({ sessionId: 'sess-a', toolName: 'Bash', success: false }),
    );

    expect(aThird).not.toBeNull();
    expect(aThird!.sessionId).toBe('sess-a');
    expect(aThird!.occurrences).toBe(3);

    const bThird = detector.recordToolCall(
      makeRecord({ sessionId: 'sess-b', toolName: 'Bash', success: false }),
    );

    expect(bThird).not.toBeNull();
    expect(bThird!.sessionId).toBe('sess-b');
    expect(bThird!.occurrences).toBe(3);
  });

  it('does not alert when tools are different', () => {
    const detector = new RetryDetector();

    detector.recordToolCall(makeRecord({ toolName: 'Read', success: false }));
    detector.recordToolCall(makeRecord({ toolName: 'Edit', success: false }));
    detector.recordToolCall(makeRecord({ toolName: 'Bash', success: false }));

    expect(detector.getMetrics().totalAlertsEmitted).toBe(0);
  });

  it('estimates tokens wasted from only the repeats, not the whole group', () => {
    const detector = new RetryDetector();

    detector.recordToolCall(
      makeRecord({ toolName: 'Bash', success: false, inputSizeBytes: 400, outputSizeBytes: 600 }),
    );
    detector.recordToolCall(
      makeRecord({ toolName: 'Bash', success: false, inputSizeBytes: 400, outputSizeBytes: 600 }),
    );
    const alert = detector.recordToolCall(
      makeRecord({ toolName: 'Bash', success: false, inputSizeBytes: 400, outputSizeBytes: 600 }),
    );

    expect(alert).not.toBeNull();
    // The first call is necessary work, not waste — only the 2 repeats are
    // charged: 2 calls × (400 + 600) bytes / 4 bytes per token = 500.
    expect(alert!.tokensWastedEstimate).toBe(500);
  });

  it('does not re-fire for the exact same offending call group when an unrelated call arrives', () => {
    const detector = new RetryDetector();

    detector.recordToolCall(makeRecord({ toolName: 'Bash', success: false }));
    detector.recordToolCall(makeRecord({ toolName: 'Bash', success: false }));
    detector.recordToolCall(makeRecord({ toolName: 'Bash', success: false }));
    expect(detector.getMetrics().totalAlertsEmitted).toBe(1);

    // A call to a different tool shifts the window but leaves the same 3
    // Bash calls as the offending group — this must not re-count them.
    detector.recordToolCall(makeRecord({ toolName: 'Read', success: true }));
    expect(detector.getMetrics().totalAlertsEmitted).toBe(1);
  });

  it('fires again once a genuinely new occurrence joins the offending group', () => {
    const detector = new RetryDetector();

    detector.recordToolCall(makeRecord({ toolName: 'Bash', success: false }));
    detector.recordToolCall(makeRecord({ toolName: 'Bash', success: false }));
    detector.recordToolCall(makeRecord({ toolName: 'Bash', success: false }));
    expect(detector.getMetrics().totalAlertsEmitted).toBe(1);

    // A 4th failing Bash call is genuinely new information, worth its own alert.
    detector.recordToolCall(makeRecord({ toolName: 'Bash', success: false }));
    expect(detector.getMetrics().totalAlertsEmitted).toBe(2);
  });

  it('does not flag successful reads of different line ranges that share a long command prefix', () => {
    const detector = new RetryDetector();
    const cd = 'cd /Users/dev/repo/.claude/worktrees/o-1054;';

    detector.recordToolCall(
      makeRecord({
        command: `${cd} sed -n 1,200p src/metrics/session-tracker.ts`,
        inputHash: 'h1',
      }),
    );
    detector.recordToolCall(
      makeRecord({
        command: `${cd} sed -n 200,525p src/metrics/session-tracker.ts`,
        inputHash: 'h2',
      }),
    );
    detector.recordToolCall(
      makeRecord({
        command: `${cd} sed -n 160,300p src/storage/session-store.ts`,
        inputHash: 'h3',
      }),
    );
    detector.recordToolCall(
      makeRecord({
        command: `${cd} sed -n 440,720p src/storage/session-store.ts`,
        inputHash: 'h4',
      }),
    );

    expect(detector.getMetrics().totalAlertsEmitted).toBe(0);
    expect(detector.getMetrics().totalTokensWasted).toBe(0);
  });

  it('does not charge successful calls made before the first failure', () => {
    const detector = new RetryDetector();
    const cd = 'cd /Users/dev/repo/.claude/worktrees/o-1054;';

    detector.recordToolCall(makeRecord({ command: `${cd} sed -n 1,200p src/a.ts` }));
    detector.recordToolCall(makeRecord({ command: `${cd} sed -n 200,525p src/a.ts` }));
    detector.recordToolCall(makeRecord({ command: `${cd} sed -n 160,300p src/b.ts` }));
    detector.recordToolCall(
      makeRecord({ command: `${cd} sed -n 1,40p src/missing.ts`, success: false }),
    );

    expect(detector.getMetrics().totalAlertsEmitted).toBe(0);
    expect(detector.getMetrics().totalTokensWasted).toBe(0);
  });

  it('does not charge distinct successful reads that follow one failed read', () => {
    const detector = new RetryDetector();
    const cd = 'cd /Users/dev/repo/.claude/worktrees/o-1054;';

    detector.recordToolCall(
      makeRecord({ command: `${cd} sed -n 1,40p src/missing.ts`, success: false }),
    );
    detector.recordToolCall(makeRecord({ command: `${cd} sed -n 1,200p src/a.ts` }));
    detector.recordToolCall(makeRecord({ command: `${cd} sed -n 160,300p src/b.ts` }));

    expect(detector.getMetrics().totalAlertsEmitted).toBe(0);
    expect(detector.getMetrics().totalTokensWasted).toBe(0);
  });

  it('charges only the calls after the first failure', () => {
    const detector = new RetryDetector();

    detector.recordToolCall(makeRecord({ command: 'npm test' }));
    detector.recordToolCall(makeRecord({ command: 'npm test', success: false }));
    detector.recordToolCall(makeRecord({ command: 'npm test', success: false }));
    const alert = detector.recordToolCall(makeRecord({ command: 'npm test', success: false }));

    expect(alert?.occurrences).toBe(3);
    // 2 retries after the first failure, 500 bytes each, at 4 bytes per token.
    expect(detector.getMetrics().totalTokensWasted).toBe(250);
  });

  it('alerts on distinct failing calls even when a success came before them', () => {
    const detector = new RetryDetector();
    const call = (inputHash: string, success: boolean): ToolCallRecord =>
      makeRecord({ toolName: 'WebFetch', inputHash, success });

    detector.recordToolCall(call('h0', true));
    detector.recordToolCall(call('h1', false));
    detector.recordToolCall(call('h2', false));
    const alert = detector.recordToolCall(call('h3', false));

    expect(alert?.occurrences).toBe(3);
  });

  it('does not treat repeated successful calls as retries', () => {
    const detector = new RetryDetector();

    for (let i = 0; i < 5; i++) {
      detector.recordToolCall(
        makeRecord({ toolName: 'TaskList', success: true, inputHash: 'same-input' }),
      );
    }

    expect(detector.getMetrics().totalAlertsEmitted).toBe(0);
  });

  it('charges each repeated call at most once as the window slides', () => {
    const detector = new RetryDetector();
    const fail = (): ReturnType<typeof makeRecord> =>
      makeRecord({ toolName: 'Bash', success: false, inputSizeBytes: 400, outputSizeBytes: 600 });

    detector.recordToolCall(fail());
    detector.recordToolCall(fail());
    detector.recordToolCall(fail());
    detector.recordToolCall(fail());
    detector.recordToolCall(makeRecord({ toolName: 'Read' }));
    detector.recordToolCall(makeRecord({ toolName: 'Read', filePath: '/b.ts' }));

    // 3 repeats after the first failure, 1000 bytes each, at 4 bytes per token.
    expect(detector.getMetrics().totalTokensWasted).toBe(750);
    expect(detector.getMetrics().totalAlertsEmitted).toBe(2);
  });

  it('does not flag genuinely different calls of a tool with no metadata extractor', () => {
    // A tool outside extractInputMeta()'s switch (e.g. PowerShell, WebFetch,
    // a third-party MCP tool) carries no tool-specific fields, so every call
    // used to serialize identically regardless of how different the real
    // inputs were.
    const detector = new RetryDetector();

    detector.recordToolCall(
      makeRecord({ toolName: 'WebFetch', success: true, inputHash: 'aaaa1111bbbb2222' }),
    );
    detector.recordToolCall(
      makeRecord({ toolName: 'WebFetch', success: true, inputHash: 'cccc3333dddd4444' }),
    );
    const result = detector.recordToolCall(
      makeRecord({ toolName: 'WebFetch', success: true, inputHash: 'eeee5555ffff6666' }),
    );

    expect(result).toBeNull();
    expect(detector.getMetrics().totalAlertsEmitted).toBe(0);
  });

  it('does not flag distinct PowerShell calls whose shared session metadata dominates the serialized envelope', () => {
    // Reproduces a real false positive: every field below except
    // command/bashLeading/commandDescription/inputHash is identical across
    // all 4 calls, same as a real session's PowerShell calls sharing one
    // cwd/transcriptPath/permissionMode and near-constant classifier fields
    // from extractInputMeta().
    const detector = new RetryDetector();
    const constant = {
      toolName: 'PowerShell',
      success: true,
      cwd: 'C:\\Users\\dev\\preflight_test',
      transcriptPath:
        'C:\\Users\\dev\\.claude\\projects\\C--Users-dev-preflight-test\\d5be26f9-abcd.jsonl',
      permissionMode: 'auto',
      isTestCommand: false,
      isBuildCommand: false,
      isLintCommand: false,
      bashCategory: 'shell-other',
      bashDestructive: false,
      bashNetwork: false,
      commandTimeout: 600000,
    };
    const calls = [
      {
        command: 'Get-Date -Format o',
        bashLeading: 'Get-Date',
        commandDescription: 'Get current date/time',
        inputHash: 'a1b2c3d4e5f60718',
      },
      {
        command: '$PSVersionTable.PSVersion.ToString()',
        bashLeading: '$PSVersionTable.PSVersion.ToString',
        commandDescription: 'Get PowerShell version',
        inputHash: 'b2c3d4e5f6071829',
      },
      {
        command: '(Get-ChildItem -Path $PWD -File | Measure-Object).Count',
        bashLeading: 'Get-ChildItem',
        commandDescription: 'Count files in cwd',
        inputHash: 'c3d4e5f60718293a',
      },
      {
        command: '[System.Environment]::OSVersion.VersionString',
        bashLeading: '[System.Environment]::OSVersion.VersionString',
        commandDescription: 'Get OS version',
        inputHash: 'd4e5f60718293a4b',
      },
    ];

    let result = null;
    for (const call of calls) {
      result = detector.recordToolCall(makeRecord({ ...constant, ...call }));
    }

    expect(result).toBeNull();
    expect(detector.getMetrics().totalAlertsEmitted).toBe(0);
  });

  it('does not flag genuinely different calls to a parser-less tool whose random hashes coincidentally overlap under Levenshtein comparison', () => {
    // A tool outside extractInputMeta()'s switch (a third-party MCP tool
    // here) serializes to just `{toolName, inputHash}`. With a realistic
    // (long) tool name, unrelated 16-hex-char hashes still share enough
    // characters by chance for Levenshtein similarity to land above the 0.8
    // threshold if inputHash is Levenshtein-compared directly instead of by
    // equality — verified at 0.8561 against that direct-comparison approach.
    const detector = new RetryDetector();
    const toolName = 'mcp__plugin_context7_context7__resolve-library-id';
    const hashes = ['a1b2c3d4e5f60718', 'f00dfeed12345678', '13579bdf2468ace0', '0badc0de55aa11ff'];

    let result = null;
    for (const inputHash of hashes) {
      result = detector.recordToolCall(makeRecord({ toolName, success: true, inputHash }));
    }

    expect(result).toBeNull();
    expect(detector.getMetrics().totalAlertsEmitted).toBe(0);
  });

  it('still detects near-identical (not byte-identical) retries of a tool with real parser fields, even when every call has a distinct inputHash', () => {
    // A parser-rich tool's genuine near-identical retries (varying only the
    // test filter, e.g. re-running the same suite with different -t flags)
    // must not be capped by inputHash — inputHash differs on every call
    // here (it always does for non-identical real input), same as
    // production traffic. Verified numerically: 0.9091 group similarity
    // under the gated formula, comfortably above a 0.8 threshold.
    const detector = new RetryDetector({ similarityThreshold: 0.8 });

    detector.recordToolCall(
      makeRecord({
        toolName: 'Bash',
        success: false,
        command: 'npm test -- src/retry-detector.test.ts',
        inputHash: 'bbbb2222cccc0001',
      }),
    );
    detector.recordToolCall(
      makeRecord({
        toolName: 'Bash',
        success: true,
        command: 'npm test -- src/retry-detector.test.ts -t foo',
        inputHash: 'bbbb2222cccc0002',
      }),
    );
    const result = detector.recordToolCall(
      makeRecord({
        toolName: 'Bash',
        success: true,
        command: 'npm test -- src/retry-detector.test.ts -t bar',
        inputHash: 'bbbb2222cccc0003',
      }),
    );

    expect(result).not.toBeNull();
    expect(result!.similarity).toBeGreaterThanOrEqual(0.8);
  });

  it('does not conflate two different sessions running the same command once cwd/transcriptPath are stripped', () => {
    const detector = new RetryDetector();
    const sessionA = {
      sessionId: 'session-a',
      cwd: '/Users/dev/repo-a',
      transcriptPath: '/tmp/a.jsonl',
    };
    const sessionB = {
      sessionId: 'session-b',
      cwd: '/Users/dev/repo-b',
      transcriptPath: '/tmp/b.jsonl',
    };

    detector.recordToolCall(
      makeRecord({ ...sessionA, toolName: 'Bash', command: 'npm test', success: true }),
    );
    detector.recordToolCall(
      makeRecord({ ...sessionB, toolName: 'Bash', command: 'npm test', success: true }),
    );
    const result = detector.recordToolCall(
      makeRecord({ ...sessionA, toolName: 'Bash', command: 'npm test', success: true }),
    );

    // Only 2 of these 3 calls belong to session-a — below minOccurrences (3)
    // once correctly scoped per session, even though all 3 share toolName
    // and identical command text with cwd/transcriptPath now stripped.
    expect(result).toBeNull();
    expect(detector.getMetrics().totalAlertsEmitted).toBe(0);
  });

  it('still detects genuine identical retries of a tool with no metadata extractor', () => {
    const detector = new RetryDetector();

    detector.recordToolCall(
      makeRecord({ toolName: 'WebFetch', success: false, inputHash: 'aaaa1111bbbb2222' }),
    );
    detector.recordToolCall(
      makeRecord({ toolName: 'WebFetch', success: true, inputHash: 'aaaa1111bbbb2222' }),
    );
    const result = detector.recordToolCall(
      makeRecord({ toolName: 'WebFetch', success: true, inputHash: 'aaaa1111bbbb2222' }),
    );

    expect(result).not.toBeNull();
    expect(result!.similarity).toBe(1);
  });

  it('reset clears all state', () => {
    const detector = new RetryDetector();

    detector.recordToolCall(makeRecord({ toolName: 'Bash', success: false }));
    detector.recordToolCall(makeRecord({ toolName: 'Bash', success: false }));
    detector.recordToolCall(makeRecord({ toolName: 'Bash', success: false }));

    detector.reset('new-session');
    const metrics = detector.getMetrics();
    expect(metrics.alerts).toHaveLength(0);
    expect(metrics.totalTokensWasted).toBe(0);
    expect(metrics.totalAlertsEmitted).toBe(0);
  });

  it('tracks a running bySession breakdown incrementally, keyed by session id', () => {
    const detector = new RetryDetector();
    // Session A: one thrashing episode (3 failed Bash calls).
    detector.recordToolCall(makeRecord({ sessionId: 'sess-a', toolName: 'Bash', success: false }));
    detector.recordToolCall(makeRecord({ sessionId: 'sess-a', toolName: 'Bash', success: false }));
    detector.recordToolCall(makeRecord({ sessionId: 'sess-a', toolName: 'Bash', success: false }));
    // Sessionless calls (undefined sessionId) roll up under 'unknown': one thrashing episode.
    detector.recordToolCall(makeRecord({ sessionId: undefined, toolName: 'Read', success: false }));
    detector.recordToolCall(makeRecord({ sessionId: undefined, toolName: 'Read', success: false }));
    detector.recordToolCall(makeRecord({ sessionId: undefined, toolName: 'Read', success: false }));

    const metrics = detector.getMetrics();
    expect(metrics.totalAlertsEmitted).toBe(2);
    expect(Object.keys(metrics.bySession).sort()).toEqual(['sess-a', 'unknown']);
    expect(metrics.bySession['sess-a']?.alertCount).toBe(1);
    expect(metrics.bySession['unknown']?.alertCount).toBe(1);
  });

  it('caps the alerts buffer at 200 while totalAlertsEmitted keeps counting past it', () => {
    const detector = new RetryDetector({ windowSize: 3, minOccurrences: 3 });
    // Every failing call from the 3rd onward is a new occurrence in an
    // all-failed group, so each fires an alert. 203 calls -> 201 alerts,
    // well past the 200 cap.
    const CALLS = 203;
    for (let i = 0; i < CALLS; i++) {
      detector.recordToolCall(makeRecord({ toolName: 'Bash', success: false }));
    }

    const metrics = detector.getMetrics();
    expect(metrics.totalAlertsEmitted).toBe(CALLS - 2);
    expect(metrics.alerts).toHaveLength(200);
    expect(metrics.alerts.length).toBeLessThan(metrics.totalAlertsEmitted);
  });

  it('evicts the least-recently-touched session once bySession exceeds its 50-session cap', () => {
    const detector = new RetryDetector({ windowSize: 3, minOccurrences: 3 });
    // One thrashing episode per session, sessions 0..50 (51 distinct
    // sessions) — session 0 should be evicted once session 50 pushes the
    // map past its cap.
    for (let i = 0; i <= 50; i++) {
      const sessionId = `sess-${i}`;
      detector.recordToolCall(makeRecord({ sessionId, toolName: 'Bash', success: false }));
      detector.recordToolCall(makeRecord({ sessionId, toolName: 'Bash', success: false }));
      detector.recordToolCall(makeRecord({ sessionId, toolName: 'Bash', success: false }));
    }

    const metrics = detector.getMetrics();
    expect(Object.keys(metrics.bySession)).toHaveLength(50);
    expect(metrics.bySession['sess-0']).toBeUndefined();
    expect(metrics.bySession['sess-50']).toBeDefined();
  });

  it('respects custom window size', () => {
    const detector = new RetryDetector({ windowSize: 3, minOccurrences: 3 });

    detector.recordToolCall(makeRecord({ toolName: 'Read', success: false }));
    detector.recordToolCall(makeRecord({ toolName: 'Edit', success: true })); // breaks the window
    detector.recordToolCall(makeRecord({ toolName: 'Read', success: false }));
    // Only 2 Read calls in last 3 turns
    const result = detector.recordToolCall(makeRecord({ toolName: 'Read', success: false }));
    // Window of 3: [Edit, Read, Read] → only 2 Read calls
    expect(result).toBeNull();
  });

  it('fires multiple alerts for separate thrashing episodes', () => {
    const alerts: unknown[] = [];
    const detector = new RetryDetector({ onAlert: (a) => alerts.push(a) });

    // First thrashing episode
    detector.recordToolCall(makeRecord({ toolName: 'Bash', success: false }));
    detector.recordToolCall(makeRecord({ toolName: 'Bash', success: false }));
    detector.recordToolCall(makeRecord({ toolName: 'Bash', success: false }));
    expect(alerts).toHaveLength(1);

    // Interlude of successful calls to shift the window
    for (let i = 0; i < 10; i++) {
      detector.recordToolCall(makeRecord({ toolName: 'Read', success: true }));
    }

    // Second thrashing episode
    detector.recordToolCall(makeRecord({ toolName: 'Bash', success: false }));
    detector.recordToolCall(makeRecord({ toolName: 'Bash', success: false }));
    detector.recordToolCall(makeRecord({ toolName: 'Bash', success: false }));
    expect(alerts.length).toBeGreaterThan(1);
  });

  it('emitMetrics records expected metrics', () => {
    const aggregator = { record: jest.fn() };
    const detector = new RetryDetector();

    detector.recordToolCall(makeRecord({ toolName: 'Bash', success: false }));
    detector.recordToolCall(makeRecord({ toolName: 'Bash', success: false }));
    detector.recordToolCall(makeRecord({ toolName: 'Bash', success: false }));

    detector.emitMetrics(aggregator as never);
    expect(aggregator.record).toHaveBeenCalledWith('ai.retry.alerts_total', 1);
    expect(aggregator.record).toHaveBeenCalledWith('ai.retry.tokens_wasted', expect.any(Number));
  });

  it('emitMetrics does nothing when no alerts', () => {
    const aggregator = { record: jest.fn() };
    const detector = new RetryDetector();
    detector.emitMetrics(aggregator as never);
    expect(aggregator.record).not.toHaveBeenCalled();
  });
});

describe('RetryDetector fed by HookEventProcessor', () => {
  // Claude Code sends duration_ms on PostToolUse, so each record carries a
  // permissionWaitMs that differs per call even when the input is identical.
  function alertsFor(outcomes: readonly boolean[]): number {
    const dir = mkdtempSync(join(tmpdir(), 'retry-detector-hooks-'));
    try {
      const store = new LocalStore(dir);
      store.initialize();
      const detector = new RetryDetector();
      let alerts = 0;
      const processor = new HookEventProcessor({
        store,
        onRecord: (record) => {
          if (detector.recordToolCall(record)) alerts++;
        },
      });
      const toolInput = { command: 'npm test', description: 'Run tests' };
      processor.processEvents(
        outcomes.flatMap((success, i): HookEvent[] => {
          const start = 10_000 + i * 5_000;
          const nativeDurationMs = 800;
          const end = start + nativeDurationMs + 100 + i * 26;
          return [
            {
              mode: 'pre',
              tool: 'Bash',
              timestamp: start,
              toolUseId: `tu-${i}`,
              sessionId: 's',
              inputSize: 40,
              inputHash: 'a1b2c3d4e5f60718',
              toolInput,
            },
            {
              mode: 'post',
              tool: 'Bash',
              timestamp: end,
              toolUseId: `tu-${i}`,
              sessionId: 's',
              success,
              nativeDurationMs,
              outputSize: 500,
              ...(!success && { error: 'Command exited with non-zero status code 1' }),
            },
          ];
        }),
      );
      return alerts;
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  it.each([
    ['fail, fail, ok', [false, false, true]],
    ['ok, fail, fail, ok', [true, false, false, true]],
    ['fail, fail, fail', [false, false, false]],
  ])('alerts once for an identical retry run: %s', (_label, outcomes) => {
    expect(alertsFor(outcomes)).toBe(1);
  });
});

describe('RetryDetector exact-match ignores per-call fields', () => {
  it.each<[string, (i: number) => Partial<ToolCallRecord>]>([
    ['permissionWaitMs', (i) => ({ permissionWaitMs: 100 + i * 26 })],
    [
      'activeSkill',
      (i) => ({ activeSkill: { name: 'deploy', source: 'tool', runId: `run-${i}` } }),
    ],
    ['exitCode', (i) => ({ exitCode: i < 2 ? 1 : 0 })],
    ['editSuccess', (i) => ({ editSuccess: i >= 2 })],
    ['editMatched', (i) => ({ editMatched: i >= 2 })],
    ['editErrorReason', (i) => (i < 2 ? { editErrorReason: 'no match' } : {})],
    ['grepMatchCount', (i) => ({ grepMatchCount: i })],
    ['grepResultLines', (i) => ({ grepResultLines: i })],
    ['agentCompleted', (i) => ({ agentCompleted: i >= 2 })],
    ['agentInterrupted', (i) => ({ agentInterrupted: i < 2 })],
    ['agentResultLength', (i) => ({ agentResultLength: i * 10 })],
    ['spawnedAgentId', (i) => ({ spawnedAgentId: `ag-${i}` })],
    ['createdPrNumber', (i) => (i >= 2 ? { createdPrNumber: '42' } : {})],
    ['createdPrRepo', (i) => (i >= 2 ? { createdPrRepo: 'acme/widgets' } : {})],
  ])('counts fail, fail, ok with identical input when %s varies', (_label, perCall) => {
    const detector = new RetryDetector();
    const alerts = [false, false, true].map((success, i) =>
      detector.recordToolCall(
        makeRecord({ success, command: 'npm test', inputHash: 'a1b2c3d4e5f60718', ...perCall(i) }),
      ),
    );
    expect(alerts.filter((a) => a !== null)).toHaveLength(1);
  });
});

describe('RetryDetector.amendToolCall()', () => {
  const run = (amend: boolean) => {
    const detector = new RetryDetector();
    const fail = (command: string) => makeRecord({ command, success: false });
    detector.recordToolCall(fail('npm test -- a'));
    detector.recordToolCall(fail('cargo build --release'));
    const flipped = makeRecord({ command: 'make lint', success: true });
    detector.recordToolCall(flipped);
    if (amend) detector.amendToolCall({ ...flipped, success: false });
    return detector.recordToolCall(fail('go vet ./...'))?.occurrences ?? null;
  };

  it('groups later calls with a counted call that turned out to fail', () => {
    expect([run(false), run(true)]).toEqual([null, 4]);
  });

  it('takes the amend for the oldest call in the window', () => {
    const detector = new RetryDetector();
    const flipped = makeRecord({ command: 'make lint', success: true });
    detector.recordToolCall(flipped);
    detector.amendToolCall({ ...flipped, success: false });
    detector.recordToolCall(makeRecord({ command: 'npm test -- a', success: false }));
    const alert = detector.recordToolCall(makeRecord({ command: 'go vet', success: false }));
    expect(alert?.occurrences).toBe(3);
  });

  it('ignores an amend for a call that left the window', () => {
    const detector = new RetryDetector({ windowSize: 3 });
    const early = makeRecord({ command: 'make lint', success: true });
    detector.recordToolCall(early);
    for (const command of ['a', 'b', 'c']) detector.recordToolCall(makeRecord({ command }));
    detector.amendToolCall({ ...early, success: false });
    detector.recordToolCall(makeRecord({ command: 'd', success: false }));
    expect(detector.getMetrics().totalAlertsEmitted).toBe(0);
  });
});
