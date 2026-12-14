import { diffShapes, payloadShape } from './payload-shape.js';
import {
  listPlatformFixtures,
  loadPlatformFixture,
  type FixtureEvent,
} from './platform-fixture.js';

function makeEvent(payload: Record<string, unknown>, hook = 'PreToolUse'): FixtureEvent {
  return { hook, payload };
}

describe('payloadShape', () => {
  it('records paths and types without values, and merges events of one hook and tool', () => {
    const shape = payloadShape([
      makeEvent({ tool_name: 'Read', tool_input: { path: '/a' }, items: [{ n: 1 }] }),
      makeEvent({ tool_name: 'Read', tool_input: { path: 7 }, extra: null }),
    ]);
    expect(shape['PreToolUse|Read']).toEqual({
      extra: ['null'],
      items: ['array'],
      'items[]': ['object'],
      'items[].n': ['number'],
      tool_input: ['object'],
      'tool_input.path': ['number', 'string'],
      tool_name: ['string'],
    });
    expect(JSON.stringify(shape)).not.toContain('/a');
  });

  it('groups camelCase tool names apart from other tools and from tool-less events', () => {
    const shape = payloadShape([
      makeEvent({ toolName: 'create' }),
      makeEvent({ toolName: 'edit' }),
      makeEvent({ prompt: 'hi' }, 'userPromptSubmitted'),
    ]);
    expect(Object.keys(shape)).toEqual([
      'PreToolUse|create',
      'PreToolUse|edit',
      'userPromptSubmitted|',
    ]);
  });
});

describe('diffShapes', () => {
  const base = payloadShape([
    makeEvent({ tool_name: 'Read', tool_input: { path: 'x' }, cwd: 'y' }),
  ]);

  it('reports nothing for an identical shape, whatever the values', () => {
    const same = payloadShape([
      makeEvent({ tool_name: 'Read', tool_input: { path: 'z' }, cwd: 'w' }),
    ]);
    expect(diffShapes(base, same)).toEqual([]);
  });

  it('reports a key that is no longer sent', () => {
    const recorded = payloadShape([makeEvent({ tool_name: 'Read', tool_input: { path: 'x' } })]);
    expect(diffShapes(base, recorded).map((d) => [d.kind, d.path])).toEqual([
      ['path-missing', 'cwd'],
    ]);
  });

  it('ignores a tool argument the model left out, but not a renamed one', () => {
    const withArg = payloadShape([
      makeEvent({ tool_name: 'Read', tool_input: { path: 'x', limit: 5 } }),
    ]);
    const without = payloadShape([makeEvent({ tool_name: 'Read', tool_input: { path: 'x' } })]);
    expect(diffShapes(withArg, without)).toEqual([]);
    const renamed = payloadShape([makeEvent({ tool_name: 'Read', tool_input: { file: 'x' } })]);
    expect(diffShapes(withArg, renamed).map((d) => [d.kind, d.path])).toEqual([
      ['path-new', 'tool_input.file'],
    ]);

    const nullArg = payloadShape([makeEvent({ tool_name: 'Bash', tool_input: { cwd: null } })]);
    const setArg = payloadShape([makeEvent({ tool_name: 'Bash', tool_input: { cwd: '/p' } })]);
    expect(diffShapes(nullArg, setArg)).toEqual([]);
    const objectArg = payloadShape([makeEvent({ tool_name: 'Bash', tool_input: { cwd: {} } })]);
    expect(diffShapes(setArg, objectArg).map((d) => d.kind)).toEqual(['type-new']);
  });

  it('applies the same tolerance to toolArgs, and to an argument that becomes null', () => {
    const withArgs = payloadShape([
      makeEvent({ toolName: 'view', toolArgs: { path: 'x', paths: ['a'] } }),
    ]);
    const withoutArgs = payloadShape([makeEvent({ toolName: 'view', toolArgs: { path: 'x' } })]);
    expect(diffShapes(withArgs, withoutArgs)).toEqual([]);
    const renamed = payloadShape([makeEvent({ toolName: 'view', toolArgs: { file: 'x' } })]);
    expect(diffShapes(withArgs, renamed).map((d) => [d.kind, d.path])).toEqual([
      ['path-new', 'toolArgs.file'],
    ]);

    const setArg = payloadShape([makeEvent({ tool_name: 'Bash', tool_input: { cwd: '/p' } })]);
    const nullArg = payloadShape([makeEvent({ tool_name: 'Bash', tool_input: { cwd: null } })]);
    expect(diffShapes(setArg, nullArg)).toEqual([]);
  });

  it('reports a new key and a new value type', () => {
    const recorded = payloadShape([
      makeEvent({ tool_name: 'Read', tool_input: { path: 4 }, cwd: 'y', added: true }),
    ]);
    expect(diffShapes(base, recorded).map((d) => [d.kind, d.path])).toEqual([
      ['path-new', 'added'],
      ['type-new', 'tool_input.path'],
    ]);
  });

  it('reports a tool that vanished and one that appeared, but not a type the run did not exercise', () => {
    const wide = payloadShape([
      makeEvent({ tool_name: 'Read', v: 'a' }),
      makeEvent({ tool_name: 'Read', v: 1 }),
    ]);
    const narrow = payloadShape([makeEvent({ tool_name: 'Read', v: 'a' })]);
    expect(diffShapes(wide, narrow)).toEqual([]);

    const renamed = payloadShape([makeEvent({ tool_name: 'View' })]);
    expect(diffShapes(narrow, renamed).map((d) => [d.kind, d.group])).toEqual([
      ['group-missing', 'PreToolUse|Read'],
      ['group-new', 'PreToolUse|View'],
    ]);
  });

  it('finds no drift between a committed fixture and itself', () => {
    for (const [platform, scenario] of listPlatformFixtures()) {
      const { events } = loadPlatformFixture(platform, scenario);
      expect(diffShapes(payloadShape(events), payloadShape(events))).toEqual([]);
    }
  });
});
