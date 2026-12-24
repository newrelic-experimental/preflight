import { jest, describe, it, expect, beforeEach, afterEach } from '@jest/globals';
import { QwenCodeAdapter } from './qwen-code-adapter.js';

let stderrSpy: ReturnType<typeof jest.spyOn>;
const savedEnv: Record<string, string | undefined> = {};

beforeEach(() => {
  stderrSpy = jest.spyOn(console, 'error').mockImplementation(() => undefined);
  for (const key of [
    'QWEN_CODE_CLI',
    'QWEN_PROJECT_DIR',
    'GEMINI_PROJECT_DIR',
    'CLAUDE_PROJECT_DIR',
    'MCP_CLIENT',
    'NEW_RELIC_AI_PLATFORM',
  ]) {
    savedEnv[key] = process.env[key];
    delete process.env[key];
  }
});

afterEach(() => {
  stderrSpy.mockRestore();
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

describe('QwenCodeAdapter', () => {
  const adapter = new QwenCodeAdapter();

  it('identifies as a community-tier full-hooks "qwen-code" platform', () => {
    expect(adapter.platformName).toBe('qwen-code');
    expect(adapter.visibilityLevel).toBe('full-hooks');
    expect(adapter.supportTier).toBe('community');
  });

  it('declares no token report hook, because Qwen hooks carry no output token counts', () => {
    expect('tokenReportHook' in adapter.capabilities).toBe(false);
  });

  describe('mapToolName', () => {
    it.each([
      ['read_file', 'Read'],
      ['write_file', 'Write'],
      ['edit', 'Edit'],
      ['run_shell_command', 'Bash'],
      ['glob', 'Glob'],
      ['grep_search', 'Grep'],
      ['agent', 'Agent'],
      ['task', 'Agent'],
      ['web_fetch', 'WebFetch'],
    ])('maps %s to %s', (platformName, expected) => {
      expect(adapter.mapToolName(platformName)).toBe(expected);
    });

    it.each([
      'list_directory',
      'notebook_edit',
      'skill',
      'lsp',
      'todo_write',
      'ask_user_question',
      'tool_search',
      'tool_call',
      'mcp__server__tool',
    ])('leaves the documented tool %s unmapped on purpose', (platformName) => {
      expect(adapter.mapToolName(platformName)).toBe('Unknown');
    });

    it('does not map Gemini CLI’s edit tool name, which Qwen renamed', () => {
      expect(adapter.mapToolName('replace')).toBe('Unknown');
    });
  });

  describe('normalizeToolCall', () => {
    it('maps run_shell_command to Bash and keeps the command', () => {
      const normalized = adapter.normalizeToolCall({
        tool: 'run_shell_command',
        timestamp: 3000,
        command: 'npm test',
      });
      expect(normalized.toolName).toBe('Bash');
      expect(normalized.platformToolName).toBe('run_shell_command');
      expect(normalized.platform).toBe('qwen-code');
      expect(normalized.command).toBe('npm test');
    });

    it('keeps the file path, error, sizes and session id', () => {
      const normalized = adapter.normalizeToolCall({
        tool: 'read_file',
        timestamp: 3000,
        success: false,
        error: 'File not found',
        filePath: '/src/app.ts',
        inputSizeBytes: 50,
        outputSizeBytes: 2000,
        sessionId: 'bb2456e9',
      });
      expect(normalized).toMatchObject({
        toolName: 'Read',
        success: false,
        error: 'File not found',
        filePath: '/src/app.ts',
        inputSizeBytes: 50,
        outputSizeBytes: 2000,
        sessionId: 'bb2456e9',
      });
    });

    it('maps an unknown tool to "Unknown" with the platform name preserved', () => {
      const normalized = adapter.normalizeToolCall({ tool: 'tool_search', timestamp: 3000 });
      expect(normalized.toolName).toBe('Unknown');
      expect(normalized.platformToolName).toBe('tool_search');
    });

    it('falls back to safe defaults when raw is not an object', () => {
      expect(adapter.normalizeToolCall(null)).toMatchObject({
        toolName: 'Unknown',
        platformToolName: 'unknown',
        platform: 'qwen-code',
        success: true,
        durationMs: null,
      });
    });
  });

  describe('getSessionMetadata', () => {
    it('returns platform "qwen-code"', () => {
      expect(adapter.getSessionMetadata().platform).toBe('qwen-code');
    });
  });

  describe('isSupported', () => {
    it.each([
      ['MCP_CLIENT', 'qwen-code'],
      ['MCP_CLIENT', 'Qwen_Code'],
      ['NEW_RELIC_AI_PLATFORM', 'qwen-code'],
    ])('returns true when %s=%s', (key, value) => {
      process.env[key] = value;
      expect(adapter.isSupported()).toBe(true);
    });

    it('returns true when QWEN_CODE_CLI is set, as it is for every process Qwen starts', () => {
      process.env.QWEN_CODE_CLI = '1';
      expect(adapter.isSupported()).toBe(true);
    });

    it('returns false for the project-dir names alone, which Qwen shares with other engines', () => {
      process.env.QWEN_PROJECT_DIR = '/p';
      process.env.GEMINI_PROJECT_DIR = '/p';
      process.env.CLAUDE_PROJECT_DIR = '/p';
      expect(adapter.isSupported()).toBe(false);
    });

    it('returns false for Gemini CLI, the engine Qwen Code was forked from', () => {
      process.env.MCP_CLIENT = 'gemini-cli';
      expect(adapter.isSupported()).toBe(false);
    });
  });

  describe('getHookInstallInstructions', () => {
    it('documents the settings file, every event the collector records, and the MCP_CLIENT stamp', () => {
      const instructions = adapter.getHookInstallInstructions();
      expect(instructions).toContain('~/.qwen/settings.json');
      expect(instructions).toContain('"command": "preflight-collector"');
      expect(instructions).toContain('"env": { "MCP_CLIENT": "qwen-code" }');
      expect(instructions).toContain('-e MCP_CLIENT=qwen-code');
      for (const event of [
        'SessionStart',
        'UserPromptSubmit',
        'PreToolUse',
        'PostToolUse',
        'PostToolUseFailure',
        'Stop',
      ]) {
        expect(instructions).toContain(event);
      }
    });
  });

  describe('initialize', () => {
    it('completes without error', async () => {
      await expect(adapter.initialize({})).resolves.toBeUndefined();
    });
  });
});
