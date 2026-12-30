import {
  type NormalizedToolCall,
  type PlatformAdapter,
  type PlatformConfig,
  type PlatformSessionMetadata,
} from './types.js';
import { canonicalPlatformName } from './platform-names.js';

/**
 * Maps opencode's built-in tool names (opencode.ai/docs/tools/) to the
 * normalized Claude Code tool vocabulary. `bash`/`read`/`write`/`edit`/
 * `grep`/`glob`/`webfetch`/`websearch` map directly. `apply_patch` collapses
 * to 'Edit' — a single patch can touch multiple files with mixed
 * add/update/delete actions, so there's no clean 1:1 mapping, same
 * precedent as CodexAdapter's apply_patch -> 'Edit'. `skill` maps to 'Skill'
 * (same precedent as ContinueAdapter's read_skill -> 'Skill'). `todowrite`
 * maps to 'TaskCreate' (same precedent as AmazonQAdapter's todo_list ->
 * 'TaskCreate'). `question` maps to 'AskUserQuestion' — opencode's own docs
 * describe it as "Each question includes a header, the question text, and a
 * list of options," matching AskUserQuestion's shape. `task` starts a subagent
 * in a session of its own (recorded on 1.19.6, `test/fixtures/platforms/opencode/`)
 * and maps to 'Agent', the same as KiloCodeAdapter's `task`. `lsp` is experimental
 * (gated behind OPENCODE_EXPERIMENTAL_LSP_TOOL) with no confirmed Preflight
 * canonical equivalent and is left unmapped -> falls through to 'Unknown',
 * same treatment as Codex's update_plan.
 */
const OPENCODE_TOOL_MAP: Record<string, string> = {
  bash: 'Bash',
  read: 'Read',
  write: 'Write',
  edit: 'Edit',
  apply_patch: 'Edit',
  grep: 'Grep',
  glob: 'Glob',
  webfetch: 'WebFetch',
  websearch: 'WebSearch',
  skill: 'Skill',
  todowrite: 'TaskCreate',
  question: 'AskUserQuestion',
  task: 'Agent',
};

interface OpencodeToolCallEvent {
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

function isOpencodeToolCallEvent(x: unknown): x is OpencodeToolCallEvent {
  return typeof x === 'object' && x !== null;
}

export class OpencodeAdapter implements PlatformAdapter {
  readonly platformName = 'opencode';
  readonly visibilityLevel = 'full-hooks' as const;
  readonly supportTier = 'community' as const;
  // opencode.ai/docs/rules/: project-level AGENTS.md, with CLAUDE.md as a
  // documented fallback (opencode's own "Claude Code Compatibility" mode).
  readonly capabilities = {
    instructionFilePaths: ['AGENTS.md'] as const,
    // The documented plugin spawns the collector with MCP_CLIENT=opencode.
    sessionBreadcrumbWriters: ['opencode'] as const,
  };

  async initialize(_config: PlatformConfig): Promise<void> {
    // opencode's tool-call capture is delivered via a user-installed plugin
    // file (see getHookInstallInstructions()), not configured by this
    // process — same no-op shape as every other full-hooks adapter.
  }

  normalizeToolCall(raw: unknown): NormalizedToolCall {
    const event = isOpencodeToolCallEvent(raw) ? raw : {};
    const platformToolName = event.tool ?? event.toolName ?? 'unknown';
    const toolName = OPENCODE_TOOL_MAP[platformToolName] ?? 'Unknown';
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
    return OPENCODE_TOOL_MAP[platformToolName] ?? 'Unknown';
  }

  getSessionMetadata(): PlatformSessionMetadata {
    return {
      platform: this.platformName,
    };
  }

  getHookInstallInstructions(): string {
    return [
      'opencode Setup:',
      '',
      '1. Register the Preflight MCP server in opencode.json:',
      '   {',
      '     "mcp": {',
      '       "preflight": {',
      '         "type": "local",',
      '         "command": ["npx", "preflight", "--stdio"],',
      '         "environment": {',
      '           "MCP_CLIENT": "opencode",',
      '           "NEW_RELIC_LICENSE_KEY": "<your-key>",',
      '           "NEW_RELIC_ACCOUNT_ID": "<your-account-id>"',
      '         }',
      '       }',
      '     }',
      '   }',
      '2. Ensure preflight-collector is on your PATH (npm link, or npm install -g @newrelic/preflight)',
      '3. Built-in tool calls (bash, read, write, edit, etc.) require a plugin file, since',
      '   opencode has no external hooks.json — it only supports in-process JS/TS plugins.',
      '   Create .opencode/plugins/preflight.js (project) or',
      '   ~/.config/opencode/plugins/preflight.js (global) with:',
      '',
      '   import { spawn } from "node:child_process"',
      '',
      '   const TOOL_MAP = {',
      '     bash: "Bash", read: "Read", write: "Write", edit: "Edit",',
      '     apply_patch: "Edit", grep: "Grep", glob: "Glob",',
      '     webfetch: "WebFetch", websearch: "WebSearch", skill: "Skill",',
      '     todowrite: "TaskCreate", question: "AskUserQuestion", task: "Agent",',
      '   }',
      '',
      '   function send(payload) {',
      '     return new Promise((resolve) => {',
      '       const child = spawn("preflight-collector", [], { env: { ...process.env, MCP_CLIENT: "opencode" }, stdio: ["pipe", "ignore", "ignore"] })',
      '       child.on("error", resolve)',
      '       child.on("close", resolve)',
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
      '   function toClaudeShape(tool, args) {',
      '     if (tool === "bash") return { command: args.command }',
      '     if (tool === "read") return { file_path: args.filePath, offset: args.offset, limit: args.limit }',
      '     if (tool === "edit") return { file_path: args.filePath, old_string: args.oldString, new_string: args.newString }',
      '     if (tool === "write") return { file_path: args.filePath, content: args.content }',
      '     return args',
      '   }',
      '',
      "   // The collector reads a call's input from its pre, so a post names only an edit's or write's file.",
      '   function toPostShape(tool, args) {',
      '     if (tool === "edit" || tool === "write") return { file_path: args.filePath }',
      '     return toClaudeShape(tool, args)',
      '   }',
      '',
      "   // Only what the collector reads, so a large read or shell output is not piped to it. An MCP tool's output is the MCP result itself.",
      '   function toClaudeResponse(output) {',
      '     if (output.metadata === undefined) return output',
      '     return { exitCode: output.metadata.exit, matchCount: output.metadata.matches }',
      '   }',
      '',
      '   // opencode names an MCP tool <server>_<tool>, with each character of the server name',
      '   // outside [a-zA-Z0-9_-] replaced by "_". Preflight names it mcp__<server>__<tool>.',
      '   // A name is resolved once, so the tool is asked for its servers only for a name it has not resolved before.',
      '   const names = new Map()',
      '   async function toolName(client, tool) {',
      '     if (TOOL_MAP[tool] !== undefined) return TOOL_MAP[tool]',
      '     if (!names.has(tool)) {',
      '       let servers',
      '       try {',
      '         const { data } = await client.mcp.status()',
      '         servers = Object.keys(data).map((s) => s.replace(/[^a-zA-Z0-9_-]/g, "_"))',
      '       } catch {',
      '         return "Unknown" // a failed or empty answer is not cached, so the next call asks again',
      '       }',
      '       const server = servers.filter((s) => tool.startsWith(s + "_")).sort((a, b) => b.length - a.length)[0]',
      '       names.set(tool, server === undefined ? "Unknown" : "mcp__" + server + "__" + tool.slice(server.length + 1))',
      '     }',
      '     return names.get(tool)',
      '   }',
      '',
      '   // The calls that have started and not yet finished, by call id, with the name each was sent under.',
      '   const running = new Map()',
      '',
      '   export const PreflightPlugin = async ({ client }) => ({',
      '     "tool.execute.before": async (input, output) => {',
      '       const name = await toolName(client, input.tool)',
      '       running.set(input.callID, name)',
      '       report({',
      '         hook_event_name: "PreToolUse",',
      '         tool_name: name,',
      '         tool_input: toClaudeShape(input.tool, output.args),',
      '         tool_use_id: input.callID,',
      '         session_id: input.sessionID,',
      '       })',
      '     },',
      '     "tool.execute.after": async (input, output) => {',
      '       const name = running.get(input.callID) ?? (await toolName(client, input.tool))',
      '       running.delete(input.callID)',
      '       report({',
      '         hook_event_name: "PostToolUse",',
      '         tool_name: name,',
      '         tool_input: toPostShape(input.tool, input.args),',
      '         tool_response: toClaudeResponse(output),',
      '         tool_use_id: input.callID,',
      '         session_id: input.sessionID,',
      '       })',
      '     },',
      '     // A call that throws fires no tool.execute.after. opencode marks its part as errored instead.',
      '     event: async ({ event }) => {',
      '       if (event.type !== "message.part.updated") return',
      '       const part = event.properties.part',
      '       if (part.type !== "tool" || part.state.status !== "error") return',
      '       const name = running.get(part.callID)',
      '       if (name === undefined) return',
      '       running.delete(part.callID)',
      '       report({',
      '         hook_event_name: "PostToolUseFailure",',
      '         tool_name: name,',
      '         tool_input: toPostShape(part.tool, part.state.input),',
      '         tool_use_id: part.callID,',
      '         session_id: part.sessionID,',
      '         error: part.state.error,',
      '         duration_ms: part.state.time.end - part.state.time.start,',
      '       })',
      '     },',
      '   })',
      '',
      '4. Restart opencode.',
      '',
      "Known gaps: a glob's file count and an edit's added and removed lines are not",
      "captured, and a task subagent's calls are recorded under the subagent's own",
      'session, with nothing linking it to the parent — see',
      'https://newrelic-experimental.github.io/preflight/adapters/ for details.',
    ].join('\n');
  }

  isSupported(): boolean {
    return (
      canonicalPlatformName(process.env.MCP_CLIENT) === 'opencode' ||
      canonicalPlatformName(process.env.NEW_RELIC_AI_PLATFORM) === 'opencode'
    );
  }
}
