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
  it('writes the flat key out as a default tier with metrics, new tier last', () => {
    const { config, changed } = mergeTier(makeConfig(), makeTier());

    expect(changed).toBe(true);
    expect(config.tiers).toEqual([
      {
        name: 'default',
        destination: { type: 'nr', licenseKey: 'user-own-key', accountId: '999' },
        eventTypes: ['*'],
        metrics: true,
      },
      makeTier(),
    ]);
    expect(config.licenseKey).toBe('user-own-key');
    expect(config.developer).toBe('dev');
  });

  it('carries a flat licenseKeyCommand forward instead of a plain key', () => {
    const { config } = mergeTier(
      makeConfig({ licenseKey: undefined, licenseKeyCommand: ['/bin/key'], accountId: undefined }),
      makeTier(),
    );

    expect((config.tiers as unknown[])[0]).toEqual({
      name: 'default',
      destination: { type: 'nr', licenseKeyCommand: ['/bin/key'] },
      eventTypes: ['*'],
      metrics: true,
    });
  });

  it('puts the new tier first when asked, making it primary', () => {
    const { config } = mergeTier(makeConfig(), makeTier(), { position: 'first' });

    expect((config.tiers as Array<{ name: string }>).map((t) => t.name)).toEqual([
      'nr-it',
      'default',
    ]);
  });

  it('keeps an existing tiers array as it is and adds only the new tier', () => {
    const mine = {
      name: 'mine',
      destination: { type: 'local', path: '/tmp/x' },
      eventTypes: ['*'],
    };
    const { config } = mergeTier(makeConfig({ tiers: [mine] }), makeTier());

    expect(config.tiers).toEqual([mine, makeTier()]);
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

  it('moves a collectorHost written beside destination into the destination and leaves the top level alone', () => {
    const tier = makeTier({ collectorHost: 'staging' });

    const { config } = mergeTier(makeConfig({ collectorHost: 'eu' }), tier);

    expect(config.collectorHost).toBe('eu');
    const added = (config.tiers as Array<Record<string, unknown>>)[1];
    expect(added).not.toHaveProperty('collectorHost');
    expect(added.destination).toEqual({
      ...(makeTier().destination as Record<string, unknown>),
      collectorHost: 'staging',
    });
  });

  it('keeps a collectorHost written inside destination, and adds none to a tier without one', () => {
    const inside = makeTier({
      destination: { type: 'nr', licenseKey: 'k', collectorHost: 'us' },
    });
    const withHost = mergeTier(makeConfig(), inside);
    expect((withHost.config.tiers as Array<Record<string, unknown>>)[1]).toEqual(inside);
    expect(withHost.config).not.toHaveProperty('collectorHost');

    const without = mergeTier(makeConfig(), makeTier());
    expect(without.config).not.toHaveProperty('collectorHost');
  });

  it('gives the top level the tier collectorHost only when the tier key becomes the top-level key', () => {
    const tier = makeTier({ collectorHost: 'staging' });

    const taken = mergeTier({ mode: 'local', developer: 'dev' }, tier);
    expect(taken.config.collectorHost).toBe('staging');
    expect(taken.notes.join(' ')).toContain('top-level key');

    const keptHost = mergeTier({ mode: 'local', collectorHost: 'eu' }, tier);
    expect(keptHost.config.collectorHost).toBe('eu');
  });

  it('drops a collectorHost beside a local destination with a note', () => {
    const tier = {
      name: 'mine',
      destination: { type: 'local', path: '/tmp/x' },
      eventTypes: ['*'],
      collectorHost: 'eu',
    };

    const { config, notes } = mergeTier(makeConfig(), tier);

    expect((config.tiers as Array<Record<string, unknown>>)[1]).toEqual({
      name: 'mine',
      destination: { type: 'local', path: '/tmp/x' },
      eventTypes: ['*'],
    });
    expect(notes.join(' ')).toContain('only an nr tier');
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
