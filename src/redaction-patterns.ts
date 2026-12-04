// Canonical secret-redaction patterns. Shared by src/config.ts's redactSensitive()
// (used across the MCP server) and src/hooks/collector-script.ts's redact() (the hot-path
// hook binary, <5ms budget per invocation — this array literal has no runtime cost beyond
// what each consumer already pays). Previously these were two independently-maintained
// copies that silently drifted: collector-script.ts's list fell 8 patterns behind this one.
// Import from here rather than redefining — a single source of truth makes that drift
// structurally impossible.

// JSON escapes, ANSI colour codes and percent-escapes end in a letter or digit, so a flag
// right after one would otherwise look like the middle of a word.
const AFTER_ESCAPE = String.raw`\\[nrtbf]|\\u[0-9a-fA-F]{4}|(?:\x1b|\\u001[bB])\[[0-9;]{0,20}m|%[0-9a-fA-F]{2}`;
const CONTINUATION = String.raw`(?:\\\r?\n|\\\\\\n)`;

export const REDACTION_PATTERNS: readonly RegExp[] = [
  /(?:sk-|ghp_|gho_|ghs_|github_pat_|xoxb-|xoxp-|Bearer(?:\s|\\{1,2}[ \t])+)[A-Za-z0-9_-]{20,200}/g,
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
  /\b(?:vercel_|heroku_|dd_|pk_)[A-Za-z0-9_-]{20,}\b/gi,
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

// Where the shell word at `from` ends. Started `inside` a quote, it returns where that quote closes.
function readValue(text: string, from: number, context: Quote, inside: Quote = 'none'): number {
  return wordEnd(text, from, context, readParts(text, from, context, inside));
}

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

function bareWord(text: string, from: number, context: Quote): number {
  let i = from;
  for (;;) {
    i = skipPlain(text, i);
    const c = unitAt(text, i, context);
    if (c === EOF || c === CLOSE || isBlankOrOperator(c)) return i;
    i += unitLength(text, i, context);
    if (c === BACKSLASH) i = afterEscaped(text, i, context);
  }
}

// Free text with an odd apostrophe, a heredoc body or the " before $( reads as an open quote. A
// value that reaches that quote still takes each quoted part after it, and the word that follows,
// as in `'hunter 2'`, `-p'hunter2'` or `'hunter'"2"`.
function valueEnd(text: string, from: number, quote: Quote): number {
  let end = readValue(text, from, quote);
  for (let close = reopenedClose(text, end, quote); close >= 0;) {
    end = readValue(text, close + quoteWidth(text, end), quote);
    close = reopenedClose(text, end, quote);
  }
  return end;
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
// rest read the same, inside bash -c too, which a value read to the end of its word may not.
function plainTail(text: string, from: number, quote: Quote): number {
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
    if (close < 0) return end;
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

/** One level of bash quoting. Level 0 reads the text. A word that holds a quoted part may be a
 * command, as the word after bash -c is, or a JSON string, so the next level reads that word's
 * characters with this level's quotes and escapes removed, until the word ends. */
class Level {
  quote: Quote = 'none';
  escaped = false;
  // An unquoted $ waits for the next character, which may open $'…'.
  dollar = false;
  previous = -1;
  inner: Level | undefined;

  constructor(readonly depth: number) {}
}

const MAX_DEPTH = 4;
const NO_WORD_END = MAX_DEPTH + 1;
const ESCAPED_IN_DOUBLE = charTable('"\\$`');
const ESCAPED_IN_ANSI = charTable(`"'\\`);
// A hidden span reads as the plain characters of [REDACTED].
const HIDDEN = 0x5b;

/** Reads one character, and returns the depth of the outermost level whose word it ends. */
function feed(top: Level, read: number): number {
  let c = read;
  for (let level: Level | undefined = top; level !== undefined; level = level.inner) {
    const previous = level.previous;
    level.previous = c;
    if (level.escaped) {
      // An escaped blank does not end the word, so a # after it starts no comment.
      level.previous = BACKSLASH;
      level.escaped = false;
      if (level.quote === 'none') continue;
      // Inside "…" a backslash escapes only " \ $ ` and a line break, and inside $'…' it escapes
      // quotes and backslashes. JSON and $'…' write a blank as \n, \r or \t.
      if (c === 0x6e) c = LF;
      else if (c === 0x72) c = CR;
      else if (c === 0x74) c = 0x09;
      else if (c === LF && level.quote === 'double') return NO_WORD_END;
      else {
        const escapes = level.quote === 'double' ? ESCAPED_IN_DOUBLE : ESCAPED_IN_ANSI;
        if ((c >= 128 || escapes[c] !== 1) && level.inner !== undefined)
          feed(level.inner, BACKSLASH);
      }
      continue;
    }
    if (level.quote === 'comment') {
      if (c !== LF) return NO_WORD_END;
      level.quote = 'none';
      return endWord(level);
    }
    if (level.quote === 'single') {
      if (c !== SINGLE_QUOTE) continue;
      level.quote = 'none';
      return NO_WORD_END;
    }
    if (level.quote !== 'none') {
      if (c === BACKSLASH) level.escaped = true;
      else if (c === (level.quote === 'double' ? DOUBLE_QUOTE : SINGLE_QUOTE)) level.quote = 'none';
      else continue;
      return NO_WORD_END;
    }
    if (level.dollar) {
      level.dollar = false;
      if (c === SINGLE_QUOTE) return open(level, 'ansi');
      if (level.inner !== undefined) feed(level.inner, DOLLAR);
    }
    if (c === DOLLAR) level.dollar = true;
    else if (c === BACKSLASH) level.escaped = true;
    else if (c === DOUBLE_QUOTE) open(level, 'double');
    else if (c === SINGLE_QUOTE) open(level, 'single');
    else if (c === HASH && (previous < 0 || isBlankOrOperator(previous))) level.quote = 'comment';
    else if (isBlankOrOperator(c)) return endWord(level);
    else continue;
    return NO_WORD_END;
  }
  return NO_WORD_END;
}

function open(level: Level, quote: Quote): number {
  level.quote = quote;
  if (level.inner === undefined && level.depth < MAX_DEPTH)
    level.inner = new Level(level.depth + 1);
  return NO_WORD_END;
}

function endWord(level: Level): number {
  level.inner = undefined;
  return level.depth;
}

// A run of characters that no level treats as special changes only what each level saw last.
function skipQuiet(level: Level, text: string, from: number, to: number): number {
  let end = from;
  for (let c = text.charCodeAt(end); end < to && (c >= 128 || SPECIAL[c] !== 1);) {
    c = text.charCodeAt(++end);
  }
  if (end === from || text.charCodeAt(from) === HASH) return from;
  for (let l: Level | undefined = level; l !== undefined; l = l.inner) {
    if (l.escaped || l.dollar) return from;
    if (l.quote === 'comment') break;
  }
  for (let l: Level | undefined = level; l !== undefined; l = l.inner) {
    l.previous = text.charCodeAt(end - 1);
    if (l.quote === 'comment') break;
  }
  return end;
}

// An object lookup here made shapeOf() a third slower.
const quoteCode = (quote: Quote): number =>
  quote === 'none' ? 0 : quote === 'double' ? 1 : quote === 'single' ? 2 : quote === 'ansi' ? 3 : 4;

// The quote, escape and $ of each level down to `depth`, five bits a level. A missing level reads
// as a new one.
function shapeOf(level: Level, depth: number): number {
  let shape = 0;
  for (let l: Level | undefined = level; l !== undefined && l.depth <= depth; l = l.inner) {
    shape |= (quoteCode(l.quote) * 4 + (l.escaped ? 2 : 0) + (l.dollar ? 1 : 0)) << (5 * l.depth);
  }
  return shape;
}

function copyOf(level: Level): Level {
  const copy = new Level(level.depth);
  copy.quote = level.quote;
  copy.escaped = level.escaped;
  copy.dollar = level.dollar;
  copy.previous = level.previous;
  copy.inner = level.inner === undefined ? undefined : copyOf(level.inner);
  return copy;
}

function deepest(level: Level): number {
  let l = level;
  while (l.inner !== undefined) l = l.inner;
  return l.depth;
}

interface WordRead {
  readonly end: number;
  // Whether every level is in the quote it was in at the word's start, as it is after a hidden
  // value.
  readonly settles: boolean;
}

/** The quotes of the stored text, read up to a position at every level. A hidden span reads as
 * the plain characters of [REDACTED]. */
class Nest {
  private index = 0;
  private next = 0;
  private readonly top = new Level(0);

  constructor(
    private readonly text: string,
    private readonly spans: readonly number[],
  ) {}

  advanceTo(to: number, throughSpans = false): Quote {
    const { text, top, spans } = this;
    let i = this.index;
    let next = this.next;
    while (i < to || (throughSpans && next < spans.length && spans[next] <= i)) {
      if (next < spans.length && spans[next] <= i) {
        const end = spans[next + 1];
        next += 2;
        if (end > i) {
          feed(top, HIDDEN);
          i = end;
        }
        continue;
      }
      const quiet = skipQuiet(top, text, i, next < spans.length ? Math.min(to, spans[next]) : to);
      if (quiet > i) i = quiet;
      else feed(top, text.charCodeAt(i++));
    }
    this.index = i;
    this.next = next;
    return top.quote;
  }

  /** Reads up to `to`, or past it to the end of a hidden span it starts or lies in, and returns
   * where. */
  readTo(to: number): number {
    this.advanceTo(to, true);
    return this.index;
  }

  /** Whether the reading is inside a quote, or a word that holds one. */
  nested(): boolean {
    const { top } = this;
    return top.inner !== undefined || (top.quote !== 'none' && top.quote !== 'comment');
  }

  // Reads ahead, without moving the reading, the word at its position to where it ends at a level
  // of quoting the text holds there, or where the text's quote closes, for at most
  // MAX_QUOTED_PART characters, since the stored text may hide it otherwise. A JSON
  // escape such as \t ends it before its backslash. Inside '…' the command writes its own quote as
  // '\'' or '"'"', which closes the text's quote and opens it again, and a word that starts with
  // the quote that closes the text's goes on unquoted. The word's own quotes hold no command, so a
  // level they open neither ends it nor counts in whether it settles.
  readWord(): WordRead {
    const { text, index: from } = this;
    const top = copyOf(this.top);
    const watched = deepest(top);
    const start = shapeOf(top, watched);
    let { quote } = top;
    const limit = Math.min(text.length, from + MAX_QUOTED_PART);
    let before = start;
    let unit = from;
    let reopens = 0;
    for (let i = from; i < limit; i++) {
      i = skipQuiet(top, text, i, limit);
      if (i === limit) break;
      if (!top.escaped) {
        unit = i;
        before = shapeOf(top, watched);
      }
      const ends = feed(top, text.charCodeAt(i)) <= watched;
      if (!ends && (quote === 'none' || top.quote === quote || i < reopens)) continue;
      const width = ends || quote !== 'single' ? 1 : quoteWidth(text, i);
      if (width === 1 && i === from && !ends) {
        quote = top.quote;
        continue;
      }
      if (width === 1) return { end: unit, settles: before === start };
      reopens = i + width;
    }
    if (top.escaped) return { end: unit, settles: before === start };
    return { end: limit, settles: shapeOf(top, watched) === start };
  }
}

/** The spans a rule hides, in order, and the quotes of the text they leave. */
class Spans {
  readonly list: number[] = [];
  readonly nest: Nest;

  constructor(text: string) {
    this.nest = new Nest(text, this.list);
  }

  push(start: number, end: number): void {
    const from = Math.max(start, this.list[this.list.length - 1] ?? 0);
    if (end > from) this.list.push(from, end);
  }
}

/** Appends start and end pairs to redact, in order, and returns where the next search starts. */
type Redact = (text: string, match: RegExpExecArray, quote: Quote, spans: Spans) => number;

interface ArgumentRule {
  // Starts with a literal: a leading lookbehind runs at every position and tripled the cost of
  // a plain 1 MB command.
  readonly start: RegExp;
  readonly redact: Redact;
}

function pushValue(spans: Spans, spanStart: number, from: number, end: number): number {
  if (end > from) spans.push(spanStart, end);
  return end;
}

/** Where the earlier rule's span for a value starts and where it read the value from, when they
 * differ from the value's own, or null when it left the value in clear. */
type EarlierSpan = readonly [start: number, word: number] | null | undefined;

// Inside a quote, as in bash -c "…" or a JSON string, a value is read at every level of quoting
// the text holds there, and its word ends where it ends at any of them. A value that leaves each
// level in the quote it found is hidden whole, and any other keeps the characters that quote,
// split or comment the text. When the word the earlier rule read goes on past that end, the value
// is hidden as that rule hid it.
function hideValue(
  text: string,
  quote: Quote,
  spans: Spans,
  start: number,
  word: number,
  end: number,
  earlier?: EarlierSpan,
): number {
  // A value that starts inside a span hidden before it is read from that span's end.
  const from = end > word ? spans.nest.readTo(word) : end;
  if (from >= end || !spans.nest.nested()) return pushValue(spans, start, word, end);
  const read = spans.nest.readWord();
  // An earlier rule may have hidden quotes inside the word, so its levels cannot be read.
  if (earlier !== null && (end > read.end || text.slice(from, end).includes(REDACTED))) {
    return hideAsBefore(text, quote, spans, earlier?.[0] ?? start, earlier?.[1] ?? word, end);
  }
  let i = Math.max(start, from);
  while (i < read.end && QUOTING[text.charCodeAt(i)] !== 1) i++;
  if (i === read.end || read.settles) return pushValue(spans, start, from, read.end);
  return hideBetween(text, spans, start, read.end, i);
}

// The earlier rule hid a value whole, but kept each quote, backslash and $ of one whose quoted part
// the text's quote outlasts.
function hideAsBefore(
  text: string,
  quote: Quote,
  spans: Spans,
  start: number,
  word: number,
  end: number,
): number {
  let i = Math.max(start, word);
  while (i < end && QUOTING[text.charCodeAt(i)] !== 1) i++;
  if (i === end || !outlastsQuote(text, word, end, quote))
    return pushValue(spans, start, word, end);
  for (; i < end; i++) {
    if (QUOTING[text.charCodeAt(i)] !== 1) continue;
    pushValue(spans, start, start, i);
    start = i + 1;
  }
  return pushValue(spans, start, start, end);
}

// Hides [start, end) but, from `from` on, the characters that quote, split or comment the text, so
// bash and classifyBash() read the rest the same whichever way they read the hidden part. A run of
// backslashes escapes the character after it at some level of quoting, so both stay when that
// character quotes, or is the n, r or t of a JSON blank, and with `splitters` when it splits or
// comments too. They are hidden together otherwise.
function hideBetween(
  text: string,
  spans: Spans,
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
      if (next < end && kept[after] !== 1 && after !== 0x6e && after !== 0x72 && after !== 0x74) {
        i = next;
        continue;
      }
      next = Math.min(next + 1, end);
    } else if (KEPT[c] !== 1) continue;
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
// the quote outside the header's, is redacted after the closing quote, which stays.
function pushGlued(
  text: string,
  spans: Spans,
  close: number,
  outside: Quote,
  width = unitLength(text, close, outside),
): number {
  const next = close + width;
  return pushValue(spans, next, next, plainTail(text, next, outside));
}

// A header's quote may close the text's instead of opening its own, as after an apostrophe in prose,
// and then bash reads the value unquoted. A value whose quote the text's outlasts, or that never
// closes, is read as a bare word, and is hidden around the characters that quote, split or comment
// the text, since bash may read it either way.
function hideHeaderValue(
  text: string,
  spans: Spans,
  start: number,
  from: number,
  end: number,
  parts: number,
): number {
  if (parts >= 0 || end === from) return pushValue(spans, start, from, end);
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
    ? pushGlued(text, spans, end, quote)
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
  spans: Spans,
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
  spans: Spans,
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

// Not a closure in curlCredentials: one per curl command made 1 MB of curl -H commands 25% slower.
function redactCurlValue(
  text: string,
  quote: Quote,
  spans: Spans,
  kind: CurlValue,
  start: number,
  from: number,
  end: number,
  earlier?: EarlierSpan,
): void {
  if (kind === 'credential') hideValue(text, quote, spans, start, from, end, earlier);
  if (kind !== 'header') return;
  CURL_HEADER.lastIndex = from;
  const header = CURL_HEADER.exec(text);
  if (header !== null) headerValue(text, header, quote, spans);
}

// The values of -u, -U, -b, -t and the long credential options are redacted, in the same word
// (-uuser:pw, -sSu user:pw, --user=user:pw) or the next. So is a credential header after a bundled
// -H (-sSH X-Api-Key:…, -sHX-Api-Key:…). Another option's value, as in -o -t.txt, is skipped.
const curlCredentials: Redact = (text, match, quote, spans) => {
  let pending: { start?: number; kind: CurlValue; earlierStart?: number } | undefined;
  return commandWords(text, match, quote, (from, end) => {
    if (pending !== undefined) {
      const { start, kind, earlierStart } = pending;
      const earlier: EarlierSpan = earlierStart === undefined ? null : [earlierStart, from];
      redactCurlValue(text, quote, spans, kind, start ?? from, from, end, earlier);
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
        pending = { start: from, kind: credential ? 'credential' : 'other', earlierStart: from };
      }
      return;
    }
    if (name[0] !== '-') return;
    for (let k = 1; k < word.length; k++) {
      const c = word.charCodeAt(k);
      if (c >= 128 || CURL_TAKES_VALUE[c] !== 1) continue;
      const kind = curlShortValue(c);
      // A quote before the letter, as in -"u" or "-u", may close after it, so the value is hidden
      // alone when it is the next word, or with all of its own.
      const quoted = QUOTED.test(word.slice(0, k));
      const start = k === 1 ? from : from + k;
      // The earlier rule left the value of a word that starts with a quote or backslash, as "-u"
      // or \-u, in clear, and hid the value of -"u" from the letter on.
      const earlierStart = word[0] === '-' ? start : undefined;
      const earlier: EarlierSpan = earlierStart === undefined ? null : [start, from + k + 1];
      if (ONLY_QUOTES.test(word.slice(k + 1)))
        pending = { start: quoted ? undefined : start, kind, earlierStart };
      else if (quoted && kind === 'credential')
        hideValue(text, quote, spans, from, from, end, earlier);
      else redactCurlValue(text, quote, spans, kind, start, from + k + 1, end, earlier);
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

export function redactSecrets(text: string, counts?: MatchFilter): string {
  let result = text;
  for (const rule of RULES) result = applyRule(result, rule, counts);
  return result;
}

function applyRule(text: string, rule: RedactionRule, counts?: MatchFilter): string {
  if (rule instanceof RegExp && counts === undefined) return text.replace(rule, REDACTED);
  const pattern = rule instanceof RegExp ? rule : rule.start;
  const spans = new Spans(text);
  pattern.lastIndex = 0;
  for (let match = pattern.exec(text); match !== null; match = pattern.exec(text)) {
    if (counts !== undefined && !counts(text, match.index)) {
      pattern.lastIndex = match.index + 1;
      continue;
    }
    if (rule instanceof RegExp) spans.list.push(match.index, pattern.lastIndex);
    else pattern.lastIndex = rule.redact(text, match, spans.nest.advanceTo(match.index), spans);
  }
  const { list } = spans;
  if (list.length === 0) return text;
  const kept = [text.slice(0, list[0])];
  for (let k = 1; k < list.length; k += 2) kept.push(text.slice(list[k], list[k + 1]));
  return kept.join(REDACTED);
}
