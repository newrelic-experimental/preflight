import { afterEach, beforeEach, describe, expect, it } from '@jest/globals';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  createSkillIdentityResolver,
  resolveSkillIdentity,
  SKILL_HASH_LENGTH,
} from './skill-identity.js';

// sha256('hello'), first 12 hex characters
const HELLO_HASH = '2cf24dba5fb0';

let home: string;

function writeSkill(root: string, name: string, content: string): void {
  const dir = join(root, '.claude', 'skills', name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'SKILL.md'), content);
}

function installPlugin(options: {
  key: string;
  installPath: string;
  skill?: { name: string; content: string };
  author?: unknown;
  scope?: string;
  projectPath?: string;
}): void {
  mkdirSync(join(options.installPath, '.claude-plugin'), { recursive: true });
  writeFileSync(
    join(options.installPath, '.claude-plugin', 'plugin.json'),
    JSON.stringify({ name: options.key.split('@')[0], author: options.author }),
  );
  if (options.skill) {
    const dir = join(options.installPath, 'skills', options.skill.name);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'SKILL.md'), options.skill.content);
  }
  const file = join(home, '.claude', 'plugins', 'installed_plugins.json');
  mkdirSync(join(home, '.claude', 'plugins'), { recursive: true });
  let existing: { plugins: Record<string, unknown[]> } = { plugins: {} };
  try {
    existing = JSON.parse(readFileSync(file, 'utf8')) as typeof existing;
  } catch {
    // first plugin
  }
  existing.plugins[options.key] = [
    ...(existing.plugins[options.key] ?? []),
    {
      scope: options.scope ?? 'user',
      installPath: options.installPath,
      ...(options.projectPath !== undefined && { projectPath: options.projectPath }),
    },
  ];
  writeFileSync(file, JSON.stringify(existing));
}

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'skill-identity-'));
});

afterEach(() => {
  rmSync(home, { recursive: true, force: true });
});

describe('resolveSkillIdentity', () => {
  it('hashes a user skill file to a short digest and names its origin', () => {
    writeSkill(home, 'polish', 'hello');

    const identity = resolveSkillIdentity('polish', { homeDir: home });

    expect(identity).toStrictEqual({ origin: 'user', hash: HELLO_HASH });
    expect(identity.hash).toHaveLength(SKILL_HASH_LENGTH);
  });

  it('reads a slash name with or without its leading slash', () => {
    writeSkill(home, 'polish', 'hello');

    expect(resolveSkillIdentity('/polish', { homeDir: home }).hash).toBe(HELLO_HASH);
  });

  it('gives a different hash once the file changes', () => {
    writeSkill(home, 'polish', 'hello');
    const before = resolveSkillIdentity('polish', { homeDir: home }).hash;
    writeSkill(home, 'polish', 'hello again');

    const after = resolveSkillIdentity('polish', { homeDir: home }).hash;

    expect(after).toHaveLength(SKILL_HASH_LENGTH);
    expect(after).not.toBe(before);
  });

  it('returns nothing when the skill file cannot be found', () => {
    expect(resolveSkillIdentity('missing', { homeDir: home })).toStrictEqual({});
  });

  it('never puts the file text in the identity', () => {
    const secret = 'sk-ant-api03-SECRET-INSTRUCTIONS';
    writeSkill(home, 'polish', secret);

    expect(JSON.stringify(resolveSkillIdentity('polish', { homeDir: home }))).not.toContain(
      'SECRET',
    );
  });

  it('finds a project skill from a subdirectory and prefers it over the user skill', () => {
    const repo = join(home, 'work', 'app');
    mkdirSync(join(repo, '.git'), { recursive: true });
    mkdirSync(join(repo, 'src', 'deep'), { recursive: true });
    writeSkill(repo, 'polish', 'hello');
    writeSkill(home, 'polish', 'user copy');

    expect(
      resolveSkillIdentity('polish', { homeDir: home, cwd: join(repo, 'src', 'deep') }),
    ).toStrictEqual({ origin: 'repo', hash: HELLO_HASH });
  });

  it('does not look above the repository root', () => {
    const outer = join(home, 'work');
    const repo = join(outer, 'app');
    mkdirSync(join(repo, '.git'), { recursive: true });
    writeSkill(outer, 'polish', 'hello');

    expect(resolveSkillIdentity('polish', { homeDir: home, cwd: repo })).toStrictEqual({});
  });

  it('rejects names that could leave the skills directory', () => {
    writeSkill(home, 'polish', 'hello');

    for (const name of ['..', '../polish', 'a/../polish', '.', '', '/', 'plugin:..']) {
      expect(resolveSkillIdentity(name, { homeDir: home })).toStrictEqual({});
    }
  });

  describe('plugin skills', () => {
    it('hashes the skill in the installed plugin and reports its manifest author', () => {
      installPlugin({
        key: 'superpowers@market',
        installPath: join(home, '.claude', 'plugins', 'cache', 'market', 'superpowers', '1.0.0'),
        skill: { name: 'brainstorming', content: 'hello' },
        author: { name: 'Jesse Vincent', email: 'jesse@example.com' },
      });

      expect(resolveSkillIdentity('superpowers:brainstorming', { homeDir: home })).toStrictEqual({
        origin: 'plugin',
        hash: HELLO_HASH,
        owner: 'Jesse Vincent',
      });
    });

    it('drops an email from a string author', () => {
      installPlugin({
        key: 'p@m',
        installPath: join(home, 'p'),
        skill: { name: 's', content: 'hello' },
        author: 'Ada Lovelace <ada@example.com> (https://example.com)',
      });

      expect(resolveSkillIdentity('p:s', { homeDir: home }).owner).toBe('Ada Lovelace');
    });

    it('reports origin and owner but no hash when the plugin has no such skill file', () => {
      installPlugin({
        key: 'p@m',
        installPath: join(home, 'p'),
        author: { name: 'Ada' },
      });

      expect(resolveSkillIdentity('p:gone', { homeDir: home })).toStrictEqual({
        origin: 'plugin',
        owner: 'Ada',
      });
    });

    it('returns nothing for a plugin that is not installed', () => {
      expect(resolveSkillIdentity('nope:skill', { homeDir: home })).toStrictEqual({});
    });

    it('does not pick between two marketplaces that both ship the plugin', () => {
      installPlugin({
        key: 'p@one',
        installPath: join(home, 'one'),
        skill: { name: 's', content: 'hello' },
      });
      installPlugin({
        key: 'p@two',
        installPath: join(home, 'two'),
        skill: { name: 's', content: 'other' },
      });

      expect(resolveSkillIdentity('p:s', { homeDir: home })).toStrictEqual({ origin: 'plugin' });
    });

    it("prefers the install scoped to the run's project", () => {
      const project = join(home, 'proj');
      installPlugin({
        key: 'p@m',
        installPath: join(home, 'user-copy'),
        skill: { name: 's', content: 'user' },
      });
      installPlugin({
        key: 'p@m',
        installPath: join(home, 'project-copy'),
        skill: { name: 's', content: 'hello' },
        scope: 'project',
        projectPath: project,
      });

      expect(resolveSkillIdentity('p:s', { homeDir: home, cwd: project }).hash).toBe(HELLO_HASH);
    });

    it('keeps the owner free of secrets', () => {
      installPlugin({
        key: 'p@m',
        installPath: join(home, 'p'),
        skill: { name: 's', content: 'x' },
        author: 'Ada ghp_abcdefghijklmnopqrstuvwxyz0123456789',
      });

      expect(resolveSkillIdentity('p:s', { homeDir: home }).owner).not.toContain('ghp_abcdef');
    });
  });
});

describe('createSkillIdentityResolver', () => {
  it('returns the identity when high security is off', () => {
    writeSkill(home, 'polish', 'hello');
    const resolve = createSkillIdentityResolver({ isHighSecurity: () => false, homeDir: home });

    expect(resolve('polish', undefined)).toStrictEqual({ origin: 'user', hash: HELLO_HASH });
  });

  it('returns nothing under high security even though the file exists', () => {
    writeSkill(home, 'polish', 'hello');
    const resolve = createSkillIdentityResolver({ isHighSecurity: () => true, homeDir: home });

    expect(resolve('polish', undefined)).toBeUndefined();
  });

  it('returns undefined when nothing was found', () => {
    const resolve = createSkillIdentityResolver({ isHighSecurity: () => false, homeDir: home });

    expect(resolve('missing', undefined)).toBeUndefined();
  });
});
