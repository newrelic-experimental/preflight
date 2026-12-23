import { buildSessionStateFixture, type RawSessionState } from './build-session-state-fixture.js';

const SESSION = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';

function usageLine(overrides: Record<string, unknown> = {}, sourceSession = SESSION): string {
  return JSON.stringify({
    type: 'session.usage_record',
    id: '11111111-2222-4333-8444-555555555555',
    timestamp: '2026-12-23T10:00:00.000Z',
    parentId: null,
    data: {
      usage: {
        model: 'claude-test',
        inputTokens: 10,
        outputTokens: 2,
        cacheReadTokens: 4,
        cacheWriteTokens: 3,
        reasoningTokens: 0,
        cost: 1,
        duration: 5,
        accounting: { sourceSessionId: sourceSession, sequence: 1, usageId: 'msg_realCallId' },
        copilotUsage: { totalNanoAiu: 7, tokenDetails: [{ tokenCount: 1 }] },
        providerCallId: 'provider-secret',
        apiEndpoint: '/v1/messages',
        ...overrides,
      },
    },
  });
}

const chatLine = JSON.stringify({
  type: 'user.message',
  id: '66666666-7777-4888-8999-000000000000',
  timestamp: '2026-12-23T10:00:01.000Z',
  parentId: '11111111-2222-4333-8444-555555555555',
  data: { content: 'secret chat text' },
});

function makeRaw(lines: string[]): RawSessionState {
  return {
    surface: 'terminal',
    copilotCliVersion: '1.0.0',
    capturedOn: '2026-01-01',
    scenario: 'synthetic',
    description: 'synthetic capture',
    homeDir: '/Users/tester',
    sessionId: SESSION,
    lines,
  };
}

describe('buildSessionStateFixture', () => {
  it('drops every usage key the schema does not name and empties every other event', () => {
    const text = JSON.stringify(buildSessionStateFixture(makeRaw([chatLine, usageLine()])).lines);
    for (const dropped of ['secret chat text', 'provider-secret', '/v1/messages', 'tokenDetails']) {
      expect(text).not.toContain(dropped);
    }
    expect(text).toContain('claude-test');
  });

  it('replaces recorded ids and times with placeholders and keeps the numbers', () => {
    const fixture = buildSessionStateFixture(makeRaw([chatLine, usageLine()]));
    const text = JSON.stringify(fixture);
    for (const original of [SESSION, 'msg_realCallId', '11111111-2222', '2026-12-23']) {
      expect(text).not.toContain(original);
    }
    const record = JSON.parse(fixture.lines[1]!) as { data: { usage: Record<string, unknown> } };
    expect(record.data.usage).toMatchObject({
      inputTokens: 10,
      cacheReadTokens: 4,
      cacheWriteTokens: 3,
    });
  });

  it('skips a line the CLI was still writing', () => {
    const fixture = buildSessionStateFixture(makeRaw([usageLine(), '{"type":"session.usage_rec']));
    expect(fixture.lines).toHaveLength(1);
  });

  it('throws when a usage record names another session', () => {
    const other = usageLine({}, '99999999-bbbb-4ccc-8ddd-eeeeeeeeeeee');
    expect(() => buildSessionStateFixture(makeRaw([other]))).toThrow(/another session/);
  });

  it('throws when the session holds no usage record', () => {
    expect(() => buildSessionStateFixture(makeRaw([chatLine]))).toThrow(/no session.usage_record/);
  });

  it('throws when a kept string holds a machine-specific path', () => {
    const leaky = usageLine({ model: '/Users/other/models/x' });
    expect(() => buildSessionStateFixture(makeRaw([leaky]))).toThrow(/still contains/);
  });
});
