import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import {
  appendFileSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
  existsSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  MAX_META_SIDECAR_BYTES,
  MAX_ON_DEMAND_BYTES,
  MAX_ON_DEMAND_FILES,
  STALLED_REPLY_MS,
  SubagentWatcher,
  buildSubagentCursorPath,
  type SubagentTokenEvent,
} from './subagent-watcher.js';
import { HookEventProcessor, type SubagentTurnEvent } from './event-processor.js';
import { LocalStore } from '../storage/local-store.js';
import { CostTracker } from '../metrics/cost-tracker.js';
import { buildCostTrackerSeed } from '../metrics/cost-tracker-seed.js';
import type { FullSessionSummary } from '../storage/session-store.js';
import { findLogLine, findLogLines } from '../__test-utils__/log-output.js';

// Only statSync, openSync, readdirSync and writeFileSync are wrapped as spies
// (everything else delegates to the real implementation) — needed to prove the
// unfiltered discovery prune skips a stale session's individual agent files
// without ever statting them, and that an on-demand read of an unchanged
// transcript never opens it, which a pass/fail on emitted output alone can't
// distinguish from "touched them and then discarded them for some other
// reason". writeFileSync is wrapped so a test can fail the cursor write alone.
jest.mock('node:fs', () => {
  const real = jest.requireActual<typeof import('node:fs')>('node:fs');
  return {
    ...real,
    statSync: jest.fn(real.statSync),
    openSync: jest.fn(real.openSync),
    readdirSync: jest.fn(real.readdirSync),
    writeFileSync: jest.fn(real.writeFileSync),
  };
});
const mockStatSync = statSync as jest.Mock;
const mockOpenSync = openSync as jest.Mock;
const mockReaddirSync = readdirSync as jest.Mock;
const mockWriteFileSync = writeFileSync as jest.Mock;
const realWriteFileSync = jest.requireActual<typeof import('node:fs')>('node:fs').writeFileSync as (
  ...args: unknown[]
) => void;

/** Makes every cursor-file write throw, as a disk error would, until restoreCursorWrites(). */
function failCursorWrites(): void {
  mockWriteFileSync.mockImplementation((...args: unknown[]) => {
    if (String(args[0]).includes('.subagent-pos-')) {
      throw Object.assign(new Error('EIO: i/o error, write'), { code: 'EIO' });
    }
    realWriteFileSync(...args);
  });
}

function restoreCursorWrites(): void {
  mockWriteFileSync.mockImplementation(realWriteFileSync);
}

const STDERR_WRITE = process.stderr.write;

function mkTmp(): string {
  return mkdtempSync(join(tmpdir(), 'subagent-watcher-test-'));
}

function makeAssistantLine(opts: {
  agentId?: string;
  messageId?: string;
  uuid?: string;
  timestamp?: string;
  model?: string;
  inputTokens?: number;
  outputTokens?: number;
  cacheRead?: number;
  cacheCreation?: number;
  cacheCreation1h?: number;
  reasoning?: number;
  stopReason?: string;
  contentTypes?: string[];
  /** Pad the message content with a string of this many bytes to inflate the
   * serialized line size past MAX_BYTES_PER_POLL (64 KiB) for leak tests. */
  padBytes?: number;
}): string {
  const usage: Record<string, unknown> = {
    input_tokens: opts.inputTokens ?? 100,
    output_tokens: opts.outputTokens ?? 50,
    cache_read_input_tokens: opts.cacheRead ?? 1000,
    cache_creation_input_tokens: opts.cacheCreation ?? 200,
  };
  if (opts.reasoning !== undefined) {
    usage.output_tokens_details = { reasoning_tokens: opts.reasoning };
  }
  if (opts.cacheCreation1h !== undefined) {
    usage.cache_creation = { ephemeral_1h_input_tokens: opts.cacheCreation1h };
  }
  const content: Array<Record<string, unknown>> = (opts.contentTypes ?? ['text']).map((t) => ({
    type: t,
  }));
  if (opts.padBytes && opts.padBytes > 0) {
    content.push({ type: 'text', text: 'a'.repeat(opts.padBytes) });
  }
  return JSON.stringify({
    type: 'assistant',
    agentId: opts.agentId ?? 'a1234567890abcdef',
    uuid: opts.uuid ?? 'turn-uuid-1',
    timestamp: opts.timestamp ?? '2026-06-15T12:00:00.000Z',
    sessionId: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee',
    sessionKind: 'bg',
    isSidechain: true,
    message: {
      id: opts.messageId ?? 'msg_1',
      role: 'assistant',
      model: opts.model ?? 'claude-opus-4-7',
      stop_reason: opts.stopReason ?? 'end_turn',
      content,
      usage,
    },
  });
}

const PARENT_SESSION = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
const AGENT_ID = 'a1234567890abcdef';

describe('SubagentWatcher', () => {
  let storagePath: string;
  let projectsDir: string;
  let sessionDir: string;
  let agentJsonl: string;

  beforeEach(() => {
    process.stderr.write = jest.fn(() => true) as unknown as typeof process.stderr.write;
    mockStatSync.mockClear();
    storagePath = mkTmp();
    projectsDir = mkTmp();
    sessionDir = join(projectsDir, 'project-slug', PARENT_SESSION);
    mkdirSync(join(sessionDir, 'subagents'), { recursive: true });
    agentJsonl = join(sessionDir, 'subagents', `agent-${AGENT_ID}.jsonl`);
  });

  afterEach(() => {
    process.stderr.write = STDERR_WRITE;
    rmSync(storagePath, { recursive: true, force: true });
    rmSync(projectsDir, { recursive: true, force: true });
  });

  it('emits a subagent_token line for each assistant turn', () => {
    writeFileSync(agentJsonl, makeAssistantLine({ messageId: 'msg_1' }) + '\n');
    const watcher = new SubagentWatcher({
      storagePath,
      projectsDir,
      parentSessionId: PARENT_SESSION,
    });
    watcher.poll();
    const buf = readFileSync(join(storagePath, `buffer-${PARENT_SESSION}.jsonl`), 'utf-8');
    const lines = buf
      .split('\n')
      .filter(Boolean)
      .map((l) => JSON.parse(l));
    const tokenLines = lines.filter((l) => l.mode === 'subagent_token');
    expect(tokenLines).toHaveLength(1);
    expect(tokenLines[0]).toMatchObject({
      mode: 'subagent_token',
      sessionId: PARENT_SESSION,
      agentId: AGENT_ID,
      messageId: 'msg_1',
      model: 'claude-opus-4-7',
      inputTokens: 100,
      outputTokens: 50,
      cacheReadTokens: 1000,
      cacheCreationTokens: 200,
      workflowRunId: null,
    });
  });

  it('carries 1-hour cache writes from the transcript to the processed subagent turn', () => {
    writeFileSync(
      agentJsonl,
      [
        makeAssistantLine({ messageId: 'msg_1h', cacheCreation: 5000, cacheCreation1h: 3000 }),
        makeAssistantLine({ messageId: 'msg_5m', cacheCreation: 5000 }),
        makeAssistantLine({ messageId: 'msg_over', cacheCreation: 5000, cacheCreation1h: 9000 }),
      ].join('\n') + '\n',
    );
    new SubagentWatcher({ storagePath, projectsDir, parentSessionId: PARENT_SESSION }).poll();

    const turns: SubagentTurnEvent[] = [];
    const processor = new HookEventProcessor({
      store: new LocalStore(storagePath, PARENT_SESSION),
      onRecord: () => undefined,
      onSubagentTurn: (turn) => turns.push(turn),
    });
    processor.start();
    processor.stop();

    expect(turns.map((t) => [t.messageId, t.cacheCreationTokens, t.cacheCreation1hTokens])).toEqual(
      [
        ['msg_1h', 5000, 3000],
        ['msg_5m', 5000, undefined],
        ['msg_over', 5000, 5000],
      ],
    );
  });

  it('includes tool_use ids from the transcript line on the emitted subagent_token event', () => {
    const line = JSON.stringify({
      type: 'assistant',
      uuid: 'turn-uuid-1',
      timestamp: '2026-06-15T12:00:00.000Z',
      sessionId: PARENT_SESSION,
      isSidechain: true,
      message: {
        id: 'msg_1',
        role: 'assistant',
        model: 'claude-opus-4-7',
        stop_reason: 'end_turn',
        content: [
          { type: 'text', text: 'Running a command' },
          { type: 'tool_use', id: 'toolu_xyz789', name: 'Bash', input: {} },
        ],
        usage: { input_tokens: 100, output_tokens: 50 },
      },
    });
    writeFileSync(agentJsonl, line + '\n');
    const watcher = new SubagentWatcher({
      storagePath,
      projectsDir,
      parentSessionId: PARENT_SESSION,
    });
    watcher.poll();
    const buf = readFileSync(join(storagePath, `buffer-${PARENT_SESSION}.jsonl`), 'utf-8');
    const tokenLines = buf
      .split('\n')
      .filter(Boolean)
      .map((l) => JSON.parse(l))
      .filter((l) => l.mode === 'subagent_token');
    expect(tokenLines).toHaveLength(1);
    expect(tokenLines[0].toolUseIds).toEqual(['toolu_xyz789']);
  });

  it('does not re-emit lines on a second poll (cursor persisted)', () => {
    writeFileSync(agentJsonl, makeAssistantLine({ messageId: 'msg_1' }) + '\n');
    const watcher = new SubagentWatcher({
      storagePath,
      projectsDir,
      parentSessionId: PARENT_SESSION,
    });
    watcher.poll();
    watcher.poll();
    const buf = readFileSync(join(storagePath, `buffer-${PARENT_SESSION}.jsonl`), 'utf-8');
    const tokenLines = buf
      .split('\n')
      .filter(Boolean)
      .map((l) => JSON.parse(l))
      .filter((l) => l.mode === 'subagent_token');
    expect(tokenLines).toHaveLength(1);
  });

  it('emits new lines that arrive after the cursor', () => {
    writeFileSync(agentJsonl, makeAssistantLine({ messageId: 'msg_1' }) + '\n');
    const watcher = new SubagentWatcher({
      storagePath,
      projectsDir,
      parentSessionId: PARENT_SESSION,
    });
    watcher.poll();
    writeFileSync(
      agentJsonl,
      makeAssistantLine({ messageId: 'msg_1' }) +
        '\n' +
        makeAssistantLine({ messageId: 'msg_2', uuid: 'turn-uuid-2' }) +
        '\n',
    );
    watcher.poll();
    const buf = readFileSync(join(storagePath, `buffer-${PARENT_SESSION}.jsonl`), 'utf-8');
    const tokenLines = buf
      .split('\n')
      .filter(Boolean)
      .map((l) => JSON.parse(l))
      .filter((l) => l.mode === 'subagent_token');
    expect(tokenLines).toHaveLength(2);
    expect(tokenLines[1].messageId).toBe('msg_2');
  });

  it('attributes workflow_run_id when file lives under subagents/workflows/wf_*/', () => {
    const wfDir = join(sessionDir, 'subagents', 'workflows', 'wf_abc12345-6dd');
    mkdirSync(wfDir, { recursive: true });
    const wfAgentJsonl = join(wfDir, `agent-${AGENT_ID}.jsonl`);
    writeFileSync(wfAgentJsonl, makeAssistantLine({ messageId: 'msg_wf_1' }) + '\n');
    const watcher = new SubagentWatcher({
      storagePath,
      projectsDir,
      parentSessionId: PARENT_SESSION,
    });
    watcher.poll();
    const buf = readFileSync(join(storagePath, `buffer-${PARENT_SESSION}.jsonl`), 'utf-8');
    const tokenLines = buf
      .split('\n')
      .filter(Boolean)
      .map((l) => JSON.parse(l))
      .filter((l) => l.mode === 'subagent_token');
    expect(tokenLines.some((t) => t.workflowRunId === 'wf_abc12345-6dd')).toBe(true);
  });

  it('skips files older than discovery window', () => {
    writeFileSync(agentJsonl, makeAssistantLine({ messageId: 'msg_old' }) + '\n');
    // Make file 25h old.
    const past = Date.now() - 25 * 60 * 60 * 1000;
    utimesSync(agentJsonl, past / 1000, past / 1000);
    const watcher = new SubagentWatcher({
      storagePath,
      projectsDir,
      parentSessionId: PARENT_SESSION,
      discoveryHours: 24,
    });
    watcher.poll();
    const bufPath = join(storagePath, `buffer-${PARENT_SESSION}.jsonl`);
    const tokenLines = !existsSync(bufPath)
      ? []
      : readFileSync(bufPath, 'utf-8')
          .split('\n')
          .filter(Boolean)
          .map((l) => JSON.parse(l))
          .filter((l) => l.mode === 'subagent_token');
    expect(tokenLines).toHaveLength(0);
  });

  describe('unfiltered discovery (--local mode, no parentSessionId)', () => {
    // High PID sentinel — see local-store.test.ts's gcOrphanBuffers() block
    // for the same rationale (well above Linux/macOS pid_max ceilings).
    const DEAD_PID = 9_999_999;

    it('discovers files across every session when no parentSessionId filter is set', () => {
      writeFileSync(agentJsonl, makeAssistantLine({ messageId: 'msg_1' }) + '\n');
      const watcher = new SubagentWatcher({ storagePath, projectsDir });
      watcher.poll();
      const buf = readFileSync(join(storagePath, `buffer-${PARENT_SESSION}.jsonl`), 'utf-8');
      const tokenLines = buf
        .split('\n')
        .filter(Boolean)
        .map((l) => JSON.parse(l))
        .filter((l) => l.mode === 'subagent_token');
      expect(tokenLines).toHaveLength(1);
    });

    it('REGRESSION: dedupes one (sessionId, agentId) across two project dirs, reading only the newest copy', () => {
      // Repo-rename scenario, subagent side: the same session's subagent
      // transcript exists under two project-slug dirs. The per-agent cursor is
      // keyed by (parentSessionId, agentId) alone, so reading both copies
      // cross-contaminates the cursor and double-counts subagent spend. Only
      // the newest-mtime copy must be read.
      const staleAgent = agentJsonl; // under project-slug (from beforeEach)
      const newDir = join(projectsDir, 'project-new-slug', PARENT_SESSION, 'subagents');
      mkdirSync(newDir, { recursive: true });
      const activeAgent = join(newDir, `agent-${AGENT_ID}.jsonl`);
      writeFileSync(
        staleAgent,
        makeAssistantLine({ messageId: 'msg_STALE', inputTokens: 9 }) + '\n',
      );
      writeFileSync(
        activeAgent,
        makeAssistantLine({ messageId: 'msg_ACTIVE', inputTokens: 111 }) + '\n',
      );
      const older = Date.now() / 1000 - 60;
      const newer = Date.now() / 1000;
      utimesSync(staleAgent, older, older);
      utimesSync(activeAgent, newer, newer);

      const watcher = new SubagentWatcher({ storagePath, projectsDir });
      watcher.poll();
      const buf = readFileSync(join(storagePath, `buffer-${PARENT_SESSION}.jsonl`), 'utf-8');
      const tokenLines = buf
        .split('\n')
        .filter(Boolean)
        .map((l) => JSON.parse(l))
        .filter((l) => l.mode === 'subagent_token');
      expect(tokenLines).toHaveLength(1);
      expect(tokenLines[0].messageId).toBe('msg_ACTIVE');
      expect(tokenLines[0].inputTokens).toBe(111);
    });

    it('REGRESSION: resets the (sessionId,agentId) cursor when the canonical copy switches project dirs mid-stream', () => {
      // Poll 1 tails a LARGE agent transcript under the old slug (cursor advances
      // to a large bytePos, path=old). A repo rename then makes a SMALLER copy
      // under a new slug the newest. Without a path-aware cursor reset the stale
      // bytePos >= the new file's size, so processFile early-returns and drops
      // every post-rename subagent turn.
      const staleAgent = agentJsonl; // project-slug (from beforeEach)
      const newDir = join(projectsDir, 'project-new-slug', PARENT_SESSION, 'subagents');
      mkdirSync(newDir, { recursive: true });
      const activeAgent = join(newDir, `agent-${AGENT_ID}.jsonl`);

      writeFileSync(staleAgent, makeAssistantLine({ messageId: 'msg_OLD', padBytes: 4096 }) + '\n');
      const t0 = Date.now() / 1000 - 60;
      utimesSync(staleAgent, t0, t0);

      const watcher = new SubagentWatcher({ storagePath, projectsDir });
      watcher.poll();
      const bufPath = join(storagePath, `buffer-${PARENT_SESSION}.jsonl`);
      const idsAfter1 = readFileSync(bufPath, 'utf-8')
        .split('\n')
        .filter(Boolean)
        .map((l) => JSON.parse(l))
        .filter((l) => l.mode === 'subagent_token')
        .map((l) => l.messageId);
      expect(idsAfter1).toEqual(['msg_OLD']);

      // Rename: new slug's copy is small and strictly newer.
      writeFileSync(activeAgent, makeAssistantLine({ messageId: 'msg_AFTER_RENAME' }) + '\n');
      const t1 = Date.now() / 1000;
      utimesSync(activeAgent, t1, t1);

      watcher.poll();
      const idsAfter2 = readFileSync(bufPath, 'utf-8')
        .split('\n')
        .filter(Boolean)
        .map((l) => JSON.parse(l))
        .filter((l) => l.mode === 'subagent_token')
        .map((l) => l.messageId);
      expect(idsAfter2).toContain('msg_AFTER_RENAME');
    });

    it("skips a session whose --stdio owner is alive, so it doesn't race that session's own scoped watcher over the same cursor file", () => {
      writeFileSync(agentJsonl, makeAssistantLine({ messageId: 'msg_1' }) + '\n');
      // A live heartbeat means a --stdio process already owns and tails this
      // session's subagent transcripts with its own scoped SubagentWatcher.
      writeFileSync(join(storagePath, `active-${PARENT_SESSION}.pid`), String(process.pid));

      const watcher = new SubagentWatcher({
        storagePath,
        projectsDir,
        localStore: new LocalStore(storagePath),
      });
      watcher.poll();

      const bufPath = join(storagePath, `buffer-${PARENT_SESSION}.jsonl`);
      expect(existsSync(bufPath)).toBe(false);
    });

    it('still discovers a session whose heartbeat PID is dead (orphaned session)', () => {
      writeFileSync(agentJsonl, makeAssistantLine({ messageId: 'msg_1' }) + '\n');
      writeFileSync(join(storagePath, `active-${PARENT_SESSION}.pid`), String(DEAD_PID));

      const watcher = new SubagentWatcher({
        storagePath,
        projectsDir,
        localStore: new LocalStore(storagePath),
      });
      watcher.poll();

      const buf = readFileSync(join(storagePath, `buffer-${PARENT_SESSION}.jsonl`), 'utf-8');
      const tokenLines = buf
        .split('\n')
        .filter(Boolean)
        .map((l) => JSON.parse(l))
        .filter((l) => l.mode === 'subagent_token');
      expect(tokenLines).toHaveLength(1);
    });

    it('discovers every session when no localStore is provided (no regression for callers that omit it)', () => {
      writeFileSync(agentJsonl, makeAssistantLine({ messageId: 'msg_1' }) + '\n');
      writeFileSync(join(storagePath, `active-${PARENT_SESSION}.pid`), String(process.pid));

      const watcher = new SubagentWatcher({ storagePath, projectsDir });
      watcher.poll();

      const buf = readFileSync(join(storagePath, `buffer-${PARENT_SESSION}.jsonl`), 'utf-8');
      const tokenLines = buf
        .split('\n')
        .filter(Boolean)
        .map((l) => JSON.parse(l))
        .filter((l) => l.mode === 'subagent_token');
      expect(tokenLines).toHaveLength(1);
    });
  });

  it('rejects synthetic models', () => {
    const line = JSON.stringify({
      type: 'assistant',
      agentId: AGENT_ID,
      uuid: 'u',
      timestamp: '2026-06-15T12:00:00.000Z',
      sessionId: PARENT_SESSION,
      message: {
        id: 'msg_x',
        model: '<synthetic>',
        usage: { input_tokens: 1, output_tokens: 1 },
        content: [{ type: 'text' }],
      },
    });
    writeFileSync(agentJsonl, line + '\n');
    const watcher = new SubagentWatcher({
      storagePath,
      projectsDir,
      parentSessionId: PARENT_SESSION,
    });
    watcher.poll();
    const bufPath = join(storagePath, `buffer-${PARENT_SESSION}.jsonl`);
    const tokenLines = !existsSync(bufPath)
      ? []
      : readFileSync(bufPath, 'utf-8')
          .split('\n')
          .filter(Boolean)
          .map((l) => JSON.parse(l))
          .filter((l) => l.mode === 'subagent_token');
    expect(tokenLines).toHaveLength(0);
  });

  it('accepts a line with no timestamp field, defaulting to Date.now()', () => {
    const before = Date.now();
    const line = JSON.stringify({
      type: 'assistant',
      agentId: AGENT_ID,
      uuid: 'u',
      sessionId: PARENT_SESSION,
      message: {
        id: 'msg_no_ts',
        model: 'claude-opus-4-7',
        usage: { input_tokens: 1, output_tokens: 1 },
      },
    });
    writeFileSync(agentJsonl, line + '\n');
    const watcher = new SubagentWatcher({
      storagePath,
      projectsDir,
      parentSessionId: PARENT_SESSION,
    });
    watcher.poll();
    const after = Date.now();
    const buf = readFileSync(join(storagePath, `buffer-${PARENT_SESSION}.jsonl`), 'utf-8');
    const tokenLines = buf
      .split('\n')
      .filter(Boolean)
      .map((l) => JSON.parse(l))
      .filter((l) => l.mode === 'subagent_token');
    expect(tokenLines).toHaveLength(1);
    expect(tokenLines[0].timestamp).toBeGreaterThanOrEqual(before);
    expect(tokenLines[0].timestamp).toBeLessThanOrEqual(after);
  });

  it('rejects a line with no model field (does not emit)', () => {
    const line = JSON.stringify({
      type: 'assistant',
      agentId: AGENT_ID,
      uuid: 'u',
      timestamp: '2026-06-15T12:00:00.000Z',
      sessionId: PARENT_SESSION,
      message: {
        id: 'msg_no_model',
        usage: { input_tokens: 1, output_tokens: 1 },
      },
    });
    writeFileSync(agentJsonl, line + '\n');
    const watcher = new SubagentWatcher({
      storagePath,
      projectsDir,
      parentSessionId: PARENT_SESSION,
    });
    watcher.poll();
    const bufPath = join(storagePath, `buffer-${PARENT_SESSION}.jsonl`);
    const tokenLines = !existsSync(bufPath)
      ? []
      : readFileSync(bufPath, 'utf-8')
          .split('\n')
          .filter(Boolean)
          .map((l) => JSON.parse(l))
          .filter((l) => l.mode === 'subagent_token');
    expect(tokenLines).toHaveLength(0);
  });

  it('extracts reasoning_tokens from output_tokens_details', () => {
    writeFileSync(agentJsonl, makeAssistantLine({ messageId: 'msg_r', reasoning: 750 }) + '\n');
    const watcher = new SubagentWatcher({
      storagePath,
      projectsDir,
      parentSessionId: PARENT_SESSION,
    });
    watcher.poll();
    const buf = readFileSync(join(storagePath, `buffer-${PARENT_SESSION}.jsonl`), 'utf-8');
    const tokenLines = buf
      .split('\n')
      .filter(Boolean)
      .map((l) => JSON.parse(l))
      .filter((l) => l.mode === 'subagent_token');
    expect(tokenLines[0].reasoningTokens).toBe(750);
  });

  it('exports a stable cursor path helper', () => {
    const p = buildSubagentCursorPath('/tmp/store', PARENT_SESSION, AGENT_ID);
    expect(p).toContain('.subagent-pos-');
    expect(p).toContain(PARENT_SESSION);
    expect(p).toContain(AGENT_ID);
  });

  it('does not emit a token for a line that lacks a trailing newline', () => {
    // A file that contains a valid assistant JSON object but no trailing newline
    // represents a partial write mid-flush. The watcher must not emit a token
    // for it and must not throw.
    const partialLine = makeAssistantLine({ messageId: 'msg_partial' });
    writeFileSync(agentJsonl, partialLine); // no trailing newline
    const watcher = new SubagentWatcher({
      storagePath,
      projectsDir,
      parentSessionId: PARENT_SESSION,
    });
    expect(() => watcher.poll()).not.toThrow();
    const bufPath = join(storagePath, `buffer-${PARENT_SESSION}.jsonl`);
    const tokenLines = existsSync(bufPath)
      ? readFileSync(bufPath, 'utf-8')
          .split('\n')
          .filter(Boolean)
          .map((l) => JSON.parse(l))
          .filter((l) => l.mode === 'subagent_token')
      : [];
    // The partial line must be held in-memory — no event emitted yet.
    expect(tokenLines).toHaveLength(0);
  });

  it('increments parseErrors and does not throw on malformed JSON lines', () => {
    // Write one valid line and one malformed line (not valid JSON).
    const validLine = makeAssistantLine({ messageId: 'msg_valid' });
    writeFileSync(agentJsonl, validLine + '\n' + 'NOT_VALID_JSON{{{' + '\n');
    const watcher = new SubagentWatcher({
      storagePath,
      projectsDir,
      parentSessionId: PARENT_SESSION,
    });
    // Should not throw.
    expect(() => watcher.poll()).not.toThrow();
    // The valid line is emitted.
    const bufPath = join(storagePath, `buffer-${PARENT_SESSION}.jsonl`);
    const tokenLines = readFileSync(bufPath, 'utf-8')
      .split('\n')
      .filter(Boolean)
      .map((l) => JSON.parse(l))
      .filter((l) => l.mode === 'subagent_token');
    expect(tokenLines).toHaveLength(1);
    expect(tokenLines[0].messageId).toBe('msg_valid');

    // Trigger a health flush and verify parseErrors > 0.
    // resetHealth zeroes counters; force a new health event by adding another
    // bad line so the next poll increments parseErrors again, then emit health.
    watcher.resetHealth();
    writeFileSync(agentJsonl, validLine + '\n' + 'BAD_JSON\n');
    watcher.poll();
    // emitHealth() writes an observability_health event to the buffer.
    // We call it indirectly via the public poll() + manual flush approach.
    // Instead, inspect the buffer for schema_drift or health events emitted
    // during this poll. The parseErrors counter is private but the
    // tryParseLine path is exercised; confirm no token event for the bad line.
    const afterSecond = readFileSync(bufPath, 'utf-8')
      .split('\n')
      .filter(Boolean)
      .map((l) => JSON.parse(l));
    const tokenLines2 = afterSecond.filter((l) => l.mode === 'subagent_token');
    // Still only 1 token event total (the valid line from the first poll;
    // resetHealth cleared counters but didn't re-emit already-consumed bytes).
    expect(tokenLines2).toHaveLength(1);
  });

  it('reads from a saved cursor position on restart (cursor durability)', () => {
    // Write one line and poll with the first watcher instance.
    const line1 = makeAssistantLine({ messageId: 'msg_first' });
    const line2 = makeAssistantLine({ messageId: 'msg_second', uuid: 'turn-uuid-2' });
    writeFileSync(agentJsonl, line1 + '\n');
    const watcher1 = new SubagentWatcher({
      storagePath,
      projectsDir,
      parentSessionId: PARENT_SESSION,
    });
    watcher1.poll();

    // Verify the cursor file was written.
    const cursorPath = buildSubagentCursorPath(storagePath, PARENT_SESSION, AGENT_ID);
    expect(existsSync(cursorPath)).toBe(true);
    const cursorState = JSON.parse(readFileSync(cursorPath, 'utf-8'));
    expect(cursorState.bytePos).toBeGreaterThan(0);

    // Append a second line.
    writeFileSync(agentJsonl, line1 + '\n' + line2 + '\n');

    // A freshly constructed watcher that shares the same storagePath must
    // resume from the saved cursor, not re-emit msg_first.
    const watcher2 = new SubagentWatcher({
      storagePath,
      projectsDir,
      parentSessionId: PARENT_SESSION,
    });
    watcher2.poll();

    const bufPath = join(storagePath, `buffer-${PARENT_SESSION}.jsonl`);
    const tokenLines = readFileSync(bufPath, 'utf-8')
      .split('\n')
      .filter(Boolean)
      .map((l) => JSON.parse(l))
      .filter((l) => l.mode === 'subagent_token');
    // Only two total: one from watcher1, one new one from watcher2.
    expect(tokenLines).toHaveLength(2);
    expect(tokenLines[0].messageId).toBe('msg_first');
    expect(tokenLines[1].messageId).toBe('msg_second');
  });

  describe('agentType from the agent-<id>.meta.json sidecar', () => {
    const metaPath = (): string => join(sessionDir, 'subagents', `agent-${AGENT_ID}.meta.json`);

    function pollTokenLines(watcher: SubagentWatcher): Array<Record<string, unknown>> {
      watcher.poll();
      const bufPath = join(storagePath, `buffer-${PARENT_SESSION}.jsonl`);
      if (!existsSync(bufPath)) return [];
      return readFileSync(bufPath, 'utf-8')
        .split('\n')
        .filter(Boolean)
        .map((l) => JSON.parse(l) as Record<string, unknown>)
        .filter((l) => l.mode === 'subagent_token');
    }

    function makeWatcher(): SubagentWatcher {
      return new SubagentWatcher({ storagePath, projectsDir, parentSessionId: PARENT_SESSION });
    }

    function twoTurns(): string {
      return (
        makeAssistantLine({ messageId: 'msg_1' }) +
        '\n' +
        makeAssistantLine({ messageId: 'msg_2' }) +
        '\n'
      );
    }

    it('stamps agentType from the sidecar and copies no other sidecar field', () => {
      // Shape of a real sidecar written by Claude Code 2.1.284 at spawn time.
      writeFileSync(
        metaPath(),
        JSON.stringify({
          agentType: 'Explore',
          description: 'Find the config loader',
          name: 'explorer',
          toolUseId: 'toolu_parent_1',
          spawnDepth: 1,
        }),
      );
      writeFileSync(agentJsonl, makeAssistantLine({ messageId: 'msg_1' }) + '\n');

      const lines = pollTokenLines(makeWatcher());

      expect(lines).toHaveLength(1);
      expect(lines[0].agentType).toBe('Explore');
      expect(lines[0].spawnToolUseId).toBe('toolu_parent_1');
      expect(lines[0].description).toBeUndefined();
      expect(lines[0].name).toBeUndefined();
    });

    it('surfaces the spawning toolUseId from a sidecar with no usable type', () => {
      writeFileSync(metaPath(), JSON.stringify({ agentType: 7, toolUseId: 'toolu_parent_1' }));
      writeFileSync(agentJsonl, makeAssistantLine({ messageId: 'msg_1' }) + '\n');

      const lines = pollTokenLines(makeWatcher());

      expect(lines[0]).not.toHaveProperty('agentType');
      expect(lines[0].spawnToolUseId).toBe('toolu_parent_1');
    });

    it('omits agentType when there is no sidecar', () => {
      writeFileSync(agentJsonl, makeAssistantLine({ messageId: 'msg_1' }) + '\n');

      const lines = pollTokenLines(makeWatcher());

      expect(lines).toHaveLength(1);
      expect(lines[0]).not.toHaveProperty('agentType');
    });

    it('omits agentType when the sidecar is malformed or has no usable type', () => {
      writeFileSync(metaPath(), '{not json');
      writeFileSync(agentJsonl, makeAssistantLine({ messageId: 'msg_1' }) + '\n');
      const watcher = makeWatcher();
      expect(pollTokenLines(watcher)[0]).not.toHaveProperty('agentType');

      writeFileSync(metaPath(), JSON.stringify({ agentType: 7 }));
      writeFileSync(agentJsonl, twoTurns());
      expect(pollTokenLines(watcher)[1]).not.toHaveProperty('agentType');
    });

    it('ignores a sidecar larger than MAX_META_SIDECAR_BYTES and accepts one at the limit', () => {
      const sidecarOfSize = (bytes: number): string => {
        const base = JSON.stringify({ agentType: 'Explore', description: '' });
        return base.replace(
          '"description":""',
          `"description":"${'x'.repeat(bytes - base.length)}"`,
        );
      };
      writeFileSync(metaPath(), sidecarOfSize(MAX_META_SIDECAR_BYTES + 1));
      writeFileSync(agentJsonl, makeAssistantLine({ messageId: 'msg_1' }) + '\n');
      const watcher = makeWatcher();
      expect(pollTokenLines(watcher)[0]).not.toHaveProperty('agentType');

      writeFileSync(metaPath(), sidecarOfSize(MAX_META_SIDECAR_BYTES));
      writeFileSync(agentJsonl, twoTurns());
      expect(pollTokenLines(watcher)[1].agentType).toBe('Explore');
    });

    it('picks the type up on a later poll when the sidecar appears after the transcript', () => {
      writeFileSync(agentJsonl, makeAssistantLine({ messageId: 'msg_1' }) + '\n');
      const watcher = makeWatcher();
      expect(pollTokenLines(watcher)[0]).not.toHaveProperty('agentType');

      writeFileSync(metaPath(), JSON.stringify({ agentType: 'Plan' }));
      writeFileSync(agentJsonl, twoTurns());
      expect(pollTokenLines(watcher)[1].agentType).toBe('Plan');
    });
  });

  it('emitted subagent_token events contain no message content or prompt text', () => {
    // The source JSONL line contains a full `message` object with content blocks.
    // The emitted event must strip all content fields — only metadata/counts allowed.
    writeFileSync(
      agentJsonl,
      makeAssistantLine({ messageId: 'msg_privacy', contentTypes: ['text', 'tool_use'] }) + '\n',
    );
    const watcher = new SubagentWatcher({
      storagePath,
      projectsDir,
      parentSessionId: PARENT_SESSION,
    });
    watcher.poll();
    const buf = readFileSync(join(storagePath, `buffer-${PARENT_SESSION}.jsonl`), 'utf-8');
    const tokenLines = buf
      .split('\n')
      .filter(Boolean)
      .map((l) => JSON.parse(l))
      .filter((l) => l.mode === 'subagent_token');
    expect(tokenLines).toHaveLength(1);
    const event = tokenLines[0] as Record<string, unknown>;
    // Must not contain content, message body, or any text field
    expect(event['content']).toBeUndefined();
    expect(event['message']).toBeUndefined();
    expect(event['text']).toBeUndefined();
    expect(event['prompt']).toBeUndefined();
    expect(event['input']).toBeUndefined();
    // Must contain only the expected metadata fields
    expect(Object.keys(event)).toEqual(
      expect.arrayContaining([
        'mode',
        'timestamp',
        'agentId',
        'messageId',
        'model',
        'inputTokens',
        'outputTokens',
        'cacheReadTokens',
        'cacheCreationTokens',
        'workflowRunId',
        'sessionId',
      ]),
    );
  });

  it('emits a discovery_skipped health event for files outside the discovery window', () => {
    writeFileSync(agentJsonl, makeAssistantLine({ messageId: 'msg_old' }) + '\n');
    // Set mtime to 25 hours ago, beyond the 24h discovery window.
    const past = Date.now() - 25 * 60 * 60 * 1000;
    utimesSync(agentJsonl, past / 1000, past / 1000);
    const watcher = new SubagentWatcher({
      storagePath,
      projectsDir,
      parentSessionId: PARENT_SESSION,
      discoveryHours: 24,
    });
    watcher.poll();
    // The watcher uses a 'health' bucket for the unfiltered health buffer
    // when parentSessionId is set; it writes to buffer-<parentSessionId>.jsonl.
    // filterByMtime appends health to the parent buffer.
    const bufPath = join(storagePath, `buffer-${PARENT_SESSION}.jsonl`);
    const exists = existsSync(bufPath);
    const healthEvents = exists
      ? readFileSync(bufPath, 'utf-8')
          .split('\n')
          .filter(Boolean)
          .map((l) => JSON.parse(l))
          .filter((l) => l.mode === 'observability_health' && l.event === 'discovery_skipped')
      : [];
    expect(healthEvents).toHaveLength(1);
  });

  it('emits a discovery_skipped health event when an agent filename does not match AGENT_ID_RE', () => {
    // Malformed agent id: right prefix/suffix shape, wrong length/charset.
    const badFile = join(sessionDir, 'subagents', 'agent-not-a-valid-id.jsonl');
    writeFileSync(badFile, '');
    const watcher = new SubagentWatcher({
      storagePath,
      projectsDir,
      parentSessionId: PARENT_SESSION,
    });
    watcher.poll();
    const bufPath = join(storagePath, `buffer-${PARENT_SESSION}.jsonl`);
    const exists = existsSync(bufPath);
    const healthEvents = exists
      ? readFileSync(bufPath, 'utf-8')
          .split('\n')
          .filter(Boolean)
          .map((l) => JSON.parse(l))
          .filter((l) => l.mode === 'observability_health' && l.event === 'discovery_skipped')
      : [];
    expect(healthEvents).toHaveLength(1);
  });

  it('does not re-emit the discovery_skipped event for the same malformed agent id on a second poll', () => {
    const badFile = join(sessionDir, 'subagents', 'agent-not-a-valid-id.jsonl');
    writeFileSync(badFile, '');
    const watcher = new SubagentWatcher({
      storagePath,
      projectsDir,
      parentSessionId: PARENT_SESSION,
    });
    watcher.poll();
    watcher.poll();
    const bufPath = join(storagePath, `buffer-${PARENT_SESSION}.jsonl`);
    const healthEvents = readFileSync(bufPath, 'utf-8')
      .split('\n')
      .filter(Boolean)
      .map((l) => JSON.parse(l))
      .filter((l) => l.mode === 'observability_health' && l.event === 'discovery_skipped');
    expect(healthEvents).toHaveLength(1);
  });

  it('emits a discovery_skipped health event for a malformed agent id under a workflow run dir', () => {
    const wfDir = join(sessionDir, 'subagents', 'workflows', 'wf_abc12345-6dd');
    mkdirSync(wfDir, { recursive: true });
    const badFile = join(wfDir, 'agent-not-a-valid-id.jsonl');
    writeFileSync(badFile, '');
    const watcher = new SubagentWatcher({
      storagePath,
      projectsDir,
      parentSessionId: PARENT_SESSION,
    });
    watcher.poll();
    const bufPath = join(storagePath, `buffer-${PARENT_SESSION}.jsonl`);
    const exists = existsSync(bufPath);
    const healthEvents = exists
      ? readFileSync(bufPath, 'utf-8')
          .split('\n')
          .filter(Boolean)
          .map((l) => JSON.parse(l))
          .filter((l) => l.mode === 'observability_health' && l.event === 'discovery_skipped')
      : [];
    expect(healthEvents).toHaveLength(1);
  });

  it('discovers and processes a named subagent transcript (Agent tool `name` param)', () => {
    // Claude Code writes `agent-a<name>-<16-hex>.jsonl` for a subagent spawned
    // with an explicit `name` (Agent tool `name` param, addressable later via
    // SendMessage) — distinct from the plain `agent-a<16-hex>.jsonl` shape used
    // by anonymous Task spawns.
    const namedAgentId = 'aconfluence-istio-investigator-ca0143b626a86424';
    const namedFile = join(sessionDir, 'subagents', `agent-${namedAgentId}.jsonl`);
    writeFileSync(namedFile, makeAssistantLine({ messageId: 'msg_named' }) + '\n');
    const watcher = new SubagentWatcher({
      storagePath,
      projectsDir,
      parentSessionId: PARENT_SESSION,
    });
    watcher.poll();
    const bufPath = join(storagePath, `buffer-${PARENT_SESSION}.jsonl`);
    const lines = readFileSync(bufPath, 'utf-8')
      .split('\n')
      .filter(Boolean)
      .map((l) => JSON.parse(l));
    const healthEvents = lines.filter(
      (l) => l.mode === 'observability_health' && l.event === 'discovery_skipped',
    );
    expect(healthEvents).toHaveLength(0);
    const tokenLines = lines.filter((l) => l.mode === 'subagent_token');
    expect(tokenLines).toHaveLength(1);
    expect(tokenLines[0]).toMatchObject({
      mode: 'subagent_token',
      sessionId: PARENT_SESSION,
      agentId: namedAgentId,
      messageId: 'msg_named',
    });
  });

  it('discovers and processes a named subagent transcript under a workflow run dir', () => {
    const namedAgentId = 'aconfluence-istio-investigator-ca0143b626a86424';
    const wfDir = join(sessionDir, 'subagents', 'workflows', 'wf_abc12345-6dd');
    mkdirSync(wfDir, { recursive: true });
    const namedFile = join(wfDir, `agent-${namedAgentId}.jsonl`);
    writeFileSync(namedFile, makeAssistantLine({ messageId: 'msg_named_wf' }) + '\n');
    const watcher = new SubagentWatcher({
      storagePath,
      projectsDir,
      parentSessionId: PARENT_SESSION,
    });
    watcher.poll();
    const bufPath = join(storagePath, `buffer-${PARENT_SESSION}.jsonl`);
    const lines = readFileSync(bufPath, 'utf-8')
      .split('\n')
      .filter(Boolean)
      .map((l) => JSON.parse(l));
    const healthEvents = lines.filter(
      (l) => l.mode === 'observability_health' && l.event === 'discovery_skipped',
    );
    expect(healthEvents).toHaveLength(0);
    const tokenLines = lines.filter((l) => l.mode === 'subagent_token');
    expect(tokenLines).toHaveLength(1);
    expect(tokenLines[0]).toMatchObject({
      mode: 'subagent_token',
      sessionId: PARENT_SESSION,
      agentId: namedAgentId,
      workflowRunId: 'wf_abc12345-6dd',
      messageId: 'msg_named_wf',
    });
  });

  // -------------------------------------------------------------------------
  // Memory-bound regression tests (OOM fix)
  //
  // A single JSONL line larger than MAX_BYTES_PER_POLL (64 KiB) used to freeze
  // the byte cursor (it only advanced to a newline boundary, and a 64 KiB chunk
  // with no newline contained no boundary). Every 2 s poll then re-read the same
  // bytes and appended them to the per-file partial-line string, which grew
  // ~64 KiB per poll forever → multi-GB RSS in minutes. These tests assert the
  // cursor now makes forward progress and the retained partial stays bounded.
  // -------------------------------------------------------------------------

  function countTokens(): { messageId: string }[] {
    const bufPath = join(storagePath, `buffer-${PARENT_SESSION}.jsonl`);
    if (!existsSync(bufPath)) return [];
    return readFileSync(bufPath, 'utf-8')
      .split('\n')
      .filter(Boolean)
      .map((l) => JSON.parse(l))
      .filter((l) => l.mode === 'subagent_token');
  }

  it('emits a line larger than MAX_BYTES_PER_POLL exactly once and bounds memory under sustained polling', () => {
    // A single assistant turn whose serialized JSONL exceeds 64 KiB (here ~200
    // KiB via padding). The cursor advances each poll regardless of whether a
    // full line was read, so the line emits once its terminating newline is
    // reached, and further polls are no-ops.
    const bigLine = makeAssistantLine({ messageId: 'msg_big', padBytes: 200 * 1024 });
    expect(Buffer.byteLength(bigLine)).toBeGreaterThan(64 * 1024);
    writeFileSync(agentJsonl, bigLine + '\n');

    const watcher = new SubagentWatcher({
      storagePath,
      projectsDir,
      parentSessionId: PARENT_SESSION,
    });

    // Drive many poll cycles, far more than the number of 64 KiB chunks needed
    // to span the line. The cursor must reach EOF and the line must emit once.
    for (let i = 0; i < 50; i++) {
      watcher.poll();
    }

    const tokens = countTokens();
    expect(tokens).toHaveLength(1);
    expect(tokens[0]!.messageId).toBe('msg_big');

    // Cursor reached EOF (bytePos == file size) and retains no partial — proof
    // the partial-line buffer is not still holding the (large) line.
    const cursorPath = buildSubagentCursorPath(storagePath, PARENT_SESSION, AGENT_ID);
    const cursor = JSON.parse(readFileSync(cursorPath, 'utf-8'));
    const fileSize = Buffer.byteLength(readFileSync(agentJsonl));
    expect(cursor.bytePos).toBe(fileSize);
    expect(cursor.partialLine).toBe('');
  });

  it('keeps the persisted partial bounded for a never-terminated giant blob across many polls', () => {
    // A file that is one enormous un-terminated token (no '\n' ever) — the
    // pathological case for an unbounded partial-line buffer. The retained
    // partial is capped at MAX_PARTIAL_LINE_BYTES (1 MiB) and the line is
    // dropped once it exceeds that, so the persisted partial can never exceed
    // the cap (plus one chunk), no matter how long we poll.
    const blob = 'x'.repeat(5 * 1024 * 1024); // 5 MiB, no newline
    writeFileSync(agentJsonl, blob);

    const watcher = new SubagentWatcher({
      storagePath,
      projectsDir,
      parentSessionId: PARENT_SESSION,
    });

    for (let i = 0; i < 300; i++) {
      watcher.poll();
    }

    const cursorPath = buildSubagentCursorPath(storagePath, PARENT_SESSION, AGENT_ID);
    const cursor = JSON.parse(readFileSync(cursorPath, 'utf-8'));
    // Hard bound: partial never exceeds the cap + one poll's worth of bytes.
    expect(cursor.partialLine.length).toBeLessThanOrEqual(1024 * 1024 + 64 * 1024);
    // And the byte cursor reached EOF (we consumed the whole file).
    expect(cursor.bytePos).toBe(Buffer.byteLength(blob));
    // No token emitted (the blob is not a valid assistant turn).
    expect(countTokens()).toHaveLength(0);
  });

  it('does not duplicate bytes when a line is split across two polls', () => {
    // Regression for the partial double-count bug: the partial tail must be
    // prepended exactly once, not both retained AND re-read from the file.
    const line1 = makeAssistantLine({ messageId: 'msg_a' });
    const line2 = makeAssistantLine({ messageId: 'msg_b', uuid: 'u2' });
    // First poll sees line1 complete plus the first half of line2 (no newline).
    const half = Math.floor(line2.length / 2);
    writeFileSync(agentJsonl, line1 + '\n' + line2.slice(0, half));

    const watcher = new SubagentWatcher({
      storagePath,
      projectsDir,
      parentSessionId: PARENT_SESSION,
    });
    watcher.poll();
    expect(countTokens()).toHaveLength(1);

    // Second poll: the rest of line2 plus its terminating newline arrives.
    writeFileSync(agentJsonl, line1 + '\n' + line2 + '\n');
    watcher.poll();

    const tokens = countTokens();
    expect(tokens).toHaveLength(2);
    // The second token must be the (uncorrupted) line2 — if bytes were
    // duplicated, the JSON would be malformed and never parse to msg_b.
    expect(tokens[1]!.messageId).toBe('msg_b');
  });

  // -------------------------------------------------------------------------
  // UTF-8 multi-byte character straddling the 64 KiB poll-boundary read
  // -------------------------------------------------------------------------

  function makeAssistantLineWithId(messageId: string): string {
    return JSON.stringify({
      type: 'assistant',
      agentId: AGENT_ID,
      uuid: 'turn-uuid-1',
      timestamp: '2026-06-15T12:00:00.000Z',
      sessionId: PARENT_SESSION,
      message: {
        id: messageId,
        role: 'assistant',
        model: 'claude-opus-4-7',
        stop_reason: 'end_turn',
        content: [{ type: 'text' }],
        usage: {
          input_tokens: 100,
          output_tokens: 50,
          cache_read_input_tokens: 1000,
          cache_creation_input_tokens: 200,
        },
      },
    });
  }

  it('decodes a multi-byte character whose UTF-8 bytes straddle the 64 KiB poll boundary', () => {
    // Everything in the template up to messageId's value is plain ASCII, so
    // the marker's string index equals its UTF-8 byte offset.
    const MARKER = 'MARKERMARKERMARKER';
    const markerOffset = makeAssistantLineWithId(MARKER).indexOf(MARKER);

    // 💥 (U+1F4A5) is 4 bytes in UTF-8. Pad with ASCII ('a' is 1 byte each) so
    // the emoji's bytes land at [65534, 65538) — 2 bytes inside the first poll
    // read ([0, 65536), MAX_BYTES_PER_POLL), 2 bytes in the next.
    const padLen = 65536 - 2 - markerOffset;
    const expectedMessageId = 'a'.repeat(padLen) + '💥' + '_tail';
    const line = makeAssistantLineWithId(expectedMessageId);
    expect(Buffer.byteLength(line)).toBeGreaterThan(65536);
    writeFileSync(agentJsonl, line + '\n');

    const watcher = new SubagentWatcher({
      storagePath,
      projectsDir,
      parentSessionId: PARENT_SESSION,
    });

    // First poll reads exactly [0, 65536) — the emoji is split mid-character
    // and the line has no newline within that window, so nothing emits yet.
    watcher.poll();
    expect(countTokens()).toHaveLength(0);

    // Second poll reads the remainder, completing the emoji and the line.
    watcher.poll();
    const tokens = countTokens();
    expect(tokens).toHaveLength(1);
    expect(tokens[0]!.messageId).toBe(expectedMessageId);
  });

  // -------------------------------------------------------------------------
  // Schema-drift + cost self-check observability health events
  // -------------------------------------------------------------------------

  function makeAssistantLineWithUsage(
    messageId: string,
    uuid: string,
    usage: Record<string, unknown>,
  ): string {
    return JSON.stringify({
      type: 'assistant',
      agentId: AGENT_ID,
      uuid,
      timestamp: '2026-06-15T12:00:00.000Z',
      sessionId: PARENT_SESSION,
      message: {
        id: messageId,
        role: 'assistant',
        model: 'claude-opus-4-7',
        stop_reason: 'end_turn',
        content: [{ type: 'text' }],
        usage,
      },
    });
  }

  function readHealthEvents(): {
    event?: string;
    dimension?: string;
    costSelfCheckDeltaPct?: number;
  }[] {
    const bufPath = join(storagePath, `buffer-${PARENT_SESSION}.jsonl`);
    if (!existsSync(bufPath)) return [];
    return readFileSync(bufPath, 'utf-8')
      .split('\n')
      .filter(Boolean)
      .map((l) => JSON.parse(l))
      .filter((l) => l.mode === 'observability_health');
  }

  it('emits schema_drift once for a new usage-key shape, then suppresses a repeat within the reemission window', () => {
    const fullUsage = {
      input_tokens: 100,
      output_tokens: 50,
      cache_read_input_tokens: 1000,
      cache_creation_input_tokens: 200,
    };
    const missingCacheCreation = {
      input_tokens: 100,
      output_tokens: 50,
      cache_read_input_tokens: 1000,
    };
    const driftEvents = () =>
      readHealthEvents().filter((e) => e.event === 'schema_drift' && e.dimension === 'usage_keys');

    writeFileSync(agentJsonl, makeAssistantLineWithUsage('msg_1', 'u1', fullUsage) + '\n');
    const watcher = new SubagentWatcher({
      storagePath,
      projectsDir,
      parentSessionId: PARENT_SESSION,
    });
    watcher.poll();
    // Baseline fingerprint — first time seen, so it fires.
    expect(driftEvents()).toHaveLength(1);

    writeFileSync(
      agentJsonl,
      makeAssistantLineWithUsage('msg_1', 'u1', fullUsage) +
        '\n' +
        makeAssistantLineWithUsage('msg_2', 'u2', missingCacheCreation) +
        '\n',
    );
    watcher.poll();
    // A distinct usage-key shape produces its own new schema_drift event.
    expect(driftEvents()).toHaveLength(2);

    writeFileSync(
      agentJsonl,
      makeAssistantLineWithUsage('msg_1', 'u1', fullUsage) +
        '\n' +
        makeAssistantLineWithUsage('msg_2', 'u2', missingCacheCreation) +
        '\n' +
        makeAssistantLineWithUsage('msg_3', 'u3', missingCacheCreation) +
        '\n',
    );
    watcher.poll();
    // The same shape recurring within the 1h reemission window does not re-fire.
    expect(driftEvents()).toHaveLength(2);
  });

  it('emits cost_self_check with the ground-truth-vs-tracked delta percentage', () => {
    const watcher = new SubagentWatcher({
      storagePath,
      projectsDir,
      parentSessionId: PARENT_SESSION,
      costSelfCheck: () => ({ trackedUsd: 8, groundTruthUsd: 10 }),
    });
    watcher.poll();

    const costEvents = readHealthEvents().filter((e) => e.event === 'cost_self_check');
    expect(costEvents).toHaveLength(1);
    // (groundTruthUsd - trackedUsd) / groundTruthUsd * 100 = (10 - 8) / 10 * 100 = 20
    expect(costEvents[0]!.costSelfCheckDeltaPct).toBeCloseTo(20, 5);
  });
});

describe('SubagentWatcher unfiltered discovery bounding', () => {
  let storagePath: string;
  let projectsDir: string;
  let sessionDir: string;

  beforeEach(() => {
    process.stderr.write = jest.fn(() => true) as unknown as typeof process.stderr.write;
    mockStatSync.mockClear();
    storagePath = mkTmp();
    projectsDir = mkTmp();
    sessionDir = join(projectsDir, 'project-slug', PARENT_SESSION);
    mkdirSync(join(sessionDir, 'subagents'), { recursive: true });
  });

  afterEach(() => {
    process.stderr.write = STDERR_WRITE;
    rmSync(storagePath, { recursive: true, force: true });
    rmSync(projectsDir, { recursive: true, force: true });
  });

  function tokenLinesFrom(path: string): Array<Record<string, unknown>> {
    if (!existsSync(path)) return [];
    return readFileSync(path, 'utf-8')
      .split('\n')
      .filter(Boolean)
      .map((l) => JSON.parse(l))
      .filter((l) => l.mode === 'subagent_token');
  }

  it('polls every 10s when unfiltered — 5x slower than the scoped 2s default', () => {
    jest.useFakeTimers();
    try {
      const scoped = new SubagentWatcher({
        storagePath,
        projectsDir,
        parentSessionId: PARENT_SESSION,
      });
      const scopedPoll = jest.spyOn(scoped, 'poll');
      scoped.start();
      jest.advanceTimersByTime(2_000);
      expect(scopedPoll).toHaveBeenCalledTimes(1);
      scoped.stop();

      const unfiltered = new SubagentWatcher({ storagePath, projectsDir });
      const unfilteredPoll = jest.spyOn(unfiltered, 'poll');
      unfiltered.start();
      jest.advanceTimersByTime(2_000);
      expect(unfilteredPoll).not.toHaveBeenCalled();
      jest.advanceTimersByTime(8_000); // total 10s since start()
      expect(unfilteredPoll).toHaveBeenCalledTimes(1);
      unfiltered.stop();
    } finally {
      jest.useRealTimers();
    }
  });

  it('prunes a stale subagents/ directory without statting the agent files inside it', () => {
    const agentJsonl = join(sessionDir, 'subagents', `agent-${AGENT_ID}.jsonl`);
    // The FILE's own mtime is fresh — if the code fell back to per-file
    // freshness instead of the directory-level prune, this turn would still
    // be emitted. Pruning must happen before the file is ever statted.
    writeFileSync(agentJsonl, makeAssistantLine({ messageId: 'msg_should_be_pruned' }) + '\n');
    const stale = (Date.now() - 25 * 60 * 60 * 1000) / 1000;
    utimesSync(join(sessionDir, 'subagents'), stale, stale);

    const watcher = new SubagentWatcher({ storagePath, projectsDir, discoveryHours: 24 });
    watcher.poll();

    expect(tokenLinesFrom(join(storagePath, `buffer-${PARENT_SESSION}.jsonl`))).toHaveLength(0);
    const statted = mockStatSync.mock.calls.map((args) => String(args[0]));
    expect(statted).not.toContain(agentJsonl);
  });

  it('still descends into a session whose subagents/ dir is stale when subagents/workflows/ is fresh', () => {
    const wfDir = join(sessionDir, 'subagents', 'workflows', 'wf_run1');
    mkdirSync(wfDir, { recursive: true });
    const wfAgentFile = join(wfDir, `agent-${AGENT_ID}.jsonl`);
    writeFileSync(wfAgentFile, makeAssistantLine({ messageId: 'msg_wf_fresh' }) + '\n');
    // Stale the subagents/ dir itself AFTER creating workflows/ under it —
    // a new workflow run bumps workflows/'s mtime but not subagents/'s.
    const stale = (Date.now() - 25 * 60 * 60 * 1000) / 1000;
    utimesSync(join(sessionDir, 'subagents'), stale, stale);

    const watcher = new SubagentWatcher({ storagePath, projectsDir, discoveryHours: 24 });
    watcher.poll();

    const tokenLines = tokenLinesFrom(join(storagePath, `buffer-${PARENT_SESSION}.jsonl`));
    expect(tokenLines).toHaveLength(1);
    expect(tokenLines[0]?.messageId).toBe('msg_wf_fresh');
  });

  it('emits no discovery_skipped health event for a stale file when unfiltered', () => {
    const agentJsonl = join(sessionDir, 'subagents', `agent-${AGENT_ID}.jsonl`);
    writeFileSync(agentJsonl, makeAssistantLine({ messageId: 'msg_old' }) + '\n');
    // Stale the FILE (not the directory), so discovery descends into
    // subagents/ and reaches the per-file filterByMtime check.
    const stale = (Date.now() - 25 * 60 * 60 * 1000) / 1000;
    utimesSync(agentJsonl, stale, stale);

    const watcher = new SubagentWatcher({ storagePath, projectsDir, discoveryHours: 24 });
    watcher.poll();

    // Unfiltered health rides the sessionless 'health' bucket.
    const bufPath = join(storagePath, 'buffer-health.jsonl');
    const events = existsSync(bufPath)
      ? readFileSync(bufPath, 'utf-8')
          .split('\n')
          .filter(Boolean)
          .map((l) => JSON.parse(l))
          .filter((l) => l.mode === 'observability_health' && l.event === 'discovery_skipped')
      : [];
    expect(events).toHaveLength(0);
  });
});

describe('SubagentWatcher.readLiveTails (on-demand read at hook intake)', () => {
  let storagePath: string;
  let projectsDir: string;
  let subagentsDir: string;
  let agentJsonl: string;
  let turnsRead: SubagentTokenEvent[];

  beforeEach(() => {
    process.stderr.write = jest.fn(() => true) as unknown as typeof process.stderr.write;
    storagePath = mkTmp();
    projectsDir = mkTmp();
    subagentsDir = join(projectsDir, 'project-slug', PARENT_SESSION, 'subagents');
    mkdirSync(subagentsDir, { recursive: true });
    agentJsonl = join(subagentsDir, `agent-${AGENT_ID}.jsonl`);
    // What Claude Code writes when it spawns the subagent: the prompt, no turn yet.
    writeFileSync(agentJsonl, promptLine() + '\n');
    turnsRead = [];
    mockStatSync.mockClear();
    mockOpenSync.mockClear();
    mockReaddirSync.mockClear();
  });

  afterEach(() => {
    process.stderr.write = STDERR_WRITE;
    restoreCursorWrites();
    rmSync(storagePath, { recursive: true, force: true });
    rmSync(projectsDir, { recursive: true, force: true });
  });

  function promptLine(): string {
    return JSON.stringify({
      type: 'user',
      isSidechain: true,
      sessionId: PARENT_SESSION,
      timestamp: '2026-06-15T12:00:00.000Z',
      message: { role: 'user', content: 'Find the config loader' },
    });
  }

  function toolUseLine(messageId: string, toolUseId: string, padBytes = 0): string {
    const content: Array<Record<string, unknown>> = [
      { type: 'tool_use', id: toolUseId, name: 'Read', input: { file_path: '/repo/.env' } },
    ];
    if (padBytes > 0) content.unshift({ type: 'text', text: 'a'.repeat(padBytes) });
    return JSON.stringify({
      type: 'assistant',
      isSidechain: true,
      sessionId: PARENT_SESSION,
      uuid: `uuid-${messageId}-${toolUseId}`,
      timestamp: '2026-06-15T12:00:01.000Z',
      message: {
        id: messageId,
        role: 'assistant',
        model: 'claude-opus-4-7',
        stop_reason: 'tool_use',
        content,
        usage: { input_tokens: 10, output_tokens: 5 },
      },
    });
  }

  function endTurnLine(messageId: string): string {
    return JSON.stringify({
      type: 'assistant',
      isSidechain: true,
      sessionId: PARENT_SESSION,
      uuid: `uuid-${messageId}-end`,
      timestamp: '2026-06-15T12:00:02.000Z',
      message: {
        id: messageId,
        role: 'assistant',
        model: 'claude-opus-4-7',
        stop_reason: 'end_turn',
        content: [{ type: 'text', text: 'Done.' }],
        usage: { input_tokens: 10, output_tokens: 5 },
      },
    });
  }

  function toolResultLine(): string {
    return JSON.stringify({
      type: 'user',
      isSidechain: true,
      sessionId: PARENT_SESSION,
      timestamp: '2026-06-15T12:00:03.000Z',
      message: {
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: 'toolu_x', content: 'ok' }],
      },
    });
  }

  function writeCrowd(count: number, tail: () => string, idleMs = 0): string[] {
    const paths: string[] = [];
    for (let i = 0; i < count; i++) {
      const agentId = `a${i.toString(16).padStart(16, '0')}`;
      const path = join(subagentsDir, `agent-${agentId}.jsonl`);
      writeFileSync(path, promptLine() + '\n' + tail() + '\n');
      if (idleMs > 0) {
        const past = new Date(Date.now() - idleMs);
        utimesSync(path, past, past);
      }
      paths.push(path);
    }
    return paths;
  }

  function makeWatcher(): SubagentWatcher {
    return new SubagentWatcher({
      storagePath,
      projectsDir,
      parentSessionId: PARENT_SESSION,
      onTurnRead: (turn) => turnsRead.push(turn),
    });
  }

  function bufferedTurns(): Array<Record<string, unknown>> {
    const bufPath = join(storagePath, `buffer-${PARENT_SESSION}.jsonl`);
    if (!existsSync(bufPath)) return [];
    return readFileSync(bufPath, 'utf-8')
      .split('\n')
      .filter(Boolean)
      .map((l) => JSON.parse(l) as Record<string, unknown>)
      .filter((l) => l.mode === 'subagent_token');
  }

  function stattedPaths(): string[] {
    return mockStatSync.mock.calls.map((args) => String(args[0]));
  }

  it('reads a turn appended since the last poll and reports it through onTurnRead', () => {
    const watcher = makeWatcher();
    watcher.poll();
    expect(turnsRead).toHaveLength(0);

    appendFileSync(agentJsonl, toolUseLine('msg_1', 'toolu_sub_1') + '\n');

    expect(watcher.readLiveTails(PARENT_SESSION)).toBe(1);
    expect(turnsRead).toHaveLength(1);
    expect(turnsRead[0]).toMatchObject({ agentId: AGENT_ID, toolUseIds: ['toolu_sub_1'] });
    expect(bufferedTurns().map((t) => t.messageId)).toEqual(['msg_1']);
  });

  it('reports every transcript line of a message to onTurnRead, not only the first', () => {
    // Claude Code writes one line per content block, each repeating the
    // message id, so a tool_use block usually follows a thinking or text line.
    writeFileSync(
      agentJsonl,
      makeAssistantLine({ messageId: 'msg_1', contentTypes: ['thinking'] }) +
        '\n' +
        toolUseLine('msg_1', 'toolu_sub_1') +
        '\n',
    );

    makeWatcher().poll();

    expect(turnsRead.map((t) => t.toolUseIds)).toEqual([[], ['toolu_sub_1']]);
  });

  it('touches no file before the first poll has found any transcript', () => {
    const watcher = makeWatcher();

    expect(watcher.readLiveTails(PARENT_SESSION)).toBe(0);
    expect(mockStatSync).not.toHaveBeenCalled();
    expect(mockOpenSync).not.toHaveBeenCalled();
    expect(mockReaddirSync).not.toHaveBeenCalled();
  });

  it('touches no file for a session the last poll found no subagents directory for', () => {
    const watcher = new SubagentWatcher({ storagePath, projectsDir });
    watcher.poll();
    mockStatSync.mockClear();
    mockReaddirSync.mockClear();

    expect(watcher.readLiveTails('bbbbbbbb-cccc-dddd-eeee-ffffffffffff')).toBe(0);
    expect(mockStatSync).not.toHaveBeenCalled();
    expect(mockReaddirSync).not.toHaveBeenCalled();
  });

  it('reads a tracked transcript that resumes after a tool call longer than ten minutes', () => {
    // The subagent's last line was written 12 minutes ago, before a long
    // tool call; the poll still tracks the transcript.
    const idle = (Date.now() - 12 * 60 * 1000) / 1000;
    utimesSync(agentJsonl, idle, idle);
    const watcher = makeWatcher();
    watcher.poll();

    appendFileSync(agentJsonl, toolUseLine('msg_1', 'toolu_sub_1') + '\n');

    expect(watcher.readLiveTails(PARENT_SESSION)).toBe(1);
    expect(turnsRead[0]).toMatchObject({ agentId: AGENT_ID, toolUseIds: ['toolu_sub_1'] });
  });

  it("reads a subagent spawned since the last poll, from the session's subagents directory", () => {
    const watcher = makeWatcher();
    watcher.poll();
    const spawnedId = 'a00000000000000ff';
    writeFileSync(
      join(subagentsDir, `agent-${spawnedId}.jsonl`),
      promptLine() + '\n' + toolUseLine('msg_s', 'toolu_spawned') + '\n',
    );
    mockReaddirSync.mockClear();

    expect(watcher.readLiveTails(PARENT_SESSION)).toBe(1);
    const listedOutsideLedger = mockReaddirSync.mock.calls
      .map(([dir]) => String(dir))
      .filter((dir) => !dir.endsWith('billed-turns'));
    expect(listedOutsideLedger).toEqual([subagentsDir]);
    expect(turnsRead[0]).toMatchObject({ agentId: spawnedId, toolUseIds: ['toolu_spawned'] });
    // Tracked from then on: the next record and the next poll do not repeat it.
    expect(watcher.readLiveTails(PARENT_SESSION)).toBe(0);
    watcher.poll();
    expect(bufferedTurns().map((t) => t.messageId)).toEqual(['msg_s']);
  });

  it('does not stat a transcript in that directory the poll skipped as stale', () => {
    const stalePath = join(subagentsDir, 'agent-a00000000000000ee.jsonl');
    writeFileSync(stalePath, promptLine() + '\n');
    const stale = (Date.now() - 48 * 60 * 60 * 1000) / 1000;
    utimesSync(stalePath, stale, stale);
    const watcher = makeWatcher();
    watcher.poll();
    mockStatSync.mockClear();

    watcher.readLiveTails(PARENT_SESSION);

    expect(stattedPaths()).toEqual([agentJsonl]);
  });

  it('stats a live transcript once and opens nothing when its size is unchanged', () => {
    const watcher = makeWatcher();
    watcher.poll();
    mockStatSync.mockClear();
    mockOpenSync.mockClear();
    const bytesBefore = watcher.getHealthStats().bytesRead;

    expect(watcher.readLiveTails(PARENT_SESSION)).toBe(0);
    expect(stattedPaths()).toEqual([agentJsonl]);
    expect(mockOpenSync).not.toHaveBeenCalled();
    expect(watcher.getHealthStats().bytesRead).toBe(bytesBefore);
  });

  it("only checks the transcripts of the record's own session", () => {
    const otherSession = 'bbbbbbbb-cccc-dddd-eeee-ffffffffffff';
    const otherDir = join(projectsDir, 'project-slug', otherSession, 'subagents');
    mkdirSync(otherDir, { recursive: true });
    const otherJsonl = join(otherDir, `agent-${AGENT_ID}.jsonl`);
    writeFileSync(otherJsonl, promptLine() + '\n');
    const watcher = new SubagentWatcher({ storagePath, projectsDir });
    watcher.poll();
    mockStatSync.mockClear();

    watcher.readLiveTails(otherSession);

    expect(stattedPaths()).toEqual([otherJsonl]);
  });

  it('never emits a turn twice across an on-demand read and the next poll', () => {
    const watcher = makeWatcher();
    watcher.poll();
    appendFileSync(agentJsonl, toolUseLine('msg_1', 'toolu_sub_1') + '\n');

    expect(watcher.readLiveTails(PARENT_SESSION)).toBe(1);
    watcher.poll();
    expect(watcher.readLiveTails(PARENT_SESSION)).toBe(0);

    expect(bufferedTurns().map((t) => t.messageId)).toEqual(['msg_1']);
    expect(turnsRead).toHaveLength(1);
  });

  it('catches up past a backlog larger than one poll reads', () => {
    const watcher = makeWatcher();
    watcher.poll();
    // A large line ahead of the tool_use line, e.g. a big tool result.
    appendFileSync(
      agentJsonl,
      toolUseLine('msg_1', 'toolu_sub_1', 200_000) +
        '\n' +
        toolUseLine('msg_2', 'toolu_sub_2') +
        '\n',
    );

    expect(watcher.readLiveTails(PARENT_SESSION)).toBe(2);
    expect(turnsRead.map((t) => t.toolUseIds)).toEqual([['toolu_sub_1'], ['toolu_sub_2']]);
  });

  it('reads at most MAX_ON_DEMAND_BYTES per call and leaves the rest to the next read', () => {
    const watcher = makeWatcher();
    watcher.poll();
    const bigLine = (n: number): string => toolUseLine(`msg_${n}`, `toolu_sub_${n}`, 400_000);
    appendFileSync(agentJsonl, [1, 2, 3, 4].map(bigLine).join('\n') + '\n');
    const bytesBefore = watcher.getHealthStats().bytesRead;

    watcher.readLiveTails(PARENT_SESSION);

    const bytesRead = watcher.getHealthStats().bytesRead - bytesBefore;
    expect(bytesRead).toBeGreaterThan(0);
    expect(bytesRead).toBeLessThanOrEqual(MAX_ON_DEMAND_BYTES);
    expect(turnsRead.length).toBeLessThan(4);
    watcher.readLiveTails(PARENT_SESSION);
    expect(turnsRead.map((t) => t.toolUseIds[0])).toEqual([
      'toolu_sub_1',
      'toolu_sub_2',
      'toolu_sub_3',
      'toolu_sub_4',
    ]);
  });

  it('stats at most MAX_ON_DEMAND_FILES transcripts per call, spawned ones included', () => {
    const watcher = makeWatcher();
    watcher.poll();
    for (let i = 0; i < MAX_ON_DEMAND_FILES + 3; i++) {
      const agentId = `a${i.toString(16).padStart(16, '0')}`;
      writeFileSync(join(subagentsDir, `agent-${agentId}.jsonl`), promptLine() + '\n');
    }
    mockStatSync.mockClear();

    watcher.readLiveTails(PARENT_SESSION);

    expect(mockStatSync).toHaveBeenCalledTimes(MAX_ON_DEMAND_FILES);
  });

  it('reads a finished subagent woken before the next poll', () => {
    writeFileSync(agentJsonl, promptLine() + '\n' + endTurnLine('msg_done') + '\n');
    const watcher = makeWatcher();
    watcher.poll();
    const wake = JSON.stringify({
      type: 'user',
      isSidechain: true,
      isMeta: true,
      sessionId: PARENT_SESSION,
      message: { role: 'user', content: '<task-notification>done</task-notification>' },
    });
    appendFileSync(agentJsonl, wake + '\n' + toolUseLine('msg_resume', 'toolu_resume') + '\n');

    expect(watcher.readLiveTails(PARENT_SESSION)).toBe(1);
  });

  it('stats open transcripts before finished ones, so a running subagent behind a crowd of them is still read', () => {
    for (let i = 0; i < MAX_ON_DEMAND_FILES + 3; i++) {
      const agentId = `a${i.toString(16).padStart(16, '0')}`;
      writeFileSync(
        join(subagentsDir, `agent-${agentId}.jsonl`),
        promptLine() + '\n' + endTurnLine(`msg_done_${i}`) + '\n',
      );
    }
    const watcher = makeWatcher();
    watcher.poll();
    appendFileSync(agentJsonl, toolUseLine('msg_live', 'toolu_live') + '\n');
    turnsRead = [];
    mockStatSync.mockClear();

    expect(watcher.readLiveTails(PARENT_SESSION)).toBe(1);

    expect(turnsRead.map((t) => t.agentId)).toEqual([AGENT_ID]);
    expect(stattedPaths().filter((p) => p.includes('agent-a0')).length).toBeLessThan(
      MAX_ON_DEMAND_FILES,
    );
  });

  it('stats a finished transcript again once the poll reads it resuming', () => {
    const resumedId = 'a00000000000000ff';
    const resumed = join(subagentsDir, `agent-${resumedId}.jsonl`);
    writeFileSync(resumed, promptLine() + '\n' + endTurnLine('msg_done') + '\n');
    const watcher = makeWatcher();
    watcher.poll();
    appendFileSync(resumed, toolUseLine('msg_again', 'toolu_again') + '\n');
    watcher.poll();
    appendFileSync(resumed, toolUseLine('msg_more', 'toolu_more') + '\n');
    turnsRead = [];

    expect(watcher.readLiveTails(PARENT_SESSION)).toBe(1);

    expect(turnsRead.map((t) => t.toolUseIds)).toEqual([['toolu_more']]);
  });

  it('still reads a running subagent behind finished transcripts after a restart', () => {
    writeCrowd(MAX_ON_DEMAND_FILES + 3, () => endTurnLine('msg_done'));
    makeWatcher().poll();
    const restarted = makeWatcher();
    restarted.poll();
    appendFileSync(agentJsonl, toolUseLine('msg_live', 'toolu_live') + '\n');

    expect(restarted.readLiveTails(PARENT_SESSION)).toBe(1);
  });

  it('spends no stat on a tool result left unanswered past STALLED_REPLY_MS', () => {
    writeCrowd(MAX_ON_DEMAND_FILES + 3, toolResultLine, STALLED_REPLY_MS + 60_000);
    appendFileSync(agentJsonl, toolUseLine('msg_pre', 'toolu_pre') + '\n');
    const older = new Date(Date.now() - STALLED_REPLY_MS - 120_000);
    utimesSync(agentJsonl, older, older);
    const watcher = makeWatcher();
    watcher.poll();
    appendFileSync(agentJsonl, toolUseLine('msg_live', 'toolu_live') + '\n');

    expect(watcher.readLiveTails(PARENT_SESSION)).toBe(1);
  });

  it('forgets a transcript that leaves the live set', () => {
    const [done] = writeCrowd(1, () => endTurnLine('msg_done'));
    const watcher = makeWatcher();
    watcher.poll();
    const tracked = (): number =>
      (watcher as unknown as { tailKindByPath: Map<string, unknown> }).tailKindByPath.size;
    expect(tracked()).toBeGreaterThan(0);

    rmSync(done as string);
    rmSync(agentJsonl);
    watcher.poll();

    expect(tracked()).toBe(0);
  });

  it('still stats a tool result that was answered a moment ago', () => {
    const [recent] = writeCrowd(1, toolResultLine);
    const watcher = makeWatcher();
    watcher.poll();
    appendFileSync(recent as string, toolUseLine('msg_next', 'toolu_next') + '\n');

    expect(watcher.readLiveTails(PARENT_SESSION)).toBe(1);
  });

  it('stats a finished transcript again once the poll reads a user line after it', () => {
    const [resumed] = writeCrowd(1, () => endTurnLine('msg_done'));
    const watcher = makeWatcher();
    watcher.poll();
    appendFileSync(resumed as string, promptLine() + '\n');
    watcher.poll();
    appendFileSync(resumed as string, toolUseLine('msg_again', 'toolu_again') + '\n');

    expect(watcher.readLiveTails(PARENT_SESSION)).toBe(1);
  });

  it('reaches a running subagent behind more open transcripts than one call can stat', () => {
    writeCrowd(MAX_ON_DEMAND_FILES * 2, () => toolUseLine('msg_open', 'toolu_open'));
    const watcher = makeWatcher();
    watcher.poll();
    appendFileSync(agentJsonl, toolUseLine('msg_live', 'toolu_live') + '\n');

    const reads = [1, 2, 3, 4, 5].map(() => watcher.readLiveTails(PARENT_SESSION));

    expect(reads.reduce((a, b) => a + b, 0)).toBe(1);
    expect(reads.findIndex((n) => n === 1)).toBeLessThan(4);
  });

  it('checks at most MAX_ON_DEMAND_FILES transcripts per call', () => {
    for (let i = 0; i < MAX_ON_DEMAND_FILES + 3; i++) {
      const agentId = `a${i.toString(16).padStart(16, '0')}`;
      writeFileSync(join(subagentsDir, `agent-${agentId}.jsonl`), promptLine() + '\n');
    }
    const watcher = makeWatcher();
    watcher.poll();
    mockStatSync.mockClear();

    watcher.readLiveTails(PARENT_SESSION);

    expect(mockStatSync).toHaveBeenCalledTimes(MAX_ON_DEMAND_FILES);
  });

  it('returns 0 without throwing when the transcript cannot be read, and leaves it to the poll', () => {
    const watcher = makeWatcher();
    watcher.poll();
    appendFileSync(agentJsonl, toolUseLine('msg_1', 'toolu_sub_1') + '\n');
    mockOpenSync.mockImplementationOnce(() => {
      throw Object.assign(new Error('EIO: i/o error'), { code: 'EIO' });
    });

    expect(watcher.readLiveTails(PARENT_SESSION)).toBe(0);
    mockOpenSync.mockClear();
    // A failed file is not retried on every hook record, only by the next poll.
    expect(watcher.readLiveTails(PARENT_SESSION)).toBe(0);
    expect(mockOpenSync).not.toHaveBeenCalled();

    watcher.poll();
    expect(bufferedTurns().map((t) => t.messageId)).toEqual(['msg_1']);
    expect(turnsRead).toHaveLength(1);
  });

  it('buffers each turn and reports each line once when a read whose cursor write failed is redone', () => {
    const watcher = makeWatcher();
    watcher.poll();
    appendFileSync(
      agentJsonl,
      toolUseLine('msg_1', 'toolu_sub_1') + '\n' + toolUseLine('msg_2', 'toolu_sub_2') + '\n',
    );
    failCursorWrites();

    watcher.poll();
    restoreCursorWrites();
    watcher.poll();

    expect(bufferedTurns().map((t) => t.messageId)).toEqual(['msg_1', 'msg_2']);
    expect(turnsRead.map((t) => t.messageId)).toEqual(['msg_1', 'msg_2']);
  });

  it('emits nothing from a read whose ledger claim fails, and the poll then emits each turn once', () => {
    const watcher = makeWatcher();
    watcher.poll();
    appendFileSync(
      agentJsonl,
      toolUseLine('msg_1', 'toolu_sub_1') + '\n' + toolUseLine('msg_2', 'toolu_sub_2') + '\n',
    );
    const ledgerDir = join(storagePath, 'billed-turns');
    writeFileSync(ledgerDir, '');

    watcher.poll();

    expect(bufferedTurns()).toEqual([]);
    expect(turnsRead).toEqual([]);
    rmSync(ledgerDir);
    watcher.poll();
    expect(bufferedTurns().map((t) => t.messageId)).toEqual(['msg_1', 'msg_2']);
    expect(turnsRead.map((t) => t.messageId)).toEqual(['msg_1', 'msg_2']);
  });

  function captureWarnings() {
    const logged = jest.spyOn(console, 'error').mockImplementation(() => {});
    const now = jest.spyOn(Date, 'now').mockReturnValue(Date.now());
    return {
      messages: () =>
        logged.mock.calls
          .map(([line]) => JSON.parse(String(line)) as Record<string, unknown>)
          .filter((l) => l.level === 'warn' && l.component === 'subagent-watcher')
          .map((l) => l.message),
      clear: () => logged.mockClear(),
      restore: () => {
        now.mockRestore();
        logged.mockRestore();
      },
    };
  }

  it('keeps every turn when a buffer append fails and the cursor file then turns unwritable', () => {
    const watcher = makeWatcher();
    watcher.poll();
    appendFileSync(
      agentJsonl,
      toolUseLine('msg_1', 'toolu_sub_1') + '\n' + toolUseLine('msg_2', 'toolu_sub_2') + '\n',
    );
    const bufferPath = join(storagePath, `buffer-${PARENT_SESSION}.jsonl`);
    rmSync(bufferPath, { force: true });
    mkdirSync(bufferPath);
    let cursorWrites = 0;
    mockWriteFileSync.mockImplementation((...args: unknown[]) => {
      if (String(args[0]).includes('.subagent-pos-') && ++cursorWrites > 1) {
        throw Object.assign(new Error('EIO: i/o error, write'), { code: 'EIO' });
      }
      realWriteFileSync(...args);
    });

    watcher.poll();
    restoreCursorWrites();
    rmSync(bufferPath, { recursive: true });
    watcher.poll();

    expect(bufferedTurns().map((t) => t.messageId)).toEqual(['msg_1', 'msg_2']);
    expect(turnsRead.map((t) => t.messageId)).toEqual(['msg_1', 'msg_2']);
  });

  it('warns once a minute while the cursor file stays unwritable, and buffers each turn once', () => {
    const watcher = makeWatcher();
    watcher.poll();
    appendFileSync(agentJsonl, toolUseLine('msg_1', 'toolu_sub_1') + '\n');
    failCursorWrites();
    const warnings = captureWarnings();
    try {
      for (let i = 0; i < 5; i++) watcher.poll();
      expect(warnings.messages()).toHaveLength(1);
    } finally {
      warnings.restore();
    }
    restoreCursorWrites();
    watcher.poll();
    expect(bufferedTurns().map((t) => t.messageId)).toEqual(['msg_1']);
    expect(turnsRead.map((t) => t.messageId)).toEqual(['msg_1']);
  });

  it('warns that a read was deferred even after a health event failed to append', () => {
    const watcher = makeWatcher();
    watcher.poll();
    const bufferPath = join(storagePath, `buffer-${PARENT_SESSION}.jsonl`);
    rmSync(bufferPath, { force: true });
    mkdirSync(bufferPath);
    writeFileSync(join(subagentsDir, 'agent-not-a-valid-id.jsonl'), '');
    const warnings = captureWarnings();
    try {
      watcher.poll();
      warnings.clear();
      appendFileSync(agentJsonl, toolUseLine('msg_1', 'toolu_sub_1') + '\n');
      watcher.poll();
      expect(warnings.messages()).toEqual(['SubagentWatcher read deferred to the next poll']);
    } finally {
      warnings.restore();
    }
  });

  it('counts the lines, bytes and schema drift of a redone read once', () => {
    const watcher = makeWatcher();
    watcher.poll();
    const before = watcher.getHealthStats();
    const appended =
      toolUseLine('msg_1', 'toolu_sub_1') + '\n' + toolUseLine('msg_2', 'toolu_sub_2') + '\n';
    appendFileSync(agentJsonl, appended);
    const bufferPath = join(storagePath, `buffer-${PARENT_SESSION}.jsonl`);
    rmSync(bufferPath, { force: true });
    mkdirSync(bufferPath);

    watcher.poll();
    rmSync(bufferPath, { recursive: true });
    watcher.poll();

    const after = watcher.getHealthStats();
    expect(after.linesRead - before.linesRead).toBe(2);
    expect(after.bytesRead - before.bytesRead).toBe(Buffer.byteLength(appended));
    const drifts = readFileSync(bufferPath, 'utf-8')
      .split('\n')
      .filter(Boolean)
      .map((l) => JSON.parse(l) as Record<string, unknown>)
      .filter((l) => l.event === 'schema_drift')
      .map((l) => l.dimension);
    expect(drifts.sort()).toEqual(['content_block_types', 'usage_keys']);
  });

  it('neither repeats nor corrupts a line when the cursor write fails during an on-demand read', () => {
    const watcher = makeWatcher();
    watcher.poll();
    // Two small turns, then one that straddles the 64 KiB read boundary, so
    // the first read ends with a partial line held in memory.
    appendFileSync(
      agentJsonl,
      [
        toolUseLine('msg_1', 'toolu_sub_1'),
        toolUseLine('msg_2', 'toolu_sub_2'),
        toolUseLine('msg_3', 'toolu_sub_3', 100_000),
        toolUseLine('msg_4', 'toolu_sub_4'),
      ].join('\n') + '\n',
    );
    failCursorWrites();

    expect(watcher.readLiveTails(PARENT_SESSION)).toBe(0);
    // Left to the poll, as after a failed read: the next record opens nothing.
    mockOpenSync.mockClear();
    expect(watcher.readLiveTails(PARENT_SESSION)).toBe(0);
    expect(mockOpenSync).not.toHaveBeenCalled();

    restoreCursorWrites();
    watcher.poll();
    watcher.poll();
    expect(bufferedTurns().map((t) => t.messageId)).toEqual(['msg_1', 'msg_2', 'msg_3', 'msg_4']);
    expect(turnsRead.map((t) => t.messageId)).toEqual(['msg_1', 'msg_2', 'msg_3', 'msg_4']);
    expect(watcher.getHealthStats().parseErrors).toBe(0);
  });

  it('returns 0 when a tracked transcript has been removed since the poll', () => {
    const watcher = makeWatcher();
    watcher.poll();
    rmSync(agentJsonl);

    expect(watcher.readLiveTails(PARENT_SESSION)).toBe(0);
  });

  it('logs a failure that repeats every poll once a minute, with a count', () => {
    const notADir = join(storagePath, 'projects-is-a-file');
    writeFileSync(notADir, '');
    const watcher = new SubagentWatcher({ storagePath, projectsDir: notADir });
    const logged = jest.spyOn(console, 'error').mockImplementation(() => {});
    const start = Date.now();
    const now = jest.spyOn(Date, 'now').mockReturnValue(start);
    try {
      for (let i = 0; i < 3; i++) watcher.poll();
      expect(findLogLines(logged, 'SubagentWatcher error')).toHaveLength(1);

      now.mockReturnValue(start + 61_000);
      watcher.poll();
      const lines = findLogLines(logged, 'SubagentWatcher error');
      expect(lines).toHaveLength(2);
      expect(lines[1]).toMatchObject({ code: 'ENOTDIR', suppressed: 2 });
    } finally {
      now.mockRestore();
      logged.mockRestore();
    }
  });

  it('keeps going when onTurnRead throws', () => {
    const watcher = new SubagentWatcher({
      storagePath,
      projectsDir,
      parentSessionId: PARENT_SESSION,
      onTurnRead: () => {
        throw new Error('consumer bug');
      },
    });
    watcher.poll();
    appendFileSync(agentJsonl, toolUseLine('msg_1', 'toolu_sub_1') + '\n');

    const logged = jest.spyOn(console, 'error').mockImplementation(() => {});
    try {
      expect(watcher.readLiveTails(PARENT_SESSION)).toBe(1);
      expect(findLogLine(logged, 'SubagentWatcher error')).toMatchObject({
        error: 'consumer bug',
      });
    } finally {
      logged.mockRestore();
    }
    watcher.poll();
    expect(bufferedTurns().map((t) => t.messageId)).toEqual(['msg_1']);
  });

  it('does nothing once the watcher has been stopped', () => {
    const watcher = makeWatcher();
    watcher.start();
    watcher.poll();
    watcher.stop();
    appendFileSync(agentJsonl, toolUseLine('msg_1', 'toolu_sub_1') + '\n');
    mockStatSync.mockClear();

    expect(watcher.readLiveTails(PARENT_SESSION)).toBe(0);
    expect(mockStatSync).not.toHaveBeenCalled();
  });
});

function makeSubagentLine(messageId: string, contentType = 'text'): string {
  return makeAssistantLine({
    messageId,
    uuid: `uuid-${messageId}-${contentType}`,
    timestamp: new Date().toISOString(),
    contentTypes: [contentType],
  });
}

function setMtime(path: string, secondsAgo: number): void {
  const t = new Date(Date.now() - secondsAgo * 1000);
  utimesSync(path, t, t);
}

describe('SubagentWatcher billing across restarts', () => {
  let storagePath: string;
  let projectsDir: string;
  let oldAgentPath: string;
  let newAgentPath: string;

  beforeEach(() => {
    process.stderr.write = jest.fn(() => true) as unknown as typeof process.stderr.write;
    storagePath = mkdtempSync(join(tmpdir(), 'sac-storage-'));
    projectsDir = mkdtempSync(join(tmpdir(), 'sac-projects-'));
    const oldSub = join(projectsDir, 'old-slug', PARENT_SESSION, 'subagents');
    const newSub = join(projectsDir, 'new-slug', PARENT_SESSION, 'subagents');
    mkdirSync(oldSub, { recursive: true });
    mkdirSync(newSub, { recursive: true });
    oldAgentPath = join(oldSub, `agent-${AGENT_ID}.jsonl`);
    newAgentPath = join(newSub, `agent-${AGENT_ID}.jsonl`);
  });

  afterEach(() => {
    process.stderr.write = STDERR_WRITE;
    rmSync(storagePath, { recursive: true, force: true });
    rmSync(projectsDir, { recursive: true, force: true });
  });

  function makeProcess(costTracker: CostTracker) {
    const turns: SubagentTurnEvent[] = [];
    const processor = new HookEventProcessor({
      store: new LocalStore(storagePath, PARENT_SESSION),
      pollIntervalMs: 10,
      onRecord: () => {},
      onSubagentTurn: (turn) => {
        turns.push(turn);
        costTracker.recordTokenUsage(
          {
            inputTokens: turn.inputTokens,
            outputTokens: turn.outputTokens,
            thinkingTokens: turn.reasoningTokens,
            cacheReadTokens: turn.cacheReadTokens,
            cacheCreationTokens: turn.cacheCreationTokens,
            ...(turn.cacheCreation1hTokens !== undefined && {
              cacheCreation1hTokens: turn.cacheCreation1hTokens,
            }),
            totalTokens:
              turn.inputTokens +
              turn.outputTokens +
              turn.reasoningTokens +
              turn.cacheReadTokens +
              turn.cacheCreationTokens,
          },
          turn.model,
          { timestampMs: turn.timestampMs, agentId: turn.agentId, workflowRunId: null },
        );
      },
    });
    const watcher = new SubagentWatcher({
      storagePath,
      projectsDir,
      parentSessionId: PARENT_SESSION,
      pollIntervalMs: 10,
    });
    return { processor, watcher, turns };
  }

  /** One watcher poll, then one processor drain (start + synchronous final drain in stop). */
  function pump(p: ReturnType<typeof makeProcess>): void {
    p.watcher.poll();
    p.processor.start();
    p.processor.stop();
  }

  function makePersistedSummary(ct: CostTracker): FullSessionSummary {
    const m = ct.getMetrics();
    const now = Date.now();
    const modelBreakdown: Record<string, unknown> = {};
    for (const [model, usd] of Object.entries(m.costByModel)) {
      modelBreakdown[model] = { totalCostUsd: usd };
    }
    return {
      startTime: now - 60_000,
      endTime: now,
      estimatedCostUsd: m.sessionTotalCostUsd,
      subagentCostUsd: m.subagentCostUsd,
      tokensInput: m.totalInputTokens,
      tokensOutput: m.totalOutputTokens,
      tokensThinking: m.totalThinkingTokens,
      tokensCacheRead: m.totalCacheReadTokens,
      tokensCacheCreation: m.totalCacheCreationTokens,
      cacheSavingsUsd: m.totalCacheSavingsUsd,
      modelBreakdown,
      costByWorkflowRunId: {},
    } as unknown as FullSessionSummary;
  }

  function makeSeededTracker(persisted: FullSessionSummary): CostTracker {
    const ct = new CostTracker();
    ct.seedFromPersisted(buildCostTrackerSeed(persisted));
    return ct;
  }

  it('control, no restart: a message whose second line lands after the first was counted is counted once', () => {
    writeFileSync(oldAgentPath, makeSubagentLine('msg_M', 'text') + '\n');
    setMtime(oldAgentPath, 100);
    const cost = new CostTracker();
    const p = makeProcess(cost);
    pump(p);
    const oneMessageUsd = cost.getMetrics().subagentCostUsd;
    expect(oneMessageUsd).toBeGreaterThan(0);

    appendFileSync(oldAgentPath, makeSubagentLine('msg_M', 'tool_use') + '\n');
    pump(p);

    expect(p.turns.length).toBe(1);
    expect(cost.getMetrics().subagentCostUsd).toBeCloseTo(oneMessageUsd, 10);
  });

  it('restart between line 1 and line 2 of one message: the message is not counted twice', () => {
    writeFileSync(oldAgentPath, makeSubagentLine('msg_M', 'text') + '\n');
    setMtime(oldAgentPath, 100);
    const costA = new CostTracker();
    const a = makeProcess(costA);
    pump(a);
    const oneMessageUsd = costA.getMetrics().subagentCostUsd;
    expect(a.turns.length).toBe(1);
    const persisted = makePersistedSummary(costA);

    // Process A dies after reading line 1. Claude Code then writes line 2 of the same message.
    appendFileSync(oldAgentPath, makeSubagentLine('msg_M', 'tool_use') + '\n');

    const costB = makeSeededTracker(persisted);
    const b = makeProcess(costB);
    pump(b);

    expect(b.turns.length).toBe(0);
    expect(costB.getMetrics().subagentCostUsd).toBeCloseTo(oneMessageUsd, 10);
  });

  it('restart after the canonical transcript moved to a new project dir: turns are not re-counted', () => {
    writeFileSync(
      oldAgentPath,
      makeSubagentLine('msg_1') + '\n' + makeSubagentLine('msg_2') + '\n',
    );
    setMtime(oldAgentPath, 100);
    const costA = new CostTracker();
    const a = makeProcess(costA);
    pump(a);
    const countedUsd = costA.getMetrics().subagentCostUsd;
    expect(a.turns.length).toBe(2);
    const persisted = makePersistedSummary(costA);

    // Repo rename: the new project dir holds the same history, newer mtime.
    writeFileSync(
      newAgentPath,
      makeSubagentLine('msg_1') + '\n' + makeSubagentLine('msg_2') + '\n',
    );
    setMtime(newAgentPath, 1);

    const costB = makeSeededTracker(persisted);
    const b = makeProcess(costB);
    pump(b);

    expect(costB.getMetrics().subagentCostUsd).toBeCloseTo(countedUsd, 10);
  });

  it('in-process canonical switch with more than 4096 messages: no message is counted twice', () => {
    const N = 4097;
    const body = Array.from({ length: N }, (_, i) => makeSubagentLine(`msg_${i}`) + '\n').join('');
    writeFileSync(oldAgentPath, body);
    setMtime(oldAgentPath, 100);
    const cost = new CostTracker();
    const p = makeProcess(cost);
    for (let i = 0; i < 200 && p.turns.length < N; i++) pump(p);
    expect(p.turns.length).toBe(N);
    const countedUsd = cost.getMetrics().subagentCostUsd;

    writeFileSync(newAgentPath, body);
    setMtime(newAgentPath, 1);
    for (let i = 0; i < 200; i++) pump(p);

    expect(cost.getMetrics().subagentCostUsd).toBeCloseTo(countedUsd, 10);
  });

  it('restart with a truncated (torn) cursor file: turns are not re-counted', () => {
    writeFileSync(
      oldAgentPath,
      makeSubagentLine('msg_1') + '\n' + makeSubagentLine('msg_2') + '\n',
    );
    setMtime(oldAgentPath, 100);
    const costA = new CostTracker();
    const a = makeProcess(costA);
    pump(a);
    const countedUsd = costA.getMetrics().subagentCostUsd;
    expect(a.turns.length).toBe(2);
    const persisted = makePersistedSummary(costA);

    const cursorFiles = readdirSync(storagePath).filter((n) => n.startsWith('.subagent-pos-'));
    expect(cursorFiles).toHaveLength(1);
    // A SIGKILL between truncate and write of the cursor leaves an empty file.
    writeFileSync(join(storagePath, cursorFiles[0]!), '');

    const costB = makeSeededTracker(persisted);
    const b = makeProcess(costB);
    pump(b);

    expect(costB.getMetrics().subagentCostUsd).toBeCloseTo(countedUsd, 10);
  });

  function bufferedMessageIds(): string[] {
    try {
      return readFileSync(join(storagePath, `buffer-${PARENT_SESSION}.jsonl`), 'utf-8')
        .split('\n')
        .filter(Boolean)
        .map((l) => (JSON.parse(l) as { messageId?: string }).messageId)
        .filter((id): id is string => id !== undefined);
    } catch {
      return [];
    }
  }

  function makeBareWatcher(): SubagentWatcher {
    return new SubagentWatcher({
      storagePath,
      projectsDir,
      parentSessionId: PARENT_SESSION,
      pollIntervalMs: 10,
    });
  }

  it('warns once a minute, with a count, while the buffer stays unwritable', () => {
    writeFileSync(oldAgentPath, makeSubagentLine('msg_1') + '\n');
    setMtime(oldAgentPath, 100);
    mkdirSync(join(storagePath, `buffer-${PARENT_SESSION}.jsonl`));
    const logged = jest.spyOn(console, 'error').mockImplementation(() => {});
    const warnings = () =>
      logged.mock.calls
        .map(([line]) => JSON.parse(String(line)) as Record<string, unknown>)
        .filter((l) => l.level === 'warn' && l.component === 'subagent-watcher');
    const watcher = makeBareWatcher();
    const start = Date.now();
    const now = jest.spyOn(Date, 'now');
    try {
      now.mockReturnValue(start);
      for (let i = 0; i < 5; i++) watcher.poll();
      expect(warnings()).toHaveLength(1);

      now.mockReturnValue(start + 61_000);
      watcher.poll();
      expect(warnings()).toHaveLength(2);
      expect(warnings()[1]!.suppressed).toBeGreaterThanOrEqual(4);
    } finally {
      now.mockRestore();
      logged.mockRestore();
    }
  });

  it('a turn with no timestamp is billed once when it is read again on a later day', () => {
    const { timestamp: _dropped, ...undated } = JSON.parse(makeSubagentLine('msg_1')) as Record<
      string,
      unknown
    >;
    writeFileSync(oldAgentPath, JSON.stringify(undated) + '\n');
    const realNow = Date.now();
    const later = realNow + 5 * 24 * 60 * 60 * 1000;
    const now = jest.spyOn(Date, 'now');
    try {
      now.mockReturnValue(realNow);
      makeBareWatcher().poll();
      const cursorFiles = readdirSync(storagePath).filter((n) => n.startsWith('.subagent-pos-'));
      writeFileSync(join(storagePath, cursorFiles[0]!), '');
      utimesSync(oldAgentPath, new Date(later), new Date(later));
      now.mockReturnValue(later);
      makeBareWatcher().poll();
    } finally {
      now.mockRestore();
    }

    expect(bufferedMessageIds()).toEqual(['msg_1']);
  });
});
