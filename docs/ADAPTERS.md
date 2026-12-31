---
title: Platform Adapters
description: Per-platform reference for what each Preflight adapter can and can't observe, detection, setup, and known gaps.
---

# Platform Adapters

Preflight supports 19 named AI coding platforms plus a generic MCP fallback, each via a `PlatformAdapter` in `src/platforms/`. Adapters differ in one fundamental way: **what the platform actually exposes to a third-party observer.** Some platforms have a real hook/callback mechanism that fires on every built-in tool call; others only support MCP as a client, which means Preflight can see calls the platform's agent chooses to make to Preflight's own tools, but never a callback for the platform's _built-in_ tools (file reads, edits, terminal commands, etc).

This doc is the canonical reference for what each adapter can and can't observe, how detection and setup actually work, and where the gaps are. It mirrors `src/platforms/*.ts` and the hook-event handling in `src/hooks/collector-script.ts` — if you change either, update this doc in the same PR.

> **Telemetry mode in the setup examples:** the examples below set `NR_AI_MODE=cloud` (New Relic only) together with `NEW_RELIC_LICENSE_KEY` and `NEW_RELIC_ACCOUNT_ID`; a license key with no mode makes the server refuse to start, and the account ID is optional. `cloud` turns off the localhost dashboard and the local alert rules. Use `NR_AI_MODE=both` to keep them.

> **Maintenance note:** every adapter implements `getHookInstallInstructions()`, which returns the setup text reproduced below. That method is not currently called from any CLI command (`preflight doctor --platform <x>` explicitly skips it and tells the user to verify manually) — this document is presently the only place that text is surfaced to a user. If a CLI surface is added later, keep this doc and the adapter methods in sync, or replace the relevant section here with a pointer to the command output.

## Integration mechanisms

| Mechanism                                                                                                      | Platforms                                                                                                                                                                    | What's captured                                                                        | `visibilityLevel` |
| -------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------- | ----------------- |
| **Uniform hook events** (`tool_name`/`tool_input`, PreToolUse/PostToolUse-shaped, case-insensitive event name) | Claude Code, Kiro, Amazon Q, Devin, Qwen Code, Droid, Codex, opencode, Kilo Code, Pi[^pi-local-mode], GitHub Copilot[^copilot-camel], GitHub Copilot SDK, GitHub Copilot app | All built-in tool calls                                                                | `full-hooks`      |
| **Own event names, Claude-Code-shaped fields**[^gemini-hybrid]                                                 | Gemini CLI                                                                                                                                                                   | All built-in tool calls (and third-party MCP tool calls)                               | `full-hooks`      |
| **Platform-specific hook events** (own field vocabulary, own branches in `collector-script.ts`)                | Cursor, Antigravity[^agy-event-arg]                                                                                                                                          | All built-in tool calls                                                                | `full-hooks`      |
| **MCP-client-only** (no hook/callback mechanism exists)                                                        | Zed, Continue.dev, Cline                                                                                                                                                     | Only calls routed to Preflight's own MCP tools — **not** the platform's built-in tools | `mcp-tools-only`  |
| **Self-report via MCP tools**                                                                                  | Generic MCP fallback                                                                                                                                                         | Whatever the caller reports via `nr_observe_report_tool_call`                          | `self-reported`   |

[^copilot-camel]: VS Code Copilot sends the uniform `hook_event_name`/`tool_name`/`tool_input`/`session_id` envelope but with VS Code's own tool names and camelCase `tool_input` keys — both deltas documented in the hooks FAQ ([code.visualstudio.com/docs/copilot/customization/hooks](https://code.visualstudio.com/docs/copilot/customization/hooks)). Copilot also retains a legacy HTTP-push fallback path (see its section below).

[^gemini-hybrid]: Gemini CLI's hook _event names_ (`BeforeTool`/`AfterTool`) don't match `PreToolUse`/`PostToolUse`, so it needs its own branches in `collector-script.ts` — but the _fields_ inside those events (`tool_name`, `tool_input`, `tool_response`) are shaped exactly like Claude Code's, so those branches reuse the existing field-extraction helpers rather than needing new ones.

[^pi-local-mode]: Unlike every other `full-hooks` platform in this row, Pi's setup does not register an MCP server, though Pi 1.12.0 can run one. See the Pi section below for its `--local`-mode-only setup path.

[^agy-event-arg]: Antigravity's hook payloads have no field whose _value_ names the event (unlike every other row in this table), and `PreToolUse` and `PostToolUse` share the same shape — the setup passes the event name as `preflight-collector`'s argument instead. See the Antigravity section below.

## Support tiers

Every `PlatformAdapter` also declares a required `supportTier` (`src/platforms/types.ts`), which says who fixes bugs for that platform. It is independent of `visibilityLevel`: a platform can capture everything and still be community-maintained.

| Tier         | Meaning                                                                                                            |
| ------------ | ------------------------------------------------------------------------------------------------------------------ |
| `supported`  | The maintainers fix bugs for this platform.                                                                        |
| `community`  | Updated when the maintainers can, with a request for open source help. Pull requests are the fastest way to a fix. |
| `deprecated` | The platform is winding down upstream. The adapter stays for existing users but gets no new work.                  |

| Platform             | Adapter name  | Support tier | `visibilityLevel` |
| -------------------- | ------------- | ------------ | ----------------- |
| Claude Code          | `claude-code` | `supported`  | `full-hooks`      |
| GitHub Copilot       | `copilot`     | `supported`  | `full-hooks`      |
| GitHub Copilot SDK   | `copilot-sdk` | `supported`  | `full-hooks`      |
| GitHub Copilot app   | `copilot-app` | `supported`  | `full-hooks`      |
| Kiro                 | `kiro`        | `supported`  | `full-hooks`      |
| Cursor               | `cursor`      | `community`  | `full-hooks`      |
| Devin                | `devin`       | `community`  | `full-hooks`      |
| Zed                  | `zed`         | `community`  | `mcp-tools-only`  |
| Continue.dev         | `continue`    | `deprecated` | `mcp-tools-only`  |
| Cline                | `cline`       | `community`  | `mcp-tools-only`  |
| Amazon Q             | `amazon-q`    | `deprecated` | `full-hooks`      |
| Droid                | `droid`       | `community`  | `full-hooks`      |
| Gemini CLI           | `gemini-cli`  | `community`  | `full-hooks`      |
| Qwen Code            | `qwen-code`   | `community`  | `full-hooks`      |
| Codex                | `codex`       | `community`  | `full-hooks`      |
| opencode             | `opencode`    | `community`  | `full-hooks`      |
| Kilo Code            | `kilocode`    | `community`  | `full-hooks`      |
| Pi                   | `pi`          | `community`  | `full-hooks`      |
| Antigravity          | `antigravity` | `community`  | `full-hooks`      |
| Generic MCP fallback | `generic-mcp` | `community`  | `self-reported`   |

Every `PlatformAdapter` (`src/platforms/types.ts`) declares a `visibilityLevel` field encoding this table in code, not just prose — `full-hooks` (automatic, deterministic capture), `self-reported` (built-in-tool-shaped events are observable, but only if an external party — a third-party extension, or the calling MCP client itself — actually reports them), or `mcp-tools-only` (structurally cannot see built-in tool calls at all). Consumers that blend metrics across platforms (`nr_observe_get_platform_comparison`, the weekly digest's per-platform breakdown) use `getPlatformVisibilityMap()` (`src/platforms/platform-registry.ts`) to tag results and caveat comparisons that span more than one level. The same consumers also tag each platform with its `supportTier` from `getPlatformSupportTierMap()` and caveat comparisons that span more than one tier. A platform name no adapter claims shows as `unknown`.

Detection order matters: `createDefaultRegistry()` (`src/platforms/platform-registry.ts`) registers adapters in a fixed order — Claude Code, Cursor, Devin, Copilot, Copilot App, Copilot SDK, Zed, Continue, Amazon Q, Kiro, Droid, Gemini CLI, Cline, Codex, opencode, Kilo Code, Pi, Antigravity, Qwen Code, then the generic MCP fallback (always last, `isSupported()` always `true`). `PlatformRegistry.detect()` returns the **first** adapter whose `isSupported()` returns `true`; there is no `NEW_RELIC_AI_PLATFORM`-driven override for most platforms (see per-platform detection below).

Each `MCP_CLIENT === '<name>'` or `NEW_RELIC_AI_PLATFORM === '<name>'` check below compares the registered platform name ignoring case and punctuation, so `Kiro`, `KIRO`, and `claude_code` match `kiro` and `claude-code` (`canonicalPlatformName()` in `src/platforms/platform-names.ts`). The hook collector tags events and files breadcrumbs under the registered name. Each adapter's `isSupported()` compares the variable through `canonicalPlatformName()` itself, so an adapter matches another spelling whether or not it runs under `PlatformRegistry.detect()`, and detection leaves both variables as set. A name that matches no platform, such as an inherited `MCP_CLIENT=vscode`, is skipped, and detection falls through to `NEW_RELIC_AI_PLATFORM` and then the ambient signals.

---

## Claude Code (`claude-code`)

**Mechanism:** Native `PreToolUse`/`PostToolUse`/`PostToolUseFailure` hooks, installed by Preflight itself (`PostToolUseFailure` carries the failed call's error, so a failure is recorded when it happens, not as a timeout once its unpaired `PreToolUse` expires), plus six separate top-level settings.json hooks keys (not `PostToolUse` payload variants): `StopFailure`, which feeds `ApiFailureTracker` with model-API-call failures; `SessionStart`, which fires on every session but is only actionable when Claude Code reports resume-cost fields (`source: 'resume'`/`'fork'` with a prior response) — those feed `SessionResumeTracker`, surfaced in `nr_observe_get_cost_forecast`'s `resumeContext`; `InstructionsLoaded`, which feeds `InstructionDriftTracker` the exact moment a CLAUDE.md/`.claude/rules/*.md` file enters context — including session-start eager loads, which have no visible `Read` tool call at all; `PostModelSwitch`, which feeds `ModelUsageTracker` a discrete switch event (deliberate `/model` changes, and persistent automatic changes tagged `source: 'auto'`) — `PreModelSwitch` is intentionally not installed, since Preflight has no reason to block or confirm a switch; and `UserPromptSubmit`/`Stop`, which feed precise turn/task-boundary timestamps into `TurnTracker.finalizeTurnAt()`/`TaskDetector.startTaskIfNone()`/`TaskDetector.markBoundary()` — corroborating signals for the existing idle-gap heuristics, not replacements (`Stop` doesn't fire on a user interrupt, so the heuristics stay as the fallback). No prompt/response content is captured from either hook, only timestamp and session ID.

**Recorded:** `test/fixtures/platforms/claude-code/` holds nine headless runs of Claude Code 2.1.352 from a user-level `settings.json` that registers every hook event (read, edit and shell; write, glob and grep; a failed shell call and a missing file; an edit whose text is not in the file; an edit refused for approval; a subagent; an MCP call; a skill loaded with the `Skill` tool; a skill typed as `/greet`). `test/fixtures/platforms/README.md` lists what each payload holds. Where the recordings disagree with the collector:

- A shell call's exit code is never recorded. A successful `Bash` response has no `exitCode`, and a failing one arrives as `PostToolUseFailure` whose `error` begins `Exit code N`, which the collector does not read.
- A `Grep` response's `content` is one string and its counts are `numLines`/`numFiles`, so `grepResultLines` and `grepMatchCount` are never set.
- `PermissionRequest` carries no `tool_use_id`, so the event processor pairs it with the one open call in the same session that has the same tool and the same `tool_input`. A refused call is then recorded as `rejected` once its permission wait passes or the processor stops. The wait runs from the call's `PreToolUse`: 5 minutes, plus the tool's own long-running wait (11 minutes for a shell call, 30 for a subagent). When two open calls in a session have the same tool and input, the request pairs with neither, and the refused call is recorded as a `timeout`.
- An `Edit` response carries no `success`, `error` or `matched`, so `editSuccess`, `editError` and `editMatched` are never set. An edit whose text is not in the file fails validation before any hook runs, so no event reaches Preflight for it.
- An `Agent` response reports `status: "completed"`, not a `completed` boolean, so `agentCompleted` is never set. `agentResultLength` and `spawnedAgentId` are recorded.

**Detection (`isSupported()`):** any of `CLAUDECODE`, `CLAUDE_CODE_ENTRYPOINT`, or `CLAUDE_CODE_SESSION_ID` set (the vars current Claude Code actually sets in child process envs, and all three are in the recorded hook environment), or the legacy `CLAUDE_CODE`/`CLAUDE_CODE_VERSION`, or `MCP_CLIENT === 'claude-code'` in any spelling. An unrecognized `MCP_CLIENT` doesn't hide those signals. The list is the exported `CLAUDE_CODE_ENV_SIGNALS` const, shared with `collector-script.ts`'s hook-time platform stamping. Any process started from a Claude Code shell inherits these signals, so the collector stamps a hook `claude-code` only when `CLAUDE_CODE_SESSION_ID` is unset or equals the hook's `session_id`. Otherwise the hook files as `unattributed`.

**Skill identity:** A skill run carries the hash, origin and owner of the `SKILL.md` it loaded; [METRICS_TABLE.md](./METRICS_TABLE.md) § Skill runs has the rules. The owner comes from the frontmatter's `metadata.author`, a convention, not a field the [Agent Skills specification](https://agentskills.io/specification) defines: the spec's `metadata` is a string-to-string map for properties the spec does not define, and its own example uses `author`:

```yaml
---
name: deploy
description: Deploys the service.
metadata:
  author: Platform Team
---
```

**Setup:**

1. Run `npx preflight install`
2. This adds `PreToolUse`/`PostToolUse` hooks to `~/.claude/settings.json`
3. Restart Claude Code to activate the hooks
4. Add the MCP server to your `.mcp.json` configuration

**Notes:** The default, first-class platform. Tool names pass through unmapped (`mapToolName()` is identity).

---

## Cursor (`cursor`)

**Mechanism:** Cursor's own hooks system (`.cursor/hooks.json`), a local process protocol unrelated to MCP. Confirmed against Cursor's docs and a Cursor engineer's forum reply ([forum.cursor.com/t/cursor-cli-doesnt-send-all-events-defined-in-hooks/148316](https://forum.cursor.com/t/cursor-cli-doesnt-send-all-events-defined-in-hooks/148316)).

**Detection (`isSupported()`):** `CURSOR_SESSION_ID` set, or `CURSOR_TRACE_ID` set, or `MCP_CLIENT === 'cursor'`.

**Two distinct event vocabularies handled by `collector-script.ts`:**

1. Per-action hook events — `beforeShellExecution`, `afterShellExecution`, `beforeMCPExecution`, `afterMCPExecution`, `beforeReadFile`, `afterFileEdit` — carry no generic `tool_name` field; the collector derives the tool name from the event name itself. `CURSOR_TOOL_MAP` is never consulted for these.
2. Generic `preToolUse`/`postToolUse` events (confirmed to exist, payload only partially documented) — carry `tool_name` as one of `Shell`/`Read`/`Write`/`Task`/`MCP`. `MCP` is deliberately left unmapped (collapsing an arbitrary downstream MCP tool into the literal string "MCP" would discard information); it falls through to `'Unknown'` with the original name preserved.

**Self-reported tokens:** `afterMCPExecution` carries `conversation_id`, `mcp_server_name` (the server's key in `mcp.json`), `tool_input` and `result_json`. When the call is `nr_observe_report_tokens` to a server whose key contains `preflight` (or is exactly `nr-ai-observability`), and the reply accepted the report for the hook, the collector writes the report into that conversation's buffer, so it is saved to the chat that made the call. Every event from these Cursor-only hooks is stamped `cursor`, even when the hook inherits Claude Code's environment. A report recorded this way counts in the local budget, Model Usage and the live cost tile, but is not sent to New Relic.

**Session breadcrumbs:** only `sessionStart` and `sessionEnd` carry `session_id`, equal to `conversation_id`. Cursor also runs Claude Code's own `SessionStart` hook from `~/.claude/settings.json`. The collector files these breadcrumbs under `cursor`, known from the payload's `cursor_version` or the `CURSOR_VERSION` env, so they never reach the `unattributed` pool that unstamped engines read. A Claude Code hook whose session `CLAUDE_CODE_SESSION_ID` names stays under `claude-code` even when it inherits Cursor's env. No server reads the `cursor` breadcrumbs yet.

**Known gaps:** Cursor has no `afterReadFile` event (`beforeReadFile` is emitted as a completed read directly) and no `beforeFileEdit` event (`afterFileEdit` is post-only). `afterShellExecution` has no documented failure-outcome field, so success is reported unconditionally `true`. `afterMCPExecution` reports a failure when its `result_json`, the tool's response, has `isError: true`, as the MCP spec defines it. This has not been checked against a real Cursor run. A self-report sent to a server registered under any other key, or by a Cursor version that sends no `mcp_server_name`, is not recorded.

**Skill runs:** Not captured. No event this adapter handles carries a skill or rule name: the per-action events carry no tool name except the MCP tool's own, and the `preToolUse`/`postToolUse` names documented here (`Shell`, `Read`, `Write`, `Task`, `MCP`) include no skill tool. No Cursor payload that uses a skill or rule has been captured, so there is no tool-name map entry, and Preflight opens no skill run on Cursor. A Cursor conversation has no skill identity (hash, origin, owner) either, since identity reads Claude Code's skill directories only. To get a skill's outcome recorded, the agent calls `nr_observe_report_skill_outcome`. The hook docs this section was written against ([cursor.com/docs/agent/hooks](https://cursor.com/docs/agent/hooks)) now resolve to differently branded documentation that splits hooks by surface and lists Skills and Rules as separate customization features. Its event list was not read, so the events above and this section are unchecked against the current product.

**Pairing:** None of these events carries a `tool_use_id`, so the collector mints one at `beforeShellExecution` or `beforeMCPExecution` and hands it to the oldest open pre of the same tool at `afterShellExecution` or `afterMCPExecution`. A denied command or MCP call fires no `after*` event, so its pre is recorded as a timeout once its wait runs out (11 minutes for a shell command, 60 seconds otherwise). Until then, the next `after*` event of the same tool pairs with it, as the processor's own FIFO does for any call without an id. `beforeReadFile` and `afterFileEdit` have no pre to pair with.

**Sizes:** each tool call records the size of its input and output, in characters of the payload text. Shell calls count the `command` and the `output`, MCP calls the `tool_input` and the `result_json`, reads the `file_path` and the `content`, and edits the `edits`. `beforeReadFile` and `afterFileEdit` have no pre event, so the post event carries the input size. An `nr_observe_report_tokens` call that the hook records as a self-report carries no output size, so a size estimate cannot count its result on top of the report.

**Cost:** until a conversation's first exact token report, Preflight estimates each of its tool calls from these sizes, at about 4 characters per token, priced at the configured `model` (default `claude-sonnet-4-6`). Every process that drains the hook buffer estimates the calls it drains, Cursor's own `--stdio` engine and a `--local` dashboard alike. The estimate counts tool payloads only, not prompts or replies, so it undercounts. A self-report stops new estimates and keeps the earlier ones, since it covers one response. When another process records the report, a process stops estimating at its next save, so it can add estimates for up to one save interval (30 seconds by default) past the report. A process that cannot read the session store keeps estimating and reads it again at each save. The session file keeps the estimate in `byteEstimates`, apart from `exactTotals`.

**Setup:**

1. Register the Preflight MCP server for `nr_observe_*` tools: Cursor Settings → MCP → add server under a key that contains `preflight`, such as `newrelic-preflight` (no installer writes Cursor's `mcp.json`, so you register the key by hand), command `npx preflight --stdio`, env `NEW_RELIC_LICENSE_KEY`, `NEW_RELIC_ACCOUNT_ID`, `NR_AI_MODE=cloud`
2. Configure Cursor hooks so tool-call activity is captured — create `.cursor/hooks.json` (project) or `~/.cursor/hooks.json` (global):
   ```json
   {
     "version": 1,
     "hooks": {
       "beforeShellExecution": [{ "command": "preflight-collector" }],
       "afterShellExecution": [{ "command": "preflight-collector" }],
       "beforeMCPExecution": [{ "command": "preflight-collector" }],
       "afterMCPExecution": [{ "command": "preflight-collector" }],
       "beforeReadFile": [{ "command": "preflight-collector" }],
       "afterFileEdit": [{ "command": "preflight-collector" }]
     }
   }
   ```
3. Ensure `preflight-collector` is on `PATH` (`npm link`, or `npm install -g @newrelic/preflight`)
4. Restart Cursor

---

## Devin (`devin`)

**Status (vendor pages read 2026-12-22, Devin CLI and Devin Desktop runs recorded 2026-12-23 and 2026-12-24):** Windsurf is now Devin Desktop, so this adapter replaced the `windsurf` one. The [changelog](https://windsurf.com/changelog) is titled "Devin Desktop Changelog" and describes itself as release notes for "Devin Desktop (Windsurf)". The `devin` platform is `community` tier. Preflight no longer handles the Cascade hook events (`pre_read_code` and the rest): Devin Desktop 3.18.2 did not fire them, and its [Cascade (Legacy) page](https://docs.devin.ai/desktop/cascade) says "Devin Desktop no longer starts new Cascade conversations and no longer opens old ones".

**Mechanism:** Devin's hooks, documented at [docs.devin.ai/cli/extensibility/hooks/overview](https://docs.devin.ai/cli/extensibility/hooks/overview). The events are `PreToolUse`, `PostToolUse`, `PermissionRequest`, `UserPromptSubmit`, `Stop`, `PreCompact`, `PostCompaction`, `SessionStart`, `SessionTitle` and `SessionEnd` ([lifecycle hooks](https://docs.devin.ai/cli/extensibility/hooks/lifecycle-hooks)), and the page says the same events fire in the Devin CLI, Devin Desktop and cloud sessions. The shape is Claude Code's: `hook_event_name`, `session_id`, `prompt_id`, lowercase `tool_name`, `tool_input`, and on `PostToolUse` a `tool_response` of `{success, output, error}`. Project hooks live in `.devin/hooks.v1.json` (the object is the whole file) and user hooks under the `"hooks"` key of `~/.config/devin/config.json`. Devin also reads `.devin/config.json` and, while `read_config_from.claude` is on (the default), Claude Code files such as `~/.claude/settings.local.json`. The system `hooks.json` is read from `/Library/Application Support/Devin/` first, then the legacy `Windsurf` directory.

**Recorded: Devin CLI and Devin Desktop.** `test/fixtures/platforms/devin-cli/` holds five runs of Devin CLI 3000.18.2 (read, edit and shell; a failed shell call and a read of a missing file; a subagent; an MCP call; a failed edit and a rejected shell call) and `test/fixtures/platforms/devin-desktop/` six scenarios on Devin Desktop 3.18.2 in Devin Local chats (read, edit and shell; a missing-file read with a failing shell call; a subagent; an MCP call; a denied shell call; a failed edit), all from a `.devin/hooks.v1.json` file. Both send `SessionStart`, `UserPromptSubmit`, a `PreToolUse` and `PostToolUse` pair per call, and `Stop`. The CLI also sent `SessionEnd`; Desktop sent `SessionTitle`, and `SessionEnd` when a chat ends. A call's pre and post share a `tool_use_id`. The shell exit code appears only inside `tool_response.output` as `Exit code: N`. The hook process sees `DEVIN_PROJECT_DIR` and `DEVIN_TRACEPARENT` on the CLI, and on Desktop several more `DEVIN_*` names and `WINDSURF_CODEIUM_DIR`, `WINDSURF_EXT_HOST_PID`, `WINDSURF_HOST_API_SERVER_URL` and `WINDSURF_IDE_TYPE`, but never `WINDSURF_SESSION_ID` or `WINDSURF_CONTEXT_ID` (the `hookEnvNames` of the recordings). Checked by hand, not recorded, because the recorder keeps only names that match `KIRO|COPILOT|DEVIN|WINDSURF|MCP_CLIENT|NEW_RELIC_AI`: in a scrubbed environment a hook on both the CLI and Desktop also sees the Claude Code-compatible `CLAUDE_PROJECT_DIR` and none of Preflight's Claude Code signals; an MCP server Devin CLI starts sees only `DEVIN_TRACEPARENT`; and one Desktop starts sees `DEVIN_COMPUTER_USE_HELPER`, `DEVIN_FD_PATH`, `DEVIN_RG_PATH`, the `WINDSURF_*` names above and VS Code variables, but no `DEVIN_PROJECT_DIR`, `DEVIN_TRACEPARENT` or Claude Code signal. None of these identifies Devin to Preflight, so `MCP_CLIENT=devin` must be set in the server's own env, and without it the server falls to the generic adapter. Legacy Cascade hooks files (a workspace `.windsurf/hooks.json`, a user `~/.codeium/windsurf/hooks.json`, and the system `Windsurf` one) did not fire on Desktop 3.18.2.

**Detection (`isSupported()`):** `MCP_CLIENT === 'devin'`. The hook command carries the same stamp (Setup, step 3), which is what tags its events `devin`. Checked by hand on the CLI and Desktop in a scrubbed environment: the hook process sets none of the `CLAUDE_CODE_ENV_SIGNALS` (it sets `CLAUDE_PROJECT_DIR`, which Preflight does not treat as one). Devin launched from a Claude Code shell inherits them, so an unstamped command can be tagged `claude-code`.

**Legacy events.** The collector no longer reads the Cascade hook events (`pre_read_code`, `post_run_command`, `post_mcp_tool_use` and the rest), and a hook payload that sends `agent_action_name` or `trajectory_id` is no longer routed.

**Tool names:** the adapter maps Devin's documented names (`read`, `write`, `edit`, `apply_patch`, `grep`, `glob`, `exec`, `webfetch`, `run_subagent`) to Preflight's. Recorded: `read`, `edit`, `exec` and `run_subagent`, plus MCP tools as `mcp__<server>__<tool>` and Devin's own `mcp_list_tools`; the rest come from the vendor page and have not been seen in a payload. The other documented names (`notebook_read`, `notebook_edit`, `get_output`, `write_to_process`, `kill_shell`, `ask_user_question`, `todo_write`, `exit_plan_mode`, `skill`, `read_subagent`) stay unmapped on purpose, and MCP tools arrive as `mcp__<server>__<tool>`.

**Self-reported tokens:** none. Devin's hooks carry no token counts, and the adapter declares no `tokenReportHook`. The legacy `post_mcp_tool_use` event never arrives, and Devin's counterpart, `PostToolUse` for an `mcp__<server>__<tool>` call, arrives with the tool's output and no token counts. An agent can still call `nr_observe_report_tokens`, which records in process as on Claude Code and replaces the estimate.

**Cost:** each conversation is estimated from the sizes of its tool calls' input and output until a token report arrives, as for Cursor.

**Known gaps:** on the CLI, a shell call that needs approval and is rejected in non-interactive mode sends `PreToolUse` and `PermissionRequest` and no `PostToolUse`, and an edit whose `old_string` is not in the file sends `PreToolUse` and no `PostToolUse`. The event processor records the failed edit as a failed `timeout` call once its 60-second orphan wait passes or it stops. It records the denied call as a failed `rejected` call only when the `PermissionRequest` hook is registered (Setup, step 3), and then when it stops or after the 5-minute permission wait plus a shell call's own 11-minute wait, about 16 minutes. Without that hook the denied call is a `timeout` after the 11-minute wait. A read of a missing file sends `PreToolUse` and no `PostToolUse` at all, so the call stays pending. The event processor records it as a failed `Read` with `errorType: 'timeout'` and no duration, once its 60-second orphan wait passes or it stops, so the gap is the label and the missing duration, not a missing call. A shell command that exits 1 arrives with `tool_response.success: true` and the failure only as `Exit code: N` at the end of the output text; the collector reads that code and records the call as a failure by the same rule as Claude Code (exit 1 from `grep`, `diff` and `test` stays an answer). An MCP call arrives as `mcp__<server>__<tool>`, preceded by a `mcp_list_tools` call, and both are recorded under the names Devin sent. A subagent arrives as `run_subagent`, mapped to `Agent`, with the subagent's own calls between its `PreToolUse` and `PostToolUse` under the same session id. The collector reads `exec` like a `Bash` call: it keeps the command and its destructive and network classification. While `read_config_from.claude` is on (the default), Devin CLI also runs the hooks in a project `.claude/settings.json`, and nothing in their environment marks them as Claude Code's, so a Claude Code Preflight hook without the `MCP_CLIENT=devin` prefix records Devin's events with no platform stamp (checked by replay). A project with both a `.claude/settings.json` hook and `.devin/hooks.v1.json` runs both on every event on the CLI, with the same `tool_use_id`. Replayed per event, in the order Devin runs the two hooks, the buffer holds every event twice and each tool call becomes one record stamped `devin`. The boundary events (`session_start`, `user_prompt_submit`, `stop`) are also written twice; whether that doubles prompt or task counts was not checked. Setting `read_config_from.claude` to `false` in `.devin/config.json` stops the Claude hook firing on the CLI (checked on the CLI only: 0 of its events, 5 of the Devin hook's). On Desktop, the same scenarios send the same payloads with these differences: a read of a missing file does send a `PostToolUse`, with `tool_response.success: false`, where the CLI sends none; an MCP call and a shell call that asked for approval send `PermissionRequest` and then, once approved, a `PostToolUse`; and a denied shell call sends `PreToolUse` and `PermissionRequest` and no `PostToolUse`, as on the CLI. Calls that overlap pair by `tool_use_id`, which a test checks by swapping two posts. An edit whose text is not in the file sends `PreToolUse` and no `PostToolUse` on Desktop too. Desktop also ran the hooks of a project `.claude/settings.json` with the default `read_config_from`, with the same `tool_use_id` as the Devin hook, so each event reaches Preflight twice there as well (5 events from each hook for one read, checked by hand, not recorded). The `"hooks"` key of the user-level `~/.config/devin/config.json` was checked on the CLI and on Desktop 3.18.2 (in a new chat): with no project hooks file, a hook there ran for every event, with the same payloads and the `MCP_CLIENT=devin` prefix taking effect. The Linux and Windows system directories were not exercised.

**Setup:**

1. Register the MCP server in Devin with command `npx preflight --stdio` and env `NEW_RELIC_LICENSE_KEY`, `NEW_RELIC_ACCOUNT_ID`, `NR_AI_MODE=cloud`, `MCP_CLIENT=devin`
2. Calls to Preflight's own MCP tools are captured through the MCP connection
3. Built-in tool calls (read, edit, shell) require hooks. Create `.devin/hooks.v1.json` (or add a `"hooks"` key to `~/.config/devin/config.json`) and register `SessionStart`, `UserPromptSubmit`, `PreToolUse`, `PostToolUse`, `PermissionRequest` and `Stop`, each running `MCP_CLIENT=devin preflight-collector`. Without `PermissionRequest`, a call you deny is recorded as a `timeout`, not `rejected`. The prefix is required; a leading `VAR=value` was verified to take effect on Devin CLI 3000.18.2 and on Devin Desktop 3.18.2. If the project also has Claude Code hooks (a `.claude/settings.json`), set `read_config_from.claude` to `false` in `.devin/config.json` (checked on Devin CLI only), or Devin runs both hooks and every event is written twice.
4. See [docs.devin.ai/cli/extensibility/hooks/overview](https://docs.devin.ai/cli/extensibility/hooks/overview) for the full schema

---

## Zed (`zed`)

**Mechanism:** None for built-in tools. Zed's native agent has no hook/callback mechanism for tool-call interception — confirmed via [zed.dev/docs/ai/mcp.html](https://zed.dev/docs/ai/mcp.html): Zed supports only MCP's Tools and Prompts features, with no notification for host-side tool calls. As a Zed MCP "context server," Preflight can only receive calls Zed's agent makes to Preflight's own exposed tools.

**Detection (`isSupported()`):** `ZED_SESSION_ID` set, or `ZED_EXTENSION_API_VERSION` set, or `MCP_CLIENT === 'zed'`, or `ZED_ITEM_ID` set.

**Tool-map status:** `ZED_TOOL_MAP` (real built-in agent tool names from [zed.dev/docs/ai/tools.html](https://zed.dev/docs/ai/tools.html)) exists for correctness and any future hook capability — it is currently **unreachable**, since no Zed event reaches it. `diagnostics`, `copy_path`, `move_path`, `create_directory` are real Zed tools deliberately left unmapped.

**Workaround:** When Zed runs another already-supported platform (Claude Code, Cursor, etc.) as an [External Agent via the Agent Client Protocol](https://zed.dev/docs/ai/external-agents.html), that agent's own native hooks capture its tool calls independently of Zed.

**Setup:**

1. There is no hook mechanism for tool-call capture in Zed's native agent — Preflight only sees calls made to its own MCP tools.
2. To use Preflight as an MCP context server (for its own observability tools): Settings → AI → MCP Servers → Add Server:
   ```json
   {
     "context_servers": {
       "preflight": {
         "command": "npx",
         "args": ["preflight", "--stdio"],
         "env": {
           "NR_AI_MODE": "cloud",
           "NEW_RELIC_LICENSE_KEY": "<your-key>",
           "NEW_RELIC_ACCOUNT_ID": "<your-account-id>"
         }
       }
     }
   }
   ```
3. For full tool-call observability, run an already-supported platform as a Zed External Agent instead.

---

## Continue.dev (`continue`)

> **Deprecated.** [continue.dev](https://continue.dev) now reads "Continue has joined Cursor" and says Continue was acquired by Cursor, with the open-source codebase left available. The [upstream README](https://github.com/continuedev/continue#readme) says the `continuedev/continue` repository is no longer actively maintained and is read-only for all users, and describes 2.0.0 as the final release. The repository is not archived: a 2.1.0 prerelease followed 2.0.0 on 2026-06-19, and the newest commits (documentation only) are dated 2026-07-21. This adapter keeps working, with its detection, tool map and MCP-only capture unchanged, but gets no new work. `preflight doctor` and `preflight install` tell a detected Continue user so, using the adapter's `deprecationNotice`.

**Mechanism:** None for built-in tools. Continue's native agent (VS Code/JetBrains extension and CLI) has no `PreToolUse`/`PostToolUse`-style hook mechanism. Continue supports MCP only as a client.

**Detection (`isSupported()`):** `CONTINUE_SESSION_ID` set, or `CONTINUE_SERVER_HOST` set, or `MCP_CLIENT === 'continue'`, or `MCP_CLIENT_NAME === 'continue'`.

**Tool-map status:** `CONTINUE_TOOL_MAP` covers Continue's real built-in tool vocabulary (`read_file`, `edit_existing_file`, `run_terminal_command`, etc.) but, like Zed's map, is currently unreachable via any hook — it exists for the events that _would_ arrive if Continue ever exposed a callback.

**Setup:**

1. Continue cannot observe built-in tool calls the way Claude Code can — only calls Continue routes to its own MCP tools are visible.
2. Create `.continue/mcpServers/preflight.yaml`:
   ```yaml
   name: Preflight mcpServer
   version: 0.0.1
   schema: v1
   mcpServers:
     - name: preflight
       command: npx
       args: ['preflight', '--stdio']
       env:
         NR_AI_MODE: cloud
         NEW_RELIC_LICENSE_KEY: <your-key>
         NEW_RELIC_ACCOUNT_ID: <your-account-id>
   ```
3. Reload Continue.

**Note:** because the upstream README says the repository is no longer actively maintained and Continue has been acquired by Cursor, a deeper hook integration is unlikely to land upstream.

---

## Cline (`cline`)

**Mechanism:** None for built-in tools on Cline's VS Code/JetBrains extension — its own docs state Plugins/Hooks and Custom Tools are "not applicable on VSCode and JetBrains Extension for now" ([docs.cline.bot/customization/plugins](https://docs.cline.bot/customization/plugins), [docs.cline.bot/tools-reference/all-cline-tools](https://docs.cline.bot/tools-reference/all-cline-tools)) — only the Cline SDK, CLI, and Kanban support the `beforeTool`/`afterTool` lifecycle hooks documented at [docs.cline.bot/sdk/plugins](https://docs.cline.bot/sdk/plugins). Cline also does not forward ambient environment variables into an MCP server's subprocess automatically — only vars explicitly listed in that server's own `env` config block reach it. As a Cline MCP server, Preflight can only receive calls Cline's agent makes to Preflight's own exposed tools.

**Detection (`isSupported()`):** `MCP_CLIENT === 'cline'` or `NEW_RELIC_AI_PLATFORM === 'cline'` — explicit opt-in only, since no ambient env var is set on the MCP server process.

**Tool-map status:** `CLINE_TOOL_MAP` covers only `execute_command`, `read_file`, and `replace_in_file` — the three tool names [docs.cline.bot/tools-reference/all-cline-tools](https://docs.cline.bot/tools-reference/all-cline-tools) literally names in its "Legacy Tool Names vs Current Runtime Tools" section. It exists for correctness and any future hook capability — it is currently **unreachable**, since no Cline event reaches it. Other real or reported Cline tool names (`write_to_file`, `search_files`, `list_files`, `browser_action`, `use_mcp_tool`, `ask_followup_question`, `attempt_completion`, `new_task`, `plan_mode_respond`, etc.) are left unmapped rather than guessed at without a documented source.

**Setup:**

1. There is no hook mechanism for tool-call capture in Cline's VS Code/JetBrains extension — Preflight only sees calls made to its own MCP tools.
2. Extension: open the Cline panel → MCP Servers icon → Configure tab → "Configure MCP Servers", and add to `mcpServers`:
   ```json
   {
     "mcpServers": {
       "preflight": {
         "command": "npx",
         "args": ["preflight", "--stdio"],
         "env": {
           "MCP_CLIENT": "cline",
           "NR_AI_MODE": "cloud",
           "NEW_RELIC_LICENSE_KEY": "<your-key>",
           "NEW_RELIC_ACCOUNT_ID": "<your-account-id>"
         }
       }
     }
   }
   ```
3. CLI: edit `~/.cline/mcp.json` with the same shape, or run `cline mcp`.
4. Restart Cline / reload the extension.

---

## Amazon Q Developer CLI (`amazon-q`)

> **Deprecated.** The [upstream README](https://github.com/aws/amazon-q-developer-cli#readme) says the open source project is no longer actively maintained and takes critical security fixes only, and that Amazon Q Developer CLI is now Kiro CLI, which Preflight supports (see [Amazon Kiro](#amazon-kiro-kiro)). This adapter keeps working, with its detection, tool map and hook handling unchanged, but gets no new work. `preflight doctor` and `preflight install` tell a detected Amazon Q user to move to Kiro CLI, using the adapter's `deprecationNotice`.

**Mechanism:** A genuine hook mechanism — `agentSpawn`/`userPromptSubmit`/`preToolUse`/`postToolUse`/`stop`, configured per-agent. Once wired, Amazon Q's `preToolUse`/`postToolUse` events are handled by the same generic branches in `collector-script.ts` that Claude Code and Kiro use (identical `hook_event_name`/`tool_name`/`tool_input` field names). Also supports MCP as a client.

**Detection (`isSupported()`):** `AMAZON_Q_SESSION_ID` set, or `Q_DEVELOPER_SESSION` set, or `MCP_CLIENT === 'amazon-q'`, or `AWS_CODEWHISPERER_SESSION` set.

**Tool-map:** Amazon Q CLI has exactly 9 built-in tools; only 4 have a genuine Claude Code equivalent (`fs_read`→Read, `fs_write`→Write, `execute_bash`→Bash, `todo_list`→TaskCreate). `introspect`, `report_issue`, `knowledge`, `thinking`, and `use_aws` are deliberately left unmapped and fall through to `'Unknown'` with the original name preserved.

**File sizes:** a file Amazon Q creates with `fs_write` records its content length and line count, read from `file_text`. That field name comes from the open-source Amazon Q Developer CLI (`crates/chat-cli/src/cli/chat/tools/fs_write.rs`), not from a recorded payload. `str_replace`, `insert` and `append` record the file but no sizes.

**Known gap:** Amazon Q hook events carry no session identifier at all (unlike Claude Code, Kiro, Cursor, or Devin) — concurrent Amazon Q sessions on the same machine share a single unscoped buffer.

**Setup:**

1. Open your Amazon Q MCP config (`~/.aws/amazonq/mcp.json` or project-level `.amazonq/mcp.json`), add to `mcpServers`:
   ```json
   {
     "preflight": {
       "command": "npx",
       "args": ["preflight", "--stdio"],
       "env": {
         "NR_AI_MODE": "cloud",
         "NEW_RELIC_LICENSE_KEY": "<your-key>",
         "NEW_RELIC_ACCOUNT_ID": "<your-account-id>"
       }
     }
   }
   ```
2. Configure hooks in your agent config (`~/.aws/amazonq/cli-agents/<agent-name>.json` global, or `.amazonq/cli-agents/<agent-name>.json` workspace):
   ```json
   {
     "hooks": {
       "preToolUse": [{ "command": "preflight-collector" }],
       "postToolUse": [{ "command": "preflight-collector" }]
     }
   }
   ```
   See [aws.github.io/amazon-q-developer-cli/agent-format.html#hooks-field](https://aws.github.io/amazon-q-developer-cli/agent-format.html#hooks-field).
3. Restart Amazon Q Developer CLI (or start a new `q chat` session).

---

## Amazon Kiro (`kiro`)

**Mechanism:** MCP stdio protocol, plus real hook events — [kiro.dev/docs/hooks](https://kiro.dev/docs/hooks/) (the old `docs/cli/hooks` address now redirects there; trigger list in [Hook types](https://kiro.dev/docs/hooks/types/)). Kiro's docs describe the event name in lower-camelCase (`preToolUse`), but the Kiro IDE and Kiro CLI engine v3 recordings (`test/fixtures/platforms/kiro-ide`, `kiro-cli`) send **PascalCase** (`PreToolUse`/`PostToolUse`), same as Claude Code; only Kiro CLI engine v2 sends lower-camelCase. `collector-script.ts` matches case-insensitively, so both spellings work and neither needs a dedicated branch — but don't rely on the camelCase form being what actually arrives.

**Observed payload shape** (Kiro IDE recordings, `test/fixtures/platforms/kiro-ide`): top-level keys are `session_id`, `hook_event_name`, `cwd`, `tool_use_id`, `tool_name`, `tool_input`, and on the post event `tool_response` and `tool_response_details`. Some Kiro payloads carry no `tool_use_id` (Kiro CLI engine v2 and older engine v3 builds), so the collector mints one at the pre and hands it to the matching post (the oldest pre of the same tool that no post has taken and no engine has timed out, else the oldest timed-out one still inside its late-post window), rather than relying on an id echoed back by the platform. The Kiro IDE recordings from 1.7.43 onward carry a `tool_use_id` (`call_…`), the same on a call's pre and post, and the collector records the id the IDE sent.

**Skill runs (Kiro CLI 3.12.1, engine v3; captured live, macOS).** Kiro's [Agent Skills](https://kiro.dev/docs/skills/) (`.kiro/skills/<name>/SKILL.md`) are not powers or steering files, and a hook can see them: loading one fires `PreToolUse`/`PostToolUse` with `tool_name: "disclose_context"` and `tool_input: {"name": "<skill>"}`. A natural-language request, a `/<skill>` command and a subagent's load all look the same. The same tool also loads an auto-included steering file, with the same input shape. Only a skill's `PostToolUse` `tool_response` begins `Skill directory: `, so the collector keeps that yes/no (never the text, which is the skill's body) and the event processor records the call as a `Skill` call only then. A steering load stays `disclose_context`. A load Kiro rejects returns another string and opens no run. Recorded sessions: [`skill-and-steering-load`](../test/fixtures/platforms/kiro-cli/skill-and-steering-load.json) and [`skill-slash-command`](../test/fixtures/platforms/kiro-cli/skill-slash-command.json). The `skill-and-steering-load` prompt was run again on 3.13.0 and 3.14.0 and sent the same shape, with a `tooluse_…` id and `tool_response_details`; those runs were not committed.

- Kiro prompts never open a run from the `/<name>` text. A `/<name>` can be a skill, a manual steering file (`/<steering>` fires no tool event at all) or a built-in command, and the prompt cannot say which. The skill load's tool call is the signal.
- Kiro runs carry no skill identity (hash, origin, owner). Preflight finds a skill's file only in Claude Code's directories, and Kiro loads from `.kiro/skills` and `~/.kiro/skills`, so a same-named Claude skill would give the run the wrong hash.
- Recorded on engine v3 only (`kiro-cli chat --v3`). Engine v2 names its tools differently (`read`, `write`, `shell`) and was not recorded loading a skill, so a skill load on v2 is not counted.
- A [Power](https://kiro.dev/docs/powers/) (Kiro CLI 3.14.0, engine v3, and Kiro IDE 1.7.76) reads its skills and steering files through `kiro_powers`, with a `tool_use_id`. A skill read sends `tool_input: {"powerName", "action": "readSkill", "skillName"}` and its response also begins `Skill directory: `, so it is recorded as a `Skill` call named `<powerName>:<skillName>`, the form a Claude Code plugin skill takes. A steering read sends `action: "readSteering"` with a `steeringFile`, and its response begins `**Steering Guide: `; it stays `kiro_powers` and opens no run. No separate activation call was seen: the agent read the skill directly. Recorded sessions: [`kiro-cli/power-skill-and-steering-load`](../test/fixtures/platforms/kiro-cli/power-skill-and-steering-load.json) and [`kiro-ide/power-skill-and-steering-load`](../test/fixtures/platforms/kiro-ide/power-skill-and-steering-load.json), the same prompt with the same payloads.
- Steering files are rules, not skill runs, and are not counted. Use `nr_observe_report_skill_outcome` to report an outcome for one.
- Two loads that fire together send both pre-hooks before either post-hook and no call id, so Preflight pairs them by order and takes each name from its own post event.

**Detection (`isSupported()`):** `KIRO_SESSION_ID` set, or `KIRO_IDE` set, or `MCP_CLIENT === 'kiro'`, or `NEW_RELIC_AI_PLATFORM === 'kiro'`.

**Kiro CLI** (`kiro-cli`, recorded on 3.12.1, 3.13.0 and 3.14.0; engine v2 on 3.10.2 and 3.12.1) runs one of two agent engines, and their hook payloads differ. Headless, `--trust-all-tools` selects engine v3 and `--agent-engine v2` selects v2; interactive sessions default to v3. Engine v3 sends the IDE's shape above, with `PascalCase` event names, `read_file`, `fs_write`, `str_replace` and `execute_bash`, MCP tools named `mcp_<server>_<tool>` (preceded by a `tool_load` meta call), and subagents as `invoke_sub_agent`, which runs a nested `UserPromptSubmit` under the parent session id, and on 3.10.2 a nested `SessionStart` too (3.12.1 sends none). The processor drops those nested events while an `invoke_sub_agent` call is open, from its pre to its post, so the subagent's task does not count as a new user prompt or session. It still records the subagent's own tool calls. A call whose post never arrives stops suppressing after 30 minutes, and a `Stop` ends it at once. Engine v2's `subagent` sends no nested events. Engine v2 sends `camelCase` event names (`preToolUse`), a `tool_tags` array, and a `__tool_use_purpose` field in every `tool_input`. Its tools are `read` (an `operations` array), `write` (create and edit are both `write`, told apart by `tool_input.command`), `shell` and `subagent`, its MCP tools are `@<server>/<tool>`, and `tool_response` is `{items: [...]}`. The hook process Kiro CLI starts sees `KIRO_SESSION_ID` and other `KIRO_*` variables, so a hook command needs no `MCP_CLIENT=kiro` to be recognized, though the installer writes it anyway. Neither engine sends a failure hook: a failed read arrives as an ordinary post event. Engine v3 on 3.12.1 numbers its calls: every pre and post carries a `tool_use_id` (`call_…`), the same on the pre and post of a call, a nested subagent's calls included, and a post adds `tool_response_details` with `success`, which marks a failed read as a failure. Kiro IDE 1.7.61 sends `success: false` for every non-zero shell exit, a `grep` with no match included (`kiro-ide/shell-exit-codes`: exit 1 sends `false`, exit 0 `true`, exit 127 `false`). Engine v3 sends the same shape, so the collector applies one rule to both: for `execute_bash` it reads `tool_response_details.result.exit_code` instead of `success`, and treats exit 1 from `grep`, `diff`, `test` and the like as a success and any other non-zero exit as a failure. A failed read has no exit code and keeps `success`. Kiro CLI 3.13.0 sends the same on engine v3 (`kiro-cli/shell-exit-codes`): exit 1 from a `grep` with no match sends `success: false`, exit 0 `true`, exit 127 `false`, each with `result.exit_code`, so the rule gives the same outcomes there. Some calls carry a `tooluse_…` id instead of `call_…`, such as a skill load the model requests in prose. The engine v2 recordings (3.10.2, and `write-edit-list` on 3.12.1) carry neither, so the collector mints an id and a failed read counts as a success. Engine v2 was re-checked on 3.12.1 and still sends no id and no `tool_response_details`. The recordings are in [`test/fixtures/platforms/`](../test/fixtures/platforms/README.md).

**Known gap — detection needs an explicit opt-in in practice.** Checked on Kiro IDE 1.7.76 (macOS) with a Power whose MCP server recorded its own environment: Kiro starts the server with the environment Kiro was launched with, plus `PLUGIN_ROOT` and `PLUGIN_DATA`. The only Kiro-specific variable in it is `KIRO_TRUST_CLASSIFIER_MODE`; `KIRO_SESSION_ID`, which Kiro does set for hook commands, is absent, as are `KIRO_IDE`, `MCP_CLIENT` and `NEW_RELIC_AI_PLATFORM` unless `mcp.json` declares them. An earlier install, checked the same way, showed no Kiro-specific variable at all. So the first three signals above never fire on their own and detection falls through to the generic MCP adapter, which records `platform: "generic-mcp"` and leaves tool names unmapped — quietly zeroing every metric keyed on a normalized name while the raw tool-call count still looks right. Set `NEW_RELIC_AI_PLATFORM: "kiro"` in the MCP server's `env` to force it; [`kiro-power/mcp.json`](../kiro-power/mcp.json) does this, and [KIRO_POWER.md](./KIRO_POWER.md) explains why.

**Tool-map:** `tool_name` may arrive as either a tool's canonical name (`fs_read`) or a documented alias (`read`) — both forms are covered in `KIRO_TOOL_MAP`. Some entries (`fsRead`, `fsCreate`, etc.) have no confirmed source in Kiro's public docs and are kept as best-effort coverage for IDE-surface tool names — don't remove them without positive evidence they're wrong. Entries marked `// OBSERVED` are different: they were captured from an earlier Kiro install's session records (`read_file` and `str_replace` also appear in the Kiro IDE recordings), and they are snake_case (`read_file`, `read_files`, `str_replace`, `list_directory`, `grep_search`, `web_fetch`) where the map had previously only guessed camelCase — treat those spellings as authoritative. Kiro's own meta tools (`kiro_powers` and `disclose_context`, which load steering files as well as skills, `update_session_information` and `createHook`) are intentionally left unmapped, with a confirmed skill load from either recorded as `Skill`, since mapping them to a file verb would inflate file metrics with activity that never touched a file.

**`tool_input` field names differ from Claude Code's** — seen in the Kiro IDE recordings (`read_file`, `str_replace`), an earlier install (`kiro_powers`) and the Kiro CLI recordings (`kiro_powers`), so these are facts rather than inferences:

| Tool          | `tool_input`                                                                    | Note                                                                              |
| ------------- | ------------------------------------------------------------------------------- | --------------------------------------------------------------------------------- |
| `read_file`   | `{path, offset, limit}`                                                         | file key is `path`, not `file_path`; `offset`/`limit` arrive as `null` when unset |
| `str_replace` | `{path, oldStr, newStr, replace_all}`                                           | `oldStr`/`newStr`, not `old_string`/`new_string`                                  |
| `kiro_powers` | `{action, powerName, serverName, toolName, arguments, steeringFile, skillName}` | meta tool, no file                                                                |

`collector-script.ts` has explicit `read_file` and `str_replace` cases for this, which is what makes `unique_files_read` / `unique_files_modified` non-zero on Kiro. They are separate cases rather than a generic `path` → `file_path` promotion because Grep/Glob also send `path`, where it means a search root — promoting that would misreport searches as file access on every platform. Also note Kiro's `path` is **sometimes workspace-relative and sometimes absolute** — both forms were observed in the same session (a relative path from `str_replace`, a full `/Users/...` path from `read_file`). Don't assume either; anything comparing paths across calls has to normalize first, or the same file counts twice.

**Shell commands:** the collector reads `tool_input.command` on `execute_bash` (engine v3) and `shell` (engine v2), so a Kiro shell call is classified as destructive or network-reaching and counted in `bash_calls_by_category` the way Claude Code's `Bash` is. Only `command` is read; the background-run field is `run_in_background` on some versions and `start_in_background` on others. Kiro's shell result carries no top-level `exitCode`, so the collector reads `tool_response_details.result.exit_code` (engine v3) and records it as the call's `exitCode`.

**Remaining gap:** `read_files`, `list_directory` and any write/delete tool map correctly for counting, but contribute no structured metadata until their input shapes are observed. `grep_search` keeps a `pattern` and `path` when its input names them, as Qwen Code's does; Kiro's input for it has not been recorded.

**Subagent calls.** The collector keeps agent metadata for both subagent tools. Engine v3 `invoke_sub_agent` records `name`, the length of `prompt` as `promptLength`, and `explanation` as `description`; engine v2 `subagent` records the length of `task` as `promptLength` and `__tool_use_purpose` as `description`, with no `name` because v2 sends none. Neither engine sends a `description`, so the statement of purpose stands in for it (redacted like a shell description). The prompt and task text, `contextFiles` and `stages` are not kept in the metadata, and the full `tool_input` is stored only when content recording (`NEW_RELIC_AI_MCP_RECORD_CONTENT=true`) is on. The output side records nothing: Kiro answers with a plain string (v3) or `{items: [{Text}]}` (v2), neither of which carries the completed, interrupted or result fields the Claude Code branch reads.

**Setup:**

1. Open your Kiro MCP config (`~/.kiro/settings/mcp.json` user-level, or `.kiro/settings/mcp.json` workspace-level), add to `mcpServers`:
   ```json
   {
     "preflight": {
       "command": "npx",
       "args": ["preflight", "--stdio"],
       "env": {
         "NR_AI_MODE": "cloud",
         "NEW_RELIC_LICENSE_KEY": "<your-key>",
         "NEW_RELIC_ACCOUNT_ID": "<your-account-id>",
         "NEW_RELIC_AI_PLATFORM": "kiro"
       }
     }
   }
   ```
   `NEW_RELIC_AI_PLATFORM: "kiro"` is required here, not optional — see the
   "Known gap" note above: none of the 16 env vars Kiro passes this
   subprocess are Kiro-specific, so without this forced stamp, detection
   falls through to `generic-mcp` and every normalized-name metric reports
   zero while the raw tool-call count still looks fine.
2. Confirm `preflight-collector` resolves on `PATH` (`command -v preflight-collector`, or `npm install -g @newrelic/preflight`). Do this before step 3: Kiro treats `PreToolUse` as a blocking trigger, so a hook command missing from `PATH` blocks every tool call in the session.
3. From your project directory, run `preflight install --kiro`. It writes `.kiro/hooks/preflight-observability.json` (hooks are workspace-scoped, so repeat it in each project), keeps any other hooks already in the file, and refuses to run if `preflight-collector` is not on `PATH`. `preflight uninstall --kiro` removes Preflight's entries from the same file. To write the file by hand instead, use:
   ```json
   {
     "version": "v1",
     "hooks": [
       {
         "name": "Preflight: pre tool call",
         "trigger": "PreToolUse",
         "action": { "type": "command", "command": "MCP_CLIENT=kiro preflight-collector" },
         "timeout": 10
       },
       {
         "name": "Preflight: post tool call",
         "trigger": "PostToolUse",
         "action": { "type": "command", "command": "MCP_CLIENT=kiro preflight-collector" },
         "timeout": 10
       }
     ]
   }
   ```
   An `MCP_CLIENT` prefix naming Kiro is required. Any case or punctuation works (`MCP_CLIENT=Kiro` too), and events are tagged `kiro`. Kiro runs the hook command as a separate process from the MCP server, so it never sees the `NEW_RELIC_AI_PLATFORM` value from `mcp.json`. [KIRO_POWER.md](./KIRO_POWER.md#enable-automatic-tool-call-capture) explains the reasoning in full.
4. Restart Kiro (or reconnect MCP servers from the Kiro MCP panel).

Without step 3, Kiro is observed through Preflight's own MCP tools only (`mcp-tools-only` visibility), and `nr_observe_health` still succeeds.

Alternatively, install Preflight as a [Kiro Power](./KIRO_POWER.md). It provisions the same MCP server without manually editing `mcp.json`, and its `setup` skill walks through the same hook file.

---

## Factory Droid (`droid`)

**Mechanism:** Native `hooks.json` hook system (`~/.factory/hooks.json` user scope, `.factory/hooks.json` project scope, or an org-managed policy) — [docs.factory.ai/reference/hooks-reference](https://docs.factory.ai/reference/hooks-reference). Droid's `PreToolUse`/`PostToolUse` events send `hook_event_name`, `tool_name`, `tool_input`/`tool_response` in the same shape Claude Code, Kiro, and Amazon Q use, so they're handled by the same generic branches in `collector-script.ts` — no platform-specific parsing was needed. Also supports MCP as a client independently of the hooks system.

**Detection (`isSupported()`):** `MCP_CLIENT === 'droid'`, or `NEW_RELIC_AI_PLATFORM === 'droid'`. Unlike Cursor/Kiro, Factory's documentation names no ambient environment variable for a Droid-spawned MCP server process (`FACTORY_PROJECT_DIR` is scoped to hook _command_ subprocesses only) — detection is explicit-opt-in only; don't invent one.

**Tool-map:** Droid's documented `PreToolUse`/`PostToolUse` matchers are `Task`, `Execute`, `Glob`, `Grep`, `Read`, `Edit`, `Create`, `FetchUrl`, `WebSearch`. `Read`, `Glob`, `Grep`, `Edit` already match Preflight's canonical vocabulary and are listed as explicit identity entries in `DROID_TOOL_MAP` (there is no pass-through fallback). `Task`→Agent, `Execute`→Bash, `Create`→Write, `FetchUrl`→WebFetch, `WebSearch`→WebSearch.

**Known gap:** `collector-script.ts`'s per-tool metadata extractors (`extractInputMeta`/`extractOutputMeta`) switch on the raw, unmapped tool name written into the buffer — so Droid's `Create`/`Execute`/`Task` calls don't get the extra structured fields (content length, command classification, etc.) that `Write`/`Bash`/`Agent` get for Claude Code. `Read`/`Glob`/`Grep`/`Edit` (matching exactly) are unaffected. Kiro shared this gap until explicit cases were added for its tool names — see the Kiro section.

**Setup:**

1. Add a `PreToolUse`/`PostToolUse` hook pair matching all tools to `hooks.json` (`~/.factory/hooks.json` or `.factory/hooks.json`):
   ```json
   {
     "hooks": {
       "PreToolUse": [
         {
           "matcher": "*",
           "hooks": [{ "type": "command", "command": "MCP_CLIENT=droid preflight-collector" }]
         }
       ],
       "PostToolUse": [
         {
           "matcher": "*",
           "hooks": [{ "type": "command", "command": "MCP_CLIENT=droid preflight-collector" }]
         }
       ]
     }
   }
   ```
   The `MCP_CLIENT=droid` prefix is required. Hook commands run as a separate process from the MCP server and never see the env set by `mcp add`, so an unstamped command files its breadcrumbs under `unattributed`, which this engine's server never reads, so the server never finds the hook's session. Installs set up before v1.76.0 lack the stamp and must re-run this setup. Until they do, the server logs one warning and `nr_observe_health` reports `hook_engine_stamp: "missing"` with a `hook_setup_hint`, once it sees an unstamped breadcrumb from one of its own parent processes. On Windows the `VAR=value` prefix is not valid in `cmd.exe` or PowerShell, so use `"command": "cmd /c \"set MCP_CLIENT=droid&& preflight-collector\""` (no space before `&&`, or the space becomes part of the value).
2. Ensure `preflight-collector` is on `PATH` (`npm link`, or `npm install -g @newrelic/preflight`)
3. Register the Preflight MCP server:
   ```
   droid mcp add preflight "npx preflight --stdio" \
     --env MCP_CLIENT=droid \
     --env NR_AI_MODE=cloud \
     --env NEW_RELIC_LICENSE_KEY=<your-key> \
     --env NEW_RELIC_ACCOUNT_ID=<your-account-id>
   ```
4. Restart Droid

---

## Google Gemini CLI (`gemini-cli`)

**Mechanism:** Native `BeforeTool`/`AfterTool` hooks configured in `settings.json` (`.gemini/settings.json` project scope, `~/.gemini/settings.json` user scope, or `/etc/gemini-cli/settings.json` system scope) — [github.com/google-gemini/gemini-cli/blob/main/docs/hooks/reference.md](https://github.com/google-gemini/gemini-cli/blob/main/docs/hooks/reference.md). Gemini CLI's event _names_ don't match Claude Code's (`BeforeTool`/`AfterTool`, not `PreToolUse`/`PostToolUse`), so `collector-script.ts` has dedicated branches for them — but the _fields_ inside those events (`tool_name`, `tool_input`, `tool_response`, `session_id`, `transcript_path`, `cwd`) match Claude Code's shape exactly, so those branches reuse the same field-extraction helpers. Also supports MCP as a client independently of the hooks system.

**Detection (`isSupported()`):** `MCP_CLIENT === 'gemini-cli'`, or `NEW_RELIC_AI_PLATFORM === 'gemini-cli'`. Like Droid, Gemini CLI's documentation names real environment variables for hook _command_ subprocesses (`GEMINI_PROJECT_DIR`, `GEMINI_SESSION_ID`, `GEMINI_CWD`, `GEMINI_PLANS_DIR` — [docs/hooks/index.md](https://github.com/google-gemini/gemini-cli/blob/main/docs/hooks/index.md)) but none confirmed for the MCP-server subprocess itself ([docs/tools/mcp-server.md](https://github.com/google-gemini/gemini-cli/blob/main/docs/tools/mcp-server.md)'s environment-sanitization section documents only explicit `env` overrides) — detection is explicit-opt-in only.

**Success/failure signal:** Unlike Kiro/Amazon Q's `tool_response.success` boolean, Gemini CLI's `AfterTool` event has no `success` field at all — failure is signaled by the presence of `tool_response.error`. `collector-script.ts`'s `aftertool` branch derives `success` from that field's presence rather than reusing the `posttooluse` branch's boolean lookup.

**Pairing:** `BeforeTool`/`AfterTool` carry no `tool_use_id`, so the collector mints one at `BeforeTool` and hands it to the oldest open pre of the same tool at `AfterTool`.

**Stdout contract:** Gemini CLI requires hook stdout to be either empty (treated as a parse failure that falls back to "Allow" with a warning) or valid JSON — every one of its own example hooks prints `{}` before exiting 0, even for pure side-effect hooks ([docs/hooks/index.md](https://github.com/google-gemini/gemini-cli/blob/main/docs/hooks/index.md)'s "Strict JSON requirements"). `collector-script.ts` writes `{}\n` to stdout after processing a hook, gated to Gemini CLI only (`isSupported()`'s same env check) — no other platform's collector behavior changes.

**Tool-map:** Gemini CLI's documented built-in tools ([docs/tools/file-system.md](https://github.com/google-gemini/gemini-cli/blob/main/docs/tools/file-system.md), [docs/tools/shell.md](https://github.com/google-gemini/gemini-cli/blob/main/docs/tools/shell.md), [docs/tools/web-search.md](https://github.com/google-gemini/gemini-cli/blob/main/docs/tools/web-search.md), [docs/tools/web-fetch.md](https://github.com/google-gemini/gemini-cli/blob/main/docs/tools/web-fetch.md)): `read_file`→Read, `write_file`→Write, `replace`→Edit (Gemini CLI's edit tool is named `replace`, not `edit`), `run_shell_command`→Bash, `glob`→Glob, `grep_search`→Grep, `google_web_search`→WebSearch, `web_fetch`→WebFetch. `list_directory` has no Claude Code equivalent and is deliberately left unmapped, falling through to `'Unknown'` with the original name preserved. There is no Task/Agent-equivalent subagent-dispatch tool anywhere in Gemini CLI's built-in tool set.

**Known gaps:** `collector-script.ts`'s per-tool metadata extractors (`extractInputMeta`/`extractOutputMeta`) switch on the raw, unmapped tool name — so Gemini CLI's `replace` calls don't get the old/new string lengths Edit gets for Claude Code, and no Gemini call gets output fields such as exit codes. `run_shell_command`, `write_file` and `grep_search` share Qwen Code's tool ids and, per the [shell](https://github.com/google-gemini/gemini-cli/blob/main/docs/tools/shell.md) and [file system](https://github.com/google-gemini/gemini-cli/blob/main/docs/tools/file-system.md) tool references, the same `command`, `file_path`/`content` and `pattern`/`path` arguments, so they keep the command (with its destructive and network classification), the content line count, and the pattern and path. In particular, `run_shell_command`'s exit code and output live inside `tool_response.llmContent`, whose internal structure isn't part of Gemini CLI's documented public contract, so no attempt is made to parse it.

**Setup:**

1. Add a `BeforeTool`/`AfterTool` hook pair matching all tools to `settings.json` (`~/.gemini/settings.json` user scope or `.gemini/settings.json` project scope):
   ```json
   {
     "hooks": {
       "BeforeTool": [
         {
           "matcher": "*",
           "hooks": [{ "type": "command", "command": "MCP_CLIENT=gemini-cli preflight-collector" }]
         }
       ],
       "AfterTool": [
         {
           "matcher": "*",
           "hooks": [{ "type": "command", "command": "MCP_CLIENT=gemini-cli preflight-collector" }]
         }
       ]
     }
   }
   ```
   The `MCP_CLIENT=gemini-cli` prefix is required. Hook commands run as a separate process from the MCP server and never see the env set by `mcp add`, so an unstamped command files its breadcrumbs under `unattributed`, which this engine's server never reads, so the server never finds the hook's session. Installs set up before v1.76.0 lack the stamp and must re-run this setup. Until they do, the server logs one warning and `nr_observe_health` reports `hook_engine_stamp: "missing"` with a `hook_setup_hint`, once it sees an unstamped breadcrumb from one of its own parent processes. On Windows the `VAR=value` prefix is not valid in `cmd.exe` or PowerShell, so use `"command": "cmd /c \"set MCP_CLIENT=gemini-cli&& preflight-collector\""` (no space before `&&`, or the space becomes part of the value).
2. Ensure `preflight-collector` is on `PATH` (`npm link`, or `npm install -g @newrelic/preflight`)
3. Register the Preflight MCP server:
   ```
   gemini mcp add preflight "npx preflight --stdio" \
     -e MCP_CLIENT=gemini-cli \
     -e NR_AI_MODE=cloud \
     -e NEW_RELIC_LICENSE_KEY=<your-key> \
     -e NEW_RELIC_ACCOUNT_ID=<your-account-id>
   ```
4. Restart Gemini CLI

---

## Qwen Code (`qwen-code`)

**Mechanism:** Qwen Code's command hooks, under the `hooks` key of `settings.json` ([hooks](https://qwenlm.github.io/qwen-code-docs/en/users/features/hooks/), checked against the copy bundled with Qwen Code 0.31.1): each event maps to a list of `{matcher, hooks: [{type: "command", command, timeout}]}`, and the payload arrives on stdin. Qwen Code is a fork of Gemini CLI, but its hooks are not Gemini's: the event names are Claude Code's (`PreToolUse`, `PostToolUse`, `PostToolUseFailure`, `UserPromptSubmit`, `SessionStart`, `SessionEnd`, `Stop` and more), and so are the fields (`hook_event_name`, `session_id`, `tool_name`, `tool_input`, `tool_use_id`, `tool_response`). Only the tool names are Gemini-style. So the uniform Claude Code path parses it, with only the Qwen-specific reads listed under Collector below, and no `{}` on stdout (the collector prints nothing for Qwen, which matters because Qwen adds plain stdout to the model's context on some events). User hooks live in `~/.qwen/settings.json` (or `$QWEN_HOME/settings.json`).

**Recorded:** `test/fixtures/platforms/qwen-code/` holds nine runs of Qwen Code 0.31.1 (read, edit and shell; write, glob and grep; a failed shell call and a missing file; two failed edits; a background subagent; an MCP call; a write refused in the default mode; an interactive session closed with `/quit`), all from a user-level `settings.json`. `test/fixtures/platforms/README.md` lists what each payload holds. The hook process sees `QWEN_CODE_CLI`, `QWEN_CODE_SESSION_ID` and other `QWEN_CODE_*` names, plus `QWEN_PROJECT_DIR`, `CLAUDE_PROJECT_DIR` and `GEMINI_PROJECT_DIR` (the documented project-dir names, set for every command hook). Checked by hand, not recorded: an MCP server Qwen starts sees `QWEN_CODE_CLI` and `QWEN_CODE_SESSION_ID` and neither project-dir name; and a project `.claude/settings.json` hook did not fire, even in a trusted folder where a project `.qwen/settings.json` hook did, so Claude Code hooks are not run twice.

**Detection (`isSupported()`):** `MCP_CLIENT` or `NEW_RELIC_AI_PLATFORM` naming `qwen-code`, or `QWEN_CODE_CLI` set. `QWEN_CODE_CLI` was recorded in the hook environment and seen by hand in the MCP server's (Recorded, above); the project-dir names were not used, because Qwen sets Claude Code's and Gemini CLI's too. Neither of those adapters claims a Qwen hook: `CLAUDE_PROJECT_DIR` is not one of the `CLAUDE_CODE_ENV_SIGNALS`, and Gemini CLI detects only on `MCP_CLIENT` or `NEW_RELIC_AI_PLATFORM` (a registry test sets every env name a recorded Qwen hook saw and gets `qwen-code`). Everything started from Qwen's shell inherits `QWEN_CODE_CLI`, so the adapter registers last before the generic fallback and the ambient signal claims only what no other engine does (Pi started from Qwen's shell stays `pi`). Checked by hand, not recorded: with no `MCP_CLIENT` on the MCP server, a live Qwen 0.31.1 session was detected as `qwen-code` from `QWEN_CODE_CLI` and its session persisted as `qwen-code`. The hook side does not read `QWEN_CODE_CLI`: like every engine but Claude Code, the collector stamps a hook only from `MCP_CLIENT`, so each hook sets `MCP_CLIENT=qwen-code` (Setup, step 2). Qwen started from a Claude Code or Cursor terminal inherits that engine's signals, which register earlier, so set `MCP_CLIENT=qwen-code` on the MCP server as well.

**Tool names:** sourced from the settings reference's tool-name alias table ([settings](https://qwenlm.github.io/qwen-code-docs/en/users/configuration/settings/)), which pairs each Claude Code name with Qwen's tool id: `read_file`→Read, `write_file`→Write, `edit`→Edit, `run_shell_command`→Bash, `glob`→Glob, `grep_search`→Grep, `web_fetch`→WebFetch, and `task`→Agent. The subagent tool was recorded as `agent`, not `task`, so both map to Agent. Recorded: `read_file`, `write_file`, `edit`, `run_shell_command`, `glob`, `grep_search`, `agent`, an MCP tool as `mcp__<server>__<tool>`, and Qwen's `tool_search`, which loads a deferred tool before its first call. Left unmapped on purpose, so the Qwen name is recorded: `list_directory`, `notebook_edit`, `skill`, `lsp`, `todo_write`, `ask_user_question` and the `tool_search`/`tool_call` bridge.

**Self-reported tokens:** none. `Stop` carries `input_tokens`, `context_usage` and `context_limit`, but `input_tokens` is the last request's context size (`context_usage` times `context_limit` in every recording), not a running total, and there are no output tokens, so the adapter declares no `tokenReportHook`. An agent can still call `nr_observe_report_tokens`.

**Cost:** each conversation is estimated from the sizes of its tool calls' input and output until a token report arrives, as for Cursor and Devin. The memory-agent calls the collector discards (Collector, below) are left out of that estimate, so the tokens Qwen spends on them are not shown anywhere.

**Collector (checked by replaying the recordings through the shipped hook with `MCP_CLIENT=qwen-code`):**

- The collector keeps the input metadata of Qwen's raw tool ids under the cases of the tools they map to: a `run_shell_command` call's command, with its destructive and network classification, a `write_file` call's content line count, a `grep_search` call's pattern and path, and an `agent` call's description and subagent type.
- A failed call arrives as `PostToolUseFailure` with an `error` string and no `tool_response`, and is recorded as a failure. A shell call's exit code appears only as an `Exit Code: N` line, in `tool_response.llmContent` after a success and in `error` after a failure, and the collector reads it from either. Qwen applies Claude Code's rule itself. In the recordings, `ls` exiting 1 arrives as `PostToolUseFailure`. Checked by hand on 0.31.1, not recorded: exit 1 from `grep`, `diff` and `test` arrives as a `PostToolUse`, and `exit 3` as `PostToolUseFailure`.
- After a turn's `Stop`, Qwen's auto-memory task can make its own `glob`, `grep_search` and `read_file` calls under the same session, with no `agent_id`. Only their `prompt_id`, `<session>#<agent>-<8 hex>#<n>`, sets them apart, and the collector discards, without writing it anywhere, a call whose agent is one of Qwen 0.31.1's five memory agents (`managed-auto-memory-dreamer`, `-extractor` and `-remember`, `managed-memory-metadata-migrator` and `managed-user-memory-dreamer`). Only the dreamer was recorded; the other names come from the `runForkedAgent` calls in Qwen's npm package. The recording has a second `Stop`, carrying the user's `prompt_id`, between the dreamer's calls; it is written like any other `Stop`.

**Known gaps:**

- A call refused for approval (a headless write nobody can approve) sends `PreToolUse` and nothing else, with no `PermissionRequest`, so it is recorded as a failed `timeout` call once its wait passes. A refused `write_file` still lands in the session's `filesModified`, though the file was never written, and so does a failed `edit`: the rollup adds a Write or Edit path whatever the call's outcome, on every platform. One `agent` call in the subagent recording also got a `PreToolUse` and no post event, and is recorded the same way. Headless runs never show an approval dialog, so `PermissionRequest` and `PermissionDenied` were never seen, and the setup does not register them: the collector drops a `PermissionDenied` without a `tool_use_id` and a `PermissionRequest` with neither a `tool_use_id` nor a `tool_input`, and the hooks page lists one for `PermissionDenied` but not for `PermissionRequest`.
- A subagent runs in the background: the `agent` call's `PostToolUse` arrives right after `SubagentStart`, before the subagent's own calls, which share the parent's `session_id` and add an `agent_id`. The collector records none of the `Subagent*` events.
- `web_fetch` and the unmapped tools keep no input metadata beyond a `file_path`.
- `SessionEnd` fired only in an interactive session, never with `qwen -p`, and the collector does not write it.
- Hooks in a project `.qwen/settings.json` ran only once the folder was trusted, even with `--yolo` (the hooks page says a non-interactive YOLO run loads them as approved; 0.31.1 printed that the folder was not trusted and skipped them). Not exercised: the interactive approval of project hooks, Linux and Windows settings locations, `qwen serve` and ACP modes.

**Setup:**

1. Register the Preflight MCP server (`qwen mcp add` writes the user `settings.json`; [MCP servers](https://qwenlm.github.io/qwen-code-docs/en/users/features/mcp/)):
   ```
   qwen mcp add preflight -e MCP_CLIENT=qwen-code -e NR_AI_MODE=cloud \
     -e NEW_RELIC_LICENSE_KEY=<your-key> -e NEW_RELIC_ACCOUNT_ID=<your-account-id> \
     npx preflight --stdio
   ```
2. Built-in tool calls require hooks. Add a `hooks` key to `~/.qwen/settings.json` registering `SessionStart`, `UserPromptSubmit`, `PreToolUse`, `PostToolUse`, `PostToolUseFailure` and `Stop`, each as:
   ```json
   [
     {
       "matcher": "",
       "hooks": [
         {
           "type": "command",
           "command": "preflight-collector",
           "env": { "MCP_CLIENT": "qwen-code" }
         }
       ]
     }
   ]
   ```
   The `MCP_CLIENT=qwen-code` stamp is required: hook commands run apart from the MCP server, and the stamp is what tags their events `qwen-code`. The setup sets it through the hook's own `env` field (documented in the hooks page's command-hook fields) rather than a `MCP_CLIENT=qwen-code preflight-collector` prefix, so the command needs no shell syntax. Checked by hand, not recorded, on 0.31.1 on macOS: both the `env` field and a leading `VAR=value` stamped a live session's hooks `qwen-code`. Windows was not exercised. Without `PostToolUseFailure`, a failed call is recorded as a `timeout` instead of a failure. A project `.qwen/settings.json` works too, but its hooks run only after you approve them in an interactive session or trust the folder.
3. Ensure `preflight-collector` is on `PATH` (`npm install -g @newrelic/preflight`)
4. Restart Qwen Code

---

## OpenAI Codex (`codex`)

**Mechanism:** Native `hooks.json` lifecycle-hooks system (`~/.codex/hooks.json` user scope, `<repo>/.codex/hooks.json` project scope, or inline `[hooks]` tables in `config.toml`) — [developers.openai.com/codex/hooks](https://developers.openai.com/codex/hooks). Codex's `PreToolUse`/`PostToolUse` events send `hook_event_name`, `tool_name`, `tool_input`/`tool_response`, `session_id`, `cwd`, `transcript_path`, `tool_use_id`, `permission_mode` in the same shape Claude Code uses (Kiro, Amazon Q, and Droid share its field names, but Kiro sends no `tool_use_id`), so they're handled by the same generic branches in `collector-script.ts` — no platform-specific parsing was needed. Also supports MCP as a client independently of the hooks system ([developers.openai.com/codex/extend/mcp](https://developers.openai.com/codex/extend/mcp)). Non-managed hooks (anything outside a system/MDM/`requirements.toml`-managed source) require one-time review and trust via `/hooks` in the Codex CLI before they run.

**Detection (`isSupported()`):** `MCP_CLIENT === 'codex'`, or `NEW_RELIC_AI_PLATFORM === 'codex'`. Checked Codex's full documented environment-variable list ([developers.openai.com/codex/config-file/environment-variables](https://developers.openai.com/codex/config-file/environment-variables)) — `CODEX_HOME`, `CODEX_SQLITE_HOME`, `CODEX_NON_INTERACTIVE`, `CODEX_INSTALL_DIR`, `CODEX_API_KEY`, `CODEX_ACCESS_TOKEN`, `CODEX_CA_CERTIFICATE`, `RUST_LOG` — none are documented as injected into an MCP server subprocess's environment as an ambient "running under Codex" signal. `CLAUDE_PLUGIN_ROOT`/`CLAUDE_PLUGIN_DATA` are real but scoped to plugin-bundled hook _command_ subprocesses specifically, not to an MCP server started via `codex mcp add` — detection is explicit-opt-in only, same as Droid/Gemini CLI/Cline.

**Tool coverage, confirmed via Codex's own tool-coverage table:** shell commands and unified exec (`exec_command`) are both fully covered (Yes/Yes for `PreToolUse`/`PostToolUse`), reported with the canonical literal `tool_name` `"Bash"` — no translation needed. `apply_patch` is also fully covered but always reports `tool_name` literally as `"apply_patch"` (never split into `Edit`/`Write`, even though Codex's own hook _matcher_ config lets a user alias-match it as either); `CODEX_TOOL_MAP` collapses it to `'Edit'`, a single value. MCP tool calls and other local function tools (e.g. `spawn_agent`, matched by the coverage table as also aliasable to `Agent`) are fully covered too. `update_plan` has no confirmed Preflight canonical equivalent and is left unmapped.

**Known gaps:**

- **Hosted tools are entirely unobservable.** Codex's own tool-coverage table marks hosted tools such as `WebSearch` as No/No for both `PreToolUse` and `PostToolUse` — "these don't use the local function-tool hook path." Preflight cannot see these calls at all, regardless of hook configuration.
- **`apply_patch` calls don't get Edit's structured metadata.** `collector-script.ts`'s `extractInputMeta`/`extractOutputMeta` switch on the _raw_ tool name (`"apply_patch"`, not `"Edit"`) before `mapToolName()` ever runs, so Codex's `apply_patch` calls don't get the `oldStringLength`/`newStringLength`/etc. fields Claude Code's `Edit` calls get — the same pre-existing situation Gemini CLI's `replace` and Droid's `Create`/`Execute`/`Task` are already in.
- **A `write_stdin` poll against an already-open unified-exec session doesn't re-trigger `PreToolUse`.** This is narrower than it may sound: `exec_command` itself is fully covered (Yes/Yes) — only a _follow-up_ poll of a session that already passed `PreToolUse` is exempt from running it again.

**Setup:**

1. Add a `PreToolUse`/`PostToolUse` hook pair matching all tools to `hooks.json` (`~/.codex/hooks.json` user scope or `<repo>/.codex/hooks.json` project scope):
   ```json
   {
     "hooks": {
       "PreToolUse": [
         {
           "matcher": "*",
           "hooks": [{ "type": "command", "command": "MCP_CLIENT=codex preflight-collector" }]
         }
       ],
       "PostToolUse": [
         {
           "matcher": "*",
           "hooks": [{ "type": "command", "command": "MCP_CLIENT=codex preflight-collector" }]
         }
       ]
     }
   }
   ```
   The `MCP_CLIENT=codex` prefix is required. Hook commands run as a separate process from the MCP server and never see the env set by `mcp add`, so an unstamped command files its breadcrumbs under `unattributed`, which this engine's server never reads, so the server never finds the hook's session. Installs set up before v1.76.0 lack the stamp and must re-run this setup. Until they do, the server logs one warning and `nr_observe_health` reports `hook_engine_stamp: "missing"` with a `hook_setup_hint`, once it sees an unstamped breadcrumb from one of its own parent processes. On Windows the `VAR=value` prefix is not valid in `cmd.exe` or PowerShell, so use `"command": "cmd /c \"set MCP_CLIENT=codex&& preflight-collector\""` (no space before `&&`, or the space becomes part of the value).
2. Run `/hooks` in the Codex CLI to review and trust this hook definition — non-managed hooks are skipped until reviewed.
3. Ensure `preflight-collector` is on `PATH` (`npm link`, or `npm install -g @newrelic/preflight`)
4. Register the Preflight MCP server:
   ```
   codex mcp add preflight --env MCP_CLIENT=codex \
     --env NR_AI_MODE=cloud \
     --env NEW_RELIC_LICENSE_KEY=<your-key> \
     --env NEW_RELIC_ACCOUNT_ID=<your-account-id> \
     -- npx preflight --stdio
   ```
5. Restart Codex

---

## opencode (`opencode`)

**Mechanism:** Unlike every other `full-hooks` platform above, opencode has no external hooks.json — its only interception point is an in-process JS/TS plugin loaded from `.opencode/plugins/` (project) or `~/.config/opencode/plugins/` (global), or via an npm package listed in `opencode.json`'s `plugin` array ([opencode.ai/docs/plugins/](https://opencode.ai/docs/plugins/)). Preflight ships a documented plugin snippet (see Setup below) that translates opencode's `tool.execute.before`/`tool.execute.after` hook arguments — `input: {tool, sessionID, callID}` / `output: {args}` for `before`, `input: {tool, sessionID, callID, args}` / `output: {title, output, metadata}` for `after` — into Claude Code's `PreToolUse`/`PostToolUse` JSON shape before piping to `preflight-collector`. A tool that throws fires no `after`, so the snippet also listens to the plugin `event` hook, where opencode publishes each tool part's state (`message.part.updated`), and sends a `PostToolUseFailure` with the part's `state.error` and `state.time` when a call it saw start errors. Those shapes, and every claim below marked _recorded_, come from the recordings on opencode 1.19.6 in [`test/fixtures/platforms/opencode/`](../test/fixtures/platforms/README.md), which the tests replay through the snippet itself.

**Detection (`isSupported()`):** `MCP_CLIENT === 'opencode'`, or `NEW_RELIC_AI_PLATFORM === 'opencode'`. opencode's local-MCP-server options ([opencode.ai/docs/mcp-servers/](https://opencode.ai/docs/mcp-servers/)) — `type`, `command`, `cwd`, `environment`, `enabled`, `timeout` — document no ambient "running under opencode" signal. Recorded: on 1.19.6 a local MCP server and the snippet's collector both saw `OPENCODE`, `OPENCODE_PID` and `AGENT` in their environment. The adapter does not detect on them, so setup still sets `MCP_CLIENT`.

**Tool coverage, confirmed via opencode's own tools doc ([opencode.ai/docs/tools/](https://opencode.ai/docs/tools/)):** `bash`, `read`, `write`, `edit`, `grep`, `glob`, `webfetch`, `websearch` (gated behind `OPENCODE_ENABLE_EXA` or the OpenCode-hosted provider) map directly. `apply_patch` collapses to `'Edit'` — same "no clean 1:1, multi-file patch" reasoning as `CodexAdapter`. `skill` maps to `'Skill'` (same precedent as `ContinueAdapter`'s `read_skill`); recorded, it sends `{name}`, which the collector reads as the skill's name. `todowrite` maps to `'TaskCreate'` (same precedent as `AmazonQAdapter`'s `todo_list`). `question` maps to `'AskUserQuestion'` (opencode's own docs describe a header + question text + options list, matching that tool's shape). `task` maps to `'Agent'`: recorded, it starts a subagent whose own calls arrive under a session id of their own. `lsp` (experimental, gated behind `OPENCODE_EXPERIMENTAL_LSP_TOOL`) has no confirmed Preflight canonical equivalent and is left unmapped. An MCP tool is named `<server>_<tool>` (recorded, `echo_echo`), with each character of the server name outside `[a-zA-Z0-9_-]` replaced by `_` (checked by hand: a server named `my-echo.srv` gave `my-echo_srv_echo`). The snippet asks opencode for its server names with the plugin's `client.mcp.status()`, once for each name its map lacks (again on a later call when the request failed or the answer held no `data`), and sends the call as `mcp__<server>__<tool>`, the name Claude Code gives it, taking the longest server name that prefixes the tool's. A name that matches no server is reported as `'Unknown'`. A built-in the map lacks is renamed the same way when it starts with a server's name and `_`: with a server named `cron`, Kilo's `cron_create` would be sent as `mcp__cron__create`.

**Known gaps:**

- **Only `bash`/`read`/`edit`/`write` get structured input metadata.** The plugin snippet's `toClaudeShape()` function remaps these four tools' `args` onto Claude Code's field names (`command`; `file_path`, `offset` and `limit`; `file_path`, `old_string` and `new_string`; `file_path` and `content`), so edit and write sizes are recorded. Every other tool's `args` is forwarded as-is. `apply_patch` was not recorded: opencode did not offer it to the local `qwen3-coder` model the recordings used, which edited with `edit` and `write` when asked for a patch. Its `patchText` field (from opencode's docs) never reaches `collector-script.ts`'s `Edit`-case extractors, which read `old_string`/`new_string`.
- **Some output metadata is not read.** The snippet's `PostToolUse` sends `output.metadata.exit` as `exitCode` (a shell command that exits non-zero is recorded as a failure, by the same rule as Claude Code) and a grep's `matches` as `matchCount`, and an MCP call's `{content}` result as it came. It leaves out a built-in tool's output text, so a large read or shell output is never piped to the collector, and no output size is recorded. Recorded, `output.metadata` also holds `count` for `glob` and `filediff.additions` and `filediff.deletions` for `edit`, which the collector has no field for.
- **A shell command killed before it exits is recorded as a success.** The snippet sends `metadata.exit` as it came, and for a command opencode kills (on its timeout, say) that is not a number, so the collector records no exit code and the call as a success. Not recorded; read from the snippet and the collector.
- **A write's content and an MCP result are piped to the collector whole.** The pre carries a write's `content` and an edit's strings, which the collector needs for their sizes, and the post an MCP call's result, so on Linux the collector can drop a large one. The post names only an edit's or write's file, and no built-in tool's output text is sent.
- **A subagent's calls are not linked to its parent.** Recorded: a `task` subagent's calls arrive under a session id of its own, and only the `task` call's `after` names both sessions (`output.metadata.parentSessionId` and `sessionId`, beside the subagent's `model`), after the subagent has finished. The subagent's calls are recorded as a session of their own.
- **A failed call the snippet did not see start is not reported.** The `PostToolUseFailure` is sent only for a call whose `tool.execute.before` the snippet handled, so a part that errors with no `before` sends nothing. None was recorded on opencode; Kilo's `goal_report` is one (see Kilo Code below).
- **Requires a user-installed plugin file, not a JSON hooks config** — a genuinely different, code-based setup step from every other platform's instructions.

**Setup:**

1. Register the Preflight MCP server in `opencode.json`:
   ```json
   {
     "mcp": {
       "preflight": {
         "type": "local",
         "command": ["npx", "preflight", "--stdio"],
         "environment": {
           "MCP_CLIENT": "opencode",
           "NR_AI_MODE": "cloud",
           "NEW_RELIC_LICENSE_KEY": "<your-key>",
           "NEW_RELIC_ACCOUNT_ID": "<your-account-id>"
         }
       }
     }
   }
   ```
2. Ensure `preflight-collector` is on `PATH` (`npm link`, or `npm install -g @newrelic/preflight`)
3. Create `.opencode/plugins/preflight.js` (project) or `~/.config/opencode/plugins/preflight.js` (global) with the snippet in `OpencodeAdapter.getHookInstallInstructions()` (`src/platforms/opencode-adapter.ts`) — reproduced there in full. A plugin copied before the snippet listened to the `event` hook reports a failed call as a timeout, a failed shell command as a success and an MCP call as `Unknown`, so replace it. The snippet starts one collector at a time, in hook order: two collectors started a moment apart can finish in either order, and a fast call's post written before its pre is recorded as a separate call with no skill name, and the pre later as a timeout. The snippet sets `MCP_CLIENT` in the collector spawn's `env`, which is required: without it the collector files breadcrumbs under `unattributed`, which this engine's server never reads, so the server never finds the hook's session. Installs set up before v1.76.0 lack the stamp and must re-run this setup. Until they do, the server logs one warning and `nr_observe_health` reports `hook_engine_stamp: "missing"` with a `hook_setup_hint`, once it sees an unstamped breadcrumb from one of its own parent processes. It needs no shell syntax, so the stamp itself is not platform specific.
4. Restart opencode.

---

## Kilo Code (`kilocode`)

**Mechanism:** Kilo CLI (`@kilocode/cli`) is a fork of opencode — Kilo's own docs state directly: "The Kilo CLI is a fork of OpenCode." It shares opencode's interception mechanism: no external hooks.json, only an in-process JS/TS plugin loaded from `.kilo/plugin/` (project) or `~/.config/kilo/plugin/` (global), not `.opencode/` ([kilocode.ai/docs/automate/extending/plugins](https://kilocode.ai/docs/automate/extending/plugins)). Preflight ships a documented plugin snippet (see Setup below) that translates Kilo's `tool.execute.before`/`tool.execute.after` hook arguments — `input: {tool, sessionID, callID}` / `output: {args}` for `before`, `input: {tool, sessionID, callID, args}` / `output: {title, output, metadata}` for `after`, the same shapes as opencode's — into Claude Code's `PreToolUse`/`PostToolUse` JSON shape before piping to `preflight-collector`, and, as opencode's does, sends a `PostToolUseFailure` from the plugin `event` hook when a call it saw start errors. Those shapes, and every claim below marked _recorded_, come from recording runs on Kilo CLI 7.11.3. The payloads are committed in [`test/fixtures/platforms/kilocode/`](../test/fixtures/platforms/README.md), which the tests replay through the snippet itself. The env values, the plugin directories Kilo loaded and its tool list were observed in those runs and are not stored in the fixtures, which keep env names only. Recorded: Kilo loads a plugin from both `.kilo/plugin/` and `.kilo/plugins/`, as `.ts` or `.js`, and loads the documented snippet as written, with its `export default { id, server }` and its type-only `@kilocode/plugin` import, without that package installed.

**Detection (`isSupported()`):** `MCP_CLIENT === 'kilocode'`, or `NEW_RELIC_AI_PLATFORM === 'kilocode'`. Kilo's documented "Environment Variable Overrides" ([kilocode.ai/docs/code-with-ai/platforms/cli](https://kilocode.ai/docs/code-with-ai/platforms/cli)) — `KILO_PROVIDER`, `KILOCODE_<FIELD>`/`KILO_<FIELD_NAME>`, `KILO_ORG_ID`, `KILO_CONFIG`/`KILO_CONFIG_CONTENT`, `KILO_PURE` — are all user-set. Recorded: on 7.11.3 the plugin process, the snippet's collector and a local MCP server all saw `KILO=1`, `KILO_PID`, `KILO_PROCESS_ROLE`, `KILO_RUN_ID`, `KILOCODE_FEATURE=cli` and `KILOCODE_VERSION=7.11.3`, and also opencode's `OPENCODE=1` and `AGENT=1`. A check for `OPENCODE` alone would therefore match Kilo too. The adapter does not detect on any of them, so setup still sets `MCP_CLIENT`.

**Tool coverage, confirmed via Kilo's own tools docs ([kilocode.ai/docs/automate/tools](https://kilocode.ai/docs/automate/tools), [/docs/automate/how-tools-work](https://kilocode.ai/docs/automate/how-tools-work)):** `read`, `glob`, `grep`, `edit`, `write`, `bash`, `webfetch`, `websearch` map directly. `apply_patch` collapses to `'Edit'` — same precedent as `CodexAdapter`/`OpencodeAdapter`. `skill` maps to `'Skill'`; recorded, it sends `{name}`, which the collector reads as the skill's name. `question` maps to `'AskUserQuestion'` and `todowrite` to `'TaskCreate'`, reusing `OpencodeAdapter`'s precedents. `task` maps to `'Agent'`: recorded, it starts a subagent whose own calls arrive under a session id of their own, and the `task` call's `after` names both sessions in `output.metadata` (`parentSessionId`, `sessionId`), plus the subagent's `model`. `todoread` maps to `'TaskList'` and `plan` maps to `'EnterPlanMode'`. `agent_manager` (a VS Code Agent Manager action) has no clean canonical equivalent and is left unmapped. An MCP tool is named `<server>_<tool>` (recorded, `echo_echo`, and `my-echo_srv_echo` for a server named `my-echo.srv`, checked by hand), and the snippet sends it as `mcp__<server>__<tool>` from the server names `client.mcp.status()` returns, as opencode's does. Kilo's built-in Playwright MCP tools (`kilo-playwright_*`) would be named the same way if a server of that name is configured. On 7.11.3, `kilo debug agent code` lists no `apply_patch`, `todoread`, `plan` or `agent_manager` tool for the local `qwen3-coder` model the recordings used, and the CLI configures no `kilo-playwright` server, so none of those could be recorded. It does list Kilo-only tools the snippet does not map (`background_process`, `goal`, `suggest`, `cron_create` and others), which are reported as `'Unknown'`.

**Known gaps:**

- **Only `bash`/`read`/`edit`/`write` get structured input metadata.** The snippet remaps these four tools' `args` as opencode's does, so edit and write sizes are recorded. Every other tool's `args` is forwarded as-is. `apply_patch` was not recorded (see above), and its `patchText` field (from opencode's docs) would not reach `collector-script.ts`'s `Edit`-case extractors, which read `old_string`/`new_string`.
- **Some output metadata is not read.** As for opencode, the shell exit code (a non-zero exit is recorded as a failure) and a grep's match count are sent, and an MCP call's `{content}` result as it came, but no built-in tool's output text or size. Recorded, `output.metadata` also holds `count` for `glob`, `filediff.additions` and `filediff.deletions` for `edit` and `write`, and `name` and `dir` for `skill`, which the collector does not read from a post.
- **A shell command killed before it exits, and large writes and MCP results,** behave as for opencode (see above).
- **A subagent's calls are not linked to its parent.** Recorded: they arrive under the subagent's own session id, which only the `task` call's `after` links to the parent.
- **A failed call the snippet did not see start is not reported.** Recorded: Kilo's own `goal_report` tool reached the `event` hook only, as a part that errored with no `tool.execute.before`, and the snippet sends nothing for it.
- **Requires a user-installed plugin file, not a JSON hooks config** — same setup burden as opencode.

**Setup:**

1. Register the Preflight MCP server in `kilo.json`:
   ```json
   {
     "mcp": {
       "preflight": {
         "type": "local",
         "command": ["npx", "preflight", "--stdio"],
         "environment": {
           "MCP_CLIENT": "kilocode",
           "NR_AI_MODE": "cloud",
           "NEW_RELIC_LICENSE_KEY": "<your-key>",
           "NEW_RELIC_ACCOUNT_ID": "<your-account-id>"
         }
       }
     }
   }
   ```
2. Ensure `preflight-collector` is on `PATH` (`npm link`, or `npm install -g @newrelic/preflight`)
3. Create `.kilo/plugin/preflight.ts` (project) or `~/.config/kilo/plugin/preflight.ts` (global) with the snippet in `KiloCodeAdapter.getHookInstallInstructions()` (`src/platforms/kilo-code-adapter.ts`) — reproduced there in full, using Kilo's current plugin module descriptor shape (`export default { id, server }`). It type-checks under `tsc --strict` against `@kilocode/plugin` 7.11.3. A plugin copied before the snippet listened to the `event` hook reports a failed call as a timeout, a failed shell command as a success and an MCP call as `Unknown`, so replace it. The snippet starts one collector at a time, in hook order: two collectors started a moment apart can finish in either order, and a fast call's post written before its pre is recorded as a separate call with no skill name, and the pre later as a timeout. A collector that cannot start, such as one missing from `PATH`, or that exits before reading its input, is skipped without throwing into Kilo. The snippet sets `MCP_CLIENT` in the collector spawn's `env`, which is required: without it the collector files breadcrumbs under `unattributed`, which this engine's server never reads, so the server never finds the hook's session. Installs set up before v1.76.0 lack the stamp and must re-run this setup. Until they do, the server logs one warning and `nr_observe_health` reports `hook_engine_stamp: "missing"` with a `hook_setup_hint`, once it sees an unstamped breadcrumb from one of its own parent processes. It needs no shell syntax, so the stamp itself is not platform specific.
4. Restart Kilo Code.

---

## Pi (`pi`)

**Mechanism:** [Pi](https://pi.dev) (`@earendil-works/pi-coding-agent`) ships a native Extension API — TypeScript modules in `~/.pi/agent/extensions/` (global) or `.pi/extensions/` (project-local), auto-discovered and hot-reloadable via `/reload`. Confirmed from `docs/extensions.md`'s "Tool Events" section (`github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/extensions.md`): `pi.on("tool_call", (event, ctx) => {...})` fires before every built-in or custom tool executes, and `pi.on("tool_result", (event, ctx) => {...})` fires after. Preflight ships a documented extension snippet (see Setup below) that translates these into Claude Code's `PreToolUse`/`PostToolUse` hook JSON shape before piping to `preflight-collector`. Every claim below marked _recorded_ comes from recording runs on Pi 1.12.0. The payloads are committed in [`test/fixtures/platforms/pi/`](../test/fixtures/platforms/README.md), which the tests replay through the snippet itself. Recorded: `tool_call` gets `{type, toolName, toolCallId, input}` and `tool_result` the same plus `content` and `isError`, and for some tools `structuredContent` (a shell call's output and exit code, a successful read's text), `details` (a successful edit's diff, an MCP call's server and tool, and an empty object for a failed read or edit), or both. Neither event holds a session id, which the snippet reads from `ctx.sessionManager.getSessionId()` (a UUID, one per run; every run used `--no-session`, so a saved session was not recorded). Pi loads the documented snippet as written, untyped. A file in `~/.pi/agent/extensions/` loads in any session, and one in `.pi/extensions/` only in a project Pi trusts (`--approve` trusts it for one run). Checked by hand, not recorded: a `tool_call` handler that throws fails the tool call, and Pi returns the error text to the model as the tool's result.

Pi 1.12.0 has MCP support, which the upstream README's "No MCP" no longer describes: `pi mcp --help` documents `pi mcp add`, reading `~/.pi/agent/mcp.json` and, in trusted projects, `.pi/mcp.json`, and the `mcp-tool` recording shows an MCP call firing the same events as a built-in. But this setup does not use it: Preflight runs in `--local` mode (`ARCHITECTURE.md`: "Collection plane + Processing pipeline + Dashboard HTTP server. No MCP connection") plus the existing macOS dashboard daemon (`installDashboardDaemon()` in `src/install/schedule.ts`) to keep a `--local` process running persistently, since nothing else spawns or owns one for Pi sessions.

**Detection (`isSupported()`):** `PI_CODING_AGENT === 'true'` — confirmed from the README's Environment Variables table: _"Set to `true` by the CLI and RPC entry points so child processes can detect that they run inside Pi."_ Recorded: the extension's process and the collector the snippet starts saw `PI_CODING_AGENT`, `PI_CODING_AGENT_DIR` and `PI_MANAGED_INSTALL_ROOT`. Observed in the same runs and not stored in the fixtures, which keep only `PI_` names: a local MCP server Pi started saw those three and `AI_AGENT`. The snippet also starts the collector with `MCP_CLIENT=pi`, which is what stamps its lines `pi`.

**Tool coverage, confirmed from the README's CLI Reference (`Available built-in tools: read, bash, edit, write, grep, find, ls`):** `bash`/`read`/`write`/`edit`/`grep` map directly, and `find` maps to `'Glob'`. Recorded `input` shapes: `read` `{path}`, `write` `{path, content}`, `edit` `{path, edits: [{oldText, newText}]}`, `bash` `{command}`, `grep` `{pattern}`, `find` `{pattern}` (a glob such as `*.txt`) and `ls` `{}`. A run not kept as a fixture also sent `path: "."` to `grep` and `ls`. The snippet forwards `input` as-is, and the collector already reads `path` as the file of a `Read`, `Write` or `Edit`, `content`'s length for a `Write`, `command` and `pattern`, so no remap is needed. `ls` has no canonical Preflight tool-name equivalent and is left unmapped → `'Unknown'`, same treatment as `ZedAdapter`'s `create_directory`/`move_path`. Only `read`/`write`/`edit`/`bash` are enabled **by default** — `grep`/`find`/`ls` produce events only in sessions that enable them with `--tools`. Observed in the recording runs: Pi runs `grep` and `find` with `rg` and `fd`, downloading them into its agent directory when they are not on `PATH`, and with neither available and the download blocked (`--offline`) each call fails with `isError`. An MCP tool is named `mcp__<server>__<tool>` (recorded, `mcp__echo__echo`), Claude Code's own form, and its `tool_call` and `tool_result` fire like a built-in's. The snippet sends such a name on unchanged, so Preflight records the MCP call under it.

**Failures, recorded:** a shell command exiting 3, a read of a missing file and an edit whose text is not in the file each fire `tool_result` with `isError: true`, which the snippet sends as `tool_response.success: false`, so Preflight records them as failed calls.

**Known gaps:**

- **The persistent-process daemon is macOS-only.** `installDashboardDaemon()` installs a `launchd` LaunchAgent; no systemd unit or Windows Task Scheduler equivalent exists in this codebase today. Linux/Windows users must keep `preflight --local` running manually.
- **`ls` reports as `'Unknown'`**, as would any tool an extension adds, since the snippet's static map holds only the built-in tools and passes through only `mcp__` names.
- **`grep`/`find`/`ls` are disabled by default** — they only produce events in sessions that explicitly enable them via `--tools`.
- **An edit records its file but no sizes.** Pi sends an edit's text as an `edits` array of `{oldText, newText}`, which the collector's `Edit` extractor does not read.
- **No output-side metadata.** The snippet's `PostToolUse` carries only `success`. Recorded, a shell call's `structuredContent` holds `exit_code`, and an edit's `details` holds `diff`, `patch` and `firstChangedLine`.

**Setup:**

1. Run `preflight setup` once to configure `NEW_RELIC_LICENSE_KEY`/`NEW_RELIC_ACCOUNT_ID` and, on macOS, install the background dashboard daemon that keeps a `--local` process running persistently.
2. On Linux/Windows (no daemon support yet): run `preflight --local &` yourself in a persistent terminal/tmux session and keep it running.
3. Ensure `preflight-collector` is on `PATH` (`npm link`, or `npm install -g @newrelic/preflight`).
4. Create `~/.pi/agent/extensions/preflight.ts` (global) or `.pi/extensions/preflight.ts` (project, loaded once Pi trusts the project) with the snippet in `PiAdapter.getHookInstallInstructions()` (`src/platforms/pi-adapter.ts`) — reproduced there in full. The snippet starts one collector at a time, in event order: two collectors started a moment apart can finish in either order, and a fast call's post written before its pre is recorded as a separate call, and the pre later as a timeout. A collector that cannot start, such as one missing from `PATH`, or that exits before reading its input, is skipped without throwing into Pi, where a throw from the handler would fail the tool call. The snippet sets `MCP_CLIENT=pi` in the collector spawn's `env` and sends the session id from `ctx`, so each Pi session's calls are filed under that session and stamped `pi`. Extensions set up before this change send neither, and should be replaced.
5. Restart Pi (or run `/reload` in an active session).

---

## Google Antigravity (`antigravity`)

**Mechanism:** Google Antigravity (2.0 / IDE / CLI — the Python SDK is out of scope, see Known gaps) ships a real, first-party, documented `hooks.json` mechanism: [antigravity.google/docs/hooks](https://antigravity.google/docs/hooks) (identical content on [/docs/ide/hooks](https://antigravity.google/docs/ide/hooks)). `PreToolUse`/`PostToolUse` fire around every built-in tool call, matched by regex against tool name; handlers receive JSON on stdin and must reply with JSON on stdout. This is a `full-hooks` mechanism, not the `mcp-tools-only` tier a platform lacking any hook mechanism would get — Antigravity's `hooks.json` is real, first-party, and documented, confirmed by fetching Google's own docs directly. Antigravity also supports MCP separately and natively — [/docs/mcp](https://antigravity.google/docs/mcp) — via `mcp_config.json`.

Antigravity's hook payloads have **no field naming the event type at all**, and per the [Input/Output Contract](https://antigravity.google/docs/hooks#inputoutput-contract) both events carry the same keys: `PreToolUse` is `{ toolCall: { name, args }, stepIdx, conversationId, ... }` and `PostToolUse` is the same plus an optional `error` ("Empty if successful"). Payload shape therefore cannot tell them apart, so the setup below registers `preflight-collector PreToolUse` and `preflight-collector PostToolUse` as separate `hooks.json` commands and `collector-script.ts` reads the event from that argument. The replies differ too: `PreToolUse` must return a `decision` (Preflight always sends `{"decision":"allow"}`), while `PostToolUse` returns `{}` — its schema has no `decision` field, and sending one fails Antigravity's protojson unmarshaling and the tool call with it ([#793](https://github.com/newrelic-experimental/preflight/issues/793)). A `hooks.json` without the argument still works on a best-effort basis: a payload carrying an `error` key is read as `PostToolUse`, anything else with `toolCall` as `PreToolUse` — so a successful `PostToolUse` that omits `error` is misread and gets the `decision` reply. Both events set `toolUseId` to `<conversationId>:<stepIdx>` when `stepIdx` is a number, so `HookEventProcessor` pairs them by ID. `stepIdx` counts steps within one conversation, so the `conversationId` prefix keeps two conversations at the same step from pairing with each other in an engine that drains both. When `stepIdx` is not a number, the collector mints a `toolUseId` at the pre and hands it to the post of the same tool, so the pair still matches by ID across processes. With an ID, a misread `PostToolUse` replaces its real `PreToolUse` in `HookEventProcessor`'s pending map, so the call is recorded as a timed-out failure.

**Detection (`isSupported()`):** `MCP_CLIENT === 'antigravity'`. No ambient environment variable is confirmed to exist for Antigravity (checked `/docs/cli/reference`, `/docs/cli/settings`, `/docs/ide/settings`, `/docs/cli/sandbox`, `/docs/sidecars`) — explicit opt-in only, same as opencode/Kilo Code/Codex.

**Tool coverage, confirmed from the Hooks page's "Supported Tools" section:** `view_file`→`Read`, `write_to_file`→`Write`, `replace_file_content`→`Edit`, `multi_replace_file_content`→`MultiEdit`, `list_dir`/`find_by_name`→`Glob`, `grep_search`→`Grep`, `search_web`→`WebSearch`, `read_url_content`→`WebFetch`, `run_command`→`Bash`, `invoke_subagent`→`Agent`. `manage_task`, `schedule`, `list_permissions`, `ask_permission`, `define_subagent`, `send_message`, `manage_subagents`, `ask_question`, and `generate_image` are real Antigravity built-ins with no canonical Preflight equivalent, deliberately left unmapped.

**Known gaps:**

- **`PreToolUse`'s `toolCall.args` field names** (`CommandLine`, `TargetFile`, `ReplacementChunks`, etc.) **are not remapped through `extractInputMeta()`'s tool-specific extractors** — `toolInput` metadata is absent for Antigravity calls until that mapping is added; an honest gap, not a guess.
- **`PostToolUse` carries no output content/exit-code field at all** (only `toolCall`/`stepIdx`/`error`) — `toolOutput` metadata (e.g. Bash exit codes) can never be populated for Antigravity, a platform limitation, not an implementation gap.
- **The Antigravity SDK (Python, for building custom agents on Antigravity's own runtime) is out of scope** — it documents MCP support but no interactive hooks surface of its own.
- **No confirmed ambient env var** — detection is explicit-opt-in only (`MCP_CLIENT=antigravity`).
- **Self-reported cost is not recorded while the engine is pending.** Antigravity's docs do not say its hooks fire for MCP tools, and `tools/call` carries no documented conversation id, so a report cannot be routed to its own conversation. The adapter declares no `tokenReportHook`, and a pending engine does not list `nr_observe_report_tokens`.

**Setup:**

1. Register Preflight as an MCP server for its own `nr_observe_*` tools — add to `mcp_config.json` (global `~/.gemini/config/mcp_config.json`, or per-workspace `.agents/mcp_config.json`):
   ```json
   {
     "mcpServers": {
       "preflight": {
         "command": "npx",
         "args": ["preflight", "--stdio"],
         "env": {
           "MCP_CLIENT": "antigravity",
           "NR_AI_MODE": "cloud",
           "NEW_RELIC_LICENSE_KEY": "<your-key>",
           "NEW_RELIC_ACCOUNT_ID": "<your-account-id>"
         }
       }
     }
   }
   ```
2. Capture built-in tool calls via `hooks.json` (same global/workspace locations):
   ```json
   {
     "preflight": {
       "PreToolUse": [
         { "matcher": "*", "hooks": [{ "command": "preflight-collector PreToolUse" }] }
       ],
       "PostToolUse": [
         { "matcher": "*", "hooks": [{ "command": "preflight-collector PostToolUse" }] }
       ]
     }
   }
   ```
   Keep the event name after `preflight-collector` — it is how Preflight tells the two events apart (see above). If your `hooks.json` predates this, add it.
3. Ensure `preflight-collector` is on `PATH` (`npm link`, or `npm install -g @newrelic/preflight`).
4. Restart Antigravity (or reload the workspace).

---

## GitHub Copilot (`copilot`)

**Mechanism:** VS Code agent hooks ([code.visualstudio.com/docs/copilot/customization/hooks](https://code.visualstudio.com/docs/copilot/customization/hooks), Preview) — `PreToolUse`/`PostToolUse` (plus 6 other lifecycle events) fire on every built-in tool call and pass JSON on stdin with the uniform `hook_event_name`/`tool_name`/`tool_input`/`tool_use_id`/`session_id` envelope, parsed by `collector-script.ts`'s uniform branch. This section covers **VS Code Copilot Chat only** — for the GitHub Copilot CLI/SDK runtime, see the "GitHub Copilot SDK" (`copilot-sdk`) section below, not this one: Copilot CLI's native lowerCamelCase hook config (`preToolUse`) emits a different, incompatible payload shape with no `hook_event_name` field at all (confirmed against GitHub's own hooks reference), so it does **not** "just work" against this adapter's PascalCase-only setup — only the PascalCase `PreToolUse`/`PostToolUse` config the `copilot-sdk` section documents is supported for that host. VS Code lists Claude-format hook files (`.claude/settings.json`, `~/.claude/settings.json`) in `chat.hookFilesLocations`, but 1.146.0 also has a `chat.useClaudeHooks` setting whose default is off (checked in its bundled settings schema). With it off, a workspace `.claude/settings.json` hook did not fire, even with that location turned on. The user-level file was not tested. VS Code ignores hook matchers: a `PreToolUse` entry with `"matcher": "no_such_tool"` fired for a `read_file` call. Preflight's matcher is empty anyway.

**Deltas from Claude Code.** Recorded on VS Code 1.146.0 (bundled Copilot Chat 0.74.0) in `test/fixtures/platforms/copilot-vscode/`, which `test/fixtures/platforms/README.md` describes. These payloads come from VS Code's own agent (the **Local** session target). One chat sent to the default session target of a new profile ran the Copilot CLI runtime instead (`view`, `edit` and `bash` tools), and the workspace's `.github/hooks/` file fired nothing for it.

- `tool_input` keys are **camelCase** (`filePath`, `oldString`, `newString`, `startLine`, `endLine`), not snake_case. `extractInputMeta` handles them.
- Tool names are **VS Code's own**, not Claude's: `read_file`, `create_file`, `replace_string_in_file`, `multi_replace_string_in_file` and `run_in_terminal` were recorded. `multi_replace_string_in_file` sends a `replacements` array, each with its own `filePath`. A subagent is `runSubagent`, and an MCP tool is `mcp_<server>_<tool>` after a `tool_search` call. `COPILOT_TOOL_MAP` takes its inventory from the `ToolName` enum in microsoft/vscode `extensions/copilot/src/extension/tools/common/toolNames.ts`. `editFiles` appears in the example payloads of the [hooks reference](https://code.visualstudio.com/docs/agents/reference/hooks-reference). Names with no clear canonical match (`semantic_search`, `get_errors`, `tool_search`, …) are left unmapped on purpose, so the original name is kept.
- `tool_response` is a plain string. It was empty for `read_file`, `create_file`, both replace tools and `get_errors`, and held the terminal text for `run_in_terminal`. Success defaults to `true`.
- A call the user skips at the approval prompt still sends `PostToolUse`, with `tool_response` set to `"The user chose to skip the tool call, they want to proceed without running it"`. The collector records it as a denial (`errorType: 'denied'`), not as a post.
- A failure has no hook of its own: the hook event list in VS Code 1.146.0's bundled source has no `PostToolUseFailure`, and none fired. A terminal command that exits non-zero sends an ordinary `PostToolUse` whose text holds the error output and no exit code, so it is recorded as a success. A read of a missing file sends `PreToolUse` and no post.
- A subagent sends `SubagentStart` and `SubagentStop`. In the raw capture their `agent_id` is the `runSubagent` call's `tool_use_id` without its `__vscode-<n>` suffix. The fixture replaces the two ids separately, so it does not show this. The subagent's own calls carry the parent's `session_id` and no `agent_id`, and start with a `UserPromptSubmit` holding the subagent's prompt. Each open subagent call drops exactly one prompt from the count, that nested one, so once it has arrived, a call that never reports back cannot hide the user's next prompt.
- A skill has no tool of its own. Asked for a workspace skill, the agent read its `SKILL.md` with `read_file`, so no skill run is recorded.
- Every event carries `transcript_path`, `cwd` and an ISO `timestamp`. `SessionStart` adds `source` and `model`, and `Stop` and `SubagentStop` add `stop_hook_active`. Tool events carry a `tool_use_id` (`call_…`) that matches on the pre and the post.

**Detection (`isSupported()`):** `MCP_CLIENT === 'copilot'`, or `NEW_RELIC_AI_PLATFORM === 'copilot'` (the only adapter besides Kiro that actually reads `NEW_RELIC_AI_PLATFORM`).

**Token-exact cost:** `CopilotUsageWatcher` (`src/hooks/copilot-usage-watcher.ts`) tails VS Code's per-session Copilot debug log (`<userDataDir>/workspaceStorage/<hash>/GitHub.copilot-chat/debug-logs/<sessionId>/main.jsonl`), whose `llm_request` records carry exact `inputTokens`/`outputTokens`/`cachedTokens` per model request, and emits `mode: 'token'` events into the same session buffer the hooks write to — the Copilot analog of the Claude Code parent-transcript watcher. The path + record schema come from VS Code's `chatDebugFileLoggerService.ts` (formerly `microsoft/vscode-copilot-chat`, now merged into `microsoft/vscode` under `extensions/copilot/` and archived) and its `otel-data-flow.html`. Both desktop user-data dirs and the VS Code Remote server dirs (`~/.vscode-server`, `~/.vscode-server-insiders`, `~/.vscode-remote`) are searched, so WSL/SSH/dev-container sessions are covered. The log format is not a stable API (same stability tier as the Claude Code transcript format the other watchers depend on); schema drift degrades to estimation-based cost, never a crash. Opt out with `NR_AI_ENABLE_COPILOT_USAGE_WATCHER=0`.

**Required setting (prerequisite for token-exact cost):** this debug log is **off by default**, gated behind `github.copilot.chat.agentDebugLog.fileLogging.enabled` — an `advanced`/`experimental` setting hidden from the normal Settings UI and still labelled "(Preview)". Users must add it to their VS Code **User `settings.json`**:

```jsonc
"github.copilot.chat.agentDebugLog.fileLogging.enabled": true
```

then **reload the window** (`Developer: Reload Window`). Until then the debug-logs directory never exists and cost falls back to content-size estimation. `CopilotUsageWatcher` detects this case (a VS Code workspaceStorage root present but no `debug-logs` directory anywhere), logs a one-time warning naming the setting, and surfaces it as `copilotDebugLoggingDisabled` in the dashboard observability-health snapshot — so a zero-cost session reads as a missing prerequisite rather than a broken integration.

**Known gaps:** agent hooks are a Preview feature and may change; organizations can disable hooks via enterprise policy. Hook matchers are ignored by VS Code, so per-tool matcher filtering is unavailable (irrelevant to Preflight's empty matcher). A failed terminal command is recorded as a success, and a failed read as a call that never finished, because VS Code reports neither as a failure (see the deltas above). A `multi_replace_string_in_file` call that edits more than one file records no file. If a chat is cancelled after a subagent call's `PreToolUse` but before the subagent's own `UserPromptSubmit`, and VS Code then sends neither the call's post nor a `Stop`, the user's next prompt within 30 minutes (the subagent TTL) is not counted. The skip for the nested prompt is set at the `PreToolUse`, because the collector writes nothing for `SubagentStart`. What VS Code sends on a cancel has not been recorded. Token-exact cost additionally requires the off-by-default `github.copilot.chat.agentDebugLog.fileLogging.enabled` setting (see above); without it, cost is estimation-based. Cache-**creation** (cache-write) tokens are a known estimation gap: VS Code's debug-log schema exposes only a single cache-read `cachedTokens` figure, so cache-write tokens are folded into base-rate input and slightly under-billed on cache-write turns.

**Setup:**

0. Or just run `preflight setup` (or `preflight install --copilot` directly) — it automates every step below for both VS Code Copilot Chat and the Copilot CLI, including the double-capture fix in step 1b.
1. Create a hooks file — user-level `~/.copilot/hooks/preflight.json` (applies to all workspaces) or workspace-level `.github/hooks/preflight.json` (both are documented hook locations in VS Code's location table):
   ```json
   {
     "version": 1,
     "hooks": {
       "PreToolUse": [
         {
           "type": "command",
           "command": "NEW_RELIC_AI_PLATFORM=copilot preflight-collector pre-tool",
           "powershell": "$env:NEW_RELIC_AI_PLATFORM='copilot'; & 'preflight-collector.cmd' pre-tool"
         }
       ],
       "PostToolUse": [
         {
           "type": "command",
           "command": "NEW_RELIC_AI_PLATFORM=copilot preflight-collector post-tool",
           "powershell": "$env:NEW_RELIC_AI_PLATFORM='copilot'; & 'preflight-collector.cmd' post-tool"
         }
       ],
       "PostToolUseFailure": [
         {
           "type": "command",
           "command": "NEW_RELIC_AI_PLATFORM=copilot preflight-collector post-tool-failure",
           "powershell": "$env:NEW_RELIC_AI_PLATFORM='copilot'; & 'preflight-collector.cmd' post-tool-failure"
         }
       ]
     }
   }
   ```
   The `NEW_RELIC_AI_PLATFORM=copilot` prefix is required: Copilot's hooks-runner process is spawned separately from the MCP server process and does not inherit env vars set on an MCP registration (e.g. `copilot mcp add --env MCP_CLIENT=...`), so without embedding the tag directly in the command string, every event silently falls through to the `claude-code` platform default. On Windows, Copilot runs the `powershell` field instead of `command` ([GitHub's Copilot hooks reference](https://docs.github.com/en/copilot/reference/hooks-configuration)). PowerShell parses a leading `VAR=value` as a command name, so that entry sets the tag with `$env:` and runs the collector with the `&` call operator. It names `preflight-collector.cmd` because a bare `preflight-collector` resolves to npm's `.ps1` shim, which PowerShell's default execution policy blocks.
   1b. VS Code may also read Claude-format hooks from `~/.claude/settings.json` (see the `chat.useClaudeHooks` note above). Hooks from all locations are _collected_, so same-event hooks in both files would capture every tool call twice. The installer (step 0) prevents this by writing `"chat.hookFilesLocations": { "<claude-settings-path>": false }` into VS Code's `settings.json`. To do it by hand, turn off the Claude location for Copilot the same way.
2. Ensure `preflight-collector` is on `PATH` (`npm link`, or `npm install -g @newrelic/preflight`).
3. Register the Preflight MCP server for `nr_observe_*` tools with env `MCP_CLIENT=copilot`, `NEW_RELIC_LICENSE_KEY`, `NEW_RELIC_ACCOUNT_ID`, `NR_AI_MODE=cloud`.
4. For token-exact cost, add `"github.copilot.chat.agentDebugLog.fileLogging.enabled": true` to VS Code User `settings.json` and reload the window (see **Required setting** above). Not needed for tool-call/session telemetry, only for exact cost.
5. For the GitHub Copilot CLI/SDK runtime instead of VS Code, use the `copilot-sdk` adapter's own setup (see the "GitHub Copilot SDK" section below) — Copilot CLI's native lowerCamelCase hooks are not compatible with this adapter.

**Legacy fallback (HTTP push):** the previous integration path remains — a Copilot-compatible VS Code extension pushing events to `http://localhost:9847` (`"preflight.endpoint"` in VS Code settings), with the `file_edit`/`file_open`/`file_create`/`file_delete`/`terminal_command`/`task` event vocabulary. Preflight only receives what such an extension chooses to send; treat that path's fidelity as bounded by the extension.

---

## GitHub Copilot SDK (`copilot-sdk`)

**Mechanism:** The Copilot SDK / agent-host runtime — distinct from the VS Code Copilot Chat adapter above (`copilot`): different session-id space (`~/.copilot/session-state/<id>/`, no `workspaceStorage`) and a different tool-name vocabulary. The GitHub Copilot CLI is the confirmed host of this runtime. The GitHub Copilot desktop app is a confirmed second host — it runs a warm pool of Copilot CLI processes — but it gets its own adapter (`copilot-app`, see its section below) because two assumptions this section makes for the CLI do not hold there: the app cannot load the `.mjs` extension mechanism documented under "Token-exact cost" (it is a Rust binary with no `extensions/` loading), and `~/.copilot/session-state/<id>/` is not unique to the standalone CLI (the app's pooled CLI processes create it too). Tool calls arrive via the host's own `PreToolUse`/`PostToolUse` hooks, and failed calls via `PostToolUseFailure` ([GitHub's Copilot CLI hooks reference](https://docs.github.com/en/copilot/reference/copilot-cli-reference/cli-hooks-reference#hook-events) lists it for the Copilot CLI and fires `postToolUse` only after a tool succeeds; the [VS Code hooks reference](https://code.visualstudio.com/docs/agents/reference/hooks-reference) documents no such event), parsed by `preflight-collector` (the same uniform hook envelope `collector-script.ts` already handles for other hook-based platforms).

**Detection (`isSupported()`):** `MCP_CLIENT === 'copilot-sdk'`, or `NEW_RELIC_AI_PLATFORM === 'copilot-sdk'`.

**Event vocabulary:** the adapter's setup requires the PascalCase `PreToolUse`/`PostToolUse` hook config, under which GitHub's CLI already canonicalizes `tool_name` to Claude-shaped names before Preflight ever sees them: `bash`/`powershell`→Bash, `view`→Read, `create`→Write, `edit`/`str_replace_editor`/`apply_patch`→Edit, `grep`/`rg`→Grep, `glob`→Glob, `web_fetch`→WebFetch, `web_search`→WebSearch, `ask_user`→AskUserQuestion, `update_todo`→TodoWrite, `task`→Agent. Source: GitHub's Copilot hooks reference, "Claude-format matchers (PascalCase PreToolUse)" section. The adapter's own tool map keeps these canonical names as the primary (identity) lookup and the raw runtime names as a defensive fallback only. Deliberately left unmapped (no Claude equivalent, preserved as-is): the background shell session-management tools (`list_bash`/`read_bash`/`stop_bash`/`write_bash` and their PowerShell equivalents), `list_agents`/`read_agent`/`write_agent`.

**Skill runs:** `skill` is the exception to the canonicalization above. A hook payload captured from GitHub Copilot CLI 1.0.124 under PascalCase `PreToolUse`/`PostToolUse` carries `tool_name: "skill"` (not canonicalized) and `tool_input: {"skill": "<name>"}`, the same input shape as Claude Code's `Skill` tool. Preflight maps `skill` to `Skill`, so a Copilot CLI skill call opens a skill run exactly as on Claude Code. `preflight install --copilot` stamps these hooks `copilot`, so the same entry is in the `copilot` adapter's map; it is not a VS Code tool name, and no VS Code payload for a skill was captured. The Copilot desktop app shares the CLI's map, and an app 1.8.0 recording (`copilot-app/skill-load`) sends the same `skill` call. Copilot skill runs carry no skill identity (hash, origin or owner): that lookup reads Claude Code's skill directories, and Copilot CLI loads skills from its own (`.github/skills`, `.agents/skills`, `~/.copilot/skills`, and also a project's `.claude/skills`), so the lookup is skipped for the `copilot`, `copilot-sdk` and `copilot-app` platforms rather than risk hashing a different, same-named Claude skill. A `/<name>` prompt opens a run through the prompt hook, the same as elsewhere; in non-interactive mode (`copilot -p "/env"`) the CLI passed a built-in command to the model and fired the prompt hook with it, so such a run can be a built-in command, not a skill (interactive mode was not checked). Where a skill is invoked without a hook-visible `skill` call, report the outcome with `nr_observe_report_skill_outcome`.

**Instruction files:** `AGENTS.md`, `CLAUDE.md`, `GEMINI.md`, `.github/copilot-instructions.md` (repo-relative, matched against a tool call's file path). The host also reads a user-level `$HOME/.copilot/copilot-instructions.md` and glob-based `.github/instructions/**/*.instructions.md`, neither of which is modeled here — every other adapter's `instructionFilePaths` entry is a repo-relative exact filename, which supports neither a global per-user path nor a glob pattern.

**Token-exact cost (optional):** tool-call hooks alone don't carry per-call token counts. A small plain-JavaScript Copilot SDK extension (`copilot-sdk-extension/extension.mjs`, shipped alongside Preflight and installable into `~/.copilot/extensions/preflight/`) subscribes to the SDK's `assistant.usage` event and appends a `mode: 'token'` buffer line per API call — the same buffer-line contract `CopilotUsageWatcher` uses for VS Code. It captures usage only (no tool calls, to avoid double-counting against the hooks above). Copilot SDK extensions must be plain JavaScript with no build step, so the file is bundled by `npm run build:copilot-extension` from `src/hooks/copilot-sdk-extension.ts`, which reuses `src/hooks/copilot-sdk-usage-mapper.ts` and the drain-safe `appendToHookBuffer`. Edit the source, not the bundle; `npm run verify:copilot-extension` fails on drift. Extensions are an experimental feature, requiring `--experimental` or `/experimental on`.

**Token-exact cost without the extension:** `CopilotSessionUsageWatcher` (`src/hooks/copilot-session-usage-watcher.ts`) tails the CLI's own per-session event log, `<copilotHome>/session-state/<sessionId>/events.jsonl` (`$COPILOT_HOME`, else `~/.copilot`), and emits one `mode: 'token'` buffer line per `session.usage_record` event, one per model call. The directory name is the same `sessionId` the hooks send, so the lines land in the session's own buffer. It covers sessions the extension cannot see: runs without `--experimental`, headless `copilot -p` runs, and Agent-mode chats in VS Code, which write no debug log for `CopilotUsageWatcher` to read. The call id is `usage.apiCallId` or `usage.accounting.usageId` (one or both, always the same value), the same id the extension uses as `messageId`, so a call both paths see is counted once. `inputTokens` includes cache reads and cache writes, so the watcher emits only the uncached remainder as input. The file also holds the whole chat, so only `session.usage_record` lines are parsed and nothing else from it is read into a log or buffer. The format is the CLI's private storage, not a published API: a usage record without a model or call id, or a usage line that does not parse, is counted and skipped, never thrown, and an event the CLI renames is simply never seen. Verified against the CLI 1.0.128 only. Opt out with `NR_AI_ENABLE_COPILOT_SESSION_USAGE_WATCHER=0`.

**Known gap:** without the extension above or the session usage watcher, cost is estimated from tool-call counts rather than exact tokens (same limitation as most other hook-based adapters).

**Repository-level hooks file.** Recorded on Copilot CLI 1.0.124 (the recordings are in [`test/fixtures/platforms/`](../test/fixtures/platforms/README.md)): the same `PascalCase` hooks file sends the Claude-shaped envelope from the user-level hooks directory (`$COPILOT_HOME/hooks/`, by default `~/.copilot/hooks/`) and `camelCase` fields (`sessionId`, `toolCallId`, `toolName`, `toolArgs`) with no event name from `.github/hooks/` in a repository. The collector reads both. It infers the event from the fields: `toolName` with `error` is a failure, with `toolResult` a post, alone a pre; `prompt`, `source` and `reason` mark a prompt, a session start and a session end. A repository-level file also sends Copilot CLI's own tool names (`view`, `bash`, `create`, `edit`, `glob`, `task`), which the adapter maps to `Read`, `Bash`, `Write`, `Edit`, `Glob` and `Agent`. Copilot CLI loads a repository-level hooks file only in a trusted folder. A call a deny rule refuses fires `PreToolUse` and never a post event, so it stays an open pre. MCP tools arrive as `<server>-<tool>` and stay unmapped.

**Shell exit codes.** Recorded on Copilot CLI 1.0.125 and 1.0.127, under both hooks files: a shell command that exits non-zero arrives as an ordinary post event whose result type is `success`, never as a failure event. The exit code is only in the result text, which ends with `<shellId: N completed with exit code M>` (`text_result_for_llm` in the user-level payload, `textResultForLlm` in the repository-level one), and that holds for exit 0, a non-zero exit and a command killed with SIGKILL (137). The collector reads that last line for the `Bash` tool (`bash` in a repository-level file), records it as `exitCode`, and records a non-zero one as `success: false`, as Claude Code does for a failed Bash call. Exit 1 from `grep`, `egrep`, `fgrep`, `rg`, `diff`, `test` and `[` stays a success, since Claude Code treats that as an ordinary result (no match, files differ, false). The program is the last command of the line (after `&&`, `||`, `;` or `|`), and a command that cannot be read counts as a failure. The `exitCode` is recorded either way. A command still running at its wait limit and a background start print other lines with no exit code, so they record no `exitCode` and stay successful. The exit code of a background command arrives later on a separate `read_bash` call, which is not read. For `gh pr create`, `findCreatedPr` reads this text too and records the created PR, but only when the last line states exit code 0: a create that fails because the branch already has an open PR prints that PR's URL as well. The exit code is the whole command line's, so a create piped into another command (`| tail`) or followed by `; echo done` can report exit code 0 for a failed create. `findCreatedPr` therefore skips the URL on the line after gh's `already exists:` line, and any later mention of that PR (as from `|| gh pr view`), on both Copilot CLI and Claude Code, whatever the exit code; a mention before the line stays, since an earlier create in the same line may have made that PR; the wording is a format string compiled into gh (present in the 2.108.0 binary and in the recorded `shell-pr-create` fixtures).

**Setup:**

0. Or just run `preflight setup` (or `preflight install --copilot` directly) — it automates every step below, including the hooks file, MCP registration, and (optionally) the SDK usage extension in step 4.
1. Create a hooks file for tool-call capture — user-level `~/.copilot/hooks/preflight.json` or workspace-level `.github/hooks/preflight.json`:
   ```json
   {
     "version": 1,
     "hooks": {
       "PreToolUse": [
         {
           "type": "command",
           "command": "NEW_RELIC_AI_PLATFORM=copilot preflight-collector pre-tool",
           "powershell": "$env:NEW_RELIC_AI_PLATFORM='copilot'; & 'preflight-collector.cmd' pre-tool"
         }
       ],
       "PostToolUse": [
         {
           "type": "command",
           "command": "NEW_RELIC_AI_PLATFORM=copilot preflight-collector post-tool",
           "powershell": "$env:NEW_RELIC_AI_PLATFORM='copilot'; & 'preflight-collector.cmd' post-tool"
         }
       ],
       "PostToolUseFailure": [
         {
           "type": "command",
           "command": "NEW_RELIC_AI_PLATFORM=copilot preflight-collector post-tool-failure",
           "powershell": "$env:NEW_RELIC_AI_PLATFORM='copilot'; & 'preflight-collector.cmd' post-tool-failure"
         }
       ]
     }
   }
   ```
   The `NEW_RELIC_AI_PLATFORM=copilot` prefix is required — the hooks-runner does not inherit env vars set on the MCP server registration in step 3 below, so without it every event falls through to the `claude-code` platform default. The `powershell` field is the Windows form; see the VS Code Copilot Chat section above.
2. Ensure `preflight-collector` is on `PATH` (`npm link`, or `npm install -g @newrelic/preflight`)
3. Register the Preflight MCP server:
   ```bash
   copilot mcp add preflight \
     --env MCP_CLIENT=copilot-sdk \
     --env NR_AI_MODE=cloud \
     --env NEW_RELIC_LICENSE_KEY=<your-key> \
     --env NEW_RELIC_ACCOUNT_ID=<your-account-id> \
     -- npx preflight --stdio
   ```
4. (Optional, for token-exact cost) Copy the bundled extension to `~/.copilot/extensions/preflight/extension.mjs`
5. Restart the host with `--experimental` (or run `/experimental on` in an already-open session) — extensions load at startup; asking Copilot to reload extensions or running `/clear` may also pick up a newly-copied extension

---

## GitHub Copilot app (`copilot-app`)

**Mechanism:** The GitHub Copilot desktop app is a Rust GUI over a warm pool of Copilot CLI processes running in server/stdio mode — the app's own lifecycle logs name the component (`github_app::session::manager::cli_pool`) and show it spawning CLI processes with `enable_config_discovery=true`. Every empirical claim in this section was verified live on macOS, against Copilot app v1.1.14 (commit `0d498e8`, `data.db` schema v100) on 2026-09-01 unless it names 1.8.0 or carries its own date. Because the pooled processes are the same Copilot CLI runtime the `copilot-sdk` adapter targets, a `~/.copilot/hooks/preflight.json` with PascalCase `PreToolUse`/`PostToolUse` fires on every tool call, with `tool_name` already canonicalized to Claude-shaped names (`Grep`, `Read`, `Edit`, `Bash`, `Glob` all observed live) and full Bash command text included — full-hooks-grade capture, handled by `collector-script.ts`'s existing uniform branch with **no changes to that file needed.** Recorded payloads from Copilot app 1.8.0 (pooled runtime 1.0.126-4, macOS, 2026-12-25) are in `test/fixtures/platforms/copilot-app/` and replayed by the collector tests. Their tool events match the `copilot-cli-pascal` recordings: the same envelope, canonical tool names, `tool_result` or `error`, and a failed call sent as `PostToolUseFailure`. A session opened on a git repository runs in a worktree the app creates under `~/.copilot/repos/copilot-worktrees/`, and `cwd` is that worktree. The app wraps every prompt, in `UserPromptSubmit` and in `SessionStart`'s `initial_prompt`, in a workspace preamble (`<copilot_tauri_workspace>` and other tagged blocks) before the typed text.

**Detection (`isSupported()`):** `MCP_CLIENT === 'copilot-app'`, or `NEW_RELIC_AI_PLATFORM === 'copilot-app'`, or ambient: `~/.copilot/data.db` exists **and was modified within the last 7 days** (directory overridable via `NEW_RELIC_AI_COPILOT_DIR`, for tests and non-default installs). The recency requirement exists because bare existence is sticky — uninstalling the app leaves `data.db` behind, and the app writes the file continuously while running, so mtime tracks actual app activity. `data.db` is created only by the desktop app — the standalone CLI's documented config dir has no such file, and the app's `~/.copilot` on this host also lacked the CLI's documented `extensions/` and `mcp-config.json`. One nuance the adapter's comments spell out: `session-state/` is **not** a usable discriminator despite being in the CLI's docs — the app's own pooled CLI processes create it too after the first app session (verified live 2026-08-31; the directory held exactly the app's own session ids), so `data.db` alone discriminates.

**Event vocabulary:** reuses `COPILOT_SDK_TOOL_MAP` directly (`src/platforms/copilot-app-adapter.ts` imports it) — the pooled CLI is the same runtime, so the canonicalized names documented in the `copilot-sdk` section apply unchanged. Two app-level tool names with no Claude equivalent came through live: `rename_session` (`{title}`) and `rename_branch` (`{name}`, which renames the session's worktree branch; the app's prompt preamble asks the model to call it before editing) — deliberately left unmapped, falling through to `'Unknown'` with the original name preserved. A skill is the lowercase `skill` tool with `{skill}`, mapped to `Skill`; an unknown skill fails as `PostToolUseFailure` with `Skill not found: <name>`. An MCP tool is named `<server>-<tool>` and comes after a `tool_search_tool` call that loads it. The app also sends `PermissionRequest` and `SubagentStart` with no `hook_event_name` and a `camelCase` `sessionId`. `PermissionRequest` names the tool as Copilot CLI does (`toolName: "bash"`), with a numeric `timestamp` and no tool-call id, and a subagent's carries the parent's `sessionId`. `SubagentStart` has `transcriptPath` and `agentName` beside `snake_case` agent ids. In one session it also sent `Notification` with `notification_type: permission_prompt`. The documented hooks file registers none of these, so they never reach the collector.

**Session correlation:** the `session_id` in the hook events is byte-identical to `sessions.id` in the app's `~/.copilot/data.db` — hook-side actions and DB-side economics join on session id directly, with no correlation key or mapping table needed.

**Token-exact cost:** the `.mjs` SDK-extension path the `copilot-sdk` section documents is unavailable on this host — the Rust app has no `extensions/` loading. Instead, `data.db` (SQLite, WAL mode, schema v100, held open by the app) carries the economics: its `sessions` table has cumulative per-session `total_input_tokens`/`total_output_tokens`/`total_cached_tokens`/`total_reasoning_tokens`, plus `total_nano_aiu` (GitHub's billing meter, AIU × 1e9 — its exact semantics are not yet established, so Preflight does not read it yet), `model` (which can be the literal string `auto`), `execution_location` (local vs cloud sandbox), and ISO-8601 `created_at`/`updated_at`. There is no tool-call/event table — the hooks give actions with zero economics, the DB gives economics with zero actions; the shared session id joins them. `CopilotAppUsageWatcher` (`src/hooks/copilot-app-usage-watcher.ts`) polls `data.db` read-only and emits the same `mode: 'token'` buffer lines `CopilotUsageWatcher` emits for VS Code, inheriting that pipeline's cache-inclusive-input assumption: `total_input_tokens` is presumed to include `total_cached_tokens` (as VS Code's `inputTokens` verifiably does — see the comment above `inputTokens` in `src/hooks/copilot-usage-watcher.ts`), so cached tokens are billed once at the cache-read rate and only the remainder at the base input rate. That assumption is inherited, not independently verified against the app's DB. Opt out with `NR_AI_ENABLE_COPILOT_APP_USAGE_WATCHER=0`.

**Known gaps:**

- **All empirical claims are macOS-only.** Windows/Linux install paths and directory layout are unverified.
- **Cloud-sandbox sessions are unconfirmed.** A session with `execution_location != 'local'` runs where local hooks cannot fire; whether its economics still appear in the local `data.db` is unconfirmed.
- **Session end is rarely sent, so a session's outcome stays "in progress".** Observed on 1.8.0 and not recorded: closing a session, quitting the app, and removing a repository from the app sent no `SessionEnd` for its worktree sessions. Removing a plain (non-git) folder from the app sent `SessionEnd` with `reason: user_exit` for every session in that folder within two seconds, minutes after they were closed (`folder-session-end` and `skill-not-found` hold two of them). The documented hooks file does not register `SessionEnd`.
- **A refused call has not been recorded.** Observed on 1.8.0: the app showed no approval prompt before running `rm notes.txt`, though it sent `PermissionRequest` for most calls and, in one session, `permission_prompt` notifications.

Settled on 1.8.0 (2026-12-25): a server added with `copilot mcp add` reached the pooled processes, and the model called its tool (`mcp-tool`). Two sessions running at once kept their own `session_id`s, with their calls interleaved and none recorded under the other session (`concurrent-sessions`). The hook process saw `COPILOT_CLI`, `COPILOT_PROJECT_DIR`, `COPILOT_HOOK_DIR`, `CLAUDE_PROJECT_DIR`, `COPILOT_TRAMPOLINE_*` and a `COPILOT_GH_ACCOUNT_<host>_<login>` name. It did not see `COPILOT_HOME`, `COPILOT_CLI_PATH` or `COPILOT_CLI_BINARY_VERSION`, which the standalone CLI 1.0.124 recordings hold. None of these names is read for detection, so a hook command still needs the `MCP_CLIENT=copilot-app` stamp to route its events here.

**Setup** (mirroring `CopilotAppAdapter.getHookInstallInstructions()`):

1. Create `~/.copilot/hooks/preflight.json`:
   ```json
   {
     "version": 1,
     "hooks": {
       "PreToolUse": [
         { "type": "command", "command": "MCP_CLIENT=copilot-app preflight-collector pre-tool" }
       ],
       "PostToolUse": [
         { "type": "command", "command": "MCP_CLIENT=copilot-app preflight-collector post-tool" }
       ],
       "PostToolUseFailure": [
         {
           "type": "command",
           "command": "MCP_CLIENT=copilot-app preflight-collector post-tool-failure"
         }
       ]
     }
   }
   ```
   The `MCP_CLIENT=copilot-app` stamp on each command is what routes the events to this adapter rather than `copilot-sdk`. The app sends some failed calls, such as a read of a missing file or an unknown skill, only as `PostToolUseFailure`, so without that entry they have no post event. A shell command that exits non-zero still arrives as `PostToolUse`.
2. Ensure `preflight-collector` is on `PATH` (`npm link`, or `npm install -g @newrelic/preflight`) — the app resolves hook commands through your login shell, so `PATH` entries only visible in interactive shell startup files may not apply.
3. Register the Preflight MCP server:
   ```bash
   copilot mcp add preflight \
     --env MCP_CLIENT=copilot-app \
     --env NR_AI_MODE=cloud \
     --env NEW_RELIC_LICENSE_KEY=<your-key> \
     --env NEW_RELIC_ACCOUNT_ID=<your-account-id> \
     -- npx preflight --stdio
   ```
   On 1.8.0 a server registered this way reached the app's pooled CLI processes.
4. There is no extension step — the Rust app cannot load the `copilot-sdk` `.mjs` extension. Token-exact cost comes from the app's own `~/.copilot/data.db`, read automatically by `CopilotAppUsageWatcher` inside the Preflight MCP/dashboard process.

---

## Generic MCP fallback (`generic-mcp`)

**Mechanism:** Self-report via MCP tools. Always registered last and always `isSupported() === true` — the catch-all for any MCP-speaking client not otherwise named above.

**Tools exposed:**

- `nr_observe_report_tool_call` — report a non-MCP tool call (file read/write/terminal command) manually
- `nr_observe_report_session_start` / `nr_observe_report_session_end` — session lifecycle

**Setup:**

1. Add the Preflight MCP server to your client's MCP configuration: `npx preflight --stdio`
2. Set `NEW_RELIC_LICENSE_KEY`, `NEW_RELIC_ACCOUNT_ID`, `NR_AI_MODE=cloud`
3. MCP tool calls are captured automatically via the proxy
4. Use `nr_observe_report_tool_call` for non-MCP tool activity
5. Use `nr_observe_report_session_start` / `nr_observe_report_session_end` for session tracking

---

## Adding a new adapter

1. Implement `PlatformAdapter` (`src/platforms/types.ts`) in a new `src/platforms/<name>-adapter.ts`, including a `visibilityLevel` (`full-hooks`, `self-reported`, or `mcp-tools-only` — see the table above) and a `supportTier` (`supported`, `community`, or `deprecated` — see Support tiers). The compiler rejects an adapter with no `supportTier`, and `platform-registry.test.ts` pins every registered adapter's tier, so add the new adapter to its expected list (a new adapter starts as `community`).
2. Source the tool-name map from the platform's own documentation — never invent entries. Every existing adapter's tool-map comment cites its source; do the same.
3. If the platform has a real hook/callback mechanism, add its event vocabulary as new branches in `src/hooks/collector-script.ts` (see Cursor's branches for the pattern) — don't assume the platform matches Claude Code's `tool_name`/`tool_input` shape.
4. Register the adapter in `createDefaultRegistry()` (`src/platforms/platform-registry.ts`), before the generic MCP fallback.
5. Add this platform's section to this document, following the structure above: mechanism, detection env vars, tool-map/event vocabulary, known gaps, setup steps.
6. If the platform has hooks, record its payloads into `test/fixtures/platforms/<platform>/` (see [Recorded platform payloads](../test/fixtures/platforms/README.md)) and drive the adapter and collector tests from them, not from payloads written in the test. In `src/platforms/platform-fixture-contract.test.ts`, add the platform and its recorded tool names to `EXPECTED_RECORDED_NAME` and its adapter to `adapterFor()`. A platform missing from that map is not checked at all.
