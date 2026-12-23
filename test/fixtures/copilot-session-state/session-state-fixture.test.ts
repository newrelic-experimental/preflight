import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';

import { redactSecrets } from '../../../src/redaction-patterns.js';
import { loadAgentHostFixture } from '../agent-host/agent-host-fixture.js';
import { findLeaks } from '../platforms/leak-checks.js';

import {
  eventsOf,
  loadSessionStateFixture,
  parseSessionStateFixture,
  UsageRecordSchema,
  sessionStateFixturePath,
  usageRecordsOf,
  writeSessionState,
} from './session-state-fixture.js';

const SCENARIOS = ['vscode-agent-tool-calls-two-turns', 'terminal-single-call'] as const;

describe('loadSessionStateFixture', () => {
  it('rejects names that could escape the fixture directory', () => {
    expect(() => loadSessionStateFixture('../../package')).toThrow(/Invalid fixture name/);
  });

  it('rejects a file missing required parts', () => {
    expect(() => parseSessionStateFixture({ meta: {} })).toThrow();
  });
});

describe.each(SCENARIOS)('session-state fixture %s', (scenario) => {
  const fixture = loadSessionStateFixture(scenario);
  const text = readFileSync(sessionStateFixturePath(scenario), 'utf8');

  it('is filed under the scenario its metadata names', () => {
    expect(fixture.meta.scenario).toBe(scenario);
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

  it('keeps the chat out: only usage records hold data', () => {
    for (const event of eventsOf(fixture)) {
      if (event.type !== 'session.usage_record') expect(event.data).toEqual({});
    }
  });

  it('holds only the keys the schema names in every usage record', () => {
    for (const event of eventsOf(fixture).filter((e) => e.type === 'session.usage_record')) {
      expect(UsageRecordSchema.parse(event)).toEqual(event);
    }
  });

  it('holds usage records that count cache reads and writes inside inputTokens', () => {
    const records = usageRecordsOf(fixture);
    expect(records.length).toBeGreaterThan(0);
    for (const { data } of records) {
      const { usage } = data;
      expect(usage.inputTokens).toBeGreaterThanOrEqual(
        usage.cacheReadTokens + usage.cacheWriteTokens,
      );
      expect(usage.accounting.sourceSessionId).toBe(fixture.sessionId);
    }
  });
});

describe('what the recorded sessions show', () => {
  it('names a call by usage.apiCallId and accounting.usageId alike in the VS Code session', () => {
    const records = usageRecordsOf(loadSessionStateFixture('vscode-agent-tool-calls-two-turns'));
    expect(records).toHaveLength(4);
    for (const { data } of records) {
      expect(data.usage.apiCallId).toBeDefined();
      expect(data.usage.apiCallId).toBe(data.usage.accounting.usageId);
    }
    expect(new Set(records.map((r) => r.data.usage.accounting.usageId)).size).toBe(4);
  });

  it('names a call only by accounting.usageId in the terminal session', () => {
    const [record] = usageRecordsOf(loadSessionStateFixture('terminal-single-call'));
    expect(record!.data.usage.apiCallId).toBeUndefined();
    expect(record!.data.apiCallIdFromUsageId).toBe(true);
    expect(record!.data.usage.accounting.usageId).toMatch(/^msg_fixture-terminal-\d{4}$/);
  });

  it('holds the same calls the Copilot CLI session store recorded for the VS Code session', () => {
    const records = usageRecordsOf(loadSessionStateFixture('vscode-agent-tool-calls-two-turns'));
    const rows = loadAgentHostFixture('agent-tool-calls-two-turns').cliSessionStore
      .assistantUsageEvents;
    expect(records.map((r) => r.data.usage)).toMatchObject(
      rows.map((row) => ({
        model: row.model,
        inputTokens: row.input_tokens,
        outputTokens: row.output_tokens,
        cacheReadTokens: row.cache_read_tokens,
        cacheWriteTokens: row.cache_write_tokens,
        reasoningTokens: row.reasoning_tokens,
        duration: row.duration_ms,
        cost: row.request_multiplier,
        copilotUsage: { totalNanoAiu: row.total_nano_aiu },
      })),
    );
  });
});

describe('call ids across the recordings', () => {
  const ids = (name: string) =>
    usageRecordsOf(loadSessionStateFixture(name)).map((r) => r.data.usage.accounting.usageId);

  it('gives the two calls the agent-host rows name the ids that fixture gives them', () => {
    const named = loadAgentHostFixture('agent-tool-calls-two-turns').sessionDb.turnUsage.map(
      (row) => row.usage._meta['vscode.modelCall'].apiCallId,
    );
    expect(ids('vscode-agent-tool-calls-two-turns').slice(2)).toEqual(named);
  });

  it('never shares an id between the VS Code and terminal recordings', () => {
    const vscodeIds = new Set(ids('vscode-agent-tool-calls-two-turns'));
    for (const id of ids('terminal-single-call')) expect(vscodeIds.has(id)).toBe(false);
  });
});

describe('writeSessionState', () => {
  let home: string;
  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'session-state-fixture-'));
  });
  afterEach(() => {
    rmSync(home, { recursive: true, force: true });
  });

  it('writes the lines where the Copilot CLI keeps them', () => {
    const fixture = loadSessionStateFixture('terminal-single-call');
    const path = writeSessionState(fixture, home);
    expect(path).toBe(join(home, 'session-state', fixture.sessionId, 'events.jsonl'));
    expect(readFileSync(path, 'utf8')).toBe(fixture.lines.map((l) => `${l}\n`).join(''));
  });

  it('can stop early and leave a line half written', () => {
    const fixture = loadSessionStateFixture('terminal-single-call');
    const next = fixture.lines[3]!;
    const path = writeSessionState(fixture, home, { lineCount: 3, tornTail: next.slice(0, 20) });
    const written = readFileSync(path, 'utf8');
    expect(written.split('\n')).toHaveLength(4);
    expect(written.endsWith(next.slice(0, 20))).toBe(true);
    expect(written.endsWith('\n')).toBe(false);
  });
});
