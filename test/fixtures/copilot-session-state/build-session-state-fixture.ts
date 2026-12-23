/**
 * Turns the lines of a real `events.jsonl` into a committable fixture.
 *
 * A `session.usage_record` is parsed with the fixture schema, which keeps only
 * the fields it names. Every other event keeps its type, ids and time and
 * loses its `data`, because those events hold the chat. Ids become fixed
 * placeholders and times become fixed values, then the same leak check the
 * platform corpus uses runs over the result and the build throws if anything
 * machine-specific or any original id is still there.
 */
import { redactSecrets } from '../../../src/redaction-patterns.js';
import { findLeaks } from '../platforms/leak-checks.js';
import { fixtureTimestampIso } from '../platforms/sanitize-capture.js';

import {
  parseSessionStateFixture,
  UsageRecordSchema,
  type SessionStateFixture,
} from './session-state-fixture.js';

export interface RawSessionState {
  readonly surface: SessionStateFixture['meta']['surface'];
  readonly copilotCliVersion: string;
  readonly capturedOn: string;
  readonly scenario: string;
  readonly description: string;
  readonly homeDir: string;
  readonly sessionId: string;
  readonly lines: readonly string[];
  /** Prefix of the call-id placeholders. Give each recording its own, so two never share an id. */
  readonly callIdPrefix?: string;
  /** Recorded call ids to number first, so another fixture that names the same calls agrees. */
  readonly callIdSeed?: readonly string[];
}

const UUID_PATTERN = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;
export const SESSION_PLACEHOLDER = '00000000-0000-4000-8000-000000000001';

class IdMap {
  private readonly ids = new Map<string, string>();
  constructor(private readonly make: (n: number) => string) {}
  get(original: string): string {
    let placeholder = this.ids.get(original);
    if (placeholder === undefined) {
      placeholder = this.make(this.ids.size + 1);
      this.ids.set(original, placeholder);
    }
    return placeholder;
  }
  get originals(): string[] {
    return [...this.ids.keys()];
  }
}

export function buildSessionStateFixture(raw: RawSessionState): SessionStateFixture {
  const eventIds = new IdMap((n) => `00000000-0000-4000-8000-${String(100 + n).padStart(12, '0')}`);
  const prefix = raw.callIdPrefix ?? 'msg_fixture-api-';
  const callIds = new IdMap((n) => `${prefix}${String(n).padStart(4, '0')}`);
  for (const id of raw.callIdSeed ?? []) callIds.get(id);

  const lines: string[] = [];
  let usageRecords = 0;
  for (const line of raw.lines) {
    let event: Record<string, unknown>;
    try {
      event = JSON.parse(line) as Record<string, unknown>;
    } catch {
      continue; // a line the CLI was still writing
    }
    const envelope = {
      type: String(event.type),
      id: eventIds.get(String(event.id)),
      timestamp: fixtureTimestampIso(lines.length),
      parentId: typeof event.parentId === 'string' ? eventIds.get(event.parentId) : null,
    };
    if (envelope.type !== 'session.usage_record') {
      lines.push(JSON.stringify({ ...envelope, data: {} }));
      continue;
    }
    const record = UsageRecordSchema.parse({ ...envelope, data: event.data });
    const { usage } = record.data;
    if (usage.accounting.sourceSessionId !== raw.sessionId) {
      throw new Error('A usage record names another session than the one recorded');
    }
    usage.accounting.sourceSessionId = SESSION_PLACEHOLDER;
    usage.accounting.usageId = callIds.get(usage.accounting.usageId);
    if (usage.apiCallId !== undefined) usage.apiCallId = callIds.get(usage.apiCallId);
    lines.push(JSON.stringify(record));
    usageRecords += 1;
  }
  if (usageRecords === 0) throw new Error('The session holds no session.usage_record event');

  const fixture = parseSessionStateFixture({
    meta: {
      platform: 'copilot-cli-session-state',
      surface: raw.surface,
      copilotCliVersion: raw.copilotCliVersion,
      capturedOn: raw.capturedOn,
      scenario: raw.scenario,
      description: raw.description,
      omitted: [
        'the data of every event other than session.usage_record: it holds the chat, tool arguments and output',
        'usage fields other than tokens, cost, duration, model, nano AIU and the call ids: endpoints, timings, request sizes, cache settings, provider call ids',
      ],
    },
    sessionId: SESSION_PLACEHOLDER,
    lines,
  });

  const text = JSON.stringify(fixture);
  const problems = findLeaks(text, raw.homeDir);
  for (const original of [raw.sessionId, ...eventIds.originals, ...callIds.originals]) {
    if (text.includes(original)) problems.push(`id ${original}`);
  }
  const strays = (text.match(UUID_PATTERN) ?? []).filter(
    (u) => !u.startsWith('00000000-0000-4000-8000-'),
  );
  if (strays.length > 0) problems.push(`${strays.length} unplaceholdered uuid(s)`);
  if (redactSecrets(text) !== text) problems.push('text redactSecrets() would change');
  if (problems.length > 0) throw new Error(`Fixture still contains ${problems.join(', ')}`);
  return fixture;
}
