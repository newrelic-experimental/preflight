import {
  readFileSync,
  writeFileSync,
  mkdirSync,
  existsSync,
  renameSync,
  unlinkSync,
  realpathSync,
} from 'node:fs';
import { basename, dirname, resolve, sep } from 'node:path';
import { homedir } from 'node:os';

export function errMsg(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

// Reads and parses a JSON file, throwing on IO errors (EBUSY, EPERM, etc.) and on
// malformed or non-object JSON rather than returning {}. Returns {} only for
// ENOENT (file absent). Use when the file is known to exist and its contents
// must be preserved.
export function readJsonFileStrict(path: string): Record<string, unknown> {
  try {
    const val: unknown = JSON.parse(readFileSync(path, 'utf-8'));
    if (val !== null && typeof val === 'object' && !Array.isArray(val)) {
      return val as Record<string, unknown>;
    }
    throw new SyntaxError(
      `Expected a JSON object but got ${Array.isArray(val) ? 'array' : typeof val}`,
    );
  } catch (err) {
    if (err instanceof SyntaxError) throw err;
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return {};
    throw err;
  }
}

// HOME and the project root fall back to the raw value on any error: it is what the guard
// compared before bases were resolved, so a base that cannot be resolved (a missing or
// unsearchable parent) allows nothing new and does not fail a write that is not under it.
function resolveBase(base: string): string {
  try {
    return realpathSync(base);
  } catch {
    return base;
  }
}

// An explicitly allowed base widens what the guard accepts, so an unknown resolution must
// not pass. ENOENT: the path doesn't exist yet (created on first write), so the raw value is
// all there is. All other errors (EACCES, EPERM) propagate — a permission failure means the
// resolved base is unknown, which would defeat the symlink guard.
function resolveAllowedBase(base: string): string {
  try {
    return realpathSync(base);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return base;
    throw err;
  }
}

export function writeJsonFile(
  path: string,
  data: Record<string, unknown>,
  additionalAllowedBase?: string,
): void {
  const dir = dirname(path);
  if (!existsSync(dir)) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
  }

  // Symlink guard: verify both the resolved parent directory AND the resolved
  // target file path are under HOME, cwd, or an explicitly allowed base (e.g.
  // the Windows home path under /mnt/c/... when writing from WSL).
  const resolvedDir = realpathSync(dir);
  const resolvedPath = existsSync(path) ? realpathSync(path) : resolve(resolvedDir, basename(path));
  // Resolve every base the same way as the target, so a HOME or project root reached
  // through a symlink (macOS /var -> /private/var) still matches the resolved path.
  const home = resolveBase(homedir());
  const cwd = resolveBase(process.cwd());
  const resolvedAllowedBase =
    additionalAllowedBase !== undefined ? resolveAllowedBase(additionalAllowedBase) : undefined;
  const check = (p: string) =>
    p === home ||
    p.startsWith(home + sep) ||
    p === cwd ||
    p.startsWith(cwd + sep) ||
    (resolvedAllowedBase !== undefined &&
      (p === resolvedAllowedBase || p.startsWith(resolvedAllowedBase + sep)));
  if (!check(resolvedDir) || !check(resolvedPath)) {
    throw new Error(`Refusing to write outside HOME or project root: ${resolvedPath}`);
  }

  const tmp = path + '.tmp';
  try {
    writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n', { mode: 0o600 });
    renameSync(tmp, path);
  } catch (err) {
    // Best-effort cleanup of the temp file — suppress secondary errors so the
    // original write/rename error is what propagates to the caller.
    try {
      if (existsSync(tmp)) unlinkSync(tmp);
    } catch {
      /* best-effort */
    }
    throw err;
  }
}
