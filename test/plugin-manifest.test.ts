import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import Ajv2020 from 'ajv/dist/2020.js';

import { generateHookEntries } from '../src/install/install-helper.js';

const repoRoot = resolve(__dirname, '..');

const packageJson: { version: string } = JSON.parse(
  readFileSync(resolve(repoRoot, 'package.json'), 'utf-8'),
);

const marketplace: {
  name: string;
  plugins: Array<{ name: string; source: string; description: string }>;
} = JSON.parse(readFileSync(resolve(repoRoot, '.claude-plugin/marketplace.json'), 'utf-8'));

const pluginManifest: {
  name: string;
  version: string;
  mcpServers: string;
} = JSON.parse(readFileSync(resolve(repoRoot, 'plugin/.claude-plugin/plugin.json'), 'utf-8'));

const mcpConfig: {
  mcpServers: Record<string, { command: string; args: string[] }>;
} = JSON.parse(readFileSync(resolve(repoRoot, 'plugin/.mcp.json'), 'utf-8'));

interface HookGroup {
  matcher: string;
  hooks: Array<{ type: string; command: string }>;
}

const hooksConfig: {
  hooks: Record<string, HookGroup[]>;
} = JSON.parse(readFileSync(resolve(repoRoot, 'plugin/hooks/hooks.json'), 'utf-8'));

const kiroPluginManifest: { version: string } = JSON.parse(
  readFileSync(resolve(repoRoot, 'kiro-power/plugin.json'), 'utf-8'),
);

// Vendored copy of https://agent-plugins.org/schemas/1.0.0/plugin.schema.json,
// the schema kiro-power/plugin.json names in `$schema`, so the test needs no
// network. .github/workflows/plugin-schema-drift.yml checks weekly that the
// live file still matches. Strict mode makes ajv throw on a keyword it does not
// know, so a schema update it cannot enforce fails here instead of passing.
const ajv = new Ajv2020({ strict: true });
const validateAgentPluginManifest = ajv.compile(
  JSON.parse(
    readFileSync(
      resolve(repoRoot, 'test/fixtures/agent-plugins-1.0.0-plugin.schema.json'),
      'utf-8',
    ),
  ),
);

describe('Claude Code plugin manifests', () => {
  it('marketplace.json lists the plugin pointing at ./plugin', () => {
    const entry = marketplace.plugins.find((p) => p.name === pluginManifest.name);
    expect(entry).toBeDefined();
    expect(entry?.source).toBe('./plugin');
  });

  it('plugin.json version stays in sync with package.json', () => {
    // `npm run version-packages` writes it in the release PR
    // (scripts/release-files.ts); this catches a hand edit in any other PR.
    expect(pluginManifest.version).toBe(packageJson.version);
  });

  it('plugin.json references an existing MCP config file', () => {
    expect(pluginManifest.mcpServers).toBe('./.mcp.json');
    expect(existsSync(resolve(repoRoot, 'plugin/.mcp.json'))).toBe(true);
  });

  it(".mcp.json launches the published package over stdio, pinned to the plugin's version", () => {
    // The Claude plugin marketplace rejects an npx launcher that isn't pinned to an exact
    // version: `@latest`, a range, and a `${VAR}` substitution all fail its check. `npm run
    // version-packages` writes the pin in the release PR (scripts/release-files.ts).
    const server = mcpConfig.mcpServers['newrelic-preflight'];
    expect(server).toBeDefined();
    expect(server.command).toBe('npx');
    expect(server.args).toEqual(['-y', `@newrelic/preflight@${packageJson.version}`, '--stdio']);
  });

  it('hooks.json wires both PreToolUse and PostToolUse to the bundled collector', () => {
    expect(hooksConfig.hooks.PreToolUse.length).toBeGreaterThan(0);
    expect(hooksConfig.hooks.PostToolUse.length).toBeGreaterThan(0);
  });

  it('hooks.json wires PostToolUseFailure, so a failed tool call reaches the collector', () => {
    expect(hooksConfig.hooks.PostToolUseFailure?.[0]?.hooks[0]?.command).toMatch(
      / post-tool-failure$/,
    );
  });

  it('hooks.json wires the same events, matchers, and subcommands as preflight install', () => {
    const shape = (entries: Record<string, HookGroup[]>) =>
      Object.fromEntries(
        Object.entries(entries)
          .map(([event, groups]) => [
            event,
            groups.map((group) => ({
              matcher: group.matcher,
              subcommands: group.hooks.map((hook) => hook.command.trim().split(/\s+/).pop()),
            })),
          ])
          .sort(([a], [b]) => String(a).localeCompare(String(b))),
      );

    expect(shape(hooksConfig.hooks)).toEqual(shape(generateHookEntries()));
  });

  it('every hooks.json command invokes the bundled collector', () => {
    const commands = Object.values(hooksConfig.hooks).flatMap((groups) =>
      groups.flatMap((group) => group.hooks.map((hook) => hook.command)),
    );
    for (const command of commands) {
      expect(command).toMatch(
        /^node "\$\{CLAUDE_PLUGIN_ROOT\}\/\.claude-plugin\/scripts\/collector-script\.js" [a-z-]+$/,
      );
    }
  });

  it('the bundled hook collector script exists and is committed', () => {
    expect(existsSync(resolve(repoRoot, 'plugin/.claude-plugin/scripts/collector-script.js'))).toBe(
      true,
    );
  });

  it('kiro-power/plugin.json version stays in sync with package.json', () => {
    // No registry or publish step reads it, so when it was bumped by hand it
    // went two releases stale (1.36.0, 1.37.0) before this test existed. Now
    // `npm run version-packages` writes it in the release PR
    // (scripts/release-files.ts), and release.yml's `check:release-files`
    // step is the release-time half of this check.
    expect(kiroPluginManifest.version).toBe(packageJson.version);
  });

  it('kiro-power/plugin.json validates against the Agent Plugins 1.0.0 schema', () => {
    // The schema is `additionalProperties: false` at the root, so any
    // host-specific key has to live under `extensions`.
    validateAgentPluginManifest(kiroPluginManifest);
    expect(validateAgentPluginManifest.errors ?? []).toEqual([]);
  });

  it('the schema validator refuses a schema keyword it cannot enforce', () => {
    expect(() => ajv.compile({ type: 'object', 'x-unknown': true })).toThrow(
      'strict mode: unknown keyword: "x-unknown"',
    );
  });

  it('the Agent Plugins schema validator rejects an unknown root key', () => {
    expect(validateAgentPluginManifest({ ...kiroPluginManifest, displayName: 'Preflight' })).toBe(
      false,
    );
    expect(validateAgentPluginManifest.errors).toEqual([
      expect.objectContaining({
        keyword: 'additionalProperties',
        params: { additionalProperty: 'displayName' },
      }),
    ]);
  });
});
