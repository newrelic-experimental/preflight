import { describe, it, expect, beforeEach, afterEach, jest } from '@jest/globals';
import {
  KNOWN_EVENT_TYPES,
  EVENT_TYPE_SENSITIVITY,
  SAFE_SHARED_EVENT_TYPES,
  PERSONAL_ONLY_EVENT_TYPES,
  DEFAULT_TIER_NAME,
  WILDCARD_EVENT_TYPE,
  validateTiers,
  summarizeTiers,
  primaryTierName,
} from './tier-types.js';
import { resolve } from 'node:path';

describe('KNOWN_EVENT_TYPES', () => {
  it('enumerates exactly the 17 event types NrIngestManager emits', () => {
    expect([...KNOWN_EVENT_TYPES].sort()).toEqual(
      [
        'AiAntiPattern',
        'AiAuditEvent',
        'AiBudgetWarning',
        'AiCodingTask',
        'AiContextSnapshot',
        'AiMcpToolCall',
        'AiObservabilityHealth',
        'AiProxyRequest',
        'AiRetryAlert',
        'AiSkillRun',
        'AiSkillRunNote',
        'AiSkillRunSummary',
        'AiSubagentTurn',
        'AiToolCall',
        'AiTurnCost',
        'AiWorkflowRun',
        'AiWorkUnit',
      ].sort(),
    );
  });

  it('has no duplicate entries', () => {
    expect(new Set(KNOWN_EVENT_TYPES).size).toBe(KNOWN_EVENT_TYPES.length);
  });
});

describe('EVENT_TYPE_SENSITIVITY', () => {
  it('classifies every known event type', () => {
    for (const eventType of KNOWN_EVENT_TYPES) {
      expect(EVENT_TYPE_SENSITIVITY[eventType]).toMatch(/^(safe-shared|personal-only)$/);
    }
    expect(Object.keys(EVENT_TYPE_SENSITIVITY)).toHaveLength(KNOWN_EVENT_TYPES.length);
  });

  it('marks aggregate-only event types safe-shared (spec categorization table)', () => {
    expect([...SAFE_SHARED_EVENT_TYPES].sort()).toEqual(
      [
        'AiProxyRequest',
        'AiCodingTask',
        'AiSubagentTurn',
        'AiRetryAlert',
        'AiTurnCost',
        'AiSkillRun',
        'AiSkillRunSummary',
        'AiWorkUnit',
        'AiContextSnapshot',
        'AiBudgetWarning',
        'AiObservabilityHealth',
      ].sort(),
    );
  });

  it('marks raw-detail-bearing event types personal-only (spec categorization table)', () => {
    expect([...PERSONAL_ONLY_EVENT_TYPES].sort()).toEqual(
      [
        'AiToolCall',
        'AiMcpToolCall',
        'AiWorkflowRun',
        'AiAntiPattern',
        'AiAuditEvent',
        'AiSkillRunNote',
      ].sort(),
    );
  });

  it('partitions the inventory with no overlap and no gaps', () => {
    expect(SAFE_SHARED_EVENT_TYPES.length + PERSONAL_ONLY_EVENT_TYPES.length).toBe(
      KNOWN_EVENT_TYPES.length,
    );
    for (const eventType of SAFE_SHARED_EVENT_TYPES) {
      expect(PERSONAL_ONLY_EVENT_TYPES).not.toContain(eventType);
    }
  });
});

describe('tier constants', () => {
  it('names the implicit default tier "default"', () => {
    expect(DEFAULT_TIER_NAME).toBe('default');
  });

  it('uses "*" as the route-everything wildcard', () => {
    expect(WILDCARD_EVENT_TYPE).toBe('*');
  });
});

describe('validateTiers()', () => {
  let stderrSpy: ReturnType<typeof jest.spyOn>;

  beforeEach(() => {
    stderrSpy = jest.spyOn(console, 'error').mockImplementation(() => undefined);
  });

  afterEach(() => {
    stderrSpy.mockRestore();
  });

  function makeNrTier(overrides?: Record<string, unknown>): Record<string, unknown> {
    return {
      name: 'personal',
      destination: { type: 'nr', licenseKey: 'lk-personal', accountId: '12345' },
      eventTypes: ['*'],
      ...overrides,
    };
  }

  function makeLocalTier(overrides?: Record<string, unknown>): Record<string, unknown> {
    return {
      name: 'org',
      destination: { type: 'local', path: '/shared/nas/preflight-org' },
      eventTypes: ['AiCodingTask'],
      ...overrides,
    };
  }

  it('resolves a valid multi-tier array in declaration order', () => {
    const resolved = validateTiers([
      makeNrTier(),
      makeNrTier({
        name: 'team',
        destination: { type: 'nr', licenseKey: 'lk-team', accountId: '67890' },
        eventTypes: ['AiCodingTask', 'AiSubagentTurn'],
      }),
      makeLocalTier(),
    ]);

    expect(resolved.map((t: (typeof resolved)[0]) => t.name)).toEqual(['personal', 'team', 'org']);
    expect(resolved[0].destination).toEqual({
      type: 'nr',
      licenseKey: 'lk-personal',
      accountId: '12345',
    });
    expect(resolved[1].eventTypes).toEqual(['AiCodingTask', 'AiSubagentTurn']);
    expect(resolved[2].destination).toEqual({
      type: 'local',
      path: resolve('/shared/nas/preflight-org'),
    });
  });

  it('de-duplicates repeated event types within one tier', () => {
    const resolved = validateTiers([
      makeNrTier({ eventTypes: ['AiCodingTask', 'AiCodingTask', 'AiTurnCost'] }),
    ]);
    expect(resolved[0].eventTypes).toEqual(['AiCodingTask', 'AiTurnCost']);
  });

  it('throws on an empty tiers array', () => {
    expect(() => validateTiers([])).toThrow(/must contain at least one tier/);
  });

  it('throws on a duplicate tier name', () => {
    expect(() => validateTiers([makeNrTier(), makeNrTier()])).toThrow(
      /Duplicate tier name "personal"/,
    );
  });

  it('throws on a missing or blank tier name', () => {
    expect(() => validateTiers([makeNrTier({ name: '  ' })])).toThrow(
      /tiers\[0\]\.name must be a non-empty string/,
    );
  });

  it('throws when a tier entry is not an object', () => {
    expect(() => validateTiers(['personal'])).toThrow(/tiers\[0\] must be an object/);
  });

  it('throws on an unknown event type', () => {
    expect(() => validateTiers([makeNrTier({ eventTypes: ['AiNotARealEvent'] })])).toThrow(
      /lists unknown event type "AiNotARealEvent"/,
    );
  });

  it('drops a retired SecurityAlert name with a warning instead of throwing', () => {
    const resolved = validateTiers([
      makeNrTier({ name: 'team', eventTypes: ['SecurityAlert', 'AiCodingTask'] }),
    ]);

    expect(resolved[0].eventTypes).toEqual(['AiCodingTask']);
    const calls = stderrSpy.mock.calls.map((call: unknown[]) => JSON.stringify(call[0]));
    const warning = calls.find((c: string) => c.includes('SecurityAlert'));
    expect(warning).toBeDefined();
    expect(warning).toContain('team');
    expect(warning).toContain('AiAuditEvent');
    expect(warning).toContain('personal-only');
  });

  it('does not add AiAuditEvent when it drops SecurityAlert', () => {
    const resolved = validateTiers([
      makeNrTier({ name: 'team', eventTypes: ['SecurityAlert', 'AiCodingTask'] }),
    ]);
    expect(resolved[0].eventTypes).not.toContain('AiAuditEvent');
  });

  it('still throws on a typo near a retired name', () => {
    expect(() =>
      validateTiers([makeNrTier({ eventTypes: ['SecurityAlrt', 'AiCodingTask'] })]),
    ).toThrow(/lists unknown event type "SecurityAlrt"/);
  });

  it('names the tier and the retired event when SecurityAlert is the only entry', () => {
    let message = '';
    try {
      validateTiers([makeNrTier({ name: 'team', eventTypes: ['SecurityAlert'] })]);
    } catch (err) {
      message = (err as Error).message;
    }
    expect(message).toContain('Tier "team"');
    expect(message).toContain('SecurityAlert');
    expect(message).toContain('no longer exists');
    expect(message).toContain('List AiAuditEvent in this tier');
    expect(message).toContain('personal-only');
    expect(message).not.toContain('non-empty eventTypes');
    expect(message).not.toContain('["*"]');
  });

  it('throws on an empty eventTypes array', () => {
    expect(() => validateTiers([makeNrTier({ eventTypes: [] })])).toThrow(
      /requires a non-empty eventTypes array/,
    );
  });

  it('throws when an nr tier is missing licenseKey', () => {
    expect(() =>
      validateTiers([makeNrTier({ destination: { type: 'nr', accountId: '12345' } })]),
    ).toThrow(/requires a non-empty licenseKey/);
  });

  it('accepts an nr tier without an accountId', () => {
    const [tier] = validateTiers([makeNrTier({ destination: { type: 'nr', licenseKey: 'lk' } })]);
    expect(tier.destination).toEqual({ type: 'nr', licenseKey: 'lk' });
    expect(summarizeTiers([tier])[0]).toEqual({
      name: tier.name,
      type: 'nr',
      region: 'us',
      primary: true,
      metrics: true,
      eventTypes: tier.eventTypes,
    });
  });

  describe('collectorHost', () => {
    it('keeps a trimmed collectorHost on an nr destination and leaves it off otherwise', () => {
      const [withHost, without] = validateTiers([
        makeNrTier({
          destination: { type: 'nr', licenseKey: 'lk', collectorHost: ' eu ' },
        }),
        makeNrTier({ name: 'team' }),
      ]);
      expect(withHost.destination).toEqual({ type: 'nr', licenseKey: 'lk', collectorHost: 'eu' });
      expect(without.destination).not.toHaveProperty('collectorHost');
    });

    it.each([[''], ['  '], [5], [null]])('rejects collectorHost %p', (value) => {
      expect(() =>
        validateTiers([
          makeNrTier({ destination: { type: 'nr', licenseKey: 'lk', collectorHost: value } }),
        ]),
      ).toThrow('collectorHost must be a non-empty string');
    });

    it('rejects collectorHost on a local tier', () => {
      expect(() =>
        validateTiers([
          makeNrTier(),
          makeLocalTier({ destination: { type: 'local', path: '/x', collectorHost: 'eu' } }),
        ]),
      ).toThrow("destination.type='local'");
    });
  });

  describe('metrics', () => {
    it('leaves a tier without metrics unflagged', () => {
      const [tier] = validateTiers([makeNrTier()]);
      expect(tier).not.toHaveProperty('metrics');
    });

    it('keeps metrics: true on a non-primary nr tier', () => {
      const resolved = validateTiers([makeNrTier(), makeNrTier({ name: 'team', metrics: true })]);
      expect(resolved[1].metrics).toBe(true);
      expect(summarizeTiers(resolved)[1].metrics).toBe(true);
    });

    it('drops metrics: false so the resolved shape matches an unset tier', () => {
      const [, team] = validateTiers([makeNrTier(), makeNrTier({ name: 'team', metrics: false })]);
      expect(team).not.toHaveProperty('metrics');
    });

    it('throws when metrics is not a boolean', () => {
      expect(() => validateTiers([makeNrTier({ metrics: 'yes' })])).toThrow(
        /Tier "personal" metrics must be true or false/,
      );
    });

    it('throws when a local tier sets metrics: true', () => {
      expect(() => validateTiers([makeNrTier(), makeLocalTier({ metrics: true })])).toThrow(
        /Tier "org" sets metrics: true on a destination.type='local' tier/,
      );
    });

    it('accepts metrics: false on a local tier', () => {
      expect(() => validateTiers([makeNrTier(), makeLocalTier({ metrics: false })])).not.toThrow();
    });
  });

  describe('logs', () => {
    it('leaves a tier without logs unflagged', () => {
      const [tier] = validateTiers([makeNrTier()]);
      expect(tier).not.toHaveProperty('logs');
    });

    it('keeps logs: false on the primary tier', () => {
      const [primary] = validateTiers([makeNrTier({ logs: false })]);
      expect(primary.logs).toBe(false);
    });

    it('drops logs: true so the resolved shape matches an unset tier', () => {
      const [tier] = validateTiers([makeNrTier({ logs: true })]);
      expect(tier).not.toHaveProperty('logs');
    });

    it('throws when logs is not a boolean', () => {
      expect(() => validateTiers([makeNrTier({ logs: 'no' })])).toThrow(
        /Tier "personal" logs must be true or false/,
      );
    });

    it('throws when a local tier sets logs', () => {
      expect(() => validateTiers([makeNrTier(), makeLocalTier({ logs: false })])).toThrow(
        /Tier "org" sets logs on a destination.type='local' tier/,
      );
    });

    it('warns about a non-default primary tier without naming audit entries when logs is false', () => {
      validateTiers([makeNrTier({ name: 'central', logs: false })]);
      validateTiers([makeNrTier({ name: 'central' })]);
      const warnings = stderrSpy.mock.calls
        .map((call: unknown[]) => JSON.stringify(call[0]))
        .filter((line: string) => line.includes('Primary tier is not named'));
      expect(warnings).toHaveLength(2);
      expect(warnings[0]).not.toContain('NR Logs API audit entries');
      expect(warnings[1]).toContain('NR Logs API audit entries');
    });

    it('keeps the audit-entries warning when only a later nr tier sets logs: false', () => {
      validateTiers([makeNrTier({ name: 'central' }), makeNrTier({ name: 'second', logs: false })]);
      const warnings = stderrSpy.mock.calls
        .map((call: unknown[]) => JSON.stringify(call[0]))
        .filter((line: string) => line.includes('Primary tier is not named'));
      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toContain('NR Logs API audit entries');
    });
  });

  it('throws when an nr tier accountId is not 1-12 digits', () => {
    expect(() =>
      validateTiers([
        makeNrTier({ destination: { type: 'nr', licenseKey: 'lk', accountId: 'abc' } }),
      ]),
    ).toThrow(/destination\.accountId must be 1–12 decimal digits/);
  });

  it('throws when a local tier is missing path', () => {
    expect(() =>
      validateTiers([makeNrTier(), makeLocalTier({ destination: { type: 'local' } })]),
    ).toThrow(/requires a non-empty path/);
  });

  it('throws on an unknown destination type', () => {
    expect(() => validateTiers([makeNrTier({ destination: { type: 's3' } })])).toThrow(
      /destination\.type must be 'nr' or 'local'/,
    );
  });

  it('throws when no tier has an nr destination', () => {
    expect(() => validateTiers([makeLocalTier()])).toThrow(
      /At least one tier must have destination\.type='nr'/,
    );
  });

  it('never includes the licenseKey value in a thrown message', () => {
    expect(() =>
      validateTiers([
        makeNrTier({ destination: { type: 'nr', licenseKey: 'super-secret-key', accountId: 'x' } }),
      ]),
    ).toThrow(/^(?!.*super-secret-key).*$/s);
  });

  it('warns (does not throw) when a personal-only type is routed to a non-default tier', () => {
    const resolved = validateTiers([
      makeNrTier(),
      makeNrTier({
        name: 'team',
        destination: { type: 'nr', licenseKey: 'lk-team', accountId: '67890' },
        eventTypes: ['AiToolCall'],
      }),
    ]);

    expect(resolved).toHaveLength(2);
    const calls = stderrSpy.mock.calls.map((call: unknown[]) => JSON.stringify(call[0]));
    expect(calls.join('\n')).toContain('personal-only');
    expect(calls.join('\n')).toContain('AiToolCall');
  });

  it('warns when a non-default, non-primary tier uses the wildcard', () => {
    // The primary tier (first nr-type tier) is named "default" here, so the
    // second tier ("team") is not primary — its wildcard is still suspicious.
    validateTiers([
      makeNrTier({ name: 'default' }),
      makeNrTier({
        name: 'team',
        destination: { type: 'nr', licenseKey: 'lk-team', accountId: '67890' },
        eventTypes: ['*'],
      }),
    ]);
    const calls = stderrSpy.mock.calls.map((call: unknown[]) => JSON.stringify(call[0]));
    expect(calls.join('\n')).toContain('ALL event types');
  });

  it('does not warn with the wildcard-only warning when a non-primary tier is not primary but IS the only wildcard-carrying tier', () => {
    // A later nr-type tier (not first, so not primary) named something other
    // than "default" that uses the wildcard should still trigger the
    // wildcard-only warning (regression guard alongside the test above).
    validateTiers([
      makeNrTier({ name: 'default', eventTypes: ['AiCodingTask'] }),
      makeNrTier({
        name: 'audit-mirror',
        destination: { type: 'nr', licenseKey: 'lk-mirror', accountId: '11111' },
        eventTypes: ['*'],
      }),
    ]);
    const calls = stderrSpy.mock.calls.map((call: unknown[]) => JSON.stringify(call[0]));
    expect(calls.join('\n')).toContain('ALL event types');
  });

  it('does not warn when personal-only types stay on the default tier', () => {
    validateTiers([makeNrTier({ name: 'default', eventTypes: ['AiToolCall'] })]);
    const calls = stderrSpy.mock.calls.map((call: unknown[]) => JSON.stringify(call[0]));
    expect(calls.join('\n')).not.toContain('personal-only');
  });

  describe('primary-tier privacy warning', () => {
    it('warns naming the primary tier and what rides along, when it is not named "default"', () => {
      // "personal" here matches the sole/primary wildcard tier shape used as
      // the documented example in docs/ADVANCED.md.
      const resolved = validateTiers([makeNrTier({ name: 'personal' })]);

      expect(resolved).toHaveLength(1);
      const calls = stderrSpy.mock.calls.map((call: unknown[]) => JSON.stringify(call[0]));
      const joined = calls.join('\n');
      expect(joined).toContain('Primary tier');
      expect(joined).toContain('personal');
      expect(joined).toMatch(/Metric API/);
      expect(joined).toMatch(/Logs API/);
      expect(joined).toMatch(/OTLP/);
    });

    it('does not warn about the primary tier when it is named "default"', () => {
      validateTiers([makeNrTier({ name: 'default' })]);
      const calls = stderrSpy.mock.calls.map((call: unknown[]) => JSON.stringify(call[0]));
      expect(calls.join('\n')).not.toContain('Primary tier');
    });

    it('does not trigger the wildcard-only warning for the documented sole/primary wildcard tier named "personal"', () => {
      // This is the exact shape documented as the recommended example in
      // docs/ADVANCED.md: a single, primary, wildcard tier named "personal".
      // It must not be flagged by the wildcard-only warning (that warning is
      // for non-primary tiers) — only by the primary-tier warning above.
      validateTiers([makeNrTier({ name: 'personal' })]);
      const calls = stderrSpy.mock.calls.map((call: unknown[]) => JSON.stringify(call[0]));
      expect(calls.join('\n')).not.toContain('ALL event types — including personal-only');
    });

    it('still fires the wildcard warning for a wildcard tier that is not primary and not named "default"', () => {
      validateTiers([
        makeNrTier({ name: 'default', eventTypes: ['AiCodingTask'] }),
        makeNrTier({
          name: 'team',
          destination: { type: 'nr', licenseKey: 'lk-team', accountId: '67890' },
          eventTypes: ['*'],
        }),
      ]);
      const calls = stderrSpy.mock.calls.map((call: unknown[]) => JSON.stringify(call[0]));
      const joined = calls.join('\n');
      expect(joined).toContain('ALL event types — including personal-only');
      // The primary tier ("default") should not trigger the primary-tier warning.
      expect(joined).not.toContain('Primary tier');
    });
  });

  it('honors an explicit knownEventTypes override', () => {
    expect(() =>
      validateTiers([makeNrTier({ eventTypes: ['AiToolCall'] })], {
        knownEventTypes: ['AiCodingTask'],
      }),
    ).toThrow(/lists unknown event type "AiToolCall"/);
  });
});

describe('summarizeTiers', () => {
  const tiers = [
    {
      name: 'org',
      destination: { type: 'local' as const, path: '/data/org' },
      eventTypes: ['AiCodingTask'],
    },
    {
      name: 'personal',
      destination: { type: 'nr' as const, licenseKey: 'SECRET-KEY', accountId: '111' },
      eventTypes: ['*'],
    },
    {
      name: 'team',
      destination: { type: 'nr' as const, licenseKey: 'SECRET-KEY-2', accountId: '222' },
      eventTypes: ['AiToolCall'],
    },
  ];

  it('describes each tier and marks the first nr tier primary even when a local tier is first', () => {
    expect(summarizeTiers(tiers)).toEqual([
      {
        name: 'org',
        type: 'local',
        path: '/data/org',
        primary: false,
        metrics: false,
        eventTypes: ['AiCodingTask'],
      },
      {
        name: 'personal',
        type: 'nr',
        accountId: '111',
        region: 'us',
        primary: true,
        metrics: true,
        eventTypes: ['*'],
      },
      {
        name: 'team',
        type: 'nr',
        accountId: '222',
        region: 'us',
        primary: false,
        metrics: false,
        eventTypes: ['AiToolCall'],
      },
    ]);
    expect(primaryTierName(tiers)).toBe('personal');
  });

  it('never includes a license key', () => {
    expect(JSON.stringify(summarizeTiers(tiers))).not.toContain('SECRET');
  });

  it('reports metrics for the primary tier and for a non-primary nr tier that opted in', () => {
    const summary = summarizeTiers([...tiers.slice(0, 2), { ...tiers[2], metrics: true as const }]);
    expect(summary.map((t) => [t.name, t.metrics])).toEqual([
      ['org', false],
      ['personal', true],
      ['team', true],
    ]);
  });

  it('reports each nr tier region: its own host, else the top-level host, else the key prefix', () => {
    const summary = summarizeTiers(
      [
        {
          ...tiers[1],
          destination: { type: 'nr' as const, licenseKey: 'SECRET-KEY', collectorHost: 'eu' },
        },
        tiers[2],
        {
          ...tiers[2],
          name: 'prefixed',
          destination: { type: 'nr' as const, licenseKey: 'eu01xx' },
        },
        {
          ...tiers[2],
          name: 'literal',
          destination: {
            type: 'nr' as const,
            licenseKey: 'SECRET-KEY-2',
            collectorHost: 'collector.example.com',
          },
        },
      ],
      'staging',
    );
    expect(summary.map((t) => [t.name, t.region])).toEqual([
      ['personal', 'eu'],
      ['team', 'staging'],
      ['prefixed', 'staging'],
      ['literal', 'collector.example.com'],
    ]);
    expect(
      summarizeTiers([{ ...tiers[2], destination: { type: 'nr', licenseKey: 'eu01xx' } }])[0]
        .region,
    ).toBe('eu');
    expect(summarizeTiers([tiers[0]])[0]).not.toHaveProperty('region');
  });

  it('has no primary when there are no nr tiers', () => {
    expect(primaryTierName([])).toBeNull();
    expect(summarizeTiers([])).toEqual([]);
  });
});
