import { jest, describe, it, expect, beforeEach, afterEach } from '@jest/globals';
import { DevinAdapter } from './devin-adapter.js';

let stderrSpy: ReturnType<typeof jest.spyOn>;
const savedEnv: Record<string, string | undefined> = {};

beforeEach(() => {
  stderrSpy = jest.spyOn(console, 'error').mockImplementation(() => undefined);
  for (const key of [
    'WINDSURF_SESSION_ID',
    'WINDSURF_CONTEXT_ID',
    'DEVIN_PROJECT_DIR',
    'MCP_CLIENT',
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

describe('DevinAdapter', () => {
  const adapter = new DevinAdapter();

  it('identifies as a community-tier full-hooks "devin" platform', () => {
    expect(adapter.platformName).toBe('devin');
    expect(adapter.visibilityLevel).toBe('full-hooks');
    expect(adapter.supportTier).toBe('community');
  });

  it('declares no token report hook, because Devin hooks carry no token counts', () => {
    expect('tokenReportHook' in adapter.capabilities).toBe(false);
  });

  describe('mapToolName', () => {
    it.each([
      ['read', 'Read'],
      ['edit', 'Edit'],
      ['exec', 'Bash'],
      ['write', 'Write'],
      ['apply_patch', 'Edit'],
      ['grep', 'Grep'],
      ['glob', 'Glob'],
      ['webfetch', 'WebFetch'],
      ['run_subagent', 'Agent'],
    ])('maps %s to %s', (platformName, expected) => {
      expect(adapter.mapToolName(platformName)).toBe(expected);
    });

    it.each([
      'notebook_read',
      'notebook_edit',
      'get_output',
      'write_to_process',
      'kill_shell',
      'ask_user_question',
      'todo_write',
      'exit_plan_mode',
      'skill',
      'read_subagent',
      'mcp__server__tool',
    ])('leaves the documented tool %s unmapped on purpose', (platformName) => {
      expect(adapter.mapToolName(platformName)).toBe('Unknown');
    });

    it('does not map the legacy Cascade tool names', () => {
      expect(adapter.mapToolName('read_file')).toBe('Unknown');
      expect(adapter.mapToolName('run_command')).toBe('Unknown');
    });
  });

  describe('normalizeToolCall', () => {
    it('maps exec to Bash and keeps the command', () => {
      const normalized = adapter.normalizeToolCall({
        tool: 'exec',
        timestamp: 3000,
        command: 'npm test',
      });
      expect(normalized.toolName).toBe('Bash');
      expect(normalized.platformToolName).toBe('exec');
      expect(normalized.platform).toBe('devin');
      expect(normalized.command).toBe('npm test');
    });

    it('keeps the file path, error, sizes and session id', () => {
      const normalized = adapter.normalizeToolCall({
        tool: 'read',
        timestamp: 3000,
        success: false,
        error: 'missing',
        filePath: '/src/app.ts',
        inputSizeBytes: 50,
        outputSizeBytes: 2000,
        sessionId: 'quiet-river',
      });
      expect(normalized).toMatchObject({
        toolName: 'Read',
        success: false,
        error: 'missing',
        filePath: '/src/app.ts',
        inputSizeBytes: 50,
        outputSizeBytes: 2000,
        sessionId: 'quiet-river',
      });
    });

    it('maps an unknown tool to "Unknown" with the platform name preserved', () => {
      const normalized = adapter.normalizeToolCall({ tool: 'skill', timestamp: 3000 });
      expect(normalized.toolName).toBe('Unknown');
      expect(normalized.platformToolName).toBe('skill');
    });

    it('falls back to safe defaults when raw is not an object', () => {
      const normalized = adapter.normalizeToolCall(null);
      expect(normalized).toMatchObject({
        toolName: 'Unknown',
        platformToolName: 'unknown',
        platform: 'devin',
        success: true,
        durationMs: null,
      });
    });

    it('uses current time when timestamp is missing', () => {
      const before = Date.now();
      const normalized = adapter.normalizeToolCall({ tool: 'read' });
      expect(normalized.timestamp).toBeGreaterThanOrEqual(before);
      expect(normalized.timestamp).toBeLessThanOrEqual(Date.now());
    });
  });

  describe('getSessionMetadata', () => {
    it('returns platform "devin"', () => {
      expect(adapter.getSessionMetadata().platform).toBe('devin');
    });
  });

  describe('isSupported', () => {
    it('returns true when MCP_CLIENT names devin, in any case', () => {
      process.env.MCP_CLIENT = 'Devin';
      expect(adapter.isSupported()).toBe(true);
    });

    it('returns false for the old windsurf name and for its env signals', () => {
      process.env.MCP_CLIENT = 'windsurf';
      process.env.WINDSURF_SESSION_ID = 'ws-abc123';
      process.env.WINDSURF_CONTEXT_ID = 'ctx-xyz';
      expect(adapter.isSupported()).toBe(false);
    });

    it('returns false in a non-Devin environment', () => {
      expect(adapter.isSupported()).toBe(false);
    });
  });

  describe('getHookInstallInstructions', () => {
    it('documents the hooks file and the required MCP_CLIENT stamp', () => {
      const instructions = adapter.getHookInstallInstructions();
      expect(instructions).toContain('.devin/hooks.v1.json');
      expect(instructions).toContain('MCP_CLIENT=devin preflight-collector');
      expect(instructions).toContain('PermissionRequest');
      expect(instructions).not.toContain('Cascade');
    });
  });

  describe('initialize', () => {
    it('completes without error', async () => {
      await expect(adapter.initialize({})).resolves.toBeUndefined();
    });
  });
});
