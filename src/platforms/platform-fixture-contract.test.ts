import { describe, expect, it } from '@jest/globals';

import {
  listPlatformFixtures,
  loadPlatformFixture,
} from '../../test/fixtures/platforms/platform-fixture.js';
import { CopilotAdapter } from './copilot-adapter.js';
import { CopilotSdkAdapter } from './copilot-sdk-adapter.js';
import { KiroAdapter } from './kiro-adapter.js';
import type { PlatformAdapter } from './types.js';

/**
 * Every tool name the recorded corpus holds, per fixture platform, with the
 * name the event processor records for it. A real capture that brings a new
 * tool name fails here until the name is listed, so a platform rename cannot
 * quietly turn a metric to zero.
 */
const EXPECTED_RECORDED_NAME: Record<string, Record<string, string>> = {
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
  // The collector does not read this shape yet. These are the names its
  // adapter must map once it does.
  'copilot-cli': {
    view: 'Read',
    bash: 'Bash',
    create: 'Write',
    edit: 'Edit',
    glob: 'Glob',
    task: 'Agent',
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
  },
  'kiro-cli-v2': {
    '@echo/echo': 'MCP tool named @<server>/<tool>',
  },
  'copilot-cli-pascal': {
    'echo-echo': 'MCP tool named <server>-<tool>',
  },
  'copilot-cli': {
    'echo-echo': 'MCP tool named <server>-<tool>',
  },
};

/**
 * The adapter the collector's platform stamp resolves for each recording. The
 * Copilot installer stamps `copilot`, so the user-level recordings go through
 * `CopilotAdapter`. The repository-level shape is checked against
 * `CopilotSdkAdapter`, the adapter documented for the Copilot CLI's raw names.
 */
function adapterFor(platform: string): PlatformAdapter {
  if (platform.startsWith('kiro')) return new KiroAdapter();
  return platform === 'copilot-cli-pascal' ? new CopilotAdapter() : new CopilotSdkAdapter();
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
      const name = event.payload.tool_name ?? event.payload.toolName;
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

  it.each(Object.keys(unmapped))('leaves %s unmapped and records it as sent', (name) => {
    expect(adapter.mapToolName(name)).toBe('Unknown');
    expect(recordedName(adapter, name)).toBe(name);
  });
});
