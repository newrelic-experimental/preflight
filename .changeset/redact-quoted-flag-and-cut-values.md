---
'@newrelic/preflight': patch
---

**Three redaction cases no longer hide an `rm` or store part of a credential.** `curl -"u" user:pass ; rm -rf …` was stored as `curl -"[REDACTED] ; rm -rf …`, whose open quote hid the `rm` from the destructive check. curl's short flags are now read as curl receives them, so it is stored as `curl -"u" [REDACTED] ; rm -rf …`, and `curl "-u" user:pass`, which was stored as is, is redacted too. Inside `bash -c "…"`, a value whose last quoted part outlasts the string, as in `bash -c "curl -u 'a b'\"c"'" x'`, hid only `a`, and now hides `a`, `b` and `c`. A header after an apostrophe in prose, as in `Don't paste: http x X-Api-Key:'a"b' x" ; rm -rf …`, lost the `"` in its value, which also hid the `rm`. Such a value now keeps its quotes, blanks, operators and `#`, and only the text between them is hidden. It applies to the stored command and to recorded content alike.
