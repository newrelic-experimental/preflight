import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { SkillActivationTracker } from '../metrics/skill-activation-tracker.js';
import { LocalStore } from '../storage/local-store.js';
import type { SkillStamp, ToolCallRecord } from '../storage/types.js';
import {
  hookStdin,
  loadPlatformFixture,
  type FixtureEvent,
} from '../../test/fixtures/platforms/platform-fixture.js';
import { processHook } from './collector-script.js';
import { HookEventProcessor } from './event-processor.js';

/**
 * Drives recorded Kiro CLI payloads through the shipped path: the collector
 * writes the buffer, the event processor pairs the events, and the skill
 * tracker decides which calls open a run.
 */

let tmpDir: string;
let bufferPath: string;
const originalEnv = { ...process.env };
let stderrSpy: ReturnType<typeof jest.spyOn>;
let stdoutSpy: ReturnType<typeof jest.spyOn>;

beforeEach(() => {
  stderrSpy = jest.spyOn(console, 'error').mockImplementation(() => undefined);
  stdoutSpy = jest.spyOn(process.stdout, 'write').mockImplementation(() => true);
  tmpDir = mkdtempSync(join(tmpdir(), 'nr-kiro-skill-'));
  mkdirSync(tmpDir, { recursive: true });
  bufferPath = join(tmpDir, 'buffer.jsonl');
  process.env.NEW_RELIC_AI_MCP_STORAGE_PATH = tmpDir;
  process.env.NEW_RELIC_AI_MCP_BUFFER_PATH = bufferPath;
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
  readonly opened: SkillStamp[];
}

function replay(events: readonly FixtureEvent[]): Outcome {
  for (const event of events) processHook(hookStdin(event));
  const records: ToolCallRecord[] = [];
  const opened: SkillStamp[] = [];
  const tracker = new SkillActivationTracker({ onRunOpened: (stamp) => opened.push(stamp) });
  const store = new LocalStore(tmpDir);
  new HookEventProcessor({
    store,
    onRecord: (record) => {
      records.push(record);
      tracker.recordToolCall(record);
    },
    onUserPromptSubmit: (frame) =>
      tracker.recordPrompt(
        frame.sessionId,
        frame.slashCommand ?? null,
        frame.timestamp,
        frame.cwd,
        frame.platform,
      ),
  }).processEvents(store.drainBuffer());
  return { records, opened };
}

describe('Kiro CLI skill loads (recorded payloads)', () => {
  it('opens a run for the skill load and none for the steering load beside it', () => {
    const fixture = loadPlatformFixture('kiro-cli', 'skill-and-steering-load');
    const { records, opened } = replay(fixture.events);

    expect(records.map((r) => [r.toolName, r.skillName])).toEqual([
      ['disclose_context', undefined],
      ['Skill', 'capture-probe'],
    ]);
    expect(opened.map((s) => [s.name, s.source])).toEqual([['capture-probe', 'tool']]);
  });

  it('opens one tool run, not a second slash run, when a skill is run with /<name>', () => {
    const fixture = loadPlatformFixture('kiro-cli', 'skill-slash-command');
    const { records, opened } = replay(fixture.events);

    expect(records.map((r) => [r.toolName, r.skillName])).toEqual([['Skill', 'capture-probe']]);
    expect(opened.map((s) => [s.name, s.source])).toEqual([['capture-probe', 'tool']]);
  });

  it('opens no run for a slash command that loads nothing', () => {
    const fixture = loadPlatformFixture('kiro-cli', 'skill-slash-command');
    const promptOnly = fixture.events.filter((e) => e.hook === 'UserPromptSubmit');
    const { records, opened } = replay(promptOnly);

    expect(records).toEqual([]);
    expect(opened).toEqual([]);
  });

  it('names each call from its own post when the posts arrive in the other order', () => {
    const fixture = loadPlatformFixture('kiro-cli', 'skill-and-steering-load');
    const pres = fixture.events.filter((e) => e.hook === 'PreToolUse');
    const posts = fixture.events.filter((e) => e.hook === 'PostToolUse');
    const { records, opened } = replay([...pres, ...posts.reverse()]);

    expect(records.filter((r) => r.skillName !== undefined).map((r) => r.skillName)).toEqual([
      'capture-probe',
    ]);
    expect(opened.map((s) => s.name)).toEqual(['capture-probe']);
  });

  it('opens a run when the skill post arrives without its pre', () => {
    const fixture = loadPlatformFixture('kiro-cli', 'skill-and-steering-load');
    const { records, opened } = replay(fixture.events.filter((e) => e.hook === 'PostToolUse'));

    expect(records.map((r) => [r.toolName, r.skillName])).toEqual([
      ['disclose_context', undefined],
      ['Skill', 'capture-probe'],
    ]);
    expect(opened.map((s) => [s.name, s.source])).toEqual([['capture-probe', 'tool']]);
  });

  it('opens no run when the skill load is rejected', () => {
    const fixture = loadPlatformFixture('kiro-cli', 'skill-and-steering-load');
    const denied = fixture.events.map((event) =>
      event.hook === 'PostToolUse'
        ? {
            ...event,
            payload: {
              ...event.payload,
              tool_response: 'The user rejected this tool call: this run does not allow this call.',
            },
          }
        : event,
    );
    const { records, opened } = replay(denied);

    expect(records.map((r) => r.toolName)).toEqual(['disclose_context', 'disclose_context']);
    expect(opened).toEqual([]);
  });

  it('keeps the skill body out of the buffer', () => {
    const fixture = loadPlatformFixture('kiro-cli', 'skill-and-steering-load');
    for (const event of fixture.events) processHook(hookStdin(event));

    const buffer = readFileSync(bufferPath, 'utf8');
    expect(buffer).toContain('capture-probe');
    expect(buffer).not.toContain('reply with exactly');
    expect(buffer).not.toContain('Relative paths in this skill');
  });
});

describe('Kiro Power loads (recorded payloads)', () => {
  it.each(['kiro-cli', 'kiro-ide'])(
    "%s opens a run named <power>:<skill> for a Power's skill and none for its steering file",
    (platform) => {
      const fixture = loadPlatformFixture(platform, 'power-skill-and-steering-load');
      const { records, opened } = replay(fixture.events);

      expect(records.map((r) => [r.toolName, r.skillName])).toEqual([
        ['Skill', 'pf-zebra:zebra-setup'],
        ['kiro_powers', undefined],
      ]);
      expect(opened.map((s) => [s.name, s.source])).toEqual([['pf-zebra:zebra-setup', 'tool']]);
    },
  );

  it('opens a run when the Power skill post arrives without its pre', () => {
    const fixture = loadPlatformFixture('kiro-cli', 'power-skill-and-steering-load');
    const { opened } = replay(fixture.events.filter((e) => e.hook === 'PostToolUse'));

    expect(opened.map((s) => s.name)).toEqual(['pf-zebra:zebra-setup']);
  });

  it('opens no run when the Power skill read is rejected', () => {
    const fixture = loadPlatformFixture('kiro-cli', 'power-skill-and-steering-load');
    const denied = fixture.events.map((event) =>
      event.hook === 'PostToolUse'
        ? {
            ...event,
            payload: {
              ...event.payload,
              tool_response: 'The user rejected this tool call: this run does not allow this call.',
            },
          }
        : event,
    );
    const { records, opened } = replay(denied);

    expect(records.map((r) => r.toolName)).toEqual(['kiro_powers', 'kiro_powers']);
    expect(opened).toEqual([]);
  });

  it('opens no run for a Power call that is not a skill read, whatever it names', () => {
    const fixture = loadPlatformFixture('kiro-cli', 'power-skill-and-steering-load');
    const notARead = fixture.events.map((event) =>
      event.hook === 'PreToolUse' || event.hook === 'PostToolUse'
        ? {
            ...event,
            payload: {
              ...event.payload,
              tool_input: { powerName: 'pf-zebra', action: 'activate', skillName: 'zebra-setup' },
              ...(event.hook === 'PostToolUse' && {
                tool_response: 'Skill directory: /home/user/.kiro/powers/installed/pf-zebra',
              }),
            },
          }
        : event,
    );
    const { records, opened } = replay(notARead);

    expect(records.map((r) => r.toolName)).toEqual(['kiro_powers', 'kiro_powers']);
    expect(opened).toEqual([]);
  });

  function withSkillInput(events: readonly FixtureEvent[], input: Record<string, unknown>) {
    return events.map((event) =>
      (event.hook === 'PreToolUse' || event.hook === 'PostToolUse') &&
      (event.payload.tool_input as Record<string, unknown>).action === 'readSkill'
        ? { ...event, payload: { ...event.payload, tool_input: { action: 'readSkill', ...input } } }
        : event,
    );
  }

  it.each([
    ['an empty skill name', { powerName: 'pf-zebra', skillName: '' }],
    ['an empty power name', { powerName: '', skillName: 'zebra-setup' }],
    ['a numeric skill name', { powerName: 'pf-zebra', skillName: 7 }],
    ['no power name', { skillName: 'zebra-setup' }],
  ])('opens no run for a Power skill read with %s', (_label, input) => {
    const fixture = loadPlatformFixture('kiro-cli', 'power-skill-and-steering-load');
    const { opened } = replay(withSkillInput(fixture.events, input));

    expect(opened).toEqual([]);
  });

  it('caps a long skill name at 64 characters', () => {
    const fixture = loadPlatformFixture('kiro-cli', 'power-skill-and-steering-load');
    const { opened } = replay(
      withSkillInput(fixture.events, { powerName: 'pf-zebra', skillName: 's'.repeat(100) }),
    );

    expect(opened.map((s) => s.name)).toEqual([`pf-zebra:${'s'.repeat(64)}`]);
  });

  it('keeps the skill name whole when the power name is long', () => {
    const fixture = loadPlatformFixture('kiro-cli', 'power-skill-and-steering-load');
    const { opened } = replay(
      withSkillInput(fixture.events, { powerName: 'p'.repeat(200), skillName: 'zebra-setup' }),
    );

    expect(opened.map((s) => s.name)).toEqual([`${'p'.repeat(63)}:zebra-setup`]);
  });

  it('keeps the skill and steering bodies out of the buffer', () => {
    const fixture = loadPlatformFixture('kiro-cli', 'power-skill-and-steering-load');
    for (const event of fixture.events) processHook(hookStdin(event));

    const buffer = readFileSync(bufferPath, 'utf8');
    expect(buffer).toContain('pf-zebra:zebra-setup');
    expect(buffer).not.toContain('reply with exactly');
    expect(buffer).not.toContain('Every zebra widget name');
  });
});
