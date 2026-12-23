import type {
  NormalizedToolCall,
  PlatformAdapter,
  PlatformConfig,
  PlatformSessionMetadata,
} from './types.js';
import { canonicalPlatformName } from './platform-names.js';

/**
 * Maps Devin's built-in tool names to the normalized Claude Code vocabulary.
 * Source: https://docs.devin.ai/cli/extensibility/hooks/lifecycle-hooks, which
 * lists the `tool_name` values a hook matcher sees: read, write, edit,
 * apply_patch, notebook_read, notebook_edit, grep, glob, exec, get_output,
 * write_to_process, kill_shell, webfetch, ask_user_question, todo_write,
 * exit_plan_mode, skill, run_subagent, read_subagent, and `mcp__<server>__<tool>`
 * for MCP tools. RECORDED (Devin CLI 3000.18.2 and Devin Desktop 3.18.2,
 * test/fixtures/platforms/devin-*): `read`, `edit` and `exec` on both, and on the
 * CLI `run_subagent`, `mcp_list_tools` and an `mcp__<server>__<tool>` call. Every
 * other entry below is DOCUMENTED, never observed.
 *
 * apply_patch collapses to 'Edit' because a patch can touch several files, the
 * same precedent as codex-adapter.ts. The tools with no canonical Preflight
 * equivalent (notebook_*, get_output, write_to_process, kill_shell,
 * ask_user_question, todo_write, exit_plan_mode, skill, read_subagent) stay
 * unmapped on purpose and fall through to 'Unknown' with the original name kept.
 */
const DEVIN_TOOL_MAP: Record<string, string> = {
  read: 'Read', // RECORDED
  edit: 'Edit', // RECORDED
  exec: 'Bash', // RECORDED
  write: 'Write',
  apply_patch: 'Edit',
  grep: 'Grep',
  glob: 'Glob',
  webfetch: 'WebFetch',
  run_subagent: 'Agent', // RECORDED on the CLI
};

interface DevinToolCallEvent {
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

function isDevinToolCallEvent(x: unknown): x is DevinToolCallEvent {
  return typeof x === 'object' && x !== null;
}

export class DevinAdapter implements PlatformAdapter {
  readonly platformName = 'devin';
  readonly visibilityLevel = 'full-hooks' as const;
  readonly supportTier = 'community' as const;
  // Devin's hook payloads carry no token counts and never send the legacy
  // `post_mcp_tool_use` event, so there is no `tokenReportHook`: cost is
  // estimated from payload sizes (see ESTIMATED_PLATFORMS in the aggregator).
  readonly capabilities = {
    // https://docs.devin.ai/desktop/devin-local/customizations: legacy
    // `.windsurfrules` project rules are still imported by default.
    instructionFilePaths: ['.windsurfrules'] as const,
    // Devin hooks send session_id; the setup stamps MCP_CLIENT=devin, which names the writer.
    sessionBreadcrumbWriters: ['devin'] as const,
  };

  async initialize(_config: PlatformConfig): Promise<void> {
    // Built-in tool calls arrive through Devin's hooks (`.devin/hooks.v1.json`),
    // handled by src/hooks/collector-script.ts, not through a file watcher or
    // extension API. See https://docs.devin.ai/cli/extensibility/hooks/overview.
  }

  normalizeToolCall(raw: unknown): NormalizedToolCall {
    const event = isDevinToolCallEvent(raw) ? raw : {};
    const platformToolName = event.tool ?? 'unknown';
    const toolName = DEVIN_TOOL_MAP[platformToolName] ?? 'Unknown';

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
    return DEVIN_TOOL_MAP[platformToolName] ?? 'Unknown';
  }

  getSessionMetadata(): PlatformSessionMetadata {
    return { platform: this.platformName };
  }

  getHookInstallInstructions(): string {
    return [
      'Devin Setup (Devin CLI and Devin Desktop):',
      '1. Register the MCP server in Devin with command: npx preflight --stdio',
      '2. Set the environment variables: NEW_RELIC_LICENSE_KEY, NEW_RELIC_ACCOUNT_ID, MCP_CLIENT=devin',
      '3. Built-in tool calls (read, edit, exec) require hooks. Create .devin/hooks.v1.json in your',
      '   project (or add a "hooks" key to ~/.config/devin/config.json), registering SessionStart,',
      '   UserPromptSubmit, PreToolUse, PostToolUse and Stop, each running:',
      '   MCP_CLIENT=devin preflight-collector',
      '   The MCP_CLIENT=devin prefix is required: it is how events are tagged devin.',
      '4. See https://docs.devin.ai/cli/extensibility/hooks/overview for the full hooks schema',
    ].join('\n');
  }

  isSupported(): boolean {
    return canonicalPlatformName(process.env.MCP_CLIENT) === 'devin';
  }
}
