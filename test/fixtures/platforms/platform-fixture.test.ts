import { homedir } from 'node:os';

import { redactSecrets } from '../../../src/redaction-patterns.js';

import { findLeaks } from './leak-checks.js';
import {
  eventsFor,
  hookStdin,
  idCarriers,
  listPlatformFixtures,
  loadPlatformFixture,
  parsePlatformFixture,
  pluginEventPart,
  pluginInput,
} from './platform-fixture.js';
import {
  CALL_ID_KEYS,
  CALL_PLACEHOLDER_PATTERN,
  fixtureTimestamp,
  fixtureTimestampIso,
  hookEnvNamePattern,
  PROMPT_PLACEHOLDER_PATTERN,
  SESSION_ID_KEYS,
  SESSION_PLACEHOLDER_PATTERN,
  UUID_PATTERN,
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

  // A subagent can run in a session of its own, so a capture holds one session
  // id or several. The ids are numbered from 1 in the order they first appear.
  it('numbers its session ids consecutively from the first event', () => {
    const ids = [
      ...new Set(
        fixture.events
          .map(
            (e) =>
              e.payload.session_id ??
              e.payload.sessionId ??
              (pluginInput(e.payload) ?? pluginEventPart(e.payload))?.sessionID,
          )
          // A recorded `client.mcp.status()` answer names no session.
          .filter((id) => id !== undefined)
          .map(String),
      ),
    ];
    expect(ids[0]).toMatch(/00000000-0000-4000-8000-000000000001$/);
    ids.forEach((id, i) => expect(id).toMatch(new RegExp(`${String(i + 1).padStart(12, '0')}$`)));
  });

  // The capture script writes these placeholders. A fixture edited by hand, or
  // written without the script, would otherwise commit a real id or time.
  it('holds only the placeholder ids and timestamps the capture script writes', () => {
    fixture.events.forEach((event, index) => {
      const { payload } = event;
      for (const obj of idCarriers(payload)) {
        for (const key of SESSION_ID_KEYS) {
          if (key in obj) expect(String(obj[key])).toMatch(SESSION_PLACEHOLDER_PATTERN);
        }
        for (const key of CALL_ID_KEYS) {
          if (key in obj) expect(String(obj[key])).toMatch(CALL_PLACEHOLDER_PATTERN);
        }
      }
      if ('prompt_id' in payload)
        expect(String(payload.prompt_id)).toMatch(PROMPT_PLACEHOLDER_PATTERN);
      if (typeof payload.timestamp === 'number') {
        expect(payload.timestamp).toBe(fixtureTimestamp(index));
      } else if (typeof payload.timestamp === 'string') {
        expect(payload.timestamp).toBe(fixtureTimestampIso(index));
      }
    });
  });

  // A UUID anywhere, not only in an id key, such as another session's file name in a tool's output.
  it('holds no UUID the capture script did not write', () => {
    for (const uuid of text.match(UUID_PATTERN) ?? []) {
      expect(uuid).toMatch(/^00000000-0000-4000-[89]000-\d{12}$/);
    }
  });

  it('records only env names a platform detector could key on', () => {
    for (const name of fixture.hookEnvNames) {
      expect(name).toMatch(hookEnvNamePattern(platform));
    }
  });
});
