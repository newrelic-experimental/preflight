import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { loadPlatformFixture } from '../../test/fixtures/platforms/platform-fixture.js';
import { UNATTRIBUTED_BREADCRUMB_WRITER as PUBLIC_UNATTRIBUTED_WRITER } from '../index.js';
import { generateCopilotHooksFile } from '../install/copilot-install-helper.js';
import { AmazonQAdapter } from './amazon-q-adapter.js';
import { AntigravityAdapter } from './antigravity-adapter.js';
import { CLAUDE_CODE_ENV_SIGNALS, ClaudeCodeAdapter } from './claude-code-adapter.js';
import { ClineAdapter } from './cline-adapter.js';
import { CodexAdapter } from './codex-adapter.js';
import { ContinueAdapter } from './continue-adapter.js';
import { CopilotAdapter } from './copilot-adapter.js';
import { CopilotAppAdapter } from './copilot-app-adapter.js';
import { CopilotSdkAdapter } from './copilot-sdk-adapter.js';
import { CursorAdapter } from './cursor-adapter.js';
import { DroidAdapter } from './droid-adapter.js';
import { GeminiCliAdapter } from './gemini-cli-adapter.js';
import { GenericMcpAdapter } from './generic-mcp-adapter.js';
import { KiloCodeAdapter } from './kilo-code-adapter.js';
import { KiroAdapter } from './kiro-adapter.js';
import { OpencodeAdapter } from './opencode-adapter.js';
import { PiAdapter } from './pi-adapter.js';
import { QWEN_CODE_ENV_SIGNAL, QwenCodeAdapter } from './qwen-code-adapter.js';
import {
  PlatformRegistry,
  createDefaultRegistry,
  getPlatformSupportTierMap,
} from './platform-registry.js';
import {
  UNATTRIBUTED_BREADCRUMB_WRITER,
  sessionBreadcrumbWriters,
  type NormalizedToolCall,
  type PlatformAdapter,
  type PlatformSessionMetadata,
  type PlatformSupportTier,
} from './types.js';
import { DevinAdapter } from './devin-adapter.js';
import { ZedAdapter } from './zed-adapter.js';

let stderrSpy: ReturnType<typeof jest.spyOn>;
const savedEnv: Record<string, string | undefined> = {};

const ENV_KEYS = [
  ...CLAUDE_CODE_ENV_SIGNALS,
  'MCP_CLIENT',
  'MCP_CLIENT_NAME',
  'CURSOR_SESSION_ID',
  'CURSOR_TRACE_ID',
  'NEW_RELIC_AI_PLATFORM',
  'ZED_SESSION_ID',
  'ZED_EXTENSION_API_VERSION',
  'ZED_ITEM_ID',
  'CONTINUE_SESSION_ID',
  'CONTINUE_SERVER_HOST',
  'CONTINUE_VERSION',
  'AMAZON_Q_SESSION_ID',
  'Q_DEVELOPER_SESSION',
  'AWS_CODEWHISPERER_SESSION',
  'AMAZON_Q_VERSION',
  'KIRO_SESSION_ID',
  'KIRO_IDE',
  'KIRO_VERSION',
  'PI_CODING_AGENT',
  QWEN_CODE_ENV_SIGNAL,
  'QWEN_PROJECT_DIR',
  'CLAUDE_PROJECT_DIR',
  'GEMINI_PROJECT_DIR',
  'NEW_RELIC_AI_COPILOT_DIR',
];

// CopilotAppAdapter ambient-detects via NEW_RELIC_AI_COPILOT_DIR
// (defaulting to ~/.copilot). Any machine that really has the GitHub Copilot
// desktop app or CLI installed has a real ~/.copilot/data.db, so every test
// below that expects no ambient copilot-app match must point this at a
// nonexistent path rather than merely deleting it.
const NONEXISTENT_COPILOT_DIR = resolve(
  tmpdir(),
  `nr-platform-registry-test-no-copilot-dir-${process.pid}`,
);

// A real fixture directory (created per test that needs it) for exercising
// CopilotAppAdapter's ambient data.db detection.
let fixtureCopilotDir: string | null = null;

beforeEach(() => {
  stderrSpy = jest.spyOn(console, 'error').mockImplementation(() => undefined);
  for (const key of ENV_KEYS) {
    savedEnv[key] = process.env[key];
    delete process.env[key];
  }
  process.env.NEW_RELIC_AI_COPILOT_DIR = NONEXISTENT_COPILOT_DIR;
  fixtureCopilotDir = null;
});

afterEach(() => {
  stderrSpy.mockRestore();
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  if (fixtureCopilotDir && existsSync(fixtureCopilotDir)) {
    rmSync(fixtureCopilotDir, { recursive: true, force: true });
  }
});

class FakeAdapter implements PlatformAdapter {
  readonly platformName: string;
  readonly visibilityLevel = 'full-hooks' as const;
  readonly supportTier = 'community' as const;
  readonly capabilities = { instructionFilePaths: [] };
  private readonly supported: boolean;

  constructor(name: string, supported: boolean) {
    this.platformName = name;
    this.supported = supported;
  }

  async initialize(): Promise<void> {}

  normalizeToolCall(): NormalizedToolCall {
    return {
      toolName: 'Test',
      platformToolName: 'test',
      platform: this.platformName,
      timestamp: Date.now(),
      durationMs: null,
      success: true,
    };
  }

  mapToolName(): string {
    return 'Test';
  }

  getSessionMetadata(): PlatformSessionMetadata {
    return { platform: this.platformName };
  }

  getHookInstallInstructions(): string {
    return `Install ${this.platformName}`;
  }

  isSupported(): boolean {
    return this.supported;
  }
}

describe('PlatformRegistry', () => {
  describe('register and getRegistered', () => {
    it('registers adapters and returns them in order', () => {
      const registry = new PlatformRegistry();
      const a = new FakeAdapter('alpha', false);
      const b = new FakeAdapter('beta', false);

      registry.register(a);
      registry.register(b);

      const registered = registry.getRegistered();
      expect(registered).toHaveLength(2);
      expect(registered[0].platformName).toBe('alpha');
      expect(registered[1].platformName).toBe('beta');
    });
  });

  describe('detect', () => {
    it('returns first supported adapter', () => {
      const registry = new PlatformRegistry();
      registry.register(new FakeAdapter('unsupported', false));
      registry.register(new FakeAdapter('supported', true));
      registry.register(new FakeAdapter('also-supported', true));

      const detected = registry.detect();
      expect(detected).not.toBeNull();
      expect(detected!.platformName).toBe('supported');
    });

    it('returns null when no adapter is supported', () => {
      const registry = new PlatformRegistry();
      registry.register(new FakeAdapter('a', false));
      registry.register(new FakeAdapter('b', false));

      expect(registry.detect()).toBeNull();
    });

    it('preserves previously cached adapter when re-detect finds nothing', () => {
      let isSupported = true;
      const mutableAdapter: PlatformAdapter = {
        platformName: 'mutable',
        visibilityLevel: 'full-hooks',
        supportTier: 'community',
        capabilities: { instructionFilePaths: [] },
        async initialize() {},
        normalizeToolCall() {
          return {
            toolName: 'T',
            platformToolName: 't',
            platform: 'mutable',
            timestamp: 0,
            durationMs: null,
            success: true,
          };
        },
        mapToolName() {
          return 'T';
        },
        getSessionMetadata() {
          return { platform: 'mutable' };
        },
        getHookInstallInstructions() {
          return '';
        },
        isSupported() {
          return isSupported;
        },
      };
      const registry = new PlatformRegistry();
      registry.register(mutableAdapter);

      registry.detect();
      isSupported = false;
      registry.detect();

      expect(registry.getActive().platformName).toBe('mutable');
    });

    it('returns null for an empty registry', () => {
      const registry = new PlatformRegistry();
      expect(registry.detect()).toBeNull();
    });

    it('correctly identifies Claude Code from env signals', () => {
      process.env.CLAUDE_CODE_VERSION = '1.0.0';
      const registry = createDefaultRegistry();

      const detected = registry.detect();
      expect(detected).not.toBeNull();
      expect(detected!.platformName).toBe('claude-code');
    });

    describe('peek', () => {
      it('returns the explicitly configured platform over an earlier ambient match, as detect() does', () => {
        process.env.MCP_CLIENT = 'kiro';
        process.env.Q_DEVELOPER_SESSION = 'q';
        const registry = createDefaultRegistry();

        expect(registry.peek()?.platformName).toBe('kiro');
        expect(registry.peek()?.platformName).toBe(registry.detect()?.platformName);
      });

      it('returns an explicitly configured Amazon Q over an ambient Claude Code', () => {
        process.env.CLAUDECODE = '1';
        process.env.MCP_CLIENT = 'amazon-q';
        const registry = createDefaultRegistry();

        expect(registry.peek()?.platformName).toBe('amazon-q');
        expect(registry.peek()?.platformName).toBe(registry.detect()?.platformName);
      });

      it('logs nothing and does not set the active adapter', () => {
        process.env.AMAZON_Q_SESSION_ID = 'q-1';
        const registry = createDefaultRegistry();

        expect(registry.peek()?.platformName).toBe('amazon-q');

        expect(stderrSpy).not.toHaveBeenCalled();
        delete process.env.AMAZON_Q_SESSION_ID;
        expect(registry.getActive().platformName).toBe('generic-mcp');
      });
    });

    it('selects Cursor adapter when Cursor env vars are present', () => {
      process.env.CURSOR_SESSION_ID = 'sess-abc';
      const registry = createDefaultRegistry();

      const detected = registry.detect();
      expect(detected).not.toBeNull();
      expect(detected!.platformName).toBe('cursor');
    });

    it('selects Devin adapter when MCP_CLIENT names devin', () => {
      process.env.MCP_CLIENT = 'devin';
      const registry = createDefaultRegistry();

      const detected = registry.detect();
      expect(detected).not.toBeNull();
      expect(detected!.platformName).toBe('devin');
    });

    it('selects Devin over an ambient Cursor signal when MCP_CLIENT names devin', () => {
      process.env.CURSOR_TRACE_ID = 'inherited-from-terminal';
      process.env.MCP_CLIENT = 'devin';
      const detected = createDefaultRegistry().detect();
      expect(detected!.platformName).toBe('devin');
    });

    // A Qwen hook also sees Claude Code's and Gemini CLI's project-dir names, so
    // neither of those adapters may claim it.
    it('detects Qwen Code, not Claude Code or Gemini CLI, from the env names a recorded Qwen hook saw', () => {
      const { hookEnvNames } = loadPlatformFixture('qwen-code', 'read-edit-shell');
      expect(hookEnvNames).toEqual(
        expect.arrayContaining(['CLAUDE_PROJECT_DIR', 'GEMINI_PROJECT_DIR', QWEN_CODE_ENV_SIGNAL]),
      );
      for (const name of hookEnvNames) {
        if (!(name in savedEnv)) savedEnv[name] = process.env[name];
        process.env[name] = '1';
      }
      expect(createDefaultRegistry().detect()?.platformName).toBe('qwen-code');
    });

    it('detects Pi, not Qwen Code, for Pi started from Qwen Code’s shell', () => {
      process.env.QWEN_CODE_CLI = '1';
      process.env.PI_CODING_AGENT = 'true';
      expect(createDefaultRegistry().detect()?.platformName).toBe('pi');
    });

    it('does not detect Qwen Code from the project-dir names alone', () => {
      process.env.CLAUDE_PROJECT_DIR = '/p';
      process.env.GEMINI_PROJECT_DIR = '/p';
      process.env.QWEN_PROJECT_DIR = '/p';
      expect(createDefaultRegistry().detect()?.platformName).toBe('generic-mcp');
    });

    it('selects Qwen Code over an inherited Claude Code signal when MCP_CLIENT names qwen-code', () => {
      process.env.CLAUDECODE = '1';
      process.env.QWEN_CODE_CLI = '1';
      process.env.MCP_CLIENT = 'qwen-code';
      expect(createDefaultRegistry().detect()?.platformName).toBe('qwen-code');
    });

    it('prioritizes Claude Code over Cursor when both are present', () => {
      process.env.CLAUDE_CODE = '1';
      process.env.CURSOR_SESSION_ID = 'sess-abc';
      const registry = createDefaultRegistry();

      const detected = registry.detect();
      expect(detected).not.toBeNull();
      expect(detected!.platformName).toBe('claude-code');
    });

    it('prefers an explicit MCP_CLIENT match over an earlier-registered adapter matched by ambient signal', () => {
      process.env.CLAUDE_CODE_VERSION = '1.2.3'; // ambient — ClaudeCodeAdapter registers first
      process.env.MCP_CLIENT = 'copilot'; // explicit — CopilotAdapter registers later
      const registry = createDefaultRegistry();

      const detected = registry.detect();
      expect(detected).not.toBeNull();
      expect(detected!.platformName).toBe('copilot');
    });

    it.each([
      ['MCP_CLIENT', 'Kiro', 'kiro'],
      ['MCP_CLIENT', 'Gemini_CLI', 'gemini-cli'],
      ['NEW_RELIC_AI_PLATFORM', 'COPILOT_SDK', 'copilot-sdk'],
    ])('detects the engine %s=%s names in another spelling', (key, value, platformName) => {
      process.env[key] = value;
      expect(createDefaultRegistry().detect()?.platformName).toBe(platformName);
    });

    it('leaves the engine env as the user spelled it', () => {
      process.env.MCP_CLIENT = 'Gemini_CLI';
      process.env.NEW_RELIC_AI_PLATFORM = 'COPILOT_SDK';
      createDefaultRegistry().detect();
      expect(process.env.MCP_CLIENT).toBe('Gemini_CLI');
      expect(process.env.NEW_RELIC_AI_PLATFORM).toBe('COPILOT_SDK');
    });

    const spellings = (name: string): string[] => [
      name.toUpperCase().replace(/-/g, '_'),
      name.replace(
        /(^|-)(\w)/g,
        (_m, sep: string, c: string) => `${sep ? '_' : ''}${c.toUpperCase()}`,
      ),
      name.toUpperCase().replace(/-/g, ''),
    ];
    const MCP_CLIENT_ONLY = new Set([
      'claude-code',
      'cursor',
      'devin',
      'zed',
      'continue',
      'amazon-q',
      'antigravity',
    ]);
    const aliasCases = createDefaultRegistry()
      .getRegistered()
      .filter((adapter) => adapter.platformName !== 'pi' && adapter.platformName !== 'generic-mcp')
      .flatMap((adapter) =>
        spellings(adapter.platformName).map((spelling) => ({
          adapter,
          name: adapter.platformName,
          spelling,
        })),
      );

    it.each(aliasCases)(
      'lets $name used without detect() recognise MCP_CLIENT=$spelling',
      ({ adapter, spelling }) => {
        process.env.MCP_CLIENT = spelling;
        expect(adapter.isSupported()).toBe(true);
      },
    );

    it.each(aliasCases)(
      'lets $name used without detect() recognise NEW_RELIC_AI_PLATFORM=$spelling if it reads that key',
      ({ adapter, name, spelling }) => {
        process.env.NEW_RELIC_AI_PLATFORM = spelling;
        expect(adapter.isSupported()).toBe(!MCP_CLIENT_ONLY.has(name));
      },
    );

    it('skips an MCP_CLIENT it does not know for the engine NEW_RELIC_AI_PLATFORM names', () => {
      process.env.CLAUDE_CODE_VERSION = '1.2.3';
      process.env.MCP_CLIENT = 'vscode';
      process.env.NEW_RELIC_AI_PLATFORM = 'kiro';
      expect(createDefaultRegistry().detect()?.platformName).toBe('kiro');
    });

    it('falls back to ambient-signal registration order when no explicit MCP_CLIENT/NEW_RELIC_AI_PLATFORM is set', () => {
      process.env.CLAUDE_CODE_VERSION = '1.2.3';
      const registry = createDefaultRegistry();

      const detected = registry.detect();
      expect(detected).not.toBeNull();
      expect(detected!.platformName).toBe('claude-code');
    });

    // A real Claude Code process sets CLAUDECODE / CLAUDE_CODE_ENTRYPOINT /
    // CLAUDE_CODE_SESSION_ID, not the legacy CLAUDE_CODE / CLAUDE_CODE_VERSION
    // signals the other tests above use. This is the exact scenario the
    // SessionSpan `ai.platform` attribute relies on (via
    // createDefaultRegistry().getActive().platformName in src/index.ts) —
    // already correctly handled by ClaudeCodeAdapter.isSupported() rather
    // than needing its own workaround at that call site.
    it('identifies Claude Code from the real ambient signals a Claude Code process sets', () => {
      process.env.CLAUDECODE = '1';
      process.env.CLAUDE_CODE_ENTRYPOINT = 'cli';
      process.env.CLAUDE_CODE_SESSION_ID = 'session-abc';
      const registry = createDefaultRegistry();

      const detected = registry.detect();
      expect(detected).not.toBeNull();
      expect(detected!.platformName).toBe('claude-code');
    });

    it('selects Copilot adapter when Copilot platform env is set', () => {
      process.env.NEW_RELIC_AI_PLATFORM = 'copilot';
      const registry = createDefaultRegistry();

      const detected = registry.detect();
      expect(detected).not.toBeNull();
      expect(detected!.platformName).toBe('copilot');
    });

    it('selects Copilot SDK adapter when copilot-sdk platform env is set', () => {
      process.env.NEW_RELIC_AI_PLATFORM = 'copilot-sdk';
      const registry = createDefaultRegistry();

      const detected = registry.detect();
      expect(detected).not.toBeNull();
      expect(detected!.platformName).toBe('copilot-sdk');
    });

    it('selects Copilot App adapter when copilot-app platform env is set', () => {
      process.env.NEW_RELIC_AI_PLATFORM = 'copilot-app';
      const registry = createDefaultRegistry();

      const detected = registry.detect();
      expect(detected).not.toBeNull();
      expect(detected!.platformName).toBe('copilot-app');
    });

    it('selects Copilot App adapter ambiently from a data.db-only fixture dir, not generic-mcp or copilot-sdk', () => {
      fixtureCopilotDir = resolve(
        tmpdir(),
        `nr-platform-registry-test-copilot-app-dir-${process.pid}-${Date.now()}`,
      );
      mkdirSync(fixtureCopilotDir, { recursive: true });
      writeFileSync(resolve(fixtureCopilotDir, 'data.db'), '');
      process.env.NEW_RELIC_AI_COPILOT_DIR = fixtureCopilotDir;
      const registry = createDefaultRegistry();

      const detected = registry.detect();
      expect(detected).not.toBeNull();
      expect(detected!.platformName).toBe('copilot-app');
    });

    it('prefers an explicit MCP_CLIENT=copilot-sdk over the ambient copilot-app data.db signal', () => {
      fixtureCopilotDir = resolve(
        tmpdir(),
        `nr-platform-registry-test-copilot-app-dir-${process.pid}-${Date.now()}`,
      );
      mkdirSync(fixtureCopilotDir, { recursive: true });
      writeFileSync(resolve(fixtureCopilotDir, 'data.db'), '');
      process.env.NEW_RELIC_AI_COPILOT_DIR = fixtureCopilotDir;
      process.env.MCP_CLIENT = 'copilot-sdk';
      const registry = createDefaultRegistry();

      const detected = registry.detect();
      expect(detected).not.toBeNull();
      expect(detected!.platformName).toBe('copilot-sdk');
    });

    it('selects Zed adapter when Zed env vars are present', () => {
      process.env.ZED_SESSION_ID = 'zed-abc';
      const registry = createDefaultRegistry();

      const detected = registry.detect();
      expect(detected).not.toBeNull();
      expect(detected!.platformName).toBe('zed');
    });

    it('selects Continue adapter when Continue env vars are present', () => {
      process.env.CONTINUE_SESSION_ID = 'cont-abc';
      const registry = createDefaultRegistry();

      const detected = registry.detect();
      expect(detected).not.toBeNull();
      expect(detected!.platformName).toBe('continue');
    });

    it('selects Amazon Q adapter when Amazon Q env vars are present', () => {
      process.env.AMAZON_Q_SESSION_ID = 'q-abc';
      const registry = createDefaultRegistry();

      const detected = registry.detect();
      expect(detected).not.toBeNull();
      expect(detected!.platformName).toBe('amazon-q');
    });

    it('selects Kiro adapter when Kiro env vars are present', () => {
      process.env.KIRO_SESSION_ID = 'kiro-abc';
      const registry = createDefaultRegistry();

      const detected = registry.detect();
      expect(detected).not.toBeNull();
      expect(detected!.platformName).toBe('kiro');
    });

    it('selects Droid adapter when MCP_CLIENT is "droid"', () => {
      process.env.MCP_CLIENT = 'droid';
      const registry = createDefaultRegistry();

      const detected = registry.detect();
      expect(detected).not.toBeNull();
      expect(detected!.platformName).toBe('droid');
    });

    it('selects Gemini CLI adapter when MCP_CLIENT is "gemini-cli"', () => {
      process.env.MCP_CLIENT = 'gemini-cli';
      const registry = createDefaultRegistry();

      const detected = registry.detect();
      expect(detected).not.toBeNull();
      expect(detected!.platformName).toBe('gemini-cli');
    });

    it('selects Cline adapter when MCP_CLIENT is "cline"', () => {
      process.env.MCP_CLIENT = 'cline';
      const registry = createDefaultRegistry();

      const detected = registry.detect();
      expect(detected).not.toBeNull();
      expect(detected!.platformName).toBe('cline');
    });

    it('selects Codex adapter when MCP_CLIENT is "codex"', () => {
      process.env.MCP_CLIENT = 'codex';
      const registry = createDefaultRegistry();

      const detected = registry.detect();
      expect(detected).not.toBeNull();
      expect(detected!.platformName).toBe('codex');
    });

    it('selects opencode adapter when MCP_CLIENT is "opencode"', () => {
      process.env.MCP_CLIENT = 'opencode';
      const registry = createDefaultRegistry();

      const detected = registry.detect();
      expect(detected).not.toBeNull();
      expect(detected!.platformName).toBe('opencode');
    });

    it('selects Kilo Code adapter when MCP_CLIENT is "kilocode"', () => {
      process.env.MCP_CLIENT = 'kilocode';
      const registry = createDefaultRegistry();

      const detected = registry.detect();
      expect(detected).not.toBeNull();
      expect(detected!.platformName).toBe('kilocode');
    });

    it('selects Pi adapter when PI_CODING_AGENT is "true"', () => {
      process.env.PI_CODING_AGENT = 'true';
      const registry = createDefaultRegistry();

      const detected = registry.detect();
      expect(detected).not.toBeNull();
      expect(detected!.platformName).toBe('pi');
    });

    it('selects Antigravity adapter when MCP_CLIENT is "antigravity"', () => {
      process.env.MCP_CLIENT = 'antigravity';
      const registry = createDefaultRegistry();

      const detected = registry.detect();
      expect(detected).not.toBeNull();
      expect(detected!.platformName).toBe('antigravity');
    });

    it('falls back to generic-mcp when no specific platform detected', () => {
      const registry = createDefaultRegistry();

      const detected = registry.detect();
      expect(detected).not.toBeNull();
      expect(detected!.platformName).toBe('generic-mcp');
    });
  });

  describe('getActive', () => {
    it('returns detected adapter', () => {
      const registry = new PlatformRegistry();
      registry.register(new FakeAdapter('active', true));

      expect(registry.getActive().platformName).toBe('active');
    });

    it('caches detection result', () => {
      const registry = new PlatformRegistry();
      registry.register(new FakeAdapter('first', true));

      const first = registry.getActive();
      const second = registry.getActive();
      expect(first).toBe(second);
    });

    it('throws when no platform is detected', () => {
      const registry = new PlatformRegistry();
      registry.register(new FakeAdapter('unsupported', false));

      expect(() => registry.getActive()).toThrow('No supported platform detected');
    });

    it('throws with registered platform names in the error', () => {
      const registry = new PlatformRegistry();
      registry.register(new FakeAdapter('alpha', false));
      registry.register(new FakeAdapter('beta', false));

      expect(() => registry.getActive()).toThrow('alpha, beta');
    });
  });
});

describe('createDefaultRegistry', () => {
  it('pre-registers all platform adapters in priority order', () => {
    const registry = createDefaultRegistry();
    const registered = registry.getRegistered();

    expect(registered).toHaveLength(20);
    expect(registered[0]).toBeInstanceOf(ClaudeCodeAdapter);
    expect(registered[1]).toBeInstanceOf(CursorAdapter);
    expect(registered[2]).toBeInstanceOf(DevinAdapter);
    expect(registered[3]).toBeInstanceOf(CopilotAdapter);
    expect(registered[4]).toBeInstanceOf(CopilotAppAdapter);
    expect(registered[5]).toBeInstanceOf(CopilotSdkAdapter);
    expect(registered[6]).toBeInstanceOf(ZedAdapter);
    expect(registered[7]).toBeInstanceOf(ContinueAdapter);
    expect(registered[8]).toBeInstanceOf(AmazonQAdapter);
    expect(registered[9]).toBeInstanceOf(KiroAdapter);
    expect(registered[10]).toBeInstanceOf(DroidAdapter);
    expect(registered[11]).toBeInstanceOf(GeminiCliAdapter);
    expect(registered[12]).toBeInstanceOf(ClineAdapter);
    expect(registered[13]).toBeInstanceOf(CodexAdapter);
    expect(registered[14]).toBeInstanceOf(OpencodeAdapter);
    expect(registered[15]).toBeInstanceOf(KiloCodeAdapter);
    expect(registered[16]).toBeInstanceOf(PiAdapter);
    expect(registered[17]).toBeInstanceOf(AntigravityAdapter);
    expect(registered[18]).toBeInstanceOf(QwenCodeAdapter);
    expect(registered[19]).toBeInstanceOf(GenericMcpAdapter);
  });

  it('includes zed, continue, amazon-q, kiro, droid, gemini-cli, qwen-code, cline, codex, opencode, kilocode, pi, and antigravity adapters', () => {
    const registry = createDefaultRegistry();
    const names = registry.getRegistered().map((a) => a.platformName);
    expect(names).toContain('zed');
    expect(names).toContain('continue');
    expect(names).toContain('amazon-q');
    expect(names).toContain('kiro');
    expect(names).toContain('droid');
    expect(names).toContain('gemini-cli');
    expect(names).toContain('qwen-code');
    expect(names).toContain('cline');
    expect(names).toContain('codex');
    expect(names).toContain('opencode');
    expect(names).toContain('kilocode');
    expect(names).toContain('pi');
    expect(names).toContain('antigravity');
    expect(names).toContain('copilot-app');
  });

  it('ends with generic-mcp as fallback', () => {
    const registry = createDefaultRegistry();
    const adapters = registry.getRegistered();
    expect(adapters[adapters.length - 1].platformName).toBe('generic-mcp');
  });
});

describe('visibility level', () => {
  const VALID_LEVELS = new Set(['full-hooks', 'self-reported', 'mcp-tools-only']);

  it('every registered adapter declares a valid visibilityLevel', () => {
    const registry = createDefaultRegistry();
    for (const adapter of registry.getRegistered()) {
      expect(VALID_LEVELS.has(adapter.visibilityLevel)).toBe(true);
    }
  });
});

const EXPECTED_SUPPORT_TIERS: Readonly<Record<string, PlatformSupportTier>> = {
  'claude-code': 'supported',
  copilot: 'supported',
  'copilot-sdk': 'supported',
  'copilot-app': 'supported',
  kiro: 'supported',
  cursor: 'community',
  devin: 'community',
  zed: 'community',
  continue: 'deprecated',
  cline: 'community',
  droid: 'community',
  'gemini-cli': 'community',
  'qwen-code': 'community',
  codex: 'community',
  opencode: 'community',
  kilocode: 'community',
  pi: 'community',
  antigravity: 'community',
  'amazon-q': 'deprecated',
  'generic-mcp': 'community',
};

describe('support tier', () => {
  it('every registered adapter declares its expected supportTier', () => {
    const actual = Object.fromEntries(
      createDefaultRegistry()
        .getRegistered()
        .map((adapter) => [adapter.platformName, adapter.supportTier]),
    );
    expect(actual).toEqual(EXPECTED_SUPPORT_TIERS);
  });

  it('getPlatformSupportTierMap maps every registered platform to its tier', () => {
    const map = getPlatformSupportTierMap();
    expect(Object.fromEntries(map)).toEqual(EXPECTED_SUPPORT_TIERS);
  });
});

describe('capabilities', () => {
  it('every registered adapter declares a capabilities object with an array of instructionFilePaths', () => {
    const registry = createDefaultRegistry();
    for (const adapter of registry.getRegistered()) {
      expect(adapter.capabilities).toBeDefined();
      expect(Array.isArray(adapter.capabilities.instructionFilePaths)).toBe(true);
    }
  });

  it('names the breadcrumb writers each engine may adopt a session id from', () => {
    const writers = Object.fromEntries(
      createDefaultRegistry()
        .getRegistered()
        .map((a) => [a.platformName, a.capabilities.sessionBreadcrumbWriters]),
    );
    expect(writers).toEqual({
      'claude-code': ['claude-code'],
      cursor: [],
      devin: ['devin'],
      copilot: ['copilot', 'copilot-app', UNATTRIBUTED_BREADCRUMB_WRITER],
      'copilot-app': ['copilot-app', 'copilot', UNATTRIBUTED_BREADCRUMB_WRITER],
      'copilot-sdk': ['copilot', 'copilot-app', UNATTRIBUTED_BREADCRUMB_WRITER],
      zed: [],
      continue: [],
      'amazon-q': [],
      kiro: ['kiro', UNATTRIBUTED_BREADCRUMB_WRITER],
      droid: ['droid'],
      'gemini-cli': ['gemini-cli'],
      'qwen-code': ['qwen-code'],
      cline: [],
      codex: ['codex'],
      opencode: ['opencode'],
      kilocode: ['kilocode'],
      pi: ['pi'],
      antigravity: [],
      'generic-mcp': [],
    });
  });

  it('lets every Copilot engine adopt every engine name its shared hooks file can carry', () => {
    const hookStamp = (text: string) => {
      const command = /"command": "([^"]+)"/.exec(text)?.[1] ?? text;
      return /(?:MCP_CLIENT|NEW_RELIC_AI_PLATFORM)=(\S+)/.exec(command)?.[1];
    };
    const sharedFileStamps = [
      hookStamp(generateCopilotHooksFile().hooks.PreToolUse[0].command),
      hookStamp(new CopilotAdapter().getHookInstallInstructions()),
      hookStamp(new CopilotAppAdapter().getHookInstallInstructions()),
      hookStamp(new CopilotSdkAdapter().getHookInstallInstructions()),
    ];
    expect(sharedFileStamps).toEqual(['copilot', 'copilot', 'copilot-app', 'copilot']);
    for (const adapter of [
      new CopilotAdapter(),
      new CopilotAppAdapter(),
      new CopilotSdkAdapter(),
    ]) {
      expect(adapter.capabilities.sessionBreadcrumbWriters).toEqual(
        expect.arrayContaining([...sharedFileStamps, UNATTRIBUTED_BREADCRUMB_WRITER]),
      );
    }
  });

  it('exports the unattributed writer under the name its breadcrumbs carry', () => {
    expect(PUBLIC_UNATTRIBUTED_WRITER).toBe('unattributed');
    expect(UNATTRIBUTED_BREADCRUMB_WRITER).toBe(PUBLIC_UNATTRIBUTED_WRITER);
  });

  it('lets a custom adapter that names no breadcrumb writers adopt its own and unattributed ones', () => {
    const custom: PlatformAdapter = {
      platformName: 'my-engine',
      visibilityLevel: 'full-hooks',
      supportTier: 'community',
      capabilities: { instructionFilePaths: [] },
      async initialize() {},
      normalizeToolCall() {
        throw new Error('not used by this test');
      },
      mapToolName: (name) => name,
      getSessionMetadata: () => ({ platform: 'my-engine' }),
      getHookInstallInstructions: () => '',
      isSupported: () => true,
    };
    expect(sessionBreadcrumbWriters(custom)).toEqual(['my-engine', UNATTRIBUTED_BREADCRUMB_WRITER]);
    expect(sessionBreadcrumbWriters(new CursorAdapter())).toEqual([]);
  });

  it('claude-code declares CLAUDE.md and .claude/ as instruction file paths', () => {
    const registry = createDefaultRegistry();
    const claudeCode = registry.getRegistered().find((a) => a.platformName === 'claude-code')!;
    expect(claudeCode.capabilities.instructionFilePaths).toEqual(['CLAUDE.md', '.claude/']);
  });

  it('cursor declares .cursorrules as an instruction file path', () => {
    const registry = createDefaultRegistry();
    const cursor = registry.getRegistered().find((a) => a.platformName === 'cursor')!;
    expect(cursor.capabilities.instructionFilePaths).toContain('.cursorrules');
  });

  it('devin declares .windsurfrules as an instruction file path', () => {
    const registry = createDefaultRegistry();
    const devin = registry.getRegistered().find((a) => a.platformName === 'devin')!;
    expect(devin.capabilities.instructionFilePaths).toContain('.windsurfrules');
  });

  it('droid declares AGENTS.md as an instruction file path', () => {
    const registry = createDefaultRegistry();
    const droid = registry.getRegistered().find((a) => a.platformName === 'droid')!;
    expect(droid.capabilities.instructionFilePaths).toContain('AGENTS.md');
  });

  it('gemini-cli declares GEMINI.md as an instruction file path', () => {
    const registry = createDefaultRegistry();
    const geminiCli = registry.getRegistered().find((a) => a.platformName === 'gemini-cli')!;
    expect(geminiCli.capabilities.instructionFilePaths).toContain('GEMINI.md');
  });

  it('qwen-code declares QWEN.md and AGENTS.md as instruction file paths', () => {
    const qwen = createDefaultRegistry()
      .getRegistered()
      .find((a) => a.platformName === 'qwen-code')!;
    expect(qwen.capabilities.instructionFilePaths).toEqual(['QWEN.md', 'AGENTS.md']);
  });

  it('cline declares .clinerules/ as an instruction file path', () => {
    const registry = createDefaultRegistry();
    const cline = registry.getRegistered().find((a) => a.platformName === 'cline')!;
    expect(cline.capabilities.instructionFilePaths).toContain('.clinerules/');
  });
});

describe('all adapters implement PlatformAdapter interface', () => {
  const adapters: PlatformAdapter[] = [
    new ClaudeCodeAdapter(),
    new CursorAdapter(),
    new DevinAdapter(),
    new CopilotAdapter(),
    new CopilotAppAdapter(),
    new CopilotSdkAdapter(),
    new ZedAdapter(),
    new ContinueAdapter(),
    new AmazonQAdapter(),
    new KiroAdapter(),
    new DroidAdapter(),
    new GeminiCliAdapter(),
    new ClineAdapter(),
    new CodexAdapter(),
    new OpencodeAdapter(),
    new KiloCodeAdapter(),
    new PiAdapter(),
    new AntigravityAdapter(),
    new GenericMcpAdapter(),
  ];

  for (const adapter of adapters) {
    describe(adapter.platformName, () => {
      it('has a non-empty platformName', () => {
        expect(adapter.platformName.length).toBeGreaterThan(0);
      });

      it('initialize returns a promise', () => {
        expect(adapter.initialize({})).toBeInstanceOf(Promise);
      });

      it('normalizeToolCall returns a NormalizedToolCall', () => {
        const result = adapter.normalizeToolCall({ tool: 'test', timestamp: 1000, success: true });
        expect(result).toHaveProperty('toolName');
        expect(result).toHaveProperty('platformToolName');
        expect(result).toHaveProperty('platform');
        expect(result).toHaveProperty('timestamp');
        expect(result).toHaveProperty('success');
      });

      it('getSessionMetadata returns metadata with platform', () => {
        const meta = adapter.getSessionMetadata();
        expect(meta.platform).toBe(adapter.platformName);
      });

      it('getHookInstallInstructions returns non-empty string', () => {
        expect(adapter.getHookInstallInstructions().length).toBeGreaterThan(0);
      });

      it('isSupported returns a boolean', () => {
        expect(typeof adapter.isSupported()).toBe('boolean');
      });
    });
  }
});
