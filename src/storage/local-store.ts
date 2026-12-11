import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  unlinkSync,
  writeFileSync,
  readdirSync,
  statSync,
} from 'node:fs';
import { basename, dirname, resolve, sep } from 'node:path';
import { createLogger } from '../core/index.js';
import {
  DRAINS_DIR,
  DrainHold,
  forgetLegacySightingsExcept,
  formatClaimName,
  holdsBuffer,
  isAdoptable,
  isBufferName,
  legacyDrainBuffer,
  listClaims,
  noteFailure,
  clearFailure,
  sightLegacy,
  type DrainClaim,
} from './drain-claims.js';
import { AGENT_ID_PATTERN } from '../lib/agent-id.js';
import {
  BREADCRUMBS_DIR,
  STALE_CWD_BREADCRUMB_MS,
  breadcrumbRoot,
} from '../hooks/session-breadcrumbs.js';
import { countMintedToolUseId, MINTED_IDS_DIR_PREFIX } from '../hooks/minted-tool-use-ids.js';
import { appendToHookBuffer, readSealed, sealHookBuffer, textBeforeSeal } from './hook-buffer.js';
import { renameIntoPlace } from './rename-into-place.js';
import type { HookEvent, AuditEntry } from './types.js';
import type { ResolvedCompanionMode } from '../config.js';

const logger = createLogger('local-store');

const SESSION_ID_RE = /^[a-zA-Z0-9_-]{1,128}$/;

interface BufferDrain {
  present: boolean;
  readonly claims: DrainClaim[];
}

/**
 * Matches `.subagent-pos-<parentSessionId>-<agentId>` cursor filenames.
 * Group 1 (parentSessionId) is pinned to the UUID shape (mirrors
 * SubagentWatcher's SESSION_ID_RE) rather than a greedy `.+`, because group 2
 * (agentId, see ../lib/agent-id.js) can itself contain internal hyphens for a
 * named-subagent spawn — a greedy `.+` paired with a strict agentId tail
 * would no longer reliably separate the two groups once the agentId can
 * contain its own hyphens.
 */
const SUBAGENT_CURSOR_RE = new RegExp(
  `^\\.subagent-pos-([a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12})-(${AGENT_ID_PATTERN})$`,
);
const TRANSCRIPT_CURSOR_RE = /^\.transcript-pos-(.+)$/;
const PARENT_TRANSCRIPT_CURSOR_RE = /^\.parent-transcript-pos-(.+)$/;
const MINTED_IDS_DIR_RE = new RegExp(`^${MINTED_IDS_DIR_PREFIX}buffer-(.+)$`);

/**
 * A buffer file is treated as orphan when its mtime is older than this AND
 * no live heartbeat is present. Five minutes is well past any normal harvest
 * tick (poll interval is sub-second) so a healthy MCP that's just sitting
 * idle without tool calls won't trip the threshold.
 */
const ORPHAN_BUFFER_MTIME_MS = 5 * 60 * 1000;

const COUNTED_IDS_MAX_AGE_MS = 24 * 60 * 60 * 1000;

const PENDING_MARKER_RE = /^pending-(\d+)\.pid$/;

function readCountedToolUseIds(path: string): string[] {
  if (!existsSync(path)) return [];
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, 'utf-8'));
    return Array.isArray(parsed) ? parsed.filter((id): id is string => typeof id === 'string') : [];
  } catch {
    return [];
  }
}

/**
 * The on-disk shape of `local-dashboard.pid` and `local-instances/<pid>.json`
 * — both self-written by this same class. Every field stays `unknown`; every
 * caller already runs a full `typeof`/`Array.isArray` validation pass before
 * trusting a value (a lockfile from an older build, or a partially-written
 * file from a crash mid-write, may not match this shape).
 */
interface LiveProcessInfo {
  readonly pid?: unknown;
  readonly argv?: unknown;
  readonly cwd?: unknown;
  readonly startedAt?: unknown;
}

function parseHookEvents(raw: string): HookEvent[] {
  if (!raw.trim()) {
    return [];
  }
  const events: HookEvent[] = [];
  for (const line of raw.split('\n')) {
    if (!line.trim()) continue;
    try {
      events.push(JSON.parse(line) as HookEvent);
    } catch {
      logger.warn('Skipping malformed buffer line', { line: line.slice(0, 100) });
    }
  }
  return events;
}

/**
 * Liveness probe via signal 0 — POSIX sends no signal but performs the
 * permission/existence checks. Returns true iff the PID names a live process
 * we have rights to signal. ESRCH = dead, EPERM = alive (different uid),
 * anything else (e.g. EINVAL on a malformed PID) = treat as dead.
 */
export function isPidAlive(pid: number): boolean {
  if (!Number.isFinite(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'EPERM') return true; // exists, owned by another uid
    return false;
  }
}

let warnedUnlistableWriters = false;

export function breadcrumbWriters(storagePath: string): string[] {
  try {
    const writers = readdirSync(resolve(storagePath, BREADCRUMBS_DIR), { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name);
    warnedUnlistableWriters = false;
    return writers;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT' && !warnedUnlistableWriters) {
      warnedUnlistableWriters = true;
      logger.warn('Failed to list breadcrumb writers', { error: String(err) });
    }
    return [];
  }
}

/**
 * True when `<storagePath>/active-<sessionId>.pid` names a live process, i.e.
 * some `--stdio` engine has adopted `sessionId` and is still running. An
 * absent, unreadable or malformed heartbeat, or one naming a dead PID, is not
 * a live owner.
 */
export function hasLiveOwningEngine(storagePath: string, sessionId: string): boolean {
  return liveOwningEnginePid(storagePath, sessionId) !== null;
}

/** The pid hasLiveOwningEngine() found alive, or null when it would return false. */
export function liveOwningEnginePid(storagePath: string, sessionId: string): number | null {
  if (!SESSION_ID_RE.test(sessionId)) return null;
  const heartbeatPath = resolve(storagePath, `active-${sessionId}.pid`);
  if (!existsSync(heartbeatPath)) return null;
  try {
    const pid = Number.parseInt(readFileSync(heartbeatPath, 'utf-8').trim(), 10);
    return isPidAlive(pid) ? pid : null;
  } catch {
    // Unreadable heartbeat — treat as not-live; gcOrphanBuffers() cleans up
    // a genuinely dead/corrupt heartbeat file separately.
    return null;
  }
}

/**
 * The session whose `active-<sessionId>.pid` heartbeat names `pid`, or null
 * when none does. Reads every heartbeat in the store, one per engine.
 */
export function sessionHeldByPid(storagePath: string, pid: number): string | null {
  let names: string[];
  try {
    names = readdirSync(storagePath);
  } catch {
    return null;
  }
  for (const name of names) {
    if (!name.startsWith('active-') || !name.endsWith('.pid')) continue;
    const sessionId = name.slice('active-'.length, -'.pid'.length);
    if (!SESSION_ID_RE.test(sessionId)) continue;
    try {
      const raw = readFileSync(resolve(storagePath, name), 'utf-8').trim();
      if (Number.parseInt(raw, 10) === pid) return sessionId;
    } catch {
      // Removed between the listing and the read: not held.
    }
  }
  return null;
}

export class LocalStore {
  private readonly storagePath: string;
  private readonly bufferPath: string;
  private readonly bufferPathIsOverride: boolean;
  private readonly sessionId: string | null;
  private readonly countedDir: string;
  private readonly ownCountedIds = new Map<string, Set<string>>();
  private readonly holds = new Map<string, DrainHold>();
  private giveUpOrder = false;
  private ownIdPending = false;

  /**
   * @param storagePath The base storage directory (e.g. ~/.newrelic-preflight).
   * @param bufferPathOrSessionId Either an explicit absolute buffer path
   *   (legacy / test override; takes precedence over sessionId) or a sessionId
   *   that scopes the per-session buffer file (`buffer-<sessionId>.jsonl`).
   *   Pass `undefined` for fan-out drain mode (`--local`) where there is no
   *   single owning session — `drainBuffer()` will then return [] and callers
   *   should use `drainAllBuffers()` instead.
   * @param sessionId Optional sessionId for scoping per-session buffers.
   *   Used when an explicit bufferPath is also provided (rare — the explicit
   *   path still wins for the buffer location, sessionId is then ignored).
   */
  constructor(storagePath: string, bufferPathOrSessionId?: string, sessionId?: string) {
    this.storagePath = storagePath;
    this.countedDir = resolve(storagePath, 'counted');
    let resolvedBufferPath: string | null;
    let resolvedSessionId: string | null = null;

    if (bufferPathOrSessionId !== undefined && bufferPathOrSessionId.includes(sep)) {
      // Treat anything containing a path separator as an explicit path
      // override. Tests and `NEW_RELIC_AI_MCP_BUFFER_PATH` use this form.
      resolvedBufferPath = bufferPathOrSessionId;
      resolvedSessionId =
        typeof sessionId === 'string' && SESSION_ID_RE.test(sessionId) ? sessionId : null;
    } else if (bufferPathOrSessionId !== undefined && SESSION_ID_RE.test(bufferPathOrSessionId)) {
      // Per-session buffer scoping.
      resolvedBufferPath = resolve(storagePath, `buffer-${bufferPathOrSessionId}.jsonl`);
      resolvedSessionId = bufferPathOrSessionId;
    } else if (bufferPathOrSessionId === undefined) {
      // No-session mode: --local drain-all, or pre-resolution startup. Leave
      // bufferPath at the legacy default so single-call drainBuffer() doesn't
      // crash on undefined; drainAllBuffers() is the right entry point here.
      resolvedBufferPath = resolve(storagePath, 'buffer.jsonl');
    } else {
      // Bare value that's neither a path nor a valid sessionId — refuse to
      // construct rather than silently routing live data to
      // buffer-unknown.jsonl, which the MCP's session-scoped drainBuffer()
      // would never read and which gcOrphanBuffers() would archive after 5
      // minutes of mtime staleness. The caller (src/index.ts) is responsible
      // for validating sessionTraceId against SESSION_ID_RE before passing it
      // here. session-resolver already enforces this; if this throws it's a
      // real bug worth surfacing.
      throw new Error(
        `LocalStore: invalid sessionId (must match SESSION_ID_RE /^[a-zA-Z0-9_-]{1,128}$/): ${JSON.stringify(
          bufferPathOrSessionId,
        )}`,
      );
    }

    this.bufferPath = resolvedBufferPath;
    this.bufferPathIsOverride =
      bufferPathOrSessionId !== undefined && bufferPathOrSessionId.includes(sep);
    this.sessionId = resolvedSessionId;
  }

  initialize(): void {
    const dirs = [
      this.storagePath,
      resolve(this.storagePath, 'sessions'),
      resolve(this.storagePath, 'weekly_summaries'),
      resolve(this.storagePath, 'audit'),
      resolve(this.storagePath, DRAINS_DIR),
    ];

    for (const dir of dirs) {
      if (!existsSync(dir)) {
        mkdirSync(dir, { recursive: true, mode: 0o700 });
      }
    }

    logger.debug('Storage initialized', { path: this.storagePath });
  }

  appendToBuffer(event: HookEvent): void {
    try {
      appendToHookBuffer(this.bufferPath, JSON.stringify(event) + '\n');
    } catch (err) {
      // Never block the caller — log and move on
      logger.warn('Failed to append to buffer', { error: String(err) });
    }
  }

  /**
   * Drain this store's buffer, plus this process's own leftover claims of any
   * buffer. The buffer is renamed into a claim of this process's own before it
   * is read, so concurrent drainers never return an event twice, and a claim
   * left by a drainer that died mid-drain is adopted by another.
   *
   * Reading a claim appends a seal to it first. A hook that opened the buffer
   * before the rename and whose line lands after the seal writes the line
   * again to the live buffer, so it is drained on a later pass.
   */
  drainBuffer(): HookEvent[] {
    const claims = listClaims(dirname(this.bufferPath), basename(this.bufferPath));
    return this.drainPath(this.bufferPath, { present: existsSync(this.bufferPath), claims });
  }

  /**
   * For a processor that is shutting down: every later drain takes each claim
   * it can rather than holding the claims after one it cannot take. The
   * processor flushes its pending pre events as timeouts right after its last
   * drain, so a post left behind would pair with nothing and count its call
   * twice.
   */
  giveUpHeldOrder(): void {
    this.giveUpOrder = true;
  }

  /**
   * While this engine's own session id is pending, `buffer-unknown.jsonl` is
   * left to an engine that can save its calls: a pending engine saves no
   * tracker counts, so a call it drained and then exited with would be lost.
   */
  setOwnIdPending(pending: boolean): void {
    this.ownIdPending = pending;
  }

  writePendingMarker(): void {
    try {
      writeFileSync(this.pendingMarkerPath(), '', { mode: 0o600 });
    } catch (err) {
      logger.warn('Failed to write pending engine marker', { error: String(err) });
    }
  }

  removePendingMarker(): void {
    try {
      rmSync(this.pendingMarkerPath(), { force: true });
    } catch (err) {
      logger.debug('Failed to remove pending engine marker', { error: String(err) });
    }
  }

  private pendingMarkerPath(): string {
    return resolve(this.storagePath, `pending-${process.pid}.pid`);
  }

  private sweepPendingMarkers(entries: readonly string[]): boolean {
    let live = false;
    for (const name of entries) {
      const pid = PENDING_MARKER_RE.exec(name)?.[1];
      if (pid === undefined) continue;
      if (isPidAlive(Number(pid))) {
        live = true;
        continue;
      }
      try {
        rmSync(resolve(this.storagePath, name), { force: true });
      } catch (err) {
        logger.debug('Failed to remove dead pending engine marker', { error: String(err) });
      }
    }
    return live;
  }

  /**
   * Drain every per-session buffer file under the storage path. Used by
   * `--local` standalone mode where the dashboard owner sees all live
   * sessions' events. Each file is drained atomically (rename-then-read) so a
   * concurrent writer for that session can't lose events; orphan files (whose
   * MCP isn't running) are picked up too.
   *
   * A per-session buffer whose `active-<sessionId>.pid` heartbeat names a
   * live PID is left to that session's own `--stdio` process.
   */
  drainAllBuffers(): HookEvent[] {
    const all: HookEvent[] = [];
    let entries: string[];
    try {
      if (!existsSync(this.storagePath)) return [];
      entries = readdirSync(this.storagePath);
    } catch (err) {
      logger.warn('Failed to enumerate storage path for drainAllBuffers', { error: String(err) });
      return [];
    }
    const drains = this.bufferDrains(entries);
    for (const [name, drain] of drains) {
      if (this.ownIdPending && name === 'buffer-unknown.jsonl') continue;
      const ownerLive = (): boolean => name !== 'buffer.jsonl' && this.hasLiveOwner(name);
      for (const event of this.drainPath(resolve(this.storagePath, name), drain, ownerLive)) {
        all.push(event);
      }
    }
    for (const path of this.holds.keys()) if (!drains.has(basename(path))) this.holds.delete(path);
    return all;
  }

  /**
   * Records toolUseIds this process counted without a post, in
   * `counted/<sessionId>.<pid>.json`. Each process writes only its own file,
   * so concurrent writers never lose each other's ids; readers take the union.
   */
  rememberCountedToolUseIds(sessionId: string, ids: readonly string[], cap: number): boolean {
    if (!SESSION_ID_RE.test(sessionId) || ids.length === 0) return true;
    const path = resolve(this.countedDir, `${sessionId}.${process.pid}.json`);
    const window = this.ownCountedIds.get(sessionId) ?? new Set(readCountedToolUseIds(path));
    for (const id of ids) {
      window.delete(id);
      window.add(id);
    }
    for (const id of window) {
      if (window.size <= cap) break;
      window.delete(id);
    }
    this.ownCountedIds.set(sessionId, window);
    const tmpPath = `${path}.tmp`;
    try {
      mkdirSync(this.countedDir, { recursive: true, mode: 0o700 });
      writeFileSync(tmpPath, JSON.stringify([...window]), { mode: 0o600 });
      renameSync(tmpPath, path);
      return true;
    } catch (err) {
      logger.warn('Failed to save counted toolUseIds', { sessionId, error: String(err) });
      return false;
    }
  }

  /** See `countMintedToolUseId`. The collector keeps minted ids beside the buffer it writes. */
  countMintedToolUseId(sessionId: string | undefined, id: string, lateUntil: number): void {
    const bufferPath = this.bufferPathIsOverride
      ? this.bufferPath
      : resolve(
          this.storagePath,
          `buffer-${typeof sessionId === 'string' && SESSION_ID_RE.test(sessionId) ? sessionId : 'unknown'}.jsonl`,
        );
    countMintedToolUseId(bufferPath, id, lateUntil);
  }

  hasCountedToolUseId(sessionId: string, toolUseId: string): boolean {
    return this.countedToolUseIds(sessionId).has(toolUseId);
  }

  countedToolUseIds(sessionId: string): Set<string> {
    if (!SESSION_ID_RE.test(sessionId)) return new Set();
    return new Set(
      this.countedFileNames()
        .filter((name) => name.startsWith(`${sessionId}.`) && name.endsWith('.json'))
        .flatMap((name) => readCountedToolUseIds(resolve(this.countedDir, name))),
    );
  }

  gcCountedToolUseIds(now: number = Date.now()): void {
    for (const name of this.countedFileNames()) {
      const path = resolve(this.countedDir, name);
      try {
        if (now - statSync(path).mtimeMs >= COUNTED_IDS_MAX_AGE_MS) unlinkSync(path);
      } catch (err) {
        logger.debug('Failed to delete counted toolUseIds file', { name, error: String(err) });
      }
    }
  }

  private countedFileNames(): string[] {
    try {
      return readdirSync(this.countedDir);
    } catch {
      return [];
    }
  }

  /**
   * True when `buffer-<sessionId>.jsonl`'s matching `active-<sessionId>.pid`
   * heartbeat names a currently-alive PID. `bufferFileName` must already be
   * confirmed to start with `buffer-` and end with `.jsonl` (checked by the
   * caller) and not be the legacy shared `buffer.jsonl`.
   */
  private hasLiveOwner(bufferFileName: string): boolean {
    const sessionId = bufferFileName.slice('buffer-'.length, -'.jsonl'.length);
    return hasLiveOwningEngine(this.storagePath, sessionId);
  }

  /**
   * Read every per-session buffer file under the storage path WITHOUT draining
   * (no rename, no unlink). Used by the dashboard owner's
   * `/api/sessions/today/aggregate` endpoint, which surfaces a global view
   * across every live session — its own session_id-scoped drainBuffer() only
   * covers its own events, so we need a read-only fan-out for cross-session
   * KPIs.
   *
   * Torn-line handling: the LAST non-empty line is the only line that can
   * legitimately be torn (a concurrent appender's incomplete write). If it
   * fails to parse we drop it silently. Any earlier line that fails to parse
   * is real corruption — events >PIPE_BUF (typically 4 KiB) interleaved by
   * concurrent appenders, or an on-disk write that flushed partially. We log
   * a WARN so the loss is visible rather than silently dropped.
   *
   * The legacy shared `buffer.jsonl` is included so an upgrading user with
   * unmigrated events still appears in aggregate views before the next
   * `migrateLegacyBuffer()` runs. Lines held in drain claims are included
   * too: they are still waiting for a drainer to return them, so a claim
   * that no drainer can unlink keeps showing up here.
   */
  peekAllBuffers(): HookEvent[] {
    const all: HookEvent[] = [];
    let entries: string[];
    try {
      if (!existsSync(this.storagePath)) return [];
      entries = readdirSync(this.storagePath);
    } catch (err) {
      logger.warn('Failed to enumerate storage path for peekAllBuffers', { error: String(err) });
      return [];
    }
    const paths: string[] = [];
    for (const [name, drain] of this.bufferDrains(entries)) {
      for (const claim of drain.claims) paths.push(claim.path);
      if (drain.present) paths.push(resolve(this.storagePath, name));
    }
    for (const path of paths) {
      const name = basename(path);
      let raw: string;
      try {
        raw = textBeforeSeal(readFileSync(path, 'utf-8'));
      } catch {
        continue;
      }
      if (!raw.trim()) continue;
      // Find the index of the last non-empty line so we can distinguish a
      // legitimately-torn tail from real mid-file corruption.
      const lines = raw.split('\n');
      let lastNonEmptyIdx = -1;
      for (let i = lines.length - 1; i >= 0; i--) {
        if (lines[i]!.trim()) {
          lastNonEmptyIdx = i;
          break;
        }
      }
      for (let i = 0; i < lines.length; i++) {
        const line = lines[i]!;
        if (!line.trim()) continue;
        try {
          all.push(JSON.parse(line) as HookEvent);
        } catch {
          if (i === lastNonEmptyIdx) {
            // Torn-tail race against a concurrent appender — expected.
            continue;
          }
          // Mid-file parse failure means real data corruption — surface it.
          logger.warn('peekAllBuffers: dropping malformed mid-file line', {
            file: name,
            lineIndex: i,
            preview: line.slice(0, 100),
            eventsSoFar: all.length,
          });
        }
      }
    }
    return all;
  }

  /**
   * Write a heartbeat file `active-<sessionId>.pid` containing this process's
   * PID. Used by the maintenance GC pass (see `startMaintenanceGc()` in
   * index.ts, run by every MCP process) to determine which buffer files
   * still have a live owner. The MCP should call this once after
   * resolving its session_id, and remove it on graceful shutdown via
   * `removeHeartbeat()`.
   *
   * Also writes a sidecar `active-<sessionId>.meta.json` file with `argv`,
   * `cwd`, and optionally `companionMode`, consumed by `listActiveStdioInstances()`.
   * `argv`/`cwd` default to the current process's own argv/cwd.
   *
   * No-op if the LocalStore is not bound to a sessionId (e.g. --local mode).
   */
  writeHeartbeat(
    pid: number = process.pid,
    argv: readonly string[] = process.argv.slice(1),
    cwd: string = process.cwd(),
    companionMode?: ResolvedCompanionMode,
  ): void {
    if (!this.sessionId) return;
    if (!Number.isFinite(pid) || pid <= 0) return;
    const heartbeatPath = resolve(this.storagePath, `active-${this.sessionId}.pid`);
    const metaPath = resolve(this.storagePath, `active-${this.sessionId}.meta.json`);
    try {
      if (!existsSync(this.storagePath)) {
        mkdirSync(this.storagePath, { recursive: true, mode: 0o700 });
      }
      // Rename into place: a sibling engine reading a half-written heartbeat
      // sees no live owner, then archives this session's buffer as an orphan.
      const tmpPath = `${heartbeatPath}.${process.pid}.tmp`;
      try {
        writeFileSync(tmpPath, String(pid), { mode: 0o600 });
        renameIntoPlace(tmpPath, heartbeatPath, String(pid));
      } finally {
        rmSync(tmpPath, { force: true });
      }
      // Sidecar metadata for listActiveStdioInstances() — kept separate from
      // the heartbeat's own bare-PID content so hasLiveOwner(),
      // getActiveSessionIdsFromHeartbeats(), and gcOrphanBuffers() (which all
      // parse active-<sessionId>.pid as a bare PID) are unaffected.
      const meta: {
        argv: string[];
        cwd: string;
        companionMode?: ResolvedCompanionMode;
      } = { argv: Array.from(argv), cwd };
      if (companionMode !== undefined) {
        meta.companionMode = companionMode;
      }
      writeFileSync(metaPath, JSON.stringify(meta), { mode: 0o600 });
    } catch (err) {
      logger.warn('Failed to write heartbeat file', { error: String(err) });
    }
  }

  /**
   * Remove this MCP's heartbeat file (and its sidecar metadata, if present).
   * Called from the shutdown handler so the next maintenance GC pass knows
   * the buffer is up for adoption.
   *
   * No-op if no heartbeat was ever written, if the file is already gone, or
   * if it names a process other than `pid`, which now owns the session.
   */
  removeHeartbeat(pid: number = process.pid): void {
    if (!this.sessionId) return;
    const heartbeatPath = resolve(this.storagePath, `active-${this.sessionId}.pid`);
    const metaPath = resolve(this.storagePath, `active-${this.sessionId}.meta.json`);
    try {
      if (existsSync(heartbeatPath)) {
        if (readFileSync(heartbeatPath, 'utf-8').trim() !== String(pid)) return;
        unlinkSync(heartbeatPath);
      }
      if (existsSync(metaPath)) unlinkSync(metaPath);
    } catch (err) {
      logger.debug('Failed to remove heartbeat file', { error: String(err) });
    }
  }

  /**
   * Remove another session's heartbeat + sidecar metadata by explicit
   * sessionId. Unlike removeHeartbeat() (which only ever acts on `this`
   * LocalStore's own bound sessionId), this lets a caller — the `preflight
   * local --clean` CLI command, which isn't scoped to any one session —
   * clean up a *different* session's files after killing that session's
   * process. Safe to call even if the files are already gone.
   */
  removeStdioHeartbeat(sessionId: string): void {
    const heartbeatPath = resolve(this.storagePath, `active-${sessionId}.pid`);
    const metaPath = resolve(this.storagePath, `active-${sessionId}.meta.json`);
    try {
      if (existsSync(heartbeatPath)) unlinkSync(heartbeatPath);
      if (existsSync(metaPath)) unlinkSync(metaPath);
    } catch (err) {
      logger.debug('Failed to remove stdio heartbeat/sidecar', { error: String(err) });
    }
  }

  /**
   * Write the PID/argv/cwd of the current `--local` process to
   * `local-dashboard.pid`. Called only after this process has actually won
   * the dashboard port bind (see `setupDashboardPostBind()` in index.ts) —
   * not at CLI-arg-parse time — so the file always names whichever process
   * currently owns the dashboard, even when multiple `--local` instances are
   * competing for the port (EADDRINUSE re-poll takeover).
   */
  writeLocalDashboardPid(argv: readonly string[], cwd: string, pid: number = process.pid): void {
    const path = resolve(this.storagePath, 'local-dashboard.pid');
    try {
      if (!existsSync(this.storagePath)) {
        mkdirSync(this.storagePath, { recursive: true, mode: 0o700 });
      }
      writeFileSync(path, JSON.stringify({ pid, argv: Array.from(argv), cwd }), {
        mode: 0o600,
      });
    } catch (err) {
      logger.warn('Failed to write local dashboard pid file', { error: String(err) });
    }
  }

  /**
   * Read `local-dashboard.pid` and return its contents only if the named
   * process is still alive. Returns null if the file is missing, malformed,
   * or names a dead process — callers should treat all of these as "nothing
   * to restart" rather than distinguishing them.
   */
  getLiveLocalDashboardProcess(): { pid: number; argv: string[]; cwd: string } | null {
    const path = resolve(this.storagePath, 'local-dashboard.pid');
    if (!existsSync(path)) return null;
    try {
      const parsed = JSON.parse(readFileSync(path, 'utf-8')) as LiveProcessInfo;
      const pid = parsed.pid;
      const argv = parsed.argv;
      const cwd = parsed.cwd;
      if (
        typeof pid !== 'number' ||
        !Array.isArray(argv) ||
        !argv.every((a) => typeof a === 'string') ||
        typeof cwd !== 'string'
      ) {
        return null;
      }
      if (!isPidAlive(pid)) return null;
      return { pid, argv: argv as string[], cwd };
    } catch {
      return null;
    }
  }

  /**
   * Remove `local-dashboard.pid`, but only if it still names this process —
   * protects against a headless (non-owning) `--local` instance deleting the
   * actual owner's file out from under it on its own shutdown.
   */
  removeLocalDashboardPid(): void {
    const path = resolve(this.storagePath, 'local-dashboard.pid');
    try {
      if (!existsSync(path)) return;
      const parsed = JSON.parse(readFileSync(path, 'utf-8')) as Pick<LiveProcessInfo, 'pid'>;
      if (parsed.pid !== process.pid) return;
      unlinkSync(path);
    } catch (err) {
      logger.debug('Failed to remove local dashboard pid file', { error: String(err) });
    }
  }

  /**
   * Register the current `--local` process in the instance registry
   * (`local-instances/<pid>.json`: pid/argv/cwd/startedAt) — called
   * unconditionally at `--local` startup, regardless of whether this
   * process wins the dashboard port bind. This is what lets `preflight
   * local` and `preflight doctor` see EVERY `--local` process preflight
   * launched, not just whichever one currently owns the dashboard (that's
   * `local-dashboard.pid`, a separate single-slot mechanism — see
   * `writeLocalDashboardPid()`).
   */
  registerLocalInstance(argv: readonly string[], cwd: string, pid: number = process.pid): void {
    const dir = resolve(this.storagePath, 'local-instances');
    const path = resolve(dir, `${pid}.json`);
    try {
      if (!existsSync(dir)) {
        mkdirSync(dir, { recursive: true, mode: 0o700 });
      }
      writeFileSync(
        path,
        JSON.stringify({ pid, argv: Array.from(argv), cwd, startedAt: Date.now() }),
        { mode: 0o600 },
      );
    } catch (err) {
      logger.warn('Failed to register local instance', { error: String(err) });
    }
  }

  /**
   * Remove this process's own instance-registry entry. Safe to call
   * unconditionally on shutdown — a missing file is a no-op. Unlike
   * `removeLocalDashboardPid()`, no ownership check is needed: the filename
   * itself (`<pid>.json`) already scopes the entry to a specific PID.
   */
  unregisterLocalInstance(pid: number = process.pid): void {
    const path = resolve(this.storagePath, 'local-instances', `${pid}.json`);
    try {
      if (existsSync(path)) unlinkSync(path);
    } catch (err) {
      logger.debug('Failed to remove local instance registry entry', { error: String(err) });
    }
  }

  /**
   * List every `--local` process preflight has registered that hasn't been
   * unregistered yet — including ones whose PID is no longer alive (tagged
   * `alive: false`). Callers that only want live entries should filter;
   * `gcDeadLocalInstances()` is what actually cleans up the dead ones.
   * Malformed entries are skipped silently.
   */
  listLocalInstances(): Array<{
    pid: number;
    argv: string[];
    cwd: string;
    startedAt: number;
    alive: boolean;
  }> {
    const dir = resolve(this.storagePath, 'local-instances');
    if (!existsSync(dir)) return [];
    let entries: string[];
    try {
      entries = readdirSync(dir);
    } catch (err) {
      logger.warn('Failed to enumerate local-instances dir', { error: String(err) });
      return [];
    }
    const result: Array<{
      pid: number;
      argv: string[];
      cwd: string;
      startedAt: number;
      alive: boolean;
    }> = [];
    for (const name of entries) {
      if (!name.endsWith('.json')) continue;
      try {
        const parsed = JSON.parse(readFileSync(resolve(dir, name), 'utf-8')) as LiveProcessInfo;
        const { pid, argv, cwd, startedAt } = parsed;
        if (
          typeof pid !== 'number' ||
          !Array.isArray(argv) ||
          !argv.every((a) => typeof a === 'string') ||
          typeof cwd !== 'string' ||
          typeof startedAt !== 'number'
        ) {
          continue;
        }
        result.push({ pid, argv: argv as string[], cwd, startedAt, alive: isPidAlive(pid) });
      } catch {
        continue;
      }
    }
    return result;
  }

  /**
   * Garbage-collect instance-registry entries whose PID is no longer alive —
   * mirrors `gcStaleBreadcrumbs()`. Called opportunistically from the
   * maintenance GC pass (see `startMaintenanceGc()` in index.ts, run by
   * every MCP process), so entries left behind by a process that didn't shut
   * down cleanly don't accumulate indefinitely.
   *
   * @returns the number of entries deleted
   */
  gcDeadLocalInstances(): number {
    const dir = resolve(this.storagePath, 'local-instances');
    if (!existsSync(dir)) return 0;
    let entries: string[];
    try {
      entries = readdirSync(dir);
    } catch (err) {
      logger.warn('Failed to enumerate local-instances dir for gcDeadLocalInstances', {
        error: String(err),
      });
      return 0;
    }
    let deleted = 0;
    for (const name of entries) {
      if (!name.endsWith('.json')) continue;
      const pidStr = name.slice(0, -'.json'.length);
      const pid = Number.parseInt(pidStr, 10);
      if (!Number.isFinite(pid) || pid <= 0) continue;
      if (isPidAlive(pid)) continue;
      const path = resolve(dir, name);
      try {
        unlinkSync(path);
        deleted++;
      } catch (err) {
        logger.debug('Failed to delete dead local instance entry', { pid, error: String(err) });
      }
    }
    if (deleted > 0) {
      logger.info('Cleaned up dead local instance entries', { deleted });
    }
    return deleted;
  }

  /**
   * Garbage-collect orphan per-session buffer files. A buffer is orphan when
   * no live process is currently draining it; we determine that with two
   * signals:
   *
   *   1. Heartbeat (authoritative): if `active-<sessionId>.pid` exists and
   *      its PID is alive, the buffer has an owner — leave it alone. If the
   *      heartbeat exists but the PID is dead (process crashed before
   *      cleanup), archive the buffer and delete the stale heartbeat.
   *   2. Mtime fallback: if no heartbeat exists AND the buffer hasn't been
   *      written to in `ORPHAN_BUFFER_MTIME_MS`, treat as orphan. This catches
   *      crashes that happened before any heartbeat was written.
   *
   * Recently-modified buffers without a heartbeat are left alone — the MCP
   * for that session may be in the breadcrumb-resolution window and not yet
   * have written its heartbeat.
   *
   * The `activeSessionIds` set is also consulted: any session id present
   * there is considered live regardless of heartbeat/mtime, which protects
   * against heartbeat write delays on slow disks.
   *
   * `buffer-unknown.jsonl` has no heartbeat of its own. It is kept while any
   * `pending-<pid>.pid` marker names a live process, since a pending engine
   * leaves it to its adoption's final drain. Markers of dead processes are
   * deleted.
   *
   * Orphan buffers are renamed to `buffer-<sessionId>.jsonl.archived-<ts>`
   * (preserved on disk for forensics, no longer scanned by the aggregator).
   *
   * @returns counts of files archived and stale heartbeats removed
   */
  gcOrphanBuffers(activeSessionIds: ReadonlySet<string>): {
    archived: number;
    staleHeartbeats: number;
  } {
    if (!existsSync(this.storagePath)) {
      return { archived: 0, staleHeartbeats: 0 };
    }
    let entries: string[];
    try {
      entries = readdirSync(this.storagePath);
    } catch (err) {
      logger.warn('Failed to enumerate storage path for gcOrphanBuffers', { error: String(err) });
      return { archived: 0, staleHeartbeats: 0 };
    }

    let archived = 0;
    let staleHeartbeats = 0;
    const now = Date.now();
    const pendingEngineLive = this.sweepPendingMarkers(entries);

    for (const name of entries) {
      // Match `buffer-<sessionId>.jsonl` exactly. Skip `.drain` companions and
      // already-archived files so a follow-up pass doesn't re-process them.
      if (!isBufferName(name) || name === 'buffer.jsonl') continue;

      const sessionId = name.slice('buffer-'.length, -'.jsonl'.length);
      // Defense in depth — a malformed sessionId would mean a malformed
      // heartbeat path; skip silently rather than archive.
      if (!SESSION_ID_RE.test(sessionId)) continue;

      const bufferPath = resolve(this.storagePath, name);
      const heartbeatPath = resolve(this.storagePath, `active-${sessionId}.pid`);
      const heartbeatExists = existsSync(heartbeatPath);

      let ownerAlive = false;
      let heartbeatStale = false;
      if (heartbeatExists) {
        try {
          const raw = readFileSync(heartbeatPath, 'utf-8').trim();
          const pid = Number.parseInt(raw, 10);
          if (isPidAlive(pid)) {
            ownerAlive = true;
          } else {
            heartbeatStale = true;
          }
        } catch {
          // Unreadable heartbeat — treat as stale so we don't leak the file.
          heartbeatStale = true;
        }
      }

      // Cross-check against the caller-supplied set of session ids that are
      // known to be live (via tool-call activity / LiveSessionRegistry). If
      // present here, the buffer is owned even if no heartbeat is on disk yet.
      if (activeSessionIds.has(sessionId)) ownerAlive = true;
      if (sessionId === 'unknown' && pendingEngineLive) ownerAlive = true;

      if (ownerAlive) continue;

      // Mtime fallback only applies when no heartbeat is on disk: a stale
      // heartbeat is enough on its own.
      let archive = heartbeatStale;
      if (!heartbeatExists) {
        try {
          const stat = statSync(bufferPath);
          if (now - stat.mtimeMs > ORPHAN_BUFFER_MTIME_MS) {
            archive = true;
          }
        } catch {
          // Buffer file vanished mid-scan — nothing to do.
          continue;
        }
      }

      if (!archive) continue;

      const archivedPath = `${bufferPath}.archived-${now}`;
      try {
        renameSync(bufferPath, archivedPath);
        try {
          sealHookBuffer(archivedPath);
        } catch (err) {
          logger.warn('Failed to seal archived orphan buffer', {
            sessionId,
            archivedPath,
            error: String(err),
          });
        }
        archived++;
        logger.info('Archived orphan buffer', { sessionId, archivedPath });
        // Only remove the heartbeat once the archive rename has succeeded.
        // If the rename fails, leave the heartbeat so the next GC pass can
        // retry rather than treating the buffer as heartbeat-free.
        if (heartbeatExists) {
          try {
            unlinkSync(heartbeatPath);
            if (heartbeatStale) staleHeartbeats++;
          } catch (err) {
            logger.debug('Failed to remove heartbeat after archive', {
              sessionId,
              error: String(err),
            });
          }
          // Sidecar metadata written by writeHeartbeat() alongside the
          // heartbeat — removed separately so a missing/unlinkable sidecar
          // never blocks the heartbeat cleanup above.
          const metaPath = resolve(this.storagePath, `active-${sessionId}.meta.json`);
          try {
            if (existsSync(metaPath)) unlinkSync(metaPath);
          } catch (err) {
            logger.debug('Failed to remove sidecar metadata after archive', {
              sessionId,
              error: String(err),
            });
          }
        }
      } catch (err) {
        logger.warn('Failed to archive orphan buffer', { sessionId, error: String(err) });
      }
    }

    return { archived, staleHeartbeats };
  }

  /**
   * Garbage-collect SubagentWatcher and transcript-collector cursor files that
   * can never be revisited:
   *
   *   - `.subagent-pos-<parentSessionId>-<agentId>`: removed once its parent
   *     session is no longer live AND the cursor's mtime is older than
   *     `discoveryHours` — past that window `SubagentWatcher.discoverFiles()`
   *     will never cold-scan the corresponding transcript again, so the
   *     cursor is dead by construction. Losing it costs at most one re-read
   *     from byte 0 on a transcript that no longer exists, which downstream
   *     dedupes by (agent_id, message.id).
   *   - `.transcript-pos-<sessionId>`: removed once its session is no longer
   *     live AND no `buffer-<sessionId>.jsonl` remains for it.
   *
   * @returns counts of each cursor kind removed
   */
  gcWatcherCursors(
    activeSessionIds: ReadonlySet<string>,
    discoveryHours: number,
  ): {
    subagentCursors: number;
    transcriptCursors: number;
    parentTranscriptCursors: number;
    mintedIdDirs: number;
  } {
    const none = {
      subagentCursors: 0,
      transcriptCursors: 0,
      parentTranscriptCursors: 0,
      mintedIdDirs: 0,
    };
    if (!existsSync(this.storagePath)) return none;
    let entries: string[];
    try {
      entries = readdirSync(this.storagePath);
    } catch (err) {
      logger.warn('Failed to enumerate storage path for gcWatcherCursors', {
        error: String(err),
      });
      return none;
    }

    const cutoffMs = Date.now() - discoveryHours * 60 * 60 * 1000;
    const bufferNames = new Set(entries.filter(isBufferName));

    let subagentCursors = 0;
    let transcriptCursors = 0;
    let parentTranscriptCursors = 0;
    let mintedIdDirs = 0;

    for (const name of entries) {
      // A post can arrive long after its session's engine exits, so a minted id
      // stays until the session is dead and idle past the discovery window.
      const mintedMatch = MINTED_IDS_DIR_RE.exec(name);
      if (mintedMatch) {
        if (activeSessionIds.has(mintedMatch[1])) continue;
        const path = resolve(this.storagePath, name);
        try {
          if (statSync(path).mtimeMs >= cutoffMs) continue;
          rmSync(path, { recursive: true, force: true });
          mintedIdDirs++;
        } catch (err) {
          logger.debug('Failed to delete stale minted ids', { error: String(err) });
        }
        continue;
      }

      const subagentMatch = SUBAGENT_CURSOR_RE.exec(name);
      if (subagentMatch) {
        const parentSessionId = subagentMatch[1];
        if (!SESSION_ID_RE.test(parentSessionId)) continue;
        if (activeSessionIds.has(parentSessionId)) continue;
        const path = resolve(this.storagePath, name);
        try {
          if (statSync(path).mtimeMs >= cutoffMs) continue;
          unlinkSync(path);
          subagentCursors++;
        } catch (err) {
          logger.debug('Failed to delete stale subagent cursor', { error: String(err) });
        }
        continue;
      }

      const transcriptMatch = TRANSCRIPT_CURSOR_RE.exec(name);
      if (transcriptMatch) {
        const sessionId = transcriptMatch[1];
        if (!SESSION_ID_RE.test(sessionId)) continue;
        if (activeSessionIds.has(sessionId)) continue;
        if (bufferNames.has(`buffer-${sessionId}.jsonl`)) continue;
        const path = resolve(this.storagePath, name);
        try {
          unlinkSync(path);
          transcriptCursors++;
        } catch (err) {
          logger.debug('Failed to delete stale transcript cursor', { error: String(err) });
        }
        continue;
      }

      // ParentTranscriptWatcher tails its session's own main transcript
      // continuously (unlike the retired per-hook scanner the legacy
      // .transcript-pos- rule above was written for), so it uses the same
      // not-live + mtime rule as subagent cursors, not the buffer-file rule.
      const parentTranscriptMatch = PARENT_TRANSCRIPT_CURSOR_RE.exec(name);
      if (parentTranscriptMatch) {
        const sessionId = parentTranscriptMatch[1];
        if (!SESSION_ID_RE.test(sessionId)) continue;
        if (activeSessionIds.has(sessionId)) continue;
        const path = resolve(this.storagePath, name);
        try {
          if (statSync(path).mtimeMs >= cutoffMs) continue;
          unlinkSync(path);
          parentTranscriptCursors++;
        } catch (err) {
          logger.debug('Failed to delete stale parent-transcript cursor', { error: String(err) });
        }
      }
    }

    if (
      subagentCursors > 0 ||
      transcriptCursors > 0 ||
      parentTranscriptCursors > 0 ||
      mintedIdDirs > 0
    ) {
      logger.info('Cleaned up watcher cursor files', {
        subagentCursors,
        transcriptCursors,
        parentTranscriptCursors,
        mintedIdDirs,
      });
    }

    return { subagentCursors, transcriptCursors, parentTranscriptCursors, mintedIdDirs };
  }

  /**
   * Scan `<storage>/active-*.pid` heartbeat files and return the set of
   * session ids whose owner PID is currently alive. Used by the dashboard
   * owner to construct the `activeSessionIds` argument to
   * `gcOrphanBuffers()`.
   */
  getActiveSessionIdsFromHeartbeats(): Set<string> {
    const active = new Set<string>();
    if (!existsSync(this.storagePath)) return active;
    let entries: string[];
    try {
      entries = readdirSync(this.storagePath);
    } catch {
      return active;
    }
    for (const name of entries) {
      if (!name.startsWith('active-') || !name.endsWith('.pid')) continue;
      const sessionId = name.slice('active-'.length, -'.pid'.length);
      if (!SESSION_ID_RE.test(sessionId)) continue;
      try {
        const raw = readFileSync(resolve(this.storagePath, name), 'utf-8').trim();
        const pid = Number.parseInt(raw, 10);
        if (isPidAlive(pid)) active.add(sessionId);
      } catch {
        // Unreadable heartbeat — leave the session out of the live set so a
        // mtime-based gc can still archive it eventually.
      }
    }
    return active;
  }

  /**
   * List every live `--stdio` MCP process from `active-<sessionId>.pid`
   * heartbeats — the same files `getActiveSessionIdsFromHeartbeats()` and
   * `hasLiveOwner()` already read, scanned here for user-facing detail
   * (`preflight local`) instead of internal GC/ownership bookkeeping.
   * `argv`/`cwd` come from the sidecar `active-<sessionId>.meta.json`
   * written by `writeHeartbeat()`; a heartbeat from a pre-upgrade build that
   * predates the sidecar reports `argv: []`, `cwd: null`. `startedAt` is the
   * heartbeat file's mtime — `writeHeartbeat()` is called exactly once at
   * process startup (never refreshed), so mtime is an accurate proxy for
   * process start time. Malformed entries are skipped silently.
   */
  listActiveStdioInstances(): Array<{
    pid: number;
    sessionId: string;
    argv: string[];
    cwd: string | null;
    startedAt: number;
    alive: boolean;
    companionMode: ResolvedCompanionMode | null;
  }> {
    if (!existsSync(this.storagePath)) return [];
    let entries: string[];
    try {
      entries = readdirSync(this.storagePath);
    } catch (err) {
      logger.warn('Failed to enumerate storage path for listActiveStdioInstances', {
        error: String(err),
      });
      return [];
    }
    const result: Array<{
      pid: number;
      sessionId: string;
      argv: string[];
      cwd: string | null;
      startedAt: number;
      alive: boolean;
      companionMode: ResolvedCompanionMode | null;
    }> = [];
    for (const name of entries) {
      if (!name.startsWith('active-') || !name.endsWith('.pid')) continue;
      const sessionId = name.slice('active-'.length, -'.pid'.length);
      if (!SESSION_ID_RE.test(sessionId)) continue;
      const heartbeatPath = resolve(this.storagePath, name);
      let pid: number;
      let startedAt: number;
      try {
        pid = Number.parseInt(readFileSync(heartbeatPath, 'utf-8').trim(), 10);
        startedAt = statSync(heartbeatPath).mtimeMs;
      } catch {
        continue;
      }
      if (!Number.isFinite(pid) || pid <= 0) continue;

      let argv: string[] = [];
      let cwd: string | null = null;
      let companionMode: ResolvedCompanionMode | null = null;
      try {
        const metaPath = resolve(this.storagePath, `active-${sessionId}.meta.json`);
        const meta = JSON.parse(readFileSync(metaPath, 'utf-8')) as {
          argv?: unknown;
          cwd?: unknown;
          companionMode?: unknown;
        };
        if (Array.isArray(meta.argv) && meta.argv.every((a) => typeof a === 'string')) {
          argv = meta.argv as string[];
        }
        if (typeof meta.cwd === 'string') cwd = meta.cwd;
        if (meta.companionMode !== undefined) {
          const cm = meta.companionMode as unknown;
          if (
            cm !== null &&
            typeof cm === 'object' &&
            typeof (cm as Record<string, unknown>).value === 'boolean' &&
            typeof (cm as Record<string, unknown>).source === 'string'
          ) {
            companionMode = cm as ResolvedCompanionMode;
          }
        }
      } catch {
        // No sidecar (pre-upgrade heartbeat) or unreadable — leave argv/cwd/companionMode at their defaults.
      }

      result.push({ pid, sessionId, argv, cwd, startedAt, alive: isPidAlive(pid), companionMode });
    }
    return result;
  }

  /**
   * Garbage-collect stale per-PPID breadcrumb files at
   * `<storage>/breadcrumbs/<writer>/session-by-ppid/<pid>.txt`, and at
   * `<storage>/session-by-ppid/<pid>.txt` where older collectors wrote
   * them. A breadcrumb is stale when its PID names a process that no longer
   * exists (its engine's session ended). A cwd breadcrumb at
   * `session-by-cwd/<cwd>.txt` names no process, so it is stale when it and
   * every same-root ppid breadcrumb naming its session are older than
   * `STALE_CWD_BREADCRUMB_MS`. A collector that never refreshes an unchanged
   * cwd breadcrumb still touches the ppid one on each event. A writer's
   * `session-by-id/<session>.txt` goes by the same rule.
   *
   * @returns the number of breadcrumb files deleted
   */
  gcStaleBreadcrumbs(): number {
    const roots = [
      this.storagePath,
      ...breadcrumbWriters(this.storagePath).map((writer) =>
        breadcrumbRoot(this.storagePath, writer),
      ),
    ];
    const breadcrumbDirs = roots.map((root) => resolve(root, 'session-by-ppid'));

    let deleted = 0;
    for (const root of roots) {
      for (const kind of ['session-by-cwd', 'session-by-id'])
        deleted += this.gcIdleBreadcrumbs(resolve(root, kind), resolve(root, 'session-by-ppid'));
    }
    for (const breadcrumbDir of breadcrumbDirs) {
      let entries: string[];
      try {
        entries = readdirSync(breadcrumbDir);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'ENOENT') continue;
        logger.warn('Failed to enumerate breadcrumb dir for gcStaleBreadcrumbs', {
          error: String(err),
        });
        continue;
      }
      for (const name of entries) {
        if (!name.endsWith('.txt')) continue;
        const pid = Number.parseInt(name.slice(0, -'.txt'.length), 10);
        if (!Number.isFinite(pid) || pid <= 0) continue;
        if (isPidAlive(pid)) continue;
        try {
          unlinkSync(resolve(breadcrumbDir, name));
          deleted++;
        } catch (err) {
          logger.debug('Failed to delete stale breadcrumb', { pid, error: String(err) });
        }
      }
    }
    if (deleted > 0) {
      logger.info('Cleaned up stale breadcrumbs', { deleted });
    }
    return deleted;
  }

  private gcIdleBreadcrumbs(dir: string, ppidDir: string): number {
    const cutoff = Date.now() - STALE_CWD_BREADCRUMB_MS;
    let names: string[];
    try {
      names = readdirSync(dir).filter((name) => name.endsWith('.txt'));
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
        logger.warn('Failed to enumerate breadcrumb dir', { error: String(err) });
      }
      return 0;
    }
    const readFresh = (path: string): string | null => {
      try {
        return statSync(path).mtimeMs >= cutoff ? readFileSync(path, 'utf-8').trim() : null;
      } catch {
        return null;
      }
    };
    let liveSessions: Set<string> | undefined;
    const liveSessionIds = () => {
      if (liveSessions) return liveSessions;
      liveSessions = new Set();
      try {
        for (const name of readdirSync(ppidDir)) {
          const id = readFresh(resolve(ppidDir, name));
          if (id) liveSessions.add(id);
        }
      } catch {
        // no ppid dir means no fresh ppid breadcrumbs
      }
      return liveSessions;
    };
    let deleted = 0;
    for (const name of names) {
      const path = resolve(dir, name);
      try {
        if (statSync(path).mtimeMs >= cutoff) continue;
        if (liveSessionIds().has(readFileSync(path, 'utf-8').trim())) continue;
        unlinkSync(path);
        deleted++;
      } catch (err) {
        logger.debug('Failed to delete idle breadcrumb', { name, error: String(err) });
      }
    }
    return deleted;
  }

  /**
   * Migrate any pre-existing events left in the legacy shared `buffer.jsonl` into
   * per-session `buffer-<sessionId>.jsonl` files, then delete the legacy file.
   * Idempotent: returns 0 when the legacy file is absent or already empty.
   *
   * Concurrent-MCP-safe: the very first step is to atomically rename
   * `buffer.jsonl` to `buffer.jsonl.migrating-<pid>`. The rename is the
   * mutual-exclusion primitive — only one MCP wins; the loser sees ENOENT
   * (the file is no longer at the legacy path) and skips migration.
   *
   * Failure recovery: if any partition append fails partway through, the
   * `.migrating-<pid>` file is intentionally left in place. On the next boot
   * the legacy file is gone, so we no-op; the partitioned files written so
   * far hold the events that did make it across. The straggler events stuck
   * in `.migrating-<pid>` are recovered manually (forensics) or dropped — we
   * accept this trade because re-migrating from `.migrating-<pid>` would
   * re-append already-migrated partitions and produce duplicate events,
   * which is worse than a once-only loss bounded by the size of the legacy
   * file at upgrade time. The file is sealed, so recover it by hand with
   * the text before the seal (`\0preflight-drain-seal`), not by appending
   * it whole to a live buffer, where the seal would hide every later line.
   *
   * Returns the number of events migrated.
   */
  migrateLegacyBuffer(): number {
    const legacyPath = resolve(this.storagePath, 'buffer.jsonl');
    if (!existsSync(legacyPath)) return 0;

    // Step 1: atomic rename for mutual exclusion against concurrent MCPs.
    const migratingPath = resolve(this.storagePath, `buffer.jsonl.migrating-${process.pid}`);
    // Guard against a prior crashed migration for this PID. On POSIX, rename(2)
    // atomically replaces the destination (never EEXIST), so without this check
    // a recycled PID would silently overwrite the stranded .migrating file and
    // lose its events.
    if (existsSync(migratingPath)) {
      logger.info('Legacy buffer migration: prior crashed migration file found; skipping', {
        migratingPath,
      });
      return 0;
    }
    try {
      renameSync(legacyPath, migratingPath);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === 'ENOENT') {
        // Another instance won the race.
        logger.info('Legacy buffer migration: another instance is migrating; skipping');
        return 0;
      }
      logger.warn('Failed to rename legacy buffer for migration', { error: String(err) });
      return 0;
    }

    let raw: string;
    try {
      raw = readSealed(migratingPath);
    } catch (err) {
      logger.warn('Failed to read legacy buffer.jsonl during migration', { error: String(err) });
      // Leave the .migrating file in place for forensic recovery; we already
      // own it via the rename so no concurrent process will retry.
      return 0;
    }

    if (!raw.trim()) {
      try {
        unlinkSync(migratingPath);
      } catch {
        // ignore
      }
      return 0;
    }

    const partitioned = new Map<string, string[]>();
    let count = 0;
    for (const line of raw.split('\n')) {
      if (!line.trim()) continue;
      let parsed: unknown;
      try {
        parsed = JSON.parse(line);
      } catch {
        continue;
      }
      if (parsed === null || typeof parsed !== 'object') continue;
      const sid = (parsed as Record<string, unknown>).sessionId;
      const key = typeof sid === 'string' && SESSION_ID_RE.test(sid) ? sid : 'unknown';
      const bucket = partitioned.get(key) ?? [];
      bucket.push(line);
      partitioned.set(key, bucket);
      count++;
    }

    for (const [sid, lines] of partitioned) {
      const target = resolve(this.storagePath, `buffer-${sid}.jsonl`);
      try {
        // One append per line: a redo after a short write can repeat only one torn line.
        for (const l of lines) appendToHookBuffer(target, l + '\n');
      } catch (err) {
        // Mid-partition failure: the .migrating file stays on disk so the
        // operator can recover forensically. We don't retry on next boot to
        // avoid duplicate events in already-migrated partitions.
        logger.warn(
          'Failed to migrate legacy buffer entries; leaving .migrating file for recovery',
          { sessionId: sid, migratingPath, error: String(err) },
        );
        return count;
      }
    }

    try {
      unlinkSync(migratingPath);
    } catch (err) {
      logger.warn('Migrated legacy buffer but failed to remove .migrating file', {
        migratingPath,
        error: String(err),
      });
    }
    logger.info('Legacy buffer.jsonl migrated to per-session files', {
      events: count,
      sessions: partitioned.size,
    });
    return count;
  }

  private bufferDrains(entries: readonly string[]): Map<string, BufferDrain> {
    const drains = new Map<string, BufferDrain>();
    const drainOf = (name: string): BufferDrain => {
      let drain = drains.get(name);
      if (!drain) drains.set(name, (drain = { present: false, claims: [] }));
      return drain;
    };
    const legacies = new Set<string>();
    for (const entry of entries) {
      if (isBufferName(entry)) {
        drainOf(entry).present = true;
        continue;
      }
      const legacyOf = legacyDrainBuffer(entry);
      const legacy = legacyOf && sightLegacy(resolve(this.storagePath, entry), legacyOf);
      if (legacy) {
        legacies.add(legacy.path);
        drainOf(legacy.buffer).claims.push(legacy);
      }
    }
    forgetLegacySightingsExcept(resolve(this.storagePath), legacies);
    for (const claim of listClaims(this.storagePath)) {
      if (isBufferName(claim.buffer)) drainOf(claim.buffer).claims.push(claim);
    }
    return drains;
  }

  private drainPath(
    bufferPath: string,
    drain: BufferDrain,
    ownerLive: () => boolean = () => false,
  ): HookEvent[] {
    const drainsDir = resolve(dirname(bufferPath), DRAINS_DIR);
    const owned: {
      readonly path: string;
      readonly firstClaimedAt: number;
      readonly origin: string;
      readonly stuck: boolean;
    }[] = [];
    let mayAdopt: boolean | undefined;
    for (const claim of drain.claims) {
      if (claim.owner === process.pid) owned.push({ ...claim, origin: claim.path, stuck: false });
      else if (isAdoptable(claim, isPidAlive) && (mayAdopt ??= !ownerLive())) {
        const claimed = this.claimDrain(claim.path, drainsDir, claim.buffer, claim.firstClaimedAt);
        if (claimed === 'gone') continue;
        const stuck = claimed === 'stuck';
        owned.push({
          path: stuck ? claim.path : claimed.path,
          firstClaimedAt: claim.firstClaimedAt,
          origin: claim.path,
          stuck,
        });
      }
    }
    owned.sort((a, b) => a.firstClaimedAt - b.firstClaimedAt || (a.origin < b.origin ? -1 : 1));

    const hold = this.holds.get(bufferPath) ?? new DrainHold();
    const events: HookEvent[] = [];
    const take = ({ path, stuck }: { readonly path: string; readonly stuck: boolean }): boolean => {
      const taken = stuck
        ? hold.holdBehind(path, this.giveUpOrder)
        : hold.take(path, this.giveUpOrder);
      if (taken === 'stop') return false;
      if (taken !== 'skip') for (const event of parseHookEvents(taken.text)) events.push(event);
      return true;
    };
    const finished = owned.every(take);
    // The buffer is claimed only once every older claim is taken or given up, and ownerLive is
    // asked again on purpose: an engine can adopt the session while the claims above are taken.
    const olderEventsPending = drain.claims.some((claim) => holdsBuffer(claim, isPidAlive));
    if (finished && drain.present && !olderEventsPending && !ownerLive()) {
      const claimed = this.claimDrain(bufferPath, drainsDir, basename(bufferPath));
      if (typeof claimed === 'object') take({ path: claimed.path, stuck: false });
    }
    hold.endPoll();
    if (hold.idle) this.holds.delete(bufferPath);
    else this.holds.set(bufferPath, hold);
    return events;
  }

  private claimDrain(
    from: string,
    drainsDir: string,
    buffer: string,
    firstClaimedAt?: number,
  ): { readonly path: string } | 'gone' | 'stuck' {
    const to = resolve(drainsDir, formatClaimName(buffer, process.pid, Date.now(), firstClaimedAt));
    try {
      try {
        renameSync(from, to);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
        mkdirSync(drainsDir, { recursive: true, mode: 0o700 });
        renameSync(from, to);
      }
      clearFailure(from);
      return { path: to };
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        clearFailure(from);
        return 'gone';
      }
      noteFailure(from, 'Failed to claim a buffer for draining — retrying each poll', err);
      return 'stuck';
    }
  }

  /** The buffer path this store is currently scoped to (test helper). */
  getBufferPath(): string {
    return this.bufferPath;
  }

  /** The sessionId this store was scoped to, if any (test helper). */
  getSessionId(): string | null {
    return this.sessionId;
  }

  appendAuditLog(entry: AuditEntry): void {
    const date = new Date(entry.timestamp);
    const dateStr = date.toISOString().slice(0, 10); // YYYY-MM-DD
    const filename = `${dateStr}.jsonl`;
    const filepath = resolve(this.storagePath, 'audit', filename);

    try {
      appendFileSync(filepath, JSON.stringify(entry) + '\n', { mode: 0o600 });
    } catch (err) {
      logger.warn('Failed to append audit log', { error: String(err) });
    }
  }

  /**
   * Read persisted audit-log JSONL files under `audit/` (one per calendar
   * day, written by `appendAuditLog()` — including by *other* processes'
   * `AuditTrailManager` instances, since every `--stdio`/`--local` process
   * persists to the same shared `audit/` directory) WITHOUT deleting or
   * moving anything — read-only, unlike `drainAllBuffers()`, because the
   * audit log is meant to be a durable record, not a work queue. Used by
   * `AuditTrailManager.getAuditLog()` to merge in every process's
   * persisted history instead of returning only the calling process's own
   * capped in-memory `entries` array.
   *
   * Mirrors `peekAllBuffers()`'s torn-tail-tolerant parse pattern above: the
   * last non-empty line of a file may legitimately be torn by a concurrent
   * appender and is dropped silently, but a parse failure on any earlier
   * line is real corruption and is logged.
   *
   * @param limit Optional cap on how many rows to return. Filenames are
   *   `YYYY-MM-DD.jsonl`, which sort lexicographically in calendar order, so
   *   files are read newest-day-first and reading stops as soon as `limit`
   *   rows have been collected — older files are never opened. A whole file
   *   is always read to completion once opened (rows aren't truncated
   *   mid-file), so the result may overshoot `limit` slightly; callers that
   *   need an exact count should slice the result themselves. Without a
   *   `limit`, every file is read (unbounded, same as `peekAllBuffers()`) —
   *   audit files are never pruned, so a very long-lived
   *   `~/.newrelic-preflight/audit/` directory means more files read on
   *   every call in that mode.
   */
  peekAllAuditLogs(limit?: number): AuditEntry[] {
    const all: AuditEntry[] = [];
    const auditDir = resolve(this.storagePath, 'audit');
    let entries: string[];
    try {
      if (!existsSync(auditDir)) return [];
      entries = readdirSync(auditDir);
    } catch (err) {
      logger.warn('Failed to enumerate audit dir for peekAllAuditLogs', { error: String(err) });
      return [];
    }
    // Newest day-file first so a `limit` can stop opening older files once
    // enough rows are collected — `YYYY-MM-DD.jsonl` names sort
    // chronologically as plain strings, so lexicographic descending order
    // is newest-first.
    const jsonlFiles = entries
      .filter((name) => name.endsWith('.jsonl'))
      .sort()
      .reverse();
    for (const name of jsonlFiles) {
      const path = resolve(auditDir, name);
      let raw: string;
      try {
        raw = readFileSync(path, 'utf-8');
      } catch {
        continue;
      }
      if (!raw.trim()) continue;
      const lines = raw.split('\n');
      let lastNonEmptyIdx = -1;
      for (let i = lines.length - 1; i >= 0; i--) {
        if (lines[i]!.trim()) {
          lastNonEmptyIdx = i;
          break;
        }
      }
      for (let i = 0; i < lines.length; i++) {
        const line = lines[i]!;
        if (!line.trim()) continue;
        try {
          all.push(JSON.parse(line) as AuditEntry);
        } catch {
          if (i === lastNonEmptyIdx) {
            // Torn-tail race against a concurrent appender — expected.
            continue;
          }
          logger.warn('peekAllAuditLogs: dropping malformed mid-file line', {
            file: name,
            lineIndex: i,
            preview: line.slice(0, 100),
            entriesSoFar: all.length,
          });
        }
      }
      if (limit !== undefined && all.length >= limit) break;
    }
    return all;
  }
}
