import { describe, expect, it } from '@jest/globals';

import { addWizardTier, askForTier } from './wizard-tier.js';
import type { WizardTierChoice } from './wizard-tier.js';
import type { WizardPrompts } from './wizard-prompts.js';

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

  it('refuses a tier that would become primary unless the user put it first', () => {
    expect(() => addWizardTier({ mode: 'cloud' }, makeChoice())).toThrow(/primary tier/);

    const first = addWizardTier({ mode: 'cloud' }, { ...makeChoice(), position: 'first' });
    expect((first.config.tiers as { name: string }[]).map((t) => t.name)).toEqual(['team']);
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

/**
 * Answers each question from a queue, in order. An answer a question's own
 * `validate` rejects is recorded and the next answer is tried, as a person
 * would retype it.
 */
function scriptedPrompts(answers: string[]): { ask: WizardPrompts; rejected: string[] } {
  const rejected: string[] = [];
  const nextText: WizardPrompts['text'] = async (q) => {
    for (;;) {
      const answer = answers.shift() ?? '';
      const error = q.validate?.(answer);
      if (error === undefined) return answer || (q.defaultValue ?? '');
      rejected.push(error);
    }
  };
  const ask: WizardPrompts = {
    text: nextText,
    password: nextText,
    async confirm(q) {
      const raw = (answers.shift() ?? '').toLowerCase();
      return raw === '' ? q.initialValue : raw === 'y';
    },
    async select(q) {
      const raw = answers.shift() ?? '';
      return q.options.find((o) => o.value === raw)?.value ?? q.initialValue;
    },
  };
  return { ask, rejected };
}

describe('askForTier', () => {
  const noPrint = (): void => undefined;
  // confirm, name, type, account id, then the key answers under test, then region, events, gauges, position
  const NR_HEAD = ['y', 'team', 'nr', ''];
  const NR_TAIL = ['inherit', 'safe', 'y', 'last'];

  it('asks again when the key command does not start with an absolute path', async () => {
    const { ask, rejected } = scriptedPrompts([
      ...NR_HEAD,
      'op read op://vault/team/key',
      './key.sh',
      '/usr/local/bin/op read op://vault/team/key',
      ...NR_TAIL,
    ]);

    const choice = await askForTier(ask, noPrint);

    expect(rejected).toHaveLength(2);
    expect(choice?.tier.destination).toMatchObject({
      licenseKeyCommand: ['/usr/local/bin/op', 'read', 'op://vault/team/key'],
    });
  });

  it('asks again when the directory is not absolute, including a leading ~', async () => {
    const { ask, rejected } = scriptedPrompts([
      'y',
      'archive',
      'local',
      '~/preflight-archive',
      'archive-dir',
      '/var/preflight/archive',
      'safe',
      'last',
    ]);

    const choice = await askForTier(ask, noPrint);

    expect(rejected).toHaveLength(2);
    expect(choice?.tier.destination).toEqual({ type: 'local', path: '/var/preflight/archive' });
  });

  it('requires a key command where there is no store for a typed key', async () => {
    const { ask, rejected } = scriptedPrompts([
      ...NR_HEAD,
      '',
      '/usr/local/libexec/team-key',
      ...NR_TAIL,
    ]);

    const choice = await askForTier(ask, noPrint);

    expect(rejected).toEqual(['A key command is required.']);
    expect(choice?.tier.destination).toMatchObject({
      licenseKeyCommand: ['/usr/local/libexec/team-key'],
    });
  });

  it('stores a typed key through storeKey and writes only the command that reads it back', async () => {
    const { ask } = scriptedPrompts([...NR_HEAD, '', 'NRLIC-typed-secret', ...NR_TAIL]);
    const stored: string[][] = [];
    const storeKey = (name: string, key: string): string[] => {
      stored.push([name, key]);
      return ['/usr/bin/security', 'find-generic-password', '-w'];
    };

    const choice = await askForTier(ask, noPrint, { storeKey });

    expect(stored).toEqual([['team', 'NRLIC-typed-secret']]);
    expect(choice?.tier.destination).toMatchObject({
      licenseKeyCommand: ['/usr/bin/security', 'find-generic-password', '-w'],
    });
    expect(JSON.stringify(choice)).not.toContain('NRLIC-typed-secret');
  });

  it('adds no tier when the key could not be stored, rather than writing it in clear', async () => {
    const { ask } = scriptedPrompts([...NR_HEAD, '', 'NRLIC-typed-secret', ...NR_TAIL]);

    const choice = await askForTier(ask, noPrint, { storeKey: () => null });

    expect(choice).toBeNull();
  });

  it('writes the chosen region on the destination and nothing for the same-as-mine choice', async () => {
    const answers = (region: string): string[] => [
      ...NR_HEAD,
      '/usr/local/libexec/team-key',
      region,
      'safe',
      'y',
      'last',
    ];

    const eu = await askForTier(scriptedPrompts(answers('eu')).ask, noPrint);
    const same = await askForTier(scriptedPrompts(answers('inherit')).ask, noPrint);

    expect(eu?.tier.destination).toMatchObject({ type: 'nr', collectorHost: 'eu' });
    expect(same?.tier.destination).not.toHaveProperty('collectorHost');
  });

  it('does not ask a local tier for a region', async () => {
    const messages: string[] = [];
    const { ask } = scriptedPrompts([
      'y',
      'archive',
      'local',
      '/var/preflight/archive',
      'safe',
      'last',
    ]);
    const select = ask.select.bind(ask);
    const choice = await askForTier(
      { ...ask, select: (q) => (messages.push(q.message), select(q)) },
      noPrint,
    );

    expect(messages.some((m) => m.startsWith('Tier region'))).toBe(false);
    expect(choice?.tier.destination).not.toHaveProperty('collectorHost');
  });

  it('says the gauges carry developer, session and repo identifiers', async () => {
    const messages: string[] = [];
    const { ask } = scriptedPrompts([...NR_HEAD, '/usr/local/libexec/team-key', ...NR_TAIL]);
    const confirm = ask.confirm.bind(ask);
    await askForTier({ ...ask, confirm: (q) => (messages.push(q.message), confirm(q)) }, noPrint);

    expect(messages.find((m) => m.startsWith('Send this tier'))).toContain('session_id');
  });
});
