---
'@newrelic/preflight': patch
---

**A credential header written with backslash-escaped blanks is now redacted.** `curl -H Authorization:\ Basic\ …` and `curl -sSH Authorization:\ Basic\ …` were stored with the credential in clear text, and so were the same headers after `--header`, `--proxy-header` and `wget --header`, a key header such as `curl -H X-Api-Key\ …`, and a token after `Bearer\ `. Basic and key headers are now stored with the header hidden, as in `curl -H [REDACTED]`. A Bearer header keeps its name and hides the token, as in `curl -H Authorization:\ [REDACTED]`. An escaped tab is read the same way. So is a command inside JSON, where the backslash before a space is doubled. A tab there is written `\t` and is still not read as a blank. A header written as one unquoted `Name:value` word, such as `http x Authorization:\ Basic\ …`, is left as it is, as before. It applies to the stored command and to recorded content alike.
