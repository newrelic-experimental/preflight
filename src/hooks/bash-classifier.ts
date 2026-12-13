/**
 * Coarse Bash command classifier.
 *
 * Bash is polymorphic: every shell invocation arrives as a single opaque
 * `command` string, which makes downstream metrics blind to the difference
 * between `git status` and `rm -rf node_modules`. This classifier turns the
 * command into a small fixed set of categories so trackers, dashboards, and
 * the audit trail can reason at the right granularity without trying to
 * fully parse shell.
 *
 * Heuristic, not exact: pipelines, env-var prefixes, and `sudo` are stripped;
 * the leading argv0 of the first command segment is matched against a lookup
 * table. Anything we don't recognise falls into 'shell-other'.
 */

export type BashCategory =
  | 'git'
  | 'package-manager' // npm/yarn/pnpm/pip/cargo/go-mod/bundle/gem/poetry/uv
  | 'test-runner' // jest/pytest/vitest/mocha/cargo-test/go-test/rspec
  | 'build' // tsc/webpack/vite/cargo-build/make/gradle/mvn/go-build
  | 'container' // docker/podman/kubectl/helm/k9s/oc
  | 'network' // curl/wget/http/nc/ssh/scp/rsync/ftp/sftp
  | 'fs-op' // ls/cat/cp/mv/rm/mkdir/touch/find/chmod/chown/tar/zip
  | 'search' // grep/rg/ag/ack/sed/awk
  | 'custom-script' // ./foo, bash foo.sh, sh foo.sh, python foo.py, node foo.js
  | 'shell-other'; // fallback

export interface BashClassification {
  readonly category: BashCategory;
  /** The resolved leading argv0 (after sudo / env stripping). Empty for blank input. */
  readonly leading: string;
  /** True for rm -rf, dd, mkfs, drop database, redirect to /dev/sd*, force-push, etc. */
  readonly isDestructive: boolean;
  /** True when the leading command is a network client (curl/wget/ssh/...). */
  readonly isNetwork: boolean;
}

// ---------------------------------------------------------------------------
// Lookup tables
// ---------------------------------------------------------------------------

const GIT_COMMANDS = new Set(['git', 'gh', 'gitk', 'tig']);

const PACKAGE_MANAGERS = new Set([
  'npm',
  'yarn',
  'pnpm',
  'bun',
  'pip',
  'pip3',
  'pipx',
  'poetry',
  'uv',
  'cargo',
  'gem',
  'bundle',
  'bundler',
  'composer',
  'brew',
  'apt',
  'apt-get',
  'yum',
  'dnf',
  'apk',
]);

const TEST_RUNNERS = new Set([
  'jest',
  'vitest',
  'mocha',
  'pytest',
  'rspec',
  'phpunit',
  'tap',
  'ava',
  'cypress',
  'playwright',
  'karma',
  'tox',
  'nose',
  'nose2',
  'unittest',
  'busted',
  'ginkgo',
]);

const BUILD_TOOLS = new Set([
  'tsc',
  'webpack',
  'vite',
  'rollup',
  'esbuild',
  'parcel',
  'turbo',
  'nx',
  'make',
  'gmake',
  'cmake',
  'ninja',
  'gradle',
  'gradlew',
  'mvn',
  'sbt',
  'ant',
  'rake',
  'meson',
  'bazel',
  'buck',
  'pants',
  'swc',
  'babel',
]);

const CONTAINER_TOOLS = new Set([
  'docker',
  'podman',
  'docker-compose',
  'podman-compose',
  'kubectl',
  'oc',
  'helm',
  'k9s',
  'kustomize',
  'kind',
  'minikube',
  'skaffold',
  'buildah',
  'crictl',
]);

const NETWORK_TOOLS = new Set([
  'curl',
  'wget',
  'http',
  'httpie',
  'xh',
  'nc',
  'ncat',
  'ssh',
  'scp',
  'sftp',
  'rsync',
  'ftp',
  'telnet',
  'mosh',
]);

const FS_OPS = new Set([
  'ls',
  'cat',
  'cp',
  'mv',
  'rm',
  'rmdir',
  'mkdir',
  'touch',
  'find',
  'chmod',
  'chown',
  'chgrp',
  'tar',
  'zip',
  'unzip',
  'gzip',
  'gunzip',
  'bzip2',
  'xz',
  'tree',
  'ln',
  'stat',
  'du',
  'df',
  'pwd',
  'realpath',
  'readlink',
  'basename',
  'dirname',
]);

const SEARCH_TOOLS = new Set(['grep', 'rg', 'ag', 'ack', 'sed', 'awk', 'fzf']);

const SCRIPT_INTERPRETERS = new Set([
  'bash',
  'sh',
  'zsh',
  'ksh',
  'fish',
  'dash',
  'python',
  'python3',
  'python2',
  'node',
  'deno',
  'ruby',
  'perl',
  'php',
  'lua',
  'tsx',
  'ts-node',
]);

// ---------------------------------------------------------------------------
// Patterns
// ---------------------------------------------------------------------------

// Destructive: rm with any recursive flag, force-pushes, hard resets, dd,
// mkfs, drop/truncate, chmod 777, redirects to raw block devices,
// pipe-to-shell remote execution.
//
// rm-recursive: any flag bundle that includes `r` or `R` (alone, or combined
// with v / i / f / etc.), or the long-form `--recursive`. We only flag rm
// when the recursive flag is present — plain `rm foo.txt` is not destructive.
const DESTRUCTIVE_PATTERNS: readonly RegExp[] = [
  /\brm\s+(?:-[a-zA-Z]*[rR][a-zA-Z]*\b|--recursive\b)/,
  // git push --force / -f, but NOT --force-with-lease / --force-if-includes
  // (which are the recommended *safe* forms). Match the force token anywhere
  // in the invocation, not just immediately after `push`.
  /\bgit\s+push\b(?=.*\s(?:--force(?!-(?:with-lease|if-includes))\b|-f\b))/i,
  /\bgit\s+reset\s+--hard\b/i,
  // git clean only deletes with -f/--force (clean.requireForce defaults to true);
  // -n/--dry-run and bare `git clean` are safe and stay unflagged.
  /\bgit\s+clean\b(?=.*\s(?:-[a-zA-Z]*f[a-zA-Z]*|--force)\b)/i,
  /\bfind\b.*\s-delete\b/i,
  /\bdd\s+if=/i,
  /\bmkfs(?:\.\w+)?\b/i,
  /\bshred\b/i,
  /\b(?:DROP|TRUNCATE)\s+(?:TABLE|DATABASE|SCHEMA)\b/i,
  /\bDELETE\s+FROM\b/i,
  /\bchmod\s+777\b/,
  />\s*\/dev\/sd[a-z]/,
  /\b(?:curl|wget)\b.*\|\s*(?:\/[^\s]*\/)?(?:ba|z|k|da|fi|tc|c)?sh\b/i,
  /\b(?:curl|wget)\b.*\|\s*(?:\/[^\s]*\/)?(?:node|python3?|perl|ruby)\b/i,
];

type LexState = 'none' | 'single' | 'double' | 'ansi-c' | 'comment';
type Heredoc = { delimiter: string; stripTabs: boolean; quoted: boolean };

const CLOSED_BY: Record<Exclude<LexState, 'none'>, string> = {
  single: "'",
  double: '"',
  'ansi-c': "'",
  comment: '\n',
};
// Inside double quotes bash escapes only ` $ " \ and newline, but treating every
// `\x` as a pair masks the same characters, since only `"` can close the quote.
const ESCAPES_IN: ReadonlySet<LexState> = new Set(['none', 'double', 'ansi-c']);
const METACHAR = /[\s;&|(]/;
const HEREDOC_OPERATOR = /(?<!<)<<(-?)[ \t]*/y;
const WORD_END = /[\s;&|()<>]/;
const LINE_CONTINUES = /(?<!\\)(?:\\\\)*\\$/;
const COMMAND_END = /[;&|()\n]/;
// A separator, then reserved words and `NAME=value` assignments that can precede a
// command. The value excludes separators so each match stays inside one command.
const COMMAND_START = String.raw`(?:^|[;&|(\n])[ \t]*(?:(?:if|elif|then|else|do|while|until|time|!|\{)[ \t]+)*(?:[A-Za-z_]\w*=[^\s;&|()]*[ \t]+)*`;
const NESTED_SCRIPT = new RegExp(
  String.raw`(${COMMAND_START})(?:(?:command|builtin)[ \t]+)*(?:(eval)|(?:[^\s;&|()]*/)?(?:ba|z|da)?sh[ \t]+-[a-zA-Z]*c[a-zA-Z]*)`,
  'g',
);
const BRACE_COMMAND = new RegExp(String.raw`(${COMMAND_START})\{([^\s{},]*,[^\s{}]*)\}`, 'g');
const MAX_NESTED_SCRIPTS = 3;

function stateOpenedAt(command: string, i: number, atWordStart: boolean): LexState {
  const ch = command[i];
  if (ch === "'") return 'single';
  if (ch === '"') return 'double';
  if (ch === '$' && command[i + 1] === "'") return 'ansi-c';
  if (ch === '#' && atWordStart) return 'comment';
  return 'none';
}

// The delimiter is the next shell word with its quotes and backslashes removed.
// Any quoting makes the body literal. An unterminated quote is not a heredoc.
function readHeredocWord(
  command: string,
  start: number,
): { delimiter: string; quoted: boolean } | undefined {
  let delimiter = '';
  let quoted = false;
  let i = start;
  while (i < command.length && !WORD_END.test(command[i]!)) {
    const ch = command[i]!;
    if (ch === '\\') {
      if (i + 1 >= command.length) return undefined;
      delimiter += command[i + 1];
      i += 2;
    } else if (ch === "'" || ch === '"' || (ch === '$' && command[i + 1] === "'")) {
      const open = ch === '$' ? i + 1 : i;
      const close = command.indexOf(command[open]!, open + 1);
      if (close === -1) return undefined;
      delimiter += command.slice(open + 1, close);
      i = close + 1;
    } else {
      delimiter += ch;
      i++;
      continue;
    }
    quoted = true;
  }
  return i === start ? undefined : { delimiter, quoted };
}

function heredocBodiesEnd(command: string, start: number, heredocs: readonly Heredoc[]): number {
  let i = start;
  for (const { delimiter, stripTabs, quoted } of heredocs) {
    let line = '';
    while (i < command.length) {
      const eol = command.indexOf('\n', i);
      const end = eol === -1 ? command.length : eol;
      const segment = command.slice(i, end);
      i = eol === -1 ? end : eol + 1;
      if (!quoted && LINE_CONTINUES.test(segment)) {
        line += segment.slice(0, -1);
        continue;
      }
      line += segment;
      if ((stripTabs ? line.replace(/^\t+/, '') : line) === delimiter) break;
      line = '';
    }
  }
  return i;
}

interface Lexed {
  readonly masked: string;
  readonly kept: readonly (string | null)[];
}

// Replace quoted regions and `#` comments with spaces so destructive-pattern
// matching can't be fooled by quoted arguments (`git commit -m "rm -rf old"`)
// and an apostrophe in a comment can't open a quote. Outside single quotes a
// backslash escapes the next character, and an escaped character never opens
// a quote or a comment. Heredoc bodies are left unmasked: they are data, but an
// unquoted body still runs its `$(...)` substitutions. `kept[i]` is what
// `command[i]` adds to its word after quote removal: `null` for code outside any
// word (blanks, operators, comments, heredoc bodies), `''` for a removed quote or
// backslash, and otherwise the characters it contributes.
export function lex(command: string): Lexed {
  let masked = '';
  const kept: (string | null)[] = [];
  const emit = (shown: string, keep: string | null): void => {
    masked += shown;
    kept.push(keep);
  };
  const emitCode = (end: number): void => {
    for (; i < end; i++) emit(command[i]!, null);
  };
  let state: LexState = 'none';
  let atWordStart = true;
  const heredocs: Heredoc[] = [];
  const parens: ('substitution' | 'group')[] = [];
  let i = 0;
  while (i < command.length) {
    const ch = command[i]!;
    if (ch === '\\' && ESCAPES_IN.has(state)) {
      const escaped = command[i + 1];
      emit(
        state === 'none' ? ch : ' ',
        state === 'double' && !'$`"\\\n'.includes(escaped ?? '') ? ch : '',
      );
      if (escaped !== undefined)
        emit(state === 'none' ? escaped : ' ', escaped === '\n' ? '' : escaped);
      i += 2;
      atWordStart = false;
      continue;
    }
    if (state === 'none') {
      HEREDOC_OPERATOR.lastIndex = i;
      const operator = HEREDOC_OPERATOR.exec(command);
      const word = operator && readHeredocWord(command, i + operator[0].length);
      if (operator && word) {
        heredocs.push({
          delimiter: word.delimiter,
          stripTabs: operator[1] === '-',
          quoted: word.quoted,
        });
        emitCode(i + operator[0].length);
        atWordStart = false;
        continue;
      }
      state = stateOpenedAt(command, i, atWordStart);
      if (state === 'ansi-c') {
        emit(' ', '');
        i++;
      }
      if (state !== 'none') {
        emit(' ', '');
        i++;
        atWordStart = false;
        continue;
      }
      if (ch === '$' && command[i + 1] === '(') {
        parens.push('substitution');
        emit('$', '$');
        emit('(', null);
        i += 2;
        atWordStart = true;
        continue;
      }
      if (ch === '(') parens.push('group');
      emit(ch, WORD_END.test(ch) ? null : ch);
      i++;
      atWordStart = ch === ')' ? parens.pop() !== 'substitution' : METACHAR.test(ch);
      if (ch === '\n' && heredocs.length > 0) {
        emitCode(heredocBodiesEnd(command, i, heredocs));
        heredocs.length = 0;
      }
      continue;
    }
    if (ch === CLOSED_BY[state]) {
      if (state !== 'comment') {
        emit(' ', '');
        i++;
      }
      state = 'none';
      continue;
    }
    emit(' ', state === 'comment' ? null : ch);
    i++;
  }
  return { masked, kept };
}

function wordsFrom({ masked, kept }: Lexed, start: number): string[] {
  const words: string[] = [];
  let word: string | undefined;
  for (let i = start; i < kept.length; i++) {
    const piece = kept[i];
    if (typeof piece === 'string') {
      word = (word ?? '') + piece;
      continue;
    }
    if (word !== undefined) words.push(word);
    word = undefined;
    if (COMMAND_END.test(masked[i]!)) return words;
  }
  if (word !== undefined) words.push(word);
  return words;
}

function isCommandWord(kept: Lexed['kept'], at: number, prefix: string, end: number): boolean {
  return (
    (at === 0 || kept[at] === null) &&
    typeof kept[at + prefix.length] === 'string' &&
    typeof kept[end] !== 'string'
  );
}

function expandCommandBraces({ masked, kept }: Lexed): string {
  return masked.replace(BRACE_COMMAND, (group, prefix: string, body: string, at: number) =>
    isCommandWord(kept, at, prefix, at + group.length) ? prefix + body.replaceAll(',', ' ') : group,
  );
}

function isDestructiveScript(command: string, depth: number): boolean {
  const lexed = lex(command);
  const expanded = expandCommandBraces(lexed);
  if (DESTRUCTIVE_PATTERNS.some((p) => p.test(expanded))) return true;
  for (const match of lexed.masked.matchAll(NESTED_SCRIPT)) {
    const end = match.index + match[0].length;
    if (!isCommandWord(lexed.kept, match.index, match[1]!, end)) continue;
    if (depth >= MAX_NESTED_SCRIPTS) {
      // Past the bound the script is not unquoted. Fail closed on its raw text.
      // Every later match's tail is a suffix of this one, so one test covers them.
      return DESTRUCTIVE_PATTERNS.some((p) => p.test(command.slice(end)));
    }
    const words = wordsFrom(lexed, end);
    const script = match[2] === undefined ? words[0] : words.join(' ');
    if (script !== undefined && isDestructiveScript(script, depth + 1)) return true;
  }
  return false;
}

// Sudo short flags that take a value (-u nobody, -g wheel, etc.).
const SUDO_VALUE_SHORT_FLAG = /^-[ughpUtCr]$/;
// Sudo long flags that take a value when not given as --foo=bar.
const SUDO_VALUE_LONG_FLAGS = new Set([
  '--user',
  '--group',
  '--host',
  '--prompt',
  '--role',
  '--type',
  '--other-user',
  '--close-from',
]);

const SEGMENT_SPLIT_RE = /\|\||&&|;|\|/;

const SCRIPT_EXT_RE = /\.(?:sh|bash|zsh|py|js|mjs|cjs|ts|tsx|rb|pl|php|lua)$/i;

// ---------------------------------------------------------------------------
// Token normalization
// ---------------------------------------------------------------------------

function tokenize(command: string): string[] {
  return command.split(/\s+/).filter((t) => t.length > 0);
}

function stripEnvTokens(tokens: string[]): void {
  let i = 0;
  while (i < tokens.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[i] ?? '')) i++;
  tokens.splice(0, i);
}

function stripSudoTokens(tokens: string[]): void {
  let i = 0;
  while (i < tokens.length && tokens[i] === 'sudo') {
    i++;
    // Consume sudo's own flags (which precede the wrapped command).
    while (i < tokens.length) {
      const flag = tokens[i] ?? '';
      if (!flag.startsWith('-')) break;
      i++;
      const next = tokens[i];
      if (next === undefined || next.startsWith('-')) continue;
      if (SUDO_VALUE_SHORT_FLAG.test(flag) || SUDO_VALUE_LONG_FLAGS.has(flag)) {
        i++;
      }
    }
  }
  tokens.splice(0, i);
}

function firstSegment(command: string): string {
  const idx = command.search(SEGMENT_SPLIT_RE);
  return idx >= 0 ? command.slice(0, idx).trim() : command;
}

// ---------------------------------------------------------------------------
// Sub-classifiers
// ---------------------------------------------------------------------------

/**
 * Package-manager invocations like `npm test`, `yarn run build`, `pnpm lint`
 * should classify as the verb (test-runner / build / etc.), not as
 * 'package-manager'. The package-manager category is for install/audit/etc.
 */
function refinePackageManager(leading: string, tokens: readonly string[]): BashCategory {
  // tokens[0] is the package manager itself; look at the verb that follows.
  const rest = tokens.slice(1).filter((t) => !t.startsWith('-'));
  if (rest.length === 0) return 'package-manager';

  // `npm run X` / `yarn run X` / `pnpm run X` / `bun run X` — peel the 'run'.
  let verbIdx = 0;
  if (rest[0] === 'run' || rest[0] === 'run-script') {
    if (rest.length < 2) return 'package-manager';
    verbIdx = 1;
  }
  const verb = rest[verbIdx]?.toLowerCase();
  if (verb === undefined) return 'package-manager';

  if (verb === 'test' || verb === 'tests' || verb === 't') return 'test-runner';
  if (verb === 'build' || verb === 'compile') return 'build';
  if (verb === 'lint' || verb === 'typecheck' || verb === 'tsc') return 'build';
  if (leading === 'cargo' && verb === 'test') return 'test-runner';
  if (leading === 'cargo' && verb === 'build') return 'build';
  if (leading === 'go' && verb === 'test') return 'test-runner';
  if (leading === 'go' && verb === 'build') return 'build';

  return 'package-manager';
}

function classifyLeading(leading: string, tokens: readonly string[]): BashCategory {
  if (leading.length === 0) return 'shell-other';

  if (GIT_COMMANDS.has(leading)) return 'git';
  if (TEST_RUNNERS.has(leading)) return 'test-runner';
  if (BUILD_TOOLS.has(leading)) return 'build';
  if (CONTAINER_TOOLS.has(leading)) return 'container';
  if (NETWORK_TOOLS.has(leading)) return 'network';
  if (SEARCH_TOOLS.has(leading)) return 'search';
  if (FS_OPS.has(leading)) return 'fs-op';

  // Package managers may be wrapping a sub-command we recognise.
  if (PACKAGE_MANAGERS.has(leading)) return refinePackageManager(leading, tokens);

  // `go test`, `go build`, `cargo test`, `cargo build` — same handling.
  if ((leading === 'go' || leading === 'cargo') && tokens.length >= 2) {
    return refinePackageManager(leading, tokens);
  }

  // `npx jest`, `pnpx jest`, `bunx jest` — the runner is the second token.
  if (leading === 'npx' || leading === 'pnpx' || leading === 'bunx') {
    const next = tokens[1]?.toLowerCase();
    if (next !== undefined) {
      if (TEST_RUNNERS.has(next)) return 'test-runner';
      if (BUILD_TOOLS.has(next)) return 'build';
    }
    return 'package-manager';
  }

  // Script interpreters: `bash foo.sh`, `python foo.py`, `node script.js`.
  if (SCRIPT_INTERPRETERS.has(leading)) return 'custom-script';

  return 'shell-other';
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

export function classifyBash(command: string): BashClassification {
  const trimmed = command.trim();
  if (trimmed.length === 0) {
    return { category: 'shell-other', leading: '', isDestructive: false, isNetwork: false };
  }

  // Destructive check runs against the whole command, not a split segment (so
  // pipe-to-shell patterns survive segment splitting and sudo stripping). Quoted
  // text and comments are masked (so `git commit -m "rm -rf old"` doesn't fire),
  // and eval, sh -c and command-position brace groups are looked into.
  const isDestructive = isDestructiveScript(trimmed, 0);

  const segment = firstSegment(trimmed);
  const tokens = tokenize(segment);

  // sudo can wrap env vars (`sudo FOO=bar cmd`) and env vars can prefix sudo
  // (`FOO=bar sudo cmd`), so we strip env → sudo → env to cover both shapes.
  stripEnvTokens(tokens);
  stripSudoTokens(tokens);
  stripEnvTokens(tokens);

  if (tokens.length === 0) {
    return { category: 'shell-other', leading: '', isDestructive, isNetwork: false };
  }

  const leadingRaw = tokens[0] ?? '';
  // An "explicit script path" is a relative-path invocation or anything with a
  // recognisable script extension — the user wrote it as a path on purpose,
  // so we preserve the full token as the leading.
  const explicitScriptPath =
    leadingRaw.startsWith('./') || leadingRaw.startsWith('../') || SCRIPT_EXT_RE.test(leadingRaw);
  const absolutePath = leadingRaw.startsWith('/');

  const leading = explicitScriptPath ? leadingRaw : (leadingRaw.split('/').pop() ?? leadingRaw);

  let category = classifyLeading(leading.toLowerCase(), tokens);

  // Path-shaped invocations that don't resolve to a known tool are
  // user-authored binaries / scripts.
  if (category === 'shell-other' && (explicitScriptPath || absolutePath)) {
    category = 'custom-script';
  }

  const isNetwork = category === 'network' || NETWORK_TOOLS.has(leading.toLowerCase());

  return { category, leading, isDestructive, isNetwork };
}
