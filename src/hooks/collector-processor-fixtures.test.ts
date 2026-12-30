import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';

import {
  hookStdin,
  loadPlatformFixture,
  type FixtureEvent,
} from '../../test/fixtures/platforms/platform-fixture.js';
import { LocalStore } from '../storage/local-store.js';
import type { ToolCallRecord } from '../storage/types.js';
import { processHook } from './collector-script.js';
import { HookEventProcessor, type BoundaryFrame } from './event-processor.js';

let tmpDir: string;
let store: LocalStore;
const originalEnv = { ...process.env };

beforeEach(() => {
  jest.spyOn(console, 'error').mockImplementation(() => undefined);
  jest.spyOn(process.stdout, 'write').mockImplementation(() => true);
  jest.spyOn(process.stderr, 'write').mockImplementation(() => true);
  tmpDir = resolve(
    tmpdir(),
    `nr-fixture-processor-${Date.now()}-${Math.random().toString(36).slice(2)}`,
  );
  mkdirSync(tmpDir, { recursive: true });
  process.env.NEW_RELIC_AI_MCP_STORAGE_PATH = tmpDir;
  process.env.NEW_RELIC_AI_MCP_BUFFER_PATH = resolve(tmpDir, 'buffer.jsonl');
  delete process.env.NEW_RELIC_AI_MCP_RECORD_CONTENT;
  store = new LocalStore(tmpDir);
  store.initialize();
});

afterEach(() => {
  jest.restoreAllMocks();
  rmSync(tmpDir, { recursive: true, force: true });
  process.env = { ...originalEnv };
});

/** Empties the buffer, the minted ids and the store, so one test can replay a recording twice. */
function startOver(): void {
  rmSync(tmpDir, { recursive: true, force: true });
  mkdirSync(tmpDir, { recursive: true });
  store = new LocalStore(tmpDir);
  store.initialize();
}

/**
 * Pipes `events` through the collector one hook call at a time, drains the buffer
 * it wrote, and gives the lines to the event processor. A pre still open at the
 * end is counted by `stop()`, as the processor does for a call that never ends.
 */
function countCalls(events: readonly FixtureEvent[], platformStamp: string): ToolCallRecord[] {
  process.env.NEW_RELIC_AI_PLATFORM = platformStamp;
  for (const event of events) processHook(hookStdin(event));
  const records: ToolCallRecord[] = [];
  const processor = new HookEventProcessor({
    store,
    onRecord: (record) => records.push(record),
  });
  processor.processEvents(store.drainBuffer());
  processor.stop();
  return records;
}

describe('collector and event processor replaying a recording in the order it was captured', () => {
  it('counts one call per tool call when Copilot posts in another order than its pres', () => {
    const fixture = loadPlatformFixture('copilot-cli', 'read-shell-failed-read');
    const records = countCalls(fixture.events, 'copilot');
    expect(records.map((r) => r.toolName).sort()).toEqual(['Bash', 'Read', 'Read']);
    expect(records.every((r) => r.durationMs !== null)).toBe(true);
    expect(records.filter((r) => r.success === false)).toHaveLength(1);
  });

  it('pairs the two subagent calls Kiro opens before any post, and the calls around them', () => {
    const fixture = loadPlatformFixture('kiro-cli', 'parallel-subagents');
    const records = countCalls(fixture.events, 'kiro');
    expect(records.filter((r) => r.toolName === 'Agent')).toHaveLength(2);
    expect(records).toHaveLength(4);
    expect(records.every((r) => r.durationMs !== null)).toBe(true);
  });

  it('pairs the two context loads Kiro opens before either post', () => {
    const fixture = loadPlatformFixture('kiro-cli', 'skill-and-steering-load-pres-first');
    const records = countCalls(fixture.events, 'kiro');
    expect(records).toHaveLength(2);
    expect(records.every((r) => r.durationMs !== null)).toBe(true);
  });

  it('records a Copilot app skill call as Skill with the name of the skill it loaded', () => {
    // Only the events the app's documented hooks file sends to the collector.
    const sent = loadPlatformFixture('copilot-app', 'skill-load').events.filter((e) =>
      ['PreToolUse', 'PostToolUse', 'PostToolUseFailure'].includes(e.hook),
    );
    const skill = countCalls(sent, 'copilot-app').filter((r) => r.toolName === 'Skill');
    expect(skill.map((r) => r.skillName)).toEqual(['greet']);
  });

  it('records the Edit Claude Code asked approval for and never ran as rejected', () => {
    const fixture = loadPlatformFixture('claude-code', 'denied-edit');
    const records = countCalls(fixture.events, 'claude-code');
    expect(records.map((r) => [r.toolName, r.success, r.errorType])).toEqual([
      ['Read', true, undefined],
      ['Edit', false, 'rejected'],
    ]);
  });

  it('counts a call a deny rule refused once, as unpaired, since no post comes', () => {
    const fixture = loadPlatformFixture('copilot-cli', 'denied');
    const records = countCalls(fixture.events, 'copilot');
    expect(records).toHaveLength(1);
    expect(records[0]!.durationMs).toBeNull();
  });
});

const isPost = (e: FixtureEvent): boolean => /^posttooluse(failure)?$/i.test(e.hook);

/** `events` with the posts at `a` and `b`, counted among the posts only, swapped. */
function swapPosts(events: readonly FixtureEvent[], a: number, b: number): FixtureEvent[] {
  const slots = events.flatMap((e, i) => (isPost(e) ? [i] : []));
  const out = [...events];
  out[slots[a]!] = events[slots[b]!]!;
  out[slots[b]!] = events[slots[a]!]!;
  return out;
}

/** `events` with every post sent a second time right after itself. */
const withEachPostTwice = (events: readonly FixtureEvent[]): FixtureEvent[] =>
  events.flatMap((e) => (isPost(e) ? [e, e] : [e]));

const outcomes = (records: readonly ToolCallRecord[]): string[] =>
  records
    .map((r) => `${r.toolName}:${r.success}:${r.durationMs === null ? 'unpaired' : 'paired'}`)
    .sort();

// The recordings below were captured in the order the platform sent them. These
// replays reorder or repeat their events, which no recording shows a platform doing.
describe.each([
  ['copilot-cli', 'copilot'],
  ['copilot-cli-pascal', 'copilot'],
])(
  'collector and event processor replaying %s/read-shell-failed-read with a post sent twice',
  (platform, stamp) => {
    it('counts each call once and leaves its outcome as the first post set it', () => {
      const fixture = loadPlatformFixture(platform, 'read-shell-failed-read');
      const once = countCalls(fixture.events, stamp);
      startOver();
      const twice = countCalls(withEachPostTwice(fixture.events), stamp);
      expect(outcomes(twice)).toEqual(outcomes(once));
      expect(twice).toHaveLength(3);
    });
  },
);

describe('collector and event processor replaying copilot-cli/read-shell-failed-read with two posts swapped', () => {
  it('keeps the failure on the call that failed, by the id its pre carried', () => {
    const fixture = loadPlatformFixture('copilot-cli', 'read-shell-failed-read');
    const failed = fixture.events.find((e) => e.hook === 'postToolUseFailure')!;
    const records = countCalls(swapPosts(fixture.events, 0, 1), 'copilot');
    expect(records).toHaveLength(3);
    expect(records.every((r) => r.durationMs !== null)).toBe(true);
    const failures = records.filter((r) => r.success === false);
    expect(failures.map((r) => r.toolUseId)).toEqual([failed.payload.toolCallId]);
  });
});

/** `events` with `tool_use_id` removed, the shape Kiro CLI sent before it numbered its calls. */
const withoutIds = (events: readonly FixtureEvent[]): FixtureEvent[] =>
  events.map((e) => {
    const { tool_use_id: _id, ...payload } = e.payload;
    return { ...e, payload };
  });

describe.each([['kiro-ide'], ['kiro-cli']] as const)(
  'collector and event processor replaying %s/shell-exit-codes',
  (platform) => {
    it('records each shell call with its exit code and the outcome the shell rule gives', () => {
      const fixture = loadPlatformFixture(platform, 'shell-exit-codes');
      const records = countCalls(fixture.events, 'kiro');
      expect(records.every((r) => r.toolName === 'Bash')).toBe(true);
      expect(records.map((r) => [r.exitCode, r.success])).toEqual([
        [1, true],
        [0, true],
        [127, false],
      ]);
    });
  },
);

describe('collector and event processor replaying kiro-cli/read-shell-failed-read with a post sent twice', () => {
  it('counts each call once, by the id Kiro sends, where the same events without it count more', () => {
    const fixture = loadPlatformFixture('kiro-cli', 'read-shell-failed-read');
    expect(fixture.events.some((e) => 'tool_use_id' in e.payload)).toBe(true);
    const once = countCalls(fixture.events, 'kiro');
    startOver();
    const twice = countCalls(withEachPostTwice(fixture.events), 'kiro');
    startOver();
    const twiceWithoutIds = countCalls(withEachPostTwice(withoutIds(fixture.events)), 'kiro');
    expect(once).toHaveLength(3);
    expect(twice).toHaveLength(3);
    expect(outcomes(twice)).toEqual(outcomes(once));
    expect(twiceWithoutIds).toHaveLength(6);
  });
});

describe('collector and event processor replaying kiro-cli/parallel-subagents with the subagent posts swapped', () => {
  it('still pairs both subagent calls, by the id each pre and post carries', () => {
    const fixture = loadPlatformFixture('kiro-cli', 'parallel-subagents');
    const captured = countCalls(fixture.events, 'kiro');
    startOver();
    const subagentPosts = fixture.events.filter(
      (e) => isPost(e) && e.payload.tool_name === 'invoke_sub_agent',
    );
    expect(subagentPosts).toHaveLength(2);
    const postSlots = fixture.events.filter(isPost);
    const [a, b] = subagentPosts.map((e) => postSlots.indexOf(e)) as [number, number];
    const records = countCalls(swapPosts(fixture.events, a, b), 'kiro');
    expect(outcomes(records)).toEqual(outcomes(captured));
    expect(records).toHaveLength(4);
    expect(records.every((r) => r.durationMs !== null)).toBe(true);
  });
});

/** Like `countCalls`, and also the user prompts the processor reports. */
function countCallsAndPrompts(
  events: readonly FixtureEvent[],
  platformStamp: string,
): { records: ToolCallRecord[]; prompts: BoundaryFrame[] } {
  process.env.NEW_RELIC_AI_PLATFORM = platformStamp;
  for (const event of events) processHook(hookStdin(event));
  const records: ToolCallRecord[] = [];
  const prompts: BoundaryFrame[] = [];
  const processor = new HookEventProcessor({
    store,
    onRecord: (record) => records.push(record),
    onUserPromptSubmit: (frame) => prompts.push(frame),
  });
  processor.processEvents(store.drainBuffer());
  processor.stop();
  return { records, prompts };
}

const vsCode = (scenario: string): FixtureEvent[] =>
  loadPlatformFixture('copilot-vscode', scenario).events;

/** `events` with `extra` inserted right after the first event `after` matches. */
function insertAfter(
  events: readonly FixtureEvent[],
  after: (e: FixtureEvent) => boolean,
  extra: FixtureEvent,
): FixtureEvent[] {
  const at = events.findIndex(after) + 1;
  return [...events.slice(0, at), extra, ...events.slice(at)];
}

describe('collector and event processor replaying VS Code agent hooks', () => {
  it('records a call the user skipped as denied, not as a success', () => {
    expect(countCalls(vsCode('denied-shell'), 'copilot')).toEqual([
      expect.objectContaining({
        toolName: 'Bash',
        success: false,
        errorType: 'denied',
        durationMs: null,
      }),
    ]);
  });

  it('records the file a single-file multi-replace edited', () => {
    const records = countCalls(vsCode('write-multi-replace'), 'copilot');
    expect(records.find((r) => r.toolName === 'Edit')!.filePath).toBe('/work/project/math.js');
  });

  it('counts one user prompt for a turn that ran a subagent, and the calls inside it', () => {
    const { records, prompts } = countCallsAndPrompts(vsCode('subagent'), 'copilot');
    expect(prompts).toHaveLength(1);
    expect(records.map((r) => r.toolName)).toEqual(['Bash', 'Agent']);
  });

  it('counts a prompt again once the subagent call has returned, before the turn stops', () => {
    const events = vsCode('subagent');
    const prompt = events.find((e) => e.hook === 'UserPromptSubmit')!;
    const isSubagentPost = (e: FixtureEvent): boolean =>
      e.hook === 'PostToolUse' && e.payload.tool_name === 'runSubagent';
    const { prompts } = countCallsAndPrompts(
      insertAfter(events, isSubagentPost, prompt),
      'copilot',
    );
    expect(prompts).toHaveLength(2);
  });

  it("counts the user's next prompt when the subagent never reports back and no Stop comes", () => {
    const events = vsCode('subagent');
    const prompt = events.find((e) => e.hook === 'UserPromptSubmit')!;
    const innerPost = events.findIndex(
      (e) => e.hook === 'PostToolUse' && e.payload.tool_name === 'run_in_terminal',
    );
    const { prompts } = countCallsAndPrompts(
      [...events.slice(0, innerPost + 1), prompt],
      'copilot',
    );
    expect(prompts).toHaveLength(2);
  });

  it('counts a prompt the user types while the subagent runs, after its own nested prompt', () => {
    const events = vsCode('subagent');
    const prompt = events.find((e) => e.hook === 'UserPromptSubmit')!;
    const isInnerPre = (e: FixtureEvent): boolean =>
      e.hook === 'PreToolUse' && e.payload.tool_name === 'run_in_terminal';
    const { prompts } = countCallsAndPrompts(insertAfter(events, isInnerPre, prompt), 'copilot');
    expect(prompts).toHaveLength(2);
  });

  it('counts a prompt again once the user skipped a subagent call', () => {
    const events = vsCode('subagent');
    const pre = events.find(
      (e) => e.hook === 'PreToolUse' && e.payload.tool_name === 'runSubagent',
    )!;
    const skip = vsCode('denied-shell').find((e) => e.hook === 'PostToolUse')!;
    const skipped: FixtureEvent = {
      hook: 'PostToolUse',
      payload: {
        ...pre.payload,
        hook_event_name: 'PostToolUse',
        tool_response: skip.payload.tool_response,
      },
    };
    const prompt = events.find((e) => e.hook === 'UserPromptSubmit')!;
    const { prompts } = countCallsAndPrompts(
      [...events.slice(0, events.indexOf(pre) + 1), skipped, prompt],
      'copilot',
    );
    expect(prompts).toHaveLength(2);
  });
});

describe('collector and event processor replaying a Copilot CLI subagent call', () => {
  it('still counts a user prompt sent while the task call is open, since its subagent has a session of its own', () => {
    const events = loadPlatformFixture('copilot-cli', 'subagent').events;
    const prompt = events.find((e) => e.hook === 'userPromptSubmitted')!;
    const isTaskPre = (e: FixtureEvent): boolean =>
      e.hook === 'preToolUse' && e.payload.toolName === 'task';
    const { prompts } = countCallsAndPrompts(insertAfter(events, isTaskPre, prompt), 'copilot');
    expect(prompts).toHaveLength(2);
  });
});
