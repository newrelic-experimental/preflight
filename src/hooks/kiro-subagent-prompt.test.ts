import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { SkillActivationTracker } from '../metrics/skill-activation-tracker.js';
import { LocalStore } from '../storage/local-store.js';
import type { ToolCallRecord } from '../storage/types.js';
import {
  hookStdin,
  loadPlatformFixture,
  type FixtureEvent,
} from '../../test/fixtures/platforms/platform-fixture.js';
import { processHook } from './collector-script.js';
import {
  HookEventProcessor,
  type BoundaryFrame,
  type SessionStartFrame,
} from './event-processor.js';

/**
 * Kiro CLI engine v3 runs a subagent as a nested session under the parent's
 * session id. These tests drive the recorded session through the collector and
 * the event processor to check the nested events stop acting as a new prompt
 * and a new session.
 */

let tmpDir: string;
const originalEnv = { ...process.env };
let stderrSpy: ReturnType<typeof jest.spyOn>;
let stdoutSpy: ReturnType<typeof jest.spyOn>;

beforeEach(() => {
  stderrSpy = jest.spyOn(console, 'error').mockImplementation(() => undefined);
  stdoutSpy = jest.spyOn(process.stdout, 'write').mockImplementation(() => true);
  tmpDir = mkdtempSync(join(tmpdir(), 'nr-kiro-subagent-'));
  mkdirSync(tmpDir, { recursive: true });
  process.env.NEW_RELIC_AI_MCP_STORAGE_PATH = tmpDir;
  process.env.NEW_RELIC_AI_MCP_BUFFER_PATH = join(tmpDir, 'buffer.jsonl');
  process.env.MCP_CLIENT = 'kiro';
  delete process.env.NEW_RELIC_AI_MCP_RECORD_CONTENT;
});

afterEach(() => {
  stderrSpy.mockRestore();
  stdoutSpy.mockRestore();
  rmSync(tmpDir, { recursive: true, force: true });
  process.env = { ...originalEnv };
});

interface Outcome {
  readonly records: ToolCallRecord[];
  readonly prompts: BoundaryFrame[];
  readonly starts: SessionStartFrame[];
  readonly stamps: Array<string | null>;
}

function replay(events: readonly FixtureEvent[]): Outcome {
  for (const event of events) processHook(hookStdin(event));
  const records: ToolCallRecord[] = [];
  const prompts: BoundaryFrame[] = [];
  const starts: SessionStartFrame[] = [];
  const stamps: Array<string | null> = [];
  const tracker = new SkillActivationTracker();
  const store = new LocalStore(tmpDir);
  new HookEventProcessor({
    store,
    onRecord: (record) => {
      records.push(record);
      stamps.push(tracker.recordToolCall(record)?.name ?? null);
    },
    onUserPromptSubmit: (frame) => {
      prompts.push(frame);
      tracker.recordPrompt(
        frame.sessionId,
        frame.slashCommand ?? null,
        frame.timestamp,
        frame.cwd,
        frame.platform,
      );
    },
    onSessionStart: (frame) => starts.push(frame),
  }).processEvents(store.drainBuffer());
  return { records, prompts, starts, stamps };
}

const isSubagentCall = (e: FixtureEvent): boolean => e.payload.tool_name === 'invoke_sub_agent';

// 3.10.2 nests a SessionStart and a UserPromptSubmit under the parent for each
// subagent; 3.12.1 nests only the UserPromptSubmit. Both shapes are still replayed.
describe.each([
  ['3.12.1', 'subagent', 'parallel-subagents'],
  ['3.10.2', 'subagent-nested-session', 'parallel-subagents-nested-session'],
])('Kiro CLI %s subagent (recorded payloads)', (_version, single, double) => {
  const subagent = (): FixtureEvent[] => loadPlatformFixture('kiro-cli', single).events;

  it('counts one user prompt and one session start for the user turn', () => {
    const { prompts, starts } = replay(subagent());

    expect(prompts).toHaveLength(1);
    expect(starts).toHaveLength(1);
  });

  it('still records the subagent call and the tool the subagent ran', () => {
    const { records } = replay(subagent());

    expect(records.map((r) => r.toolName)).toEqual(['Bash', 'Agent']);
  });

  it('keeps a skill run open across the subagent', () => {
    const skill = loadPlatformFixture('kiro-cli', 'skill-and-steering-load').events.filter(
      (e) => e.hook !== 'UserPromptSubmit' && e.hook !== 'Stop',
    );
    const events = subagent().filter((e) => e.hook !== 'UserPromptSubmit' && e.hook !== 'Stop');
    const afterSubagent = events.filter((e) => e.payload.tool_name === 'execute_bash');
    const { records, stamps } = replay([...skill, ...events, ...afterSubagent]);

    const names = records.map((r) => r.toolName);
    expect(stamps[names.lastIndexOf('Bash')]).toBe('capture-probe');
  });

  it('counts a prompt again once the subagent call has returned', () => {
    const events = subagent();
    const prompt = events.find((e) => e.hook === 'UserPromptSubmit')!;
    const stop = events.find((e) => e.hook === 'Stop')!;
    const { prompts } = replay([...events.slice(0, -1), prompt, stop]);

    expect(prompts).toHaveLength(2);
  });

  it('counts the next prompt when a subagent call never returned but the turn stopped', () => {
    const events = subagent();
    const prompt = events.find((e) => e.hook === 'UserPromptSubmit')!;
    const withoutPost = events.filter((e) => !(e.hook === 'PostToolUse' && isSubagentCall(e)));
    const { prompts } = replay([...withoutPost, prompt]);

    expect(prompts).toHaveLength(2);
  });

  it('counts a prompt that arrives long after a subagent call that never returned', () => {
    const sessionId = 'sess-stuck';
    const store = new LocalStore(tmpDir);
    const prompts: BoundaryFrame[] = [];
    const processor = new HookEventProcessor({
      store,
      onRecord: () => undefined,
      onUserPromptSubmit: (frame) => prompts.push(frame),
    });
    const at = (timestamp: number) => ({ sessionId, timestamp, platform: 'kiro' });
    processor.processEvents([
      { mode: 'pre', tool: 'invoke_sub_agent', ...at(1_000) },
      { mode: 'user_prompt_submit', tool: 'user_prompt_submit', ...at(2_000) },
      { mode: 'user_prompt_submit', tool: 'user_prompt_submit', ...at(1_000 + 31 * 60_000) },
    ]);

    expect(prompts.map((p) => p.timestamp)).toEqual([1_000 + 31 * 60_000]);
  });

  describe('two subagents started in one step (recorded payloads)', () => {
    const parallel = (): FixtureEvent[] => loadPlatformFixture('kiro-cli', double).events;

    it('opens both calls before either returns, and the second to start returns first', () => {
      const calls = parallel().filter(isSubagentCall);
      const hooks = calls.map((e) => e.hook);
      const prompts = calls.map((e) => e.payload.tool_input);
      expect(hooks).toEqual(['PreToolUse', 'PreToolUse', 'PostToolUse', 'PostToolUse']);
      expect(prompts[2]).toEqual(prompts[1]);
      expect(prompts[3]).toEqual(prompts[0]);
    });

    it('counts one user prompt and one session start for the user turn', () => {
      const { prompts, starts } = replay(parallel());

      expect(prompts).toHaveLength(1);
      expect(starts).toHaveLength(1);
    });

    it('records both subagent calls and the tool each subagent ran', () => {
      const { records } = replay(parallel());

      expect(records.map((r) => r.toolName).sort()).toEqual(['Agent', 'Agent', 'Bash', 'Read']);
    });

    it('ends the turn with one Stop and no nested Stop', () => {
      const stops = parallel().flatMap((e, i) => (e.hook === 'Stop' ? [i] : []));

      expect(stops).toEqual([parallel().length - 1]);
    });

    it('keeps suppressing a nested prompt that arrives between the two returns', () => {
      const events = parallel();
      const nested = events.filter((e) => e.hook === 'UserPromptSubmit').at(-1)!;
      const firstReturn = events.findIndex((e) => e.hook === 'PostToolUse' && isSubagentCall(e));
      const { prompts } = replay([
        ...events.slice(0, firstReturn + 1),
        nested,
        ...events.slice(firstReturn + 1),
      ]);

      expect(prompts).toHaveLength(1);
    });

    it('counts a prompt again once both calls have returned', () => {
      const events = parallel();
      const prompt = events.find((e) => e.hook === 'UserPromptSubmit')!;
      const stop = events.find((e) => e.hook === 'Stop')!;
      const { prompts } = replay([...events.slice(0, -1), prompt, stop]);

      expect(prompts).toHaveLength(2);
    });
  });

  it('keeps suppressing until the last of two parallel subagent calls returns, whichever returns first', () => {
    const sessionId = 'sess-parallel';
    const store = new LocalStore(tmpDir);
    const prompts: BoundaryFrame[] = [];
    const processor = new HookEventProcessor({
      store,
      onRecord: () => undefined,
      onUserPromptSubmit: (frame) => prompts.push(frame),
    });
    const at = (timestamp: number) => ({ sessionId, timestamp, platform: 'kiro' });
    const prompt = (timestamp: number) =>
      ({ mode: 'user_prompt_submit', tool: 'user_prompt_submit', ...at(timestamp) }) as const;
    processor.processEvents([
      { mode: 'pre', tool: 'invoke_sub_agent', toolUseId: 'first', ...at(1_000) },
      { mode: 'pre', tool: 'invoke_sub_agent', toolUseId: 'second', ...at(1_100) },
      prompt(1_200),
      { mode: 'post', tool: 'invoke_sub_agent', toolUseId: 'second', success: true, ...at(2_000) },
      prompt(2_100),
      { mode: 'post', tool: 'invoke_sub_agent', toolUseId: 'first', success: true, ...at(3_000) },
      prompt(3_100),
    ]);

    expect(prompts.map((p) => p.timestamp)).toEqual([3_100]);
  });
});
