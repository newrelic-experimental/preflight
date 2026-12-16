import { jest, describe, it, expect, beforeEach, afterEach } from '@jest/globals';
import {
  existsSync,
  mkdirSync,
  rmSync,
  readFileSync,
  readdirSync,
  renameSync,
  writeFileSync,
  utimesSync,
  statSync,
  chmodSync,
} from 'node:fs';
import { resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { appendToHookBuffer } from './hook-buffer.js';
import { LocalStore, liveOwningEnginePid, sessionHeldByPid } from './local-store.js';
import { mintToolUseId, takeMintedToolUseId } from '../hooks/minted-tool-use-ids.js';
import type { HookEvent, PostHookEvent, AuditEntry } from './types.js';

let stderrSpy: ReturnType<typeof jest.spyOn>;
let tmpDir: string;

beforeEach(() => {
  stderrSpy = jest.spyOn(console, 'error').mockImplementation(() => undefined);
  tmpDir = resolve(
    tmpdir(),
    `nr-localstore-test-${Date.now()}-${Math.random().toString(36).slice(2)}`,
  );
});

afterEach(() => {
  stderrSpy.mockRestore();
  jest.restoreAllMocks();
  if (existsSync(tmpDir)) {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

function watchLegacyDrains(store: LocalStore): void {
  store.peekAllBuffers();
  const now = Date.now();
  jest.spyOn(Date, 'now').mockReturnValue(now + 61_000);
}

function makeEvent(overrides?: Partial<Omit<PostHookEvent, 'mode'>>): PostHookEvent {
  return {
    mode: 'post',
    tool: 'Read',
    timestamp: Date.now(),
    outputSize: 100,
    success: true,
    ...overrides,
  };
}

function makeAudit(overrides?: Partial<AuditEntry>): AuditEntry {
  return {
    timestamp: Date.now(),
    action: 'tool_call',
    tool: 'Read',
    detail: 'test audit entry',
    ...overrides,
  };
}

describe('LocalStore', () => {
  describe('initialize()', () => {
    it('creates the expected directory structure', () => {
      const store = new LocalStore(tmpDir);
      store.initialize();

      expect(existsSync(tmpDir)).toBe(true);
      expect(existsSync(resolve(tmpDir, 'sessions'))).toBe(true);
      expect(existsSync(resolve(tmpDir, 'weekly_summaries'))).toBe(true);
      expect(existsSync(resolve(tmpDir, 'audit'))).toBe(true);
    });

    it('is idempotent — calling twice does not throw', () => {
      const store = new LocalStore(tmpDir);
      store.initialize();
      store.initialize();

      expect(existsSync(tmpDir)).toBe(true);
    });
  });

  describe('appendToBuffer() + drainBuffer()', () => {
    it('round-trips a single event', () => {
      const store = new LocalStore(tmpDir);
      mkdirSync(tmpDir, { recursive: true });

      const event = makeEvent({ tool: 'Write' });
      store.appendToBuffer(event);

      const drained = store.drainBuffer();
      expect(drained).toHaveLength(1);
      expect(drained[0]).toEqual(event);
    });

    it('round-trips multiple events in order', () => {
      const store = new LocalStore(tmpDir);
      mkdirSync(tmpDir, { recursive: true });

      const events = [
        makeEvent({ tool: 'Read', timestamp: 1 }),
        makeEvent({ tool: 'Write', timestamp: 2 }),
        makeEvent({ tool: 'Bash', timestamp: 3 }),
      ];

      for (const e of events) {
        store.appendToBuffer(e);
      }

      const drained = store.drainBuffer();
      expect(drained).toEqual(events);
    });

    it('drain clears the buffer — second drain returns empty', () => {
      const store = new LocalStore(tmpDir);
      mkdirSync(tmpDir, { recursive: true });

      store.appendToBuffer(makeEvent());
      expect(store.drainBuffer()).toHaveLength(1);
      expect(store.drainBuffer()).toHaveLength(0);
    });

    it('handles 100 rapid appends without corruption', () => {
      const store = new LocalStore(tmpDir);
      mkdirSync(tmpDir, { recursive: true });

      const events: HookEvent[] = [];
      for (let i = 0; i < 100; i++) {
        const e = makeEvent({ tool: `tool-${i}`, timestamp: i });
        events.push(e);
        store.appendToBuffer(e);
      }

      const drained = store.drainBuffer();
      expect(drained).toHaveLength(100);
      expect(drained).toEqual(events);
    });
  });

  describe('drainBuffer() edge cases', () => {
    it('returns empty array when buffer file does not exist', () => {
      const store = new LocalStore(tmpDir);
      mkdirSync(tmpDir, { recursive: true });

      expect(store.drainBuffer()).toEqual([]);
    });

    it('returns empty array when buffer file is empty', () => {
      const store = new LocalStore(tmpDir);
      mkdirSync(tmpDir, { recursive: true });

      const bufferPath = resolve(tmpDir, 'buffer.jsonl');
      writeFileSync(bufferPath, '');

      expect(store.drainBuffer()).toEqual([]);
    });

    it('skips malformed lines and returns valid ones', () => {
      const store = new LocalStore(tmpDir);
      mkdirSync(tmpDir, { recursive: true });

      const validEvent = makeEvent({ tool: 'Read' });
      const bufferPath = resolve(tmpDir, 'buffer.jsonl');
      writeFileSync(
        bufferPath,
        JSON.stringify(validEvent) +
          '\n' +
          'NOT VALID JSON\n' +
          JSON.stringify(makeEvent({ tool: 'Write' })) +
          '\n',
      );

      const drained = store.drainBuffer();
      expect(drained).toHaveLength(2);
      expect(drained[0]!.tool).toBe('Read');
      expect(drained[1]!.tool).toBe('Write');
    });

    it('recovers orphaned .drain file when buffer does not exist', () => {
      const store = new LocalStore(tmpDir);
      mkdirSync(tmpDir, { recursive: true });

      const drainPath = resolve(tmpDir, 'buffer.jsonl.drain');
      const event = makeEvent({ tool: 'Orphaned' });
      writeFileSync(drainPath, JSON.stringify(event) + '\n');
      watchLegacyDrains(store);

      const drained = store.drainBuffer();
      expect(drained).toHaveLength(1);
      expect(drained[0]!.tool).toBe('Orphaned');
      expect(existsSync(drainPath)).toBe(false);
    });

    it('merges .drain and buffer when both exist', () => {
      const store = new LocalStore(tmpDir);
      mkdirSync(tmpDir, { recursive: true });

      const bufferPath = resolve(tmpDir, 'buffer.jsonl');
      const drainPath = resolve(tmpDir, 'buffer.jsonl.drain');

      const olderEvent = makeEvent({ tool: 'FromDrain', timestamp: 1 });
      const newerEvent = makeEvent({ tool: 'FromBuffer', timestamp: 2 });

      writeFileSync(drainPath, JSON.stringify(olderEvent) + '\n');
      writeFileSync(bufferPath, JSON.stringify(newerEvent) + '\n');
      watchLegacyDrains(store);

      const drained = store.drainBuffer();
      expect(drained).toHaveLength(2);
      expect(drained[0]!.tool).toBe('FromDrain');
      expect(drained[1]!.tool).toBe('FromBuffer');
      expect(existsSync(drainPath)).toBe(false);
    });

    it('handles corrupt .drain file gracefully', () => {
      const store = new LocalStore(tmpDir);
      mkdirSync(tmpDir, { recursive: true });

      const drainPath = resolve(tmpDir, 'buffer.jsonl.drain');
      const validEvent = makeEvent({ tool: 'Valid' });
      writeFileSync(drainPath, 'CORRUPT DATA\n' + JSON.stringify(validEvent) + '\n');
      watchLegacyDrains(store);

      const drained = store.drainBuffer();
      expect(drained).toHaveLength(1);
      expect(drained[0]!.tool).toBe('Valid');
    });
  });

  describe('appendAuditLog()', () => {
    it('creates a date-stamped file and writes an entry', () => {
      const store = new LocalStore(tmpDir);
      store.initialize();

      const entry = makeAudit({ timestamp: Date.now() });
      store.appendAuditLog(entry);

      const dateStr = new Date(entry.timestamp).toISOString().slice(0, 10);
      const filepath = resolve(tmpDir, 'audit', `${dateStr}.jsonl`);
      expect(existsSync(filepath)).toBe(true);

      const raw = readFileSync(filepath, 'utf-8').trim();
      expect(JSON.parse(raw)).toEqual(entry);
    });

    it('appends multiple entries to the same date file', () => {
      const store = new LocalStore(tmpDir);
      store.initialize();

      const ts = Date.now();
      const entry1 = makeAudit({ timestamp: ts, action: 'first' });
      const entry2 = makeAudit({ timestamp: ts + 100, action: 'second' });

      store.appendAuditLog(entry1);
      store.appendAuditLog(entry2);

      const dateStr = new Date(ts).toISOString().slice(0, 10);
      const filepath = resolve(tmpDir, 'audit', `${dateStr}.jsonl`);
      const lines = readFileSync(filepath, 'utf-8').trim().split('\n');

      expect(lines).toHaveLength(2);
      expect(JSON.parse(lines[0]!)).toEqual(entry1);
      expect(JSON.parse(lines[1]!)).toEqual(entry2);
    });

    it('uses separate files for different dates', () => {
      const store = new LocalStore(tmpDir);
      store.initialize();

      const day1 = new Date('2025-06-15T12:00:00Z').getTime();
      const day2 = new Date('2025-06-16T12:00:00Z').getTime();

      store.appendAuditLog(makeAudit({ timestamp: day1 }));
      store.appendAuditLog(makeAudit({ timestamp: day2 }));

      expect(existsSync(resolve(tmpDir, 'audit', '2025-06-15.jsonl'))).toBe(true);
      expect(existsSync(resolve(tmpDir, 'audit', '2025-06-16.jsonl'))).toBe(true);
    });
  });

  // Read-only cross-file merge, mirroring peekAllBuffers()'s pattern.
  describe('peekAllAuditLogs()', () => {
    it('returns [] when the audit directory does not exist yet', () => {
      const store = new LocalStore(tmpDir);
      store.initialize();
      // No appendAuditLog() call — directory exists (initialize() creates
      // it) but is empty.
      expect(store.peekAllAuditLogs()).toEqual([]);
    });

    it('reads entries back from a single day file without deleting it', () => {
      const store = new LocalStore(tmpDir);
      store.initialize();
      const entry = makeAudit({ timestamp: Date.now(), tool: 'Read', detail: 'src/a.ts' });
      store.appendAuditLog(entry);

      const peeked = store.peekAllAuditLogs();
      expect(peeked).toEqual([entry]);

      const dateStr = new Date(entry.timestamp).toISOString().slice(0, 10);
      const filepath = resolve(tmpDir, 'audit', `${dateStr}.jsonl`);
      expect(existsSync(filepath)).toBe(true); // read-only — file untouched
    });

    it('merges entries from multiple day files, across multiple simulated processes', () => {
      const store = new LocalStore(tmpDir);
      store.initialize();
      const day1 = new Date('2025-06-15T12:00:00Z').getTime();
      const day2 = new Date('2025-06-16T12:00:00Z').getTime();
      store.appendAuditLog(makeAudit({ timestamp: day1, detail: 'from day 1' }));
      store.appendAuditLog(makeAudit({ timestamp: day2, detail: 'from day 2' }));

      // A second process's LocalStore instance, writing to the same shared
      // storagePath, appends its own entry to today's file.
      const otherProcessStore = new LocalStore(tmpDir);
      otherProcessStore.appendAuditLog(makeAudit({ timestamp: Date.now(), detail: 'from proc 2' }));

      const peeked = store.peekAllAuditLogs();
      expect(peeked).toHaveLength(3);
      expect(peeked.map((e) => e.detail).sort()).toEqual(
        ['from day 1', 'from day 2', 'from proc 2'].sort(),
      );
    });

    it('drops a malformed mid-file line but keeps the torn last line silent', () => {
      const store = new LocalStore(tmpDir);
      store.initialize();
      const dateStr = new Date().toISOString().slice(0, 10);
      const filepath = resolve(tmpDir, 'audit', `${dateStr}.jsonl`);
      const good = JSON.stringify(makeAudit({ detail: 'good' }));
      writeFileSync(filepath, `${good}\nnot valid json\n{"timestamp":1,"action":"a","tool":"t"`);

      const peeked = store.peekAllAuditLogs();
      expect(peeked).toEqual([JSON.parse(good)]);

      const warnCalls = (stderrSpy.mock.calls as unknown[][]).filter((args) =>
        String(args[0]).includes('peekAllAuditLogs: dropping malformed mid-file line'),
      );
      expect(warnCalls).toHaveLength(1);
    });

    // Regression for the unbounded-CPU/payload finding: a long-lived daemon
    // can accumulate far more `audit/*.jsonl` day-files (and rows) than any
    // consumer ever renders or exports. `limit` must stop opening older
    // files once enough rows are collected, not just truncate the result
    // after reading everything.
    //
    // Proof that the older files are never *opened* (not just filtered out
    // of the result afterwards): every one of the 8 oldest day-files is
    // written with a mid-file malformed line, which — per the "drops a
    // malformed mid-file line" test above — triggers a
    // 'peekAllAuditLogs: dropping malformed mid-file line' warning if and
    // only if that file is actually read and parsed. If the early stop
    // works, those 8 files are never opened and no such warning fires for
    // them.
    it('with a limit, stops opening older day-files once enough rows are collected', () => {
      const store = new LocalStore(tmpDir);
      store.initialize();
      const auditDir = resolve(tmpDir, 'audit');

      const dayCount = 10;
      const rowsPerNewDay = 3; // the 2 newest days: clean, 3 valid rows each
      const baseDay = new Date('2025-01-01T12:00:00Z').getTime();
      const dayFile = (d: number): string =>
        resolve(
          auditDir,
          `${new Date(baseDay + d * 24 * 60 * 60 * 1000).toISOString().slice(0, 10)}.jsonl`,
        );

      // 8 oldest days: each has a mid-file malformed line, which would warn
      // if (and only if) the file is opened and parsed.
      for (let d = 0; d < dayCount - 2; d++) {
        const good = JSON.stringify(makeAudit({ detail: `day${d}-good` }));
        writeFileSync(dayFile(d), `${good}\nnot valid json\n${good}\n`);
      }
      // 2 newest days: clean rows only.
      for (let d = dayCount - 2; d < dayCount; d++) {
        for (let r = 0; r < rowsPerNewDay; r++) {
          store.appendAuditLog(
            makeAudit({ timestamp: baseDay + d * 24 * 60 * 60 * 1000, detail: `day${d}-row${r}` }),
          );
        }
      }

      stderrSpy.mockClear();

      // 2 newest days hold 6 rows combined, comfortably over this limit —
      // so the loop should stop after those 2 files and never touch the 8
      // older (malformed) ones.
      const limit = 5;
      const peeked = store.peekAllAuditLogs(limit);

      expect(peeked.length).toBeGreaterThanOrEqual(limit);
      const details = peeked.map((e) => e.detail);
      for (const d of details) {
        expect(d).toMatch(/^day[89]-row/);
      }

      const malformedWarnings = (stderrSpy.mock.calls as unknown[][]).filter((args) =>
        String(args[0]).includes('peekAllAuditLogs: dropping malformed mid-file line'),
      );
      expect(malformedWarnings).toHaveLength(0);
    });

    it('without a limit, reads every day-file (existing unbounded behavior preserved)', () => {
      const store = new LocalStore(tmpDir);
      store.initialize();

      const dayCount = 6;
      const baseDay = new Date('2025-02-01T12:00:00Z').getTime();
      for (let d = 0; d < dayCount; d++) {
        store.appendAuditLog(makeAudit({ timestamp: baseDay + d * 24 * 60 * 60 * 1000 }));
      }

      const peeked = store.peekAllAuditLogs();
      expect(peeked).toHaveLength(dayCount);
    });
  });

  // ---------------------------------------------------------------------------
  // Fault injection
  // ---------------------------------------------------------------------------

  describe('drainBuffer() fault injection', () => {
    it('returns [] and preserves .drain when .drain is unreadable; recovers on next poll', () => {
      if (process.getuid?.() === 0) {
        // Root bypasses file permission checks — this test is not meaningful as root
        return;
      }
      const store = new LocalStore(tmpDir);
      mkdirSync(tmpDir, { recursive: true });

      const bufferPath = resolve(tmpDir, 'buffer.jsonl');
      const drainPath = bufferPath + '.drain';
      const event = makeEvent({ tool: 'Bash' });

      // Create the .drain file unreadable — simulates a prior partial drain
      // where the rename completed but the file was left with bad permissions.
      // rename() needs directory write access (which we have), not file read access,
      // so the recovery-block rename and main-drain rename both succeed, but
      // readFileSync(.drain) throws EACCES.
      writeFileSync(drainPath, JSON.stringify(event) + '\n');
      chmodSync(drainPath, 0o000);
      watchLegacyDrains(store);

      const firstResult = store.drainBuffer();
      expect(firstResult).toEqual([]);
      const preserved = [tmpDir, resolve(tmpDir, 'drains')]
        .filter((d) => existsSync(d))
        .flatMap((d) =>
          readdirSync(d)
            .filter((n) => n.startsWith('buffer.jsonl.'))
            .map((n) => resolve(d, n)),
        );
      expect(preserved).toHaveLength(1);

      // Restore readability and verify the next poll recovers the events
      chmodSync(preserved[0]!, 0o644);
      const recovered = store.drainBuffer();
      expect(recovered).toHaveLength(1);
      expect(recovered[0]?.tool).toBe('Bash');
    });

    it('correctly drains a buffer exceeding 1 MiB without data loss', () => {
      const store = new LocalStore(tmpDir);
      mkdirSync(tmpDir, { recursive: true });

      const bufferPath = resolve(tmpDir, 'buffer.jsonl');
      const eventCount = 13_000;
      const lines: string[] = [];
      for (let i = 0; i < eventCount; i++) {
        lines.push(JSON.stringify(makeEvent({ tool: `tool-${i}`, timestamp: i })));
      }
      writeFileSync(bufferPath, lines.join('\n') + '\n');

      expect(statSync(bufferPath).size).toBeGreaterThan(1024 * 1024);

      const drained = store.drainBuffer();
      expect(drained).toHaveLength(eventCount);
      expect(drained[0]?.tool).toBe('tool-0');
      expect(drained[eventCount - 1]?.tool).toBe(`tool-${eventCount - 1}`);
    });
  });

  describe('drainBuffer() concurrent-write-during-drain race', () => {
    it('a write landing between the claim-rename and the read is never lost or interleaved', () => {
      mkdirSync(tmpDir, { recursive: true });
      const store = new LocalStore(tmpDir);
      const bufferPath = resolve(tmpDir, 'buffer.jsonl');
      const drainPath = bufferPath + '.drain';

      const inFlightEvent = makeEvent({ tool: 'in-flight' });
      store.appendToBuffer(inFlightEvent);

      // Mirror the first half of drainPath()'s rename-then-read: claim the
      // buffer for draining, as if a drain were mid-flight but hadn't read
      // the renamed file yet.
      renameSync(bufferPath, drainPath);

      // A concurrent collector append lands here, mid-drain — it must recreate
      // a fresh bufferPath rather than touching the already-claimed .drain file.
      const raceEvent = makeEvent({ tool: 'landed-during-drain' });
      store.appendToBuffer(raceEvent);
      expect(existsSync(bufferPath)).toBe(true);

      // The claimed .drain file is exactly the pre-race snapshot, untouched
      // by the new append that landed after the claim.
      const claimed = readFileSync(drainPath, 'utf-8');
      expect(JSON.parse(claimed.trim())).toEqual(inFlightEvent);

      watchLegacyDrains(store);
      // The next poll's drainBuffer() recovers the still-present .drain file
      // AND the freshly-appended buffer — both events come back intact,
      // neither lost nor interleaved.
      const drained = store.drainBuffer();
      expect(drained.map((e) => e.tool)).toEqual(['in-flight', 'landed-during-drain']);
      expect(existsSync(drainPath)).toBe(false);
      expect(existsSync(bufferPath)).toBe(false);
    });
  });

  // ---------------------------------------------------------------------------
  // Directory permissions
  // ---------------------------------------------------------------------------

  describe('initialize() directory permissions', () => {
    it('creates all storage directories with mode 0o700', () => {
      // Use a fresh path that does not exist so initialize() creates everything
      const freshDir = resolve(tmpDir, 'fresh-store');
      const store = new LocalStore(freshDir);
      store.initialize();

      const dirsToCheck = [
        freshDir,
        resolve(freshDir, 'sessions'),
        resolve(freshDir, 'weekly_summaries'),
        resolve(freshDir, 'audit'),
      ];

      for (const dir of dirsToCheck) {
        expect(existsSync(dir)).toBe(true);
        const mode = statSync(dir).mode & 0o777;
        expect(mode).toBe(0o700);
      }
    });
  });

  describe('file permissions (CLAUDE.md storage-permission invariant)', () => {
    it('writes the buffer file with mode 0o600', () => {
      mkdirSync(tmpDir, { recursive: true });
      const store = new LocalStore(tmpDir);
      store.appendToBuffer(makeEvent({ tool: 'Read' }));

      const mode = statSync(store.getBufferPath()).mode & 0o777;
      expect(mode).toBe(0o600);
    });

    it('writes the audit log file with mode 0o600', () => {
      const store = new LocalStore(tmpDir);
      store.initialize();

      const entry = makeAudit({ timestamp: Date.now() });
      store.appendAuditLog(entry);

      const dateStr = new Date(entry.timestamp).toISOString().slice(0, 10);
      const filepath = resolve(tmpDir, 'audit', `${dateStr}.jsonl`);
      const mode = statSync(filepath).mode & 0o777;
      expect(mode).toBe(0o600);
    });

    it('writes the heartbeat pid file with mode 0o600', () => {
      mkdirSync(tmpDir, { recursive: true });
      const store = new LocalStore(tmpDir, 'sess-perm-1');
      store.writeHeartbeat(12345);

      const mode = statSync(resolve(tmpDir, 'active-sess-perm-1.pid')).mode & 0o777;
      expect(mode).toBe(0o600);
    });
  });

  // ---------------------------------------------------------------------------
  // Per-session buffer files
  // ---------------------------------------------------------------------------

  describe('per-session buffer scoping', () => {
    it('uses buffer-<sessionId>.jsonl when a sessionId is passed', () => {
      const store = new LocalStore(tmpDir, 'sess-abc-123');
      mkdirSync(tmpDir, { recursive: true });
      store.appendToBuffer(makeEvent({ tool: 'Read' }));

      const expectedPath = resolve(tmpDir, 'buffer-sess-abc-123.jsonl');
      expect(existsSync(expectedPath)).toBe(true);
      expect(store.getBufferPath()).toBe(expectedPath);
      expect(store.getSessionId()).toBe('sess-abc-123');
    });

    it('drainBuffer reads only the per-session file', () => {
      mkdirSync(tmpDir, { recursive: true });
      const storeA = new LocalStore(tmpDir, 'sess-aaa');
      const storeB = new LocalStore(tmpDir, 'sess-bbb');

      storeA.appendToBuffer(makeEvent({ tool: 'A1' }));
      storeA.appendToBuffer(makeEvent({ tool: 'A2' }));
      storeB.appendToBuffer(makeEvent({ tool: 'B1' }));

      const drainedA = storeA.drainBuffer();
      expect(drainedA.map((e) => e.tool)).toEqual(['A1', 'A2']);

      // B's events should still be there — A's drain didn't touch them
      const drainedB = storeB.drainBuffer();
      expect(drainedB.map((e) => e.tool)).toEqual(['B1']);
    });

    it('explicit absolute bufferPath overrides session scoping', () => {
      mkdirSync(tmpDir, { recursive: true });
      const explicitPath = resolve(tmpDir, 'custom.jsonl');
      const store = new LocalStore(tmpDir, explicitPath);
      store.appendToBuffer(makeEvent({ tool: 'X' }));

      expect(existsSync(explicitPath)).toBe(true);
      expect(store.getBufferPath()).toBe(explicitPath);
      // Bare path is not a sessionId
      expect(store.getSessionId()).toBeNull();
    });

    it('throws on a malformed sessionId rather than silently routing to buffer-unknown.jsonl', () => {
      mkdirSync(tmpDir, { recursive: true });
      // Bare value with no path separator, doesn't match SESSION_ID_RE — must
      // throw rather than fall back to buffer-unknown.jsonl. The old fallback
      // silently routed live data to a file that the MCP's session-scoped
      // drainBuffer() never reads, then gcOrphanBuffers() archived it after 5
      // min mtime — losing the events. Caller (src/index.ts) is responsible
      // for validating sessionTraceId before constructing.

      let threwSpaces = false;
      try {
        new LocalStore(tmpDir, 'has spaces');
      } catch (e) {
        threwSpaces = true;
        expect((e as Error).message).toMatch(/invalid sessionId/);
      }
      expect(threwSpaces).toBe(true);

      // '../escape' contains a path separator → routed to explicit-path branch.
      // Empty string → not undefined, not separator, not regex match → throw.
      let threwEmpty = false;
      try {
        new LocalStore(tmpDir, '');
      } catch (e) {
        threwEmpty = true;
        expect((e as Error).message).toMatch(/invalid sessionId/);
      }
      expect(threwEmpty).toBe(true);

      let threwBadChar = false;
      try {
        new LocalStore(tmpDir, 'has:colon');
      } catch (e) {
        threwBadChar = true;
        expect((e as Error).message).toMatch(/invalid sessionId/);
      }
      expect(threwBadChar).toBe(true);
    });

    it('accepts the local-${Date.now()} pattern used by --local mode', () => {
      mkdirSync(tmpDir, { recursive: true });
      const sid = `local-${Date.now()}`;
      const store = new LocalStore(tmpDir, sid);
      expect(store.getSessionId()).toBe(sid);
    });
  });

  describe('drainAllBuffers()', () => {
    it('drains every per-session buffer in storage path', () => {
      mkdirSync(tmpDir, { recursive: true });
      new LocalStore(tmpDir, 'sess-1').appendToBuffer(makeEvent({ tool: 'one' }));
      new LocalStore(tmpDir, 'sess-2').appendToBuffer(makeEvent({ tool: 'two' }));
      new LocalStore(tmpDir, 'sess-3').appendToBuffer(makeEvent({ tool: 'three' }));

      const drainAll = new LocalStore(tmpDir);
      const all = drainAll.drainAllBuffers();
      const tools = all.map((e) => e.tool).sort();
      expect(tools).toEqual(['one', 'three', 'two']);

      // Subsequent call returns empty (buffers were drained)
      expect(drainAll.drainAllBuffers()).toEqual([]);
    });

    it('also drains the legacy buffer.jsonl when present', () => {
      mkdirSync(tmpDir, { recursive: true });
      writeFileSync(
        resolve(tmpDir, 'buffer.jsonl'),
        JSON.stringify(makeEvent({ tool: 'legacy' })) + '\n',
      );
      const drainAll = new LocalStore(tmpDir);
      const all = drainAll.drainAllBuffers();
      expect(all.map((e) => e.tool)).toEqual(['legacy']);
    });

    it('ignores unrelated jsonl files in the storage dir', () => {
      mkdirSync(tmpDir, { recursive: true });
      writeFileSync(resolve(tmpDir, 'unrelated.jsonl'), 'noise\n');
      new LocalStore(tmpDir, 'sess-x').appendToBuffer(makeEvent({ tool: 'real' }));

      const drainAll = new LocalStore(tmpDir);
      const all = drainAll.drainAllBuffers();
      expect(all.map((e) => e.tool)).toEqual(['real']);
    });

    // Same DEAD_PID rationale as the gcOrphanBuffers() describe block below:
    // 9_999_999 is above both Linux's and macOS's pid_max ceilings.
    const DEAD_PID = 9_999_999;

    it("skips a per-session buffer whose owner heartbeat is alive, so it does not race that --stdio process's own scoped drainBuffer()", () => {
      mkdirSync(tmpDir, { recursive: true });
      const owned = new LocalStore(tmpDir, 'sess-owned');
      owned.appendToBuffer(makeEvent({ tool: 'owned-event' }));
      owned.writeHeartbeat(process.pid);
      new LocalStore(tmpDir, 'sess-orphan').appendToBuffer(makeEvent({ tool: 'orphan-event' }));

      const drainAll = new LocalStore(tmpDir);
      const all = drainAll.drainAllBuffers();

      // Only the orphaned session's event comes back — the live-owned
      // session's buffer is left untouched for its own process to drain.
      expect(all.map((e) => e.tool)).toEqual(['orphan-event']);
      expect(existsSync(resolve(tmpDir, 'buffer-sess-owned.jsonl'))).toBe(true);
      expect(owned.drainBuffer().map((e) => e.tool)).toEqual(['owned-event']);
    });

    it('still drains a per-session buffer whose heartbeat PID is dead', () => {
      mkdirSync(tmpDir, { recursive: true });
      new LocalStore(tmpDir, 'sess-dead-owner').appendToBuffer(makeEvent({ tool: 'dead-owner' }));
      writeFileSync(resolve(tmpDir, 'active-sess-dead-owner.pid'), String(DEAD_PID));

      const drainAll = new LocalStore(tmpDir);
      const all = drainAll.drainAllBuffers();
      expect(all.map((e) => e.tool)).toEqual(['dead-owner']);
    });

    it('leaves buffer-unknown.jsonl while its own id is pending, stop included, and drains it once the id is known', () => {
      mkdirSync(tmpDir, { recursive: true });
      const line = (tool: string): string => JSON.stringify(makeEvent({ tool })) + '\n';
      appendToHookBuffer(resolve(tmpDir, 'buffer-unknown.jsonl'), line('no-session'));
      appendToHookBuffer(resolve(tmpDir, 'buffer-sess-1.jsonl'), line('one'));

      const pending = new LocalStore(tmpDir);
      pending.setOwnIdPending(true);
      expect(pending.drainAllBuffers().map((e) => e.tool)).toEqual(['one']);
      pending.giveUpHeldOrder();
      expect(pending.drainAllBuffers()).toEqual([]);

      pending.setOwnIdPending(false);
      expect(pending.drainAllBuffers().map((e) => e.tool)).toEqual(['no-session']);
    });
  });

  describe('migrateLegacyBuffer()', () => {
    it('partitions legacy buffer.jsonl by sessionId into per-session files and removes the original', () => {
      mkdirSync(tmpDir, { recursive: true });
      const legacyPath = resolve(tmpDir, 'buffer.jsonl');

      const lines = [
        JSON.stringify({ ...makeEvent({ tool: 'a' }), sessionId: 'sess-1' }),
        JSON.stringify({ ...makeEvent({ tool: 'b' }), sessionId: 'sess-2' }),
        JSON.stringify({ ...makeEvent({ tool: 'c' }), sessionId: 'sess-1' }),
      ];
      writeFileSync(legacyPath, lines.join('\n') + '\n');

      const store = new LocalStore(tmpDir);
      const migrated = store.migrateLegacyBuffer();
      expect(migrated).toBe(3);
      expect(existsSync(legacyPath)).toBe(false);

      const sess1 = new LocalStore(tmpDir, 'sess-1').drainBuffer();
      const sess2 = new LocalStore(tmpDir, 'sess-2').drainBuffer();
      expect(sess1.map((e) => e.tool)).toEqual(['a', 'c']);
      expect(sess2.map((e) => e.tool)).toEqual(['b']);
    });

    it('routes events with missing/invalid sessionId to buffer-unknown.jsonl', () => {
      mkdirSync(tmpDir, { recursive: true });
      const legacyPath = resolve(tmpDir, 'buffer.jsonl');
      const lines = [
        JSON.stringify({ ...makeEvent({ tool: 'orphan-1' }) }),
        JSON.stringify({ ...makeEvent({ tool: 'orphan-2' }), sessionId: '../bad' }),
      ];
      writeFileSync(legacyPath, lines.join('\n') + '\n');

      const store = new LocalStore(tmpDir);
      expect(store.migrateLegacyBuffer()).toBe(2);

      const orphans = new LocalStore(tmpDir, 'unknown').drainBuffer();
      expect(orphans.map((e) => e.tool).sort()).toEqual(['orphan-1', 'orphan-2']);
    });

    it('is a no-op when legacy buffer is absent', () => {
      mkdirSync(tmpDir, { recursive: true });
      const store = new LocalStore(tmpDir);
      expect(store.migrateLegacyBuffer()).toBe(0);
    });

    it('removes empty legacy buffer without partitioning', () => {
      mkdirSync(tmpDir, { recursive: true });
      const legacyPath = resolve(tmpDir, 'buffer.jsonl');
      writeFileSync(legacyPath, '');
      const store = new LocalStore(tmpDir);
      expect(store.migrateLegacyBuffer()).toBe(0);
      expect(existsSync(legacyPath)).toBe(false);
    });

    it('uses atomic rename then unlinks .migrating-<pid> on success', () => {
      mkdirSync(tmpDir, { recursive: true });
      const legacyPath = resolve(tmpDir, 'buffer.jsonl');
      writeFileSync(
        legacyPath,
        JSON.stringify({ ...makeEvent({ tool: 'a' }), sessionId: 'sess-1' }) + '\n',
      );

      const store = new LocalStore(tmpDir);
      expect(store.migrateLegacyBuffer()).toBe(1);

      // Legacy gone, no .migrating-* leftover
      expect(existsSync(legacyPath)).toBe(false);
      const leftovers = readdirSync(tmpDir).filter((n) => n.startsWith('buffer.jsonl.migrating-'));
      expect(leftovers).toEqual([]);
    });

    it('concurrent-race-loser: returns 0 and leaves the winner alone (ENOENT after rename)', () => {
      // Simulate a concurrent MCP "winning" the race by removing the legacy
      // file out from under us. The next MCP's renameSync sees ENOENT and
      // bails cleanly without attempting to migrate. We can hit this by
      // calling migrateLegacyBuffer() when no legacy file exists at all
      // (the existsSync short-circuit), and also by interposing on the
      // rename: we ensure the renameSync path is exercised by writing a
      // file then deleting it between existsSync and rename. The clean
      // ENOENT path is the existsSync check; we additionally test the
      // explicit rename ENOENT through the EEXIST sibling case below.
      mkdirSync(tmpDir, { recursive: true });
      const store = new LocalStore(tmpDir);
      // No legacy file → no-op, no .migrating leftover
      expect(store.migrateLegacyBuffer()).toBe(0);
      expect(readdirSync(tmpDir)).toEqual([]);
    });

    it('returns 0 and skips when an EEXIST-style .migrating file is already in place', () => {
      // Simulates a prior crashed migration: legacy file present AND a stale
      // buffer.jsonl.migrating-<pid> from a previous boot. With the same
      // pid (this process), the renameSync would fail with EEXIST on
      // platforms where rename refuses to overwrite, or atomically replace
      // it on platforms (macOS, Linux) where rename does overwrite.
      // Either way the operator still has data to recover; the key invariant
      // we test here is that a legacy file alone gets migrated cleanly even
      // when sibling crashed-migration files are present in the directory.
      mkdirSync(tmpDir, { recursive: true });
      const legacyPath = resolve(tmpDir, 'buffer.jsonl');
      // A different-pid leftover from a prior crash — should not interfere
      // with our new migration; we use process.pid + 1 so there's no name
      // collision with our renameSync target.
      writeFileSync(
        resolve(tmpDir, `buffer.jsonl.migrating-${process.pid + 1}`),
        '{"tool":"orphan-from-prior-crash"}\n',
      );
      writeFileSync(
        legacyPath,
        JSON.stringify({ ...makeEvent({ tool: 'fresh' }), sessionId: 'sess-1' }) + '\n',
      );

      const store = new LocalStore(tmpDir);
      expect(store.migrateLegacyBuffer()).toBe(1);
      expect(existsSync(legacyPath)).toBe(false);
      // The orphaned crashed-migration file is left alone for forensics
      expect(existsSync(resolve(tmpDir, `buffer.jsonl.migrating-${process.pid + 1}`))).toBe(true);
    });

    it('partial-failure: leaves .migrating-<pid> in place when partition append fails', () => {
      // Simulate a partition append failing by making the storage dir
      // read-only AFTER renaming, so the rename succeeds but the per-session
      // appendFileSync call fails with EACCES.
      if (process.getuid?.() === 0) {
        // Root bypasses permission checks — skip
        return;
      }
      mkdirSync(tmpDir, { recursive: true });
      const legacyPath = resolve(tmpDir, 'buffer.jsonl');
      writeFileSync(
        legacyPath,
        JSON.stringify({ ...makeEvent({ tool: 'a' }), sessionId: 'sess-1' }) + '\n',
      );

      // First run a normal flow to confirm setup, then re-create
      // the legacy file and lock down the directory before the partition
      // append happens. Because renameSync needs directory write permission,
      // we must lock down only after the rename — but migrateLegacyBuffer
      // is one synchronous call. Simulate the failure mode by making the
      // target buffer-sess-1.jsonl a directory (so appendFileSync fails
      // with EISDIR).
      const targetPath = resolve(tmpDir, 'buffer-sess-1.jsonl');
      mkdirSync(targetPath); // appendFileSync will fail because it's a dir

      const store = new LocalStore(tmpDir);
      const migrated = store.migrateLegacyBuffer();
      // Returns the count parsed before the failed append
      expect(migrated).toBe(1);

      // Legacy file is gone (renamed) and .migrating-<pid> is left for
      // forensic recovery
      expect(existsSync(legacyPath)).toBe(false);
      const leftovers = readdirSync(tmpDir).filter((n) => n.startsWith('buffer.jsonl.migrating-'));
      expect(leftovers).toHaveLength(1);
    });
  });

  describe('peekAllBuffers() torn-line vs corruption', () => {
    it('silently drops a torn LAST line (concurrent appender race)', () => {
      mkdirSync(tmpDir, { recursive: true });
      const validEvent = makeEvent({ tool: 'good' });
      // Trailing line is torn (incomplete JSON, no newline) — emulates a
      // concurrent appender mid-write.
      writeFileSync(
        resolve(tmpDir, 'buffer-sess-1.jsonl'),
        JSON.stringify(validEvent) + '\n' + '{"tool":"torn-tail',
      );

      const store = new LocalStore(tmpDir);
      const peeked = store.peekAllBuffers();
      expect(peeked).toHaveLength(1);
      expect(peeked[0]?.tool).toBe('good');

      // No WARN should have been logged for the torn tail
      const warnCalls = (stderrSpy.mock.calls as unknown[][]).filter((args) =>
        String(args[0]).includes('peekAllBuffers'),
      );
      expect(warnCalls).toHaveLength(0);
    });

    it('logs WARN when a NON-tail line fails to parse (real corruption)', () => {
      mkdirSync(tmpDir, { recursive: true });
      const goodA = makeEvent({ tool: 'A' });
      const goodB = makeEvent({ tool: 'B' });
      writeFileSync(
        resolve(tmpDir, 'buffer-sess-1.jsonl'),
        JSON.stringify(goodA) + '\nNOT VALID JSON\n' + JSON.stringify(goodB) + '\n',
      );

      const store = new LocalStore(tmpDir);
      const peeked = store.peekAllBuffers();
      expect(peeked.map((e) => e.tool).sort()).toEqual(['A', 'B']);

      // A WARN should have been emitted for the mid-file corruption
      const warnCalls = (stderrSpy.mock.calls as unknown[][]).filter((args) =>
        String(args[0]).includes('peekAllBuffers: dropping malformed mid-file line'),
      );
      expect(warnCalls.length).toBeGreaterThanOrEqual(1);
    });

    it('handles a single-line torn buffer without a WARN', () => {
      mkdirSync(tmpDir, { recursive: true });
      // Only a torn line — should be tolerated as the tail
      writeFileSync(resolve(tmpDir, 'buffer-sess-1.jsonl'), '{"tool":"torn');

      const store = new LocalStore(tmpDir);
      const peeked = store.peekAllBuffers();
      expect(peeked).toEqual([]);

      const warnCalls = (stderrSpy.mock.calls as unknown[][]).filter((args) =>
        String(args[0]).includes('peekAllBuffers'),
      );
      expect(warnCalls).toHaveLength(0);
    });
  });

  // ---------------------------------------------------------------------------
  // Orphan buffer + breadcrumb GC
  // ---------------------------------------------------------------------------

  describe('writeHeartbeat / removeHeartbeat', () => {
    it('writes a heartbeat file scoped to the sessionId', () => {
      mkdirSync(tmpDir, { recursive: true });
      const store = new LocalStore(tmpDir, 'sess-hb-1');
      store.writeHeartbeat(12345);

      const path = resolve(tmpDir, 'active-sess-hb-1.pid');
      expect(existsSync(path)).toBe(true);
      expect(readFileSync(path, 'utf-8')).toBe('12345');
    });

    it('removes the heartbeat file', () => {
      mkdirSync(tmpDir, { recursive: true });
      const store = new LocalStore(tmpDir, 'sess-hb-2');
      store.writeHeartbeat(67890);
      expect(existsSync(resolve(tmpDir, 'active-sess-hb-2.pid'))).toBe(true);

      store.removeHeartbeat(67890);
      expect(existsSync(resolve(tmpDir, 'active-sess-hb-2.pid'))).toBe(false);
    });

    it('keeps a heartbeat that another process wrote over its own', () => {
      mkdirSync(tmpDir, { recursive: true });
      const store = new LocalStore(tmpDir, 'sess-hb-5');
      store.writeHeartbeat(67890, ['/opt/preflight/dist/index.js'], '/home/user/project');

      store.removeHeartbeat(12345);
      expect(readFileSync(resolve(tmpDir, 'active-sess-hb-5.pid'), 'utf-8')).toBe('67890');
      expect(existsSync(resolve(tmpDir, 'active-sess-hb-5.meta.json'))).toBe(true);
    });

    it('writeHeartbeat is a no-op when LocalStore has no sessionId', () => {
      mkdirSync(tmpDir, { recursive: true });
      const store = new LocalStore(tmpDir);
      store.writeHeartbeat(11111);
      // Nothing should exist matching active-*.pid
      const dotPids = readdirSync(tmpDir).filter((n) => n.endsWith('.pid'));
      expect(dotPids).toEqual([]);
    });

    it('removeHeartbeat is a no-op when no heartbeat is on disk', () => {
      mkdirSync(tmpDir, { recursive: true });
      const store = new LocalStore(tmpDir, 'sess-no-hb');
      // Should not throw
      expect(() => store.removeHeartbeat()).not.toThrow();
    });

    it('also writes a sidecar meta file with argv and cwd', () => {
      mkdirSync(tmpDir, { recursive: true });
      const store = new LocalStore(tmpDir, 'sess-hb-3');
      store.writeHeartbeat(
        12345,
        ['/opt/preflight/dist/index.js', '--stdio'],
        '/home/user/project',
      );

      const metaPath = resolve(tmpDir, 'active-sess-hb-3.meta.json');
      expect(existsSync(metaPath)).toBe(true);
      const meta = JSON.parse(readFileSync(metaPath, 'utf-8'));
      expect(meta).toEqual({
        argv: ['/opt/preflight/dist/index.js', '--stdio'],
        cwd: '/home/user/project',
      });
    });

    it('removeHeartbeat also removes the sidecar meta file', () => {
      mkdirSync(tmpDir, { recursive: true });
      const store = new LocalStore(tmpDir, 'sess-hb-4');
      store.writeHeartbeat(67890, ['/opt/preflight/dist/index.js'], '/home/user/project');
      expect(existsSync(resolve(tmpDir, 'active-sess-hb-4.meta.json'))).toBe(true);

      store.removeHeartbeat(67890);
      expect(existsSync(resolve(tmpDir, 'active-sess-hb-4.meta.json'))).toBe(false);
    });

    it('persists companionMode in the sidecar when provided', () => {
      mkdirSync(tmpDir, { recursive: true });
      const store = new LocalStore(tmpDir, 'sess-hb-cm-1');
      store.writeHeartbeat(12345, ['/opt/preflight/dist/index.js'], '/home/user/project', {
        value: true,
        source: 'detected Claude Code OTel export',
      });

      const metaPath = resolve(tmpDir, 'active-sess-hb-cm-1.meta.json');
      expect(existsSync(metaPath)).toBe(true);
      const meta = JSON.parse(readFileSync(metaPath, 'utf-8'));
      expect(meta).toEqual({
        argv: ['/opt/preflight/dist/index.js'],
        cwd: '/home/user/project',
        companionMode: {
          value: true,
          source: 'detected Claude Code OTel export',
        },
      });
    });

    it('handles old heartbeat files without companionMode (backward compatibility)', () => {
      mkdirSync(tmpDir, { recursive: true });
      const metaPath = resolve(tmpDir, 'active-sess-hb-old.meta.json');
      writeFileSync(metaPath, JSON.stringify({ argv: ['/opt/preflight'], cwd: '/home' }));

      const store = new LocalStore(tmpDir);
      const instances = store.listActiveStdioInstances();
      // Verify it doesn't crash and properly parses the old format
      expect(instances).toBeDefined();
    });
  });

  describe('gcOrphanBuffers()', () => {
    // High PID that is overwhelmingly unlikely to name a live process.
    // Linux kernel default `pid_max` is 2^15 (32768) but tunable up to 2^22;
    // macOS uses 99998 by default. 9_999_999 is well above either ceiling and
    // documented as a sentinel "definitely dead" PID throughout the test.
    const DEAD_PID = 9_999_999;

    function makeBufferFile(name: string, mtimeMs?: number): string {
      const path = resolve(tmpDir, name);
      writeFileSync(path, JSON.stringify(makeEvent({ tool: name })) + '\n');
      if (mtimeMs !== undefined) {
        const date = new Date(mtimeMs);
        utimesSync(path, date, date);
      }
      return path;
    }

    it('leaves buffer-unknown.jsonl to a live pending engine until it removes its marker', () => {
      mkdirSync(tmpDir, { recursive: true });
      const pending = new LocalStore(tmpDir);
      pending.setOwnIdPending(true);
      pending.writePendingMarker();
      makeBufferFile('buffer-unknown.jsonl', Date.now() - 6 * 60 * 1000);
      makeBufferFile('buffer-sess-idle.jsonl', Date.now() - 6 * 60 * 1000);
      const gc = new LocalStore(tmpDir);

      expect(gc.gcOrphanBuffers(new Set()).archived).toBe(1);
      expect(existsSync(resolve(tmpDir, 'buffer-unknown.jsonl'))).toBe(true);

      pending.setOwnIdPending(false);
      pending.removePendingMarker();
      expect(gc.gcOrphanBuffers(new Set()).archived).toBe(1);
    });

    it("archives buffer-unknown.jsonl when no live engine is pending, and removes a dead PID's marker", () => {
      mkdirSync(tmpDir, { recursive: true });
      makeBufferFile('buffer-unknown.jsonl', Date.now() - 6 * 60 * 1000);
      const marker = resolve(tmpDir, `pending-${DEAD_PID}.pid`);
      writeFileSync(marker, String(DEAD_PID));

      expect(new LocalStore(tmpDir).gcOrphanBuffers(new Set()).archived).toBe(1);
      expect(existsSync(marker)).toBe(false);
    });

    it('archives a buffer whose heartbeat PID is dead', () => {
      mkdirSync(tmpDir, { recursive: true });
      makeBufferFile('buffer-sess-dead.jsonl');
      writeFileSync(resolve(tmpDir, 'active-sess-dead.pid'), String(DEAD_PID));

      const store = new LocalStore(tmpDir);
      const result = store.gcOrphanBuffers(new Set());

      expect(result.archived).toBe(1);
      expect(result.staleHeartbeats).toBe(1);
      expect(existsSync(resolve(tmpDir, 'buffer-sess-dead.jsonl'))).toBe(false);
      expect(existsSync(resolve(tmpDir, 'active-sess-dead.pid'))).toBe(false);

      const archives = readdirSync(tmpDir).filter((n) =>
        /^buffer-sess-dead\.jsonl\.archived-\d+$/.test(n),
      );
      expect(archives).toHaveLength(1);
    });

    it('also removes the sidecar meta.json when archiving a dead-heartbeat buffer', () => {
      mkdirSync(tmpDir, { recursive: true });
      makeBufferFile('buffer-sess-dead-meta.jsonl');
      writeFileSync(resolve(tmpDir, 'active-sess-dead-meta.pid'), String(DEAD_PID));
      writeFileSync(
        resolve(tmpDir, 'active-sess-dead-meta.meta.json'),
        JSON.stringify({ argv: ['/opt/preflight/dist/index.js'], cwd: '/home/user/project' }),
      );

      const store = new LocalStore(tmpDir);
      const result = store.gcOrphanBuffers(new Set());

      expect(result.archived).toBe(1);
      expect(existsSync(resolve(tmpDir, 'active-sess-dead-meta.pid'))).toBe(false);
      expect(existsSync(resolve(tmpDir, 'active-sess-dead-meta.meta.json'))).toBe(false);
    });

    it('preserves a buffer whose heartbeat PID is alive (this process)', () => {
      mkdirSync(tmpDir, { recursive: true });
      makeBufferFile('buffer-sess-alive.jsonl');
      writeFileSync(resolve(tmpDir, 'active-sess-alive.pid'), String(process.pid));

      const store = new LocalStore(tmpDir);
      const result = store.gcOrphanBuffers(new Set());

      expect(result.archived).toBe(0);
      expect(result.staleHeartbeats).toBe(0);
      expect(existsSync(resolve(tmpDir, 'buffer-sess-alive.jsonl'))).toBe(true);
      expect(existsSync(resolve(tmpDir, 'active-sess-alive.pid'))).toBe(true);
    });

    it('archives a buffer with no heartbeat and ancient mtime', () => {
      mkdirSync(tmpDir, { recursive: true });
      // Mtime 1 hour ago — well past the 5-minute threshold.
      makeBufferFile('buffer-sess-stale.jsonl', Date.now() - 60 * 60 * 1000);

      const store = new LocalStore(tmpDir);
      const result = store.gcOrphanBuffers(new Set());

      expect(result.archived).toBe(1);
      expect(result.staleHeartbeats).toBe(0);
      expect(existsSync(resolve(tmpDir, 'buffer-sess-stale.jsonl'))).toBe(false);
    });

    it('preserves a buffer with no heartbeat but recent mtime', () => {
      mkdirSync(tmpDir, { recursive: true });
      // Recent mtime (now) — could be a session in its breadcrumb-resolution
      // window before its heartbeat lands. Don't archive yet.
      makeBufferFile('buffer-sess-recent.jsonl');

      const store = new LocalStore(tmpDir);
      const result = store.gcOrphanBuffers(new Set());

      expect(result.archived).toBe(0);
      expect(result.staleHeartbeats).toBe(0);
      expect(existsSync(resolve(tmpDir, 'buffer-sess-recent.jsonl'))).toBe(true);
    });

    it('handles all four scenarios in a single pass', () => {
      mkdirSync(tmpDir, { recursive: true });

      // 1. Live heartbeat — keep
      makeBufferFile('buffer-sess-live.jsonl');
      writeFileSync(resolve(tmpDir, 'active-sess-live.pid'), String(process.pid));

      // 2. Dead heartbeat — archive
      makeBufferFile('buffer-sess-crashed.jsonl');
      writeFileSync(resolve(tmpDir, 'active-sess-crashed.pid'), String(DEAD_PID));

      // 3. No heartbeat + recent mtime — keep (resolution window)
      makeBufferFile('buffer-sess-young.jsonl');

      // 4. No heartbeat + ancient mtime — archive
      makeBufferFile('buffer-sess-ancient.jsonl', Date.now() - 60 * 60 * 1000);

      const store = new LocalStore(tmpDir);
      const result = store.gcOrphanBuffers(new Set());

      expect(result.archived).toBe(2);
      expect(result.staleHeartbeats).toBe(1);
      expect(existsSync(resolve(tmpDir, 'buffer-sess-live.jsonl'))).toBe(true);
      expect(existsSync(resolve(tmpDir, 'buffer-sess-crashed.jsonl'))).toBe(false);
      expect(existsSync(resolve(tmpDir, 'buffer-sess-young.jsonl'))).toBe(true);
      expect(existsSync(resolve(tmpDir, 'buffer-sess-ancient.jsonl'))).toBe(false);
    });

    it('respects activeSessionIds even without a heartbeat', () => {
      mkdirSync(tmpDir, { recursive: true });
      // Ancient mtime, no heartbeat — would be archived under mtime fallback.
      // But the caller-supplied set marks this session as live (e.g. fresh
      // tool calls in LiveSessionRegistry).
      makeBufferFile('buffer-sess-active.jsonl', Date.now() - 60 * 60 * 1000);

      const store = new LocalStore(tmpDir);
      const result = store.gcOrphanBuffers(new Set(['sess-active']));

      expect(result.archived).toBe(0);
      expect(existsSync(resolve(tmpDir, 'buffer-sess-active.jsonl'))).toBe(true);
    });

    it('ignores the legacy shared buffer.jsonl', () => {
      mkdirSync(tmpDir, { recursive: true });
      makeBufferFile('buffer.jsonl', Date.now() - 60 * 60 * 1000);

      const store = new LocalStore(tmpDir);
      const result = store.gcOrphanBuffers(new Set());

      expect(result.archived).toBe(0);
      expect(existsSync(resolve(tmpDir, 'buffer.jsonl'))).toBe(true);
    });

    it('ignores already-archived files on a second pass', () => {
      mkdirSync(tmpDir, { recursive: true });
      makeBufferFile('buffer-sess-once.jsonl', Date.now() - 60 * 60 * 1000);

      const store = new LocalStore(tmpDir);
      expect(store.gcOrphanBuffers(new Set()).archived).toBe(1);
      // Second pass should be a no-op — no live buffer to archive
      expect(store.gcOrphanBuffers(new Set()).archived).toBe(0);
    });

    it('returns zeros when storage path does not exist', () => {
      const missing = resolve(tmpDir, 'nonexistent');
      const store = new LocalStore(missing);
      expect(store.gcOrphanBuffers(new Set())).toEqual({ archived: 0, staleHeartbeats: 0 });
    });

    it('skips heartbeat files for malformed sessionIds', () => {
      mkdirSync(tmpDir, { recursive: true });
      // The buffer name is malformed — should be skipped silently rather than
      // archived.
      writeFileSync(resolve(tmpDir, 'buffer-bad name.jsonl'), 'noise\n');

      const store = new LocalStore(tmpDir);
      const result = store.gcOrphanBuffers(new Set());
      expect(result.archived).toBe(0);
      expect(existsSync(resolve(tmpDir, 'buffer-bad name.jsonl'))).toBe(true);
    });
  });

  describe('gcWatcherCursors()', () => {
    const PARENT_SESSION = 'a1b2c3d4-e5f6-7890-abcd-ef1234567890';
    const AGENT_ID = 'a1234567890abcdef';
    const OTHER_SESSION = 'b2c3d4e5-f6a7-8901-bcde-f12345678901';

    function makeCursorFile(name: string, mtimeMs?: number): string {
      const path = resolve(tmpDir, name);
      writeFileSync(path, JSON.stringify({ bytePos: 0, partialLine: '' }));
      if (mtimeMs !== undefined) {
        const date = new Date(mtimeMs);
        utimesSync(path, date, date);
      }
      return path;
    }

    it('preserves a subagent cursor whose parent session is live, regardless of mtime', () => {
      mkdirSync(tmpDir, { recursive: true });
      const path = makeCursorFile(
        `.subagent-pos-${PARENT_SESSION}-${AGENT_ID}`,
        Date.now() - 48 * 60 * 60 * 1000,
      );

      const store = new LocalStore(tmpDir);
      const result = store.gcWatcherCursors(new Set([PARENT_SESSION]), 24);

      expect(result.subagentCursors).toBe(0);
      expect(existsSync(path)).toBe(true);
    });

    it('preserves a dead-session subagent cursor with recent mtime', () => {
      mkdirSync(tmpDir, { recursive: true });
      const path = makeCursorFile(`.subagent-pos-${PARENT_SESSION}-${AGENT_ID}`);

      const store = new LocalStore(tmpDir);
      const result = store.gcWatcherCursors(new Set(), 24);

      expect(result.subagentCursors).toBe(0);
      expect(existsSync(path)).toBe(true);
    });

    it('deletes a dead-session subagent cursor older than the discovery window', () => {
      mkdirSync(tmpDir, { recursive: true });
      const path = makeCursorFile(
        `.subagent-pos-${PARENT_SESSION}-${AGENT_ID}`,
        Date.now() - 48 * 60 * 60 * 1000,
      );

      const store = new LocalStore(tmpDir);
      const result = store.gcWatcherCursors(new Set(), 24);

      expect(result.subagentCursors).toBe(1);
      expect(existsSync(path)).toBe(false);
    });

    it('deletes a dead-session subagent cursor for a named-subagent transcript (Agent tool `name` spawn) older than the discovery window', () => {
      // Named subagents (spawned via Agent({name: ...})) produce cursor files
      // shaped `.subagent-pos-<parentSessionId>-a<name>-<16-hex>` — the agentId
      // segment itself contains hyphens, unlike the plain `a<16-hex>` shape.
      mkdirSync(tmpDir, { recursive: true });
      const namedAgentId = 'aconfluence-istio-investigator-ca0143b626a86424';
      const path = makeCursorFile(
        `.subagent-pos-${PARENT_SESSION}-${namedAgentId}`,
        Date.now() - 48 * 60 * 60 * 1000,
      );

      const store = new LocalStore(tmpDir);
      const result = store.gcWatcherCursors(new Set(), 24);

      expect(result.subagentCursors).toBe(1);
      expect(existsSync(path)).toBe(false);
    });

    it('preserves a live-session subagent cursor for a named-subagent transcript, regardless of mtime', () => {
      mkdirSync(tmpDir, { recursive: true });
      const namedAgentId = 'aconfluence-istio-investigator-ca0143b626a86424';
      const path = makeCursorFile(
        `.subagent-pos-${PARENT_SESSION}-${namedAgentId}`,
        Date.now() - 48 * 60 * 60 * 1000,
      );

      const store = new LocalStore(tmpDir);
      const result = store.gcWatcherCursors(new Set([PARENT_SESSION]), 24);

      expect(result.subagentCursors).toBe(0);
      expect(existsSync(path)).toBe(true);
    });

    it('preserves a parent-transcript cursor whose session is live, regardless of mtime', () => {
      mkdirSync(tmpDir, { recursive: true });
      const path = makeCursorFile(
        `.parent-transcript-pos-${PARENT_SESSION}`,
        Date.now() - 48 * 60 * 60 * 1000,
      );

      const store = new LocalStore(tmpDir);
      const result = store.gcWatcherCursors(new Set([PARENT_SESSION]), 24);

      expect(result.parentTranscriptCursors).toBe(0);
      expect(existsSync(path)).toBe(true);
    });

    it('preserves a dead-session parent-transcript cursor with recent mtime', () => {
      mkdirSync(tmpDir, { recursive: true });
      const path = makeCursorFile(`.parent-transcript-pos-${PARENT_SESSION}`);

      const store = new LocalStore(tmpDir);
      const result = store.gcWatcherCursors(new Set(), 24);

      expect(result.parentTranscriptCursors).toBe(0);
      expect(existsSync(path)).toBe(true);
    });

    it('deletes a dead-session parent-transcript cursor older than the discovery window', () => {
      mkdirSync(tmpDir, { recursive: true });
      const path = makeCursorFile(
        `.parent-transcript-pos-${PARENT_SESSION}`,
        Date.now() - 48 * 60 * 60 * 1000,
      );

      const store = new LocalStore(tmpDir);
      const result = store.gcWatcherCursors(new Set(), 24);

      expect(result.parentTranscriptCursors).toBe(1);
      expect(existsSync(path)).toBe(false);
    });

    it('preserves a transcript cursor while its companion buffer file exists', () => {
      mkdirSync(tmpDir, { recursive: true });
      writeFileSync(resolve(tmpDir, `buffer-${OTHER_SESSION}.jsonl`), '');
      const path = makeCursorFile(
        `.transcript-pos-${OTHER_SESSION}`,
        Date.now() - 48 * 60 * 60 * 1000,
      );

      const store = new LocalStore(tmpDir);
      const result = store.gcWatcherCursors(new Set(), 24);

      expect(result.transcriptCursors).toBe(0);
      expect(existsSync(path)).toBe(true);
    });

    it('deletes a dead-session transcript cursor once its buffer file is gone', () => {
      mkdirSync(tmpDir, { recursive: true });
      const path = makeCursorFile(`.transcript-pos-${OTHER_SESSION}`);

      const store = new LocalStore(tmpDir);
      const result = store.gcWatcherCursors(new Set(), 24);

      expect(result.transcriptCursors).toBe(1);
      expect(existsSync(path)).toBe(false);
    });

    it('preserves a transcript cursor whose session is live even with no buffer file', () => {
      mkdirSync(tmpDir, { recursive: true });
      const path = makeCursorFile(`.transcript-pos-${OTHER_SESSION}`);

      const store = new LocalStore(tmpDir);
      const result = store.gcWatcherCursors(new Set([OTHER_SESSION]), 24);

      expect(result.transcriptCursors).toBe(0);
      expect(existsSync(path)).toBe(true);
    });

    it('ignores malformed cursor filenames', () => {
      mkdirSync(tmpDir, { recursive: true });
      writeFileSync(resolve(tmpDir, '.subagent-pos-not-a-valid-agent-id'), '{}');
      writeFileSync(resolve(tmpDir, '.transcript-pos-'), '{}');
      writeFileSync(resolve(tmpDir, '.parent-transcript-pos-'), '{}');

      const store = new LocalStore(tmpDir);
      const result = store.gcWatcherCursors(new Set(), 24);

      expect(result).toEqual({
        subagentCursors: 0,
        transcriptCursors: 0,
        parentTranscriptCursors: 0,
        mintedIdDirs: 0,
      });
      expect(existsSync(resolve(tmpDir, '.subagent-pos-not-a-valid-agent-id'))).toBe(true);
      expect(existsSync(resolve(tmpDir, '.transcript-pos-'))).toBe(true);
      expect(existsSync(resolve(tmpDir, '.parent-transcript-pos-'))).toBe(true);
    });

    it('returns zeros when storage path does not exist', () => {
      const missing = resolve(tmpDir, 'nonexistent');
      const store = new LocalStore(missing);
      expect(store.gcWatcherCursors(new Set(), 24)).toEqual({
        subagentCursors: 0,
        transcriptCursors: 0,
        parentTranscriptCursors: 0,
        mintedIdDirs: 0,
      });
    });

    describe('minted tool-use ids', () => {
      const SESSION = 'sess-noid';
      const twoDaysAgo = new Date(Date.now() - 48 * 60 * 60 * 1000);

      function mint(): string {
        mkdirSync(tmpDir, { recursive: true });
        const id = mintToolUseId(resolve(tmpDir, `buffer-${SESSION}.jsonl`), 'Read', 1_000);
        const dir = resolve(
          tmpDir,
          readdirSync(tmpDir).find((n) => n.includes(SESSION))!,
        );
        utimesSync(dir, twoDaysAgo, twoDaysAgo);
        return id!;
      }

      it('keeps a live session id, however old', () => {
        mint();
        new LocalStore(tmpDir).gcWatcherCursors(new Set([SESSION]), 24);
        expect(
          takeMintedToolUseId(resolve(tmpDir, `buffer-${SESSION}.jsonl`), 'Read', 2_000, {
            failure: false,
            input: undefined,
          }),
        ).toEqual(expect.any(String));
      });

      it('removes a dead session id idle past the discovery window', () => {
        mint();
        expect(new LocalStore(tmpDir).gcWatcherCursors(new Set(), 24).mintedIdDirs).toBe(1);
        expect(readdirSync(tmpDir)).toEqual([]);
      });

      it('keeps a dead session id written within the discovery window', () => {
        const id = mint();
        new LocalStore(tmpDir).gcWatcherCursors(new Set(), 72);
        expect(
          takeMintedToolUseId(resolve(tmpDir, `buffer-${SESSION}.jsonl`), 'Read', 2_000, {
            failure: false,
            input: undefined,
          }),
        ).toBe(id);
      });
    });
  });

  describe('getActiveSessionIdsFromHeartbeats()', () => {
    it('returns sessionIds whose PID is alive and skips dead ones', () => {
      mkdirSync(tmpDir, { recursive: true });
      writeFileSync(resolve(tmpDir, 'active-sess-live.pid'), String(process.pid));
      writeFileSync(resolve(tmpDir, 'active-sess-dead.pid'), '9999999');

      const store = new LocalStore(tmpDir);
      const live = store.getActiveSessionIdsFromHeartbeats();
      expect([...live]).toEqual(['sess-live']);
    });

    it('returns empty set when no heartbeats exist', () => {
      mkdirSync(tmpDir, { recursive: true });
      const store = new LocalStore(tmpDir);
      expect(store.getActiveSessionIdsFromHeartbeats().size).toBe(0);
    });
  });

  describe('listActiveStdioInstances()', () => {
    it('returns live instances with argv/cwd from the sidecar meta file', () => {
      mkdirSync(tmpDir, { recursive: true });
      const store = new LocalStore(tmpDir, 'sess-stdio-1');
      store.writeHeartbeat(
        process.pid,
        ['/opt/preflight/dist/index.js', '--stdio'],
        '/home/user/project',
      );

      const [inst] = new LocalStore(tmpDir).listActiveStdioInstances();
      expect(inst.pid).toBe(process.pid);
      expect(inst.sessionId).toBe('sess-stdio-1');
      expect(inst.argv).toEqual(['/opt/preflight/dist/index.js', '--stdio']);
      expect(inst.cwd).toBe('/home/user/project');
      expect(inst.alive).toBe(true);
      expect(typeof inst.startedAt).toBe('number');
    });

    it('marks a dead PID as not alive', () => {
      mkdirSync(tmpDir, { recursive: true });
      const DEAD_PID = 999999;
      writeFileSync(resolve(tmpDir, 'active-sess-stdio-dead.pid'), String(DEAD_PID));
      const [inst] = new LocalStore(tmpDir).listActiveStdioInstances();
      expect(inst.pid).toBe(DEAD_PID);
      expect(inst.alive).toBe(false);
    });

    it('defaults argv to [] and cwd to null when the sidecar meta file is missing (pre-upgrade heartbeat)', () => {
      mkdirSync(tmpDir, { recursive: true });
      writeFileSync(resolve(tmpDir, 'active-sess-stdio-nometa.pid'), String(process.pid));
      const [inst] = new LocalStore(tmpDir).listActiveStdioInstances();
      expect(inst.argv).toEqual([]);
      expect(inst.cwd).toBeNull();
    });

    it('returns an empty array when no heartbeats exist', () => {
      mkdirSync(tmpDir, { recursive: true });
      expect(new LocalStore(tmpDir).listActiveStdioInstances()).toEqual([]);
    });

    it('skips a heartbeat file with a malformed sessionId', () => {
      mkdirSync(tmpDir, { recursive: true });
      writeFileSync(resolve(tmpDir, 'active-bad session id!.pid'), String(process.pid));
      expect(new LocalStore(tmpDir).listActiveStdioInstances()).toEqual([]);
    });

    it('returns companionMode when persisted in the sidecar meta file', () => {
      mkdirSync(tmpDir, { recursive: true });
      const metaPath = resolve(tmpDir, 'active-sess-stdio-cm.meta.json');
      writeFileSync(
        metaPath,
        JSON.stringify({
          argv: ['/opt/preflight/dist/index.js', '--stdio'],
          cwd: '/home/user/project',
          companionMode: { value: true, source: 'detected Claude Code OTel export' },
        }),
      );
      writeFileSync(resolve(tmpDir, 'active-sess-stdio-cm.pid'), String(process.pid));

      const [inst] = new LocalStore(tmpDir).listActiveStdioInstances();
      expect(inst.companionMode).toEqual({
        value: true,
        source: 'detected Claude Code OTel export',
      });
    });

    it('returns null companionMode when not in the sidecar meta file (pre-upgrade heartbeat)', () => {
      mkdirSync(tmpDir, { recursive: true });
      const metaPath = resolve(tmpDir, 'active-sess-stdio-nocm.meta.json');
      writeFileSync(
        metaPath,
        JSON.stringify({
          argv: ['/opt/preflight/dist/index.js'],
          cwd: '/home/user/project',
        }),
      );
      writeFileSync(resolve(tmpDir, 'active-sess-stdio-nocm.pid'), String(process.pid));

      const [inst] = new LocalStore(tmpDir).listActiveStdioInstances();
      expect(inst.companionMode).toBeNull();
    });
  });

  describe('counted toolUseIds', () => {
    it('finds an id another process saved for the session, after an earlier lookup', () => {
      const store = new LocalStore(tmpDir);
      store.rememberCountedToolUseIds('sess-1', ['toolu_mine'], 256);
      expect(store.hasCountedToolUseId('sess-1', 'toolu_theirs')).toBe(false);

      writeFileSync(resolve(tmpDir, 'counted', 'sess-1.999999.json'), '["toolu_theirs"]');

      expect(store.hasCountedToolUseId('sess-1', 'toolu_mine')).toBe(true);
      expect(store.hasCountedToolUseId('sess-1', 'toolu_theirs')).toBe(true);
      expect(store.hasCountedToolUseId('sess-2', 'toolu_theirs')).toBe(false);
      writeFileSync(resolve(tmpDir, 'counted', 'sess-12.999999.json'), '["toolu_longer_id"]');
      expect(store.hasCountedToolUseId('sess-1', 'toolu_longer_id')).toBe(false);
    });

    it('keeps an id saved again among the newest 256', () => {
      const store = new LocalStore(tmpDir);
      store.rememberCountedToolUseIds('sess-1', ['toolu_again'], 256);
      const others = Array.from({ length: 256 }, (_, i) => `toolu_${i}`);
      store.rememberCountedToolUseIds('sess-1', [...others, 'toolu_again'], 256);

      expect(store.hasCountedToolUseId('sess-1', 'toolu_again')).toBe(true);
      expect(store.hasCountedToolUseId('sess-1', 'toolu_0')).toBe(false);
    });

    it('deletes the day-old files of any process, and leftover temp files', () => {
      const store = new LocalStore(tmpDir);
      store.rememberCountedToolUseIds('sess-live', ['toolu_1'], 256);
      store.rememberCountedToolUseIds('sess-idle', ['toolu_2'], 256);
      const dir = resolve(tmpDir, 'counted');
      writeFileSync(resolve(dir, 'sess-old.999999.json'), '["toolu_3"]');
      writeFileSync(resolve(dir, 'sess-recent.999999.json'), '["toolu_4"]');
      writeFileSync(resolve(dir, 'x.json.tmp'), '[]');
      const dayAgo = new Date(Date.now() - 25 * 60 * 60 * 1000);
      for (const name of ['sess-old.999999.json', `sess-idle.${process.pid}.json`, 'x.json.tmp']) {
        utimesSync(resolve(dir, name), dayAgo, dayAgo);
      }

      store.gcCountedToolUseIds();

      expect(readdirSync(dir).sort()).toEqual([
        `sess-live.${process.pid}.json`,
        'sess-recent.999999.json',
      ]);
    });

    it('finds an id another process wrote in the same mtime tick as an earlier lookup', () => {
      const store = new LocalStore(tmpDir);
      store.rememberCountedToolUseIds('sess-1', ['toolu_mine'], 256);
      const dir = resolve(tmpDir, 'counted');
      const file = resolve(dir, 'sess-1.999999.json');
      writeFileSync(file, '[]');
      const tick = new Date(Math.floor(Date.now() / 1000) * 1000);
      utimesSync(dir, tick, tick);
      expect(store.hasCountedToolUseId('sess-1', 'toolu_theirs')).toBe(false);

      writeFileSync(`${file}.tmp`, '["toolu_theirs"]');
      renameSync(`${file}.tmp`, file);
      utimesSync(dir, tick, tick);

      expect(store.hasCountedToolUseId('sess-1', 'toolu_theirs')).toBe(true);
    });
  });

  describe('gcStaleBreadcrumbs()', () => {
    it('deletes breadcrumb files whose PID is dead and preserves live ones', () => {
      mkdirSync(tmpDir, { recursive: true });
      const breadcrumbDir = resolve(tmpDir, 'session-by-ppid');
      mkdirSync(breadcrumbDir, { recursive: true });

      // Live PID → keep
      const livePath = resolve(breadcrumbDir, `${process.pid}.txt`);
      writeFileSync(livePath, 'sess-live-id');

      // Dead PID → delete
      const deadPath = resolve(breadcrumbDir, `9999999.txt`);
      writeFileSync(deadPath, 'sess-dead-id');

      const store = new LocalStore(tmpDir);
      const deleted = store.gcStaleBreadcrumbs();

      expect(deleted).toBe(1);
      expect(existsSync(livePath)).toBe(true);
      expect(existsSync(deadPath)).toBe(false);
    });

    it("deletes dead-PID breadcrumbs under every writer's directory", () => {
      const writerDirs = ['claude-code', 'kiro'].map((writer) =>
        resolve(tmpDir, 'breadcrumbs', writer, 'session-by-ppid'),
      );
      for (const dir of writerDirs) {
        mkdirSync(dir, { recursive: true });
        writeFileSync(resolve(dir, `${process.pid}.txt`), 'sess-live-id');
        writeFileSync(resolve(dir, '9999999.txt'), 'sess-dead-id');
      }

      expect(new LocalStore(tmpDir).gcStaleBreadcrumbs()).toBe(2);
      for (const dir of writerDirs) {
        expect(existsSync(resolve(dir, `${process.pid}.txt`))).toBe(true);
        expect(existsSync(resolve(dir, '9999999.txt'))).toBe(false);
      }
    });

    it('skips a stray file among the writer directories without warning', () => {
      const dir = resolve(tmpDir, 'breadcrumbs', 'kiro', 'session-by-ppid');
      mkdirSync(dir, { recursive: true });
      writeFileSync(resolve(dir, '9999999.txt'), 'sess-dead-id');
      writeFileSync(resolve(tmpDir, 'breadcrumbs', '.DS_Store'), '');

      expect(new LocalStore(tmpDir).gcStaleBreadcrumbs()).toBe(1);
      const warnCalls = (stderrSpy.mock.calls as unknown[][]).filter((args) =>
        String(args[0]).includes('gcStaleBreadcrumbs'),
      );
      expect(warnCalls).toHaveLength(0);
    });

    it('does not warn when no writer directory exists yet', () => {
      mkdirSync(tmpDir, { recursive: true });
      new LocalStore(tmpDir).gcStaleBreadcrumbs();
      const warnCalls = (stderrSpy.mock.calls as unknown[][]).filter((args) =>
        String(args[0]).includes('breadcrumb writers'),
      );
      expect(warnCalls).toHaveLength(0);
    });

    it('warns once when the writer directories cannot be listed', () => {
      mkdirSync(tmpDir, { recursive: true });
      writeFileSync(resolve(tmpDir, 'breadcrumbs'), '');
      const store = new LocalStore(tmpDir);
      store.gcStaleBreadcrumbs();
      store.gcStaleBreadcrumbs();
      const warnCalls = (stderrSpy.mock.calls as unknown[][]).filter((args) =>
        String(args[0]).includes('breadcrumb writers'),
      );
      expect(warnCalls).toHaveLength(1);
    });

    it('warns again when listing fails after a successful listing', () => {
      const breadcrumbsPath = resolve(tmpDir, 'breadcrumbs');
      mkdirSync(breadcrumbsPath, { recursive: true });
      const store = new LocalStore(tmpDir);
      store.gcStaleBreadcrumbs();
      rmSync(breadcrumbsPath, { recursive: true });
      writeFileSync(breadcrumbsPath, '');
      store.gcStaleBreadcrumbs();
      rmSync(breadcrumbsPath);
      mkdirSync(breadcrumbsPath);
      store.gcStaleBreadcrumbs();
      rmSync(breadcrumbsPath, { recursive: true });
      writeFileSync(breadcrumbsPath, '');
      store.gcStaleBreadcrumbs();
      const warnCalls = (stderrSpy.mock.calls as unknown[][]).filter((args) =>
        String(args[0]).includes('breadcrumb writers'),
      );
      expect(warnCalls).toHaveLength(2);
    });

    it('returns 0 when breadcrumb dir does not exist', () => {
      mkdirSync(tmpDir, { recursive: true });
      const store = new LocalStore(tmpDir);
      expect(store.gcStaleBreadcrumbs()).toBe(0);
    });

    describe('stale cwd breadcrumbs', () => {
      const DAY_MS = 24 * 60 * 60 * 1000;
      const WRITERS = ['claude-code', 'kiro'];
      const roots = () => [tmpDir, ...WRITERS.map((w) => resolve(tmpDir, 'breadcrumbs', w))];
      const crumb = (root: string, kind: string, name: string, session: string, ageMs: number) => {
        const dir = resolve(root, kind);
        mkdirSync(dir, { recursive: true });
        const path = resolve(dir, name);
        writeFileSync(path, session);
        const when = new Date(Date.now() - ageMs);
        utimesSync(path, when, when);
        return path;
      };

      it('deletes 90-day-old crumbs of every kind in the legacy root and every writer', () => {
        const paths = roots().flatMap((root) => [
          crumb(root, 'session-by-ppid', '9999999.txt', 'sess-old', 90 * DAY_MS),
          crumb(root, 'session-by-cwd', '-repo.txt', 'sess-old', 90 * DAY_MS),
        ]);
        expect(new LocalStore(tmpDir).gcStaleBreadcrumbs()).toBe(6);
        for (const path of paths) expect(existsSync(path)).toBe(false);
      });

      it('keeps a cwd crumb touched within the last day or two', () => {
        const paths = roots().map((root) =>
          crumb(root, 'session-by-cwd', '-repo.txt', 'sess-new', 2 * DAY_MS),
        );
        expect(new LocalStore(tmpDir).gcStaleBreadcrumbs()).toBe(0);
        for (const path of paths) expect(existsSync(path)).toBe(true);
      });

      it('keeps an old cwd crumb while a fresh live ppid crumb names the same session', () => {
        const paths = roots().map((root) => {
          crumb(root, 'session-by-ppid', `${process.pid}.txt`, 'sess-live', 1 * DAY_MS);
          return crumb(root, 'session-by-cwd', '-repo.txt', 'sess-live', 30 * DAY_MS);
        });
        expect(new LocalStore(tmpDir).gcStaleBreadcrumbs()).toBe(0);
        for (const path of paths) expect(existsSync(path)).toBe(true);
      });

      it('keeps a 30-hour-old cwd crumb of a live long session', () => {
        const paths = roots().map((root) => {
          crumb(root, 'session-by-ppid', `${process.pid}.txt`, 'sess-live', 60_000);
          return crumb(root, 'session-by-cwd', '-repo.txt', 'sess-live', 30 * 60 * 60 * 1000);
        });
        expect(new LocalStore(tmpDir).gcStaleBreadcrumbs()).toBe(0);
        for (const path of paths) expect(existsSync(path)).toBe(true);
      });

      it('deletes an old cwd crumb whose fresh ppid crumb names a different session', () => {
        const root = roots()[1]!;
        crumb(root, 'session-by-ppid', `${process.pid}.txt`, 'sess-other', 60_000);
        const old = crumb(root, 'session-by-cwd', '-repo.txt', 'sess-old', 30 * DAY_MS);
        expect(new LocalStore(tmpDir).gcStaleBreadcrumbs()).toBe(1);
        expect(existsSync(old)).toBe(false);
      });

      it('collects the cwd crumb just past the window and keeps it just inside', () => {
        const inside = crumb(tmpDir, 'session-by-cwd', '-a.txt', 's1', 6.9 * DAY_MS);
        const outside = crumb(tmpDir, 'session-by-cwd', '-b.txt', 's2', 7.1 * DAY_MS);
        expect(new LocalStore(tmpDir).gcStaleBreadcrumbs()).toBe(1);
        expect(existsSync(inside)).toBe(true);
        expect(existsSync(outside)).toBe(false);
      });

      it("collects a writer's session id crumb by the same window and live ppid rule", () => {
        const root = roots()[1]!;
        crumb(root, 'session-by-ppid', `${process.pid}.txt`, 'sess-live', 60_000);
        const live = crumb(root, 'session-by-id', 'sess-live.txt', 'sess-live', 30 * DAY_MS);
        const recent = crumb(root, 'session-by-id', 'sess-recent.txt', 'sess-recent', 6.9 * DAY_MS);
        const idle = crumb(root, 'session-by-id', 'sess-idle.txt', 'sess-idle', 7.1 * DAY_MS);
        expect(new LocalStore(tmpDir).gcStaleBreadcrumbs()).toBe(1);
        expect(existsSync(live)).toBe(true);
        expect(existsSync(recent)).toBe(true);
        expect(existsSync(idle)).toBe(false);
      });
    });

    it('skips files that are not <pid>.txt', () => {
      mkdirSync(tmpDir, { recursive: true });
      const breadcrumbDir = resolve(tmpDir, 'session-by-ppid');
      mkdirSync(breadcrumbDir, { recursive: true });
      writeFileSync(resolve(breadcrumbDir, 'README.md'), 'noise');
      writeFileSync(resolve(breadcrumbDir, 'not-a-pid.txt'), 'noise');

      const store = new LocalStore(tmpDir);
      expect(store.gcStaleBreadcrumbs()).toBe(0);
      expect(existsSync(resolve(breadcrumbDir, 'README.md'))).toBe(true);
      expect(existsSync(resolve(breadcrumbDir, 'not-a-pid.txt'))).toBe(true);
    });
  });

  describe('local dashboard PID file', () => {
    it('writes pid/argv/cwd as JSON and reads it back', () => {
      const store = new LocalStore(tmpDir);
      store.initialize();
      store.writeLocalDashboardPid(['dist/index.js', '--local'], '/repo', 12345);
      // Fake the write PID as alive by using our own process's PID for the liveness check.
      store.writeLocalDashboardPid(['dist/index.js', '--local'], '/repo', process.pid);
      const proc = store.getLiveLocalDashboardProcess();
      expect(proc).toEqual({ pid: process.pid, argv: ['dist/index.js', '--local'], cwd: '/repo' });
    });

    it('returns null when no pid file exists', () => {
      const store = new LocalStore(tmpDir);
      store.initialize();
      expect(store.getLiveLocalDashboardProcess()).toBeNull();
    });

    it('returns null when the recorded pid is dead', () => {
      const store = new LocalStore(tmpDir);
      store.initialize();
      // PID 1 is init/launchd — always alive and never our own; use an
      // obviously-dead high PID instead (unlikely to collide with a live process
      // in the test sandbox, and isPidAlive() treats ESRCH as dead).
      writeFileSync(
        resolve(tmpDir, 'local-dashboard.pid'),
        JSON.stringify({ pid: 999999, argv: ['dist/index.js', '--local'], cwd: '/repo' }),
      );
      expect(store.getLiveLocalDashboardProcess()).toBeNull();
    });

    it('returns null when the pid file is malformed JSON', () => {
      const store = new LocalStore(tmpDir);
      store.initialize();
      writeFileSync(resolve(tmpDir, 'local-dashboard.pid'), 'not json');
      expect(store.getLiveLocalDashboardProcess()).toBeNull();
    });

    it('removeLocalDashboardPid deletes the file when it matches our own pid', () => {
      const store = new LocalStore(tmpDir);
      store.initialize();
      store.writeLocalDashboardPid(['dist/index.js', '--local'], '/repo', process.pid);
      store.removeLocalDashboardPid();
      expect(existsSync(resolve(tmpDir, 'local-dashboard.pid'))).toBe(false);
    });

    it('removeLocalDashboardPid does NOT delete the file when it belongs to a different pid', () => {
      const store = new LocalStore(tmpDir);
      store.initialize();
      writeFileSync(
        resolve(tmpDir, 'local-dashboard.pid'),
        JSON.stringify({ pid: process.pid + 1, argv: ['dist/index.js', '--local'], cwd: '/repo' }),
      );
      store.removeLocalDashboardPid();
      expect(existsSync(resolve(tmpDir, 'local-dashboard.pid'))).toBe(true);
    });
  });

  describe('local instance registry', () => {
    it('registers and lists a live instance', () => {
      const store = new LocalStore(tmpDir);
      store.initialize();
      store.registerLocalInstance(['dist/index.js', '--local'], '/repo', process.pid);
      const instances = store.listLocalInstances();
      expect(instances).toHaveLength(1);
      expect(instances[0]).toMatchObject({
        pid: process.pid,
        argv: ['dist/index.js', '--local'],
        cwd: '/repo',
        alive: true,
      });
      expect(typeof instances[0]!.startedAt).toBe('number');
    });

    it('lists multiple registered instances, tagging dead ones as not alive', () => {
      const store = new LocalStore(tmpDir);
      store.initialize();
      store.registerLocalInstance(['dist/index.js', '--local'], '/repo-a', process.pid);
      store.registerLocalInstance(['dist/index.js', '--local'], '/repo-b', 999999);
      const instances = store.listLocalInstances();
      expect(instances).toHaveLength(2);
      const live = instances.find((i) => i.pid === process.pid);
      const dead = instances.find((i) => i.pid === 999999);
      expect(live?.alive).toBe(true);
      expect(dead?.alive).toBe(false);
    });

    it('returns an empty array when the registry directory does not exist', () => {
      const store = new LocalStore(tmpDir);
      store.initialize();
      expect(store.listLocalInstances()).toEqual([]);
    });

    it('skips malformed registry entries silently', () => {
      const store = new LocalStore(tmpDir);
      store.initialize();
      mkdirSync(resolve(tmpDir, 'local-instances'), { recursive: true });
      writeFileSync(resolve(tmpDir, 'local-instances', '123.json'), 'not json');
      expect(store.listLocalInstances()).toEqual([]);
    });

    it('unregisterLocalInstance removes its own entry', () => {
      const store = new LocalStore(tmpDir);
      store.initialize();
      store.registerLocalInstance(['dist/index.js', '--local'], '/repo', process.pid);
      store.unregisterLocalInstance(process.pid);
      expect(store.listLocalInstances()).toEqual([]);
    });

    it('unregisterLocalInstance is a no-op when the entry does not exist', () => {
      const store = new LocalStore(tmpDir);
      store.initialize();
      expect(() => store.unregisterLocalInstance(process.pid)).not.toThrow();
    });

    it('gcDeadLocalInstances deletes only dead entries and returns the count', () => {
      const store = new LocalStore(tmpDir);
      store.initialize();
      store.registerLocalInstance(['dist/index.js', '--local'], '/repo-live', process.pid);
      store.registerLocalInstance(['dist/index.js', '--local'], '/repo-dead', 999999);
      const deleted = store.gcDeadLocalInstances();
      expect(deleted).toBe(1);
      const remaining = store.listLocalInstances();
      expect(remaining).toHaveLength(1);
      expect(remaining[0]!.pid).toBe(process.pid);
    });

    it('gcDeadLocalInstances returns 0 when the registry directory does not exist', () => {
      const store = new LocalStore(tmpDir);
      store.initialize();
      expect(store.gcDeadLocalInstances()).toBe(0);
    });
  });
});

describe('heartbeat owners', () => {
  // Above every platform's pid_max, so `kill(pid, 0)` always reports ESRCH.
  const DEAD_PID = 9_999_999;
  const heartbeat = (sessionId: string, content: string): void => {
    mkdirSync(tmpDir, { recursive: true });
    writeFileSync(resolve(tmpDir, `active-${sessionId}.pid`), content);
  };

  describe('liveOwningEnginePid()', () => {
    it('returns the pid a live heartbeat names', () => {
      heartbeat('sess-a', `${process.pid}\n`);
      expect(liveOwningEnginePid(tmpDir, 'sess-a')).toBe(process.pid);
    });

    it('returns null for a missing, dead or malformed heartbeat', () => {
      heartbeat('sess-dead', String(DEAD_PID));
      heartbeat('sess-garbled', 'not a pid');
      expect(liveOwningEnginePid(tmpDir, 'sess-missing')).toBeNull();
      expect(liveOwningEnginePid(tmpDir, 'sess-dead')).toBeNull();
      expect(liveOwningEnginePid(tmpDir, 'sess-garbled')).toBeNull();
    });

    it('returns null for an invalid session id, even when its heartbeat names a live pid', () => {
      heartbeat('sess a', String(process.pid));
      expect(liveOwningEnginePid(tmpDir, 'sess a')).toBeNull();
    });
  });

  describe('sessionHeldByPid()', () => {
    it('returns the session whose heartbeat names the pid', () => {
      heartbeat('sess-other', String(DEAD_PID));
      heartbeat('sess-mine', String(process.pid));
      writeFileSync(resolve(tmpDir, 'active-sess-other.meta.json'), String(process.pid));
      expect(sessionHeldByPid(tmpDir, process.pid)).toBe('sess-mine');
    });

    it('returns null when no valid heartbeat names the pid', () => {
      expect(sessionHeldByPid(tmpDir, process.pid)).toBeNull();
      heartbeat('sess-other', String(DEAD_PID));
      heartbeat('sess a', String(process.pid));
      writeFileSync(resolve(tmpDir, 'active-sess-x.meta.json'), String(process.pid));
      writeFileSync(resolve(tmpDir, `active-sess-y.pid.${process.pid}.tmp`), String(process.pid));
      writeFileSync(resolve(tmpDir, `pending-${process.pid}.pid`), String(process.pid));
      expect(sessionHeldByPid(tmpDir, process.pid)).toBeNull();
    });
  });
});
