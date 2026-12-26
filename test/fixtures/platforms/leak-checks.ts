/**
 * The machine-specific text a committed fixture must not hold, shared by the
 * capture script's sanitizer and the corpus test so the two cannot disagree.
 */

const EMAIL_PATTERN = /[\w.+-]+@[\w-]+\.[\w.-]+/;

/** A `/Users/<name>` or `/home/<name>` path, with an optional drive letter, other than the fixture's own `/home/user`. */
const OTHER_HOME_PATTERN = /(?:[a-z]:)?\/(?:users|home)\/(?!user(?:[/\s"']|$))[^/\s"']+/i;

/**
 * The fixed time every fixture uses, as an ISO date and as the `ls -l` spelling
 * of the same moment. A time anywhere else in a fixture is when its capture ran.
 */
export const FIXTURE_ISO_DATE = '2027-01-15';
export const FIXTURE_LS_TIME = 'Jan 15 08:00';

export const ISO_TIME_PATTERN = /\b\d{4}-\d{2}-\d{2}T\d{2}:\d{2}[\d:.]*Z?/g;
/** `ls -l` and `stat`-style dates: `Dec 11 01:44`, `Dec 11 at 01:45`, `Dec  9  2025`. */
export const LS_TIME_PATTERN =
  /\b(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)\s{1,2}\d{1,2}\s+(?:at\s+)?(?:\d{1,2}:\d{2}|\d{4})\b/g;
/** The user id a tool prints, such as `User id: 501`. */
export const USER_ID_PATTERN = /\b(?:User id: |uid=)\d+/;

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

/** The account name every fixture uses, the last segment of the fixture's own `/home/user`. */
export const FIXTURE_ACCOUNT_NAME = 'user';

/**
 * The capturing user's account name as a whole word: the last segment of their
 * home directory, which `ls -l`, `whoami` and `stat` print without any path
 * around it. Undefined when the name is too short to match safely or is already
 * the fixture's own.
 */
export function accountNamePattern(homeDir: string, flags: string): RegExp | undefined {
  const name = normalizePaths(homeDir).split('/').filter(Boolean).at(-1);
  if (name === undefined || name.length < 3 || name.toLowerCase() === FIXTURE_ACCOUNT_NAME) {
    return undefined;
  }
  return new RegExp(`(?<![\\w.-])${escapeRegExp(name)}(?![\\w.-])`, flags);
}

/** `text` with every regex metacharacter escaped, to match it literally. */
export function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** What is still identifying in `text`, as short labels. Empty when it is safe to commit. */
export function findLeaks(text: string, homeDir: string): string[] {
  const normalized = normalizePaths(text);
  const leaks: string[] = [];
  if (accountNamePattern(homeDir, 'i')?.test(normalized)) leaks.push('the account name');
  if (
    homeDir.length > 1 &&
    normalized.toLowerCase().includes(normalizePaths(homeDir).toLowerCase())
  ) {
    leaks.push(`home dir ${homeDir}`);
  }
  if (OTHER_HOME_PATTERN.test(normalized)) leaks.push('a user home path');
  if (TEMP_DIR_PATTERN.test(normalized)) leaks.push('a temporary directory path');
  if (EMAIL_PATTERN.test(normalized)) leaks.push('an email address');
  if ((text.match(ISO_TIME_PATTERN) ?? []).some((t) => !t.startsWith(FIXTURE_ISO_DATE))) {
    leaks.push('a capture-time timestamp');
  }
  if ((text.match(LS_TIME_PATTERN) ?? []).some((t) => t.replace(/\s+/g, ' ') !== FIXTURE_LS_TIME)) {
    leaks.push('a capture-time file date');
  }
  if (USER_ID_PATTERN.test(text)) leaks.push('a user id');
  return leaks;
}
