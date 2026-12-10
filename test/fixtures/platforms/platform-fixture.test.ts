import { homedir } from 'node:os';

import { redactSecrets } from '../../../src/redaction-patterns.js';

import {
  eventsFor,
  hookStdin,
  listPlatformFixtures,
  loadPlatformFixture,
  parsePlatformFixture,
} from './platform-fixture.js';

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
    expect(text).not.toContain(homedir());
    expect(text).not.toMatch(/\/Users\/(?!user\b)|\/home\/(?!user\b)/);
    expect(text).not.toMatch(/[\w.+-]+@[\w-]+\.[\w.-]+/);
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

  it('records only env names a platform detector could key on', () => {
    for (const name of fixture.hookEnvNames) {
      expect(name).toMatch(/^(KIRO|COPILOT|MCP_CLIENT|NEW_RELIC_AI)/);
    }
  });
});
