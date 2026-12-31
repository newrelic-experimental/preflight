import { describe, it, expect, beforeEach, afterEach } from '@jest/globals';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { makeOpenRun, makePersistedRun } from '../__test-utils__/skill-runs.js';
import { saveAsWriter } from '../__test-utils__/save-as-writer.js';
import { SessionStore, deserializeFullSessionSummary } from './session-store.js';
import type { FullSessionSummary } from './session-store.js';
import { WRITERS_DIR } from './session-writers.js';

const KEY = 'sk-ant-api03-' + 'A'.repeat(40);
const OTHER_KEY = 'sk-ant-api03-' + 'B'.repeat(40);
const SID = 'redaction-1';
const START = Date.parse('2026-03-01T10:00:00Z');
const bucket = { costUsd: 0.1, tokens: 10, count: 1, durationMs: 5 };

let storagePath: string;
let store: SessionStore;

beforeEach(() => {
  storagePath = mkdtempSync(join(tmpdir(), 'session-redaction-'));
  store = new SessionStore({ storagePath });
});

afterEach(() => {
  rmSync(storagePath, { recursive: true, force: true });
});

function storedText(): string {
  const dir = join(storagePath, 'sessions');
  return readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => readFileSync(join(entry.parentPath, entry.name), 'utf8'))
    .join('\n');
}

function saveSummary(fields: Record<string, unknown>): void {
  const summary = deserializeFullSessionSummary({
    sessionId: SID,
    startTime: START,
    endTime: START + 1000,
    estimatedCostUsd: 0.1,
    tokensInput: 10,
    ...fields,
  } as unknown as Parameters<typeof deserializeFullSessionSummary>[0]);
  expect(saveAsWriter(store, summary).kind).toBe('saved');
}

describe('SessionStore redaction at the write boundary', () => {
  it('writes no key held in a tool, skill or agent name, a path or a command', () => {
    saveSummary({
      toolCallCount: 3,
      toolBreakdown: { [`mcp__vault__${KEY}`]: 1, Skill: 1, Agent: 1 },
      skillBreakdown: { [`review-${KEY}`]: 1 },
      filesRead: [`/repo/${KEY}/a.ts`],
      filesModified: [`/repo/${KEY}/b.ts`],
      timeline: [
        {
          toolUseId: 't1',
          toolName: `mcp__vault__${KEY}`,
          timestamp: START,
          durationMs: 1,
          success: true,
          cwd: `/repo/${KEY}`,
          filePath: `/repo/${KEY}/a.ts`,
          command: `echo ${KEY}`,
        },
        {
          toolUseId: 't2',
          toolName: 'Skill',
          skillName: `review-${KEY}`,
          timestamp: START + 1,
          durationMs: 1,
          success: true,
        },
        {
          toolUseId: 't3',
          toolName: 'Agent',
          agentType: `helper-${KEY}`,
          timestamp: START + 2,
          durationMs: 1,
          success: true,
        },
      ],
      skillRuns: [makePersistedRun({ skillName: `review-${KEY}`, owner: `owner ${KEY}` })],
      attribution: {
        buckets: {
          tool: { [`mcp__vault__${KEY}`]: bucket },
          skill: { [`review-${KEY}`]: bucket },
          subagent: { [`helper-${KEY}`]: bucket },
        },
        highContextCostUsd: 0,
        apiDurationMs: null,
      },
    });

    expect(storedText()).not.toContain(KEY);
    const saved = store.loadSession(SID);
    expect(saved?.toolBreakdown).toEqual({ 'mcp__vault__[REDACTED]': 1, Skill: 1, Agent: 1 });
    expect(saved?.skillBreakdown).toEqual({ 'review-[REDACTED]': 1 });
    expect(saved?.filesRead).toEqual(['/repo/[REDACTED]/a.ts']);
    expect(saved?.timeline?.map((e) => e.skillName ?? e.agentType ?? e.toolName)).toEqual([
      'mcp__vault__[REDACTED]',
      'review-[REDACTED]',
      'helper-[REDACTED]',
    ]);
    expect(saved?.skillRuns?.map((run) => run.skillName)).toEqual(['review-[REDACTED]']);
    expect(Object.keys(saved?.attribution?.buckets.subagent ?? {})).toEqual(['helper-[REDACTED]']);
  });

  it('keeps ordinary names that the argument rules would clip', () => {
    saveSummary({
      toolCallCount: 2,
      toolBreakdown: { 'mcp__task-master-ai__get_next_task': 1, Skill: 1 },
      skillBreakdown: { 'secret:scan': 1 },
      timeline: [
        {
          toolUseId: 't1',
          toolName: 'Skill',
          skillName: 'secret:scan',
          timestamp: START,
          durationMs: 1,
          success: true,
        },
      ],
    });

    const saved = store.loadSession(SID);
    expect(saved?.toolBreakdown).toEqual({ 'mcp__task-master-ai__get_next_task': 1, Skill: 1 });
    expect(saved?.skillBreakdown).toEqual({ 'secret:scan': 1 });
    expect(saved?.timeline?.[0]?.skillName).toBe('secret:scan');
  });

  it('sums the counts of two names that redact to the same name', () => {
    saveSummary({
      toolCallCount: 3,
      toolBreakdown: { [`mcp__vault__${KEY}`]: 1, [`mcp__vault__${OTHER_KEY}`]: 2 },
      attribution: {
        buckets: {
          tool: { [`mcp__vault__${KEY}`]: bucket, [`mcp__vault__${OTHER_KEY}`]: bucket },
        },
        highContextCostUsd: 0,
        apiDurationMs: null,
      },
    });

    const saved = store.loadSession(SID);
    expect(saved?.toolBreakdown).toEqual({ 'mcp__vault__[REDACTED]': 3 });
    expect(saved?.attribution?.buckets.tool?.['mcp__vault__[REDACTED]']).toMatchObject({
      costUsd: 0.2,
      count: 2,
    });
  });

  it('keeps the open skill runs it writes free of a key', () => {
    saveSummary({
      toolCallCount: 1,
      openSkillRuns: [makeOpenRun({ skillName: `review-${KEY}` })],
    });

    expect(storedText()).not.toContain(KEY);
    expect(store.loadSession(SID)?.openSkillRuns?.map((run) => run.skillName)).toEqual([
      'review-[REDACTED]',
    ]);
  });
});

describe('SessionStore folding files an older build wrote with a key in a name', () => {
  const tool = `mcp__vault__${KEY}`;

  function calls(ids: readonly string[], fields: Record<string, unknown> = {}): FullSessionSummary {
    return deserializeFullSessionSummary({
      sessionId: SID,
      startTime: START,
      endTime: START + 1000,
      toolCallCount: ids.length,
      toolBreakdown: { [tool]: ids.length },
      timeline: ids.map((id, i) => ({
        ...(id && { toolUseId: id }),
        toolName: tool,
        timestamp: START + i,
        durationMs: 1,
        success: true,
      })),
      estimatedCostUsd: 0.1 * ids.length,
      tokensInput: 10 * ids.length,
      ...fields,
    } as unknown as Parameters<typeof deserializeFullSessionSummary>[0]);
  }

  it('takes a writer share out of an index an older build rewrote on top of it', () => {
    expect(saveAsWriter(store, calls(['tu4', 'tu5', 'tu6'])).kind).toBe('saved');
    const olderIndex = calls(['tu1', 'tu2', 'tu3', 'tu4', 'tu5']);
    writeFileSync(
      join(storagePath, 'sessions', `2026-03-01_${SID}.json`),
      JSON.stringify(olderIndex),
    );

    const loaded = store.loadSession(SID);
    expect(loaded?.toolCallCount).toBe(6);
    expect(loaded?.toolBreakdown).toEqual({ 'mcp__vault__[REDACTED]': 6 });
    expect(saveAsWriter(store, calls(['tu4', 'tu5', 'tu6'])).kind).toBe('saved');
    expect(store.loadSession(SID)?.toolCallCount).toBe(6);
    expect(storedText()).not.toContain(KEY);
  });

  it('counts a call once when an older writer file names it with the key', () => {
    const dir = join(storagePath, 'sessions', WRITERS_DIR, SID);
    mkdirSync(dir, { recursive: true });
    const unkeyed = ['', '', ''];
    writeFileSync(
      join(dir, 'engine.1.a.b.json'),
      JSON.stringify({ version: 1, retracted: false, summary: calls(unkeyed) }),
    );
    expect(saveAsWriter(store, calls(unkeyed)).kind).toBe('saved');

    expect(store.loadSession(SID)?.toolCallCount).toBe(3);
  });
});
