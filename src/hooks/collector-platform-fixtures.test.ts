import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';

import {
  eventsFor,
  hookStdin,
  listPlatformFixtures,
  loadPlatformFixture,
  pluginEventPart,
  type PlatformFixture,
} from '../../test/fixtures/platforms/platform-fixture.js';
import {
  PLUGIN_EVENT_HOOK,
  runPluginSnippet,
  snippetCall,
  snippetHooks,
  SNIPPET_PLATFORMS,
} from '../../test/fixtures/platforms/plugin-snippet.js';
import { SkillActivationTracker } from '../metrics/skill-activation-tracker.js';
import { LocalStore } from '../storage/local-store.js';
import type { HookEvent } from '../storage/types.js';
import { processHook } from './collector-script.js';
import { HookEventProcessor } from './event-processor.js';

type BufferLine = Record<string, unknown>;

let tmpDir: string;
let bufferPath: string;
const originalEnv = { ...process.env };

beforeEach(() => {
  jest.spyOn(console, 'error').mockImplementation(() => undefined);
  jest.spyOn(process.stdout, 'write').mockImplementation(() => true);
  jest.spyOn(process.stderr, 'write').mockImplementation(() => true);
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

function readBuffer(): BufferLine[] {
  if (!existsSync(bufferPath)) return [];
  return readFileSync(bufferPath, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line) as BufferLine);
}

/**
 * Pipes every event of a recorded session through the collector as the
 * platform's hook command would, with the platform stamp the hook command sets
 * (none for Claude Code, whose hook the collector knows from its environment).
 */
function replay(fixture: PlatformFixture, platformStamp?: string): BufferLine[] {
  if (platformStamp !== undefined) process.env.NEW_RELIC_AI_PLATFORM = platformStamp;
  for (const event of fixture.events) processHook(hookStdin(event));
  return readBuffer();
}

const toolLines = (lines: BufferLine[], mode: 'pre' | 'post'): BufferLine[] =>
  lines.filter((l) => l.mode === mode);

/**
 * Replays a Claude Code recording under the env names its hook saw. Jest's
 * global setup has already removed the runner's own `CLAUDE*` names. A
 * recording keeps names, not values, so `CLAUDE_CODE_SESSION_ID` is set to
 * the session the payloads name, as it is for a hook Claude Code runs.
 */
function replayClaudeCode(fixture: PlatformFixture): BufferLine[] {
  const sessionId = String(fixture.events[0]!.payload.session_id);
  for (const name of fixture.hookEnvNames) {
    process.env[name] = name === 'CLAUDE_CODE_SESSION_ID' ? sessionId : '1';
  }
  return replay(fixture);
}

const replayClaudeCodeScenario = (scenario: string): BufferLine[] =>
  replayClaudeCode(loadPlatformFixture('claude-code', scenario));

describe.each(
  listPlatformFixtures()
    .filter(([platform]) => platform === 'claude-code')
    .map(([, scenario]) => [scenario]),
)('collector replaying claude-code/%s', (scenario) => {
  const fixture = loadPlatformFixture('claude-code', scenario);

  it('stamps every line claude-code from the hook environment alone', () => {
    const lines = replayClaudeCode(fixture);
    expect(lines.length).toBeGreaterThan(0);
    expect(new Set(lines.map((l) => l.platform))).toEqual(new Set(['claude-code']));
    expect(new Set(lines.map((l) => l.sessionId))).toEqual(
      new Set(fixture.events.map((e) => e.payload.session_id)),
    );
  });

  it('records every tool call under the name and id Claude Code sent', () => {
    const lines = replayClaudeCode(fixture);
    const sent = (hooks: string[]) =>
      fixture.events
        .filter((e) => hooks.includes(e.hook))
        .map((e) => [e.payload.tool_name, e.payload.tool_use_id]);
    expect(toolLines(lines, 'pre').map((l) => [l.tool, l.toolUseId])).toEqual(sent(['PreToolUse']));
    expect(toolLines(lines, 'post').map((l) => [l.tool, l.toolUseId])).toEqual(
      sent(['PostToolUse', 'PostToolUseFailure']),
    );
  });

  it('keeps the prompt text out of the buffer', () => {
    const prompt = eventsFor(fixture, 'UserPromptSubmit')[0]!.payload.prompt;
    const needle = JSON.stringify(prompt).slice(1, -1);
    replayClaudeCode(fixture);
    expect(readFileSync(bufferPath, 'utf8')).not.toContain(needle);
  });
});

describe('collector replaying Claude Code file and shell tools', () => {
  const pre = (scenario: string, tool: string): Record<string, unknown> =>
    toolLines(replayClaudeCodeScenario(scenario), 'pre').find((l) => l.tool === tool)!
      .toolInput as Record<string, unknown>;

  it('records the file a Read opened', () => {
    expect(pre('read-edit-shell', 'Read')).toEqual({ file_path: '/work/project/notes.txt' });
  });

  it('records the file and the sizes of an Edit, and no text', () => {
    const input = pre('read-edit-shell', 'Edit');
    expect(input).toEqual({
      file_path: '/work/project/notes.txt',
      oldStringLength: 'beta'.length,
      oldLineCount: 1,
      newStringLength: 'gamma'.length,
      newLineCount: 1,
      isDelete: false,
      replace_all: false,
    });
  });

  it('records the command and its classification of a Bash call on the pre and the post', () => {
    const lines = replayClaudeCodeScenario('read-edit-shell').filter((l) => l.tool === 'Bash');
    expect(lines.map((l) => l.mode)).toEqual(['pre', 'post']);
    for (const line of lines) {
      expect(line.toolInput).toMatchObject({
        command: "printf 'delta\\n' >> notes.txt",
        bashDestructive: false,
        bashNetwork: false,
      });
    }
  });

  it('records the file and the length of what a Write created, and no text', () => {
    const input = pre('write-glob-grep', 'Write');
    expect(input).toEqual({
      file_path: '/work/project/src/colors.txt',
      contentLength: 'red\ngreen\nblue\n'.length,
      lineCount: 3,
    });
  });

  it('records the pattern of a Glob and no file', () => {
    const input = pre('write-glob-grep', 'Glob');
    expect(input).toEqual({ pattern: 'src/*.txt' });
  });

  it('records the pattern, root and mode of each Grep', () => {
    const greps = toolLines(replayClaudeCodeScenario('write-glob-grep'), 'pre').filter(
      (l) => l.tool === 'Grep',
    );
    expect(greps.map((l) => l.toolInput)).toEqual([
      { pattern: 'e', path: '/work/project/src/colors.txt', output_mode: 'content' },
      { pattern: 'zzz', output_mode: 'files_with_matches' },
    ]);
  });
});

describe('collector replaying Claude Code calls that fail', () => {
  it('records a Bash exiting 3 and a Read of a missing file as failed posts with the error text', () => {
    const fixture = loadPlatformFixture('claude-code', 'failed-shell-missing-read');
    const sent = eventsFor(fixture, 'PostToolUseFailure');
    const posts = toolLines(replayClaudeCode(fixture), 'post');
    expect(posts.map((l) => [l.tool, l.success, l.error, l.isInterrupt])).toEqual(
      sent.map((e) => [e.payload.tool_name, false, e.payload.error, false]),
    );
    expect(posts.map((l) => l.tool)).toEqual(['Bash', 'Read']);
  });

  it('records nothing for an Edit whose text is not in the file, since no hook fires for it', () => {
    const lines = replayClaudeCodeScenario('failed-edit-not-found');
    expect(lines.map((l) => l.mode)).toEqual(['session_start', 'user_prompt_submit', 'stop']);
  });

  it('records the pre of an Edit refused for approval and no post, because none is sent', () => {
    const lines = replayClaudeCodeScenario('denied-edit');
    const edits = lines.filter((l) => l.tool === 'Edit');
    // The recorded PermissionRequest carries no tool_use_id, so the collector
    // drops it. Once it is paired another way, expect a permission_request here.
    expect(edits.map((l) => l.mode)).toEqual(['pre']);
  });
});

describe('collector replaying a Claude Code subagent', () => {
  const fixture = loadPlatformFixture('claude-code', 'subagent');
  const lines = (): BufferLine[] => replayClaudeCode(fixture);

  it('records the metadata of the Agent call on its pre, and no prompt text', () => {
    const sentInput = eventsFor(fixture, 'PreToolUse')[0]!.payload.tool_input as {
      description: string;
      prompt: string;
    };
    const agent = toolLines(lines(), 'pre').find((l) => l.tool === 'Agent')!;
    expect(agent.toolInput).toEqual({
      description: sentInput.description,
      subagent_type: 'general-purpose',
      promptLength: sentInput.prompt.length,
      run_in_background: false,
    });
    expect(agent.agentId).toBeUndefined();
    expect(agent.agentType).toBeUndefined();
  });

  it('records the result length of the Agent call and the id of the subagent it spawned', () => {
    const post = toolLines(lines(), 'post').find((l) => l.tool === 'Agent')!;
    expect(post.toolOutput).toEqual({
      agentResultLength: 'src/colors.txt'.length,
      spawnedAgentId: '00000000-0000-4000-8000-000000000002',
    });
  });

  it("files the subagent's own call under its agent id and type", () => {
    const glob = lines().filter((l) => l.tool === 'Glob');
    expect(glob.map((l) => [l.mode, l.agentId, l.agentType])).toEqual([
      ['pre', '00000000-0000-4000-8000-000000000002', 'general-purpose'],
      ['post', '00000000-0000-4000-8000-000000000002', 'general-purpose'],
    ]);
  });
});

describe('collector replaying Claude Code skill runs', () => {
  it('records the name of a skill the Skill tool loaded', () => {
    const pre = toolLines(replayClaudeCodeScenario('skill-load'), 'pre');
    expect(pre.map((l) => [l.tool, l.toolInput])).toEqual([['Skill', { skill: 'greet' }]]);
  });

  it('records a skill typed as a slash command from the prompt, with no tool call', () => {
    const lines = replayClaudeCodeScenario('skill-slash-command');
    expect(lines.filter((l) => l.mode === 'user_prompt_submit')).toEqual([
      expect.objectContaining({ slashCommand: 'greet' }),
    ]);
    expect(lines.filter((l) => l.mode === 'pre' || l.mode === 'post')).toEqual([]);
  });
});

// Kiro CLI engine v3 numbers its calls from 3.12.1 on. The 3.10.2 subagent
// recordings and engine v2 carry no id, so the collector mints one.
describe.each([
  ['kiro-cli', 'read-shell-failed-read', true],
  ['kiro-cli', 'write-edit-list', true],
  ['kiro-cli', 'mcp-tool', true],
  ['kiro-cli', 'subagent', true],
  ['kiro-cli', 'parallel-subagents', true],
  ['kiro-cli', 'skill-and-steering-load-pres-first', false],
  ['kiro-cli', 'subagent-nested-session', false],
  ['kiro-cli', 'parallel-subagents-nested-session', false],
  ['kiro-cli-v2', 'read-shell', false],
  ['kiro-cli-v2', 'write-edit-list', false],
  ['kiro-cli-v2', 'mcp-tool', false],
  ['kiro-cli-v2', 'subagent', false],
])('collector replaying %s/%s', (platform, scenario, sendsId) => {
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

  it('keeps the id Kiro sends on a tool call, or mints one the same on its pre and its post', () => {
    const lines = replay(fixture, 'kiro');
    const pre = toolLines(lines, 'pre');
    const post = toolLines(lines, 'post');
    const tooled = fixture.events.filter((e) => typeof e.payload.tool_name === 'string');
    expect(pre.length).toBeGreaterThan(0);
    expect(tooled.every((e) => 'tool_use_id' in e.payload)).toBe(sendsId);
    expect(tooled.some((e) => 'tool_use_id' in e.payload)).toBe(sendsId);
    if (sendsId) {
      const sent = fixture.events
        .filter((e) => /^pretooluse$/i.test(e.hook))
        .map((e) => e.payload.tool_use_id);
      expect(pre.map((l) => l.toolUseId)).toEqual(sent);
    }
    expect(new Set(pre.map((l) => l.toolUseId)).size).toBe(pre.length);
    expect(post.map((l) => l.toolUseId).sort()).toEqual(pre.map((l) => l.toolUseId).sort());
  });
});

describe.each([
  ['kiro-cli', 'read-shell-failed-read', 'execute_bash'],
  ['kiro-cli-v2', 'read-shell', 'shell'],
])('collector replaying a %s shell call', (platform, scenario, shellTool) => {
  it('records the command and its classification on the pre and the post', () => {
    const fixture = loadPlatformFixture(platform, scenario);
    const sent = fixture.events.find((e) => e.payload.tool_name === shellTool)!;
    const command = (sent.payload.tool_input as { command: string }).command;
    const lines = replay(fixture, 'kiro').filter((l) => l.tool === shellTool);
    expect(lines.map((l) => l.mode)).toEqual(['pre', 'post']);
    for (const line of lines) {
      expect(line.toolInput).toMatchObject({
        command,
        bashDestructive: false,
        bashNetwork: false,
      });
    }
  });
});

describe('collector replaying a Kiro read that fails', () => {
  it('records the failed read as a failed post, from the flag on an ordinary post', () => {
    const fixture = loadPlatformFixture('kiro-cli', 'read-shell-failed-read');
    const lines = replay(fixture, 'kiro');
    const posts = toolLines(lines, 'post');
    expect(posts).toHaveLength(3);
    expect(posts.map((l) => l.success)).toEqual([true, true, false]);
  });
});

describe.each([['kiro-ide'], ['kiro-cli']] as const)(
  'collector replaying %s/shell-exit-codes',
  (platform) => {
    const fixture = loadPlatformFixture(platform, 'shell-exit-codes');

    it('counts a grep with no match and an echo as successes and a missing command as a failure', () => {
      const posts = toolLines(replay(fixture, 'kiro'), 'post');
      expect(posts.map((l) => [(l.toolInput as { command: string }).command, l.success])).toEqual([
        ['grep -c nomatchxyz /etc/hosts', true],
        ['echo ok', true],
        ['nosuchcmd_xyz', false],
      ]);
    });

    it('records the exit code Kiro sent on each shell post', () => {
      const posts = toolLines(replay(fixture, 'kiro'), 'post');
      expect(posts.map((l) => l.toolOutput)).toEqual([
        { exitCode: 1 },
        { exitCode: 0 },
        { exitCode: 127 },
      ]);
    });

    it('is recorded with Kiro sending success false for the grep with no match', () => {
      const sent = fixture.events
        .filter((e) => /^posttooluse$/i.test(e.hook))
        .map((e) => {
          const details = e.payload.tool_response_details as {
            success: boolean;
            result: { exit_code: number };
          };
          return [details.result.exit_code, details.success];
        });
      expect(sent).toEqual([
        [1, false],
        [0, true],
        [127, false],
      ]);
    });
  },
);

describe.each([
  ['read-shell-failed-read'],
  ['write-edit-list'],
  ['mcp-tool'],
  ['subagent'],
  ['denied'],
  ['installed-project-file'],
  ['shell-nonzero-exit'],
  ['shell-grep-no-match'],
  ['shell-unfinished-killed-background'],
  ['shell-pr-create'],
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

/** The events the GitHub Copilot app's documented hooks file sends to the collector. */
const COPILOT_APP_HOOKS = new Set(['PreToolUse', 'PostToolUse', 'PostToolUseFailure']);

/** Replays a Copilot app recording as its documented hooks file would, stamped `MCP_CLIENT=copilot-app`. */
function replayCopilotApp(scenario: string): BufferLine[] {
  const fixture = loadPlatformFixture('copilot-app', scenario);
  process.env.MCP_CLIENT = 'copilot-app';
  for (const event of fixture.events) {
    if (COPILOT_APP_HOOKS.has(event.hook)) processHook(hookStdin(event));
  }
  return readBuffer();
}

describe.each(
  listPlatformFixtures()
    .filter(([platform]) => platform === 'copilot-app')
    .map(([, scenario]) => [scenario]),
)('collector replaying copilot-app/%s', (scenario) => {
  const fixture = loadPlatformFixture('copilot-app', scenario);
  const sent = (hooks: string[]) =>
    fixture.events
      .filter((e) => hooks.includes(e.hook))
      .map((e) => [e.payload.tool_name, e.payload.tool_use_id, e.payload.session_id]);

  it('records every tool call under the name, id and session the app sent', () => {
    const lines = replayCopilotApp(scenario);
    const recorded = (mode: 'pre' | 'post') =>
      toolLines(lines, mode).map((l) => [l.tool, l.toolUseId, l.sessionId]);
    expect(recorded('pre')).toEqual(sent(['PreToolUse']));
    expect(recorded('post')).toEqual(sent(['PostToolUse', 'PostToolUseFailure']));
    expect(new Set(lines.map((l) => l.platform))).toEqual(new Set(['copilot-app']));
  });
});

describe('collector replaying Copilot app calls that fail', () => {
  it('records a missing read and a shell exit of 3 as failed posts', () => {
    const posts = toolLines(replayCopilotApp('failed-shell-missing-read'), 'post');
    expect(posts.find((l) => l.tool === 'Read')).toMatchObject({
      success: false,
      error: 'Path does not exist',
    });
    expect(posts.find((l) => l.tool === 'Bash')).toMatchObject({
      success: false,
      toolOutput: { exitCode: 3 },
    });
  });
});

describe('collector replaying a Copilot app skill load', () => {
  it('records the name of the skill the lowercase skill tool loaded', () => {
    const pre = toolLines(replayCopilotApp('skill-load'), 'pre');
    expect(pre.find((l) => l.tool === 'skill')!.toolInput).toMatchObject({ skill: 'greet' });
  });
});

describe('collector replaying a Copilot app subagent', () => {
  it("records the subagent's call under its own session, with the agent that ran it", () => {
    const pre = toolLines(replayCopilotApp('subagent'), 'pre');
    const agent = pre.find((l) => l.tool === 'Agent')!;
    const shell = pre.find((l) => l.tool === 'Bash')!;
    expect(shell.sessionId).not.toBe(agent.sessionId);
    expect(shell).toMatchObject({ agentId: shell.sessionId, agentType: 'explore' });
  });
});

describe.each([
  [
    'kiro-cli',
    'invoke_sub_agent',
    {
      description:
        'The user explicitly requested that a sub-agent perform the directory listing, so I am delegating the file listing task to it.',
      promptLength: 286,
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

describe('collector replaying Copilot file tools that send the file as path', () => {
  it('records the file and the sizes of a create and an edit, and no file for a glob', () => {
    const pre = toolLines(
      replay(loadPlatformFixture('copilot-cli-pascal', 'write-edit-list'), 'copilot'),
      'pre',
    );
    const input = (tool: string) => pre.find((l) => l.tool === tool)!.toolInput;
    expect(input('Write')).toMatchObject({
      file_path: '/work/project/greeting.txt',
      contentLength: 12,
    });
    expect(input('Edit')).toMatchObject({
      file_path: '/work/project/greeting.txt',
      oldStringLength: 5,
      newStringLength: 9,
      isDelete: false,
    });
    expect(input('Glob')).not.toHaveProperty('file_path');
  });

  it('records the file a read opened', () => {
    const pre = toolLines(
      replay(loadPlatformFixture('copilot-cli-pascal', 'read-shell-failed-read'), 'copilot'),
      'pre',
    );
    expect(pre.find((l) => l.tool === 'Read')!.toolInput).toMatchObject({
      file_path: '/work/project/notes.txt',
    });
  });
});

describe('collector replaying repository-level Copilot file tools', () => {
  it('records the file and the sizes of a create and an edit, and no file for a glob', () => {
    const pre = toolLines(
      replay(loadPlatformFixture('copilot-cli', 'write-edit-list'), 'copilot'),
      'pre',
    );
    const input = (tool: string) => pre.find((l) => l.tool === tool)!.toolInput;
    expect(input('create')).toMatchObject({
      file_path: '/work/project/greeting.txt',
      contentLength: 12,
    });
    expect(input('edit')).toMatchObject({
      file_path: '/work/project/greeting.txt',
      oldStringLength: 5,
      newStringLength: 9,
    });
    expect(input('glob')).not.toHaveProperty('file_path');
  });

  it('records the file a view opened', () => {
    const pre = toolLines(
      replay(loadPlatformFixture('copilot-cli', 'read-shell-failed-read'), 'copilot'),
      'pre',
    );
    expect(pre.find((l) => l.tool === 'view')!.toolInput).toMatchObject({
      file_path: '/work/project/notes.txt',
    });
  });
});

describe.each([
  ['read-shell-failed-read'],
  ['write-edit-list'],
  ['mcp-tool'],
  ['subagent'],
  ['denied'],
  ['shell-nonzero-exit'],
  ['shell-grep-no-match'],
  ['shell-pr-create'],
])('collector replaying copilot-cli/%s', (scenario) => {
  const fixture = loadPlatformFixture('copilot-cli', scenario);
  const sentPre = fixture.events.filter((e) => e.hook === 'preToolUse');
  const sentPost = fixture.events.filter(
    (e) => e.hook === 'postToolUse' || e.hook === 'postToolUseFailure',
  );

  it('records every tool call under the name and id Copilot sent', () => {
    const lines = replay(fixture, 'copilot');
    expect(toolLines(lines, 'pre').map((l) => [l.tool, l.toolUseId])).toEqual(
      sentPre.map((e) => [e.payload.toolName, e.payload.toolCallId]),
    );
    expect(toolLines(lines, 'post').map((l) => [l.tool, l.toolUseId])).toEqual(
      sentPost.map((e) => [e.payload.toolName, e.payload.toolCallId]),
    );
  });

  it('records each session under the id the payload names', () => {
    const lines = replay(fixture, 'copilot');
    expect(new Set(lines.map((l) => l.sessionId))).toEqual(
      new Set(fixture.events.map((e) => e.payload.sessionId)),
    );
  });
});

describe('collector replaying a repository-level Copilot call that fails', () => {
  it('records the failure as a post with success false and the error text', () => {
    const fixture = loadPlatformFixture('copilot-cli', 'read-shell-failed-read');
    const failed = fixture.events.find((e) => e.hook === 'postToolUseFailure')!;
    const posts = toolLines(replay(fixture, 'copilot'), 'post');
    const post = posts.find((l) => l.toolUseId === failed.payload.toolCallId)!;
    expect(post.success).toBe(false);
    expect(post.error).toBe(failed.payload.error);
    expect(posts.filter((l) => l.success === true)).toHaveLength(2);
  });
});

describe.each([
  ['copilot-cli-pascal', 'PostToolUse', 'Bash'],
  ['copilot-cli', 'postToolUse', 'bash'],
])('collector replaying a %s shell command that exits non-zero', (platform, hook, rawTool) => {
  const posts = (): BufferLine[] =>
    toolLines(replay(loadPlatformFixture(platform, 'shell-nonzero-exit'), 'copilot'), 'post');

  it('records the exit code the result text states, and a failure for a non-zero one', () => {
    const shellPosts = posts().filter((l) => l.tool === rawTool);
    expect(shellPosts).toHaveLength(2);
    const byExit = Object.fromEntries(
      shellPosts.map((l) => [(l.toolOutput as { exitCode: number }).exitCode, l.success]),
    );
    expect(byExit).toEqual({ 0: true, 3: false });
  });

  it('sends a successful result type for the non-zero exit, so only the text says it failed', () => {
    const fixture = loadPlatformFixture(platform, 'shell-nonzero-exit');
    const failing = fixture.events
      .filter((e) => e.hook === hook)
      .map((e) => (e.payload.tool_result ?? e.payload.toolResult) as Record<string, string>)
      .find((r) => (r.text_result_for_llm ?? r.textResultForLlm).includes('exit code 3'))!;
    expect(failing.result_type ?? failing.resultType).toBe('success');
  });
});

describe.each([
  ['copilot-cli-pascal', 'Bash'],
  ['copilot-cli', 'bash'],
])('collector replaying a %s grep that matches nothing', (platform, rawTool) => {
  it('records exit code 1 and keeps the call successful, as Claude Code does', () => {
    const posts = toolLines(
      replay(loadPlatformFixture(platform, 'shell-grep-no-match'), 'copilot'),
      'post',
    ).filter((l) => l.tool === rawTool);
    expect(posts).toHaveLength(1);
    expect(posts[0].toolOutput).toEqual({ exitCode: 1 });
    expect(posts[0].success).toBe(true);
  });
});

describe.each([
  ['copilot-cli-pascal', 'Bash', '1'],
  ['copilot-cli', 'bash', '2'],
])('collector replaying a %s gh pr create', (platform, rawTool, prNumber) => {
  const posts = (): BufferLine[] =>
    toolLines(replay(loadPlatformFixture(platform, 'shell-pr-create'), 'copilot'), 'post').filter(
      (l) => l.tool === rawTool,
    );

  it('records the PR the successful create printed', () => {
    const [created] = posts();
    expect(created.toolOutput).toEqual({
      exitCode: 0,
      createdPrNumber: prNumber,
      createdPrRepo: 'example-org/scratch-repo',
    });
  });

  it('records no PR for the create that failed because one already exists', () => {
    const failed = posts()[1];
    expect(failed.success).toBe(false);
    expect(failed.toolOutput).toEqual({ exitCode: 1 });
  });
});

describe('collector reading a created PR from Copilot result text', () => {
  const post = (command: string, text: string): BufferLine => {
    process.env.NEW_RELIC_AI_PLATFORM = 'copilot';
    processHook(
      JSON.stringify({
        hook_event_name: 'PostToolUse',
        session_id: 's',
        tool_use_id: 't',
        tool_name: 'Bash',
        tool_input: { command },
        tool_result: { result_type: 'success', text_result_for_llm: text },
      }),
    );
    return readFileSync(bufferPath, 'utf8')
      .split('\n')
      .filter(Boolean)
      .map((l) => JSON.parse(l) as BufferLine)
      .find((l) => l.mode === 'post')!;
  };
  const url = 'https://github.com/acme/app/pull/9';

  it('records nothing while the command has not finished', () => {
    const line = post('gh pr create', `${url}\n<command started in background with shellId: bg1>`);
    expect(line.toolOutput).toBeUndefined();
  });

  it.each([
    ['a pipe', 'gh pr create --fill | tail -3'],
    ['a trailing echo', 'gh pr create --fill; echo done'],
    ['|| true', 'gh pr create --fill || true'],
  ])('records no PR when the create failed because the PR exists, behind %s', (_label, command) => {
    // Models gh's failure text as recorded in the shell-pr-create fixture; the
    // pipe or chain makes the shell report exit code 0.
    const line = post(
      command,
      `a pull request for branch "x" into branch "main" already exists:\n${url}\n<shellId: 0 completed with exit code 0>`,
    );
    expect(line.toolOutput).toEqual({ exitCode: 0 });
  });

  it('records no PR when a command after the failed create prints the same PR URL', () => {
    const line = post(
      'gh pr create --fill || gh pr view --json url -q .url',
      `a pull request for branch "x" into branch "main" already exists:\n${url}\n${url}\n<shellId: 0 completed with exit code 0>`,
    );
    expect(line.toolOutput).toEqual({ exitCode: 0 });
  });

  it('keeps the PR a create made before a second create failed on it', () => {
    const line = post(
      'gh pr create --fill; gh pr create --fill',
      `${url}\na pull request for branch "x" into branch "main" already exists:\n${url}\n<shellId: 0 completed with exit code 0>`,
    );
    expect(line.toolOutput).toEqual({
      exitCode: 0,
      createdPrNumber: '9',
      createdPrRepo: 'acme/app',
    });
  });

  it('records nothing for a command that is not gh pr create', () => {
    const line = post('gh pr view 9', `${url}\n<shellId: 0 completed with exit code 0>`);
    expect(line.toolOutput).toEqual({ exitCode: 0 });
  });
});

describe.each([
  ['grep -rn alpha src', 1, true],
  ['rg beta src | head', 1, false],
  ['cd src && diff a b', 1, true],
  ['FOO=1 /usr/bin/grep x y', 1, true],
  ['test -f /missing', 1, true],
  ['[ -f /missing ]', 1, true],
  ['grep x y && false', 1, false],
  ['grep -E "foo|bar" src', 1, true],
  ["rg 'foo|bar' src", 1, true],
  ['grep "a;b" src', 1, true],
  ['grep -rn "a && b" src', 1, true],
  ['grep "a \\" b|c" src', 1, true],
  ['git commit -m "x; grep y"', 1, false],
  ['git commit -m x', 1, false],
  ['grep x y', 2, false],
  ['grep x y', 0, true],
  [undefined, 1, false],
])('Copilot shell command %s exiting %s', (command, exitCode, expectSuccess) => {
  it(`records success ${String(expectSuccess)}`, () => {
    process.env.NEW_RELIC_AI_PLATFORM = 'copilot';
    processHook(
      JSON.stringify({
        hook_event_name: 'PostToolUse',
        session_id: 's',
        tool_use_id: 't',
        tool_name: 'Bash',
        tool_input: command === undefined ? {} : { command },
        tool_result: {
          result_type: 'success',
          text_result_for_llm: `<shellId: 0 completed with exit code ${String(exitCode)}>`,
        },
      }),
    );
    const post = readFileSync(bufferPath, 'utf8')
      .split('\n')
      .filter(Boolean)
      .map((l) => JSON.parse(l) as BufferLine)
      .find((l) => l.mode === 'post')!;
    expect(post.success).toBe(expectSuccess);
    expect(post.toolOutput).toEqual({ exitCode });
  });
});

describe('collector reading the exit code from Copilot result text', () => {
  const post = (tool: string, result: Record<string, unknown>): BufferLine => {
    process.env.NEW_RELIC_AI_PLATFORM = 'copilot';
    processHook(
      JSON.stringify({
        hook_event_name: 'PostToolUse',
        session_id: 's',
        tool_use_id: 't',
        tool_name: tool,
        tool_input: { command: 'echo x' },
        tool_result: result,
      }),
    );
    return readFileSync(bufferPath, 'utf8')
      .split('\n')
      .filter(Boolean)
      .map((l) => JSON.parse(l) as BufferLine)
      .find((l) => l.mode === 'post')!;
  };

  it('takes the last trailer when the command output holds an earlier look-alike', () => {
    const text = '<shellId: 1 completed with exit code 0>\n<shellId: 0 completed with exit code 1>';
    expect(post('Bash', { text_result_for_llm: text }).toolOutput).toEqual({ exitCode: 1 });
  });

  it('ignores a trailer that is not at the end of the text', () => {
    const text = '<shellId: 0 completed with exit code 1>\nmore output';
    expect(post('Bash', { text_result_for_llm: text }).toolOutput).toBeUndefined();
  });

  it('does not read a Claude Code Bash result whose stdout holds a trailer', () => {
    const line = post('Bash', { stdout: '<shellId: 0 completed with exit code 3>', stderr: '' });
    expect(line.toolOutput).toBeUndefined();
    expect(line.success).toBe(true);
  });
});

describe('collector replaying Copilot shell results that state no exit code', () => {
  const posts = (): BufferLine[] =>
    toolLines(
      replay(
        loadPlatformFixture('copilot-cli-pascal', 'shell-unfinished-killed-background'),
        'copilot',
      ),
      'post',
    );

  it('records no exit code and keeps success for a command still running and a background start', () => {
    const noExit = posts().filter((l) => l.tool === 'Bash' && l.toolOutput === undefined);
    expect(noExit).toHaveLength(2);
    expect(noExit.every((l) => l.success === true)).toBe(true);
  });

  it('records a killed command as exit 137 and a failure', () => {
    const killed = posts().find(
      (l) => (l.toolOutput as { exitCode?: number } | undefined)?.exitCode === 137,
    )!;
    expect(killed.tool).toBe('Bash');
    expect(killed.success).toBe(false);
  });

  it('leaves the read_bash tool, which is not a shell command, alone', () => {
    const read = posts().find((l) => l.tool === 'read_bash')!;
    expect(read.toolOutput).toBeUndefined();
    expect(read.success).toBe(true);
  });
});

describe('collector replaying a repository-level Copilot call a deny rule refused', () => {
  it('records the pre and no post, because Copilot never sends one', () => {
    const lines = replay(loadPlatformFixture('copilot-cli', 'denied'), 'copilot');
    expect(toolLines(lines, 'pre')).toHaveLength(1);
    expect(toolLines(lines, 'post')).toHaveLength(0);
  });
});

const replayVsCode = (scenario: string): BufferLine[] =>
  replay(loadPlatformFixture('copilot-vscode', scenario), 'copilot');

describe.each(
  listPlatformFixtures()
    .filter(([platform]) => platform === 'copilot-vscode')
    .map(([, scenario]) => [scenario]),
)('collector replaying copilot-vscode/%s', (scenario) => {
  const fixture = loadPlatformFixture('copilot-vscode', scenario);

  it('records every tool call under the name and id VS Code sent', () => {
    const lines = replay(fixture, 'copilot');
    const sentPre = eventsFor(fixture, 'PreToolUse').map((e) => [
      e.payload.tool_name,
      e.payload.tool_use_id,
    ]);
    expect(toolLines(lines, 'pre').map((l) => [l.tool, l.toolUseId])).toEqual(sentPre);
    expect(new Set(lines.map((l) => l.platform))).toEqual(new Set(['copilot']));
    expect(new Set(lines.map((l) => l.sessionId))).toEqual(
      new Set(fixture.events.map((e) => e.payload.session_id)),
    );
  });

  it('keeps the prompt text out of the buffer', () => {
    const prompt = eventsFor(fixture, 'UserPromptSubmit')[0]!.payload.prompt;
    replay(fixture, 'copilot');
    expect(readFileSync(bufferPath, 'utf8')).not.toContain(JSON.stringify(prompt).slice(1, -1));
  });
});

describe('collector replaying VS Code file and terminal tools', () => {
  const pre = (scenario: string, tool: string): Record<string, unknown> =>
    toolLines(replayVsCode(scenario), 'pre').find((l) => l.tool === tool)!.toolInput as Record<
      string,
      unknown
    >;

  it('records the file a read_file opened, without its line range', () => {
    expect(pre('read-edit-shell', 'read_file')).toEqual({ file_path: '/work/project/notes.txt' });
  });

  it('records the file and the sizes of a replace_string_in_file from its camelCase keys', () => {
    expect(pre('read-edit-shell', 'replace_string_in_file')).toEqual({
      file_path: '/work/project/notes.txt',
      oldStringLength: 'alpha\nBETA\ngamma'.length,
      oldLineCount: 3,
      newStringLength: 'ALPHA\nBETA\ngamma'.length,
      newLineCount: 3,
      isDelete: false,
    });
  });

  it('records the command of a run_in_terminal and its explanation as the description', () => {
    expect(pre('read-edit-shell', 'run_in_terminal')).toEqual({
      command: 'ls -la',
      bashDestructive: false,
      bashNetwork: false,
      description: 'List all files and details in the workspace.',
    });
  });

  it('records the file and the size of a create_file', () => {
    expect(pre('write-multi-replace', 'create_file')).toEqual({
      file_path: '/work/project/todo.md',
      contentLength: '# Todo\n'.length,
      lineCount: 1,
    });
  });

  it('records the file a multi_replace_string_in_file edited when every replacement names it', () => {
    expect(pre('write-multi-replace', 'multi_replace_string_in_file')).toEqual({
      file_path: '/work/project/math.js',
      replacementsCount: 1,
    });
  });

  it('records every finished call as a success, since VS Code sends an empty result', () => {
    const posts = toolLines(replayVsCode('write-multi-replace'), 'post');
    expect(posts).toHaveLength(6);
    expect(posts.every((l) => l.success === true)).toBe(true);
  });
});

describe('collector replaying VS Code calls that fail', () => {
  it('records a terminal command that failed as a success with no exit code, because VS Code states none', () => {
    const lines = replayVsCode('failed-shell-missing-read');
    const shell = toolLines(lines, 'post').find((l) => l.tool === 'run_in_terminal')!;
    expect(shell.success).toBe(true);
    expect(shell.toolOutput).toBeUndefined();
  });

  it('records the pre of a read of a missing file and no post, because VS Code sends none', () => {
    const lines = replayVsCode('failed-shell-missing-read');
    expect(toolLines(lines, 'pre').filter((l) => l.tool === 'read_file')).toHaveLength(1);
    expect(toolLines(lines, 'post').filter((l) => l.tool === 'read_file')).toHaveLength(0);
  });
});

describe('collector replaying a VS Code call the user skipped', () => {
  it('records the skip as a denial of the call, not as a post', () => {
    const fixture = loadPlatformFixture('copilot-vscode', 'denied-shell');
    const skipped = eventsFor(fixture, 'PostToolUse')[0]!;
    const lines = replay(fixture, 'copilot');
    expect(toolLines(lines, 'post')).toHaveLength(0);
    expect(lines.filter((l) => l.mode === 'permission_denied')).toEqual([
      expect.objectContaining({
        tool: 'run_in_terminal',
        toolUseId: skipped.payload.tool_use_id,
        deniedReason: skipped.payload.tool_response,
      }),
    ]);
  });
});

describe('collector reading a camelCase payload', () => {
  it('leaves a payload with no tool field alone unless the engine is Copilot', () => {
    process.env.NEW_RELIC_AI_PLATFORM = 'kiro';
    processHook(JSON.stringify({ sessionId: 's-1', prompt: 'hello' }));
    expect(existsSync(bufferPath)).toBe(false);
  });

  it.each([
    [{ prompt: '/review this' }, 'user_prompt_submit', { slashCommand: 'review' }],
    [{ source: 'new' }, 'session_start', { source: 'new' }],
  ])('reads %j as a session event when the engine is Copilot', (fields, mode, extra) => {
    process.env.NEW_RELIC_AI_PLATFORM = 'copilot';
    processHook(JSON.stringify({ sessionId: 's-1', cwd: '/w', ...fields }));
    const lines = readFileSync(bufferPath, 'utf8').split('\n').filter(Boolean);
    expect(lines).toHaveLength(1);
    expect(JSON.parse(lines[0]!)).toMatchObject({ mode, sessionId: 's-1', ...extra });
  });

  it('records the input and output a repository-level call carries', () => {
    const fixture = loadPlatformFixture('copilot-cli', 'read-shell-failed-read');
    const lines = replay(fixture, 'copilot');
    const shellId = 'toolu_fixture-call-0002';
    const pre = toolLines(lines, 'pre').find((l) => l.toolUseId === shellId)!;
    const post = toolLines(lines, 'post').find((l) => l.toolUseId === shellId)!;
    expect(pre.inputSize).toBeGreaterThan(0);
    expect(pre.toolInput).toMatchObject({ bashDestructive: false, bashNetwork: false });
    expect(post.outputSize).toBeGreaterThan(0);
  });

  it('records the pattern of a glob', () => {
    const glob = toolLines(
      replay(loadPlatformFixture('copilot-cli', 'write-edit-list'), 'copilot'),
      'pre',
    ).find((l) => l.tool === 'glob')!;
    expect(glob.toolInput).toMatchObject({ pattern: '*' });
  });
});

describe.each([
  ['read-shell-failed-read'],
  ['write-edit-list'],
  ['read-line-range'],
  ['str-replace-multi-line'],
  ['str-replace-empty'],
])('collector replaying kiro-ide/%s', (scenario) => {
  const fixture = loadPlatformFixture('kiro-ide', scenario);

  it('records every hook event, stamped kiro, under the session the payload names', () => {
    const lines = replay(fixture, 'kiro');
    expect(lines).toHaveLength(fixture.events.length);
    expect(new Set(lines.map((l) => l.platform))).toEqual(new Set(['kiro']));
    expect(new Set(lines.map((l) => l.sessionId))).toEqual(
      new Set(fixture.events.map((e) => e.payload.session_id)),
    );
  });

  it('records each tool call under the name and id the IDE sent, the same on its pre and post', () => {
    const lines = replay(fixture, 'kiro');
    const sent = fixture.events.filter((e) => typeof e.payload.tool_name === 'string');
    expect(
      lines.filter((l) => l.mode === 'pre' || l.mode === 'post').map((l) => [l.tool, l.toolUseId]),
    ).toEqual(sent.map((e) => [e.payload.tool_name, e.payload.tool_use_id]));
    expect(toolLines(lines, 'pre').map((l) => l.toolUseId)).toEqual(
      toolLines(lines, 'post').map((l) => l.toolUseId),
    );
  });

  it('keeps the prompt text out of the buffer', () => {
    const prompt = fixture.events.find((e) => e.hook === 'UserPromptSubmit')!.payload.prompt;
    // The buffer is JSON, so a recorded prompt would hold its quotes escaped.
    const needle = JSON.stringify(prompt).slice(1, -1);
    replay(fixture, 'kiro');
    expect(readFileSync(bufferPath, 'utf8')).not.toContain(needle);
  });
});

describe('collector replaying Kiro IDE file tools that send the file as path', () => {
  it('records the file a read opened', () => {
    const pre = toolLines(
      replay(loadPlatformFixture('kiro-ide', 'read-shell-failed-read'), 'kiro'),
      'pre',
    );
    const input = pre.find((l) => l.tool === 'read_file')!.toolInput as Record<string, unknown>;
    expect(input).toMatchObject({ file_path: '/work/project/notes.txt' });
    expect(input.offset).toBeUndefined();
    expect(input.limit).toBeUndefined();
  });

  it('records the offset and limit of a read that sends numbers', () => {
    const pre = toolLines(
      replay(loadPlatformFixture('kiro-ide', 'read-line-range'), 'kiro'),
      'pre',
    );
    expect(pre.find((l) => l.tool === 'read_file')!.toolInput).toMatchObject({
      file_path: '/work/project/src/notes.txt',
      offset: 9,
      limit: 11,
    });
  });

  it('records the file and the sizes of a replacement, and no text', () => {
    const pre = toolLines(
      replay(loadPlatformFixture('kiro-ide', 'write-edit-list'), 'kiro'),
      'pre',
    );
    const input = pre.find((l) => l.tool === 'str_replace')!.toolInput;
    expect(input).toMatchObject({
      file_path: '/work/project/greeting.txt',
      oldStringLength: 5,
      newStringLength: 7,
      oldLineCount: 1,
      newLineCount: 1,
      isDelete: false,
      replace_all: false,
    });
    expect(JSON.stringify(input)).not.toContain('goodbye');
  });

  it('counts the lines of a replacement spanning two lines', () => {
    const pre = toolLines(
      replay(loadPlatformFixture('kiro-ide', 'str-replace-multi-line'), 'kiro'),
      'pre',
    );
    const input = pre.find((l) => l.tool === 'str_replace')!.toolInput;
    expect(input).toMatchObject({
      oldLineCount: 2,
      newLineCount: 2,
      isDelete: false,
      replace_all: false,
    });
    expect(JSON.stringify(input)).not.toContain('alpha');
  });

  it('flags a replacement whose new text is empty as a delete', () => {
    const pre = toolLines(
      replay(loadPlatformFixture('kiro-ide', 'str-replace-empty'), 'kiro'),
      'pre',
    );
    expect(pre.find((l) => l.tool === 'str_replace')!.toolInput).toMatchObject({
      newStringLength: 0,
      isDelete: true,
      oldLineCount: 1,
    });
  });

  it('records the command and its classification of a shell call', () => {
    const pre = toolLines(
      replay(loadPlatformFixture('kiro-ide', 'write-edit-list'), 'kiro'),
      'pre',
    );
    expect(pre.find((l) => l.tool === 'execute_bash')!.toolInput).toMatchObject({
      command: 'ls -la',
      bashDestructive: false,
      bashNetwork: false,
    });
  });
});

describe.each([
  ['kiro-ide', 'hello world', 1],
  ['kiro-cli', 'hello world\n', 1],
])('collector replaying %s file creation', (platform, text, lineCount) => {
  const lines = (): BufferLine[] =>
    replay(loadPlatformFixture(platform, 'write-edit-list'), 'kiro');

  it('records the file and the length of the text an fs_write created, and no text', () => {
    const pre = toolLines(lines(), 'pre').find((l) => l.tool === 'fs_write')!;
    expect(pre.toolInput).toEqual({
      file_path: '/work/project/greeting.txt',
      contentLength: text.length,
      lineCount,
    });
    expect(JSON.stringify(pre)).not.toContain('hello world');
  });

  it('repeats the file on the post, which carries it when the pre is missing', () => {
    const post = toolLines(lines(), 'post').find((l) => l.tool === 'fs_write')!;
    expect(post.toolInput).toMatchObject({ file_path: '/work/project/greeting.txt' });
  });
});

describe('collector replaying an Amazon Q fs_write create', () => {
  // Hand-written payload, not a recording: the shape is read from the open-source
  // Amazon Q Developer CLI, crates/chat-cli/src/cli/chat/tools/fs_write.rs.
  const amazonQCreate = (toolInput: Record<string, unknown>): BufferLine => {
    process.env.NEW_RELIC_AI_PLATFORM = 'amazon-q';
    processHook(
      JSON.stringify({
        session_id: 'sess_00000000-0000-4000-8000-000000000001',
        hook_event_name: 'PreToolUse',
        cwd: '/work/project',
        tool_name: 'fs_write',
        tool_input: toolInput,
      }),
    );
    const lines = readFileSync(bufferPath, 'utf8').split('\n').filter(Boolean);
    return toolLines(
      lines.map((l) => JSON.parse(l) as BufferLine),
      'pre',
    )[0]!;
  };

  it('records the length of file_text, and no text', () => {
    const pre = amazonQCreate({
      command: 'create',
      path: '/work/project/greeting.txt',
      file_text: 'hello world\n',
    });
    expect(pre.toolInput).toEqual({
      file_path: '/work/project/greeting.txt',
      contentLength: 12,
      lineCount: 1,
    });
    expect(JSON.stringify(pre)).not.toContain('hello world');
  });

  it('records no length for a command that sends no file_text', () => {
    const pre = amazonQCreate({
      command: 'str_replace',
      path: '/work/project/greeting.txt',
      old_str: 'a',
      new_str: 'b',
    });
    expect(pre.toolInput).toMatchObject({ file_path: '/work/project/greeting.txt' });
    expect(pre.toolInput).not.toHaveProperty('contentLength');
  });
});

/**
 * opencode, Kilo CLI and Pi have no hook command, so a recording holds the
 * arguments the tool hands a plugin. This runs the documented plugin snippet
 * over them and pipes what it sends to the collector, under the env it starts
 * the collector with.
 */
async function replayPlugin(platform: string, scenario: string): Promise<BufferLine[]> {
  const sent = await runPluginSnippet(loadPlatformFixture(platform, scenario));
  for (const { payload, env } of sent) {
    if (env.MCP_CLIENT === undefined) delete process.env.MCP_CLIENT;
    else process.env.MCP_CLIENT = env.MCP_CLIENT;
    processHook(JSON.stringify(payload));
  }
  return readBuffer();
}

describe.each(listPlatformFixtures().filter(([platform]) => SNIPPET_PLATFORMS.includes(platform)))(
  'collector replaying %s/%s through the plugin snippet',
  (platform, scenario) => {
    it('stamps every line with the platform, under the session the tool named', async () => {
      const fixture = loadPlatformFixture(platform, scenario);
      const lines = await replayPlugin(platform, scenario);
      expect(lines.length).toBeGreaterThan(0);
      expect(new Set(lines.map((l) => l.platform))).toEqual(new Set([platform]));
      expect(new Set(lines.map((l) => l.sessionId))).toEqual(
        new Set(
          fixture.events
            .map((e) => snippetCall(platform, e.payload).sessionId)
            // A recorded `client.mcp.status()` answer names no session.
            .filter((id) => id !== undefined),
        ),
      );
    });

    it('records a pre for every call the tool started and a post for every one it finished', async () => {
      const fixture = loadPlatformFixture(platform, scenario);
      const lines = await replayPlugin(platform, scenario);
      const hooks = snippetHooks(platform);
      const started = eventsFor(fixture, hooks.pre).map(
        (e) => snippetCall(platform, e.payload).callId,
      );
      // A started call finishes with a post, or, in opencode and Kilo, with its part erroring.
      const running = new Set(started);
      const finished = fixture.events.flatMap(({ hook, payload }) => {
        const { callId } = snippetCall(platform, payload);
        const errored =
          hook === PLUGIN_EVENT_HOOK &&
          (pluginEventPart(payload)?.state as { status?: string } | undefined)?.status === 'error';
        if ((hook !== hooks.post && !errored) || !running.has(callId)) return [];
        running.delete(callId);
        return [callId];
      });
      expect(toolLines(lines, 'pre').map((l) => l.toolUseId)).toEqual(started);
      expect(toolLines(lines, 'post').map((l) => l.toolUseId)).toEqual(finished);
    });

    it("writes each call's pre before its post, even when the pre's collector is slower", async () => {
      const lines = await replayPlugin(platform, scenario);
      for (const post of toolLines(lines, 'post')) {
        const preAt = lines.findIndex((l) => l.mode === 'pre' && l.toolUseId === post.toolUseId);
        expect(preAt).toBeGreaterThanOrEqual(0);
        expect(preAt).toBeLessThan(lines.indexOf(post));
      }
    });
  },
);

// opencode and Kilo CLI share their scenarios and their plugin shapes. Pi's are below.
const OPENCODE_PLATFORMS = ['opencode', 'kilocode'];

describe.each(OPENCODE_PLATFORMS)('collector replaying %s file and shell tools', (platform) => {
  it('records the file of a read, the file and sizes of an edit, and the command of a shell call', async () => {
    const pre = toolLines(await replayPlugin(platform, 'read-edit-shell'), 'pre');
    expect(pre.map((l) => [l.tool, l.toolInput])).toEqual([
      ['Read', { file_path: '/work/project/notes.txt' }],
      [
        'Edit',
        {
          file_path: '/work/project/notes.txt',
          oldStringLength: 4,
          oldLineCount: 1,
          newStringLength: 4,
          newLineCount: 1,
          isDelete: false,
        },
      ],
      ['Bash', expect.objectContaining({ command: 'wc -l notes.txt' })],
    ]);
  });

  it('records the exit code 0 of a shell call that succeeded', async () => {
    const posts = toolLines(await replayPlugin(platform, 'read-edit-shell'), 'post');
    expect(posts.find((l) => l.tool === 'Bash')).toMatchObject({
      success: true,
      toolOutput: { exitCode: 0 },
    });
  });

  it('records the file and size of a write, and the pattern of a glob and a grep', async () => {
    const pre = toolLines(await replayPlugin(platform, 'write-glob-grep'), 'pre');
    expect(pre.map((l) => [l.tool, l.toolInput])).toEqual([
      ['Write', { file_path: '/work/project/todo.txt', contentLength: 8, lineCount: 1 }],
      ['Glob', { pattern: '*.txt' }],
      ['Grep', expect.objectContaining({ pattern: 'milk' })],
    ]);
  });

  it('records the match count of a grep', async () => {
    const posts = toolLines(await replayPlugin(platform, 'write-glob-grep'), 'post');
    expect(posts.find((l) => l.tool === 'Grep')?.toolOutput).toEqual({ grepMatchCount: 1 });
  });

  it('records the name of a skill the skill tool loaded', async () => {
    const pre = toolLines(await replayPlugin(platform, 'skill-load'), 'pre');
    expect(pre.map((l) => [l.tool, l.toolInput])).toEqual([['Skill', { skill: 'greet' }]]);
  });

  it('opens a skill run for the skill the skill tool loaded', async () => {
    const lines = await replayPlugin(platform, 'skill-load');
    const tracker = new SkillActivationTracker();
    const opened: Array<string | undefined> = [];
    new HookEventProcessor({
      store: new LocalStore(tmpDir),
      onRecord: (record) => opened.push(tracker.recordToolCall(record)?.name),
    }).processEvents(lines as unknown as HookEvent[]);
    expect(opened).toEqual(['greet']);
  });

  it('records a task call as an Agent, and the subagent calls under their own session', async () => {
    const fixture = loadPlatformFixture(platform, 'subagent');
    const { args } = eventsFor(fixture, 'tool.execute.before')[0]!.payload.output as {
      args: { prompt: string };
    };
    const pre = toolLines(await replayPlugin(platform, 'subagent'), 'pre');
    expect(pre.map((l) => [l.tool, l.sessionId])).toEqual([
      ['Agent', 'ses_00000000-0000-4000-8000-000000000001'],
      ['Glob', 'ses_00000000-0000-4000-8000-000000000002'],
    ]);
    expect(pre[0]!.toolInput).toMatchObject({
      description: 'Find txt files',
      subagent_type: 'general',
      promptLength: args.prompt.length,
    });
  });
});

describe('collector replaying MCP calls through the plugin snippet', () => {
  // opencode's model also wrote a todo list in its recording.
  it.each([
    ['opencode', ['mcp__echo__echo', 'TaskCreate']],
    ['kilocode', ['mcp__echo__echo']],
  ])(
    'records a %s MCP call as mcp__<server>__<tool>, from the server names the tool lists',
    async (platform, tools) => {
      const lines = await replayPlugin(platform, 'mcp-tool');
      expect(toolLines(lines, 'pre').map((l) => l.tool)).toEqual(tools);
      expect(toolLines(lines, 'post').map((l) => l.tool)).toEqual(tools);
    },
  );
});

describe.each(OPENCODE_PLATFORMS)('collector replaying %s calls that fail', (platform) => {
  it('records a shell call that exited 3 as a failure, with its exit code', async () => {
    const posts = toolLines(await replayPlugin(platform, 'failed-shell-missing-read'), 'post');
    expect(posts.find((l) => l.tool === 'Bash')).toMatchObject({
      success: false,
      toolOutput: { exitCode: 3 },
    });
  });

  // The tool fires no tool.execute.after for a call that throws, only an errored part.
  it('records a read of a missing file as a failure, with its error and duration', async () => {
    const lines = await replayPlugin(platform, 'failed-shell-missing-read');
    const read = lines.filter((l) => l.tool === 'Read');
    expect(read.map((l) => l.mode)).toEqual(['pre', 'post']);
    expect(read[1]).toMatchObject({
      success: false,
      error: 'File not found: /work/project/missing.txt',
      nativeDurationMs: expect.any(Number),
    });
  });

  it('closes the read of a missing file as a failed call at once, not a timeout', async () => {
    const lines = await replayPlugin(platform, 'failed-shell-missing-read');
    const records: Array<{ toolName: string; success: boolean; errorType?: string }> = [];
    new HookEventProcessor({
      store: new LocalStore(tmpDir),
      onRecord: (record) => records.push(record),
    }).processEvents(lines as unknown as HookEvent[]);
    const read = records.find((r) => r.toolName === 'Read');
    expect(read).toMatchObject({ success: false });
    // A failure the tool reported carries no errorType; an expired pre would say 'timeout'.
    expect(read).not.toHaveProperty('errorType');
  });

  it('records an edit whose text is not found as a failure, with its error', async () => {
    const lines = await replayPlugin(platform, 'failed-edit-not-found');
    const edit = lines.filter((l) => l.tool === 'Edit');
    expect(edit.map((l) => [l.mode, l.success])).toEqual([
      ['pre', undefined],
      ['post', false],
    ]);
    expect(edit[1]!.error).toMatch(/^Could not find oldString in the file/);
  });
});

describe('collector replaying Pi calls through the extension snippet', () => {
  it('records the file of a read and an edit, and the command of a shell call, from the path Pi sends', async () => {
    const pre = toolLines(await replayPlugin('pi', 'read-edit-shell'), 'pre');
    expect(pre.map((l) => [l.tool, l.toolInput])).toEqual([
      ['Read', { file_path: 'notes.txt' }],
      // Pi sends an edit's text as an `edits` array, which the collector reads no sizes from.
      ['Edit', { file_path: 'notes.txt' }],
      ['Bash', expect.objectContaining({ command: 'wc -l notes.txt' })],
    ]);
  });

  it('records the file and size of a write, the pattern of a find and a grep, and ls as Unknown', async () => {
    const pre = toolLines(await replayPlugin('pi', 'write-grep-find-ls'), 'pre');
    expect(pre.map((l) => [l.tool, l.toolInput])).toEqual([
      ['Write', { file_path: 'todo.txt', contentLength: 8, lineCount: 1 }],
      ['Glob', { pattern: '*.txt' }],
      ['Grep', expect.objectContaining({ pattern: 'milk' })],
      ['Unknown', undefined],
    ]);
  });

  it('records a shell call that exited 3 and a read of a missing file as failures', async () => {
    const posts = toolLines(await replayPlugin('pi', 'failed-shell-missing-read'), 'post');
    expect(posts.map((l) => [l.tool, l.success])).toEqual([
      ['Read', false],
      ['Read', false],
      ['Bash', false],
      ['Bash', false],
    ]);
  });

  it('records an edit whose text is not found as a failure', async () => {
    const lines = await replayPlugin('pi', 'failed-edit-not-found');
    expect(lines.map((l) => [l.tool, l.mode, l.success])).toEqual([
      ['Edit', 'pre', undefined],
      ['Edit', 'post', false],
    ]);
  });

  it('records an MCP call under the mcp__<server>__<tool> name Pi sends', async () => {
    const lines = await replayPlugin('pi', 'mcp-tool');
    expect(lines.map((l) => [l.mode, l.tool])).toEqual([
      ['pre', 'mcp__echo__echo'],
      ['pre', 'mcp__echo__echo'],
      ['post', 'mcp__echo__echo'],
      ['post', 'mcp__echo__echo'],
    ]);
  });
});

describe('collector replaying a failed Kiro read', () => {
  it('records the IDE read of a missing file as a failure, and the others as successes', () => {
    const posts = toolLines(
      replay(loadPlatformFixture('kiro-ide', 'read-shell-failed-read'), 'kiro'),
      'post',
    );
    expect(posts.map((l) => [l.tool, l.success])).toEqual([
      ['read_file', true],
      ['execute_bash', true],
      ['read_file', false],
    ]);
  });

  it('records the CLI read of a missing file as a failure, from the flag it now sends', () => {
    const posts = toolLines(
      replay(loadPlatformFixture('kiro-cli', 'read-shell-failed-read'), 'kiro'),
      'post',
    );
    expect(posts.map((l) => [l.tool, l.success])).toEqual([
      ['read_file', true],
      ['execute_bash', true],
      ['read_file', false],
    ]);
  });
});
