/**
 * Reduces recorded hook events to their shape (field paths and value types,
 * never values) and compares two shapes, so a fresh recording from an
 * installed tool can be checked against the committed corpus.
 */
import type { FixtureEvent } from './platform-fixture-schema.js';

/** `hook|toolName` to field path to the sorted value types seen at that path. */
export type PayloadShape = Readonly<Record<string, Readonly<Record<string, readonly string[]>>>>;

export interface ShapeDrift {
  readonly group: string;
  readonly kind: 'group-missing' | 'group-new' | 'path-missing' | 'path-new' | 'type-new';
  readonly path?: string;
  readonly detail: string;
}

type Payload = Record<string, unknown>;

function typeOf(value: unknown): string {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'array';
  return typeof value;
}

function collectPaths(value: unknown, path: string, out: Map<string, Set<string>>): void {
  if (path !== '') {
    const types = out.get(path) ?? new Set<string>();
    types.add(typeOf(value));
    out.set(path, types);
  }
  if (Array.isArray(value)) {
    for (const item of value) collectPaths(item, `${path}[]`, out);
  } else if (value !== null && typeof value === 'object') {
    for (const [key, child] of Object.entries(value as Payload)) {
      collectPaths(child, path === '' ? key : `${path}.${key}`, out);
    }
  }
}

function toolNameOf(payload: Payload): string {
  const name = payload.tool_name ?? payload.toolName;
  return typeof name === 'string' ? name : '';
}

/** Events with the same hook and tool share one group; their paths and types are merged. */
export function payloadShape(events: readonly FixtureEvent[]): PayloadShape {
  const groups = new Map<string, Map<string, Set<string>>>();
  for (const event of events) {
    const group = `${event.hook}|${toolNameOf(event.payload)}`;
    const paths = groups.get(group) ?? new Map<string, Set<string>>();
    collectPaths(event.payload, '', paths);
    groups.set(group, paths);
  }
  return Object.fromEntries(
    [...groups]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([group, paths]) => [
        group,
        Object.fromEntries(
          [...paths]
            .sort(([a], [b]) => a.localeCompare(b))
            .map(([p, types]) => [p, [...types].sort()]),
        ),
      ]),
  );
}

/**
 * Tool arguments are picked by the model, so an optional argument one run
 * leaves out, or sets to null in one run and a value in the next, is not the
 * platform changing. A renamed argument still shows up, as a new path.
 */
function isModelChosen(path: string): boolean {
  return /^(?:tool_input|toolArgs)\./.test(path);
}

/**
 * What the recording has that the corpus does not, and the reverse. A value
 * type seen in the corpus but not in the recording is not drift: one run does
 * not exercise every variant. A whole group or a path that disappears is,
 * because an adapter reading that field would silently get nothing.
 */
export function diffShapes(committed: PayloadShape, recorded: PayloadShape): ShapeDrift[] {
  const drift: ShapeDrift[] = [];
  for (const group of Object.keys(committed)) {
    if (!(group in recorded)) {
      drift.push({ group, kind: 'group-missing', detail: 'in the corpus, not in the recording' });
    }
  }
  for (const group of Object.keys(recorded)) {
    const before = committed[group];
    const after = recorded[group] ?? {};
    if (before === undefined) {
      drift.push({ group, kind: 'group-new', detail: 'in the recording, not in the corpus' });
      continue;
    }
    for (const path of Object.keys(before)) {
      if (!(path in after) && !isModelChosen(path)) {
        drift.push({ group, kind: 'path-missing', path, detail: `${path} no longer sent` });
      }
    }
    for (const [path, types] of Object.entries(after)) {
      const known = before[path];
      if (known === undefined) {
        drift.push({
          group,
          kind: 'path-new',
          path,
          detail: `${path} (${types.join('|')}) is new`,
        });
        continue;
      }
      const added = types.filter((t) => !known.includes(t));
      const optionalArg = isModelChosen(path) && (known.includes('null') || added.includes('null'));
      if (added.length > 0 && !optionalArg) {
        drift.push({
          group,
          kind: 'type-new',
          path,
          detail: `${path} was ${known.join('|')}, now also ${added.join('|')}`,
        });
      }
    }
  }
  return drift;
}
