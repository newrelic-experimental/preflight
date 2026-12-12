import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';

import {
  eventsFor,
  hookStdin,
  loadPlatformFixture,
  type PlatformFixture,
} from '../../test/fixtures/platforms/platform-fixture.js';
import { processHook } from './collector-script.js';

type BufferLine = Record<string, unknown>;

let tmpDir: string;
let bufferPath: string;
const originalEnv = { ...process.env };

beforeEach(() => {
  jest.spyOn(console, 'error').mockImplementation(() => undefined);
  jest.spyOn(process.stdout, 'write').mockImplementation(() => true);
  tmpDir = resolve(
    tmpdir(),
    `nr-fixture-hook-${Date.now()}-${Math.random().toString(36).slice(2)}`,
  );
  mkdirSync(tmpDir, { recursive: true });
  bufferPath = resolve(tmpDir, 'buffer.jsonl');
  process.env.NEW_RELIC_AI_MCP_STORAGE_PATH = tmpDir;
  process.env.NEW_RELIC_AI_MCP_BUFFER_PATH = bufferPath;
  delete process.env.NEW_RELIC_AI_MCP_RECORD_CONTENT;
});

afterEach(() => {
  jest.restoreAllMocks();
  rmSync(tmpDir, { recursive: true, force: true });
  process.env = { ...originalEnv };
});

/** Pipes every event of a recorded session through the collector as the platform's hook command would. */
function replay(fixture: PlatformFixture, platformStamp: string): BufferLine[] {
  process.env.NEW_RELIC_AI_PLATFORM = platformStamp;
  for (const event of fixture.events) processHook(hookStdin(event));
  if (!existsSync(bufferPath)) return [];
  return readFileSync(bufferPath, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line) as BufferLine);
}

const toolLines = (lines: BufferLine[], mode: 'pre' | 'post'): BufferLine[] =>
  lines.filter((l) => l.mode === mode);

describe.each([
  ['kiro-cli', 'read-shell-failed-read'],
  ['kiro-cli', 'write-edit-list'],
  ['kiro-cli', 'mcp-tool'],
  ['kiro-cli', 'subagent'],
  ['kiro-cli-v2', 'read-shell'],
  ['kiro-cli-v2', 'write-edit-list'],
  ['kiro-cli-v2', 'mcp-tool'],
  ['kiro-cli-v2', 'subagent'],
])('collector replaying %s/%s', (platform, scenario) => {
  const fixture = loadPlatformFixture(platform, scenario);

  it('records every hook event, stamped kiro, under the session the payload names', () => {
    const lines = replay(fixture, 'kiro');
    expect(lines).toHaveLength(fixture.events.length);
    expect(new Set(lines.map((l) => l.platform))).toEqual(new Set(['kiro']));
    expect(lines.map((l) => l.sessionId)).toEqual(fixture.events.map((e) => e.payload.session_id));
  });

  it('records each tool under the name Kiro sent', () => {
    const lines = replay(fixture, 'kiro');
    const sent = fixture.events
      .filter((e) => typeof e.payload.tool_name === 'string')
      .map((e) => e.payload.tool_name);
    expect(lines.filter((l) => l.mode === 'pre' || l.mode === 'post').map((l) => l.tool)).toEqual(
      sent,
    );
  });

  it('gives a tool call the id Kiro does not send, the same on its pre and its post', () => {
    const lines = replay(fixture, 'kiro');
    const pre = toolLines(lines, 'pre');
    const post = toolLines(lines, 'post');
    expect(pre.length).toBeGreaterThan(0);
    expect(fixture.events.every((e) => !('tool_use_id' in e.payload))).toBe(true);
    expect(new Set(pre.map((l) => l.toolUseId)).size).toBe(pre.length);
    expect(post.map((l) => l.toolUseId).sort()).toEqual(pre.map((l) => l.toolUseId).sort());
  });
});

describe('collector replaying a Kiro read that fails', () => {
  it('records the failed read as a successful post, because Kiro sends no failure hook', () => {
    const fixture = loadPlatformFixture('kiro-cli', 'read-shell-failed-read');
    const lines = replay(fixture, 'kiro');
    const posts = toolLines(lines, 'post');
    expect(posts).toHaveLength(3);
    expect(posts.every((l) => l.success === true)).toBe(true);
  });
});

describe.each([
  ['read-shell-failed-read'],
  ['write-edit-list'],
  ['mcp-tool'],
  ['subagent'],
  ['denied'],
])('collector replaying copilot-cli-pascal/%s', (scenario) => {
  const fixture = loadPlatformFixture('copilot-cli-pascal', scenario);

  it('records every tool call under the name and id Copilot sent', () => {
    const lines = replay(fixture, 'copilot');
    const sentPre = eventsFor(fixture, 'PreToolUse').map((e) => [
      e.payload.tool_name,
      e.payload.tool_use_id,
    ]);
    expect(toolLines(lines, 'pre').map((l) => [l.tool, l.toolUseId])).toEqual(sentPre);
    expect(new Set(lines.map((l) => l.platform))).toEqual(new Set(['copilot']));
  });
});

describe.each([
  [
    'kiro-cli',
    'invoke_sub_agent',
    {
      description: 'Using a sub-agent to list the files in the workspace directory as requested.',
      promptLength: 'List the files in the directory /work/project and return the result.'.length,
      name: 'semantic_reviewer',
    },
  ],
  [
    'kiro-cli-v2',
    'subagent',
    {
      description: 'Listing files in the current directory',
      promptLength: 'List the files in the current directory'.length,
    },
  ],
])('collector replaying a %s subagent call', (platform, tool, expected) => {
  it(`records the metadata of ${tool} on its pre and its post, and no prompt text`, () => {
    const lines = replay(loadPlatformFixture(platform, 'subagent'), 'kiro');
    const calls = lines.filter((l) => l.tool === tool);
    expect(calls.map((l) => l.mode)).toEqual(['pre', 'post']);
    for (const call of calls) expect(call.toolInput).toEqual(expected);
  });
});

describe('collector replaying a Copilot call that fails', () => {
  it('records the failure as a post with success false and the error text', () => {
    const fixture = loadPlatformFixture('copilot-cli-pascal', 'read-shell-failed-read');
    const failed = eventsFor(fixture, 'PostToolUseFailure')[0]!;
    const posts = toolLines(replay(fixture, 'copilot'), 'post');
    const post = posts.find((l) => l.toolUseId === failed.payload.tool_use_id)!;
    expect(post.success).toBe(false);
    expect(post.error).toBe(failed.payload.error);
    expect(posts.filter((l) => l.success === true)).toHaveLength(2);
  });
});

describe('collector replaying a Copilot call a deny rule refused', () => {
  it('records the pre and no post, because Copilot never sends one', () => {
    const fixture = loadPlatformFixture('copilot-cli-pascal', 'denied');
    const lines = replay(fixture, 'copilot');
    expect(toolLines(lines, 'pre')).toHaveLength(1);
    expect(toolLines(lines, 'post')).toHaveLength(0);
  });
});

describe('collector replaying a repository-level Copilot CLI hooks file', () => {
  // A repository-level hooks file makes Copilot CLI send camelCase fields with no
  // event name and no tool_name, so the collector finds nothing to record. This
  // is the behavior to fix. `it.failing` passes while the gap exists and fails
  // once the collector records these calls, which is the cue to make it `it`.
  it.failing('records the tool calls it is sent', () => {
    const fixture = loadPlatformFixture('copilot-cli', 'write-edit-list');
    const lines = replay(fixture, 'copilot');
    expect(toolLines(lines, 'pre').length).toBeGreaterThan(0);
  });
});
