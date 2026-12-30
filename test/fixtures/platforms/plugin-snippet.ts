/**
 * Runs the plugin snippet Preflight documents for opencode, Kilo CLI or Pi over
 * recorded plugin events, so tests exercise the snippet a user copies instead
 * of a copy of it.
 *
 * None of these tools has a hook command. opencode and Kilo hand a plugin's
 * `tool.execute.before` and `tool.execute.after` hooks an `input` and an
 * `output` object in-process, and Pi hands an extension's `tool_call` and
 * `tool_result` handlers an event and a `ctx`. A fixture records those
 * arguments, and the snippet turns them into the hook payloads it pipes to
 * `preflight-collector`.
 */
import { runInNewContext } from 'node:vm';

import ts from 'typescript';

import { KiloCodeAdapter } from '../../../src/platforms/kilo-code-adapter.js';
import { OpencodeAdapter } from '../../../src/platforms/opencode-adapter.js';
import { PiAdapter } from '../../../src/platforms/pi-adapter.js';

import { extensionEvent, pluginInput, type PlatformFixture } from './platform-fixture-schema.js';

type Payload = PlatformFixture['events'][number]['payload'];
/** Calls the snippet's handler for one recorded event, keyed by the event's hook label. */
type Handlers = Record<string, (payload: Payload) => Promise<void>>;
type Hook = (input: unknown, output: unknown) => Promise<void>;

/** The hook labels of a call's start and finish, which are also the tool's own event names. */
export interface SnippetHooks {
  readonly pre: string;
  readonly post: string;
}

/** The tool call a recorded plugin event names. */
export interface SnippetCall {
  readonly tool: unknown;
  readonly sessionId: unknown;
  readonly callId: unknown;
}

const PLUGIN_HOOKS: SnippetHooks = { pre: 'tool.execute.before', post: 'tool.execute.after' };
const EXTENSION_HOOKS: SnippetHooks = { pre: 'tool_call', post: 'tool_result' };

/** The `tool.execute.*` hooks an opencode-style plugin function returns, given `{input, output}`. */
async function pluginHandlers(plugin: unknown): Promise<Handlers> {
  const hooks = await (plugin as () => Promise<Record<string, Hook>>)();
  return Object.fromEntries(
    [PLUGIN_HOOKS.pre, PLUGIN_HOOKS.post].map((hook) => [
      hook,
      (p: Payload) => hooks[hook]!(p.input, p.output),
    ]),
  );
}

/** An opencode plugin event's ids, which it holds inside `input`. */
function pluginCall(payload: Payload): SnippetCall {
  const input = pluginInput(payload);
  return { tool: input?.tool, sessionId: input?.sessionID, callId: input?.callID };
}

/**
 * The `ctx` a Pi handler gets: by default one whose session manager reports the
 * recorded session id, or, to check the snippet tolerates a Pi that offers no
 * session, no `ctx` at all or one with no session manager.
 */
export type ExtensionCtx = 'session' | 'none' | 'no-session-manager';

function ctxFor(shape: ExtensionCtx, p: Payload): unknown {
  if (shape === 'none') return undefined;
  if (shape === 'no-session-manager') return {};
  return { sessionManager: { getSessionId: () => p.sessionId } };
}

/** The handlers a Pi extension registers with `pi.on()`, each given the recorded event. */
async function extensionHandlers(extension: unknown, ctx: ExtensionCtx): Promise<Handlers> {
  const registered: Record<string, (event: unknown, ctx: unknown) => unknown> = {};
  (extension as (pi: unknown) => void)({
    on: (name: string, handler: (event: unknown, ctx: unknown) => unknown) => {
      registered[name] = handler;
    },
  });
  return Object.fromEntries(
    [EXTENSION_HOOKS.pre, EXTENSION_HOOKS.post].map((name) => [
      name,
      async (p: Payload) => {
        await registered[name]!(p.event, ctxFor(ctx, p));
      },
    ]),
  );
}

/** A Pi payload's ids: the session beside the event, and the call inside it. */
function extensionCall(payload: Payload): SnippetCall {
  const event = extensionEvent(payload);
  return { tool: event?.toolName, sessionId: payload.sessionId, callId: event?.toolCallId };
}

/**
 * The env of the tool process the snippet runs in. A collector started without
 * the tool's `PATH` cannot find the commands its hook calls, so tests check a
 * snippet passes it on.
 */
export const SNIPPET_HOST_ENV: Readonly<Record<string, string>> = { PATH: '/host/bin' };

/** One payload the snippet piped to the collector, with the env it started the collector with. */
export interface Sent {
  readonly payload: Record<string, unknown>;
  readonly env: Record<string, string | undefined>;
}

const IMPORT_LINE = 'import { spawn } from "node:child_process"';

/**
 * How each snippet hands over its plugin. opencode's is a named export, Kilo's
 * is TypeScript whose default export holds the plugin as `server`, and Pi's
 * default export is a function that registers its handlers on `pi`.
 */
const SNIPPETS = {
  opencode: {
    instructions: () => new OpencodeAdapter().getHookInstallInstructions(),
    exportPrefix: 'export const PreflightPlugin = ',
    handlers: (exported: unknown) => pluginHandlers(exported),
    hooks: PLUGIN_HOOKS,
    call: pluginCall,
  },
  kilocode: {
    instructions: () => new KiloCodeAdapter().getHookInstallInstructions(),
    exportPrefix: 'export default ',
    handlers: (exported: unknown) => pluginHandlers((exported as { server: unknown }).server),
    hooks: PLUGIN_HOOKS,
    call: pluginCall,
  },
  pi: {
    instructions: () => new PiAdapter().getHookInstallInstructions(),
    exportPrefix: 'export default ',
    handlers: (exported: unknown, ctx: ExtensionCtx) => extensionHandlers(exported, ctx),
    hooks: EXTENSION_HOOKS,
    call: extensionCall,
  },
} as const;

type SnippetPlatform = keyof typeof SNIPPETS;

/** The platforms whose fixtures this runner replays. */
export const SNIPPET_PLATFORMS: readonly string[] = Object.keys(SNIPPETS);

function snippetFor(platform: string): (typeof SNIPPETS)[SnippetPlatform] {
  if (!(platform in SNIPPETS)) throw new Error(`No plugin snippet for ${platform}`);
  return SNIPPETS[platform as SnippetPlatform];
}

/** The hook labels `platform`'s recordings give a call's start and finish. */
export function snippetHooks(platform: string): SnippetHooks {
  return snippetFor(platform).hooks;
}

/** The tool, session and call a recorded event of `platform` names. */
export function snippetCall(platform: string, payload: Payload): SnippetCall {
  return snippetFor(platform).call(payload);
}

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
 * `epipe` is a collector that exits before reading what it was sent, so its
 * stdin emits `error` (`EPIPE`) and then the child emits `close`.
 */
export type CollectorFailure = 'no-stdin' | 'error' | 'epipe';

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
  handlers: (ctx: ExtensionCtx) => Promise<Handlers>;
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
  const spawn = (command: string, _args: unknown, options: { env?: Sent['env'] }) => {
    if (command !== 'preflight-collector') throw new Error(`Snippet spawned ${command}`);
    const failure = failing[started++];
    if (failure === 'no-stdin') {
      failed += 1;
      return { on: () => undefined, stdin: null };
    }
    running += 1;
    let text = '';
    const listeners: Record<string, Array<() => void>> = { close: [], error: [] };
    const stdinErrorListeners: Array<() => void> = [];
    const emitError = (on: Array<() => void>) => {
      if (on.length === 0) unhandledErrors += 1;
      for (const listener of on) listener();
    };
    if (failure === 'error') {
      setTimeout(() => {
        failed += 1;
        running -= 1;
        emitError(listeners.error!);
      }, 1);
    }
    return {
      on: (event: string, listener: () => void) => {
        listeners[event]?.push(listener);
      },
      stdin: {
        on: (event: string, listener: () => void) => {
          if (event === 'error') stdinErrorListeners.push(listener);
        },
        write: (chunk: string) => {
          text += chunk;
        },
        end: () => {
          if (failure === 'error') return;
          if (failure === 'epipe') {
            setTimeout(() => {
              failed += 1;
              running -= 1;
              emitError(stdinErrorListeners);
              for (const listener of listeners.close!) listener();
            }, 1);
            return;
          }
          const payload = JSON.parse(text) as Sent['payload'];
          setTimeout(
            () => {
              // A snippet that passes no env starts the collector with the tool's own.
              sent.push({ payload, env: options.env ?? { ...SNIPPET_HOST_ENV } });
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
    process: { env: { ...SNIPPET_HOST_ENV } },
  };
  runInNewContext(snippetScript(platform), context);
  return {
    handlers: (ctx: ExtensionCtx) => SNIPPETS[platform].handlers(context.exported, ctx),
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
  options: {
    readonly failing?: Readonly<Record<number, CollectorFailure>>;
    /** The `ctx` a Pi handler gets; other platforms ignore it. */
    readonly extensionCtx?: ExtensionCtx;
  } = {},
): Promise<readonly Sent[]> {
  const platform = fixture.meta.platform;
  snippetFor(platform);
  const { handlers, sent, settled, running, unhandledErrors } = loadSnippet(
    platform as SnippetPlatform,
    options.failing ?? {},
  );
  const byHook = await handlers(options.extensionCtx ?? 'session');
  let reported = 0;
  for (const event of fixture.events) {
    const handler = byHook[event.hook];
    if (handler === undefined) continue;
    await handler(event.payload);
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
