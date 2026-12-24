import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { findLogLine, findLogLines, getLogOutput } from '../__test-utils__/log-output.js';
import { LocalStore } from '../storage/local-store.js';
import { CopilotUsageWatcher, defaultWorkspaceStorageRoots } from './copilot-usage-watcher.js';

const STDERR_WRITE = process.stderr.write;

function mkTmp(): string {
  return mkdtempSync(join(tmpdir(), 'copilot-usage-watcher-test-'));
}

const SESSION_ID = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
const WORKSPACE_HASH = '25108083c218e7e7032f161e4f9e5162';

/**
 * Build a VS Code Copilot debug-log `llm_request` line — the shape observed
 * in a real main.jsonl (see copilot-usage-watcher.ts header for provenance).
 */
function makeLlmRequestLine(opts: {
  responseId?: string;
  sid?: string;
  ts?: number;
  model?: string | null;
  inputTokens?: number;
  outputTokens?: number;
  cachedTokens?: number;
  type?: string;
}): string {
  const attrs: Record<string, unknown> = {
    debugName: 'panel/editAgent',
    ttft: 5000,
    maxTokens: 64000,
    copilotUsageNanoAiu: 80337250000,
  };
  if (opts.model !== null) attrs.model = opts.model ?? 'claude-opus-4-7';
  if (opts.inputTokens !== undefined || true) attrs.inputTokens = opts.inputTokens ?? 62362;
  attrs.outputTokens = opts.outputTokens ?? 477;
  attrs.cachedTokens = opts.cachedTokens ?? 0;
  if (opts.responseId !== null) attrs.responseId = opts.responseId ?? 'resp_1';
  return JSON.stringify({
    ts: opts.ts ?? 1786151170779,
    dur: 10911,
    sid: opts.sid ?? SESSION_ID,
    type: opts.type ?? 'llm_request',
    name: 'chat:claude-opus-4-7',
    spanId: 'b062b7d0471b2a66',
    status: 'ok',
    attrs,
  });
}

describe('CopilotUsageWatcher', () => {
  let storagePath: string;
  let workspaceStorageRoot: string;
  let logPath: string;

  beforeEach(() => {
    process.stderr.write = jest.fn(() => true) as unknown as typeof process.stderr.write;
    storagePath = mkTmp();
    workspaceStorageRoot = mkTmp();
    const logDir = join(
      workspaceStorageRoot,
      WORKSPACE_HASH,
      'GitHub.copilot-chat',
      'debug-logs',
      SESSION_ID,
    );
    mkdirSync(logDir, { recursive: true });
    logPath = join(logDir, 'main.jsonl');
  });

  afterEach(() => {
    process.stderr.write = STDERR_WRITE;
    rmSync(storagePath, { recursive: true, force: true });
    rmSync(workspaceStorageRoot, { recursive: true, force: true });
  });

  function readTokenEvents(sessionId = SESSION_ID): Record<string, unknown>[] {
    const bufPath = join(storagePath, `buffer-${sessionId}.jsonl`);
    if (!existsSync(bufPath)) return [];
    return readFileSync(bufPath, 'utf-8')
      .split('\n')
      .filter(Boolean)
      .map((l) => JSON.parse(l) as Record<string, unknown>)
      .filter((l) => l.mode === 'token');
  }

  /** `parentSessionId: null` builds an unscoped (--local) watcher. */
  function makeWatcher(overrides?: { parentSessionId?: string | null }): CopilotUsageWatcher {
    const parentSessionId =
      overrides?.parentSessionId === null ? undefined : (overrides?.parentSessionId ?? SESSION_ID);
    return new CopilotUsageWatcher({
      storagePath,
      workspaceStorageRoots: [workspaceStorageRoot],
      parentSessionId,
    });
  }

  function makeOversizeLine(
    responseId: string,
    layout: 'tokens-at-end' | 'tokens-in-middle',
  ): string {
    const pad = 'x'.repeat(3 * 1024 * 1024);
    const attrs =
      layout === 'tokens-at-end'
        ? {
            model: 'claude-opus-4-7',
            responseId,
            inputMessages: pad + pad,
            inputTokens: 1000,
            outputTokens: 100,
            cachedTokens: 0,
          }
        : {
            model: 'claude-opus-4-7',
            responseId,
            padBefore: pad,
            inputTokens: 1000,
            outputTokens: 100,
            cachedTokens: 0,
            padAfter: pad,
          };
    return JSON.stringify({ ts: 1786151170779, sid: SESSION_ID, type: 'llm_request', attrs });
  }

  it('emits a token line for each llm_request record', () => {
    writeFileSync(logPath, makeLlmRequestLine({ responseId: 'resp_1' }) + '\n');
    const watcher = makeWatcher();
    watcher.poll();
    const events = readTokenEvents();
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      mode: 'token',
      sessionId: SESSION_ID,
      messageId: 'resp_1',
      model: 'claude-opus-4-7',
      inputTokens: 62362,
      outputTokens: 477,
      cacheReadTokens: 0,
      cacheCreationTokens: 0,
      timestamp: 1786151170779,
    });
  });

  it('subtracts cachedTokens from inputTokens (VS Code inputTokens is cache-inclusive)', () => {
    // Real observed record shape: inputTokens 65016, cachedTokens 62361 —
    // only the difference is genuinely new (uncached) input.
    writeFileSync(logPath, makeLlmRequestLine({ inputTokens: 65016, cachedTokens: 62361 }) + '\n');
    makeWatcher().poll();
    expect(readTokenEvents()[0]).toMatchObject({
      inputTokens: 65016 - 62361,
      cacheReadTokens: 62361,
    });
  });

  it('clamps input to 0 if cachedTokens somehow exceeds inputTokens', () => {
    writeFileSync(logPath, makeLlmRequestLine({ inputTokens: 100, cachedTokens: 500 }) + '\n');
    makeWatcher().poll();
    expect(readTokenEvents()[0]).toMatchObject({ inputTokens: 0, cacheReadTokens: 500 });
  });

  it('maps cachedTokens to cacheReadTokens', () => {
    writeFileSync(logPath, makeLlmRequestLine({ cachedTokens: 5000 }) + '\n');
    makeWatcher().poll();
    expect(readTokenEvents()[0]).toMatchObject({ cacheReadTokens: 5000 });
  });

  it('ignores records that are not llm_request', () => {
    writeFileSync(
      logPath,
      makeLlmRequestLine({ type: 'tool_call' }) +
        '\n' +
        makeLlmRequestLine({ type: 'span' }) +
        '\n',
    );
    makeWatcher().poll();
    expect(readTokenEvents()).toHaveLength(0);
  });

  it('skips llm_request records with no model', () => {
    writeFileSync(logPath, makeLlmRequestLine({ model: null }) + '\n');
    makeWatcher().poll();
    expect(readTokenEvents()).toHaveLength(0);
  });

  it('does not re-emit already-processed records across polls (byte cursor)', () => {
    writeFileSync(logPath, makeLlmRequestLine({ responseId: 'resp_1' }) + '\n');
    const watcher = makeWatcher();
    watcher.poll();
    watcher.poll();
    expect(readTokenEvents()).toHaveLength(1);
  });

  it('picks up records appended after the first poll', () => {
    writeFileSync(logPath, makeLlmRequestLine({ responseId: 'resp_1' }) + '\n');
    const watcher = makeWatcher();
    watcher.poll();
    writeFileSync(
      logPath,
      makeLlmRequestLine({ responseId: 'resp_1' }) +
        '\n' +
        makeLlmRequestLine({ responseId: 'resp_2', ts: 1786151180000 }) +
        '\n',
    );
    watcher.poll();
    const events = readTokenEvents();
    expect(events).toHaveLength(2);
    expect(events[1]).toMatchObject({ messageId: 'resp_2' });
  });

  it('cursor survives watcher restart', () => {
    writeFileSync(logPath, makeLlmRequestLine({ responseId: 'resp_1' }) + '\n');
    makeWatcher().poll();
    makeWatcher().poll();
    expect(readTokenEvents()).toHaveLength(1);
  });

  it('scoped mode ignores other sessions', () => {
    const otherId = 'bbbbbbbb-cccc-dddd-eeee-ffffffffffff';
    const otherDir = join(
      workspaceStorageRoot,
      WORKSPACE_HASH,
      'GitHub.copilot-chat',
      'debug-logs',
      otherId,
    );
    mkdirSync(otherDir, { recursive: true });
    writeFileSync(join(otherDir, 'main.jsonl'), makeLlmRequestLine({ sid: otherId }) + '\n');
    makeWatcher().poll();
    expect(readTokenEvents(otherId)).toHaveLength(0);
  });

  it('unscoped mode discovers all recent session logs', () => {
    const otherId = 'bbbbbbbb-cccc-dddd-eeee-ffffffffffff';
    const otherDir = join(
      workspaceStorageRoot,
      WORKSPACE_HASH,
      'GitHub.copilot-chat',
      'debug-logs',
      otherId,
    );
    mkdirSync(otherDir, { recursive: true });
    writeFileSync(logPath, makeLlmRequestLine({ responseId: 'resp_a' }) + '\n');
    writeFileSync(
      join(otherDir, 'main.jsonl'),
      makeLlmRequestLine({ sid: otherId, responseId: 'resp_b' }) + '\n',
    );
    const watcher = new CopilotUsageWatcher({
      storagePath,
      workspaceStorageRoots: [workspaceStorageRoot],
    });
    watcher.poll();
    expect(readTokenEvents(SESSION_ID)).toHaveLength(1);
    expect(readTokenEvents(otherId)).toHaveLength(1);
  });

  it('attributes events to the record sid, falling back to the directory session id', () => {
    // sid present but different from dir name — record sid wins (hook buffer
    // routing is keyed by the same session_id VS Code sends in both places).
    const recordSid = 'cccccccc-dddd-eeee-ffff-000000000000';
    writeFileSync(logPath, makeLlmRequestLine({ sid: recordSid }) + '\n');
    new CopilotUsageWatcher({ storagePath, workspaceStorageRoots: [workspaceStorageRoot] }).poll();
    expect(readTokenEvents(recordSid)).toHaveLength(1);
  });

  it('tolerates malformed JSON lines and counts them as parse errors', () => {
    writeFileSync(logPath, 'not json{{{\n' + makeLlmRequestLine({}) + '\n');
    const watcher = makeWatcher();
    watcher.poll();
    expect(readTokenEvents()).toHaveLength(1);
    expect(watcher.getHealth().parseErrors).toBe(1);
  });

  it('handles a missing workspaceStorage root without throwing', () => {
    const watcher = new CopilotUsageWatcher({
      storagePath,
      workspaceStorageRoots: [join(workspaceStorageRoot, 'does-not-exist')],
      parentSessionId: SESSION_ID,
    });
    expect(() => watcher.poll()).not.toThrow();
    expect(readTokenEvents()).toHaveLength(0);
  });

  it('start()/stop() are idempotent', () => {
    const watcher = makeWatcher();
    watcher.start();
    watcher.start();
    watcher.stop();
    watcher.stop();
  });

  it('unscoped mode skips sessions owned by a live --stdio heartbeat', () => {
    writeFileSync(logPath, makeLlmRequestLine({ responseId: 'resp_a' }) + '\n');
    const localStore = {
      getActiveSessionIdsFromHeartbeats: () => new Set([SESSION_ID]),
    } as unknown as LocalStore;
    const watcher = new CopilotUsageWatcher({
      storagePath,
      workspaceStorageRoots: [workspaceStorageRoot],
      localStore,
    });
    watcher.poll();
    expect(readTokenEvents()).toHaveLength(0);
  });

  it('processes a record whose line exceeds one poll read window', () => {
    // Real main.jsonl lines carry full inputMessages payloads and routinely
    // exceed 64 KiB; a single record must survive multi-poll assembly.
    const bigLine = JSON.stringify({
      ts: 1786151170779,
      sid: SESSION_ID,
      type: 'llm_request',
      attrs: {
        model: 'claude-opus-4-7',
        responseId: 'resp_big',
        inputTokens: 10,
        outputTokens: 5,
        cachedTokens: 0,
        inputMessages: 'x'.repeat(200 * 1024),
      },
    });
    writeFileSync(logPath, bigLine + '\n');
    const watcher = makeWatcher();
    for (let i = 0; i < 8; i++) watcher.poll();
    const events = readTokenEvents();
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ messageId: 'resp_big', inputTokens: 10 });
  });

  it('counts an llm_request whose single line exceeds the 4 MiB partial-line cap', () => {
    writeFileSync(logPath, makeOversizeLine('resp_big', 'tokens-at-end') + '\n');
    const watcher = makeWatcher();
    for (let i = 0; i < 12; i++) watcher.poll();
    expect(readTokenEvents()).toHaveLength(1);
    expect(readTokenEvents()[0]).toMatchObject({
      messageId: 'resp_big',
      inputTokens: 1000,
      outputTokens: 100,
    });
  });

  it('emits no record, and counts a parse error, when an oversize line hides its token fields', () => {
    writeFileSync(logPath, makeOversizeLine('resp_hidden', 'tokens-in-middle') + '\n');
    const watcher = makeWatcher();
    for (let i = 0; i < 12; i++) watcher.poll();
    expect(readTokenEvents()).toEqual([]);
    expect(watcher.getHealth().parseErrors).toBe(1);
  });

  it('reads a session log untouched for longer than discoveryHours when it has unread bytes', () => {
    writeFileSync(logPath, makeLlmRequestLine({ responseId: 'resp_1' }) + '\n');
    makeWatcher().poll();

    writeFileSync(
      logPath,
      makeLlmRequestLine({ responseId: 'resp_1' }) +
        '\n' +
        makeLlmRequestLine({ responseId: 'resp_2' }) +
        '\n',
    );
    const twoDaysAgo = (Date.now() - 48 * 3_600_000) / 1000;
    utimesSync(logPath, twoDaysAgo, twoDaysAgo);

    makeWatcher({ parentSessionId: null }).poll();

    expect(readTokenEvents().map((e) => e.messageId)).toEqual(['resp_1', 'resp_2']);
  });

  it('does not corrupt the first line of a truncated log with a carried partial line', () => {
    const line1 = makeLlmRequestLine({ responseId: 'resp_1' });
    const line2 = makeLlmRequestLine({ responseId: 'resp_2' });
    writeFileSync(logPath, line1 + '\n' + line2.slice(0, line2.length - 20));
    const watcher = makeWatcher();
    watcher.poll();

    writeFileSync(logPath, makeLlmRequestLine({ responseId: 'resp_3' }) + '\n');
    watcher.poll();

    expect(readTokenEvents().map((e) => e.messageId)).toEqual(['resp_1', 'resp_3']);
  });

  it('reads the whole head of a replacement log that is larger than the old cursor', () => {
    const line1 = makeLlmRequestLine({ responseId: 'resp_1' });
    const line2 = makeLlmRequestLine({ responseId: 'resp_2' });
    writeFileSync(logPath, line1 + '\n' + line2.slice(0, line2.length - 20));
    const watcher = makeWatcher();
    watcher.poll();

    const replacement = ['resp_a', 'resp_b', 'resp_c', 'resp_d']
      .map((responseId, i) => makeLlmRequestLine({ responseId, ts: 1786151180000 + i }) + '\n')
      .join('');
    writeFileSync(logPath, replacement);
    watcher.poll();

    expect(readTokenEvents().map((e) => e.messageId)).toEqual([
      'resp_1',
      'resp_a',
      'resp_b',
      'resp_c',
      'resp_d',
    ]);
  });

  it('keeps reading a log whose cursor predates the head fingerprint', () => {
    const line1 = makeLlmRequestLine({ responseId: 'resp_1' });
    writeFileSync(logPath, line1 + '\n');
    writeFileSync(
      join(storagePath, `.copilot-usage-pos-${SESSION_ID}`),
      JSON.stringify({ bytePos: line1.length + 1, partialLine: '' }),
    );
    writeFileSync(logPath, line1 + '\n' + makeLlmRequestLine({ responseId: 'resp_2' }) + '\n');
    makeWatcher().poll();

    expect(readTokenEvents().map((e) => e.messageId)).toEqual(['resp_2']);
  });

  it('reads a log whose first line was still growing when it was first polled', () => {
    const line1 = makeLlmRequestLine({ responseId: 'resp_1' });
    writeFileSync(logPath, line1.slice(0, 40));
    const watcher = makeWatcher();
    watcher.poll();
    writeFileSync(logPath, line1 + '\n' + makeLlmRequestLine({ responseId: 'resp_2' }) + '\n');
    watcher.poll();

    expect(readTokenEvents().map((e) => e.messageId)).toEqual(['resp_1', 'resp_2']);
  });

  it('picks up a cursor that another process creates after the first discovery', () => {
    const line1 = makeLlmRequestLine({ responseId: 'resp_1' });
    writeFileSync(logPath, line1 + '\n');
    const twoDaysAgo = (Date.now() - 48 * 3_600_000) / 1000;
    utimesSync(logPath, twoDaysAgo, twoDaysAgo);
    const watcher = makeWatcher({ parentSessionId: null });
    watcher.poll();
    expect(readTokenEvents()).toEqual([]);

    writeFileSync(
      join(storagePath, `.copilot-usage-pos-${SESSION_ID}`),
      JSON.stringify({ bytePos: 0, partialLine: '' }),
    );
    watcher.poll();

    expect(readTokenEvents().map((e) => e.messageId)).toEqual(['resp_1']);
  });

  describe('oversize lines', () => {
    const PAD = 'x'.repeat(5 * 1024 * 1024);
    const HEAD_CHARS = 64 * 1024;

    function pollOversize(line: string): CopilotUsageWatcher {
      writeFileSync(logPath, line + '\n');
      const watcher = makeWatcher();
      for (let i = 0; i < 12; i++) watcher.poll();
      return watcher;
    }

    it('does not record a token count cut by the head boundary', () => {
      const lead =
        '{"ts":1786151170779,"sid":"' +
        SESSION_ID +
        '","type":"llm_request","attrs":{"model":"claude-opus-4-7","responseId":"resp_cut","padA":"';
      const key = '","inputTokens":';
      const filler = 'x'.repeat(HEAD_CHARS - lead.length - key.length - 2);
      const line = `${lead}${filler}${key}62362,"padB":"${PAD}","outputTokens":5,"cachedTokens":0}}`;
      expect(line.slice(0, HEAD_CHARS).endsWith('"inputTokens":62')).toBe(true);

      const watcher = pollOversize(line);

      expect(readTokenEvents()).toEqual([]);
      expect(watcher.getHealth().parseErrors).toBe(1);
    });

    it('defaults cachedTokens to 0 when the oversize line never states it', () => {
      const line = JSON.stringify({
        ts: 1786151170779,
        sid: SESSION_ID,
        type: 'llm_request',
        attrs: {
          model: 'claude-opus-4-7',
          responseId: 'resp_nocache',
          inputMessages: PAD,
          inputTokens: 1000,
          outputTokens: 100,
        },
      });

      pollOversize(line);

      expect(readTokenEvents()[0]).toMatchObject({
        messageId: 'resp_nocache',
        inputTokens: 1000,
        outputTokens: 100,
        cacheReadTokens: 0,
      });
    });

    it('recovers an llm_request whose type sits beyond the head window', () => {
      const line = JSON.stringify({
        attrs: {
          inputMessages: PAD,
          model: 'claude-opus-4-7',
          responseId: 'resp_late_type',
          inputTokens: 1000,
          outputTokens: 100,
          cachedTokens: 0,
        },
        ts: 1786151170779,
        sid: SESSION_ID,
        type: 'llm_request',
      });

      pollOversize(line);

      expect(readTokenEvents().map((e) => e.messageId)).toEqual(['resp_late_type']);
    });

    it('counts a parse error for an llm_request that hides its usage and its type', () => {
      const line = JSON.stringify({
        attrs: { model: 'claude-opus-4-7', responseId: 'resp_hidden', padA: PAD, inputTokens: 1 },
        padB: PAD,
        type: 'llm_request',
      });

      const watcher = pollOversize(line);

      expect(readTokenEvents()).toEqual([]);
      expect(watcher.getHealth().parseErrors).toBe(1);
    });

    it('refuses an oversize line whose head and tail disagree on the model', () => {
      const line = JSON.stringify({
        ts: 1786151170779,
        sid: SESSION_ID,
        type: 'llm_request',
        attrs: {
          model: 'claude-opus-4-7',
          responseId: 'resp_ambiguous',
          inputMessages: PAD,
          inputTokens: 1000,
          outputTokens: 100,
        },
        routing: { model: 'gpt-5' },
      });

      const watcher = pollOversize(line);

      expect(readTokenEvents()).toEqual([]);
      expect(watcher.getHealth().parseErrors).toBe(1);
    });

    it('accepts an oversize line whose head and tail repeat the same model', () => {
      const line = JSON.stringify({
        ts: 1786151170779,
        sid: SESSION_ID,
        type: 'llm_request',
        attrs: {
          model: 'claude-opus-4-7',
          responseId: 'resp_repeat',
          inputMessages: PAD,
          inputTokens: 1000,
          outputTokens: 100,
        },
        routing: { model: 'claude-opus-4-7' },
      });

      pollOversize(line);

      expect(readTokenEvents().map((e) => e.messageId)).toEqual(['resp_repeat']);
    });

    it('does not count a parse error for an oversize record that is not an llm_request', () => {
      const line = JSON.stringify({ attrs: { payload: PAD }, type: 'tool_call' });

      const watcher = pollOversize(line);

      expect(readTokenEvents()).toEqual([]);
      expect(watcher.getHealth().parseErrors).toBe(0);
    });
  });

  it('includes VS Code Remote server roots so WSL/SSH/dev-container sessions are found', () => {
    const roots = defaultWorkspaceStorageRoots();
    const home = homedir();
    expect(roots).toContain(join(home, '.vscode-server', 'data', 'User', 'workspaceStorage'));
    expect(roots).toContain(
      join(home, '.vscode-server-insiders', 'data', 'User', 'workspaceStorage'),
    );
    expect(roots).toContain(join(home, '.vscode-remote', 'data', 'User', 'workspaceStorage'));
  });

  it('reports health counters', () => {
    writeFileSync(logPath, makeLlmRequestLine({}) + '\n');
    const watcher = makeWatcher();
    watcher.poll();
    const health = watcher.getHealth();
    expect(health.filesWatched).toBe(1);
    expect(health.linesRead).toBe(1);
    expect(health.bytesRead).toBeGreaterThan(0);
  });

  it('does not flag debug logging as disabled when a debug-logs directory exists', () => {
    writeFileSync(logPath, makeLlmRequestLine({}) + '\n');
    const watcher = makeWatcher();
    watcher.poll();
    expect(watcher.getHealth().debugLoggingLikelyDisabled).toBe(false);
  });

  it('flags debug logging as likely disabled when a workspace root exists but has no debug-logs directory', () => {
    // A real VS Code install (workspace root present) with the off-by-default
    // github.copilot.chat.agentDebugLog.fileLogging.enabled setting never
    // writes a debug-logs directory — the watcher would otherwise observe
    // nothing with no indication why.
    const emptyRoot = mkTmp();
    try {
      const watcher = new CopilotUsageWatcher({
        storagePath,
        workspaceStorageRoots: [emptyRoot],
      });
      watcher.poll();
      expect(watcher.getHealth().debugLoggingLikelyDisabled).toBe(true);
    } finally {
      rmSync(emptyRoot, { recursive: true, force: true });
    }
  });

  it('does not flag disabled when no workspace root exists at all (cannot conclude)', () => {
    const watcher = new CopilotUsageWatcher({
      storagePath,
      workspaceStorageRoots: [join(workspaceStorageRoot, 'no-such-root')],
    });
    watcher.poll();
    expect(watcher.getHealth().debugLoggingLikelyDisabled).toBe(false);
  });

  it('warns once, naming the enable setting, when debug logging is disabled', () => {
    const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
    const emptyRoot = mkTmp();
    try {
      const watcher = new CopilotUsageWatcher({
        storagePath,
        workspaceStorageRoots: [emptyRoot],
      });
      watcher.poll();
      watcher.poll();
      const output = getLogOutput(errorSpy);
      const matches = output.split('agentDebugLog.fileLogging.enabled').length - 1;
      expect(matches).toBe(1);
    } finally {
      errorSpy.mockRestore();
      rmSync(emptyRoot, { recursive: true, force: true });
    }
  });

  it('logs the cause of an error, not just the watcher name', () => {
    if (process.getuid?.() === 0) return; // root bypasses permission checks
    writeFileSync(logPath, makeLlmRequestLine({ responseId: 'resp_1' }) + '\n');
    chmodSync(logPath, 0o000);
    const logged = jest.spyOn(console, 'error').mockImplementation(() => {});
    try {
      makeWatcher().poll();
      expect(findLogLine(logged, 'CopilotUsageWatcher error')).toMatchObject({
        error: expect.stringContaining('EACCES'),
      });
    } finally {
      logged.mockRestore();
      chmodSync(logPath, 0o600);
    }
  });

  it('logs a failure that repeats every poll once a minute, with a count', () => {
    if (process.getuid?.() === 0) return; // root bypasses permission checks
    writeFileSync(logPath, makeLlmRequestLine({ responseId: 'resp_1' }) + '\n');
    chmodSync(logPath, 0o000);
    const watcher = makeWatcher();
    const logged = jest.spyOn(console, 'error').mockImplementation(() => {});
    const start = Date.now();
    const now = jest.spyOn(Date, 'now').mockReturnValue(start);
    try {
      for (let i = 0; i < 3; i++) watcher.poll();
      expect(findLogLines(logged, 'CopilotUsageWatcher error')).toHaveLength(1);

      now.mockReturnValue(start + 61_000);
      watcher.poll();
      const lines = findLogLines(logged, 'CopilotUsageWatcher error');
      expect(lines).toHaveLength(2);
      expect(lines[1]).toMatchObject({ code: 'EACCES', suppressed: 2 });
    } finally {
      now.mockRestore();
      logged.mockRestore();
      chmodSync(logPath, 0o600);
    }
  });

  describe('across crashes and write failures', () => {
    let cursorPath: string;

    beforeEach(() => {
      cursorPath = join(storagePath, `.copilot-usage-pos-${SESSION_ID}`);
    });

    const emittedMessageIds = () => readTokenEvents().map((e) => e.messageId);

    it('does not re-emit already-emitted records when the cursor file is left empty by a crash', () => {
      writeFileSync(
        logPath,
        makeLlmRequestLine({ responseId: 'resp_1' }) +
          '\n' +
          makeLlmRequestLine({ responseId: 'resp_2' }) +
          '\n',
      );
      makeWatcher().poll();
      expect(emittedMessageIds()).toEqual(['resp_1', 'resp_2']);

      // writeFileSync truncates before writing; a kill in between leaves an empty cursor.
      writeFileSync(cursorPath, '');
      makeWatcher().poll();

      expect(emittedMessageIds()).toEqual(['resp_1', 'resp_2']);
    });

    it('claims a record under the session whose buffer it is appended to', () => {
      const otherSid = '11111111-2222-3333-4444-555555555555';
      writeFileSync(
        logPath,
        makeLlmRequestLine({ responseId: 'resp_dir' }) +
          '\n' +
          makeLlmRequestLine({ responseId: 'resp_other', sid: otherSid }) +
          '\n',
      );
      makeWatcher().poll();

      expect(readTokenEvents(SESSION_ID).map((e) => e.messageId)).toEqual(['resp_dir']);
      expect(readTokenEvents(otherSid).map((e) => e.messageId)).toEqual(['resp_other']);
      const ledgerDir = join(storagePath, 'billed-turns');
      const claims = readdirSync(ledgerDir)
        .flatMap((f) => readFileSync(join(ledgerDir, f), 'utf8').split('\n'))
        .filter((l) => l.trim() !== '')
        .map((l) => JSON.parse(l) as { m: string; s: string });
      expect(claims.find((c) => c.m === 'resp_dir')?.s).toBe(SESSION_ID);
      expect(claims.find((c) => c.m === 'resp_other')?.s).toBe(otherSid);

      rmSync(cursorPath);
      makeWatcher().poll();
      expect(readTokenEvents(SESSION_ID)).toHaveLength(1);
      expect(readTokenEvents(otherSid)).toHaveLength(1);
    });

    it('does not re-emit already-emitted records when the cursor file is truncated JSON', () => {
      writeFileSync(
        logPath,
        makeLlmRequestLine({ responseId: 'resp_1' }) +
          '\n' +
          makeLlmRequestLine({ responseId: 'resp_2' }) +
          '\n',
      );
      makeWatcher().poll();

      writeFileSync(cursorPath, '{"bytePos":');
      makeWatcher().poll();

      expect(emittedMessageIds()).toEqual(['resp_1', 'resp_2']);
    });

    it('retries a read whose buffer append failed and emits each record once', () => {
      writeFileSync(
        logPath,
        makeLlmRequestLine({ responseId: 'resp_1' }) +
          '\n' +
          makeLlmRequestLine({ responseId: 'resp_2' }) +
          '\n',
      );
      const bufPath = join(storagePath, `buffer-${SESSION_ID}.jsonl`);
      mkdirSync(bufPath);
      const watcher = makeWatcher();

      watcher.poll();
      rmSync(bufPath, { recursive: true });
      watcher.poll();
      watcher.poll();

      expect(emittedMessageIds()).toEqual(['resp_1', 'resp_2']);
    });

    it('warns once a minute, with a count, while the buffer stays unwritable', () => {
      writeFileSync(logPath, makeLlmRequestLine({ responseId: 'resp_1' }) + '\n');
      mkdirSync(join(storagePath, `buffer-${SESSION_ID}.jsonl`));
      const logged = jest.spyOn(console, 'error').mockImplementation(() => {});
      const warnings = () =>
        logged.mock.calls
          .map(([line]) => JSON.parse(String(line)) as Record<string, unknown>)
          .filter((l) => l.level === 'warn' && l.component === 'copilot-usage-watcher');
      const watcher = makeWatcher();
      const start = Date.now();
      const now = jest.spyOn(Date, 'now');
      try {
        now.mockReturnValue(start);
        for (let i = 0; i < 5; i++) watcher.poll();
        expect(warnings()).toHaveLength(1);

        now.mockReturnValue(start + 61_000);
        watcher.poll();
        expect(warnings()).toHaveLength(2);
        expect(warnings()[1]).toMatchObject({ suppressed: 4 });
      } finally {
        now.mockRestore();
        logged.mockRestore();
      }
    });

    it('warns once a minute while the cursor file stays unwritable, and buffers each record once', () => {
      writeFileSync(logPath, makeLlmRequestLine({ responseId: 'resp_1' }) + '\n');
      mkdirSync(cursorPath);
      const logged = jest.spyOn(console, 'error').mockImplementation(() => {});
      const now = jest.spyOn(Date, 'now').mockReturnValue(Date.now());
      try {
        const watcher = makeWatcher();
        for (let i = 0; i < 5; i++) watcher.poll();
        const warnings = logged.mock.calls
          .map(([line]) => JSON.parse(String(line)) as Record<string, unknown>)
          .filter((l) => l.level === 'warn' && l.component === 'copilot-usage-watcher');
        expect(warnings).toHaveLength(1);
      } finally {
        now.mockRestore();
        logged.mockRestore();
      }
      expect(emittedMessageIds()).toEqual(['resp_1']);
    });

    it('counts the lines and bytes of a redone read once', () => {
      const log =
        makeLlmRequestLine({ responseId: 'resp_1' }) +
        '\n' +
        makeLlmRequestLine({ responseId: 'resp_2' }) +
        '\n';
      writeFileSync(logPath, log);
      const bufPath = join(storagePath, `buffer-${SESSION_ID}.jsonl`);
      mkdirSync(bufPath);
      const watcher = makeWatcher();

      watcher.poll();
      rmSync(bufPath, { recursive: true });
      watcher.poll();

      expect(watcher.getHealth()).toMatchObject({
        linesRead: 2,
        bytesRead: Buffer.byteLength(log),
      });
    });

    describe('when the cursor write fails on the poll that completes an oversize line', () => {
      function catchUpOnUnfinishedLine(line: string): CopilotUsageWatcher {
        writeFileSync(logPath, line);
        const watcher = makeWatcher();
        for (let i = 0; i < 12; i++) watcher.poll();
        appendFileSync(logPath, '\n' + makeLlmRequestLine({ responseId: 'resp_after' }) + '\n');
        return watcher;
      }

      function pollWithReadOnlyCursor(watcher: CopilotUsageWatcher): void {
        chmodSync(cursorPath, 0o400);
        try {
          watcher.poll();
        } finally {
          chmodSync(cursorPath, 0o600);
        }
      }

      it('bills the oversize record once and counts its lines once', () => {
        if (process.getuid?.() === 0) return; // root bypasses permission checks
        const watcher = catchUpOnUnfinishedLine(makeOversizeLine('resp_big', 'tokens-at-end'));

        pollWithReadOnlyCursor(watcher);
        expect(emittedMessageIds()).toEqual(['resp_big', 'resp_after']);
        expect(watcher.getHealth().linesRead).toBe(0);

        watcher.poll();
        expect(emittedMessageIds()).toEqual(['resp_big', 'resp_after']);
        expect(readTokenEvents()[0]).toMatchObject({ inputTokens: 1000, outputTokens: 100 });
        expect(watcher.getHealth().linesRead).toBe(2);
      });

      it('counts the parse error of an unrecoverable oversize line once', () => {
        if (process.getuid?.() === 0) return; // root bypasses permission checks
        const watcher = catchUpOnUnfinishedLine(
          makeOversizeLine('resp_hidden', 'tokens-in-middle'),
        );

        pollWithReadOnlyCursor(watcher);
        expect(watcher.getHealth().parseErrors).toBe(0);

        watcher.poll();
        expect(emittedMessageIds()).toEqual(['resp_after']);
        expect(watcher.getHealth().parseErrors).toBe(1);
      });
    });

    it('bills a record with no ts once, when it is read again on a later day', () => {
      const { ts: _dropped, ...undated } = JSON.parse(
        makeLlmRequestLine({ responseId: 'resp_1' }),
      ) as Record<string, unknown>;
      writeFileSync(logPath, JSON.stringify(undated) + '\n');
      const realNow = Date.now();
      const later = realNow + 5 * 24 * 60 * 60 * 1000;
      const now = jest.spyOn(Date, 'now');
      try {
        now.mockReturnValue(realNow);
        makeWatcher().poll();
        writeFileSync(cursorPath, '');
        utimesSync(logPath, new Date(later), new Date(later));
        now.mockReturnValue(later);
        makeWatcher().poll();
      } finally {
        now.mockRestore();
      }

      expect(emittedMessageIds()).toEqual(['resp_1']);
    });
  });
});
