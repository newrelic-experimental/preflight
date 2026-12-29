/**
 * Runs the opencode plugin snippet Preflight documents over recorded plugin
 * events, so tests exercise the snippet a user copies instead of a copy of it.
 *
 * opencode has no hook command: it hands a plugin's `tool.execute.before` and
 * `tool.execute.after` hooks an `input` and an `output` object in-process. An
 * opencode fixture records those two objects, and the snippet turns them into
 * the hook payloads it pipes to `preflight-collector`.
 */
import { runInNewContext } from 'node:vm';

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
const EXPORT_PREFIX = 'export const PreflightPlugin = ';

/** The snippet's source, exactly as `getHookInstallInstructions()` prints it, without its indent. */
function snippetSource(): string {
  const lines = new OpencodeAdapter().getHookInstallInstructions().split('\n');
  const start = lines.findIndex((l) => l.trim() === IMPORT_LINE);
  const end = lines.findIndex((l, i) => i > start && /^\d+\. /.test(l));
  const source = lines
    .slice(start, end)
    .map((l) => l.replace(/^ {3}/, ''))
    .join('\n');
  if (start < 0 || end < 0 || !source.includes(EXPORT_PREFIX)) {
    throw new Error('Plugin snippet not found in the shape this runner expects');
  }
  return source;
}

/**
 * Evaluates the snippet with `spawn` replaced by a stand-in that collects what
 * the snippet writes to the collector's stdin.
 */
function loadSnippet(): { plugin: () => Promise<PluginHooks>; sent: Sent[] } {
  const sent: Sent[] = [];
  const spawn = (command: string, _args: unknown, options: { env: Sent['env'] }) => {
    if (command !== 'preflight-collector') throw new Error(`Snippet spawned ${command}`);
    let text = '';
    return {
      stdin: {
        write: (chunk: string) => {
          text += chunk;
        },
        end: () => {
          sent.push({ payload: JSON.parse(text) as Sent['payload'], env: options.env });
        },
      },
    };
  };
  const body = snippetSource()
    .slice(IMPORT_LINE.length)
    .replace(EXPORT_PREFIX, 'globalThis.plugin = ');
  const context: { spawn: typeof spawn; process: { env: object }; plugin?: unknown } = {
    spawn,
    process: { env: {} },
  };
  runInNewContext(body, context);
  return { plugin: context.plugin as () => Promise<PluginHooks>, sent };
}

/** The hook payloads the snippet sends for every plugin event in `fixture`, in order. */
export async function runOpencodeSnippet(fixture: PlatformFixture): Promise<readonly Sent[]> {
  const { plugin, sent } = loadSnippet();
  const hooks = await plugin();
  for (const event of fixture.events) {
    if (event.hook !== 'tool.execute.before' && event.hook !== 'tool.execute.after') continue;
    await hooks[event.hook](event.payload.input, event.payload.output);
  }
  return sent;
}
