import { describe, expect, it } from '@jest/globals';

import {
  listPlatformFixtures,
  loadPlatformFixture,
} from '../../test/fixtures/platforms/platform-fixture.js';
import { CopilotSdkAdapter } from './copilot-sdk-adapter.js';
import { KiroAdapter } from './kiro-adapter.js';
import type { PlatformAdapter } from './types.js';

/**
 * Every tool name the recorded corpus holds, per fixture platform, with what
 * the adapter that handles it must map it to. A real capture that brings a new
 * tool name fails here until the name is mapped or listed as unmapped with the
 * reason, so a platform rename cannot quietly turn a metric to zero.
 */
const EXPECTED_MAPPING: Record<string, Record<string, string>> = {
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
  'copilot-cli-pascal': {
    Read: 'Read',
    Bash: 'Bash',
    Write: 'Write',
    Edit: 'Edit',
    Glob: 'Glob',
    Agent: 'Agent',
  },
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
 * Names that map to `Unknown` on purpose. The adapter keeps the platform's own
 * name in telemetry, and none of these is a file, shell or agent operation.
 */
const UNMAPPED_ON_PURPOSE: Record<string, Record<string, string>> = {
  'kiro-cli': {
    tool_load: 'Kiro meta tool that loads a tool definition, not a file or shell operation',
    mcp_echo_echo: 'MCP tool named mcp_<server>_<tool>',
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

function adapterFor(platform: string): PlatformAdapter {
  return platform.startsWith('kiro') ? new KiroAdapter() : new CopilotSdkAdapter();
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

describe.each(Object.keys(EXPECTED_MAPPING))('%s recorded tool names', (platform) => {
  const adapter = adapterFor(platform);
  const expected = EXPECTED_MAPPING[platform]!;
  const unmapped = UNMAPPED_ON_PURPOSE[platform] ?? {};

  it('are all either mapped or listed as unmapped on purpose', () => {
    expect(toolNamesIn(platform)).toEqual(
      [...Object.keys(expected), ...Object.keys(unmapped)].sort(),
    );
  });

  it.each(Object.entries(expected))('maps %s to %s', (name, canonical) => {
    expect(adapter.mapToolName(name)).toBe(canonical);
  });

  it.each(Object.keys(unmapped))('leaves %s unmapped', (name) => {
    expect(adapter.mapToolName(name)).toBe('Unknown');
  });
});
