import { describe, expect, it } from '@jest/globals';

import { addWizardTier } from './wizard-tier.js';
import type { WizardTierChoice } from './wizard-tier.js';

function makeChoice(overrides: Partial<WizardTierChoice['tier']> = {}): WizardTierChoice {
  return {
    tier: {
      name: 'team',
      destination: { type: 'nr', licenseKeyCommand: ['/usr/local/libexec/team-key'] },
      eventTypes: ['AiCodingTask'],
      ...overrides,
    },
    position: 'last',
  };
}

describe('addWizardTier', () => {
  it('carries a flat key forward as the default tier and appends the new tier', () => {
    const result = addWizardTier(
      { mode: 'cloud', licenseKey: 'NRLIC-own', accountId: '1' },
      makeChoice(),
    );

    const tiers = result.config.tiers as { name: string }[];
    expect(tiers.map((t) => t.name)).toEqual(['default', 'team']);
    expect(result.changed).toBe(true);
  });

  it('keeps an existing tiers array and adds only the new tier', () => {
    const existing = {
      name: 'mine',
      destination: { type: 'nr', licenseKey: 'NRLIC-own' },
      eventTypes: ['*'],
    };
    const result = addWizardTier({ mode: 'both', tiers: [existing] }, makeChoice());

    expect(result.config.tiers).toEqual([existing, makeChoice().tier]);
  });

  it('leaves a tier of the same name as it was', () => {
    const config = { mode: 'cloud', licenseKey: 'NRLIC-own' };
    const once = addWizardTier(config, makeChoice());
    const twice = addWizardTier(once.config, makeChoice({ eventTypes: ['AiTurnCost'] }));

    expect(twice.changed).toBe(false);
    expect(twice.config.tiers).toEqual(once.config.tiers);
  });

  it('throws on a tier the config loader would reject, without returning a config', () => {
    expect(() =>
      addWizardTier(
        { mode: 'cloud', licenseKey: 'NRLIC-own' },
        makeChoice({ eventTypes: ['Nope'] }),
      ),
    ).toThrow(/unknown event type/);
  });
});
