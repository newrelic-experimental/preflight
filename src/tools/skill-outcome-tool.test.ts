import { describe, expect, it } from '@jest/globals';

import { SkillRunLedger } from '../metrics/skill-run-ledger.js';
import type { SkillRunOutcome } from '../metrics/skill-run-outcome.js';
import type { SkillStamp } from '../storage/types.js';
import {
  handleReportSkillOutcome,
  MAX_SKILL_OUTCOME_NOTES_CHARS,
  type SkillOutcomeReporter,
} from './skill-outcome-tool.js';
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
    const result = call({ skill: 'review', outcome: 'succeeded', reason: 'all_green' });
    expect(result.isError).toBeUndefined();
    expect(body(result)).toEqual({
      recorded: true,
      skill_run_id: 'run-1',
      outcome: 'succeeded',
      reason: 'all_green',
      notes_recorded: false,
    });
    ledger.flush();
    expect(summaries).toMatchObject([
      { outcome: 'succeeded', outcomeSource: 'reported', inferredOutcome: 'unknown' },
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
    [
      'a reason that is free text',
      { skill: 'review', outcome: 'failed', reason: 'The tests did not pass' },
    ],
    ['an over-long reason', { skill: 'review', outcome: 'failed', reason: `a${'b'.repeat(64)}` }],
    [
      'a reason that is a secret',
      { skill: 'review', outcome: 'failed', reason: 'ghp_abcdefghijklmnopqrstuvwxyz0123456789' },
    ],
    [
      'a 32-character hex reason',
      { skill: 'review', outcome: 'failed', reason: 'a'.repeat(32).replace(/a/g, 'f0') },
    ],
    ['a reason with digits', { skill: 'review', outcome: 'failed', reason: 'step_2_failed' }],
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

  it('accepts reason codes such as tests_failed, missing_input and all_green', () => {
    for (const reason of ['tests_failed', 'missing_input', 'all_green']) {
      expect(
        makeHarness().call({ skill: 'review', outcome: 'partial', reason }).isError,
      ).toBeUndefined();
    }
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
