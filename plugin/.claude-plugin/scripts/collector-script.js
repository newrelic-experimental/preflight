#!/usr/bin/env node

// src/hooks/collector-script.ts
import { readFileSync as readFileSync2, writeFileSync as writeFileSync2, mkdirSync as mkdirSync3, existsSync, utimesSync } from "node:fs";
import { resolve as resolve3, dirname as dirname3 } from "node:path";
import { homedir } from "node:os";
import { createHash as createHash2 } from "node:crypto";

// src/redaction-patterns.ts
var AFTER_ESCAPE = String.raw`\\[nrtbf]|\\u[0-9a-fA-F]{4}|(?:\x1b|\\u001[bB])\[[0-9;]{0,20}m|\\(?:033|x1[bB])\[[0-9;]{0,20}m|%[0-9a-fA-F]{2}`;
var CONTINUATION = String.raw`(?:\\\r?\n|\\\\\\n)`;
var REDACTION_PATTERNS = [
  // A bare sk- key starts a word. Inside one (task-…, desk-…, risk-…) it is part of a name. An escape
  // ends in a letter or digit, so a key right after one still starts a word. The vendor-specific
  // sk-ant-, sk-proj-, sk-svcacct- and sk-admin- forms match anywhere when 40 or more key characters
  // follow, since real keys are far longer than a name. The other prefixes match anywhere: a token
  // glued to other characters is still a token.
  new RegExp(
    String.raw`(?:(?:(?<![A-Za-z0-9])|(?<=${AFTER_ESCAPE}))sk-|sk-(?:ant|proj|svcacct|admin)-(?=[A-Za-z0-9_-]{40})|ghp_|gho_|ghs_|github_pat_|xoxb-|xoxp-|Bearer(?:\s|\\{1,2}[ \t])+)[A-Za-z0-9_-]{20,200}`,
    "g"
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
  /aws_secret_access_key(?:[ \t]*[=:][ \t]*|[ \t]+)(?:\\"[A-Za-z0-9/+]{40}\\"|"[A-Za-z0-9/+]{40}"|'[A-Za-z0-9/+]{40}'|[A-Za-z0-9/+]{40}(?![A-Za-z0-9/+]))/gi
];
var BACKSLASH = 92;
var DOUBLE_QUOTE = 34;
var SINGLE_QUOTE = 39;
var DOLLAR = 36;
var HASH = 35;
var LF = 10;
var CR = 13;
var EOF = -1;
var CLOSE = -2;
var PLAIN = -3;
var MAX_QUOTED_PART = 4096;
var REDACTED = "[REDACTED]";
var charTable = (chars) => Uint8Array.from({ length: 128 }, (_, c) => chars.includes(String.fromCharCode(c)) ? 1 : 0);
var OPERATORS = ";|&()<>`";
var OPERATOR = charTable(OPERATORS);
var SPECIAL = charTable(`	
\v\f\r ${OPERATORS}"'\\$`);
var QUOTING = charTable(`"'\\$`);
var KEPT = charTable(`	
\v\f\r ${OPERATORS}"'\\$#`);
var JSON_BLANK = charTable("nrt");
var JSON_SEPARATOR = charTable(",:");
var isSpace = (c) => c === 32 || c >= 9 && c <= 13;
var isBlank = (c) => c === 32 || c === 9;
var isOperator = (c) => c >= 0 && c < 128 && OPERATOR[c] === 1;
var isBlankOrOperator = (c) => isSpace(c) || isOperator(c);
function cutAtWord(text, end) {
  let start = end;
  if (!isSpace(text.charCodeAt(end))) {
    while (start > 0 && !isSpace(text.charCodeAt(start - 1))) start--;
  }
  return text.slice(0, start);
}
function skipPlain(text, from) {
  let i = from;
  while (i < text.length) {
    const c = text.charCodeAt(i);
    if (c < 128 && SPECIAL[c] === 1) break;
    i++;
  }
  return i;
}
function unitAt(text, i, context) {
  if (i >= text.length) return EOF;
  const c = text.charCodeAt(i);
  if (context === "double") {
    if (c === DOUBLE_QUOTE) return CLOSE;
    if (c !== BACKSLASH || i + 1 >= text.length) return c;
    const escaped = text.charCodeAt(i + 1);
    if (escaped === DOUBLE_QUOTE || escaped === BACKSLASH) return escaped;
    if (escaped === 110) return LF;
    if (escaped === 114) return CR;
    return escaped === 116 ? 9 : PLAIN;
  }
  if (context === "comment") return c === LF ? CLOSE : c;
  if (beforeInnerQuote(text, i, context)) return CLOSE;
  return c === SINGLE_QUOTE && context !== "none" ? CLOSE : c;
}
function beforeInnerQuote(text, i, context) {
  const c = text.charCodeAt(i);
  return context === "single" && (c === BACKSLASH || c === DOLLAR) && quoteWidth(text, i + 1) > 1;
}
function unitLength(text, i, context) {
  return context === "double" && text.charCodeAt(i) === BACKSLASH && i + 1 < text.length ? 2 : 1;
}
var OUTLASTED = -1;
var UNCLOSED = -2;
function wordEnd(text, from, context, parts) {
  return parts < 0 ? bareWord(text, from, context) : parts;
}
function readParts(text, from, context, inside) {
  let i = from;
  let part = inside;
  let opened = from - 1;
  let dollar = false;
  for (; ; ) {
    const plain = skipPlain(text, i);
    if (plain > i) {
      i = plain;
      dollar = false;
    }
    const c = unitAt(text, i, context);
    if (part !== "none") {
      if (c === CLOSE) return OUTLASTED;
      if (c === EOF) return UNCLOSED;
      if (i - opened - 1 > MAX_QUOTED_PART) return plainPrefix(text, from);
    } else if (c === EOF || c === CLOSE || isBlankOrOperator(c)) {
      return i;
    }
    const at = i;
    i += unitLength(text, i, context);
    if (c === BACKSLASH && part !== "single") {
      i = afterEscaped(text, i, context);
    } else if (part === "none" && (c === DOUBLE_QUOTE || c === SINGLE_QUOTE)) {
      part = c === DOUBLE_QUOTE ? "double" : dollar ? "ansi" : "single";
      opened = at;
    } else if (part !== "none" && c === (part === "double" ? DOUBLE_QUOTE : SINGLE_QUOTE)) {
      if (inside !== "none") return at;
      part = "none";
    }
    dollar = c === DOLLAR;
  }
}
function afterEscaped(text, from, context) {
  const escaped = unitAt(text, from, context);
  if (escaped === EOF || escaped === CLOSE && !beforeInnerQuote(text, from, context)) return from;
  const i = from + unitLength(text, from, context);
  return escaped === CR && unitAt(text, i, context) === LF ? i + unitLength(text, i, context) : i;
}
var endsCommand = (c) => isOperator(c) || c === LF || c === CR;
function bareWord(text, from, context, ends = isBlankOrOperator) {
  let i = from;
  for (; ; ) {
    i = skipPlain(text, i);
    const c = unitAt(text, i, context);
    if (c === EOF || c === CLOSE || ends(c)) return i;
    i += unitLength(text, i, context);
    if (c === BACKSLASH) i = afterEscaped(text, i, context);
  }
}
function valueEnd(text, from, quote) {
  for (let at = from; ; ) {
    const parts = readParts(text, at, quote, "none");
    const end = parts === OUTLASTED ? outlastedEnd(text, at, quote) : wordEnd(text, at, quote, parts);
    const close = reopenedClose(text, end, quote);
    if (close < 0) return end;
    at = close + quoteWidth(text, end);
  }
}
function outlastedEnd(text, from, quote) {
  const end = bareWord(text, from, quote, endsCommand);
  return unitAt(text, end, quote) === CLOSE && !mayEndCommand(text, from, end) && !(quote === "double" && substitutes(text, from)) ? end : bareWord(text, from, quote);
}
function mayEndCommand(text, from, end) {
  if (text.slice(from, end).includes(REDACTED)) return true;
  for (let i = from; i < end; i++) {
    if (text.charCodeAt(i) !== BACKSLASH) continue;
    const after = text.charCodeAt(i + 1);
    if (isOperator(after) || after === LF || after === CR || after === 110 || after === 114)
      return true;
  }
  return false;
}
function substitutes(text, from) {
  for (let i = from - 1; i >= 0; i--) {
    const c = text.charCodeAt(i);
    if (c === 96 || c === 40 && text.charCodeAt(i - 1) === DOLLAR) return true;
    if (c !== DOUBLE_QUOTE) continue;
    let k = i;
    while (k > 0 && text.charCodeAt(k - 1) === BACKSLASH) k--;
    if ((i - k) % 2 === 0) return false;
  }
  return true;
}
function reopenedClose(text, at, quote) {
  if (quote === "comment" || unitAt(text, at, quote) !== CLOSE) return -1;
  return plainPartClose(text, at, quoteWidth(text, at));
}
function quoteWidth(text, at) {
  if (text.startsWith(`'\\''`, at)) return 4;
  return text.startsWith(`'"'"'`, at) ? 5 : 1;
}
function plainPartClose(text, at, width) {
  const limit = at + width + MAX_QUOTED_PART;
  const word = skipPlain(text, at + width);
  const i = plainRun(text, word);
  const closes = text.slice(i, i + width) === text.slice(at, at + width);
  return closes && (i === word || i <= limit) ? i : -1;
}
function plainRun(text, from) {
  if (text.charCodeAt(from) === HASH && isBlank(text.charCodeAt(from - 1))) return from;
  let i = skipPlain(text, from);
  while (isBlank(text.charCodeAt(i)) && text.charCodeAt(i + 1) !== HASH) {
    i = skipPlain(text, i + 1);
  }
  return i;
}
function plainTail(text, from, quote, spans) {
  let start = from;
  for (let end = skipPlain(text, from); ; ) {
    const ansi = text.charCodeAt(end) === DOLLAR && text.charCodeAt(end + 1) === SINGLE_QUOTE;
    const at = ansi ? end + 1 : end;
    const c = text.charCodeAt(at);
    const width = quote === "double" && c === BACKSLASH && text.charCodeAt(at + 1) === DOUBLE_QUOTE ? 2 : c === SINGLE_QUOTE || c === DOUBLE_QUOTE ? 1 : 0;
    const close = width === 0 ? -1 : plainPartClose(text, at, width);
    if (close < 0) return spans === void 0 ? end : pushValue(spans, start, start, end);
    if (ansi && spans !== void 0 && start === from) {
      pushValue(spans, start, start, end);
      pushValue(spans, at + 1, at + 1, close);
      start = close + 1;
    }
    end = skipPlain(text, close + width);
  }
}
function plainPrefix(text, from) {
  let i = skipPlain(text, from);
  while (text.charCodeAt(i) === DOLLAR) i = skipPlain(text, i + 1);
  return i;
}
var QuoteTracker = class {
  constructor(text) {
    this.text = text;
  }
  text;
  index = 0;
  quote = "none";
  dollar = false;
  advanceTo(to) {
    const { text } = this;
    let { index: i, quote, dollar } = this;
    for (; i < to; i++) {
      const c = text.charCodeAt(i);
      if (quote === "comment") {
        if (c === LF) quote = "none";
      } else if (quote === "single") {
        if (c === SINGLE_QUOTE) quote = "none";
      } else if (c === BACKSLASH) {
        i++;
      } else if (quote === "none") {
        if (c === DOUBLE_QUOTE) quote = "double";
        else if (c === SINGLE_QUOTE) quote = dollar ? "ansi" : "single";
        else if (c === HASH && (i === 0 || isBlankOrOperator(text.charCodeAt(i - 1))))
          quote = "comment";
      } else if (c === (quote === "double" ? DOUBLE_QUOTE : SINGLE_QUOTE)) {
        quote = "none";
      }
      dollar = c === DOLLAR;
    }
    this.index = i;
    this.quote = quote;
    this.dollar = dollar;
    return quote;
  }
  skipRedacted(start, end) {
    this.advanceTo(start);
    this.index = Math.max(this.index, end);
    this.dollar = false;
  }
};
function pushValue(spans, spanStart, from, end) {
  if (end > from) spans.push(spanStart, end);
  return end;
}
function breaksWord(text, from, end) {
  for (let i = from; i < end; i++) {
    const c = text.charCodeAt(i);
    if (isBlankOrOperator(c) || c === HASH) return true;
    if (c === BACKSLASH && i + 1 < end && JSON_BLANK[text.charCodeAt(i + 1)] === 1) return true;
  }
  return false;
}
function pairsAlike(text, from, end) {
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
function hideValue(text, quote, spans, start, word, end) {
  const from = Math.max(start, word);
  let i = from;
  while (i < end && QUOTING[text.charCodeAt(i)] !== 1) i++;
  if (i === end) return pushValue(spans, start, word, end);
  const nested = quote !== "none" && quote !== "comment";
  if (nested && end - from <= MAX_QUOTED_PART && !pairsAlike(text, from, end) && !breaksWord(text, from, end) && !text.slice(from, end).includes(REDACTED))
    return hideBetween(text, spans, start, end, from);
  if (!outlastsQuote(text, word, end, quote)) return pushValue(spans, start, word, end);
  return hideBetween(text, spans, start, end, from);
}
function hideToWordBreak(text, spans, from, end) {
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
function hideBetween(text, spans, start, end, from, splitters = true) {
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
    } else if (KEPT[c] !== 1 && !(JSON_SEPARATOR[c] === 1 && text.charCodeAt(i - 1) === DOUBLE_QUOTE))
      continue;
    pushValue(spans, start, start, i);
    start = next;
    i = next - 1;
  }
  return pushValue(spans, start, start, end);
}
function outlastsQuote(text, from, end, quote) {
  if (quote === "none" || quote === "comment") return false;
  for (let i = from; ; ) {
    const partsEnd = readParts(text, i, quote, "none");
    if (partsEnd < 0) return partsEnd === OUTLASTED;
    const close = reopenedClose(text, partsEnd, quote);
    if (close < 0 || close >= end) return false;
    i = close + quoteWidth(text, partsEnd);
  }
}
var QUOTE = String.raw`\\"|"|'`;
var INNER_QUOTE = String.raw`'(?:\\{1,2}'|\\?"'\\?")'`;
var WORD_QUOTE = String.raw`${INNER_QUOTE}|${QUOTE}`;
var KEY_HEADER = String.raw`(?:x-)?(?:api-?key|auth-token|access-token)`;
var AUTH_HEADER = String.raw`(?:proxy-)?authorization`;
var BLANK = String.raw`(?:\\{0,2}[ \t])`;
var CREDENTIAL_HEADER = String.raw`(?:${KEY_HEADER}(?:[ \t]{0,4}:[ \t]{0,4}|${BLANK}{1,4})|${AUTH_HEADER}${BLANK}{0,4}:${BLANK}{0,4}basic${BLANK}{1,4})`;
var HEADER = new RegExp(
  String.raw`((?:-H|--(?:proxy-)?header)(?:[\s=]|${CONTINUATION}){0,8}(${QUOTE})?)${CREDENTIAL_HEADER}`,
  "gi"
);
var CURL_HEADER = new RegExp(
  String.raw`((?:${CONTINUATION})*(${QUOTE})?)${CREDENTIAL_HEADER}`,
  "iy"
);
var UNESCAPED_QUOTE = String.raw`(?:(?<!\\)(${WORD_QUOTE}))`;
var HEADER_WORD = new RegExp(
  String.raw`:(?<=${UNESCAPED_QUOTE}?(?:${KEY_HEADER}|${AUTH_HEADER}):)(${WORD_QUOTE})?(?:(?<=${KEY_HEADER}:(?:${WORD_QUOTE})?)|${BLANK}{0,4}basic${BLANK}{1,4})`,
  "gi"
);
var quoteOpenedBy = (opener, quote) => {
  if (opener === "'") return "single";
  return opener === '"' || opener === '\\"' && quote === "double" ? "double" : "none";
};
var closesQuote = (text, end, outside, inside) => inside !== "none" && unitAt(text, end, outside) === (inside === "double" ? DOUBLE_QUOTE : SINGLE_QUOTE);
function pushGlued(text, spans, close, outside, width = unitLength(text, close, outside), empty = false) {
  const next = close + width;
  if (empty) return plainTail(text, next, outside, spans);
  return pushValue(spans, next, next, plainTail(text, next, outside));
}
function hideHeaderValue(text, spans, start, from, end, parts) {
  if (parts >= 0 || end === from) {
    const dollar = text.charCodeAt(end - 1) === DOLLAR && text.charCodeAt(end) === SINGLE_QUOTE && text.charCodeAt(end - 2) !== BACKSLASH;
    return pushValue(spans, start, from, dollar ? end - 1 : end);
  }
  const comment = text.charCodeAt(from) === HASH && text.charCodeAt(from - 2) !== BACKSLASH;
  return hideBetween(text, spans, start, end, comment ? Math.max(start, from - 1) : from, false);
}
function nameRuleReadsOn(text, colon, end, quote) {
  ENDS_IN_SECRET_NAME.lastIndex = colon;
  if (!ENDS_IN_SECRET_NAME.test(text)) return false;
  const close = isBlank(unitAt(text, end, quote)) ? plainRun(text, end) : end;
  if (unitAt(text, close, quote) !== CLOSE) return false;
  return close > end || valueEnd(text, close + 1, quote) > close + 1;
}
var headerValue = (text, match, quote, spans) => {
  const start = match.index + match[1].length;
  const from = match.index + match[0].length;
  const inside = quoteOpenedBy(match[2], quote);
  const close = reopenedClose(text, start - (match[2]?.length ?? 0), quote);
  const parts = close >= 0 ? close : readParts(text, from, quote, inside);
  const end = wordEnd(text, from, quote, parts);
  if (inside === "none") hideValue(text, quote, spans, start, from, end);
  else hideHeaderValue(text, spans, start, from, end, parts);
  return close >= 0 || closesQuote(text, end, quote, inside) ? pushGlued(text, spans, end, quote, void 0, end === from) : end;
};
var INNER_QUOTE_WORD = new RegExp(String.raw`^(?:${INNER_QUOTE})$`);
var isInnerQuote = (opener) => opener !== void 0 && INNER_QUOTE_WORD.test(opener);
var INNER_QUOTE_FORMS = [`'\\''`, `'"'"'`];
var ESCAPED_INNER_QUOTE_FORMS = [`'\\\\''`, `'\\"'\\"'`];
function innerQuoteWidth(text, at, opener) {
  const forms = /\\[\\"]/.test(opener) ? ESCAPED_INNER_QUOTE_FORMS : INNER_QUOTE_FORMS;
  return forms.find((form) => text.startsWith(form, at))?.length ?? 0;
}
function innerPartClose(text, from, opener, quote) {
  for (let i = skipPlain(text, from); i - from <= MAX_QUOTED_PART; i = skipPlain(text, i)) {
    if (innerQuoteWidth(text, i, opener) > 0) return i;
    const unit = unitAt(text, i, quote);
    if (unit === EOF || unit === SINGLE_QUOTE) return -1;
    if (unit === CLOSE && !beforeInnerQuote(text, i, quote)) return -1;
    i += unitLength(text, i, quote);
  }
  return -1;
}
function innerHeaderWord(text, match, opener, quote, spans) {
  const after = match[2];
  const start = match.index + 1 + (after?.length ?? 0);
  const from = match.index + match[0].length;
  if (after !== void 0 && isInnerQuote(match[1]) && from === start) {
    return pushGlued(text, spans, match.index + 1, quote, after.length);
  }
  const close = after === void 0 ? innerPartClose(text, from, opener, quote) : plainPartClose(text, match.index + 1, after.length);
  if (close < 0 && after === void 0) return quotedHeaderWord(text, match, "'", quote, spans);
  if (close < 0) return pushValue(spans, start, from, plainRun(text, from));
  const plain = plainRun(text, from);
  const end = /^[\\$]+$/.test(text.slice(plain, close)) ? plain : close;
  pushValue(spans, start, from, end);
  return pushGlued(text, spans, close, quote, innerQuoteWidth(text, close, opener));
}
var headerWordValue = (text, match, quote, spans) => {
  const opener = match[2] ?? match[1];
  if (isInnerQuote(opener)) return innerHeaderWord(text, match, opener, quote, spans);
  return quotedHeaderWord(text, match, match[1], quote, spans);
};
function quotedHeaderWord(text, match, nameQuote, quote, spans) {
  const after = match[2];
  const from = match.index + match[0].length;
  const start = match.index + 1 + (after?.length ?? 0);
  const close = after !== void 0 ? reopenedClose(text, match.index + 1, quote) : nameQuote !== void 0 ? reopenedClose(
    text,
    text.lastIndexOf(nameQuote, match.index),
    quoteOpenedBy(nameQuote, quote)
  ) : -1;
  const before = quote === "none" ? void 0 : nameQuote;
  const beforeOpensQuote = quoteOpenedBy(before, "none") === (quote === "ansi" ? "single" : quote);
  const outside = after !== void 0 ? quote : before === void 0 ? quoteOpenedBy(nameQuote, quote) : beforeOpensQuote ? "none" : quote;
  const inside = quoteOpenedBy(after ?? before, outside);
  if (close < 0 && inside === "none") return from;
  const parts = close >= 0 ? close : readParts(text, from, outside, inside);
  const end = wordEnd(text, from, outside, parts);
  const laterRuleReadsOn = parts < 0 && (nameQuote !== void 0 && plainTail(text, end, outside) > end || nameRuleReadsOn(text, match.index, end, outside));
  if (laterRuleReadsOn) pushValue(spans, start, from, end);
  else hideHeaderValue(text, spans, start, from, end, parts);
  return close >= 0 || closesQuote(text, end, outside, inside) ? pushGlued(text, spans, end, outside) : end;
}
var SECRET_NAME = String.raw`(?:API_KEY|SECRET|TOKEN|PASSWORD|PASSPHRASE|PRIVATE_KEY)`;
var SECRET_WORD = String.raw`(?:token|password|passwd|secret|(?:api|access|secret|private)[-_]?key)`;
var SECRET_KEY = new RegExp(
  String.raw`(?:${SECRET_NAME}|${SECRET_WORD}|${AUTH_HEADER})$`,
  "i"
);
var NAME = new RegExp(String.raw`${SECRET_NAME}(?![a-z])\s*[=:]\s*`, "gi");
var ENDS_IN_SECRET_NAME = new RegExp(String.raw`(?<=${SECRET_NAME})`, "iy");
var FLAG = new RegExp(
  String.raw`-(?<=(?:^|[^\w-]|${AFTER_ESCAPE})-)-?(?:[a-z0-9]+[-_])*${SECRET_WORD}(?:=[ \t]*|(?:[ \t]|${CONTINUATION})+(?![ \t-]|${CONTINUATION}))`,
  "gi"
);
var wordValue = (text, match, quote, spans) => {
  const from = match.index + match[0].length;
  return hideValue(text, quote, spans, match.index, from, valueEnd(text, from, quote));
};
var nameValue = (text, match, quote, spans) => {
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
var MYSQL = /(?:mysql(?:dump|admin)?|mariadb)\b/g;
var ESCAPED_P = new RegExp(String.raw`(?<=${AFTER_ESCAPE})-p`, "y");
var PORT_MAPPING = /[\d.]+:\d/y;
var REDIRECT = /&>>?|[<>][<>&|]*/y;
var CONTINUATION_AT = new RegExp(CONTINUATION, "y");
var CONTINUATION_END = new RegExp(String.raw`(?:${CONTINUATION})$`);
function continuationBefore(text, from, end) {
  const last = text.charCodeAt(end - 1);
  if (last !== LF && last !== 110) return 0;
  return CONTINUATION_END.exec(text.slice(Math.max(from, end - 4), end))?.[0].length ?? 0;
}
var WORD_START = new RegExp(String.raw`(?<!\w)|(?<=${AFTER_ESCAPE})`, "y");
function startsWord(text, index) {
  WORD_START.lastIndex = index;
  return WORD_START.test(text);
}
function commandWords(text, match, quote, visit) {
  let i = match.index + match[0].length;
  if (!startsWord(text, match.index)) return i;
  for (; ; ) {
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
    if ("<>&".includes(text[i]) && REDIRECT.test(text)) {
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
var mysqlPasswords = (text, match, quote, spans) => commandWords(text, match, quote, (from, end) => {
  const flag = passwordFlag(text, from, end);
  if (flag >= 0) hideValue(text, quote, spans, flag, from, end);
});
function passwordFlag(text, from, end) {
  for (let flag = from; flag + 2 < end; flag++) {
    if (text.charCodeAt(flag) !== 45 || text.charCodeAt(flag + 1) !== 112) continue;
    ESCAPED_P.lastIndex = flag;
    if (flag > from && !ESCAPED_P.test(text)) continue;
    PORT_MAPPING.lastIndex = flag + 2;
    return PORT_MAPPING.test(text) ? -1 : flag;
  }
  return -1;
}
var CURL = /curl\b/g;
var CURL_LONG_TAKES_VALUE = new Set(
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
  `.trim().split(/\s+/)
);
var CURL_LONG_CREDENTIAL = /* @__PURE__ */ new Set([
  "--cookie",
  "--oauth2-bearer",
  "--pass",
  "--proxy-pass",
  "--proxy-tlspassword",
  "--proxy-user",
  "--tlspassword",
  "--user"
]);
var CURL_TAKES_VALUE = charTable("AbcCdDeEFHKmoPQrtTuUwxXyYz");
var CURL_CREDENTIAL = charTable("btuU");
var ONLY_QUOTES = /^(?:\\*["'])*$/;
var QUOTED = /["']/;
function curlLongName(word) {
  const equals = word.indexOf("=");
  return (equals < 0 ? word : word.slice(0, equals)).replace(/["'\\]/g, "");
}
var CURL_SHORT_HEADER = "H".charCodeAt(0);
var curlShortValue = (c) => {
  if (c === CURL_SHORT_HEADER) return "header";
  return CURL_CREDENTIAL[c] === 1 ? "credential" : "other";
};
function redactCurlValue(text, quote, spans, kind, start, from, end, flag = "none") {
  if (kind === "credential" && flag === "none") hideValue(text, quote, spans, start, from, end);
  else if (kind === "credential" && flag === "inside") hideBetween(text, spans, from, end, from);
  else if (kind === "credential") hideToWordBreak(text, spans, from, end);
  if (kind !== "header") return;
  CURL_HEADER.lastIndex = from;
  const header = CURL_HEADER.exec(text);
  if (header !== null) headerValue(text, header, quote, spans);
}
var curlCredentials = (text, match, quote, spans) => {
  let pending;
  return commandWords(text, match, quote, (from, end) => {
    if (pending !== void 0) {
      redactCurlValue(text, quote, spans, pending.kind, pending.start, from, end, pending.flag);
      pending = void 0;
      return;
    }
    const word = text.slice(from, end);
    const name = curlLongName(word);
    if (name.startsWith("--")) {
      const credential = CURL_LONG_CREDENTIAL.has(name);
      if (word.includes("=")) {
        if (credential) hideValue(text, quote, spans, from, from, end);
      } else if (credential || CURL_LONG_TAKES_VALUE.has(name)) {
        pending = { start: from, kind: credential ? "credential" : "other", flag: "none" };
      }
      return;
    }
    if (name[0] !== "-") return;
    for (let k = 1; k < word.length; k++) {
      const c = word.charCodeAt(k);
      if (c >= 128 || CURL_TAKES_VALUE[c] !== 1) continue;
      const start = k === 1 ? from : from + k;
      const kind = curlShortValue(c);
      const flag = word[0] !== "-" ? "leading" : QUOTED.test(word.slice(0, k)) ? "inside" : "none";
      if (ONLY_QUOTES.test(word.slice(k + 1))) pending = { start, kind, flag };
      else if (flag === "none" || kind !== "credential")
        redactCurlValue(text, quote, spans, kind, start, from + k + 1, end);
      else redactCurlValue(text, quote, spans, kind, from, from, end, flag);
      return;
    }
  });
};
var passwordValue = ({ flags, joined, wrapperOptions }) => (text, match, quote, spans) => {
  let pending = -1;
  let skipNext = false;
  let wrapped = false;
  return commandWords(text, match, quote, (from, end) => {
    const word = text.slice(from, end);
    if (pending >= 0 && word[0] !== "-") hideValue(text, quote, spans, pending, from, end);
    else if (wrapped || skipNext) skipNext = false;
    else if (flags.includes(word)) pending = from;
    else if (joined && flags.some((flag) => word.startsWith(flag)))
      hideValue(text, quote, spans, from, from, end);
    else if (wrapperOptions !== void 0) {
      wrapped = word[0] !== "-";
      skipNext = wrapperOptions.includes(word);
    }
    if (pending !== from) pending = -1;
  });
};
var RULES = [
  { start: HEADER, redact: headerValue },
  { start: HEADER_WORD, redact: headerWordValue },
  { start: NAME, redact: nameValue },
  ...REDACTION_PATTERNS,
  { start: FLAG, redact: wordValue },
  { start: MYSQL, redact: mysqlPasswords },
  { start: CURL, redact: curlCredentials },
  { start: /docker[ \t]+login\b/g, redact: passwordValue({ flags: ["-p"], joined: true }) },
  {
    start: /sshpass\b/g,
    redact: passwordValue({ flags: ["-p"], joined: true, wrapperOptions: ["-f", "-d", "-P"] })
  },
  { start: /redis-cli\b/g, redact: passwordValue({ flags: ["-a", "--pass"], joined: false }) }
];
function redactSecrets(text, counts) {
  let result = text;
  for (const rule of RULES) result = applyRule(result, rule, counts);
  return result;
}
function applyRule(text, rule, counts) {
  if (rule instanceof RegExp && counts === void 0) return text.replace(rule, REDACTED);
  const pattern = rule instanceof RegExp ? rule : rule.start;
  const quotes = rule instanceof RegExp ? void 0 : new QuoteTracker(text);
  const spans = [];
  pattern.lastIndex = 0;
  for (let match = pattern.exec(text); match !== null; match = pattern.exec(text)) {
    if (counts !== void 0 && !counts(text, match.index)) {
      pattern.lastIndex = match.index + 1;
      continue;
    }
    const first = spans.length;
    let resume = pattern.lastIndex;
    if (quotes === void 0 || rule instanceof RegExp) spans.push(match.index, resume);
    else resume = rule.redact(text, match, quotes.advanceTo(match.index), spans);
    for (let k = first; k < spans.length; k += 2) quotes?.skipRedacted(spans[k], spans[k + 1]);
    pattern.lastIndex = resume;
  }
  if (spans.length === 0) return text;
  const kept = [text.slice(0, spans[0])];
  for (let k = 1; k < spans.length; k += 2) kept.push(text.slice(spans[k], spans[k + 1]));
  return kept.join(REDACTED);
}

// src/record-content-gate.ts
function resolveRecordContent(highSecurity, explicitValue) {
  return highSecurity ? false : explicitValue;
}

// src/platforms/platform-names.ts
var PLATFORM_NAMES = [
  "claude-code",
  "cursor",
  "devin",
  "copilot",
  "copilot-app",
  "copilot-sdk",
  "zed",
  "continue",
  "amazon-q",
  "kiro",
  "droid",
  "gemini-cli",
  "qwen-code",
  "cline",
  "codex",
  "opencode",
  "kilocode",
  "pi",
  "antigravity",
  "generic-mcp"
];
var ENGINE_ENV_KEYS = ["MCP_CLIENT", "NEW_RELIC_AI_PLATFORM"];
var aliasKey = (name) => name.toLowerCase().replace(/[^a-z0-9]/g, "");
var PLATFORM_BY_ALIAS = new Map(
  PLATFORM_NAMES.map((n) => [aliasKey(n), n])
);
function canonicalPlatformName(name) {
  return name ? PLATFORM_BY_ALIAS.get(aliasKey(name)) : void 0;
}

// src/platforms/claude-code-adapter.ts
var CLAUDE_CODE_PLATFORM_NAME = "claude-code";
var CLAUDE_CODE_ENV_SIGNALS = [
  "CLAUDECODE",
  "CLAUDE_CODE_ENTRYPOINT",
  "CLAUDE_CODE_SESSION_ID",
  "CLAUDE_CODE",
  "CLAUDE_CODE_VERSION"
];

// src/hook-subcommands.ts
var HOOK_EVENT_TYPES = [
  "PreToolUse",
  "PostToolUse",
  "PostToolUseFailure",
  "PermissionRequest",
  "PermissionDenied",
  "StopFailure"
];
var HOOK_SUBCOMMANDS = {
  PreToolUse: "pre-tool",
  PostToolUse: "post-tool",
  PostToolUseFailure: "post-tool-failure",
  PermissionRequest: "permission-request",
  PermissionDenied: "permission-denied",
  StopFailure: "stop-failure"
};
function hookEventFromArg(arg) {
  if (arg === void 0) return void 0;
  const lower = arg.toLowerCase();
  return HOOK_EVENT_TYPES.find(
    (event) => event.toLowerCase() === lower || HOOK_SUBCOMMANDS[event] === lower
  );
}

// src/platforms/types.ts
var UNATTRIBUTED_BREADCRUMB_WRITER = "unattributed";

// src/hooks/self-report.ts
import { createHash } from "node:crypto";
import {
  closeSync,
  constants,
  mkdirSync,
  openSync,
  readdirSync,
  rmdirSync,
  statSync,
  unlinkSync
} from "node:fs";
import { dirname, resolve } from "node:path";

// src/hooks/synthetic-session-id.ts
function isSyntheticSessionId(id) {
  if (!id) return false;
  return id.startsWith("local-") || id.startsWith("proxy-") || id.startsWith("pending-");
}

// src/hooks/self-report.ts
var REPORT_TOKENS_TOOL_NAME = "nr_observe_report_tokens";
var MAX_TOKENS = 1e7;
var REPORT_ID_RE = /^[A-Za-z0-9_-]{8,128}$/;
var MODEL_RE = /^[a-zA-Z0-9._:-]{1,256}$/;
var SESSION_ID_RE = /^[a-zA-Z0-9_-]{1,128}$/;
var REQUIRED_COUNTS = ["input_tokens", "output_tokens"];
var OPTIONAL_COUNTS = ["thinking_tokens", "cache_read_tokens", "cache_creation_tokens"];
function clampToken(v) {
  if (!Number.isFinite(v)) return 0;
  return Math.min(Math.max(0, Math.floor(v)), MAX_TOKENS);
}
function isPreflightServerName(name) {
  return typeof name === "string" && (/preflight/i.test(name) || name === "nr-ai-observability");
}
function reportKey(r) {
  const counts = [r.model, r.inputTokens, r.outputTokens, r.thinkingTokens, r.cacheReadTokens];
  const digest = createHash("sha256").update(JSON.stringify([...counts, r.cacheCreationTokens])).digest("hex");
  return `${r.reportId}-${digest.slice(0, 16)}`;
}
function isConversationId(id) {
  return typeof id === "string" && SESSION_ID_RE.test(id) && id !== "unknown" && !isSyntheticSessionId(id);
}
function decodeObject(raw) {
  let value = raw;
  if (typeof value === "string") {
    try {
      value = JSON.parse(value);
    } catch {
      return void 0;
    }
  }
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value : void 0;
}
function isMcpErrorResult(result) {
  return decodeObject(result)?.isError === true;
}
function parseSelfReport(args) {
  const fail = (reason) => ({ ok: false, reason });
  const a = decodeObject(args);
  if (!a) return fail("arguments are not a JSON object");
  if (typeof a.report_id !== "string" || !REPORT_ID_RE.test(a.report_id)) {
    return fail("report_id must be 8 to 128 characters of [A-Za-z0-9_-], new for every call");
  }
  if (typeof a.model !== "string" || !MODEL_RE.test(a.model)) {
    return fail("model must be 1 to 256 characters of [a-zA-Z0-9._:-]");
  }
  const counts = {};
  const readCounts = (fields, fallback) => {
    for (const field of fields) {
      const n = a[field] ?? fallback;
      if (typeof n !== "number" || !Number.isFinite(n) || n < 0) return field;
      counts[field] = clampToken(n);
    }
    return void 0;
  };
  const bad = readCounts(REQUIRED_COUNTS) ?? readCounts(OPTIONAL_COUNTS, 0);
  if (bad) return fail(`${bad} must be a non-negative number`);
  return {
    ok: true,
    report: {
      reportId: a.report_id,
      model: a.model,
      inputTokens: counts.input_tokens,
      outputTokens: counts.output_tokens,
      thinkingTokens: counts.thinking_tokens,
      cacheReadTokens: counts.cache_read_tokens,
      cacheCreationTokens: counts.cache_creation_tokens
    }
  };
}
function hookAcknowledged(result, reportId) {
  const value = decodeObject(result);
  if (!value || value.isError === true) return false;
  const replies = Array.isArray(value.content) ? value.content.map(
    (block) => decodeObject(block?.text)
  ) : [value];
  return replies.some(
    (reply) => reply?.accepted === true && reply.recorded_by === "hook" && reply.report_id === reportId
  );
}
function hookSelfReportLine(call, conversationId, timestamp, platform) {
  const isReport = call.tool === REPORT_TOKENS_TOOL_NAME && isPreflightServerName(call.server);
  if (!isReport || !isConversationId(conversationId)) return void 0;
  const parsed = parseSelfReport(call.args);
  if (!parsed.ok || !hookAcknowledged(call.result, parsed.report.reportId)) return void 0;
  const { report } = parsed;
  return {
    mode: "self_report",
    tool: REPORT_TOKENS_TOOL_NAME,
    timestamp,
    sessionId: conversationId,
    ...report,
    platform
  };
}
function claimPath(storageDir, line) {
  return resolve(storageDir, "self-reports", line.sessionId, reportKey(line));
}
function createClaim(path) {
  closeSync(openSync(path, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY, 384));
}
var CLAIM_DIR_RETRIES = 3;
function claimReport(storageDir, line) {
  const path = claimPath(storageDir, line);
  for (let retries = 0; ; retries++) {
    try {
      createClaim(path);
      return true;
    } catch (err) {
      if (err.code !== "ENOENT" || retries === CLAIM_DIR_RETRIES) {
        return false;
      }
    }
    try {
      mkdirSync(dirname(path), { recursive: true, mode: 448 });
    } catch {
      return false;
    }
  }
}
function releaseReport(storageDir, line) {
  try {
    unlinkSync(claimPath(storageDir, line));
  } catch {
    return;
  }
}
var SELF_REPORT_CLAIM_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1e3;

// src/hooks/session-breadcrumbs.ts
import { resolve as resolve2 } from "node:path";
var BREADCRUMBS_DIR = "breadcrumbs";
var STALE_CWD_BREADCRUMB_MS = 7 * 24 * 60 * 60 * 1e3;
function breadcrumbRoot(storagePath, writer) {
  return resolve2(storagePath, BREADCRUMBS_DIR, writer);
}
function isClaudeCodeHook(env, sessionId) {
  const claudeSessionId = env.CLAUDE_CODE_SESSION_ID;
  if (claudeSessionId !== void 0 && sessionId !== void 0 && claudeSessionId !== sessionId)
    return false;
  return CLAUDE_CODE_ENV_SIGNALS.some((key) => env[key] !== void 0);
}
function breadcrumbWriter(env, sessionId, cursorVersion) {
  for (const key of ENGINE_ENV_KEYS) {
    const name = canonicalPlatformName(env[key]);
    if (name === "generic-mcp") return UNATTRIBUTED_BREADCRUMB_WRITER;
    if (name !== void 0) return name;
  }
  if (isClaudeCodeHook(env, sessionId)) return CLAUDE_CODE_PLATFORM_NAME;
  if (cursorVersion !== void 0 || env.CURSOR_VERSION !== void 0) return "cursor";
  return UNATTRIBUTED_BREADCRUMB_WRITER;
}

// src/storage/hook-buffer.ts
import {
  closeSync as closeSync2,
  constants as constants2,
  fstatSync,
  openSync as openSync2,
  readFileSync,
  readSync,
  statSync as statSync2,
  unlinkSync as unlinkSync2,
  writeSync
} from "node:fs";
var DRAIN_SEAL = "\0preflight-drain-seal\n";
var MAX_WRITES = 5;
var MAX_OPENS = 100;
var TORN_LINE_END = "\n";
function readRange(fd, start, end) {
  const buf = Buffer.alloc(Math.max(0, end - start));
  let read = 0;
  while (read < buf.length) {
    const n = readSync(fd, buf, read, buf.length - read, start + read);
    if (n === 0) break;
    read += n;
  }
  return buf.subarray(0, read);
}
function readToEnd(fd, scratch) {
  let total = 0;
  for (let n; (n = readSync(fd, scratch, 0, scratch.length, null)) > 0; ) total += n;
  return total;
}
function offsetAfterWrite(fd) {
  const scratch = Buffer.alloc(64 * 1024);
  let after = readToEnd(fd, scratch);
  for (; ; ) {
    const size = fstatSync(fd).size;
    const more = readToEnd(fd, scratch);
    if (more === 0) return size - after;
    after += more;
  }
}
function isAt(path, file) {
  const now = statSync2(path, { bigint: true, throwIfNoEntry: false });
  return now !== void 0 && now.ino === file.ino && now.dev === file.dev;
}
var LineWrittenError = class extends Error {
  constructor(cause) {
    super(cause instanceof Error ? cause.message : String(cause), { cause });
  }
};
function landedBeforeSeal(fd, sealFloor) {
  return !readRange(fd, sealFloor, offsetAfterWrite(fd)).includes(DRAIN_SEAL);
}
function appendOnce(path, data) {
  const fd = openSync2(path, constants2.O_RDWR | constants2.O_CREAT | constants2.O_APPEND, 384);
  let landed = false;
  try {
    try {
      const opened = fstatSync(fd, { bigint: true });
      if (!isAt(path, opened)) return "moved";
      const sealFloor = Number(opened.size);
      const written = writeSync(fd, data);
      try {
        if (written < data.length) {
          writeSync(fd, TORN_LINE_END);
          return "redo";
        }
        landed = isAt(path, opened) || landedBeforeSeal(fd, sealFloor);
      } catch (err) {
        landed = written >= data.length - 1 && landedBeforeSeal(fd, sealFloor);
        throw err;
      }
      return landed ? "kept" : "redo";
    } finally {
      closeSync2(fd);
    }
  } catch (err) {
    throw landed ? new LineWrittenError(err) : err;
  }
}
function appendToHookBuffer(path, text) {
  if (text.includes("\0")) {
    throw new Error(`Hook buffer text contains NUL, which marks a drain seal: ${path}`);
  }
  if (!text.endsWith("\n") || text.indexOf("\n") !== text.length - 1) {
    throw new Error(`Hook buffer text must be exactly one newline-terminated line: ${path}`);
  }
  const data = Buffer.from("\n" + text);
  let writes = 0;
  for (let opens = 0; opens < MAX_OPENS; opens++) {
    const landing = appendOnce(path, data);
    if (landing === "kept") return;
    if (landing === "redo" && ++writes === MAX_WRITES) break;
  }
  throw new Error(`Hook buffer write raced a drain on all attempts and was not kept: ${path}`);
}

// src/metrics/mcp-pr-tools.ts
var MCP_PR_TOOL_ACTION = {
  create_pull_request: "create",
  update_pull_request: "edit",
  merge_pull_request: "merge"
};
function bareMcpToolName(toolName) {
  const parts = toolName.split("__");
  if (parts.length >= 3 && parts[0] === "mcp") return parts.slice(2).join("__");
  return toolName;
}
function mcpPrToolAction(toolName) {
  const bare = bareMcpToolName(toolName);
  return Object.hasOwn(MCP_PR_TOOL_ACTION, bare) ? MCP_PR_TOOL_ACTION[bare] : void 0;
}

// src/hooks/bash-classifier.ts
var GIT_COMMANDS = /* @__PURE__ */ new Set(["git", "gh", "gitk", "tig"]);
var PACKAGE_MANAGERS = /* @__PURE__ */ new Set([
  "npm",
  "yarn",
  "pnpm",
  "bun",
  "pip",
  "pip3",
  "pipx",
  "poetry",
  "uv",
  "cargo",
  "gem",
  "bundle",
  "bundler",
  "composer",
  "brew",
  "apt",
  "apt-get",
  "yum",
  "dnf",
  "apk"
]);
var TEST_RUNNERS = /* @__PURE__ */ new Set([
  "jest",
  "vitest",
  "mocha",
  "pytest",
  "rspec",
  "phpunit",
  "tap",
  "ava",
  "cypress",
  "playwright",
  "karma",
  "tox",
  "nose",
  "nose2",
  "unittest",
  "busted",
  "ginkgo"
]);
var BUILD_TOOLS = /* @__PURE__ */ new Set([
  "tsc",
  "webpack",
  "vite",
  "rollup",
  "esbuild",
  "parcel",
  "turbo",
  "nx",
  "make",
  "gmake",
  "cmake",
  "ninja",
  "gradle",
  "gradlew",
  "mvn",
  "sbt",
  "ant",
  "rake",
  "meson",
  "bazel",
  "buck",
  "pants",
  "swc",
  "babel"
]);
var CONTAINER_TOOLS = /* @__PURE__ */ new Set([
  "docker",
  "podman",
  "docker-compose",
  "podman-compose",
  "kubectl",
  "oc",
  "helm",
  "k9s",
  "kustomize",
  "kind",
  "minikube",
  "skaffold",
  "buildah",
  "crictl"
]);
var NETWORK_TOOLS = /* @__PURE__ */ new Set([
  "curl",
  "wget",
  "http",
  "httpie",
  "xh",
  "nc",
  "ncat",
  "ssh",
  "scp",
  "sftp",
  "rsync",
  "ftp",
  "telnet",
  "mosh"
]);
var FS_OPS = /* @__PURE__ */ new Set([
  "ls",
  "cat",
  "cp",
  "mv",
  "rm",
  "rmdir",
  "mkdir",
  "touch",
  "find",
  "chmod",
  "chown",
  "chgrp",
  "tar",
  "zip",
  "unzip",
  "gzip",
  "gunzip",
  "bzip2",
  "xz",
  "tree",
  "ln",
  "stat",
  "du",
  "df",
  "pwd",
  "realpath",
  "readlink",
  "basename",
  "dirname"
]);
var SEARCH_TOOLS = /* @__PURE__ */ new Set(["grep", "rg", "ag", "ack", "sed", "awk", "fzf"]);
var SCRIPT_INTERPRETERS = /* @__PURE__ */ new Set([
  "bash",
  "sh",
  "zsh",
  "ksh",
  "fish",
  "dash",
  "python",
  "python3",
  "python2",
  "node",
  "deno",
  "ruby",
  "perl",
  "php",
  "lua",
  "tsx",
  "ts-node"
]);
var DESTRUCTIVE_PATTERNS = [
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
  /\b(?:curl|wget)\b.*\|\s*(?:\/[^\s]*\/)?(?:node|python3?|perl|ruby)\b/i
];
var CLOSED_BY = {
  single: "'",
  double: '"',
  "ansi-c": "'",
  comment: "\n"
};
var ESCAPES_IN = /* @__PURE__ */ new Set(["none", "double", "ansi-c"]);
var METACHAR = /[\s;&|(]/;
var HEREDOC_OPERATOR = /(?<!<)<<(-?)[ \t]*/y;
var WORD_END = /[\s;&|()<>]/;
var LINE_CONTINUES = /(?<!\\)(?:\\\\)*\\$/;
var COMMAND_END = /[;&|()\n]/;
var COMMAND_START = String.raw`(?:^|[;&|(\n])[ \t]*(?:(?:if|elif|then|else|do|while|until|time|!|\{)[ \t]+)*(?:[A-Za-z_]\w*=[^\s;&|()]*[ \t]+)*`;
var NESTED_SCRIPT = new RegExp(
  String.raw`(${COMMAND_START})(?:(?:command|builtin)[ \t]+)*(?:(eval)|(?:[^\s;&|()]*/)?(?:ba|z|da)?sh[ \t]+-[a-zA-Z]*c[a-zA-Z]*)`,
  "g"
);
var BRACE_COMMAND = new RegExp(String.raw`(${COMMAND_START})\{([^\s{},]*,[^\s{}]*)\}`, "g");
var MAX_NESTED_SCRIPTS = 3;
function stateOpenedAt(command, i, atWordStart) {
  const ch = command[i];
  if (ch === "'") return "single";
  if (ch === '"') return "double";
  if (ch === "$" && command[i + 1] === "'") return "ansi-c";
  if (ch === "#" && atWordStart) return "comment";
  return "none";
}
function readHeredocWord(command, start) {
  let delimiter = "";
  let quoted = false;
  let i = start;
  while (i < command.length && !WORD_END.test(command[i])) {
    const ch = command[i];
    if (ch === "\\") {
      if (i + 1 >= command.length) return void 0;
      delimiter += command[i + 1];
      i += 2;
    } else if (ch === "'" || ch === '"' || ch === "$" && command[i + 1] === "'") {
      const open = ch === "$" ? i + 1 : i;
      const close = command.indexOf(command[open], open + 1);
      if (close === -1) return void 0;
      delimiter += command.slice(open + 1, close);
      i = close + 1;
    } else {
      delimiter += ch;
      i++;
      continue;
    }
    quoted = true;
  }
  return i === start ? void 0 : { delimiter, quoted };
}
function heredocBodiesEnd(command, start, heredocs) {
  let i = start;
  for (const { delimiter, stripTabs, quoted } of heredocs) {
    let line = "";
    while (i < command.length) {
      const eol = command.indexOf("\n", i);
      const end = eol === -1 ? command.length : eol;
      const segment = command.slice(i, end);
      i = eol === -1 ? end : eol + 1;
      if (!quoted && LINE_CONTINUES.test(segment)) {
        line += segment.slice(0, -1);
        continue;
      }
      line += segment;
      if ((stripTabs ? line.replace(/^\t+/, "") : line) === delimiter) break;
      line = "";
    }
  }
  return i;
}
function lex(command) {
  let masked = "";
  const kept = [];
  const emit = (shown, keep) => {
    masked += shown;
    kept.push(keep);
  };
  const emitCode = (end) => {
    for (; i < end; i++) emit(command[i], null);
  };
  let state = "none";
  let atWordStart = true;
  const heredocs = [];
  const parens = [];
  let i = 0;
  while (i < command.length) {
    const ch = command[i];
    if (ch === "\\" && ESCAPES_IN.has(state)) {
      const escaped = command[i + 1];
      emit(
        state === "none" ? ch : " ",
        state === "double" && !'$`"\\\n'.includes(escaped ?? "") ? ch : ""
      );
      if (escaped !== void 0)
        emit(state === "none" ? escaped : " ", escaped === "\n" ? "" : escaped);
      i += 2;
      atWordStart = false;
      continue;
    }
    if (state === "none") {
      HEREDOC_OPERATOR.lastIndex = i;
      const operator = HEREDOC_OPERATOR.exec(command);
      const word = operator && readHeredocWord(command, i + operator[0].length);
      if (operator && word) {
        heredocs.push({
          delimiter: word.delimiter,
          stripTabs: operator[1] === "-",
          quoted: word.quoted
        });
        emitCode(i + operator[0].length);
        atWordStart = false;
        continue;
      }
      state = stateOpenedAt(command, i, atWordStart);
      if (state === "ansi-c") {
        emit(" ", "");
        i++;
      }
      if (state !== "none") {
        emit(" ", "");
        i++;
        atWordStart = false;
        continue;
      }
      if (ch === "$" && command[i + 1] === "(") {
        parens.push("substitution");
        emit("$", "$");
        emit("(", null);
        i += 2;
        atWordStart = true;
        continue;
      }
      if (ch === "(") parens.push("group");
      emit(ch, WORD_END.test(ch) ? null : ch);
      i++;
      atWordStart = ch === ")" ? parens.pop() !== "substitution" : METACHAR.test(ch);
      if (ch === "\n" && heredocs.length > 0) {
        emitCode(heredocBodiesEnd(command, i, heredocs));
        heredocs.length = 0;
      }
      continue;
    }
    if (ch === CLOSED_BY[state]) {
      if (state !== "comment") {
        emit(" ", "");
        i++;
      }
      state = "none";
      continue;
    }
    emit(" ", state === "comment" ? null : ch);
    i++;
  }
  return { masked, kept };
}
function wordsFrom({ masked, kept }, start) {
  const words = [];
  let word;
  for (let i = start; i < kept.length; i++) {
    const piece = kept[i];
    if (typeof piece === "string") {
      word = (word ?? "") + piece;
      continue;
    }
    if (word !== void 0) words.push(word);
    word = void 0;
    if (COMMAND_END.test(masked[i])) return words;
  }
  if (word !== void 0) words.push(word);
  return words;
}
function isCommandWord(kept, at, prefix, end) {
  return (at === 0 || kept[at] === null) && typeof kept[at + prefix.length] === "string" && typeof kept[end] !== "string";
}
function expandCommandBraces({ masked, kept }) {
  return masked.replace(
    BRACE_COMMAND,
    (group, prefix, body, at) => isCommandWord(kept, at, prefix, at + group.length) ? prefix + body.replaceAll(",", " ") : group
  );
}
function isDestructiveScript(command, depth) {
  const lexed = lex(command);
  const expanded = expandCommandBraces(lexed);
  if (DESTRUCTIVE_PATTERNS.some((p) => p.test(expanded))) return true;
  for (const match of lexed.masked.matchAll(NESTED_SCRIPT)) {
    const end = match.index + match[0].length;
    if (!isCommandWord(lexed.kept, match.index, match[1], end)) continue;
    if (depth >= MAX_NESTED_SCRIPTS) {
      return DESTRUCTIVE_PATTERNS.some((p) => p.test(command.slice(end)));
    }
    const words = wordsFrom(lexed, end);
    const script = match[2] === void 0 ? words[0] : words.join(" ");
    if (script !== void 0 && isDestructiveScript(script, depth + 1)) return true;
  }
  return false;
}
var SUDO_VALUE_SHORT_FLAG = /^-[ughpUtCr]$/;
var SUDO_VALUE_LONG_FLAGS = /* @__PURE__ */ new Set([
  "--user",
  "--group",
  "--host",
  "--prompt",
  "--role",
  "--type",
  "--other-user",
  "--close-from"
]);
var SEGMENT_SPLIT_RE = /\|\||&&|;|\|/;
var SCRIPT_EXT_RE = /\.(?:sh|bash|zsh|py|js|mjs|cjs|ts|tsx|rb|pl|php|lua)$/i;
function tokenize(command) {
  return command.split(/\s+/).filter((t) => t.length > 0);
}
function stripEnvTokens(tokens) {
  let i = 0;
  while (i < tokens.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[i] ?? "")) i++;
  tokens.splice(0, i);
}
function stripSudoTokens(tokens) {
  let i = 0;
  while (i < tokens.length && tokens[i] === "sudo") {
    i++;
    while (i < tokens.length) {
      const flag = tokens[i] ?? "";
      if (!flag.startsWith("-")) break;
      i++;
      const next = tokens[i];
      if (next === void 0 || next.startsWith("-")) continue;
      if (SUDO_VALUE_SHORT_FLAG.test(flag) || SUDO_VALUE_LONG_FLAGS.has(flag)) {
        i++;
      }
    }
  }
  tokens.splice(0, i);
}
function firstSegment(command) {
  const idx = command.search(SEGMENT_SPLIT_RE);
  return idx >= 0 ? command.slice(0, idx).trim() : command;
}
function refinePackageManager(leading, tokens) {
  const rest = tokens.slice(1).filter((t) => !t.startsWith("-"));
  if (rest.length === 0) return "package-manager";
  let verbIdx = 0;
  if (rest[0] === "run" || rest[0] === "run-script") {
    if (rest.length < 2) return "package-manager";
    verbIdx = 1;
  }
  const verb = rest[verbIdx]?.toLowerCase();
  if (verb === void 0) return "package-manager";
  if (verb === "test" || verb === "tests" || verb === "t") return "test-runner";
  if (verb === "build" || verb === "compile") return "build";
  if (verb === "lint" || verb === "typecheck" || verb === "tsc") return "build";
  if (leading === "cargo" && verb === "test") return "test-runner";
  if (leading === "cargo" && verb === "build") return "build";
  if (leading === "go" && verb === "test") return "test-runner";
  if (leading === "go" && verb === "build") return "build";
  return "package-manager";
}
function classifyLeading(leading, tokens) {
  if (leading.length === 0) return "shell-other";
  if (GIT_COMMANDS.has(leading)) return "git";
  if (TEST_RUNNERS.has(leading)) return "test-runner";
  if (BUILD_TOOLS.has(leading)) return "build";
  if (CONTAINER_TOOLS.has(leading)) return "container";
  if (NETWORK_TOOLS.has(leading)) return "network";
  if (SEARCH_TOOLS.has(leading)) return "search";
  if (FS_OPS.has(leading)) return "fs-op";
  if (PACKAGE_MANAGERS.has(leading)) return refinePackageManager(leading, tokens);
  if ((leading === "go" || leading === "cargo") && tokens.length >= 2) {
    return refinePackageManager(leading, tokens);
  }
  if (leading === "npx" || leading === "pnpx" || leading === "bunx") {
    const next = tokens[1]?.toLowerCase();
    if (next !== void 0) {
      if (TEST_RUNNERS.has(next)) return "test-runner";
      if (BUILD_TOOLS.has(next)) return "build";
    }
    return "package-manager";
  }
  if (SCRIPT_INTERPRETERS.has(leading)) return "custom-script";
  return "shell-other";
}
function classifyBash(command) {
  const trimmed = command.trim();
  if (trimmed.length === 0) {
    return { category: "shell-other", leading: "", isDestructive: false, isNetwork: false };
  }
  const isDestructive = isDestructiveScript(trimmed, 0);
  const segment = firstSegment(trimmed);
  const tokens = tokenize(segment);
  stripEnvTokens(tokens);
  stripSudoTokens(tokens);
  stripEnvTokens(tokens);
  if (tokens.length === 0) {
    return { category: "shell-other", leading: "", isDestructive, isNetwork: false };
  }
  const leadingRaw = tokens[0] ?? "";
  const explicitScriptPath = leadingRaw.startsWith("./") || leadingRaw.startsWith("../") || SCRIPT_EXT_RE.test(leadingRaw);
  const absolutePath = leadingRaw.startsWith("/");
  const leading = explicitScriptPath ? leadingRaw : leadingRaw.split("/").pop() ?? leadingRaw;
  let category = classifyLeading(leading.toLowerCase(), tokens);
  if (category === "shell-other" && (explicitScriptPath || absolutePath)) {
    category = "custom-script";
  }
  const isNetwork = category === "network" || NETWORK_TOOLS.has(leading.toLowerCase());
  return { category, leading, isDestructive, isNetwork };
}

// src/metrics/pr-ref.ts
var PR_REPO_RE = /^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/;
var PR_HOST_RE = /^[A-Za-z0-9](?:[A-Za-z0-9.-]{0,251}[A-Za-z0-9])?$/;
var GITHUB_HOST = "github.com";
function parsePrRepo(value) {
  if (typeof value !== "string") return void 0;
  const parts = value.split("/");
  if (parts.length !== 2 && parts.length !== 3) return void 0;
  const repo = parts.slice(-2).join("/");
  if (!PR_REPO_RE.test(repo)) return void 0;
  if (parts.length === 2) return repo.toLowerCase();
  const host = parts[0].toLowerCase();
  if (!PR_HOST_RE.test(host)) return void 0;
  return host === GITHUB_HOST ? repo.toLowerCase() : `${host}/${repo.toLowerCase()}`;
}

// src/hooks/minted-tool-use-ids.ts
import { randomUUID } from "node:crypto";
import {
  closeSync as closeSync3,
  mkdirSync as mkdirSync2,
  openSync as openSync3,
  readdirSync as readdirSync2,
  renameSync,
  unlinkSync as unlinkSync3,
  writeFileSync
} from "node:fs";
import { basename, dirname as dirname2, join } from "node:path";
var MINTED_IDS_DIR_PREFIX = "minted-ids-";
var MINTED_ID_PREFIX = "minted-";
var CLAIM_SUFFIX = ".claimed";
var OPEN_ENTRY_TTL_MS = 40 * 6e4;
var MAX_LISTINGS = 5;
var FAILURE_AFTER_POST_MS = 2 * 6e4;
var COMPLETED_BY = { post: "done", failure: "failed" };
var MAX_INPUT_KEY_CHARS = 64 * 1024;
function mintedIdsDir(bufferPath) {
  return join(dirname2(bufferPath), MINTED_IDS_DIR_PREFIX + basename(bufferPath, ".jsonl"));
}
function toolKey(tool) {
  return fnvKey(tool.toLowerCase());
}
function inputKey(input) {
  const text = JSON.stringify(input) ?? "";
  return fnvKey(`${text.length}:${text.slice(0, MAX_INPUT_KEY_CHARS)}`);
}
function fnvKey(name) {
  let a = 2166136261;
  let b = 16777619;
  for (let i = 0; i < name.length; i++) {
    a = Math.imul(a ^ name.charCodeAt(i), 16777619);
    b = Math.imul(b ^ name.charCodeAt(i), 16777619);
  }
  return (a >>> 0).toString(16).padStart(8, "0") + (b >>> 0).toString(16).padStart(8, "0");
}
function parseState(rest) {
  if (rest.length === 0) return { kind: "open" };
  if (rest.length === 1) return { kind: "counted", lateUntil: Number(rest[0]) };
  const [mark, completedAt, inputKey2] = rest;
  if (inputKey2 === void 0) return void 0;
  const by = mark === COMPLETED_BY.failure ? "failure" : "post";
  return { kind: "completed", by, completedAt: Number(completedAt), inputKey: inputKey2 };
}
function parseEntry(name) {
  if (name.endsWith(CLAIM_SUFFIX)) return void 0;
  const [mintedAt, key, id, ...rest] = name.split(".");
  if (key === void 0 || id === void 0) return void 0;
  const state = parseState(rest);
  return state && { name, mintedAt: Number(mintedAt), key, id, state };
}
function openName(entry) {
  return `${entry.mintedAt}.${entry.key}.${entry.id}`;
}
function listEntries(dir) {
  try {
    return readdirSync2(dir).sort().flatMap((name) => parseEntry(name) ?? []);
  } catch {
    return void 0;
  }
}
function mintToolUseId(bufferPath, tool, at) {
  const id = MINTED_ID_PREFIX + randomUUID();
  try {
    const dir = mintedIdsDir(bufferPath);
    mkdirSync2(dir, { recursive: true, mode: 448 });
    writeFileSync(join(dir, `${at}.${toolKey(tool)}.${id}`), "", {
      flag: "wx",
      mode: 384
    });
    for (const entry of listEntries(dir) ?? []) {
      if (entry.state.kind === "completed") claim(join(dir, entry.name), unlinkSync3);
    }
    return id;
  } catch {
    return void 0;
  }
}
function takeMintedToolUseId(bufferPath, tool, at, post) {
  const dir = mintedIdsDir(bufferPath);
  const key = toolKey(tool);
  const input = inputKey(post.input);
  const mark = COMPLETED_BY[post.failure ? "failure" : "post"];
  const keep = (entry) => (path) => renameSync(path, join(dir, `${openName(entry)}.${mark}.${at}.${input}`));
  for (let listing = 0; listing < MAX_LISTINGS; listing++) {
    const entries = listEntries(dir)?.filter((entry) => entry.key === key);
    if (entries === void 0) return void 0;
    const followed = (by) => entries.filter(
      (entry) => post.failure && entry.state.kind === "completed" && entry.state.by === by && entry.state.inputKey === input
    );
    const open = entries.filter((entry) => entry.state.kind === "open");
    const counted = entries.filter((entry) => entry.state.kind === "counted");
    let contended = false;
    for (const entry of [...followed("post"), ...open, ...counted, ...followed("failure")]) {
      const expired = entry.state.kind === "open" ? at - entry.mintedAt > OPEN_ENTRY_TTL_MS : entry.state.kind === "counted" ? at > entry.state.lateUntil : at - entry.state.completedAt > FAILURE_AFTER_POST_MS;
      const act = expired ? unlinkSync3 : keep(entry);
      if (!claim(join(dir, entry.name), act)) {
        contended = true;
        continue;
      }
      if (!expired) return entry.id;
    }
    if (!contended) return void 0;
  }
  return void 0;
}
function claim(entry, act) {
  const claimPath2 = entry + CLAIM_SUFFIX;
  try {
    closeSync3(openSync3(claimPath2, "wx", 384));
  } catch {
    return false;
  }
  try {
    act(entry);
    return true;
  } catch {
    return false;
  } finally {
    try {
      unlinkSync3(claimPath2);
    } catch {
    }
  }
}

// src/hooks/collector-script.ts
import { realpathSync } from "node:fs";
var DEFAULT_STORAGE_DIR = resolve3(homedir(), ".newrelic-preflight");
function getStorageDir() {
  return process.env.NEW_RELIC_AI_MCP_STORAGE_PATH ?? DEFAULT_STORAGE_DIR;
}
function getBufferPath(sessionId) {
  if (process.env.NEW_RELIC_AI_MCP_BUFFER_PATH !== void 0) {
    return process.env.NEW_RELIC_AI_MCP_BUFFER_PATH;
  }
  const storageDir = getStorageDir();
  const safeId = typeof sessionId === "string" && SESSION_ID_RE.test(sessionId) ? sessionId : "unknown";
  return resolve3(storageDir, `buffer-${safeId}.jsonl`);
}
var HIGH_SECURITY_FROM_FILE = (() => {
  for (const dir of [".newrelic-preflight", ".nr-ai-observe"]) {
    try {
      const configPath = resolve3(homedir(), dir, "config.json");
      if (existsSync(configPath)) {
        const config = JSON.parse(readFileSync2(configPath, "utf-8"));
        return config.highSecurity === true;
      }
    } catch {
    }
  }
  return false;
})();
function getHighSecurity() {
  return process.env.NEW_RELIC_AI_HIGH_SECURITY === "true" || HIGH_SECURITY_FROM_FILE;
}
function getRecordContent() {
  return resolveRecordContent(
    getHighSecurity(),
    process.env.NEW_RELIC_AI_MCP_RECORD_CONTENT === "true"
  );
}
var DEFAULT_MAX_CONTENT_LENGTH = 10240;
var MIN_MAX_CONTENT_LENGTH = 256;
var MAX_MAX_CONTENT_LENGTH = 1048576;
function getMaxContentLength() {
  const val = process.env.NEW_RELIC_AI_MCP_MAX_CONTENT_LENGTH;
  if (val === void 0) return DEFAULT_MAX_CONTENT_LENGTH;
  const parsed = parseInt(val, 10);
  if (Number.isNaN(parsed)) return DEFAULT_MAX_CONTENT_LENGTH;
  if (parsed < MIN_MAX_CONTENT_LENGTH) return MIN_MAX_CONTENT_LENGTH;
  if (parsed > MAX_MAX_CONTENT_LENGTH) return MAX_MAX_CONTENT_LENGTH;
  return parsed;
}
var HOOK_EVENT_PLATFORM = {
  beforeshellexecution: "cursor",
  aftershellexecution: "cursor",
  beforemcpexecution: "cursor",
  aftermcpexecution: "cursor",
  beforereadfile: "cursor",
  afterfileedit: "cursor"
};
function detectStampPlatform(sessionId) {
  for (const key of ENGINE_ENV_KEYS) {
    const name = canonicalPlatformName(process.env[key]);
    if (name !== void 0) return name;
  }
  if (isClaudeCodeHook(process.env, sessionId)) return CLAUDE_CODE_PLATFORM_NAME;
  return (process.env.MCP_CLIENT ?? process.env.NEW_RELIC_AI_PLATFORM) || void 0;
}
var MAX_REDACT_BYTES = 1048576;
var MAX_CLASSIFY_CHARS = 16384;
function bashCommandInput(command) {
  if (command.length > MAX_CLASSIFY_CHARS) return { command: redact(command) };
  const { isDestructive, isNetwork } = classifyBash(command);
  return { command: redact(command), bashDestructive: isDestructive, bashNetwork: isNetwork };
}
function redact(value) {
  let result = value;
  if (Buffer.byteLength(value, "utf8") > MAX_REDACT_BYTES) {
    const buf = Buffer.from(value, "utf8").subarray(0, MAX_REDACT_BYTES);
    const kept = buf.toString("utf8").replace(/�$/, "");
    result = cutAtWord(value, kept.length);
  }
  return redactSecrets(result);
}
function hashInput(input) {
  const str = JSON.stringify(input) ?? "";
  return createHash2("sha256").update(str).digest("hex").slice(0, 16);
}
function sizeOf(value) {
  if (value === void 0 || value === null) return 0;
  if (typeof value === "string") return value.length;
  try {
    return JSON.stringify(value).length;
  } catch {
    return 0;
  }
}
var TRUNCATED = "...[truncated]";
function truncate(value, maxLen) {
  if (value.length <= maxLen) return value;
  return value.slice(0, maxLen) + TRUNCATED;
}
function recordedContent(value, maxLen) {
  const budget = () => {
    let left = maxLen;
    return {
      left: () => left,
      redact: (text) => {
        const kept = left > 0 ? redact(text) : TRUNCATED;
        left -= text.length + 2;
        return kept;
      }
    };
  };
  const values = budget();
  const names = budget();
  const content = typeof value === "string" ? values.redact(value) : JSON.stringify(value, (_key, v) => {
    if (typeof v === "string") return values.redact(v);
    if (v === null || typeof v !== "object") return v;
    if (Array.isArray(v)) {
      return isPair(v) ? [v[0], hideNamed(v[1])] : hideArgs(v, values.left());
    }
    const pair = Object.entries(v).some(([k, x]) => PAIR_NAME.test(k) && namesSecret(x));
    const keys = /* @__PURE__ */ new Set();
    return Object.fromEntries(
      Object.entries(v).map(([k, x]) => {
        const base = names.redact(k);
        let key = base;
        for (let n = 2; keys.has(key); n++) key = `${base} (${n})`;
        keys.add(key);
        const named = namesSecret(k) || pair && PAIR_VALUE.test(k);
        return [key, named ? hideNamed(x) : x];
      })
    );
  });
  return truncate(content, maxLen);
}
var REDACTED2 = "[REDACTED]";
var isScalar = (x) => typeof x === "string" || typeof x === "number";
var namesSecret = (x) => typeof x === "string" && SECRET_KEY.test(x);
var PAIR_NAME = /^(?:name|key)$/i;
var PAIR_VALUE = /^value$/i;
var isPair = (v) => v.length === 2 && namesSecret(v[0]) && !String(v[0]).startsWith("-");
var hideAll = (x) => {
  if (isScalar(x)) return REDACTED2;
  if (Array.isArray(x)) return x.map(hideAll);
  if (x === null || typeof x !== "object") return x;
  return Object.fromEntries(Object.entries(x).map(([k, e]) => [k, hideAll(e)]));
};
var hideNamed = (x) => x !== null && typeof x === "object" && !Array.isArray(x) ? x : hideAll(x);
var SHELL_SPECIAL = /[\s"'\\$;|&()<>`#]/;
var shellWord = (arg) => arg !== "" && !SHELL_SPECIAL.test(arg) ? arg : `'${arg.replaceAll("'", `'\\''`)}'`;
var MAX_ARG_PROBE_CHARS = 262144;
function hideArgs(value, room) {
  const strings = value.flatMap((arg) => isScalar(arg) ? [String(arg)] : []);
  if (strings.length < value.length) return value;
  let count = 0;
  for (let left = room; count < strings.length && left > 0; count++) {
    if (typeof value[count] === "string") left -= strings[count].length + 2;
  }
  const args = strings.slice(0, count);
  const words = args.map(shellWord);
  const command = words.join(" ");
  const hidden = redact(command);
  if (hidden === command) return value;
  const alone = args.map((arg) => shellWord(redact(arg)));
  let first = 0;
  for (let at = 0; hidden.startsWith(`${alone[first]} `, at); first++) {
    at += alone[first].length + 1;
  }
  let last = args.length - 1;
  for (let at = hidden.length; last > first && hidden.endsWith(` ${alone[last]}`, at); last--) {
    at -= alone[last].length + 1;
  }
  let [end, probed] = [-1, 0];
  return value.map((arg, j) => {
    if (j >= args.length) return arg;
    end += 1 + words[j].length;
    if (j === 0 || j < first || j > last) return arg;
    probed += end;
    if (probed > MAX_ARG_PROBE_CHARS) return REDACTED2;
    return redact(command.slice(0, end)).endsWith(` ${alone[j]}`) ? arg : REDACTED2;
  });
}
function countLines(text) {
  if (text === "") return 0;
  const newlines = (text.match(/\n/g) || []).length;
  return text.endsWith("\n") ? newlines : newlines + 1;
}
function hasStringText(block) {
  return typeof block === "object" && block !== null && "text" in block && typeof block.text === "string";
}
var _procFs = {
  readFile: (path) => readFileSync2(path, "utf-8")
};
function getLinuxAncestorPids(startPpid, maxDepth = 5) {
  const pids = [startPpid];
  let pid = startPpid;
  for (let depth = 0; depth < maxDepth && pid > 1; depth++) {
    try {
      const stat = _procFs.readFile(`/proc/${pid}/stat`);
      const lastParen = stat.lastIndexOf(")");
      if (lastParen === -1) break;
      const parentPid = parseInt(stat.slice(lastParen + 2).split(" ")[1] ?? "0", 10);
      if (!Number.isFinite(parentPid) || parentPid <= 1) break;
      if (pids.includes(parentPid)) break;
      pids.push(parentPid);
      pid = parentPid;
    } catch {
      break;
    }
  }
  return pids;
}
function touch(path) {
  const now = /* @__PURE__ */ new Date();
  try {
    utimesSync(path, now, now);
  } catch {
  }
}
function writeOrTouch(dir, name, sessionId) {
  const path = resolve3(dir, name);
  let current;
  try {
    current = readFileSync2(path, "utf-8").trim();
  } catch {
  }
  if (current === sessionId) {
    touch(path);
    return;
  }
  try {
    writeFileSync2(path, sessionId, { mode: 384 });
  } catch (err) {
    if (err.code !== "ENOENT") throw err;
    mkdirSync3(dir, { recursive: true, mode: 448 });
    writeFileSync2(path, sessionId, { mode: 384 });
  }
}
function breadcrumbRoots(root, legacyRoot) {
  return legacyRoot === void 0 ? [root] : [root, legacyRoot];
}
function writePpidBreadcrumb(sessionId, root, legacyRoot) {
  if (!SESSION_ID_RE.test(sessionId)) return;
  const ppid = process.ppid;
  if (typeof ppid !== "number" || ppid <= 0) return;
  try {
    const pids = getLinuxAncestorPids(ppid);
    for (const dir of breadcrumbRoots(root, legacyRoot)) {
      for (const pid of pids) {
        writeOrTouch(resolve3(dir, "session-by-ppid"), `${pid}.txt`, sessionId);
      }
    }
  } catch (err) {
    process.stderr.write(
      `[preflight-collector] Warning: cannot write PPID breadcrumb: ${String(err)}
`
    );
  }
}
function writeSessionIdBreadcrumb(sessionId, root) {
  if (!SESSION_ID_RE.test(sessionId)) return;
  try {
    writeOrTouch(resolve3(root, "session-by-id"), `${sessionId}.txt`, sessionId);
  } catch {
  }
}
function writeCwdBreadcrumb(sessionId, cwd, root, legacyRoot) {
  if (!SESSION_ID_RE.test(sessionId)) return;
  if (typeof cwd !== "string" || cwd.length === 0) return;
  const sanitizedCwd = cwd.replace(/[\\/:]/g, "-");
  try {
    for (const dir of breadcrumbRoots(root, legacyRoot)) {
      writeOrTouch(resolve3(dir, "session-by-cwd"), `${sanitizedCwd}.txt`, sessionId);
    }
  } catch (err) {
    process.stderr.write(
      `[preflight-collector] Warning: cannot write cwd breadcrumb: ${String(err)}
`
    );
  }
}
var UNKNOWN_ENGINE_MARKER = "unknown-engine-warned";
function claimUnknownEngineWarning(storageDir, names) {
  const marker = resolve3(storageDir, UNKNOWN_ENGINE_MARKER);
  try {
    if (readFileSync2(marker, "utf-8") === names) return false;
  } catch {
  }
  try {
    mkdirSync3(storageDir, { recursive: true, mode: 448 });
    writeFileSync2(marker, names, { mode: 384 });
  } catch {
  }
  return true;
}
var GITHUB_NAME_RE = /^[A-Za-z0-9._-]{1,100}$/;
function mcpPrInputMeta(input, action) {
  const meta = {};
  const { owner, repo, pullNumber } = input;
  if (typeof owner === "string" && typeof repo === "string" && GITHUB_NAME_RE.test(owner) && GITHUB_NAME_RE.test(repo)) {
    meta.prRepo = `${owner}/${repo}`;
  }
  if (action !== "create") {
    const number = typeof pullNumber === "number" ? String(pullNumber) : pullNumber;
    if (typeof number === "string" && /^[1-9]\d{0,8}$/.test(number)) meta.prNumber = number;
  }
  return meta;
}
function fileKeyFallback(meta, obj) {
  if (meta.file_path === void 0 && typeof obj.path === "string") meta.file_path = obj.path;
}
function extractInputMeta(toolName, input) {
  if (input === null || input === void 0 || typeof input !== "object") return void 0;
  const obj = input;
  const meta = {};
  if (typeof obj.file_path === "string") meta.file_path = obj.file_path;
  else if (typeof obj.filePath === "string") meta.file_path = obj.filePath;
  const prAction = mcpPrToolAction(toolName);
  if (prAction !== void 0) Object.assign(meta, mcpPrInputMeta(obj, prAction));
  switch (toolName) {
    case "Read":
    case "view":
      fileKeyFallback(meta, obj);
      if (typeof obj.offset === "number") meta.offset = obj.offset;
      if (typeof obj.limit === "number") meta.limit = obj.limit;
      break;
    case "Write":
    case "create_file":
    case "create":
    case "write_file": {
      fileKeyFallback(meta, obj);
      const content = typeof obj.content === "string" ? obj.content : obj.file_text;
      if (typeof content === "string") {
        meta.contentLength = content.length;
        meta.lineCount = content.length > 0 ? countLines(content) : 0;
      }
      break;
    }
    // VS Code Copilot's find-and-replace edit tools. Field names are camelCase
    // (oldString/newString) per the hooks FAQ; tool names from toolNames.ts in
    // microsoft/vscode (extensions/copilot/src/extension/tools/common/).
    case "replace_string_in_file": {
      const oldStr = obj.oldString;
      const newStr = obj.newString;
      if (typeof oldStr === "string") {
        meta.oldStringLength = oldStr.length;
        meta.oldLineCount = oldStr.length > 0 ? countLines(oldStr) : 0;
      }
      if (typeof newStr === "string") {
        meta.newStringLength = newStr.length;
        meta.newLineCount = newStr.length > 0 ? countLines(newStr) : 0;
        meta.isDelete = newStr.length === 0;
      }
      break;
    }
    // Each replacement names its own `filePath`. A call that edits one file
    // records it; one that spans several records none, since a call holds one
    // file path.
    case "multi_replace_string_in_file":
      if (Array.isArray(obj.replacements)) {
        meta.replacementsCount = obj.replacements.length;
        const files = new Set(
          obj.replacements.map(
            (r) => r !== null && typeof r === "object" ? r.filePath : void 0
          )
        );
        const [only] = files;
        if (files.size === 1 && typeof only === "string" && only !== "") meta.file_path = only;
      }
      break;
    case "run_in_terminal":
      if (typeof obj.command === "string") Object.assign(meta, bashCommandInput(obj.command));
      if (typeof obj.explanation === "string") meta.description = redact(obj.explanation);
      if (typeof obj.isBackground === "boolean") meta.run_in_background = obj.isBackground;
      break;
    case "Edit":
    case "edit": {
      fileKeyFallback(meta, obj);
      const oldString = typeof obj.old_string === "string" ? obj.old_string : obj.old_str;
      const newString = typeof obj.new_string === "string" ? obj.new_string : obj.new_str;
      if (typeof oldString === "string") {
        meta.oldStringLength = oldString.length;
        meta.oldLineCount = oldString.length > 0 ? countLines(oldString) : 0;
      }
      if (typeof newString === "string") {
        meta.newStringLength = newString.length;
        meta.newLineCount = newString.length > 0 ? countLines(newString) : 0;
        meta.isDelete = newString.length === 0;
      }
      if (typeof obj.replace_all === "boolean") meta.replace_all = obj.replace_all;
      break;
    }
    // Amazon Kiro. `read_file` sends {path, offset, limit} and `str_replace` sends
    // {path, oldStr, newStr, replace_all}; test/fixtures/platforms/kiro-ide holds
    // recordings of both. Two deltas from Claude Code worth noting: the file key
    // is `path`, not `file_path`, and the edit strings are `oldStr`/`newStr`, not
    // `old_string`/`new_string`.
    //
    // These are explicit cases rather than hoisting `path` into the
    // name-independent file_path block above, because Grep/Glob also send `path`
    // — there it means a search root, not a file, and promoting it to file_path
    // would misreport searches as file access for every platform.
    //
    // The recordings show absolute paths, but docs/ADAPTERS.md records
    // workspace-relative ones from an earlier install. That's fine for the
    // unique-file counting these fields feed, but don't assume either form
    // downstream.
    case "read_file":
      if (typeof obj.path === "string") meta.file_path = obj.path;
      if (typeof obj.offset === "number") meta.offset = obj.offset;
      if (typeof obj.limit === "number") meta.limit = obj.limit;
      break;
    // Kiro's `fs_write` sends {path, text}; Amazon Q Developer CLI's create sends
    // {command, path, file_text}. Only the length is kept, under the names Write
    // uses, so a file either creates counts as modified.
    case "fs_write": {
      if (typeof obj.path === "string") meta.file_path = obj.path;
      const created = typeof obj.text === "string" ? obj.text : obj.file_text;
      if (typeof created === "string") {
        meta.contentLength = created.length;
        meta.lineCount = created.length > 0 ? countLines(created) : 0;
      }
      break;
    }
    case "str_replace": {
      if (typeof obj.path === "string") meta.file_path = obj.path;
      const kiroOld = obj.oldStr;
      const kiroNew = obj.newStr;
      if (typeof kiroOld === "string") {
        meta.oldStringLength = kiroOld.length;
        meta.oldLineCount = kiroOld.length > 0 ? countLines(kiroOld) : 0;
      }
      if (typeof kiroNew === "string") {
        meta.newStringLength = kiroNew.length;
        meta.newLineCount = kiroNew.length > 0 ? countLines(kiroNew) : 0;
        meta.isDelete = kiroNew.length === 0;
      }
      if (typeof obj.replace_all === "boolean") meta.replace_all = obj.replace_all;
      break;
    }
    // PowerShell is a real, first-party Claude Code tool on native Windows,
    // auto-enabled without Git Bash (code.claude.com/docs/en/tools-reference,
    // /setup, /env-vars) — same command/description/timeout/run_in_background
    // input shape as Bash.
    //
    // Kiro's shell tools send the same `command` string: `execute_bash` on
    // engine v3 and `shell` on engine v2 (recorded in test/fixtures/platforms/
    // kiro-cli and kiro-cli-v2). Only `command` is read; the background-run
    // field is named differently across Kiro versions, so it is not depended on.
    case "Bash":
    case "bash":
    // Copilot CLI repository-level hooks send the raw name
    case "PowerShell":
    case "execute_bash":
    case "shell":
    case "exec":
    // Devin (recorded in test/fixtures/platforms/devin-cli and devin-desktop)
    case "run_shell_command":
      if (typeof obj.command === "string") Object.assign(meta, bashCommandInput(obj.command));
      if (typeof obj.description === "string") meta.description = redact(obj.description);
      if (typeof obj.timeout === "number") meta.timeout = obj.timeout;
      if (typeof obj.run_in_background === "boolean")
        meta.run_in_background = obj.run_in_background;
      break;
    case "Grep":
    case "grep_search":
      if (typeof obj.pattern === "string") meta.pattern = obj.pattern;
      if (typeof obj.path === "string") meta.path = obj.path;
      if (typeof obj.output_mode === "string") meta.output_mode = obj.output_mode;
      break;
    case "Glob":
    case "glob":
      if (typeof obj.pattern === "string") meta.pattern = obj.pattern;
      if (typeof obj.path === "string") meta.path = obj.path;
      break;
    case "Agent":
    case "task":
    // Copilot CLI repository-level hooks
    case "agent":
      if (typeof obj.description === "string") meta.description = obj.description;
      if (typeof obj.subagent_type === "string") meta.subagent_type = obj.subagent_type;
      if (typeof obj.prompt === "string") meta.promptLength = obj.prompt.length;
      if (typeof obj.run_in_background === "boolean")
        meta.run_in_background = obj.run_in_background;
      if (typeof obj.name === "string") meta.name = obj.name;
      if (typeof obj.team_name === "string") meta.team_name = obj.team_name;
      if (typeof obj.isolation === "string") meta.isolation = obj.isolation;
      if (typeof obj.model === "string") meta.model = obj.model;
      break;
    // Kiro's subagent tools, recorded from live hook payloads. Neither sends a
    // `description`; the short statement of what the call is for stands in
    // (`explanation` on the V3 engine, `__tool_use_purpose` on V2). The prompt
    // or task text is not kept in the metadata, only its length. With content
    // recording on, the whole tool_input is stored as inputContent regardless.
    case "invoke_sub_agent":
      if (typeof obj.explanation === "string") meta.description = redact(obj.explanation);
      if (typeof obj.prompt === "string") meta.promptLength = obj.prompt.length;
      if (typeof obj.name === "string") meta.name = obj.name;
      break;
    case "subagent":
      if (typeof obj.__tool_use_purpose === "string")
        meta.description = redact(obj.__tool_use_purpose);
      if (typeof obj.task === "string") meta.promptLength = obj.task.length;
      break;
    case "AskUserQuestion":
      if (Array.isArray(obj.questions)) meta.questions = new Array(obj.questions.length);
      break;
    case "TaskCreate":
      if (typeof obj.subject === "string") meta.subject = obj.subject;
      break;
    case "TaskUpdate":
      if (typeof obj.taskId === "string") meta.taskId = obj.taskId;
      if (typeof obj.status === "string") meta.status = obj.status;
      if (typeof obj.subject === "string") meta.subject = obj.subject;
      break;
    // Copilot CLI and the GitHub Copilot app send the same input under a lowercase
    // `skill` (recorded in test/fixtures/platforms/copilot-app/skill-load.json).
    // opencode's `skill` tool names the skill as `name`, which its plugin snippet
    // forwards unchanged (recorded in test/fixtures/platforms/opencode/skill-load.json).
    case "Skill":
    case "skill":
      if (typeof obj.skill === "string") meta.skill = obj.skill.slice(0, 128);
      else if (typeof obj.name === "string") meta.skill = obj.name.slice(0, 128);
      if (typeof obj.args === "string") meta.argsLength = obj.args.length;
      break;
    // Kiro CLI 3.10.2 (V3 engine) loads a skill, and an auto-included steering
    // file, through `disclose_context` with `tool_input: {"name": "<name>"}`
    // (hook payloads captured live; https://kiro.dev/docs/skills/). The name
    // alone cannot tell the two apart, so it is kept as `skill` here and only
    // becomes a skill name when the response confirms a skill load.
    case "disclose_context":
      if (typeof obj.name === "string") meta.skill = obj.name.slice(0, 128);
      break;
    // Kiro CLI 3.14.0 and Kiro IDE 1.7.76 read a Power's skill through
    // `kiro_powers` with `{"powerName", "action": "readSkill", "skillName"}`,
    // and its steering files with `action: "readSteering"` (hook payloads
    // captured live, kiro-cli/ and kiro-ide/power-skill-and-steering-load.json
    // under test/fixtures/platforms).
    // The skill is kept as `<power>:<skill>`, the form a plugin skill takes,
    // each part capped so a long power name never cuts off the skill's.
    case "kiro_powers":
      if (obj.action === "readSkill" && typeof obj.powerName === "string" && obj.powerName !== "" && typeof obj.skillName === "string" && obj.skillName !== "") {
        meta.skill = `${obj.powerName.slice(0, 63)}:${obj.skillName.slice(0, 64)}`;
      }
      break;
  }
  return Object.keys(meta).length > 0 ? meta : void 0;
}
var PR_URL_RE = /https?:\/\/([^\s"'/]+)\/([^\s"'/]+)\/([^\s"'/]+)\/pull\/(\d{1,9})\b/g;
var GH_PR_EXISTS_RE = /already exists:[ \t]*\r?\n[ \t]*(https?:\/\/\S+)/g;
var GH_PR_CREATE_RE = /(?:^|[\s;&|(])gh\s+pr\s+create\b/;
function findCreatedPr(output, readCopilotText = false) {
  const texts = [];
  if (readCopilotText && !Array.isArray(output)) {
    const text = output.text_result_for_llm ?? output.textResultForLlm;
    if (typeof text === "string") texts.push(text);
  }
  const blocks = Array.isArray(output) ? output : output.content;
  if (!Array.isArray(output) && typeof output.stdout === "string") texts.push(output.stdout);
  if (Array.isArray(blocks)) {
    for (const block of blocks) if (hasStringText(block)) texts.push(block.text);
  }
  const prs = /* @__PURE__ */ new Map();
  const prKey = (hostPort, owner, repo, number) => `${hostPort.replace(/:\d+$/, "")}/${owner}/${repo}#${number}`.toLowerCase();
  for (const text of texts) {
    const failedAt = /* @__PURE__ */ new Map();
    for (const exists of text.matchAll(GH_PR_EXISTS_RE)) {
      for (const [, hostPort, owner, repo, number] of exists[1].matchAll(PR_URL_RE)) {
        const key = prKey(hostPort, owner, repo, number);
        if (!failedAt.has(key)) failedAt.set(key, exists.index);
      }
    }
    for (const match of text.matchAll(PR_URL_RE)) {
      const [, hostPort, owner, repo, createdPrNumber] = match;
      const key = prKey(hostPort, owner, repo, createdPrNumber);
      if (match.index >= (failedAt.get(key) ?? Infinity)) continue;
      const host = hostPort.replace(/:\d+$/, "");
      const createdPrRepo = parsePrRepo(`${host}/${owner}/${repo}`);
      prs.set(key, {
        createdPrNumber,
        ...createdPrRepo !== void 0 && { createdPrRepo }
      });
    }
  }
  return prs.size === 1 ? [...prs.values()][0] : void 0;
}
var COPILOT_SHELL_EXIT_RE = /<shellId: [^\s>]+ completed with exit code (\d{1,3})>\s*$/;
var QUOTED_SPAN_RE = /"(?:[^"\\]|\\.)*"|'[^']*'/g;
var EXIT_ONE_IS_ANSWER = /* @__PURE__ */ new Set(["grep", "egrep", "fgrep", "rg", "diff", "test", "["]);
function isShellFailure(exitCode, command) {
  if (exitCode === 0) return false;
  if (exitCode !== 1 || typeof command !== "string") return true;
  const unquoted = command.replace(QUOTED_SPAN_RE, '""');
  const last = unquoted.split(/&&|\|\||;|\||\n/).pop() ?? "";
  const words = last.trim().split(/\s+/);
  while (words.length > 1 && /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[0])) words.shift();
  const program = (words[0] ?? "").split("/").pop() ?? "";
  return !EXIT_ONE_IS_ANSWER.has(program);
}
function kiroShellExitCode(toolName, details) {
  if (toolName !== "execute_bash") return void 0;
  if (details === null || typeof details !== "object" || Array.isArray(details)) return void 0;
  const result = details.result;
  if (result === null || typeof result !== "object" || Array.isArray(result)) return void 0;
  const code = result.exit_code;
  return typeof code === "number" && Number.isInteger(code) ? code : void 0;
}
var VSCODE_SKIPPED_TOOL_RESULT = "The user chose to skip the tool call, they want to proceed without running it";
function isVsCodeSkippedCall(data) {
  return data.tool_response === VSCODE_SKIPPED_TOOL_RESULT && typeof data.tool_use_id === "string" && data.tool_use_id !== "";
}
function copilotShellExitCode(toolName, response) {
  if (toolName !== "Bash" && toolName !== "bash") return void 0;
  if (response === null || typeof response !== "object" || Array.isArray(response))
    return void 0;
  const obj = response;
  const text = obj.text_result_for_llm ?? obj.textResultForLlm;
  if (typeof text !== "string") return void 0;
  const match = COPILOT_SHELL_EXIT_RE.exec(text);
  return match === null ? void 0 : Number(match[1]);
}
var DEVIN_SHELL_EXIT_RE = /\nExit code: (\d{1,3})\s*$/;
function devinShellExitCode(toolName, response) {
  if (toolName !== "exec") return void 0;
  if (response === null || typeof response !== "object" || Array.isArray(response))
    return void 0;
  const output = response.output;
  if (typeof output !== "string") return void 0;
  const match = DEVIN_SHELL_EXIT_RE.exec(output);
  return match === null ? void 0 : Number(match[1]);
}
var QWEN_SHELL_EXIT_RE = /\nExit Code: (\d{1,3})\nSignal: /g;
function qwenShellExitCode(toolName, text) {
  if (toolName !== "run_shell_command" || typeof text !== "string") return void 0;
  const last = [...text.matchAll(QWEN_SHELL_EXIT_RE)].pop();
  return last === void 0 ? void 0 : Number(last[1]);
}
function extractOutputMeta(toolName, output, input) {
  if ((toolName === "disclose_context" || toolName === "kiro_powers") && typeof output === "string") {
    return output.startsWith("Skill directory: ") ? { skillLoaded: true } : void 0;
  }
  if (output === null || output === void 0 || typeof output !== "object") return void 0;
  const obj = output;
  if (mcpPrToolAction(toolName) === "create") {
    return findCreatedPr(output);
  }
  if (toolName === "Bash" || toolName === "bash") {
    const meta = {};
    if (typeof obj.exitCode === "number") {
      meta.exitCode = obj.exitCode;
    } else if (typeof obj.exitCode === "string") {
      const parsed = Number(obj.exitCode);
      if (!Number.isNaN(parsed)) meta.exitCode = parsed;
    }
    const command = input !== null && typeof input === "object" ? input.command : void 0;
    if (typeof command === "string" && GH_PR_CREATE_RE.test(command)) {
      Object.assign(meta, findCreatedPr(obj, copilotShellExitCode(toolName, obj) === 0));
    }
    if (Object.keys(meta).length > 0) return meta;
  }
  if (toolName === "Edit") {
    const meta = {};
    if (typeof obj.success === "boolean") meta.editSuccess = obj.success;
    if (typeof obj.error === "string") meta.editError = obj.error.slice(0, 200);
    if (typeof obj.matched === "boolean") meta.editMatched = obj.matched;
    return Object.keys(meta).length > 0 ? meta : void 0;
  }
  if (toolName === "Grep") {
    const meta = {};
    if (typeof obj.matchCount === "number") meta.grepMatchCount = obj.matchCount;
    else if (Array.isArray(obj.matches)) meta.grepMatchCount = obj.matches.length;
    else if (Array.isArray(obj.results)) meta.grepMatchCount = obj.results.length;
    if (Array.isArray(obj.content)) {
      let lineCount = 0;
      for (const block of obj.content) {
        if (hasStringText(block)) {
          lineCount += countLines(block.text);
        }
      }
      if (lineCount > 0) meta.grepResultLines = lineCount;
    }
    return Object.keys(meta).length > 0 ? meta : void 0;
  }
  if (toolName === "Agent") {
    const meta = {};
    if (typeof obj.completed === "boolean") meta.agentCompleted = obj.completed;
    if (typeof obj.interrupted === "boolean") meta.agentInterrupted = obj.interrupted;
    if (typeof obj.result === "string") meta.agentResultLength = obj.result.length;
    else if (typeof obj.message === "string") meta.agentResultLength = obj.message.length;
    else if (Array.isArray(obj.content)) {
      let totalLen = 0;
      for (const block of obj.content) {
        if (hasStringText(block)) {
          totalLen += block.text.length;
        }
      }
      if (totalLen > 0) meta.agentResultLength = totalLen;
    }
    if (typeof obj.agentId === "string") meta.spawnedAgentId = obj.agentId;
    return Object.keys(meta).length > 0 ? meta : void 0;
  }
  return void 0;
}
var stderrSinkInstalled = false;
function normalizeCopilotCliPayload(data, isCopilotEngine) {
  if (data.hook_event_name !== void 0) return data;
  const raw = data;
  const hasTool = typeof raw.toolName === "string";
  if (!hasTool && !(isCopilotEngine && typeof raw.sessionId === "string")) return data;
  let hook;
  if (hasTool) {
    hook = "error" in raw ? "PostToolUseFailure" : "toolResult" in raw ? "PostToolUse" : "PreToolUse";
  } else if ("prompt" in raw) hook = "UserPromptSubmit";
  else if ("source" in raw) hook = "SessionStart";
  else if ("reason" in raw) hook = "SessionEnd";
  if (hook === void 0) return data;
  return {
    ...data,
    hook_event_name: hook,
    session_id: raw.sessionId,
    ...hasTool && {
      tool_name: raw.toolName,
      tool_input: raw.toolArgs,
      tool_result: raw.toolResult,
      tool_use_id: raw.toolCallId
    }
  };
}
var QWEN_MEMORY_AGENT_PROMPT_RE = /#managed-(?:auto-memory-(?:dreamer|extractor|remember)|memory-metadata-migrator|user-memory-dreamer)-[0-9a-f]{8}#\d+$/;
var POST_ONLY_EVENTS = /* @__PURE__ */ new Set(["beforereadfile", "afterfileedit"]);
function processHook(raw, cliEvent) {
  let data;
  try {
    data = JSON.parse(raw);
  } catch {
    return;
  }
  data = normalizeCopilotCliPayload(
    data,
    ENGINE_ENV_KEYS.some((key) => canonicalPlatformName(process.env[key]) === "copilot")
  );
  if (typeof data.prompt_id === "string" && QWEN_MEMORY_AGENT_PROMPT_RE.test(data.prompt_id)) {
    return;
  }
  const sessionId = data.session_id ?? data.conversation_id ?? data.conversationId;
  if (typeof data.session_id === "string" && data.session_id.length > 0) {
    const writer = breadcrumbWriter(process.env, data.session_id, data.cursor_version);
    const storageDir = process.env.NEW_RELIC_AI_MCP_STORAGE_PATH ?? DEFAULT_STORAGE_DIR;
    if (writer === UNATTRIBUTED_BREADCRUMB_WRITER) {
      const unknownNames = ENGINE_ENV_KEYS.filter(
        (key) => process.env[key] && canonicalPlatformName(process.env[key]) === void 0
      ).map((key) => `${key}=${JSON.stringify(process.env[key])}`).join(", ");
      if (unknownNames.length > 0 && claimUnknownEngineWarning(storageDir, unknownNames)) {
        process.stderr.write(
          `[preflight-collector] Warning: ${unknownNames} names no engine Preflight knows; filing the session breadcrumb as unattributed
`
        );
      }
    }
    const tagged = breadcrumbRoot(storageDir, writer);
    writeSessionIdBreadcrumb(data.session_id, tagged);
    writePpidBreadcrumb(data.session_id, tagged, storageDir);
    writeCwdBreadcrumb(data.session_id, data.cwd, tagged, storageDir);
  }
  const eventName = data.hook_event_name?.toLowerCase();
  const toolName = data.tool_name ?? "unknown";
  const timestamp = Date.now();
  const recordContent = getRecordContent();
  const maxContentLen = getMaxContentLength();
  const isGeminiCli = ENGINE_ENV_KEYS.some(
    (key) => canonicalPlatformName(process.env[key]) === "gemini-cli"
  );
  const isAntigravityShape = data.hook_event_name === void 0 && (data.toolCall !== void 0 || typeof data.stepIdx === "number");
  const agyCliEvent = hookEventFromArg(cliEvent);
  const isAntigravityPost = isAntigravityShape && (agyCliEvent === "PostToolUse" || agyCliEvent !== "PreToolUse" && (data.error !== void 0 || data.toolCall === void 0));
  const isAntigravityPre = isAntigravityShape && !isAntigravityPost;
  const agyToolUseId = typeof data.stepIdx === "number" ? { toolUseId: sessionId ? `${sessionId}:${data.stepIdx}` : String(data.stepIdx) } : {};
  let event;
  let selfReportCall;
  if (eventName === "pretooluse") {
    event = {
      mode: "pre",
      tool: toolName,
      timestamp,
      inputSize: sizeOf(data.tool_input),
      inputHash: hashInput(data.tool_input)
    };
    const inputMeta = extractInputMeta(toolName, data.tool_input);
    if (inputMeta !== void 0) event.toolInput = inputMeta;
    if (recordContent && data.tool_input !== void 0) {
      event.inputContent = recordedContent(data.tool_input, maxContentLen);
    }
  } else if (eventName === "posttooluse" && isVsCodeSkippedCall(data)) {
    event = {
      mode: "permission_denied",
      tool: toolName,
      timestamp,
      deniedReason: VSCODE_SKIPPED_TOOL_RESULT
    };
  } else if (eventName === "posttooluse") {
    const toolResponse = data.tool_response ?? data.tool_result;
    const responseObj = toolResponse !== null && typeof toolResponse === "object" && !Array.isArray(toolResponse) ? toolResponse : void 0;
    const responseSuccess = responseObj === void 0 ? void 0 : responseObj.success !== void 0 ? responseObj.success : responseObj.result_type !== void 0 ? responseObj.result_type !== "failure" : void 0;
    const details = data.tool_response_details;
    const detailsSuccess = details !== null && typeof details === "object" && !Array.isArray(details) ? details.success : void 0;
    const textExitCode = copilotShellExitCode(toolName, toolResponse) ?? devinShellExitCode(toolName, toolResponse) ?? qwenShellExitCode(toolName, responseObj?.llmContent);
    const kiroExitCode = kiroShellExitCode(toolName, details);
    const outputMeta = extractOutputMeta(toolName, toolResponse, data.tool_input);
    const shellExitCode = kiroExitCode ?? (typeof outputMeta?.exitCode === "number" ? outputMeta.exitCode : void 0);
    event = {
      mode: "post",
      tool: toolName,
      timestamp,
      outputSize: sizeOf(toolResponse),
      success: textExitCode !== void 0 && isShellFailure(
        textExitCode,
        data.tool_input?.command
      ) ? false : shellExitCode !== void 0 ? !isShellFailure(
        shellExitCode,
        data.tool_input?.command
      ) : typeof responseSuccess === "boolean" ? responseSuccess : typeof detailsSuccess === "boolean" ? detailsSuccess : true
    };
    if (typeof data.duration_ms === "number" && Number.isFinite(data.duration_ms) && data.duration_ms >= 0) {
      event.nativeDurationMs = data.duration_ms;
    }
    const postInputMeta = extractInputMeta(toolName, data.tool_input);
    if (postInputMeta !== void 0) event.toolInput = postInputMeta;
    if (outputMeta !== void 0 || textExitCode !== void 0 || kiroExitCode !== void 0) {
      event.toolOutput = {
        ...outputMeta,
        ...textExitCode !== void 0 && { exitCode: textExitCode },
        ...kiroExitCode !== void 0 && { exitCode: kiroExitCode }
      };
    }
    if (recordContent && toolResponse !== void 0) {
      event.outputContent = recordedContent(toolResponse, maxContentLen);
    }
  } else if (eventName === "posttoolusefailure") {
    event = {
      mode: "post",
      tool: toolName,
      timestamp,
      success: false,
      error: redact(data.error ?? "unknown error"),
      isInterrupt: data.is_interrupt ?? false
    };
    const failedExitCode = qwenShellExitCode(toolName, data.error);
    if (failedExitCode !== void 0) event.toolOutput = { exitCode: failedExitCode };
    if (typeof data.duration_ms === "number" && Number.isFinite(data.duration_ms) && data.duration_ms >= 0) {
      event.nativeDurationMs = data.duration_ms;
    }
  } else if (eventName === "permissionrequest" || eventName === "permissiondenied") {
    const hasId = typeof data.tool_use_id === "string" && data.tool_use_id !== "";
    const canHash = eventName === "permissionrequest" && data.tool_input !== void 0;
    if (!hasId && !canHash) {
      const missing = eventName === "permissionrequest" ? "tool_use_id or tool_input" : "tool_use_id";
      process.stderr.write(`[preflight-collector] Dropping ${eventName} without ${missing}
`);
      return;
    }
    event = eventName === "permissionrequest" ? {
      mode: "permission_request",
      tool: toolName,
      timestamp,
      ...!hasId && { inputHash: hashInput(data.tool_input) }
    } : {
      mode: "permission_denied",
      tool: toolName,
      timestamp,
      ...typeof data.denied_reason === "string" && data.denied_reason !== "" && { deniedReason: redact(data.denied_reason) }
    };
  } else if (eventName === "beforetool") {
    event = {
      mode: "pre",
      tool: toolName,
      timestamp,
      inputSize: sizeOf(data.tool_input),
      inputHash: hashInput(data.tool_input)
    };
    const inputMeta = extractInputMeta(toolName, data.tool_input);
    if (inputMeta !== void 0) event.toolInput = inputMeta;
    if (recordContent && data.tool_input !== void 0) {
      event.inputContent = recordedContent(data.tool_input, maxContentLen);
    }
  } else if (eventName === "aftertool") {
    const toolResponse = data.tool_response;
    const hasError = toolResponse !== null && typeof toolResponse === "object" && !Array.isArray(toolResponse) && toolResponse.error !== void 0;
    event = {
      mode: "post",
      tool: toolName,
      timestamp,
      outputSize: sizeOf(data.tool_response),
      success: !hasError
    };
    const postInputMeta = extractInputMeta(toolName, data.tool_input);
    if (postInputMeta !== void 0) event.toolInput = postInputMeta;
    const outputMeta = extractOutputMeta(toolName, data.tool_response, data.tool_input);
    if (outputMeta !== void 0) event.toolOutput = outputMeta;
    if (recordContent && data.tool_response !== void 0) {
      event.outputContent = recordedContent(data.tool_response, maxContentLen);
    }
  } else if (eventName === "beforeshellexecution") {
    const command = data.command ?? "";
    event = {
      mode: "pre",
      tool: "Bash",
      timestamp,
      inputSize: sizeOf(command),
      inputHash: hashInput(command),
      toolInput: bashCommandInput(command)
    };
  } else if (eventName === "aftershellexecution") {
    event = {
      mode: "post",
      tool: "Bash",
      timestamp,
      success: true,
      outputSize: sizeOf(data.output)
    };
  } else if (eventName === "beforemcpexecution") {
    const mcpTool = data.tool_name ?? "unknown";
    event = {
      mode: "pre",
      tool: mcpTool,
      timestamp,
      inputSize: sizeOf(data.tool_input),
      inputHash: hashInput(data.tool_input)
    };
  } else if (eventName === "aftermcpexecution") {
    const mcpTool = data.tool_name ?? "unknown";
    event = {
      mode: "post",
      tool: mcpTool,
      timestamp,
      success: !isMcpErrorResult(data.result_json),
      outputSize: sizeOf(data.result_json)
    };
    selfReportCall = {
      tool: mcpTool,
      server: data.mcp_server_name,
      args: data.tool_input,
      result: data.result_json
    };
  } else if (eventName === "beforereadfile") {
    event = {
      mode: "post",
      tool: "Read",
      timestamp,
      success: true,
      inputSize: sizeOf(data.file_path),
      outputSize: sizeOf(data.content),
      ...data.file_path !== void 0 && { toolInput: { file_path: data.file_path } }
    };
    if (recordContent && data.content !== void 0) {
      event.outputContent = recordedContent(data.content, maxContentLen);
    }
  } else if (eventName === "afterfileedit") {
    event = {
      mode: "post",
      tool: "Edit",
      timestamp,
      success: true,
      inputSize: sizeOf(data.edits),
      ...data.file_path !== void 0 && { toolInput: { file_path: data.file_path } }
    };
  } else if (isAntigravityPre) {
    const agyToolName = data.toolCall?.name ?? "unknown";
    event = {
      mode: "pre",
      tool: agyToolName,
      timestamp,
      inputSize: sizeOf(data.toolCall?.args),
      inputHash: hashInput(data.toolCall?.args),
      ...agyToolUseId
    };
    const inputMeta = extractInputMeta(agyToolName, data.toolCall?.args);
    if (inputMeta !== void 0) event.toolInput = inputMeta;
    if (recordContent && data.toolCall?.args !== void 0) {
      event.inputContent = recordedContent(data.toolCall.args, maxContentLen);
    }
  } else if (isAntigravityPost) {
    const hasError = typeof data.error === "string" && data.error !== "";
    event = {
      mode: "post",
      tool: data.toolCall?.name ?? "unknown",
      timestamp,
      success: !hasError,
      ...agyToolUseId,
      ...typeof data.error === "string" && data.error !== "" && { error: redact(data.error) }
    };
  } else if (eventName === "stopfailure") {
    event = {
      mode: "api_failure",
      errorType: data.error ?? "unknown",
      timestamp
    };
    if (recordContent) {
      if (data.error_details !== void 0) {
        event.errorDetails = recordedContent(data.error_details, maxContentLen);
      }
      if (typeof data.last_assistant_message === "string") {
        event.lastAssistantMessage = recordedContent(data.last_assistant_message, maxContentLen);
      }
    }
  } else if (eventName === "sessionstart") {
    event = {
      mode: "session_start",
      timestamp,
      ...typeof data.source === "string" && { source: data.source },
      ...typeof data.seconds_since_last_response === "number" && {
        secondsSinceLastResponse: data.seconds_since_last_response
      },
      ...typeof data.context_tokens === "number" && { contextTokens: data.context_tokens },
      ...typeof data.prompt_cache_likely_expired === "boolean" && {
        promptCacheLikelyExpired: data.prompt_cache_likely_expired
      },
      ...typeof data.estimated_cache_write_usd === "number" && {
        estimatedCacheWriteUsd: data.estimated_cache_write_usd
      }
    };
  } else if (eventName === "instructionsloaded") {
    event = {
      mode: "instructions_loaded",
      filePath: data.file_path ?? "unknown",
      timestamp,
      ...typeof data.memory_type === "string" && { memoryType: data.memory_type },
      ...typeof data.load_reason === "string" && { loadReason: data.load_reason }
    };
  } else if (eventName === "postmodelswitch") {
    event = {
      mode: "model_switch",
      fromModel: data.from_model ?? "unknown",
      toModel: data.to_model ?? "unknown",
      timestamp,
      ...data.requested_model !== void 0 && { requestedModel: data.requested_model },
      ...typeof data.source === "string" && { source: data.source }
    };
  } else if (eventName === "userpromptsubmit") {
    const slashCommand = typeof data.prompt === "string" ? /^\/([A-Za-z0-9_:.\-]+)(?=\s|$)/.exec(data.prompt)?.[1] : void 0;
    event = {
      mode: "user_prompt_submit",
      timestamp,
      ...slashCommand !== void 0 && { slashCommand }
    };
  } else if (eventName === "stop") {
    event = {
      mode: "stop",
      timestamp
    };
  } else {
    return;
  }
  if (data.cwd) event.cwd = data.cwd;
  if (data.transcript_path) event.transcriptPath = data.transcript_path;
  if (data.permission_mode) event.permissionMode = data.permission_mode;
  if (sessionId) event.sessionId = sessionId;
  const stampedPlatform = HOOK_EVENT_PLATFORM[eventName ?? ""] ?? detectStampPlatform(sessionId);
  if (stampedPlatform) event.platform = stampedPlatform;
  const selfReport = selfReportCall && stampedPlatform && hookSelfReportLine(selfReportCall, sessionId, timestamp, stampedPlatform);
  if (selfReport) delete event.outputSize;
  if (data.tool_use_id) event.toolUseId = data.tool_use_id;
  if (data.agent_id) event.agentId = data.agent_id;
  if (data.agent_type) event.agentType = data.agent_type;
  const newReport = selfReport && claimReport(getStorageDir(), selfReport) ? selfReport : void 0;
  let reportAttempted = false;
  try {
    const bufferPath = getBufferPath(sessionId);
    const bufferDir = dirname3(bufferPath);
    if (!existsSync(bufferDir)) {
      mkdirSync3(bufferDir, { recursive: true, mode: 448 });
    }
    if (event.toolUseId === void 0 && (event.mode === "pre" || event.mode === "post") && !POST_ONLY_EVENTS.has(eventName ?? "")) {
      const id = event.mode === "pre" ? mintToolUseId(bufferPath, String(event.tool), timestamp) : takeMintedToolUseId(bufferPath, String(event.tool), timestamp, {
        failure: eventName === "posttoolusefailure",
        input: data.tool_input
      });
      if (id !== void 0) event.toolUseId = id;
    }
    const line = JSON.stringify(event) + "\n";
    appendToHookBuffer(bufferPath, line);
    if (newReport) {
      reportAttempted = true;
      appendToHookBuffer(bufferPath, JSON.stringify(newReport) + "\n");
    }
  } catch (err) {
    if (newReport && !(reportAttempted && err instanceof LineWrittenError)) {
      releaseReport(getStorageDir(), newReport);
    }
    if (!stderrSinkInstalled) {
      stderrSinkInstalled = true;
      process.stderr.on("error", () => void 0);
    }
    try {
      process.stderr.write(`[preflight-collector] Dropping a hook event: ${String(err)}
`);
    } catch {
    }
  }
  if (isGeminiCli) {
    try {
      process.stdout.write("{}\n");
    } catch {
    }
  }
  if (isAntigravityPre) {
    try {
      process.stdout.write('{"decision":"allow"}\n');
    } catch {
    }
  } else if (isAntigravityPost) {
    try {
      process.stdout.write("{}\n");
    } catch {
    }
  }
}
var _resolvedScript = (() => {
  try {
    return realpathSync(process.argv[1]);
  } catch {
    return process.argv[1];
  }
})();
var _isDirectExecution = _resolvedScript != null && /collector-script\.[jt]s$/.test(_resolvedScript);
var _stdinFs = {
  readFileSync: (pathOrFd) => readFileSync2(pathOrFd, "utf-8")
};
function readStdinSync() {
  if (process.platform === "win32") {
    return _stdinFs.readFileSync(process.stdin.fd);
  }
  try {
    return _stdinFs.readFileSync("/dev/stdin");
  } catch {
    return _stdinFs.readFileSync(process.stdin.fd);
  }
}
if (_isDirectExecution) {
  try {
    const stdin = readStdinSync();
    if (stdin.trim()) {
      processHook(stdin, process.argv[2]);
    }
  } catch {
  }
}
export {
  _procFs,
  _stdinFs,
  getBufferPath,
  getLinuxAncestorPids,
  getMaxContentLength,
  getRecordContent,
  hashInput,
  processHook,
  readStdinSync,
  redact,
  sizeOf,
  truncate,
  writeCwdBreadcrumb,
  writePpidBreadcrumb
};
