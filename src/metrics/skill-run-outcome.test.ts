import { describe, expect, it } from '@jest/globals';

import { inferSkillRunOutcome, withReportedOutcome } from './skill-run-outcome.js';

const clean = { toolCallCount: 10, errorCount: 0, retryAlertCount: 0, antiPatternCount: 0 };

describe('inferSkillRunOutcome', () => {
  it('labels a clean run succeeded, as inferred', () => {
    expect(inferSkillRunOutcome(clean, false)).toEqual({
      outcome: 'succeeded',
      outcomeSource: 'inferred',
      inferredOutcome: 'succeeded',
    });
  });

  it.each([
    ['a retry or thrash alert', { retryAlertCount: 1 }, false],
    ['an anti-pattern', { antiPatternCount: 1 }, false],
    ['a fifth of its calls failing', { errorCount: 2 }, false],
    ['the same skill running again', {}, true],
  ])('does not label a run succeeded for %s', (_label, extra, reran) => {
    expect(inferSkillRunOutcome({ ...clean, ...extra }, reran).outcome).toBe('partial');
  });

  it('tolerates a single failed call among many', () => {
    expect(inferSkillRunOutcome({ ...clean, errorCount: 1 }, false).outcome).toBe('succeeded');
  });

  it('labels a run failed when half its calls failed, even with a rerun', () => {
    expect(inferSkillRunOutcome({ ...clean, errorCount: 5 }, true).outcome).toBe('failed');
  });

  it('labels a run with no calls unknown, or partial when it was rerun', () => {
    const empty = { ...clean, toolCallCount: 0 };
    expect(inferSkillRunOutcome(empty, false).outcome).toBe('unknown');
    expect(inferSkillRunOutcome(empty, true).outcome).toBe('partial');
  });
});

describe('withReportedOutcome', () => {
  const inferred = inferSkillRunOutcome({ ...clean, errorCount: 5 }, false);

  it('keeps the inferred outcome when nothing was reported', () => {
    expect(withReportedOutcome(inferred, undefined)).toBe(inferred);
  });

  it('lets a reported outcome win and keeps the inferred one beside it', () => {
    expect(withReportedOutcome(inferred, { outcome: 'succeeded', reason: 'all_green' })).toEqual({
      outcome: 'succeeded',
      outcomeSource: 'reported',
      inferredOutcome: 'failed',
      reason: 'all_green',
    });
  });

  it('leaves out the reason when none was given', () => {
    expect(withReportedOutcome(inferred, { outcome: 'partial' })).not.toHaveProperty('reason');
  });
});
