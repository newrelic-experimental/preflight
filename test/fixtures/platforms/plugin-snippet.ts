/**
 * Runs the plugin snippet Preflight documents for opencode or Kilo CLI over
 * recorded plugin events, so tests exercise the snippet a user copies instead
 * of a copy of it.
 *
 * Neither tool has a hook command: each hands a plugin's `tool.execute.before`
 * and `tool.execute.after` hooks an `input` and an `output` object in-process.
 * A fixture records those two objects, and the snippet turns them into the
 * hook payloads it pipes to `preflight-collector`.
 */
import { runInNewContext } from 'node:vm';

import ts from 'typescript';

import { KiloCodeAdapter } from '../../../src/platforms/kilo-code-adapter.js';
import { OpencodeAdapter } from '../../../src/platforms/opencode-adapter.js';

import type { PlatformFixture } from './platform-fixture-schema.js';

type Hook = (input: unknown, output: unknown) => Promise<void>;
type PluginHooks = Record<'tool.execute.before' | 'tool.execute.after', Hook>;

/** One payload the snippet piped to the collector, with the env it started the collector with. */
export interface Sent {
  readonly payload: Record<string, unknown>;
  readonly env: Record<string, string | undefined>;
}

const IMPORT_LINE = 'import { spawn } from "node:child_process"';

/**
 * How each snippet hands over its plugin. opencode's is a named export, while
 * Kilo's is TypeScript whose default export holds the plugin as `server`.
 */
const SNIPPETS = {
  opencode: {
    instructions: () => new OpencodeAdapter().getHookInstallInstructions(),
    exportPrefix: 'export const PreflightPlugin = ',
    plugin: (exported: unknown) => exported,
  },
  kilocode: {
    instructions: () => new KiloCodeAdapter().getHookInstallInstructions(),
    exportPrefix: 'export default ',
    plugin: (exported: unknown) => (exported as { server: unknown }).server,
  },
} as const;

type SnippetPlatform = keyof typeof SNIPPETS;

/** The platforms whose fixtures this runner replays. */
export const SNIPPET_PLATFORMS: readonly string[] = Object.keys(SNIPPETS);

/** The snippet's source, exactly as `getHookInstallInstructions()` prints it, without its indent. */
function snippetSource(platform: SnippetPlatform): string {
  const lines = SNIPPETS[platform].instructions().split('\n');
  const start = lines.findIndex((l) => l.trim() === IMPORT_LINE);
  const end = lines.findIndex((l, i) => i > start && /^\d+\. /.test(l));
  const source = lines
    .slice(start, end)
    .map((l) => l.replace(/^ {3}/, ''))
    .join('\n');
  if (start < 0 || end < 0 || !source.includes(SNIPPETS[platform].exportPrefix)) {
    throw new Error('Plugin snippet not found in the shape this runner expects');
  }
  return source;
}

/**
 * The snippet as a script that assigns what it exports to `globalThis.exported`.
 * Its types are stripped first, as the tool's own TypeScript loader would.
 */
const scripts = new Map<SnippetPlatform, string>();
function snippetScript(platform: SnippetPlatform): string {
  const cached = scripts.get(platform);
  if (cached !== undefined) return cached;
  const { outputText } = ts.transpileModule(snippetSource(platform), {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext },
  });
  const script = outputText
    .replace(/^import .*$/gm, '')
    .replace(SNIPPETS[platform].exportPrefix, 'globalThis.exported = ');
  if (/^\s*(import|export)\b/m.test(script)) {
    throw new Error('Plugin snippet has a module statement this runner cannot evaluate');
  }
  scripts.set(platform, script);
  return script;
}

/**
 * How long a stand-in collector takes to write its line and exit. A pre's is
 * slower than a post's, as for a fast call whose two collectors start a moment
 * apart, so a snippet that does not wait for one before starting the next
 * delivers the post first.
 */
const COLLECTOR_MS = { PreToolUse: 20, PostToolUse: 1 } as Record<string, number>;

/**
 * How a stand-in collector can fail to start, as Node reports it: `no-stdin`
 * is the child `spawn` returns when no file descriptor is free, and `error` is
 * a command that cannot run (`ENOENT`), which emits `error` first. The stand-in
 * emits no `close` after it, so a snippet that waits only for `close` stalls.
 */
export type CollectorFailure = 'no-stdin' | 'error';

/**
 * Evaluates the snippet with `spawn` replaced by a stand-in collector that
 * records what the snippet wrote to its stdin when it exits. `failing` names
 * the collectors, by the order they are started from 0, that fail instead.
 * Node throws an `error` event no listener handles into the process that
 * emitted it, which for a plugin is the tool's own, so the stand-in counts those.
 */
function loadSnippet(
  platform: SnippetPlatform,
  failing: Readonly<Record<number, CollectorFailure>>,
): {
  plugin: () => Promise<PluginHooks>;
  sent: Sent[];
  settled: () => number;
  running: () => number;
  unhandledErrors: () => number;
} {
  const sent: Sent[] = [];
  let running = 0;
  let failed = 0;
  let started = 0;
  let unhandledErrors = 0;
  const spawn = (command: string, _args: unknown, options: { env: Sent['env'] }) => {
    if (command !== 'preflight-collector') throw new Error(`Snippet spawned ${command}`);
    const failure = failing[started++];
    if (failure === 'no-stdin') {
      failed += 1;
      return { on: () => undefined, stdin: null };
    }
    running += 1;
    let text = '';
    const listeners: Record<string, Array<() => void>> = { close: [], error: [] };
    if (failure === 'error') {
      setTimeout(() => {
        failed += 1;
        running -= 1;
        if (listeners.error!.length === 0) unhandledErrors += 1;
        for (const listener of listeners.error!) listener();
      }, 1);
    }
    return {
      on: (event: string, listener: () => void) => {
        listeners[event]?.push(listener);
      },
      stdin: {
        write: (chunk: string) => {
          text += chunk;
        },
        end: () => {
          if (failure === 'error') return;
          const payload = JSON.parse(text) as Sent['payload'];
          setTimeout(
            () => {
              sent.push({ payload, env: options.env });
              running -= 1;
              for (const listener of listeners.close!) listener();
            },
            COLLECTOR_MS[String(payload.hook_event_name)] ?? 0,
          );
        },
      },
    };
  };
  const context: { spawn: typeof spawn; process: { env: object }; exported?: unknown } = {
    spawn,
    process: { env: {} },
  };
  runInNewContext(snippetScript(platform), context);
  return {
    plugin: SNIPPETS[platform].plugin(context.exported) as () => Promise<PluginHooks>,
    sent,
    settled: () => sent.length + failed,
    running: () => running,
    unhandledErrors: () => unhandledErrors,
  };
}

const tick = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Longer than any recording takes to deliver, so a snippet that stops sending ends the wait. */
const DELIVERY_DEADLINE_MS = 2_000;

/**
 * The hook payloads the snippet for `fixture`'s platform sends for every plugin
 * event in it, in the order its collectors wrote them, once the last one has exited.
 */
export async function runPluginSnippet(
  fixture: PlatformFixture,
  options: { readonly failing?: Readonly<Record<number, CollectorFailure>> } = {},
): Promise<readonly Sent[]> {
  const platform = fixture.meta.platform;
  if (!(platform in SNIPPETS)) throw new Error(`No plugin snippet for ${platform}`);
  const { plugin, sent, settled, running, unhandledErrors } = loadSnippet(
    platform as SnippetPlatform,
    options.failing ?? {},
  );
  const hooks = await plugin();
  let reported = 0;
  for (const event of fixture.events) {
    if (event.hook !== 'tool.execute.before' && event.hook !== 'tool.execute.after') continue;
    await hooks[event.hook](event.payload.input, event.payload.output);
    reported += 1;
  }
  // A snippet that queues its reports starts the next collector only after the last one exits.
  const deadline = Date.now() + DELIVERY_DEADLINE_MS;
  while ((settled() < reported || running() > 0) && Date.now() < deadline) await tick(5);
  if (unhandledErrors() > 0) {
    throw new Error(`The snippet left ${unhandledErrors()} collector error event(s) unhandled`);
  }
  return sent;
}
