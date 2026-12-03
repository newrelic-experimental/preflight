import { describe, it, expect } from '@jest/globals';
import { mergeTier } from './tier-merge.js';

function makeTier(overrides?: Record<string, unknown>): Record<string, unknown> {
  return {
    name: 'nr-it',
    destination: {
      type: 'nr',
      licenseKeyCommand: ['/usr/local/libexec/nr-preflight-key'],
      accountId: '1234567',
    },
    eventTypes: ['*'],
    ...overrides,
  };
}

function makeConfig(overrides?: Record<string, unknown>): Record<string, unknown> {
  return {
    licenseKey: 'user-own-key',
    accountId: '999',
    mode: 'both',
    developer: 'dev',
    ...overrides,
  };
}

describe('mergeTier', () => {
  it('writes the flat key out as a default tier with metrics, new tier first', () => {
    const { config, changed } = mergeTier(makeConfig(), makeTier());

    expect(changed).toBe(true);
    expect(config.tiers).toEqual([
      makeTier(),
      {
        name: 'default',
        destination: { type: 'nr', licenseKey: 'user-own-key', accountId: '999' },
        eventTypes: ['*'],
        metrics: true,
      },
    ]);
    expect(config.licenseKey).toBe('user-own-key');
    expect(config.developer).toBe('dev');
  });

  it('carries a flat licenseKeyCommand forward instead of a plain key', () => {
    const { config } = mergeTier(
      makeConfig({ licenseKey: undefined, licenseKeyCommand: ['/bin/key'], accountId: undefined }),
      makeTier(),
    );

    expect((config.tiers as unknown[])[1]).toEqual({
      name: 'default',
      destination: { type: 'nr', licenseKeyCommand: ['/bin/key'] },
      eventTypes: ['*'],
      metrics: true,
    });
  });

  it('puts the new tier last when asked, leaving the default tier primary', () => {
    const { config } = mergeTier(makeConfig(), makeTier(), { position: 'last' });

    expect((config.tiers as Array<{ name: string }>).map((t) => t.name)).toEqual([
      'default',
      'nr-it',
    ]);
  });

  it('keeps an existing tiers array as it is and adds only the new tier', () => {
    const mine = {
      name: 'mine',
      destination: { type: 'local', path: '/tmp/x' },
      eventTypes: ['*'],
    };
    const { config } = mergeTier(makeConfig({ tiers: [mine] }), makeTier());

    expect(config.tiers).toEqual([makeTier(), mine]);
  });

  it('is idempotent by tier name and reports no change', () => {
    const first = mergeTier(makeConfig(), makeTier());
    const second = mergeTier(first.config, makeTier({ eventTypes: ['AiToolCall'] }));

    expect(second.changed).toBe(false);
    expect(second.config).toEqual(first.config);
  });

  it.each([['local'], [undefined], [null]])('moves mode %s to both', (mode) => {
    const { config, notes } = mergeTier(makeConfig({ mode }), makeTier());

    expect(config.mode).toBe('both');
    expect(notes.join(' ')).toContain('mode');
  });

  it('keeps cloud mode', () => {
    expect(mergeTier(makeConfig({ mode: 'cloud' }), makeTier()).config.mode).toBe('cloud');
  });

  it('takes the new tier key when the config has no top-level key', () => {
    const { config, tiers } = (() => {
      const result = mergeTier({ mode: 'local', developer: 'dev' }, makeTier());
      return { config: result.config, tiers: result.config.tiers };
    })();

    expect(tiers).toEqual([makeTier()]);
    expect(config.licenseKeyCommand).toEqual(['/usr/local/libexec/nr-preflight-key']);
  });

  it('lifts the tier collectorHost to the top level only when the config has none', () => {
    const tier = makeTier({ collectorHost: 'staging' });

    const lifted = mergeTier(makeConfig(), tier);
    expect(lifted.config.collectorHost).toBe('staging');
    expect((lifted.config.tiers as Array<Record<string, unknown>>)[0]).not.toHaveProperty(
      'collectorHost',
    );

    const kept = mergeTier(makeConfig({ collectorHost: 'eu' }), tier);
    expect(kept.config.collectorHost).toBe('eu');
    expect(kept.notes.join(' ')).toContain('"eu"');
  });

  it('does not mutate its inputs', () => {
    const config = makeConfig();
    const tier = makeTier({ collectorHost: 'staging' });
    const before = JSON.stringify([config, tier]);

    mergeTier(config, tier);

    expect(JSON.stringify([config, tier])).toBe(before);
  });

  it.each([
    ['a non-object', 'x'],
    ['a missing name', { destination: { type: 'nr' }, eventTypes: ['*'] }],
    ['a missing destination', { name: 'a', eventTypes: ['*'] }],
    ['empty eventTypes', { name: 'a', destination: { type: 'nr' }, eventTypes: [] }],
  ])('rejects %s', (_label, tier) => {
    expect(() => mergeTier(makeConfig(), tier)).toThrow();
  });

  it('rejects a tiers value that is not an array', () => {
    expect(() => mergeTier(makeConfig({ tiers: {} }), makeTier())).toThrow('must be an array');
  });
});
