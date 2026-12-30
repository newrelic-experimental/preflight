---
'@newrelic/preflight': patch
---

The Pi extension snippet now files each call under its Pi session and stamps it as a Pi call. Before, it sent no session id and no platform, so Pi calls landed in an unattributed buffer. It records an MCP call under its `mcp__<server>__<tool>` name instead of `Unknown`. It also starts one collector at a time, in event order, so a fast call's result is never recorded before the call itself. A collector that cannot start, or that exits before reading what it was sent, is now skipped instead of raising an error inside Pi, where an error from the extension fails the tool call. The opencode and Kilo Code plugin snippets get the same fix for a collector that exits early. Replace your extension or plugin file with the updated snippet from the adapters guide to pick these up. The Pi setup notes also now say that a project `.pi/extensions/` file loads only once Pi trusts the project, and no longer claim that Pi's file tools lose their input metadata.
