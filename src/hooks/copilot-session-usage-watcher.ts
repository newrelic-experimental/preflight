/**
 * Copilot Session Usage Watcher: tails each Copilot CLI session's own event log
 * (`<copilotHome>/session-state/<sessionId>/events.jsonl`) and emits one
 * `mode: 'token'` line per model call into the session's hook buffer, giving
 * sessions run by the CLI, in a terminal or in VS Code's agent host, token-exact
 * cost. `<sessionId>` is the id the CLI's hooks send, so the lines land in the
 * buffer the hook collector writes. See `copilot-session-usage-mapper.ts` for
 * the record shape and the call id it shares with the Copilot SDK extension.
 *
 * The file holds the whole chat, so a line is parsed only when it is a
 * `session.usage_record` and nothing else from it is logged or buffered. It is
 * the CLI's private storage, not a published API: a missing directory, a record
 * without a model or call id, or a usage line that does not parse is counted
 * and skipped, never thrown. An event the CLI renames is simply never seen.
 *
 * The cursor is the offset of the first unconsumed line, so an unfinished last line is
 * read again whole and no partial text is stored. A line longer than one read window
 * cannot be a usage record, so it is skipped.
 * Each call id is claimed in the BilledTurnLedger before it is buffered, so a
 * re-read after a crash or a lost cursor emits nothing already emitted.
 */

import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

import { createLogger } from '../core/index.js';
import { appendToHookBuffer } from '../storage/hook-buffer.js';
import type { LocalStore } from '../storage/local-store.js';
import { BilledTurnLedger } from './billed-turn-ledger.js';
import {
  parseSessionUsageRecord,
  toSessionUsageLine,
  type ParsedSessionUsage,
} from './copilot-session-usage-mapper.js';
import { ThrottledWarning } from './throttled-warning.js';

const logger = createLogger('copilot-session-usage-watcher');

const DEFAULT_POLL_INTERVAL_MS = 2_000;
const DEFAULT_DISCOVERY_HOURS = 24;
const MAX_BYTES_PER_POLL = 1024 * 1024;
const NEWLINE = 0x0a;
const USAGE_LINE = /"type"\s*:\s*"session\.usage_record"/;
const SESSION_ID_RE = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;

export interface CopilotSessionUsageWatcherOptions {
  readonly storagePath?: string;
  /** Defaults to `$COPILOT_HOME`, then `~/.copilot`. */
  readonly copilotHome?: string;
  readonly pollIntervalMs?: number;
  /** Unscoped mode reads only logs written within this window. Default 24h. */
  readonly discoveryHours?: number;
  /** Only this session is tailed (the `--stdio` case). */
  readonly parentSessionId?: string;
  /** Excludes sessions a live --stdio watcher already owns, in unscoped mode. */
  readonly localStore?: LocalStore;
  readonly ledger?: BilledTurnLedger;
}

export interface CopilotSessionUsageWatcherHealth {
  readonly recordsEmitted: number;
  readonly parseErrors: number;
  readonly sessionStateMissing: boolean;
}

interface CursorState {
  /** Offset of the first byte not yet consumed. */
  readonly bytePos: number;
  /** True while discarding the rest of a line too long to be a usage record. */
  readonly skipping: boolean;
}

const START: CursorState = { bytePos: 0, skipping: false };

export class CopilotSessionUsageWatcher {
  private readonly storagePath: string;
  private readonly sessionStateDir: string;
  private readonly pollIntervalMs: number;
  private readonly discoveryHours: number;
  private readonly parentSessionFilter: string | null;
  private readonly localStore: LocalStore | undefined;
  private readonly ledger: BilledTurnLedger;
  private readonly retryWarning = new ThrottledWarning(
    logger,
    'CopilotSessionUsageWatcher read deferred to the next poll',
  );

  private readonly errorWarning = new ThrottledWarning(logger, 'CopilotSessionUsageWatcher error');

  private intervalId: ReturnType<typeof setInterval> | null = null;
  private readonly bytePosBySession = new Map<string, number>();

  private recordsEmitted = 0;
  private parseErrors = 0;
  private sessionStateMissing = false;
  private warnedParseError = false;

  constructor(options: CopilotSessionUsageWatcherOptions = {}) {
    this.storagePath = options.storagePath ?? join(homedir(), '.newrelic-preflight');
    const copilotHome =
      options.copilotHome ?? process.env['COPILOT_HOME'] ?? join(homedir(), '.copilot');
    this.sessionStateDir = join(copilotHome, 'session-state');
    this.pollIntervalMs = options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
    this.discoveryHours = options.discoveryHours ?? DEFAULT_DISCOVERY_HOURS;
    this.parentSessionFilter = options.parentSessionId ?? null;
    this.localStore = options.localStore;
    this.ledger = options.ledger ?? new BilledTurnLedger({ storagePath: this.storagePath });
  }

  start(): void {
    if (this.intervalId !== null) return;
    this.intervalId = setInterval(() => {
      try {
        this.poll();
      } catch (err) {
        this.errorWarning.warn(err, 'poll');
      }
    }, this.pollIntervalMs);
    this.intervalId.unref?.();
  }

  stop(): void {
    if (this.intervalId !== null) {
      clearInterval(this.intervalId);
      this.intervalId = null;
    }
  }

  getHealth(): CopilotSessionUsageWatcherHealth {
    return {
      recordsEmitted: this.recordsEmitted,
      parseErrors: this.parseErrors,
      sessionStateMissing: this.sessionStateMissing,
    };
  }

  /** One discovery + tail pass. Exported for direct testing. */
  poll(): void {
    const files = this.discoverFiles();
    for (const file of files) {
      try {
        this.tailFile(file.path, file.sessionId);
        this.errorWarning.succeeded(file.path);
      } catch (err) {
        this.errorWarning.warn(err, file.path);
      }
    }
  }

  private discoverFiles(): Array<{ path: string; sessionId: string }> {
    if (!existsSync(this.sessionStateDir)) {
      this.sessionStateMissing = true;
      return [];
    }
    this.sessionStateMissing = false;
    let sessionIds: string[];
    try {
      sessionIds = readdirSync(this.sessionStateDir);
    } catch (err) {
      this.errorWarning.warn(err, this.sessionStateDir);
      return [];
    }
    this.errorWarning.succeeded(this.sessionStateDir);
    const cutoffMs = Date.now() - this.discoveryHours * 3_600_000;
    // Unscoped mode skips sessions a live --stdio process already tails.
    const liveOwnedSessionIds =
      this.parentSessionFilter === null
        ? (this.localStore?.getActiveSessionIdsFromHeartbeats() ?? null)
        : null;
    const out: Array<{ path: string; sessionId: string }> = [];
    for (const sessionId of sessionIds) {
      if (!SESSION_ID_RE.test(sessionId)) continue;
      if (this.parentSessionFilter !== null && sessionId !== this.parentSessionFilter) continue;
      if (liveOwnedSessionIds?.has(sessionId)) continue;
      const path = join(this.sessionStateDir, sessionId, 'events.jsonl');
      try {
        const st = statSync(path);
        if (!st.isFile()) continue;
        // Unscoped mode reads only recent logs, unless a cursor shows bytes left to read.
        if (
          this.parentSessionFilter === null &&
          st.mtimeMs < cutoffMs &&
          !this.hasUnreadBytes(sessionId, st.size)
        ) {
          continue;
        }
      } catch {
        continue;
      }
      out.push({ path, sessionId });
    }
    return out;
  }

  private tailFile(path: string, sessionId: string): void {
    let cursor = this.readCursor(sessionId);
    const size = statSync(path).size;
    // A file shorter than the cursor was replaced: read it from the start (the ledger refuses repeats).
    if (cursor.bytePos > size) cursor = START;
    if (cursor.bytePos >= size) {
      this.bytePosBySession.set(sessionId, cursor.bytePos);
      return;
    }

    const fd = openSync(path, 'r');
    let buf: Buffer;
    try {
      buf = readAt(fd, cursor.bytePos, Math.min(size - cursor.bytePos, MAX_BYTES_PER_POLL));
    } finally {
      closeSync(fd);
    }

    let start = 0;
    if (cursor.skipping) {
      const end = buf.indexOf(NEWLINE);
      if (end === -1) {
        this.writeCursor(sessionId, { bytePos: cursor.bytePos + buf.length, skipping: true });
        return;
      }
      start = end + 1;
    }
    const lastNewline = buf.lastIndexOf(NEWLINE);
    if (lastNewline < start) {
      // No complete line yet. A full window with no newline is a line too long
      // to be a usage record; anything shorter is a line still being written.
      const oversize =
        buf.length === MAX_BYTES_PER_POLL && buf.length - start >= MAX_BYTES_PER_POLL;
      const next: CursorState = oversize
        ? { bytePos: cursor.bytePos + buf.length, skipping: true }
        : { bytePos: cursor.bytePos + start, skipping: false };
      if (next.bytePos !== cursor.bytePos || next.skipping !== cursor.skipping) {
        this.writeCursor(sessionId, next);
      }
      return;
    }

    const usages: ParsedSessionUsage[] = [];
    let parseErrors = 0;
    for (const line of buf.subarray(start, lastNewline).toString('utf8').split('\n')) {
      if (!USAGE_LINE.test(line)) continue;
      let event: unknown;
      try {
        event = JSON.parse(line);
      } catch {
        parseErrors += 1;
        continue;
      }
      const usage = parseSessionUsageRecord(event);
      if (usage === null) parseErrors += 1;
      else usages.push(usage);
    }

    // On a failure the cursor stays put and the next poll redoes the read; the ledger
    // hands back the calls still owed and refuses the ones already appended.
    try {
      this.ledger.deliver(sessionId, usages, (usage) => {
        this.appendToBuffer(sessionId, toSessionUsageLine(usage, sessionId));
        this.recordsEmitted += 1;
      });
      this.writeCursor(sessionId, { bytePos: cursor.bytePos + lastNewline + 1, skipping: false });
    } catch (err) {
      this.retryWarning.warn(err, path);
      return;
    }
    this.retryWarning.succeeded(path);
    this.parseErrors += parseErrors;
    if (parseErrors > 0 && !this.warnedParseError) {
      this.warnedParseError = true;
      logger.warn(
        'Skipped Copilot session usage records without a model or call id, or that did not parse; ' +
          'the events.jsonl format may have changed',
      );
    }
  }

  private cursorPath(sessionId: string): string {
    return join(this.storagePath, `.copilot-session-usage-pos-${sessionId}`);
  }

  /** True when a cursor exists and the file has bytes past it; the position is cached per session. */
  private hasUnreadBytes(sessionId: string, size: number): boolean {
    let bytePos = this.bytePosBySession.get(sessionId);
    if (bytePos === undefined) {
      if (!existsSync(this.cursorPath(sessionId))) return false;
      bytePos = this.readCursor(sessionId).bytePos;
      this.bytePosBySession.set(sessionId, bytePos);
    }
    return bytePos < size;
  }

  private readCursor(sessionId: string): CursorState {
    const cursorPath = this.cursorPath(sessionId);
    if (!existsSync(cursorPath)) return START;
    try {
      const parsed = JSON.parse(readFileSync(cursorPath, 'utf-8')) as Record<string, unknown>;
      const bytePos =
        typeof parsed.bytePos === 'number' && parsed.bytePos >= 0 ? parsed.bytePos : 0;
      return { bytePos, skipping: parsed.skipping === true };
    } catch {
      return START;
    }
  }

  private writeCursor(sessionId: string, cursor: CursorState): void {
    this.ensureStorageDir();
    writeFileSync(this.cursorPath(sessionId), JSON.stringify(cursor), { mode: 0o600 });
    this.bytePosBySession.set(sessionId, cursor.bytePos);
  }

  /** Append into the session's hook buffer, same path convention as the collector. */
  private appendToBuffer(sessionId: string, event: object): void {
    this.ensureStorageDir();
    appendToHookBuffer(
      join(this.storagePath, `buffer-${sessionId}.jsonl`),
      JSON.stringify(event) + '\n',
    );
  }

  private ensureStorageDir(): void {
    if (!existsSync(this.storagePath)) {
      mkdirSync(this.storagePath, { recursive: true, mode: 0o700 });
    }
  }
}

function readAt(fd: number, pos: number, len: number): Buffer {
  const buf = Buffer.alloc(len);
  const n = len === 0 ? 0 : readSync(fd, buf, 0, len, pos);
  return n === len ? buf : buf.subarray(0, n);
}
