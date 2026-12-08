import { chmodSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';

import { loadMcpConfig } from './config.js';
import { PERSONAL_ONLY_EVENT_TYPES, WILDCARD_EVENT_TYPE } from './transport/tier-types.js';

const EXAMPLES_DIR = resolve(__dirname, '..', 'examples', 'tiers');
const EXAMPLE_FILES = readdirSync(EXAMPLES_DIR)
  .filter((f) => f.endsWith('.json'))
  .sort();

const HELPER_PATH = /\/usr\/local\/libexec\/nr-preflight-key[\w-]*/g;

let work: string;

/**
 * Loads an example through the real config loader. Each helper path is pointed
 * at a throwaway script that prints a fake key, so the license key commands run
 * without touching the machine.
 */
function load(file: string) {
  const helper = join(work, 'fake-key-helper');
  const text = readFileSync(join(EXAMPLES_DIR, file), 'utf-8').replace(HELPER_PATH, helper);
  const path = join(work, file);
  writeFileSync(path, text);
  return loadMcpConfig({ config: path });
}

describe('example tier configs', () => {
  beforeEach(() => {
    work = mkdtempSync(join(tmpdir(), 'preflight-examples-'));
    const helper = join(work, 'fake-key-helper');
    writeFileSync(helper, '#!/bin/sh\nprintf "%s" "0123456789abcdef0123456789abcdef01234567"\n');
    chmodSync(helper, 0o755);
    jest.spyOn(console, 'error').mockImplementation(() => undefined);
  });

  afterEach(() => {
    jest.restoreAllMocks();
    rmSync(work, { recursive: true, force: true });
  });

  it('ships the three documented topologies', () => {
    expect(EXAMPLE_FILES).toEqual([
      'enterprise-it-managed.json',
      'small-team.json',
      'solo-dev.json',
    ]);
  });

  it.each(EXAMPLE_FILES)('%s loads through loadMcpConfig', (file) => {
    expect(load(file).mode).toBeDefined();
  });

  it('solo-dev stays local with no tiers', () => {
    const config = load('solo-dev.json');
    expect(config.mode).toBe('local');
    expect(config.tiers).toEqual([]);
  });

  it('small-team sends to one shared account without a tiers array', () => {
    const config = load('small-team.json');
    expect(config.mode).toBe('cloud');
    expect(config.teamId).toBe('platform');
    expect(config.tiers).toHaveLength(1);
    expect(config.tiers[0].name).toBe('default');
  });

  it('enterprise-it-managed keeps the developer own account primary and mixes nr and local', () => {
    const config = load('enterprise-it-managed.json');
    expect(config.tiers.map((t) => [t.name, t.destination.type])).toEqual([
      ['default', 'nr'],
      ['team', 'nr'],
      ['org-archive', 'local'],
    ]);
  });

  it('enterprise-it-managed sends only safe-shared event types to shared tiers', () => {
    const shared = load('enterprise-it-managed.json').tiers.filter((t) => t.name !== 'default');
    const risky = new Set<string>([...PERSONAL_ONLY_EVENT_TYPES, WILDCARD_EVENT_TYPE]);
    for (const tier of shared) {
      expect(tier.eventTypes.filter((e) => risky.has(e))).toEqual([]);
    }
  });

  it('every example parses as plain JSON with no placeholder license key', () => {
    for (const file of EXAMPLE_FILES) {
      const text = readFileSync(join(EXAMPLES_DIR, file), 'utf-8');
      expect(() => JSON.parse(text)).not.toThrow();
      expect(text).not.toMatch(/"licenseKey"\s*:/);
    }
  });
});
