import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { redactSecrets } from '../../../src/redaction-patterns.js';
import { findLeaks } from '../platforms/leak-checks.js';

import {
  AGENT_HOST_FIXTURE_ROOT,
  loadAgentHostFixture,
  writeAgentHostDatabases,
} from './agent-host-fixture.js';
import { parseAgentHostFixture, type CliUsageEvent } from './agent-host-fixture-schema.js';

const SCENARIO = 'agent-tool-calls-two-turns';
const fixture = loadAgentHostFixture(SCENARIO);
// The committed file as written, not the parsed object: the schema drops keys it does not
// name, so only the raw text shows what a reviewer would see.
const text = readFileSync(join(AGENT_HOST_FIXTURE_ROOT, `${SCENARIO}.json`), 'utf8');

function sum(events: readonly CliUsageEvent[], pick: (e: CliUsageEvent) => number): number {
  return events.reduce((total, e) => total + pick(e), 0);
}

function tokens(event: CliUsageEvent, type: string): number {
  return event.token_details.find((d) => d.tokenType === type)?.tokenCount ?? 0;
}

describe('agent-host fixture: loading and scrubbing', () => {
  it('loads and keeps the identity its metadata names', () => {
    expect(fixture.meta.scenario).toBe(SCENARIO);
    expect(fixture.meta.vscodeVersion).toBe('1.146.0');
  });

  it('rejects names that could escape the fixture directory', () => {
    expect(() => loadAgentHostFixture('../../package')).toThrow(/Invalid fixture name/);
  });

  it('rejects a file missing required parts', () => {
    expect(() => parseAgentHostFixture({ meta: {} })).toThrow();
  });

  it('holds no key the schema does not name', () => {
    expect(JSON.parse(text)).toEqual(fixture);
  });

  it('has no machine-specific paths, addresses or capture-time dates', () => {
    expect(findLeaks(text, homedir())).toEqual([]);
  });

  it('has nothing redactSecrets() would still change', () => {
    expect(redactSecrets(text)).toBe(text);
  });

  it('holds only placeholder uuids, never a recorded id', () => {
    const uuids =
      text.match(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi) ?? [];
    expect(uuids.length).toBeGreaterThan(0);
    for (const id of uuids) expect(id).toMatch(/^00000000-0000-4000-8000-\d{12}$/);
  });

  it('leaves out the quota and entitlement data the recording held', () => {
    const { meta: _meta, ...data } = JSON.parse(text) as Record<string, unknown>;
    expect(JSON.stringify(data)).not.toMatch(/quota|entitlement/i);
  });
});

describe('agent-host fixture: databases built from the JSON', () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'agent-host-fixture-'));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('writes both files so a read-only open returns the recorded rows', () => {
    const { agentHostDb, sessionDb } = writeAgentHostDatabases(fixture, dir);
    const host = new DatabaseSync(agentHostDb, { readOnly: true });
    const db = new DatabaseSync(sessionDb, { readOnly: true });
    try {
      const session = host.prepare('SELECT session_uri, provider FROM sessions_v2').all();
      expect(session).toEqual([
        { session_uri: fixture.agentHost.session.session_uri, provider: 'copilotcli' },
      ]);
      const rows = db
        .prepare('SELECT rowid AS rowid, turn_id, usage FROM turn_usage ORDER BY rowid')
        .all() as {
        rowid: number;
        turn_id: string;
        usage: string;
      }[];
      expect(
        rows.map((r) => ({ rowid: r.rowid, turn_id: r.turn_id, usage: JSON.parse(r.usage) })),
      ).toEqual(fixture.sessionDb.turnUsage);
    } finally {
      host.close();
      db.close();
    }
  });
});

// What the recording showed. A reader built on this fixture can rely on each
// of these, and a change to the fixture that breaks one has changed a finding.
describe('agent-host fixture: what the recorded session shows', () => {
  const rows = fixture.sessionDb.turnUsage;
  const cli = fixture.cliSessionStore.assistantUsageEvents;
  const callOf = (i: number) => rows[i]!.usage._meta['vscode.modelCall'];

  it('names the Copilot CLI session, not the agent-host session, in each usage row', () => {
    const hookSessions = new Set(fixture.hookEvents.map((e) => String(e.payload.sessionId)));
    expect(hookSessions.size).toBe(1);
    for (const row of rows) {
      expect(hookSessions.has(row.usage._meta['vscode.modelCall'].sdkSessionId)).toBe(true);
    }
    expect(fixture.agentHost.session.session_uri).not.toContain([...hookSessions][0]!);
  });

  it('keeps one row per user turn, with a rowid gap that shows rows are replaced', () => {
    expect(rows).toHaveLength(2);
    expect(fixture.sessionDb.turns).toHaveLength(2);
    expect(rows.map((r) => r.rowid)).toEqual([5, 6]);
  });

  it('puts the last model call of the turn in the top-level token fields', () => {
    rows.forEach((row, i) => {
      const call = callOf(i);
      expect(row.usage.inputTokens).toBe(call.inputTokens);
      expect(row.usage.outputTokens).toBe(call.outputTokens);
      expect(row.usage.cacheReadTokens).toBe(call.cacheReadTokens);
      const last = cli.filter((e) => e.turn_index === i).at(-1)!;
      expect(last.event_id).toBe(call.eventId);
      expect(last.input_tokens).toBe(row.usage.inputTokens);
    });
  });

  it('has more model calls in the Copilot CLI store than rows in turn_usage', () => {
    expect(cli).toHaveLength(4);
    expect(cli.filter((e) => e.turn_index === 0)).toHaveLength(3);
  });

  it('carries the whole turn in turnTokenTotals', () => {
    rows.forEach((row, i) => {
      const calls = cli.filter((e) => e.turn_index === i);
      const [total] = row.usage._meta.turnTokenTotals;
      expect(row.usage._meta.turnTokenTotals).toHaveLength(1);
      expect(total!.inputTokens).toBe(sum(calls, (e) => e.input_tokens));
      expect(total!.outputTokens).toBe(sum(calls, (e) => e.output_tokens));
      expect(total!.cachedTokens).toBe(sum(calls, (e) => e.cache_read_tokens));
      expect(row.usage._meta.directTurnTokenTotals).toEqual(row.usage._meta.turnTokenTotals);
    });
  });

  it('counts cache reads and cache writes inside inputTokens', () => {
    for (const event of cli) {
      expect(event.input_tokens).toBe(
        tokens(event, 'input') + tokens(event, 'cache_read') + tokens(event, 'cache_write'),
      );
      expect(event.cache_read_tokens).toBe(tokens(event, 'cache_read'));
      expect(event.cache_write_tokens).toBe(tokens(event, 'cache_write'));
    }
    expect(sum(cli, (e) => e.cache_write_tokens)).toBeGreaterThan(0);
  });

  it('sums the turn’s calls in totalNanoAiu', () => {
    rows.forEach((row, i) => {
      const calls = cli.filter((e) => e.turn_index === i);
      expect(row.usage._meta.copilotUsage.totalNanoAiu).toBe(sum(calls, (e) => e.total_nano_aiu));
      expect(row.usage._meta.directCopilotUsage.totalNanoAiu).toBe(
        row.usage._meta.copilotUsage.totalNanoAiu,
      );
    });
  });

  // The session total is read before the turn's last call is added, so a turn that made
  // several calls already includes all of its own calls but the last. The first turn of
  // a session is not zero.
  it('holds the session total before the turn’s last call in sessionTotalNanoAiu', () => {
    rows.forEach((row, i) => {
      const lastCall = cli.findIndex((e) => e.event_id === callOf(i).eventId);
      expect(lastCall).toBeGreaterThan(0);
      expect(row.usage._meta.copilotUsage.sessionTotalNanoAiu).toBe(
        sum(cli.slice(0, lastCall), (e) => e.total_nano_aiu),
      );
    });
  });

  it('writes the model on every row and call', () => {
    for (const row of rows) {
      expect(row.usage.model).toBe('claude-opus-5.5');
      expect(row.usage._meta['vscode.modelCall'].model).toBe(row.usage.model);
    }
    for (const event of cli) expect(event.model).toBe('claude-opus-5.5');
  });
});
