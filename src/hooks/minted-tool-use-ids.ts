import { randomUUID } from 'node:crypto';
import {
  closeSync,
  mkdirSync,
  openSync,
  readdirSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, join } from 'node:path';

/**
 * A pre without a toolUseId mints one, and its post takes it back, so the call
 * pairs by id even when different processes drain the two. The queue is a
 * directory next to the buffer with one empty file per minted id, so names
 * sort oldest first:
 *
 * - `<pre ms>.<tool key>.<id>` is open: its pre may still be pending.
 * - `<pre ms>.<tool key>.<id>.<late until ms>` is counted: a processor gave
 *   up waiting and recorded the pre as unpaired, and a late post can still
 *   amend that record until the time in the name.
 * - `<pre ms>.<tool key>.<id>.<done|failed>.<post ms>.<input key>` is
 *   completed: a `PostToolUse` (`done`) or a `PostToolUseFailure` (`failed`)
 *   took the id. The Copilot CLI fires `PostToolUseFailure` after
 *   `PostToolUse` for one call when another hook rewrites its result to
 *   failure, and neither carries a tool id. A failure with the same input
 *   takes the id again, so the call stays one record, within
 *   `FAILURE_AFTER_POST_MS` and until the session's next pre mints an id,
 *   which deletes every completed entry.
 *
 * A post takes the oldest open entry of its tool, else the oldest counted one,
 * the same order in which HookEventProcessor pairs a post without an id. A
 * failure first takes a `done` entry of its tool with its input, and takes a
 * `failed` one, a repeat of its own report, only when nothing else is left.
 */
export const MINTED_IDS_DIR_PREFIX = 'minted-ids-';
const MINTED_ID_PREFIX = 'minted-';
const CLAIM_SUFFIX = '.claimed';

// An open entry this old has no processor that would still pair its post:
// every processor counts a pending pre within 30 minutes.
const OPEN_ENTRY_TTL_MS = 40 * 60_000;
const MAX_LISTINGS = 5;
// Hooks for one call run in order, each up to 30 seconds by default.
export const FAILURE_AFTER_POST_MS = 2 * 60_000;
// Which post completed an entry: a success can still be followed by a failure.
const COMPLETED_BY = { post: 'done', failure: 'failed' } as const;
// Enough of the input to tell two calls apart without hashing a whole file write.
const MAX_INPUT_KEY_CHARS = 64 * 1024;

type EntryState =
  | { readonly kind: 'open' }
  | { readonly kind: 'counted'; readonly lateUntil: number }
  | {
      readonly kind: 'completed';
      readonly by: keyof typeof COMPLETED_BY;
      readonly completedAt: number;
      readonly inputKey: string;
    };

interface Entry {
  readonly name: string;
  readonly mintedAt: number;
  readonly key: string;
  readonly id: string;
  readonly state: EntryState;
}

/** A post's hook event. Only a `PostToolUseFailure` can take a completed entry. */
export interface MintedIdPost {
  readonly failure: boolean;
  readonly input: unknown;
}

export function isMintedToolUseId(id: string): boolean {
  return id.startsWith(MINTED_ID_PREFIX);
}

function mintedIdsDir(bufferPath: string): string {
  return join(dirname(bufferPath), MINTED_IDS_DIR_PREFIX + basename(bufferPath, '.jsonl'));
}

// Two 32-bit FNV-1a hashes with different offsets. A post would otherwise be
// the collector's first use of sha256, whose setup costs about 0.25 ms.
function toolKey(tool: string): string {
  return fnvKey(tool.toLowerCase());
}

// The input comes from a parsed hook payload, so it always serializes.
function inputKey(input: unknown): string {
  const text = JSON.stringify(input) ?? '';
  return fnvKey(`${text.length}:${text.slice(0, MAX_INPUT_KEY_CHARS)}`);
}

function fnvKey(name: string): string {
  let a = 0x811c9dc5;
  let b = 0x01000193;
  for (let i = 0; i < name.length; i++) {
    a = Math.imul(a ^ name.charCodeAt(i), 0x01000193);
    b = Math.imul(b ^ name.charCodeAt(i), 0x01000193);
  }
  return (a >>> 0).toString(16).padStart(8, '0') + (b >>> 0).toString(16).padStart(8, '0');
}

function parseState(rest: readonly string[]): EntryState | undefined {
  if (rest.length === 0) return { kind: 'open' };
  if (rest.length === 1) return { kind: 'counted', lateUntil: Number(rest[0]) };
  const [mark, completedAt, inputKey] = rest;
  if (inputKey === undefined) return undefined;
  const by = mark === COMPLETED_BY.failure ? 'failure' : 'post';
  return { kind: 'completed', by, completedAt: Number(completedAt), inputKey };
}

function parseEntry(name: string): Entry | undefined {
  if (name.endsWith(CLAIM_SUFFIX)) return undefined;
  const [mintedAt, key, id, ...rest] = name.split('.');
  if (key === undefined || id === undefined) return undefined;
  const state = parseState(rest);
  return state && { name, mintedAt: Number(mintedAt), key, id, state };
}

function openName(entry: Entry): string {
  return `${entry.mintedAt}.${entry.key}.${entry.id}`;
}

function listEntries(dir: string): Entry[] | undefined {
  try {
    return readdirSync(dir)
      .sort()
      .flatMap((name) => parseEntry(name) ?? []);
  } catch {
    return undefined;
  }
}

export function mintToolUseId(bufferPath: string, tool: string, at: number): string | undefined {
  const id = MINTED_ID_PREFIX + randomUUID();
  try {
    const dir = mintedIdsDir(bufferPath);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    writeFileSync(join(dir, `${at}.${toolKey(tool)}.${id}`), '', {
      flag: 'wx',
      mode: 0o600,
    });
    // A new call has started, so no failure can follow an earlier one.
    for (const entry of listEntries(dir) ?? []) {
      if (entry.state.kind === 'completed') claim(join(dir, entry.name), unlinkSync);
    }
    return id;
  } catch {
    return undefined;
  }
}

export function takeMintedToolUseId(
  bufferPath: string,
  tool: string,
  at: number,
  post: MintedIdPost,
): string | undefined {
  const dir = mintedIdsDir(bufferPath);
  const key = toolKey(tool);
  const input = inputKey(post.input);
  const mark = COMPLETED_BY[post.failure ? 'failure' : 'post'];
  // A counted entry drops its late window, which only an unpaired pre needs.
  const keep = (entry: Entry) => (path: string) =>
    renameSync(path, join(dir, `${openName(entry)}.${mark}.${at}.${input}`));
  for (let listing = 0; listing < MAX_LISTINGS; listing++) {
    const entries = listEntries(dir)?.filter((entry) => entry.key === key);
    if (entries === undefined) return undefined;
    const followed = (by: keyof typeof COMPLETED_BY) =>
      entries.filter(
        (entry) =>
          post.failure &&
          entry.state.kind === 'completed' &&
          entry.state.by === by &&
          entry.state.inputKey === input,
      );
    const open = entries.filter((entry) => entry.state.kind === 'open');
    const counted = entries.filter((entry) => entry.state.kind === 'counted');
    let contended = false;
    // A call no failure took yet comes first, so a repeated failure is the fallback.
    for (const entry of [...followed('post'), ...open, ...counted, ...followed('failure')]) {
      const expired =
        entry.state.kind === 'open'
          ? at - entry.mintedAt > OPEN_ENTRY_TTL_MS
          : entry.state.kind === 'counted'
            ? at > entry.state.lateUntil
            : at - entry.state.completedAt > FAILURE_AFTER_POST_MS;
      const act = expired ? unlinkSync : keep(entry);
      if (!claim(join(dir, entry.name), act)) {
        contended = true;
        continue;
      }
      if (!expired) return entry.id;
    }
    if (!contended) return undefined;
  }
  return undefined;
}

/**
 * Marks an open entry counted once a processor records its pre as unpaired, so
 * a later post takes it only when no open entry of its tool is left. An entry a
 * post already took is left alone: that post amends the record.
 */
export function countMintedToolUseId(bufferPath: string, id: string, lateUntil: number): void {
  const dir = mintedIdsDir(bufferPath);
  const entry = listEntries(dir)?.find((e) => e.id === id && e.state.kind === 'open');
  if (entry === undefined) return;
  const path = join(dir, entry.name);
  claim(path, () => renameSync(path, `${path}.${lateUntil}`));
}

// Two hooks can both see an unlink of one name succeed on APFS, so the
// exclusive create of a claim file decides who acts on an entry, and the
// entry is gone before the claim is.
function claim(entry: string, act: (entry: string) => void): boolean {
  const claimPath = entry + CLAIM_SUFFIX;
  try {
    closeSync(openSync(claimPath, 'wx', 0o600));
  } catch {
    return false;
  }
  try {
    act(entry);
    return true;
  } catch {
    return false;
  } finally {
    try {
      unlinkSync(claimPath);
    } catch {
      // A claim file left behind only makes later takes skip its entry.
    }
  }
}
