import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';

import { loadMcpConfig, type McpServerConfig } from '../config.js';
import { SkillRunLedger } from '../metrics/skill-run-ledger.js';
import type { SkillRunOutcome } from '../metrics/skill-run-outcome.js';
import type { SkillStamp } from '../storage/types.js';
import {
  createSkillNotesRecorder,
  handleReportSkillOutcome,
  MAX_SKILL_OUTCOME_NOTES_CHARS,
  REPORT_SKILL_OUTCOME_TOOL,
  SKILL_OUTCOME_REASON_CODES,
  type SkillOutcomeReporter,
} from './skill-outcome-tool.js';
import type { NrIngestManager } from '../transport/nr-ingest.js';
import { registerWorkflowTools } from './workflow-tools.js';

const SESSION = 'sess-tool';
const STAMP: SkillStamp = { name: 'review', source: 'tool', runId: 'run-1' };

function makeHarness(options: { openRun?: string | null; keepNotes?: boolean } = {}) {
  const summaries: SkillRunOutcome[] = [];
  const notes: Array<{ runId: string; notes: string }> = [];
  const ledger = new SkillRunLedger(
    () => undefined,
    (_run, outcome) => summaries.push(outcome),
  );
  ledger.recordRunOpened(STAMP, { sessionId: SESSION, timestamp: 0 });
  const reporter: SkillOutcomeReporter = {
    openRun: () => {
      const runId = options.openRun === undefined ? STAMP.runId : options.openRun;
      return runId === null ? null : { runId, skillName: STAMP.name };
    },
    record: (runId, reported) => ledger.recordReportedOutcome(runId, reported),
    recordNotes: (runId, text) => {
      notes.push({ runId, notes: text });
      return options.keepNotes ?? true;
    },
  };
  const call = (args: unknown) => handleReportSkillOutcome(reporter, args);
  const body = (result: ReturnType<typeof call>) =>
    JSON.parse(result.content[0]!.text) as Record<string, unknown>;
  return { ledger, summaries, notes, call, body };
}

describe('nr_observe_report_skill_outcome', () => {
  it('sets the outcome of the open run and reports it as reported in the summary', () => {
    const { ledger, summaries, call, body } = makeHarness();
    const result = call({ skill: 'review', outcome: 'partial', reason: 'tests_failed' });
    expect(result.isError).toBeUndefined();
    expect(body(result)).toEqual({
      recorded: true,
      skill_run_id: 'run-1',
      outcome: 'partial',
      reason: 'tests_failed',
      notes_recorded: false,
    });
    ledger.flush();
    expect(summaries).toMatchObject([
      {
        outcome: 'partial',
        outcomeSource: 'reported',
        inferredOutcome: 'unknown',
        reason: 'tests_failed',
      },
    ]);
  });

  it('returns a clear error and records nothing when no run is open', () => {
    const { ledger, summaries, notes, call, body } = makeHarness({ openRun: null });
    const result = call({ skill: 'review', outcome: 'failed', notes: 'something' });
    expect(result.isError).toBe(true);
    expect(body(result).error).toMatch(/No skill run is open/);
    expect(notes).toEqual([]);
    ledger.flush();
    expect(summaries[0]!.outcomeSource).toBe('inferred');
  });

  it('reports on an explicit run id instead of the open one', () => {
    const { ledger, summaries, call } = makeHarness({ openRun: null });
    expect(
      call({ skill: 'review', outcome: 'partial', skill_run_id: 'run-1' }).isError,
    ).toBeUndefined();
    ledger.flush();
    expect(summaries[0]).toMatchObject({ outcome: 'partial', outcomeSource: 'reported' });
  });

  it('errors on an explicit id the ledger does not know', () => {
    const { call, body } = makeHarness();
    const result = call({ skill: 'review', outcome: 'failed', skill_run_id: 'ghost' });
    expect(result.isError).toBe(true);
    expect(body(result).error).toMatch(/No skill run with id "ghost"/);
  });

  it('errors, and sends no notes, once the run summary was already sent', () => {
    const { ledger, summaries, notes, call, body } = makeHarness();
    ledger.flush();
    const result = call({ skill: 'review', outcome: 'failed', notes: 'too late' });
    expect(result.isError).toBe(true);
    expect(body(result).error).toMatch(/already sent/);
    expect(notes).toEqual([]);
    expect(summaries).toHaveLength(1);
    expect(summaries[0]!.outcomeSource).toBe('inferred');
  });

  it.each([
    ['an outcome outside the three', { skill: 'review', outcome: 'unknown' }],
    ['no outcome', { skill: 'review' }],
    ['no skill', { outcome: 'failed' }],
    ['a reason that is not a string', { skill: 'review', outcome: 'failed', reason: 42 }],
    ['an empty run id', { skill: 'review', outcome: 'failed', skill_run_id: '' }],
  ])('rejects %s without recording anything', (_label, args) => {
    const { ledger, summaries, call, body } = makeHarness();
    const result = call(args);
    expect(result.isError).toBe(true);
    expect(body(result).error).toMatch(/^Invalid skill outcome/);
    ledger.flush();
    expect(summaries[0]!.outcomeSource).toBe('inferred');
  });

  it('refuses a report that names another skill than the open run, and records nothing', () => {
    const { ledger, summaries, notes, call, body } = makeHarness();
    const result = call({ skill: 'lint-fix', outcome: 'failed', notes: 'subagent' });
    expect(result.isError).toBe(true);
    expect(body(result).error).toMatch(/open skill run is "review", not "lint-fix"/);
    expect(notes).toEqual([]);
    ledger.flush();
    expect(summaries[0]!.outcomeSource).toBe('inferred');
  });

  it.each(['/review', 'REVIEW', 'plugin:review'])(
    'matches the open run for the name %s',
    (name) => {
      const { call } = makeHarness();
      expect(call({ skill: name, outcome: 'succeeded' }).isError).toBeUndefined();
    },
  );

  it.each(SKILL_OUTCOME_REASON_CODES)('records the listed reason code %s as sent', (reason) => {
    const { ledger, summaries, call, body } = makeHarness();
    const reply = body(call({ skill: 'review', outcome: 'failed', reason }));
    expect(reply.reason).toBe(reason);
    expect(reply).not.toHaveProperty('reason_note');
    ledger.flush();
    expect(summaries[0]).toMatchObject({ outcomeSource: 'reported', reason });
  });

  it.each([
    ['a code that is not listed', 'all_green'],
    ['free text', 'The tests did not pass'],
    ['an over-long value', `a${'b'.repeat(5_000)}`],
    ['a value with digits', 'step_2_failed'],
    ['a 32-character hex value', 'f0'.repeat(16)],
    ['a value in the wrong case', 'Tests_Failed'],
    ['an empty string', ''],
  ])('records %s as other and says so in the reply', (_label, reason) => {
    const { ledger, summaries, call, body } = makeHarness();
    const result = call({ skill: 'review', outcome: 'failed', reason });
    expect(result.isError).toBeUndefined();
    const reply = body(result);
    expect(reply).toMatchObject({ recorded: true, reason: 'other' });
    expect(reply.reason_note).toContain('recorded as other');
    expect(reply.reason_note).toContain(SKILL_OUTCOME_REASON_CODES.join(', '));
    expect(String(reply.reason_note).length).toBeLessThan(400);
    ledger.flush();
    expect(summaries[0]).toMatchObject({ outcome: 'failed', reason: 'other' });
  });

  it.each([
    ['a Slack-token-shaped value the redactor misses', 'xoxb_abcdefghij'],
    ['a GitHub token', 'ghp_abcdefghijklmnopqrstuvwxyz0123456789'],
  ])('never records %s as the reason', (_label, reason) => {
    const { ledger, summaries, call } = makeHarness();
    call({ skill: 'review', outcome: 'failed', reason });
    ledger.flush();
    expect(summaries[0]!.reason).toBe('other');
    expect(JSON.stringify(summaries[0])).not.toContain(reason);
  });

  it('does not echo a recognizable secret back in the reply', () => {
    const { call, body } = makeHarness();
    const key = 'ghp_abcdefghijklmnopqrstuvwxyz0123456789';
    const reply = body(call({ skill: 'review', outcome: 'failed', reason: key }));
    expect(reply.reason_note).toBeDefined();
    expect(JSON.stringify(reply)).not.toContain(key);
  });

  it('records no reason, and adds no note, when none is sent', () => {
    const { ledger, summaries, call, body } = makeHarness();
    const reply = body(call({ skill: 'review', outcome: 'succeeded' }));
    expect(reply.reason).toBeNull();
    expect(reply).not.toHaveProperty('reason_note');
    ledger.flush();
    expect(summaries[0]).not.toHaveProperty('reason');
  });

  it('redacts an echoed reason before cutting it, so a key across the cut is not left half-visible', () => {
    const { call, body } = makeHarness();
    const reason = `${'x'.repeat(59)} ghp_${'a'.repeat(36)}`;
    const note = String(body(call({ skill: 'review', outcome: 'failed', reason })).reason_note);
    expect(note).not.toContain('ghp_');
  });

  it('lists the same reason codes as the docs, in the codes table and the SKILL.md snippet', () => {
    const docs = readFileSync(join(__dirname, '..', '..', 'docs', 'COMMANDS_TABLE.md'), 'utf8');
    const section = docs.slice(docs.indexOf('### `nr_observe_report_skill_outcome`'));
    const table = section.slice(
      section.indexOf('**Reason codes:**'),
      section.indexOf('`notes_recorded`'),
    );
    expect([...table.matchAll(/^\| `([a-z_]+)` +\|/gm)].map((m) => m[1])).toEqual([
      ...SKILL_OUTCOME_REASON_CODES,
    ]);
    const snippet = section.slice(section.indexOf('## Report the outcome'));
    const sentence = snippet.slice(
      snippet.indexOf('set `reason` to'),
      snippet.indexOf('Call it before'),
    );
    expect([...sentence.matchAll(/`([a-z_]+)`/g)].map((m) => m[1]).slice(1)).toEqual([
      ...SKILL_OUTCOME_REASON_CODES,
    ]);
  });

  it('advertises exactly the listed reason codes in its input schema', () => {
    expect(REPORT_SKILL_OUTCOME_TOOL.inputSchema.properties.reason.enum).toEqual([
      ...SKILL_OUTCOME_REASON_CODES,
    ]);
  });

  it('redacts notes before cutting them, so a key across the cut is not left half-visible', () => {
    const { notes, call } = makeHarness();
    const key = `ghp_${'a'.repeat(36)}`;
    call({
      skill: 'review',
      outcome: 'partial',
      notes: `${'x'.repeat(MAX_SKILL_OUTCOME_NOTES_CHARS - 10)}${key}`,
    });
    expect(notes[0]!.notes).not.toContain('ghp_');
    expect(notes[0]!.notes.length).toBeLessThanOrEqual(MAX_SKILL_OUTCOME_NOTES_CHARS);
  });

  it('does not send whitespace-only notes', () => {
    const { notes, call } = makeHarness();
    call({ skill: 'review', outcome: 'partial', notes: '   ' });
    expect(notes).toEqual([]);
  });

  it('truncates the notes and says whether they were kept', () => {
    const kept = makeHarness({ keepNotes: true });
    const result = kept.call({ skill: 'review', outcome: 'partial', notes: 'x'.repeat(5_000) });
    expect(kept.notes[0]!.notes).toHaveLength(MAX_SKILL_OUTCOME_NOTES_CHARS);
    expect(kept.body(result).notes_recorded).toBe(true);

    const dropped = makeHarness({ keepNotes: false });
    expect(
      dropped.body(dropped.call({ skill: 'review', outcome: 'partial', notes: 'hi' }))
        .notes_recorded,
    ).toBe(false);
  });

  it('is listed and dispatchable only when a reporter is registered', async () => {
    const without = registerWorkflowTools({});
    expect(without.tools.map((t) => t.name)).not.toContain('nr_observe_report_skill_outcome');

    const { ledger } = makeHarness();
    const withReporter = registerWorkflowTools({
      skillOutcomeReporter: {
        openRun: () => ({ runId: 'run-1', skillName: 'review' }),
        record: (runId, reported) => ledger.recordReportedOutcome(runId, reported),
        recordNotes: () => false,
      },
    });
    expect(withReporter.tools.map((t) => t.name)).toContain('nr_observe_report_skill_outcome');
    const result = await withReporter.handlers['nr_observe_report_skill_outcome']!({
      skill: 'review',
      outcome: 'succeeded',
    });
    expect(result.isError).toBeUndefined();
  });
});

describe('createSkillNotesRecorder()', () => {
  const ENV_KEYS = ['NR_AI_MODE', 'NEW_RELIC_AI_HIGH_SECURITY', 'NEW_RELIC_AI_MCP_RECORD_CONTENT'];
  let savedEnv: Record<string, string | undefined>;
  let dir: string;

  beforeEach(() => {
    savedEnv = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));
    for (const key of ENV_KEYS) delete process.env[key];
    process.env.NR_AI_MODE = 'local';
    jest.spyOn(process.stderr, 'write').mockImplementation(() => true);
    dir = mkdtempSync(join(tmpdir(), 'nr-notes-'));
  });

  afterEach(() => {
    jest.restoreAllMocks();
    for (const [key, value] of Object.entries(savedEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(dir, { recursive: true, force: true });
  });

  const configFrom = (file: Record<string, unknown>) => {
    const path = join(dir, 'config.json');
    writeFileSync(path, JSON.stringify({ storagePath: dir, ...file }));
    return loadMcpConfig({ config: path });
  };
  const recordWith = (config: Pick<McpServerConfig, 'recordContent'>) => {
    const ingestSkillRunNote = jest.fn<NrIngestManager['ingestSkillRunNote']>();
    const recordNotes = createSkillNotesRecorder(
      () => config,
      () => ({ ingestSkillRunNote }),
    );
    return { kept: recordNotes('run-1', 'flaky fixture'), ingestSkillRunNote };
  };

  it('sends the notes when the loaded config records content', () => {
    const { kept, ingestSkillRunNote } = recordWith(configFrom({ recordContent: true }));
    expect(kept).toBe(true);
    expect(ingestSkillRunNote).toHaveBeenCalledWith({
      skillRunId: 'run-1',
      notes: 'flaky fixture',
      timestamp: expect.any(Number),
    });
  });

  it.each([
    ['the loaded config does not record content', { recordContent: false }, {}],
    [
      'highSecurity is on, even when the file turns recordContent on',
      { highSecurity: true, recordContent: true },
      {},
    ],
    [
      'highSecurity comes from the environment, over a recording file and env',
      { recordContent: true },
      { NEW_RELIC_AI_HIGH_SECURITY: 'true', NEW_RELIC_AI_MCP_RECORD_CONTENT: 'true' },
    ],
  ])('drops the notes when %s', (_name, file, env) => {
    Object.assign(process.env, env);
    const { kept, ingestSkillRunNote } = recordWith(configFrom(file));
    expect(kept).toBe(false);
    expect(ingestSkillRunNote).not.toHaveBeenCalled();
  });

  it('drops the notes when there is no config or no ingest manager yet', () => {
    expect(
      createSkillNotesRecorder(
        () => undefined,
        () => ({ ingestSkillRunNote: jest.fn() }),
      )('r', 'n'),
    ).toBe(false);
    expect(
      createSkillNotesRecorder(
        () => ({ recordContent: true }),
        () => undefined,
      )('r', 'n'),
    ).toBe(false);
  });
});
