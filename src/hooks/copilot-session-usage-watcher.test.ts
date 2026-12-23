import { jest, describe, it, expect, beforeEach, afterEach } from '@jest/globals';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  loadSessionStateFixture,
  usageRecordsOf,
  writeSessionState,
} from '../../test/fixtures/copilot-session-state/session-state-fixture.js';
import { makeUsage } from '../__test-utils__/token-usage.js';
import { calculateModelCost } from '../metrics/pricing-overlay.js';
import type { LocalStore } from '../storage/local-store.js';
import { CopilotSessionUsageWatcher } from './copilot-session-usage-watcher.js';

// Recordings: a VS Code Agent-mode chat (four calls, id in two places) and a terminal run
// (one call, id in one place). See test/fixtures/copilot-session-state/README.md.
const vscode = loadSessionStateFixture('vscode-agent-tool-calls-two-turns');
const terminal = loadSessionStateFixture('terminal-single-call');

let copilotHome: string;
let storagePath: string;
let logged: jest.SpiedFunction<typeof console.error>;

beforeEach(() => {
  const root = mkdtempSync(join(tmpdir(), 'session-usage-watcher-'));
  copilotHome = join(root, 'copilot');
  storagePath = join(root, 'preflight');
  jest.spyOn(process.stderr, 'write').mockImplementation(() => true);
  logged = jest.spyOn(console, 'error').mockImplementation(() => undefined);
});

afterEach(() => {
  jest.restoreAllMocks();
  rmSync(join(copilotHome, '..'), { recursive: true, force: true });
});

function makeWatcher(options: { parentSessionId?: string } = {}): CopilotSessionUsageWatcher {
  return new CopilotSessionUsageWatcher({ storagePath, copilotHome, ...options });
}

function writeLines(lines: readonly string[]): void {
  const dir = join(copilotHome, 'session-state', vscode.sessionId);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'events.jsonl'), lines.map((l) => `${l}\n`).join(''));
}

function bufferLines(sessionId: string): Array<Record<string, unknown>> {
  const path = join(storagePath, `buffer-${sessionId}.jsonl`);
  if (!existsSync(path)) return [];
  return readFileSync(path, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((l) => JSON.parse(l) as Record<string, unknown>);
}

const indexOfLastUsageLine = (lines: readonly string[]): number =>
  lines.map((l) => l.includes('"session.usage_record"')).lastIndexOf(true);

describe('CopilotSessionUsageWatcher', () => {
  describe('what it emits for a recorded session', () => {
    it('emits one line per recorded call, matching its token counts and model', () => {
      writeSessionState(vscode, copilotHome);
      const watcher = makeWatcher();
      watcher.poll();

      const lines = bufferLines(vscode.sessionId);
      const records = usageRecordsOf(vscode);
      expect(lines).toHaveLength(records.length);
      records.forEach(({ data, timestamp }, i) => {
        const { usage } = data;
        expect(lines[i]).toEqual({
          mode: 'token',
          tool: 'copilot-session-usage',
          timestamp: Date.parse(timestamp),
          sessionId: vscode.sessionId,
          messageId: usage.accounting.usageId,
          model: usage.model,
          // Input excludes cache reads and writes, which the recorded input includes.
          inputTokens: usage.inputTokens - usage.cacheReadTokens - usage.cacheWriteTokens,
          outputTokens: usage.outputTokens,
          cacheReadTokens: usage.cacheReadTokens,
          cacheCreationTokens: usage.cacheWriteTokens,
        });
      });
      expect(watcher.getHealth()).toMatchObject({
        recordsEmitted: 4,
        parseErrors: 0,
        sessionStateMissing: false,
      });
    });

    it('names a call by accounting.usageId when the record has no apiCallId', () => {
      writeSessionState(terminal, copilotHome);
      makeWatcher().poll();

      const [record] = usageRecordsOf(terminal);
      expect(record!.data.usage.apiCallId).toBeUndefined();
      expect(bufferLines(terminal.sessionId)).toMatchObject([
        {
          messageId: record!.data.usage.accounting.usageId,
          inputTokens: 4,
          cacheCreationTokens: 9382,
        },
      ]);
    });
  });

  describe('not emitting a call twice', () => {
    it('emits nothing on a second poll or after a restart that reopens the session', () => {
      writeSessionState(vscode, copilotHome);
      const watcher = makeWatcher();
      watcher.poll();
      watcher.poll();
      makeWatcher().poll();
      expect(bufferLines(vscode.sessionId)).toHaveLength(4);
    });

    it('emits nothing after a restart that lost its cursor', () => {
      writeSessionState(vscode, copilotHome);
      makeWatcher().poll();
      unlinkSync(join(storagePath, `.copilot-session-usage-pos-${vscode.sessionId}`));
      makeWatcher().poll();
      expect(bufferLines(vscode.sessionId)).toHaveLength(4);
    });

    it('reads a file that was replaced by a shorter one from its start', () => {
      writeSessionState(vscode, copilotHome);
      makeWatcher().poll();
      writeSessionState({ ...terminal, sessionId: vscode.sessionId }, copilotHome);
      makeWatcher().poll();
      expect(bufferLines(vscode.sessionId).map((l) => l.messageId)).toEqual([
        ...usageRecordsOf(vscode).map((r) => r.data.usage.accounting.usageId),
        ...usageRecordsOf(terminal).map((r) => r.data.usage.accounting.usageId),
      ]);
    });
  });

  describe('a file that is still being written', () => {
    it('emits the calls recorded so far, then the rest as the file grows', () => {
      const firstUsage = vscode.lines.findIndex((l) => l.includes('"session.usage_record"'));
      writeSessionState(vscode, copilotHome, { lineCount: firstUsage });
      const watcher = makeWatcher();
      watcher.poll();
      expect(bufferLines(vscode.sessionId)).toHaveLength(0);

      writeSessionState(vscode, copilotHome);
      watcher.poll();
      expect(bufferLines(vscode.sessionId)).toHaveLength(4);
    });

    it('skips a half-written final record and picks it up whole on the next poll', () => {
      const last = indexOfLastUsageLine(vscode.lines);
      const torn = vscode.lines[last]!.slice(0, Math.floor(vscode.lines[last]!.length / 2));
      writeSessionState(vscode, copilotHome, { lineCount: last, tornTail: torn });
      const watcher = makeWatcher();
      watcher.poll();
      expect(bufferLines(vscode.sessionId)).toHaveLength(3);
      expect(watcher.getHealth().parseErrors).toBe(0);

      // A poll that finds only the unfinished line must leave the cursor at its start.
      watcher.poll();
      expect(bufferLines(vscode.sessionId)).toHaveLength(3);

      writeSessionState(vscode, copilotHome);
      watcher.poll();
      const ids = bufferLines(vscode.sessionId).map((l) => l.messageId);
      expect(ids).toHaveLength(4);
      expect(new Set(ids).size).toBe(4);
    });

    it('skips a line longer than one read window and keeps reading after it', () => {
      const firstUsage = vscode.lines.findIndex((l) => l.includes('"session.usage_record"'));
      const huge = JSON.stringify({
        type: 'tool.execution_complete',
        data: { output: 'x'.repeat(2.5 * 1024 * 1024) },
      });
      const lines = [
        ...vscode.lines.slice(0, firstUsage + 1),
        huge,
        ...vscode.lines.slice(firstUsage + 1),
      ];
      writeLines(lines);

      const watcher = makeWatcher();
      for (let i = 0; i < 6; i++) watcher.poll();
      expect(bufferLines(vscode.sessionId)).toHaveLength(4);
      expect(watcher.getHealth().parseErrors).toBe(0);
    });
  });

  describe('when the file is not what it was', () => {
    it('emits nothing and does not throw when the CLI has no session-state directory', () => {
      const watcher = makeWatcher();
      expect(() => watcher.poll()).not.toThrow();
      expect(watcher.getHealth()).toMatchObject({ sessionStateMissing: true, recordsEmitted: 0 });
    });

    it('skips a recorded call with its model removed and still emits the others', () => {
      const last = indexOfLastUsageLine(vscode.lines);
      const event = JSON.parse(vscode.lines[last]!) as { data: { usage: Record<string, unknown> } };
      delete event.data.usage.model;
      const lines = vscode.lines.map((line, i) => (i === last ? JSON.stringify(event) : line));
      writeLines(lines);

      const watcher = makeWatcher();
      expect(() => watcher.poll()).not.toThrow();
      expect(bufferLines(vscode.sessionId)).toHaveLength(3);
      expect(watcher.getHealth().parseErrors).toBe(1);
    });

    it('skips a recorded call with no call id', () => {
      const last = indexOfLastUsageLine(vscode.lines);
      const event = JSON.parse(vscode.lines[last]!) as { data: { usage: Record<string, unknown> } };
      delete event.data.usage.apiCallId;
      event.data.usage.accounting = { sequence: 1 };
      writeLines(vscode.lines.map((line, i) => (i === last ? JSON.stringify(event) : line)));

      const watcher = makeWatcher();
      watcher.poll();
      expect(bufferLines(vscode.sessionId)).toHaveLength(3);
      expect(watcher.getHealth().parseErrors).toBe(1);
    });

    it('counts a usage line that does not parse and keeps going', () => {
      const dir = join(copilotHome, 'session-state', vscode.sessionId);
      mkdirSync(dir, { recursive: true });
      const broken = '{"type":"session.usage_record","data":{"usage":';
      writeFileSync(
        join(dir, 'events.jsonl'),
        [broken, ...vscode.lines].map((l) => `${l}\n`).join(''),
      );

      const watcher = makeWatcher();
      watcher.poll();
      expect(bufferLines(vscode.sessionId)).toHaveLength(4);
      expect(watcher.getHealth().parseErrors).toBe(1);
    });
  });

  describe('which sessions it reads', () => {
    it('reads only the scoped session in --stdio mode', () => {
      writeSessionState(vscode, copilotHome);
      writeSessionState(
        { ...terminal, sessionId: '00000000-0000-4000-8000-000000000002' },
        copilotHome,
      );
      makeWatcher({ parentSessionId: vscode.sessionId }).poll();
      expect(bufferLines(vscode.sessionId)).toHaveLength(4);
      expect(bufferLines('00000000-0000-4000-8000-000000000002')).toHaveLength(0);
    });

    it('leaves a session a live --stdio watcher owns to that watcher', () => {
      writeSessionState(vscode, copilotHome);
      const localStore = {
        getActiveSessionIdsFromHeartbeats: () => new Set([vscode.sessionId]),
      } as unknown as LocalStore;
      new CopilotSessionUsageWatcher({ storagePath, copilotHome, localStore }).poll();
      expect(bufferLines(vscode.sessionId)).toHaveLength(0);
    });

    it('keeps reading an old log that still has unread bytes', () => {
      const firstUsage = vscode.lines.findIndex((l) => l.includes('"session.usage_record"'));
      writeSessionState(vscode, copilotHome, { lineCount: firstUsage + 1 });
      makeWatcher().poll();
      expect(bufferLines(vscode.sessionId)).toHaveLength(1);

      const path = writeSessionState(vscode, copilotHome);
      const old = new Date(Date.now() - 48 * 3_600_000);
      utimesSync(path, old, old);
      makeWatcher().poll();
      expect(bufferLines(vscode.sessionId)).toHaveLength(4);
    });

    it('ignores a session log that has not been written in the discovery window', () => {
      const path = writeSessionState(vscode, copilotHome);
      const old = new Date(Date.now() - 48 * 3_600_000);
      utimesSync(path, old, old);
      makeWatcher().poll();
      expect(bufferLines(vscode.sessionId)).toHaveLength(0);
    });
  });
  describe('a log it cannot open', () => {
    it('warns once with the cause, however many polls fail', () => {
      const path = writeSessionState(vscode, copilotHome);
      chmodSync(path, 0o000);
      try {
        const watcher = makeWatcher();
        for (let i = 0; i < 3; i += 1) watcher.poll();
      } finally {
        chmodSync(path, 0o600);
      }
      const warnings = logged.mock.calls
        .map((c) => String(c[0]))
        .filter((l) => l.includes('CopilotSessionUsageWatcher error'));
      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toContain('EACCES');
    });
  });
  describe('the cost of what it emits', () => {
    // 1 AIU is $0.01 at list price, so a call's own nano AIU is the cost Preflight should compute.
    it.each([
      ['the VS Code chat', vscode],
      ['the terminal run', terminal],
    ])('prices every call of %s at its recorded nano AIU', (_name, fixture) => {
      writeSessionState(fixture, copilotHome);
      makeWatcher().poll();
      const lines = bufferLines(fixture.sessionId);
      const records = usageRecordsOf(fixture);
      expect(lines).toHaveLength(records.length);
      for (const line of lines) {
        const record = records.find((r) => r.data.usage.accounting.usageId === line.messageId);
        const cost = calculateModelCost(
          String(line.model),
          makeUsage({
            inputTokens: Number(line.inputTokens),
            outputTokens: Number(line.outputTokens),
            cacheReadTokens: Number(line.cacheReadTokens),
            cacheCreationTokens: Number(line.cacheCreationTokens),
          }),
        );
        expect(cost.totalUsd).toBeGreaterThan(0);
        expect(cost.totalUsd).toBeCloseTo(record!.data.usage.copilotUsage.totalNanoAiu / 1e11, 6);
      }
    });
  });
});
