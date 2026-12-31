import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { execFileSync, spawn } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, resolve } from 'node:path';
import {
  _procFs,
  _stdinFs,
  getBufferPath,
  getLinuxAncestorPids,
  getMaxContentLength,
  getRecordContent,
  hashInput,
  processHook,
  readStdinSync,
  redact,
  sizeOf,
  truncate,
  writeCwdBreadcrumb,
  writePpidBreadcrumb,
} from './collector-script.js';
import { redactSensitive } from '../config.js';
import { CLAUDE_CODE_ENV_SIGNALS } from '../platforms/claude-code-adapter.js';
import { createDefaultRegistry } from '../platforms/platform-registry.js';
import { PLATFORM_NAMES } from '../platforms/platform-names.js';
import { sessionBreadcrumbWriters } from '../platforms/types.js';
import { parseToolSpecificFields } from './tool-parsers.js';
import { DRAIN_SEAL } from '../storage/hook-buffer.js';
import { sessionBreadcrumbs } from './session-resolver.js';
import { HookEventProcessor } from './event-processor.js';
import { hookStdin, loadPlatformFixture } from '../../test/fixtures/platforms/platform-fixture.js';
import { GitEfficiencyTracker } from '../metrics/git-efficiency-tracker.js';
import { LocalStore } from '../storage/local-store.js';
import type { ToolCallRecord } from '../storage/types.js';

let stderrSpy: ReturnType<typeof jest.spyOn>;
let stdoutSpy: ReturnType<typeof jest.spyOn>;
let tmpDir: string;
let bufferPath: string;
const originalEnv = { ...process.env };

beforeEach(() => {
  stderrSpy = jest.spyOn(console, 'error').mockImplementation(() => undefined);
  stdoutSpy = jest.spyOn(process.stdout, 'write').mockImplementation(() => true);
  tmpDir = resolve(tmpdir(), `nr-hook-test-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  mkdirSync(tmpDir, { recursive: true });
  bufferPath = resolve(tmpDir, 'buffer.jsonl');
  process.env.NEW_RELIC_AI_MCP_STORAGE_PATH = tmpDir;
  process.env.NEW_RELIC_AI_MCP_BUFFER_PATH = bufferPath;
  delete process.env.NEW_RELIC_AI_MCP_RECORD_CONTENT;
  delete process.env.NEW_RELIC_AI_MCP_MAX_CONTENT_LENGTH;
});

afterEach(() => {
  stderrSpy.mockRestore();
  stdoutSpy.mockRestore();
  if (existsSync(tmpDir)) {
    rmSync(tmpDir, { recursive: true, force: true });
  }
  process.env = { ...originalEnv };
});

function makePreToolUse(overrides?: Record<string, unknown>): string {
  return JSON.stringify({
    hook_event_name: 'PreToolUse',
    tool_name: 'Read',
    tool_input: { file_path: '/tmp/test.ts', limit: 100 },
    tool_use_id: 'toolu_abc123',
    session_id: 'sess-001',
    cwd: '/projects/test',
    permission_mode: 'default',
    ...overrides,
  });
}

function makePostToolUse(overrides?: Record<string, unknown>): string {
  return JSON.stringify({
    hook_event_name: 'PostToolUse',
    tool_name: 'Write',
    tool_input: { file_path: '/tmp/out.ts', content: 'hello world' },
    tool_response: { filePath: '/tmp/out.ts', success: true },
    tool_use_id: 'toolu_def456',
    session_id: 'sess-001',
    cwd: '/projects/test',
    permission_mode: 'default',
    ...overrides,
  });
}

function makePostToolUseFailure(overrides?: Record<string, unknown>): string {
  return JSON.stringify({
    hook_event_name: 'PostToolUseFailure',
    tool_name: 'Bash',
    tool_input: { command: 'npm test', description: 'Run tests' },
    tool_use_id: 'toolu_ghi789',
    session_id: 'sess-001',
    error: 'Command exited with non-zero status code 1',
    is_interrupt: false,
    cwd: '/projects/test',
    permission_mode: 'default',
    ...overrides,
  });
}

function makeStopFailure(overrides?: Record<string, unknown>): string {
  return JSON.stringify({
    session_id: 'abc123',
    transcript_path: '/Users/test/.claude/projects/test/abc123.jsonl',
    cwd: '/Users/test/project',
    hook_event_name: 'StopFailure',
    error: 'rate_limit',
    error_details: '429 Too Many Requests',
    last_assistant_message: 'API Error: Rate limit reached',
    ...overrides,
  });
}

function makeSessionStartResume(overrides?: Record<string, unknown>): string {
  return JSON.stringify({
    session_id: 'abc123',
    transcript_path: '/Users/test/.claude/projects/test/abc123.jsonl',
    cwd: '/Users/test/project',
    hook_event_name: 'SessionStart',
    source: 'resume',
    seconds_since_last_response: 5400,
    context_tokens: 182340,
    prompt_cache_likely_expired: true,
    estimated_cache_write_usd: 1.1396,
    ...overrides,
  });
}

function makeInstructionsLoaded(overrides?: Record<string, unknown>): string {
  return JSON.stringify({
    session_id: 'abc123',
    transcript_path: '/Users/test/.claude/projects/test/abc123.jsonl',
    cwd: '/Users/test/project',
    hook_event_name: 'InstructionsLoaded',
    file_path: '/Users/test/project/CLAUDE.md',
    memory_type: 'Project',
    load_reason: 'session_start',
    ...overrides,
  });
}

function makePostModelSwitch(overrides?: Record<string, unknown>): string {
  return JSON.stringify({
    session_id: 'abc123',
    transcript_path: '/Users/test/.claude/projects/test/abc123.jsonl',
    cwd: '/Users/test/project',
    hook_event_name: 'PostModelSwitch',
    from_model: 'claude-sonnet-5',
    to_model: 'claude-opus-5',
    requested_model: 'opus',
    source: 'command',
    ...overrides,
  });
}

function makeUserPromptSubmit(overrides?: Record<string, unknown>): string {
  return JSON.stringify({
    session_id: 'sess-001',
    transcript_path: '/Users/test/.claude/projects/test/sess-001.jsonl',
    cwd: '/projects/test',
    hook_event_name: 'UserPromptSubmit',
    prompt: 'fix the bug in foo.ts',
    ...overrides,
  });
}

function makeStop(overrides?: Record<string, unknown>): string {
  return JSON.stringify({
    session_id: 'sess-001',
    transcript_path: '/Users/test/.claude/projects/test/sess-001.jsonl',
    cwd: '/projects/test',
    hook_event_name: 'Stop',
    last_assistant_message: 'Done, all tests pass.',
    ...overrides,
  });
}

function makeGeminiBeforeTool(overrides?: Record<string, unknown>): string {
  return JSON.stringify({
    hook_event_name: 'BeforeTool',
    session_id: 'gemini-sess-001',
    transcript_path: '/tmp/gemini-transcript.json',
    cwd: '/projects/test',
    timestamp: '2026-07-22T00:00:00.000Z',
    tool_name: 'read_file',
    tool_input: { file_path: '/tmp/test.ts', limit: 100 },
    ...overrides,
  });
}

function makeGeminiAfterTool(overrides?: Record<string, unknown>): string {
  return JSON.stringify({
    hook_event_name: 'AfterTool',
    session_id: 'gemini-sess-001',
    transcript_path: '/tmp/gemini-transcript.json',
    cwd: '/projects/test',
    timestamp: '2026-07-22T00:00:00.000Z',
    tool_name: 'write_file',
    tool_input: { file_path: '/tmp/out.ts', content: 'hello' },
    tool_response: { llmContent: 'Wrote file.', returnDisplay: 'Wrote file.' },
    ...overrides,
  });
}

function makeAntigravityPreToolUse(overrides?: Record<string, unknown>): string {
  return JSON.stringify({
    toolCall: { name: 'run_command', args: { CommandLine: 'npm test', Cwd: '/workspace/project' } },
    stepIdx: 19,
    conversationId: 'agy-conv-001',
    workspacePaths: ['/workspace/project'],
    transcriptPath: '/tmp/agy-transcript.jsonl',
    artifactDirectoryPath: '/tmp/agy-artifacts',
    ...overrides,
  });
}

// Per https://antigravity.google/docs/hooks#posttooluse, PostToolUse carries
// the same `toolCall` object as PreToolUse — only the optional `error` differs.
function makeAntigravityPostToolUse(overrides?: Record<string, unknown>): string {
  return JSON.stringify({
    toolCall: { name: 'run_command', args: { CommandLine: 'npm test', Cwd: '/workspace/project' } },
    stepIdx: 19,
    error: '',
    conversationId: 'agy-conv-001',
    workspacePaths: ['/workspace/project'],
    transcriptPath: '/tmp/agy-transcript.jsonl',
    artifactDirectoryPath: '/tmp/agy-artifacts',
    ...overrides,
  });
}

function readBufferEvents(): Record<string, unknown>[] {
  if (!existsSync(bufferPath)) return [];
  const raw = readFileSync(bufferPath, 'utf-8').trim();
  if (!raw) return [];
  return raw
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

/**
 * Helper to read buffer events from a session-specific buffer file.
 * When sessionId is provided, reads from buffer-{sessionId}.jsonl instead of the default.
 * Used for testing platforms like Cursor that route by conversation_id.
 */
function readBufferLines(sessionId?: string): Record<string, unknown>[] {
  let path = bufferPath;
  if (sessionId) {
    path = resolve(dirname(bufferPath), `buffer-${sessionId}.jsonl`);
  }
  if (!existsSync(path)) return [];
  const raw = readFileSync(path, 'utf-8').trim();
  if (!raw) return [];
  return raw
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

describe('collector-script', () => {
  describe('processHook() — PreToolUse', () => {
    it('lands its session breadcrumbs in the test temp dir, not the default storage dir', () => {
      processHook(makePreToolUse());
      const writers = readdirSync(resolve(tmpDir, 'breadcrumbs'));
      expect(writers).toHaveLength(1);
      expect(
        existsSync(
          resolve(tmpDir, 'breadcrumbs', writers[0]!, 'session-by-cwd', '-projects-test.txt'),
        ),
      ).toBe(true);
      expect(existsSync(resolve(homedir(), '.newrelic-preflight'))).toBe(false);
    });

    it('writes a valid pre event to the buffer', () => {
      processHook(makePreToolUse());

      const events = readBufferEvents();
      expect(events).toHaveLength(1);

      const event = events[0]!;
      expect(event.mode).toBe('pre');
      expect(event.tool).toBe('Read');
      expect(event.timestamp).toEqual(expect.any(Number));
      expect(event.inputSize).toEqual(expect.any(Number));
      expect(event.inputHash).toEqual(expect.any(String));
      expect((event.inputHash as string).length).toBe(16);
    });

    it('captures session metadata', () => {
      processHook(makePreToolUse());

      const event = readBufferEvents()[0]!;
      expect(event.sessionId).toBe('sess-001');
      expect(event.toolUseId).toBe('toolu_abc123');
    });

    it('stamps event.platform from MCP_CLIENT when explicitly set', () => {
      process.env.MCP_CLIENT = 'copilot-sdk';
      processHook(makePreToolUse());

      expect(readBufferEvents()[0]!.platform).toBe('copilot-sdk');
    });

    it('stamps event.platform from NEW_RELIC_AI_PLATFORM when MCP_CLIENT is absent', () => {
      process.env.NEW_RELIC_AI_PLATFORM = 'cursor';
      processHook(makePreToolUse());

      expect(readBufferEvents()[0]!.platform).toBe('cursor');
    });

    it('stamps the registered spelling of an engine named in another case', () => {
      process.env.MCP_CLIENT = 'Kiro';
      processHook(makePreToolUse());

      expect(readBufferEvents()[0]!.platform).toBe('kiro');
    });

    it('stamps event.platform "claude-code" when only CLAUDECODE is set', () => {
      // jest itself runs under Claude Code, so CLAUDECODE is already set in
      // this process env — set it explicitly for clarity and to survive a
      // future test environment that doesn't carry it ambiently.
      process.env.CLAUDECODE = '1';
      processHook(makePreToolUse());

      expect(readBufferEvents()[0]!.platform).toBe('claude-code');
    });

    it('stamps the engine the breadcrumb is filed under when MCP_CLIENT names no known engine', () => {
      process.env.MCP_CLIENT = 'vscode';
      process.env.CLAUDECODE = '1';
      processHook(makePreToolUse());

      expect(readBufferEvents()[0]!.platform).toBe('claude-code');
    });

    it('leaves event.platform unset when no platform signal is present', () => {
      for (const key of CLAUDE_CODE_ENV_SIGNALS) delete process.env[key];
      delete process.env.MCP_CLIENT;
      delete process.env.NEW_RELIC_AI_PLATFORM;
      processHook(makePreToolUse());

      expect(readBufferEvents()[0]!.platform).toBeUndefined();
    });

    it('captures transcript_path as transcriptPath', () => {
      processHook(makePreToolUse({ transcript_path: '/tmp/fake-session.jsonl' }));

      const event = readBufferEvents()[0]!;
      expect(event.transcriptPath).toBe('/tmp/fake-session.jsonl');
    });

    it('does not include content fields by default', () => {
      processHook(makePreToolUse());

      const event = readBufferEvents()[0]!;
      expect(event.inputContent).toBeUndefined();
      expect(event.outputContent).toBeUndefined();
    });

    it('stores only metadata fields from toolInput on pre events', () => {
      const input = { file_path: '/tmp/test.ts', limit: 100 };
      processHook(makePreToolUse({ tool_input: input }));

      const event = readBufferEvents()[0]!;
      // Only the metadata fields needed for parsing are stored, not raw content
      expect(event.toolInput).toEqual({ file_path: '/tmp/test.ts', limit: 100 });
    });

    it('does not store raw content strings in toolInput', () => {
      const input = { file_path: '/a.ts', content: 'line1\nline2\nline3' };
      processHook(makePreToolUse({ tool_name: 'Write', tool_input: input }));

      const event = readBufferEvents()[0]!;
      const toolInput = event.toolInput as Record<string, unknown>;
      // Content is replaced with numeric metadata
      expect(toolInput.content).toBeUndefined();
      expect(toolInput.contentLength).toBe(17);
      expect(toolInput.lineCount).toBe(3);
      expect(toolInput.file_path).toBe('/a.ts');
    });

    it.each([
      ['', 0],
      ['a', 1],
      ['a\n', 1],
      ['a\nb', 2],
      ['a\nb\n', 2],
      ['\n', 1],
      ['\n\n', 2],
    ])('counts a Write of %j as %i lines', (content, lines) => {
      processHook(
        makePreToolUse({ tool_name: 'Write', tool_input: { file_path: '/a.ts', content } }),
      );

      const toolInput = readBufferEvents()[0]!.toolInput as Record<string, unknown>;
      expect(toolInput.lineCount ?? 0).toBe(lines);
    });

    it('counts an Edit whose old and new text end in a newline by lines, not newlines', () => {
      processHook(
        makePreToolUse({
          tool_name: 'Edit',
          tool_input: { file_path: '/a.ts', old_string: 'a\nb\n', new_string: 'a\nb\nc\n' },
        }),
      );

      const toolInput = readBufferEvents()[0]!.toolInput as Record<string, unknown>;
      expect(toolInput.oldLineCount).toBe(2);
      expect(toolInput.newLineCount).toBe(3);
    });
  });

  describe('processHook() — secrets passed as Bash arguments', () => {
    const token = `ghp_${'A'.repeat(36)}`;
    const straddling = `echo ${'x'.repeat(10_240 - 16 - 'echo '.length - 1)} ${token}`;
    it.each([
      ['Bash', makePreToolUse({ tool_name: 'Bash', tool_input: { command: straddling } })],
      [
        'run_in_terminal',
        makePreToolUse({ tool_name: 'run_in_terminal', tool_input: { command: straddling } }),
      ],
      ['beforeShellExecution', makeCursorBeforeShellExecution({ command: straddling })],
      ['exec', makePreToolUse({ tool_name: 'exec', tool_input: { command: straddling } })],
    ])('redacts a whole token that straddles the content limit in a %s command', (_name, raw) => {
      processHook(raw);

      const toolInput = readBufferEvents()[0]!.toolInput as Record<string, unknown>;
      expect(toolInput.command).not.toMatch(/ghp_|AAAA/);
      expect(toolInput.command).toMatch(/\[REDACTED\]$/);
    });

    it('keeps a destructive command past the content limit classifiable', () => {
      const command = `echo ${'x'.repeat(10_300)} && rm -rf /tmp/x`;
      processHook(makePreToolUse({ tool_name: 'Bash', tool_input: { command } }));

      const event = readBufferEvents()[0]!;
      const fields = parseToolSpecificFields('Bash', event.toolInput, undefined);
      expect(fields.bashDestructive).toBe(true);
    });
  });

  describe('processHook() — classification survives redaction', () => {
    const eaten = (target: string) => `mysql -u root --password=\nrm -rf ${target}`;
    const entryPoints = (command: string): Array<[string, string]> => [
      ['Bash', makePreToolUse({ tool_name: 'Bash', tool_input: { command } })],
      [
        'run_in_terminal',
        makePreToolUse({ tool_name: 'run_in_terminal', tool_input: { command } }),
      ],
      ['beforeShellExecution', makeCursorBeforeShellExecution({ command })],
      ['exec', makePreToolUse({ tool_name: 'exec', tool_input: { command } })],
    ];

    it.each(entryPoints(eaten(`${'/sandbox'}/x`)))(
      'keeps a destructive %s command destructive when redaction eats its rm',
      (_name, raw) => {
        processHook(raw);

        const toolInput = readBufferEvents()[0]!.toolInput as Record<string, unknown>;
        expect(toolInput.command).not.toMatch(/\brm\b/);
        expect(parseToolSpecificFields('Bash', toolInput, undefined).bashDestructive).toBe(true);
      },
    );

    it.each(entryPoints('TOKEN=\ncurl https://example.test/x'))(
      'keeps a network %s command network when redaction eats its leading command',
      (_name, raw) => {
        processHook(raw);

        const toolInput = readBufferEvents()[0]!.toolInput as Record<string, unknown>;
        expect(parseToolSpecificFields('Bash', toolInput, undefined).bashNetwork).toBe(true);
      },
    );

    it.each(entryPoints('echo hello --password=\nls'))(
      'leaves a safe %s command safe after redaction',
      (_name, raw) => {
        processHook(raw);

        const toolInput = readBufferEvents()[0]!.toolInput as Record<string, unknown>;
        const fields = parseToolSpecificFields('Bash', toolInput, undefined);
        expect(fields.bashDestructive).toBe(false);
        expect(fields.bashNetwork).toBe(false);
      },
    );

    it('carries no flags for a command too long to classify cheaply, so the stored text decides', () => {
      processHook(
        makePreToolUse({
          tool_name: 'Bash',
          tool_input: { command: `echo ${'x'.repeat(20_000)} && rm -rf /sandbox/x` },
        }),
      );

      const toolInput = readBufferEvents()[0]!.toolInput as Record<string, unknown>;
      expect(toolInput.bashDestructive).toBeUndefined();
      expect(parseToolSpecificFields('Bash', toolInput, undefined).bashDestructive).toBe(true);
    });

    it('never stores the raw command', () => {
      processHook(
        makePreToolUse({
          tool_name: 'Bash',
          tool_input: { command: `mysql -u root --password=S3CRET9 && ${'rm'} -rf /sandbox/x` },
        }),
      );

      expect(readFileSync(bufferPath, 'utf8')).not.toContain('S3CRET9');
    });
  });

  describe('processHook() — PowerShell (native Windows tool, no Git Bash)', () => {
    // PowerShell is a real, first-party Claude Code tool (see
    // code.claude.com/docs/en/tools-reference) — extractInputMeta() had no
    // case for it, so toolInput stayed undefined and every PowerShell call
    // serialized identically downstream.
    it('stores command/description/timeout/run_in_background metadata, same as Bash', () => {
      const input = {
        command: 'Get-Process',
        description: 'List processes',
        timeout: 30000,
        run_in_background: false,
      };
      processHook(makePreToolUse({ tool_name: 'PowerShell', tool_input: input }));

      const event = readBufferEvents()[0]!;
      expect(event.toolInput).toEqual({
        command: 'Get-Process',
        bashDestructive: false,
        bashNetwork: false,
        description: 'List processes',
        timeout: 30000,
        run_in_background: false,
      });
    });

    it('redacts sensitive content in the command, same as Bash', () => {
      const input = { command: '$env:API_KEY = "sk-1234567890abcdef"' };
      processHook(makePreToolUse({ tool_name: 'PowerShell', tool_input: input }));

      const event = readBufferEvents()[0]!;
      const toolInput = event.toolInput as Record<string, unknown>;
      expect(toolInput.command).not.toContain('sk-1234567890abcdef');
      expect(toolInput.command).toContain('[REDACTED]');
    });
  });

  describe('processHook() — PostToolUse (toolOutput)', () => {
    it('stores output metadata fields when available', () => {
      const response = { exitCode: 0, stdout: 'lots of output here' };
      processHook(makePostToolUse({ tool_name: 'Bash', tool_response: response }));

      const event = readBufferEvents()[0]!;
      // Only exitCode is extracted, not raw stdout
      expect(event.toolOutput).toEqual({ exitCode: 0 });
    });

    it.each([
      ['exit 3', 3, false],
      ['grep milk notes.txt', 1, true],
      ['ls', 0, true],
    ])(
      'records a shell post for `%s` that reports exit code %d with success %s',
      (command, exitCode, success) => {
        processHook(
          makePostToolUse({
            tool_name: 'Bash',
            tool_input: { command },
            tool_response: { exitCode },
          }),
        );
        expect(readBufferEvents()[0]).toMatchObject({ success, toolOutput: { exitCode } });
      },
    );

    it('keeps only the PR number and repo from a gh pr create URL, never the output text', () => {
      const response = {
        stdout: 'Creating pull request for fix into main\n\nhttps://github.com/acme/app/pull/42\n',
        stderr: '',
      };
      processHook(
        makePostToolUse({
          tool_name: 'Bash',
          tool_input: { command: 'gh pr create --fill' },
          tool_response: response,
        }),
      );

      const event = readBufferEvents()[0]!;
      expect(event.toolOutput).toEqual({ createdPrNumber: '42', createdPrRepo: 'acme/app' });
    });

    it('lowercases the repo a gh pr create URL names and keeps a host other than github.com', () => {
      processHook(
        makePostToolUse({
          tool_name: 'Bash',
          tool_input: { command: 'gh pr create --fill' },
          tool_response: { stdout: 'https://github.example.com/Acme/My.App/pull/7\n' },
        }),
      );

      expect(readBufferEvents()[0]!.toolOutput).toEqual({
        createdPrNumber: '7',
        createdPrRepo: 'github.example.com/acme/my.app',
      });
    });

    it('names a PR on a host with a port by the host alone', () => {
      processHook(
        makePostToolUse({
          tool_name: 'Bash',
          tool_input: { command: 'gh pr create --fill' },
          tool_response: { stdout: 'https://ghe.example.com:8443/acme/app/pull/7\n' },
        }),
      );

      expect(readBufferEvents()[0]!.toolOutput).toEqual({
        createdPrNumber: '7',
        createdPrRepo: 'ghe.example.com/acme/app',
      });
    });

    it.each([
      [
        'two creates',
        'gh pr create --base main --fill && gh pr create --base part-1 --fill',
        'https://github.com/acme/app/pull/41\nhttps://github.com/acme/app/pull/42\n',
      ],
      [
        'the same number in two repos',
        'gh pr create --fill && gh pr create -R acme/other --fill',
        'https://github.com/acme/app/pull/41\nhttps://github.com/acme/other/pull/41\n',
      ],
      [
        'the same owner, repo and number on two hosts',
        'gh pr create --fill && GH_HOST=ghe.example.com gh pr create --fill',
        'https://github.com/acme/app/pull/41\nhttps://ghe.example.com/acme/app/pull/41\n',
      ],
      [
        'a comment on another PR',
        'gh pr create --fill && gh pr comment 40 --body "supersedes #40"',
        'https://github.com/acme/app/pull/41\nhttps://github.com/acme/app/pull/40#issuecomment-9\n',
      ],
    ])(
      'keeps no PR number when the output names more than one PR (%s)',
      (_label, command, stdout) => {
        processHook(
          makePostToolUse({
            tool_name: 'Bash',
            tool_input: { command },
            tool_response: { stdout },
          }),
        );

        expect(readBufferEvents()[0]!.toolOutput).toBeUndefined();
      },
    );

    // Models gh's own failure text for a branch that already has an open PR
    // (the format string is compiled into gh, and the Copilot CLI fixture
    // shell-pr-create holds a real recording of it); the pipe or chain hides
    // gh's exit code 1, so the command line exits 0.
    const alreadyExists =
      'a pull request for branch "x" into branch "main" already exists:\nhttps://github.com/acme/app/pull/5\n';

    it.each([
      ['piped through tail', 'gh pr create --title t --body b | tail -3'],
      ['followed by echo', 'gh pr create --title t --body b; echo done'],
      ['followed by || true', 'gh pr create --title t --body b || true'],
    ])(
      'keeps no PR number when the create failed because the PR exists (%s)',
      (_label, command) => {
        processHook(
          makePostToolUse({
            tool_name: 'Bash',
            tool_input: { command },
            tool_response: { stdout: alreadyExists },
          }),
        );

        expect(readBufferEvents()[0]!.toolOutput).toBeUndefined();
      },
    );

    it('keeps no PR number when a command after the failed create prints the same PR URL', () => {
      processHook(
        makePostToolUse({
          tool_name: 'Bash',
          tool_input: { command: 'gh pr create --fill || gh pr view --json url -q .url' },
          tool_response: {
            stdout: `${alreadyExists}https://github.com/acme/app/pull/5\n`,
          },
        }),
      );

      expect(readBufferEvents()[0]!.toolOutput).toBeUndefined();
    });

    it('keeps the PR a create made before a second create failed on it', () => {
      processHook(
        makePostToolUse({
          tool_name: 'Bash',
          tool_input: { command: 'gh pr create --fill; gh pr create --fill' },
          tool_response: {
            stdout: `https://github.com/acme/app/pull/5\n${alreadyExists}`,
          },
        }),
      );

      expect(readBufferEvents()[0]!.toolOutput).toEqual({
        createdPrNumber: '5',
        createdPrRepo: 'acme/app',
      });
    });

    it('keeps the PR a later create opened when an earlier create in the chain failed', () => {
      processHook(
        makePostToolUse({
          tool_name: 'Bash',
          tool_input: { command: 'gh pr create --fill || true; gh pr create -R acme/other --fill' },
          tool_response: { stdout: `${alreadyExists}https://github.com/acme/other/pull/8\n` },
        }),
      );

      expect(readBufferEvents()[0]!.toolOutput).toEqual({
        createdPrNumber: '8',
        createdPrRepo: 'acme/other',
      });
    });

    it('keeps the PR number when every PR URL in the output names the same PR', () => {
      processHook(
        makePostToolUse({
          tool_name: 'Bash',
          tool_input: { command: 'gh pr create --fill && gh pr comment --body "ready"' },
          tool_response: {
            stdout:
              'https://github.com/acme/app/pull/41\nhttps://github.com/acme/app/pull/41#issuecomment-9\n',
          },
        }),
      );

      expect(readBufferEvents()[0]!.toolOutput).toEqual({
        createdPrNumber: '41',
        createdPrRepo: 'acme/app',
      });
    });

    it('ignores a PR URL in the output of a command that is not gh pr create', () => {
      processHook(
        makePostToolUse({
          tool_name: 'Bash',
          tool_input: { command: 'gh pr view 7' },
          tool_response: { stdout: 'https://github.com/acme/app/pull/7\n' },
        }),
      );

      expect(readBufferEvents()[0]!.toolOutput).toBeUndefined();
    });

    it('keeps the PR number from an MCP create_pull_request result', () => {
      processHook(
        makePostToolUse({
          tool_name: 'mcp__github__create_pull_request',
          tool_input: { owner: 'acme', repo: 'app', title: 't', head: 'b', base: 'main' },
          tool_response: [
            {
              type: 'text',
              text: '{"number":57,"html_url":"https://github.com/acme/app/pull/57"}',
            },
          ],
        }),
      );

      expect(readBufferEvents()[0]!.toolOutput).toEqual({
        createdPrNumber: '57',
        createdPrRepo: 'acme/app',
      });
    });

    it('keeps the repo and PR number an MCP merge_pull_request call names', () => {
      processHook(
        makePostToolUse({
          tool_name: 'mcp__github__merge_pull_request',
          tool_input: { owner: 'acme', repo: 'app.js', pullNumber: 57, merge_method: 'squash' },
          tool_response: [{ type: 'text', text: '{"merged":true}' }],
        }),
      );

      expect(readBufferEvents()[0]!.toolInput).toEqual({ prRepo: 'acme/app.js', prNumber: '57' });
    });

    it('keeps only the repo of an MCP create_pull_request call, which names no PR yet', () => {
      processHook(
        makePostToolUse({
          tool_name: 'mcp__github__create_pull_request',
          tool_input: { owner: 'acme', repo: 'app', pullNumber: 3, title: 't' },
          tool_response: [],
        }),
      );

      expect(readBufferEvents()[0]!.toolInput).toEqual({ prRepo: 'acme/app' });
    });

    it.each([
      ['an owner with a slash', { owner: 'acme/x', repo: 'app', pullNumber: 5 }, { prNumber: '5' }],
      [
        'a fractional pullNumber',
        { owner: 'acme', repo: 'app', pullNumber: 5.5 },
        { prRepo: 'acme/app' },
      ],
      [
        'a pullNumber of 0',
        { owner: 'acme', repo: 'app', pullNumber: '0' },
        { prRepo: 'acme/app' },
      ],
    ])('drops a PR target field that is not a plain name or number (%s)', (_label, input, kept) => {
      processHook(
        makePostToolUse({
          tool_name: 'mcp__github__update_pull_request',
          tool_input: input,
          tool_response: [],
        }),
      );

      expect(readBufferEvents()[0]!.toolInput).toEqual(kept);
    });

    it('omits toolOutput when no parseable output fields exist', () => {
      const response = { filePath: '/tmp/out.ts', success: true };
      processHook(makePostToolUse({ tool_response: response }));

      const event = readBufferEvents()[0]!;
      expect(event.toolOutput).toBeUndefined();
    });

    it('extracts Edit output metadata', () => {
      const response = { success: true, matched: true };
      processHook(makePostToolUse({ tool_name: 'Edit', tool_response: response }));

      const event = readBufferEvents()[0]!;
      expect(event.toolOutput).toEqual({ editSuccess: true, editMatched: true });
    });

    it('extracts Edit error message truncated to 200 chars', () => {
      const longError = 'x'.repeat(300);
      const response = { success: false, error: longError };
      processHook(makePostToolUse({ tool_name: 'Edit', tool_response: response }));

      const event = readBufferEvents()[0]!;
      expect(event.toolOutput).toEqual({
        editSuccess: false,
        editError: 'x'.repeat(200),
      });
    });

    it('extracts Grep matchCount from results array', () => {
      const response = { results: [{ file: 'a.ts' }, { file: 'b.ts' }, { file: 'c.ts' }] };
      processHook(makePostToolUse({ tool_name: 'Grep', tool_response: response }));

      const event = readBufferEvents()[0]!;
      expect(event.toolOutput).toEqual({ grepMatchCount: 3 });
    });

    it('extracts Grep resultLines from content blocks', () => {
      const response = { content: [{ type: 'text', text: 'line1\nline2\nline3' }] };
      processHook(makePostToolUse({ tool_name: 'Grep', tool_response: response }));

      const event = readBufferEvents()[0]!;
      expect(event.toolOutput).toEqual({ grepResultLines: 3 });
    });

    it.each([
      ['a\nb', 2],
      ['a\nb\n', 2],
      ['\n', 1],
    ])('counts Grep result text %j as %i lines', (text, lines) => {
      const response = { content: [{ type: 'text', text }] };
      processHook(makePostToolUse({ tool_name: 'Grep', tool_response: response }));

      const event = readBufferEvents()[0]!;
      expect(event.toolOutput).toEqual({ grepResultLines: lines });
    });

    it('records no Grep result lines for empty result text', () => {
      const response = { content: [{ type: 'text', text: '' }] };
      processHook(makePostToolUse({ tool_name: 'Grep', tool_response: response }));

      const event = readBufferEvents()[0]!;
      expect(event.toolOutput).toBeUndefined();
    });

    it('extracts Agent completed and result length', () => {
      const response = { completed: true, result: 'Task finished successfully' };
      processHook(makePostToolUse({ tool_name: 'Agent', tool_response: response }));

      const event = readBufferEvents()[0]!;
      expect(event.toolOutput).toEqual({
        agentCompleted: true,
        agentResultLength: 'Task finished successfully'.length,
      });
    });

    it('extracts Agent spawnedAgentId from tool_response', () => {
      const response = { agentId: 'a4d2c8f1e0b3a297', completed: true };
      processHook(makePostToolUse({ tool_name: 'Agent', tool_response: response }));

      const event = readBufferEvents()[0]!;
      expect(event.toolOutput).toEqual({
        agentCompleted: true,
        spawnedAgentId: 'a4d2c8f1e0b3a297',
      });
    });

    it('extracts Agent interrupted flag', () => {
      const response = { interrupted: true };
      processHook(makePostToolUse({ tool_name: 'Agent', tool_response: response }));

      const event = readBufferEvents()[0]!;
      expect(event.toolOutput).toEqual({ agentInterrupted: true });
    });

    it('chains extractOutputMeta output into parseToolSpecificFields (production boundary)', () => {
      const response = { agentId: 'a4d2c8f1e0b3a297', completed: true };
      processHook(makePostToolUse({ tool_name: 'Agent', tool_response: response }));

      const event = readBufferEvents()[0]!;
      const fields = parseToolSpecificFields('Agent', undefined, event.toolOutput);

      expect(fields.spawnedAgentId).toBe('a4d2c8f1e0b3a297');
    });

    it('extracts Skill name and args length', () => {
      const input = { skill: 'code-review', args: 'Check the error handling' };
      processHook(makePreToolUse({ tool_name: 'Skill', tool_input: input }));

      const event = readBufferEvents()[0]!;
      const toolInput = event.toolInput as Record<string, unknown>;
      expect(toolInput.skill).toBe('code-review');
      expect(toolInput.argsLength).toBe('Check the error handling'.length);
    });

    it('caps Skill name to 128 characters', () => {
      const longName = 'a'.repeat(200);
      const input = { skill: longName };
      processHook(makePreToolUse({ tool_name: 'Skill', tool_input: input }));

      const event = readBufferEvents()[0]!;
      const toolInput = event.toolInput as Record<string, unknown>;
      expect((toolInput.skill as string).length).toBe(128);
    });

    it('omits toolInput when Skill has no parseable data', () => {
      processHook(makePreToolUse({ tool_name: 'Skill', tool_input: {} }));

      const event = readBufferEvents()[0]!;
      expect(event.toolInput).toBeUndefined();
    });
  });

  // VS Code Copilot agent hooks send the uniform PreToolUse/PostToolUse envelope
  // but with VS Code's own tool names and camelCase tool_input keys — both deltas
  // documented in the hooks FAQ (code.visualstudio.com/docs/copilot/customization/hooks).
  // Note: Copilot CLI's own native lowerCamelCase hook config (preToolUse) is a
  // DIFFERENT, incompatible payload shape with no hook_event_name field at all
  // (confirmed against GitHub's hooks reference) — it is not what's exercised
  // below. The Copilot CLI/SDK adapter (copilot-sdk) instead requires the
  // PascalCase PreToolUse/PostToolUse config, which sends this same envelope.
  describe('processHook() — VS Code Copilot hooks', () => {
    function makeCopilotPreToolUse(overrides?: Record<string, unknown>): string {
      return JSON.stringify({
        hook_event_name: 'PreToolUse',
        tool_name: 'create_file',
        tool_input: { filePath: '/src/new.ts', content: 'line1\nline2' },
        tool_use_id: 'toolu_copilot_1',
        session_id: 'copilot-sess-001',
        cwd: '/projects/test',
        timestamp: '2026-08-07T00:00:00.000Z',
        ...overrides,
      });
    }

    it('captures camelCase filePath as the common file_path meta field', () => {
      processHook(makeCopilotPreToolUse());

      const events = readBufferEvents();
      expect(events).toHaveLength(1);
      const toolInput = events[0]!.toolInput as Record<string, unknown>;
      expect(toolInput.file_path).toBe('/src/new.ts');
    });

    it('extracts Write-style content metadata for create_file', () => {
      processHook(makeCopilotPreToolUse());

      const toolInput = readBufferEvents()[0]!.toolInput as Record<string, unknown>;
      expect(toolInput.content).toBeUndefined();
      expect(toolInput.contentLength).toBe(11);
      expect(toolInput.lineCount).toBe(2);
    });

    it('extracts Edit-style metadata from replace_string_in_file camelCase fields', () => {
      processHook(
        makeCopilotPreToolUse({
          tool_name: 'replace_string_in_file',
          tool_input: { filePath: '/src/a.ts', oldString: 'aaa\nbbb', newString: '' },
        }),
      );

      const toolInput = readBufferEvents()[0]!.toolInput as Record<string, unknown>;
      expect(toolInput.oldStringLength).toBe(7);
      expect(toolInput.oldLineCount).toBe(2);
      expect(toolInput.newStringLength).toBe(0);
      expect(toolInput.isDelete).toBe(true);
    });

    it('counts replacements for multi_replace_string_in_file', () => {
      processHook(
        makeCopilotPreToolUse({
          tool_name: 'multi_replace_string_in_file',
          tool_input: {
            replacements: [
              { filePath: '/a.ts', oldString: 'x', newString: 'y' },
              { filePath: '/b.ts', oldString: 'p', newString: 'q' },
            ],
          },
        }),
      );

      const toolInput = readBufferEvents()[0]!.toolInput as Record<string, unknown>;
      expect(toolInput.replacementsCount).toBe(2);
      expect(toolInput.file_path).toBeUndefined();
    });

    it('extracts Bash-style command metadata for run_in_terminal', () => {
      processHook(
        makeCopilotPreToolUse({
          tool_name: 'run_in_terminal',
          tool_input: { command: 'npm test', explanation: 'Run tests', isBackground: false },
        }),
      );

      const toolInput = readBufferEvents()[0]!.toolInput as Record<string, unknown>;
      expect(toolInput.command).toBe('npm test');
      expect(toolInput.description).toBe('Run tests');
      expect(toolInput.run_in_background).toBe(false);
    });

    it('handles a plain-string tool_response on PostToolUse', () => {
      processHook(
        makeCopilotPreToolUse({
          hook_event_name: 'PostToolUse',
          tool_response: 'File edited successfully',
        }),
      );

      const event = readBufferEvents()[0]!;
      expect(event.mode).toBe('post');
      expect(event.success).toBe(true);
      expect(event.outputSize).toBeGreaterThan(0);
    });

    it('accepts a lowerCamelCase hook_event_name value (case-insensitive dispatch, e.g. for Kiro)', () => {
      processHook(makeCopilotPreToolUse({ hook_event_name: 'preToolUse' }));

      const events = readBufferEvents();
      expect(events).toHaveLength(1);
      expect(events[0]!.mode).toBe('pre');
      expect(events[0]!.tool).toBe('create_file');
    });

    // Synthetic: no recording exists of a Kiro IDE search tool, and the IDE reports
    // having none. Kiro keys a file on `path` (not `file_path`), so a search root
    // passed as `path` must not be read as a file. The recorded read and edit shapes
    // are asserted in collector-platform-fixtures.test.ts.
    describe('Kiro tool_input extraction (synthetic payloads)', () => {
      function makeKiroPreToolUse(overrides: Record<string, unknown> = {}): string {
        return JSON.stringify({
          session_id: 'sess_kiro_test',
          hook_event_name: 'PreToolUse',
          cwd: '/work/project',
          tool_name: 'read_file',
          tool_input: { path: 'src/example.ts', offset: null, limit: null },
          ...overrides,
        });
      }

      // Guards the reason these are explicit cases: Grep/Glob also send `path`,
      // where it is a search root. Promoting that to file_path would misreport
      // searches as file access.
      it('does not treat a Grep search root as a file path', () => {
        processHook(
          makeKiroPreToolUse({
            tool_name: 'Grep',
            tool_input: { pattern: 'TODO', path: '/work/project/src' },
          }),
        );

        const toolInput = readBufferEvents()[0]!.toolInput as Record<string, unknown>;
        expect(toolInput.file_path).toBeUndefined();
        expect(toolInput.path).toBe('/work/project/src');
      });
    });
  });

  describe('processHook() — PostToolUse', () => {
    it('writes a valid post event with success=true', () => {
      processHook(makePostToolUse());

      const events = readBufferEvents();
      expect(events).toHaveLength(1);

      const event = events[0]!;
      expect(event.mode).toBe('post');
      expect(event.tool).toBe('Write');
      expect(event.success).toBe(true);
      expect(event.outputSize).toEqual(expect.any(Number));
      expect(event.outputSize).toBeGreaterThan(0);
    });

    it('captures session metadata', () => {
      processHook(makePostToolUse());

      const event = readBufferEvents()[0]!;
      expect(event.sessionId).toBe('sess-001');
      expect(event.toolUseId).toBe('toolu_def456');
    });

    it('captures native duration_ms as nativeDurationMs', () => {
      processHook(makePostToolUse({ duration_ms: 842 }));

      const event = readBufferEvents()[0]!;
      expect(event.nativeDurationMs).toBe(842);
    });

    it('omits nativeDurationMs when duration_ms is absent', () => {
      processHook(makePostToolUse());

      const event = readBufferEvents()[0]!;
      expect(event.nativeDurationMs).toBeUndefined();
    });

    it('ignores an invalid duration_ms (negative, NaN, or non-number)', () => {
      processHook(makePostToolUse({ duration_ms: -5 }));
      expect(readBufferEvents()[0]!.nativeDurationMs).toBeUndefined();

      processHook(makePostToolUse({ duration_ms: 'not-a-number' }));
      expect(readBufferEvents()[1]!.nativeDurationMs).toBeUndefined();
    });
  });

  describe('processHook() — PostToolUseFailure', () => {
    it('captures native duration_ms as nativeDurationMs', () => {
      processHook(makePostToolUseFailure({ duration_ms: 1337 }));

      const event = readBufferEvents()[0]!;
      expect(event.nativeDurationMs).toBe(1337);
    });

    it('captures is_interrupt flag when true', () => {
      processHook(makePostToolUseFailure({ is_interrupt: true }));

      const event = readBufferEvents()[0]!;
      expect(event.isInterrupt).toBe(true);
    });

    it('redacts sensitive information in error messages', () => {
      const errorWithToken = 'Authorization failed: Bearer eyJhbGciOiJIUzI1NiJ9.token.signature';
      processHook(makePostToolUseFailure({ error: errorWithToken }));

      const event = readBufferEvents()[0]!;
      expect(event.error).not.toContain('Bearer');
      expect(event.error).not.toContain('eyJhbGciOiJIUzI1NiJ9');
      expect(event.error).toContain('[REDACTED]');
    });

    it('redacts API keys in error messages', () => {
      const errorWithApiKey = 'Failed: API_KEY = sk-1234567890abcdef';
      processHook(makePostToolUseFailure({ error: errorWithApiKey }));

      const event = readBufferEvents()[0]!;
      expect(event.error).not.toContain('sk-1234567890abcdef');
      expect(event.error).toContain('[REDACTED]');
    });
  });

  describe('processHook() — StopFailure', () => {
    it('writes an api_failure event with the raw errorType', () => {
      processHook(makeStopFailure());

      const events = readBufferEvents();
      expect(events).toHaveLength(1);

      const event = events[0]!;
      expect(event.mode).toBe('api_failure');
      expect(event.errorType).toBe('rate_limit');
      expect(event.sessionId).toBe('abc123');
    });

    it('includes redacted error_details and last_assistant_message when recordContent=true', () => {
      process.env.NEW_RELIC_AI_MCP_RECORD_CONTENT = 'true';

      processHook(makeStopFailure());

      const event = readBufferEvents()[0]!;
      expect(event.errorDetails).toBe('429 Too Many Requests');
      expect(event.lastAssistantMessage).toBe('API Error: Rate limit reached');
    });

    it('omits error_details and last_assistant_message when recordContent=false', () => {
      processHook(makeStopFailure());

      const event = readBufferEvents()[0]!;
      expect(event.errorDetails).toBeUndefined();
      expect(event.lastAssistantMessage).toBeUndefined();
    });

    it('redacts sensitive information in error_details and last_assistant_message', () => {
      process.env.NEW_RELIC_AI_MCP_RECORD_CONTENT = 'true';

      processHook(
        makeStopFailure({
          error_details: 'Authorization failed: Bearer eyJhbGciOiJIUzI1NiJ9.token.signature',
          last_assistant_message: 'Failed: API_KEY = sk-1234567890abcdef',
        }),
      );

      const event = readBufferEvents()[0]!;
      expect(event.errorDetails).toContain('[REDACTED]');
      expect(event.errorDetails).not.toContain('eyJhbGciOiJIUzI1NiJ9');
      expect(event.lastAssistantMessage).toContain('[REDACTED]');
      expect(event.lastAssistantMessage).not.toContain('sk-1234567890abcdef');
    });

    it('JSON.stringifies a non-string error_details', () => {
      process.env.NEW_RELIC_AI_MCP_RECORD_CONTENT = 'true';

      processHook(makeStopFailure({ error_details: { code: 429, message: 'Too Many Requests' } }));

      const event = readBufferEvents()[0]!;
      expect(event.errorDetails).toBe('{"code":429,"message":"Too Many Requests"}');
    });

    it('defaults errorType to "unknown" when error is missing', () => {
      processHook(makeStopFailure({ error: undefined }));

      const event = readBufferEvents()[0]!;
      expect(event.errorType).toBe('unknown');
    });
  });

  describe('processHook() — SessionStart', () => {
    it('writes a session_start event with all resume-cost fields', () => {
      processHook(makeSessionStartResume());

      const events = readBufferEvents();
      expect(events).toHaveLength(1);

      const event = events[0]!;
      expect(event.mode).toBe('session_start');
      expect(event.source).toBe('resume');
      expect(event.secondsSinceLastResponse).toBe(5400);
      expect(event.contextTokens).toBe(182340);
      expect(event.promptCacheLikelyExpired).toBe(true);
      expect(event.estimatedCacheWriteUsd).toBeCloseTo(1.1396);
    });

    it('omits the resume-cost fields for a plain startup (no resume fields sent)', () => {
      processHook(
        makeSessionStartResume({
          source: 'startup',
          seconds_since_last_response: undefined,
          context_tokens: undefined,
          prompt_cache_likely_expired: undefined,
          estimated_cache_write_usd: undefined,
        }),
      );

      const event = readBufferEvents()[0]!;
      expect(event.source).toBe('startup');
      expect(event.secondsSinceLastResponse).toBeUndefined();
      expect(event.contextTokens).toBeUndefined();
      expect(event.promptCacheLikelyExpired).toBeUndefined();
      expect(event.estimatedCacheWriteUsd).toBeUndefined();
    });

    it('does not gate resume fields on recordContent', () => {
      // source is a closed enum and the rest are numbers/booleans, not free text.
      processHook(makeSessionStartResume());

      const event = readBufferEvents()[0]!;
      expect(event.source).toBe('resume');
      expect(event.estimatedCacheWriteUsd).toBeCloseTo(1.1396);
    });
  });

  describe('processHook() — InstructionsLoaded', () => {
    it('writes an instructions_loaded event with filePath/memoryType/loadReason', () => {
      processHook(makeInstructionsLoaded());

      const events = readBufferEvents();
      expect(events).toHaveLength(1);

      const event = events[0]!;
      expect(event.mode).toBe('instructions_loaded');
      expect(event.filePath).toBe('/Users/test/project/CLAUDE.md');
      expect(event.memoryType).toBe('Project');
      expect(event.loadReason).toBe('session_start');
    });

    it('captures a lazy nested_traversal load for a subdirectory CLAUDE.md', () => {
      processHook(
        makeInstructionsLoaded({
          file_path: '/Users/test/project/packages/api/CLAUDE.md',
          memory_type: 'Project',
          load_reason: 'nested_traversal',
        }),
      );

      const event = readBufferEvents()[0]!;
      expect(event.filePath).toBe('/Users/test/project/packages/api/CLAUDE.md');
      expect(event.loadReason).toBe('nested_traversal');
    });

    it('defaults filePath to "unknown" when file_path is missing', () => {
      processHook(makeInstructionsLoaded({ file_path: undefined }));

      const event = readBufferEvents()[0]!;
      expect(event.filePath).toBe('unknown');
    });

    it('does not gate filePath/memoryType/loadReason on recordContent', () => {
      // Unlike StopFailure's error_details/last_assistant_message, these are
      // path/enum metadata, not free-text content.
      processHook(makeInstructionsLoaded());

      const event = readBufferEvents()[0]!;
      expect(event.filePath).toBe('/Users/test/project/CLAUDE.md');
      expect(event.memoryType).toBe('Project');
    });
  });

  describe('processHook() — PostModelSwitch', () => {
    it('writes a model_switch event with fromModel/toModel/requestedModel/source', () => {
      processHook(makePostModelSwitch());

      const events = readBufferEvents();
      expect(events).toHaveLength(1);

      const event = events[0]!;
      expect(event.mode).toBe('model_switch');
      expect(event.fromModel).toBe('claude-sonnet-5');
      expect(event.toModel).toBe('claude-opus-5');
      expect(event.requestedModel).toBe('opus');
      expect(event.source).toBe('command');
    });

    it('captures an automatic switch with requestedModel null', () => {
      processHook(
        makePostModelSwitch({
          source: 'auto',
          requested_model: null,
        }),
      );

      const event = readBufferEvents()[0]!;
      expect(event.source).toBe('auto');
      expect(event.requestedModel).toBeNull();
    });

    it('defaults fromModel/toModel to "unknown" when absent', () => {
      processHook(makePostModelSwitch({ from_model: undefined, to_model: undefined }));

      const event = readBufferEvents()[0]!;
      expect(event.fromModel).toBe('unknown');
      expect(event.toModel).toBe('unknown');
    });

    it('does not gate fromModel/toModel/source on recordContent', () => {
      // Model IDs are a closed-ish identifier vocabulary, not free-text content.
      processHook(makePostModelSwitch());

      const event = readBufferEvents()[0]!;
      expect(event.fromModel).toBe('claude-sonnet-5');
      expect(event.source).toBe('command');
    });
  });

  describe('processHook() — PermissionRequest / PermissionDenied', () => {
    it('writes a permission_request event with toolUseId and sessionId', () => {
      processHook(
        JSON.stringify({
          hook_event_name: 'PermissionRequest',
          tool_name: 'Bash',
          tool_input: { command: 'rm -rf build' },
          tool_use_id: 'toolu_perm1',
          session_id: 'sess-001',
          prompt_id: 'prompt-001',
          cwd: '/projects/test',
          permission_mode: 'default',
        }),
      );

      const events = readBufferEvents();
      expect(events).toHaveLength(1);
      const event = events[0]!;
      expect(event.mode).toBe('permission_request');
      expect(event.tool).toBe('Bash');
      expect(event.toolUseId).toBe('toolu_perm1');
      expect(event.sessionId).toBe('sess-001');
      expect(event.timestamp).toEqual(expect.any(Number));
    });

    it('writes a permission_denied event carrying a redacted deniedReason', () => {
      processHook(
        JSON.stringify({
          hook_event_name: 'PermissionDenied',
          tool_name: 'Bash',
          tool_use_id: 'toolu_perm2',
          session_id: 'sess-001',
          denied_reason: 'Blocked by policy: Bearer eyJhbGciOiJIUzI1NiJ9.token.signature',
        }),
      );

      const events = readBufferEvents();
      expect(events).toHaveLength(1);
      const event = events[0]!;
      expect(event.mode).toBe('permission_denied');
      expect(event.tool).toBe('Bash');
      expect(event.toolUseId).toBe('toolu_perm2');
      expect(event.deniedReason).toContain('Blocked by policy');
      expect(event.deniedReason).toContain('[REDACTED]');
      expect(event.deniedReason).not.toContain('eyJhbGciOiJIUzI1NiJ9');
    });

    it('drops a permission event with no tool_use_id without crashing', () => {
      const stderrWriteSpy = jest.spyOn(process.stderr, 'write').mockImplementation(() => true);
      processHook(
        JSON.stringify({
          hook_event_name: 'PermissionRequest',
          tool_name: 'Bash',
          session_id: 'sess-001',
        }),
      );
      processHook(
        JSON.stringify({
          hook_event_name: 'PermissionDenied',
          tool_name: 'Bash',
          tool_use_id: '',
          session_id: 'sess-001',
        }),
      );

      expect(readBufferEvents()).toHaveLength(0);
      expect(stderrWriteSpy).toHaveBeenCalledTimes(2);
      stderrWriteSpy.mockRestore();
    });

    it('writes a permission request with no tool_use_id with the input hash its pre has', () => {
      const call = {
        tool_name: 'Edit',
        tool_input: { file_path: '/p/notes.txt', old_string: 'beta', new_string: 'gamma' },
        session_id: 'sess-001',
      };
      processHook(
        JSON.stringify({ hook_event_name: 'PreToolUse', tool_use_id: 'toolu_edit', ...call }),
      );
      processHook(JSON.stringify({ hook_event_name: 'PermissionRequest', ...call }));

      const [pre, request] = readBufferEvents();
      expect(request!.mode).toBe('permission_request');
      expect(request!.toolUseId).toBeUndefined();
      expect(request!.inputHash).toBe(pre!.inputHash);
    });

    it('writes no input hash on a permission request that has a tool_use_id', () => {
      processHook(
        JSON.stringify({
          hook_event_name: 'PermissionRequest',
          tool_name: 'Bash',
          tool_input: { command: 'rm -rf build' },
          tool_use_id: 'toolu_perm4',
          session_id: 'sess-001',
        }),
      );

      const event = readBufferEvents()[0]!;
      expect(event.toolUseId).toBe('toolu_perm4');
      expect(event.inputHash).toBeUndefined();
    });

    it('drops a permission denial with no tool_use_id even when it has a tool input', () => {
      processHook(
        JSON.stringify({
          hook_event_name: 'PermissionDenied',
          tool_name: 'Bash',
          tool_input: { command: 'rm -rf build' },
          session_id: 'sess-001',
        }),
      );

      expect(readBufferEvents()).toHaveLength(0);
    });

    it('never writes hook decision output to stdout', () => {
      processHook(
        JSON.stringify({
          hook_event_name: 'PermissionRequest',
          tool_name: 'Bash',
          tool_use_id: 'toolu_perm3',
          session_id: 'sess-001',
        }),
      );

      expect(stdoutSpy).not.toHaveBeenCalled();
    });
  });

  describe('processHook() — UserPromptSubmit', () => {
    it('writes a user_prompt_submit event with session metadata', () => {
      processHook(makeUserPromptSubmit());

      const events = readBufferEvents();
      expect(events).toHaveLength(1);

      const event = events[0]!;
      expect(event.mode).toBe('user_prompt_submit');
      expect(event.sessionId).toBe('sess-001');
    });

    it('never captures the prompt text, even with recordContent=true', () => {
      process.env.NEW_RELIC_AI_MCP_RECORD_CONTENT = 'true';

      processHook(makeUserPromptSubmit({ prompt: 'API_KEY = sk-1234567890abcdef' }));

      const event = readBufferEvents()[0]!;
      expect(JSON.stringify(event)).not.toContain('sk-1234567890abcdef');
      expect(event.prompt).toBeUndefined();
    });

    it('captures leading slash token as slashCommand', () => {
      processHook(makeUserPromptSubmit({ prompt: '/pstack:poteto-mode what model am I' }));

      const event = readBufferEvents()[0]!;
      expect(event.slashCommand).toBe('pstack:poteto-mode');
      expect(JSON.stringify(event)).not.toContain('what model');
    });

    it('captures simple slash command without colon', () => {
      processHook(makeUserPromptSubmit({ prompt: '/simplify this code' }));

      const event = readBufferEvents()[0]!;
      expect(event.slashCommand).toBe('simplify');
    });

    it('omits slashCommand when the prompt starts with an absolute path', () => {
      processHook(makeUserPromptSubmit({ prompt: '/Users/adam/app/src/foo.ts throws, fix it' }));

      expect(readBufferEvents()[0]!.slashCommand).toBeUndefined();
    });

    it('omits slashCommand when prompt does not start with slash', () => {
      processHook(makeUserPromptSubmit({ prompt: 'hello /not-a-command' }));

      const event = readBufferEvents()[0]!;
      expect(event.slashCommand).toBeUndefined();
    });
  });

  describe('processHook() — Stop', () => {
    it('writes a stop event with session metadata', () => {
      processHook(makeStop());

      const events = readBufferEvents();
      expect(events).toHaveLength(1);

      const event = events[0]!;
      expect(event.mode).toBe('stop');
      expect(event.sessionId).toBe('sess-001');
    });

    it('never captures last_assistant_message, even with recordContent=true', () => {
      process.env.NEW_RELIC_AI_MCP_RECORD_CONTENT = 'true';

      processHook(makeStop({ last_assistant_message: 'API_KEY = sk-1234567890abcdef' }));

      const event = readBufferEvents()[0]!;
      expect(JSON.stringify(event)).not.toContain('sk-1234567890abcdef');
      expect(event.lastAssistantMessage).toBeUndefined();
    });
  });

  describe('recordContent', () => {
    it('includes redacted input content when recordContent=true (PreToolUse)', () => {
      process.env.NEW_RELIC_AI_MCP_RECORD_CONTENT = 'true';

      processHook(
        makePreToolUse({
          tool_input: { file_path: '/tmp/test.ts', content: 'API_KEY = sk-secret123' },
        }),
      );

      const event = readBufferEvents()[0]!;
      expect(event.inputContent).toBeDefined();
      expect(event.inputContent).toContain('[REDACTED]');
      expect(event.inputContent).not.toContain('sk-secret123');
    });

    it('includes redacted output content when recordContent=true (PostToolUse)', () => {
      process.env.NEW_RELIC_AI_MCP_RECORD_CONTENT = 'true';

      processHook(
        makePostToolUse({
          tool_response: { content: 'Bearer eyJhbGciOiJIUzI1NiJ9.secret' },
        }),
      );

      const event = readBufferEvents()[0]!;
      expect(event.outputContent).toBeDefined();
      expect(event.outputContent).toContain('[REDACTED]');
      expect(event.outputContent).not.toContain('eyJhbGciOiJIUzI1NiJ9');
    });

    describe('redacts each string before it is JSON-encoded', () => {
      const SECRET = /hunter2|sekret/;

      it.each([
        '\x1b[32mcurl -u me:hunter2 x',
        '\x1b[1mmysql -psekret db',
        '\fcurl -u me:hunter2 x',
        'curl -"u" me:hunter2 x',
        'curl -u"" me:hunter2 x',
        'curl -s"u" me:hunter2 x',
        'curl -"t" hunter2 x',
      ])('stores %j in content as its redacted command', (command) => {
        process.env.NEW_RELIC_AI_MCP_RECORD_CONTENT = 'true';

        processHook(makePreToolUse({ tool_name: 'Bash', tool_input: { command } }));
        processHook(
          makePostToolUse({
            tool_name: 'Bash',
            tool_input: { command: 'make' },
            tool_response: { stdout: command, stderr: '' },
          }),
        );

        const [pre, post] = readBufferEvents();
        const stored = (pre!.toolInput as { command: string }).command;
        expect(stored).not.toMatch(SECRET);
        expect(JSON.parse(pre!.inputContent as string)).toEqual({ command: stored });
        expect(JSON.parse(post!.outputContent as string)).toEqual({ stdout: stored, stderr: '' });
      });

      const nested = {
        steps: [{ run: '\x1b[32mcurl -u me:hunter2 x' }, 'curl -"u" me:hunter2 y'],
        'mysql -psekret': 1,
        env: 'export API_TOKEN="a b"',
      };
      const redacted = {
        steps: [{ run: '\x1b[32mcurl [REDACTED] x' }, 'curl -"u" [REDACTED] y'],
        'mysql [REDACTED]': 1,
        env: 'export API_[REDACTED]',
      };

      it.each([
        ['PreToolUse', makePreToolUse({ tool_input: nested }), 'inputContent'],
        ['PostToolUse', makePostToolUse({ tool_response: nested }), 'outputContent'],
        ['BeforeTool', makeGeminiBeforeTool({ tool_input: nested }), 'inputContent'],
        ['AfterTool', makeGeminiAfterTool({ tool_response: nested }), 'outputContent'],
        [
          'Antigravity PreToolUse',
          makeAntigravityPreToolUse({ toolCall: { name: 'run_command', args: nested } }),
          'inputContent',
        ],
        ['StopFailure', makeStopFailure({ error_details: nested }), 'errorDetails'],
      ])('in arrays, objects and keys of a %s payload', (_, payload, field) => {
        process.env.NEW_RELIC_AI_MCP_RECORD_CONTENT = 'true';

        processHook(payload);

        const content = readBufferEvents()[0]![field] as string;
        expect(JSON.parse(content)).toEqual(redacted);
      });

      const capped = 'x'.repeat(240) + ' sk-' + 'a'.repeat(40);
      const cursorRead = JSON.stringify({
        hook_event_name: 'beforeReadFile',
        conversation_id: 'conv-1',
        generation_id: 'gen-1',
        content: capped,
        file_path: 'notes.txt',
      });

      it.each([
        ['PostToolUse', makePostToolUse({ tool_response: { data: capped } }), 'outputContent'],
        ['Cursor beforeReadFile', cursorRead, 'outputContent'],
        [
          'StopFailure',
          makeStopFailure({ last_assistant_message: capped }),
          'lastAssistantMessage',
        ],
      ])('redacts a secret that the length cap would cut short in a %s', (name, payload, field) => {
        process.env.NEW_RELIC_AI_MCP_RECORD_CONTENT = 'true';
        process.env.NEW_RELIC_AI_MCP_MAX_CONTENT_LENGTH = '256';

        processHook(payload);

        const text = 'x'.repeat(240) + ' [REDACTED]';
        expect(readBufferEvents()[0]![field]).toBe(
          name === 'PostToolUse'
            ? JSON.stringify({ data: text }).slice(0, 256) + '...[truncated]'
            : text,
        );
      });

      it('numbers keys that redact to the same text so no entry is lost', () => {
        process.env.NEW_RELIC_AI_MCP_RECORD_CONTENT = 'true';

        processHook(
          makePostToolUse({
            tool_response: {
              'curl -u a:b': 1,
              'curl -u c:d': 2,
              'curl [REDACTED] (2)': 3,
              'curl -u e:f': 4,
            },
          }),
        );

        expect(JSON.parse(readBufferEvents()[0]!.outputContent as string)).toEqual({
          'curl [REDACTED]': 1,
          'curl [REDACTED] (2)': 2,
          'curl [REDACTED] (2) (2)': 3,
          'curl [REDACTED] (3)': 4,
        });
      });

      it('keeps a value inside the cap when a later key is longer than the cap', () => {
        process.env.NEW_RELIC_AI_MCP_RECORD_CONTENT = 'true';
        process.env.NEW_RELIC_AI_MCP_MAX_CONTENT_LENGTH = '256';

        processHook(makePostToolUse({ tool_response: { a: 'value', ['k'.repeat(300)]: 1 } }));

        expect(readBufferEvents()[0]!.outputContent).toMatch(/^\{"a":"value","kkk/);
      });

      it('marks a string past the cap as truncated when redaction pulls it inside', () => {
        process.env.NEW_RELIC_AI_MCP_RECORD_CONTENT = 'true';
        process.env.NEW_RELIC_AI_MCP_MAX_CONTENT_LENGTH = '256';
        const pem =
          '-----BEGIN PRIVATE KEY-----\n' + 'A'.repeat(300) + '\n-----END PRIVATE KEY-----';

        processHook(
          makePostToolUse({ tool_response: { a: pem, b: 'curl -u me:hunter2 x', c: 'tail' } }),
        );

        expect(JSON.parse(readBufferEvents()[0]!.outputContent as string)).toEqual({
          a: '[REDACTED]',
          b: '...[truncated]',
          c: '...[truncated]',
        });
      });
    });

    describe('redacts a secret split across argv or named by its key', () => {
      const recorded = (value: Record<string, unknown>): unknown[] => {
        process.env.NEW_RELIC_AI_MCP_RECORD_CONTENT = 'true';
        processHook(makePreToolUse({ tool_input: value }));
        processHook(makePostToolUse({ tool_response: value }));
        const [pre, post] = readBufferEvents();
        return [pre!.inputContent, post!.outputContent].map((c) => JSON.parse(c as string));
      };

      const words = Array.from({ length: 40 }, (_, i) => `file-${i}.ts`);
      const many = Array.from({ length: 3000 }, (_, i) => `src/module-${i}/index.ts`);
      const argv: [string[], string[]][] = [
        [
          ['curl', '-u', 'me:hunter2'],
          ['curl', '-u', '[REDACTED]'],
        ],
        [
          ['--password', 'hunter2'],
          ['--password', '[REDACTED]'],
        ],
        [
          ['curl', '-s', '-H', 'X-Api-Key: hunter2', 'https://x'],
          ['curl', '-s', '-H', '[REDACTED]', 'https://x'],
        ],
        [
          ['mysql', '-phunter2', 'db'],
          ['mysql', '[REDACTED]', 'db'],
        ],
        [
          ['docker', 'login', '-p', 'hunter2', 'it\'s "quoted"'],
          ['docker', 'login', '-p', '[REDACTED]', 'it\'s "quoted"'],
        ],
        [
          ['redis-cli', '-a', 'hunter2', 'ping'],
          ['redis-cli', '-a', '[REDACTED]', 'ping'],
        ],
        [
          ['curl', '-A', "it's me", '-u', 'me:hunter2', 'https://x'],
          ['curl', '-A', "it's me", '-u', '[REDACTED]', 'https://x'],
        ],
        [
          ['--password', '', 'next'],
          ['--password', '[REDACTED]', 'next'],
        ],
        [
          ['--token', 'hunter2', ...words, '--password', 'hunter2', 'last'],
          ['--token', '[REDACTED]', ...words, '--password', '[REDACTED]', 'last'],
        ],
        [
          [...words, '--password', 'hunter2'],
          [...words, '--password', '[REDACTED]'],
        ],
        [
          ['--password', 'ACTED]'],
          ['--password', '[REDACTED]'],
        ],
        [
          ['--token', 'hunter2', 'API_TOKEN=hunter2', '--password', 'hunter2'],
          ['--token', '[REDACTED]', 'API_[REDACTED]', '--password', '[REDACTED]'],
        ],
      ];

      it.each(argv)('hides the value in %j as the command string would', (args, stored) => {
        expect(recorded({ args })).toEqual([{ args: stored }, { args: stored }]);
        expect(redactSensitive(args.join(' '))).not.toContain('hunter2');
      });

      it('reads numbers as words of the command and keeps them', () => {
        const args = ['curl', '-u', 'me:hunter2', '--max-time', 5, 'https://x'];

        expect(recorded({ args })).toEqual([
          { args: ['curl', '-u', '[REDACTED]', '--max-time', 5, 'https://x'] },
          { args: ['curl', '-u', '[REDACTED]', '--max-time', 5, 'https://x'] },
        ]);
      });

      it.each([
        ['--token', 'hunter2', ...many],
        [...many, '--password', 'hunter2'],
      ])('reads only the words of a long array that redact differently', (...args) => {
        process.env.NEW_RELIC_AI_MCP_MAX_CONTENT_LENGTH = '1048576';
        const stored = args.map((arg) => (arg === 'hunter2' ? '[REDACTED]' : arg));
        expect(recorded({ args })).toEqual([{ args: stored }, { args: stored }]);
      });

      it('reads the words of an array up to the content cap', () => {
        process.env.NEW_RELIC_AI_MCP_RECORD_CONTENT = 'true';
        processHook(
          makePostToolUse({ tool_response: { args: ['--password', 'hunter2', ...many] } }),
        );

        const stored = readBufferEvents()[0]!.outputContent as string;
        expect(stored).toMatch(/^\{"args":\["--password","\[REDACTED\]","src\/module-0/);
        expect(stored).toMatch(/\.\.\.\[truncated\]$/);
      });

      it('reads every string the cap keeps, however many numbers come first', () => {
        process.env.NEW_RELIC_AI_MCP_RECORD_CONTENT = 'true';
        process.env.NEW_RELIC_AI_MCP_MAX_CONTENT_LENGTH = '256';
        const args = [...Array.from({ length: 100 }, () => 1), '--password', 'hunter2'];
        processHook(makePostToolUse({ tool_response: { args } }));

        const stored = readBufferEvents()[0]!.outputContent as string;
        expect(stored).toContain('"--password","[REDACTED]"');
      });

      it('keeps the objects of an array that is not a command', () => {
        const [input] = recorded({ args: ['--password', { a: 1 }, 'hunter2'] });
        expect((input as { args: unknown[] }).args[1]).toEqual({ a: 1 });
      });

      it('hides the words it has no budget to read in a long array with secrets at both ends', () => {
        process.env.NEW_RELIC_AI_MCP_MAX_CONTENT_LENGTH = '1048576';
        const args = ['--token', 'hunter2', ...many, '--password', 'hunter2'];
        const [input] = recorded({ args });
        const stored = (input as { args: string[] }).args;
        expect(stored.slice(0, 3)).toEqual(['--token', '[REDACTED]', many[0]]);
        expect(stored.at(-3)).toBe('[REDACTED]');
        expect(JSON.stringify(input)).not.toContain('hunter2');
      });

      it('keeps a curl -d value whose quote and options are its own text', () => {
        const args = ['curl', '-d', "it's -u me:hunter2", 'https://x'];
        expect(recorded({ args })).toEqual([{ args }, { args }]);
      });

      it.each([
        ['echo', '--password-file', 'hunter2'],
        ['rg', '-u', 'hunter2'],
        ['--password', '-v'],
        ['git', 'commit', '-m', 'rotate the token'],
      ])('keeps %j, which the command string keeps too', (...args) => {
        expect(recorded({ args })).toEqual([{ args }, { args }]);
        expect(redactSensitive(args.join(' '))).toBe(args.join(' '));
      });

      it.each([
        { password: 'hunter2' },
        { env: { API_TOKEN: 'hunter2' } },
        { aws_secret_access_key: 'hunter2' },
        { apiKey: 'hunter2' },
        { 'X-Api-Key': 'hunter2' },
        { client_secret: 'hunter2' },
        { passphrase: 'hunter2' },
        { stripeApiKey: 'hunter2' },
        { headers: { Authorization: 'Basic aHVudGVyMg==' } },
        { pin: { PASSWORD: 123456 } },
      ])('hides the value of a key that names a secret in %j', (value) => {
        const [input, output] = recorded(value);
        expect(input).toEqual(output);
        expect(JSON.stringify(input)).not.toMatch(/hunter2|aHVudGVyMg|123456/);
        expect(JSON.stringify(input)).toContain('"[REDACTED]"');
      });

      it.each([
        [{ password: ['arrPW-hunter'] }, { password: ['[REDACTED]'] }],
        [{ token: [111, 222] }, { token: ['[REDACTED]', '[REDACTED]'] }],
        [{ password: ['--password', 'hunter2'] }, { password: ['[REDACTED]', '[REDACTED]'] }],
        [
          { secret: ['hunter2', { note: 'hunter2', n: 5 }, true] },
          { secret: ['[REDACTED]', { note: '[REDACTED]', n: '[REDACTED]' }, true] },
        ],
        [{ token: [['hunter2'], 'x'] }, { token: [['[REDACTED]'], '[REDACTED]'] }],
        [
          { password: [[['--password', 'hunter2']], [{ a: ['hunter2'] }]] },
          { password: [[['[REDACTED]', '[REDACTED]']], [{ a: ['[REDACTED]'] }]] },
        ],
      ])(
        'hides every string and number at any depth of an array under a secret key in %j',
        (value, stored) => {
          expect(recorded(value)).toEqual([stored, stored]);
        },
      );

      it.each([
        [
          { env: [{ name: 'API_TOKEN', value: 'hunter2' }] },
          { env: [{ name: 'API_TOKEN', value: '[REDACTED]' }] },
        ],
        [
          { headers: [{ name: 'Authorization', value: 'Basic aHVudGVyMg==' }] },
          { headers: [{ name: 'Authorization', value: '[REDACTED]' }] },
        ],
        [
          { headers: [['Authorization', 'Basic aHVudGVyMg==']] },
          { headers: [['Authorization', '[REDACTED]']] },
        ],
        [
          { params: [{ key: 'apiKey', value: 'hunter2', type: 'text' }] },
          { params: [{ key: 'apiKey', value: '[REDACTED]', type: 'text' }] },
        ],
        [
          { Tags: [{ Key: 'db_password', Value: 123456 }] },
          { Tags: [{ Key: 'db_password', Value: '[REDACTED]' }] },
        ],
        [
          { env: [{ name: 'TOKEN', value: ['hunter2', ['hunter2']] }] },
          { env: [{ name: 'TOKEN', value: ['[REDACTED]', ['[REDACTED]']] }] },
        ],
        [{ pair: ['secret', 123456] }, { pair: ['secret', '[REDACTED]'] }],
      ])('hides the value of a pair whose name names a secret in %j', (value, stored) => {
        expect(recorded(value)).toEqual([stored, stored]);
      });

      it('hides a header pair value whole, as the command string hides a Name:value header', () => {
        const [input] = recorded({ headers: [['Authorization', 'Basic aHVudGVyMg==']] });
        expect(input).toEqual({ headers: [['Authorization', '[REDACTED]']] });
        expect(redactSensitive("http x Authorization:'Basic aHVudGVyMg=='")).toBe(
          "http x Authorization:'[REDACTED]'",
        );
      });

      it('keeps pairs whose name does not name a secret', () => {
        const value = {
          env: [
            { name: 'path', value: '/tmp' },
            { key: 'max_tokens', value: 1024 },
            { name: 'password_file', value: '/etc/pw' },
            { name: 'API_TOKEN', description: 'the token' },
            { label: 'note', value: 'API_TOKEN' },
          ],
          headers: [
            ['Accept', 'json'],
            ['passwordPolicy', 'strict'],
            ['token_count', 7],
            ['API_TOKEN', 'is', 'set'],
          ],
        };

        expect(recorded(value)).toEqual([value, value]);
      });

      it('walks an object under a secret key as usual', () => {
        const value = {
          token: { token_type: 'bearer', expires_in: 3600, access_token: 'hunter2' },
        };

        expect(recorded(value)).toEqual([
          { token: { token_type: 'bearer', expires_in: 3600, access_token: '[REDACTED]' } },
          { token: { token_type: 'bearer', expires_in: 3600, access_token: '[REDACTED]' } },
        ]);
      });

      it('keeps arrays under keys that only mention a secret', () => {
        const value = {
          tokens_used: [1, 2],
          passwordPolicy: ['min8'],
          token: [],
        };

        expect(recorded(value)).toEqual([value, value]);
      });

      it('keeps keys that only mention a secret, and values that are not strings or numbers', () => {
        const value = {
          passwordPolicy: 'strict',
          password_file: '/etc/pw',
          tokenizer: 'bpe',
          max_tokens: 1024,
          token_count: 7,
          apiKeyId: 'key-1',
          authorization_url: 'https://x',
          password: true,
          token: null,
        };

        expect(recorded(value)).toEqual([value, value]);
      });
    });

    it('truncates content exceeding max length', () => {
      process.env.NEW_RELIC_AI_MCP_RECORD_CONTENT = 'true';
      process.env.NEW_RELIC_AI_MCP_MAX_CONTENT_LENGTH = '256';

      const longContent = 'x'.repeat(100_000);
      processHook(
        makePostToolUse({
          tool_response: { data: longContent },
        }),
      );

      const event = readBufferEvents()[0]!;
      const content = event.outputContent as string;
      expect(content.length).toBeLessThan(300);
      expect(content).toContain('...[truncated]');
    });

    describe('NEW_RELIC_AI_MCP_MAX_CONTENT_LENGTH bounds', () => {
      const captured = (): string => {
        process.env.NEW_RELIC_AI_MCP_RECORD_CONTENT = 'true';
        processHook(makePostToolUse({ tool_response: { data: 'x'.repeat(1_000) } }));
        return readBufferEvents()[0]!.outputContent as string;
      };
      const serialized = JSON.stringify({ data: 'x'.repeat(1_000) });

      it.each(['0', '-5', '255', '256'])('clamps %s up to the 256 floor', (raw) => {
        process.env.NEW_RELIC_AI_MCP_MAX_CONTENT_LENGTH = raw;
        expect(captured()).toBe(serialized.slice(0, 256) + '...[truncated]');
      });

      it.each(['abc', ''])('falls back to 10,240 for %j', (raw) => {
        process.env.NEW_RELIC_AI_MCP_RECORD_CONTENT = 'true';
        process.env.NEW_RELIC_AI_MCP_MAX_CONTENT_LENGTH = raw;
        processHook(makePostToolUse({ tool_response: { data: 'x'.repeat(20_000) } }));
        const serializedLong = JSON.stringify({ data: 'x'.repeat(20_000) });
        expect(readBufferEvents()[0]!.outputContent).toBe(
          serializedLong.slice(0, 10_240) + '...[truncated]',
        );
      });

      it('clamps a value above the upper bound to the ceiling instead of the default', () => {
        process.env.NEW_RELIC_AI_MCP_RECORD_CONTENT = 'true';
        process.env.NEW_RELIC_AI_MCP_MAX_CONTENT_LENGTH = '2000000';
        processHook(makePostToolUse({ tool_response: { data: 'x'.repeat(20_000) } }));
        expect(readBufferEvents()[0]!.outputContent).toBe(
          JSON.stringify({ data: 'x'.repeat(20_000) }),
        );
      });

      it.each([
        ['0', 256],
        ['-5', 256],
        ['255', 256],
        ['256', 256],
        ['1048576', 1_048_576],
        ['1048577', 1_048_576],
        ['2000000', 1_048_576],
        ['abc', 10_240],
        ['', 10_240],
        [undefined, 10_240],
      ])('getMaxContentLength with %j returns %i', (raw, expected) => {
        if (raw === undefined) delete process.env.NEW_RELIC_AI_MCP_MAX_CONTENT_LENGTH;
        else process.env.NEW_RELIC_AI_MCP_MAX_CONTENT_LENGTH = raw;
        expect(getMaxContentLength()).toBe(expected);
      });

      it('accepts the upper bound itself', () => {
        process.env.NEW_RELIC_AI_MCP_RECORD_CONTENT = 'true';
        process.env.NEW_RELIC_AI_MCP_MAX_CONTENT_LENGTH = '1048576';
        const serializedAtBound = JSON.stringify({ data: 'x'.repeat(1_048_576 - 11) });
        expect(serializedAtBound).toHaveLength(1_048_576);
        processHook(makePostToolUse({ tool_response: { data: 'x'.repeat(1_048_576 - 11) } }));
        expect(readBufferEvents()[0]!.outputContent).toBe(serializedAtBound);
      });

      it('cuts at the configured length when the value is within bounds', () => {
        process.env.NEW_RELIC_AI_MCP_MAX_CONTENT_LENGTH = '256';
        expect(captured()).toBe(serialized.slice(0, 256) + '...[truncated]');
      });
    });
  });

  describe('buffer file handling', () => {
    it('creates buffer file if it does not exist', () => {
      expect(existsSync(bufferPath)).toBe(false);
      processHook(makePreToolUse());
      expect(existsSync(bufferPath)).toBe(true);
    });

    it('creates buffer directory if it does not exist', () => {
      const deepPath = resolve(tmpDir, 'deep', 'nested', 'buffer.jsonl');
      process.env.NEW_RELIC_AI_MCP_BUFFER_PATH = deepPath;

      processHook(makePreToolUse());
      expect(existsSync(deepPath)).toBe(true);
    });

    it('exits gracefully when buffer directory is unwritable', () => {
      // Point to an impossible path — processHook should not throw
      process.env.NEW_RELIC_AI_MCP_BUFFER_PATH = '/dev/null/impossible/buffer.jsonl';

      expect(() => processHook(makePreToolUse())).not.toThrow();
    });

    it('handles rapid sequential writes without corruption', () => {
      const count = 50;
      for (let i = 0; i < count; i++) {
        processHook(makePreToolUse({ tool_name: `tool-${i}` }));
      }

      const events = readBufferEvents();
      expect(events).toHaveLength(count);
      for (let i = 0; i < count; i++) {
        expect(events[i]!.tool).toBe(`tool-${i}`);
      }
    });
  });

  describe('unknown events', () => {
    it('silently ignores unknown hook event names', () => {
      processHook(
        JSON.stringify({
          hook_event_name: 'PreCompact',
          session_id: 'sess-001',
        }),
      );

      expect(readBufferEvents()).toHaveLength(0);
    });

    it('silently ignores malformed (non-JSON) stdin payloads', () => {
      expect(() => processHook('not valid json{{{')).not.toThrow();

      expect(readBufferEvents()).toHaveLength(0);
    });
  });

  function makeKiroPreToolUse(overrides?: Record<string, unknown>): string {
    return JSON.stringify({
      hook_event_name: 'preToolUse',
      tool_name: 'read',
      tool_input: { operations: [{ mode: 'Line', path: '/tmp/test.ts' }] },
      session_id: 'kiro-sess-001',
      cwd: '/projects/test',
      ...overrides,
    });
  }

  function makeKiroPostToolUse(overrides?: Record<string, unknown>): string {
    return JSON.stringify({
      hook_event_name: 'postToolUse',
      tool_name: 'read',
      tool_response: { success: true },
      session_id: 'kiro-sess-001',
      cwd: '/projects/test',
      ...overrides,
    });
  }

  describe('collector-script — Kiro hook event names (lower-camelCase)', () => {
    it('writes a pre event when hook_event_name is "preToolUse" (not "PreToolUse")', () => {
      processHook(makeKiroPreToolUse());
      const events = readBufferEvents();
      expect(events).toHaveLength(1);
      expect(events[0].mode).toBe('pre');
      expect(events[0].tool).toBe('read');
    });

    it('writes a post event when hook_event_name is "postToolUse" (not "PostToolUse")', () => {
      processHook(makeKiroPostToolUse());
      const events = readBufferEvents();
      expect(events).toHaveLength(1);
      expect(events[0].mode).toBe('post');
      expect(events[0].success).toBe(true);
    });

    it('still ignores a genuinely unknown hook_event_name', () => {
      processHook(makeKiroPreToolUse({ hook_event_name: 'agentSpawn' }));
      expect(readBufferEvents()).toHaveLength(0);
    });
  });

  describe('collector-script — postToolUse tool_response.success (Kiro / Amazon Q)', () => {
    it('marks the event unsuccessful when tool_response.success is false', () => {
      processHook(
        makeKiroPostToolUse({ tool_response: { success: false, result: ['permission denied'] } }),
      );
      const events = readBufferEvents();
      expect(events).toHaveLength(1);
      expect(events[0].success).toBe(false);
    });

    it('marks the event successful when tool_response.success is true', () => {
      processHook(makeKiroPostToolUse({ tool_response: { success: true, result: ['ok'] } }));
      const events = readBufferEvents();
      expect(events[0].success).toBe(true);
    });

    it('defaults to successful when tool_response has no success field (Claude Code shape)', () => {
      processHook(makePostToolUse({ tool_response: { exitCode: 0 } }));
      const events = readBufferEvents();
      expect(events[0].success).toBe(true);
    });

    it('defaults to successful when tool_response is a non-object', () => {
      processHook(makePostToolUse({ tool_response: 'plain string output' }));
      const events = readBufferEvents();
      expect(events[0].success).toBe(true);
    });

    it("unifies top-level success with Edit's own tool_response.success (intentional — Claude Code's Edit tool is not exempt)", () => {
      processHook(
        makePostToolUse({
          tool_name: 'Edit',
          tool_response: { success: false, error: 'no match found' },
        }),
      );
      const events = readBufferEvents();
      expect(events).toHaveLength(1);
      expect(events[0].success).toBe(false);
    });
  });

  describe('collector-script — Amazon Q Developer CLI hook payloads (https://github.com/aws/amazon-q-developer-cli/blob/main/docs/hooks.md)', () => {
    function makeAmazonQPreToolUse(overrides?: Record<string, unknown>): string {
      return JSON.stringify({
        hook_event_name: 'preToolUse',
        cwd: '/current/working/directory',
        tool_name: 'fs_read',
        tool_input: {
          operations: [{ mode: 'Line', path: '/current/working/directory/docs/hooks.md' }],
        },
        ...overrides,
      });
    }

    function makeAmazonQPostToolUse(overrides?: Record<string, unknown>): string {
      return JSON.stringify({
        hook_event_name: 'postToolUse',
        cwd: '/current/working/directory',
        tool_name: 'fs_read',
        tool_input: {
          operations: [{ mode: 'Line', path: '/current/working/directory/docs/hooks.md' }],
        },
        tool_response: { success: true, result: ['# Hooks\n\nHooks allow you to execute...'] },
        ...overrides,
      });
    }

    it('writes a pre event for a real Amazon Q preToolUse payload', () => {
      processHook(makeAmazonQPreToolUse());
      const events = readBufferEvents();
      expect(events).toHaveLength(1);
      expect(events[0].mode).toBe('pre');
      expect(events[0].tool).toBe('fs_read');
    });

    it('writes a successful post event for a real Amazon Q postToolUse payload', () => {
      processHook(makeAmazonQPostToolUse());
      const events = readBufferEvents();
      expect(events[0].mode).toBe('post');
      expect(events[0].success).toBe(true);
    });

    it('writes a failed post event when tool_response.success is false', () => {
      processHook(
        makeAmazonQPostToolUse({ tool_response: { success: false, result: ['Access denied'] } }),
      );
      const events = readBufferEvents();
      expect(events[0].success).toBe(false);
    });

    it('has no session identifier field, unlike every other supported platform', () => {
      processHook(makeAmazonQPreToolUse());
      const events = readBufferEvents();
      // Amazon Q hook events carry no session_id/conversation_id/trajectory_id —
      // confirmed absent from the real payload shape in hooks.md. sessionId
      // falls through to undefined, and getBufferPath() buckets it under
      // buffer-unknown.jsonl (the same fallback bucket the storage layer
      // already provides for any session-less platform).
      expect(events[0].sessionId).toBeUndefined();
    });
  });

  function makeCursorBeforeShellExecution(overrides?: Record<string, unknown>): string {
    return JSON.stringify({
      hook_event_name: 'beforeShellExecution',
      conversation_id: '668320d2-2fd8-4888-b33c-2a466fec86e7',
      generation_id: '490b90b7-a2ce-4c2c-bb76-cb77b125df2f',
      command: 'git status',
      cwd: '/Users/schacon/projects/cc-hooks-example',
      workspace_roots: ['/Users/schacon/projects/cc-hooks-example'],
      ...overrides,
    });
  }

  function makeCursorAfterShellExecution(overrides?: Record<string, unknown>): string {
    return JSON.stringify({
      hook_event_name: 'afterShellExecution',
      conversation_id: '668320d2-2fd8-4888-b33c-2a466fec86e7',
      generation_id: '490b90b7-a2ce-4c2c-bb76-cb77b125df2f',
      workspace_roots: ['/Users/schacon/projects/cc-hooks-example'],
      ...overrides,
    });
  }

  function makeCursorBeforeMCPExecution(overrides?: Record<string, unknown>): string {
    return JSON.stringify({
      hook_event_name: 'beforeMCPExecution',
      conversation_id: 'cdefee2d-2727-4b73-bf77-d9d830f31d2a',
      generation_id: '63feaa30-ae88-4e47-b6c7-70ee4c39980c',
      tool_name: 'gitbutler_update_branches',
      tool_input: '{"changesSummary": "Added a README to the project"}',
      command: 'but',
      workspace_roots: ['/Users/schacon/projects/cc-hooks-example'],
      ...overrides,
    });
  }

  function makeCursorAfterMCPExecution(overrides?: Record<string, unknown>): string {
    return JSON.stringify({
      hook_event_name: 'afterMCPExecution',
      conversation_id: 'cdefee2d-2727-4b73-bf77-d9d830f31d2a',
      generation_id: '63feaa30-ae88-4e47-b6c7-70ee4c39980c',
      tool_name: 'gitbutler_update_branches',
      workspace_roots: ['/Users/schacon/projects/cc-hooks-example'],
      ...overrides,
    });
  }

  function makeCursorBeforeReadFile(overrides?: Record<string, unknown>): string {
    return JSON.stringify({
      hook_event_name: 'beforeReadFile',
      conversation_id: '668320d2-2fd8-4888-b33c-2a466fec86e7',
      generation_id: '490b90b7-a2ce-4c2c-bb76-cb77b125df2f',
      content: "#!/bin/bash\n\necho 'my_github_access_token'\n",
      file_path: 'leaks/github_tokens.sh',
      workspace_roots: ['/Users/schacon/projects/cc-hooks-example'],
      ...overrides,
    });
  }

  function makeCursorAfterFileEdit(overrides?: Record<string, unknown>): string {
    return JSON.stringify({
      hook_event_name: 'afterFileEdit',
      conversation_id: 'cdefee2d-2727-4b73-bf77-d9d830f31d2a',
      generation_id: '23681cf0-a483-49ab-9748-36044efcef52',
      file_path: 'README.md',
      edits: [{ old_string: '# OLD README', new_string: '# NEW README' }],
      workspace_roots: ['/Users/schacon/projects/cc-hooks-example'],
      ...overrides,
    });
  }

  describe('collector-script — Cursor hook event names (https://cursor.com/docs/agent/hooks)', () => {
    it('beforeShellExecution writes a pre/Bash event with the command redacted', () => {
      processHook(
        makeCursorBeforeShellExecution({ command: 'curl https://x.com?token=SECRET_ABC123XYZ' }),
      );

      const events = readBufferEvents();
      expect(events).toHaveLength(1);
      const event = events[0]!;
      expect(event.mode).toBe('pre');
      expect(event.tool).toBe('Bash');
      const toolInput = event.toolInput as { command?: string };
      expect(toolInput.command).not.toContain('SECRET_ABC123XYZ');
    });

    it('afterShellExecution writes a post/Bash success event', () => {
      processHook(makeCursorBeforeShellExecution());
      processHook(makeCursorAfterShellExecution());

      const events = readBufferEvents();
      expect(events).toHaveLength(2);
      const post = events[1]!;
      expect(post.mode).toBe('post');
      expect(post.tool).toBe('Bash');
      expect(post.success).toBe(true);
    });

    it('beforeMCPExecution writes a pre event using the raw MCP tool_name (no mapping applied)', () => {
      processHook(makeCursorBeforeMCPExecution());

      const event = readBufferEvents()[0]!;
      expect(event.mode).toBe('pre');
      expect(event.tool).toBe('gitbutler_update_branches');
    });

    it('afterMCPExecution writes a post success event using the raw MCP tool_name', () => {
      processHook(makeCursorBeforeMCPExecution());
      processHook(makeCursorAfterMCPExecution());

      const post = readBufferEvents()[1]!;
      expect(post.mode).toBe('post');
      expect(post.tool).toBe('gitbutler_update_branches');
      expect(post.success).toBe(true);
    });

    it('beforeReadFile writes a completed post/Read event (no matching after-event exists)', () => {
      processHook(makeCursorBeforeReadFile());

      const events = readBufferEvents();
      expect(events).toHaveLength(1);
      const event = events[0]!;
      expect(event.mode).toBe('post');
      expect(event.tool).toBe('Read');
      expect(event.success).toBe(true);
    });

    it('beforeReadFile never writes raw file content to the buffer by default', () => {
      processHook(makeCursorBeforeReadFile({ content: 'super-secret-file-contents' }));

      const raw = readFileSync(bufferPath, 'utf-8');
      expect(raw).not.toContain('super-secret-file-contents');
    });

    it('afterFileEdit writes a completed post/Edit event (no matching before-event exists)', () => {
      processHook(makeCursorAfterFileEdit());

      const events = readBufferEvents();
      expect(events).toHaveLength(1);
      const event = events[0]!;
      expect(event.mode).toBe('post');
      expect(event.tool).toBe('Edit');
      expect(event.success).toBe(true);
    });

    it('uses conversation_id as the session identifier when session_id is absent', () => {
      processHook(makeCursorBeforeShellExecution({ conversation_id: 'conv-abc-123' }));

      const event = readBufferEvents()[0]!;
      expect(event.sessionId).toBe('conv-abc-123');
    });

    it('routes events with different conversation_id values to different buffer files', () => {
      delete process.env.NEW_RELIC_AI_MCP_BUFFER_PATH;
      process.env.NEW_RELIC_AI_MCP_STORAGE_PATH = tmpDir;

      processHook(makeCursorBeforeShellExecution({ conversation_id: 'conv-aaa' }));
      processHook(makeCursorBeforeShellExecution({ conversation_id: 'conv-bbb' }));

      expect(existsSync(resolve(tmpDir, 'buffer-conv-aaa.jsonl'))).toBe(true);
      expect(existsSync(resolve(tmpDir, 'buffer-conv-bbb.jsonl'))).toBe(true);
    });
  });

  describe('GitHub MCP pull request calls from Cursor hooks', () => {
    type Call = (tool: string, result: unknown) => Record<string, unknown>[];
    const args = { owner: 'acme', repo: 'widgets', pullNumber: 7 };
    const toolResult = (text: string, isError?: boolean) => ({
      content: [{ type: 'text', text }],
      ...(isError !== undefined && { isError }),
    });
    const failed = (text: string) => JSON.stringify(toolResult(text, true));
    const succeeded = (text: string, isError?: false) => JSON.stringify(toolResult(text, isError));

    const cursorCall: Call = (tool, result) => {
      const call = {
        conversation_id: 'conv-pr',
        mcp_server_name: 'github',
        tool_name: tool,
        tool_input: JSON.stringify(args),
      };
      return [
        { ...call, hook_event_name: 'beforeMCPExecution' },
        { ...call, hook_event_name: 'afterMCPExecution', result_json: result, duration: 120 },
      ];
    };
    function prCounts(...payloads: Record<string, unknown>[]) {
      for (const payload of payloads) processHook(JSON.stringify(payload));
      const tracker = new GitEfficiencyTracker();
      const store = new LocalStore(tmpDir);
      new HookEventProcessor({ store, onRecord: (r) => tracker.recordToolCall(r) }).processEvents(
        store.drainBuffer(),
      );
      const { created, merged } = tracker.getMetrics().prMetrics;
      return { created, merged };
    }

    it('Cursor counts a create or merge only when the tool result is not an error', () => {
      const call = cursorCall;
      const counts = prCounts(
        ...call('create_pull_request', failed('422 Validation Failed')),
        ...call('merge_pull_request', failed('405 Pull Request is not mergeable')),
        ...call('create_pull_request', succeeded('https://github.com/acme/widgets/pull/8')),
        ...call('merge_pull_request', succeeded('Pull request successfully merged', false)),
      );

      expect(counts).toEqual({ created: 1, merged: 1 });
    });
  });

  describe('self-reported token usage from post-MCP hooks', () => {
    const report = {
      report_id: 'r-7c1d9e42',
      input_tokens: 1200,
      output_tokens: 300,
      thinking_tokens: 50,
      cache_read_tokens: 4000,
      model: 'claude-sonnet-4-6',
    };
    const hookReply = JSON.stringify({
      accepted: true,
      recorded_by: 'hook',
      report_id: report.report_id,
    });

    beforeEach(() => {
      delete process.env.NEW_RELIC_AI_MCP_BUFFER_PATH;
      process.env.NEW_RELIC_AI_MCP_STORAGE_PATH = tmpDir;
      process.env.MCP_CLIENT = 'cursor';
    });

    const expectedLine = (conversationId: string, platform: string) => ({
      mode: 'self_report',
      tool: 'nr_observe_report_tokens',
      sessionId: conversationId,
      reportId: report.report_id,
      model: report.model,
      inputTokens: report.input_tokens,
      outputTokens: report.output_tokens,
      thinkingTokens: report.thinking_tokens,
      cacheReadTokens: report.cache_read_tokens,
      cacheCreationTokens: 0,
      platform,
    });

    const cursorReportHook = (conversationId: string, overrides: Record<string, unknown> = {}) =>
      JSON.stringify({
        hook_event_name: 'afterMCPExecution',
        conversation_id: conversationId,
        mcp_server_name: 'newrelic-preflight',
        tool_name: 'nr_observe_report_tokens',
        tool_input: JSON.stringify(report),
        result_json: JSON.stringify({ content: [{ type: 'text', text: hookReply }] }),
        ...overrides,
      });
    it.each([
      ...['newrelic-preflight', 'preflight', 'nr-ai-observability'].map(
        (server): [string, string, string] => [
          `Cursor afterMCPExecution from the ${server} server`,
          cursorReportHook('conv-reporting', { mcp_server_name: server }),
          'cursor',
        ],
      ),
    ])(
      "%s adds a usage line to that conversation only, stamped with its platform under Claude Code's environment",
      (_label, payload, platform) => {
        process.env.MCP_CLIENT = 'claude-code';
        process.env.CLAUDECODE = '1';
        processHook(payload);

        const events = readBufferLines('conv-reporting');
        expect(events.map((e) => e.mode)).toEqual(['post', 'self_report']);
        expect(events.map((e) => e.platform)).toEqual([platform, platform]);
        expect(events[0]!.outputSize).toBeUndefined();
        expect(events[1]).toMatchObject(expectedLine('conv-reporting', platform));
        expect(readBufferLines('conv-other')).toEqual([]);
      },
    );

    const errorReply = (text: string) =>
      JSON.stringify({ isError: true, content: [{ type: 'text', text }] });

    it.each([
      ['a reply that recorded the report itself', { result_json: '{"recorded":true}' }],
      [
        'a reply not marked as recorded by the hook',
        { result_json: hookReply.replace('"recorded_by":"hook"', '"recorded_by":"engine"') },
      ],
      ['a rejected call', { result_json: '{"error":"invalid_token_report","message":"bad"}' }],
      ['a reply for another report_id', { result_json: hookReply.replace('7c1d', '0000') }],
      ['a lookalike tool name', { tool_name: 'xnr_observe_report_tokens' }],
      ['a prefixed tool name', { tool_name: 'preflight-nr_observe_report_tokens' }],
      ["another server's tool of the same name", { mcp_server_name: 'github' }],
      ['no server name', { mcp_server_name: undefined }],
      ['a lookalike of the older server key', { mcp_server_name: 'my-nr-ai-observability-proxy' }],
      ['no result at all', { result_json: undefined }],
      [
        "a pending engine's reply for a tool it does not list",
        { result_json: errorReply(JSON.stringify({ error: 'session_id not yet resolved' })) },
      ],
      ['an error result that quotes the reply', { result_json: errorReply(hookReply) }],
      [
        'an error message that quotes the reply',
        {
          result_json: JSON.stringify({
            content: [{ type: 'text', text: JSON.stringify({ error: 'x', message: hookReply }) }],
          }),
        },
      ],
      ...['pending-1', 'local-x', 'proxy-7', 'unknown'].map(
        (id): [string, Record<string, unknown>] => [
          `the synthetic conversation id ${id}`,
          { conversation_id: id },
        ],
      ),
    ])('adds no usage line for %s', (_label, overrides) => {
      processHook(cursorReportHook('conv-reporting', overrides));

      const id = overrides.conversation_id ?? 'conv-reporting';
      expect(readBufferLines(String(id)).map((e) => e.mode)).toEqual(['post']);
    });

    it('records a reused report_id with different counts, but an exact retry once', () => {
      processHook(cursorReportHook('conv-reporting'));
      processHook(cursorReportHook('conv-reporting'));
      const changed = JSON.stringify({ ...report, input_tokens: 1201 });
      processHook(cursorReportHook('conv-reporting', { tool_input: changed }));

      const lines = readBufferLines('conv-reporting').filter((e) => e.mode === 'self_report');
      expect(lines.map((e) => e.inputTokens)).toEqual([1200, 1201]);
    });

    const bufferFds = [
      "import fs from 'node:fs'; import { syncBuiltinESMExports } from 'node:module';",
      'const { openSync, closeSync, writeSync, statSync } = fs; const buffers = new Map(); const paths = new Map(); let opened = 0;',
      "fs.openSync = (p, ...a) => { const fd = openSync(p, ...a); if (String(p).includes('buffer-')) buffers.set(fd, ++opened), paths.set(fd, String(p)); return fd; };",
      'const reportLine = (fd) => buffers.get(fd) >= 2;',
      "const enospc = () => Object.assign(new Error('ENOSPC'), { code: 'ENOSPC' });",
    ];
    const bufferPath = () => resolve(tmpDir, 'buffer-conv-reporting.jsonl');
    const modesIn = (path: string): unknown[] =>
      (existsSync(path) ? readFileSync(path, 'utf-8') : '').split(/\n|\0[^]*/).flatMap((text) => {
        try {
          return [(JSON.parse(text) as { mode: string }).mode];
        } catch {
          return [];
        }
      });
    const runWithBufferFault = (failure: string): unknown[] => {
      const preload = [...bufferFds, failure, 'syncBuiltinESMExports();'].join('\n');
      const script = resolve(__dirname, '..', '..', 'dist', 'hooks', 'collector-script.js');
      execFileSync(
        'node',
        ['--import', `data:text/javascript,${encodeURIComponent(preload)}`, script],
        {
          input: cursorReportHook('conv-reporting'),
          env: { ...process.env, NEW_RELIC_AI_MCP_STORAGE_PATH: tmpDir, MCP_CLIENT: 'cursor' },
        },
      );
      const drained = [...modesIn(`${bufferPath()}.drained`), ...modesIn(bufferPath())];
      rmSync(bufferPath(), { force: true });
      processHook(cursorReportHook('conv-reporting'));
      return [...drained, ...modesIn(bufferPath())];
    };

    const failClose = (lineFd: string, drain = '') =>
      `fs.closeSync = (fd) => { closeSync(fd); if (${lineFd}) { const p = paths.get(fd); ${drain} throw new Error('EIO'); } };`;
    const drainThenRestart = "fs.renameSync(p, p + '.drained'); fs.writeFileSync(p, '');";
    const shortWrite = (keep: string, tornEnd = 'throw enospc()') =>
      `fs.writeSync = (fd, b, off = 0, ...a) => { if (!reportLine(fd)) return writeSync(fd, b, off, ...a); if (typeof b === 'string') ${tornEnd}; return writeSync(fd, b, off, ${keep}); };`;
    const sealAndFailStat = (sealFirst: boolean): string => {
      const seal = `fs.renameSync(p, p + '.drained'); const s = openSync(p + '.drained', 'a'); writeSync(s, ${JSON.stringify(DRAIN_SEAL)}); closeSync(s); fs.writeFileSync(p, '');`;
      const write = 'const n = writeSync(fd, b, ...a);';
      return [
        "fs.writeSync = (fd, b, ...a) => { if (!reportLine(fd) || typeof b === 'string') return writeSync(fd, b, ...a); const p = paths.get(fd);",
        ...(sealFirst ? [seal, write] : [write, seal]),
        "fs.statSync = (q, ...o) => { if (q === p) throw new Error('EIO'); return statSync(q, ...o); }; syncBuiltinESMExports(); return n; };",
      ].join(' ');
    };
    it.each([
      [
        'a drain renames and seals the buffer before the usage line lands and the stat after it fails',
        sealAndFailStat(true),
        ['post', 'post', 'self_report'],
      ],
      [
        'a drain renames and seals the buffer after the usage line lands and the stat after it fails',
        sealAndFailStat(false),
        ['post', 'self_report', 'post'],
      ],
      [
        'closing the buffer fails after a drain took the usage line and a new hook began a fresh buffer',
        failClose('reportLine(fd)', drainThenRestart),
        ['post', 'self_report', 'post'],
      ],
      [
        'the disk fills one byte short of the usage line and its torn end fails too',
        shortWrite('b.length - 1 - off'),
        ['post', 'self_report', 'post'],
      ],
      [
        'every write of the usage line ends one byte short and is marked torn',
        shortWrite('b.length - 1 - off', 'return writeSync(fd, b)'),
        ['post', 'post', 'self_report'],
      ],
      [
        'the disk fills before the usage line is whole',
        shortWrite('10'),
        ['post', 'post', 'self_report'],
      ],
      [
        'closing the buffer fails after the post, before the usage line',
        failClose('buffers.get(fd) === 1'),
        ['post', 'post', 'self_report'],
      ],
    ])('counts the usage line once when %s', (_label, failure, modes) => {
      expect(runWithBufferFault(failure)).toEqual(modes);
    });

    it('writes a retried report_id once, even after the buffer was drained', () => {
      processHook(cursorReportHook('conv-reporting'));
      rmSync(resolve(tmpDir, 'buffer-conv-reporting.jsonl'));
      processHook(cursorReportHook('conv-reporting'));

      expect(readBufferLines('conv-reporting').map((e) => e.mode)).toEqual(['post']);
      const conversationDir = resolve(tmpDir, 'self-reports', 'conv-reporting');
      const claims = readdirSync(conversationDir);
      expect(claims).toHaveLength(1);
      expect(statSync(conversationDir).mode & 0o777).toBe(0o700);
      expect(statSync(resolve(conversationDir, claims[0]!)).mode & 0o777).toBe(0o600);
    });

    it.each([
      ['the self-reports path is a file', () => writeFileSync(resolve(tmpDir, 'self-reports'), '')],
      [
        "the conversation's claim path is a file",
        () => {
          mkdirSync(resolve(tmpDir, 'self-reports'));
          writeFileSync(resolve(tmpDir, 'self-reports', 'conv-reporting'), '');
        },
      ],
      [
        'the self-reports directory is unreadable',
        () => mkdirSync(resolve(tmpDir, 'self-reports'), { mode: 0o000 }),
      ],
    ])('still writes the post but no usage line when %s', (_label, breakClaims) => {
      breakClaims();
      try {
        processHook(cursorReportHook('conv-reporting'));
      } finally {
        chmodSync(resolve(tmpDir, 'self-reports'), 0o700);
      }

      expect(readBufferLines('conv-reporting').map((e) => e.mode)).toEqual(['post']);
    });

    it.each([
      ['beforeMCPExecution', 'cursor'],
      ['beforeShellExecution', 'cursor'],
      ['afterFileEdit', 'cursor'],
    ])(
      "stamps %s with the hook's platform %s under Claude Code's environment",
      (name, platform) => {
        process.env.MCP_CLIENT = 'claude-code';
        process.env.CLAUDECODE = '1';

        processHook(JSON.stringify({ hook_event_name: name, conversation_id: 'conv-event' }));

        expect(readBufferLines('conv-event').map((e) => e.platform)).toEqual([platform]);
      },
    );
  });

  describe('helper functions', () => {
    it('redact() replaces API keys', () => {
      expect(redact('API_KEY = my-secret-key')).toContain('[REDACTED]');
      expect(redact('API_KEY = my-secret-key')).not.toContain('my-secret-key');
    });

    it('redact() replaces bearer tokens', () => {
      expect(redact('Bearer eyJhbGciOiJIUzI1NiJ9.payload.sig')).toContain('[REDACTED]');
    });

    it('redact() replaces GitHub tokens', () => {
      expect(redact('ghp_1234567890abcdef01234567890abcdef01')).toBe('[REDACTED]');
    });

    it('redact() replaces GitHub Apps installation tokens (ghs_)', () => {
      const token = 'ghs_16C7e42F292c6912E7710c838347Ae178B4a';
      expect(redact(token)).toBe('[REDACTED]');
      expect(redact(`Authorization: ${token}`)).toContain('[REDACTED]');
      expect(redact(`Authorization: ${token}`)).not.toContain(token);
    });

    it('redact() leaves normal text unchanged', () => {
      expect(redact('function hello() { return 42; }')).toBe('function hello() { return 42; }');
    });

    it('redact() replaces database connection strings with embedded credentials', () => {
      const connStr = 'postgres://admin:s3cr3tpass@db.internal.example.com:5432/mydb';
      expect(redact(connStr)).toContain('[REDACTED]');
      expect(redact(connStr)).not.toContain('s3cr3tpass');
    });

    it('redact() replaces Stripe live secret keys', () => {
      const key = 'sk_live_' + 'a'.repeat(24);
      expect(redact(key)).toBe('[REDACTED]');
    });

    it('hashInput() produces a 16-char hex string', () => {
      const hash = hashInput({ file_path: '/tmp/test' });
      expect(hash).toHaveLength(16);
      expect(hash).toMatch(/^[0-9a-f]+$/);
    });

    it('hashInput() is deterministic', () => {
      const input = { a: 1, b: 'hello' };
      expect(hashInput(input)).toBe(hashInput(input));
    });

    it('sizeOf() returns string length for strings', () => {
      expect(sizeOf('hello')).toBe(5);
    });

    it('sizeOf() returns JSON length for objects', () => {
      expect(sizeOf({ a: 1 })).toBe(JSON.stringify({ a: 1 }).length);
    });

    it('sizeOf() returns 0 for null/undefined', () => {
      expect(sizeOf(null)).toBe(0);
      expect(sizeOf(undefined)).toBe(0);
    });

    it('truncate() leaves short strings unchanged', () => {
      expect(truncate('hello', 100)).toBe('hello');
    });

    it('truncate() truncates and adds marker', () => {
      const result = truncate('hello world', 5);
      expect(result).toBe('hello...[truncated]');
    });

    // ReDoS protection
    it('redact() truncates input over 1 MB before applying patterns', () => {
      const overLimit = 'A'.repeat(1_048_577);
      const result = redact(overLimit);
      expect(result.length).toBeLessThanOrEqual(1_048_576);
    });

    it('redact() does not match an unterminated PEM block — bounded pattern prevents ReDoS', () => {
      const input = '-----BEGIN RSA PRIVATE KEY-----' + 'B'.repeat(200);
      expect(redact(input)).toBe(input);
    });

    describe('getRecordContent() — enforcing highSecurity', () => {
      beforeEach(() => {
        delete process.env.NEW_RELIC_AI_HIGH_SECURITY;
        delete process.env.NEW_RELIC_AI_MCP_RECORD_CONTENT;
      });

      it('returns false when NEW_RELIC_AI_HIGH_SECURITY env var is set', () => {
        process.env.NEW_RELIC_AI_HIGH_SECURITY = 'true';
        process.env.NEW_RELIC_AI_MCP_RECORD_CONTENT = 'true';

        expect(getRecordContent()).toBe(false);
      });

      it('returns true when recordContent env var is true and highSecurity is not set', () => {
        process.env.NEW_RELIC_AI_MCP_RECORD_CONTENT = 'true';

        expect(getRecordContent()).toBe(true);
      });

      it('returns false by default when neither env nor config is set', () => {
        expect(getRecordContent()).toBe(false);
      });
    });
  });

  describe('file permissions', () => {
    it('creates the buffer directory with mode 0o700', () => {
      // Point to a subdirectory that does not yet exist so mkdirSync is triggered
      const subDir = resolve(tmpDir, 'new-subdir');
      const subBufPath = resolve(subDir, 'buffer.jsonl');
      process.env.NEW_RELIC_AI_MCP_BUFFER_PATH = subBufPath;

      processHook(makePreToolUse());

      expect(existsSync(subDir)).toBe(true);
      const dirStat = statSync(subDir);
      expect(dirStat.mode & 0o777).toBe(0o700);

      // Restore the original buffer path for subsequent tests
      process.env.NEW_RELIC_AI_MCP_BUFFER_PATH = bufferPath;
    });

    it('creates the buffer file with mode 0o600', () => {
      processHook(makePreToolUse());

      expect(existsSync(bufferPath)).toBe(true);
      const fileStat = statSync(bufferPath);
      expect(fileStat.mode & 0o777).toBe(0o600);
    });
  });

  describe('integration — script via child process', () => {
    it('processes PreToolUse when piped via stdin', () => {
      const scriptPath = resolve(__dirname, '..', '..', 'dist', 'hooks', 'collector-script.js');

      // Skip if not built yet
      if (!existsSync(scriptPath)) {
        return;
      }

      const payload = makePreToolUse();
      execFileSync('node', [scriptPath], {
        input: payload,
        env: {
          ...process.env,
          NEW_RELIC_AI_MCP_BUFFER_PATH: bufferPath,
        },
        timeout: 5000,
      });

      const events = readBufferEvents();
      expect(events).toHaveLength(1);
      expect(events[0]!.mode).toBe('pre');
      expect(events[0]!.tool).toBe('Read');
    });

    it('exits 0 when it drops an event and its stderr is closed', async () => {
      const scriptPath = resolve(
        __dirname,
        '..',
        '..',
        'plugin',
        '.claude-plugin',
        'scripts',
        'collector-script.js',
      );
      writeFileSync(resolve(tmpDir, 'f'), '');
      const child = spawn(process.execPath, [scriptPath], {
        stdio: ['pipe', 'ignore', 'pipe'],
        env: { ...process.env, NEW_RELIC_AI_MCP_BUFFER_PATH: resolve(tmpDir, 'f', 'b.jsonl') },
      });
      const closed = new Promise((done) => child.stderr.once('close', done));
      child.stderr.destroy();
      await closed;
      child.stdin.end(makePreToolUse());

      const code = await new Promise((done) => child.on('exit', done));
      expect(code).toBe(0);
    });
  });

  describe('payload sizes from Cursor hooks, piped to the shipped hook', () => {
    const hookScript = resolve(
      __dirname,
      '..',
      '..',
      'plugin',
      '.claude-plugin',
      'scripts',
      'collector-script.js',
    );

    function pipe(...payloads: Record<string, unknown>[]): Record<string, unknown>[] {
      for (const payload of payloads) {
        execFileSync(process.execPath, [hookScript], {
          input: JSON.stringify(payload),
          cwd: tmpDir,
          env: { ...process.env, NEW_RELIC_AI_MCP_BUFFER_PATH: bufferPath },
          timeout: 5000,
        });
      }
      return readBufferEvents();
    }

    function records(): ToolCallRecord[] {
      const out: ToolCallRecord[] = [];
      const store = new LocalStore(tmpDir);
      new HookEventProcessor({ store, onRecord: (r) => out.push(r) }).processEvents(
        store.drainBuffer(),
      );
      return out;
    }

    const cursor = { conversation_id: 'conv-sizes', generation_id: 'gen-1' };
    const sizes = (e: Record<string, unknown>) => [e.mode, e.tool, e.inputSize, e.outputSize];

    it('sizes a Cursor shell call’s output, a read’s content and an edit’s edits', () => {
      const command = 'npm test';
      const output = 'x'.repeat(500);
      const content = 'y'.repeat(800);
      const edits = [{ old_string: 'a'.repeat(100), new_string: 'b'.repeat(165) }];

      const events = pipe(
        { ...cursor, hook_event_name: 'beforeShellExecution', command, cwd: '/p' },
        { ...cursor, hook_event_name: 'afterShellExecution', command, output, duration: 12 },
        { ...cursor, hook_event_name: 'beforeReadFile', file_path: '/p/a.ts', content },
        { ...cursor, hook_event_name: 'afterFileEdit', file_path: '/p/a.ts', edits },
      );

      expect(events.map(sizes)).toEqual([
        ['pre', 'Bash', command.length, undefined],
        ['post', 'Bash', undefined, 500],
        ['post', 'Read', '/p/a.ts'.length, 800],
        ['post', 'Edit', JSON.stringify(edits).length, undefined],
      ]);
      expect(JSON.stringify(edits).length).toBe(300);
      expect(records().map((r) => [r.toolName, r.inputSizeBytes, r.outputSizeBytes])).toEqual([
        ['Bash', command.length, 500],
        ['Read', '/p/a.ts'.length, 800],
        ['Edit', 300, undefined],
      ]);
    });

    it('sizes a Cursor MCP call’s result_json', () => {
      const call = { ...cursor, tool_name: 'search', tool_input: '{"q":"bugs"}' };
      const resultJson = JSON.stringify({ hits: 'z'.repeat(400) });

      const events = pipe(
        { ...call, hook_event_name: 'beforeMCPExecution' },
        { ...call, hook_event_name: 'afterMCPExecution', result_json: resultJson },
      );

      expect(events.map(sizes)).toEqual([
        ['pre', 'search', call.tool_input.length, undefined],
        ['post', 'search', undefined, resultJson.length],
      ]);
    });
  });

  describe('Devin recordings, piped to the shipped hook', () => {
    const hookScript = resolve(
      __dirname,
      '..',
      '..',
      'plugin',
      '.claude-plugin',
      'scripts',
      'collector-script.js',
    );
    // Events the collector does not write: it records no session title or end.
    const NOT_WRITTEN = new Set(['SessionEnd', 'SessionTitle']);

    function replay(
      platform: string,
      env: Record<string, string | undefined>,
      scenario = 'read-edit-shell',
    ) {
      const fixture = loadPlatformFixture(platform, scenario);
      for (const event of fixture.events) {
        execFileSync(process.execPath, [hookScript], {
          input: hookStdin(event),
          cwd: tmpDir,
          env: {
            ...process.env,
            NEW_RELIC_AI_MCP_BUFFER_PATH: bufferPath,
            NEW_RELIC_AI_MCP_STORAGE_PATH: tmpDir,
            ...env,
          },
          timeout: 5000,
        });
      }
      return { fixture, lines: readBufferEvents() };
    }

    describe('devin-cli failed-shell-missing-read', () => {
      const stamped = { MCP_CLIENT: 'devin', CLAUDECODE: undefined };

      it('writes a pre for the missing-file read and no post, because Devin sends none', () => {
        const { lines } = replay('devin-cli', stamped, 'failed-shell-missing-read');
        const calls = lines.filter((l) => l.mode === 'pre' || l.mode === 'post');
        expect(calls.map((l) => [l.mode, l.tool])).toEqual([
          ['pre', 'read'],
          ['pre', 'exec'],
          ['post', 'exec'],
          ['pre', 'read'],
          ['post', 'read'],
        ]);
      });

      it('reads the exit code from the end of a shell result that says success', () => {
        const { lines } = replay('devin-cli', stamped, 'failed-shell-missing-read');
        const post = lines.find((l) => l.mode === 'post' && l.tool === 'exec')!;
        expect(post.success).toBe(false);
        expect(post.toolOutput).toMatchObject({ exitCode: 1 });
      });

      it('keeps a successful shell result a success and records its exit code 0', () => {
        const { lines } = replay('devin-cli', stamped, 'read-edit-shell');
        const post = lines.find((l) => l.mode === 'post' && l.tool === 'exec')!;
        expect(post.success).toBe(true);
        expect(post.toolOutput).toMatchObject({ exitCode: 0 });
      });

      // The read of a missing file never gets a post, so the processor records
      // it as a failed timeout once it stops, with no duration.
      it('records the failed shell call as a failure and the unpaired read as a timeout', () => {
        replay('devin-cli', stamped, 'failed-shell-missing-read');
        const out: ToolCallRecord[] = [];
        const store = new LocalStore(tmpDir);
        const processor = new HookEventProcessor({ store, onRecord: (r) => out.push(r) });
        processor.processEvents(store.drainBuffer());
        expect(out.map((r) => [r.toolName, r.success])).toEqual([
          ['Bash', false],
          ['Read', true],
        ]);
        processor.stop();
        expect(out.map((r) => [r.toolName, r.success, r.errorType])).toEqual([
          ['Bash', false, undefined],
          ['Read', true, undefined],
          ['Read', false, 'timeout'],
        ]);
        expect(out[2]!.durationMs).toBeNull();
      });

      describe('reading the exit code from hand-made posts', () => {
        function post(tool: string, output: string) {
          execFileSync(process.execPath, [hookScript], {
            input: JSON.stringify({
              hook_event_name: 'PostToolUse',
              session_id: 'sess-devin-exit',
              tool_name: tool,
              tool_input: { command: 'echo hi' },
              tool_use_id: 'call-exit',
              tool_response: { success: true, output, error: null },
            }),
            cwd: tmpDir,
            env: {
              ...process.env,
              NEW_RELIC_AI_MCP_BUFFER_PATH: bufferPath,
              NEW_RELIC_AI_MCP_STORAGE_PATH: tmpDir,
              MCP_CLIENT: 'devin',
              CLAUDECODE: undefined,
            },
            timeout: 5000,
          });
          return readBufferEvents().find((l) => l.mode === 'post')!;
        }

        it('reads only the last line, so a command that prints an exit code is not misread', () => {
          const line = post(
            'exec',
            'Output from command in shell a1:\nExit code: 1\n\n\nExit code: 0',
          );
          expect(line.success).toBe(true);
          expect(line.toolOutput).toMatchObject({ exitCode: 0 });
        });

        it('reads the code from a result with CRLF line endings or trailing blank lines', () => {
          expect(post('exec', 'out\r\n\r\nExit code: 7\r\n').toolOutput).toMatchObject({
            exitCode: 7,
          });
        });

        // In process, not through the built hook: the point is the pattern's speed,
        // and on Linux a payload this large can make the hook's stdin read fail with
        // EAGAIN, which the hook swallows.
        it('reads an exec result of a hundred thousand blank lines without stalling', () => {
          const previous = process.env.MCP_CLIENT;
          process.env.MCP_CLIENT = 'devin';
          try {
            const start = Date.now();
            processHook(
              JSON.stringify({
                hook_event_name: 'PostToolUse',
                session_id: 'sess-devin-blank',
                tool_name: 'exec',
                tool_input: { command: 'echo hi' },
                tool_use_id: 'call-blank',
                tool_response: {
                  success: true,
                  output: `x${'\n'.repeat(100_000)}done\n\n\nExit code: 1`,
                  error: null,
                },
              }),
            );
            const line = readBufferEvents().find((l) => l.mode === 'post')!;
            expect(line.success).toBe(false);
            expect(Date.now() - start).toBeLessThan(3000);
          } finally {
            if (previous === undefined) delete process.env.MCP_CLIENT;
            else process.env.MCP_CLIENT = previous;
          }
        });

        it('reads the code only from an exec call', () => {
          const line = post('read', 'file text\n\n\nExit code: 1');
          expect(line.success).toBe(true);
          expect(line.toolOutput).toBeUndefined();
        });
      });
    });

    describe('devin-cli failed-edit-denied-shell', () => {
      const stamped = { MCP_CLIENT: 'devin', CLAUDECODE: undefined };

      it('writes a permission request for the denied call and no post for it or the failed edit', () => {
        const { lines } = replay('devin-cli', stamped, 'failed-edit-denied-shell');
        expect(lines.map((l) => [l.mode, l.tool])).toEqual([
          ['session_start', undefined],
          ['user_prompt_submit', undefined],
          ['pre', 'exec'],
          ['post', 'exec'],
          ['pre', 'read'],
          ['post', 'read'],
          ['pre', 'edit'],
          ['pre', 'exec'],
          ['permission_request', 'exec'],
          ['stop', undefined],
        ]);
      });

      it('records the failed edit as a timeout and the denied shell call as rejected', () => {
        replay('devin-cli', stamped, 'failed-edit-denied-shell');
        const out: ToolCallRecord[] = [];
        const store = new LocalStore(tmpDir);
        const processor = new HookEventProcessor({ store, onRecord: (r) => out.push(r) });
        processor.processEvents(store.drainBuffer());
        processor.stop();
        expect(out.map((r) => [r.toolName, r.success, r.errorType])).toEqual([
          ['Bash', true, undefined],
          ['Read', true, undefined],
          ['Edit', false, 'timeout'],
          ['Bash', false, 'rejected'],
        ]);
      });
    });

    describe('devin-cli subagent-read', () => {
      const stamped = { MCP_CLIENT: 'devin', CLAUDECODE: undefined };

      it('wraps the subagent own read between the pre and post of run_subagent', () => {
        const { lines } = replay('devin-cli', stamped, 'subagent-read');
        const calls = lines.filter((l) => l.mode === 'pre' || l.mode === 'post');
        expect(calls.map((l) => [l.mode, l.tool])).toEqual([
          ['pre', 'run_subagent'],
          ['pre', 'read'],
          ['post', 'read'],
          ['post', 'run_subagent'],
        ]);
        expect(new Set(lines.map((l) => l.sessionId)).size).toBe(1);
      });

      it('is read by the event processor as a Read and the Agent call that contains it', () => {
        replay('devin-cli', stamped, 'subagent-read');
        const out: ToolCallRecord[] = [];
        const store = new LocalStore(tmpDir);
        new HookEventProcessor({ store, onRecord: (r) => out.push(r) }).processEvents(
          store.drainBuffer(),
        );
        expect(out.map((r) => [r.toolName, r.success]).sort()).toEqual([
          ['Agent', true],
          ['Read', true],
        ]);
      });
    });

    describe('devin-cli mcp-tool', () => {
      const stamped = { MCP_CLIENT: 'devin', CLAUDECODE: undefined };

      it('pairs the list-tools call and the MCP call by tool_use_id and keeps the platform names', () => {
        const { fixture, lines } = replay('devin-cli', stamped, 'mcp-tool');
        const calls = lines.filter((l) => l.mode === 'pre' || l.mode === 'post');
        expect(calls.map((l) => [l.mode, l.tool, l.success])).toEqual([
          ['pre', 'mcp_list_tools', undefined],
          ['post', 'mcp_list_tools', true],
          ['pre', 'mcp__echo__echo', undefined],
          ['post', 'mcp__echo__echo', true],
        ]);
        const ids = fixture.events
          .filter((e) => e.hook === 'PreToolUse' || e.hook === 'PostToolUse')
          .map((e) => e.payload.tool_use_id);
        expect(calls.map((l) => l.toolUseId)).toEqual(ids);
      });

      it('is recorded by the event processor under the names Devin sent', () => {
        replay('devin-cli', stamped, 'mcp-tool');
        const out: ToolCallRecord[] = [];
        const store = new LocalStore(tmpDir);
        new HookEventProcessor({ store, onRecord: (r) => out.push(r) }).processEvents(
          store.drainBuffer(),
        );
        expect(out.map((r) => [r.toolName, r.success])).toEqual([
          ['mcp_list_tools', true],
          ['mcp__echo__echo', true],
        ]);
      });
    });

    describe('a Devin run that two hooks files both register', () => {
      // With the default `read_config_from.claude`, Devin also runs the hooks of a
      // project `.claude/settings.json`. That hook has no `MCP_CLIENT=devin` prefix.
      // Devin runs both hooks on each event, so both pres arrive before both posts:
      // the buffer holds every event twice, and each tool call is still one record.
      function runBoth(order: 'stamped-first' | 'unstamped-first') {
        const fixture = loadPlatformFixture('devin-cli', 'read-edit-shell');
        const hooks = [
          { MCP_CLIENT: 'devin', CLAUDECODE: undefined },
          { MCP_CLIENT: undefined, CLAUDECODE: undefined },
        ];
        if (order === 'unstamped-first') hooks.reverse();
        for (const event of fixture.events) {
          for (const env of hooks) {
            execFileSync(process.execPath, [hookScript], {
              input: hookStdin(event),
              cwd: tmpDir,
              env: {
                ...process.env,
                NEW_RELIC_AI_MCP_BUFFER_PATH: bufferPath,
                NEW_RELIC_AI_MCP_STORAGE_PATH: tmpDir,
                ...env,
              },
              timeout: 5000,
            });
          }
        }
        const written = fixture.events.filter((e) => !NOT_WRITTEN.has(e.hook)).length;
        const lines = readBufferEvents();
        const out: ToolCallRecord[] = [];
        const store = new LocalStore(tmpDir);
        const processor = new HookEventProcessor({ store, onRecord: (r) => out.push(r) });
        processor.processEvents(store.drainBuffer());
        processor.stop();
        return { written, lines, out };
      }

      it.each(['stamped-first', 'unstamped-first'] as const)(
        'writes every event twice but records each call once, %s',
        (order) => {
          const { written, lines, out } = runBoth(order);
          expect(lines).toHaveLength(written * 2);
          expect(out.map((r) => [r.toolName, r.success, r.platform])).toEqual([
            ['Read', true, 'devin'],
            ['Edit', true, 'devin'],
            ['Bash', true, 'devin'],
          ]);
        },
      );
    });

    describe('devin-desktop scenarios', () => {
      const stamped = { MCP_CLIENT: 'devin', CLAUDECODE: undefined };

      function processed(scenario: string, stop = false): ToolCallRecord[] {
        replay('devin-desktop', stamped, scenario);
        const out: ToolCallRecord[] = [];
        const store = new LocalStore(tmpDir);
        const processor = new HookEventProcessor({ store, onRecord: (r) => out.push(r) });
        processor.processEvents(store.drainBuffer());
        if (stop) processor.stop();
        return out;
      }

      it('writes three overlapping calls in order, with a failed post for the missing-file read', () => {
        const { lines } = replay('devin-desktop', stamped, 'failed-shell-missing-read');
        expect(lines.map((l) => [l.mode, l.tool, l.success])).toEqual([
          ['session_start', undefined, undefined],
          ['user_prompt_submit', undefined, undefined],
          ['pre', 'read', undefined],
          ['pre', 'exec', undefined],
          ['pre', 'read', undefined],
          ['permission_request', 'exec', undefined],
          ['post', 'read', false],
          ['post', 'exec', false],
          ['post', 'read', true],
          ['stop', undefined, undefined],
        ]);
      });

      it('records the missing read and the failed shell call as failures, and the existing read as a success', () => {
        expect(
          processed('failed-shell-missing-read').map((r) => [r.toolName, r.success, r.errorType]),
        ).toEqual([
          ['Read', false, undefined],
          ['Bash', false, undefined],
          ['Read', true, undefined],
        ]);
      });

      it('records a subagent as an Agent call and its read as a Read', () => {
        expect(
          processed('subagent-read')
            .map((r) => [r.toolName, r.success])
            .sort(),
        ).toEqual([
          ['Agent', true],
          ['Read', true],
        ]);
      });

      it('records the MCP calls under the names Devin sent, though one asked for permission', () => {
        expect(processed('mcp-tool').map((r) => [r.toolName, r.success])).toEqual([
          ['mcp_list_tools', true],
          ['mcp__echo__echo', true],
        ]);
      });

      it('writes a pre for an edit whose text is not in the file and no post, as the CLI does', () => {
        const { lines } = replay('devin-desktop', stamped, 'failed-edit');
        expect(lines.map((l) => [l.mode, l.tool])).toEqual([
          ['session_start', undefined],
          ['user_prompt_submit', undefined],
          ['pre', 'edit'],
          ['stop', undefined],
        ]);
      });

      it('records that edit as a failed timeout once the processor stops', () => {
        expect(
          processed('failed-edit', true).map((r) => [r.toolName, r.success, r.errorType]),
        ).toEqual([['Edit', false, 'timeout']]);
      });

      it('pairs overlapping calls by tool_use_id, not by tool name and arrival order', () => {
        const fixture = loadPlatformFixture('devin-desktop', 'failed-shell-missing-read');
        const post = (id: string) =>
          fixture.events.findIndex((e) => e.hook === 'PostToolUse' && e.payload.tool_use_id === id);
        const events = [...fixture.events];
        // The two read posts swap places: the existing read's post arrives first.
        const first = post('fixture-call-0001');
        const third = post('fixture-call-0003');
        [events[first], events[third]] = [events[third]!, events[first]!];
        for (const event of events) {
          execFileSync(process.execPath, [hookScript], {
            input: hookStdin(event),
            cwd: tmpDir,
            env: {
              ...process.env,
              NEW_RELIC_AI_MCP_BUFFER_PATH: bufferPath,
              NEW_RELIC_AI_MCP_STORAGE_PATH: tmpDir,
              ...stamped,
            },
            timeout: 5000,
          });
        }
        const out: ToolCallRecord[] = [];
        const store = new LocalStore(tmpDir);
        new HookEventProcessor({ store, onRecord: (r) => out.push(r) }).processEvents(
          store.drainBuffer(),
        );
        // The path comes from the paired pre, so a post matched to the wrong pre
        // would carry the other read's path.
        const reads = out.filter((r) => r.toolName === 'Read');
        expect(reads.map((r) => [r.success, String(r.filePath).split('/').pop()]).sort()).toEqual([
          [false, 'missing.txt'],
          [true, 'notes.txt'],
        ]);
        expect(out.filter((r) => r.toolName === 'Bash')).toHaveLength(1);
      });

      it('records a denied shell call as rejected once the processor stops', () => {
        expect(
          processed('denied-shell', true).map((r) => [r.toolName, r.success, r.errorType]),
        ).toEqual([['Bash', false, 'rejected']]);
      });
    });

    describe.each(['devin-cli', 'devin-desktop'])('%s', (platform) => {
      const stamped = { MCP_CLIENT: 'devin', CLAUDECODE: undefined };

      it('exits 0 for every event and writes every event but the session end or title', () => {
        const { fixture, lines } = replay(platform, stamped);
        const written = fixture.events.filter((e) => !NOT_WRITTEN.has(e.hook));
        expect(lines).toHaveLength(written.length);
        expect(lines.map((l) => l.mode)).toEqual([
          'session_start',
          'user_prompt_submit',
          'pre',
          'post',
          'pre',
          'post',
          'pre',
          'post',
          'stop',
        ]);
      });

      it('tags every event devin, not claude-code, when the hook command names MCP_CLIENT', () => {
        const { lines } = replay(platform, { ...stamped, CLAUDECODE: '1' });
        expect(new Set(lines.map((l) => l.platform))).toEqual(new Set(['devin']));
      });

      it('pairs each pre and post by tool_use_id and reads success from tool_response', () => {
        const { fixture, lines } = replay(platform, stamped);
        const calls = lines.filter((l) => l.mode === 'pre' || l.mode === 'post');
        expect(calls.map((l) => [l.mode, l.tool])).toEqual([
          ['pre', 'read'],
          ['post', 'read'],
          ['pre', 'edit'],
          ['post', 'edit'],
          ['pre', 'exec'],
          ['post', 'exec'],
        ]);
        const ids = fixture.events
          .filter((e) => e.hook === 'PreToolUse' || e.hook === 'PostToolUse')
          .map((e) => e.payload.tool_use_id);
        expect(calls.map((l) => l.toolUseId)).toEqual(ids);
        expect(calls[0]!.toolUseId).toBe(calls[1]!.toolUseId);
        expect(calls.filter((l) => l.mode === 'post').map((l) => l.success)).toEqual([
          true,
          true,
          true,
        ]);
      });

      it('keeps the file path, edit sizes and the exec command with its classification', () => {
        const { fixture, lines } = replay(platform, stamped);
        const pres = lines.filter((l) => l.mode === 'pre');
        const pre = (hook: string, tool: string) =>
          fixture.events.find((e) => e.hook === hook && e.payload.tool_name === tool)!.payload
            .tool_input as Record<string, string>;
        const edit = pre('PreToolUse', 'edit');
        expect(pres[0]!.toolInput).toEqual({ file_path: pre('PreToolUse', 'read').file_path });
        expect(pres[1]!.toolInput).toMatchObject({
          file_path: edit.file_path,
          oldStringLength: edit.old_string!.length,
          newStringLength: edit.new_string!.length,
        });
        expect(pres[2]!.toolInput).toMatchObject({
          command: pre('PreToolUse', 'exec').command,
          bashDestructive: false,
          bashNetwork: false,
        });
      });

      it('sizes the input and output of each call from the payload', () => {
        const { fixture, lines } = replay(platform, stamped);
        const calls = fixture.events.filter(
          (e) => e.hook === 'PreToolUse' || e.hook === 'PostToolUse',
        );
        const written = lines.filter((l) => l.mode === 'pre' || l.mode === 'post');
        written.forEach((line, i) => {
          const payload = calls[i]!.payload;
          if (line.mode === 'pre')
            expect(line.inputSize).toBe(JSON.stringify(payload.tool_input).length);
          else expect(line.outputSize).toBe(JSON.stringify(payload.tool_response).length);
        });
      });

      it('ignores a legacy Windsurf payload, which names its event agent_action_name', () => {
        const lines = (() => {
          execFileSync(process.execPath, [hookScript], {
            input: JSON.stringify({
              agent_action_name: 'pre_read_code',
              trajectory_id: 'traj-legacy',
              tool_info: { file_path: '/a' },
            }),
            cwd: tmpDir,
            env: { ...process.env, NEW_RELIC_AI_MCP_BUFFER_PATH: bufferPath, MCP_CLIENT: 'devin' },
            timeout: 5000,
          });
          return existsSync(bufferPath) ? readBufferEvents() : [];
        })();
        expect(lines).toEqual([]);
      });

      it('files the session breadcrumb under the devin writer', () => {
        const { fixture } = replay(platform, stamped);
        const sessionId = fixture.events[0]!.payload.session_id as string;
        expect(
          existsSync(resolve(tmpDir, 'breadcrumbs', 'devin', 'session-by-id', `${sessionId}.txt`)),
        ).toBe(true);
      });

      it('is read by the event processor as Read, Edit and Bash calls', () => {
        replay(platform, stamped);
        const out: ToolCallRecord[] = [];
        const store = new LocalStore(tmpDir);
        new HookEventProcessor({ store, onRecord: (r) => out.push(r) }).processEvents(
          store.drainBuffer(),
        );
        expect(out.map((r) => [r.toolName, r.success])).toEqual([
          ['Read', true],
          ['Edit', true],
          ['Bash', true],
        ]);
      });
    });
  });

  describe('Qwen Code recordings, piped to the shipped hook', () => {
    const hookScript = resolve(
      __dirname,
      '..',
      '..',
      'plugin',
      '.claude-plugin',
      'scripts',
      'collector-script.js',
    );
    // The setup stamps each hook with MCP_CLIENT=qwen-code.
    const stamped = { MCP_CLIENT: 'qwen-code', CLAUDECODE: undefined };
    const SCENARIOS = [
      'denied-write',
      'failed-edit-not-found',
      'failed-edit-unread',
      'failed-shell-missing-read',
      'mcp-tool',
      'read-edit-shell',
      'session-end-quit',
      'subagent-read',
      'write-glob-grep',
    ];
    const WRITTEN_HOOKS: Record<string, string> = {
      SessionStart: 'session_start',
      UserPromptSubmit: 'user_prompt_submit',
      PreToolUse: 'pre',
      PostToolUse: 'post',
      PostToolUseFailure: 'post',
      Stop: 'stop',
    };
    const isMemoryAgent = (payload: Record<string, unknown>) =>
      /#managed-[a-z-]*memory[a-z-]*-[0-9a-f]{8}#\d+$/.test(String(payload.prompt_id ?? ''));

    function pipe(
      payload: Record<string, unknown> | string,
      env: Record<string, string | undefined> = stamped,
    ): string {
      return execFileSync(process.execPath, [hookScript], {
        input: typeof payload === 'string' ? payload : JSON.stringify(payload),
        cwd: tmpDir,
        env: {
          ...process.env,
          NEW_RELIC_AI_MCP_BUFFER_PATH: bufferPath,
          NEW_RELIC_AI_MCP_STORAGE_PATH: tmpDir,
          ...env,
        },
        timeout: 5000,
      }).toString();
    }

    // Each recording is piped through the hook once; later tests get its
    // buffer back from here instead of spawning the hook again.
    const replayed = new Map<string, { stdout: string; buffer: string }>();

    function replay(scenario: string) {
      const fixture = loadPlatformFixture('qwen-code', scenario);
      let cached = replayed.get(scenario);
      if (cached === undefined) {
        const stdout = fixture.events.map((event) => pipe(hookStdin(event))).join('');
        const buffer = existsSync(bufferPath) ? readFileSync(bufferPath, 'utf8') : '';
        cached = { stdout, buffer };
        replayed.set(scenario, cached);
      } else if (cached.buffer !== '') {
        writeFileSync(bufferPath, cached.buffer);
      } else {
        rmSync(bufferPath, { force: true });
      }
      const lines = cached.buffer === '' ? [] : readBufferEvents();
      return { fixture, stdout: cached.stdout, lines };
    }

    function records(stop = false): ToolCallRecord[] {
      const out: ToolCallRecord[] = [];
      const store = new LocalStore(tmpDir);
      const processor = new HookEventProcessor({ store, onRecord: (r) => out.push(r) });
      processor.processEvents(store.drainBuffer());
      if (stop) processor.stop();
      return out;
    }

    it.each(SCENARIOS)(
      '%s: writes one line per tool, prompt, start and stop event, stamped qwen-code, and prints nothing',
      (scenario) => {
        const { fixture, stdout, lines } = replay(scenario);
        const expected = fixture.events
          .filter((e) => WRITTEN_HOOKS[e.hook] !== undefined && !isMemoryAgent(e.payload))
          .map((e) => [WRITTEN_HOOKS[e.hook], e.payload.tool_name]);
        expect(lines.map((l) => [l.mode, l.tool])).toEqual(expected);
        expect(lines.every((l) => l.platform === 'qwen-code')).toBe(true);
        expect(stdout).toBe('');
      },
    );

    it('keeps the shell command, its classification and its exit code 0', () => {
      const { lines } = replay('read-edit-shell');
      const pre = lines.find((l) => l.mode === 'pre' && l.tool === 'run_shell_command')!;
      expect(pre.toolInput).toMatchObject({
        command: 'cat notes.txt',
        bashDestructive: false,
        bashNetwork: false,
      });
      const post = lines.find((l) => l.mode === 'post' && l.tool === 'run_shell_command')!;
      expect(post.success).toBe(true);
      expect(post.toolOutput).toMatchObject({ exitCode: 0 });
      expect(
        records().map((r) => [r.toolName, r.success, r.command, r.exitCode, r.bashCategory]),
      ).toEqual([
        ['Read', true, undefined, undefined, undefined],
        ['Edit', true, undefined, undefined, undefined],
        ['Bash', true, 'cat notes.txt', 0, 'fs-op'],
      ]);
    });

    it('reads the exit code of a failed shell call from the error text', () => {
      const { lines } = replay('failed-shell-missing-read');
      const post = lines.find((l) => l.mode === 'post' && l.tool === 'run_shell_command')!;
      expect(post.success).toBe(false);
      expect(post.toolOutput).toEqual({ exitCode: 1 });
      expect(records().map((r) => [r.toolName, r.success, r.exitCode])).toEqual([
        ['Read', false, undefined],
        ['Bash', false, 1],
      ]);
    });

    it('keeps a write’s line count and a grep’s pattern and path', () => {
      replay('write-glob-grep');
      const out = records();
      expect(out.map((r) => r.toolName)).toEqual(['Write', 'Glob', 'Grep']);
      expect(out[0]).toMatchObject({
        filePath: '/work/project/created.txt',
        contentLength: 11,
        lineCount: 1,
      });
      expect(out[1]).toMatchObject({ pattern: '*.txt' });
      expect(out[2]).toMatchObject({ pattern: 'hello', grepPath: '/work/project' });
    });

    it('records the failed edits as failures and the retried edit as a success', () => {
      replay('failed-edit-not-found');
      expect(records().map((r) => [r.toolName, r.success])).toEqual([
        ['Read', true],
        ['Edit', false],
      ]);
      rmSync(bufferPath, { force: true });
      replay('failed-edit-unread');
      expect(records().map((r) => [r.toolName, r.success])).toEqual([
        ['Edit', false],
        ['Read', true],
        ['Edit', true],
      ]);
    });

    // Qwen sends no post for a call nobody approves, so it is recorded as a
    // failed timeout once the processor stops.
    it('records a refused write as a timeout', () => {
      replay('denied-write');
      expect(records(true).map((r) => [r.toolName, r.success, r.errorType])).toEqual([
        ['Write', false, 'timeout'],
      ]);
    });

    it('keeps the MCP call and tool_search under the names Qwen sent', () => {
      replay('mcp-tool');
      expect(records().map((r) => [r.toolName, r.success])).toEqual([
        ['tool_search', true],
        ['mcp__echo__echo', true],
      ]);
    });

    it('writes only the session start of an interactive session closed with /quit', () => {
      const { lines } = replay('session-end-quit');
      expect(lines.map((l) => l.mode)).toEqual(['session_start']);
    });

    describe('subagent-read', () => {
      it('writes none of the auto-memory dreamer’s calls', () => {
        const { fixture, lines } = replay('subagent-read');
        expect(fixture.events.filter((e) => isMemoryAgent(e.payload)).length).toBeGreaterThan(0);
        const calls = lines.filter((l) => l.mode === 'pre' || l.mode === 'post');
        expect(calls.map((l) => [l.mode, l.tool])).toEqual([
          ['pre', 'agent'],
          ['pre', 'agent'],
          ['post', 'agent'],
          ['pre', 'read_file'],
          ['post', 'read_file'],
        ]);
      });

      it('records the subagent call with its description, the subagent’s read and the unanswered agent call', () => {
        replay('subagent-read');
        const out = records(true);
        expect(out.map((r) => [r.toolName, r.success, r.errorType])).toEqual([
          ['Agent', true, undefined],
          ['Read', true, undefined],
          ['Agent', false, 'timeout'],
        ]);
        expect(out[0]).toMatchObject({
          agentDescription: 'Read and report contents of notes.txt',
          subagentType: 'general-purpose',
        });
        expect(out[1]!.filePath).toBe('/work/project/notes.txt');
      });
    });

    describe('hand-made payloads', () => {
      const base = { session_id: 'sess-qwen-hand' };
      const shellResult = (output: string, code: string) =>
        [
          'Directory: (root)',
          `Output (stdout and stderr combined): ${output}`,
          'Execution Error: (none)',
          `Exit Code: ${code}`,
          'Signal: (none)',
          'Process Group PGID: (none)',
        ].join('\n');
      const post = (tool: string, command: string, llmContent: string) =>
        pipe({
          ...base,
          hook_event_name: 'PostToolUse',
          tool_name: tool,
          tool_input: { command },
          tool_use_id: 'toolu_hand',
          tool_response: { llmContent, returnDisplay: '' },
        });
      const lastPost = () =>
        readBufferEvents()
          .filter((l) => l.mode === 'post')
          .pop()!;

      // Checked by hand on Qwen Code 0.31.1, not recorded: `grep` with no match,
      // `diff` of two different files and a false `test` each exit 1 and
      // arrive as a post, and `exit 3` arrives as a failure.
      it('keeps exit 1 from grep an answer, as Qwen does', () => {
        post('run_shell_command', 'grep zzz notes.txt', shellResult('(empty)', '1'));
        expect(lastPost()).toMatchObject({ success: true, toolOutput: { exitCode: 1 } });
      });

      it('records a post that states a failing exit code as a failure', () => {
        post('run_shell_command', 'ls missing', shellResult('(empty)', '2'));
        expect(lastPost()).toMatchObject({ success: false, toolOutput: { exitCode: 2 } });
      });

      it('writes no exit code for a failure whose error states none', () => {
        pipe({
          ...base,
          hook_event_name: 'PostToolUseFailure',
          tool_name: 'run_shell_command',
          tool_input: { command: 'rm -rf /' },
          tool_use_id: 'toolu_hand',
          error: 'Command blocked by policy',
        });
        expect(lastPost().success).toBe(false);
        expect(lastPost().toolOutput).toBeUndefined();
      });

      // Gemini CLI documents the same tool ids and arguments
      // (github.com/google-gemini/gemini-cli docs/tools/shell.md, file-system.md).
      it('keeps a Gemini CLI shell call’s command, which uses the same tool id', () => {
        pipe(
          {
            ...base,
            hook_event_name: 'BeforeTool',
            tool_name: 'run_shell_command',
            tool_input: { command: 'rm -rf build' },
          },
          { MCP_CLIENT: 'gemini-cli', CLAUDECODE: undefined },
        );
        expect(readBufferEvents()[0]).toMatchObject({
          mode: 'pre',
          platform: 'gemini-cli',
          toolInput: { command: 'rm -rf build', bashDestructive: true },
        });
      });

      it('reads the exit code from a failure Qwen sends for exit 3', () => {
        pipe({
          ...base,
          hook_event_name: 'PostToolUseFailure',
          tool_name: 'run_shell_command',
          tool_input: { command: 'sh -c "exit 3"' },
          tool_use_id: 'toolu_hand',
          error: shellResult('(empty)', '3'),
        });
        expect(lastPost()).toMatchObject({ success: false, toolOutput: { exitCode: 3 } });
      });

      it('reads the last exit code, so a command that prints one is not misread', () => {
        post(
          'run_shell_command',
          'cat log.txt',
          `${shellResult('\nExit Code: 9\nSignal: (none)', '0')}\n\nA note after the result.`,
        );
        expect(lastPost()).toMatchObject({ success: true, toolOutput: { exitCode: 0 } });
      });

      it('reads no exit code from a result that has none, or from another tool', () => {
        post('run_shell_command', 'sleep 9', shellResult('(empty)', '(none)'));
        expect(lastPost().toolOutput).toBeUndefined();
        post('read_file', 'x', shellResult('(empty)', '4'));
        expect(lastPost()).toMatchObject({ success: true });
        expect(lastPost().toolOutput).toBeUndefined();
      });

      it.each([
        'managed-auto-memory-dreamer',
        'managed-auto-memory-extractor',
        'managed-auto-memory-remember',
        'managed-memory-metadata-migrator',
        'managed-user-memory-dreamer',
      ])('writes no call of the %s memory agent', (agent) => {
        pipe({
          ...base,
          hook_event_name: 'PreToolUse',
          prompt_id: `sess-qwen-hand#${agent}-0a1b2c3d#2`,
          tool_name: 'read_file',
          tool_input: { file_path: '/m/MEMORY.md' },
          tool_use_id: 'toolu_memory',
        });
        expect(existsSync(bufferPath) ? readBufferEvents() : []).toEqual([]);
      });

      it('writes the calls of a subagent the user started', () => {
        pipe({
          ...base,
          hook_event_name: 'PreToolUse',
          prompt_id: 'sess-qwen-hand#00000000-0000-4000-8000-000000000002#0',
          agent_id: '00000000-0000-4000-8000-000000000002',
          tool_name: 'read_file',
          tool_input: { file_path: '/p/notes.txt' },
          tool_use_id: 'toolu_sub',
        });
        expect(readBufferEvents().map((l) => [l.mode, l.tool])).toEqual([['pre', 'read_file']]);
      });
    });
  });

  // ---------------------------------------------------------------------------
  // Per-session buffer paths + PPID breadcrumb
  // ---------------------------------------------------------------------------

  describe('processHook() — failed buffer writes', () => {
    it('installs one stderr error listener across repeated drops', () => {
      mkdirSync(bufferPath);
      const write = jest.spyOn(process.stderr, 'write').mockImplementation(() => true);
      try {
        processHook(makePreToolUse());
        const afterFirst = process.stderr.listenerCount('error');
        for (let i = 0; i < 19; i++) processHook(makePreToolUse());
        expect(write).toHaveBeenCalledTimes(20);
        expect(process.stderr.listenerCount('error')).toBe(afterFirst);
      } finally {
        write.mockRestore();
      }
    });
  });

  describe('getBufferPath()', () => {
    it('honours NEW_RELIC_AI_MCP_BUFFER_PATH verbatim and ignores sessionId', () => {
      const explicit = resolve(tmpDir, 'explicit.jsonl');
      process.env.NEW_RELIC_AI_MCP_BUFFER_PATH = explicit;
      expect(getBufferPath('sess-anything')).toBe(explicit);
    });

    it('returns buffer-<sessionId>.jsonl under the storage path when sessionId is valid', () => {
      delete process.env.NEW_RELIC_AI_MCP_BUFFER_PATH;
      process.env.NEW_RELIC_AI_MCP_STORAGE_PATH = tmpDir;
      expect(getBufferPath('sess-good')).toBe(resolve(tmpDir, 'buffer-sess-good.jsonl'));
    });

    it('falls back to buffer-unknown.jsonl on a missing sessionId', () => {
      delete process.env.NEW_RELIC_AI_MCP_BUFFER_PATH;
      process.env.NEW_RELIC_AI_MCP_STORAGE_PATH = tmpDir;
      expect(getBufferPath()).toBe(resolve(tmpDir, 'buffer-unknown.jsonl'));
    });

    it('falls back to buffer-unknown.jsonl on a path-traversal attempt', () => {
      delete process.env.NEW_RELIC_AI_MCP_BUFFER_PATH;
      process.env.NEW_RELIC_AI_MCP_STORAGE_PATH = tmpDir;
      expect(getBufferPath('../../etc/passwd')).toBe(resolve(tmpDir, 'buffer-unknown.jsonl'));
    });
  });

  describe('processHook() per-session buffer scoping', () => {
    it('writes events to buffer-<sessionId>.jsonl when no explicit BUFFER_PATH is set', () => {
      delete process.env.NEW_RELIC_AI_MCP_BUFFER_PATH;
      process.env.NEW_RELIC_AI_MCP_STORAGE_PATH = tmpDir;

      processHook(makePreToolUse({ session_id: 'sess-zzz' }));

      const sessionPath = resolve(tmpDir, 'buffer-sess-zzz.jsonl');
      expect(existsSync(sessionPath)).toBe(true);
      const lines = readFileSync(sessionPath, 'utf-8').trim().split('\n');
      expect(lines).toHaveLength(1);
      expect((JSON.parse(lines[0]!) as { sessionId: string }).sessionId).toBe('sess-zzz');
    });

    it('partitions concurrent multi-session writes into separate files', () => {
      delete process.env.NEW_RELIC_AI_MCP_BUFFER_PATH;
      process.env.NEW_RELIC_AI_MCP_STORAGE_PATH = tmpDir;

      processHook(makePreToolUse({ session_id: 'sess-A', tool_use_id: 'a1' }));
      processHook(makePreToolUse({ session_id: 'sess-B', tool_use_id: 'b1' }));
      processHook(makePreToolUse({ session_id: 'sess-A', tool_use_id: 'a2' }));

      const aPath = resolve(tmpDir, 'buffer-sess-A.jsonl');
      const bPath = resolve(tmpDir, 'buffer-sess-B.jsonl');
      expect(readFileSync(aPath, 'utf-8').split('\n').filter(Boolean)).toHaveLength(2);
      expect(readFileSync(bPath, 'utf-8').split('\n').filter(Boolean)).toHaveLength(1);
    });
  });

  describe('writePpidBreadcrumb()', () => {
    beforeEach(() => {
      delete process.env.NEW_RELIC_AI_MCP_BUFFER_PATH;
      process.env.NEW_RELIC_AI_MCP_STORAGE_PATH = tmpDir;
    });

    it('writes <storage>/session-by-ppid/<ppid>.txt with the sessionId', () => {
      writePpidBreadcrumb('sess-bread', tmpDir);
      const ppid = process.ppid;
      const breadcrumbPath = resolve(tmpDir, 'session-by-ppid', `${ppid}.txt`);
      expect(existsSync(breadcrumbPath)).toBe(true);
      expect(readFileSync(breadcrumbPath, 'utf-8')).toBe('sess-bread');
    });

    it('rejects malformed sessionIds without writing', () => {
      writePpidBreadcrumb('../../escape', tmpDir);
      const ppid = process.ppid;
      expect(existsSync(resolve(tmpDir, 'session-by-ppid', `${ppid}.txt`))).toBe(false);
    });

    it('short-circuits when content already matches', () => {
      writePpidBreadcrumb('sess-stable', tmpDir);
      const ppid = process.ppid;
      const breadcrumbPath = resolve(tmpDir, 'session-by-ppid', `${ppid}.txt`);
      const firstStat = statSync(breadcrumbPath).mtimeMs;
      // Tight loop — most calls should observe the existsSync + readFileSync
      // short-circuit and not rewrite the file. mtimeMs has 1ms resolution so
      // we just assert that we don't error and the content is unchanged.
      for (let i = 0; i < 50; i++) writePpidBreadcrumb('sess-stable', tmpDir);
      expect(readFileSync(breadcrumbPath, 'utf-8')).toBe('sess-stable');
      // The mtime may or may not change depending on filesystem — the key
      // assertion is correctness; the perf claim is documented separately.
      expect(typeof firstStat).toBe('number');
    });

    it('refreshes mtime on the short-circuit path so an active session never goes stale', () => {
      writePpidBreadcrumb('sess-active', tmpDir);
      const ppid = process.ppid;
      const breadcrumbPath = resolve(tmpDir, 'session-by-ppid', `${ppid}.txt`);

      // Simulate this breadcrumb having gone quiet for a while (e.g. no hook
      // fired since before an MCP server restart) by backdating its mtime.
      const oldMs = Date.now() - 60_000;
      utimesSync(breadcrumbPath, oldMs / 1000, oldMs / 1000);
      expect(statSync(breadcrumbPath).mtimeMs).toBeLessThan(Date.now() - 30_000);

      // A subsequent hook call with the SAME session_id (content unchanged,
      // short-circuit path) must still bump mtime — otherwise
      // resolveFromBreadcrumb()'s staleness check (session-resolver.ts)
      // would reject this breadcrumb forever after any MCP restart that
      // keeps the same ppid and session_id.
      writePpidBreadcrumb('sess-active', tmpDir);
      expect(readFileSync(breadcrumbPath, 'utf-8')).toBe('sess-active');
      expect(statSync(breadcrumbPath).mtimeMs).toBeGreaterThan(Date.now() - 5_000);
    });

    it('writes breadcrumb at each ancestor PID (end-to-end WSL+fish path)', () => {
      // Inject a fake /proc chain: process.ppid → fakeGrandpid → (ENOENT, stop).
      // Both the direct-ppid slot and the ancestor slot must be written.
      const ppid = process.ppid;
      const fakeGrandpid = 99_997;
      const origReadFile = _procFs.readFile;
      _procFs.readFile = (path: string): string => {
        if (path === `/proc/${ppid}/stat`)
          return `${ppid} (sh) S ${fakeGrandpid} ${ppid} ${ppid} 0 -1 0`;
        throw Object.assign(new Error(`ENOENT: ${path}`), { code: 'ENOENT' });
      };
      try {
        writePpidBreadcrumb('sess-ancestor', tmpDir);
      } finally {
        _procFs.readFile = origReadFile;
      }

      const breadcrumbDir = resolve(tmpDir, 'session-by-ppid');

      const directCrumb = resolve(breadcrumbDir, `${ppid}.txt`);
      expect(existsSync(directCrumb)).toBe(true);
      expect(readFileSync(directCrumb, 'utf-8')).toBe('sess-ancestor');

      const ancestorCrumb = resolve(breadcrumbDir, `${fakeGrandpid}.txt`);
      expect(existsSync(ancestorCrumb)).toBe(true);
      expect(readFileSync(ancestorCrumb, 'utf-8')).toBe('sess-ancestor');
    });
  });

  describe('writeCwdBreadcrumb()', () => {
    beforeEach(() => {
      delete process.env.NEW_RELIC_AI_MCP_BUFFER_PATH;
      process.env.NEW_RELIC_AI_MCP_STORAGE_PATH = tmpDir;
    });

    it('writes <storage>/session-by-cwd/<sanitized-cwd>.txt with the sessionId', () => {
      writeCwdBreadcrumb('sess-bread', '/projects/test', tmpDir);
      const breadcrumbPath = resolve(tmpDir, 'session-by-cwd', '-projects-test.txt');
      expect(existsSync(breadcrumbPath)).toBe(true);
      expect(readFileSync(breadcrumbPath, 'utf-8')).toBe('sess-bread');
    });

    it('sanitizes a backslash-separated (Windows) cwd, stripping the drive-letter colon too', () => {
      writeCwdBreadcrumb('sess-win', 'C:\\Users\\test\\myproject', tmpDir);
      const breadcrumbPath = resolve(tmpDir, 'session-by-cwd', 'C--Users-test-myproject.txt');
      expect(existsSync(breadcrumbPath)).toBe(true);
      expect(readFileSync(breadcrumbPath, 'utf-8')).toBe('sess-win');
    });

    it('strips the drive-letter colon so the breadcrumb filename has no embedded colon', () => {
      writeCwdBreadcrumb('sess-colon', 'C:\\Users\\test\\myproject', tmpDir);
      expect(existsSync(resolve(tmpDir, 'session-by-cwd', 'C--Users-test-myproject.txt'))).toBe(
        true,
      );
      expect(existsSync(resolve(tmpDir, 'session-by-cwd', 'C:-Users-test-myproject.txt'))).toBe(
        false,
      );
    });

    it('no-ops when cwd is missing or empty', () => {
      writeCwdBreadcrumb('sess-nocwd', undefined, tmpDir);
      writeCwdBreadcrumb('sess-nocwd', '', tmpDir);
      expect(existsSync(resolve(tmpDir, 'session-by-cwd'))).toBe(false);
    });

    it('rejects malformed sessionIds without writing', () => {
      writeCwdBreadcrumb('../../escape', '/projects/test', tmpDir);
      expect(existsSync(resolve(tmpDir, 'session-by-cwd', '-projects-test.txt'))).toBe(false);
    });

    it('short-circuits when content already matches', () => {
      writeCwdBreadcrumb('sess-stable', '/projects/test', tmpDir);
      const breadcrumbPath = resolve(tmpDir, 'session-by-cwd', '-projects-test.txt');
      for (let i = 0; i < 50; i++) writeCwdBreadcrumb('sess-stable', '/projects/test', tmpDir);
      expect(readFileSync(breadcrumbPath, 'utf-8')).toBe('sess-stable');
    });
  });

  describe('processHook() breadcrumb writer', () => {
    beforeEach(() => {
      delete process.env.NEW_RELIC_AI_MCP_BUFFER_PATH;
      process.env.NEW_RELIC_AI_MCP_STORAGE_PATH = tmpDir;
      for (const key of [...CLAUDE_CODE_ENV_SIGNALS, 'MCP_CLIENT', 'NEW_RELIC_AI_PLATFORM']) {
        delete process.env[key];
      }
    });

    const crumbs = (writer: string) => ({
      ppid: resolve(tmpDir, 'breadcrumbs', writer, 'session-by-ppid', `${process.ppid}.txt`),
      cwd: resolve(tmpDir, 'breadcrumbs', writer, 'session-by-cwd', '-projects-test.txt'),
    });

    it('files a Claude Code hook under claude-code and in the untagged layout older servers read', () => {
      process.env.CLAUDECODE = '1';
      processHook(makePreToolUse({ session_id: 'sess-claude', cwd: '/projects/test' }));
      const sessionCrumb = resolve(
        tmpDir,
        'breadcrumbs',
        'claude-code',
        'session-by-id',
        'sess-claude.txt',
      );
      expect(readFileSync(sessionCrumb, 'utf-8')).toBe('sess-claude');
      expect(existsSync(resolve(tmpDir, 'session-by-id'))).toBe(false);
      expect(readFileSync(crumbs('claude-code').ppid, 'utf-8')).toBe('sess-claude');
      expect(readFileSync(crumbs('claude-code').cwd, 'utf-8')).toBe('sess-claude');
      const legacyPpid = resolve(tmpDir, 'session-by-ppid', `${process.ppid}.txt`);
      expect(readFileSync(legacyPpid, 'utf-8')).toBe('sess-claude');
      const legacyCwd = resolve(tmpDir, 'session-by-cwd', '-projects-test.txt');
      expect(readFileSync(legacyCwd, 'utf-8')).toBe('sess-claude');
    });

    it.each(createDefaultRegistry().getRegistered())(
      'files a hook naming $platformName in any case or separator where its server reads',
      (adapter) => {
        process.env.MCP_CLIENT = adapter.platformName.toUpperCase().replace(/-/g, '_');
        processHook(makePreToolUse({ session_id: 'sess-alias', cwd: '/projects/test' }));
        const writer =
          adapter.platformName === 'generic-mcp' ? 'unattributed' : adapter.platformName;
        expect(readFileSync(crumbs(writer).cwd, 'utf-8')).toBe('sess-alias');
        const reads = sessionBreadcrumbWriters(adapter);
        // A copilot-sdk server reads its host's copilot breadcrumbs, so no server reads a copilot-sdk writer.
        if (reads.length > 0 && writer !== 'copilot-sdk') expect(reads).toContain(writer);
      },
    );

    it('keeps another engine off a session whose ppid breadcrumbs are gone and whose tagged cwd breadcrumb a newer session replaced', () => {
      const kiroStartedAt = Date.now() - 60_000;
      process.env.CLAUDECODE = '1';
      processHook(makePreToolUse({ session_id: 'sess-cc1', cwd: '/projects/test' }));
      rmSync(resolve(tmpDir, 'session-by-ppid'), { recursive: true });
      rmSync(dirname(crumbs('claude-code').ppid), { recursive: true });
      writeFileSync(crumbs('claude-code').cwd, 'sess-cc2');
      const kiro = sessionBreadcrumbs(tmpDir, ['kiro', 'unattributed'], kiroStartedAt);
      expect(kiro.cwd('/projects/test')).toBeNull();
    });

    it("refreshes a session's id crumb on every hook and never files a malformed id", () => {
      process.env.CLAUDECODE = '1';
      const idDir = resolve(tmpDir, 'breadcrumbs', 'claude-code', 'session-by-id');
      processHook(makePreToolUse({ session_id: 'sess-claude', cwd: '/projects/test' }));
      const old = new Date(Date.now() - 60_000);
      utimesSync(resolve(idDir, 'sess-claude.txt'), old, old);
      processHook(makePreToolUse({ session_id: 'sess-claude', cwd: '/projects/test' }));
      expect(statSync(resolve(idDir, 'sess-claude.txt')).mtimeMs).toBeGreaterThan(
        Date.now() - 5_000,
      );
      processHook(makePreToolUse({ session_id: '../escape', cwd: '/projects/test' }));
      expect(readdirSync(idDir)).toEqual(['sess-claude.txt']);
      expect(existsSync(resolve(idDir, '..', 'escape.txt'))).toBe(false);
    });

    it('files a hook under the engine its command names, over an inherited Claude Code env', () => {
      process.env.CLAUDECODE = '1';
      process.env.MCP_CLIENT = 'kiro';
      processHook(makePreToolUse({ session_id: 'sess-kiro', cwd: '/projects/test' }));
      expect(readFileSync(crumbs('kiro').cwd, 'utf-8')).toBe('sess-kiro');
      expect(existsSync(crumbs('claude-code').cwd)).toBe(false);
    });

    it("files a Claude Code hook under claude-code when Claude Code's env names its session", () => {
      process.env.CLAUDECODE = '1';
      process.env.CLAUDE_CODE_SESSION_ID = 'sess-claude';
      processHook(makePreToolUse({ session_id: 'sess-claude', cwd: '/projects/test' }));
      expect(readFileSync(crumbs('claude-code').cwd, 'utf-8')).toBe('sess-claude');
      expect(readBufferLines('sess-claude')[0]!.platform).toBe('claude-code');
    });

    it("files an unstamped hook run inside a Claude Code shell as unattributed, not Claude Code's", () => {
      process.env.CLAUDECODE = '1';
      process.env.CLAUDE_CODE_SESSION_ID = 'sess-claude';
      processHook(makePreToolUse({ session_id: 'sess-codex', cwd: '/projects/test' }));
      expect(readFileSync(crumbs('unattributed').cwd, 'utf-8')).toBe('sess-codex');
      expect(existsSync(crumbs('claude-code').cwd)).toBe(false);
      expect(readBufferLines('sess-codex')[0]!.platform).toBeUndefined();
    });

    it('stamps a hook with no session id inside a Claude Code shell as Claude Code', () => {
      process.env.CLAUDECODE = '1';
      process.env.CLAUDE_CODE_SESSION_ID = 'sess-claude';
      processHook(makePreToolUse({ session_id: undefined, cwd: '/projects/test' }));
      expect(readBufferLines('unknown')[0]!.platform).toBe('claude-code');
    });

    it('files a hook that names no engine as unattributed', () => {
      processHook(makePreToolUse({ session_id: 'sess-codex', cwd: '/projects/test' }));
      expect(readFileSync(crumbs('unattributed').ppid, 'utf-8')).toBe('sess-codex');
    });

    describe('Cursor hooks', () => {
      const CURSOR_ENV = {
        CURSOR_VERSION: '3.1.0',
        CURSOR_PROJECT_DIR: '/projects/test',
        CLAUDE_PROJECT_DIR: '/projects/test',
      };
      // cursor.com/docs/agent/hooks: sessionStart and sessionEnd carry session_id, equal to conversation_id.
      const cursorHook = (hook_event_name: string, extra: Record<string, unknown> = {}) =>
        JSON.stringify({
          hook_event_name,
          conversation_id: 'cursor-conv',
          session_id: 'cursor-conv',
          cursor_version: '3.1.0',
          workspace_roots: ['/projects/test'],
          ...extra,
        });
      const writers = () => readdirSync(resolve(tmpDir, 'breadcrumbs'));
      const ppidCrumb = (writer: string) =>
        resolve(tmpDir, 'breadcrumbs', writer, 'session-by-ppid', `${process.ppid}.txt`);

      beforeEach(() => {
        delete process.env.CURSOR_VERSION;
      });

      it.each([
        ['native sessionStart', CURSOR_ENV, cursorHook('sessionStart')],
        ['native sessionEnd', CURSOR_ENV, cursorHook('sessionEnd', { reason: 'user_close' })],
        ['payload signal alone', {}, cursorHook('sessionStart')],
        [
          'Claude Code SessionStart Cursor runs from ~/.claude/settings.json',
          CURSOR_ENV,
          cursorHook('sessionStart', { cursor_version: undefined }),
        ],
      ])('files %s under cursor, never unattributed', (_name, env, payload) => {
        Object.assign(process.env, env);
        processHook(payload);
        expect(writers()).toEqual(['cursor']);
        expect(readFileSync(ppidCrumb('cursor'), 'utf-8')).toBe('cursor-conv');
      });

      it('files a Cursor hook launched from a Claude Code shell under cursor', () => {
        Object.assign(process.env, CURSOR_ENV, {
          CLAUDECODE: '1',
          CLAUDE_CODE_SESSION_ID: 'sess-claude',
        });
        processHook(cursorHook('sessionStart'));
        expect(writers()).toEqual(['cursor']);
      });

      it('keeps a Claude Code hook that inherits Cursor env under claude-code', () => {
        Object.assign(process.env, CURSOR_ENV, {
          CLAUDECODE: '1',
          CLAUDE_CODE_SESSION_ID: 'sess-claude',
        });
        processHook(makePreToolUse({ session_id: 'sess-claude', cwd: '/projects/test' }));
        expect(writers()).toEqual(['claude-code']);
      });

      it.each([
        ['amazon-q agentSpawn', { hook_event_name: 'agentSpawn', cwd: '/projects/test' }],
        ['pi PreToolUse', { hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_use_id: 'p' }],
        ['Cursor preToolUse', JSON.parse(cursorHook('preToolUse', { session_id: undefined }))],
      ])('writes no breadcrumb for %s, which sends no session_id', (_name, payload) => {
        Object.assign(process.env, CURSOR_ENV);
        processHook(JSON.stringify(payload));
        expect(existsSync(resolve(tmpDir, 'breadcrumbs'))).toBe(false);
      });

      it.each(['codex', 'gemini-cli'])('keeps a Cursor session away from a %s server', (engine) => {
        Object.assign(process.env, CURSOR_ENV);
        processHook(cursorHook('sessionStart', { cwd: '/projects/test' }));
        const adapter = createDefaultRegistry()
          .getRegistered()
          .find((candidate) => candidate.platformName === engine)!;
        const pool = sessionBreadcrumbs(tmpDir, sessionBreadcrumbWriters(adapter), 0);
        expect(pool.ppid(process.ppid)).toBeNull();
        expect(pool.cwd('/projects/test')).toBeNull();
      });
    });

    const STAMPED_HOOK_ENGINES = ['codex', 'droid', 'gemini-cli', 'opencode', 'kilocode'];

    const documentedStamp = (engine: string): string | undefined => {
      const adapter = createDefaultRegistry()
        .getRegistered()
        .find((candidate) => candidate.platformName === engine)!;
      const instructions = adapter.getHookInstallInstructions();
      const commandStamp = /"command": "MCP_CLIENT=([\w-]+) preflight-collector"/.exec(
        instructions,
      );
      const spawnStamp = /spawn\("preflight-collector".*MCP_CLIENT: "([\w-]+)"/.exec(instructions);
      return (commandStamp ?? spawnStamp)?.[1];
    };

    it.each(STAMPED_HOOK_ENGINES)(
      'files the hook command %s documents under its own engine, not unattributed',
      (engine) => {
        const stamp = documentedStamp(engine);
        expect(stamp).toBe(engine);
        process.env.MCP_CLIENT = stamp;
        processHook(makePreToolUse({ session_id: 'sess-doc', cwd: '/projects/test' }));
        expect(readFileSync(crumbs(engine).cwd, 'utf-8')).toBe('sess-doc');
        expect(existsSync(crumbs('unattributed').cwd)).toBe(false);
      },
    );

    it('keeps each documented engine out of the other engines breadcrumb pools', () => {
      for (const engine of STAMPED_HOOK_ENGINES) {
        const stamp = documentedStamp(engine);
        expect(stamp).toBe(engine);
        process.env.MCP_CLIENT = stamp;
        processHook(makePreToolUse({ session_id: `sess-${engine}`, cwd: '/projects/test' }));
      }
      const registered = createDefaultRegistry().getRegistered();
      for (const engine of STAMPED_HOOK_ENGINES) {
        const adapter = registered.find((candidate) => candidate.platformName === engine)!;
        const pool = sessionBreadcrumbs(tmpDir, sessionBreadcrumbWriters(adapter));
        expect(pool.cwd('/projects/test')).toBe(`sess-${engine}`);
      }
    });

    it('ignores an engine name it does not know and keeps detecting Claude Code', () => {
      process.env.MCP_CLIENT = 'vscode';
      process.env.CLAUDECODE = '1';
      processHook(makePreToolUse({ session_id: 'sess-claude', cwd: '/projects/test' }));
      expect(readFileSync(crumbs('claude-code').cwd, 'utf-8')).toBe('sess-claude');
    });

    it('files a hook naming only unknown engines as unattributed and warns once, naming each unknown name', () => {
      const stderrWriteSpy = jest.spyOn(process.stderr, 'write').mockImplementation(() => true);
      const warnings = () =>
        stderrWriteSpy.mock.calls
          .map((args) => String(args[0]))
          .filter((line) => line.includes('no engine Preflight knows'));
      process.env.MCP_CLIENT = '../escape';
      process.env.NEW_RELIC_AI_PLATFORM = 'vscode';
      processHook(makePreToolUse({ session_id: undefined, cwd: '/projects/test' }));
      expect(warnings()).toHaveLength(0);
      processHook(makePreToolUse({ session_id: 'sess-x', cwd: '/projects/test' }));
      processHook(makePreToolUse({ session_id: 'sess-x', cwd: '/projects/test' }));
      expect(warnings()).toHaveLength(1);
      expect(warnings()[0]).toContain('MCP_CLIENT="../escape"');
      expect(warnings()[0]).toContain('NEW_RELIC_AI_PLATFORM="vscode"');
      expect(readFileSync(crumbs('unattributed').cwd, 'utf-8')).toBe('sess-x');
      expect(readFileSync(resolve(tmpDir, 'session-by-cwd', '-projects-test.txt'), 'utf-8')).toBe(
        'sess-x',
      );
      expect(existsSync(resolve(tmpDir, 'escape'))).toBe(false);
      stderrWriteSpy.mockRestore();
    });

    it('warns again for a fresh storage dir, not once per module load', () => {
      const stderrWriteSpy = jest.spyOn(process.stderr, 'write').mockImplementation(() => true);
      const warnings = () =>
        stderrWriteSpy.mock.calls
          .map((args) => String(args[0]))
          .filter((line) => line.includes('no engine Preflight knows'));
      process.env.MCP_CLIENT = 'not-an-engine';
      const other = resolve(tmpdir(), `nr-hook-other-${Date.now()}-${Math.random()}`);
      try {
        processHook(makePreToolUse({ session_id: 'sess-x', cwd: '/projects/test' }));
        process.env.NEW_RELIC_AI_MCP_STORAGE_PATH = other;
        processHook(makePreToolUse({ session_id: 'sess-x', cwd: '/projects/test' }));
        processHook(makePreToolUse({ session_id: 'sess-x', cwd: '/projects/test' }));
        expect(warnings()).toHaveLength(2);
      } finally {
        stderrWriteSpy.mockRestore();
        rmSync(other, { recursive: true, force: true });
      }
    });

    it('stays quiet when the install already recorded a warning for the same name', () => {
      const stderrWriteSpy = jest.spyOn(process.stderr, 'write').mockImplementation(() => true);
      const warnings = () =>
        stderrWriteSpy.mock.calls
          .map((args) => String(args[0]))
          .filter((line) => line.includes('no engine Preflight knows'));
      writeFileSync(resolve(tmpDir, 'unknown-engine-warned'), 'MCP_CLIENT="not-an-engine"');
      process.env.MCP_CLIENT = 'not-an-engine';
      try {
        processHook(makePreToolUse({ session_id: 'sess-x', cwd: '/projects/test' }));
        expect(warnings()).toHaveLength(0);
        expect(readFileSync(crumbs('unattributed').cwd, 'utf-8')).toBe('sess-x');
        process.env.MCP_CLIENT = 'also-not-an-engine';
        processHook(makePreToolUse({ session_id: 'sess-x', cwd: '/projects/test' }));
        expect(warnings()).toHaveLength(1);
      } finally {
        stderrWriteSpy.mockRestore();
      }
    });

    it('warns again when the unrecognized engine name changes, then stays quiet', () => {
      const stderrWriteSpy = jest.spyOn(process.stderr, 'write').mockImplementation(() => true);
      const warnings = () =>
        stderrWriteSpy.mock.calls
          .map((args) => String(args[0]))
          .filter((line) => line.includes('no engine Preflight knows'));
      try {
        process.env.MCP_CLIENT = 'typo-one';
        processHook(makePreToolUse({ session_id: 'sess-x', cwd: '/projects/test' }));
        process.env.MCP_CLIENT = 'claude-cod';
        processHook(makePreToolUse({ session_id: 'sess-x', cwd: '/projects/test' }));
        processHook(makePreToolUse({ session_id: 'sess-x', cwd: '/projects/test' }));
        expect(warnings()).toEqual([
          expect.stringContaining('MCP_CLIENT="typo-one"'),
          expect.stringContaining('MCP_CLIENT="claude-cod"'),
        ]);
      } finally {
        stderrWriteSpy.mockRestore();
      }
    });

    it('warns on every failed breadcrumb write', () => {
      const stderrWriteSpy = jest.spyOn(process.stderr, 'write').mockImplementation(() => true);
      process.env.CLAUDECODE = '1';
      mkdirSync(resolve(tmpDir, 'breadcrumbs'), { recursive: true });
      writeFileSync(resolve(tmpDir, 'breadcrumbs', 'claude-code'), '');
      processHook(makePreToolUse({ session_id: 'sess-claude', cwd: '/projects/test' }));
      processHook(makePreToolUse({ session_id: 'sess-claude', cwd: '/projects/test' }));
      const lines = stderrWriteSpy.mock.calls.map((args) => String(args[0]));
      stderrWriteSpy.mockRestore();
      expect(lines.filter((line) => line.includes('cannot write PPID breadcrumb'))).toHaveLength(2);
      expect(lines.filter((line) => line.includes('cannot write cwd breadcrumb'))).toHaveLength(2);
    });

    it('reads the ancestor pids once per event for both breadcrumb layouts', () => {
      process.env.CLAUDECODE = '1';
      const origReadFile = _procFs.readFile;
      const reads: string[] = [];
      _procFs.readFile = (path: string): string => {
        reads.push(path);
        throw new Error('ENOENT');
      };
      try {
        processHook(makePreToolUse({ session_id: 'sess-claude', cwd: '/projects/test' }));
      } finally {
        _procFs.readFile = origReadFile;
      }
      expect(reads).toEqual([`/proc/${process.ppid}/stat`]);
      expect(readFileSync(crumbs('claude-code').ppid, 'utf-8')).toBe('sess-claude');
      expect(readFileSync(resolve(tmpDir, 'session-by-ppid', `${process.ppid}.txt`), 'utf-8')).toBe(
        'sess-claude',
      );
    });

    it('writes no untagged copy when the tagged write fails', () => {
      process.env.CLAUDECODE = '1';
      mkdirSync(resolve(tmpDir, 'breadcrumbs'), { recursive: true });
      writeFileSync(resolve(tmpDir, 'breadcrumbs', 'claude-code'), '');
      processHook(makePreToolUse({ session_id: 'sess-claude', cwd: '/projects/test' }));
      expect(existsSync(resolve(tmpDir, 'session-by-ppid'))).toBe(false);
      expect(existsSync(resolve(tmpDir, 'session-by-cwd'))).toBe(false);
    });

    it("refreshes an unchanged cwd breadcrumb's mtime on every event", () => {
      process.env.CLAUDECODE = '1';
      processHook(makePreToolUse({ session_id: 'sess-claude', cwd: '/projects/test' }));
      const old = new Date(Date.now() - 60_000);
      utimesSync(crumbs('claude-code').cwd, old, old);
      processHook(makePreToolUse({ session_id: 'sess-claude', cwd: '/projects/test' }));
      expect(statSync(crumbs('claude-code').cwd).mtimeMs).toBeGreaterThan(old.getTime() + 30_000);
    });

    it('knows exactly the registered platforms', () => {
      const registered = createDefaultRegistry()
        .getRegistered()
        .map((a) => a.platformName);
      expect([...registered].sort()).toEqual([...PLATFORM_NAMES].sort());
    });
  });

  // ---------------------------------------------------------------------------
  // getLinuxAncestorPids
  // ---------------------------------------------------------------------------
  describe('getLinuxAncestorPids()', () => {
    let originalReadFile: typeof _procFs.readFile;

    beforeEach(() => {
      originalReadFile = _procFs.readFile;
    });

    afterEach(() => {
      _procFs.readFile = originalReadFile;
    });

    function mockProc(statMap: Record<string, string>): void {
      _procFs.readFile = (path: string): string => {
        if (path in statMap) return statMap[path]!;
        if (/^\/proc\/\d+\/stat$/.test(path)) {
          throw Object.assign(new Error(`ENOENT: ${path}`), { code: 'ENOENT' });
        }
        // Real call for non-/proc/ paths (other tests in this file use real fs)
        throw Object.assign(new Error(`unexpected readFile: ${path}`), { code: 'ENOENT' });
      };
    }

    it('returns [startPpid] when /proc/<pid>/stat is not readable', () => {
      mockProc({}); // all /proc/ reads throw ENOENT
      expect(getLinuxAncestorPids(1001)).toEqual([1001]);
    });

    it('walks one intermediate shell process (the WSL+fish case)', () => {
      // claude=1000, sh=1001, collector ppid=1001
      mockProc({
        '/proc/1001/stat': '1001 (sh) S 1000 1001 1000 0 -1 0 0 0 0 0 0 0 0 0 20 0 1 0 0',
        // /proc/1000/stat not present → stops there
      });
      expect(getLinuxAncestorPids(1001)).toEqual([1001, 1000]);
    });

    it('handles process names that contain parentheses', () => {
      // lastIndexOf(')') must find the field-separator paren, not one inside the name
      mockProc({
        '/proc/2000/stat': '2000 (my(app)name) S 1999 2000 2000 0 -1 0 0 0 0 0',
      });
      expect(getLinuxAncestorPids(2000)).toEqual([2000, 1999]);
    });

    it('does not include PID 1 (init/systemd)', () => {
      mockProc({
        '/proc/100/stat': '100 (daemon) S 1 100 100 0 -1 0 0 0 0 0 0 0 0 0 20 0 1 0 0',
      });
      // ppid of 100 is 1 → stop condition: parentPid <= 1
      expect(getLinuxAncestorPids(100)).toEqual([100]);
    });

    it('does not include PID 0', () => {
      mockProc({
        '/proc/50/stat': '50 (kthread) S 0 0 0 0 -1 0 0 0 0 0 0 0 0 0 20 0 1 0 0',
      });
      expect(getLinuxAncestorPids(50)).toEqual([50]);
    });

    it('stops at maxDepth and returns startPpid + that many ancestors', () => {
      // Chain: 100 → 99 → 98 → 97 → 96 → 95 (unlimited)
      const statMap: Record<string, string> = {};
      for (let pid = 100; pid > 90; pid--) {
        statMap[`/proc/${pid}/stat`] = `${pid} (proc) S ${pid - 1} ${pid} ${pid} 0 -1 0`;
      }
      mockProc(statMap);
      // default maxDepth=5: starts with [100], walks 5 times → [100,99,98,97,96,95]
      const result = getLinuxAncestorPids(100);
      expect(result).toHaveLength(6);
      expect(result[0]).toBe(100);
      expect(result[5]).toBe(95);

      // explicit maxDepth=2: [100, 99, 98]
      expect(getLinuxAncestorPids(100, 2)).toEqual([100, 99, 98]);
    });

    it('breaks on a cycle and does not loop infinitely', () => {
      // 100 → 99 → 100 (cycle)
      mockProc({
        '/proc/100/stat': '100 (proc) S 99 100 100 0 -1 0',
        '/proc/99/stat': '99 (proc) S 100 99 99 0 -1 0', // cycle back to 100
      });
      const result = getLinuxAncestorPids(100);
      expect(result).toEqual([100, 99]); // stops before re-adding 100
    });

    it('returns [startPpid] when stat has no closing parenthesis', () => {
      mockProc({ '/proc/300/stat': '300 malformed-no-parens' });
      expect(getLinuxAncestorPids(300)).toEqual([300]);
    });

    it('returns [startPpid] when parsed ppid is NaN', () => {
      mockProc({ '/proc/400/stat': '400 (proc) S notanumber ...' });
      expect(getLinuxAncestorPids(400)).toEqual([400]);
    });
  });

  // ---------------------------------------------------------------------------
  // readStdinSync (/dev/stdin has no Windows equivalent)
  // ---------------------------------------------------------------------------
  describe('readStdinSync()', () => {
    const originalPlatform = process.platform;
    let originalReadFileSync: typeof _stdinFs.readFileSync;

    beforeEach(() => {
      originalReadFileSync = _stdinFs.readFileSync;
    });

    afterEach(() => {
      Object.defineProperty(process, 'platform', { value: originalPlatform, configurable: true });
      _stdinFs.readFileSync = originalReadFileSync;
    });

    it('reads /dev/stdin on POSIX platforms', () => {
      Object.defineProperty(process, 'platform', { value: 'linux', configurable: true });
      const calls: Array<string | number> = [];
      _stdinFs.readFileSync = (pathOrFd) => {
        calls.push(pathOrFd);
        return '{"hook_event_name":"PreToolUse"}';
      };
      expect(readStdinSync()).toBe('{"hook_event_name":"PreToolUse"}');
      expect(calls).toEqual(['/dev/stdin']);
    });

    it('reads via the stdin fd on Windows, not /dev/stdin', () => {
      Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
      const calls: Array<string | number> = [];
      _stdinFs.readFileSync = (pathOrFd) => {
        calls.push(pathOrFd);
        return '{}';
      };
      readStdinSync();
      expect(calls).toEqual([process.stdin.fd]);
    });

    it('falls back to the inherited stdin fd when /dev/stdin re-open is denied (EACCES)', () => {
      // Reproduces the WSL boundary case: a Windows-host Claude Code process
      // spawns this script inside WSL via wsl.exe. The piped stdin's
      // underlying inode is root-owned, so re-opening /dev/stdin
      // (-> /proc/self/fd/0) fails permission checks even though the
      // already-inherited fd 0 is readable.
      Object.defineProperty(process, 'platform', { value: 'linux', configurable: true });
      const calls: Array<string | number> = [];
      _stdinFs.readFileSync = (pathOrFd) => {
        calls.push(pathOrFd);
        if (pathOrFd === '/dev/stdin') {
          const err = new Error("EACCES: permission denied, open '/dev/stdin'");
          (err as NodeJS.ErrnoException).code = 'EACCES';
          throw err;
        }
        return '{"hook_event_name":"PreToolUse"}';
      };
      expect(readStdinSync()).toBe('{"hook_event_name":"PreToolUse"}');
      expect(calls).toEqual(['/dev/stdin', process.stdin.fd]);
    });

    it('falls back to the inherited stdin fd when /dev/stdin is a socket (ENXIO)', () => {
      // Reproduces VS Code Copilot Chat's hook spawn: an Electron/Node parent
      // backs a `stdio: 'pipe'` child with a socketpair rather than a FIFO,
      // and open() on a unix socket via /proc/self/fd fails with ENXIO even
      // though the inherited fd 0 reads normally.
      Object.defineProperty(process, 'platform', { value: 'linux', configurable: true });
      const calls: Array<string | number> = [];
      _stdinFs.readFileSync = (pathOrFd) => {
        calls.push(pathOrFd);
        if (pathOrFd === '/dev/stdin') {
          const err = new Error("ENXIO: no such device or address, open '/dev/stdin'");
          (err as NodeJS.ErrnoException).code = 'ENXIO';
          throw err;
        }
        return '{"hook_event_name":"PreToolUse"}';
      };
      expect(readStdinSync()).toBe('{"hook_event_name":"PreToolUse"}');
      expect(calls).toEqual(['/dev/stdin', process.stdin.fd]);
    });

    it('propagates the error when the fd fallback also fails', () => {
      Object.defineProperty(process, 'platform', { value: 'linux', configurable: true });
      const calls: Array<string | number> = [];
      _stdinFs.readFileSync = (pathOrFd) => {
        calls.push(pathOrFd);
        const err = new Error('EBADF: bad file descriptor, read');
        (err as NodeJS.ErrnoException).code = 'EBADF';
        throw err;
      };
      expect(() => readStdinSync()).toThrow('EBADF');
      expect(calls).toEqual(['/dev/stdin', process.stdin.fd]);
    });
  });

  describe('collector-script — GitHub Copilot CLI tool_result payloads', () => {
    // The Copilot CLI puts the tool outcome under `tool_result` with a
    // `result_type` string, not under `tool_response` with a `success` boolean.
    // Verified against real CLI hook payloads captured on v1.0.78.
    const makeCopilotCliPost = (overrides: Record<string, unknown> = {}) =>
      JSON.stringify({
        hook_event_name: 'PostToolUse',
        session_id: 'cc25c3e5-5475-4c5b-861b-dc5637fd04da',
        cwd: '/home/dev/project',
        tool_name: 'Bash',
        tool_input: { command: 'echo hi', description: 'Echo' },
        tool_result: { result_type: 'success', text_result_for_llm: 'hi\n' },
        ...overrides,
      });

    it('records a non-zero outputSize from tool_result', () => {
      processHook(makeCopilotCliPost());
      const events = readBufferEvents();
      expect(events).toHaveLength(1);
      expect(events[0].mode).toBe('post');
      expect(events[0].outputSize).toBeGreaterThan(0);
    });

    it('treats result_type "success" as a successful call', () => {
      processHook(makeCopilotCliPost());
      expect(readBufferEvents()[0].success).toBe(true);
    });

    it('treats result_type "failure" as a failed call', () => {
      processHook(
        makeCopilotCliPost({
          tool_result: { result_type: 'failure', text_result_for_llm: 'boom' },
        }),
      );
      expect(readBufferEvents()[0].success).toBe(false);
    });

    it('still prefers tool_response when both fields are present', () => {
      processHook(
        makeCopilotCliPost({
          tool_response: { success: false },
          tool_result: { result_type: 'success' },
        }),
      );
      expect(readBufferEvents()[0].success).toBe(false);
    });

    it('defaults to success when neither field carries an outcome', () => {
      processHook(makeCopilotCliPost({ tool_result: { text_result_for_llm: 'hi' } }));
      expect(readBufferEvents()[0].success).toBe(true);
    });
  });

  describe('collector-script — Gemini CLI hook event names (https://github.com/google-gemini/gemini-cli/blob/main/docs/hooks/reference.md)', () => {
    it('writes a pre event when hook_event_name is "BeforeTool"', () => {
      processHook(makeGeminiBeforeTool());
      const events = readBufferEvents();
      expect(events).toHaveLength(1);
      expect(events[0].mode).toBe('pre');
      expect(events[0].tool).toBe('read_file');
    });

    it('writes a successful post event when tool_response has no error field', () => {
      processHook(makeGeminiAfterTool());
      const events = readBufferEvents();
      expect(events).toHaveLength(1);
      expect(events[0].mode).toBe('post');
      expect(events[0].success).toBe(true);
    });

    it('writes a failed post event when tool_response.error is present', () => {
      processHook(
        makeGeminiAfterTool({
          tool_response: { llmContent: 'boom', returnDisplay: 'boom', error: 'file not found' },
        }),
      );
      const events = readBufferEvents();
      expect(events[0].success).toBe(false);
    });

    it('captures session_id the same way Claude Code does', () => {
      processHook(makeGeminiBeforeTool());
      const events = readBufferEvents();
      expect(events[0].sessionId).toBe('gemini-sess-001');
    });

    it('captures transcript_path as transcriptPath', () => {
      processHook(makeGeminiBeforeTool());
      const events = readBufferEvents();
      expect(events[0].transcriptPath).toBe('/tmp/gemini-transcript.json');
    });

    it('still ignores a genuinely unknown hook_event_name', () => {
      processHook(makeGeminiBeforeTool({ hook_event_name: 'PreCompact' }));
      expect(readBufferEvents()).toHaveLength(0);
    });
  });

  describe('collector-script — Gemini CLI stdout contract (https://github.com/google-gemini/gemini-cli/blob/main/docs/hooks/index.md)', () => {
    it('writes "{}" to stdout when MCP_CLIENT is "gemini-cli"', () => {
      process.env.MCP_CLIENT = 'gemini-cli';
      processHook(makeGeminiAfterTool());
      expect(stdoutSpy).toHaveBeenCalledWith('{}\n');
    });

    it('writes "{}" to stdout when MCP_CLIENT spells Gemini CLI another way', () => {
      process.env.MCP_CLIENT = 'Gemini_CLI';
      processHook(makeGeminiAfterTool());
      expect(stdoutSpy).toHaveBeenCalledWith('{}\n');
    });

    it('writes "{}" to stdout when NEW_RELIC_AI_PLATFORM is "gemini-cli"', () => {
      process.env.NEW_RELIC_AI_PLATFORM = 'gemini-cli';
      processHook(makeGeminiBeforeTool());
      expect(stdoutSpy).toHaveBeenCalledWith('{}\n');
    });

    it('does not write to stdout for a Claude Code event', () => {
      processHook(makePreToolUse());
      expect(stdoutSpy).not.toHaveBeenCalled();
    });

    it('does not write to stdout for a Gemini CLI-shaped event when neither env var is set', () => {
      processHook(makeGeminiBeforeTool());
      expect(stdoutSpy).not.toHaveBeenCalled();
    });
  });

  describe('collector-script — Antigravity hook events (https://antigravity.google/docs/hooks)', () => {
    it('writes a pre event with tool from toolCall.name and toolUseId from stepIdx', () => {
      delete process.env.NEW_RELIC_AI_MCP_BUFFER_PATH;
      process.env.NEW_RELIC_AI_MCP_STORAGE_PATH = tmpDir;
      processHook(makeAntigravityPreToolUse(), 'PreToolUse');

      const events = readBufferLines('agy-conv-001');
      expect(events).toHaveLength(1);
      const event = events[0]!;
      expect(event.mode).toBe('pre');
      expect(event.tool).toBe('run_command');
      expect(event.toolUseId).toBe('agy-conv-001:19');
      expect(event.sessionId).toBe('agy-conv-001');
    });

    it('replies with {"decision":"allow"} on stdout for PreToolUse', () => {
      processHook(makeAntigravityPreToolUse(), 'PreToolUse');
      expect(stdoutSpy).toHaveBeenCalledWith('{"decision":"allow"}\n');
    });

    it('writes a post event with tool from toolCall.name and toolUseId from stepIdx', () => {
      delete process.env.NEW_RELIC_AI_MCP_BUFFER_PATH;
      process.env.NEW_RELIC_AI_MCP_STORAGE_PATH = tmpDir;
      processHook(makeAntigravityPostToolUse(), 'PostToolUse');

      const events = readBufferLines('agy-conv-001');
      expect(events).toHaveLength(1);
      const event = events[0]!;
      expect(event.mode).toBe('post');
      expect(event.tool).toBe('run_command');
      expect(event.toolUseId).toBe('agy-conv-001:19');
      expect(event.success).toBe(true);
    });

    it('reports success: false when PostToolUse carries a non-empty error', () => {
      delete process.env.NEW_RELIC_AI_MCP_BUFFER_PATH;
      process.env.NEW_RELIC_AI_MCP_STORAGE_PATH = tmpDir;
      processHook(makeAntigravityPostToolUse({ error: 'exit status 1' }), 'PostToolUse');

      const events = readBufferLines('agy-conv-001');
      const event = events[0]!;
      expect(event.success).toBe(false);
      expect(event.error).toBe('exit status 1');
    });

    it('pairs each conversation’s step with its own pre when one engine drains two conversations at the same step', () => {
      delete process.env.NEW_RELIC_AI_MCP_BUFFER_PATH;
      process.env.NEW_RELIC_AI_MCP_STORAGE_PATH = tmpDir;
      const records: ToolCallRecord[] = [];
      const store = new LocalStore(tmpDir);
      const engine = new HookEventProcessor({
        store,
        drainAllSessions: true,
        onRecord: (r) => records.push(r),
      });
      const call = (conversationId: string, name: string) => ({
        conversationId,
        stepIdx: 3,
        toolCall: { name, args: {} },
      });

      processHook(makeAntigravityPreToolUse(call('agy-conv-a', 'view_file')), 'PreToolUse');
      processHook(makeAntigravityPreToolUse(call('agy-conv-b', 'run_command')), 'PreToolUse');
      engine.processEvents(store.drainAllBuffers());
      processHook(makeAntigravityPostToolUse(call('agy-conv-a', 'view_file')), 'PostToolUse');
      processHook(makeAntigravityPostToolUse(call('agy-conv-b', 'run_command')), 'PostToolUse');
      engine.processEvents(store.drainAllBuffers());

      expect(records.map((r) => [r.sessionId, r.toolName, r.success]).sort()).toEqual([
        ['agy-conv-a', 'view_file', true],
        ['agy-conv-b', 'run_command', true],
      ]);
      expect(engine.pendingCount).toBe(0);
    });

    it('uses the bare stepIdx as the toolUseId when the payload has no conversationId', () => {
      delete process.env.NEW_RELIC_AI_MCP_BUFFER_PATH;
      process.env.NEW_RELIC_AI_MCP_STORAGE_PATH = tmpDir;
      processHook(makeAntigravityPreToolUse({ conversationId: undefined }), 'PreToolUse');

      expect(readBufferLines('unknown')[0]!.toolUseId).toBe('19');
    });

    it('gives both events one minted toolUseId when stepIdx is not a number', () => {
      delete process.env.NEW_RELIC_AI_MCP_BUFFER_PATH;
      process.env.NEW_RELIC_AI_MCP_STORAGE_PATH = tmpDir;
      processHook(makeAntigravityPreToolUse({ stepIdx: undefined }), 'PreToolUse');
      processHook(makeAntigravityPostToolUse({ stepIdx: undefined }), 'PostToolUse');

      const events = readBufferLines('agy-conv-001');
      expect(events.map((e) => e.mode)).toEqual(['pre', 'post']);
      expect(events[0]!.toolUseId).toEqual(expect.any(String));
      expect(events[1]!.toolUseId).toBe(events[0]!.toolUseId);
    });

    it('replies with only {} on stdout for PostToolUse, never a decision field (#793)', () => {
      processHook(makeAntigravityPostToolUse(), 'PostToolUse');
      expect(stdoutSpy).toHaveBeenCalledTimes(1);
      expect(stdoutSpy).toHaveBeenCalledWith('{}\n');
    });

    it('matches the event-name argument case-insensitively', () => {
      delete process.env.NEW_RELIC_AI_MCP_BUFFER_PATH;
      process.env.NEW_RELIC_AI_MCP_STORAGE_PATH = tmpDir;
      processHook(makeAntigravityPostToolUse(), 'posttooluse');

      expect(readBufferLines('agy-conv-001')[0]!.mode).toBe('post');
      expect(stdoutSpy).toHaveBeenCalledWith('{}\n');
    });

    it("accepts the post-tool / pre-tool markers other platforms' hook commands use", () => {
      delete process.env.NEW_RELIC_AI_MCP_BUFFER_PATH;
      process.env.NEW_RELIC_AI_MCP_STORAGE_PATH = tmpDir;
      // No error key, so only the argument can mark this one as PostToolUse.
      processHook(makeAntigravityPostToolUse({ error: undefined }), 'post-tool');
      processHook(makeAntigravityPostToolUse(), 'pre-tool');

      expect(readBufferLines('agy-conv-001').map((e) => e.mode)).toEqual(['post', 'pre']);
      expect(stdoutSpy).toHaveBeenNthCalledWith(1, '{}\n');
      expect(stdoutSpy).toHaveBeenNthCalledWith(2, '{"decision":"allow"}\n');
    });

    it('the PreToolUse argument wins over a payload carrying an error key', () => {
      delete process.env.NEW_RELIC_AI_MCP_BUFFER_PATH;
      process.env.NEW_RELIC_AI_MCP_STORAGE_PATH = tmpDir;
      processHook(makeAntigravityPostToolUse(), 'PreToolUse');

      expect(readBufferLines('agy-conv-001')[0]!.mode).toBe('pre');
      expect(stdoutSpy).toHaveBeenCalledWith('{"decision":"allow"}\n');
    });

    it('without an event-name argument, treats a payload carrying an error key as PostToolUse', () => {
      delete process.env.NEW_RELIC_AI_MCP_BUFFER_PATH;
      process.env.NEW_RELIC_AI_MCP_STORAGE_PATH = tmpDir;
      processHook(makeAntigravityPostToolUse());

      expect(readBufferLines('agy-conv-001')[0]!.mode).toBe('post');
      expect(stdoutSpy).toHaveBeenCalledTimes(1);
      expect(stdoutSpy).toHaveBeenCalledWith('{}\n');
    });

    it('without an event-name argument, still treats a toolCall payload with no error key as PreToolUse', () => {
      processHook(makeAntigravityPreToolUse());
      expect(stdoutSpy).toHaveBeenCalledWith('{"decision":"allow"}\n');
    });

    it('ignores the event-name argument for payloads that name their own event', () => {
      processHook(makePreToolUse(), 'PostToolUse');
      const events = readBufferEvents();
      expect(events).toHaveLength(1);
      expect(events[0]!.mode).toBe('pre');
      expect(stdoutSpy).not.toHaveBeenCalled();
    });

    it('does not misfire on a Claude Code PreToolUse payload (no toolCall key)', () => {
      processHook(makePreToolUse());
      // Claude Code's own pretooluse branch should still handle this, not the
      // Antigravity one — same buffer file (no conversationId), tool preserved.
      const events = readBufferEvents();
      expect(events).toHaveLength(1);
      expect(events[0]!.tool).toBe('Read');
    });
  });
});

describe('a tool call without tool_use_id', () => {
  const SESSION = 'sess-noid';
  const POLL_MS = 10;
  let clock: ReturnType<typeof jest.spyOn>;

  beforeEach(() => {
    delete process.env.NEW_RELIC_AI_MCP_BUFFER_PATH;
    clock = jest.spyOn(Date, 'now').mockReturnValue(1_000_000);
  });

  afterEach(() => {
    clock.mockRestore();
    jest.useRealTimers();
  });

  function hook(mode: 'pre' | 'post', tool: string, at: number): void {
    clock.mockReturnValue(at);
    const make = mode === 'pre' ? makePreToolUse : makePostToolUse;
    processHook(make({ tool_use_id: undefined, session_id: SESSION, tool_name: tool }));
  }

  function bufferIds(): unknown[] {
    return readFileSync(resolve(tmpDir, `buffer-${SESSION}.jsonl`), 'utf-8')
      .trim()
      .split('\n')
      .filter(Boolean)
      .map((line) => (JSON.parse(line) as Record<string, unknown>).toolUseId);
  }

  function mintedEntries(): string[] {
    return readdirSync(resolve(tmpDir, `minted-ids-buffer-${SESSION}`));
  }

  interface Outcome {
    readonly at: number;
    readonly success: boolean;
    readonly durationMs: number | null;
  }

  function startEngine(
    records: Outcome[],
    amends: Outcome[],
    { store, drainAllSessions = false }: { store: LocalStore; drainAllSessions?: boolean } = {
      store: new LocalStore(tmpDir, SESSION),
    },
  ) {
    jest.useFakeTimers({ doNotFake: ['Date'] });
    const outcome = ({ timestamp, success, durationMs }: ToolCallRecord) => ({
      at: timestamp,
      success,
      durationMs,
    });
    const engine = new HookEventProcessor({
      store,
      drainAllSessions,
      pollIntervalMs: POLL_MS,
      onRecord: (r) => records.push(outcome(r)),
      onRecordAmend: (r) => amends.push(outcome(r)),
    });
    engine.start();
    return {
      pollAt(at: number) {
        clock.mockReturnValue(at);
        jest.advanceTimersByTime(POLL_MS);
      },
      stop() {
        engine.stop();
        engine.persistCountedIdsOfSavedSessions([SESSION]);
      },
    };
  }

  it('stamps the post with the id minted for its pre', () => {
    hook('pre', 'Read', 1_000);
    hook('post', 'Read', 2_000);

    const [pre, post] = bufferIds();
    expect(pre).toEqual(expect.any(String));
    expect(post).toBe(pre);
  });

  it('gives parallel same-tool calls their ids oldest first, and only within a tool', () => {
    hook('pre', 'Read', 1_000);
    hook('pre', 'Bash', 2_000);
    hook('pre', 'Read', 3_000);
    hook('post', 'Read', 4_000);
    hook('post', 'Read', 5_000);
    hook('post', 'Bash', 6_000);

    const [read1, bash, read2, ...posts] = bufferIds();
    expect(new Set([read1, bash, read2]).size).toBe(3);
    expect(posts).toEqual([read1, read2, bash]);
  });

  it('matches a post to its pre whatever the case of the tool name', () => {
    hook('pre', 'Read', 1_000);
    hook('post', 'read', 2_000);

    const [pre, post] = bufferIds();
    expect(pre).toEqual(expect.any(String));
    expect(post).toBe(pre);
  });

  it('leaves a post without an id when no pre of its tool minted one', () => {
    hook('pre', 'Read', 1_000);
    hook('post', 'Bash', 2_000);

    const ids = bufferIds();
    expect(ids).toHaveLength(2);
    expect(ids[0]).toEqual(expect.any(String));
    expect(ids[1]).toBeUndefined();
  });

  it.each([
    ['Read', 'beforeReadFile'],
    ['Edit', 'afterFileEdit'],
  ])('never gives the id of a pending %s to Cursor %s, which has no pre', (tool, postOnlyEvent) => {
    const cursor = (hook_event_name: string, extra: Record<string, unknown>) =>
      processHook(JSON.stringify({ hook_event_name, conversation_id: SESSION, ...extra }));
    cursor('preToolUse', { tool_name: tool });
    cursor(postOnlyEvent, { file_path: '/projects/test/a.ts' });
    cursor('postToolUse', { tool_name: tool });

    const [pre, postOnly, post] = bufferIds();
    expect(pre).toEqual(expect.any(String));
    expect(postOnly).toBeUndefined();
    expect(post).toBe(pre);
  });

  it('does not stamp a post with the id of a pre older than any pairing window', () => {
    hook('pre', 'Read', 1_000);
    hook('post', 'Read', 1_000 + 41 * 60_000);
    hook('post', 'Read', 1_000 + 42 * 60_000);

    const ids = bufferIds();
    expect(ids).toHaveLength(3);
    expect(ids[0]).toEqual(expect.any(String));
    expect(ids.slice(1)).toEqual([undefined, undefined]);
  });

  it('deletes an expired id and gives the post the next one of its tool', () => {
    hook('pre', 'Read', 1_000);
    hook('pre', 'Read', 1_000 + 39 * 60_000);
    hook('post', 'Read', 1_000 + 41 * 60_000);

    const [, second, post] = bufferIds();
    expect(second).toEqual(expect.any(String));
    expect(post).toBe(second);
    expect(mintedEntries()).toEqual([expect.stringContaining(`.${String(second)}.`)]);
  });

  it.each([
    ['its session buffer', () => ({ store: new LocalStore(tmpDir, SESSION) })],
    ['a drain-all engine', () => ({ store: new LocalStore(tmpDir), drainAllSessions: true })],
    [
      'a buffer path override',
      () => {
        process.env.NEW_RELIC_AI_MCP_BUFFER_PATH = bufferPath;
        return { store: new LocalStore(tmpDir, bufferPath) };
      },
    ],
  ])(
    'pairs each later call with its own pre after a pre that never got a post times out, in %s',
    (_, makeEngineStore) => {
      const records: Outcome[] = [];
      const amends: Outcome[] = [];
      const engine = startEngine(records, amends, makeEngineStore());
      hook('pre', 'Read', 1_000);
      engine.pollAt(62_000);
      hook('pre', 'Read', 63_000);
      hook('post', 'Read', 63_400);
      engine.pollAt(63_500);
      hook('pre', 'Read', 64_000);
      hook('post', 'Read', 64_050);
      engine.pollAt(64_100);
      engine.stop();

      expect(records).toEqual([
        { at: 1_000, success: false, durationMs: null },
        { at: 63_000, success: true, durationMs: 400 },
        { at: 64_000, success: true, durationMs: 50 },
      ]);
      expect(amends).toEqual([]);
    },
  );

  it('pairs each later call with its own pre after an engine flushes a pre that never got a post', () => {
    const records: Outcome[] = [];
    const amends: Outcome[] = [];
    hook('pre', 'Read', 1_000);
    const first = startEngine(records, amends);
    first.pollAt(1_100);
    first.stop();

    const restarted = startEngine(records, amends);
    hook('pre', 'Read', 3_000);
    hook('post', 'Read', 3_400);
    restarted.pollAt(3_500);
    hook('pre', 'Read', 4_000);
    hook('post', 'Read', 4_050);
    restarted.pollAt(4_100);
    restarted.stop();

    expect(records).toEqual([
      { at: 1_000, success: false, durationMs: null },
      { at: 3_000, success: true, durationMs: 400 },
      { at: 4_000, success: true, durationMs: 50 },
    ]);
    expect(amends).toEqual([]);
  });

  it('pairs later calls with their own pres when the hooks send a numeric session id', () => {
    const records: Outcome[] = [];
    const engine = startEngine(records, [], {
      store: new LocalStore(tmpDir),
      drainAllSessions: true,
    });
    const numeric = (make: typeof makePreToolUse, at: number) => {
      clock.mockReturnValue(at);
      processHook(make({ tool_use_id: undefined, session_id: 12345, tool_name: 'Read' }));
    };
    numeric(makePreToolUse, 1_000);
    engine.pollAt(62_000);
    numeric(makePreToolUse, 63_000);
    numeric(makePostToolUse, 63_400);
    engine.pollAt(63_500);
    engine.stop();

    expect(records).toEqual([
      { at: 1_000, success: false, durationMs: null },
      { at: 63_000, success: true, durationMs: 400 },
    ]);
  });

  it('amends a timed-out call when its own post arrives late', () => {
    const records: Outcome[] = [];
    const amends: Outcome[] = [];
    const engine = startEngine(records, amends);
    hook('pre', 'Read', 1_000);
    engine.pollAt(62_000);
    hook('post', 'Read', 70_000);
    engine.pollAt(70_100);
    engine.stop();

    expect(records).toEqual([{ at: 1_000, success: false, durationMs: null }]);
    expect(amends).toEqual([{ at: 1_000, success: true, durationMs: 69_000 }]);
  });

  it('records a post as unpaired once its timed-out pre is past the late-post window', () => {
    const records: Outcome[] = [];
    const amends: Outcome[] = [];
    const engine = startEngine(records, amends);
    hook('pre', 'Read', 1_000);
    engine.pollAt(62_000);
    hook('post', 'Read', 200_000);
    engine.pollAt(200_100);
    engine.stop();

    expect(records).toEqual([
      { at: 1_000, success: false, durationMs: null },
      { at: 200_000, success: true, durationMs: null },
    ]);
    expect(amends).toEqual([]);
  });

  it('still hands a pre to its late post after two engines both counted it', () => {
    hook('pre', 'Read', 1_000);
    const redelivered = new LocalStore(tmpDir, SESSION).drainBuffer();
    for (const _ of [1, 2]) {
      const engine = new HookEventProcessor({
        store: new LocalStore(tmpDir, SESSION),
        onRecord: () => undefined,
      });
      engine.processEvents(redelivered);
      engine.stop();
    }
    hook('post', 'Read', 2_000);

    const minted = (redelivered[0] as { toolUseId?: string }).toolUseId;
    expect(minted).toEqual(expect.any(String));
    expect(bufferIds()).toEqual([minted]);
  });

  it('pairs a minted pre with an unstamped post of its tool in one engine', () => {
    const records: Outcome[] = [];
    const engine = startEngine(records, []);
    hook('pre', 'Read', 1_000);
    rmSync(resolve(tmpDir, `minted-ids-buffer-${SESSION}`), { recursive: true });
    hook('post', 'Read', 1_250);
    engine.pollAt(1_300);
    engine.stop();

    expect(records).toEqual([{ at: 1_000, success: true, durationMs: 250 }]);
  });

  it('counts a call once, as the first engine timeout, when another engine drains its post', () => {
    const records: Outcome[] = [];
    const amends: Outcome[] = [];
    hook('pre', 'Read', 1_000);
    const first = startEngine(records, amends);
    first.pollAt(1_100);
    first.stop();

    hook('post', 'Read', 2_000);
    const restarted = startEngine(records, amends);
    restarted.pollAt(2_100);
    restarted.stop();

    expect(records).toEqual([{ at: 1_000, success: false, durationMs: null }]);
    expect(amends).toEqual([]);
  });
});

describe('a Copilot CLI call reported without a tool id', () => {
  // The Copilot CLI sends no tool_use_id. Another postToolUse hook can rewrite
  // a result to failure, and then postToolUseFailure fires for the same call.
  const SESSION = 'sess-copilot-noid';
  const LS = { command: 'ls', description: 'List' };
  const PWD = { command: 'pwd', description: 'Print directory' };

  beforeEach(() => {
    delete process.env.NEW_RELIC_AI_MCP_BUFFER_PATH;
  });

  const copilot = (hook_event_name: string, tool_name: string, tool_input: unknown) => {
    const fields: Record<string, unknown> = { hook_event_name, session_id: SESSION, tool_name };
    fields.tool_input = tool_input;
    if (hook_event_name === 'PostToolUse') {
      fields.tool_result = { result_type: 'success', text_result_for_llm: 'ok' };
    }
    if (hook_event_name === 'PostToolUseFailure') fields.error = `${tool_name} was rewritten`;
    processHook(JSON.stringify(fields));
  };
  const pre = (tool: string, input: unknown = LS) => copilot('PreToolUse', tool, input);
  const post = (tool: string, input: unknown = LS) => copilot('PostToolUse', tool, input);
  const failure = (tool: string, input: unknown = LS) => copilot('PostToolUseFailure', tool, input);

  interface Stored {
    readonly tool: string;
    readonly success: boolean;
    readonly error: string | undefined;
  }

  /** What a store sees: each record, with its latest amend applied. */
  function stored(): Stored[] {
    const store = new LocalStore(tmpDir, SESSION);
    const events = store.drainBuffer();
    const byId = new Map<string, ToolCallRecord>();
    const processor = new HookEventProcessor({
      store,
      onRecord: (r) => byId.set(r.id, r),
      onRecordAmend: (r) => byId.set(r.id, r),
    });
    processor.processEvents(events);
    return [...byId.values()].map((r) => ({
      tool: r.toolName,
      success: r.success,
      error: r.error,
    }));
  }

  it('stores a success post then a failure for one call as one failed call', () => {
    pre('Bash');
    post('Bash');
    failure('Bash');

    expect(stored()).toEqual([{ tool: 'Bash', success: false, error: 'Bash was rewritten' }]);
  });

  it('stores the pair once when its failure is reported again', () => {
    pre('Bash');
    post('Bash');
    failure('Bash');
    failure('Bash');

    expect(stored()).toEqual([{ tool: 'Bash', success: false, error: 'Bash was rewritten' }]);
  });

  it('keeps two calls of one tool with the same input apart when the second fails', () => {
    pre('Bash');
    post('Bash');
    pre('Bash');
    failure('Bash');

    expect(stored()).toEqual([
      { tool: 'Bash', success: true, error: undefined },
      { tool: 'Bash', success: false, error: 'Bash was rewritten' },
    ]);
  });

  it.each([1, 2])('stores a single failure reported %i times as one failed call', (reports) => {
    pre('Bash');
    for (let i = 0; i < reports; i++) failure('Bash');

    expect(stored()).toEqual([{ tool: 'Bash', success: false, error: 'Bash was rewritten' }]);
  });

  it('pairs the failure with its own call when two calls of its tool run at once', () => {
    pre('Bash', LS);
    pre('Bash', PWD);
    post('Bash', LS);
    failure('Bash', LS);
    post('Bash', PWD);

    expect(stored()).toEqual([
      { tool: 'Bash', success: false, error: 'Bash was rewritten' },
      { tool: 'Bash', success: true, error: undefined },
    ]);
  });

  it('fails both calls when two parallel calls with one input are both rewritten', () => {
    pre('Bash');
    pre('Bash');
    post('Bash');
    failure('Bash');
    post('Bash');
    failure('Bash');

    expect(stored()).toEqual([
      { tool: 'Bash', success: false, error: 'Bash was rewritten' },
      { tool: 'Bash', success: false, error: 'Bash was rewritten' },
    ]);
  });

  it('gives each of two parallel calls with one input its own failure', () => {
    pre('Bash');
    pre('Bash');
    failure('Bash');
    failure('Bash');

    expect(stored()).toEqual([
      { tool: 'Bash', success: false, error: 'Bash was rewritten' },
      { tool: 'Bash', success: false, error: 'Bash was rewritten' },
    ]);
  });

  it('gives a genuine failure of a parallel call its own record', () => {
    pre('Bash', LS);
    pre('Bash', PWD);
    post('Bash', LS);
    failure('Bash', PWD);

    expect(stored()).toEqual([
      { tool: 'Bash', success: true, error: undefined },
      { tool: 'Bash', success: false, error: 'Bash was rewritten' },
    ]);
  });

  it('does not pair a failure whose input differs from the call it follows', () => {
    pre('Bash', LS);
    post('Bash', LS);
    failure('Bash', PWD);

    expect(stored()).toHaveLength(2);
  });

  it('does not pair a failure with a call that another call started after', () => {
    pre('Bash');
    post('Bash');
    pre('Read', { path: '/projects/a.ts' });
    post('Read', { path: '/projects/a.ts' });
    failure('Bash');

    expect(stored()).toEqual([
      { tool: 'Bash', success: true, error: undefined },
      { tool: 'Read', success: true, error: undefined },
      { tool: 'Bash', success: false, error: 'Bash was rewritten' },
    ]);
  });
});
