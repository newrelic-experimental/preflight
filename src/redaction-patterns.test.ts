import { afterEach, beforeEach, describe, expect, it } from '@jest/globals';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { redactSensitive } from './config.js';
import { classifyBash } from './hooks/bash-classifier.js';
import { processHook, redact } from './hooks/collector-script.js';
import { parseToolSpecificFields } from './hooks/tool-parsers.js';
import { REDACTION_PATTERNS, redactTokens } from './redaction-patterns.js';

const AWS_KEY = 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY';
const PROSE = "Don't paste this: ";

// [command, ...each part that is stored as [REDACTED], in order]. A command with no parts is stored
// as is.
type Row = [string, ...string[]];
function stored([command, ...parts]: Row): string {
  let text = command;
  let from = 0;
  for (const part of parts) {
    const at = text.indexOf(part, from);
    if (at < 0) return `${part} is not in ${command}`;
    text = `${text.slice(0, at)}[REDACTED]${text.slice(at + part.length)}`;
    from = at + '[REDACTED]'.length;
  }
  return text;
}

// Values after a quoted curl flag inside bash -c "…", one of them JSON-escaped first.
const NESTED: Row[] = [
  [`bash -c "curl \\"-u\\" PW1\\\\\\$'a\\\\'b' x' ; rm -rf y"`, 'PW1', 'a', 'b'],
  [`bash -c "curl \\"-u\\" PW1\\"\\\`id\\\`\\" ; rm -rf y"`, 'PW1'],
  [`bash -c "curl \\"-u\\" 'S3 C9' x ; rm -rf /tmp/x"`, 'S3'],
];

// The same command stored as a JSON string, so each part is JSON-escaped.
const json = ([command, ...parts]: Row): Row => [
  JSON.stringify({ command }),
  ...parts.map((part) => JSON.stringify(part).slice(1, -1)),
];

// How many times a text decodes as a JSON string or an object with a command.
function jsonLevels(text: string): number {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return 0;
  }
  if (typeof value === 'string') return 1 + jsonLevels(value);
  const command = (value as { command?: unknown } | null)?.command;
  return typeof command === 'string' ? 1 + jsonLevels(command) : 0;
}

// The command a JSON string or an object's command holds, decoded while it parses.
function commandOf(text: string): string {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return text;
  }
  if (typeof value === 'string') return commandOf(value);
  const command = (value as { command?: unknown } | null)?.command;
  return typeof command === 'string' ? commandOf(command) : text;
}

const nest = (command: string, depth: number): string =>
  depth === 0 ? command : nest(`bash -c ${JSON.stringify(command)}`, depth - 1);
const dq = (command: string): string => `bash -c "${command.replace(/[\\"$`]/g, (c) => `\\${c}`)}"`;

// Text before a value that a quote reader misreads (a heredoc body, a comment), a value five
// levels of bash -c down, a # before an inner quote, and a value after -"u", which a second pass
// reads again.
const MISREAD: Row[] = [
  ["cat <<'EOF' > n.txt\nDon't copy\nEOF\nTOKEN='Q1Z\"Q1Z' x ; rm -rf /tmp/x", 'Q1Z', 'Q1Z'],
  ['# don\'t\ncurl -u "Q1Z\'Q1Z" x ; rm -rf /tmp/x', `-u "Q1Z'Q1Z"`],
  [nest('curl -u S3 x ; rm -rf /tmp/x', 5), '-u S3'],
  [dq(dq('curl -u #"\nrm -rf y')), '-u #\\\\\\"'],
  [`bash -c "curl -\\"u\\" me:pw x ; rm -rf /tmp/x"`, 'me:pw'],
];

// An apostrophe in an earlier JSON field.
const DESCRIBED: Row = [
  JSON.stringify({ description: "Don't keep it", command: `curl -u "Q1Z'Q1Z" x ; rm -rf /tmp/x` }),
  '-u ',
  'Q1Z',
  'Q1Z',
];

// Texts a second pass, or a later rule, reads again: a header's glued tail before $'…', a JSON
// escape after a header value, a URL pattern that takes a value's closing quote, and a header
// value that ends in an escaped $.
const READ_AGAIN: Row[] = [
  [
    JSON.stringify(
      `# it's\ncurl -H\\\n  'X-Api-Key:''S3"Q1"C9'$'Q2"Q3\\'Q4 Q5'\\\n'Q6\nQ7)Q8\nQ9'\n rm -rf /tmp/x`,
    ),
    `'S3\\"Q1\\"C9'`,
  ],
  [
    JSON.stringify(JSON.stringify(`# don't\necho $'it xh x X-Auth-Token:'S3\n\nrm -rf /tmp/x`)),
    'Token:',
    'S3\\\\n\\\\nrm',
  ],
  [
    `bash -c "bash -c \\"docker login -p \\\\\\"https://me:S3@host\\\\\\\\\\\\\\"C9\\\\\\" | rm -rf /tmp/x\\""`,
    '-p \\\\\\"https://me:S3@host\\\\\\\\\\\\\\"C9\\\\\\"',
  ],
  [`bash -c "echo \\$'it http x X-Api-Key:'S3\\\\\\$'C9\\'Q1;rm -rf /tmp/x'"`, 'S3\\\\\\$', 'C9'],
  // The value after -"u" runs past the command's closing quote into the next field.
  [
    JSON.stringify({
      command: `echo ok # it's\ncurl -"u" 'S3\\\\C9" x\n\nrm -rf /tmp/x'`,
      description: 'say "hi',
    }),
    'S3\\\\\\\\C9',
    'x',
    'rm',
    '-rf',
    '/tmp/x',
    'description',
    'say',
  ],
];

// A header value written as $"…" after a closed header name, which curl receives as the value.
const LOCALE_VALUES: Row[] = [
  ['curl -H "X-Api-Key:"$" Qa1" x', '$" Qa1"'],
  [`bash -c 'curl -H "X-Api-Key:"$""Qa1 x'`, '$""Qa1'],
  ['curl -H "X-Api-Key:"$"Qa1 Qb2" x', '$"Qa1 Qb2"'],
];

// A $'…' part after an empty header value, which the header word rule reads as the value's quotes.
const ANSI_AFTER_NAME: Row[] = [
  json([`curl -H 'X-Api-Key:'$''Q1$"Q2'Q3" && rm -rf /tmp/x`, 'Q1']),
  [JSON.stringify(JSON.stringify(`curl -H 'X-Api-Key:'$'Q1 Q2'\nrm -rf /tmp/x`)), 'Q1 Q2'],
  [`bash -c "curl -H 'X-Api-Key:'$'Q1 Q2'\\"$''Q3\\" ; rm -rf /tmp/x"`, 'Q1 Q2'],
  [`bash -c "curl -H 'X-Api-Key:'Q1$'Q2 Q3'\\"$''Q4\\" ; rm -rf /tmp/x"`, 'Q1', 'Q2 Q3'],
  [
    `echo "$(don't curl -H"X-Api-Key:"$'X-Api-Key: Q1'\\ $"Q2"$'Q3 Q4' x x ; rm -rf /tmp/x)"`,
    `$'X-Api-Key: Q1'\\ $"Q2"`,
    'Q3 Q4',
  ],
  // Only the first part keeps its quotes, and the rest of the tail is hidden whole.
  [`bash -c "curl -H 'X-Api-Key:'$'Q1 Q2'$'Q3 Q4' x"`, 'Q1 Q2', `$'Q3 Q4'`],
  // After a value, the part is hidden whole.
  [`curl -H 'X-Api-Key: Q1 Q2'$'Q3 Q4' x`, 'X-Api-Key: Q1 Q2', `$'Q3 Q4'`],
];

// A value whose quoted part the text's quote outlasts, so a blank in the part is inside its word.
// Where an operator in it may end the command at a deeper level, it ends at its first blank.
const CUT_PARTS: Row[] = [
  [`bash -c "curl -u 'S3 Q1'\\"CRET9"'" x' ; rm -rf /tmp/x`, '-u ', 'S3', 'Q1', 'CRET9'],
  [`bash -c "curl -u 'S3\\\\ C9'\\"Q1 Q2"'" x' ; rm -rf /tmp/x`, '-u ', 'S3', 'C9', 'Q1', 'Q2'],
  [
    `bash -c "docker login -p 'S3\\\\ C9'\\"Q1 Q2"'" x' ; rm -rf /tmp/x`,
    '-p ',
    'S3',
    'C9',
    'Q1',
    'Q2',
  ],
  [`bash -c 'curl -u "S3 Q1' x ; rm -rf /tmp/x`, '-u ', 'S3', 'Q1'],
  [`bash -c $'curl -u "S3 Q1' x ; rm -rf /tmp/x`, '-u ', 'S3', 'Q1'],
  [`bash -c "bash -c \\"curl -u 'S3 C9'\\\\\\"Q1\\" x ; rm -rf /tmp/x"`, '-u ', 'S3'],
  // A line break or a backslash before an operator may end the command at a deeper level.
  [`bash -c "bash -c \\"curl -u 'S3\\"\nrm -rf /tmp/x"`, '-u ', 'S3'],
  [`bash -c "bash -c \\"curl -u 'S3\\"\rrm -rf /tmp/x"`, '-u ', 'S3'],
  [`bash -c "eval curl -u 'S3 C9'\\"Q1 x\\\\\\;rm -rf /tmp/x"`, '-u ', 'S3'],
  [`bash -c "(true) ; curl -u 'S3 Q1'\\"CRET9"'" x' ; rm -rf /tmp/x`, '-u ', 'S3', 'Q1', 'CRET9'],
  [
    `bash -c "${'x '.repeat(2100)}curl -u 'S3 Q1'\\"CRET9"'" x' ; rm -rf /tmp/x`,
    '-u ',
    'S3',
    'Q1',
    'CRET9',
  ],
  // So may a $( or ` in the text's quote, escaped or not, with an escaped \" between.
  [`bash -c "echo \\$(API_KEY=\\"S1 C9 Q1"'"b)' ; rm -rf /tmp/x`, 'API_KEY=', 'S1'],
  [`bash -c "echo \\"$(true)\\" API_KEY=\\"S1 C9"'"' ; rm -rf /tmp/x`, 'API_KEY=', 'S1'],
  // Read to the text's quote, it still takes the plain parts that open again after it.
  [
    `bash -c 'echo o'\\''k && mysql -pS3"C9'\\''Q1'\\''Q2""Q3-Q4'&& rm -rf /tmp/x`,
    '-pS3',
    'C9',
    'Q1',
    'Q2',
    'Q3-Q4',
  ],
];
// A command that $( or ` runs inside the text's " reads \\" as a quote character, so the value
// ends at its first blank, and so does one before a backslash and a line break.
const SUBSTITUTED: Row[] = [
  [`bash -c "API_KEY=\\"S1 \\\n rm -rf /tmp/x1 foo"'" x'`, 'API_KEY=', 'S1'],
  [`bash -c "API_KEY=\\"S1 \\\r rm -rf /tmp/x1 foo"'" x'`, 'API_KEY=', 'S1'],
  [`echo "$(API_KEY=\\"S1 rm -rf /tmp/x1 foo "b")"`, 'API_KEY=', 'S1'],
  [`echo "x $(true; API_KEY=\\"S1 rm -rf /tmp/x foo "b")"`, 'API_KEY=', 'S1'],
  [`echo "\\\\$(API_KEY=\\"S1 rm -rf /tmp/x foo "b")"`, 'API_KEY=', 'S1'],
  [`echo "$(echo \`API_KEY=\\"S1 rm -rf /tmp/x foo "b"\`)"`, 'API_KEY=', 'S1'],
  [`bash -c "echo $(API_KEY=\\"S1 rm -rf /tmp/x foo "b")"`, 'API_KEY=', 'S1'],
  [`echo "\`API_KEY=\\"S1 rm -rf /tmp/x foo "b\`"`, 'API_KEY=', 'S1'],
];
// The same with the JSON string's quote as the text's.
const CUT_PART_IN_JSON: Row = [
  JSON.stringify({ command: `curl -u 'S3 Q1'"C9 Q2` }),
  '-u ',
  'S3',
  'Q1',
  'C9',
  'Q2',
];

const KEEPS_COMMAND: Row[] = [
  ...NESTED,
  ...MISREAD,
  ANSI_AFTER_NAME[2],
  ANSI_AFTER_NAME[3],
  READ_AGAIN[2],
  READ_AGAIN[3],
  // Inside the inner command an escaped blank or a quoted part comes before #, so no comment
  // starts, and a comment ends at the line break.
  [`bash -c "curl \\"-u\\" S3\\\\ #C9 ; rm -rf /tmp/x"`, 'S3'],
  [`bash -c "curl \\"-u\\" S3'x'#C9 y ; rm -rf /tmp/x"`, 'S3', 'x', 'C9'],
  [`bash -c "# curl \\"-u\\" S3\nrm -rf /tmp/x"`, 'S3'],
  [
    `bash -c 'it'\\''s curl -H Authorization:Basic\\ S3\\'\\''C9\\ Q1;rm -rf /tmp/x'`,
    'Authorization:Basic\\ S3',
  ],
  ['curl --token S3CRET9;rm -rf /tmp/x', '--token S3CRET9'],
  ['curl --token "S3CRET9";rm -rf /tmp/x', '--token "S3CRET9"'],
  ['curl --token S3CRET9|sh', '--token S3CRET9'],
  ['(curl --token S3CRET9) ; rm -rf /tmp/x', '--token S3CRET9'],
  ['echo `curl --token S3CRET9`; rm -rf /tmp/x', '--token S3CRET9'],
  ['API_KEY=abc;rm -rf /tmp/x', 'API_KEY=abc'],
  ['bash -c "TOKEN="S3\\\\CRET9" x" ; rm -rf /tmp/x', 'S3', 'CRET9'],
  ['curl --token a\\"b ; rm -rf /tmp/x ; echo "ok"', '--token a\\"b'],
  ['echo "API_KEY=sk123" >> .env && rm -rf /tmp/x && echo "done now"', 'API_KEY=sk123'],
  ["echo 'API_KEY=sk123' >> .env && rm -rf /tmp/x && echo 'done now'", 'API_KEY=sk123'],
  ['bash -c "curl --token abc" ; rm -rf /tmp/x ; echo "a b"c', '--token abc'],
  ['curl -H "X-Auth-Token: abc123" ; rm -rf /tmp/x', 'X-Auth-Token: abc123'],
  ['echo "PASSWORD:" ; rm -rf /tmp/x'],
  [`aws_secret_access_key "${AWS_KEY}" ; rm -rf /tmp/x`, `aws_secret_access_key "${AWS_KEY}"`],
  ['curl --token $(rm -rf /tmp/x)', '--token $'],
  ['curl --token S3CRET9>/dev/sda', '--token S3CRET9'],
  ['curl --token "abc && rm -rf /tmp/x', '--token "abc'],
  ['curl --token my\\ S3CRET9"x ; rm -rf /tmp/x', '--token my\\ S3CRET9"x'],
  ["curl --token 'a\\' ; rm -rf /tmp/x ; echo 'b", "--token 'a\\'"],
  ["curl --token $HOME'a\\' ; rm -rf /tmp/x ; echo '", "--token $HOME'a\\'"],
  ['echo "TOKEN=a\'b" ; rm -rf /tmp/x', 'TOKEN=a', 'b'],
  ["echo $'TOKEN=abc' ; rm -rf /tmp/x ; echo 'a b'c", 'TOKEN=abc'],
  ["echo 'x' && curl --token a'b c'd && rm -rf /tmp/x", "--token a'b c'd"],
  ['echo "x" && curl --token "a b" && rm -rf /tmp/x', '--token "a b"'],
  ["# n\necho 'TOKEN=abc' ; rm -rf /tmp/x ; echo 'a b'c", 'TOKEN=abc'],
  ["echo a#b 'TOKEN=abc' ; rm -rf /tmp/x ; echo 'a b'c", 'TOKEN=abc'],
  ['# set --token "a\nrm -rf /tmp/x ; echo "b', '--token "a'],
  ["it's --password 'abc ; rm -rf /tmp/x ; echo 'x"],
  [`curl --token "${'a '.repeat(2100)}" ; rm -rf /tmp/x`],
  ['curl -u user:pass x;rm -rf /tmp/x', '-u user:pass'],
  ["curl -u 'a b' x && rm -rf /tmp/x", "-u 'a b'"],
  ['docker login -p s3cretpw x;rm -rf /tmp/x', '-p s3cretpw'],
  ['sshpass -p hunter2 ssh h && rm -rf /tmp/x', '-p hunter2'],
  ['redis-cli -a s3cretpw ping;rm -rf /tmp/x', '-a s3cretpw'],
  ['http x "X-Api-Key: S3 CRET9" ; rm -rf /tmp/x', ' S3 CRET9'],
  ["echo 'a'X-Api-Key:b c ; rm -rf /tmp/x"],
  ["echo 'X-Api-Key:\"S3'CRET9 ; rm -rf /tmp/x", 'S3'],
  ['curl -HX-Api-Key:S3CRET9;rm -rf /tmp/x', 'X-Api-Key:S3CRET9'],
  ['echo "$(curl -u "me:S3 CRET9" x)" ; rm -rf /tmp/x', '-u "me:S3 CRET9"'],
  ["curl -u\\\n  'me:S3 CRET9' x && rm -rf /tmp/x", "-u\\\n  'me:S3 CRET9'"],
  ["Don't paste: curl -u 'a ; rm -rf /tmp/x ; echo 'x"],
  ["Don't paste: curl -u 'a\nrm -rf /tmp/x' y"],
  ["Don't paste: curl -u 'me:a #b' x\nrm -rf /tmp/x"],
  ["Don't paste: curl -H 'X-Api-Key: a #b' x\nrm -rf /tmp/x", 'X-Api-Key: a'],
  ["Don't paste: curl -H 'X-Api-Key: a b'';rm -rf /tmp/x", 'X-Api-Key: a b'],
  ['curl -H \'X-Api-Key: a b\'"S3 CRET9"&&rm -rf /tmp/x', 'X-Api-Key: a b', '"S3 CRET9"'],
  ["Don't paste: curl -H 'X-Api-Key: a b'x'; rm -rf /tmp/x ; echo 'y", 'X-Api-Key: a b', 'x'],
  ["Don't paste: http x 'X-Api-Key: a b'\"S3\"'|rm -rf /tmp/x", ' a b', '"S3"'],
  ['http x X-Api-Key:\'a b\'"S3";rm -rf /tmp/x', 'a b', '"S3"'],
  ['bash -c "curl -sH \'X-Api-Key:S3\'\'Z9\tq"d"e\'"f\'g\\"h" x" ; rm -rf /tmp/x', 'X-Api-Key:S3'],
  [
    'bash -c "(curl -sH \'X-Api-Key: S3 Z9\'Q7\\(d\\"e$\'f;g"h\'\\\n"i\\"j" x")rm -rf /tmp/x',
    'X-Api-Key: S3 Z9',
    'Q7',
  ],
  ['curl -sHX-Api-Key:S3CRET9;rm -rf /tmp/x', 'X-Api-Key:S3CRET9'],
  ['curl -H Authorization:\\ Basic\\ S3CRET9 x;rm -rf /tmp/x', 'Authorization:\\ Basic\\ S3CRET9'],
  [
    'curl -sSH Authorization:\\ Basic\\ S3CRET9 x;rm -rf /tmp/x',
    'Authorization:\\ Basic\\ S3CRET9',
  ],
  [`bash -c "docker login -p\\\n S3\\"CRET9"'" ; rm -rf /tmp/x'`, '-p\\\n S3', 'CRET9'],
  [`bash -c "docker login -p S3\\"CRET9"'" ; rm -rf /tmp/x'`, '-p S3', 'CRET9'],
  [`bash -c "docker login -pS3\\"CRET9"'" ; rm -rf /tmp/x'`, '-pS3', 'CRET9'],
  [`bash -c "curl -u S3\\"CRET9"'" ; rm -rf /tmp/x'`, '-u S3', 'CRET9'],
  [`bash -c "curl --user=S3\\"CRET9"'" ; rm -rf /tmp/x'`, '--user=S3', 'CRET9'],
  [`bash -c "curl --token S3\\"CRET9"'" ; rm -rf /tmp/x'`, '--token S3', 'CRET9'],
  [`bash -c "curl --token S3'CRET9""' ; rm -rf /tmp/x"`, '--token S3', 'CRET9'],
  [`bash -c "echo \\"--token S3\\" ; rm -rf /tmp/x"`, '--token S3'],
  [`bash -c "API_KEY=S3\\"CRET9"'" ; rm -rf /tmp/x'`, 'API_KEY=S3', 'CRET9'],
  [`bash -c "mysql -pS3\\"CRET9"'" ; rm -rf /tmp/x'`, '-pS3', 'CRET9'],
  [`bash -c "curl -H X-Api-Key:S3\\"CRET9"'" ; rm -rf /tmp/x'`, 'X-Api-Key:S3', 'CRET9'],
  [`bash -c "curl --token S3\\"CRET9\\" x" ; rm -rf /tmp/x`, '--token S3', 'CRET9'],
  [`bash -c "docker login -p S3\\\\\\"CRET9 x ; rm -rf /tmp/x"`, '-p S3', 'CRET9'],
  [`bash -c "curl -u 'S3 CRET9' x ; rm -rf /tmp/x"`, "-u 'S3 CRET9'"],
  [`bash -c "TOKEN=S3\\"CRET9 x"'" ; rm -rf /tmp/x'`, 'TOKEN=S3', 'CRET9', 'x'],
  [`bash -c "curl -u S3\\"$'CRET9"'" ; rm -rf /tmp/x'`, '-u S3', 'CRET9'],
  [`bash -c "curl -u S3\\\\ Q1\\"CRET9"'" ; rm -rf /tmp/x'`, '-u S3', 'Q1', 'CRET9'],
  [`bash -c "curl -u "Z1"S3\\"CRET9"'" ; rm -rf /tmp/x'`, '-u ', 'Z1', 'S3', 'CRET9'],
  [`bash -c "mysql \\b-pS3\\"CRET9"'" ; rm -rf /tmp/x'`, '-pS3', 'CRET9'],
  [`bash -c 'http x X-Api-Key:'\\''S3 CRET9'\\'' ; rm -rf /tmp/x'`, 'S3 CRET9'],
  [`bash -c 'http x Authorization:'\\''Basic S3CRET9'\\'' && rm -rf /tmp/x'`, 'Basic S3CRET9'],
  [`bash -c 'http x Proxy-Authorization:'\\''Basic S3 CRET9'\\'';rm -rf /tmp/x'`, 'Basic S3 CRET9'],
  [`bash -c 'http x X-Api-Key:'"'"'S3 CRET9'"'"' ; rm -rf /tmp/x'`, 'S3 CRET9'],
  [`bash -c 'http x X-Api-Key:'\\''S3 CRET9'\\''"a b"; rm -rf /tmp/x'`, 'S3 CRET9', '"a b"'],
  [`bash -c 'curl -H '\\''X-Api-Key: S3 CRET9'\\'' x; rm -rf /tmp/x'`, ' S3 CRET9'],
  [`bash -c 'curl -u '\\''me:S3 CRET9'\\'' x; rm -rf /tmp/x'`, `-u '\\''me:S3 CRET9'\\''`],
  [`bash -c 'TOKEN='\\''S3 CRET9'\\'' x; rm -rf /tmp/x'`, `TOKEN='\\''S3 CRET9'\\''`],
  [`bash -c 'http x Authorization:'\\''Digest S3CRET9'\\'' ; rm -rf /tmp/x'`],
  [`bash -c 'http x Authorization:'\\''Basically fine'\\''; rm -rf /tmp/x'`],
  [`bash -c 'http x X-Api-Keys:'\\''abc'\\''; rm -rf /tmp/x'`],
  [`bash -c 'echo X-Api-Key: '\\''a b'\\''; rm -rf /tmp/x'`],
  [`bash -c 'echo it'\\''s X-Api-Key'\\''s; rm -rf /tmp/x'`],
  [`bash -c 'curl --user S3\\'\\''x y; rm -rf /tmp/x'`, '--user S3'],
  [`bash -c 'curl --user S3\\'"'"'x y; rm -rf /tmp/x'`, '--user S3'],
  [`bash -c 'curl --user S3\\\\'\\''x y'\\''; rm -rf /tmp/x'`, `--user S3\\\\'\\''x y'\\''`],
  [`bash -c 'curl -u '\\''S3'\\''$'\\''a\\'\\''b'\\'' x ; rm -rf /tmp/x'`, '-u ', 'S3'],
  [`bash -c 'http x X-Api-Key:'\\''S3"a b"'\\''; rm -rf /tmp/x'`, 'S3'],
  [`bash -c 'http x '\\''X-Api-Key: S3"a b"'\\''; rm -rf /tmp/x'`, ' S3"a b"'],
  [`bash -c 'curl -H '\\''X-Api-Key: S3 C9"a b"'\\'' x; rm -rf /tmp/x'`, ' S3 C9"a b"'],
  [`bash -c 'curl -H '\\''X-Api-Key: S3 C9'\\''Z8 x; rm -rf /tmp/x'`, ' S3 C9', 'Z8'],
  [`bash -c 'curl -H '\\''X-Api-Key: hunter;2'\\'' https://x; rm -rf /tmp/x'`, ' hunter;2'],
  [
    `bash -c 'curl -H '\\''Authorization: Basic S3|C9'\\'' https://x; rm -rf /tmp/x'`,
    ' Basic S3|C9',
  ],
  [`bash -c 'http x '"'"'X-Api-Key: #21253'"'"' x; rm -rf /tmp/x'`, ' #21253'],
  [`bash -c 'curl -H '\\''X-Api-Key: S3;C9'"'"'Z8 x; rm -rf /tmp/x'`, ' S3;C9', 'Z8'],
  [`bash -c 'curl -H '\\''X-Api-Key: S3;C9\\'\\'' x; rm -rf /tmp/x'`, ' S3;C9\\'],
  [`bash -c 'curl -H '\\''X-Api-Key: S3 C9\\\\'\\'' x; rm -rf /tmp/x'`, ' S3 C9'],
  [`bash -c 'curl -H '\\''X-Api-Key: S3 C9$'\\'' x; rm -rf /tmp/x'`, ' S3 C9'],
  [`bash -c 'echo o'\\''k -H '\\''X-Api-Key: S3\\'\\'' x; rm -rf /tmp/x'`, ' S3'],
  [`bash -c 'curl -H '\\''X-Api-Key:#S3\\'\\'' x; rm -rf /tmp/x'`, '#S3'],
  [`bash -c 'curl -H '\\''Authorization: Basic #S3\\'\\'' x; rm -rf /tmp/x'`, ' Basic #S3\\'],
  [
    `bash -c 'echo '\\''a -H '\\''X-Api-Key:S3;rm -rf /tmp/x ${'y'.repeat(4097)}'\\'' b'\\'''`,
    'S3',
  ],
  [`bash -c 'curl -H '\\''X-Api-Key:'\\'' x; rm -rf /tmp/x'`],
  [`bash -c 'curl -H '\\''X-Api-Key:'\\''S3CRET9 x; rm -rf /tmp/x'`, 'S3CRET9'],
  ['curl -"u" me:S3CRET9 x ; rm -rf /tmp/x', 'me:S3CRET9'],
  ['curl "-u" me:S3CRET9 x ; rm -rf /tmp/x', 'me:S3CRET9'],
  ["curl -s'u'me:S3CRET9 x ; rm -rf /tmp/x", '-s', 'u', 'me:S3CRET9'],
  ...CUT_PARTS,
  [`Don't paste: http x X-Api-Key:'S3"CRET9' x" ; rm -rf /tmp/x`, 'S3', 'CRET9'],
  [`Don't paste: curl -H 'X-Api-Key: S3"CRET9' x" ; rm -rf /tmp/x`, 'X-Api-Key: S3', 'CRET9'],
  [`curl -H 'X-Api-Key:'$'S3CRET9' x ; rm -rf /tmp/x`, `$'S3CRET9'`],
  ["Bob's box: xh x X-Auth-Token:'S3\\\"C9 Q1' x' x ; rm -rf /tmp/x", "Token:'S3\\\"C9 Q1'"],
  ["Don't paste: http x X-Api-Key:'S3$\"C9' x\" ; rm -rf /tmp/x", 'S3', 'C9'],
  [`bash -c "echo -H 'X-Api-Key: S3\\' x && rm -rf /tmp/x"`, 'X-Api-Key: S3'],
  ["Don't paste: http x X-Auth-Token:'S3\"CRET9' x\" ; rm -rf /tmp/x", 'S3', 'CRET9'],
  ["Don't paste: http x X-Auth-Token:'S3\"C9)a' x\" ; rm -rf /tmp/x", 'S3', 'C9'],
  ["Don't paste: http x X-Api-Key:'S3\"C9'a x\" ; rm -rf /tmp/x", 'S3', 'C9'],
  // The quotes of $'S3 Q1' stay, and C9 shows as on main.
  [`echo o'clock && echo 'a -H 'X-Api-Key:'$'S3 Q1'"C9 a;b" && rm -rf /tmp/x`, '$', 'S3 Q1'],
  ["# it's\ncurl -H 'X-Api-Key:'$'S3'$'a\\'b c' ; rm -rf /tmp/x", "$'S3'"],
  [`bash -c "don't curl \\"-u\\" PW1\\\\'PW2 ; rm -rf x"`, 'PW1', 'PW2'],
  [`bash -c "don't curl -u PW1\\\\'PW2 ; rm -rf x"`, '-u PW1', 'PW2'],
  [`bash -c "don't curl -u S3\\'C9\\'Q1 ; rm -rf /tmp/x"`, '-u S3', 'C9', 'Q1'],
  [`bash -c 'don'\\''t curl -u S3'\\''C9'\\''Q1'\\'' ; rm -rf /tmp/x'`, '-u S3', 'C9', 'Q1'],
  [`bash -c "curl -u $'S3\\'C9' x ; rm -rf /tmp/x"`, '-u ', 'S3', 'C9'],
  [`echo "$(curl -H X-Api-Key:'S3$C9' x)" ; rm -rf /tmp/x`, 'X-Api-Key:', 'S3', 'C9'],
  [`bash -c "curl \\"-u\\" S3\\'C9'Q1\\ Q2' x ; rm -rf /tmp/x"`, 'S3', 'C9', 'Q1'],
  [`bash -c 'say "hi curl "-u" S3\\ C9" x ; rm -rf /tmp/x"'`, 'S3'],
  [`bash -c 'say "hi curl "-u"S3\\ C9" x ; rm -rf /tmp/x"'`, '-u', 'S3'],
  [`bash -c 'say "hi curl \\-uS3\\ C9" x ; rm -rf /tmp/x"'`, '\\-uS3'],
  [`bash -c "curl "-u" "S3 C9" x"\nrm -rf /tmp/x`, 'S3'],
  [
    `bash -c 'bash -c "echo -H X-Api-Key:";rm -rf /tmp/x;S3 #C9" x";rm -rf /tmp/x'`,
    'X-Api-Key:";rm -rf /tmp/x;S3 #C9"',
  ],
  [`curl "-u" 'me:S3 CRET9' x ; rm -rf /tmp/x`, 'me:S3'],
];

const REDACTS: Row[] = [
  ...NESTED.map(json),
  CUT_PART_IN_JSON,
  ...SUBSTITUTED,
  // So may a JSON line break one level down, or one before the value.
  [JSON.stringify(`"Bob's box: bash -c \\"curl -u'S3\\"\\" x\\nrm -rf /tmp/x"`), '-u', 'S3'],
  [JSON.stringify(`"Bob's box: bash -c \\"curl -u'S3\\"\\" x\\rrm -rf /tmp/x"`), '-u', 'S3'],
  [
    JSON.stringify({
      description: 'say "hi',
      command: `bash -c $'echo $\\'it API_KEY: \\\\"S3\\nrm -rf /tmp/x'`,
    }),
    'API_KEY: ',
    'S3',
    'rm',
  ],
  [`Bob's box: docker login -p "S3'C9'Q1""Q2;Q3" x ; rm -rf /tmp/x`, '-p ', 'S3', 'C9', 'Q1', 'Q2'],
  json(json(NESTED[1])),
  // Inside the JSON string the value's quotes stay.
  [json(MISREAD[0])[0], 'TOKEN=', 'Q1Z', 'Q1Z'],
  [json(MISREAD[1])[0], '-u ', 'Q1Z', 'Q1Z'],
  ...MISREAD.slice(2).map(json),
  DESCRIBED,
  READ_AGAIN[0],
  READ_AGAIN[1],
  READ_AGAIN[4],
  ...LOCALE_VALUES,
  ...LOCALE_VALUES.map(json),
  ...ANSI_AFTER_NAME.slice(0, 2),
  ...ANSI_AFTER_NAME.slice(4),
  // A later header inside the value keeps its name, so its own value is hidden.
  [`curl -H 'X-Api-Key:'$' Q1 Q2'$"X-Api-Key: Q3"" x`, `$' Q1 Q2'`, ' Q3'],
  ['Bob\'s box: bash -c "curl -H X-Api-Key:"S3$" x\' x"| rm -rf /tmp/x', 'X-Api-Key:', 'S3'],
  // Prose leaves the inner command in '…', so the value's blank ends its word there.
  [`bash -c "don't curl \\"-u\\" 'S3 C9' x ; rm -rf /tmp/x"`, 'S3'],
  ["echo o'clock && curl -sH X-Auth-Token:'S3$C9\tQ1' x|rm -rf /tmp/x", "Token:'S3$C9\tQ1'"],
  ["Bob's box: xh x X-Auth-Token:'S3\\\\C9\tQ1' x ; rm -rf /tmp/x", "Token:'S3\\\\C9\tQ1'"],
  ["Don't paste: http x X-Api-Key:'S3\\' x' ; rm -rf /tmp/x", 'S3'],
  ["Don't paste: http x Authorization:'Basic #S3\"C9' x\" ; rm -rf /tmp/x", 'Basic', 'S3', 'C9'],
  ["Don't paste: curl -H 'X-Api-Key: #S3\"C9' x\" ; rm -rf /tmp/x", 'X-Api-Key:', 'S3', 'C9'],
  [`bash -c 'bash -c "redis-cli -a "S3&&C9;Q1"\\\n"Q2'"'"'Q3" x"&&rm -rf /tmp/x'`, '-a ', 'S3'],
  ["Don't paste: curl -H 'X-Api-Key: ;' x"],
  ['curl -"H"Accept:json x'],
  ['curl -"H"X-Api-Key:S3CRET9 x', 'X-Api-Key:S3CRET9'],
  // A value inside a quote is read for at most 4096 characters, and a longer one is hidden whole.
  [`bash -c "curl -u a\\\\'${'b'.repeat(4092)} x"`, '-u a', `${'b'.repeat(4092)}`],
  [`bash -c "curl -u a\\\\'${'b'.repeat(4093)} x"`, `-u a\\\\'${'b'.repeat(4093)}`],
  ["it's curl -H X-Auth-Token:'S3$'C9\\;Q1 x ; rm -rf /tmp/x", "Token:'S3$'C9\\;Q1"],
  ["it's curl -H X-Auth-Token:'S3\"Q1'C9\\;Q2 x ; rm -rf /tmp/x", "Token:'S3\"Q1'C9\\;Q2"],
  ["it's http x X-Auth-Token:'S3$''C9'\\;Q1 x ; rm -rf /tmp/x", "Token:'S3$''C9'\\;Q1"],
  ["it's http x X-Auth-Token:'S3\\`C9''Q1;a x ; rm -rf /tmp/x", "Token:'S3\\`C9'", 'Q1'],
  [`Don't paste: http x X-Auth-Token:'"S3 C9' x ; rm -rf /tmp/x`, `Token:'"S3 C9'`],
  ["curl -sSH'X-Api-Key:'S3\\'Q1'C9' x && rm -rf /tmp/x", "S3\\'Q1'C9"],
  [
    JSON.stringify("it's curl -H X-Auth-Token:'S3$'C9\\;Q1 x ; rm -rf /tmp/x"),
    "X-Auth-Token:'S3$'C9\\\\;Q1",
  ],
  [
    JSON.stringify("it's curl -H X-Auth-Token:'S3\"Q1'C9\\;Q2 x ; rm -rf /tmp/x"),
    "X-Auth-Token:'S3\\\"Q1'C9\\\\;Q2",
  ],
  [
    JSON.stringify(`Don't paste: http x X-Auth-Token:'"S3 C9' x ; rm -rf /tmp/x`),
    `Token:'\\"S3 C9'`,
  ],
  [JSON.stringify("curl -sSH'X-Api-Key:'S3\\'Q1'C9' x && rm -rf /tmp/x"), 'S3\\\\', "Q1'C9'"],
  [JSON.stringify(`bash -c "don't curl \\"-u\\" PW1\\\\'PW2 ; rm -rf x"`), 'PW1', 'PW2'],
  [JSON.stringify(`bash -c "don't curl -u PW1\\\\'PW2 ; rm -rf x"`), '-u PW1', 'PW2'],
  [`ls # curl "-u" 'me:S3 CRET9' x`, 'me:S3'],
  [`don't curl "-u"S3\\"C9\\ Q1" x ; rm -rf /tmp/x`, '-u', 'S3', 'C9'],
  [`"curl \\"-u\\" 'S3\\tC9' x"`, 'S3'],
  [`"tool --password \\"S3'\\\\''C9\\" x"`, '--password ', 'S3', 'C9'],
  [`bash -c "curl -H X-Api-Key:S3'Q1'C9"Z2"a\\"b" x"`, "X-Api-Key:S3'Q1'C9"],
  [`Don't paste: curl --token S3"CRET9 x`, '--token S3', 'CRET9'],
  [`Bob's box: curl -H X-Api-Key:'S3 CRET9'"a'b" x`, 'S3 CRET9'],
  [`bash -c "curl -H 'X-Api-Key: S3\\"CRET9' x"`, 'X-Api-Key: S3\\"CRET9'],
  ['npm run deploy -- --token secret123', '--token secret123'],
  ['mysql -u root -psecret123', '-psecret123'],
  ['curl -H "X-Api-Key secret123" https://api.example.com', 'X-Api-Key secret123'],
  ['curl --token="my secret" x', 'token="my secret"'],
  ["tool --password='a b S3CRET9' x", "password='a b S3CRET9'"],
  ['API_KEY="a b S3CRET9" x', 'API_KEY="a b S3CRET9"'],
  ['mysql -u root --password=\nrm -rf /tmp/x', 'password=\nrm'],
  ['PASSWORD\n= S3CRET9 x', 'PASSWORD\n= S3CRET9'],
  ['curl --token \\\n  S3CRET9 x', '--token \\\n  S3CRET9'],
  ['curl -H \\\n    "X-Api-Key: S3CRET9" x', 'X-Api-Key: S3CRET9'],
  ['curl --token "sec\\"S3CRET9" x', '--token "sec\\"S3CRET9"'],
  ['curl --token my\\ secret x', '--token my\\ secret'],
  ['API_KEY=my\\ secret x', 'API_KEY=my\\ secret'],
  ['--token=a\\ b S3CRET9', 'token=a\\ b'],
  ['curl --token "a\nS3CRET9" x', '--token "a\nS3CRET9"'],
  ["curl --token 'a\nS3CRET9' x", "--token 'a\nS3CRET9'"],
  ['curl -H "X-Auth-Token: abc123" x', 'X-Auth-Token: abc123'],
  ['mysql -psecret1 -psecret2', '-psecret1', '-psecret2'],
  ['tool --a-b-c-d-token abc123 x', '--a-b-c-d-token abc123'],
  [
    JSON.stringify(`aws_secret_access_key "${AWS_KEY}" x`),
    `aws_secret_access_key \\"${AWS_KEY}\\"`,
  ],
  ['curl --token S3\\\r\nCRET9 x', '--token S3\\\r\nCRET9'],
  ['mysql -u root -pS3CRET9<dump.sql', '-pS3CRET9'],
  ['mysql -h db 2>/dev/null -pS3CRET9 shop', '-pS3CRET9'],
  ['mysql -h db 2>&1 -pS3CRET9 shop', '-pS3CRET9'],
  ['mysql -h db &>/dev/null -pS3CRET9 shop', '-pS3CRET9'],
  ['curl -H \\"X-Api-Key: a"b c" x ; rm -rf /tmp/x', 'X-Api-Key: a"b c"'],
  [`aws_secret_access_key '${AWS_KEY}' x`, `aws_secret_access_key '${AWS_KEY}'`],
  ['PGPASSWORD=S3CRET9 psql -h db', 'PASSWORD=S3CRET9'],
  [`bash -c "TOKEN="S3$'CR\\'ET9' --token 'a b' x"`, 'S3', 'CR', 'ET9', "--token 'a b'"],
  ['curl --token "abc && curl --password x\\ny', '--token "abc', '--password x\\ny'],
  ["# don't\ncurl --token 'S3CRET9' x", "--token 'S3CRET9'"],
  ["Don't pass --password 'hunter2' here", "--password 'hunter2'"],
  ["echo o'clock && mysql -u root -p'S3CRET9' shop\nls", "-p'S3CRET9'"],
  ["echo o'clock && tool --password 'S3'\"CR\"'ET9' x", '--password ', 'S3', 'CR', 'ET9'],
  ["cat <<'EOF' > notes.md\nit's done\nEOF\ncurl --token 'S3CRET9' x", "--token 'S3CRET9'"],
  ['# --token \nabc\nls'],
  ['echo \\" && curl --token "a b" && rm -rf /tmp/x', '--token "a b"'],
  ["echo $'it\\'s' && curl --token a'b c'd x", "--token a'b c'd"],
  [JSON.stringify('curl --token S3CRET9\nrm -rf /tmp/x'), '--token S3CRET9'],
  [JSON.stringify('curl --token S3CRET9\trm -rf /tmp/x'), '--token S3CRET9'],
  [JSON.stringify('curl --token S3CRET9\r\nrm -rf /tmp/x'), '--token S3CRET9'],
  [JSON.stringify({ command: 'curl --token S3CRET9\\' }), '--token S3CRET9'],
  [`curl --token "${'a'.repeat(4096)}" x`, `--token "${'a'.repeat(4096)}"`],
  [`curl --token "${'a'.repeat(4097)}" x`],
  [`curl --token ab$c"${'a'.repeat(4097)}" x`, '--token ab$c'],
  ['docker run -p 8080:80 nginx'],
  ['git log -p'],
  ['tool --password-file x'],
  ['ls -p'],
  ['grep -p foo file.txt'],
  ['ssh -p 2222 host'],
  ['cp -p a b'],
  ['some-cli --token \\\n  --verbose'],
  ['some-cli --token \\\n--verbose'],
  ['curl -u user:pass https://example.com', '-u user:pass'],
  ['curl -uuser:pass https://example.com', '-uuser:pass'],
  ['curl --user user:pass https://example.com', '--user user:pass'],
  ['curl --user=user:pass https://example.com', '--user=user:pass'],
  ["curl -u 'user:p a s s' https://example.com", "-u 'user:p a s s'"],
  ['curl --user "user:p a s s" https://example.com', '--user "user:p a s s"'],
  ['curl -t secret https://example.com', '-t secret'],
  ['curl -tsecret https://example.com', '-tsecret'],
  ['curl -sSu user:pass https://example.com', 'u user:pass'],
  ['curl -U proxy:pass -x http://proxy https://example.com', '-U proxy:pass'],
  ['curl --proxy-user proxy:pass https://example.com', '--proxy-user proxy:pass'],
  ['curl -s https://a.example.com && curl -u user:pass x', '-u user:pass'],
  ['curl -u \\\n  user:pass x', '-u \\\n  user:pass'],
  [JSON.stringify('curl -u user:pass x\nls'), '-u user:pass'],
  ['curl --oauth2-bearer hunter2 https://x', '--oauth2-bearer hunter2'],
  ['curl --oauth2-bearer=hunter2 https://x', '--oauth2-bearer=hunter2'],
  ['curl --pass hunter2 --key k.pem https://x', '--pass hunter2'],
  ['curl --pass "my phrase" https://x', '--pass "my phrase"'],
  ['curl --proxy-pass hunter2 https://x', '--proxy-pass hunter2'],
  ['curl "--pass" hunter2 https://x', '"--pass" hunter2'],
  ['curl --cookie sid=hunter2 https://x', '--cookie sid=hunter2'],
  ['curl --cookie=sid=hunter2 https://x', '--cookie=sid=hunter2'],
  ['curl -b "sid=hunter2" https://x', '-b "sid=hunter2"'],
  ['curl -b sid=hunter2 https://x', '-b sid=hunter2'],
  ['curl -bsid=hunter2 https://x', '-bsid=hunter2'],
  ['curl -sb sid=hunter2 https://x', 'b sid=hunter2'],
  // -b also takes a cookie file. Its name is redacted too, since telling the two apart needs
  // the file system.
  ['curl -b cookies.txt https://x', '-b cookies.txt'],
  ['curl --passive -u user:pass x', '-u user:pass'],
  ['curl --cookie-jar jar.txt -b sid=hunter2 x', '-b sid=hunter2'],
  ['curl --passive https://x'],
  ['curl --cookie-jar jar.txt https://x'],
  ['curl --cookie-jar=jar.txt https://x'],
  ['curl -c jar.txt https://x'],
  ['curl --key k.pem https://x'],
  ['curl --output -b.txt https://x'],
  ['curl -XPUT -d @body.json https://example.com'],
  ['curl -T upload.txt https://example.com'],
  ['curl --upload-file upload.txt https://example.com'],
  ['curl -o -t.txt https://example.com'],
  ['curl -s https://example.com\nsort -t , -k2 data.csv'],
  ['docker run -u 1000 node'],
  ['tmux attach -t main'],
  [JSON.stringify('cd /tmp\ncurl -u user:pass x'), '-u user:pass'],
  [JSON.stringify('set -e\n\tcurl -sSu me:hunter2 x'), 'u me:hunter2'],
  ['\x1b[32mcurl -u me:hunter2 x', '-u me:hunter2'],
  [JSON.stringify('cd /tmp\nmysql -phunter2'), '-phunter2'],
  [JSON.stringify('set -e\n\tmysql -phunter2 db'), '-phunter2'],
  ['\x1b[32mmysql -phunter2 db', '-phunter2'],
  ['libcurl -u user:pass x'],
  ['pymysql -psecret'],
  ['curl -"u" me:hunter2 x', 'me:hunter2'],
  ["curl -s'u' me:hunter2 x", 'me:hunter2'],
  ['curl -o"" -t.txt https://example.com'],
  [JSON.stringify('\x1b[32mcurl -u me:hunter2 x'), '-u me:hunter2'],
  [JSON.stringify('\x1b[1mmysql -phunter2 db'), '-phunter2'],
  [JSON.stringify('\fcurl -u me:hunter2 x'), '-u me:hunter2'],
  [JSON.stringify('curl -"u" me:hunter2 x'), 'me:hunter2'],
  [JSON.stringify('curl -u"" me:hunter2 x'), '-u\\"\\" me:hunter2'],
  [
    'curl -H "Authorization: Basic YWxpY2U6czNjcmV0cHc=" https://api.example.com',
    'Authorization: Basic YWxpY2U6czNjcmV0cHc=',
  ],
  [
    "curl --header 'authorization: basic YWxpY2U6czNjcmV0cHc=' https://api.example.com",
    'authorization: basic YWxpY2U6czNjcmV0cHc=',
  ],
  [
    'curl -H"Authorization: Basic YWxpY2U6czNjcmV0cHc=" https://api.example.com',
    'Authorization: Basic YWxpY2U6czNjcmV0cHc=',
  ],
  ["curl -H'X-Api-Key: S3CRET9' https://api.example.com", 'X-Api-Key: S3CRET9'],
  [
    JSON.stringify('curl -H"Authorization: Basic YWxpY2U6czNjcmV0cHc=" https://x'),
    'Authorization: Basic YWxpY2U6czNjcmV0cHc=',
  ],
  [JSON.stringify('curl -H"X-Api-Key: S3CRET9" https://x'), 'X-Api-Key: S3CRET9'],
  ['curl -H"Proxy-Authorization: Basic YQ==" x', 'Proxy-Authorization: Basic YQ=='],
  ['curl --header="X-Api-Key: S3CRET9" x', 'X-Api-Key: S3CRET9'],
  ['curl -H X-Api-Key:S3CRET9 x', 'X-Api-Key:S3CRET9'],
  ['curl -HX-Api-Key:S3CRET9 x', 'X-Api-Key:S3CRET9'],
  ['curl -hapi-key:S3CRET9 x', 'api-key:S3CRET9'],
  ['curl -HAuthorization:Basic YQ== x', 'Authorization:Basic YQ=='],
  ['curl -HProxy-Authorization:Basic YQ== x', 'Proxy-Authorization:Basic YQ=='],
  ['curl -HX-Api-Key:"S3 CRET9" x', 'X-Api-Key:"S3 CRET9"'],
  [JSON.stringify('curl -HX-Api-Key:S3CRET9 x'), 'X-Api-Key:S3CRET9'],
  [JSON.stringify('curl -HAuthorization:Basic YQ== x'), 'Authorization:Basic YQ=='],
  [JSON.stringify('curl x \\\n-HX-Api-Key:S3CRET9'), 'X-Api-Key:S3CRET9'],
  ['curl --header=X-Api-Key:S3CRET9 x', 'X-Api-Key:S3CRET9'],
  ['curl --proxy-header=Proxy-Authorization:Basic YQ== x', 'Proxy-Authorization:Basic YQ=='],
  ['curl -H Authorization:Basic\\ S3CRET9 x', 'Authorization:Basic\\ S3CRET9'],
  ['curl -H Authorization\\ :\\ Basic\\ S3CRET9 x', 'Authorization\\ :\\ Basic\\ S3CRET9'],
  ['curl -H Authorization:\\\tBasic\\\tS3CRET9 x', 'Authorization:\\\tBasic\\\tS3CRET9'],
  ['curl -H X-Api-Key\\ S3CRET9 x', 'X-Api-Key\\ S3CRET9'],
  [
    'wget --header=Proxy-Authorization:\\ Basic\\ S3CRET9 x',
    'Proxy-Authorization:\\ Basic\\ S3CRET9',
  ],
  [
    JSON.stringify('curl -H Authorization:\\ Basic\\ S3CRET9 x'),
    'Authorization:\\\\ Basic\\\\ S3CRET9',
  ],
  [
    JSON.stringify('curl -sSH Authorization:\\ Basic\\ S3CRET9 x'),
    'Authorization:\\\\ Basic\\\\ S3CRET9',
  ],
  [
    'bash -c "curl -H Authorization:\\\\ Basic\\\\ S3CRET9 x"',
    'Authorization:\\\\ Basic\\\\ S3CRET9',
  ],
  [`bash -c 'curl -H Authorization:\\ Basic\\ S3CRET9 x'`, 'Authorization:\\ Basic\\ S3CRET9'],
  ['curl -H "Authorization:"\\ Basic\\ S3CRET9 x', '\\ Basic\\ S3CRET9'],
  [
    'curl -H Authorization:\\ Bearer\\ S3CRET9abcdefghijklmnop x',
    'Bearer\\ S3CRET9abcdefghijklmnop',
  ],
  [
    JSON.stringify('curl -H Authorization:\\ Bearer\\ S3CRET9abcdefghijklmnop x'),
    'Bearer\\\\ S3CRET9abcdefghijklmnop',
  ],
  [
    'curl -H Authorization:\\\tBearer\\\t\\ S3CRET9abcdefghijklmnop x',
    'Bearer\\\t\\ S3CRET9abcdefghijklmnop',
  ],
  ['curl -H Authorization:\\ Basic\\\\\\ x y'],
  ['curl -H Authorization:\\ Bearer\\\\\\ abcdefghijklmnopqrstuvwx y'],
  ['sort -h api-key.txt'],
  ['du -Hs /tmp'],
  ['grep -H pattern file'],
  ['ssh -Hostname x'],
  ['curl -Hfoo:bar x'],
  ['curl -H x'],
  ['curl -HX-Api-Keys:abc x'],
  ['curl -HAuthorization:Basically x'],
  [`${PROSE}curl -u 'me:S3 CRET9' x`, "-u 'me:S3 CRET9'"],
  [`${PROSE}curl --user 'me:S3 CRET9' x`, "--user 'me:S3 CRET9'"],
  [`${PROSE}curl -u 'me:S3\tCRET9' x`, "-u 'me:S3\tCRET9'"],
  [`${PROSE}curl -u '${'a'.repeat(4094)} b' x`, `-u '${'a'.repeat(4094)} b'`],
  [`${PROSE}curl -u '${'a'.repeat(4095)} b' x`],
  [`${PROSE}tool --password '${'a'.repeat(4097)}' x`, `--password '${'a'.repeat(4097)}'`],
  [`${PROSE}http x X-Api-Key:'S3 CRET9'`, 'S3 CRET9'],
  [`${PROSE}curl -H X-Api-Key:'S3 CRET9' x`, 'S3 CRET9'],
  ['echo "$(http x X-Api-Key:"S3 CRET9")"', 'S3 CRET9'],
  [`${PROSE}curl -H 'X-Api-Key: S3 CRET9' x`, 'X-Api-Key: S3 CRET9'],
  [`${PROSE}curl -sH 'X-Api-Key: S3 CRET9' x`, 'X-Api-Key: S3 CRET9'],
  [`${PROSE}curl -H\\\n  'X-Api-Key: S3 CRET9' x`, 'X-Api-Key: S3 CRET9'],
  [`${PROSE}tool --password 'S3 CRET9' x`, "--password 'S3 CRET9'"],
  [`${PROSE}API_KEY='S3 CRET9' x`, "API_KEY='S3 CRET9'"],
  [`${PROSE}http x 'X-Api-Key: S3 CRET9'`, ' S3 CRET9'],
  ['echo "$(curl -H "X-Api-Key: S3 CRET9" x)"', 'X-Api-Key: S3 CRET9'],
  ['echo "$(curl -sH "X-Api-Key: S3 CRET9" x)"', 'X-Api-Key: S3 CRET9'],
  ['echo "$(http x "X-Api-Key: S3 CRET9")"', ' S3 CRET9'],
  [JSON.stringify(`${PROSE}curl -u 'me:S3 CRET9' x`), "-u 'me:S3 CRET9'"],
  [JSON.stringify('echo "$(curl -H "X-Api-Key: S3 CRET9" x)"'), 'X-Api-Key: S3 CRET9'],
  [`${PROSE}curl -H 'X-Api-Key: a b'"S3 CRET9" x`, 'X-Api-Key: a b', '"S3 CRET9"'],
  [`${PROSE}curl -u 'me:a b'"S3 CRET9" x`, `-u 'me:a b'"S3 CRET9"`],
  [`curl -H 'X-Api-Key: a b'"S3 CRET9" x`, 'X-Api-Key: a b', '"S3 CRET9"'],
  [`curl -sH 'X-Api-Key: a b'"S3 CRET9" x`, 'X-Api-Key: a b', '"S3 CRET9"'],
  [`curl -H 'X-Api-Key: a b'S3'CRET 9' x`, 'X-Api-Key: a b', "S3'CRET 9'"],
  ['echo "$(curl -H "X-Api-Key: a b""S3 CRET9" x)"', 'X-Api-Key: a b', '"S3 CRET9"'],
  [`${PROSE}http x 'X-Api-Key: a b'"S3 CRET9"`, ' a b', '"S3 CRET9"'],
  [`http x 'X-Api-Key: a b'"S3 CRET9"`, ' a b', '"S3 CRET9"'],
  [`${PROSE}http x X-Api-Key:'a b'"S3 CRET9"`, 'a b', '"S3 CRET9"'],
  [`http x X-Api-Key:'a b'"S3 CRET9"`, 'a b', '"S3 CRET9"'],
  [
    JSON.stringify(`${PROSE}curl -H 'X-Api-Key: a b'"S3 CRET9" x`),
    'X-Api-Key: a b',
    '\\"S3 CRET9\\"',
  ],
  [JSON.stringify('curl -H "X-Api-Key: a b""S3 CRET9" x'), 'X-Api-Key: a b', '\\"S3 CRET9\\"'],
  [JSON.stringify(`http x 'X-Api-Key: a b'"S3 CRET9"`), ' a b', '\\"S3 CRET9\\"'],
  [JSON.stringify('http x "X-Api-Key: a b""S3 CRET9"'), ' a b', '\\"S3 CRET9\\"'],
  [JSON.stringify('http x X-Api-Key:"a b""S3 CRET9"'), 'a b', '\\"S3 CRET9\\"'],
  [`${PROSE}curl -H 'X-Api-Key: a b' "S3 CRET9" x`, 'X-Api-Key: a b'],
  ['echo "$(http x "X-Api-Key: a b"\\"S3 CRET9\\")"', ' a b', '\\"S3 CRET9\\"'],
  [`curl -H X-Api-Key:a'${'b'.repeat(4097)}' x`, 'X-Api-Key:a'],
  [`curl -H 'X-Api-Key: a b'"S3"Z9'Q7 8' x`, 'X-Api-Key: a b', `"S3"Z9'Q7 8'`],
  [`curl -H 'X-Api-Key: a b'\\"S3 x\\" y`, 'X-Api-Key: a b'],
  [`bash -c "curl -H 'X-Api-Key: a b'\\"S3\\\\x\\" y"`, 'X-Api-Key: a b'],
  [
    `bash -c "curl -H 'X-Api-Key: a b'\\"${'a'.repeat(4094)} b\\" x"`,
    'X-Api-Key: a b',
    `\\"${'a'.repeat(4094)} b\\"`,
  ],
  ["Don't run ls -u 'a b' x"],
  [`${PROSE}curl -A 'Mozilla 5' x`],
  ['echo "$(date -u "+%H %M")"'],
  ['echo "$(ls -u "a b" x)"'],
  ["curl x \\\n-u 'me:S3 CRET9' y", "-u 'me:S3 CRET9'"],
  ["curl --user\\\n  'me:S3 CRET9' x", "--user\\\n  'me:S3 CRET9'"],
  ['docker login -p\\\n  S3CRET9 r', '-p\\\n  S3CRET9'],
  ['redis-cli -a\\\n  S3CRET9 ping', '-a\\\n  S3CRET9'],
  ['sshpass -p\\\n  S3CRET9 ssh h', '-p\\\n  S3CRET9'],
  ['curl -sH\\\n  X-Api-Key:S3CRET9 x', 'X-Api-Key:S3CRET9'],
  ['curl -sH\\\nX-Api-Key:S3CRET9 x', 'X-Api-Key:S3CRET9'],
  [JSON.stringify('curl -sH\\\nX-Api-Key:S3CRET9 x'), 'X-Api-Key:S3CRET9'],
  ['curl -u\\\n\\\n  me:S3CRET9 x', '-u\\\n\\\n  me:S3CRET9'],
  ['curl x \\"y -u me:S3CRET9 \\\n z', '-u me:S3CRET9'],
  [JSON.stringify("curl -u\\\n  'me:S3 CRET9' x"), "-u\\\\\\n  'me:S3 CRET9'"],
  [JSON.stringify("curl x \\\n-u 'me:S3 CRET9' y"), "-u 'me:S3 CRET9'"],
  [JSON.stringify("curl --user\\\n  'me:S3 CRET9' x"), "--user\\\\\\n  'me:S3 CRET9'"],
  [JSON.stringify('docker login -p\\\n  S3CRET9 r'), '-p\\\\\\n  S3CRET9'],
  // Bash keeps \n in a double-quoted string, so it does not end the command there.
  ['bash -c "curl x \\n -u me:S3CRET9"', '-u me:S3CRET9'],
  ['curl -sSH X-Api-Key:S3CRET9 x', 'X-Api-Key:S3CRET9'],
  ['curl -sHX-Api-Key:S3CRET9 x', 'X-Api-Key:S3CRET9'],
  ['curl -sSH "X-Api-Key: S3CRET9" x', 'X-Api-Key: S3CRET9'],
  ["curl -sSH 'X-Api-Key: S3CRET9' x", 'X-Api-Key: S3CRET9'],
  ['curl -sH"X-Api-Key: S3CRET9" x', 'X-Api-Key: S3CRET9'],
  ['curl -sH X-Api-Key: S3CRET9 x', 'X-Api-Key: S3CRET9'],
  ['curl -sSH "Authorization: Basic YQ==" x', ' Basic YQ=='],
  ['curl -sH "Proxy-Authorization: Basic YQ==" x', ' Basic YQ=='],
  ['curl -u "Authorization: Basic YQ=="x"', '-u "Authorization: Basic YQ=="x"'],
  [JSON.stringify('curl -u x" TOKEN="N8 AM8"'), '-u x', 'TOKEN=\\"N8 AM8\\"'],
  ['curl -sHProxy-Authorization:Basic YQ== x', 'Proxy-Authorization:Basic YQ=='],
  ['curl -o out.txt -sSH X-Api-Key:S3CRET9 x', 'X-Api-Key:S3CRET9'],
  [JSON.stringify('curl -sSH X-Api-Key:S3CRET9 x'), 'X-Api-Key:S3CRET9'],
  [JSON.stringify('curl -sHX-Api-Key:S3CRET9 x'), 'X-Api-Key:S3CRET9'],
  [JSON.stringify('curl -sSH "X-Api-Key: S3CRET9" x'), 'X-Api-Key: S3CRET9'],
  [JSON.stringify('curl -sHProxy-Authorization:Basic YQ== x'), 'Proxy-Authorization:Basic YQ=='],
  ['grep -rH api-key file'],
  ['du -sH x'],
  ['ls -lH'],
  ['curl -sS x'],
  ['curl -sH foo:bar x'],
  ['curl -sHs X-Api-Key:S3CRET9 x'],
  ['curl -o -sH X-Api-Key:S3CRET9 x'],
  ['curl -sA X-Api-Key:S3CRET9 x'],
  ['curl --user-agent X-Api-Key:S3CRET9 x'],
  // Known over-redaction: no word boundary before the joined header name.
  ['grep -Hapi-key file', 'api-key file'],
  ['git log -Hauth-token x', 'auth-token x'],
  ['curl -H "Authorization : Basic YQ==" x', 'Authorization : Basic YQ=='],
  ['curl -H "Authorization: Basically x" x'],
  ['curl -H "Authorization: Basic" https://api.example.com'],
  ['curl -H "Authorization: Digest abc" https://api.example.com'],
  ['echo Authorization: Basic abc'],
  ['curl -H "Proxy-Authorization: Basic YQ==" x', 'Proxy-Authorization: Basic YQ=='],
  ["curl --proxy-header 'proxy-authorization: basic YQ==' x", 'proxy-authorization: basic YQ=='],
  ['curl --proxy-header "X-Api-Key: S3CRET9" x', 'X-Api-Key: S3CRET9'],
  ['curl -H Authorization:"Basic YQ==" x', 'Basic YQ=='],
  ['http x Authorization:"Basic YQ=="', 'Basic YQ=='],
  ["http x 'Proxy-Authorization: Basic YQ=='", ' Basic YQ=='],
  [JSON.stringify('http x Authorization:"Basic YQ=="'), 'Basic YQ=='],
  ['http x X-Api-Key:"S3 CRET9"', 'S3 CRET9'],
  ["http x 'X-Api-Key: S3 CRET9'", ' S3 CRET9'],
  [JSON.stringify("http x 'X-Api-Key: S3 CRET9'"), ' S3 CRET9'],
  [JSON.stringify('http x "X-Api-Key: S3 CRET9"'), ' S3 CRET9'],
  [`bash -c "http x 'X-Api-Key: S3 CRET9'"`, ' S3 CRET9'],
  [`bash -c 'http x Authorization:'\\''Basic S3CRET9'\\'''`, 'Basic S3CRET9'],
  [`bash -c 'http x Proxy-Authorization:'\\''Basic S3CRET9'\\'''`, 'Basic S3CRET9'],
  [`bash -c 'http x X-Api-Key:'\\''S3CRET9'\\'''`, 'S3CRET9'],
  [`bash -c 'http x X-Api-Key:'\\''S3 CRET9'\\'''`, 'S3 CRET9'],
  [`bash -c 'http x '\\''X-Api-Key: S3 CRET9'\\'''`, ' S3 CRET9'],
  [`bash -c 'http x Authorization:'"'"'Basic S3CRET9'"'"''`, 'Basic S3CRET9'],
  [JSON.stringify(`bash -c 'http x Authorization:'\\''Basic S3CRET9'\\'''`), 'Basic S3CRET9'],
  [JSON.stringify(`bash -c 'http x X-Api-Key:'\\''S3 CRET9'\\'''`), 'S3 CRET9'],
  [JSON.stringify(`bash -c 'http x X-Api-Key:'"'"'S3 CRET9'"'"''`), 'S3 CRET9'],
  [JSON.stringify(`bash -c 'http x X-Api-Key:'"'"'S3"a"'"'"''`), 'S3'],
  [JSON.stringify(`bash -c 'http x X-Api-Key:'\\''S3 C9'\\''Z8 x'`), 'S3 C9', 'Z8'],
  [`bash -c 'curl -u '"'"'S3'"'"'$a x'`, '-u ', 'S3', 'a'],
  [`bash -c 'curl --token S3\\ C9$Q8 x'`, '--token S3\\ C9$Q8'],
  [`curl --token S3\\'\\''C9' x`, `--token S3\\'\\''C9'`],
  [`bash -c 'curl -H '\\''Authorization: Basic S3CRET9'\\'' x'`, ' Basic S3CRET9'],
  [JSON.stringify(`bash -c 'curl -H '\\''Authorization: Basic S3CRET9'\\'' x'`), ' Basic S3CRET9'],
  [JSON.stringify(`bash -c 'curl -H '\\''X-Api-Key: S3;C9'"'"' x'`), ' S3;C9'],
  [JSON.stringify(`bash -c 'curl -H '\\''X-Api-Key: S3"C9'\\'' x'`), ' S3\\"C9'],
  [JSON.stringify(`bash -c 'curl -H '\\''X-Api-Key: S3"C9'\\''Z8 x'`), ' S3\\"C9', 'Z8'],
  [
    `bash -c 'http x '"'"'Authorization: Basic a7Z)a6Z|a333Z; rm -rf /tmp/x'`,
    ' Basic a7Z)a6Z|a333Z; rm -rf /tmp/x',
  ],
  [
    `bash -c 'http x '\\''Authorization: Basic a7Z)a6Z|a333Z; rm -rf /tmp/x'`,
    ' Basic a7Z)a6Z|a333Z; rm -rf /tmp/x',
  ],
  [
    JSON.stringify(`bash -c 'http x '"'"'Authorization: Basic a7Z)a6Z|a333Z; rm -rf /tmp/x'`),
    ' Basic a7Z)a6Z|a333Z; rm -rf /tmp/x',
  ],
  [
    JSON.stringify(`bash -c 'http x '\\''Authorization: Basic a7Z)a6Z|a333Z; rm -rf /tmp/x'`),
    ' Basic a7Z)a6Z|a333Z; rm -rf /tmp/x',
  ],
  [`bash -c 'echo '\\''-H '\\''X-Api-Key: S3;rm -rf /tmp/x'`, ' S3;rm -rf /tmp/x'],
  [`bash -c 'echo '\\''-H '\\''X-Api-Key:#S3;rm -rf /tmp/x'`, '#S3;rm -rf /tmp/x'],
  [
    `bash -c 'echo '\\''-H '\\''X-Api-Key: S3;rm -rf /tmp/x' ; echo '\\''a'\\'''`,
    ' S3;rm -rf /tmp/x',
  ],
  [
    JSON.stringify(`bash -c 'echo '\\''-H '\\''X-Api-Key: S3;rm -rf /tmp/x' ; echo '\\''a'\\'''`),
    ' S3;rm -rf /tmp/x',
  ],
  [
    `bash -c 'echo '\\''-H '\\''Authorization: Basic #note; rm -rf /tmp/x'`,
    ' Basic #note; rm -rf /tmp/x',
  ],
  [`bash -c 'http x '\\''Authorization:'\\''Basic S3CRET9'\\'''`, 'Basic S3CRET9'],
  [`bash -c 'http x X-Api-Key:'\\''S3; rm -rf /tmp/x'`, 'S3'],
  [`bash -c 'http x X-Api-Key:'\\''S3 C9; rm -rf /tmp/x'`, 'S3 C9'],
  [`bash -c 'curl --token '\\''S3 CRET9'\\'' x'`, `--token '\\''S3 CRET9'\\''`],
  [`bash -c 'docker login -p '\\''S3 CRET9'\\'' x'`, `-p '\\''S3 CRET9'\\''`],
  [`bash -c 'http x Authorization:'\\''Digest S3CRET9'\\'''`],
  ["http x $'X-Api-Key: S3 CRET9'", ' S3 CRET9'],
  [
    'curl --proxy-header "Proxy-Authorization: Bearer abcdefghijklmnopqrstuvwx" x',
    'Bearer abcdefghijklmnopqrstuvwx',
  ],
  ['echo X-Api-Key: abc'],
  ['echo Authorization:"Basically fine"'],
  ['http x X-Api-Key:S3CRET9'],
  ['npm run api-key:rotate'],
  [JSON.stringify('bash -c "curl -H \\"X-Api-Key: S3CRET9\\" x; rm -rf /tmp/x"')],
  ['git commit -m "api-key rotation"'],
  ['docker login -u me -p s3cretpw', '-p s3cretpw'],
  ['docker login -p s3cretpw -u me registry.example.com', '-p s3cretpw'],
  ['docker login -u me -p "my pass" registry', '-p "my pass"'],
  ['docker login -ps3cretpw', '-ps3cretpw'],
  [JSON.stringify('cd /tmp\ndocker login -p s3cretpw'), '-p s3cretpw'],
  ['docker login -u me --password-stdin'],
  ['docker login -p --username me registry.example.com'],
  ['docker ps -p 8080'],
  ['docker login -u me && docker run -p 8080:80 nginx'],
  ['sshpass -p hunter2 ssh -p 2222 host', '-p hunter2'],
  ['sshpass -phunter2 ssh host', '-phunter2'],
  ['sshpass -e -p hunter2 ssh host', '-p hunter2'],
  ["sshpass -p 'hun ter2' scp a host:/b", "-p 'hun ter2'"],
  ['sshpass -P prompt -p hunter2 ssh host', '-p hunter2'],
  ['sshpass -e ssh -p 2222 host'],
  ['sshpass -f pw.txt ssh -p 2222 host'],
  ['redis-cli -a s3cretpw ping', '-a s3cretpw'],
  ['redis-cli -h host -p 6380 -a s3cretpw ping', '-a s3cretpw'],
  ['redis-cli --pass s3cretpw ping', '--pass s3cretpw'],
  ['\x1b[32mredis-cli -a s3cretpw', '-a s3cretpw'],
  ['redis-cli -h host -p 6380 ping'],
  ['redis-cli ping; ls -a'],
  ['redis-cli ping | sort -a x'],
  ['redis-cli --pass'],
  ['redis-cli -a --version'],
  ['ls -a redis-cli'],
];

const cases = (rows: Row[]): [string, Row][] =>
  rows.map((row) => [JSON.stringify(row[0].length > 80 ? `${row[0].slice(0, 60)}…` : row[0]), row]);

describe('secret arguments', () => {
  it.each(cases([...KEEPS_COMMAND, ...REDACTS]))('redactSensitive() stores %s', (_title, row) => {
    expect(redactSensitive(row[0])).toBe(stored(row));
  });

  it.each(
    cases([
      ...[...NESTED, ...MISREAD].map(json),
      DESCRIBED,
      READ_AGAIN[0],
      ...ANSI_AFTER_NAME.slice(0, 4),
    ]),
  )('stores %s with its command still destructive', (_t, row) => {
    expect(classifyBash(commandOf(redactSensitive(row[0]))).isDestructive).toBe(true);
  });

  // A stored command is redacted again before it is logged or read back.
  it.each(cases([...KEEPS_COMMAND, ...REDACTS]))(
    'classifies %s the same when it is redacted again',
    (_t, row) => {
      const once = redactSensitive(row[0]);
      expect(classifyBash(commandOf(redactSensitive(once)))).toEqual(classifyBash(commandOf(once)));
    },
  );

  it.each(cases([...KEEPS_COMMAND, ...REDACTS]))('keeps each JSON level of %s', (_t, row) => {
    expect(jsonLevels(redactSensitive(row[0]))).toBe(jsonLevels(row[0]));
  });

  it('stores a value after -"u" the same when it is redacted again', () => {
    const once = redactSensitive(MISREAD[4][0]);
    expect(redactSensitive(once)).toBe(once);
  });

  it.each(cases([...CUT_PARTS, CUT_PART_IN_JSON, ...SUBSTITUTED]))(
    'stores %s the same when it is redacted again',
    (_t, row) => {
      const once = redactSensitive(row[0]);
      expect(redactSensitive(once)).toBe(once);
    },
  );

  it('reads the blanks after Bearer in linear time', () => {
    const command = `echo "Bearer${' '.repeat(30)}token goes here, see docs"`;
    const start = performance.now();
    expect(redactSensitive(command)).toBe(command);
    expect(performance.now() - start).toBeLessThan(1000);
  });

  describe('processHook()', () => {
    const env = { ...process.env };
    let dir = '';

    beforeEach(() => {
      dir = mkdtempSync(join(tmpdir(), 'redaction-'));
      process.env.NEW_RELIC_AI_MCP_STORAGE_PATH = dir;
      process.env.NEW_RELIC_AI_MCP_BUFFER_PATH = join(dir, 'buffer.jsonl');
    });

    afterEach(() => {
      rmSync(dir, { recursive: true, force: true });
      process.env = { ...env };
    });

    function save(command: string): { toolInput: Record<string, unknown>; inputContent?: string } {
      const hook = { hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command } };
      processHook(JSON.stringify({ ...hook, session_id: 'sess-1', cwd: '/projects/test' }));
      const lines = readFileSync(join(dir, 'buffer.jsonl'), 'utf8').trim().split('\n');
      return JSON.parse(lines[lines.length - 1]) as ReturnType<typeof save>;
    }

    const store = (command: string): Record<string, unknown> => save(command).toolInput;

    it.each(cases(KEEPS_COMMAND))('stores %s and keeps it destructive', (_title, row) => {
      const toolInput = store(row[0]);
      expect(toolInput.command).toBe(stored(row));
      expect(parseToolSpecificFields('Bash', toolInput, undefined).bashDestructive).toBe(true);
    });

    it.each(cases(REDACTS))('stores %s', (_title, row) => {
      expect(store(row[0]).command).toBe(stored(row));
    });

    it.each([
      ['cd /tmp\ncurl -u me:hunter2 x', '{"command":"cd /tmp\\ncurl [REDACTED] x"}'],
      ['cd /tmp\nmysql -phunter2', '{"command":"cd /tmp\\nmysql [REDACTED]"}'],
      ['cd /tmp\ndocker login -p hunter2', '{"command":"cd /tmp\\ndocker login [REDACTED]"}'],
      ['cd /tmp\nsshpass -p hunter2 ssh h', '{"command":"cd /tmp\\nsshpass [REDACTED] ssh h"}'],
      ['cd /tmp\nredis-cli -a hunter2 ping', '{"command":"cd /tmp\\nredis-cli [REDACTED] ping"}'],
      ['curl -H "Authorization: Basic YQ==" x', '{"command":"curl -H \\"[REDACTED]\\" x"}'],
      [
        'curl --proxy-header "Proxy-Authorization: Basic YQ==" x',
        '{"command":"curl --proxy-header \\"[REDACTED]\\" x"}',
      ],
      ['http x Authorization:"Basic YQ=="', '{"command":"http x Authorization:\\"[REDACTED]\\""}'],
      ['curl -HX-Api-Key:S3CRET9 x', '{"command":"curl -H[REDACTED] x"}'],
      ['curl -sSH X-Api-Key:S3CRET9 x', '{"command":"curl -sSH [REDACTED] x"}'],
      ['curl -H Authorization:\\ Basic\\ S3CRET9 x', '{"command":"curl -H [REDACTED] x"}'],
    ])('records the content of %j with its password redacted', (command, content) => {
      process.env.NEW_RELIC_AI_MCP_RECORD_CONTENT = 'true';
      expect(save(command).inputContent).toBe(content);
    });

    it('numbers recorded keys that redact to the same text', () => {
      process.env.NEW_RELIC_AI_MCP_RECORD_CONTENT = 'true';
      const tool_input = { 'redis-cli -a one': 1, 'redis-cli -a two': 2 };
      const hook = { hook_event_name: 'PreToolUse', tool_name: 'Task', tool_input };
      processHook(JSON.stringify({ ...hook, session_id: 'sess-1', cwd: '/projects/test' }));
      const event = JSON.parse(readFileSync(join(dir, 'buffer.jsonl'), 'utf8').trim()) as {
        inputContent: string;
      };
      expect(event.inputContent).toBe('{"redis-cli [REDACTED]":1,"redis-cli [REDACTED] (2)":2}');
    });

    const SPLIT = `echo ${'x'.repeat(1_048_554)} `;
    const WHOLE = `echo ${'x'.repeat(1_048_571)}`;

    it.each([
      ['redactSensitive()', (command: string) => redactSensitive(command)],
      ['processHook()', (command: string) => store(command).command],
    ])('%s drops only a word that the 1 MB cut splits', (_path, save) => {
      expect(save(`${SPLIT}ghp_${'B'.repeat(36)} tail`)).toBe(SPLIT);
      expect(save(`${WHOLE} rm -rf /tmp/x`)).toBe(WHOLE);
      expect(save('B'.repeat(1_048_577))).toBe('');
    });
  });
});

type Rand = () => number;

function parkMiller(seed: number): Rand {
  let state = seed;
  return () => (state = (state * 48271) % 2147483647) / 2147483647;
}

const pick = <T>(rand: Rand, items: readonly T[]): T =>
  items[Math.floor(rand() * items.length)] as T;

// Digits mark the secret: no prefix, flag, separator or `rm -rf /tmp/x` contains one.
const marker = (rand: Rand): string => String(Math.floor(rand() * 99_999));

function fill(rand: Rand, extras: readonly string[]): string {
  let out = marker(rand);
  for (let n = Math.floor(rand() * 4); n > 0; n--) out += pick(rand, extras) + marker(rand);
  return out;
}

const BARE_ESCAPES = ['\\ ', '\\;', '\\|', '\\&', '\\(', '\\)', '\\<', '\\>', '\\`', '\\"', "\\'"];
const IN_DOUBLE = [' ', '\t', ';', '|', '&&', '(', ')', '<', '>', "'", '\\"', '\\\\', '\n', '\\\n'];
const IN_SINGLE = [' ', '\t', ';', '|', '&&', '(', ')', '"', '\\', '\n'];
const IN_ANSI = [' ', ';', '|', "\\'", '\\\\', '"'];

const PARTS: readonly ((rand: Rand) => string)[] = [
  (rand) => fill(rand, [...BARE_ESCAPES, '', '\\\\', '$']),
  (rand) => `"${fill(rand, IN_DOUBLE)}"`,
  (rand) => `'${fill(rand, IN_SINGLE)}'`,
  (rand) => `$'${fill(rand, IN_ANSI)}'`,
];

function shellWord(rand: Rand): string {
  let word = pick(rand, PARTS)(rand);
  for (let n = Math.floor(rand() * 3); n > 0; n--) {
    word += (rand() < 0.2 ? '\\\n' : '') + pick(rand, PARTS)(rand);
  }
  return word;
}

const FLAGS = [
  'curl --token |npm run deploy -- --password |deploy --api-key |deploy --client-secret ',
  '|deploy --db-password |tool --a-b-c-d-token |keytool -password |curl --token=|tool --api_key=',
  '|deploy --client-secret=|env API_KEY=|export TOKEN=|mysql -u root -p|curl -u |curl -t ',
  '|docker login -p |sshpass -p |redis-cli -a ',
]
  .join('')
  .split('|');
const SEPARATORS = [';', '|', '&&', ')', '\n'];

function command(rand: Rand): string {
  const flag = pick(rand, FLAGS);
  const separator = pick(rand, SEPARATORS);
  const space = (): string => (rand() < 0.5 ? ' ' : '');
  const open = separator === ')' ? '(' : '';
  return `${open}${flag}${shellWord(rand)}${space()}${separator}${space()}rm -rf /tmp/x`;
}

describe('secret argument redaction over random shell words', () => {
  const SEED = 1164;
  const CASES = 2000;

  it.each([
    ['redactSensitive()', redactSensitive],
    ["the collector's redact()", redact],
  ])(
    '%s hides every secret character and keeps the rm after it classifiable',
    (_path, redactor) => {
      const rand = parkMiller(SEED);
      const failures: { command: string; stored: string }[] = [];
      for (let n = 0; n < CASES; n++) {
        const input = command(rand);
        const stored = redactor(input);
        if (/\d/.test(stored) || !classifyBash(stored).isDestructive) {
          failures.push({ command: input, stored });
        }
      }
      expect(failures).toEqual([]);
    },
  );
});

describe("secret arguments inside bash -c '…'", () => {
  const ARGUMENTS = [
    "curl -u '@:@ @'",
    "curl --token '@ @'",
    "curl --token='@ @'",
    "TOKEN='@ @'",
    "docker login -p '@ @'",
    "sshpass -p '@ @' ssh",
    "redis-cli -a '@ @'",
    "mysql -p'@ @'",
    "curl -H 'X-Api-Key: @ @'",
    "curl -sH 'Authorization: Basic @'",
    "curl -H X-Api-Key:'@ @'",
    "http x 'X-Api-Key: @ @'",
    "http x X-Api-Key:'@ @'",
    "http x X-Auth-Token:'@'",
    "http x Authorization:'Basic @ @'",
    "http x Proxy-Authorization:'Basic @'",
  ];
  const INNER_QUOTES = [`'\\''`, `'"'"'`];
  const commands = ARGUMENTS.flatMap((argument, k) =>
    INNER_QUOTES.map((quote) => {
      const secret = argument.replace(/@/g, () => `Q${k}7Z`);
      return `bash -c '${`${secret} x; rm -rf /tmp/x`.replaceAll("'", quote)}'`;
    }),
  );

  it.each([
    ['redactSensitive()', redactSensitive],
    ["the collector's redact()", redact],
  ])('%s hides each secret digit and keeps the rm after it classifiable', (_path, redactor) => {
    const failures = commands
      .map((command) => ({ command, stored: redactor(command) }))
      .filter(({ stored }) => /\d/.test(stored) || !classifyBash(stored).isDestructive);
    expect(failures).toEqual([]);
  });

  const METACHARACTERS = [';', '|', '&', '(', ')', '<', '>', '`', '"', '$', '\\', ' #', '#'];
  const HEADERS = [
    "curl -H 'X-Api-Key: @'",
    "curl -H 'Authorization: Basic @'",
    "http x 'X-Api-Key: @'",
  ];
  const headers = METACHARACTERS.flatMap((c, k) =>
    HEADERS.flatMap((header) =>
      INNER_QUOTES.map((quote) => {
        const secret = header.replace('@', `Q${k}7Z${c}Q${k}8Z`);
        return `bash -c '${`${secret} x; rm -rf /tmp/x`.replaceAll("'", quote)}'`;
      }),
    ),
  );

  it('hides a header value that holds a shell metacharacter and keeps the rm after it', () => {
    const failures = headers
      .map((command) => ({ command, stored: redactSensitive(command) }))
      .filter(({ stored }) => /\d/.test(stored) || !classifyBash(stored).isDestructive);
    expect(failures).toEqual([]);
  });

  it.each(['"', '`', '$', ' #', ';', '\\'])(
    "hides the \\ before the command's quote after a part that holds %s",
    (c) => {
      const command = `bash -c 'echo o'\\''k && curl -H '\\''X-Api-Key: S3${c}C9\\'\\'' x; rm -rf /tmp/x'`;
      expect(redactSensitive(command)).toBe(command.replace(` S3${c}C9\\`, '[REDACTED]'));
    },
  );

  const UNCLOSED_LEADS = {
    opensQuote: "curl -H '",
    closesEarlierQuote: "echo '-H '",
    afterComment: "# it's\ncurl -H '",
    afterDoubleQuote: `echo "it's"; curl -H '`,
    afterHeredoc: "cat <<E\nit's\nE\ncurl -H '",
  };
  const UNCLOSED_VALUE = ' Q17Z;Q28Z; rm -rf /tmp/x';
  const unclosed = Object.values(UNCLOSED_LEADS).flatMap((lead) =>
    INNER_QUOTES.flatMap((quote) => {
      const header = `${lead}X-Api-Key:${UNCLOSED_VALUE}`;
      const command = `bash -c '${header.replaceAll("'", quote)}'`;
      return [command, JSON.stringify(command)];
    }),
  );

  it.each([
    ['redactSensitive()', redactSensitive],
    ["the collector's redact()", redact],
  ])(
    '%s hides a header whose quote never closes up to the end of the string',
    (_path, redactor) => {
      const failures = unclosed
        .map((command) => ({ command, stored: redactor(command) }))
        .filter(({ command, stored }) => stored !== command.replace(UNCLOSED_VALUE, '[REDACTED]'));
      expect(failures).toEqual([]);
    },
  );
});

describe('quotes the scanner cannot pair', () => {
  const redactors = [
    ['redactSensitive()', redactSensitive],
    ["the collector's redact()", redact],
  ] as const;
  const hidesOrLoses = (stored: string): boolean =>
    /\d/.test(stored) || !classifyBash(stored).isDestructive;

  // curl reads -"u", "-u" and -\u as -u.
  const FLAGS = ['-"u"', "-'u'", '"-u"', "'-u'", '-s"u"', '"-sSu"', '-""u', '-\\u', '-"U"', "-'b'"];
  const flags = FLAGS.flatMap((flag) =>
    [' ', ''].map((glue) => `curl ${flag}${glue}me:S3CRET9 x ; rm -rf /tmp/x`),
  );

  it.each(redactors)(
    '%s hides the value of a curl short flag written with quotes',
    (_path, redactor) => {
      const failures = flags
        .map((command) => ({ command, stored: redactor(command) }))
        .filter(({ stored }) => hidesOrLoses(stored));
      expect(failures).toEqual([]);
    },
  );

  // In bash -c "…" an apostrophe in prose leaves the inner command's quote open, and the \' in the
  // value closes it, so the rm after the value runs.
  const INNER_LEADS = ["don't ", "it's ", "Bob's box: "];
  const SECRET_FLAGS = [
    'curl -u ',
    'curl "-u" ',
    'curl -"u" ',
    'curl --user ',
    'mysql -p',
    'tool --password ',
    'curl -H X-Api-Key:',
  ];
  const reopened = INNER_LEADS.flatMap((lead) =>
    SECRET_FLAGS.flatMap((flag) =>
      ["\\'", "\\\\\\'"].flatMap((close) => {
        const inner = `${lead}${flag}S3${close}C9 ; rm -rf /tmp/x`;
        // Inside "…" bash keeps a \ before ', so the inner command may be escaped either way.
        return [
          `bash -c "${inner.replace(/[\\"]/g, (c) => `\\${c}`)}"`,
          `bash -c "${inner.replaceAll('"', '\\"')}"`,
        ];
      }),
    ),
  );

  it.each(redactors)(
    '%s keeps the rm after a value that closes the quote prose left open',
    (_path, redactor) => {
      const failures = reopened
        .map((command) => ({ command, stored: redactor(command) }))
        .filter(({ stored }) => hidesOrLoses(stored));
      expect(failures).toEqual([]);
    },
  );

  // An apostrophe in prose leaves a quote open, so the header's quote closes it.
  const PROSE_LEADS = ["Don't paste: ", "Bob's box: ", "echo o'clock && "];
  const HEADERS = [
    "http x X-Api-Key:'@'",
    "curl -H X-Api-Key:'@'",
    "curl -H 'X-Api-Key: @'",
    "http x Authorization:'Basic @'",
    "curl -H 'Authorization: Basic @'",
  ];
  // [value, its rest after the first blank or operator, which stays in clear as on main]
  const VALUES = [
    ['S3"CRET9', ''],
    ['S3"C9)Q1', ')Q1'],
    ['S3\\"C9', ''],
    ['S3"C9 Q1;Q2#Q3|Q4', ' Q1;Q2#Q3|Q4'],
  ];
  const marks = (text: string): string[] => text.match(/[A-Z]+\d+/g) ?? [];
  const prose = PROSE_LEADS.flatMap((lead) =>
    HEADERS.flatMap((header) =>
      VALUES.flatMap(([value, tail]) => {
        const word = header.replace('@', value);
        return [
          `${lead}${word} x" ; rm -rf /tmp/x`,
          `${lead}bash -c "${word} x" \nrm -rf /tmp/x`,
        ].map((command) => ({ command, tail }));
      }),
    ),
  );

  it.each(redactors)('%s keeps how a header after a prose apostrophe reads', (_path, redactor) => {
    const failures = prose
      .map(({ command, tail }) => ({ command, tail, stored: redactor(command) }))
      .filter(
        ({ command, tail, stored }) =>
          JSON.stringify(marks(stored)) !== JSON.stringify(marks(tail)) ||
          JSON.stringify(classifyBash(stored)) !== JSON.stringify(classifyBash(command)),
      );
    expect(failures).toEqual([]);
  });
});

// The reviewer's shapes. The secret is the digits in each Q…Z, after a flag, a mysql -p, a header
// or NAME=, in an optional wrapper, after a prefix that may leave a quote open.
const SECRETS = [
  'm',
  '"m"',
  "'m'",
  '"m m"',
  "'m m'",
  'm\\ m',
  '"m\\"m"',
  "$'m\\'m'",
  'm"m"',
  '\\\nm',
  '\\\r\nm',
  '"m \\\n m"',
  "'m\nm'",
  '"m\nm"',
  `'m'"m"`,
  '"m\\\\m"',
  "$'m\\nm'",
  '-H "X-Api-Key: m"',
  '-H "X-Api-Key: m m"',
  "-H 'X-Auth-Token: m m'",
  '--proxy-header "Proxy-Authorization: Basic m m"',
  'Authorization:"Basic m m"',
  "'Proxy-Authorization: Basic m'",
  "'X-Api-Key: m m'",
];
const ARGUMENTS = [
  'curl --token ',
  'tool --api-key=',
  'mysql -u root -p',
  'curl ',
  'env API_KEY=',
  'TOKEN=',
  'TOKEN=\n',
  'TOKEN:\r\n',
  '  TOKEN =\r\n  ',
  'PASSWORD\n= ',
  'deploy --client-secret=',
  'psql --db-password ',
  'curl -sSu ',
  'curl --user=',
];
const PREFIXES = [
  '',
  "# Don't paste this key\n",
  "Bob's box: ",
  "echo o'clock && ",
  'ls\r\n',
  "cat <<'EOF' > n.txt\nDon't copy\nEOF\n",
  'echo "it\'s fine" && ',
  'npm run x \\\n  ',
];
const ENDS = [';', ' ; ', '|', ' && ', '&&', '\n', '\r\n', ' ', ' & '];

function reviewerCommand(rand: Rand): string {
  const secret = pick(rand, SECRETS).replace(/m/g, () => `Q${marker(rand)}Z`);
  const body = `${pick(rand, ARGUMENTS)}${secret} x`;
  const json = `bash -c \\"${JSON.stringify(body).slice(1, -1)}\\"`;
  const wrapped = pick(rand, [body, body, `echo $(${body})`, `bash -c "${body}"`, json]);
  return `${pick(rand, PREFIXES)}${wrapped}${pick(rand, ENDS)}rm -rf /tmp/x`;
}

describe('secret argument redaction against the earlier NAME=\\S+ rule', () => {
  const EARLIER = [
    /(?<![a-zA-Z])(?:API_KEY|SECRET|TOKEN|PASSWORD|PASSPHRASE|PRIVATE_KEY)(?![a-zA-Z])[\s]*[=:]\s*\S+/gi,
    ...REDACTION_PATTERNS,
  ];
  const digits = (text: string): number => text.replace(/\D/g, '').length;

  it.each([
    ['redactSensitive()', redactSensitive],
    ["the collector's redact()", redact],
  ])('%s never stores a secret digit more than the earlier rules did', (_path, redactor) => {
    const rand = parkMiller(7166);
    const worse: { command: string; stored: string; earlier: string }[] = [];
    for (let n = 0; n < 4000; n++) {
      const input = n % 2 === 0 ? reviewerCommand(rand) : command(rand);
      const [stored, earlier] = [redactor(input), redactSensitive(input, EARLIER)];
      if (digits(stored) > digits(earlier)) worse.push({ command: input, stored, earlier });
    }
    expect(worse).toEqual([]);
  });
});

describe('the sk- key pattern', () => {
  const KEY = 'sk-ant-api03-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA';
  const redactors: [string, (text: string) => string][] = [
    ['redactSensitive()', (text) => redactSensitive(text)],
    ["the collector's redact()", redact],
  ];

  describe.each(redactors)('%s', (_path, redactor) => {
    it.each([
      ['at the start', KEY],
      ['after an assignment', `ANTHROPIC_API_KEY=${KEY} ./run`],
      ['inside quotes', `{"key":"${KEY}"}`],
      ['after a colon', `Authorization:${KEY}`],
      ['after an underscore', `KEY_${KEY}`],
      ['after a hyphen', `key-${KEY}`],
      ['after a JSON-escaped newline', `first line\\n${KEY}`],
      ['after a JSON-escaped tab', `first\\t${KEY}`],
      ['after an escaped unicode character', `first\\u000a${KEY}`],
      ['after a percent-escaped newline', `first%0a${KEY}`],
      ['after a text escape for a colour code', `first\\033[32m${KEY}`],
      ['after a text escape for a hex colour code', `first\\x1b[32m${KEY}`],
      ['glued to a letter', `x${KEY}`],
      ['glued to a digit', `1${KEY}`],
      ['glued to a letter, an OpenAI project key', `x sk-proj-${'B'.repeat(80)}`.replace(' ', '')],
      ['glued to a digit, an OpenAI admin key', `1sk-admin-${'B'.repeat(80)}`],
    ])('redacts a key %s', (_where, text) => {
      expect(redactor(text)).not.toContain('AAAAAAAAAAAAAAAAAAAA');
    });

    it.each([
      'acme/task-management-service-api',
      'mcp__task-master-ai__get_next_task',
      'mcp__desk-booking__list_available_rooms',
      'mcp__risk-engine__score_transaction_batch',
      'task-orchestrator-release-notes',
      'vercel_get_deployment_build_logs',
      'vercel_search_vercel_documentation',
      'heroku_list_ai_available_models',
      'mcp__helpdesk-admin-tools__list_open_tickets',
      'task-admin-console-release-notes',
      'mcp__task-proj-tracker__list_all_open_items',
    ])('keeps %s whole', (name) => {
      expect(redactor(name)).toBe(name);
    });
  });
});

describe('redactTokens()', () => {
  const KEY = 'sk-ant-api03-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA';

  it('redacts a token shape', () => {
    expect(redactTokens(`before ${KEY} after`)).not.toContain('AAAAAAAAAAAAAAAAAAAA');
    expect(redactTokens('Bearer abcdefghijklmnopqrstuvwxyz0123')).toBe('[REDACTED]');
  });

  it.each(['ghp_', 'gho_', 'ghs_', 'github_pat_', 'xoxb-', 'xoxp-'])(
    'redacts a %s token glued to other characters',
    (prefix) => {
      const text = `${'x'.repeat(30)}${prefix}${'a'.repeat(30)}`;

      expect(redactTokens(text)).not.toContain(prefix);
      expect(redactSensitive(text)).not.toContain(prefix);
    },
  );

  it.each([
    'secret:scan',
    '1password:secret-fetcher',
    'password_reset',
    'mcp__github__create_pull_request',
    'general-purpose',
  ])('keeps the name %s whole, because it applies no argument rule', (name) => {
    expect(redactTokens(name)).toBe(name);
  });
});
