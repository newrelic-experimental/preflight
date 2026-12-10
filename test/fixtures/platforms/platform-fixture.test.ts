import { homedir } from 'node:os';

import { redactSecrets } from '../../../src/redaction-patterns.js';

import { findLeaks } from './leak-checks.js';
import {
  eventsFor,
  hookStdin,
  listPlatformFixtures,
  loadPlatformFixture,
  parsePlatformFixture,
} from './platform-fixture.js';
import {
  CALL_PLACEHOLDER_PATTERN,
  FIXTURE_EPOCH_MS,
  FIXTURE_TIMESTAMP_STEP_MS,
  SESSION_PLACEHOLDER_PATTERN,
} from './sanitize-capture.js';

describe('loadPlatformFixture', () => {
  it('loads a recorded scenario', () => {
    const fixture = loadPlatformFixture('kiro-cli', 'read-shell-failed-read');
    expect(fixture.meta.platform).toBe('kiro-cli');
    expect(eventsFor(fixture, 'PreToolUse')).toHaveLength(3);
  });

  it('round-trips an event to the stdin text a hook runner sends', () => {
    const fixture = loadPlatformFixture('kiro-cli', 'read-shell-failed-read');
    const event = eventsFor(fixture, 'PreToolUse')[0]!;
    expect(JSON.parse(hookStdin(event))).toEqual(event.payload);
  });

  it('rejects names that could escape the corpus directory', () => {
    expect(() => loadPlatformFixture('../src', 'x')).toThrow(/Invalid fixture name/);
    expect(() => loadPlatformFixture('kiro-cli', '../../package')).toThrow(/Invalid fixture name/);
  });

  it('throws for a scenario that does not exist', () => {
    expect(() => loadPlatformFixture('kiro-cli', 'no-such-scenario')).toThrow();
  });

  it('rejects a file missing required metadata', () => {
    expect(() => parsePlatformFixture({ meta: {}, hookEnvNames: [], events: [] })).toThrow();
  });
});

// Invariants every recorded fixture must hold, so a bad capture fails here
// instead of in whichever test happens to load it.
describe.each(listPlatformFixtures())('corpus fixture %s/%s', (platform, scenario) => {
  const fixture = loadPlatformFixture(platform, scenario);
  const text = JSON.stringify(fixture);

  it('is filed under the platform and scenario its metadata names', () => {
    expect(fixture.meta.platform).toBe(platform);
    expect(fixture.meta.scenario).toBe(scenario);
  });

  it('has no machine-specific paths or addresses', () => {
    expect(findLeaks(text, homedir())).toEqual([]);
  });

  it('has nothing redactSecrets() would still change', () => {
    for (const event of fixture.events) {
      expect(redactSecrets(JSON.stringify(event.payload))).toBe(JSON.stringify(event.payload));
    }
  });

  it('keeps one session id across every event', () => {
    const ids = new Set(
      fixture.events.map((e) => (e.payload.session_id ?? e.payload.sessionId) as string),
    );
    expect(ids.size).toBe(1);
  });

  // The capture script writes these placeholders. A fixture edited by hand, or
  // written without the script, would otherwise commit a real id or time.
  it('holds only the placeholder ids and timestamps the capture script writes', () => {
    fixture.events.forEach((event, index) => {
      const { payload } = event;
      expect(String(payload.session_id ?? payload.sessionId)).toMatch(SESSION_PLACEHOLDER_PATTERN);
      for (const key of ['tool_use_id', 'toolCallId']) {
        if (key in payload) expect(String(payload[key])).toMatch(CALL_PLACEHOLDER_PATTERN);
      }
      if ('timestamp' in payload) {
        expect(payload.timestamp).toBe(FIXTURE_EPOCH_MS + index * FIXTURE_TIMESTAMP_STEP_MS);
      }
    });
  });

  it('records only env names a platform detector could key on', () => {
    for (const name of fixture.hookEnvNames) {
      expect(name).toMatch(/^(KIRO|COPILOT|MCP_CLIENT|NEW_RELIC_AI)/);
    }
  });
});
