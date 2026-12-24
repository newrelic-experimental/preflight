import type {
  NormalizedToolCall,
  PlatformAdapter,
  PlatformConfig,
  PlatformSessionMetadata,
} from './types.js';
import { canonicalPlatformName, ENGINE_ENV_KEYS } from './platform-names.js';

/**
 * Maps Qwen Code's runtime tool ids to the normalized Claude Code vocabulary.
 * Source: Qwen Code's settings reference, "Tool name aliases"
 * (https://qwenlm.github.io/qwen-code-docs/en/users/configuration/settings/,
 * checked against the copy bundled with 0.31.1), which pairs each Claude Code
 * name with the Qwen tool id: Bash -> run_shell_command, Read -> read_file,
 * Edit -> edit, Write -> write_file, Grep -> grep_search, Glob -> glob,
 * WebFetch -> web_fetch, Agent -> task. RECORDED (0.31.1,
 * test/fixtures/platforms/qwen-code): read_file, write_file, edit,
 * run_shell_command, glob, grep_search, and `agent` for the subagent tool,
 * which the settings page names `task`. Both are kept. Every other entry is
 * DOCUMENTED, never observed.
 *
 * Left unmapped on purpose, so the Qwen name is recorded: list_directory
 * (Claude Code has no directory-listing tool), notebook_edit, skill, lsp,
 * todo_write, ask_user_question, and the `tool_search` / `tool_call` bridge
 * that loads a deferred tool. MCP tools arrive as `mcp__<server>__<tool>`.
 */
const QWEN_CODE_TOOL_MAP: Record<string, string> = {
  read_file: 'Read', // RECORDED
  write_file: 'Write', // RECORDED
  edit: 'Edit', // RECORDED
  run_shell_command: 'Bash', // RECORDED
  glob: 'Glob', // RECORDED
  grep_search: 'Grep', // RECORDED
  agent: 'Agent', // RECORDED
  task: 'Agent',
  web_fetch: 'WebFetch',
};

/**
 * Set for every hook command Qwen Code 0.31.1 runs (recorded in
 * test/fixtures/platforms/qwen-code) and for the MCP servers it starts
 * (checked by hand). Claude Code's and Gemini CLI's project-dir names are set
 * for hooks too, so they cannot tell Qwen apart.
 */
export const QWEN_CODE_ENV_SIGNAL = 'QWEN_CODE_CLI';

interface QwenCodeToolCallEvent {
  tool?: string;
  timestamp?: number;
  durationMs?: number;
  success?: boolean;
  error?: string;
  filePath?: string;
  command?: string;
  inputSizeBytes?: number;
  outputSizeBytes?: number;
  sessionId?: string;
}

function isQwenCodeToolCallEvent(x: unknown): x is QwenCodeToolCallEvent {
  return typeof x === 'object' && x !== null;
}

export class QwenCodeAdapter implements PlatformAdapter {
  readonly platformName = 'qwen-code';
  readonly visibilityLevel = 'full-hooks' as const;
  readonly supportTier = 'community' as const;
  // `Stop` carries only `input_tokens`, the last request's context size, and
  // no output tokens, so there is no `tokenReportHook`: cost is estimated from
  // payload sizes (see ESTIMATED_PLATFORMS in the aggregator).
  readonly capabilities = {
    // https://qwenlm.github.io/qwen-code-docs/en/users/features/memory/:
    // QWEN.md in the project root, and an existing AGENTS.md is read too.
    instructionFilePaths: ['QWEN.md', 'AGENTS.md'] as const,
    // Qwen hooks send session_id; the setup stamps MCP_CLIENT=qwen-code, which names the writer.
    sessionBreadcrumbWriters: ['qwen-code'] as const,
  };

  async initialize(_config: PlatformConfig): Promise<void> {
    // Built-in tool calls arrive through Qwen Code's command hooks (the `hooks`
    // key of settings.json), handled by src/hooks/collector-script.ts. See
    // https://qwenlm.github.io/qwen-code-docs/en/users/features/hooks/.
  }

  normalizeToolCall(raw: unknown): NormalizedToolCall {
    const event = isQwenCodeToolCallEvent(raw) ? raw : {};
    const platformToolName = event.tool ?? 'unknown';
    const toolName = QWEN_CODE_TOOL_MAP[platformToolName] ?? 'Unknown';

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
      ...(event.filePath !== undefined && { filePath: event.filePath }),
      ...(event.command !== undefined && { command: event.command }),
      ...(event.sessionId !== undefined && { sessionId: event.sessionId }),
    };
  }

  mapToolName(platformToolName: string): string {
    return QWEN_CODE_TOOL_MAP[platformToolName] ?? 'Unknown';
  }

  getSessionMetadata(): PlatformSessionMetadata {
    return { platform: this.platformName };
  }

  getHookInstallInstructions(): string {
    return [
      'Qwen Code Setup:',
      '1. Register the MCP server (writes ~/.qwen/settings.json):',
      '   qwen mcp add preflight -e MCP_CLIENT=qwen-code -e NR_AI_MODE=cloud \\',
      '     -e NEW_RELIC_LICENSE_KEY=<your-key> -e NEW_RELIC_ACCOUNT_ID=<your-account-id> \\',
      '     npx preflight --stdio',
      '2. Built-in tool calls (read_file, edit, run_shell_command) require hooks. Add a "hooks" key to',
      '   ~/.qwen/settings.json registering SessionStart, UserPromptSubmit, PreToolUse, PostToolUse,',
      '   PostToolUseFailure and Stop, each as:',
      '   [{ "matcher": "", "hooks": [{ "type": "command", "command": "preflight-collector",',
      '      "env": { "MCP_CLIENT": "qwen-code" } }] }]',
      '   The MCP_CLIENT=qwen-code env is required: it is how events are tagged qwen-code.',
      '   Hooks in a project .qwen/settings.json run only once the folder is trusted or the hooks approved.',
      '3. Ensure preflight-collector is on PATH (npm install -g @newrelic/preflight)',
      '4. See https://qwenlm.github.io/qwen-code-docs/en/users/features/hooks/ for the full hooks schema',
    ].join('\n');
  }

  isSupported(): boolean {
    return (
      ENGINE_ENV_KEYS.some((key) => canonicalPlatformName(process.env[key]) === 'qwen-code') ||
      process.env[QWEN_CODE_ENV_SIGNAL] !== undefined
    );
  }
}
