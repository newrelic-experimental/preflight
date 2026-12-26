#!/usr/bin/env tsx
/**
 * Builds one committable platform fixture from a directory of raw hook
 * recorder output.
 *
 * The recorder is any hook command that writes `{argv, envNames, stdin}` as
 * JSON to a file per invocation. See `test/fixtures/platforms/README.md` for
 * how to point Kiro CLI and Copilot CLI at one, and for the exact recorder.
 *
 *   tsx scripts/capture-platform-fixtures.ts --from <dir> --platform kiro-cli \
 *     --surface cli --tool-version 3.8.1 --scenario read-shell-failed-read \
 *     --description "Read a file, append with a shell command, read a missing file"
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';

import { parsePlatformFixture } from '../test/fixtures/platforms/platform-fixture-schema.js';
import { sanitizeCaptures } from '../test/fixtures/platforms/sanitize-capture.js';

import { readCaptures, runDriftCheck } from './platform-drift-check.js';

const OUT_ROOT = resolve('test/fixtures/platforms');

const listOption = (value: string | undefined): string[] | undefined =>
  value
    ?.split(',')
    .map((item) => item.trim())
    .filter(Boolean);

function main(): void {
  const { values } = parseArgs({
    options: {
      check: { type: 'boolean', default: false },
      only: { type: 'string' },
      corpus: { type: 'string', default: OUT_ROOT },
      from: { type: 'string' },
      platform: { type: 'string' },
      surface: { type: 'string' },
      'project-dir': { type: 'string' },
      'tool-home': { type: 'string' },
      'exclude-env': { type: 'string' },
      'scrub-name': { type: 'string' },
      'tool-version': { type: 'string' },
      scenario: { type: 'string' },
      description: { type: 'string' },
      'captured-on': { type: 'string', default: new Date().toISOString().slice(0, 10) },
    },
  });
  if (values.check) {
    process.exitCode = runDriftCheck({ only: values.only, corpusDir: resolve(values.corpus) });
    return;
  }
  const missing = ['from', 'platform', 'surface', 'tool-version', 'scenario', 'description'].filter(
    (k) => !values[k as keyof typeof values],
  );
  if (missing.length > 0) throw new Error(`Missing required options: ${missing.join(', ')}`);

  const platform = values.platform as string;
  const sanitized = sanitizeCaptures(readCaptures(values.from as string), {
    platform,
    homeDir: homedir(),
    projectDir: values['project-dir'],
    toolHome: values['tool-home'],
    excludeEnvNames: listOption(values['exclude-env']),
    scrubNames: listOption(values['scrub-name']),
  });
  const fixture = parsePlatformFixture({
    meta: {
      platform,
      surface: values.surface,
      toolVersion: values['tool-version'],
      capturedOn: values['captured-on'],
      scenario: values.scenario,
      description: values.description,
      hookLabelSource: sanitized.hookLabelSource,
    },
    hookEnvNames: sanitized.hookEnvNames,
    events: sanitized.events,
  });

  const dir = join(OUT_ROOT, platform);
  mkdirSync(dir, { recursive: true });
  const path = join(dir, `${fixture.meta.scenario}.json`);
  writeFileSync(path, `${JSON.stringify(fixture, null, 2)}\n`);
  process.stderr.write(`Wrote ${path} (${fixture.events.length} events)\n`);
}

main();
