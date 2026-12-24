import { createLogger } from '../core/index.js';
import { AmazonQAdapter } from './amazon-q-adapter.js';
import { AntigravityAdapter } from './antigravity-adapter.js';
import { ClaudeCodeAdapter } from './claude-code-adapter.js';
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
import { QwenCodeAdapter } from './qwen-code-adapter.js';
import { canonicalPlatformName, ENGINE_ENV_KEYS } from './platform-names.js';
import type { PlatformAdapter, PlatformSupportTier, PlatformVisibilityLevel } from './types.js';
import { DevinAdapter } from './devin-adapter.js';
import { ZedAdapter } from './zed-adapter.js';

const logger = createLogger('platform-registry');

export class PlatformRegistry {
  private readonly adapters: PlatformAdapter[] = [];
  private active: PlatformAdapter | null = null;

  register(adapter: PlatformAdapter): void {
    this.adapters.push(adapter);
    logger.debug('Registered platform adapter', { platform: adapter.platformName });
  }

  /**
   * Explicit configuration (MCP_CLIENT / NEW_RELIC_AI_PLATFORM naming an
   * adapter's own platformName) always wins over an ambient signal, even one
   * matched by an earlier-registered adapter. Every adapter's isSupported()
   * checks whether MCP_CLIENT (and usually NEW_RELIC_AI_PLATFORM) names its
   * own platformName alongside its ambient checks, with equal weight — so
   * without this, an ambient signal inherited from a launching process (e.g.
   * CLAUDE_CODE_VERSION) can outrank an explicit config for a different
   * platform purely because that adapter registers first. Each
   * adapter compares the configured name through canonicalPlatformName, so
   * detection never rewrites process.env, which spawned children inherit.
   */
  detect(): PlatformAdapter | null {
    const selected = this.select();
    if (!selected) {
      logger.debug('No platform detected');
      return null;
    }
    this.active = selected.adapter;
    logger.info(selected.explicit ? 'Detected platform (explicit config)' : 'Detected platform', {
      platform: selected.adapter.platformName,
    });
    return selected.adapter;
  }

  /**
   * The adapter `detect()` would return, chosen by the same rules, without
   * logging or caching it as the active adapter. For CLI commands that only
   * want to know which platform they run under.
   */
  peek(): PlatformAdapter | null {
    return this.select()?.adapter ?? null;
  }

  private select(): { adapter: PlatformAdapter; explicit: boolean } | null {
    const explicitPlatform = ENGINE_ENV_KEYS.map((key) =>
      canonicalPlatformName(process.env[key]),
    ).find((name) => name !== undefined);
    if (explicitPlatform) {
      const explicitMatch = this.adapters.find((a) => a.platformName === explicitPlatform);
      if (explicitMatch?.isSupported()) return { adapter: explicitMatch, explicit: true };
    }

    const adapter = this.adapters.find((a) => a.isSupported());
    return adapter ? { adapter, explicit: false } : null;
  }

  getActive(): PlatformAdapter {
    if (this.active) return this.active;

    const detected = this.detect();
    if (detected) return detected;

    throw new Error(
      'No supported platform detected. Registered platforms: ' +
        this.adapters.map((a) => a.platformName).join(', '),
    );
  }

  getRegistered(): readonly PlatformAdapter[] {
    return this.adapters;
  }
}

export function createDefaultRegistry(): PlatformRegistry {
  const registry = new PlatformRegistry();
  registry.register(new ClaudeCodeAdapter());
  registry.register(new CursorAdapter());
  registry.register(new DevinAdapter());
  registry.register(new CopilotAdapter());
  // CopilotAppAdapter before CopilotSdkAdapter: the app is the more specific
  // host (ambient-detects via ~/.copilot/data.db, which only the desktop app
  // creates), so it must win when both could match the same ~/.copilot
  // directory.
  registry.register(new CopilotAppAdapter());
  registry.register(new CopilotSdkAdapter());
  registry.register(new ZedAdapter());
  registry.register(new ContinueAdapter());
  registry.register(new AmazonQAdapter());
  registry.register(new KiroAdapter());
  registry.register(new DroidAdapter());
  registry.register(new GeminiCliAdapter());
  registry.register(new ClineAdapter());
  registry.register(new CodexAdapter());
  registry.register(new OpencodeAdapter());
  registry.register(new KiloCodeAdapter());
  registry.register(new PiAdapter());
  registry.register(new AntigravityAdapter());
  // Last before the fallback: anything started from Qwen Code's shell inherits
  // QWEN_CODE_CLI, so the ambient signal claims only what no other engine does.
  registry.register(new QwenCodeAdapter());
  registry.register(new GenericMcpAdapter()); // always last
  return registry;
}

/**
 * Maps every known platform's `platformName` to its `visibilityLevel`, for
 * consumers (platform comparison, weekly summary) that need to tag or
 * caveat metrics blended across platforms with different instrumentation
 * coverage without instantiating a full registry themselves.
 */
export function getPlatformVisibilityMap(): ReadonlyMap<string, PlatformVisibilityLevel> {
  const registry = createDefaultRegistry();
  return new Map(
    registry.getRegistered().map((adapter) => [adapter.platformName, adapter.visibilityLevel]),
  );
}

/**
 * Maps every known platform's `platformName` to its `supportTier`, without
 * the caller instantiating a full registry.
 */
export function getPlatformSupportTierMap(): ReadonlyMap<string, PlatformSupportTier> {
  const registry = createDefaultRegistry();
  return new Map(
    registry.getRegistered().map((adapter) => [adapter.platformName, adapter.supportTier]),
  );
}

/** A platform's tier, or `unknown` for a name no registered adapter claims. */
export type PlatformSupportTierLabel = PlatformSupportTier | 'unknown';

/**
 * Looks a platform up in a `getPlatformSupportTierMap()` result. A name the map
 * lacks (history from an older or newer Preflight) is `unknown` rather than a
 * guessed tier, since any tier would be a claim about who maintains it.
 */
export function lookupSupportTier(
  tiers: ReadonlyMap<string, PlatformSupportTier>,
  platform: string,
): PlatformSupportTierLabel {
  return tiers.get(platform) ?? 'unknown';
}

/**
 * The notice for a `deprecated` adapter, or `undefined` for any other tier.
 * An adapter with no `deprecationNotice` of its own still gets a generic line.
 */
export function getDeprecationNotice(adapter: PlatformAdapter): string | undefined {
  if (adapter.supportTier !== 'deprecated') return undefined;
  return adapter.deprecationNotice ?? `${adapter.platformName} is deprecated and gets no new work.`;
}
