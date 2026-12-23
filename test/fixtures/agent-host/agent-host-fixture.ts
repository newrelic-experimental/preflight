import { mkdirSync, readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';

import { parseAgentHostFixture, type AgentHostFixture } from './agent-host-fixture-schema.js';

export const AGENT_HOST_FIXTURE_ROOT = __dirname;

export function loadAgentHostFixture(scenario: string): AgentHostFixture {
  if (!/^[a-z][a-z0-9-]*$/.test(scenario)) throw new Error(`Invalid fixture name: ${scenario}`);
  const path = join(AGENT_HOST_FIXTURE_ROOT, `${scenario}.json`);
  return parseAgentHostFixture(JSON.parse(readFileSync(path, 'utf8')));
}

/**
 * Builds the two SQLite files of the recorded session from the fixture's JSON, with
 * the DDL the real files were created with. The databases are plain rollback-journal
 * files, so a reader can open them with `{ readOnly: true }` as it would the real ones.
 */
export function writeAgentHostDatabases(
  fixture: AgentHostFixture,
  dir: string,
): { readonly agentHostDb: string; readonly sessionDb: string } {
  mkdirSync(dir, { recursive: true });
  const agentHostDb = join(dir, 'agent-host.db');
  const sessionDb = join(dir, 'session.db');

  const host = new DatabaseSync(agentHostDb);
  host.exec(fixture.agentHost.sessionsV2Ddl);
  const s = fixture.agentHost.session;
  host
    .prepare(
      'INSERT INTO sessions_v2 (session_uri, provider, start_time, registration_source, payload_version, modified_time) VALUES (?, ?, ?, ?, ?, ?)',
    )
    .run(s.session_uri, s.provider, s.start_time, 'explicit', s.payload_version, s.modified_time);
  host.close();

  const db = new DatabaseSync(sessionDb);
  db.exec(fixture.sessionDb.turnsDdl);
  db.exec(fixture.sessionDb.turnUsageDdl);
  for (const t of fixture.sessionDb.turns) {
    db.prepare('INSERT INTO turns (id, event_id) VALUES (?, ?)').run(t.id, t.event_id);
  }
  // `rowid` is not contiguous in the recording, so write each row at the rowid it had.
  for (const u of fixture.sessionDb.turnUsage) {
    db.prepare('INSERT INTO turn_usage (rowid, turn_id, usage) VALUES (?, ?, ?)').run(
      u.rowid,
      u.turn_id,
      JSON.stringify(u.usage),
    );
  }
  db.close();
  return { agentHostDb, sessionDb };
}
