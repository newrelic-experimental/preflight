#!/usr/bin/env tsx
/**
 * Builds a Copilot CLI session-state fixture from a real session's `events.jsonl`.
 *
 * The file holds the whole chat, so this reads it in memory, keeps only the
 * `session.usage_record` fields the fixture schema names, and writes nothing
 * else. Read the output before committing it.
 *
 *   npm run capture:session-state -- --session <session id> --surface terminal \
 *     --cli-version 1.0.128 --scenario terminal-single-call --description "..." \
 *     [--copilot-home <dir>]
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';

import { buildSessionStateFixture } from '../test/fixtures/copilot-session-state/build-session-state-fixture.js';

const OUT_DIR = resolve(import.meta.dirname, '../test/fixtures/copilot-session-state');
const SESSION_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

function main(): void {
  const { values } = parseArgs({
    options: {
      session: { type: 'string' },
      surface: { type: 'string' },
      'cli-version': { type: 'string' },
      scenario: { type: 'string' },
      description: { type: 'string' },
      'copilot-home': { type: 'string', default: join(homedir(), '.copilot') },
      'captured-on': { type: 'string', default: new Date().toISOString().slice(0, 10) },
    },
  });
  const missing = ['session', 'surface', 'cli-version', 'scenario', 'description'].filter(
    (k) => !values[k as keyof typeof values],
  );
  if (missing.length > 0) throw new Error(`Missing required options: ${missing.join(', ')}`);
  const sessionId = values.session as string;
  if (!SESSION_ID_PATTERN.test(sessionId)) throw new Error('--session must be a lowercase uuid');
  if (values.surface !== 'vscode-agent-host' && values.surface !== 'terminal') {
    throw new Error('--surface must be vscode-agent-host or terminal');
  }

  const source = join(values['copilot-home'] as string, 'session-state', sessionId, 'events.jsonl');
  const fixture = buildSessionStateFixture({
    surface: values.surface,
    copilotCliVersion: values['cli-version'] as string,
    capturedOn: values['captured-on'],
    scenario: values.scenario as string,
    description: values.description as string,
    homeDir: homedir(),
    sessionId,
    lines: readFileSync(source, 'utf8').split('\n').filter(Boolean),
  });
  const path = join(OUT_DIR, `${fixture.meta.scenario}.json`);
  writeFileSync(path, `${JSON.stringify(fixture, null, 2)}\n`);
  process.stderr.write(`Wrote ${path} (${fixture.lines.length} lines)\n`);
}

main();
