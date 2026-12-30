/**
 * Loader for the recorded platform payload corpus in this directory.
 *
 * Each `<platform>/<scenario>.json` file is one real session captured from a
 * platform's own hook runner and sanitized by
 * `scripts/capture-platform-fixtures.ts`. Tests load a scenario here instead of
 * writing the payload inline, so an adapter, the collector and a watcher all
 * read the same capture.
 */
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import {
  extensionEvent,
  FIXTURE_NAME_PATTERN,
  idCarriers,
  parsePlatformFixture,
  pluginEventPart,
  pluginInput,
  type FixtureEvent,
  type PlatformFixture,
} from './platform-fixture-schema.js';

export type { FixtureEvent, PlatformFixture };
export { extensionEvent, idCarriers, parsePlatformFixture, pluginEventPart, pluginInput };

export const FIXTURE_ROOT = __dirname;

/** Loads `<platform>/<scenario>.json`, throwing if it is missing or malformed. */
export function loadPlatformFixture(platform: string, scenario: string): PlatformFixture {
  if (!FIXTURE_NAME_PATTERN.test(platform) || !FIXTURE_NAME_PATTERN.test(scenario)) {
    throw new Error(`Invalid fixture name: ${platform}/${scenario}`);
  }
  const path = join(FIXTURE_ROOT, platform, `${scenario}.json`);
  return parsePlatformFixture(JSON.parse(readFileSync(path, 'utf8')));
}

/** Every `[platform, scenario]` pair in the corpus, sorted. */
export function listPlatformFixtures(): ReadonlyArray<readonly [string, string]> {
  const pairs: Array<readonly [string, string]> = [];
  for (const dir of readdirSync(FIXTURE_ROOT, { withFileTypes: true })) {
    if (!dir.isDirectory()) continue;
    for (const file of readdirSync(join(FIXTURE_ROOT, dir.name))) {
      if (file.endsWith('.json')) pairs.push([dir.name, file.slice(0, -'.json'.length)]);
    }
  }
  return pairs.sort((a, b) => a.join('/').localeCompare(b.join('/')));
}

/** The events whose hook label is `hook`, in capture order. */
export function eventsFor(fixture: PlatformFixture, hook: string): readonly FixtureEvent[] {
  return fixture.events.filter((e) => e.hook === hook);
}

/** The exact stdin text a hook runner would pipe to the collector for `event`. */
export function hookStdin(event: FixtureEvent): string {
  return JSON.stringify(event.payload);
}
