/**
 * The machine-specific text a committed fixture must not hold, shared by the
 * capture script's sanitizer and the corpus test so the two cannot disagree.
 */

const EMAIL_PATTERN = /[\w.+-]+@[\w-]+\.[\w.-]+/;

/** A `/Users/<name>` or `/home/<name>` path, with an optional drive letter, other than the fixture's own `/home/user`. */
const OTHER_HOME_PATTERN = /(?:[a-z]:)?\/(?:users|home)\/(?!user(?:[/\s"']|$))[^/\s"']+/i;

/** A path into a temp directory, where a capture's scratch project and a tool's config home live. */
const TEMP_DIR_PATTERN = /(?:^|[^a-z0-9])\/(?:private\/)?(?:tmp|var\/folders)\//i;

/**
 * One spelling for every way a path can be written into JSON or a URL: `\/`
 * (an escaped slash), `\` and `\\` (Windows, raw or JSON-escaped), and `%2F`.
 */
function normalizePaths(text: string): string {
  let decoded = text;
  try {
    decoded = decodeURIComponent(text);
  } catch {
    // A stray % is not an escape. Match the text as written.
  }
  return decoded.replace(/\\+/g, '/').replace(/\/{2,}/g, '/');
}

/** What is still identifying in `text`, as short labels. Empty when it is safe to commit. */
export function findLeaks(text: string, homeDir: string): string[] {
  const normalized = normalizePaths(text);
  const leaks: string[] = [];
  if (
    homeDir.length > 1 &&
    normalized.toLowerCase().includes(normalizePaths(homeDir).toLowerCase())
  ) {
    leaks.push(`home dir ${homeDir}`);
  }
  if (OTHER_HOME_PATTERN.test(normalized)) leaks.push('a user home path');
  if (TEMP_DIR_PATTERN.test(normalized)) leaks.push('a temporary directory path');
  if (EMAIL_PATTERN.test(normalized)) leaks.push('an email address');
  return leaks;
}
