import { afterEach, describe, expect, it } from '@jest/globals';

import {
  listPlatformFixtures,
  loadPlatformFixture,
  type PlatformFixture,
} from '../../test/fixtures/platforms/platform-fixture.js';
import {
  runPluginSnippet,
  snippetCall,
  SNIPPET_HOST_ENV,
  SNIPPET_PLATFORMS,
  type CollectorFailure,
  type ExtensionCtx,
} from '../../test/fixtures/platforms/plugin-snippet.js';
import { CLAUDE_CODE_ENV_SIGNALS, ClaudeCodeAdapter } from './claude-code-adapter.js';
import { CopilotAdapter } from './copilot-adapter.js';
import { CopilotAppAdapter } from './copilot-app-adapter.js';
import { DevinAdapter } from './devin-adapter.js';
import { KiloCodeAdapter } from './kilo-code-adapter.js';
import { KiroAdapter } from './kiro-adapter.js';
import { OpencodeAdapter } from './opencode-adapter.js';
import { PiAdapter } from './pi-adapter.js';
import { QwenCodeAdapter } from './qwen-code-adapter.js';
import type { PlatformAdapter } from './types.js';

/**
 * Every tool name the recorded corpus holds, per fixture platform, with the
 * name the event processor records for it. A real capture that brings a new
 * tool name fails here until the name is listed, so a platform rename cannot
 * quietly turn a metric to zero.
 */
const EXPECTED_RECORDED_NAME: Record<string, Record<string, string>> = {
  // Claude Code's names are the canonical ones, and its adapter maps nothing,
  // MCP tools (`mcp__<server>__<tool>`) and ToolSearch included.
  'claude-code': {
    Read: 'Read',
    Edit: 'Edit',
    Write: 'Write',
    Bash: 'Bash',
    Glob: 'Glob',
    Grep: 'Grep',
    Agent: 'Agent',
    Skill: 'Skill',
    ToolSearch: 'ToolSearch',
    mcp__echo__echo: 'mcp__echo__echo',
  },
  'kiro-cli': {
    read_file: 'Read',
    fs_write: 'Write',
    str_replace: 'Edit',
    execute_bash: 'Bash',
    invoke_sub_agent: 'Agent',
  },
  'kiro-cli-v2': {
    read: 'Read',
    write: 'Write',
    shell: 'Bash',
    subagent: 'Agent',
  },
  // The user-level hooks file already sends canonical names, so the adapter
  // has nothing to map and the name is recorded as sent.
  'copilot-cli-pascal': {
    Read: 'Read',
    Bash: 'Bash',
    Write: 'Write',
    Edit: 'Edit',
    Glob: 'Glob',
    Agent: 'Agent',
  },
  // The repository-level file sends Copilot CLI's own names, which the
  // adapter maps.
  'copilot-cli': {
    view: 'Read',
    bash: 'Bash',
    create: 'Write',
    edit: 'Edit',
    glob: 'Glob',
    task: 'Agent',
  },
  // The app's pooled Copilot CLI sends the user-level names, plus a lowercase
  // `skill`. Its PermissionRequest names the tool as Copilot CLI does (`bash`,
  // `edit`), with `toolName`.
  'copilot-app': {
    Read: 'Read',
    Bash: 'Bash',
    Write: 'Write',
    Edit: 'Edit',
    Glob: 'Glob',
    Grep: 'Grep',
    Agent: 'Agent',
    skill: 'Skill',
    bash: 'Bash',
    edit: 'Edit',
  },
  // VS Code agent hooks send VS Code's own names.
  'copilot-vscode': {
    read_file: 'Read',
    create_file: 'Write',
    replace_string_in_file: 'Edit',
    multi_replace_string_in_file: 'Edit',
    run_in_terminal: 'Bash',
    runSubagent: 'Agent',
  },
  // Devin CLI and Devin Desktop send the same lowercase names.
  'devin-cli': { read: 'Read', edit: 'Edit', exec: 'Bash', run_subagent: 'Agent' },
  'devin-desktop': { read: 'Read', edit: 'Edit', exec: 'Bash', run_subagent: 'Agent' },
  'qwen-code': {
    read_file: 'Read',
    write_file: 'Write',
    edit: 'Edit',
    run_shell_command: 'Bash',
    glob: 'Glob',
    grep_search: 'Grep',
    agent: 'Agent',
  },
  // The names opencode passes its plugins, not the ones the snippet sends on.
  opencode: {
    read: 'Read',
    edit: 'Edit',
    write: 'Write',
    bash: 'Bash',
    glob: 'Glob',
    grep: 'Grep',
    task: 'Agent',
    skill: 'Skill',
    todowrite: 'TaskCreate',
  },
  // Kilo CLI passes its plugins the same names as opencode, which it forks.
  kilocode: {
    read: 'Read',
    edit: 'Edit',
    write: 'Write',
    bash: 'Bash',
    glob: 'Glob',
    grep: 'Grep',
    task: 'Agent',
    skill: 'Skill',
  },
  // The names Pi passes its extensions.
  pi: {
    read: 'Read',
    edit: 'Edit',
    write: 'Write',
    bash: 'Bash',
    find: 'Glob',
    grep: 'Grep',
  },
};

/**
 * Names the adapter leaves as `Unknown` on purpose, so the platform's own name
 * is what gets recorded. None of these is a file, shell or agent operation.
 */
const UNMAPPED_ON_PURPOSE: Record<string, Record<string, string>> = {
  'kiro-cli': {
    tool_load: 'Kiro meta tool that loads a tool definition, not a file or shell operation',
    mcp_echo_echo: 'MCP tool named mcp_<server>_<tool>',
    disclose_context:
      'loads steering files as well as skills; the event processor records a confirmed skill load as Skill',
    kiro_powers:
      "reads a Power's steering files as well as its skills; the event processor records a confirmed skill read as Skill",
  },
  'kiro-cli-v2': {
    '@echo/echo': 'MCP tool named @<server>/<tool>',
  },
  'copilot-cli-pascal': {
    'echo-echo': 'MCP tool named <server>-<tool>',
    read_bash: 'reads the output of a background shell command, not a shell command of its own',
  },
  'copilot-cli': {
    'echo-echo': 'MCP tool named <server>-<tool>',
  },
  'copilot-app': {
    'echo-echo': 'MCP tool named <server>-<tool>',
    'echo/echo': 'the same MCP tool as its PermissionRequest names it, <server>/<tool>',
    tool_search_tool: 'Copilot meta tool that loads a deferred tool, not a file or shell operation',
    rename_branch: "renames the session's worktree branch in the app, not a git command",
    rename_session: 'sets the session title the app shows, not a file or shell operation',
  },
  'copilot-vscode': {
    mcp_echo_echo: 'MCP tool named mcp_<server>_<tool>',
    tool_search: 'VS Code meta tool that loads a deferred tool, not a file or shell operation',
    get_errors: "reads the editor's diagnostics for files, not a file read",
  },
  'devin-cli': {
    mcp__echo__echo: 'MCP tool named mcp__<server>__<tool>',
    mcp_list_tools: "Devin meta tool that lists a server's tools, not a file or shell operation",
  },
  'devin-desktop': {
    mcp__echo__echo: 'MCP tool named mcp__<server>__<tool>',
    mcp_list_tools: "Devin meta tool that lists a server's tools, not a file or shell operation",
  },
  'qwen-code': {
    mcp__echo__echo: 'MCP tool named mcp__<server>__<tool>',
    tool_search: 'Qwen meta tool that loads a deferred tool, not a file or shell operation',
  },
  opencode: {
    echo_echo: 'MCP tool named <server>_<tool>',
  },
  kilocode: {
    echo_echo: 'MCP tool named <server>_<tool>',
    goal_report:
      'Kilo meta tool that reports whether the run met its goal; it reached the event hook only, as an errored part',
  },
  pi: {
    ls: "lists a directory's entries, not a file read",
    mcp__echo__echo: 'MCP tool named mcp__<server>__<tool>',
  },
};

/**
 * The adapter the collector's platform stamp resolves for each recording. The
 * Copilot installer stamps `copilot`, so the user-level recordings go through
 * `CopilotAdapter`, and so do the repository-level ones. The app's documented
 * hooks file stamps `copilot-app`.
 */
function adapterFor(platform: string): PlatformAdapter {
  if (platform === 'claude-code') return new ClaudeCodeAdapter();
  if (platform.startsWith('kiro')) return new KiroAdapter();
  if (platform.startsWith('devin')) return new DevinAdapter();
  if (platform === 'qwen-code') return new QwenCodeAdapter();
  if (platform === 'copilot-app') return new CopilotAppAdapter();
  if (platform === 'opencode') return new OpencodeAdapter();
  if (platform === 'kilocode') return new KiloCodeAdapter();
  if (platform === 'pi') return new PiAdapter();
  return new CopilotAdapter();
}

/** What the event processor records: the adapter's name, or the platform's own when the adapter has none. */
function recordedName(adapter: PlatformAdapter, name: string): string {
  const mapped = adapter.mapToolName(name);
  return mapped === 'Unknown' ? name : mapped;
}

function toolNamesIn(platform: string): string[] {
  const names = new Set<string>();
  for (const [dir, scenario] of listPlatformFixtures()) {
    if (dir !== platform) continue;
    for (const event of loadPlatformFixture(dir, scenario).events) {
      const name = SNIPPET_PLATFORMS.includes(dir)
        ? snippetCall(dir, event.payload).tool
        : (event.payload.tool_name ?? event.payload.toolName);
      if (typeof name === 'string') names.add(name);
    }
  }
  return [...names].sort();
}

describe.each(Object.keys(EXPECTED_RECORDED_NAME))('%s recorded tool names', (platform) => {
  const adapter = adapterFor(platform);
  const expected = EXPECTED_RECORDED_NAME[platform]!;
  const unmapped = UNMAPPED_ON_PURPOSE[platform] ?? {};

  it('are all either expected or listed as unmapped on purpose', () => {
    expect(toolNamesIn(platform)).toEqual(
      [...Object.keys(expected), ...Object.keys(unmapped)].sort(),
    );
  });

  it.each(Object.entries(expected))('records %s as %s', (name, canonical) => {
    expect(recordedName(adapter, name)).toBe(canonical);
  });

  const unmappedNames = Object.keys(unmapped);
  if (unmappedNames.length > 0) {
    it.each(unmappedNames)('leaves %s unmapped and records it as sent', (name) => {
      expect(adapter.mapToolName(name)).toBe('Unknown');
      expect(recordedName(adapter, name)).toBe(name);
    });
  }
});

// The snippet carries its own copy of the tool map, since it runs inside the tool.
const SNIPPET_MCP_NAMES: Record<string, string> = { echo_echo: 'mcp__echo__echo' };

describe.each(listPlatformFixtures().filter(([dir]) => SNIPPET_PLATFORMS.includes(dir)))(
  'plugin snippet in %s/%s',
  (dir, scenario) => {
    const fixture = loadPlatformFixture(dir, scenario);
    const adapter = adapterFor(dir);
    // Pi names MCP tools as Claude Code does, and its snippet sends those names on unchanged.
    // opencode and Kilo name one <server>_<tool>, and their snippets send it as Claude Code names it.
    const expectedName = (tool: string) =>
      SNIPPET_MCP_NAMES[tool] ??
      (dir === 'pi' && tool.startsWith('mcp__') ? tool : adapter.mapToolName(tool));

    it("sends each call on under the adapter's name for the tool it was passed", async () => {
      const sent = await runPluginSnippet(fixture);
      const toolOf = new Map(
        fixture.events.map((e) => snippetCall(dir, e.payload)).map((c) => [c.callId, c.tool]),
      );
      expect(sent.length).toBeGreaterThan(0);
      expect(sent.map(({ payload }) => payload.tool_name)).toEqual(
        sent.map(({ payload }) => expectedName(String(toolOf.get(payload.tool_use_id)))),
      );
    });
  },
);

describe.each(SNIPPET_PLATFORMS)('%s plugin snippet', (platform) => {
  it("starts every collector with the tool's own env plus its MCP_CLIENT stamp", async () => {
    const sent = await runPluginSnippet(loadPlatformFixture(platform, 'read-edit-shell'));
    expect(sent.length).toBeGreaterThan(0);
    for (const { env } of sent) {
      expect(env).toEqual({ ...SNIPPET_HOST_ENV, MCP_CLIENT: platform });
    }
  });

  describe.each<CollectorFailure>(['no-stdin', 'error', 'epipe'])(
    'when its first collector fails (%s)',
    (failure) => {
      const fixture = loadPlatformFixture(platform, 'read-edit-shell');

      it('still sends every later event, in order', async () => {
        const all = await runPluginSnippet(fixture);
        const rest = await runPluginSnippet(fixture, { failing: { 0: failure } });
        expect(rest.map(({ payload }) => payload)).toEqual(
          all.slice(1).map(({ payload }) => payload),
        );
      });
    },
  );
});

/**
 * A hand-built opencode or Kilo fixture: a `before` for each tool name, and the
 * answers `client.mcp.status()` gives, in order, `{error}` for one that throws.
 */
function mcpNamingFixture(
  platform: string,
  tools: readonly string[],
  answers: readonly Record<string, unknown>[],
): PlatformFixture {
  return {
    meta: {
      platform,
      surface: 'cli',
      toolVersion: 'hand-built',
      capturedOn: '2026-12-30',
      scenario: 'mcp-naming',
      description: 'Hand-built MCP tool names',
      hookLabelSource: 'hook-command',
    },
    hookEnvNames: [],
    events: [
      ...answers.map((payload) => ({ hook: 'client.mcp.status', payload })),
      ...tools.map((tool, i) => ({
        hook: 'tool.execute.before',
        payload: {
          input: { tool, sessionID: 'ses_1', callID: `call_${i}` },
          output: { args: {} },
        },
      })),
    ],
  };
}

const servers = (...names: string[]) => ({
  response: { data: Object.fromEntries(names.map((n) => [n, { status: 'connected' }])) },
});

async function sentNames(fixture: PlatformFixture): Promise<unknown[]> {
  return (await runPluginSnippet(fixture)).map(({ payload }) => payload.tool_name);
}

describe.each(['opencode', 'kilocode'])('%s plugin snippet sending a file call', (platform) => {
  const call = (hook: string, tool: string, args: Record<string, unknown>) =>
    hook === 'tool.execute.before'
      ? {
          hook,
          payload: { input: { tool, sessionID: 'ses_1', callID: 'call_1' }, output: { args } },
        }
      : {
          hook,
          payload: {
            input: { tool, sessionID: 'ses_1', callID: 'call_1', args },
            output: { title: '', output: '', metadata: {} },
          },
        };
  const fixture = (tool: string, args: Record<string, unknown>): PlatformFixture => ({
    ...mcpNamingFixture(platform, [], []),
    events: [call('tool.execute.before', tool, args), call('tool.execute.after', tool, args)],
  });

  it("sends a read's file, offset and limit", async () => {
    const sent = await runPluginSnippet(
      fixture('read', { filePath: '/work/project/a.txt', offset: 2, limit: 5 }),
    );
    expect(sent[0]!.payload.tool_input).toEqual({
      file_path: '/work/project/a.txt',
      offset: 2,
      limit: 5,
    });
  });

  it("sends a write's content on its pre only", async () => {
    const sent = await runPluginSnippet(
      fixture('write', { filePath: '/work/project/a.txt', content: 'buy milk' }),
    );
    expect(sent.map(({ payload }) => payload.tool_input)).toEqual([
      { file_path: '/work/project/a.txt', content: 'buy milk' },
      { file_path: '/work/project/a.txt' },
    ]);
  });
});

describe.each(['opencode', 'kilocode'])('%s plugin snippet naming an MCP tool', (platform) => {
  it('names the server as the tool spells it, the longest matching name winning', async () => {
    const fixture = mcpNamingFixture(
      platform,
      ['my-echo_srv_echo', 'my_echo_ping'],
      [servers('my', 'my_echo', 'my-echo.srv'), servers('my', 'my_echo', 'my-echo.srv')],
    );
    expect(await sentNames(fixture)).toEqual(['mcp__my-echo_srv__echo', 'mcp__my_echo__ping']);
  });

  it('asks for the servers once per tool name', async () => {
    // The runner throws if the snippet asks for more answers than were recorded.
    const fixture = mcpNamingFixture(platform, ['echo_echo', 'echo_echo'], [servers('echo')]);
    expect(await sentNames(fixture)).toEqual(['mcp__echo__echo', 'mcp__echo__echo']);
  });

  it('sends Unknown when the tool cannot list its servers, and asks again next time', async () => {
    const fixture = mcpNamingFixture(
      platform,
      ['echo_echo', 'echo_echo'],
      [{ error: 'server not ready' }, servers('echo')],
    );
    expect(await sentNames(fixture)).toEqual(['Unknown', 'mcp__echo__echo']);
  });

  // The SDK client answers a failed request with `{error}` and no `data` instead of throwing.
  it('sends Unknown when the answer holds no servers, and asks again next time', async () => {
    const fixture = mcpNamingFixture(
      platform,
      ['echo_echo', 'echo_echo'],
      [{ response: { error: {} } }, servers('echo')],
    );
    expect(await sentNames(fixture)).toEqual(['Unknown', 'mcp__echo__echo']);
  });

  it('sends Unknown for a name no server prefixes, up to an underscore', async () => {
    const fixture = mcpNamingFixture(
      platform,
      ['lsp', 'echo_echo'],
      [servers('echo'), servers('ech')],
    );
    expect(await sentNames(fixture)).toEqual(['Unknown', 'Unknown']);
  });
});

describe.each<ExtensionCtx>(['none', 'no-session-manager'])(
  'pi extension snippet given a ctx with no session (%s)',
  (extensionCtx) => {
    // Pi fails a tool call whose handler throws, so the snippet must not.
    it('still sends every event, with no session id', async () => {
      const fixture = loadPlatformFixture('pi', 'read-edit-shell');
      const withSession = await runPluginSnippet(fixture);
      const sent = await runPluginSnippet(fixture, { extensionCtx });
      expect(sent.map(({ payload }) => payload)).toEqual(
        withSession.map(({ payload }) => {
          const { session_id: _sessionId, ...rest } = payload;
          return rest;
        }),
      );
    });
  },
);

describe.each(listPlatformFixtures().filter(([dir]) => dir === 'claude-code'))(
  'Claude Code hook environment in %s/%s',
  (dir, scenario) => {
    const { hookEnvNames } = loadPlatformFixture(dir, scenario);

    it('holds the three current detection signals, and not the two kept for older builds', () => {
      expect(CLAUDE_CODE_ENV_SIGNALS.filter((name) => hookEnvNames.includes(name))).toEqual([
        'CLAUDECODE',
        'CLAUDE_CODE_ENTRYPOINT',
        'CLAUDE_CODE_SESSION_ID',
      ]);
    });

    afterEach(() => {
      for (const name of hookEnvNames) delete process.env[name];
    });

    // Jest's global setup removes the runner's own CLAUDE names, so only the recorded ones are set.
    it('is detected as Claude Code from those names alone', () => {
      expect(new ClaudeCodeAdapter().isSupported()).toBe(false);
      for (const name of hookEnvNames) process.env[name] = '1';
      expect(new ClaudeCodeAdapter().isSupported()).toBe(true);
    });
  },
);
