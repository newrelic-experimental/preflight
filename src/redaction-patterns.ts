// Canonical secret-redaction patterns. Shared by src/config.ts's redactSensitive()
// (used across the MCP server) and src/hooks/collector-script.ts's redact() (the hot-path
// hook binary, <5ms budget per invocation — this array literal has no runtime cost beyond
// what each consumer already pays). Previously these were two independently-maintained
// copies that silently drifted: collector-script.ts's list fell 8 patterns behind this one.
// Import from here rather than redefining — a single source of truth makes that drift
// structurally impossible.

// JSON escapes, ANSI colour codes and percent-escapes end in a letter or digit, so a flag
// right after one would otherwise look like the middle of a word.
const AFTER_ESCAPE = String.raw`\\[nrtbf]|\\u[0-9a-fA-F]{4}|(?:\x1b|\\u001[bB])\[[0-9;]{0,20}m|\\(?:033|x1[bB])\[[0-9;]{0,20}m|%[0-9a-fA-F]{2}`;
const CONTINUATION = String.raw`(?:\\\r?\n|\\\\\\n)`;

export const REDACTION_PATTERNS: readonly RegExp[] = [
  // A bare sk- key starts a word. Inside one (task-…, desk-…, risk-…) it is part of a name. An escape
  // ends in a letter or digit, so a key right after one still starts a word. The vendor-specific
  // sk-ant-, sk-proj-, sk-svcacct- and sk-admin- forms match anywhere when 40 or more key characters
  // follow, since real keys are far longer than a name. The other prefixes match anywhere: a token
  // glued to other characters is still a token.
  new RegExp(
    String.raw`(?:(?:(?<![A-Za-z0-9])|(?<=${AFTER_ESCAPE}))sk-|sk-(?:ant|proj|svcacct|admin)-(?=[A-Za-z0-9_-]{40})|ghp_|gho_|ghs_|github_pat_|xoxb-|xoxp-|Bearer(?:\s|\\{1,2}[ \t])+)[A-Za-z0-9_-]{20,200}`,
    'g',
  ),
  /-----BEGIN[^-\n]{0,100}-----[A-Za-z0-9+/=\r\n. ]{0,65536}-----END[^-\n]{0,100}-----/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /\bAIzaSy[0-9A-Za-z_-]{33}\b/g,
  /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g,
  /\bnpm_[A-Za-z0-9]{36}\b/g,
  /\bglpat-[A-Za-z0-9_.-]{20,300}/g,
  /\bxox[a-z]-[0-9A-Za-z-]+/g,
  /\b(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{24,}\b/g,
  /\bpypi-[A-Za-z0-9_-]{20,}\b/g,
  /\bhf_[A-Za-z0-9]{30,}\b/g,
  /(?:mongodb(?:\+srv)?|postgres(?:ql)?|mysql|redis):\/\/[^:\/\s]+:[^\@\/\s]+@[^\s\/]+/gi,
  /https?:\/\/[^\s:\/]+:[^\s@\/]+@[^\s\/]+/gi,
  /\b(?:AC|SK)[a-f0-9]{32}\b/g,
  /(?:[?&])(?:sig|se|sp|srt|ss|sv|st)=[A-Za-z0-9%_-]+/gi,
  /\b(?:vercel_|heroku_|dd_|pk_)[A-Za-z0-9-]{20,}\b/gi,
  /aws_secret_access_key(?:[ \t]*[=:][ \t]*|[ \t]+)(?:\\"[A-Za-z0-9/+]{40}\\"|"[A-Za-z0-9/+]{40}"|'[A-Za-z0-9/+]{40}'|[A-Za-z0-9/+]{40}(?![A-Za-z0-9/+]))/gi,
];

// No regex can say where a shell word ends, so a regex only finds where a secret argument starts
// and a scanner reads its value, in the quote the text is in at that point.

/** The bash quote at a position. A `#` comment reads like a quote that the line break closes. */
type Quote = 'none' | 'double' | 'single' | 'ansi' | 'comment';

const BACKSLASH = 0x5c;
const DOUBLE_QUOTE = 0x22;
const SINGLE_QUOTE = 0x27;
const DOLLAR = 0x24;
const HASH = 0x23;
const LF = 0x0a;
const CR = 0x0d;
const EOF = -1;
const CLOSE = -2;
const PLAIN = -3;
const MAX_QUOTED_PART = 4096;
const REDACTED = '[REDACTED]';

const charTable = (chars: string): Uint8Array =>
  Uint8Array.from({ length: 128 }, (_, c) => (chars.includes(String.fromCharCode(c)) ? 1 : 0));

const OPERATORS = ';|&()<>`';
const OPERATOR = charTable(OPERATORS);
const SPECIAL = charTable(`\t\n\v\f\r ${OPERATORS}"'\\$`);
const QUOTING = charTable(`"'\\$`);
const KEPT = charTable(`\t\n\v\f\r ${OPERATORS}"'\\$#`);
// The letters of \n, \r and \t, which JSON reads as blanks.
const JSON_BLANK = charTable('nrt');
const JSON_SEPARATOR = charTable(',:');

const isSpace = (c: number): boolean => c === 0x20 || (c >= 0x09 && c <= 0x0d);
const isBlank = (c: number): boolean => c === 0x20 || c === 0x09;
const isOperator = (c: number): boolean => c >= 0 && c < 128 && OPERATOR[c] === 1;
const isBlankOrOperator = (c: number): boolean => isSpace(c) || isOperator(c);

/** The first `end` characters of `text`, without the word the cut splits, whose first part no
 * pattern may match. */
export function cutAtWord(text: string, end: number): string {
  let start = end;
  if (!isSpace(text.charCodeAt(end))) {
    while (start > 0 && !isSpace(text.charCodeAt(start - 1))) start--;
  }
  return text.slice(0, start);
}

function skipPlain(text: string, from: number): number {
  let i = from;
  while (i < text.length) {
    const c = text.charCodeAt(i);
    if (c < 128 && SPECIAL[c] === 1) break;
    i++;
  }
  return i;
}

// Inside a double-quoted string, such as JSON, the command is escaped: \" is a quote, \\ a
// backslash and \n \r \t whitespace. An unescaped " there is CLOSE, the end of the string.
// Inside '…' a \ or $ just before the command's own quote, '\'' or '"'"', is CLOSE: whether the
// command reads it as an escape or as $'…' depends on quoting the text's quote hides.
function unitAt(text: string, i: number, context: Quote): number {
  if (i >= text.length) return EOF;
  const c = text.charCodeAt(i);
  if (context === 'double') {
    if (c === DOUBLE_QUOTE) return CLOSE;
    if (c !== BACKSLASH || i + 1 >= text.length) return c;
    const escaped = text.charCodeAt(i + 1);
    if (escaped === DOUBLE_QUOTE || escaped === BACKSLASH) return escaped;
    if (escaped === 0x6e) return LF;
    if (escaped === 0x72) return CR;
    return escaped === 0x74 ? 0x09 : PLAIN;
  }
  if (context === 'comment') return c === LF ? CLOSE : c;
  if (beforeInnerQuote(text, i, context)) return CLOSE;
  return c === SINGLE_QUOTE && context !== 'none' ? CLOSE : c;
}

function beforeInnerQuote(text: string, i: number, context: Quote): boolean {
  const c = text.charCodeAt(i);
  return context === 'single' && (c === BACKSLASH || c === DOLLAR) && quoteWidth(text, i + 1) > 1;
}

function unitLength(text: string, i: number, context: Quote): number {
  return context === 'double' && text.charCodeAt(i) === BACKSLASH && i + 1 < text.length ? 2 : 1;
}

const OUTLASTED = -1;
const UNCLOSED = -2;

function wordEnd(text: string, from: number, context: Quote, parts: number): number {
  return parts < 0 ? bareWord(text, from, context) : parts;
}

function readParts(text: string, from: number, context: Quote, inside: Quote): number {
  let i = from;
  let part = inside;
  let opened = from - 1;
  let dollar = false;
  for (;;) {
    const plain = skipPlain(text, i);
    if (plain > i) {
      i = plain;
      dollar = false;
    }
    const c = unitAt(text, i, context);
    if (part !== 'none') {
      if (c === CLOSE) return OUTLASTED;
      if (c === EOF) return UNCLOSED;
      if (i - opened - 1 > MAX_QUOTED_PART) return plainPrefix(text, from);
    } else if (c === EOF || c === CLOSE || isBlankOrOperator(c)) {
      return i;
    }
    const at = i;
    i += unitLength(text, i, context);
    if (c === BACKSLASH && part !== 'single') {
      i = afterEscaped(text, i, context);
    } else if (part === 'none' && (c === DOUBLE_QUOTE || c === SINGLE_QUOTE)) {
      part = c === DOUBLE_QUOTE ? 'double' : dollar ? 'ansi' : 'single';
      opened = at;
    } else if (part !== 'none' && c === (part === 'double' ? DOUBLE_QUOTE : SINGLE_QUOTE)) {
      if (inside !== 'none') return at;
      part = 'none';
    }
    dollar = c === DOLLAR;
  }
}

function afterEscaped(text: string, from: number, context: Quote): number {
  const escaped = unitAt(text, from, context);
  if (escaped === EOF || (escaped === CLOSE && !beforeInnerQuote(text, from, context))) return from;
  const i = from + unitLength(text, from, context);
  return escaped === CR && unitAt(text, i, context) === LF ? i + unitLength(text, i, context) : i;
}

const endsCommand = (c: number): boolean => isOperator(c) || c === LF || c === CR;

function bareWord(
  text: string,
  from: number,
  context: Quote,
  ends: (c: number) => boolean = isBlankOrOperator,
): number {
  let i = from;
  for (;;) {
    i = skipPlain(text, i);
    const c = unitAt(text, i, context);
    if (c === EOF || c === CLOSE || ends(c)) return i;
    i += unitLength(text, i, context);
    if (c === BACKSLASH) i = afterEscaped(text, i, context);
  }
}

// Free text with an odd apostrophe, a heredoc body or the " before $( reads as an open quote. A
// value that reaches that quote still takes each quoted part after it, and the word that follows,
// as in `'hunter 2'`, `-p'hunter2'` or `'hunter'"2"`.
function valueEnd(text: string, from: number, quote: Quote): number {
  for (let at = from; ;) {
    const parts = readParts(text, at, quote, 'none');
    const end =
      parts === OUTLASTED ? outlastedEnd(text, at, quote) : wordEnd(text, at, quote, parts);
    const close = reopenedClose(text, end, quote);
    if (close < 0) return end;
    at = close + quoteWidth(text, end);
  }
}

// A value whose quoted part the text's quote outlasts reads as one word up to that quote, blanks in
// the part included, as in bash -c "curl -u 'a b'\"c d"'" x'. It ends at its first blank instead
// when a level of quoting may end the command before that quote, or when a $( or ` inside the
// text's " may run the command, which reads \" there as a quote character, not as a quote.
function outlastedEnd(text: string, from: number, quote: Quote): number {
  const end = bareWord(text, from, quote, endsCommand);
  return unitAt(text, end, quote) === CLOSE &&
    !mayEndCommand(text, from, end) &&
    !(quote === 'double' && substitutes(text, from))
    ? end
    : bareWord(text, from, quote);
}

// An operator or a line break ends a command, and so may one after a backslash, or the n or r of a
// JSON line break, at a deeper level. An earlier rule's [REDACTED] may have hidden one.
function mayEndCommand(text: string, from: number, end: number): boolean {
  if (text.slice(from, end).includes(REDACTED)) return true;
  for (let i = from; i < end; i++) {
    if (text.charCodeAt(i) !== BACKSLASH) continue;
    const after = text.charCodeAt(i + 1);
    if (isOperator(after) || after === LF || after === CR || after === 0x6e || after === 0x72)
      return true;
  }
  return false;
}

// Whether a $( or ` comes between the text's " and `from`, escaped or not, since a deeper level may
// run it. Few values in one quote outlast it, so the scans stay about linear in the text.
function substitutes(text: string, from: number): boolean {
  for (let i = from - 1; i >= 0; i--) {
    const c = text.charCodeAt(i);
    if (c === 0x60 || (c === 0x28 && text.charCodeAt(i - 1) === DOLLAR)) return true;
    if (c !== DOUBLE_QUOTE) continue;
    let k = i;
    while (k > 0 && text.charCodeAt(k - 1) === BACKSLASH) k--;
    if ((i - k) % 2 === 0) return false;
  }
  return true;
}

// Hiding a quoted part whose opening quote closes the text's quote leaves the rest read the same
// only when it is a plain part. Inside '…', as in bash -c '…', a command writes its own quote as
// '\'' or '"'"', and the same characters close the part.
function reopenedClose(text: string, at: number, quote: Quote): number {
  if (quote === 'comment' || unitAt(text, at, quote) !== CLOSE) return -1;
  return plainPartClose(text, at, quoteWidth(text, at));
}

function quoteWidth(text: string, at: number): number {
  if (text.startsWith(`'\\''`, at)) return 4;
  return text.startsWith(`'"'"'`, at) ? 5 : 1;
}

// Where the quote `width` characters long at `at` closes, when the part holds plain characters and
// blanks on one line, with no `#` after a blank. Otherwise -1.
function plainPartClose(text: string, at: number, width: number): number {
  const limit = at + width + MAX_QUOTED_PART;
  const word = skipPlain(text, at + width);
  const i = plainRun(text, word);
  const closes = text.slice(i, i + width) === text.slice(at, at + width);
  return closes && (i === word || i <= limit) ? i : -1;
}

// A # after a blank starts a comment, so the run stops before it.
function plainRun(text: string, from: number): number {
  if (text.charCodeAt(from) === HASH && isBlank(text.charCodeAt(from - 1))) return from;
  let i = skipPlain(text, from);
  while (isBlank(text.charCodeAt(i)) && text.charCodeAt(i + 1) !== HASH) {
    i = skipPlain(text, i + 1);
  }
  return i;
}

// Where the plain characters and plain parts that start a word's rest end. Hiding them leaves the
// rest read the same, inside bash -c too, which a value read to the end of its word may not. Given
// `spans`, it hides them, but for the quotes of a first $'…' part.
function plainTail(text: string, from: number, quote: Quote, spans?: number[]): number {
  let start = from;
  for (let end = skipPlain(text, from); ;) {
    // A plain $'…' part reads as a plain '…' part does.
    const ansi = text.charCodeAt(end) === DOLLAR && text.charCodeAt(end + 1) === SINGLE_QUOTE;
    const at = ansi ? end + 1 : end;
    const c = text.charCodeAt(at);
    const width =
      quote === 'double' && c === BACKSLASH && text.charCodeAt(at + 1) === DOUBLE_QUOTE
        ? 2
        : c === SINGLE_QUOTE || c === DOUBLE_QUOTE
          ? 1
          : 0;
    const close = width === 0 ? -1 : plainPartClose(text, at, width);
    if (close < 0) return spans === undefined ? end : pushValue(spans, start, start, end);
    if (ansi && spans !== undefined && start === from) {
      pushValue(spans, start, start, end);
      pushValue(spans, at + 1, at + 1, close);
      start = close + 1;
    }
    end = skipPlain(text, close + width);
  }
}

// A long quoted part may still close later, so the value stops before any quote or backslash, and
// removing it cannot change how bash or classifyBash() quote the rest.
function plainPrefix(text: string, from: number): number {
  let i = skipPlain(text, from);
  while (text.charCodeAt(i) === DOLLAR) i = skipPlain(text, i + 1);
  return i;
}

class QuoteTracker {
  private index = 0;
  private quote: Quote = 'none';
  private dollar = false;

  constructor(private readonly text: string) {}

  advanceTo(to: number): Quote {
    const { text } = this;
    let { index: i, quote, dollar } = this;
    for (; i < to; i++) {
      const c = text.charCodeAt(i);
      if (quote === 'comment') {
        if (c === LF) quote = 'none';
      } else if (quote === 'single') {
        if (c === SINGLE_QUOTE) quote = 'none';
      } else if (c === BACKSLASH) {
        i++;
      } else if (quote === 'none') {
        if (c === DOUBLE_QUOTE) quote = 'double';
        else if (c === SINGLE_QUOTE) quote = dollar ? 'ansi' : 'single';
        else if (c === HASH && (i === 0 || isBlankOrOperator(text.charCodeAt(i - 1))))
          quote = 'comment';
      } else if (c === (quote === 'double' ? DOUBLE_QUOTE : SINGLE_QUOTE)) {
        quote = 'none';
      }
      dollar = c === DOLLAR;
    }
    this.index = i;
    this.quote = quote;
    this.dollar = dollar;
    return quote;
  }

  skipRedacted(start: number, end: number): void {
    this.advanceTo(start);
    this.index = Math.max(this.index, end);
    this.dollar = false;
  }
}

/** Appends start and end pairs to redact, in order, and returns where the next search starts. */
type Redact = (text: string, match: RegExpExecArray, quote: Quote, spans: number[]) => number;

interface ArgumentRule {
  // Starts with a literal: a leading lookbehind runs at every position and tripled the cost of
  // a plain 1 MB command.
  readonly start: RegExp;
  readonly redact: Redact;
}

function pushValue(spans: number[], spanStart: number, from: number, end: number): number {
  if (end > from) spans.push(spanStart, end);
  return end;
}

// A value with a blank, an operator, a # or a JSON blank (\n, \r, \t) may end its word at some level
// of quoting, so it may hold a command.
function breaksWord(text: string, from: number, end: number): boolean {
  for (let i = from; i < end; i++) {
    const c = text.charCodeAt(i);
    if (isBlankOrOperator(c) || c === HASH) return true;
    if (c === BACKSLASH && i + 1 < end && JSON_BLANK[text.charCodeAt(i + 1)] === 1) return true;
  }
  return false;
}

// Whether every level of quoting reads an even number of the value's quotes: it has no backslash
// or $, and its quotes are all ' or all ", an even number of them.
function pairsAlike(text: string, from: number, end: number): boolean {
  let single = 0;
  let double = 0;
  for (let i = from; i < end; i++) {
    const c = text.charCodeAt(i);
    if (c === BACKSLASH || c === DOLLAR) return false;
    if (c === SINGLE_QUOTE) single++;
    else if (c === DOUBLE_QUOTE) double++;
  }
  return (single === 0 || double === 0) && (single + double) % 2 === 0;
}

// Inside a quote, as in bash -c "…" or a JSON string, the text's quote hides how the value's own
// quotes are read, and a level that reads an odd number of them would pair the rest otherwise once
// they are hidden. A value there that cannot hold a command, at most 4096 characters long, keeps
// each character that quotes the text, and only the text between them is hidden, so the rest reads the same whichever way bash
// reads the value. Any other value is hidden whole. A value whose quoted part outlasts the text's
// quote, or that holds an earlier pattern's [REDACTED], which may have lost a quote to it, is hidden
// around each character that quotes, splits or comments the text. Nothing past the value's word is
// hidden.
function hideValue(
  text: string,
  quote: Quote,
  spans: number[],
  start: number,
  word: number,
  end: number,
): number {
  const from = Math.max(start, word);
  let i = from;
  while (i < end && QUOTING[text.charCodeAt(i)] !== 1) i++;
  if (i === end) return pushValue(spans, start, word, end);
  const nested = quote !== 'none' && quote !== 'comment';
  if (
    nested &&
    end - from <= MAX_QUOTED_PART &&
    !pairsAlike(text, from, end) &&
    !breaksWord(text, from, end) &&
    !text.slice(from, end).includes(REDACTED)
  )
    return hideBetween(text, spans, start, end, from);
  if (!outlastsQuote(text, word, end, quote)) return pushValue(spans, start, word, end);
  return hideBetween(text, spans, start, end, from);
}

// Hides a value up to where its word may end at some level of quoting: its first blank or
// operator, or a backslash before one or before a JSON blank. Its quotes, backslashes, $ and #
// stay, so however bash reads the value, no command is hidden.
function hideToWordBreak(text: string, spans: number[], from: number, end: number): number {
  let i = from;
  for (; i < end; i++) {
    const c = text.charCodeAt(i);
    if (isBlankOrOperator(c)) break;
    if (c !== BACKSLASH) continue;
    let next = i + 1;
    while (next < end && text.charCodeAt(next) === BACKSLASH) next++;
    const after = text.charCodeAt(next);
    if (next < end && (isBlankOrOperator(after) || JSON_BLANK[after] === 1)) break;
    i = next;
  }
  return hideBetween(text, spans, from, i, from);
}

// Hides [start, end) but, from `from` on, the characters that quote, split or comment the text, so
// bash and classifyBash() read the rest the same whichever way they read the hidden part. A run of
// backslashes escapes the character after it at some level of quoting, so both stay when that
// character quotes, and with `splitters` when it splits or comments, or is the n, r or t of a JSON
// blank. They are hidden together otherwise. JSON ends a field with ", and a name with ":, so a , or
// : right after a quote stays with it.
function hideBetween(
  text: string,
  spans: number[],
  start: number,
  end: number,
  from: number,
  splitters = true,
): number {
  const kept = splitters ? KEPT : QUOTING;
  for (let i = from; i < end; i++) {
    const c = text.charCodeAt(i);
    let next = i + 1;
    if (c === BACKSLASH) {
      while (next < end && text.charCodeAt(next) === BACKSLASH) next++;
      const after = text.charCodeAt(next);
      if (next < end && kept[after] !== 1 && (!splitters || JSON_BLANK[after] !== 1)) {
        i = next;
        continue;
      }
      next = Math.min(next + 1, end);
    } else if (
      KEPT[c] !== 1 &&
      !(JSON_SEPARATOR[c] === 1 && text.charCodeAt(i - 1) === DOUBLE_QUOTE)
    )
      continue;
    pushValue(spans, start, start, i);
    start = next;
    i = next - 1;
  }
  return pushValue(spans, start, start, end);
}

function outlastsQuote(text: string, from: number, end: number, quote: Quote): boolean {
  if (quote === 'none' || quote === 'comment') return false;
  for (let i = from; ;) {
    const partsEnd = readParts(text, i, quote, 'none');
    if (partsEnd < 0) return partsEnd === OUTLASTED;
    const close = reopenedClose(text, partsEnd, quote);
    if (close < 0 || close >= end) return false;
    i = close + quoteWidth(text, partsEnd);
  }
}

const QUOTE = String.raw`\\"|"|'`;
// The command's own ' inside '…', written '\'' or '"'"', raw or JSON-escaped.
const INNER_QUOTE = String.raw`'(?:\\{1,2}'|\\?"'\\?")'`;
const WORD_QUOTE = String.raw`${INNER_QUOTE}|${QUOTE}`;
const KEY_HEADER = String.raw`(?:x-)?(?:api-?key|auth-token|access-token)`;
const AUTH_HEADER = String.raw`(?:proxy-)?authorization`;

// A blank in a header may be escaped, as in Authorization:\ Basic\ …, and JSON doubles the
// backslash. A key header's value starts after its colon or its first blanks, and the scanner
// reads escaped blanks in it, so only the branch with no colon needs BLANK.
const BLANK = String.raw`(?:\\{0,2}[ \t])`;
const CREDENTIAL_HEADER = String.raw`(?:${KEY_HEADER}(?:[ \t]{0,4}:[ \t]{0,4}|${BLANK}{1,4})|${AUTH_HEADER}${BLANK}{0,4}:${BLANK}{0,4}basic${BLANK}{1,4})`;
const HEADER = new RegExp(
  String.raw`((?:-H|--(?:proxy-)?header)(?:[\s=]|${CONTINUATION}){0,8}(${QUOTE})?)${CREDENTIAL_HEADER}`,
  'gi',
);
// The value of a curl -H that ends a bundle of short options, as in -sSH, with HEADER's groups. A
// line continuation glued to the -H joins the two words.
const CURL_HEADER = new RegExp(
  String.raw`((?:${CONTINUATION})*(${QUOTE})?)${CREDENTIAL_HEADER}`,
  'iy',
);

// httpie takes a header as one Name:value word, as curl -H does, so its quote may open after the
// colon.
const UNESCAPED_QUOTE = String.raw`(?:(?<!\\)(${WORD_QUOTE}))`;
const HEADER_WORD = new RegExp(
  String.raw`:(?<=${UNESCAPED_QUOTE}?(?:${KEY_HEADER}|${AUTH_HEADER}):)(${WORD_QUOTE})?(?:(?<=${KEY_HEADER}:(?:${WORD_QUOTE})?)|${BLANK}{0,4}basic${BLANK}{1,4})`,
  'gi',
);

// In plain bash \" opens no quote.
const quoteOpenedBy = (opener: string | undefined, quote: Quote): Quote => {
  if (opener === "'") return 'single';
  return opener === '"' || (opener === '\\"' && quote === 'double') ? 'double' : 'none';
};

const closesQuote = (text: string, end: number, outside: Quote, inside: Quote): boolean =>
  inside !== 'none' &&
  unitAt(text, end, outside) === (inside === 'double' ? DOUBLE_QUOTE : SINGLE_QUOTE);

// A header's quote may close before its word ends, as in 'X-Api-Key: a b'"c". Its plain tail, in
// the quote outside the header's, is redacted after the closing quote, which stays. After an empty
// value, as in 'X-Api-Key:'$'a b', the header word rule reads the closing quote as opening the
// value's and the ' of $' as closing it, so the quotes of a $'…' part there stay.
function pushGlued(
  text: string,
  spans: number[],
  close: number,
  outside: Quote,
  width = unitLength(text, close, outside),
  empty = false,
): number {
  const next = close + width;
  if (empty) return plainTail(text, next, outside, spans);
  return pushValue(spans, next, next, plainTail(text, next, outside));
}

// A header's quote may close the text's instead of opening its own, as after an apostrophe in prose,
// and then bash reads the value unquoted. A value whose quote the text's outlasts, or that never
// closes, is read as a bare word, and is hidden around the characters that quote, split or comment
// the text, since bash may read it either way.
function hideHeaderValue(
  text: string,
  spans: number[],
  start: number,
  from: number,
  end: number,
  parts: number,
): number {
  if (parts >= 0 || end === from) {
    // An unescaped $ before a closing ' may open $'…' at another level, or on a second pass, so it
    // stays. Before " it is hidden: $"…" reads as "…" does, and a later rule reads on past it.
    const dollar =
      text.charCodeAt(end - 1) === DOLLAR &&
      text.charCodeAt(end) === SINGLE_QUOTE &&
      text.charCodeAt(end - 2) !== BACKSLASH;
    return pushValue(spans, start, from, dollar ? end - 1 : end);
  }
  // The name and scheme are hidden whole, but for an unescaped blank before a # that starts a
  // comment. An escaped blank or operator is hidden, so a later rule reads on past it.
  const comment = text.charCodeAt(from) === HASH && text.charCodeAt(from - 2) !== BACKSLASH;
  return hideBetween(text, spans, start, end, comment ? Math.max(start, from - 1) : from, false);
}

function nameRuleReadsOn(text: string, colon: number, end: number, quote: Quote): boolean {
  ENDS_IN_SECRET_NAME.lastIndex = colon;
  if (!ENDS_IN_SECRET_NAME.test(text)) return false;
  const close = isBlank(unitAt(text, end, quote)) ? plainRun(text, end) : end;
  if (unitAt(text, close, quote) !== CLOSE) return false;
  return close > end || valueEnd(text, close + 1, quote) > close + 1;
}

const headerValue: Redact = (text, match, quote, spans) => {
  const start = match.index + match[1].length;
  const from = match.index + match[0].length;
  const inside = quoteOpenedBy(match[2], quote);
  const close = reopenedClose(text, start - (match[2]?.length ?? 0), quote);
  const parts = close >= 0 ? close : readParts(text, from, quote, inside);
  const end = wordEnd(text, from, quote, parts);
  if (inside === 'none') hideValue(text, quote, spans, start, from, end);
  else hideHeaderValue(text, spans, start, from, end, parts);
  return close >= 0 || closesQuote(text, end, quote, inside)
    ? pushGlued(text, spans, end, quote, undefined, end === from)
    : end;
};

const INNER_QUOTE_WORD = new RegExp(String.raw`^(?:${INNER_QUOTE})$`);
const isInnerQuote = (opener: string | undefined): opener is string =>
  opener !== undefined && INNER_QUOTE_WORD.test(opener);

const INNER_QUOTE_FORMS = [`'\\''`, `'"'"'`];
const ESCAPED_INNER_QUOTE_FORMS = [`'\\\\''`, `'\\"'\\"'`];

function innerQuoteWidth(text: string, at: number, opener: string): number {
  const forms = /\\[\\"]/.test(opener) ? ESCAPED_INNER_QUOTE_FORMS : INNER_QUOTE_FORMS;
  return forms.find((form) => text.startsWith(form, at))?.length ?? 0;
}

function innerPartClose(text: string, from: number, opener: string, quote: Quote): number {
  for (let i = skipPlain(text, from); i - from <= MAX_QUOTED_PART; i = skipPlain(text, i)) {
    if (innerQuoteWidth(text, i, opener) > 0) return i;
    const unit = unitAt(text, i, quote);
    if (unit === EOF || unit === SINGLE_QUOTE) return -1;
    if (unit === CLOSE && !beforeInnerQuote(text, i, quote)) return -1;
    i += unitLength(text, i, quote);
  }
  return -1;
}

function innerHeaderWord(
  text: string,
  match: RegExpExecArray,
  opener: string,
  quote: Quote,
  spans: number[],
): number {
  const after: string | undefined = match[2];
  const start = match.index + 1 + (after?.length ?? 0);
  const from = match.index + match[0].length;
  if (after !== undefined && isInnerQuote(match[1]) && from === start) {
    return pushGlued(text, spans, match.index + 1, quote, after.length);
  }
  const close =
    after === undefined
      ? innerPartClose(text, from, opener, quote)
      : plainPartClose(text, match.index + 1, after.length);
  if (close < 0 && after === undefined) return quotedHeaderWord(text, match, "'", quote, spans);
  if (close < 0) return pushValue(spans, start, from, plainRun(text, from));
  // Unquoted, a \ or $ right before the closing ' escapes it or opens $'…', so after a plain part
  // they stay.
  const plain = plainRun(text, from);
  const end = /^[\\$]+$/.test(text.slice(plain, close)) ? plain : close;
  pushValue(spans, start, from, end);
  return pushGlued(text, spans, close, quote, innerQuoteWidth(text, close, opener));
}

const headerWordValue: Redact = (text, match, quote, spans) => {
  const opener: string | undefined = match[2] ?? match[1];
  if (isInnerQuote(opener)) return innerHeaderWord(text, match, opener, quote, spans);
  return quotedHeaderWord(text, match, match[1], quote, spans);
};

function quotedHeaderWord(
  text: string,
  match: RegExpExecArray,
  nameQuote: string | undefined,
  quote: Quote,
  spans: number[],
): number {
  const after: string | undefined = match[2];
  const from = match.index + match[0].length;
  const start = match.index + 1 + (after?.length ?? 0);
  const close =
    after !== undefined
      ? reopenedClose(text, match.index + 1, quote)
      : nameQuote !== undefined
        ? reopenedClose(
            text,
            text.lastIndexOf(nameQuote, match.index),
            quoteOpenedBy(nameQuote, quote),
          )
        : -1;
  const before = quote === 'none' ? undefined : nameQuote;
  const beforeOpensQuote = quoteOpenedBy(before, 'none') === (quote === 'ansi' ? 'single' : quote);
  // A quote before the name that closes the text's quote opens it again after the word.
  const outside =
    after !== undefined
      ? quote
      : before === undefined
        ? quoteOpenedBy(nameQuote, quote)
        : beforeOpensQuote
          ? 'none'
          : quote;
  const inside = quoteOpenedBy(after ?? before, outside);
  if (close < 0 && inside === 'none') return from;
  const parts = close >= 0 ? close : readParts(text, from, outside, inside);
  const end = wordEnd(text, from, outside, parts);
  const laterRuleReadsOn =
    parts < 0 &&
    ((nameQuote !== undefined && plainTail(text, end, outside) > end) ||
      nameRuleReadsOn(text, match.index, end, outside));
  if (laterRuleReadsOn) pushValue(spans, start, from, end);
  else hideHeaderValue(text, spans, start, from, end, parts);
  return close >= 0 || closesQuote(text, end, outside, inside)
    ? pushGlued(text, spans, end, outside)
    : end;
}

const SECRET_NAME = String.raw`(?:API_KEY|SECRET|TOKEN|PASSWORD|PASSPHRASE|PRIVATE_KEY)`;
const SECRET_WORD = String.raw`(?:token|password|passwd|secret|(?:api|access|secret|private)[-_]?key)`;

export const SECRET_KEY = new RegExp(
  String.raw`(?:${SECRET_NAME}|${SECRET_WORD}|${AUTH_HEADER})$`,
  'i',
);

// An = or : takes the next word even after a space or a line break, as the earlier rule did,
// because free text such as PASSWORD = "x" in a config file looks the same as an empty value.
const NAME = new RegExp(String.raw`${SECRET_NAME}(?![a-z])\s*[=:]\s*`, 'gi');
const ENDS_IN_SECRET_NAME = new RegExp(String.raw`(?<=${SECRET_NAME})`, 'iy');

// --password-file and --token-stdin name where the secret is, so the flag must end in a name.
const FLAG = new RegExp(
  String.raw`-(?<=(?:^|[^\w-]|${AFTER_ESCAPE})-)-?(?:[a-z0-9]+[-_])*${SECRET_WORD}(?:=[ \t]*|(?:[ \t]|${CONTINUATION})+(?![ \t-]|${CONTINUATION}))`,
  'gi',
);

const wordValue: Redact = (text, match, quote, spans) => {
  const from = match.index + match[0].length;
  return hideValue(text, quote, spans, match.index, from, valueEnd(text, from, quote));
};

// The value hides at least the word after NAME= up to an operator, as the earlier \S+ rule did.
// Past where the shell word ends it keeps each quote, backslash and $, so the rest of the command
// is still read in the same quote.
const nameValue: Redact = (text, match, quote, spans) => {
  let [start, floor] = [match.index, match.index + match[0].length];
  let end = valueEnd(text, floor, quote);
  let i = end;
  for (; i < text.length && !isBlankOrOperator(text.charCodeAt(i)); i++) {
    if (QUOTING[text.charCodeAt(i)] !== 1) end = i + 1;
    else {
      hideValue(text, quote, spans, start, floor, end);
      start = end = floor = i + 1;
    }
  }
  hideValue(text, quote, spans, start, floor, end);
  return i;
};

const MYSQL = /(?:mysql(?:dump|admin)?|mariadb)\b/g;
const ESCAPED_P = new RegExp(String.raw`(?<=${AFTER_ESCAPE})-p`, 'y');
const PORT_MAPPING = /[\d.]+:\d/y;
const REDIRECT = /&>>?|[<>][<>&|]*/y;
const CONTINUATION_AT = new RegExp(CONTINUATION, 'y');
const CONTINUATION_END = new RegExp(String.raw`(?:${CONTINUATION})$`);

function continuationBefore(text: string, from: number, end: number): number {
  const last = text.charCodeAt(end - 1);
  if (last !== LF && last !== 0x6e) return 0;
  return CONTINUATION_END.exec(text.slice(Math.max(from, end - 4), end))?.[0].length ?? 0;
}

// A command name starts a word, possibly right after an escape that ends in a letter (\ncurl).
const WORD_START = new RegExp(String.raw`(?<!\w)|(?<=${AFTER_ESCAPE})`, 'y');

function startsWord(text: string, index: number): boolean {
  WORD_START.lastIndex = index;
  return WORD_START.test(text);
}

// When the match starts a word, visits each word after it up to the end of its command, and returns
// that end. A JSON-escaped line break only separates words, since bash keeps \n in a double-quoted
// string.
function commandWords(
  text: string,
  match: RegExpExecArray,
  quote: Quote,
  visit: (from: number, end: number) => void,
): number {
  let i = match.index + match[0].length;
  if (!startsWord(text, match.index)) return i;
  for (;;) {
    CONTINUATION_AT.lastIndex = i;
    if (text.charCodeAt(i) === BACKSLASH && CONTINUATION_AT.test(text)) {
      i = CONTINUATION_AT.lastIndex;
      continue;
    }
    if (isSpace(unitAt(text, i, quote)) && text.charCodeAt(i) !== LF) {
      i += unitLength(text, i, quote);
      continue;
    }
    REDIRECT.lastIndex = i;
    if ('<>&'.includes(text[i]) && REDIRECT.test(text)) {
      i = REDIRECT.lastIndex;
      continue;
    }
    const end = valueEnd(text, i, quote);
    if (end === i) return i;
    let last = end;
    for (let n = continuationBefore(text, i, last); n > 0; n = continuationBefore(text, i, last)) {
      last -= n;
    }
    visit(i, last);
    i = end;
  }
}

// -p is a port, parents or preserve flag elsewhere, so only a mysql client's -p<value> words count,
// unless the value maps a port (-p3306:3306).
const mysqlPasswords: Redact = (text, match, quote, spans) =>
  commandWords(text, match, quote, (from, end) => {
    const flag = passwordFlag(text, from, end);
    if (flag >= 0) hideValue(text, quote, spans, flag, from, end);
  });

function passwordFlag(text: string, from: number, end: number): number {
  for (let flag = from; flag + 2 < end; flag++) {
    if (text.charCodeAt(flag) !== 0x2d || text.charCodeAt(flag + 1) !== 0x70) continue;
    ESCAPED_P.lastIndex = flag;
    if (flag > from && !ESCAPED_P.test(text)) continue;
    PORT_MAPPING.lastIndex = flag + 2;
    return PORT_MAPPING.test(text) ? -1 : flag;
  }
  return -1;
}

const CURL = /curl\b/g;
// curl's long options that take a value (`curl --help all`, curl 8.7). The value is the next word,
// or the rest of the word after `=`, even when it starts with a dash.
const CURL_LONG_TAKES_VALUE: ReadonlySet<string> = new Set(
  `
  --abstract-unix-socket --alt-svc --aws-sigv4 --cacert --capath --cert --cert-type --ciphers
  --config --connect-timeout --connect-to --continue-at --cookie --cookie-jar --create-file-mode
  --crlfile --curves --data --data-ascii --data-binary --data-raw --data-urlencode --delegation
  --dns-interface --dns-ipv4-addr --dns-ipv6-addr --dns-servers --doh-url --dump-header --egd-file
  --engine --etag-compare --etag-save --expect100-timeout --form --form-string --ftp-account
  --ftp-alternative-to-user --ftp-method --ftp-port --ftp-ssl-ccc-mode --happy-eyeballs-timeout-ms
  --haproxy-clientip --header --help --hostpubmd5 --hostpubsha256 --hsts --interface --ipfs-gateway
  --json --keepalive-time --key --key-type --krb --libcurl --limit-rate --local-port
  --login-options --mail-auth --mail-from --mail-rcpt --max-filesize --max-redirs --max-time
  --netrc-file --noproxy --oauth2-bearer --output --output-dir --parallel-max --pass --pinnedpubkey
  --preproxy --proto --proto-default --proto-redir --proxy --proxy1.0 --proxy-cacert
  --proxy-capath --proxy-cert --proxy-cert-type --proxy-ciphers --proxy-crlfile --proxy-header
  --proxy-key --proxy-key-type --proxy-pass --proxy-pinnedpubkey --proxy-service-name
  --proxy-tls13-ciphers --proxy-tlsauthtype --proxy-tlspassword --proxy-tlsuser --proxy-user
  --pubkey --quote --random-file --range --rate --referer --request --request-target --resolve
  --retry --retry-delay --retry-max-time --sasl-authzid --service-name --socks4 --socks4a --socks5
  --socks5-gssapi-service --socks5-hostname --speed-limit --speed-time --stderr --telnet-option
  --tftp-blksize --time-cond --tls-max --tls13-ciphers --tlsauthtype --tlspassword --tlsuser
  --trace --trace-ascii --trace-config --unix-socket --upload-file --url --url-query --user
  --user-agent --variable --write-out
  `
    .trim()
    .split(/\s+/),
);
// The long options whose value is a secret, redacted like -u.
const CURL_LONG_CREDENTIAL: ReadonlySet<string> = new Set([
  '--cookie',
  '--oauth2-bearer',
  '--pass',
  '--proxy-pass',
  '--proxy-tlspassword',
  '--proxy-user',
  '--tlspassword',
  '--user',
]);
// curl's short options that take a value. The value is the rest of the word, or the next word.
const CURL_TAKES_VALUE = charTable('AbcCdDeEFHKmoPQrtTuUwxXyYz');
// -b takes cookie data or a cookie file's name. Telling them apart needs the file system, so both
// are redacted.
const CURL_CREDENTIAL = charTable('btuU');
// A word such as -"u" ends in a closing quote, so its value is the next word.
const ONLY_QUOTES = /^(?:\\*["'])*$/;
const QUOTED = /["']/;

// A long option's name as curl receives it: the quotes and backslashes that bash removes are gone.
function curlLongName(word: string): string {
  const equals = word.indexOf('=');
  return (equals < 0 ? word : word.slice(0, equals)).replace(/["'\\]/g, '');
}

type CurlValue = 'credential' | 'header' | 'other';
const CURL_SHORT_HEADER = 'H'.charCodeAt(0);
const curlShortValue = (c: number): CurlValue => {
  if (c === CURL_SHORT_HEADER) return 'header';
  return CURL_CREDENTIAL[c] === 1 ? 'credential' : 'other';
};

// Where a quote sits in a short flag's word. curl reads -"u", "-u" and \-u as -u. A quote before
// the letter, as in -"u", may close after it, so the value is hidden alone or with all of its word,
// keeping its quotes. A word that starts with a quote or a backslash, as "-u" or \-u, may close a
// quote the text holds, so its value is hidden only up to where its word may end.
type FlagQuote = 'none' | 'inside' | 'leading';

// Not a closure in curlCredentials: one per curl command made 1 MB of curl -H commands 25% slower.
function redactCurlValue(
  text: string,
  quote: Quote,
  spans: number[],
  kind: CurlValue,
  start: number,
  from: number,
  end: number,
  flag: FlagQuote = 'none',
): void {
  if (kind === 'credential' && flag === 'none') hideValue(text, quote, spans, start, from, end);
  else if (kind === 'credential' && flag === 'inside') hideBetween(text, spans, from, end, from);
  else if (kind === 'credential') hideToWordBreak(text, spans, from, end);
  if (kind !== 'header') return;
  CURL_HEADER.lastIndex = from;
  const header = CURL_HEADER.exec(text);
  if (header !== null) headerValue(text, header, quote, spans);
}

// The values of -u, -U, -b, -t and the long credential options are redacted, in the same word
// (-uuser:pw, -sSu user:pw, --user=user:pw) or the next. So is a credential header after a bundled
// -H (-sSH X-Api-Key:…, -sHX-Api-Key:…). Another option's value, as in -o -t.txt, is skipped.
const curlCredentials: Redact = (text, match, quote, spans) => {
  let pending: { start: number; kind: CurlValue; flag: FlagQuote } | undefined;
  return commandWords(text, match, quote, (from, end) => {
    if (pending !== undefined) {
      redactCurlValue(text, quote, spans, pending.kind, pending.start, from, end, pending.flag);
      pending = undefined;
      return;
    }
    const word = text.slice(from, end);
    const name = curlLongName(word);
    if (name.startsWith('--')) {
      const credential = CURL_LONG_CREDENTIAL.has(name);
      if (word.includes('=')) {
        if (credential) hideValue(text, quote, spans, from, from, end);
      } else if (credential || CURL_LONG_TAKES_VALUE.has(name)) {
        pending = { start: from, kind: credential ? 'credential' : 'other', flag: 'none' };
      }
      return;
    }
    if (name[0] !== '-') return;
    for (let k = 1; k < word.length; k++) {
      const c = word.charCodeAt(k);
      if (c >= 128 || CURL_TAKES_VALUE[c] !== 1) continue;
      const start = k === 1 ? from : from + k;
      const kind = curlShortValue(c);
      const flag: FlagQuote =
        word[0] !== '-' ? 'leading' : QUOTED.test(word.slice(0, k)) ? 'inside' : 'none';
      if (ONLY_QUOTES.test(word.slice(k + 1))) pending = { start, kind, flag };
      else if (flag === 'none' || kind !== 'credential')
        redactCurlValue(text, quote, spans, kind, start, from + k + 1, end);
      else redactCurlValue(text, quote, spans, kind, from, from, end, flag);
      return;
    }
  });
};

interface PasswordOption {
  readonly flags: readonly string[];
  // The value may also share the flag's word (-phunter2, -p=hunter2).
  readonly joined: boolean;
  // Options end at the first operand, the command the tool wraps, and these options take the next
  // word as their value.
  readonly wrapperOptions?: readonly string[];
}

// The password is the word after the flag, unless that word is the next option.
const passwordValue =
  ({ flags, joined, wrapperOptions }: PasswordOption): Redact =>
  (text, match, quote, spans) => {
    let pending = -1;
    let skipNext = false;
    let wrapped = false;
    return commandWords(text, match, quote, (from, end) => {
      const word = text.slice(from, end);
      if (pending >= 0 && word[0] !== '-') hideValue(text, quote, spans, pending, from, end);
      else if (wrapped || skipNext) skipNext = false;
      else if (flags.includes(word)) pending = from;
      else if (joined && flags.some((flag) => word.startsWith(flag)))
        hideValue(text, quote, spans, from, from, end);
      else if (wrapperOptions !== undefined) {
        wrapped = word[0] !== '-';
        skipNext = wrapperOptions.includes(word);
      }
      if (pending !== from) pending = -1;
    });
  };

type RedactionRule = RegExp | ArgumentRule;

const RULES: readonly RedactionRule[] = [
  { start: HEADER, redact: headerValue },
  { start: HEADER_WORD, redact: headerWordValue },
  { start: NAME, redact: nameValue },
  ...REDACTION_PATTERNS,
  { start: FLAG, redact: wordValue },
  { start: MYSQL, redact: mysqlPasswords },
  { start: CURL, redact: curlCredentials },
  { start: /docker[ \t]+login\b/g, redact: passwordValue({ flags: ['-p'], joined: true }) },
  {
    start: /sshpass\b/g,
    redact: passwordValue({ flags: ['-p'], joined: true, wrapperOptions: ['-f', '-d', '-P'] }),
  },
  { start: /redis-cli\b/g, redact: passwordValue({ flags: ['-a', '--pass'], joined: false }) },
];

/** Whether a match starting at `index` counts. A match that does not resumes one character later. */
export type MatchFilter = (text: string, index: number) => boolean;

/**
 * Redacts only the token shapes in REDACTION_PATTERNS. For names and ids (a tool name, an agent type,
 * a model), where the argument rules would clip ordinary words such as `secret:scan`.
 */
export function redactTokens(text: string): string {
  let result = text;
  for (const pattern of REDACTION_PATTERNS) result = result.replace(pattern, REDACTED);
  return result;
}

export function redactSecrets(text: string, counts?: MatchFilter): string {
  let result = text;
  for (const rule of RULES) result = applyRule(result, rule, counts);
  return result;
}

function applyRule(text: string, rule: RedactionRule, counts?: MatchFilter): string {
  if (rule instanceof RegExp && counts === undefined) return text.replace(rule, REDACTED);
  const pattern = rule instanceof RegExp ? rule : rule.start;
  const quotes = rule instanceof RegExp ? undefined : new QuoteTracker(text);
  const spans: number[] = [];
  pattern.lastIndex = 0;
  for (let match = pattern.exec(text); match !== null; match = pattern.exec(text)) {
    if (counts !== undefined && !counts(text, match.index)) {
      pattern.lastIndex = match.index + 1;
      continue;
    }
    const first = spans.length;
    let resume = pattern.lastIndex;
    if (quotes === undefined || rule instanceof RegExp) spans.push(match.index, resume);
    else resume = rule.redact(text, match, quotes.advanceTo(match.index), spans);
    for (let k = first; k < spans.length; k += 2) quotes?.skipRedacted(spans[k], spans[k + 1]);
    pattern.lastIndex = resume;
  }
  if (spans.length === 0) return text;
  const kept = [text.slice(0, spans[0])];
  for (let k = 1; k < spans.length; k += 2) kept.push(text.slice(spans[k], spans[k + 1]));
  return kept.join(REDACTED);
}
