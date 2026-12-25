import {
  UNATTRIBUTED_BREADCRUMB_WRITER,
  type PlatformAdapter,
  type PlatformConfig,
  type PlatformSessionMetadata,
  type NormalizedToolCall,
} from './types.js';
import { canonicalPlatformName } from './platform-names.js';

/**
 * Maps Amazon Kiro tool names to the normalized Claude Code tool vocabulary.
 * Kiro's hook events (https://kiro.dev/docs/cli/hooks) send `tool_name` as
 * either a tool's canonical name (`fs_read`) or a documented alias (`read`) —
 * both forms are covered. Entries without a confirmed source in Kiro's docs
 * (e.g. `fsRead`, `fsCreate`) are kept as best-effort coverage for IDE-surface
 * tool names not yet documented publicly; don't remove them without positive
 * evidence they're wrong.
 *
 * The `OBSERVED` entries below are the opposite case: names captured from an
 * earlier Kiro install (six sessions, macOS, Sep 2026), recorded in
 * `toolBreakdown` of the persisted session records; `read_file` and `str_replace`
 * also appear in the recordings under `test/fixtures/platforms/kiro-ide`. They
 * matter because the pre-existing camelCase guesses (`readFile`, `listDirectory`, `strReplace`,
 * `grepSearch`, `readMultipleFiles`) never matched what Kiro actually sends,
 * which is snake_case — so every file/edit/shell metric derived from a
 * normalized name silently reported zero on Kiro. Treat these as the
 * authoritative spellings; the camelCase forms are retained only because they
 * cost nothing and may cover other Kiro surfaces.
 *
 * Deliberately NOT mapped, though observed: `kiro_powers`,
 * `update_session_information` and `createHook` are Kiro's own
 * meta/session-management tools, not file or shell operations. Mapping them to
 * a file verb would inflate file metrics with activity that never touched a
 * file. They fall through to 'Unknown' with the original name preserved in
 * telemetry, which is the intended behavior for unrecognized tools.
 *
 * `disclose_context` (Kiro CLI 3.10.2, captured live) is unmapped for the same
 * reason: it loads auto-included steering files as well as skills. The event
 * processor records it as `Skill` only once the response confirms a skill.
 * The same holds for a Power's `kiro_powers` skill read (Kiro CLI 3.14.0 and
 * Kiro IDE 1.7.76, captured live, `power-skill-and-steering-load`).
 */
const KIRO_TOOL_MAP: Record<string, string> = {
  fsRead: 'Read',
  fs_read: 'Read',
  read: 'Read',
  readFile: 'Read',
  readMultipleFiles: 'Read',
  read_file: 'Read', // OBSERVED
  read_files: 'Read', // OBSERVED
  fsWrite: 'Write',
  fs_write: 'Write',
  write: 'Write',
  writeFile: 'Write',
  fsCreate: 'Write',
  fsAppend: 'Edit',
  fsReplace: 'Edit',
  fs_edit: 'Edit',
  editFile: 'Edit',
  strReplace: 'Edit',
  str_replace: 'Edit', // OBSERVED
  deletePath: 'Delete',
  fs_delete: 'Delete',
  deleteFile: 'Delete',
  listDirectory: 'Glob',
  fs_list: 'Glob',
  fileSearch: 'Glob',
  fs_find: 'Glob',
  findFiles: 'Glob',
  list_directory: 'Glob', // OBSERVED
  grepSearch: 'Grep',
  grep: 'Grep',
  search_code: 'Grep',
  grep_search: 'Grep', // OBSERVED
  executeBash: 'Bash',
  execute_bash: 'Bash',
  shell: 'Bash',
  executePwsh: 'Bash',
  run_command: 'Bash',
  use_aws: 'Bash',
  aws: 'Bash',
  web_fetch: 'WebFetch', // OBSERVED
  invoke_sub_agent: 'Agent', // OBSERVED on Kiro CLI 3.10.2, agent engine v3
  subagent: 'Agent', // OBSERVED on Kiro CLI 3.10.2, agent engine v2
};

interface KiroToolCallEvent {
  tool?: string;
  toolName?: string;
  timestamp?: number;
  durationMs?: number;
  success?: boolean;
  error?: string;
  filePath?: string;
  path?: string;
  command?: string;
  inputSizeBytes?: number;
  outputSizeBytes?: number;
  sessionId?: string;
}

function isKiroToolCallEvent(x: unknown): x is KiroToolCallEvent {
  return typeof x === 'object' && x !== null;
}

export class KiroAdapter implements PlatformAdapter {
  readonly platformName = 'kiro';
  readonly visibilityLevel = 'full-hooks' as const;
  readonly supportTier = 'supported' as const;
  readonly capabilities = {
    instructionFilePaths: [] as const,
    // Hook commands documented before 2026-09-10 lack the MCP_CLIENT=kiro stamp.
    sessionBreadcrumbWriters: ['kiro', UNATTRIBUTED_BREADCRUMB_WRITER] as const,
  };

  async initialize(_config: PlatformConfig): Promise<void> {
    // Amazon Kiro connects via the MCP stdio protocol.
  }

  normalizeToolCall(raw: unknown): NormalizedToolCall {
    const event = isKiroToolCallEvent(raw) ? raw : {};
    const platformToolName = event.tool ?? event.toolName ?? 'unknown';
    const toolName = KIRO_TOOL_MAP[platformToolName] ?? 'Unknown';
    const filePath = event.filePath ?? event.path;

    return {
      toolName,
      platformToolName,
      platform: this.platformName,
      timestamp: event.timestamp ?? Date.now(),
      durationMs: event.durationMs ?? null,
      success: event.success ?? true,
      ...(event.error !== undefined && { error: event.error }),
      ...(event.inputSizeBytes !== undefined && { inputSizeBytes: event.inputSizeBytes }),
      ...(event.outputSizeBytes !== undefined && { outputSizeBytes: event.outputSizeBytes }),
      ...(filePath !== undefined && { filePath }),
      ...(event.command !== undefined && { command: event.command }),
      ...(event.sessionId !== undefined && { sessionId: event.sessionId }),
    };
  }

  mapToolName(platformToolName: string): string {
    return KIRO_TOOL_MAP[platformToolName] ?? 'Unknown';
  }

  getSessionMetadata(): PlatformSessionMetadata {
    return {
      platform: this.platformName,
      ...(process.env.KIRO_VERSION && { ideVersion: process.env.KIRO_VERSION }),
    };
  }

  getHookInstallInstructions(): string {
    return [
      'Amazon Kiro Setup:',
      '1. Open your Kiro MCP configuration file',
      '   (user-level ~/.kiro/settings/mcp.json or workspace-level .kiro/settings/mcp.json)',
      '2. Add to "mcpServers":',
      '   {',
      '     "preflight": {',
      '       "command": "npx",',
      '       "args": ["preflight", "--stdio"],',
      '       "env": {',
      '         "NEW_RELIC_LICENSE_KEY": "<your-key>",',
      '         "NEW_RELIC_ACCOUNT_ID": "<your-account-id>",',
      '         "NEW_RELIC_AI_PLATFORM": "kiro"',
      '       }',
      '     }',
      '   }',
      '   NEW_RELIC_AI_PLATFORM is required, not optional: Kiro sets no',
      '   ambient env var this server can detect itself by, so without it',
      '   platform detection falls through to generic-mcp and every',
      '   normalized-name metric (unique_files_read, bash_commands_run, etc.)',
      '   silently reports zero.',
      '3. Restart Kiro (or reconnect MCP servers from the Kiro MCP panel).',
      '',
      "For automatic tool-call capture, also wire Kiro's native hooks system",
      '(https://kiro.dev/docs/hooks/): run `npm install -g @newrelic/preflight`',
      'for the `preflight-collector` bin (check it resolves via `command -v',
      'preflight-collector` before wiring it up — PreToolUse hooks can block',
      'the call they guard if the command is missing), then add',
      '.kiro/hooks/preflight-observability.json (no "matcher" needed —',
      'omitting it defaults to always-match; the same command distinguishes',
      'pre/post from the hook payload itself, not from an argument):',
      '  {',
      '    "version": "v1",',
      '    "hooks": [',
      '      { "name": "preflight-pre-tool", "trigger": "PreToolUse",',
      '        "action": { "type": "command", "command": "MCP_CLIENT=kiro preflight-collector" } },',
      '      { "name": "preflight-post-tool", "trigger": "PostToolUse",',
      '        "action": { "type": "command", "command": "MCP_CLIENT=kiro preflight-collector" } }',
      '    ]',
      '  }',
      '  MCP_CLIENT=kiro is required on the hook command itself — this',
      '  subprocess is spawned separately from the MCP server above and never',
      '  inherits its env, so it needs its own explicit platform stamp.',
    ].join('\n');
  }

  isSupported(): boolean {
    return (
      process.env.KIRO_SESSION_ID !== undefined ||
      process.env.KIRO_IDE !== undefined ||
      canonicalPlatformName(process.env.MCP_CLIENT) === 'kiro' ||
      canonicalPlatformName(process.env.NEW_RELIC_AI_PLATFORM) === 'kiro'
    );
  }
}
