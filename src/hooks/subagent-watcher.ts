/**
 * Subagent Watcher — polls Claude Code subagent JSONL transcripts and emits
 * one `mode: 'subagent_token'` line per assistant turn into the parent
 * session's hook buffer.
 *
 * This closes a cost-correctness gap: subagent tokens (visible only
 * inside `~/.claude/projects/<slug>/<sessionId>/subagents/agent-*.jsonl`) never
 * reached `CostTracker.recordTokenUsage()` because the existing collector's
 * `readLastAssistantUsage()` in collector-script.ts only tails the parent
 * session's transcript.
 *
 * Watches two paths under each session directory:
 *   - `subagents/agent-{id}.jsonl` (ad-hoc Task calls)
 *   - `subagents/workflows/wf_{runId}/agent-{id}.jsonl` (workflow-spawned)
 *
 * Cursor durability: byte cursors persisted to
 * `~/.newrelic-preflight/.subagent-pos-<parentSessionId>-<agentId>` survive restart.
 * A read takes effect once its turns are delivered through the
 * BilledTurnLedger to the parent buffer and its advanced cursor is written. If
 * either fails, the read is redone from the old cursor: the ledger hands back
 * the turns it claimed but did not append and refuses the ones already
 * appended. The ledger buffers each message id once, so a re-read after a
 * restart, a torn cursor or a moved transcript emits nothing it already
 * emitted.
 *
 * Startup-discovery budget: only files with mtime in the last 24h are eligible
 * for cold scan (configurable via `NR_AI_WATCHER_DISCOVERY_HOURS`); older
 * files emit `discovery_skipped` once each when the watcher is scoped to one
 * session (`--stdio`). Unfiltered (`--local`, no `parentSessionId`), a stale
 * file is the steady state across most of the tree rather than an anomaly, so
 * whole stale session directories are pruned before their files are even
 * statted, the poll interval is 5x slower, and `discovery_skipped` is
 * suppressed. Backfill of older files is a separate, future concern.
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
  type Stats,
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { StringDecoder } from 'node:string_decoder';

import { createLogger } from '../core/index.js';
import { AGENT_ID_RE, normalizeAgentType } from '../lib/agent-id.js';
import { claudeProjectsDir } from '../lib/claude-config-dir.js';
import { BilledTurnLedger } from './billed-turn-ledger.js';
import { ThrottledWarning } from './throttled-warning.js';
import { parseAssistantTurnLine } from '../lib/subagent-transcript-parser.js';
import { appendToHookBuffer } from '../storage/hook-buffer.js';
import type { LocalStore } from '../storage/local-store.js';

const logger = createLogger('subagent-watcher');

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

const DEFAULT_POLL_INTERVAL_MS = 2_000;
/**
 * Unfiltered discovery walks every session on disk, so it trades latency for
 * fan-out. 5x the scoped interval, and still 3 polls inside the 30s
 * DEFAULT_SESSION_PERSIST_INTERVAL_MS window that turns observed turns into a
 * session file — the only deadline an unscoped process actually has, since
 * nothing live-tails subagent turns in `--local`.
 */
const UNFILTERED_POLL_INTERVAL_MS = 10_000;
const DEFAULT_DISCOVERY_HOURS = 24;
const MAX_BYTES_PER_POLL = 64 * 1024;
/**
 * Hard cap on the retained partial-line (un-terminated tail) per file.
 *
 * A single JSONL assistant turn is normally a few tens of KiB; the largest
 * legitimate lines observed in the wild are well under 1 MiB. When a file
 * contains a line longer than this — pathologically large content, a corrupt
 * never-terminated record, or a binary blob that happens to have no `\n` — the
 * watcher must NOT keep accumulating it across polls.
 *
 * Without this cap, any line longer than MAX_BYTES_PER_POLL caused an
 * unbounded leak: the byte cursor could only advance to a newline boundary, so
 * a chunk with no newline left the cursor frozen, and every 2s poll re-read the
 * same bytes and appended them to `partialByPath` forever (~64 KiB / poll / file
 * → multi-GB RSS in minutes). Capping the partial bounds `partialByPath` values
 * to MAX_PARTIAL_LINE_BYTES + one chunk and guarantees forward progress.
 */
const MAX_PARTIAL_LINE_BYTES = 1024 * 1024; // 1 MiB
/**
 * Read ceiling for a subagent's `agent-<id>.meta.json` sidecar. Real sidecars
 * are a few hundred bytes; the cap keeps an oversized one from costing a full
 * read on every poll, since a failed read is not cached.
 */
export const MAX_META_SIDECAR_BYTES = 16 * 1024;
/**
 * Most transcripts one `readLiveTails()` call stats: those spawned since the
 * last poll first, then tracked ones, most recently modified first.
 */
export const MAX_ON_DEMAND_FILES = 32;
/** Most transcript bytes one `readLiveTails()` call reads in total; the poll reads the rest. */
export const MAX_ON_DEMAND_BYTES = 1024 * 1024;
/**
 * How long a transcript that ends on an unanswered user line (a tool result the
 * model owes a reply to) may sit unmodified before `readLiveTails()` stops
 * stating it. A model reply does not take this long, so the subagent was killed
 * or abandoned. The poll still reads it if it grows.
 */
export const STALLED_REPLY_MS = 15 * 60 * 1000;
/** Bytes read from the end of a transcript at first sight, to learn how it ended. */
const TAIL_PROBE_BYTES = 64 * 1024;
const HEALTH_INTERVAL_MS = 60_000;
const SCHEMA_FINGERPRINT_REEMIT_MS = 60 * 60 * 1000; // 1h
const COST_SELF_CHECK_MS = 60 * 60 * 1000; // 1h
const SESSION_ID_RE = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
// AGENT_ID_RE imported from ../lib/agent-id.js — see its doc comment for the
// two valid agentId shapes.

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/**
 * Event emitted into the parent buffer for each new assistant turn observed
 * in a subagent JSONL. Mirrors the wire shape of the existing 'token' mode
 * but adds the subagent-attribution fields.
 */
export interface SubagentTokenEvent {
  readonly mode: 'subagent_token';
  readonly tool: 'subagent';
  readonly timestamp: number;
  readonly sessionId: string; // parent session id
  readonly agentId: string;
  readonly workflowRunId: string | null;
  readonly messageId: string;
  readonly turnUuid: string;
  readonly model: string;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cacheReadTokens: number;
  readonly cacheCreationTokens: number;
  /** Subset of `cacheCreationTokens` written to the 1-hour cache. Omitted when zero. */
  readonly cacheCreation1hTokens?: number;
  readonly reasoningTokens: number;
  readonly stopReason: string | null;
  readonly schemaFingerprint: string;
  readonly toolUseIds: readonly string[];
  /**
   * Subagent type (e.g. `Explore`) from the transcript's `agent-<id>.meta.json`
   * sidecar. Omitted when the sidecar is absent or has no usable `agentType`.
   */
  readonly agentType?: string;
  /** The spawning `Agent` call's toolUseId, from the same sidecar. Omitted when absent. */
  readonly spawnToolUseId?: string;
}

/** The fields taken from an `agent-<id>.meta.json` sidecar. */
interface SubagentSidecar {
  readonly agentType?: string;
  readonly spawnToolUseId?: string;
}

/**
 * Health event emitted by the watcher itself. Written with
 * `mode: 'observability_health'` so the event-processor routes it to a
 * dedicated handler distinct from the token / pre / post families.
 */
export interface ObservabilityHealthEvent {
  readonly mode: 'observability_health';
  readonly tool: 'observability_health';
  readonly timestamp: number;
  readonly watcher: 'workflow' | 'subagent';
  readonly filesWatched: number;
  readonly linesRead: number;
  readonly bytesRead: number;
  readonly parseErrors: number;
  readonly schemaDrifts: number;
  readonly lastError: { code: string; class: string } | null;
  readonly event?:
    | 'schema_drift'
    | 'plane_overlap'
    | 'parser_skip'
    | 'discovered_workflow'
    | 'discovery_skipped'
    | 'late_arrival_dropped'
    | 'oversized_line_dropped'
    | 'watcher_disabled_by_lock'
    | 'cost_self_check';
  readonly dimension?: 'usage_keys' | 'content_block_types' | 'wf_progress_types';
  readonly fingerprint?: string;
  readonly workflowRunId?: string;
  readonly costSelfCheckDeltaPct?: number;
}

interface SubagentWatcherBaseOptions {
  /** Storage path for cursor + fingerprint state (defaults to ~/.newrelic-preflight). */
  readonly storagePath?: string;
  /** Claude Code projects directory; defaults to `$CLAUDE_CONFIG_DIR/projects`, else `~/.claude/projects`. */
  readonly projectsDir?: string;
  /** Poll interval in ms. Default 2000 scoped, UNFILTERED_POLL_INTERVAL_MS unfiltered. */
  readonly pollIntervalMs?: number;
  /** Cold-scan eligibility window. Default 24h. */
  readonly discoveryHours?: number;
  /** LocalStore (used to peek the parent buffer path naming convention). */
  readonly localStore?: LocalStore;
  /** The process's one billed-turn ledger; tests may omit it to get a private one. */
  readonly ledger?: BilledTurnLedger;
  /**
   * Called with every turn the watcher reads, by `poll()` or `readLiveTails()`,
   * once the read's appends and cursor write succeed. Claude Code writes a
   * message one content block per line, each repeating the message id, and
   * only a message's first line reaches the buffer, so the later lines, which
   * usually hold the tool_use blocks, never reach the drain's consumers. This
   * sees every line. Errors are caught and recorded.
   */
  readonly onTurnRead?: (turn: SubagentTokenEvent) => void;
}

/**
 * How a transcript's last line left it. `final`: an assistant answer that ended
 * its turn with no tool call. `reply-owed`: a user line (a tool result) the
 * model has yet to answer. `open`: anything else, such as a tool call running.
 */
type TailKind = 'final' | 'reply-owed' | 'open';

function lastNonEmpty(lines: readonly string[]): string | undefined {
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i];
    if (line !== undefined && line !== '') return line;
  }
  return undefined;
}

type CostSelfCheck = () => { trackedUsd: number; groundTruthUsd: number };

/**
 * Scoped and unfiltered are different modes, not one mode with an optional
 * field. `costSelfCheck` compares this process's CostTracker subagent total
 * against a re-parse of ONE session's transcripts; unfiltered, the tracker
 * holds every session's subagents and the re-parse holds one session's (or
 * none — a synthetic `local-<ts>` id fails SESSION_ID_RE and returns empty,
 * and `denom = max(groundTruthUsd, 1e-9)` then reports a delta of order
 * -1e12 %). The `never` below is what makes that unconstructable rather
 * than merely documented.
 */
export type SubagentWatcherOptions = SubagentWatcherBaseOptions &
  (
    | {
        /**
         * If provided, watcher only processes files belonging to this session
         * id. Default: process every session id under projectsDir (matches
         * `--local` drainAll semantics).
         */
        readonly parentSessionId: string;
        /**
         * Optional ground-truth cost computation hook. Called once per
         * COST_SELF_CHECK_MS to compute current `costTracker.totalUsd` for the
         * runtime self-check. Returns delta in percent (0-100); when this
         * hook is omitted, the self-check is skipped.
         */
        readonly costSelfCheck?: CostSelfCheck;
      }
    | { readonly parentSessionId?: undefined; readonly costSelfCheck?: never }
  );

/** Result row from the JSONL parse (private to the module). */
interface ParsedAssistantTurn {
  readonly timestampMs: number;
  readonly undated: boolean;
  readonly messageId: string;
  readonly turnUuid: string;
  readonly model: string;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cacheReadTokens: number;
  readonly cacheCreationTokens: number;
  readonly cacheCreation1hTokens: number;
  readonly reasoningTokens: number;
  readonly stopReason: string | null;
  readonly usageKeysFingerprint: string;
  readonly contentBlockTypesFingerprint: string;
  readonly toolUseIds: readonly string[];
}

interface DiscoveredFile {
  readonly path: string;
  readonly parentSessionId: string;
  readonly agentId: string;
  readonly workflowRunId: string | null;
  /** Stat from discovery time (filterByMtime), reused by processFile to avoid a second statSync on the same path. */
  readonly stat: Stats;
}

interface CursorState {
  readonly bytePos: number;
  readonly partialLine: string;
  /**
   * The resolved agent-transcript path this byte offset belongs to. The cursor
   * file is keyed by (parentSessionId, agentId) alone, but the canonical file
   * for that pair can switch project dirs (repo rename → newest-mtime copy).
   * `processFile` resets to a fresh cursor when this differs from the file it
   * is about to read, so a stale offset is never applied to a different file.
   * Undefined for a cursor file written before this field existed (no reset —
   * existing offset preserved).
   */
  readonly path?: string;
}

// ---------------------------------------------------------------------------
// SubagentWatcher
// ---------------------------------------------------------------------------

export interface SubagentWatcherHealth {
  readonly filesWatched: number;
  readonly linesRead: number;
  readonly bytesRead: number;
  readonly parseErrors: number;
  readonly schemaDrifts: number;
  /** Lock-based disable is not implemented yet (forward-declared); always false. */
  readonly watcherDisabledByLock: boolean;
}

export class SubagentWatcher {
  private readonly storagePath: string;
  private readonly projectsDir: string;
  private readonly pollIntervalMs: number;
  private readonly discoveryHours: number;
  private readonly parentSessionFilter: string | null;
  private readonly costSelfCheck: SubagentWatcherOptions['costSelfCheck'];
  private readonly localStore: LocalStore | undefined;
  private readonly onTurnRead: ((turn: SubagentTokenEvent) => void) | undefined;
  private readonly ledger: BilledTurnLedger;
  private readonly retryWarning = new ThrottledWarning(
    logger,
    'SubagentWatcher read deferred to the next poll',
  );
  private readonly errorWarning = new ThrottledWarning(logger, 'SubagentWatcher error');

  private intervalId: ReturnType<typeof setInterval> | null = null;
  private healthIntervalId: ReturnType<typeof setInterval> | null = null;
  private running = false;
  private stopped = false;

  // Per-file in-memory partial-line retention. The persisted byte cursor
  // points to the start of the next un-read byte; this map carries any trailing
  // content past the last newline that didn't form a complete line yet. It is
  // an in-memory fast path that mirrors the `partialLine` persisted in the
  // cursor file. Bounded per-entry by MAX_PARTIAL_LINE_BYTES (see processFile)
  // and per-key by the number of files discovered this poll (see poll()).
  private readonly partialByPath = new Map<string, string>();

  // Per-file UTF-8 decoder state. A 64 KiB poll read can end mid-multi-byte
  // character; StringDecoder buffers an incomplete trailing sequence
  // internally and transparently prepends it on the next write() call on the
  // same instance, so a split character reconstructs correctly across polls
  // without us tracking raw tail bytes ourselves. This state is in-memory
  // only, not persisted to the byte cursor: a process restart (or a failed
  // cursor write, which resets it) landing exactly between the splitting poll
  // and the completing poll still corrupts that one character, same as before
  // this fix — narrower than the bug being fixed (a restart is rare; every
  // poll boundary is not).
  // Evicted alongside
  // partialByPath in evictStalePartials() — see that method's comment.
  private readonly decoderByPath = new Map<string, StringDecoder>();
  // Transcript path -> fields read from its `.meta.json` sidecar. Only
  // successful reads are cached (a sidecar that is missing now may appear
  // later); bounded by the live file set via evictStalePartials().
  private readonly sidecarByPath = new Map<string, SubagentSidecar>();
  // Transcript path -> bytes consumed so far, mirroring the persisted cursor so
  // readLiveTails() can compare a stat against it without reading the cursor
  // file. Absent until a read has committed, and dropped when a read fails, so
  // an unreadable file is left to the poll instead of being retried on every
  // hook record. Bounded by the live file set via evictStalePartials().
  private readonly consumedBytesByPath = new Map<string, number>();
  // How each transcript's last line left it, once a read reached its end, so
  // readLiveTails() can leave the settled ones unstated. A later read of a new
  // last line replaces the entry, for a subagent continued after it returned.
  // Absent means unknown, which readLiveTails() treats as open. Bounded by the
  // live file set via evictStalePartials().
  private readonly tailKindByPath = new Map<string, TailKind>();
  // Where the stat budget resumes among the open candidates past the newest
  // half, so a crowd of them cannot starve one for good.
  private openRotation = 0;
  // The transcripts readLiveTails() stats: any it found since the last poll,
  // then every one that poll discovered, most recently modified first. No
  // mtime window applies, since a subagent's transcript stays unmodified for
  // the whole of a long tool call; MAX_ON_DEMAND_FILES and the size check bound
  // the cost.
  private trackedFiles: DiscoveredFile[] = [];
  // For finding transcripts spawned since the last poll: each session's ad-hoc
  // `subagents/` directory the last poll listed (the newest-mtime one when a
  // repo rename left two), and every transcript path in those directories the
  // poll or readLiveTails() has seen, tracked or skipped as stale, so a stale
  // one costs no stat. Rebuilt by every poll.
  private readonly subagentsDirBySession = new Map<string, string>();
  private readonly listedTranscripts = new Set<string>();

  // Health counters
  private filesWatched = 0;
  private linesRead = 0;
  private bytesRead = 0;
  private parseErrors = 0;
  private schemaDrifts = 0;
  private lastError: { code: string; class: string } | null = null;

  // Schema-drift dedup across a 1h window. Persisted to
  // ~/.newrelic-preflight/.schema-fingerprints.
  private seenFingerprints = new Map<string, number>();
  // Files that already emitted `discovery_skipped` so we don't re-emit on
  // every poll for the same too-old file.
  private readonly discoverySkippedAnnounced = new Set<string>();
  // Files shaped like `agent-*.jsonl` whose id doesn't match AGENT_ID_RE (see
  // AGENT_ID_RE's doc comment for the two valid shapes) that already emitted
  // `discovery_skipped`, so we don't re-emit on every poll. Scoped only —
  // unfiltered uses agentIdMismatchAnnouncedUnfiltered instead (see
  // announceAgentIdMismatch).
  private readonly agentIdMismatchAnnounced = new Set<string>();
  private agentIdMismatchAnnouncedUnfiltered = false;
  private lastCostSelfCheckMs = 0;

  constructor(options: SubagentWatcherOptions = {}) {
    this.storagePath = options.storagePath ?? join(homedir(), '.newrelic-preflight');
    this.projectsDir = options.projectsDir ?? claudeProjectsDir();
    this.parentSessionFilter = options.parentSessionId ?? null;
    this.pollIntervalMs =
      options.pollIntervalMs ??
      (this.parentSessionFilter === null ? UNFILTERED_POLL_INTERVAL_MS : DEFAULT_POLL_INTERVAL_MS);
    const envHours = parseInt(process.env.NR_AI_WATCHER_DISCOVERY_HOURS ?? '', 10);
    this.discoveryHours =
      options.discoveryHours ??
      (Number.isFinite(envHours) && envHours > 0 ? envHours : DEFAULT_DISCOVERY_HOURS);
    this.costSelfCheck = options.costSelfCheck;
    this.localStore = options.localStore;
    this.onTurnRead = options.onTurnRead;
    this.ledger = options.ledger ?? new BilledTurnLedger({ storagePath: this.storagePath });
    this.loadFingerprints();
  }

  start(): void {
    if (this.running) {
      logger.warn('SubagentWatcher already running');
      return;
    }
    this.running = true;
    this.stopped = false;
    if (!existsSync(this.storagePath)) {
      mkdirSync(this.storagePath, { recursive: true, mode: 0o700 });
    }
    this.intervalId = setInterval(() => this.poll(), this.pollIntervalMs);
    this.intervalId.unref();
    this.healthIntervalId = setInterval(() => this.emitHealth(), HEALTH_INTERVAL_MS);
    this.healthIntervalId.unref();
    logger.info('SubagentWatcher started', {
      pollIntervalMs: this.pollIntervalMs,
      discoveryHours: this.discoveryHours,
      projectsDir: this.projectsDir,
    });
  }

  stop(): void {
    this.stopped = true;
    this.trackedFiles = [];
    this.subagentsDirBySession.clear();
    this.listedTranscripts.clear();
    if (!this.running) return;
    this.running = false;
    if (this.intervalId !== null) {
      clearInterval(this.intervalId);
      this.intervalId = null;
    }
    if (this.healthIntervalId !== null) {
      clearInterval(this.healthIntervalId);
      this.healthIntervalId = null;
    }
    this.persistFingerprints();
    logger.info('SubagentWatcher stopped');
  }

  /**
   * Single poll cycle. Public so tests can drive deterministically without
   * waiting on the interval timer.
   */
  poll(): void {
    try {
      const files = this.discoverFiles();
      this.filesWatched = files.length;
      this.trackedFiles = [...files].sort((a, b) => b.stat.mtimeMs - a.stat.mtimeMs);
      for (const file of files) {
        this.processFile(file);
      }
      this.evictStalePartials(files);
      this.maybeRunCostSelfCheck();
      this.errorWarning.succeeded('poll');
    } catch (err) {
      this.recordError(err, 'poll');
    }
  }

  /**
   * Reads what subagent transcripts gained since they were last read, through
   * the same path as `poll()` (cursor, parent buffer, `onTurnRead`), and
   * returns how many turns it read. Hook intake calls this for every record the
   * `toolUseId` join cannot attribute yet, parent calls included, so the
   * subagent's tool_use line for that call is read before the record is audited
   * instead of on the next poll.
   *
   * A session whose subagents directory the last poll did not list, and that
   * has no tracked transcript, costs no syscall. Otherwise this lists the
   * session's `subagents/` directory once for transcripts spawned since the
   * poll, then stats the unsettled tracked transcripts of `sessionId` (of every
   * session when undefined), at most MAX_ON_DEMAND_FILES stats in all, and reads
   * only from one that has grown past what was already consumed, up to
   * MAX_ON_DEMAND_BYTES in total. Settled: a final answer, or a tool result left
   * unanswered for STALLED_REPLY_MS. A final transcript modified within
   * STALLED_REPLY_MS takes the stats the open ones leave over, so a subagent
   * woken after its final answer is read at once. One idle longer, and a stalled
   * one, is noticed growing again only by the poll. When more transcripts remain
   * than the stat budget, the newest half is always stat-ed and the rest take
   * turns. Not found before the next poll: a session's first subagent, whose
   * transcript creates that directory, and a workflow's subagents, whose
   * transcripts sit in per-run directories below it. Never throws.
   */
  readLiveTails(sessionId?: string): number {
    if (this.stopped) return 0;
    let turns = 0;
    let byteBudget = MAX_ON_DEMAND_BYTES;
    let statsLeft = MAX_ON_DEMAND_FILES;
    try {
      const spawned = this.findSpawnedSincePoll(
        sessionId ?? this.parentSessionFilter ?? undefined,
        statsLeft,
      );
      statsLeft -= spawned.stats;
      if (spawned.files.length > 0) this.trackedFiles = [...spawned.files, ...this.trackedFiles];
      for (const file of spawned.files) {
        if (byteBudget <= 0) break;
        const read = this.readToSize(file, byteBudget);
        turns += read.turns;
        byteBudget -= read.bytes;
      }
      for (const i of this.pickOpenCandidates(sessionId, spawned.files.length, statsLeft)) {
        if (statsLeft <= 0 || byteBudget <= 0) break;
        const tracked = this.trackedFiles[i];
        if (tracked === undefined) break;
        const consumed = this.consumedBytesByPath.get(tracked.path);
        if (consumed === undefined) continue;
        statsLeft -= 1;
        let stat: Stats;
        try {
          stat = statSync(tracked.path);
        } catch {
          continue; // removed since the poll, which will drop it
        }
        if (stat.size <= consumed) continue;
        const file: DiscoveredFile = { ...tracked, stat };
        this.trackedFiles[i] = file;
        const read = this.readToSize(file, byteBudget);
        turns += read.turns;
        byteBudget -= read.bytes;
      }
      this.errorWarning.succeeded('readLiveTails');
    } catch (err) {
      this.recordError(err, 'readLiveTails');
    }
    return turns;
  }

  /**
   * Indexes into `trackedFiles`, from `from`, of the transcripts worth a stat:
   * of `sessionId` (every session when undefined), read once, and either not
   * settled or final within STALLED_REPLY_MS.
   * Within `budget` all of them. Beyond it the newest half, then a window of the
   * rest that moves on with each call.
   */
  private pickOpenCandidates(
    sessionId: string | undefined,
    from: number,
    budget: number,
  ): readonly number[] {
    const now = Date.now();
    const open: number[] = [];
    const settled: number[] = [];
    for (let i = from; i < this.trackedFiles.length; i++) {
      const tracked = this.trackedFiles[i];
      if (tracked === undefined) break;
      if (sessionId !== undefined && tracked.parentSessionId !== sessionId) continue;
      if (!this.consumedBytesByPath.has(tracked.path)) continue;
      const kind = this.tailKindByPath.get(tracked.path);
      if (kind === 'final') {
        if (now - tracked.stat.mtimeMs <= STALLED_REPLY_MS) settled.push(i);
        continue;
      }
      if (kind === 'reply-owed' && now - tracked.stat.mtimeMs > STALLED_REPLY_MS) continue;
      open.push(i);
    }
    if (open.length <= budget) return [...open, ...settled.slice(0, budget - open.length)];
    const newest = Math.ceil(budget / 2);
    const rest = open.slice(newest);
    const window = budget - newest;
    const start = this.openRotation % rest.length;
    this.openRotation = (start + window) % rest.length;
    const rotated: number[] = [];
    for (let k = 0; k < window; k++) {
      const index = rest[(start + k) % rest.length];
      if (index !== undefined) rotated.push(index);
    }
    return [...open.slice(0, newest), ...rotated];
  }

  /**
   * Transcripts in `sessionId`'s known `subagents/` directory that the last
   * poll did not list: subagents spawned since. One readdir, and at most
   * `maxStats` stats of names not seen before.
   */
  private findSpawnedSincePoll(
    sessionId: string | undefined,
    maxStats: number,
  ): { readonly files: DiscoveredFile[]; readonly stats: number } {
    const files: DiscoveredFile[] = [];
    const subDir = sessionId === undefined ? undefined : this.subagentsDirBySession.get(sessionId);
    if (sessionId === undefined || subDir === undefined) return { files, stats: 0 };
    let names: string[];
    try {
      names = readdirSync(subDir);
    } catch {
      return { files, stats: 0 };
    }
    let stats = 0;
    for (const name of names) {
      if (stats >= maxStats) break;
      if (!name.startsWith('agent-') || !name.endsWith('.jsonl')) continue;
      const agentId = name.slice('agent-'.length, -'.jsonl'.length);
      if (!AGENT_ID_RE.test(agentId)) continue; // the poll announces these
      const path = join(subDir, name);
      if (this.listedTranscripts.has(path)) continue;
      this.listedTranscripts.add(path);
      stats += 1;
      try {
        const stat = statSync(path);
        files.push({ path, parentSessionId: sessionId, agentId, workflowRunId: null, stat });
      } catch {
        /* removed again; the poll decides */
      }
    }
    return { files, stats };
  }

  /** Reads `file` from its cursor until it reaches `file.stat.size` or reads `byteBudget` bytes. */
  private readToSize(
    file: DiscoveredFile,
    byteBudget: number,
  ): { readonly bytes: number; readonly turns: number } {
    let bytes = 0;
    let turns = 0;
    while (bytes < byteBudget) {
      const read = this.processFile(file, Math.min(byteBudget - bytes, MAX_BYTES_PER_POLL));
      bytes += read.bytes;
      turns += read.turns;
      const consumed = this.consumedBytesByPath.get(file.path);
      if (read.bytes === 0 || consumed === undefined || consumed >= file.stat.size) break;
    }
    return { bytes, turns };
  }

  /** Reset counters; for tests. */
  resetHealth(): void {
    this.filesWatched = 0;
    this.linesRead = 0;
    this.bytesRead = 0;
    this.parseErrors = 0;
    this.schemaDrifts = 0;
    this.lastError = null;
  }

  /** Public snapshot of watcher health counters for the dashboard panel. */
  getHealthStats(): SubagentWatcherHealth {
    return {
      filesWatched: this.filesWatched,
      linesRead: this.linesRead,
      bytesRead: this.bytesRead,
      parseErrors: this.parseErrors,
      schemaDrifts: this.schemaDrifts,
      watcherDisabledByLock: false,
    };
  }

  // -------------------------------------------------------------------------
  // Discovery
  // -------------------------------------------------------------------------

  private discoverFiles(): DiscoveredFile[] {
    const out: DiscoveredFile[] = [];
    this.subagentsDirBySession.clear();
    this.listedTranscripts.clear();
    const subagentsDirMtime = new Map<string, number>();
    if (!existsSync(this.projectsDir)) return out;
    const cutoffMs = Date.now() - this.discoveryHours * 60 * 60 * 1000;

    // Unfiltered (--local) mode discovers every session on disk. A session
    // with a live --stdio heartbeat already has its own scoped SubagentWatcher
    // tailing these exact files — discovering it here too would race that
    // watcher's cursor reads/writes over the same `.subagent-pos-*` files with
    // no coordination between the two processes. --stdio's own heartbeat is
    // never written until its watcher is about to start (see index.ts), so
    // this only ever excludes sessions that already have their own owner.
    const liveOwnedSessionIds = this.parentSessionFilter
      ? null
      : (this.localStore?.getActiveSessionIdsFromHeartbeats() ?? null);

    let projectEntries: string[];
    try {
      projectEntries = readdirSync(this.projectsDir);
    } catch (err) {
      this.recordError(err, this.projectsDir);
      return out;
    }
    this.errorWarning.succeeded(this.projectsDir);
    for (const project of projectEntries) {
      const projectPath = join(this.projectsDir, project);
      let stat;
      try {
        stat = statSync(projectPath);
      } catch {
        continue;
      }
      if (!stat.isDirectory()) continue;

      // Each project dir contains <sessionId> subdirs whose name matches
      // SESSION_ID_RE (UUID v4 lower-hex with hyphens).
      // See workflow-watcher.ts's identical short-circuit for the rationale.
      const sessionEntries: string[] = this.parentSessionFilter
        ? [this.parentSessionFilter]
        : (() => {
            try {
              return readdirSync(projectPath);
            } catch {
              return [];
            }
          })();
      for (const sessionId of sessionEntries) {
        if (!SESSION_ID_RE.test(sessionId)) continue;
        if (this.parentSessionFilter && sessionId !== this.parentSessionFilter) continue;
        if (liveOwnedSessionIds?.has(sessionId)) continue;
        const sessionDir = join(projectPath, sessionId);
        const subDir = join(sessionDir, 'subagents');
        let subStat: Stats;
        try {
          subStat = statSync(subDir);
        } catch {
          continue; // absent or unreadable — same as the old existsSync guard
        }
        if (!subStat.isDirectory()) continue;
        // Unfiltered only: prune the whole session before paying for
        // readdir(subDir) plus one statSync per agent file. `cutoffMs` is the
        // same discovery cutoff filterByMtime applies per file, so the prune
        // can only remove sessions whose files that filter would have
        // rejected anyway — with one exception: a new workflow run creates
        // subagents/workflows/wf_<id>/, which bumps `workflows/` but not
        // `subagents/` itself, so a stale `subagents/` mtime is checked
        // against `subagents/workflows/`'s mtime too before pruning. Scoped
        // mode never prunes: one session dir, nothing to save, and --stdio
        // behaviour must stay byte-identical.
        if (this.parentSessionFilter === null && subStat.mtimeMs < cutoffMs) {
          let wfDirStat: Stats | null;
          try {
            wfDirStat = statSync(join(subDir, 'workflows'));
          } catch {
            wfDirStat = null;
          }
          if (wfDirStat === null || wfDirStat.mtimeMs < cutoffMs) continue;
        }
        if (subStat.mtimeMs > (subagentsDirMtime.get(sessionId) ?? -Infinity)) {
          subagentsDirMtime.set(sessionId, subStat.mtimeMs);
          this.subagentsDirBySession.set(sessionId, subDir);
        }

        // Ad-hoc: subagents/agent-*.jsonl
        try {
          for (const name of readdirSync(subDir)) {
            if (!name.startsWith('agent-') || !name.endsWith('.jsonl')) continue;
            const agentId = name.slice('agent-'.length, -'.jsonl'.length);
            if (!AGENT_ID_RE.test(agentId)) {
              this.announceAgentIdMismatch(join(subDir, name));
              continue;
            }
            const path = join(subDir, name);
            this.listedTranscripts.add(path);
            const stat = this.filterByMtime(path, cutoffMs);
            if (stat) {
              out.push({ path, parentSessionId: sessionId, agentId, workflowRunId: null, stat });
            }
          }
        } catch {
          /* directory unreadable — skip */
        }

        // Workflow-spawned: subagents/workflows/wf_*/agent-*.jsonl
        const wfDir = join(subDir, 'workflows');
        if (!existsSync(wfDir)) continue;
        try {
          for (const wfName of readdirSync(wfDir)) {
            if (!wfName.startsWith('wf_')) continue;
            const wfRunId = wfName;
            const wfRunDir = join(wfDir, wfName);
            let stat2;
            try {
              stat2 = statSync(wfRunDir);
            } catch {
              continue;
            }
            if (!stat2.isDirectory()) continue;
            if (this.parentSessionFilter === null && stat2.mtimeMs < cutoffMs) continue;
            try {
              for (const name of readdirSync(wfRunDir)) {
                if (!name.startsWith('agent-') || !name.endsWith('.jsonl')) continue;
                const agentId = name.slice('agent-'.length, -'.jsonl'.length);
                if (!AGENT_ID_RE.test(agentId)) {
                  this.announceAgentIdMismatch(join(wfRunDir, name));
                  continue;
                }
                const path = join(wfRunDir, name);
                const stat = this.filterByMtime(path, cutoffMs);
                if (stat) {
                  out.push({
                    path,
                    parentSessionId: sessionId,
                    agentId,
                    workflowRunId: wfRunId,
                    stat,
                  });
                }
              }
            } catch {
              /* skip */
            }
          }
        } catch {
          /* skip */
        }
      }
    }
    return this.dedupeByCursorKey(out);
  }

  /**
   * Collapse discovered files that would share one cursor to a single
   * newest-mtime copy. The per-agent byte cursor is keyed by
   * (parentSessionId, agentId) alone (see cursorPath), but the same
   * (parentSessionId, agentId) pair can appear under more than one project dir:
   * Claude Code creates a fresh project-slug directory when a repo is
   * renamed/moved, and the old dir's `subagents/.../agent-*.jsonl` lingers with
   * divergent content. Reading both would apply one file's byte offset to the
   * other's unrelated bytes, re-parsing mismatched turns and inflating subagent
   * token/cost totals. After a rename the stale dir stops being written, so the
   * newest-mtime copy is the active, canonical one. Mirrors the identical
   * dedupe in ParentTranscriptWatcher.discoverUnfiltered().
   */
  private dedupeByCursorKey(files: DiscoveredFile[]): DiscoveredFile[] {
    const canonical = new Map<string, DiscoveredFile>();
    for (const f of files) {
      const key = `${f.parentSessionId}|${f.agentId}`;
      const existing = canonical.get(key);
      // Newest mtime wins; on an exact mtime tie, break deterministically by
      // lexicographically-smallest path (see ParentTranscriptWatcher's
      // identical tie-break) so the choice is stable rather than following
      // readdir order.
      if (
        existing === undefined ||
        f.stat.mtimeMs > existing.stat.mtimeMs ||
        (f.stat.mtimeMs === existing.stat.mtimeMs && f.path < existing.path)
      ) {
        canonical.set(key, f);
      }
    }
    return [...canonical.values()];
  }

  /** Returns the file's Stats when it passes the mtime cutoff, else null — callers reuse the Stats instead of re-statting the same path. */
  private filterByMtime(path: string, cutoffMs: number): Stats | null {
    try {
      const st = statSync(path);
      if (st.mtimeMs < cutoffMs) {
        // Scoped only. Unfiltered, a stale file is the normal case for most
        // of the tree rather than "this session had data we chose not to
        // backfill", and announcing per path would also grow
        // discoverySkippedAnnounced without bound in a long-lived --local
        // daemon.
        if (this.parentSessionFilter !== null && !this.discoverySkippedAnnounced.has(path)) {
          this.discoverySkippedAnnounced.add(path);
          this.appendHealth({
            mode: 'observability_health',
            tool: 'observability_health',
            timestamp: Date.now(),
            watcher: 'subagent',
            filesWatched: 0,
            linesRead: 0,
            bytesRead: 0,
            parseErrors: 0,
            schemaDrifts: 0,
            lastError: null,
            event: 'discovery_skipped',
          });
        }
        return null;
      }
      return st;
    } catch {
      return null;
    }
  }

  /** Emits a discovery_skipped health event when a file shaped like
   * `agent-*.jsonl` doesn't match AGENT_ID_RE — makes an id-format drift
   * observable instead of a silent stop in subagent token capture. Scoped:
   * once per path. Unfiltered: degraded to once per process, since a
   * per-path Set would otherwise grow without bound across every session on
   * disk in a long-lived --local daemon — the drift signal is preserved,
   * just not per-file. */
  private announceAgentIdMismatch(path: string): void {
    if (this.parentSessionFilter === null) {
      if (this.agentIdMismatchAnnouncedUnfiltered) return;
      this.agentIdMismatchAnnouncedUnfiltered = true;
    } else {
      if (this.agentIdMismatchAnnounced.has(path)) return;
      this.agentIdMismatchAnnounced.add(path);
    }
    this.appendHealth({
      mode: 'observability_health',
      tool: 'observability_health',
      timestamp: Date.now(),
      watcher: 'subagent',
      filesWatched: 0,
      linesRead: 0,
      bytesRead: 0,
      parseErrors: 0,
      schemaDrifts: 0,
      lastError: null,
      event: 'discovery_skipped',
    });
  }

  // -------------------------------------------------------------------------
  // Per-file processing
  // -------------------------------------------------------------------------

  /**
   * Reads up to `maxBytes` past the file's cursor, emits its complete turns and
   * advances the cursor. Returns the bytes read and turns emitted.
   */
  private processFile(
    file: DiscoveredFile,
    maxBytes: number = MAX_BYTES_PER_POLL,
  ): { readonly bytes: number; readonly turns: number } {
    const nothingRead = { bytes: 0, turns: 0 };
    const st = file.stat;
    const cursorPath = this.cursorPath(file.parentSessionId, file.agentId);
    const persisted = this.readCursor(cursorPath);
    // If the canonical copy for this (parentSessionId, agentId) switched project
    // dirs since the last poll (repo rename → newest-mtime copy now wins in
    // dedupeByCursorKey), the persisted byte offset belongs to the OLD file and
    // is meaningless here. Start fresh from the top of the new file.
    const switchedFile = persisted.path !== undefined && persisted.path !== file.path;
    const startCursor: CursorState = switchedFile
      ? { bytePos: 0, partialLine: '', path: file.path }
      : persisted;
    if (switchedFile) this.partialByPath.delete(file.path);

    if (startCursor.bytePos >= st.size) {
      if (!this.consumedBytesByPath.has(file.path)) this.probeTail(file.path, st.size);
      this.consumedBytesByPath.set(file.path, startCursor.bytePos);
      return nothingRead;
    }

    const remaining = st.size - startCursor.bytePos;
    const toRead = Math.min(remaining, maxBytes);
    let buf: Buffer;
    let actuallyRead = 0;
    let fd: number | null = null;
    try {
      fd = openSync(file.path, 'r');
      buf = Buffer.allocUnsafe(toRead);
      actuallyRead = readSync(fd, buf, 0, toRead, startCursor.bytePos);
      this.errorWarning.succeeded(file.path);
    } catch (err) {
      this.recordError(err, file.path);
      this.consumedBytesByPath.delete(file.path);
      if (fd !== null) {
        try {
          closeSync(fd);
        } catch {
          /* ignore */
        }
      }
      return nothingRead;
    } finally {
      if (fd !== null) {
        try {
          closeSync(fd);
        } catch {
          /* ignore */
        }
      }
    }
    if (actuallyRead === 0) {
      this.consumedBytesByPath.set(file.path, startCursor.bytePos);
      return nothingRead;
    }

    let decoder = this.decoderByPath.get(file.path);
    if (decoder === undefined) {
      decoder = new StringDecoder('utf-8');
      this.decoderByPath.set(file.path, decoder);
    }
    const chunk = decoder.write(buf.subarray(0, actuallyRead));

    // Carry over any partial-line content from the previous poll. The in-memory
    // map is the fast path; on a cold start (e.g. after restart) we fall back to
    // the partial persisted alongside the byte cursor.
    const carried = this.partialByPath.get(file.path) ?? startCursor.partialLine;
    const combined = carried + chunk;

    // The byte cursor ALWAYS advances by the bytes we just read from the file —
    // those bytes are now folded into `combined` and must never be re-read.
    // (The previous implementation only advanced to the last newline, which
    // froze the cursor whenever a single line exceeded MAX_BYTES_PER_POLL and
    // caused `partialByPath` to grow without bound — the OOM root cause. It also
    // double-counted the partial region, prepending bytes that the cursor had
    // already advanced past.)
    const nextBytePos = startCursor.bytePos + actuallyRead;

    // Split into complete lines (terminated by '\n') and a trailing remainder.
    const lastNewline = combined.lastIndexOf('\n');
    let lines: string[] = [];
    let newPartial = combined;
    if (lastNewline >= 0) {
      lines = combined.slice(0, lastNewline).split('\n');
      newPartial = combined.slice(lastNewline + 1);
    }

    // Bound the retained partial. A remainder larger than MAX_PARTIAL_LINE_BYTES
    // is not a line we will ever be able to parse (a line that big is corrupt or
    // pathological); drop it so the partial can't accumulate across polls. The
    // cursor has already advanced past these bytes, so we make forward progress
    // and never revisit them.
    let droppedOversized = false;
    let parseErrors = 0;
    if (newPartial.length > MAX_PARTIAL_LINE_BYTES) {
      droppedOversized = true;
      newPartial = '';
      parseErrors += 1;
    }

    // Health counters and schema-drift events wait until the read is committed,
    // so a read that is redone counts once.
    const sidecar = lines.length > 0 ? this.readSidecar(file.path) : {};
    const turns: Array<ParsedAssistantTurn & { readonly event: SubagentTokenEvent }> = [];
    let linesRead = 0;
    for (const line of lines) {
      if (!line) continue;
      linesRead += 1;
      const { parsed, invalidJson } = this.tryParseLine(line);
      if (invalidJson) parseErrors += 1;
      if (parsed === null) continue;

      const event: SubagentTokenEvent = {
        mode: 'subagent_token',
        tool: 'subagent',
        timestamp: parsed.timestampMs,
        sessionId: file.parentSessionId,
        agentId: file.agentId,
        workflowRunId: file.workflowRunId,
        messageId: parsed.messageId,
        turnUuid: parsed.turnUuid,
        model: parsed.model,
        inputTokens: parsed.inputTokens,
        outputTokens: parsed.outputTokens,
        cacheReadTokens: parsed.cacheReadTokens,
        cacheCreationTokens: parsed.cacheCreationTokens,
        ...(parsed.cacheCreation1hTokens > 0 && {
          cacheCreation1hTokens: parsed.cacheCreation1hTokens,
        }),
        reasoningTokens: parsed.reasoningTokens,
        stopReason: parsed.stopReason,
        schemaFingerprint: parsed.usageKeysFingerprint,
        toolUseIds: parsed.toolUseIds,
        ...sidecar,
      };
      turns.push({ ...parsed, event });
    }

    // Deliver the turns, then persist the advanced cursor plus the (bounded)
    // trailing partial so a restart resumes exactly where we left off. If
    // either fails, the next read starts from this read's start again: the
    // ledger refuses the turns already buffered, and onTurnRead hears of them
    // only from the redo. Keeping this read's partial would prepend it to the
    // same bytes. The decoder, which holds this read's trailing bytes, is reset
    // as on a restart, and the mirror is dropped as on a failed read, leaving
    // the file to the next poll.
    try {
      this.ledger.deliver(file.parentSessionId, turns, ({ event }) =>
        this.appendToParentBuffer(file.parentSessionId, event),
      );
      this.writeCursor(cursorPath, nextBytePos, newPartial, file.path);
    } catch (err) {
      this.recordError(err, file.path, this.retryWarning);
      this.decoderByPath.delete(file.path);
      this.consumedBytesByPath.delete(file.path);
      return nothingRead;
    }
    this.retryWarning.succeeded(file.path);
    this.bytesRead += actuallyRead;
    this.linesRead += linesRead;
    this.parseErrors += parseErrors;
    for (const turn of turns) {
      this.handleSchemaFingerprint('usage_keys', turn.usageKeysFingerprint, file.workflowRunId);
      this.handleSchemaFingerprint(
        'content_block_types',
        turn.contentBlockTypesFingerprint,
        file.workflowRunId,
      );
      this.notifyTurnRead(turn.event);
    }
    // Keep the in-memory mirror in sync; when the partial is empty, drop the
    // key entirely so a fully-consumed file leaves no residual entry in the map.
    this.consumedBytesByPath.set(file.path, nextBytePos);
    const lastLine = lastNonEmpty(lines);
    if (lastLine !== undefined) {
      if (nextBytePos >= st.size) this.tailKindByPath.set(file.path, this.tailKind(lastLine));
      else this.tailKindByPath.delete(file.path);
    }
    if (newPartial.length > 0) {
      this.partialByPath.set(file.path, newPartial);
    } else {
      this.partialByPath.delete(file.path);
    }

    if (droppedOversized) {
      this.appendHealth({
        mode: 'observability_health',
        tool: 'observability_health',
        timestamp: Date.now(),
        watcher: 'subagent',
        filesWatched: this.filesWatched,
        linesRead: this.linesRead,
        bytesRead: this.bytesRead,
        parseErrors: this.parseErrors,
        schemaDrifts: this.schemaDrifts,
        lastError: this.lastError,
        event: 'oversized_line_dropped',
      });
    }
    return { bytes: actuallyRead, turns: turns.length };
  }

  private notifyTurnRead(event: SubagentTokenEvent): void {
    if (this.onTurnRead === undefined) return;
    try {
      this.onTurnRead(event);
      this.errorWarning.succeeded('onTurnRead');
    } catch (err) {
      this.recordError(err, 'onTurnRead');
    }
  }

  /**
   * Drop in-memory partial-line state for files that are no longer discovered
   * (e.g. session directory removed, file aged past the discovery window). This
   * keeps `partialByPath` bounded by the live file set rather than the
   * all-time-seen file set. The persisted cursor file is left untouched — if the
   * file reappears, we resume from it.
   */
  private evictStalePartials(files: DiscoveredFile[]): void {
    if (
      this.partialByPath.size === 0 &&
      this.decoderByPath.size === 0 &&
      this.sidecarByPath.size === 0 &&
      this.consumedBytesByPath.size === 0 &&
      this.tailKindByPath.size === 0
    ) {
      return;
    }
    const live = new Set<string>();
    for (const f of files) live.add(f.path);
    for (const path of this.partialByPath.keys()) {
      if (!live.has(path)) this.partialByPath.delete(path);
    }
    for (const path of this.decoderByPath.keys()) {
      if (!live.has(path)) this.decoderByPath.delete(path);
    }
    for (const path of this.sidecarByPath.keys()) {
      if (!live.has(path)) this.sidecarByPath.delete(path);
    }
    for (const path of this.consumedBytesByPath.keys()) {
      if (!live.has(path)) this.consumedBytesByPath.delete(path);
    }
    for (const path of this.tailKindByPath.keys()) {
      if (!live.has(path)) this.tailKindByPath.delete(path);
    }
  }

  /**
   * Reads `agentType` and the spawning call's `toolUseId` from the transcript's
   * `agent-<id>.meta.json` sidecar.
   * Claude Code writes that sidecar when it spawns the subagent (its birth
   * time matches the transcript's first line in observed 2.1.284 data), so the
   * type is available while the subagent runs, well before the parent's
   * `Agent` PostToolUse. Only those two are taken; the sidecar's other fields
   * (`description`, `name`, ...) are never read into events.
   */
  private readSidecar(transcriptPath: string): SubagentSidecar {
    const cached = this.sidecarByPath.get(transcriptPath);
    if (cached !== undefined) return cached;
    const metaPath = transcriptPath.replace(/\.jsonl$/, '.meta.json');
    let sidecar: SubagentSidecar = {};
    let fd: number | undefined;
    try {
      fd = openSync(metaPath, 'r');
      // One byte past the ceiling tells an oversized file apart from one
      // exactly at it, without trusting a stat that could race a writer.
      const buf = Buffer.alloc(MAX_META_SIDECAR_BYTES + 1);
      const bytesRead = readSync(fd, buf, 0, buf.length, 0);
      if (bytesRead > MAX_META_SIDECAR_BYTES) return {};
      const parsed: unknown = JSON.parse(buf.toString('utf-8', 0, bytesRead));
      if (parsed !== null && typeof parsed === 'object') {
        const { agentType, toolUseId } = parsed as { agentType?: unknown; toolUseId?: unknown };
        const type = normalizeAgentType(agentType);
        sidecar = {
          ...(type !== undefined && { agentType: type }),
          ...(typeof toolUseId === 'string' &&
            toolUseId.length > 0 && { spawnToolUseId: toolUseId }),
        };
      }
    } catch {
      return {}; // absent (older Claude Code or not yet written) or malformed
    } finally {
      if (fd !== undefined) {
        try {
          closeSync(fd);
        } catch {
          /* best-effort close */
        }
      }
    }
    if (Object.keys(sidecar).length > 0) this.sidecarByPath.set(transcriptPath, sidecar);
    return sidecar;
  }

  /** How a transcript whose last complete line is `line` stands. */
  private tailKind(line: string): TailKind {
    const { parsed } = this.tryParseLine(line);
    if (parsed !== null) {
      return parsed.stopReason === 'end_turn' && parsed.toolUseIds.length === 0 ? 'final' : 'open';
    }
    try {
      const entry: unknown = JSON.parse(line);
      if (
        typeof entry === 'object' &&
        entry !== null &&
        (entry as { type?: unknown }).type === 'user'
      ) {
        return 'reply-owed';
      }
    } catch {
      /* not JSON, so not a reply owed */
    }
    return 'open';
  }

  /**
   * Learns how a transcript the cursor already sits at the end of (after a
   * restart, or one the poll first meets fully read) ended, from its last
   * TAIL_PROBE_BYTES. A last line longer than that leaves it unknown.
   */
  private probeTail(path: string, size: number): void {
    if (size <= 0) return;
    let fd: number | null = null;
    try {
      fd = openSync(path, 'r');
      const length = Math.min(size, TAIL_PROBE_BYTES);
      const buf = Buffer.allocUnsafe(length);
      const read = readSync(fd, buf, 0, length, size - length);
      const lines = buf.subarray(0, read).toString('utf-8').split('\n');
      if (length < size) lines.shift();
      lines.pop();
      const lastLine = lastNonEmpty(lines);
      if (lastLine !== undefined) this.tailKindByPath.set(path, this.tailKind(lastLine));
      this.errorWarning.succeeded(`probe:${path}`);
    } catch (err) {
      this.recordError(err, `probe:${path}`);
    } finally {
      if (fd !== null) {
        try {
          closeSync(fd);
        } catch {
          /* ignore */
        }
      }
    }
  }

  /** Parse a JSONL line; `parsed` is non-null only for a valid assistant turn with usage. */
  private tryParseLine(line: string): {
    parsed: ParsedAssistantTurn | null;
    invalidJson: boolean;
  } {
    const { fields, invalidJson } = parseAssistantTurnLine(line);
    const none = { parsed: null, invalidJson };
    if (!fields) return none;

    const model = fields.model;
    if (!model || model === '<synthetic>') return none;
    const messageId = fields.messageId;
    if (!messageId) return none;

    const timestampMs = fields.rawTimestamp ? Date.parse(fields.rawTimestamp) : Date.now();
    if (!Number.isFinite(timestampMs)) return none;

    const parsed: ParsedAssistantTurn = {
      timestampMs,
      undated: !fields.rawTimestamp,
      messageId,
      turnUuid: fields.turnUuid,
      model,
      inputTokens: fields.inputTokens,
      outputTokens: fields.outputTokens,
      cacheReadTokens: fields.cacheReadTokens,
      cacheCreationTokens: fields.cacheCreationTokens,
      cacheCreation1hTokens: fields.cacheCreation1hTokens,
      reasoningTokens: fields.reasoningTokens,
      stopReason: fields.stopReason,
      usageKeysFingerprint: fields.usageKeysFingerprint,
      contentBlockTypesFingerprint: fields.contentBlockTypesFingerprint,
      toolUseIds: fields.toolUseIds,
    };
    return { parsed, invalidJson: false };
  }

  // -------------------------------------------------------------------------
  // Buffer + cursor I/O
  // -------------------------------------------------------------------------

  private cursorPath(parentSessionId: string, agentId: string): string {
    return join(this.storagePath, `.subagent-pos-${parentSessionId}-${agentId}`);
  }

  private readCursor(cursorPath: string): CursorState {
    if (!existsSync(cursorPath)) return { bytePos: 0, partialLine: '' };
    try {
      const raw = readFileSync(cursorPath, 'utf-8').trim();
      const parsed = JSON.parse(raw);
      const bytePos =
        typeof parsed.bytePos === 'number' && parsed.bytePos >= 0 ? parsed.bytePos : 0;
      const partialLine = typeof parsed.partialLine === 'string' ? parsed.partialLine : '';
      const path = typeof parsed.path === 'string' ? parsed.path : undefined;
      return { bytePos, partialLine, path };
    } catch {
      return { bytePos: 0, partialLine: '' };
    }
  }

  private writeCursor(
    cursorPath: string,
    bytePos: number,
    partialLine: string,
    sourcePath: string,
  ): void {
    if (!existsSync(this.storagePath)) {
      mkdirSync(this.storagePath, { recursive: true, mode: 0o700 });
    }
    const dir = dirname(cursorPath);
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true, mode: 0o700 });
    writeFileSync(cursorPath, JSON.stringify({ bytePos, partialLine, path: sourcePath }), {
      mode: 0o600,
    });
  }

  /**
   * Append to the parent's per-session buffer file. Mirrors the path-naming
   * used by `LocalStore` so `HookEventProcessor.poll()` will pick it up.
   */
  private appendToParentBuffer(parentSessionId: string, event: object): void {
    const path = join(this.storagePath, `buffer-${parentSessionId}.jsonl`);
    if (!existsSync(this.storagePath)) {
      mkdirSync(this.storagePath, { recursive: true, mode: 0o700 });
    }
    appendToHookBuffer(path, JSON.stringify(event) + '\n');
  }

  private appendHealth(event: ObservabilityHealthEvent): void {
    // Health rides through the same parent-buffer pipeline so the
    // event-processor's poll picks it up uniformly. When no specific session
    // is in scope we fan out to a shared bucket (`buffer-health.jsonl`) which
    // `drainAllBuffers()` covers via its `buffer-*.jsonl` glob; we use a
    // sessionless name when the watcher is unfiltered.
    // A health event is not retried, so a failure is recorded on its own
    // rather than through the read-retry warning.
    const sessionId = this.parentSessionFilter ?? 'health';
    try {
      this.appendToParentBuffer(sessionId, event);
      this.errorWarning.succeeded('health');
    } catch (err) {
      this.recordError(err, 'health');
    }
  }

  // -------------------------------------------------------------------------
  // Schema-drift sentinels
  // -------------------------------------------------------------------------

  private handleSchemaFingerprint(
    dimension: 'usage_keys' | 'content_block_types' | 'wf_progress_types',
    fingerprint: string,
    workflowRunId: string | null,
  ): void {
    const key = `${dimension}:${fingerprint}`;
    const lastSeen = this.seenFingerprints.get(key);
    const now = Date.now();
    if (lastSeen !== undefined && now - lastSeen < SCHEMA_FINGERPRINT_REEMIT_MS) return;
    this.seenFingerprints.set(key, now);
    this.persistFingerprints();
    if (lastSeen === undefined) {
      this.schemaDrifts += 1;
    }
    this.appendHealth({
      mode: 'observability_health',
      tool: 'observability_health',
      timestamp: now,
      watcher: 'subagent',
      filesWatched: this.filesWatched,
      linesRead: this.linesRead,
      bytesRead: this.bytesRead,
      parseErrors: this.parseErrors,
      schemaDrifts: this.schemaDrifts,
      lastError: this.lastError,
      event: 'schema_drift',
      dimension,
      fingerprint,
      ...(workflowRunId ? { workflowRunId } : {}),
    });
  }

  private loadFingerprints(): void {
    const path = join(this.storagePath, '.schema-fingerprints');
    if (!existsSync(path)) return;
    try {
      const raw = readFileSync(path, 'utf-8');
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object') {
        for (const [k, v] of Object.entries(parsed)) {
          if (typeof v === 'number') this.seenFingerprints.set(k, v);
        }
      }
    } catch {
      /* ignore — corrupt file means a fresh start */
    }
  }

  private persistFingerprints(): void {
    const path = join(this.storagePath, '.schema-fingerprints');
    try {
      if (!existsSync(this.storagePath)) {
        mkdirSync(this.storagePath, { recursive: true, mode: 0o700 });
      }
      // Trim entries older than 24x the re-emission window (24h, since
      // SCHEMA_FINGERPRINT_REEMIT_MS is 1h) so the file does not grow unbounded.
      const now = Date.now();
      const out: Record<string, number> = {};
      for (const [k, v] of this.seenFingerprints) {
        if (now - v < SCHEMA_FINGERPRINT_REEMIT_MS * 24) out[k] = v;
      }
      writeFileSync(path, JSON.stringify(out), { mode: 0o600 });
      this.errorWarning.succeeded(path);
    } catch (err) {
      this.recordError(err, path);
    }
  }

  // -------------------------------------------------------------------------
  // Health emission
  // -------------------------------------------------------------------------

  private emitHealth(): void {
    const event: ObservabilityHealthEvent = {
      mode: 'observability_health',
      tool: 'observability_health',
      timestamp: Date.now(),
      watcher: 'subagent',
      filesWatched: this.filesWatched,
      linesRead: this.linesRead,
      bytesRead: this.bytesRead,
      parseErrors: this.parseErrors,
      schemaDrifts: this.schemaDrifts,
      lastError: this.lastError,
    };
    this.appendHealth(event);
  }

  private maybeRunCostSelfCheck(): void {
    if (!this.costSelfCheck) return;
    const now = Date.now();
    if (now - this.lastCostSelfCheckMs < COST_SELF_CHECK_MS) return;
    this.lastCostSelfCheckMs = now;
    let result: { trackedUsd: number; groundTruthUsd: number };
    try {
      result = this.costSelfCheck();
      this.errorWarning.succeeded('costSelfCheck');
    } catch (err) {
      this.recordError(err, 'costSelfCheck');
      return;
    }
    const denom = Math.max(result.groundTruthUsd, 1e-9);
    const deltaPct = ((result.groundTruthUsd - result.trackedUsd) / denom) * 100;
    this.appendHealth({
      mode: 'observability_health',
      tool: 'observability_health',
      timestamp: now,
      watcher: 'subagent',
      filesWatched: this.filesWatched,
      linesRead: this.linesRead,
      bytesRead: this.bytesRead,
      parseErrors: this.parseErrors,
      schemaDrifts: this.schemaDrifts,
      lastError: this.lastError,
      event: 'cost_self_check',
      costSelfCheckDeltaPct: deltaPct,
    });
  }

  /** Logs through a per-key throttle, so a failure that repeats every poll logs once a minute. */
  private recordError(err: unknown, key: string, throttle = this.errorWarning): void {
    const code = (err as { code?: string }).code ?? 'UNKNOWN';
    const cls = err instanceof Error ? err.constructor.name : 'Error';
    this.lastError = { code: String(code).slice(0, 80), class: String(cls).slice(0, 80) };
    throttle.warn(err, key);
  }
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/**
 * Stable cursor file path computation, exported for tests that want to
 * pre-create cursor state without instantiating the watcher.
 */
export function buildSubagentCursorPath(
  storagePath: string,
  parentSessionId: string,
  agentId: string,
): string {
  return resolve(storagePath, `.subagent-pos-${parentSessionId}-${agentId}`);
}
