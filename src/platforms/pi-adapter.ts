import type {
  NormalizedToolCall,
  PlatformAdapter,
  PlatformConfig,
  PlatformSessionMetadata,
} from './types.js';

/**
 * Maps Pi's built-in tool names (confirmed from the README's CLI Reference —
 * github.com/earendil-works/pi/blob/main/packages/coding-agent/README.md —
 * "Available built-in tools: read, bash, edit, write, grep, find, ls") to the
 * normalized Claude Code tool vocabulary. `bash`/`read`/`write`/`edit`/`grep`
 * map directly. `find` maps to 'Glob': Pi 1.12.0 sends it a glob `pattern`
 * (test/fixtures/platforms/pi/write-grep-find-ls). `ls` has no confirmed canonical
 * Preflight tool-name equivalent — listing a directory's contents isn't
 * reading a file's contents — and is deliberately left unmapped -> falls
 * through to 'Unknown', same "leave genuinely uncovered names unmapped"
 * precedent as ZedAdapter's `create_directory`/`move_path`. Only
 * `read`/`write`/`edit`/`bash` are enabled by default; `grep`/`find`/`ls`
 * are real Pi built-ins but require explicit `--tools` enabling to produce
 * any events at all.
 */
const PI_TOOL_MAP: Record<string, string> = {
  bash: 'Bash',
  read: 'Read',
  write: 'Write',
  edit: 'Edit',
  grep: 'Grep',
  find: 'Glob',
};

interface PiToolCallEvent {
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

function isPiToolCallEvent(x: unknown): x is PiToolCallEvent {
  return typeof x === 'object' && x !== null;
}

export class PiAdapter implements PlatformAdapter {
  readonly platformName = 'pi';
  readonly visibilityLevel = 'full-hooks' as const;
  readonly supportTier = 'community' as const;
  // Confirmed via the README's Context Files section: "Pi loads AGENTS.md
  // (or CLAUDE.md) at startup" from global, parent-directory-walk, and cwd
  // locations. Same convention opencode, Codex, Droid, Cursor, and Gemini
  // CLI already read.
  readonly capabilities = {
    instructionFilePaths: ['AGENTS.md'] as const,
    // The documented extension spawns the collector with MCP_CLIENT=pi.
    sessionBreadcrumbWriters: ['pi'] as const,
  };

  async initialize(_config: PlatformConfig): Promise<void> {
    // Pi's tool-call capture is delivered via a user-installed extension
    // file (see getHookInstallInstructions()), not configured by this
    // process — same no-op shape as every other full-hooks adapter.
  }

  normalizeToolCall(raw: unknown): NormalizedToolCall {
    const event = isPiToolCallEvent(raw) ? raw : {};
    const platformToolName = event.tool ?? event.toolName ?? 'unknown';
    const toolName = PI_TOOL_MAP[platformToolName] ?? 'Unknown';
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
    return PI_TOOL_MAP[platformToolName] ?? 'Unknown';
  }

  getSessionMetadata(): PlatformSessionMetadata {
    return {
      platform: this.platformName,
    };
  }

  getHookInstallInstructions(): string {
    return [
      'Pi Setup:',
      '',
      'This setup registers no MCP server. Preflight instead runs in --local mode,',
      'which needs a persistently running process since nothing spawns one per Pi session.',
      '',
      '1. Run `preflight setup` once to configure NEW_RELIC_LICENSE_KEY and',
      '   NEW_RELIC_ACCOUNT_ID and (on macOS) install the background dashboard',
      '   daemon that keeps a --local process running persistently.',
      '2. On Linux/Windows (no daemon support yet): run `preflight --local &`',
      '   yourself in a persistent terminal/tmux session and keep it running.',
      '3. Ensure preflight-collector is on your PATH (npm link, or npm install -g @newrelic/preflight)',
      '4. Create ~/.pi/agent/extensions/preflight.ts (global) or',
      '   .pi/extensions/preflight.ts (project, loaded once Pi trusts the project) with:',
      '',
      '   import { spawn } from "node:child_process"',
      '',
      '   const TOOL_MAP = {',
      '     bash: "Bash", read: "Read", write: "Write", edit: "Edit",',
      '     grep: "Grep", find: "Glob",',
      '   }',
      '',
      '   // Pi already names MCP tools as Claude Code does (mcp__<server>__<tool>), so those pass through.',
      '   function toolName(name) {',
      '     return TOOL_MAP[name] ?? (typeof name === "string" && name.startsWith("mcp__") ? name : "Unknown")',
      '   }',
      '',
      '   function send(payload) {',
      '     return new Promise((resolve) => {',
      '       const child = spawn("preflight-collector", [], { env: { ...process.env, MCP_CLIENT: "pi" }, stdio: ["pipe", "ignore", "ignore"] })',
      '       child.on("error", () => resolve())',
      '       child.on("close", () => resolve())',
      '       child.stdin.on("error", () => {})',
      '       child.stdin.write(JSON.stringify(payload))',
      '       child.stdin.end()',
      '     })',
      '   }',
      '',
      "   // One collector at a time, so a fast call's post never lands before its pre.",
      '   // A collector that fails to start is dropped, so it never stops the ones after it.',
      '   let queue = Promise.resolve()',
      '   function report(payload) {',
      '     queue = queue.then(() => send(payload)).catch(() => {})',
      '   }',
      '',
      '   // Pi fails a tool call whose handler throws, so a ctx without a session sends none.',
      '   function sessionId(ctx) {',
      '     return ctx?.sessionManager?.getSessionId()',
      '   }',
      '',
      '   export default function (pi) {',
      '     pi.on("tool_call", (event, ctx) => {',
      '       report({',
      '         hook_event_name: "PreToolUse",',
      '         tool_name: toolName(event.toolName),',
      '         tool_input: event.input,',
      '         tool_use_id: event.toolCallId,',
      '         session_id: sessionId(ctx),',
      '       })',
      '     })',
      '     pi.on("tool_result", (event, ctx) => {',
      '       report({',
      '         hook_event_name: "PostToolUse",',
      '         tool_name: toolName(event.toolName),',
      '         tool_use_id: event.toolCallId,',
      '         session_id: sessionId(ctx),',
      '         tool_response: { success: !event.isError },',
      '       })',
      '     })',
      '   }',
      '',
      '5. Restart Pi (or run /reload in an active session).',
      '',
      'Known gaps: ls reports as Unknown. grep/find/ls are Pi',
      'built-ins but disabled by default, so they only produce events in',
      'sessions that enable them via --tools. An edit records its file but',
      'no sizes, and no output-side metadata (exit codes, edit diffs) is',
      'captured. See https://newrelic-experimental.github.io/preflight/adapters/ for details.',
    ].join('\n');
  }

  isSupported(): boolean {
    return process.env.PI_CODING_AGENT === 'true';
  }
}
