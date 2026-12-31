# Security Guidelines — NR AI Coding Observability: Preflight

This document captures the security practices and invariants baked into this codebase. Use it as a reference when writing new code and as a checklist during code review.

---

## Quick Reference for Code Review

- [ ] External string values (accountId, tool names) validated/sanitized before use
- [ ] `envInt` callers pass explicit `{ min, max }` bounds
- [ ] All redaction patterns applied before content reaches logs or NR events
- [ ] License key and accountId absent from all logger calls
- [ ] New storage directories created with `{ mode: 0o700 }`, files with `0o600`
- [ ] File paths from user-controlled config validated (`.json` extension at minimum)
- [ ] New `HttpUpstream` URLs rejected unless `https:`, or `http:` to loopback (`localhost`, `127.0.0.1`, `::1`), or `http:` to a private host with `allowPrivateHosts` and `allowInsecureHttp`; RFC-1918/loopback hosts also rejected unless `allowPrivateHosts`
- [ ] Subprocess commands validated as absolute paths; dangerous env keys stripped
- [ ] `MetricAggregator.record()` only called with values known to be finite
- [ ] High security mode respected: never bypass `recordContent=false` when `highSecurity=true`
- [ ] Outbound requests other than New Relic ingest are opt-out, forced off by `highSecurity`, fixed-host, size-capped, and schema-validated
- [ ] Event listeners on long-lived streams use `once` + `removeAllListeners()` after terminal events
- [ ] Error responses to HTTP clients contain only a generic code — detail goes to the logger
- [ ] New dashboard routes that change state use a method other than GET, so the cross-origin check in `DashboardServer` covers them
- [ ] `randomUUID()` from `node:crypto` used for all IDs (not `Math.random()`)

---

## Input Validation

### Account ID — `src/core/config.ts`, `src/config.ts`

`accountId` is interpolated into New Relic API URLs. Both config loaders validate it at startup before any use:

```typescript
if (accountId !== null && !/^\d{1,12}$/.test(accountId)) {
  throw new Error('NEW_RELIC_ACCOUNT_ID must be 1–12 decimal digits');
}
```

When adding a new field that goes into a URL path, validate it at config-load time the same way — not at request time.

### Integer environment variables — `envInt()`

`envInt` accepts an optional `{ min?, max? }` bounds argument that clamps the parsed value. Every caller must document its bounds:

```typescript
// Good — bounds prevent nonsensical or unsafe values
envInt('NEW_RELIC_AI_CONTENT_MAX_LENGTH', 4096, { min: 1, max: 1_048_576 });
envInt('NEW_RELIC_AI_MCP_PORT', 9847, { min: 1, max: 65535 });
envInt('NEW_RELIC_AI_MCP_HARVEST_EVENTS_MS', 5000, { min: 100, max: 3_600_000 });

// Bad — unbounded; a value of 0 or -1 could cause setInterval to fire at max rate
envInt('NEW_RELIC_AI_SOME_INTERVAL', 5000);
```

### Token counts — `safeInt()` in `src/core/tokens.ts`

SDK responses occasionally contain unexpected values. `safeInt` enforces finite, non-negative, integer semantics:

```typescript
function safeInt(value: unknown): number {
  if (typeof value === 'number' && Number.isFinite(value) && value >= 0) {
    return Math.floor(value);
  }
  return 0;
}
```

Use `safeInt` anywhere you extract a numeric count from an untrusted API response.

### Tool names

Tool names come from caller-supplied arrays and are stored in NR events. They must be sanitized:

```typescript
function sanitizeToolName(name: unknown): string {
  return String(name ?? '')
    .slice(0, 256)
    .replace(/[\x00-\x1f]/g, '');
}
```

Apply the same pattern to any user-supplied string that becomes a NR event field.

---

## Secret Redaction

### `redactSecrets()` — `src/redaction-patterns.ts`

One redaction pass, called by `redactSensitive()` and `redactIdentifier()` in `src/config.ts` and by `redact()` in `collector-script.ts`. It runs `REDACTION_PATTERNS`, token patterns that each redact their whole match, and nine argument rules: `NAME=value`, secret flags, mysql `-p`, curl credentials, `docker login -p`, `sshpass -p`, `redis-cli -a`, credential headers after a header flag, and credential headers written as one quoted `Name:value` word. An argument rule's regex only finds where the secret starts. The mysql, curl, docker, sshpass and redis-cli rules start at the command name, which counts when it starts a word, including right after a JSON escape or ANSI colour code (`\ncurl`, `\x1b[32mmysql`, `\u001b[32mcurl`). A scanner reads the value as one bash word, so quotes, escapes and line continuations stay in it, and an unquoted space, tab, line break, one of `; | & ( ) < >` or the backtick ends it. The scanner starts in the quote the text is in at the match, so a value inside a quoted string never reads past its closing quote. An apostrophe in prose, or the `"` before `$(`, also opens that quote, so the quote that opens a value can close it instead. The value then still takes that quoted part whole, as in `Don't: curl -u 'me:pass word' x` or `echo "$(curl -H "X-Api-Key: a b" x)"`, when the part holds only plain characters (no quote, `$`, backslash or operator), spaces and tabs on one line, with no `#` after a blank, and is at most 4096 characters long if it has a blank. Hiding such a part cannot change how the rest of the text is read. Any other part is read as before, as a bare word in the text's quote. A header's value read that way is hidden up to the next blank or operator, where its word ends, and keeps each character that quotes or comments the text there, since bash reads the quote after the colon as the end of the apostrophe's quote, so `Don't: http x X-Api-Key:'a"b' x"` is stored as `Don't: http x X-Api-Key:'[REDACTED]"[REDACTED]' x"`. The rest of the value stays in clear, as ` c;d#e|f` does in `X-Api-Key:'a"b c;d#e|f'`. A later rule reads on past such a value only when it is hidden whole, so it still is when one would: `NAME=` reads the rest of a token header's word, as in `X-Auth-Token:'a$'b\;c`, and curl's rule the plain tail glued after a quoted name, as in `curl -sSH'X-Api-Key:'a\'b'c'`. Inside `bash -c "…"` the inner command's quote can outlast the string, as in `bash -c "curl -u a\"b"'" x'`. When the text's quote closes before one of a value's quoted parts does, the value's word runs to that quote, blanks inside the part included, as in `bash -c "curl -u 'a b'\"c d"'" x'`, stored as `bash -c "curl [REDACTED]'[REDACTED] [REDACTED]'\"[REDACTED] [REDACTED]"'" x'`. Each character that quotes, splits or comments the text stays in the stored text, and only the text between them is hidden, so the inner command reads the rest in the same quote. When an operator, a line break, a backslash before one, the `n` or `r` of a JSON line break, or a pattern's `[REDACTED]` comes before that quote, a deeper level may end the command there, so the word ends at its first blank as before. So does a value after a `$(` or backtick inside the text's `"`, as in `echo "$(API_KEY=\"a b "c")"`, since the command the substitution runs reads `\"` as a quote character, not as a quote. An escaped `\$(` counts too, since a deeper level may run it. Prose such as `don't` may also leave the inner command in another quote, and a value's own quote then closes it. The scanner cannot know which, since a heredoc body, a comment or an earlier JSON field can leave a quote open that bash never reads, so nothing past the end of the word the scanner read is hidden. Inside a quote, a value with no blank, operator, `#` or JSON blank cannot hold a command at any level of quoting. When such a value of at most 4096 characters holds a backslash, a `$`, both kinds of quote or an odd number of one, some level may read an odd number of its quotes, so the value keeps each quote, backslash and `$`, and only the text between them is hidden, as in `bash -c "don't curl -u a\\'b ; rm -rf x"`, stored as `bash -c "don't curl [REDACTED]\\'[REDACTED] ; rm -rf x"`. A run of backslashes and the character after it stay together when that character quotes, or is the `n`, `r` or `t` of a JSON blank, so a JSON escape stays whole. Any other value is hidden as above, and so is one that holds a pattern's `[REDACTED]`, which may have lost a quote to it. The rule cannot tell `bash -c "…"` from another quoted string, so it applies to any quote the text is in, except a `#` comment. Inside `bash -c '…'` the inner command writes its own quote as `'\''` or `'"'"'`, whose first `'` closes the text's quote. A value, or a header word whose quote follows the colon, as in `bash -c 'http x X-Api-Key:'\''…'\'''`, takes the part such a quote opens when the same characters close it and it holds only plain characters, spaces and tabs on one line. A header word whose quote comes before the name, as in `bash -c 'curl -H '\''X-Api-Key: …'\'''`, takes everything up to the next inner quote in either form, as it does after a plain quote. With no inner quote after the name, it reads as after a plain quote, up to the text's next quote. The inner command then ends inside the header's quote or reads the header unquoted, and only quoting the scanner cannot see, such as an inner comment, double quote or heredoc, tells which. Otherwise a header word whose quote follows the colon hides only the plain run after the quote, and the other rules stop at it. Whether the inner quote opens or closes a string depends on the inner command's own quote, which the scanner cannot see, so a backslash or `$` right before it ends the value and stays in the stored text. In a header word whose quote comes before the name, it stays only after a plain part, and is hidden with the part otherwise. A quoted header's word may go on after its closing quote, as in `-H 'X-Api-Key: a b'"c d"`. Plain characters and plain parts glued there, `$'…'` included, are hidden too, and the scan stops at anything else, since reading such a tail to the end of its word could hide an operator inside `bash -c "…"`. Inside a quote, after an empty value, as in `bash -c "curl -H 'X-Api-Key:'$'a b' x"`, the header word rule reads the closing quote as opening the value's quote and the `'` of `$'` as closing it, so a `$'…'` part there keeps its quotes and only the text between them is hidden: `bash -c "curl -H 'X-Api-Key:'$'[REDACTED]' x"`. A `$` right before a header value's closing `'` stays for the same reason, and one before a closing `"` is hidden, since `$"…"` reads as `"…"` does. The command rules read words up to the end of the command, and a line continuation at either end of a word only separates words. A JSON-escaped `\n` only separates words too, since bash keeps it in a double-quoted string such as `bash -c "…"`. A `#` comment reads like a quote that the line break closes. The pass covers:

| Pattern                                                                                                                                                                        | What it catches                           |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------- |
| `API_KEY=`, `SECRET=`, `TOKEN=`, `PASSWORD=`, `PASSPHRASE=`, `PRIVATE_KEY=`, …                                                                                                 | Key-value secret assignments              |
| `sk-` at a word start, `sk-ant-`/`sk-proj-`/`sk-svcacct-`/`sk-admin-` anywhere, `ghp_`, `gho_`, `ghs_`, `github_pat_`, `xoxb-`, `xoxp-`, `Bearer …`                            | Common API token prefixes                 |
| `-----BEGIN … -----END-----`                                                                                                                                                   | PEM-encoded private keys and certificates |
| `AKIA[0-9A-Z]{16}`                                                                                                                                                             | AWS access key IDs                        |
| `AIzaSy…`                                                                                                                                                                      | Google API keys                           |
| `eyJ…` (three-part)                                                                                                                                                            | JWT tokens                                |
| `npm_…`                                                                                                                                                                        | npm auth tokens                           |
| `xox[a-z]-…`                                                                                                                                                                   | All Slack token types                     |
| `glpat-…`                                                                                                                                                                      | GitLab personal access tokens             |
| `sk_live_` / `sk_test_` / `rk_live_` / `rk_test_`                                                                                                                              | Stripe secret and restricted keys         |
| `pypi-…`                                                                                                                                                                       | PyPI upload tokens                        |
| `hf_…`                                                                                                                                                                         | Hugging Face tokens                       |
| `vercel_`, `heroku_`, `dd_`, `pk_`                                                                                                                                             | Vercel, Heroku, Datadog and similar keys  |
| `AC…` / `SK…` (32 hex characters)                                                                                                                                              | Twilio account SIDs and API keys          |
| `user:pass@` in `https://`, `mongodb://`, `postgres://`, `mysql://`, `redis://`                                                                                                | Credentials embedded in URLs              |
| `?sig=`, `?se=`, `?sp=`, `?sv=`, …                                                                                                                                             | Azure SAS token parameters                |
| `--token`, `--password`, `--secret`, `--api-key` and the flags listed below                                                                                                    | Secret values passed as flags             |
| Each `-p<password>` after `mysql`, `mysqldump`, `mysqladmin` or `mariadb`                                                                                                      | MySQL client passwords                    |
| The value of `-u`, `-U`, `-b`, `-t`, `--user`, `--proxy-user`, `--cookie`, `--oauth2-bearer`, `--pass`, `--proxy-pass`, `--tlspassword` and `--proxy-tlspassword` after `curl` | curl credentials                          |
| `-H`/`--header` with `X-Api-Key`, `Api-Key`, `X-Auth-Token`, `X-Access-Token`                                                                                                  | API-key headers                           |
| `-H`/`--header` with `Authorization: Basic` or `Proxy-Authorization: Basic`                                                                                                    | Basic auth credentials                    |
| The same headers after `--proxy-header`, or as one quoted `Name:value` word                                                                                                    | Header credentials                        |
| The value of `-p` after `docker login`, or after `sshpass` before its command                                                                                                  | docker and sshpass passwords              |
| The value of `-a` or `--pass` after `redis-cli`                                                                                                                                | Redis passwords                           |
| `aws_secret_access_key` followed by 40 characters, bare or quoted                                                                                                              | AWS secret access keys                    |

The secret flags are `--token`, `--password`, `--passwd`, `--secret`, `--api-key`, `--access-key`, `--secret-key` and `--private-key`, in single-dash, underscore and `=` forms, and the same flags with more words joined in front by `-` or `_`, such as `--db-password`. Flags that name a file or stdin, such as `--token-file` and `--password-stdin`, are left alone.

A header after `-H`, `--header` or `--proxy-header` is redacted whole, name included, so `curl -H "Authorization: Basic …"`, the joined `curl -H"Authorization: Basic …"` and the joined unquoted `curl -HX-Api-Key:…` are stored as `curl -H "[REDACTED]"`, `curl -H"[REDACTED]"` and `curl -H[REDACTED]`. A joined header must start with one of the credential names, so `du -Hs` and `curl -Hfoo:bar` are left as they are. The curl rule also reads `-H` at the end of a bundle of short options, so `curl -sSH X-Api-Key:…` and `curl -sHX-Api-Key:…` are stored as `curl -sSH [REDACTED]` and `curl -sH[REDACTED]`. As in curl, a value-taking option ends the bundle, so `curl -Hs X-Api-Key:…` sends the header `s` and is left as is. Other tools' bundles, such as `grep -rH` and `du -sH`, are not read. A quoted `Name:value` word with no header flag before it keeps its name and hides the value, so `http x Authorization:"Basic …"` is stored as `http x Authorization:"[REDACTED]"`.

A blank between a header's parts, and the blank after `Bearer`, may be escaped with a backslash, so `curl -H Authorization:\ Basic\ …` and `curl -H X-Api-Key\ …` are stored as `curl -H [REDACTED]`. JSON doubles that backslash and is read the same way. Outside JSON, `\\` before a blank is a backslash and the blank ends the word, and the rules read that blank as they read a bare one, which can hide the next word. A tab written as JSON's `\t` is not read as a blank, escaped or not. An unquoted `Name:value` word stays as before, escaped blanks included, so `http x Authorization:\ Basic\ …` keeps its value. So does a header word that starts with an escaped blank, as in `curl -H\ Authorization:…`, which curl sends as a folded line of the header before it, and a URL whose userinfo holds an escaped blank, which curl rejects.

A quoted command name or secret flag is not recognised, so `"curl" -u user:pass` and `--"token" value` are stored as is. curl's flags are read as curl receives them, so `curl "-u" user:pass`, `curl -"u" user:pass`, `curl -s'u'user:pass` and a quoted long option such as `curl "--user" user:pass` are redacted. When a quote comes before the flag's letter, the flag's own word stays and the next word is hidden around its quotes, or the whole word when the value is joined to it, so `curl -"u" user:pass` is stored as `curl -"u" [REDACTED]`, the flag's quotes stay paired, and redacting that text again stores it the same way. A flag word that starts with a quote or backslash, as `"-u"` or `\-u` does, may close a quote the text holds, so its value is hidden only up to its first blank or operator, or up to a backslash before one or before a JSON blank (`\n`, `\r`, `\t`), and keeps its quotes. The rest of the value stays in clear, which main shows whole: `curl "-u" 'me:S3 CRET9' x` is stored as `curl "-u" '[REDACTED] CRET9' x`, `curl \-u "me:a b" x` as `curl \-u "[REDACTED] b" x`, and `bash -c "curl \"-u\" me:a\nb x"` as `bash -c "curl \"-u\" [REDACTED]\nb x"`. The cut applies at the top level too, since an apostrophe in prose, a heredoc body or a comment can leave a quote open that the scanner does not see. Both rules err toward hiding: a word after the command name that only looks like an option, as in `rg curl -t ts`, is redacted too.

**Where applied:**

- `collector-script.ts` — redacts tool input/output before writing to the hook buffer. Recorded content (`inputContent`, `outputContent`, `errorDetails`, `lastAssistantMessage`) redacts each string of a structured value, keys included, before JSON encoding and before the length cap, so the pass reads the text the tool saw and not its escaped form. A value that arrives as a string is redacted as is, since the collector cannot tell whether it is already encoded. Two rules add the context a string lacks on its own:
  - A string or number named by a secret is stored as `[REDACTED]`. A value is named by a secret when its key names one, as in `{"password":"pw"}`, when it is the `value` of a pair whose `name` or `key` names one, in any letter case, as in `{"name":"API_TOKEN","value":"pw"}` and `{"Key":"db_password","Value":"pw"}`, or when it is second in a two-element array whose first string names one, as in `["Authorization","Basic …"]`. A header value is hidden whole, scheme included, as the command string hides the value of `http x Authorization:"Basic …"`. An array named by a secret hides every string and number in it at any depth, objects inside it included, so `{"token":[["pw"],{"a":1}]}` is stored as `{"token":[["[REDACTED]"],{"a":"[REDACTED]"}]}`. `SECRET_KEY` in `src/redaction-patterns.ts` matches a name that ends in a name the `NAME=` rule or a secret flag takes (`password`, `API_TOKEN`, `apiKey`, `X-Api-Key`, `aws_secret_access_key`, `nextPageToken`) or in `Authorization`. A name that only starts with one (`passwordPolicy`, `password_file`, `max_tokens`, `authorization_url`) keeps its value, and so do pairs such as `{"name":"path","value":"/tmp"}` and `["Accept","json"]`. An object named by a secret is walked as usual, because a structured value such as an OAuth token response holds fields that are not secret, so `{"password":{"value":"pw"}}` keeps `pw`. A two-element array that starts with a flag is read as a command, as below. One that starts with a command whose name ends in a secret name, such as `["passwd","alice"]`, has its second word hidden. Pairs spelled another way, such as `{"label":"API_TOKEN","data":"pw"}`, are redacted string by string.
  - Any other array of strings and numbers is also read as the command it spells, each element one shell word, quoted when it is empty or holds whitespace, a quote, a `$`, a backslash, a `#` or an operator. A word that the rules hide as the last word of the command so far, and do not hide on its own, is stored as `[REDACTED]`, so `["curl","-u","me:pw"]` is stored as `["curl","-u","[REDACTED]"]` and `["--password","pw"]` as `["--password","[REDACTED]"]`. The flag stays readable, unlike in the command string, when the flag and its value are separate elements. A value joined to its flag hides the whole element, so `["mysql","-ppw"]` is stored as `["mysql","[REDACTED]"]`. Only the strings that start inside the length cap are read, and only the words between the first and last word that the command shows differently from the words alone. Past 262,144 characters of those reads, the rest of those words are hidden unread. An array that holds an object or a boolean, and a command split across sibling keys (`{"command":"curl","args":["-u","me:pw"]}`), are redacted string by string, as before.
- `src/config.ts` — `redactSensitive()` for free-form text, `redactIdentifier()` for identifiers
- Every event and metric attribute set — `NrIngestManager.routeEvent()` and `recordMetric()` run `redactAttributes()`, which passes each string through `redactTokens()` (token shapes only) and `project_id` and `repo_url` through `redactIdentifier()`. It is a backstop for token shapes. A new free-text field still needs `redactSensitive()` in its serializer.
- Local stores, where each is written — `redactStoredSummary()` in `src/storage/session-store.ts` redacts every session writer file and session index it writes, whichever process built the summary (stdio engine, `--local` aggregator, homelab). Every writer file and older index is also redacted as it is read for folding, so a name an older build wrote matches this build's and its calls are not counted twice. A writer file an older build wrote keeps what it holds on disk. The weekly summary redacts the tool names it adds up, which also cleans names that older session files hold. The audit trail redacts the tool, server and agent names in `tool`, `agentType` and `detail`, the dashboard's workflow views redact `workflow_name`, the script name, agent labels and phase titles, and `GET /api/session/current` and `GET /api/sessions/live` redact the tool names and session name they read from live tracker state. The hook buffer can hold a raw tool name, path or `cwd` until a drain reads it, because the collector redacts recorded content but not those fields.

**Rule:** Any string that might contain secrets and is heading to a log or NR event must pass through `redactSecrets()` first. Use `redactSensitive(text)` (MCP server) or the collector's `redact()`. A loop over `REDACTION_PATTERNS` alone misses the argument rules.

**Pick the redactor by what the value is:**

- **Free text** (commands, file paths, `cwd`, descriptions, error messages) uses `redactSensitive()`, which runs the token patterns and the argument rules.
- **Names and ids** (tool, skill, agent, server and workflow names, models, agent types) use `redactTokens()`, which runs only the token patterns. The argument rules read a name as a command, so they would store `secret:scan` or `token:rotate` as `[REDACTED]`. A name with no token in it is stored unchanged, so a stored key such as a `toolBreakdown` entry never splits.
- **Identifiers** (`project_id`, `repo_url`, repo names) use `redactIdentifier()`. They are stamped on events and used to group them, so a false positive renames the entity in NR on upgrade. `redactIdentifier()` runs the full rules but skips a match that starts right after a letter or digit.

A bare `sk-` key matches only where a word starts, or right after a JSON escape, an ANSI colour code or `%3A`, so `risk-assessment-…` and `disk-usage-analysis-report.html` are left alone. The `sk-ant-`, `sk-proj-`, `sk-svcacct-` and `sk-admin-` forms match anywhere when 40 or more key characters follow. Other patterns have no leading guard. Don't narrow a shared pattern to fix an identifier false positive: in recorded content, tokens routinely follow a letter or digit (after a JSON escape like `\n`, an ANSI colour code, or `%3A`), and a lookbehind stops them being redacted.

**Changing a pattern:**

- Test a new pattern on its own: a token inside `https://user:token@host` is already caught by the URL-credentials pattern, so a test that only uses that form passes without the new pattern. Test the bare token too.
- Run the changed set over ordinary identifiers (repo names, paths, branch names) and over tokens after `\n`, `\t`, an ANSI colour code and `%3A`.
- An argument rule's value is read by the scanner, not by its regex. A change to how values are read must keep `src/redaction-patterns.test.ts` passing. Its random secret words, each followed by a shell operator or a line break and `rm -rf`, must leave no character behind and keep the `rm` classifiable. A `NAME=` value must also hide every secret character that main's `\s*[=:]\s*\S+` rule hid, including a value on the next line after a bare `NAME=` or `NAME:`. The test `never stores a secret digit more than the earlier rules did` checks this against main's rule.
- Update this table and CLAUDE.md § Security in the same PR. `npm run verify:plugin-hook` (run by the pre-push hook and the release workflow) checks that the plugin's bundled collector picked up the change.

### Credentials in logs

License key and account ID must never appear in logger calls. The debug config log in both `config.ts` files deliberately omits these fields. If you add a new config field that is sensitive, exclude it from logging the same way.

---

## File System Safety

### Storage permissions

All directories and files created under `~/.newrelic-preflight/` use restrictive permissions so other users on the same machine cannot read session data or tool call history:

```typescript
// Directories
mkdirSync(dir, { recursive: true, mode: 0o700 });

// Files
openSync(path, O_WRONLY | O_CREAT | O_APPEND, 0o600);
```

Follow this pattern for any new storage paths the MCP server creates.

### Custom pricing file path — `src/core/pricing.ts`

`loadCustomPricing` validates that the caller-supplied path ends with `.json` before reading, preventing accidental (or deliberate) reads of arbitrary files via the `NEW_RELIC_AI_CUSTOM_PRICING_FILE` env var or config file. If you add other user-configurable file paths, apply at minimum an extension check and preferably a directory containment check with `path.resolve()`.

---

## Network Security

### SSRF protection — `src/security/ssrf.ts`

`validateSsrfUrl()` validates any user-configured URL against two criteria:

1. **Scheme** — only `http:` and `https:` are allowed by this function. Proxy `HttpUpstream` is stricter: it requires `https:` for every host except loopback (`localhost`, `127.0.0.1`, `::1`), and for private-range hosts it also requires `allowInsecureHttp: true` alongside `allowPrivateHosts` before it accepts `http:`. See [Proxy HTTP Upstreams](docs/ADVANCED.md#proxy-http-upstreams-https-required).
2. **Host** — RFC-1918 addresses (`10.*`, `172.16–31.*`, `192.168.*`), loopback (`127.*`, `::1`, `localhost`), and link-local (`169.254.*`) are rejected

```typescript
if (!ALLOWED_SCHEMES.has(this.url.protocol)) throw new Error('…scheme not allowed');
if (BLOCKED_HOST_RE.test(this.url.hostname)) throw new Error('…private addresses not allowed');
```

Checking the literal hostname string is not sufficient on its own — DNS can be repointed between the time a URL is validated and the time it's actually connected to (DNS rebinding). `createSsrfSafeLookup()` closes that gap: it resolves the hostname exactly once, validates every resolved address against the same rules above, and hands that validated address to the actual HTTP client as a custom `lookup` function, so the socket that gets opened is guaranteed to be an address that was just checked. `HttpUpstream.forward()` passes it as `http.request`'s/`https.request`'s `lookup` option; `OtlpReceiver` passes it via an `undici.Agent`'s `connect.lookup` option. A one-time `validateSsrfUrl()` call at construction is still worth keeping as a cheap fail-fast for an obviously-blocked literal host, but it is not itself the thing preventing rebinding — do not rely on a second same-string check immediately before a network call; it re-checks nothing new.

This is used by both `HttpUpstream` (MCP proxy forwarding) and `OtlpReceiver` (`otlpForwardEndpoint` config). Any new network client that takes a URL from config or user input should call `validateSsrfUrl()` at construction time, and — if it makes its own outbound connections rather than delegating to `HttpUpstream`/`OtlpReceiver` — should also use `createSsrfSafeLookup()` as its connection-time resolver.

### LiteLLM price refresh — `src/metrics/pricing-refresh.ts`

An outbound request made by default, unlike the opt-in webhook and forwarding clients. It fetches LiteLLM's community price file to price models the built-in table does not know.

- The host and path are fixed (`raw.githubusercontent.com/BerriAI/litellm/main/model_prices_and_context_window.json`). The request uses `redirect: 'error'`, a 30 s timeout that also covers the body read, and an 8 MB cap enforced while streaming.
- The response is mapped by `parseLiteLlmPrices` and the cache is re-validated by the custom-pricing loader, which applies its own size cap and rate ceiling.
- Refreshed entries are exact-id gap fill. They live in their own table and cannot change a price the built-in table or user custom file resolves. They do take precedence over family estimates. Context windows above 10M tokens and rates above 10,000 USD/MTok are dropped. A tampered entry can still misprice a model only the refresh knows, within those bounds, and each such model is logged once as "Pricing from the LiteLLM refresh".
- The cache is `<storagePath>/pricing-cache.json`, written atomically through a per-process temp file with mode `0o600`. It is refetched at server start when older than a day. A long-running server rechecks hourly, does nothing while the cache is unchanged and under a day old, and otherwise refetches only once the cache is a day old.
- Opt out with `NEW_RELIC_AI_PRICING_REFRESH=false` or `pricingRefresh: false`. `highSecurity=true` forces it off. When off, nothing is fetched and no cache file is read or written.

### Usage reports — `src/usage-reports/`

An outbound request made only after the developer says yes, or an administrator sets `NEW_RELIC_AI_USAGE_REPORTS=true` or `usageReports: true`. `highSecurity=true` and `DO_NOT_TRACK=1` force it off.

- The endpoint is a constant, `USAGE_REPORTS_ENDPOINT` in `constants.ts`. Requests use `redirect: 'error'` and a 5 s timeout. After three failed sends in a row a process stops sending until it restarts.
- Each event is built from a fixed field list (`EVENT_PROPERTIES`); any other property is dropped, string values are cut to 64 characters, and no `context` object is sent. A test checks the list against PRIVACY.md.
- Local files live in `<storagePath>/usage-reports/` with `0o700` directories and `0o600` files: `consent.json`, `install-id`, `pending/`, `claims/` and `sent.log`. A "no" or `preflight usage-reports disable` deletes all of them except `consent.json`.
- The answer is taken only from a person: `preflight usage-reports enable` needs a terminal, the dashboard accepts "yes" only with `Sec-Fetch-Site: same-origin` and only while the question is open, and an MCP form answered faster than 300 ms isn't recorded.

### Proxy body limits — `proxy-manager.ts`

`readBody()` enforces:

- **30-second timeout** — prevents slow-loris resource exhaustion
- **10 MB body limit** — prevents unbounded heap growth from large request bodies

If you add a new HTTP ingestion path, reuse `readBody()` rather than reading raw chunks yourself.

### SSE detection — `upstream-http.ts`

Use proper media-type parsing — not substring matching — to detect Server-Sent Events:

```typescript
// Good — parses media type correctly
const mediaType = (res.headers['content-type'] ?? '').split(';')[0].trim().toLowerCase();
const isStreaming = mediaType === 'text/event-stream';

// Bad — matches the substring anywhere in the header, including in parameter values
const isStreaming = (res.headers['content-type'] ?? '').includes('text/event-stream');
```

### Dashboard request checks — `src/dashboard/dashboard-server.ts`

The dashboard listens on loopback by default, but any page open in the user's browser can still send it a request. A `POST` with no body or a form-style body skips the CORS preflight, so the page cannot read the answer but the route still runs. Before any route runs, `DashboardServer` checks every request other than `GET`. Page script cannot set `Sec-Fetch-Site`, so when it is present it decides alone: `same-origin` passes and any other value (`cross-site`, `same-site`, `none`) gets 403. That keeps the dashboard working behind a proxy that rewrites `Host`. Without `Sec-Fetch-Site`, an `Origin` of `null` (a sandboxed frame or document), one that does not parse, or one whose host and port differ from the request's `Host` gets 403. Requests with neither header, such as CLI and MCP clients, pass. The `Host` check that runs first rejects any non-loopback host outside server mode, which blocks DNS rebinding.

### Error responses

HTTP error responses must not echo back the request URL, upstream server name, or any internal routing detail. Log the detail server-side; send only a generic code to the client:

```typescript
// Good
logger.warn('Proxy route not found', { url });
res.end(JSON.stringify({ error: 'not_found' }));

// Bad — discloses internal routing structure
res.end(JSON.stringify({ error: 'not_found', message: `No route for ${url}` }));
```

---

## Process Execution Safety

### `StdioUpstream` — `src/proxy/upstream-stdio.ts`

When spawning an upstream MCP server as a child process, two invariants must hold:

1. **Absolute command path** — the `command` field must be an absolute filesystem path (begins with `/`). Relative or bare names allow PATH hijacking.

2. **Dangerous env keys stripped** — the following keys are removed from the child environment regardless of what the config file supplies:

   | Key                     | Risk                                     |
   | ----------------------- | ---------------------------------------- |
   | `LD_PRELOAD`            | Linux: preload attacker shared library   |
   | `LD_LIBRARY_PATH`       | Linux: redirect dynamic linker           |
   | `DYLD_INSERT_LIBRARIES` | macOS: same as `LD_PRELOAD`              |
   | `DYLD_LIBRARY_PATH`     | macOS: redirect dynamic linker           |
   | `NODE_OPTIONS`          | Inject Node.js flags (e.g., `--require`) |

   Note: `PATH` is intentionally **not** stripped. `StdioClientTransport` (MCP SDK) spreads `getDefaultEnvironment()` before applying the caller-supplied env, so stripping `PATH` from config input has no effect — it would always flow through anyway. PATH-based hijacking is prevented instead by the absolute-path requirement in invariant 1.

The full key list lives in `DANGEROUS_ENV_KEYS` (`src/lib/child-env.ts`). If you add a new subprocess invocation anywhere in the codebase, apply both checks.

### Secret helper commands — `src/secret-command.ts`

`licenseKeyCommand`, `nrApiKeyCommand`, `digestWebhookUrlCommand` and `tiers[].destination.licenseKeyCommand` run a configured program at startup to read a secret from stdout. See [ADVANCED.md](./docs/ADVANCED.md#secret-helper-commands) for user-facing behavior. Invariants:

1. **argv only, no shell** — the config value is a JSON array passed to `spawnSync` with `shell: false`. A string form is rejected by the schema.
2. **Absolute executable path** — same rule as `StdioUpstream`.
3. **Dangerous env keys stripped** — the child gets `process.env` through `stripDangerousEnv()`. Everything else is inherited, so a helper can read `NEW_RELIC_LICENSE_KEY` and any other secret in Preflight's environment. Only point these fields at programs you trust with that environment.
4. **Bounded** — 20-second timeout, 64 KiB stdout cap, stdin closed, stderr discarded.
5. **Errors never carry output or argv** — `SecretCommandError` names only the field, the tier (for a tier command) and the failure class. stdout is the secret, and stderr or arguments can contain parts of it.
6. **Never logged** — the resolved value lands in the same config field as the plaintext value and is handled the same way. Source reporting (`secretSources`) carries `env | command | file | unset`, never the value.
7. **Not run when outranked** — an env var for the same field skips the command, `licenseKeyCommand`, `nrApiKeyCommand` and tier commands never run in `mode: 'local'`, and the dashboard's polled `/api/diagnostics` route and `getDashboardAddress()` load config with `resolveSecrets: false` so they never run a helper (tier commands included).

---

## Telemetry Data Safety

For the full inventory of what fields are sent to New Relic, who can query them, and privacy-relevant configuration settings, see [PRIVACY.md](./PRIVACY.md).

### Metric values — `src/core/harvest/metric-aggregator.ts`

`MetricAggregator.record()` rejects non-finite values before they can corrupt metric buckets:

```typescript
if (!Number.isFinite(value)) {
  logger.warn('MetricAggregator.record: non-finite value ignored', { name, value });
  return;
}
```

Always ensure any numeric value coming from an external SDK response passes through `safeInt` (for integers) or an explicit `Number.isFinite` check (for floats) before being recorded.

### High security mode

When `highSecurity=true`, `recordContent` is forced to `false` regardless of any other setting. This invariant is enforced in both config loaders and must never be bypassed. The purpose is to guarantee that prompt text, tool output, and response content is never sent to New Relic even if an administrator misconfigures the system. See [PRIVACY.md → `highSecurity`](./PRIVACY.md#highsecurity--forces-content-recording-off) for the privacy use case.

### Config immutability

Both `AgentConfig` and `McpServerConfig` are frozen with `Object.freeze()` immediately after construction. Do not add mutable fields to these types.

---

## Audit Trail

`AuditTrailManager` (`src/security/audit-trail.ts`) classifies every tool call and flags:

- **Sensitive file access** — `.env`, `.pem`, `.key`, credential and password files — severity: `high`
- **Destructive commands** — `rm -rf`, `git clean -f`, `find -delete`, `DROP TABLE`, pipe-to-shell patterns — severity: `critical`
- **External network requests** — `curl`, `wget`, `nc`, `ssh` — severity: `medium`
- **File deletion** (non-recursive rm / unlink) — severity: `medium`

Records are persisted to disk in real time via `LocalStore.appendAuditLog()`, so the trail survives unclean shutdowns.

Classification patterns are configurable via constructor options. The log is queryable via `getSensitiveAccessLog()` and is also sent as NR events for dashboarding. Records carry `agentId` when a subagent (Task or Workflow tool) made the call, and `agentType` when it is known: the subagent's type, or on a parent call the session's own agent name when Claude Code runs with `--agent`. Subagent activity is therefore attributable on disk, in the dashboard, and in New Relic; filter on `agentId`, not `agentType`, to separate it from parent-session activity.

---

## Memory Safety

### Hook event processor — `src/hooks/event-processor.ts`

The `pending` map (pre-events awaiting their post-event pair) is capped at 2,000 entries. When the cap is reached, the oldest entry is evicted before inserting the new one. This prevents an unbounded heap growth if the buffer file is flooded with unpaired pre-events.

### Stream listener cleanup

`wrapStream` uses `once` (not `on`) for the `finalMessage` and `error` events, and calls `removeAllListeners()` after emitting the record. This releases the closure references held by all three event listeners so the stream object can be garbage collected promptly after completion.

Apply the same pattern to any new `EventEmitter`-based stream wrappers: `once` for terminal events + `removeAllListeners()` in the handler.

---

## Logger Safety

The logger (`src/core/logger.ts`) writes structured JSON to **stderr**. Two invariants:

1. **Circular reference guard** — `JSON.stringify` is wrapped in a try/catch. If serialization fails, the fallback logs only the known-safe scalar fields (`timestamp`, `level`, `component`, `message`) with `data: '[unserializable]'`. This ensures the logger itself cannot throw.

2. **stderr only** — Never write to stdout. The MCP stdio transport uses stdout exclusively for JSON-RPC messages; any stray bytes will corrupt the protocol stream.

---

## Cryptography

All session and request IDs are generated with `randomUUID()` from `node:crypto`. Do not use `Math.random()` or any non-cryptographic source for IDs.
