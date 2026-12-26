/**
 * Resolve the session_id of the engine (Claude Code, Kiro, Codex, ...) that
 * launched the running MCP process, from what that engine's own hooks left.
 * An engine reads only the writers its adapter lists in
 * `capabilities.sessionBreadcrumbWriters`, so it never adopts another
 * engine's session.
 *
 * Four sources, in order:
 *   1. `CLAUDE_JOB_DIR` env var → read `<dir>/state.json`, regex-extract the
 *      session UUID from the `linkScanPath` field's filename. Instant; used
 *      by background-job MCPs.
 *   2. PPID breadcrumb at `<storage>/breadcrumbs/<writer>/session-by-ppid/<process.ppid>.txt` —
 *      written by the hook collector on every tool call. Precise as long as
 *      the OS hasn't recycled the PPID to an unrelated process since the
 *      breadcrumb was written — resolveFromBreadcrumb() guards against that
 *      by rejecting a breadcrumb older than the resolving process's own
 *      start time (see its doc comment).
 *   3. ancestor PPID breadcrumbs — the same files as #2, but looked up at each
 *      of this process's ancestor PIDs rather than only its immediate parent.
 *      Covers launchers that interpose a process between the IDE and the MCP
 *      server (`npx`, which execs an `npm exec` wrapper), where our own
 *      `process.ppid` is that wrapper and the breadcrumb sits a level above it.
 *      See process-ancestry.ts. Only consulted when #2 misses.
 *   4. cwd breadcrumb at `<storage>/breadcrumbs/<writer>/session-by-cwd/<sanitized-cwd>.txt` —
 *      also written by the hook collector on every tool call, keyed by the
 *      project directory instead of a PID. Fallback for platforms where the
 *      PPID bridge never reaches the MCP's own `process.ppid` (e.g. native
 *      Windows, where Claude Code interposes Git Bash between itself and the
 *      hook collector but launches the MCP server directly). Consulted last,
 *      only when #2 and #3 both miss.
 *   Sources #2–#4 each read the engine's own writers first, then the
 *   unattributed writer, then the legacy layout older collectors wrote
 *   straight under `<storage>` (see sessionBreadcrumbs()).
 *   Sources #2–#4 are polled together at exponential backoff: 100ms, 200ms,
 *   500ms, 1s, 2s, then steady at 2s. No hard timeout; logs a single WARN at
 *   60s if still unresolved.
 *
 * The MCP must never fabricate its own session_id. If none of these resolve,
 * tool handlers should report "session_id not yet resolved" rather than make
 * one up.
 */

import {
  existsSync,
  readFileSync,
  readdirSync,
  statSync,
  openSync,
  readSync,
  closeSync,
  constants as fsConstants,
} from 'node:fs';
import { resolve, basename } from 'node:path';
import { homedir } from 'node:os';
import { createLogger } from '../core/index.js';
import { claudeProjectsDir } from '../lib/claude-config-dir.js';
import {
  getAncestorPids,
  isNpmExecWrapper,
  readParentAndCommand,
  type AncestorPidsOptions,
} from './process-ancestry.js';
import { breadcrumbRoot } from './session-breadcrumbs.js';

import { redactSensitive } from '../config.js';
import { CLAUDE_CODE_PLATFORM_NAME } from '../platforms/claude-code-adapter.js';
import { UNATTRIBUTED_BREADCRUMB_WRITER } from '../platforms/types.js';
import {
  breadcrumbWriters,
  isPidAlive,
  liveOwningEnginePid,
  sessionHeldByPid,
} from '../storage/local-store.js';

const logger = createLogger('session-resolver');

const SESSION_ID_RE = /^[a-zA-Z0-9_-]{1,128}$/;
const DEFAULT_STORAGE_DIR = resolve(homedir(), '.newrelic-preflight');
const POLL_SCHEDULE_MS = [100, 200, 500, 1000, 2000];
const STEADY_POLL_MS = 2000;
const WARN_AFTER_MS = 60_000;
const TAGGED_CWD_SESSION_MAX_IDLE_MS = 12 * 60 * 60 * 1000;

/**
 * How far above our own ppid to look for a breadcrumb. Deliberately shallower
 * than the collector's write-side walk (5): the `npx` case this exists for
 * needs one level, a wrapper shell behind it two, while deeper ancestors are
 * progressively more shared between concurrent sessions on the same machine.
 */
const READ_ANCESTOR_MAX_DEPTH = 4;

/** Which of the sources produced a resolveSessionId() result. */
export type SessionIdSource = 'jobdir' | 'ppid' | 'ppid-ancestor' | 'cwd';

export interface SessionResolverOptions {
  readonly writers: readonly string[];
  /** Override the storage path used to find the breadcrumb directory. */
  readonly storagePath?: string;
  /** Override `process.ppid` (test seam). */
  readonly ppid?: number;
  /** Override `process.cwd()` (test seam). */
  readonly cwd?: string;
  /** Override `process.env.CLAUDE_JOB_DIR` (test seam). */
  readonly claudeJobDir?: string | null;
  /**
   * Override the ancestor-PID chain that would otherwise be derived from
   * `ppid` via getAncestorPids() (test seam). Supplying it also skips that
   * derivation, which on non-Linux costs a `ps` subprocess.
   */
  readonly ancestorPids?: readonly number[];
  /** When true, skip the WARN log (test seam). */
  readonly suppressWarn?: boolean;
  /**
   * Invoked once, synchronously, right before resolveSessionId's promise
   * settles, reporting which source produced the winning value. Purely
   * additive — omitting it changes no behavior. Lets callers detect a
   * cwd-sourced (lower-confidence) resolution without changing the
   * `Promise<string>` contract existing callers rely on. An ancestor hit
   * also reports its depth (see AncestorBreadcrumbHit).
   */
  readonly onResolutionSource?: (info: {
    source: SessionIdSource;
    sessionId: string;
    depth?: number;
  }) => void;
  /** Called once when a hook with no engine stamp is what left this session unresolved. */
  readonly onUnstampedHook?: () => void;
}

/**
 * Whether a missed resolution can be blamed on an unstamped hook. Only an
 * engine that reads its own writers and never the `unattributed` pool loses
 * its session to a missing stamp. Claude Code's collector knows its hooks
 * from Claude Code's env, so they need no stamp.
 */
function needsHookStamp(writers: readonly string[]): boolean {
  return (
    writers.length > 0 &&
    !writers.includes(UNATTRIBUTED_BREADCRUMB_WRITER) &&
    !writers.includes(CLAUDE_CODE_PLATFORM_NAME)
  );
}

/**
 * The fields Preflight reads out of `CLAUDE_JOB_DIR/state.json` (Claude Code
 * writes this for background jobs). Every field is optional and `unknown` — a
 * given build of Claude Code may omit any of them, and the readers below
 * validate each before use. `name`/`nameSource`/`intent` are consumed by
 * `readJobState`; `resolveFromJobDir` reads only `linkScanPath`.
 */
interface ClaudeJobDirState {
  readonly linkScanPath?: unknown;
  readonly sessionId?: unknown;
  readonly name?: unknown;
  readonly nameSource?: unknown;
  readonly intent?: unknown;
}

/**
 * Read and JSON-parse `<claudeJobDir>/state.json`, returning the parsed object
 * or null on any failure (missing dir, unreadable, invalid JSON, non-object).
 * Shared by `resolveFromJobDir` and `readJobState` so both derive from one
 * read; neither's public contract changes.
 */
function readAndParseJobState(claudeJobDir: string | null | undefined): ClaudeJobDirState | null {
  if (!claudeJobDir || typeof claudeJobDir !== 'string') return null;
  const statePath = resolve(claudeJobDir, 'state.json');
  if (!existsSync(statePath)) return null;
  let raw: string;
  try {
    raw = readFileSync(statePath, 'utf-8');
  } catch (err) {
    logger.debug('CLAUDE_JOB_DIR/state.json unreadable', { error: String(err) });
    return null;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    logger.debug('CLAUDE_JOB_DIR/state.json invalid JSON', { error: String(err) });
    return null;
  }
  if (parsed === null || typeof parsed !== 'object') return null;
  return parsed as ClaudeJobDirState;
}

/**
 * Extract the session UUID from a `linkScanPath` value: the basename minus its
 * extension, validated against `SESSION_ID_RE` so a path-traversing value is
 * never accepted. Returns null when absent or invalid.
 */
function sessionIdFromLinkScanPath(linkScanPath: unknown): string | null {
  if (typeof linkScanPath !== 'string' || linkScanPath.length === 0) return null;
  const file = basename(linkScanPath);
  const dot = file.lastIndexOf('.');
  const sid = dot > 0 ? file.slice(0, dot) : file;
  return SESSION_ID_RE.test(sid) ? sid : null;
}

/**
 * Try to resolve the session_id synchronously from `CLAUDE_JOB_DIR/state.json`.
 * Returns the validated session_id or null.
 */
export function resolveFromJobDir(claudeJobDir: string | null | undefined): string | null {
  const parsed = readAndParseJobState(claudeJobDir);
  if (!parsed) return null;
  return sessionIdFromLinkScanPath(parsed.linkScanPath);
}

function ppidCrumb(pid: number | undefined): string {
  return `session-by-ppid/${pid}.txt`;
}

/**
 * Try to resolve the session_id synchronously from the PPID breadcrumb file.
 * Returns the validated session_id or null.
 *
 * Rejects a breadcrumb whose mtime predates `processStartMs` (defaults to
 * this process's own wall-clock start time). Without this, a breadcrumb keyed
 * on a PID the OS has since recycled — the PPID this process shares with an
 * unrelated PRIOR process — silently resolves to that prior process's
 * session_id, weeks after it ended. gcStaleBreadcrumbs() can't catch this: it
 * only checks whether the PID is alive, and a recycled PID always is.
 */
export function resolveFromBreadcrumb(
  storagePath: string,
  ppid: number | undefined,
  processStartMs: number = Date.now() - process.uptime() * 1000,
): string | null {
  if (typeof ppid !== 'number' || ppid <= 0) return null;
  const breadcrumbPath = resolve(storagePath, ppidCrumb(ppid));
  if (!existsSync(breadcrumbPath)) return null;

  let mtimeMs: number;
  try {
    mtimeMs = statSync(breadcrumbPath).mtimeMs;
  } catch (err) {
    logger.debug('Breadcrumb file unstatable', { error: String(err) });
    return null;
  }
  if (mtimeMs < processStartMs) {
    logger.debug('Rejecting stale ppid breadcrumb (predates process start)', {
      ppid,
      mtimeMs,
      processStartMs,
    });
    return null;
  }

  let raw: string;
  try {
    raw = readFileSync(breadcrumbPath, 'utf-8');
  } catch (err) {
    logger.debug('Breadcrumb file unreadable', { error: String(err) });
    return null;
  }
  const sid = raw.trim();
  if (!SESSION_ID_RE.test(sid)) return null;
  return sid;
}

/** What resolveFromAncestorBreadcrumb() found, and where. */
export interface AncestorBreadcrumbHit {
  readonly sessionId: string;
  /** The ancestor PID whose breadcrumb matched. */
  readonly pid: number;
  /** Levels above our own ppid — 1 is our ppid's parent. */
  readonly depth: number;
}

/**
 * Try each ANCESTOR pid's breadcrumb, for the case where a launcher interposed
 * a process between the IDE and this one so our own `process.ppid` isn't the
 * PID the collector keyed its breadcrumb on (`npx` → `npm exec` → server; see
 * process-ancestry.ts). Index 0 of `ancestorPids` is our own ppid and is
 * skipped — resolveFromBreadcrumb() already covered it.
 *
 * First match wins: the closest ancestor is the most specific, and therefore
 * the least likely to be a PID shared with a concurrent session.
 *
 * Each level goes through resolveFromBreadcrumb(), so the PID-recycling mtime
 * gate applies per level — which matters more here than for a single lookup,
 * since a walk tests several PIDs and any of them could have been recycled.
 */
export function resolveFromAncestorBreadcrumb(
  storagePath: string,
  ancestorPids: readonly number[],
  processStartMs?: number,
  accept: (hit: AncestorBreadcrumbHit) => boolean = () => true,
): AncestorBreadcrumbHit | null {
  for (let depth = 1; depth < ancestorPids.length; depth++) {
    const pid = ancestorPids[depth]!;
    const sessionId =
      processStartMs === undefined
        ? resolveFromBreadcrumb(storagePath, pid)
        : resolveFromBreadcrumb(storagePath, pid, processStartMs);
    const hit = sessionId ? { sessionId, pid, depth } : null;
    if (hit && accept(hit)) return hit;
  }
  return null;
}

/**
 * Sanitize a cwd into the single filename segment used both by the collector's
 * `writeCwdBreadcrumb()` (session-by-cwd breadcrumb) and by Claude Code's own
 * transcript-directory naming under `~/.claude/projects/`: backslash, forward
 * slash, and colon each become `-`. Must stay identical to
 * `collector-script.ts` so both sides derive the same filename independently.
 * Colons are stripped so a Windows drive letter (e.g. `C:`) never survives into
 * a filename where `path.resolve()` on win32 would reinterpret it as a
 * drive-relative component and read/write outside the intended directory.
 */
export function sanitizeCwdForFilename(cwd: string): string {
  return cwd.replace(/[\\/:]/g, '-');
}

function cwdCrumb(cwd: string): string {
  return `session-by-cwd/${sanitizeCwdForFilename(cwd)}.txt`;
}

/**
 * Try to resolve the session_id synchronously from the cwd breadcrumb file.
 * Fallback for platforms where the PPID breadcrumb never matches (see the
 * module doc comment above). Returns the validated session_id or null.
 */
export function resolveFromCwd(storagePath: string, cwd: string | undefined): string | null {
  if (typeof cwd !== 'string' || cwd.length === 0) return null;
  const breadcrumbPath = resolve(storagePath, cwdCrumb(cwd));
  if (!existsSync(breadcrumbPath)) return null;
  let raw: string;
  try {
    raw = readFileSync(breadcrumbPath, 'utf-8');
  } catch (err) {
    logger.debug('cwd breadcrumb file unreadable', { error: String(err) });
    return null;
  }
  const sid = raw.trim();
  if (!SESSION_ID_RE.test(sid)) return null;
  return sid;
}

export interface SessionBreadcrumbs {
  readonly jobDir: (claudeJobDir: string | null | undefined) => string | null;
  readonly ppid: (ppid: number | undefined) => string | null;
  readonly ancestors: (ancestorPids: readonly number[]) => AncestorBreadcrumbHit | null;
  readonly cwd: (cwd: string | undefined) => string | null;
}

function mtimeMs(path: string): number {
  try {
    return statSync(path).mtimeMs;
  } catch {
    return -Infinity;
  }
}

function readSessionId(path: string): string | null {
  try {
    return readFileSync(path, 'utf-8').trim();
  } catch {
    return null;
  }
}

function listFiles(dir: string): string[] {
  try {
    return readdirSync(dir).map((name) => resolve(dir, name));
  } catch {
    return [];
  }
}

/**
 * Each source reads three tiers in order: the engine's own writers (the
 * closest ancestor wins across them), the unattributed writer, then the legacy
 * layout under `storagePath`. A legacy breadcrumb names no engine, so it counts
 * only when no writer ever filed its session and the session has been active
 * since this process started. A tagged cwd breadcrumb lives until 7 idle days,
 * so it counts only while its session was active in the last 12 hours, which keeps
 * a session that ended yesterday from shadowing a live one in a later tier.
 * A session is active since a time when its breadcrumb, or a ppid breadcrumb
 * in the same root naming it, was touched since then. Older collectors leave
 * an unchanged cwd breadcrumb alone but touch the ppid breadcrumb on every
 * event.
 */
export function sessionBreadcrumbs(
  storagePath: string,
  writers: readonly string[],
  processStartMs: number = Date.now() - process.uptime() * 1000,
): SessionBreadcrumbs {
  const tiers = [
    writers.filter((w) => w !== UNATTRIBUTED_BREADCRUMB_WRITER),
    writers.filter((w) => w === UNATTRIBUTED_BREADCRUMB_WRITER),
  ]
    .filter((tier) => tier.length > 0)
    .map((tier) => tier.map((w) => breadcrumbRoot(storagePath, w)));
  // Older collectors never touch an unchanged cwd breadcrumb but touch the ppid breadcrumb on every
  // event, so a ppid breadcrumb in the same root naming the same session also proves it is live.
  const activeSince = (dir: string, crumb: string, sessionId: string, sinceMs: number) =>
    mtimeMs(resolve(dir, crumb)) >= sinceMs ||
    listFiles(resolve(dir, 'session-by-ppid')).some(
      (path) => mtimeMs(path) >= sinceMs && readSessionId(path) === sessionId,
    );
  const everTaggedIds = new Set<string>();
  const scanTaggedIds = () => {
    for (const writer of breadcrumbWriters(storagePath)) {
      for (const kind of ['session-by-ppid', 'session-by-cwd', 'session-by-id']) {
        for (const path of listFiles(resolve(breadcrumbRoot(storagePath, writer), kind))) {
          const id = readSessionId(path);
          if (id) everTaggedIds.add(id);
        }
      }
    }
  };
  const rootHitCounts = (crumb: string, sessionId: string) => {
    if (everTaggedIds.has(sessionId) || !activeSince(storagePath, crumb, sessionId, processStartMs))
      return false;
    scanTaggedIds();
    return !everTaggedIds.has(sessionId);
  };
  const pick = <T>(
    read: (root: string, accept: (hit: T) => boolean) => T | null,
    crumbOf: (hit: T) => string,
    sessionIdOf: (hit: T) => string,
    depthOf: (hit: T) => number = () => 0,
  ): T | null => {
    if (writers.length === 0) return null;
    for (const tier of tiers) {
      let best: { hit: T; depth: number } | null = null;
      for (const root of tier) {
        const hit = read(root, () => true);
        if (hit && (!best || depthOf(hit) < best.depth)) best = { hit, depth: depthOf(hit) };
      }
      if (best) return best.hit;
    }
    return read(storagePath, (hit) => rootHitCounts(crumbOf(hit), sessionIdOf(hit)));
  };
  const self = (sessionId: string) => sessionId;
  const cwdSessionLive = (dir: string, cwd: string | undefined, sessionId: string) =>
    dir === storagePath ||
    activeSince(dir, cwdCrumb(cwd ?? ''), sessionId, Date.now() - TAGGED_CWD_SESSION_MAX_IDLE_MS);
  const kept = (id: string | null, accept: (id: string) => boolean) =>
    id !== null && accept(id) ? id : null;
  return {
    jobDir: (claudeJobDir) =>
      writers.includes(CLAUDE_CODE_PLATFORM_NAME) ? resolveFromJobDir(claudeJobDir) : null,
    ppid: (ppid) =>
      pick(
        (dir, accept) => kept(resolveFromBreadcrumb(dir, ppid, processStartMs), accept),
        () => ppidCrumb(ppid),
        self,
      ),
    ancestors: (ancestorPids) =>
      pick(
        (dir, accept) => resolveFromAncestorBreadcrumb(dir, ancestorPids, processStartMs, accept),
        (hit) => ppidCrumb(hit.pid),
        (hit) => hit.sessionId,
        (hit) => hit.depth,
      ),
    cwd: (cwd) =>
      pick(
        (dir, accept) =>
          kept(resolveFromCwd(dir, cwd), (id) => cwdSessionLive(dir, cwd, id) && accept(id)),
        () => cwdCrumb(cwd ?? ''),
        self,
      ),
  };
}

/**
 * Returns the next poll delay for attempt index `i` (0-based).
 * Schedule: 100ms, 200ms, 500ms, 1s, 2s, then steady 2s.
 */
export function nextDelayMs(attempt: number): number {
  if (attempt < POLL_SCHEDULE_MS.length) return POLL_SCHEDULE_MS[attempt]!;
  return STEADY_POLL_MS;
}

/**
 * Resolve the session_id of the engine whose breadcrumb writers are
 * `options.writers`, polling forever if needed. Never adopts another
 * engine's breadcrumb. With no writers there is nothing to adopt, so it
 * never polls and settles only on abort.
 *
 * - First tries `CLAUDE_JOB_DIR` (synchronous, free; Claude Code only).
 * - Falls back to the PPID, ancestor PPID, then cwd breadcrumbs with
 *   exponential backoff polling.
 * - Resolves to a validated session_id string when found. Never resolves to
 *   null; the only way out is success, the optional `signal`, or the caller
 *   stopping the surrounding process.
 * - Logs a single WARN at 60s if still unresolved.
 *
 * Pass an `AbortSignal` to allow shutdown to break the loop.
 */
export async function resolveSessionId(
  options: SessionResolverOptions & { signal?: AbortSignal },
): Promise<string> {
  const claudeJobDir =
    options.claudeJobDir !== undefined
      ? options.claudeJobDir
      : (process.env.CLAUDE_JOB_DIR ?? null);
  const ppid = options.ppid ?? process.ppid;
  const cwd = options.cwd ?? process.cwd();
  const storagePath = options.storagePath ?? DEFAULT_STORAGE_DIR;
  const breadcrumbs = sessionBreadcrumbs(storagePath, options.writers);

  // Fast path: CLAUDE_JOB_DIR is set and contains a usable state.json. Used
  // by background-job MCPs where the parent doesn't fire hooks.
  const fromJobDir = breadcrumbs.jobDir(claudeJobDir);
  if (fromJobDir) {
    logger.info('Resolved session_id from CLAUDE_JOB_DIR', { sessionId: fromJobDir });
    options.onResolutionSource?.({ source: 'jobdir', sessionId: fromJobDir });
    return fromJobDir;
  }

  // Synchronous attempt before we wait — common case is the ppid breadcrumb
  // is already on disk because the user already typed at least one message.
  // The cwd breadcrumb is NOT checked synchronously here: unlike the ppid
  // breadcrumb (written per-process, no cross-session collision), a cwd
  // breadcrumb can already exist at t=0 as a stale leftover from an
  // unrelated prior session that ran in the same directory. Trusting it
  // immediately would let that stale value win a race against THIS
  // process's own ppid breadcrumb, which may simply not have been written
  // yet. Routing cwd through the poll loop below — where ppid is always
  // checked first, every tick — gives the precise signal a real chance
  // before falling back to the collision-prone one.
  const immediate = breadcrumbs.ppid(ppid);
  if (immediate) {
    logger.info('Resolved session_id from breadcrumb (immediate)', { sessionId: immediate });
    options.onResolutionSource?.({ source: 'ppid', sessionId: immediate });
    return immediate;
  }

  const startTime = Date.now();
  const processStartMs = startTime - process.uptime() * 1000;
  let warnedAt60s = false;
  let warnedUnstamped = false;
  let attempt = 0;
  // Computed at most once, lazily, and only after a direct-ppid miss — on
  // non-Linux that walk costs a subprocess, and the overwhelmingly common
  // direct-launch case never gets here. Process ancestry doesn't change over a
  // process's life, so one computation is enough. Kept as a closure variable
  // rather than module state: nothing to reset between tests.
  let ancestorPids: readonly number[] | undefined;

  return new Promise<string>((resolvePromise, rejectPromise) => {
    const onAbort = () => {
      rejectPromise(new Error('session resolution aborted'));
    };
    if (options.signal) {
      if (options.signal.aborted) {
        onAbort();
        return;
      }
      options.signal.addEventListener('abort', onAbort, { once: true });
      // Re-check after registering in case the signal fired in the gap
      // between the earlier aborted check and addEventListener.
      if (options.signal.aborted) {
        onAbort();
        return;
      }
    }

    const tick = () => {
      if (options.signal?.aborted) {
        options.signal.removeEventListener('abort', onAbort);
        return;
      }
      const sid = breadcrumbs.ppid(ppid);
      if (sid) {
        const elapsed = Date.now() - startTime;
        logger.info('Resolved session_id from breadcrumb', { sessionId: sid, elapsedMs: elapsed });
        options.onResolutionSource?.({ source: 'ppid', sessionId: sid });
        if (options.signal) options.signal.removeEventListener('abort', onAbort);
        resolvePromise(sid);
        return;
      }
      // Then our ancestors' breadcrumbs, before falling back to cwd: any
      // PID-keyed breadcrumb is more precise than the cwd one, which is shared
      // by every session that ever ran in that directory.
      ancestorPids ??=
        options.ancestorPids ?? getAncestorPids(ppid, { maxDepth: READ_ANCESTOR_MAX_DEPTH });
      const fromAncestor = breadcrumbs.ancestors(ancestorPids);
      if (fromAncestor) {
        const elapsed = Date.now() - startTime;
        logger.info('Resolved session_id from ancestor ppid breadcrumb', {
          sessionId: fromAncestor.sessionId,
          pid: fromAncestor.pid,
          depth: fromAncestor.depth,
          elapsedMs: elapsed,
        });
        options.onResolutionSource?.({
          source: 'ppid-ancestor',
          sessionId: fromAncestor.sessionId,
          depth: fromAncestor.depth,
        });
        if (options.signal) options.signal.removeEventListener('abort', onAbort);
        resolvePromise(fromAncestor.sessionId);
        return;
      }
      const sidFromCwd = breadcrumbs.cwd(cwd);
      if (sidFromCwd) {
        const elapsed = Date.now() - startTime;
        logger.info('Resolved session_id from cwd breadcrumb (ppid fallback)', {
          sessionId: sidFromCwd,
          elapsedMs: elapsed,
        });
        options.onResolutionSource?.({ source: 'cwd', sessionId: sidFromCwd });
        if (options.signal) options.signal.removeEventListener('abort', onAbort);
        resolvePromise(sidFromCwd);
        return;
      }
      // Diagnosis only: an unstamped hook of one of our own ancestors is never adopted.
      if (!warnedUnstamped && needsHookStamp(options.writers)) {
        const pool = breadcrumbRoot(storagePath, UNATTRIBUTED_BREADCRUMB_WRITER);
        if (
          resolveFromBreadcrumb(pool, ppid, processStartMs) ??
          resolveFromAncestorBreadcrumb(pool, ancestorPids, processStartMs)
        ) {
          warnedUnstamped = true;
          logger.warn(
            "This engine's hook command has no engine stamp (MCP_CLIENT), so its session breadcrumb is not read and session_id stays unresolved. Re-run the engine's hook setup in docs/ADAPTERS.md.",
          );
          options.onUnstampedHook?.();
        }
      }
      const elapsed = Date.now() - startTime;
      if (!warnedAt60s && elapsed >= WARN_AFTER_MS && !options.suppressWarn) {
        warnedAt60s = true;
        logger.warn(
          'session_id unresolved after 60s — breadcrumb missing; check that hook collector is installed and writing.',
        );
      }
      const delay = nextDelayMs(attempt++);
      const handle = setTimeout(tick, delay);
      // Don't keep the event loop alive on this timer alone — Ctrl+C / stdin
      // close should be able to terminate the MCP without explicitly
      // cancelling resolution.
      handle.unref?.();
    };

    if (options.writers.length === 0) {
      logger.info('Platform hooks write no session breadcrumb; session_id stays unresolved');
      return;
    }
    logger.info('Awaiting session_id resolution (breadcrumb poll)');
    const delay = nextDelayMs(attempt++);
    const handle = setTimeout(tick, delay);
    handle.unref?.();
  });
}

export type PpidBreadcrumbWatchOptions = Omit<SessionResolverOptions, 'ancestorPids'> & {
  signal?: AbortSignal;
  /**
   * Test seam for the parent-of-ppid level: the platform it is gated on, and
   * the `ps` call that reads our ppid's parent and command line.
   */
  readonly ancestry?: Pick<AncestorPidsOptions, 'platform' | 'execFileSync'>;
} & (
    | { readonly includeParentOfPpid?: false }
    | {
        readonly includeParentOfPpid: true;
        /** The id the caller adopted from the cwd or an ancestor breadcrumb. */
        readonly staleId: string;
        /**
         * Called once, synchronously, with a listener for the caller to invoke
         * each time it drains hook activity filed under `staleId`. The
         * listener never runs `ps`, and does nothing once the watch settles.
         */
        readonly subscribeToStaleIdActivity?: (onActivity: () => void) => void;
        /**
         * Called when the parent-level slot names `staleId`: the host's own
         * hooks confirm the guess, though the watch itself keeps waiting for a
         * ppid breadcrumb that an `npm exec` wrapper's engine never gets.
         */
        readonly onParentLevelConfirmed?: () => void;
      }
  );

/**
 * Keep watching the PPID breadcrumb only (never cwd, never CLAUDE_JOB_DIR) —
 * used as a corrective safety net after an initial resolution came from the
 * cwd fallback or an ancestor breadcrumb. Same exponential-backoff schedule
 * as resolveSessionId (reuses nextDelayMs). Resolves on the first valid ppid
 * hit; never resolves null. The caller decides whether the resolved id
 * differs from what's already adopted and is worth acting on — this function
 * doesn't know or care. No 60s WARN log: a cwd-sourced session working fine while the ppid
 * breadcrumb stays silent is expected, not alarming.
 *
 * With `includeParentOfPpid`, each tick also checks the breadcrumb of our
 * ppid's own parent, but only when our ppid is npm's `npm exec` wrapper.
 * That covers an `npx`-launched engine: the wrapper never gets a breadcrumb,
 * so the direct watch alone can never correct a wrong cwd guess (#479: a
 * Copilot engine started in a directory where Claude Code is active adopts
 * the Claude session's id), and one level up is the host that ran `npx`,
 * where its hooks write theirs. The wrapper is recognized by its command
 * line, read with its parent in one `ps` call (readParentAndCommand()). An
 * engine its host launched directly never looks above its ppid: that level
 * is the host's own parent, which can carry another host's session when
 * that host's hooks run as its children (Copilot in the VS Code extension
 * host that also runs the Claude Code extension, say). Behind the wrapper:
 *
 * - A parent-level hit is only ever a correction. Once the slot names
 *   `staleId` the guess was right, and the parent level is not read again:
 *   a later change there is the host switching sessions (`/clear`,
 *   `/resume`), and adopting that as a correction would carry the old
 *   session's tool calls into the new one. So `staleId` coming back always
 *   means our ppid's own breadcrumb confirmed the guess.
 * - The slot is also read each time the caller reports draining activity
 *   under `staleId` (subscribeToStaleIdActivity). The host's hook writes the
 *   slot before it appends the event, so this catches a slot that named the
 *   guess only between two ticks, provided a tool call drained in that gap.
 *   Only paired tool calls are reported, so a prompt with a text-only reply
 *   followed by `/clear` inside one tick gap still goes unseen. A wrong
 *   guess drains the guessed session's events too, and those never latch:
 *   our host's slot does not name that session. Activity reported before
 *   any lookup has succeeded can't be checked against the slot. If a lookup
 *   fails, before or after that activity, the activity stops the parent
 *   level too. A failed lookup is retried only on ticks 2, 4, 8, 16, ...
 *   (about 0.3s, 1.8s, 9.8s and 26s into the watch), so a wrong guess goes
 *   uncorrected whenever the guessed session's activity arrives while the
 *   lookup is failing. The retries keep spreading out, so that window lasts
 *   as long as `ps` keeps failing, not only tens of seconds.
 * - A parent-level session that has a live owning engine is not ours while
 *   that engine holds it. If the engine is later seen alive holding another
 *   session's heartbeat, its first guess was wrong, and the session is
 *   adopted. If it exits, whether it crashed holding the session or shut
 *   down cleanly, the session was a neighbour's and stays skipped. A clean
 *   shutdown removes the heartbeat before the engine exits, so an owner
 *   alive with no heartbeat is waited on. The cost: an owner that corrects
 *   and then exits before a tick sees it holding its new session leaves
 *   ours skipped.
 * - Never on Linux. The collector writes a breadcrumb at each of its
 *   ancestors there (collector-script.ts's writePpidBreadcrumb()), so the
 *   host's parent is routinely a shared slot (an editor's main process, a
 *   shell) carrying a concurrent session's id, which may have no engine of
 *   its own or not have adopted its id yet. Elsewhere the collector writes
 *   only its own ppid. Nor on Windows, which has no `ps`.
 */
export async function watchPpidBreadcrumb(options: PpidBreadcrumbWatchOptions): Promise<string> {
  const ppid = options.ppid ?? process.ppid;
  const storagePath = options.storagePath ?? DEFAULT_STORAGE_DIR;
  const breadcrumbs = sessionBreadcrumbs(storagePath, options.writers);
  const platform = options.ancestry?.platform ?? process.platform;
  const staleId = options.includeParentOfPpid ? options.staleId : undefined;
  const watchesParentLevel =
    options.includeParentOfPpid === true && platform !== 'linux' && platform !== 'win32';

  let attempt = 0;
  let tickCount = 0;
  // Kept once our ppid's lookup succeeds: [ppid, parent] when ppid is an
  // `npm exec` wrapper, else [ppid], past which resolveFromAncestorBreadcrumb
  // never reads. The lookup runs on ticks 1, 2, 4, 8, ... until one succeeds,
  // so a failed one (a `ps` timeout under load) is retried soon enough to
  // recover from a blip, rarely enough that a `ps` that keeps timing out
  // (each attempt blocks for up to 2s) costs little.
  let parentLevelPids: readonly number[] | undefined;
  // Set once the parent slot names staleId, or staleId activity can't be
  // checked against it; see the doc comment.
  let parentLevelDone = false;
  let lookupFailed = false;
  // staleId activity reported before any lookup ran. A successful lookup
  // clears it: its tick reads the slot straight away.
  let uncheckedActivity = false;
  let settled = false;
  // Parent-level sessions last seen with a live owning engine, by its pid,
  // and those whose owner then exited, skipped for good.
  const parentLevelOwners = new Map<string, number>();
  const neighbourIds = new Set<string>();

  const stopReadingParentLevel = (reason: string): void => {
    parentLevelDone = true;
    logger.debug(`${reason}; no longer reading the ppid parent breadcrumb`, { ppid, staleId });
  };

  const confirmedByParentLevel = (): void => {
    if (options.includeParentOfPpid) options.onParentLevelConfirmed?.();
  };

  const readParentLevelPids = (): readonly number[] => {
    if (parentLevelPids) return parentLevelPids;
    if ((tickCount & (tickCount - 1)) !== 0) return [ppid]; // not a power of two
    const lookup = readParentAndCommand(ppid, options.ancestry);
    if (!lookup) {
      logger.debug('Could not read the ppid command line; retrying on a later tick', {
        ppid,
        tick: tickCount,
      });
      lookupFailed = true;
      if (uncheckedActivity)
        stopReadingParentLevel('Activity under the adopted guess went unchecked');
      return [ppid];
    }
    uncheckedActivity = false;
    if (lookup.parentPid !== null && isNpmExecWrapper(lookup.command)) {
      parentLevelPids = [ppid, lookup.parentPid];
    } else {
      parentLevelPids = [ppid];
      logger.debug('ppid is not an npm exec wrapper; not watching its parent breadcrumb', {
        ppid,
      });
    }
    return parentLevelPids;
  };

  // Reads the slot from the cached pids only: this runs on the caller's
  // drain path, where a `ps` call could block for up to 2s.
  const onStaleIdActivity = (): void => {
    if (settled || !watchesParentLevel || parentLevelDone) return;
    if (!parentLevelPids) {
      if (lookupFailed) stopReadingParentLevel('Activity under the adopted guess went unchecked');
      else uncheckedActivity = true;
      return;
    }
    if (breadcrumbs.ancestors(parentLevelPids)?.sessionId === staleId) {
      stopReadingParentLevel(
        'The ppid parent breadcrumb named the adopted guess as its activity drained',
      );
      confirmedByParentLevel();
    }
  };
  if (options.includeParentOfPpid) options.subscribeToStaleIdActivity?.(onStaleIdActivity);

  return new Promise<string>((resolvePromise, rejectPromise) => {
    const onAbort = () => {
      settled = true;
      rejectPromise(new Error('session resolution aborted'));
    };
    if (options.signal) {
      if (options.signal.aborted) {
        onAbort();
        return;
      }
      options.signal.addEventListener('abort', onAbort, { once: true });
      if (options.signal.aborted) {
        onAbort();
        return;
      }
    }

    const tick = () => {
      tickCount++;
      if (options.signal?.aborted) {
        options.signal.removeEventListener('abort', onAbort);
        return;
      }
      const sid = breadcrumbs.ppid(ppid);
      if (sid) {
        logger.debug('Resolved corrected session_id from ppid breadcrumb', { sessionId: sid });
        if (options.signal) options.signal.removeEventListener('abort', onAbort);
        settled = true;
        resolvePromise(sid);
        return;
      }
      if (watchesParentLevel && !parentLevelDone) {
        // resolveFromAncestorBreadcrumb skips index 0, our ppid.
        const fromParent = breadcrumbs.ancestors(readParentLevelPids());
        if (fromParent && fromParent.sessionId === staleId) {
          parentLevelDone = true;
          confirmedByParentLevel();
          logger.debug(
            'The ppid parent breadcrumb matches the adopted guess; no longer reading it',
            {
              sessionId: fromParent.sessionId,
              pid: fromParent.pid,
            },
          );
        } else if (fromParent && !neighbourIds.has(fromParent.sessionId)) {
          const { sessionId, pid } = fromParent;
          const seenOwner = parentLevelOwners.get(sessionId);
          const owner = liveOwningEnginePid(storagePath, sessionId);
          if (owner !== null) {
            if (owner !== seenOwner) {
              logger.debug('Ignoring the ppid parent breadcrumb: its session has a live owner', {
                sessionId,
                pid,
                owner,
              });
            }
            parentLevelOwners.set(sessionId, owner);
          } else if (seenOwner !== undefined && !isPidAlive(seenOwner)) {
            neighbourIds.add(sessionId);
            logger.debug('Ignoring the ppid parent breadcrumb: its owner exited', {
              sessionId,
              pid,
            });
          } else if (seenOwner !== undefined && sessionHeldByPid(storagePath, seenOwner) === null) {
            // Shutting down, or between a correction's two heartbeats.
          } else {
            logger.debug('Resolved corrected session_id from the ppid parent breadcrumb', {
              sessionId,
              pid,
            });
            if (options.signal) options.signal.removeEventListener('abort', onAbort);
            settled = true;
            resolvePromise(sessionId);
            return;
          }
        }
      }
      const delay = nextDelayMs(attempt++);
      const handle = setTimeout(tick, delay);
      handle.unref?.();
    };

    const delay = nextDelayMs(attempt++);
    const handle = setTimeout(tick, delay);
    handle.unref?.();
  });
}

/**
 * Whether `<storagePath>/buffer-<sessionId>.jsonl` exists and is non-empty —
 * i.e. the hook collector has actually appended at least one event for this
 * session. Mirrors `LocalStore`'s buffer-naming convention
 * (`buffer-<sessionId>.jsonl`) without constructing a `LocalStore`; the file
 * is only ever created by `LocalStore.appendEvent()`'s `appendFileSync`, so
 * existence already implies non-empty content in practice — the size check
 * is a cheap extra guard, not load-bearing.
 */
function hasActiveBuffer(storagePath: string, sessionId: string): boolean {
  try {
    return statSync(resolve(storagePath, `buffer-${sessionId}.jsonl`)).size > 0;
  } catch {
    return false;
  }
}

/**
 * Windows-only safety net for the race #686 reported: on native Windows the
 * MCP's own `process.ppid` is an interposed `cmd.exe`, so `watchPpidBreadcrumb()`
 * above is a permanent no-op there (see the module doc comment and
 * process-ancestry.ts's win32 branch, which deliberately doesn't walk
 * ancestors). If the initial resolution adopted a cwd-breadcrumb value that
 * turns out to be a short-lived, unrelated prior process (the collector wrote
 * the real session's id moments later, overwriting it), there was previously
 * no recovery path at all — the buffer for the wrongly-adopted id never
 * drains and every metric stays at zero for the whole session.
 *
 * Polls the cwd breadcrumb (same file `resolveFromCwd()` reads) on the same
 * exponential-backoff schedule as `watchPpidBreadcrumb`. Resolves only when
 * BOTH hold:
 *   - the breadcrumb's current value differs from `staleId`, and
 *   - that candidate's OWN buffer file is non-empty — i.e. hooks are
 *     actively reporting for it (`hasActiveBuffer`).
 * The second condition is the actual fix: it requires positive evidence the
 * candidate is a real, live session rather than blindly trusting whatever the
 * cwd file says next, which is exactly the collision-prone behavior the
 * initial cwd fallback already accepts as a tradeoff (see resolveFromCwd's
 * doc comment) — this only widens the SAME risk (an unrelated concurrent
 * session in the same cwd could in principle satisfy both conditions) rather
 * than introducing a new one, and only on the one platform where there is no
 * more precise signal available at all.
 *
 * Runs until aborted; never resolves to `staleId` itself.
 */
export async function watchCwdBreadcrumbForCorrection(options: {
  readonly staleId: string;
  readonly writers: readonly string[];
  readonly storagePath?: string;
  readonly cwd?: string;
  readonly signal?: AbortSignal;
}): Promise<string> {
  const { staleId } = options;
  const cwd = options.cwd ?? process.cwd();
  const storagePath = options.storagePath ?? DEFAULT_STORAGE_DIR;
  const breadcrumbs = sessionBreadcrumbs(storagePath, options.writers);

  let attempt = 0;

  return new Promise<string>((resolvePromise, rejectPromise) => {
    const onAbort = () => {
      rejectPromise(new Error('cwd correction watch aborted'));
    };
    if (options.signal) {
      if (options.signal.aborted) {
        onAbort();
        return;
      }
      options.signal.addEventListener('abort', onAbort, { once: true });
      if (options.signal.aborted) {
        onAbort();
        return;
      }
    }

    const tick = () => {
      if (options.signal?.aborted) {
        options.signal.removeEventListener('abort', onAbort);
        return;
      }
      const candidate = breadcrumbs.cwd(cwd);
      if (candidate && candidate !== staleId && hasActiveBuffer(storagePath, candidate)) {
        logger.info(
          'Correcting cwd-sourced session id from a newer, buffer-confirmed cwd breadcrumb',
          {
            staleId,
            correctedId: candidate,
          },
        );
        if (options.signal) options.signal.removeEventListener('abort', onAbort);
        resolvePromise(candidate);
        return;
      }
      const delay = nextDelayMs(attempt++);
      const handle = setTimeout(tick, delay);
      handle.unref?.();
    };

    const delay = nextDelayMs(attempt++);
    const handle = setTimeout(tick, delay);
    handle.unref?.();
  });
}

export { isSyntheticSessionId } from './synthetic-session-id.js';

/**
 * Returns true for session IDs whose owning process's SubagentWatcher (if
 * any) runs unscoped — `--local`/proxy processes discover subagent
 * transcripts across every session, not just their own. Their own live
 * CostTracker therefore is NOT exclusively their own cost: some of it may
 * belong to other, already-separately-persisted sessions.
 *
 * Deliberately narrower than `isSyntheticSessionId`: a `pending-*` id is
 * still exactly one real `--stdio` session (mid session-ID resolution), so
 * its live cost genuinely is exclusively its own and must NOT be excluded
 * the same way. Callers deciding whether to add a process's own live
 * today-portion on top of an already-persisted-sessions sum (to avoid
 * double-counting) should check this, not `isSyntheticSessionId`.
 */
export function isUnscopedAggregatorSessionId(id: string | null | undefined): boolean {
  if (!id) return false;
  return id.startsWith('local-') || id.startsWith('proxy-');
}

// ---------------------------------------------------------------------------
// Session naming
//
// Replaces cwd-basename naming (which labels every session in a repo
// identically) with Claude Code's own per-session human-readable titles. Two
// name sources, both authored by Claude Code:
//   1. The background-job state file (CLAUDE_JOB_DIR/state.json) — present only
//      for background jobs; carries a possibly human-authored `name`.
//   2. The transcript JSONL (universal) — carries `ai-title` records that
//      Claude Code refines over the session.
// `resolveSessionName` combines them into a single precedence decision.
// ---------------------------------------------------------------------------

/** Where a resolved session name came from, most trusted first. */
export type SessionNameSource = 'user' | 'ai-title' | 'auto' | 'cwd';

/**
 * The naming-relevant fields read out of `CLAUDE_JOB_DIR/state.json`.
 * `sessionId`/`name`/`nameSource` are labels; `intent` is CONTENT.
 */
export interface JobState {
  /** Full session UUID, from the explicit `sessionId` field or `linkScanPath`. */
  readonly sessionId: string | null;
  /** Human-readable title Claude Code wrote for the job. */
  readonly name: string | null;
  /** Whether a human named it (`user`) or Claude auto-generated it (`auto`). */
  readonly nameSource: 'user' | 'auto' | null;
  /**
   * SENSITIVE (CONTENT): the job's first user prompt. Populated ONLY when
   * `readJobState` is called with `{ recordContent: true }`; otherwise null,
   * so the sensitive field is off by construction rather than by convention.
   * Because `recordContent` is force-disabled under highSecurity upstream
   * (never bypass), passing `config.recordContent` keeps intent null in high
   * security mode automatically. Even when populated it is returned verbatim,
   * so any consumer MUST still pass it through `redactSensitive()` before it
   * reaches a log, NR event, tool response, or persisted file. Phase-1 wiring
   * reads `name`/`nameSource` only and never requests or forwards `intent`.
   */
  readonly intent: string | null;
}

/**
 * Read the naming fields from `CLAUDE_JOB_DIR/state.json`. Sibling to
 * `resolveFromJobDir` (whose `string | null` contract is unchanged) — returns
 * null when there is no readable state file. `sessionId` prefers an explicit
 * `sessionId` field, falling back to the UUID embedded in `linkScanPath`.
 *
 * The sensitive `intent` (first-prompt CONTENT) is populated ONLY when
 * `options.recordContent === true`; it is null otherwise. This gates the
 * content field by construction (mirroring `DecisionTracker`'s `recordContent`
 * gate) so a future consumer that copies the `name`/`nameSource` wiring cannot
 * leak prompt content by simply reading `.intent`. Pass `config.recordContent`
 * (already force-disabled under highSecurity) to stay compliant; the `name`/
 * `nameSource` display labels are never gated.
 */
export function readJobState(
  claudeJobDir: string | null | undefined,
  options?: { readonly recordContent?: boolean },
): JobState | null {
  const parsed = readAndParseJobState(claudeJobDir);
  if (!parsed) return null;

  const sessionId =
    typeof parsed.sessionId === 'string' && SESSION_ID_RE.test(parsed.sessionId)
      ? parsed.sessionId
      : sessionIdFromLinkScanPath(parsed.linkScanPath);
  const name = typeof parsed.name === 'string' && parsed.name.length > 0 ? parsed.name : null;
  const nameSource =
    parsed.nameSource === 'user' || parsed.nameSource === 'auto' ? parsed.nameSource : null;
  const intent =
    options?.recordContent === true && typeof parsed.intent === 'string' && parsed.intent.length > 0
      ? parsed.intent
      : null;

  return { sessionId, name, nameSource, intent };
}

// Bounded transcript reads: scan at most this many bytes back from EOF, one
// chunk at a time, to find the last `ai-title`. A degenerate huge transcript
// with no title in its tail costs at most MAX_SCAN_BYTES of IO, never the
// whole file.
const TRANSCRIPT_TITLE_CHUNK_BYTES = 64 * 1024;
const TRANSCRIPT_TITLE_MAX_SCAN_BYTES = 1024 * 1024;

/** The one transcript record shape we care about here. */
interface TranscriptTitleLine {
  readonly type?: unknown;
  readonly aiTitle?: unknown;
}

/**
 * Scan `text` (a suffix of a transcript JSONL file) for the LAST `ai-title`
 * record and return its `aiTitle` (raw, unredacted — the caller redacts).
 * `firstFragmentComplete` must be true only when `text` begins exactly at a
 * file/line boundary; otherwise the substring before the first newline is a
 * partial line whose start lies in an earlier, unread region and is skipped.
 * Scanning newest-first means the first match is the file's last `ai-title`.
 */
export function findLastAiTitleInText(text: string, firstFragmentComplete: boolean): string | null {
  const parts = text.split('\n');
  for (let i = parts.length - 1; i >= 0; i--) {
    if (i === 0 && !firstFragmentComplete) break; // partial leading line — its start is unread
    const line = parts[i]!;
    if (line.length === 0) continue;
    // Cheap pre-filter: `ai-title` records are rare, so skip JSON.parse unless
    // the marker is present at all.
    if (!line.includes('"ai-title"')) continue;
    let parsed: TranscriptTitleLine;
    try {
      parsed = JSON.parse(line) as TranscriptTitleLine;
    } catch {
      continue;
    }
    if (
      parsed.type === 'ai-title' &&
      typeof parsed.aiTitle === 'string' &&
      parsed.aiTitle.length > 0
    ) {
      return parsed.aiTitle;
    }
  }
  return null;
}

/**
 * Locate a session's transcript file under `<projectsDir>/<slug>/<sessionId>.jsonl`.
 *
 * Claude Code names each project subdirectory with a slug derived from the cwd,
 * but that scheme is NOT the same as our breadcrumb `sanitizeCwdForFilename`
 * (Claude Code also replaces `.` — so `/repo/.claude/wt` becomes
 * `-repo--claude-wt`). Rather than mirror an undocumented slug scheme that can
 * drift, we exploit the fact that a session id is a UUID — globally unique
 * across every project slug — and find the one subdirectory that contains
 * `<sessionId>.jsonl`. Returns the first match, or null.
 */
function findTranscriptPath(projectsDir: string, sessionId: string): string | null {
  const fileName = `${sessionId}.jsonl`;
  let entries: string[];
  try {
    entries = readdirSync(projectsDir);
  } catch (err) {
    logger.debug('projects dir unreadable', { error: String(err) });
    return null;
  }
  for (const entry of entries) {
    const candidate = resolve(projectsDir, entry, fileName);
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

/**
 * Read the last `ai-title` from a session's transcript JSONL, redacted.
 * Locates the transcript by matching `<sessionId>.jsonl` under any project slug
 * (see `findTranscriptPath` — robust to Claude Code's cwd-slug scheme). Reads
 * BOUNDED — reverse-scans the file's tail one chunk at a time up to
 * `TRANSCRIPT_TITLE_MAX_SCAN_BYTES`, never slurping the whole file. Returns null
 * on any miss (no file, no title, bad sessionId) and never throws.
 *
 * @param projectsDir Override for `~/.claude/projects` (test seam).
 */
export function readTranscriptTitle(input: {
  readonly projectsDir?: string;
  readonly sessionId: string;
}): string | null {
  const { sessionId } = input;
  if (!SESSION_ID_RE.test(sessionId)) return null;

  const projectsDir = input.projectsDir ?? claudeProjectsDir();
  const transcriptPath = findTranscriptPath(projectsDir, sessionId);
  if (transcriptPath === null) return null;

  let fd: number;
  let size: number;
  try {
    size = statSync(transcriptPath).size;
    if (size === 0) return null;
    fd = openSync(transcriptPath, fsConstants.O_RDONLY);
  } catch (err) {
    logger.debug('transcript unreadable', { error: String(err) });
    return null;
  }

  try {
    let pos = size;
    // Accumulate raw chunks and decode the contiguous tail as ONE buffer each
    // iteration, so a multi-byte UTF-8 sequence straddling a 64KB chunk
    // boundary is decoded intact — decoding each chunk in isolation would
    // corrupt a straddling character to U+FFFD on both sides.
    const chunks: Buffer[] = [];
    while (pos > 0 && size - pos < TRANSCRIPT_TITLE_MAX_SCAN_BYTES) {
      const chunkSize = Math.min(TRANSCRIPT_TITLE_CHUNK_BYTES, pos);
      pos -= chunkSize;
      const buffer = Buffer.alloc(chunkSize);
      const bytesRead = readSync(fd, buffer, 0, chunkSize, pos);
      chunks.unshift(bytesRead === chunkSize ? buffer : buffer.subarray(0, bytesRead));
      const acc = Buffer.concat(chunks).toString('utf-8');
      // `pos === 0` means `acc` now starts at the file head, so its first line
      // is complete; otherwise the leading fragment is partial and skipped.
      const title = findLastAiTitleInText(acc, pos === 0);
      if (title !== null) return redactSensitive(title);
    }
    return null;
  } catch (err) {
    logger.debug('transcript read failed', { error: String(err) });
    return null;
  } finally {
    closeSync(fd);
  }
}

/**
 * Directory basenames too generic to serve as a session label. Single source
 * of truth for the guard `SessionTracker`'s streaming cwd fallback also uses. A
 * degenerate startup cwd yields no authoritative `cwd` name (step 4 falls
 * through to null), leaving the tracker's streaming fallback free to upgrade to
 * a better name from a later tool call's cwd.
 */
export const DEGENERATE_NAMES: ReadonlySet<string> = new Set([
  'tmp',
  'temp',
  'var',
  'usr',
  'opt',
  'home',
  '.',
  '..',
  '',
]);

/** Inputs to the pure `resolveSessionName` precedence decision. */
export interface ResolveSessionNameInputs {
  /** Parsed background-job state, from `readJobState` (null if none). */
  readonly jobState?: JobState | null;
  /** Last transcript `ai-title`, from `readTranscriptTitle` (null if none). */
  readonly transcriptTitle?: string | null;
  /** Working directory, for the basename fallback. */
  readonly cwd?: string | null;
}

/** A resolved session name plus which source produced it. */
export interface SessionNameResult {
  readonly name: string;
  readonly source: SessionNameSource;
}

/**
 * Pure precedence decision for a session's display name (first hit wins):
 *   1. state.json `name` where `nameSource === 'user'`  → `user`
 *   2. transcript last `ai-title`                        → `ai-title`
 *   3. state.json `name` where `nameSource === 'auto'`   → `auto`
 *   4. basename(cwd), unless degenerate                  → `cwd`
 *   5. null
 * Does no IO and gates on nothing: callers pass already-read values and redact
 * the returned name at each sink.
 */
export function resolveSessionName(inputs: ResolveSessionNameInputs): SessionNameResult | null {
  const jobState = inputs.jobState ?? null;

  if (jobState && jobState.nameSource === 'user' && jobState.name) {
    return { name: jobState.name, source: 'user' };
  }
  if (inputs.transcriptTitle && inputs.transcriptTitle.length > 0) {
    return { name: inputs.transcriptTitle, source: 'ai-title' };
  }
  if (jobState && jobState.nameSource === 'auto' && jobState.name) {
    return { name: jobState.name, source: 'auto' };
  }
  const cwd = inputs.cwd;
  if (typeof cwd === 'string' && cwd.length > 0) {
    const base = basename(cwd);
    if (base.length > 0 && !DEGENERATE_NAMES.has(base.toLowerCase())) {
      return { name: base, source: 'cwd' };
    }
  }
  return null;
}

/**
 * Trust rank of a session-name source; LOWER is more trusted. Mirrors
 * `resolveSessionName`'s precedence exactly: `user`(0) > `ai-title`(1) >
 * `auto`(2) > `cwd`(3). Used to decide whether a freshly re-resolved name may
 * replace the one already in place (see `shouldReplaceSessionName`).
 */
export function sessionNameSourceRank(source: SessionNameSource): number {
  switch (source) {
    case 'user':
      return 0;
    case 'ai-title':
      return 1;
    case 'auto':
      return 2;
    case 'cwd':
      return 3;
  }
}

/**
 * Whether a re-resolved name from `next` should replace a name currently
 * sourced from `current`. Freshness re-resolution (Phase 2) re-reads Claude
 * Code's name sources at persist/shutdown time so a refined `ai-title` — or a
 * name a human later assigns — supersedes the first-prompt guess.
 *
 * Replaces only when `next` is at least as trusted as `current`
 * (`rank(next) <= rank(current)`): an equal-or-better source wins (which also
 * picks up refined text for the SAME source, e.g. an updated `ai-title`),
 * while a strictly-less-trusted source is refused. That refusal is the
 * load-bearing invariant: a `user`-sourced name is NEVER downgraded to
 * `auto`/`cwd`, even if the job-state file that supplied it later disappears
 * and re-resolution would otherwise fall through to the transcript title or
 * the cwd basename. A `null` current source (session not yet named) always
 * accepts.
 */
export function shouldReplaceSessionName(
  current: SessionNameSource | null,
  next: SessionNameSource,
): boolean {
  if (current === null) return true;
  return sessionNameSourceRank(next) <= sessionNameSourceRank(current);
}
