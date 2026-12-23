/**
 * One recorded Copilot CLI session as it appears on disk: the lines of
 * `~/.copilot/session-state/<sessionId>/events.jsonl`. Only the
 * `session.usage_record` events keep their usage fields; every other event
 * keeps its type, ids and time with an empty `data`, so the file still has the
 * shape and order a reader tails without holding any of the chat.
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { z } from 'zod';

import { FIXTURE_NAME_PATTERN } from '../platforms/platform-fixture-schema.js';

const UsageSchema = z.object({
  model: z.string(),
  inputTokens: z.number(),
  outputTokens: z.number(),
  cacheReadTokens: z.number(),
  cacheWriteTokens: z.number(),
  reasoningTokens: z.number(),
  cost: z.number(),
  duration: z.number(),
  /** Present on some records and absent on others; `accounting.usageId` is always there. */
  apiCallId: z.string().optional(),
  accounting: z.object({
    sourceSessionId: z.string(),
    sequence: z.number(),
    usageId: z.string(),
  }),
  copilotUsage: z.object({ totalNanoAiu: z.number() }),
});

/** The allowlist: parsing a recorded event with this drops every key it does not name. */
export const UsageRecordSchema = z.object({
  type: z.literal('session.usage_record'),
  id: z.string(),
  timestamp: z.string(),
  parentId: z.string().nullable(),
  data: z.object({
    apiCallIdFromUsageId: z.boolean().optional(),
    usage: UsageSchema,
  }),
});

export type UsageRecord = z.infer<typeof UsageRecordSchema>;

const SessionStateFixtureSchema = z.object({
  meta: z.object({
    platform: z.literal('copilot-cli-session-state'),
    surface: z.enum(['vscode-agent-host', 'terminal']),
    copilotCliVersion: z.string().min(1),
    capturedOn: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
    scenario: z.string().regex(FIXTURE_NAME_PATTERN),
    description: z.string().min(1),
    /** What the recording held and the fixture leaves out. */
    omitted: z.array(z.string()),
  }),
  sessionId: z.string(),
  /** The exact text of each `events.jsonl` line, without the newline. */
  lines: z.array(z.string()).min(1),
});

export type SessionStateFixture = z.infer<typeof SessionStateFixtureSchema>;

export function parseSessionStateFixture(raw: unknown): SessionStateFixture {
  return SessionStateFixtureSchema.parse(raw);
}

// `__dirname` exists under jest and not under tsx, so it is read here and not at module scope: the
// capture script imports this file.
export function sessionStateFixturePath(scenario: string): string {
  if (!FIXTURE_NAME_PATTERN.test(scenario)) throw new Error(`Invalid fixture name: ${scenario}`);
  return join(__dirname, `${scenario}.json`);
}

export function loadSessionStateFixture(scenario: string): SessionStateFixture {
  return parseSessionStateFixture(
    JSON.parse(readFileSync(sessionStateFixturePath(scenario), 'utf8')),
  );
}

/** The fixture's lines parsed as events, in file order. */
export function eventsOf(fixture: SessionStateFixture): Record<string, unknown>[] {
  return fixture.lines.map((line) => JSON.parse(line) as Record<string, unknown>);
}

export function usageRecordsOf(fixture: SessionStateFixture): UsageRecord[] {
  return eventsOf(fixture)
    .filter((e) => e.type === 'session.usage_record')
    .map((e) => UsageRecordSchema.parse(e));
}

/**
 * Writes the fixture where the Copilot CLI keeps it, `<copilotHome>/session-state/<sessionId>/events.jsonl`,
 * and returns the file path.
 * `lineCount` writes only the first lines, and `tornTail` is appended without a newline to stand in for a line the
 * CLI is still writing.
 */
export function writeSessionState(
  fixture: SessionStateFixture,
  copilotHome: string,
  options: { readonly lineCount?: number; readonly tornTail?: string } = {},
): string {
  const dir = join(copilotHome, 'session-state', fixture.sessionId);
  mkdirSync(dir, { recursive: true });
  const path = join(dir, 'events.jsonl');
  const lines = fixture.lines.slice(0, options.lineCount ?? fixture.lines.length);
  writeFileSync(path, lines.map((l) => `${l}\n`).join('') + (options.tornTail ?? ''));
  return path;
}
