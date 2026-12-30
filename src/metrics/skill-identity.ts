import { createHash } from 'node:crypto';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { parseDocument } from 'yaml';

import { canonicalPlatformName } from '../platforms/platform-names.js';
import { redactSecrets } from '../redaction-patterns.js';

/** Where a skill's file lives: a plugin's install, the project's `.claude/skills`, or `~/.claude/skills`. */
export type SkillOrigin = 'plugin' | 'repo' | 'user';

/**
 * What Preflight can say about the skill file a run loaded. Every field is
 * absent when it could not be established; none is ever guessed.
 */
export interface SkillIdentity {
  /** First `SKILL_HASH_LENGTH` hex characters of the SHA-256 of the file's bytes. */
  readonly hash?: string;
  readonly origin?: SkillOrigin;
  /**
   * `metadata.author` from the skill file's frontmatter, else (for a plugin
   * skill) the plugin manifest's `author`, cleaned by `cleanOwner`.
   */
  readonly owner?: string;
}

export const SKILL_HASH_LENGTH = 12;
const MAX_SKILL_FILE_BYTES = 1024 * 1024;
const MAX_OWNER_LENGTH = 100;
/** Letters, digits, spaces and the punctuation a personal or organization name uses. */
const OWNER_CHARS = /^[\p{L}\p{N} .,'_-]$/u;
const SKILL_SEGMENT = /^[A-Za-z0-9_][A-Za-z0-9_.-]*$/;

export interface SkillIdentityOptions {
  /** The working directory the hook reported for the run. Project skills need it. */
  readonly cwd?: string;
  /** Overrides the home directory, for tests. */
  readonly homeDir?: string;
}

interface InstalledPluginEntry {
  readonly scope?: unknown;
  readonly installPath?: unknown;
  readonly projectPath?: unknown;
}

/** Splits a skill name as the hook reports it: `skill`, `plugin:skill`, with a leading `/` already removed or not. */
function parseSkillName(raw: string): { plugin?: string; skill: string } | null {
  const name = raw.startsWith('/') ? raw.slice(1) : raw;
  const parts = name.split(':');
  const skill = parts[parts.length - 1] ?? '';
  const plugin = parts.length > 1 ? parts[0] : undefined;
  if (!SKILL_SEGMENT.test(skill)) return null;
  if (plugin !== undefined && !SKILL_SEGMENT.test(plugin)) return null;
  return plugin === undefined ? { skill } : { plugin, skill };
}

/** The leading `---` block of a `SKILL.md`, without its fences. */
const FRONTMATTER = /^\uFEFF?---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/;

/**
 * Frontmatter longer than this is not parsed. Real frontmatter is well under
 * 1 KB, and yaml's duplicate-key check grows with the square of the key count,
 * so an uncapped block within the 1 MB file cap could take over a minute.
 */
const MAX_FRONTMATTER_CHARS = 16 * 1024;

/**
 * `metadata.author` from the frontmatter. The Agent Skills spec makes
 * `metadata` a string-to-string map, so a missing or oversized block, invalid
 * YAML or a non-string `author` gives none.
 */
function metadataAuthor(text: string): string | undefined {
  const block = FRONTMATTER.exec(text)?.[1];
  if (block === undefined || block.length > MAX_FRONTMATTER_CHARS) return undefined;
  try {
    const doc = parseDocument(block);
    if (doc.errors.length > 0) return undefined;
    // Maps, not objects: an object would stringify a collection key, and yaml
    // reports that through process.emitWarning with the key's text.
    const data: unknown = doc.toJS({ mapAsMap: true });
    const metadata = data instanceof Map ? (data.get('metadata') as unknown) : undefined;
    const author = metadata instanceof Map ? (metadata.get('author') as unknown) : undefined;
    return typeof author === 'string' ? cleanOwner(author) : undefined;
  } catch {
    return undefined;
  }
}

/** Hashes a skill file and reads its owner from the same bytes. */
function readSkillFile(path: string): { hash: string; owner?: string } | undefined {
  try {
    const stat = statSync(path);
    if (!stat.isFile() || stat.size > MAX_SKILL_FILE_BYTES) return undefined;
    const bytes = readFileSync(path);
    const hash = createHash('sha256').update(bytes).digest('hex').slice(0, SKILL_HASH_LENGTH);
    const owner = metadataAuthor(bytes.toString('utf8'));
    return { hash, ...(owner !== undefined && { owner }) };
  } catch {
    return undefined;
  }
}

function readJson(path: string): unknown {
  try {
    return JSON.parse(readFileSync(path, 'utf8')) as unknown;
  } catch {
    return undefined;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** The plugin entry the run used: a project-scoped install for this cwd, else the user's, else the only one. */
function pickInstall(
  entries: readonly InstalledPluginEntry[],
  cwd: string | undefined,
): string | null {
  const paths = entries.filter(
    (e): e is InstalledPluginEntry & { installPath: string } =>
      typeof e.installPath === 'string' && isAbsolute(e.installPath),
  );
  const forProject = paths.find((e) => cwd !== undefined && e.projectPath === cwd);
  if (forProject) return forProject.installPath;
  const user = paths.filter((e) => e.scope === 'user');
  if (user.length === 1) return user[0].installPath;
  if (paths.length === 1) return paths[0].installPath;
  return null;
}

/** Drops `<...>` and `(...)` groups; an unclosed group drops the rest of the text. */
function withoutBracketed(text: string): string {
  let depth = 0;
  let out = '';
  for (const ch of text) {
    if (ch === '<' || ch === '(') depth++;
    else if ((ch === '>' || ch === ')') && depth > 0) depth--;
    else if (depth === 0) out += ch;
  }
  return out;
}

function cleanOwner(author: unknown): string | undefined {
  const raw = typeof author === 'string' ? author : isRecord(author) ? author.name : undefined;
  if (typeof raw !== 'string') return undefined;
  const bare = withoutBracketed(raw);
  // An address or link left in the name is contact detail, and redaction has no pattern for either.
  if (bare.includes('@') || bare.includes('://')) return undefined;
  const name = redactSecrets([...bare].filter((ch) => OWNER_CHARS.test(ch)).join(''))
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, MAX_OWNER_LENGTH);
  return name.length > 0 ? name : undefined;
}

function resolvePluginSkill(
  plugin: string,
  skill: string,
  home: string,
  cwd: string | undefined,
): SkillIdentity {
  const installed = readJson(join(home, '.claude', 'plugins', 'installed_plugins.json'));
  const plugins = isRecord(installed) && isRecord(installed.plugins) ? installed.plugins : {};
  const keys = Object.keys(plugins).filter((key) => key.split('@')[0] === plugin);
  if (keys.length === 0) return {};
  if (keys.length > 1) return { origin: 'plugin' };
  const entries = plugins[keys[0]];
  const installPath = Array.isArray(entries) ? pickInstall(entries.filter(isRecord), cwd) : null;
  if (installPath === null) return { origin: 'plugin' };
  const file = readSkillFile(join(installPath, 'skills', skill, 'SKILL.md'));
  // The skill's own author names the skill; the manifest's names the whole bundle.
  if (file?.owner !== undefined) return { origin: 'plugin', ...file };
  const manifest = readJson(join(installPath, '.claude-plugin', 'plugin.json'));
  const owner = isRecord(manifest) ? cleanOwner(manifest.author) : undefined;
  return {
    origin: 'plugin',
    ...file,
    ...(owner !== undefined && { owner }),
  };
}

/**
 * Directories from `cwd` up to the repository root (the first with a `.git`).
 * Outside any repository, or when the walk would reach `home` or the filesystem
 * root first, only `cwd` itself counts, so an unrelated ancestor's skill is
 * never labelled `repo`.
 */
function projectDirs(cwd: string, home: string): string[] {
  const start = resolve(cwd);
  const dirs: string[] = [];
  let dir = start;
  for (;;) {
    if (dir === home) break;
    dirs.push(dir);
    if (existsSync(join(dir, '.git'))) return dirs;
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return start === home ? [] : [start];
}

/**
 * Finds the `SKILL.md` a skill run loaded, hashes it and reads its owner. A
 * bare name is looked for in `~/.claude/skills`, then the project's
 * `.claude/skills` from the repository root down to `cwd`, the order Claude
 * Code resolves a shared name; `plugin:skill` is looked for in that plugin's
 * install directory from `~/.claude/plugins/installed_plugins.json`. Nothing
 * found gives an empty identity. Reads only the file and the two JSON
 * manifests. The only file text it returns is the frontmatter's
 * `metadata.author`, after `cleanOwner`; it never logs any.
 */
export function resolveSkillIdentity(
  rawName: string,
  options: SkillIdentityOptions = {},
): SkillIdentity {
  const parsed = parseSkillName(rawName);
  if (!parsed) return {};
  const home = options.homeDir ?? homedir();
  if (parsed.plugin !== undefined) {
    return resolvePluginSkill(parsed.plugin, parsed.skill, home, options.cwd);
  }
  // Claude Code runs the personal skill over a project one, and the repository
  // root's over a nested one, when they share a name.
  const roots: { origin: SkillOrigin; dir: string }[] = [
    { origin: 'user', dir: home },
    ...(options.cwd !== undefined && isAbsolute(options.cwd)
      ? projectDirs(options.cwd, home)
          .reverse()
          .map((dir) => ({ origin: 'repo' as const, dir }))
      : []),
  ];
  for (const { origin, dir } of roots) {
    const file = readSkillFile(join(dir, '.claude', 'skills', parsed.skill, 'SKILL.md'));
    if (file !== undefined) return { origin, ...file };
  }
  return {};
}

/**
 * The resolver the server uses. Under `highSecurity` it reads nothing, so the
 * run carries no identity; otherwise it hashes the skill file and reads its
 * owner even when `recordContent` is off, since the digest cannot reveal the
 * file's text and the owner is a cleaned name, like a plugin manifest's.
 */
export function createSkillIdentityResolver(options: {
  readonly isHighSecurity: () => boolean;
  readonly homeDir?: string;
}): (name: string, cwd: string | undefined, platform?: string) => SkillIdentity | undefined {
  return (name, cwd, platform) => {
    if (options.isHighSecurity()) return undefined;
    // The lookup follows Claude Code's skill directories. GitHub Copilot loads
    // skills from its own (`.github/skills`, `~/.copilot/skills`, ...), so a
    // same-named Claude skill would give its run the wrong hash. Kiro loads
    // from `.kiro/skills` and `~/.kiro/skills` (kiro.dev/docs/skills/), so the
    // same applies to it.
    const canonical = canonicalPlatformName(platform);
    if (canonical !== undefined && (canonical.startsWith('copilot') || canonical === 'kiro')) {
      return undefined;
    }
    const identity = resolveSkillIdentity(name, {
      ...(cwd !== undefined && { cwd }),
      ...(options.homeDir !== undefined && { homeDir: options.homeDir }),
    });
    return identity.hash === undefined && identity.origin === undefined ? undefined : identity;
  };
}

/**
 * Whether the skill file must stay unread: high security is on, or config has
 * not loaded yet so it is not known to be off.
 */
export function skillIdentityBlocked(
  config: { readonly highSecurity: boolean } | undefined,
): boolean {
  return config?.highSecurity !== false;
}
