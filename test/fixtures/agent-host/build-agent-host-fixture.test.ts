import { loadAgentHostFixture } from './agent-host-fixture.js';
import { buildAgentHostFixture, type RawAgentHostSession } from './build-agent-host-fixture.js';

const REAL = {
  agentHost: '11111111-aaaa-4aaa-8aaa-111111111111',
  sdk: '22222222-bbbb-4bbb-8bbb-222222222222',
  turn: 'request_33333333-cccc-4ccc-8ccc-333333333333',
  event: '44444444-dddd-4ddd-8ddd-444444444444',
  turnEvent: '55555555-eeee-4eee-8eee-555555555555',
  api: 'msg_realApiCallId',
  provider: 'REAL:PROVIDER:CALL',
  request: '66666666-ffff-4fff-8fff-666666666666',
};

// Built from the committed recording with its placeholder ids swapped for real-looking ones, so
// the test runs the builder on input shaped like a capture without opening a database.
const recorded = loadAgentHostFixture('agent-tool-calls-two-turns');
const usage = structuredClone(recorded.sessionDb.turnUsage[1]!.usage);
const call = usage._meta['vscode.modelCall'];
call.sdkSessionId = REAL.sdk;
call.eventId = REAL.event;
call.apiCallId = REAL.api;
call.providerCallId = REAL.provider;
call.serviceRequestId = REAL.request;

function hookCapture(sessionId: string, extra: Record<string, unknown> = {}) {
  const payload = { sessionId, timestamp: 1, cwd: '/tmp/scratch', source: 'new', ...extra };
  return { argv: ['sessionStart'], envNames: ['COPILOT_HOME'], stdin: JSON.stringify(payload) };
}

function makeRaw(overrides: Partial<RawAgentHostSession> = {}): RawAgentHostSession {
  return {
    vscodeVersion: '1.0.0',
    copilotCliVersion: '1.0.0',
    capturedOn: '2026-01-01',
    scenario: 'synthetic',
    description: 'synthetic capture',
    homeDir: '/Users/tester',
    agentHostSessionId: REAL.agentHost,
    sessionsV2Ddl: 'CREATE TABLE sessions_v2 (session_uri TEXT)',
    sessionsV2Row: {
      session_uri: `copilotcli:/${REAL.agentHost}`,
      provider: 'copilotcli',
      start_time: 111,
      payload_version: 2,
      modified_time: 222,
      payload: 'the whole chat',
      payload_hash: 'abc',
    },
    turnsDdl: 'CREATE TABLE turns (id TEXT)',
    turnUsageDdl: 'CREATE TABLE turn_usage (turn_id TEXT)',
    turns: [{ id: REAL.turn, event_id: REAL.turnEvent }],
    turnUsage: [
      {
        rowid: 9,
        turn_id: REAL.turn,
        usage: JSON.stringify({
          ...usage,
          prompt: 'secret chat text',
          _meta: {
            ...usage._meta,
            quotaSnapshots: { chat: { entitlementRequests: 300 } },
            'vscode.modelCall': { ...call, workspacePath: '/Users/tester/project' },
          },
        }),
      },
    ],
    cliEvents: [
      {
        ...recorded.cliSessionStore.assistantUsageEvents[3]!,
        event_id: REAL.event,
        token_details_json: JSON.stringify(
          recorded.cliSessionStore.assistantUsageEvents[3]!.token_details,
        ),
        endpoint: '/v1/messages',
        created_at: '2026-12-23T16:58:37.996Z',
      },
    ],
    hookCaptures: [hookCapture(REAL.sdk)],
    ...overrides,
  };
}

describe('buildAgentHostFixture', () => {
  it('drops every column and key the schema does not name', () => {
    const { meta: _meta, ...data } = buildAgentHostFixture(makeRaw());
    const text = JSON.stringify(data);
    for (const dropped of [
      'secret chat text',
      'quotaSnapshots',
      'entitlement',
      'workspacePath',
      'whole chat',
      '/v1/messages',
      'created_at',
      'payload_hash',
    ]) {
      expect(text).not.toContain(dropped);
    }
  });

  it('replaces every recorded id with a placeholder and keeps the numbers', () => {
    const fixture = buildAgentHostFixture(makeRaw());
    const text = JSON.stringify(fixture);
    for (const original of Object.values(REAL)) expect(text).not.toContain(original);
    expect(fixture.sessionDb.turnUsage[0]!.rowid).toBe(9);
    expect(fixture.sessionDb.turnUsage[0]!.usage.inputTokens).toBe(usage.inputTokens);
    expect(fixture.cliSessionStore.assistantUsageEvents[0]!.event_id).toBe(
      fixture.sessionDb.turnUsage[0]!.usage._meta['vscode.modelCall'].eventId,
    );
  });

  // The hook sanitizer numbers a UUID it does not recognize on its own, apart
  // from the builder's placeholders, so the builder refuses it instead of
  // writing two names for one id.
  it('throws when a recorded id appears in hook text the builder keeps', () => {
    const raw = makeRaw({
      hookCaptures: [hookCapture(REAL.sdk, { initialPrompt: `see ${REAL.agentHost}` })],
    });
    expect(() => buildAgentHostFixture(raw)).toThrow(/unplaceholdered uuid/);
  });

  it('throws when the usage rows name more than one session', () => {
    const other = {
      ...usage,
      _meta: { ...usage._meta, 'vscode.modelCall': { ...call, sdkSessionId: REAL.agentHost } },
    };
    const raw = makeRaw();
    const raw2 = makeRaw({
      turnUsage: [
        ...raw.turnUsage,
        { rowid: 10, turn_id: REAL.turnEvent, usage: JSON.stringify(other) },
      ],
    });
    expect(() => buildAgentHostFixture(raw2)).toThrow(/Expected one sdkSessionId/);
  });

  it('throws when the hooks ran in a different session than the usage rows', () => {
    const raw = makeRaw({ hookCaptures: [hookCapture('77777777-aaaa-4aaa-8aaa-777777777777')] });
    expect(() => buildAgentHostFixture(raw)).toThrow(/hook session id is not the usage session id/);
  });

  it('throws when the hooks span more than one session', () => {
    const raw = makeRaw({
      hookCaptures: [hookCapture(REAL.sdk), hookCapture('88888888-aaaa-4aaa-8aaa-888888888888')],
    });
    expect(() => buildAgentHostFixture(raw)).toThrow(/hook session id is not the usage session id/);
  });

  it('throws when a kept string holds a machine-specific path', () => {
    const raw = makeRaw({
      hookCaptures: [hookCapture(REAL.sdk, { initialPrompt: 'open /Users/other/notes.txt' })],
    });
    expect(() => buildAgentHostFixture(raw)).toThrow(/still contains/);
  });
});
