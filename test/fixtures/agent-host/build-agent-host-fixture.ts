/**
 * Turns the rows read from a real VS Code agent-host session into a committable
 * fixture.
 *
 * Each database row is parsed with the fixture schema, which keeps only the fields the
 * schema names: a column or JSON key it does not name (chat text, paths, quota
 * and entitlement data) is dropped, not copied. The hook payloads are the exception.
 * They pass through the platform corpus sanitizer and are kept whole, so whatever the
 * recorded chat said and ran is in the fixture: record from a scratch workspace and
 * read the hook events before committing. Ids become fixed placeholders
 * and times become fixed values. The result then goes through the same leak
 * check the platform corpus uses, and the build throws if anything
 * machine-specific or any original id is still there.
 */
import { redactSecrets } from '../../../src/redaction-patterns.js';
import { findLeaks } from '../platforms/leak-checks.js';
import {
  fixtureTimestamp,
  sanitizeCaptures,
  type RawCapture,
} from '../platforms/sanitize-capture.js';

import {
  CliUsageEventSchema,
  SessionRowSchema,
  UsageBlobSchema,
  parseAgentHostFixture,
  type AgentHostFixture,
} from './agent-host-fixture-schema.js';

type Row = Record<string, unknown>;

/** What the capture script read from the copies of the real files. */
export interface RawAgentHostSession {
  readonly vscodeVersion: string;
  readonly copilotCliVersion: string;
  readonly capturedOn: string;
  readonly scenario: string;
  readonly description: string;
  readonly homeDir: string;
  readonly agentHostSessionId: string;
  readonly sessionsV2Ddl: string;
  readonly sessionsV2Row: Row;
  readonly turnsDdl: string;
  readonly turnUsageDdl: string;
  readonly turns: readonly { readonly id: string; readonly event_id: string }[];
  readonly turnUsage: readonly {
    readonly rowid: number;
    readonly turn_id: string;
    readonly usage: string;
  }[];
  /** `assistant_usage_events` rows, with `token_details_json` still text. */
  readonly cliEvents: readonly Row[];
  readonly hookCaptures: readonly RawCapture[];
}

const UUID_PATTERN = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g;

/** A stable placeholder for each distinct original id, numbered in first-seen order. */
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

const placeholderUuid = (group: number, n: number): string =>
  `00000000-0000-4000-8000-${String(group * 100 + n).padStart(12, '0')}`;

export function buildAgentHostFixture(raw: RawAgentHostSession): AgentHostFixture {
  const hook = sanitizeCaptures(raw.hookCaptures, {
    platform: 'copilot-cli',
    homeDir: raw.homeDir,
  });
  const turnIds = new IdMap((n) => `request_${placeholderUuid(1, n)}`);
  const eventIds = new IdMap((n) => placeholderUuid(2, n));
  const apiCallIds = new IdMap((n) => `msg_fixture-api-${String(n).padStart(4, '0')}`);
  const providerCallIds = new IdMap((n) => `fixture-provider-${String(n).padStart(4, '0')}`);
  const requestIds = new IdMap((n) => placeholderUuid(3, n));
  // The hook sanitizer numbers the one session id it sees 1; the agent-host id is the second session.
  const sdkSessionPlaceholder = placeholderUuid(0, 1);
  const agentHostPlaceholder = placeholderUuid(0, 2);

  const sdkSessionIds = new Set<string>();
  const turnUsage = raw.turnUsage.map(({ rowid, turn_id, usage }) => {
    const parsed = UsageBlobSchema.parse(JSON.parse(usage));
    const call = parsed._meta['vscode.modelCall'];
    sdkSessionIds.add(call.sdkSessionId);
    parsed._meta['vscode.modelCall'] = {
      ...call,
      sdkSessionId: sdkSessionPlaceholder,
      eventId: eventIds.get(call.eventId),
      apiCallId: apiCallIds.get(call.apiCallId),
      providerCallId: providerCallIds.get(call.providerCallId),
      serviceRequestId: requestIds.get(call.serviceRequestId),
    };
    return { rowid, turn_id: turnIds.get(turn_id), usage: parsed };
  });
  if (sdkSessionIds.size !== 1)
    throw new Error(`Expected one sdkSessionId, found ${sdkSessionIds.size}`);

  const cliEvents = raw.cliEvents.map((row, i) => {
    const event = CliUsageEventSchema.parse({
      ...row,
      id: i + 1,
      token_details: JSON.parse(String(row.token_details_json)),
    });
    return { ...event, event_id: eventIds.get(event.event_id) };
  });

  const session = SessionRowSchema.parse(raw.sessionsV2Row);
  if (!session.session_uri.includes(raw.agentHostSessionId)) {
    throw new Error('session_uri does not hold the session id');
  }
  const fixture = parseAgentHostFixture({
    meta: {
      platform: 'vscode-agent-host',
      vscodeVersion: raw.vscodeVersion,
      copilotCliVersion: raw.copilotCliVersion,
      capturedOn: raw.capturedOn,
      scenario: raw.scenario,
      description: raw.description,
      omitted: [
        'agent-host.db sessions_v2.payload and payload_hash: hold the chat itself',
        'turn_usage._meta.quotaSnapshots: account entitlement and quota reset data',
        'every other table in both agent-host files: chat, tool output, file contents, working directories',
        'assistant_usage_events columns other than tokens, cost and timing: endpoint, reasoning effort, created_at',
      ],
    },
    agentHost: {
      sessionsV2Ddl: raw.sessionsV2Ddl,
      session: {
        ...session,
        session_uri: session.session_uri.replace(raw.agentHostSessionId, agentHostPlaceholder),
        start_time: fixtureTimestamp(0),
        modified_time: fixtureTimestamp(1),
      },
    },
    sessionDb: {
      turnsDdl: raw.turnsDdl,
      turnUsageDdl: raw.turnUsageDdl,
      turns: raw.turns.map((t) => ({ id: turnIds.get(t.id), event_id: eventIds.get(t.event_id) })),
      turnUsage,
    },
    cliSessionStore: { assistantUsageEvents: cliEvents },
    hookEvents: hook.events,
  });

  const text = JSON.stringify(fixture);
  const problems = findLeaks(text, raw.homeDir);
  const originals = [
    raw.agentHostSessionId,
    ...sdkSessionIds,
    ...[turnIds, eventIds, apiCallIds, providerCallIds, requestIds].flatMap((m) => m.originals),
  ];
  for (const original of originals) if (text.includes(original)) problems.push(`id ${original}`);
  const strays = (text.match(UUID_PATTERN) ?? []).filter(
    (u) => !u.startsWith('00000000-0000-4000-8000-'),
  );
  if (strays.length > 0) problems.push(`${strays.length} unplaceholdered uuid(s)`);
  if (redactSecrets(text) !== text) problems.push('text redactSecrets() would change');
  // Compare the recorded ids: the hook sanitizer renames whatever session id it sees to the
  // first placeholder, so a mismatch is invisible once sanitized.
  const hookSessionIds = new Set(
    raw.hookCaptures.map((c) => (JSON.parse(c.stdin) as { sessionId?: unknown }).sessionId),
  );
  if (hookSessionIds.size !== 1 || !hookSessionIds.has([...sdkSessionIds][0])) {
    problems.push('hook session id is not the usage session id');
  }
  if (problems.length > 0) throw new Error(`Fixture still contains ${problems.join(', ')}`);
  return fixture;
}
