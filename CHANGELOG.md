# Changelog

All notable changes to this project are documented in this file. The project adheres to
[Semantic Versioning](https://semver.org/spec/v2.0.0.html).

Don't edit this file by hand. Each pull request describes its change in a changeset under
[`.changeset/`](.changeset/), and the release PR turns the pending changesets into the next
entry here; see [Changesets](CONTRIBUTING.md#changesets) in CONTRIBUTING.md. Releases through
1.67.2 group their entries by [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) category
(Added, Fixed, and so on). Later releases group them by semver bump: Major, Minor, or Patch
Changes.

## 1.85.0 - 2026-12-31

### Minor Changes

- The opencode and Kilo Code plugin snippets now report what those tools give them. A tool call that fails (a read of a missing file, an edit whose text is not in the file) is recorded as a failure with its error and duration, instead of a timeout a minute later. A shell command that exits non-zero is recorded as a failure with its exit code. MCP tools are named `mcp__<server>__<tool>`, after the server as the tool lists it, instead of `Unknown`. Edits and writes record their sizes, and a grep records its match count. Copy the snippet from the setup instructions again to get these.
- A Claude Code skill can now name its own owner. Preflight reads `metadata.author` from the frontmatter of the skill's `SKILL.md`, so repo and user skills get an owner too, and a skill in a plugin that bundles several teams' skills is credited to its own author rather than the plugin's. The plugin manifest's `author` is still used when the skill names none. The owner is sent as `skill_owner` on `AiSkillRunSummary`, and the dashboard's Skills page now shows it in its own Owner column and on the skill's detail view.

### Patch Changes

- A Claude Code tool call that asks for approval and never runs, such as an edit a headless run cannot get approved, is now recorded as `rejected` instead of a failed `timeout`. Claude Code's `PermissionRequest` hook sends no tool call id, so Preflight used to drop it. It now matches the request to the open call in the same session with the same tool and input. When two open calls match, the request is still dropped.
- Session files, weekly summaries, the audit log and the dashboard (its workflow views and live session view) no longer keep an API key that appears in a tool, skill, agent or workflow name, a file path, a command or the working directory. The key is replaced with `[REDACTED]` where Preflight writes these files or serves these views, and ordinary names such as `secret:scan` are kept as they are. A session's summary file written by an earlier version is cleaned the next time that session is saved. Other files an earlier version wrote keep what they hold.

## 1.84.0 - 2026-12-30

### Minor Changes

- Copilot CLI sessions now report exact token cost, whether they run in a terminal or in VS Code's Agent mode. Preflight reads each model call's tokens from the session's own event log under `~/.copilot/session-state` (or `$COPILOT_HOME`), so a session no longer needs the Copilot SDK extension, `--experimental`, or the VS Code debug log to be priced from real counts. A call that the extension also reports is counted once. Claude models the Copilot CLI records with a dotted version, such as `claude-opus-5.5` and `claude-sonnet-5.5`, are now priced, where they were counted at $0 before. A token report now also labels its session with the platform it came from, so a Copilot session no hook has seen is no longer saved as `claude-code`. Set `NR_AI_ENABLE_COPILOT_SESSION_USAGE_WATCHER=0` to turn it off.
- The dashboard has a new Skills page for tuning your own skills. For the last 7, 30 or 90 days it lists each skill with its runs, the share of sessions that used it, its cost per run and its outcomes, with the outcomes the model reported shown apart from the ones Preflight inferred. Select a skill to see its runs by skill file version and its newest runs. The open skill is kept in the page's address (`/skills?skill=<name>`), so a link can open it and it stays open when you reload.
- **Breaking:** the `windsurf` platform is replaced by `devin`, for Devin CLI and Devin Desktop (the app Windsurf became), at the community support tier. Set `MCP_CLIENT=devin` on the MCP server and prefix the hook command with it (`MCP_CLIENT=devin preflight-collector`) in `.devin/hooks.v1.json`, as the Devin setup steps in `docs/ADAPTERS.md` describe. Devin sends Claude Code-shaped hook events, and the Windsurf Cascade hook events Preflight used to read did not fire on current Devin Desktop builds. `MCP_CLIENT=windsurf` no longer selects a platform, and a Windsurf build from before this change stops being captured: the Windsurf hook events (`pre_read_code`, `post_mcp_tool_use` and the rest) and the token report they carried are no longer read. Dashboards and queries that filter on the `windsurf` platform value need `devin`. Devin's hooks carry no token counts, so cost is estimated from payload sizes.
- Kiro: a skill that a Power provides now counts as a skill run, in Kiro CLI and Kiro IDE. Kiro reads a Power's skill through its `kiro_powers` tool, and Preflight records that read as a `Skill` call named `<power>:<skill>`, the same form a Claude Code plugin skill takes. When a Power reads one of its steering files, no run opens.
- Preflight now supports Qwen Code. Its hooks record Qwen's file, shell, search and subagent tool calls under Preflight's names, for example `read_file` as Read, `edit` as Edit and `run_shell_command` as Bash. Tools with no Preflight equivalent keep their Qwen names. Cost is estimated from the size of each call's input and output, because Qwen Code's hooks report no output tokens. The Preflight MCP server recognizes Qwen Code from the environment Qwen gives it. The hooks do not, so each hook sets `MCP_CLIENT=qwen-code` in its `env`. See the Qwen Code section of `docs/ADAPTERS.md` for setup.
- `nr_observe_get_platform_comparison`, `nr_observe_get_weekly_summary` and the weekly digest's per-platform breakdown now show each platform's support tier (supported, community or deprecated), so you can read a number from a community or winding-down platform with that in mind. The comparison tool adds a `support_tier` field to each platform, the weekly summary adds `supportTier` to each `perPlatform` entry, and the digest labels each platform with its tier. The comparison tool and the digest add a caveat when the compared platforms have different tiers. A platform name Preflight does not recognize shows as `unknown`.
- `nr_observe_report_skill_outcome` now takes `reason` from a fixed list of codes (`tests_failed`, `build_failed`, `lint_failed`, `missing_input`, `permission_denied`, `tool_error`, `external_service_error`, `timeout`, `user_cancelled`, `user_rejected`, `blocked_by_dependency`, `not_applicable`, `other`), advertised in the tool's schema. Any other value is recorded as `other` instead of failing the report, and the reply says which value was mapped. From now on, `outcome_reason` on `AiSkillRunSummary` is always one of these codes, so it can be grouped by code, and a token-shaped value can no longer reach it. Reasons from earlier reports, on your machine and in New Relic, are left as they were.
- Preflight now keeps each finished skill run in your local session history: its outcome, whether the model reported that outcome or Preflight inferred it, the version of the skill file it ran, and its cost and tokens. A new dashboard API route, `GET /api/skills`, summarizes the last N days (`?days=`, 30 by default, up to 90) per skill: runs, sessions that used it, cost per run, and the outcome mix split into reported and inferred. Add `?skill=<name>` for one skill's newest runs and a breakdown by skill file version. A run appears once its outcome is known and the session is next saved. This works in local mode too, with no New Relic account. Outcome notes are never stored.
- Skill names in the Skills table on Today and History now link to that skill on the Skills page.
- The Skills page now lists a skill run as soon as its session is saved, instead of only once its outcome is known. A run in progress is the top row of the skill's newest runs, with its tool calls, errors and cost so far and when it started. It reads "Running" while its agent is still working, then "Awaiting outcome" until the next prompt or skill shows how it went. A skill with no finished run yet still appears in the Skills table (for example "0 finished · 1 in progress"), so a skill link from the usage panel on Today or History no longer opens an empty page while you are running that skill. Outcomes and cost per run still count finished runs only.

### Patch Changes

- The platform adapter reference now lists a support tier for every platform: `supported` (maintainers fix bugs), `community` (updated when we can, with a request for open source help) or `deprecated`.
- A file that Amazon Q Developer CLI creates now records its content length and line count, the way a file created in Kiro already does.
- The GitHub Copilot app setup instructions now register a `PostToolUseFailure` hook. The app reports some failed tool calls, such as a read of a missing file or an unknown skill, only through that hook, so with the old instructions those calls never finished in Preflight. If you set up the app before this release, add the `PostToolUseFailure` entry from the setup instructions to `~/.copilot/hooks/preflight.json`.
- Skill runs in the GitHub Copilot app and Copilot CLI now count. Both send their skill tool as `skill`, and Preflight read the skill name only from a tool named `Skill`, so those calls were recorded with no skill name and opened no skill run.
- Lines added and removed per task no longer count a trailing newline as an extra line, so a write or edit now matches what an editor, `wc -l` or `git diff --stat` shows. Task totals drop by about one for each written or edited text that ends in a newline. Sessions recorded before this change keep their old counts, so totals from before and after are not directly comparable.
- Amazon Q Developer CLI is now marked deprecated. `preflight doctor` and `preflight install` tell you so when Amazon Q is your platform, and point you to Kiro CLI (`preflight install --kiro`). Amazon Q capture keeps working as before.
- Continue.dev is now marked deprecated, because Continue was acquired by Cursor. `preflight doctor` and `preflight install` tell you so when Continue is your platform. Continue capture keeps working as before.
- A Devin shell command that exits non-zero is now recorded as a failed call with its exit code. Devin reports every finished shell command as successful and states the exit code only at the end of the output, so failed commands used to count as successes. An exit code of 1 from `grep`, `diff` and `test` still counts as an answer, as it does for Claude Code.
- The platform comparison dashboard now shows Devin's MCP calls as recorded through native hooks, where it said they were not yet recorded.
- The Devin setup steps now list `PermissionRequest` among the hook events to register. Without it, a Devin tool call that you deny is recorded as a timeout, not as rejected.
- The platform comparison dashboard, the npm package description and the Smithery listing name Devin where they named Windsurf. The dashboard's feature coverage table now describes Devin from what its hooks send: native hooks for built-in tool calls, cost estimated from payload sizes, and MCP calls not yet recorded.
- A `gh pr create` that fails because the branch already has an open pull request is no longer recorded as a pull request your session created, even when the command is piped (`| tail`) or chained (`; echo done`, `|| true`) and so exits 0. This applies to Claude Code and Copilot CLI.
- The Kilo Code plugin snippet that Preflight's setup instructions print now starts one `preflight-collector` at a time, in the order Kilo calls its hooks. Before, a fast tool call's end could be recorded before its start. Preflight then counted it as a separate call and later recorded the start as a timeout, and a skill load could fail to open its skill run. The snippet also no longer throws an error into Kilo for every tool call when `preflight-collector` is missing from `PATH`. If you installed the snippet before, copy the new one into `.kilo/plugin/preflight.ts` or `~/.config/kilo/plugin/preflight.ts`. The Kilo Code section of the adapters reference now describes what Kilo CLI 7.11.3 actually sends.
- A Kiro shell command that exits 1 because `grep`, `diff` or `test` found nothing is no longer counted as a failed call. Claude Code and Copilot already counted it as a success. Other non-zero exits still count as failures. Kiro shell calls now also record their exit code, so they appear in the per-exit-code counts alongside Claude Code and Copilot.
- Sessions saved by the `--local` dashboard now record which skills, tools and subagents their cost went to, as sessions saved by an MCP server already did. For those sessions, the usage panel on Today and History now fills in its Skills, subagent and plugin tables, the cost of each tool, and the share of spend with attribution. Sessions saved before this change stay without that breakdown.
- opencode skill loads now record which skill was loaded and show up as skill runs, and opencode subagents (the `task` tool) are recorded as agent calls, not as an unknown tool. Copy the updated plugin snippet from the opencode setup instructions into your `preflight.js` plugin file to pick this up. The updated snippet also sends each tool call's start and finish to Preflight in order: the old one could deliver a fast call's finish first, which recorded the call twice, once as a timeout, and lost the skill name. It also keeps sending when one collector fails to start, and no longer throws an uncaught error into opencode when `preflight-collector` is not on your `PATH`. The setup instructions' known-gaps note now matches what opencode sends: a call that fails is recorded as a timeout, a shell command that exits non-zero is recorded as a success, and MCP tools are reported as unknown.
- The Pi extension snippet now files each call under its Pi session and stamps it as a Pi call. Before, it sent no session id and no platform, so Pi calls landed in an unattributed buffer. It records an MCP call under its `mcp__<server>__<tool>` name instead of `Unknown`. It also starts one collector at a time, in event order, so a fast call's result is never recorded before the call itself. A collector that cannot start, or that exits before reading what it was sent, is now skipped instead of raising an error inside Pi, where an error from the extension fails the tool call. The opencode and Kilo Code plugin snippets get the same fix for a collector that exits early. Replace your extension or plugin file with the updated snippet from the adapters guide to pick these up. The Pi setup notes also now say that a project `.pi/extensions/` file loads only once Pi trusts the project, and no longer claim that Pi's file tools lose their input metadata.
- Qwen Code shell, write, grep and subagent calls now keep their details. A shell call keeps its command, whether it looks destructive or reaches the network, and its exit code, so a failed command shows its code. A write keeps its line count, a grep its pattern and path, and a subagent call its description. The tool calls Qwen's own background memory agents make in your session, such as the auto-memory task that runs after a turn, are now discarded: they no longer count toward your calls, and their size no longer adds to the session's estimated cost, so the tokens Qwen spends on them are not shown. Gemini CLI shell, write and grep calls, which use the same tool names, keep the same input details.
- Preflight now strips API keys and tokens from every text value it sends off your machine. Before, each event, metric and log entry cleaned only a fixed list of fields, so a key in a sub-agent's name, an Edit error message, a tool name, or a model name could reach New Relic as written. Now every string is cleaned in one place for events, metric attributes and audit log entries, and again for the records the homelab forwarder posts, the OpenTelemetry payloads the proxy's OTLP receiver forwards, and the tool-call and task spans. A name that merely contains `sk-` inside a word, such as `acme/task-management-service-api` or an MCP server called `risk-engine`, is no longer cut to `…[REDACTED]`; keys that start with `sk-` are still redacted. If you pasted a key into a sub-agent name, a tool argument or a model name, or saw one echoed in an edit error, rotate it and delete the affected events and metrics from your account.
- `nr_observe_get_session_history` now caps the list at 20 sessions when `limit` isn't a number, instead of returning every stored session. A `weeks` that isn't a number now falls back to its default in the trends and platform comparison tools. A number sent as a string, such as `"50"`, still works.
- A skill run that is still open no longer loses its label when 50 other sessions become active. A long-running `--local` dashboard watches every session on the machine, so on a busy machine the run's later tool calls and turns were counted under no skill. They now stay with the run, for up to 1,000 sessions whose runs are open at the same time.
- A skill link in the usage panel on Today or History now opens the Skills page on the panel's window (7 days from Today, History's chosen window from History) instead of always 30 days. The Skills page keeps its window in the URL, so a reload or a shared link opens the same tab. When a linked skill has no runs in the window, the message now explains that a run appears once its outcome is known and its session is next saved.
- An engine that picks up its session from an ancestor process's breadcrumb, such as a Kiro server started under the same tmux server as an older Claude Code session, no longer stamps its own platform, session name, repository or "completed" outcome onto that session's checkpoints. Until its own hooks confirm the session, its checkpoints carry only the usage it recorded, so a session that belongs to another host is no longer relabelled or marked completed when the engine corrects its session id.
- A session whose usage ledger holds more than 200,000 entries now keeps the per-model cost, workflow run cost and unpriced and estimated call counts of the extra entries when it is reloaded. Preflight logs a warning the first time it loads such a session.
- VS Code Copilot Chat sessions are recorded more accurately. A tool call you skip at the approval prompt now counts as a denied call instead of a successful one. A multi-replace edit of a single file now counts that file as modified. A subagent's prompt no longer counts as a second user prompt.
- When one of the watchers that read Claude Code transcripts, subagents and workflows, VS Code Copilot Chat debug logs, or the GitHub Copilot desktop app's usage database hits an error, its warning in Preflight's log now gives the cause under `error` (for example `EACCES: permission denied` or `database is locked`), plus the error `code` when there is one. Before, the warning gave only the watcher's name, such as `WorkflowWatcher error`, so you couldn't tell a permissions problem from a locked database. The Copilot desktop app's `data.db read failed` warning now gives its cause too.

  A failure that repeats on every poll, such as a file Preflight can't read, now logs once a minute with a `suppressed` count of the repeats in between, instead of once per poll. It logs again at once after the watcher recovers and then fails again.

- The weekly Cache Hit % Trend (Adoption and Cost dashboard) and Cache Hit Rate Trend (Personal dashboard) widgets now compute from per-turn token counts, so a session that spans a week boundary no longer skews the weeks it overlaps. The trend covers the main agent's turns only, so it can sit slightly apart from the 7-day Cache Hit % widgets, which also count subagent and self-reported tokens. It also reaches back only as far as your account keeps custom events (30 days by default), so on a default account the older weeks of the 8-week chart are empty. Raise the account's custom event retention to fill them.
- The Cost per PR (7d) and Weekly Cost per PR widgets on the Adoption and Cost dashboard now count only the spend a session added inside the window or week. Before, a session's running cost total was counted in full in every week it was active, and in the 7-day figure even when it began earlier, so a window with a long-running session read far too high. The pull request counts keep the limits the Git Metrics section lists. The metrics reference now says how to read a cumulative gauge inside one time bucket.

## 1.83.1 - 2026-12-19

### Patch Changes

- A file Kiro creates is now counted as modified, and a call the Kiro IDE reports as failed, such as a read of a missing file, is now recorded as a failure, so it shows up in the failure and retry metrics.
- Corrects and extends the built-in model pricing table after checking it against the vendors' live pricing pages. Reported costs go down for two models. Claude Fable 5.2 and Mythos 5.2 had no table entry and were priced as estimates at Fable 5.1's $10 / $50, and now use their real $8 / $40, about 20% less on a typical call, directly and on Bedrock. `mistral-large-4` was priced at $1.36 / $4.18 and now costs $0.70 / $2.10 per million input / output tokens. Reported costs go up for three. `mistral-large-latest` moves from $0.50 / $1.50 to $0.70 / $2.10, the Mistral Large 4 rates it now routes to. `gpt-5.6-sol` returns from the promotional $4 / $20 to its list price of $5 / $30 now that OpenAI's promotion has ended. `gemini-4-argon` roughly doubles, from $2 / $10 to Gemini 4 Carbon's $4 / $20, the rate Google now routes it to. New models are priced: GPT-6.3 Astra, GPT-6.2 Astra, GPT-6.2 Sol, GPT-6.1 Terra, MAI Code 2 and MAI Code 2 Flash (at their promotional rates until 2027-05-17), and Gemini 4 Carbon, Neon, Helium and Hydrogen. The retired `open-mistral-nemo` model ID no longer prices at $0 in historical backfills. Cost is fixed when a call is recorded, so sessions saved before you upgrade keep their old totals, and only calls recorded afterwards use the new rates.

## 1.83.0 - 2026-12-18

### Minor Changes

- A new Anti-patterns dashboard shows anti-pattern counts by type, a trend, and the files, commands and sessions behind each one, with a short fix for every type. `deploy-dashboards` and the Terraform module both deploy it.
- `preflight cost-audit <session-id>` reprices a Claude Code session from its transcripts and prints the result beside the total Preflight saved for it, so you can see whether a session's cost reads too high (for example a session that was resumed before 1.69.0) and by how much. It only reads: it does not change the saved session or its totals.

### Patch Changes

- A pull request created with `gh pr create` through GitHub Copilot CLI is now recorded, as it already was for Claude Code. A `gh pr create` that fails because the branch already has an open pull request records none.
- `preflight doctor` now checks that the host Preflight actually sends to is reachable. The "NR reachable" line used to probe the US production host whatever your config said, so it passed for setups using `collectorHost` (such as `staging`), an EU or gov license key, or a tier with its own `collectorHost`. It now probes each tier's resolved host and names it in the result.
- `preflight install` no longer refuses to write its config files when your home directory or project folder is reached through a symlink (for example a temporary HOME under macOS `/var`, which points to `/private/var`). Writes that a symlink would redirect outside your home directory or project are still refused.

  A HOME set to an empty string no longer turns the write check off: it now resolves to the current directory, so a write outside it is refused.

- The example IT rollout kit in `examples/it-rollout/` now puts the IT tier last by default, lists only the safe-shared event types and sets `"logs": false`, so the IT account receives no file paths or commands, even on a machine where it is the only New Relic tier. Its gauges still carry tool names, `repo_url`, `project_id`, `developer` and `session_id`. The script now needs Preflight 1.82.0 or later, accepts a new install on a machine with no New Relic account of its own, and updates an IT tier that is already in a user's config when it differs from `it-tier.json`.
- A Codex, Droid, Gemini CLI, OpenCode or Kilo Code server now explains a session it cannot resolve because the engine's hook command has no `MCP_CLIENT` stamp. It logs one warning, and `nr_observe_health` reports `hook_engine_stamp: "missing"` with a hint to re-run the documented hook setup. The unstamped hook's session is still never adopted.
- Past weeks in the weekly summary now show the whole week. A week saved before it ended, or by an older version of the totals, used to keep those totals for good. It is now rebuilt once, an hour after the week ends, for the dashboard's weekly view, personal insights and `nr_observe_get_weekly_summary`. A week that started longer ago than `retainSessionsDays` keeps its saved totals, because some of its sessions may already be deleted.
- `nr_observe_get_agent_team_cost`, `nr_observe_get_platform_comparison` and `nr_observe_get_model_recommendation` now count a session that started before their window and was resumed inside it. Before, they picked sessions by start date, so that work was left out. The agent team and platform cost and tool-call figures count only the part inside the window. The model recommendation ranks such a session whole, as it ranks every session. Without `since`, the agent team and model recommendation results are unchanged.
- The dashboard's git efficiency view and activity history heatmap, the "Unpriced models" check in `preflight doctor`, and the instruction drift history loaded at startup now count a session that started before their window and was resumed inside it. They used to pick sessions by start date, so that work was missing. Each still counts only the activity inside its window: the unpriced check counts the calls made on days in its last 7 days, not the whole session's.

## 1.82.0 - 2026-12-15

### Minor Changes

- `preflight doctor` now warns when Claude Code is not starting the Preflight MCP server. A server that only lives in `~/.mcp.json` does not start until you approve it in Claude Code's prompt, so hooks keep capturing events that nothing sends. The new "MCP server registration" check looks for a user-scope entry and prints the `claude mcp add --scope user` command that fixes it. It exits 2 like other warnings, and reports that it could not tell, without a warning, when the `claude` CLI is not installed.
- Kiro CLI skill runs are now observed. When Kiro loads an Agent Skill, whether you asked for it in plain words, ran `/<skill>` or a subagent loaded it, Preflight opens a skill run for it, so per-skill outcome and quality analytics cover Kiro. Steering files and Powers are not counted as skill runs, and Kiro runs carry no skill hash, origin or owner. Only Kiro CLI's v3 engine is covered.
- Kiro CLI subagent calls now carry their metadata. Preflight records a short description of what the call is for, the size of its prompt or task, and the subagent's name where Kiro sends one, so Kiro subagent runs show up the way Claude Code and Copilot ones do. The prompt text itself is not stored unless content recording is on.
- Reported spend can now come from a JSON file. Set `reportedSpendFile` in the config file to the path of a file shaped like the stored `reportedSpend` entries, `asOf` included. Its entries replace the typed-in value for their period on Today and in Settings, where they show read-only. A relative path, or a missing, invalid or oversized file, leaves the typed-in values in place, and Settings shows why. The key is config-file only, so `PATCH /api/settings` rejects it.
- A New Relic tier can now set `"logs": false`. The first New Relic tier, the primary tier, receives a New Relic Logs entry for every tool call with its tool name, file path and command (secrets redacted), whatever its `eventTypes` say. With `"logs": false` on that tier those entries are not sent, while its events, gauges and send-health still are. Use it when the primary tier is an organization account. A machine with no New Relic account of its own now takes an organization tier with `"logs": false` through `preflight install --tier-file` without `--tier-position first`. The fleet docs also no longer say `install` only warns in that case. It refuses unless one of those two is set.

### Patch Changes

- Git efficiency now counts a tool call with its final outcome when that outcome changes after Preflight first counted it. This happens when a failure report follows a success for the same call, or when a late post completes a call that had timed out. Before, `nr_observe_get_git_efficiency` and the dashboard's git efficiency view counted a commit that later failed and missed a push that a late post showed had succeeded, and the commit cadence and the build-before-push check followed the first outcome too. The `ai.git.*` gauges sent to New Relic take the final outcome at their next harvest. A repeated report changes nothing.
- A tool call whose outcome changes after Preflight first counted it now shows its final outcome in turn analysis, retry detection, the decision tree and local `tool.failure` alerts. This happens when a failure report follows a success for the same call, or when a late post completes a call that had timed out. Before, `nr_observe_get_turn_analysis` listed the call with its first outcome, a run of failing commands that included it raised no retry alert, the decision branch it resolved kept its first outcome, and a `tool.failure` alert counted it as a success. A `--stdio` engine that holds a call until it adopts its session now replays the call's final outcome too. A repeated report with the same outcome changes nothing. Events already sent still keep the first outcome. A retry alert the final outcome calls for is raised at that tool's next call. A recovery decision after the call is recorded only if the change arrives before the next call.
- A skill that GitHub Copilot CLI runs through its `skill` tool now opens a skill run, so `AiSkillRunSummary` and the per-skill outcome fields cover Copilot CLI sessions as they do Claude Code. Copilot skill runs carry no skill hash, origin or owner.
- GitHub Copilot CLI hooks installed at `.github/hooks/` in a repository now record tool calls. Copilot CLI sends those hooks a different payload from the user-level hooks directory, and the collector used to drop it without a sign. Its tool names (`view`, `bash`, `create`, `edit`, `glob`, `task`) now map to `Read`, `Bash`, `Write`, `Edit`, `Glob` and `Agent`, so a subagent call is no longer counted as `Bash`.
- GitHub Copilot CLI shell commands that exit non-zero are now recorded as failed, with their exit code. Copilot reports every finished shell command as a successful result and states the exit code only in the result text, so these commands used to count as successes with no exit code. Failure rates, anti-pattern and task-completion signals, and the exit-code breakdown now reflect them, for both the user-level and the repository-level hooks file. Exit 1 from `grep`, `rg`, `diff` and `test` (no match, files differ, false) still counts as a success, as it does for Claude Code, and its exit code is recorded.
- Copilot CLI sessions now record the files its Read, Write and Edit calls touch. Copilot sends the file as `path`, which Preflight ignored, so files modified, files read and lines changed stayed at zero for Copilot sessions even though the calls were counted.
- Cursor's `sessionStart` and `sessionEnd` hooks, and the Claude Code `SessionStart` hook Cursor runs from `~/.claude/settings.json`, now file their session breadcrumbs under `cursor` instead of the shared `unattributed` pool. Before, a Codex, Gemini CLI, Kiro, OpenCode, Kilo Code, Droid or Copilot server whose own hooks had not filed a session yet could adopt a Cursor chat's session id and record its cost there. A Claude Code hook that inherits Cursor's environment stays under `claude-code`.
- The IT rollout script (`examples/it-rollout/install-preflight.sh`) no longer registers the MCP server at user scope itself. `preflight install` does that now, so the script only checks that `~/.claude.json` has the entry afterwards and still ends with exit 3 when it does not, for example because the Claude Code CLI is missing for that user. Its minimum supported Preflight version is now 1.81.0, so re-pin `--version` to 1.81.0 or later before you re-run it.
- Kiro shell commands are now categorized. The collector reads the command from Kiro's `execute_bash` (agent engine v3) and `shell` (engine v2) tools, so `bash_calls_by_category` is filled for Kiro CLI sessions as it is for Claude Code.
- Kiro CLI subagent calls now count as agent calls. Kiro's `invoke_sub_agent` (engine v3) and `subagent` (engine v2) tools were reported as an unknown tool before, so subagent work did not show up in agent metrics.
- On Kiro CLI, a subagent's task no longer counts as a new user prompt. A skill run that was open when the subagent started stays open after it returns, and the parent's later tool calls keep their skill attribution.
- A Bash command that starts with a long run of `NAME=value` assignments or `sudo` prefixes now classifies in time linear to its length. Before, the classifier removed those prefixes one array shift at a time, which slowed quadratically once the run passed about 10,000 tokens. With 200,000 assignments, a call took about 2.7 seconds to reach the local dashboard after its hook fired, and now takes about 0.3 seconds. Classification results do not change.
- An engine launched through `npx` now adopts its host's session once another engine that guessed that session moves to its own. Before, the parent-level watch skipped the session for good the first time it saw another engine holding it, so the npx engine stayed on its own wrong cwd guess and its host's later tool calls sat undrained. The npx engine adopts the session only once it sees that other engine still running and holding another session. A session whose holder exits, whether it crashes or shuts down cleanly, is still skipped, since it can belong to a neighbouring host.
- Codex, Droid, Gemini CLI, OpenCode and Kilo Code servers no longer adopt a session id from the shared `unattributed` breadcrumb pool. Before, one of these servers could adopt the session of another engine whose hook command names no engine, and record that session's cost as its own. Each now reads only breadcrumbs its own `MCP_CLIENT=<engine>` hook command writes. An install set up before v1.76.0 has hook commands without that stamp, so its server stops finding the hook's session and uses a synthetic session id. Re-run the documented hook setup for that engine to fix it.
- **Weekly summaries, trends, cost per outcome and session history now count resumed sessions.** These views picked sessions by the date in their file name, which is the day the session started. A session resumed after that day lost its later activity: the week it was resumed in missed it, and the week it started in got all of it. Each view now picks every session with activity in its window and counts only the part inside it. Cost comes from the session's per-day cost, and tool calls from its timeline. Tasks, tests and cache tokens scale by the session's share of its cost in the window. An older session file without per-day cost is split by its tool calls, or by time when it has none. Anti-patterns and efficiency scale the same way, so an anti-pattern count can be a fraction, and cost per outcome counts a session as that share of one outcome. An older session file with no per-day cost and no tool calls counts whole in the window it started in. A week now runs from local Monday midnight, as the week names already did. This covers `/api/weekly` and the weekly MCP tool and Slack digest, the trend tool, the cache hit rate trend, `/api/cost-per-outcome` and its MCP tool, and the session history tool's `since` filter. Weekly summaries already saved for past weeks keep their old totals: `/api/weekly` regenerates only the current week, and the personal coach reads saved weeks as they are.

## 1.81.0 - 2026-12-10

### Minor Changes

- Each skill run summary now says which version of the skill ran. On Claude Code, `AiSkillRunSummary` carries `skill_hash` (a short digest of the skill's `SKILL.md` as Preflight saw it when the run started), `skill_origin` (`plugin`, `repo` or `user`) and, for plugin skills, `skill_owner` (the plugin's author). Compare a skill's success rate before and after you edit it. The attributes are left off when the skill file can't be found, and nothing is read when `highSecurity` is on.

### Patch Changes

- A Copilot CLI tool call that another hook rewrites to failure now counts once, as a failed call with its error. The Copilot CLI reports that call with `PostToolUse` and then `PostToolUseFailure`, and neither carries a tool id, so the failure used to add a second record. The failure now takes the id of the call it follows when its input matches and no new call has started.
- The homelab server now keeps the outcome of a tool call that two processes each drained half of. A `--stdio` engine and a `--local` dashboard on one store can each drain one half of a call, and both forward it. The server kept whichever copy arrived last, so a call that succeeded could show as a timeout. It now keeps the copy that saw the call end, as the saved session file already does, and it gets the late post that amends a timed-out call.
- `preflight install` now registers the MCP server at user scope with the Claude Code CLI, as well as writing it to `~/.mcp.json`. Claude Code does not start a server that only lives in `~/.mcp.json` until you approve it in a prompt, so a user who never saw the prompt had working hooks and no data in New Relic, with no error. The user-scope entry starts in every folder with no prompt. When the `claude` CLI is not found, or refuses the registration, the install still succeeds, warns, and prints the one command to run once Claude Code is installed. Running the install again replaces the entry. `preflight uninstall` removes it along with Preflight's hooks and `~/.mcp.json` entry. A `--project` install does not register at user scope.

## 1.80.0 - 2026-12-09

### Minor Changes

- New MCP tool `nr_observe_get_agent_team_cost` reports what each Claude Code agent team run cost. In split-pane mode every teammate is its own session, so a team's spend used to be spread across unrelated sessions. The tool adds the teammate sessions to the lead session that started them and lists each member's cost.
- **Cursor and Windsurf conversations are now saved with an estimated cost.** They were saved with no cost, because no engine resolves their session and the session rollup that saves them had no estimate. Preflight now estimates each of their tool calls from the size of its input and output, at about 4 characters per token, priced at the configured model, until the conversation's first exact token report. The estimate covers tool payloads only, so it undercounts, except that a Windsurf read counts the whole file even when the agent read part of it. When two processes drain one conversation and one records the report, the other stops estimating at its next save. If the session store cannot be read, the rollup keeps estimating and checks again at its next save. The session file keeps the estimate apart from exact cost.

  On every platform, a self-report that the session rollup records no longer retires byte estimates saved for the same session, so the saved cost keeps them, as the engine already does for its own session.

- A skill can now report how its own run went. Add a step to its `SKILL.md` that calls the new `nr_observe_report_skill_outcome` tool with `succeeded`, `partial` or `failed` and an optional reason code. The run's `AiSkillRunSummary` row then carries that outcome with `outcome_source: reported`, and the new `inferred_outcome` attribute keeps Preflight's own reading beside it so you can see where a skill's self-report and the measured signals disagree. Runs that do not report keep their inferred outcome. Notes sent with a report go to a new `AiSkillRunNote` event, which is redacted, only sent when content recording is on, and routed like other personal-only events.
- Each `AiSkillRunSummary` row now has an `outcome` (`succeeded`, `partial`, `failed` or `unknown`) and an `outcome_source` of `inferred`. Preflight reads the outcome from the run's failed calls, retry or thrash alerts, anti-patterns, and whether the same skill ran again straight after it. It is a heuristic, not the skill author's verdict. The row can now arrive a little after the run ends, since Preflight waits to see whether the skill ran again.

### Patch Changes

- A tool call whose outcome changes after Preflight first counted it now changes in the saved session, task detection and quality signals. This happens when a failure report follows a success for the same call, or when a late post completes a call that had timed out. Before, the saved session kept the first outcome in its timeline entry, its test and build pass counts, and its quality signals, while the success rate showed the final one. The quality signals that depend on the amended call also follow: a Read of a file whose edit turned out to fail counts as a backtrack, and a re-edit after a test that turned out to fail counts as a self-correction. A repeated report with the same outcome changes nothing. Retry and decision tracking, git efficiency, instruction drift, turn analysis and events already sent still keep the first outcome.
- The `ai.git.*` gauges now count only the reporting session's own commits, pushes and pull requests. Before, each engine also counted the day's earlier sessions, and a session whose id was corrected counted the wrong guess's activity again under the right id. Adding `max()` per session across sessions repeated each pull request once per later session, so the Cost per PR widgets read low. Commits read from `git log` no longer count toward a session. A `--local` dashboard counts every session it forwards under its own `local-` id, the same id its cost goes out under.
- **A homelab server now shows the calls of an engine that started before it knew its session.** An engine forwarded every call under the session id it held at startup. An engine that started before its session was known held a provisional `pending-` id, which no view shows, so the homelab server never showed those calls. A `--local` dashboard forwarded every session's calls under its own `local-` id the same way. Each call is now forwarded under the session its hook named. A call that names no session goes under the engine's session once the engine has one, and is not forwarded before that.
- Added `examples/it-rollout/`, a starting point for rolling Preflight out through Jamf or another MDM tool as root. It has an install script that pins a version, merges an org-wide tier, registers the MCP server at user scope and checks the result, plus the tier definition, key helper and a README. The fleet deployment guide links to it.
- Instruction drift now counts sessions that only a `--local` dashboard observes. Each such session is saved with the hash of the instruction file it read or loaded last, so it counts once under its own project's instructions, live and after a restart. Before, these sessions had no hash and drift reported `insufficient_data` for a dashboard with no stdio engine.
- Audit events sent over OTLP (`transport` set to `otlp` or `both`) now carry their real time. They were stamped about three weeks in the future because the audit timestamp, in epoch seconds, was read as milliseconds.
- **A credential whose quoted part runs past `bash -c "…"` no longer shows the rest of its value after a blank.** In `bash -c "curl -u 'a b'\"c d"'" x'` the inner command reads `'a b'"c d"` as one word, but the value was hidden only up to its first blank, so `d` was stored in clear. The same happened after `docker login -p`, `NAME=` and the other secret flags, and inside a JSON string, `bash -c '…'` or `bash -c $'…'`. Such a value is now hidden up to the quote that ends the text's string, keeping its quotes, blanks, operators and backslashes, so the command is stored as `bash -c "curl [REDACTED]'[REDACTED] [REDACTED]'\"[REDACTED] [REDACTED]"'" x'`. When an operator, a line break, a backslash before either, a JSON `\n` or `\r`, or an earlier `[REDACTED]` comes first, a deeper level of quoting may end the command there, so the value still ends at its first blank, as before. So does a value after a `$(` or a backtick inside the text's `"`, escaped or not, as in `echo "$(API_KEY=\"a b "c")"`, since the command there reads `\"` as a quote character, not as a quote. Nothing past the text's quote is hidden, so a part after an inner quote such as `'\''`, as in `bash -c 'curl -u "a b'\''c d' x`, still shows as before.
- **Four redaction cases no longer hide an `rm`, and none stores more of a credential than before.** `curl -"u" user:pass ; rm -rf …` was stored as `curl -"[REDACTED] ; rm -rf …`, whose open quote hid the `rm` from the destructive check. curl's short flags are now read as curl receives them, so it is stored as `curl -"u" [REDACTED] ; rm -rf …`, which a second redaction stores the same way. A header after an apostrophe in prose, as in `Don't paste: http x X-Api-Key:'a"b' x" ; rm -rf …`, lost the `"` in its value, which also hid the `rm`. Such a value is still hidden only up to the next blank or operator, and now keeps the quotes, `$` and `#` in that part, with only the text between them hidden. A value whose word goes on past that quote, as in `X-Auth-Token:'a$'b\;c` or `curl -sSH'X-Api-Key:'a\'b'c'`, is still hidden whole, since the rules that hide the rest of the word read on only then. Inside a quote, a `$'…'` part after an empty header value keeps its quotes, so `bash -c "curl -H 'X-Api-Key:'$'a b' x"` is stored as `bash -c "curl -H 'X-Api-Key:'$'[REDACTED]' x"`. Inside `bash -c "…"`, prose such as `don't` leaves the inner command's quote open, and a value's own quote can close it, as in `bash -c "don't curl -u a\\'b ; rm -rf x"`, which was stored as `bash -c "don't curl [REDACTED] ; rm -rf x"` and hid the `rm`. Inside a quote, as in `bash -c "…"` or a JSON string, a value with a backslash, a `$`, mixed quotes or an unpaired quote, and no blank or operator, now keeps its quotes and backslashes, so that command is stored as `bash -c "don't curl [REDACTED]\\'[REDACTED] ; rm -rf x"`. `curl "-u" user:pass` and `curl \-u user:pass` were stored as is. Their value is now hidden up to its first blank or operator, or up to a backslash before one or before a JSON blank (`\n`, `\r`, `\t`), so a tail of the value can stay in clear, where main kept the whole value: `curl "-u" 'me:S3 CRET9' x` is stored as `curl "-u" '[REDACTED] CRET9' x`, `curl \-u "me:a b" x` as `curl \-u "[REDACTED] b" x`, and `bash -c "curl \"-u\" me:a\nb x"` as `bash -c "curl \"-u\" [REDACTED]\nb x"`. No value is hidden past the end of its word. It applies to the stored command and to recorded content alike.
- **Adding a shared tier no longer makes it the primary tier unless you ask.** `preflight install --tier-file` adds a tier last so your own account stays primary. On a config with no account of its own (a new machine, `{"mode":"local"}`, or a config with no key), the added tier was the only `nr` tier, so it became the primary tier and received your audit log entries (tool names, file paths, commands) whatever its `eventTypes` said. Install now stops before writing any file and says why. Pass `--license-key` to add your own account in the same run, or `--tier-position first` to make the tier primary on purpose, and install then says the tier is primary. The setup wizard follows the same rule. On a config whose `tiers` hold only local tiers, the message says so and points to `--tier-position first`, since a `--license-key` would not change the primary. A tier file whose `licenseKeyCommand` does not start with an absolute path is now rejected by install. `preflight validate` now reports a relative `licenseKeyCommand`, in a tier or at the top level, instead of passing a config that then stops the server at start.

## 1.79.0 - 2026-12-07

### Minor Changes

- `preflight install --tier-file <path>` adds a telemetry tier to your `config.json` from a JSON file, so you no longer edit `tiers` by hand. Your existing license key and account stay in place as a `default` tier that still receives every event and the aggregated gauges. The new tier is added last, so your own account stays the primary tier, or first with `--tier-position first` for an account that should receive everything including audit entries. A tier the config loader would reject is refused before anything is written. Running it again with the same tier name changes nothing, and an existing `tiers` array is kept. A `local` or unset `mode` becomes `both`. Put `licenseKeyCommand` in the tier file to keep the key out of `config.json`. It also works with `--target-user` for fleet installs.
- Each `nr` tier can now set its own region with `destination.collectorHost`, so an organization tier in one region no longer has to share the region of the developer's own account. A tier without it uses the top-level `collectorHost`, as before. `nr_observe_get_config`, `/api/settings` and `preflight validate` report each tier's region. `preflight install --tier-file` now keeps a tier's `collectorHost` on that tier instead of lifting it to the top level, so it no longer changes where the developer's own telemetry goes. Tier files that put `collectorHost` beside `destination` still work.
- `preflight setup` can now add a telemetry tier. In cloud or both mode, the wizard asks whether to add another tier, such as a shared team account or a directory on disk. It asks for a key command so the license key stays out of `config.json`, which event types the tier receives (safe-shared types by default), whether it gets the aggregated gauges, and whether it goes first or last, and explains that the first New Relic tier is the primary tier. Your existing account is kept as the `default` tier, and a tier that would fail to load is skipped with a message.
- `preflight setup` now asks which region a New Relic tier lives in when you add one. Pick US, EU, Japan or FedRAMP to write `destination.collectorHost` on that tier, or keep "Same as my own account" to leave it unset.

### Patch Changes

- **A homelab server now saves each session it receives to a file of its own, and the session adds those files up.** The homelab server saved a session by reading the session's file, adding the forwarded calls the file did not hold yet, and keeping the larger of each total. It and the `backfill:sessions` script were the last code to save that way. Each run of the server, and each time a session comes back after it went quiet and was saved, now writes only the calls it received to a file of its own. A call that the server and an engine on the same storage both saved counts once. Homelab sessions now count their Bash commands, which were saved as 0. The script now saves each session it rebuilds to a file of its own too. A call an older build saved without its id now counts once when the homelab server is sent it again, where it counted twice.
- Preflight now ships example configs for three setups in `examples/tiers/`: a solo developer, a small team on one shared account, and an IT-managed organization with a team account and a local archive. The fleet deployment guide has a new section on adding an org-wide tier with `preflight install --tier-file`, covering which event types are safe to send to a shared account and what an administrator cannot lock.
- Running `preflight setup` again on a config that has tiers no longer breaks it. Switching to local mode now removes the tiers, which local mode cannot use, instead of leaving a config that fails to load. A new license key, key command or account ID is now also written to the `default` tier, so that tier no longer keeps sending with the old account.

## 1.78.0 - 2026-12-03

### Minor Changes

- Preflight can now share anonymous usage statistics with the Preflight team at New Relic, if you say yes. Nothing is sent unless you say yes. An administrator can turn reports off for your machine with `NEW_RELIC_AI_USAGE_REPORTS=false` or `"usageReports": false`, but no setting can turn them on for you. You can choose in `preflight setup`, in a form your assistant shows when a session starts or at the first Preflight tool call, in a dashboard banner, or with `preflight usage-reports enable` and `disable`. Each place Preflight asks lists what a report holds and links to the field list in PRIVACY.md, and `preflight usage-reports show` or Settings in the dashboard shows exactly what is sent. Usage reports stay off with `highSecurity` or `DO_NOT_TRACK`, and in CI.

  `preflight setup` has a new look: you choose from menus with the arrow keys, keys you type are masked, and a mistyped value such as a port is caught as you type instead of ending the wizard. It needs a terminal, and exits with a message when its input is piped.

### Patch Changes

- **Instruction drift now counts each session once.** The engine added a new outcome for its session at every 30-second checkpoint, so one session counted as many sessions in `nr_observe_get_instruction_drift` and on the dashboard's `/api/instruction-drift`. When a waiting engine adopted a session that was already saved, the saved outcome counted again. Drift now holds one outcome per session id, and the newest one wins. Past the 200-session cap, the session recorded least recently is dropped first. A `--local` dashboard no longer counts its own placeholder session id, a count that grew by one at every checkpoint.

## 1.77.0 - 2026-12-03

### Minor Changes

- The Personal dashboard gains cache hit rate, its weekly trend and the share of spend caching avoided, and the Overview dashboard gains cache hit rate and the same savings share.

  The cache hit rate on the Adoption & Cost dashboard now counts cache-creation tokens in the denominator, matching the local Cache Health panel, so it reads lower than before.

- The Alerts view now has a Local Alert Rules panel. It lists each rule from `alerts/rules.json` with its type, threshold, severity, channels and whether it is firing or disabled, and lets you enable or disable, edit, add and delete rules and save them without a restart. A save is refused if the file changed on disk since you opened the page or holds an invalid rule, so hand-written rules are never overwritten. Two new dashboard routes, `GET` and `POST /api/alerts/rules`, serve the list and save it.
- A new `AiSkillRunSummary` event is sent for each skill run when it ends, with how the run went: failed tool calls, retry alerts and anti-patterns, next to its tool-call count. It joins the run's `AiSkillRun` and `AiWorkUnit` rows on `skill_run_id`, so you can see which skills run clean and which fail or loop, and read cost and duration for the same run from `AiWorkUnit`. It is shared with team and org tiers like `AiWorkUnit`.
- A tier can now receive the aggregated gauges too. Set `metrics: true` on an `nr` tier in `tiers` and it gets the same `ai.*` gauges as the primary tier, sent with that tier's own license key. Before this, only the primary tier received them, so the dashboards, alert conditions and scorecard rules that read `FROM Metric` stayed empty in every other account. Each tier keeps its own retry buffer, so one unreachable account does not delay another. `nr_observe_get_config` and the dashboard settings now report `metrics` for each tier. Logs and OTLP still go only to the primary tier.
- Session cost and tokens now count each API call exactly once. Every usage is recorded under the call's own id (the transcript message id, Copilot's response id, the Copilot SDK's call id, or a Cursor or Windsurf self-report's `report_id` and counts), and session files store those ids next to their totals. So a token line delivered again after a restart, a resumed or rehydrated session, and the `--local` dashboard and the session's engine both saving the same session can no longer add a call twice. Each engine's own session file now stores the ids of the calls it counted, and a session's cost is the union of those files rather than their sum, so a call two engines both counted is counted once. Byte-size estimates are now replaced by the next real report for the session even when another Preflight process read that report.

  `nr_observe_report_tokens` takes a new optional `request_id`, the API response's id. A report whose id the transcript already holds is not counted again. A report without one is ignored when the session is already costed from its transcript, Copilot, the Copilot SDK, or Copilot app usage, since it cannot be told apart from a response already counted. Session files written by earlier versions keep their totals.

  The unpriced and estimated-price call counts follow the same ledger, so calls from byte estimates that a real report replaced are no longer counted. Session files also keep them per day (`unpricedByDay`, `estimatedByDay`), and the dashboard's Today notice counts only today's calls for a session that crossed midnight. A session file written before this keeps counting its whole session.

  When a session file written by an earlier Preflight is merged with new usage, calls made after that file was last written, or on a day that file spent nothing on, are added to its totals instead of being treated as possibly already counted. A token report read more than 48 hours late is kept out of the day buckets by the `--local` dashboard too, as it already was by the session's own engine.

  Copilot app usage is named by the range of the app's counters it covers. When Preflight re-reads a range after a crash or a lost cursor, and the app has grown since, only the new growth is counted.

### Patch Changes

- A split-pane Claude Code agent-team teammate's saved session now records `teamName` and `teammateName`, read from its transcript, so a team's sessions can be tied to their lead. The lead's session id starts with the characters after `session-` in `teamName`.
- **The dashboard and a waiting engine now save the sum of what they drained.** A `--local` dashboard, and an engine still waiting to learn its session, saved each session it drained by reading the session's file, adding the file's cost once, and keeping the larger of each total. Once the file held more tokens than the dashboard had drained, its subagent turns' tokens were dropped. Each now saves only what it drained, to a file of its own, and the session adds those files up. A restarted dashboard writes a new file. A session that one process completed stays completed while another saves again with nothing new, and goes back in progress once a process saves new activity for it or an engine resumes it. A tool call whose start one process drained and whose end another drained is saved once, with how it ended. Before, such a call was saved as a timeout when its session had no file yet. A call whose end never comes now counts once as a timeout, where before it was dropped when its session had a file. An engine whose guess of its session stayed unconfirmed past the two-minute wait and then proved wrong left the guessed session in progress. It now saves that session completed, unless another engine runs it.
- The Cost per PR and Weekly Cost per PR widgets on the Adoption and Cost dashboard no longer overstate cost. They added up each session's running cost total once per minute, so a long session was counted hundreds of times. They now take each session's latest total first and then add across sessions. The PR count behind them still repeats an earlier session's pull requests on days with more than one session, so those widgets can read low. The metrics reference now says how to read the cumulative `ai.cost.*` and `ai.git.*` gauges.
- **Pull requests no longer count twice on the Git dashboard once their session is saved.** A pull request created or merged through the GitHub MCP server or `gh pr` counted once while its session was live and again once the session was saved, until the dashboard restarted. The same held for the session's commits, pushes and other git activity. The dashboard now matches each saved tool call to its live copy by the call's own id, so each call counts once live, after a save and after a restart. That holds even when the saved copy is filed under another repo or worktree than the live one, as with a call made outside any repo in a session saved under a repo. The match is made within one session. Some agents, such as OpenCode and Kilo Code, pass on call ids from the model provider, and some providers reuse those ids across conversations. Two sessions whose calls share an id now both count. Before, the dashboard dropped one of them.
- **An engine whose session guess stays unconfirmed for two minutes keeps the cost it drained for that session before the guess.** A Claude Code engine that took its session from the working directory's breadcrumb holds back its saves while it waits for its parent's breadcrumb to confirm the guess. After two minutes it stops holding back and saves the session's file as its own, without first counting what it drained for that session before the guess. Its saves merged its own totals into that file by keeping the larger of each, so a token report saved before the guess and one drained after it saved one report's tokens instead of two. A subagent turn it drained for that session before the guess was not saved at all. At the two-minute mark the engine now adds what it drained for the session before the guess to its own totals, so its saves, its exit save, its cost tools and its budget include it once. It adds none of the file's other cost, which may belong to another session, unless the parent's breadcrumb confirms the guess later. On native Windows the parent's breadcrumb never confirms a guess, so this is the usual path there.
- **Two engines saving one session now save the sum of their work.** Each Preflight engine used to save a session by reading its file and keeping the larger of each total. When two engines served one session at once, such as after a reload while the earlier engine was still running, each saved its own view, and one engine's work was lost. Two engines that each added $0.50 to a $1 session saved $1.50. Each engine now saves only what it counted itself for its own session, to a file of its own, and the session adds those files up, so that example saves $2. The dashboard and the session history show the summed session. A restarted engine writes a new file, and its cost tools start from the whole session.
- A PR closed without merging through `gh pr close` no longer leaves its session marked "Ready for review" on the Today view. Preflight now reads `gh pr close` and `gh pr reopen` as PR actions, alongside `gh pr merge`. As with a merge, the command must name the PR by number or URL. A close from any session in the same repo ends the PR's open state, and a later `gh pr reopen` puts the session back in "Ready for review". As with a merge, a close or reopen counts only when it succeeded and the command's exit status shows that, so one that failed, ran in the background, or ran before `| tail` changes nothing. `gh pr close`, `gh pr reopen` and `gh pr merge` now also read a PR named by its URL (`gh pr close https://github.com/owner/repo/pull/42`), not only by its number. A close through the GitHub MCP server is not read yet. The Git efficiency view's PR activity lists closes and reopens too, only those that happened. The `ai.git.pr_merged` metric sent to New Relic now counts the same merges the dashboard does. It used to count a `gh pr merge` that failed, ran in the background, ran before `| tail`, or only turned auto-merge on or off.
- `preflight install`, the Claude Code plugin, and `preflight install --copilot` now register the `PostToolUseFailure` hook. Before, Preflight never received a failed tool call from Claude Code or the Copilot CLI. A failure was recorded only when its call timed out (after 60 seconds, or 11 minutes for Bash), as `error_type` `timeout` without its error text, and after the calls that followed it, so retry detection missed retries of a failed call. Plugin users get the hook on the next plugin update. Re-run `preflight install` (or `preflight install --copilot`) to add it to an existing install. Until then, `preflight doctor` reports it as missing and `nr_observe_health` reports `hooks_installed: false`. A host that reports one call twice, such as a failed `PostToolUse` and then a `PostToolUseFailure` with the same tool use id, now gets one record for it, failed and with the error text. Session stats follow when the success arrives first: `nr_observe_get_session_stats` and the dashboard count the call as one error, and the saved success rate drops to match.
- **A destructive command after a credential inside `bash -c "…"` now stays flagged.** When a credential's value held a quote that the inner command reads as opening a string, such as `\"` or `'`, and the `bash -c` string closed first, the stored command dropped that quote. The command after it then read as quoted text, so a later `rm` was no longer flagged as destructive. This covered the secret flags such as `--token`, `NAME=` values, mysql `-p`, curl credentials, `docker login -p`, `sshpass -p`, `redis-cli -a` and unquoted credential headers, with or without a line continuation. Such a value now keeps its quotes, backslashes and `$` in place, and only the text between them is redacted, as in `curl [REDACTED]\"[REDACTED]`. Redaction cannot tell `bash -c "…"` from another quoted string such as `echo "…"`, so the same holds there.
- **A GitHub MCP pull request create or merge that fails on Cursor or Windsurf no longer counts as created or merged.** Cursor's `afterMCPExecution` and Windsurf's `post_mcp_tool_use` hooks recorded every MCP call as a success. A failed `create_pull_request` or `merge_pull_request` call still added one to `prMetrics.created` or `prMetrics.merged` and to `ai.git.pr_created` or `ai.git.pr_merged`. A call whose tool result has `isError: true` is now recorded as a failed call, so it counts nothing. On Windsurf this works only when `mcp_result` is the tool result. A failure sent as plain text still counts.
- A session's per-model usage now adds up to its total cost when several Preflight processes (a restarted engine, a second engine, the dashboard) each saw part of it. Before, a call that two processes both recorded counted twice in the per-model requests and spend while the session total counted it once, and a model saved by more than one process kept only the larger figure instead of both. The per-model spend on the Today view and the model list on a session now match what the session cost. Sessions already saved are not repaired.
- Proxied tool calls are now recorded as failures when the upstream answers HTTP 200 with a JSON-RPC `error` object (`error_type` `jsonrpc_error`) or with a tool result that sets `isError: true` (`error_type` `tool_error`). Before, both counted as successes. Dashboards or alerts built on `AiMcpToolCall` `success` may show more failures after this release. Only non-streaming JSON responses of up to 1 MiB are checked, so SSE responses are still recorded as successes.
- **A credential header after a curl `-H` bundled with other short flags is now redacted.** `curl -sSH X-Api-Key:…` and `curl -sHX-Api-Key:…` were stored with the credential in clear text. They are now stored as `curl -sSH [REDACTED]` and `curl -sH[REDACTED]`, like `curl -H [REDACTED]`. The same holds for `Authorization: Basic` and `Proxy-Authorization: Basic`, and for commands recorded inside JSON. A quoted header after a bundled `-H` already had its value hidden. The bundle is read only after `curl`, so `grep -rH`, `du -sH` and `ls -lH` are left as they are, and so is a header such as `curl -sH foo:bar`. It applies to the stored command and to recorded content alike.
- **A credential after an apostrophe in prose, inside `"$(…)"` or next to a line continuation is now redacted.** `Don't paste this: curl -u 'me:pass word' x`, `echo "$(curl -u "me:pass word" x)"`, `curl -u\` with an indented `'me:pass word'` on the next line, and `curl x \` with `-u 'me:pass word'` on the next line were stored with the credential in clear text, in part or whole. The same holds for a quoted header after `-H`, a `Name:value` header quoted before its name or after its colon (which also covers `curl -sH`), the secret flags and `NAME=` values, and for a line continuation after `curl -sH`, `docker login -p`, `sshpass -p` and `redis-cli -a`. A quoted value is taken whole only when it holds plain characters, spaces and tabs on one line, with no `#` after a space or tab. Otherwise it is read as before, so the command after it stays classifiable. A quoted header's word may go on after its closing quote, as in `-H 'X-Api-Key: a b'"c d"`. Plain characters and plain quoted parts glued there are redacted too.
- **A credential header written with backslash-escaped blanks is now redacted.** `curl -H Authorization:\ Basic\ …` and `curl -sSH Authorization:\ Basic\ …` were stored with the credential in clear text, and so were the same headers after `--header`, `--proxy-header` and `wget --header`, a key header such as `curl -H X-Api-Key\ …`, and a token after `Bearer\ `. Basic and key headers are now stored with the header hidden, as in `curl -H [REDACTED]`. A Bearer header keeps its name and hides the token, as in `curl -H Authorization:\ [REDACTED]`. An escaped tab is read the same way. So is a command inside JSON, where the backslash before a space is doubled. A tab there is written `\t` and is still not read as a blank. A header written as one unquoted `Name:value` word, such as `http x Authorization:\ Basic\ …`, is left as it is, as before. It applies to the stored command and to recorded content alike.
- **A credential quoted inside `bash -c '…'` is now redacted.** A command inside single quotes writes its own quote as `'\''` or `'"'"'`. Redaction read the first `'` there as the end of the string and stopped, so `bash -c 'http x Authorization:'\''Basic …'\'''` and the same with `Proxy-Authorization` were stored as is, and `X-Api-Key:'\''…'\''` kept its value, raw or JSON-escaped. The values of `curl -u`, `--token`, mysql `-p`, `docker login -p`, `sshpass -p` and `redis-cli -a` quoted that way were stored as is too, and `NAME=` and `--token=` values kept all but their first word. Such a quoted part is now redacted when it holds only plain characters, spaces and tabs on one line, as in `bash -c 'http x X-Api-Key:'\''[REDACTED]'\'''`. A header whose quote opens before its name, as in `bash -c 'curl -H '\''X-Api-Key: …'\'' x'`, is redacted up to the next such quote, whatever it holds, or to the end of the string when none follows, as before. An empty header such as `'\''X-Api-Key:'\''` stays empty. When the part holds anything else, a header whose quote follows the colon keeps every quote and redacts only the plain characters and blanks right after its quote, and the other rules stop at that quote as before. A backslash or `$` right before such a quote now stays in the stored text, so a later `rm` stays flagged as destructive, as in `bash -c 'curl --user pw\'\''x y; rm -rf /tmp/x'`.
- **A credential header joined to `-H` without a quote is now redacted.** `curl -HX-Api-Key:…` and `curl -HAuthorization:Basic …` were stored with the credential in clear text. They are now stored as `curl -H[REDACTED]`, like the quoted joined form `curl -H"…"`. The same holds for `Proxy-Authorization: Basic` and the other API-key headers, and for commands recorded inside JSON. A joined header must start with one of these credential names, so flags such as `du -Hs` or `grep -H` and a header such as `curl -Hfoo:bar` are left as they are. It applies to the stored command and to recorded content alike.
- Redacts more credentials in curl commands before they are stored: the values of `--oauth2-bearer`, `--pass`, `--proxy-pass`, `--tlspassword`, `--proxy-tlspassword`, `--cookie` and `-b`, and an `Authorization` or API key header written right after `-H`, as in `-H"Authorization: Basic …"`. A long option that takes a value now consumes its value the way curl does, so `--pass hunter2 --key k.pem` stores `--key k.pem` as is.
- **More credential headers in commands are now redacted before they reach New Relic, local storage or the dashboard.** A `Proxy-Authorization: Basic` header is redacted like an `Authorization: Basic` one, and curl's `--proxy-header` is read like `-H` and `--header`. A header written as one quoted `Name:value` word, as httpie takes it, is redacted too, for `Authorization`, `Proxy-Authorization` and the API-key headers: `http x Authorization:"Basic …"`, `http x 'Proxy-Authorization: Basic …'` and `http x 'X-Api-Key: …'` keep the header name and hide the value. That covers `curl -H Authorization:"Basic …"` as well. The value must be quoted, so an unquoted word such as `npm run api-key:rotate` or `http x X-Api-Key:abc` is left as it is, and so is free text such as `echo X-Api-Key: abc`. A quoted string that starts with one of these names and a colon reads the same as a header, so `git commit -m "api-key: rotate"` is redacted too. `Authorization: Digest` and a short `Bearer` value are left as they are, as before. It applies to the stored command and to recorded content alike.
- **Recorded content now hides a secret that is split across an argv array or named only by its JSON key.** With `NEW_RELIC_AI_MCP_RECORD_CONTENT=true`, `inputContent` and `outputContent` redacted each string on its own, so `{"args":["curl","-u","me:pw"]}`, `{"args":["--password","pw"]}`, `{"password":"pw"}` and `{"headers":{"Authorization":"Basic …"}}` were stored as they came. An array of strings and numbers is now also read as the command it spells, and a word that the command rules hide is stored as `[REDACTED]`, so the first two are stored as `["curl","-u","[REDACTED]"]` and `["--password","[REDACTED]"]`. A string or number under a key that names a secret is stored as `[REDACTED]`, and so is every string or number at any depth of an array under that key, as in `{"password":[["pw"]]}`. The same holds for the `value` of a `name`/`value` or `key`/`value` pair whose name names a secret, and for the second element of a two-element `[name, value]` array, so `{"env":[{"name":"API_TOKEN","value":"pw"}]}` and `{"headers":[["Authorization","Basic …"]]}` are stored as `{"env":[{"name":"API_TOKEN","value":"[REDACTED]"}]}` and `{"headers":[["Authorization","[REDACTED]"]]}`. Such a name ends in a name the `NAME=` rule or a secret flag already takes, such as `password`, `API_TOKEN`, `apiKey`, `X-Api-Key` and `aws_secret_access_key`, or in `Authorization`. Names that only start with one, such as `passwordPolicy`, `password_file`, `max_tokens` and `authorization_url`, keep their values.
- The git activity of a session that is resumed after it completed now includes the calls made after the resume once it completes again. Before, the dashboard kept the activity from the first completion until the process restarted.
- Updated `zod`, `hono`, `@hono/node-server`, `undici`, `body-parser`, `qs` and `fast-uri` to releases that fix their published security advisories, and removed a quadratic-time backslash regex from the Windows `copilot.cmd` argument quoting in `preflight install`.
- `preflight setup --retention <preset>` now takes effect on a config that already sets `retainSessionsDays`. Choosing a preset by flag or in the wizard removes the old day count from `config.json` and prints the value it removed. Pressing Enter keeps the day count, which still takes precedence.
- Git lookups for a repository are now shared across startup replay, live tool calls and the dashboard, and cached by the repository root. A session that works in many subdirectories of one repo runs git once for that repo instead of once per directory, which cuts the `--stdio` startup and dashboard git work on Windows, where each git process is slow.
- Preflight no longer counts a `gh pr merge` that never ran, and no longer clears the wrong "Ready for review" pull request. A quoted `&&` inside `"$( … )"` is no longer read as a chain operator when the substitution holds an array assignment such as `arr=(a b)`, a `case` pattern, or a `${x//(/}` expansion. A `-R`, `--repo` or `GH_REPO=` quoted into a merge's `--body` or `--subject` is no longer read as the repo it merged into, and an attached `-Racme/app` now is. A pull request on a GitHub Enterprise host is kept apart from one on github.com with the same owner, repo and number, so a merge on one no longer clears the other. Sessions saved before this release carry no host and are read as github.com.
- A text-only skill reply is now stamped with the skill run that was open when the reply was written. Before, Preflight used the run open when it read the reply's token report, so a prompt sent within about 2 seconds after a reply could drop that reply's skill or give it the next `/<skill>` run.
- The Sessions today view now shows the same sessions in every timezone near midnight, where a session that started just before local midnight could appear in one zone and not another. A pull request created yesterday now counts as ready for review in the Sessions today tile until it merges.

## 1.76.0 - 2026-11-24

### Minor Changes

- **Preview the weekly digest before it is sent.** The Alerts page has a Preview digest button that opens the digest as plain text, with a Send now action, and the new `nr_observe_get_digest_preview` tool returns the same content without sending it or needing a webhook.
- **Breaking: Preflight no longer sends the `SecurityAlert` event. Each security alert is an `AiAuditEvent` only.** Every triggered alert was sent twice, as an `AiAuditEvent` and as a `SecurityAlert` event, and no shipped dashboard or alert read the second one. Preflight now sends the `AiAuditEvent` alone, with `audit.security_alert = true`, `audit.severity`, and `audit.alert_type` set on it. Any saved query, dashboard, or alert condition on `FROM SecurityAlert` stops getting new rows. Replace `FROM SecurityAlert WHERE severity = 'critical' FACET alert_type` with `FROM AiAuditEvent WHERE audit.security_alert = true AND audit.severity = 'critical' FACET audit.alert_type`. The `SecurityAlert` `description` field has no counterpart on `AiAuditEvent`. Its `detail` field holds the tool and the file path or command instead. Rows sent by earlier versions keep `SecurityAlert`. The local audit trail and its alert classification are unchanged. A tier that lists `SecurityAlert` alongside other event types loads, logs a warning, and drops the name, so its alerts then need `AiAuditEvent` routed to it explicitly. A tier that lists only `SecurityAlert` fails at startup until you edit it to list `AiAuditEvent`, which is `personal-only`.
- **Dollar figures on Today and Sessions are marked as estimates.** A small "est." marker sits beside the spend-today figure, the Sessions workflow spend total, and each session's cost. Hovering the marker on the two totals lists why the number can differ from a bill: list prices unless a rate multiplier, data residency premium, or custom pricing file is configured, a possible sibling-model price for a model missing from the price table, cost estimated from the size of tool inputs and outputs before a session's first token report, coverage limited to this machine and the platforms Preflight hooks into, cache writes priced as ordinary input on Copilot in VS Code and the Copilot app, and invoices that can post later and use their own day and time zone.
- The New Relic account ID is now optional. Preflight sends events to the Events API endpoint that has no account ID in its URL, so the license key alone picks the destination account, and a mistyped ID can no longer cause an empty 403. `accountId` (top-level and per tier) and `NEW_RELIC_ACCOUNT_ID` are still accepted and are only needed to deploy dashboards and alerts and to query team summaries (`nr_observe_get_team_summary` now says it needs `accountId` when it is unset). `preflight setup` lets you skip the account ID, and the license key check no longer sends one.
- **Experimental: an index of the HTML reports your agent writes, served by the dashboard API.** With `experimentalArtifacts` on (config file, or `NEW_RELIC_AI_EXPERIMENTAL_ARTIFACTS=true`), `GET /api/artifacts` lists the `.html` files written with Write or Edit that still exist on disk, from the newest 20,000 audit trail rows. A file whose path the audit trail redacts is not listed. Files inside a git repo are grouped under that repo, with worktrees folded together. Other files are grouped by folder. `GET /api/artifacts/view?path=` serves a listed report in a sandboxed origin, so its scripts cannot read the dashboard API. Only files the index already lists can be opened. Off by default, and `highSecurity=true` forces it off.
- **Experimental: browse the HTML reports your agent writes, grouped by repo.** With `experimentalArtifacts` on, the local dashboard gains an Artifacts page in the sidebar. It lists each indexed report under its repo or folder, and opening one shows it in a sandboxed origin. With the flag off, the sidebar entry is hidden and the page explains how to turn it on.
- **Cursor and Windsurf agents can report their token cost while Preflight's engine is pending, and it is saved to the conversation that made it.** Their engines stay pending, because Cursor and Windsurf hooks write no session breadcrumb. A pending engine serves every chat in the window, so it cannot keep a report itself. The tool now accepts the report and Preflight's post-MCP hook records it into that conversation, using the conversation id and arguments the hook already carries. The tool takes a new `report_id` per call, and the hook saves each `report_id` once per conversation, even when another process drains the retry. A report's thinking tokens are saved in that conversation's session file, with its input and output tokens. When no hooks file runs Preflight's collector for the post-MCP event, the reply says the report may not be saved until the hook is added. Claude Code is unchanged. It does not list the tool while pending and records its own reports in process.
- **Org-reported spend, entered by hand.** Settings has a Reported spend section where you type the figure your organization reports for today or this week. Preflight stamps the time it was saved, shows it in the daily budget tile on Today beside the estimate, and greys it with a stale label once its day has passed. Clearing it removes it. The value never changes Preflight's estimate or its budget alerts. A weekly value is kept and shown in Settings only.
- Preflight now writes its model recommendation to `model-recommendation.json` in its storage directory once the recommendation reaches high confidence, so a shell hook can read it without calling an MCP tool. The file is removed when confidence drops.
- **The digest schedule setting is removed because nothing read it.** Preflight never sent digests on a timer, so the `digestSchedule` config key, the `NEW_RELIC_AI_DIGEST_SCHEDULE` variable, and the schedule input on the Alerts page are gone. Digests are still sent on demand with `nr_observe_send_digest`. To send one on a schedule, run an external cron job or CI schedule that calls `nr_observe_send_digest`. A config file that still sets `digestSchedule` loads and logs the usual unknown-key warning. To silence the warning, delete `digestSchedule` from `config.json`. `NEW_RELIC_AI_DIGEST_SCHEDULE` is now ignored without a warning, so unset it. `PATCH /api/settings` no longer returns a validation error for `digestSchedule`. It ignores the key like any other unknown key.
- Add named retention presets for local data. Set `retentionPolicy` in `config.json`, or `NEW_RELIC_AI_RETENTION_POLICY`, to one of `default` (90 days), `gdpr-minimisation` (30), `soc2-audit` (365), `hipaa-audit` (2190), or `minimal` (7) instead of looking up a day count. `preflight setup --retention <policy>` writes the choice without a prompt, and the setup wizard now asks for it. An explicit `retainSessionsDays` still wins over a preset. Presets govern only the local session, weekly summary, and ledger files. They do not change data already sent to New Relic.
- **Session detail can copy the session as Markdown or JSON, or copy a link to it.** The Session Detail dialog opened from the Today view has three header buttons. "Copy as Markdown" puts a short summary on the clipboard: name, start time, duration, cost, tool calls, model, tokens, and up to three anti-patterns with their file paths. "Copy as JSON" puts the session summary object, pretty-printed. "Copy link" puts a URL on the clipboard that opens the session in the Sessions view. The link opens on the machine running the dashboard, since the dashboard is served from localhost. No button makes a new request. Anti-pattern commands are left out of the Markdown and the JSON because they are raw shell text.
- **Today shows completed-task counts, average task duration, and average tool calls per task.** The dashboard had no view of task completion, so the numbers were only available through the `nr_observe_get_task_completion_rate` MCP tool. Today now has a "Tasks (this process)" block that reads a new `GET /api/task-completion` route. The block reports the completed task count, average duration, and average tool calls per task since the dashboard process started, so the counts start again after a restart and are not limited to today. It shows an empty-state line until a task completes.
- You can now confirm where multi-tier telemetry is going. Preflight logs the resolved tiers at startup, and `nr_observe_get_config` and the dashboard's `/api/settings` return `tiers` and `primaryTier` (names, destinations, event types, no license keys). `nr_observe_get_config` also shows write and failure counts for each local tier, so a tier with a bad path no longer fails silently.
- Each skill run now has one New Relic row with its cost, tokens and duration. Preflight emits an `AiWorkUnit` event when a run ends, with `cost_usd` and tokens summed from the run's `AiTurnCost` tool rows up to the time it is sent, a wall-clock `duration_ms`, and `agent_id` and `parent_session_id` when a subagent opened the run. Cost covers the run's tool calls; a skill's text reply stays on its `AiTurnCost` response rows. Cost per run and duration per run by skill are now one query on one event. No existing event changes.

### Patch Changes

- **Antigravity calls from two conversations no longer pair with each other.** The collector set an Antigravity call's `toolUseId` to its `stepIdx`, which counts steps within one conversation, so two conversations can both have a step 3. An engine that drained both, such as a `--local` server, could pair one conversation's pre with the other's post, recording one call with the wrong tool, timing and session and the other as a timeout. The id is now `<conversationId>:<stepIdx>`, so it is unique across conversations, and `AiToolCall.tool_use_id` for Antigravity calls carries that form.
- **A session's tool calls are no longer lost when several Preflight engines start at once.** Each engine writes a heartbeat file naming its process so the others know its session's buffer has an owner. Another engine that read that file in the instant it was being written saw no owner, archived the session's buffer as an orphan, and deleted the heartbeat, so the session's engine counted none of the calls captured before it started. The heartbeat is now written to a temporary file and renamed into place, so other engines see either no heartbeat or a complete one. When Windows refuses the rename because antivirus holds the file, the engine writes the heartbeat directly instead, so it always has one.
- The tool selection score saved with each session now attributes more calls to the subagent that made them. Preflight re-runs the subagent lookup when it saves the summary, so parallel subagents reading the same file are no longer counted as one agent re-reading it.
- Daily budget alerts now follow your local day, the same day your daily spend is counted in. Before, the budget tracker reset at the UTC day boundary, so outside UTC an alert could fire a second time mid-day or fail to fire after local midnight. Weekly spend is a rolling 7 days, so a weekly alert no longer resets at an ISO week boundary. It fires again only once that spend falls 10 percentage points below the threshold (for example under 70% for the 80% alert), and the weekly alert rule clears on the next evaluation tick after that point (every 30 seconds by default). Spend that hovers at the threshold does not re-alert. The 10 point margin is a source constant (`WEEKLY_REARM_MARGIN_PCT`) with no config option.
- **Daily and weekly budget status read zero after a restart, and a threshold crossed before it fired again.** A restarted process now starts the daily and weekly spend from what the period already has recorded, so `/api/budget` shows it before the first cost event. Thresholds that spend already crossed are marked fired without alerting, so only a newly crossed threshold alerts.
- The Bash classifier now flags a destructive command that bash builds at runtime: the argument of `eval`, the `-c` script of `bash`, `sh`, `zsh` or `dash` in command position (also behind `command`, `builtin`, a reserved word such as `then` or `do`, or a `NAME=value` assignment, but not `sudo`, `env` or `xargs`), and a brace group in command position such as `{rm,-rf,x}`. Shells nested more than three levels deep are flagged when their raw text matches a destructive pattern. Quoted text such as `echo "eval is fine"`, a brace group used as an argument such as `echo {a,b}`, and a harmless `bash -c 'echo hi'` stay unflagged. Known misses: `eval` inside backticks, `bash` flags before `-c` such as `--norc`, `--login` or `-O extglob`, and quoted brace items such as `{rm,'-rf',x}`.
- A Bash command that a secret redaction rewrites is still flagged destructive or network. The hook collector now classifies the raw command before redacting it and stores only the two flags beside the redacted text. Events from an older collector are still classified from their stored text.
- **A skill run no longer absorbs the rest of the session on installs that send no prompt events.** A skill run closed only on the next prompt or the next skill, so a hook install without `UserPromptSubmit` kept one run open for every later tool call and charged it the session's remaining cost. In a session that has never sent a prompt event, the main agent's run now also closes at its first tool call that starts more than 30 seconds after the session's last call ended, the task detector's idle timeout. A gap over 30 seconds from model thinking ends the run early in those sessions. A subagent's call never ends the gap, since the main agent is waiting on it. Once a session sends a prompt, only the next prompt or skill closes the run. A subagent keeps the run it started under. The closed run's `AiWorkUnit` closes at the gap and ends at the run's last call, not at the next skill.
- **A session split across files no longer counts its byte estimates twice when one file has no ledger.** A file saved by a build from before the byte-estimate ledger holds its estimates in its totals but does not say which share they are. Combining it with a file that has a ledger read its whole total as exact cost, then added the other file's ledger on top, so a session with $1 exact and $4 estimated showed $9. The same happened to its tokens and to its estimated and unpriced call counts. A file without a ledger is now read as holding the ledger the combined record keeps, so its total is compared with the other file's whole total and the session shows $5.
- **A session split across several files is listed once, with its activity added up.** Some sessions were saved as one file per day they were resumed, so history listed them several times and the session's own page showed only one piece. Preflight now combines a session's files into one record when it reads them, recovered files included. Files that share a tool call on their timelines are copies of the same activity and keep the larger value; files that share none hold separate activity and add, byte estimates included. A file with no timeline keeps the larger value. A load limited to recent days combines only the files in that window. The next save of the session writes the combined record and renames the other files to `*.merged`, which nothing reads and retention deletes by age. Separate activity in a file with no timeline is not added.
- **The Copilot SDK extension no longer loses a token line that races a buffer drain.** A line the extension wrote while a drain was reading the buffer could land in a file the drain then deleted, so the session under-reported token cost for that API call. The extension now writes through the same drain-safe writer as the collector. It is still one plain JavaScript file that users copy to `~/.copilot/extensions/preflight/extension.mjs`, now built from `src/hooks/copilot-sdk-extension.ts` by `npm run build:copilot-extension`.

  **Installing again now upgrades an extension installed by an earlier version.** The install used to leave any existing `~/.copilot/extensions/preflight/extension.mjs` in place, so users who already had the old extension kept the version that could lose lines. The install now replaces a Preflight extension whose content differs from the shipped one, writing a temp file and renaming it. An identical file is left alone, and a file without Preflight's marker is never overwritten.

- **A server that picked another session from a shared breadcrumb now switches to its own.** A server can pick its session from a breadcrumb above its own parent process, such as one an older Preflight version left on Linux at a tmux server two sessions share. It now switches to its own session as soon as its own hooks write their breadcrumb, and that session starts from zero rather than with the other session's tasks, lines, tests, quality signals and fired budget alerts. The other session's live server keeps its heartbeat.
- A curl command's credentials are redacted at capture. The value of `-u`, `-U`, `--user`, `--proxy-user` and `-t` is stored as `[REDACTED]`, whether it follows the flag as the next word, in the same word (`-uuser:pass`) or after other short flags (`-sSu user:pass`). Other curl options and their values, such as `-T` or `-o -t.txt`, are kept. A curl or mysql command right after a JSON escape or ANSI colour code, as in recorded tool input (`cd /tmp\ncurl -u user:pass`), now has its password redacted too. Before, a mysql `-p` password in that position was stored as is. Recorded tool input and output now redact each string before it is JSON-encoded and before the length cap, so a JSON escape such as `\u001b` or `\"` can no longer hide a password from the pass, a token cut short by the cap is still redacted, and the stored content stays valid JSON where a quoted secret used to swallow its closing brace. A string that starts past the cap is stored as `...[truncated]`.
- **`AiCodingTask` events for a task that ends without another tool call are sent right away.** A task closed by the idle timeout, by the end of a turn (the `Stop` hook), or by `nr_observe_mark_task_boundary` was only sent to New Relic when a later tool call arrived, so the last task of a session was often never sent. Each of these closes, and shutdown, now sends the finished task, runs its anti-pattern checks, and scores it right away. A `--stdio` server that has not resolved its real session id still scores tasks locally, and holds them for sending. Once it adopts an id it sends only the held tasks whose every tool call belongs to that session, and drops the rest.
- **`ai.retry.alerts_total` and `ai.retry.tokens_wasted` now reach New Relic.** These tool-call thrashing metrics were documented but never sent, so queries returned no data. Once a thrashing alert has fired, each metric harvest reports the session's running totals, like the other cumulative gauges, so chart them with `latest()` or `max()`. They are not suppressed by `companionMode`, because they count tool-call thrashing rather than cost.
- **Today and Sessions now say once that costs are estimates.** A "Costs are estimates." note with the same hover explanation as the "est." marker sits at the top of Today and Sessions whenever the page shows cost figures, so the forecast, average cost per session, cache savings, model and tool costs, live session costs, and turn cost totals that had no marker are covered.
- **An engine that exits soon after guessing its session from the working directory keeps the session's earlier cost.** A Claude Code engine that took its session from the working directory's breadcrumb waits up to two minutes for its parent's breadcrumb to confirm the guess before it counts the session's saved cost. If it stopped within that window, its exit save merged its own totals with the session file by taking the larger of each, so the smaller side was lost. For example, a token report saved before the guess and one drained after it saved one report's tokens instead of two. Activity it drained for that session before the guess, such as a subagent turn, was not saved at all. The exit save now does what a confirmation does first: it saves that earlier activity and adds the file's totals to its own. An engine still unconfirmed after the two minutes saves as before.
- **History's spend KPIs, daily spend chart and Model performance now count resumed sessions, and agree with "What's contributing to your spend".** They used to read the latest 200 sessions and keep the ones that started in the window. A session resumed inside the window was missed, or counted in full on its start day. They now read the same windowed data as the contributing panel: each session active in the window, with only its in-window cost and tokens, and the daily chart puts that cost on the day it was spent. The 200-session cap no longer limits them, so the "sample doesn't reach back" note is gone.
- **A homelab server no longer drops tool calls that arrive after a session was saved.** The server holds each session's forwarded calls in memory and saves them once the session goes quiet for about three minutes or the server stops. The save took the larger of the saved count and the new one, so a session that went quiet and then resumed, or that spanned a server restart, kept only its earlier total: a batch of 3 calls on a saved session of 12 stayed at 12. The server now adds new calls to the saved count and per-tool breakdown. It saves each call's `toolUseId` in the session's timeline and skips a call its saved timeline already holds, so a resent batch of recent calls is counted once. The server now rejects a batch with any call that lacks a `toolUseId`, since it could not tell that call from the others.
- The warning about an unrecognized `MCP_CLIENT` or `NEW_RELIC_AI_PLATFORM` value now prints once per install instead of on every tool call, and prints again if you change the setting to another unrecognized value.
- **An assistant started from a Claude Code terminal keeps its own session, and Claude Code no longer adopts it.** Before, a Codex, Droid, or Gemini CLI hook command that names no assistant, as older setups do, inherited Claude Code's environment when run from a Claude Code terminal. The collector filed its session breadcrumbs and tool calls under Claude Code, so that assistant's Preflight server never found its session, and a Claude Code server in the same directory could take it over. The collector now files a hook under Claude Code only when `CLAUDE_CODE_SESSION_ID` is unset or names the hook's own session. A Claude Code build that never sets `CLAUDE_CODE_SESSION_ID` keeps the old behavior.
- **`NEW_RELIC_AI_MCP_LOG_LEVEL` and `NEW_RELIC_AI_LOG_LEVEL` are honored at startup.** The `--log-level` flag used to default to `info` and overwrite `NEW_RELIC_AI_LOG_LEVEL`, so both variables were ignored. The level now resolves in this order. The `--log-level` flag comes first, then `NEW_RELIC_AI_MCP_LOG_LEVEL`, then `NEW_RELIC_AI_LOG_LEVEL`, then the config file's `logLevel`, then `info`. An invalid value from any source, the flag included, is skipped. The config file's `logLevel` now takes effect on stderr too. It was ignored before.
- A `--stdio` engine that starts before it knows its own session id no longer mixes other sessions' tool calls into its tasks, anti-patterns, latency, retry alerts, quality signals, turns, git activity, workflow runs and audit trail. Those now hold only its own session's calls, as its tool-call count already did. Other sessions' prompts and Stops no longer start or close its tasks and turns. Once it learns its id, its own calls, token reports, prompts and Stops from before then reach those trackers in the order they arrived, so each tool burst gets its own cost and each Stop closes its task.
- **A token report from a Cursor or Windsurf agent now reaches the budget, Model Usage and the live cost tile.** The pending engine saved the report to the conversation's session file, but the budget never updated, Model Usage hid that conversation, and the live tile got no cost update. The engine now saves the conversation at once and updates the daily and weekly budget from the saved files. While a `--stdio` engine is pending, its session budget follows the conversation that made the report. A `--local` process keeps its own session budget. When the engine adopts its session, session alerts start over from that session's saved total, so an alert another conversation fired no longer blocks the session's own. Model Usage in a `--stdio` engine now reads every other session from its file, because the engine's own tracker holds only its own session. Each report still counts once, also after the engine adopts the conversation. Reports from a pending engine still do not reach New Relic.
- A background subagent is now attributed to the skill run that spawned it. Before, its calls carried the run the main agent had open when Preflight first processed one of them, so a prompt typed while the subagent worked, such as `/simplify`, took its `AiToolCall` and `AiTurnCost` rows. Preflight now reads the spawning `Agent` call's id from the subagent's `agent-<id>.meta.json` sidecar and pins the subagent to the run open when that call started. A run the subagent opened itself is kept. Without a sidecar id, or when the `Agent` call's start was not seen, the old behavior applies.
- A background subagent keeps the skill run that spawned it even when Preflight reads its transcript before it processes the spawning `Agent` call's start. Before, that pin was dropped, so the subagent's first calls carried the run the main agent had open when Preflight first processed one of them, such as a later `/simplify`. The pin now waits for the `Agent` call's start and applies then.
- A session in the "Sessions today" tile now leaves "Ready for review" when its pull request is merged from a separate clone of the same GitHub repo, not only from a worktree of the clone that opened it. Preflight now saves the pull request's `owner/repo` alongside its number, read from the same URL in the `gh pr create` or GitHub MCP output, and matches the merge on `owner/repo#N`. A `gh pr merge` gets its repo from `-R`/`--repo` or a `GH_REPO=` prefix, which used to stop it matching at all, or else from the repo's only remote. Without `-R`, a merge in a repo with more than one remote, such as a fork clone with `origin` and `upstream`, still matches only within its own clone, unless `gh repo set-default` has saved a default repo. A merge by a session that started before midnight now clears a pull request opened today, and a session that started before midnight and opened a pull request today now reads "Ready for review". Sessions saved before this release have no recorded repo, so a merge from another clone still leaves their pull requests open.
- The storage directory no longer keeps one empty file for every token report a Cursor or Windsurf hook recorded. The retention sweep now removes these duplicate-guard files once they are 7 days old, and each conversation's `self-reports` folder once it is empty. A retried hook call still cannot record the same report twice, because its retries land within seconds.
- **A pending engine no longer counts another session's call after it adopts its own session.** When the store swap could not take a claim of another session's buffer, the adopted engine later read that call and counted it under its own session. The call now counts only in its own session.
- **More passwords passed as command arguments are now redacted before they reach New Relic, local storage or the dashboard.** This covers an `Authorization: Basic` header passed with `-H` or `--header`, the password after `-p` in `docker login`, the password after `-p` in `sshpass`, and the password after `-a` or `--pass` in `redis-cli`. It applies to the stored command and to recorded content alike. Each rule applies only to its own command, so `docker run -p 8080:80`, `redis-cli -p 6380` and the `ssh -p 2222` that `sshpass` wraps are left as they are.
- **Other web pages can no longer change the local dashboard's state.** A page open in your browser could send the dashboard a `POST` with no body, such as `/api/digest/send`, which needs no CORS preflight. It could not read the answer, but the route still ran, so it could send your weekly digest to the configured webhook. A sandboxed page with a `null` origin could do the same. The dashboard now answers 403 to any request other than `GET` that the browser marks as coming from anywhere but the dashboard itself, from a `null` origin, or from an origin other than the dashboard's own. The dashboard's own pages, including behind a reverse proxy that rewrites `Host`, and clients that send no `Origin` header, such as `curl`, work as before.
- Two cost-accounting gaps are closed. After a `--local` restart, Model Usage keeps the requests a session made before the restart instead of counting only the ones after it. Replies in a text-only skill run (a `/<skill>` prompt that makes no tool calls) now carry the skill's name and run id on their `AiTurnCost` rows, so the adoption-cost dashboard's USD / Run no longer drops their cost.
- A session resumed after Preflight saved it as completed no longer shows **Status: Completed** in Sessions while it keeps running. A later in-progress save now replaces the completed outcome. Restarting the dashboard server with no new activity still leaves the session completed. A resumed session reads in progress while its engine runs, even before it makes a new call, and completed again once that engine exits.
- **Compute Waste no longer counts normal work as retries.** A run of successful tool calls with similar inputs, such as reading different line ranges of a file or starting several subagents, used to count as a retry and mark the card "Needs attention". A retry now needs a failed call first, and a successful call after it counts only when it repeats the failed call's input exactly. The comparison ignores per-call timing, ids, outcome and output fields, so an identical retry still matches when Claude Code reports each call's duration. Each repeated call is also charged once, where a burst used to be charged again each time the window moved. Retry token totals in `nr_observe_get_compute_waste`, `nr_observe_get_retry_alerts`, and `ai.retry.*` usually drop as a result. A run of failures that follows a success now alerts the same way as one with nothing before it, as long as no earlier failure of that tool is still in the window.
- **A server no longer adopts another assistant's ended session from a shared directory.** When two Claude Code sessions shared a directory and the first had exited, a Kiro server starting in that directory could adopt the ended session from the copy of its breadcrumb kept for older servers. The hook collector now also records each session it files under its assistant, and a server skips any old-layout copy whose session an assistant recorded. Breadcrumbs from a 1.73.0 or earlier collector record nothing, so they still count as before. The record is touched on every hook and cleaned up after 7 idle days, like the per-directory breadcrumbs.
- **Activity a pending server collected is counted once when it adopts its session id.** While a `--stdio` server waits for its session id, it collects hook events, self-reported token counts and subagent turns for every conversation on the machine. Before, a server that adopted its session id never saved what it had collected for that session itself, and another conversation's collected activity was lost when its one save failed. Now the server saves what it collected for the session it adopts before it seeds from that session's file. Each other conversation's collected activity is saved at every checkpoint until a write succeeds, and a failed write or a rollup that fails to build does not block the server's own save. A subagent turn collected for another conversation no longer adds to the server's own cost. A session file keeps the larger self-report count.
- A session the dashboard or a pending engine observed now saves how many tasks it completed, instead of 0. Each session's task count comes from that session's own tool calls and Stop or prompt events, so two sessions in one process no longer share a count.
- **View sessions →** links from Today's Needs attention, the Git view, and the usage panel no longer open an empty Sessions list when a linked session is older than the newest 50. Sessions now fetches the linked sessions by id, and `GET /api/sessions` accepts an `ids` parameter for that. The "not found" note appears only after that fetch finishes.
- When two Preflight engines of one session run at once and the one named in the session's heartbeat exits first, the other one now takes the heartbeat back at its next checkpoint. Before, it ran with no heartbeat, so a `--local` dashboard or a pending engine could drain its buffer beside it.
- Cursor and Windsurf tool calls now record how much they read and wrote. The hook collector sizes Cursor's shell output, MCP results, file reads and edits, and Windsurf's edits and MCP results, from the payload fields that carry them. A Cursor read or edit has no pre event, so its input size now comes from the post event. These sizes add no estimated cost yet. The size estimate covers only the session its engine owns, and no engine owns a Cursor or Windsurf conversation. A call that reports its own tokens through the hook records no output size, so a size estimate cannot count its result on top of the report. Windsurf's `post_read_code` sends no file content, so the collector sizes the read with one stat of the absolute file path, and records 0 when the path is relative, missing or not a regular file. A Windsurf edit's input size now counts its edits rather than its file path. Windsurf sends no command output, so a Windsurf command still records no output size.
- A tool call whose start and finish two Preflight processes picked up now counts once in the saved session's tool call and Bash counts instead of twice. This happened when an engine restarted while the old one still ran, or when a dashboard server or a second engine drained hook events next to a session's engine. Tests run, builds and lines added still count such a call twice. The fix matches calls by tool use id within a session. A call from a platform that sends no id can still count twice when its finish cannot take the id minted at its start: a finish with no start, or one more than 40 minutes after it.
- The documented hook setup for Codex, Droid, Gemini CLI, OpenCode, and Kilo Code now names the engine, so their tool-call hooks file session breadcrumbs under that engine and no longer share the `unattributed` pool with every other unstamped engine. Codex, Droid, and Gemini CLI hook commands start with `MCP_CLIENT=<engine>`, with a Windows form in the docs. The OpenCode and Kilo Code plugin snippets set `MCP_CLIENT` in the collector's spawn options. Existing installs without the stamp keep resolving through `unattributed`. Add the stamp to your hook config to stop sharing.
- A tool call is now attributed to the skill run that was open when the call started, not the one open when its record was written. Before, a call that finished after the next prompt, such as a long `Bash` command the user interrupted to type `/simplify`, carried the new prompt's skill on its `AiToolCall` and `AiTurnCost` rows. Calls whose start Preflight did not see, for example across an engine restart, keep the old behavior.
- A hook event that follows a torn write to the hook buffer is now recorded. Before, when a write was cut short and the marker that ends it also failed, as on a full disk, the next event was appended to the fragment and both were dropped. Each event now starts with its own line break, so a fragment can no longer swallow the event after it.
- **Pull request status and Git Efficiency now read each Bash command one way.** Preflight read a command twice before classifying it: once to drop heredoc bodies, once to split it into commands. The two reads handled backslashes, `#` comments and `$( … )` inside double quotes differently, so they could disagree about what a command ran. A `gh pr merge` could then go uncounted, and quoted text could count as a git step. One example is the `git status` in `git commit -m "$(echo "a; git status")"`. Both now come from a single reading. A `"$( … )"` with a quote inside it no longer splits the command, and an escaped `\<<` is no longer taken for a heredoc. When the reading is unsure, the merge still goes uncounted rather than counted by mistake.
- A call made before its session id is known is now counted even when the engine waits more than 5 minutes to adopt its session. While its id is pending, an engine writes a `pending-<pid>.pid` marker to the storage directory, and cleanup leaves the no-session buffer alone while any such marker names a live process. Before, cleanup archived that buffer after 5 minutes without writes, and the engine adopted its session without ever counting the call. With no live pending engine, cleanup still archives the buffer after 5 minutes, and it removes markers whose process has exited.
- A call made before its session id is known is now counted when the engine that saw it exits before adopting that session, as long as a session is adopted within 5 minutes of the last such call. The call stays in the no-session buffer until the engine that adopts the session counts it, once. Before, a still-pending engine could drain the buffer, save no tracker count, and exit, so the call was dropped. If no engine adopts within 5 minutes, cleanup archives the buffer, which keeps it on disk without counting it.
- Today's "Where today's spend went" panel no longer shows "No sessions in this window." just after midnight while sessions are still active. It now counts every session that overlaps today, and each one contributes only its share of today's spend and tokens instead of its lifetime totals. A session with no recorded cost still counts, with its tokens pro-rated by its share of today. The 7, 30, and 90 day windows are unchanged.
- **History's "What's contributing to your spend" and the windowed cost per tool now count resumed sessions.** A session keeps its start date in its filename. These views picked sessions by that date, so a session started before the window and resumed inside it was left out. They now include every session with activity in the window and count only the part inside it: cost from the session's per-day record, and calls from its timeline, or from its call count scaled by its cost share when the timeline dropped older calls. The window starts at local midnight, like the rest of History. History's Tools table now takes its calls, cost and share from that windowed data, and shows no rows when that data has none. Other windowed views still pick sessions by start date too.
- **`AiWorkflowRun` reports when an `Agent` call started and counts its subagent's calls.** `started_at` is the `Agent` call's start, and the event `timestamp` is its end. `tool_call_count` and `child_agent_count` count the tool calls and `Agent` calls recorded for the spawned subagent, matched by its `agent_id`, until the `Agent` call returns. A call that resumes a subagent also counts that subagent's calls left over from earlier calls. A call that outlives the 30-minute timeout emits a timed-out row with `0` counts, then a completed row with the counts. A background `Agent` call returns at launch, so its counts are usually `0`. A tool call whose `PreToolUse` was lost, for example across an engine restart, now starts one reported duration before its `PostToolUse`.

## 1.75.0 - 2026-11-19

### Minor Changes

- **Today shows the daily budget next to the other spend KPIs.** When a daily budget is set, the Today KPI strip adds a daily budget tile. It shows the same total as the spend today tile, the cap, and the percent used, rounded down. The percent used turns amber at 50 percent of the cap, the amount turns amber at 80 percent and red at 100 percent, and the tile says "over budget" once the cap is passed. With no daily budget set, the strip is unchanged.
- **Tool-call events no longer carry your transcript path, and several event attributes are now correct.** `AiToolCall` stops sending `transcriptPath`, which held your home directory and so your OS username. `AiRetryAlert` now carries `event_version`. `AiContextSnapshot` is sent only by the process that owns the session, and its `session_id` is the session the snapshot was measured in, not whichever session the sending process happened to hold. A proxied tool call that fails with a non-2xx HTTP status now sets `error_type` to `http_4xx`, `http_5xx` or `http_error` on both its `AiMcpToolCall` and its `AiToolCall`. A JSON-RPC error returned with HTTP 200 still counts as a success.
- Every event Preflight sends to New Relic or writes to a local tier now carries `instrumentation.provider`, `instrumentation.name` (both `"preflight"`), and `instrumentation.version`, so you can filter Preflight events apart from other instrumentation.

### Patch Changes

- **A digest sent to an invalid Slack webhook is reported as a failure.** A webhook URL that redirects (seen with a revoked Slack webhook) is now reported as a failed send. Before, the send followed the redirect and reported success although nothing was delivered. A redirect is no longer followed. The Alerts page and `nr_observe_send_digest` now report that the webhook URL looks invalid or revoked, without echoing the URL.
- A `--stdio` engine that resumes a session started before the 7-day window now counts only that session's in-window days in the weekly budget. Before, it added the session's whole saved cost, so a session from three weeks ago with $40 saved and $2 of it this week read $44 weekly after a $4 turn and fired the 50, 80 and 100% weekly alerts. It now reads $6. The daily figure and the session cost are unchanged. A saved byte estimate on an earlier day counts once in the week, and leaves it when an exact report replaces the estimates.
- Setting `otlp.transport` to `otlp` or `both` now actually sends events and metrics over OTLP, as `docs/ADVANCED.md` describes. Before, the setting never reached the harvest scheduler and everything went to the New Relic APIs. For runs observed live, `AiWorkflowRun` now carries `token_reconciliation_delta`, the gap between the run's rollup tokens and the sum of each subagent's latest turn. An `otlp.endpoint` that is rejected, such as plain http to a non-loopback host, logs a warning and falls back to the New Relic APIs instead of stopping the server. Local tier files now file `AiAuditEvent` and `SecurityAlert` events under their real day instead of a 1970 file.

## 1.74.0 - 2026-11-18

### Minor Changes

- Skill runs that make no tool calls now show up in New Relic. A `/<skill>` prompt that Claude answers with text only used to leave no rows, so run counts undercounted. Preflight now emits one `AiSkillRun` event when each skill run opens, for every run, and the skill run counts on the adoption dashboard include them. Runs that have tool calls keep their `AiToolCall` and `AiTurnCost` rows, which still carry the same `skill_run_id`. The cost of a text-only run's replies is not yet attributed to the skill, so USD / Run is understated for skills that have such runs.
- The Skills, Subagents and Plugins tables under "What's contributing to your spend" now show each token category's dollar cost next to its token count in the row's hover, for example "Cache read 30.0k ($0.09)". This shows which category drives a row's cost, since cache-read tokens cost far less than input or output tokens. Costs are priced per model as they are recorded, so sessions saved before this release show tokens only, and a row that includes such a session also shows tokens only.

### Patch Changes

- Dashboard, Git view, and doc copy now describes activity instead of productivity. The Git view heading "Velocity & Workflow" is now "Commit Pacing & Workflow". On the Adoption & Cost dashboard, "Team Leaderboard" is now "Team Activity", "Outcome Leaderboard (7d)" is now "Task Activity Leaderboard (7d)", and "Assisted Hours per Developer (60d)" is now "Session Hours per Developer (60d)". On the personal dashboard, "Most Productive Day of Week" is now "Tool Calls by Weekday". The README and SCORECARDS wording changes match. No metric, query, or computed value changed. The per-developer leaderboards still show Lines Added and Tests Passing % for each developer, and the Efficiency Score by Developer panels are unchanged.
- **Older and newer Preflight versions keep finding the right session as you upgrade.** The hook collector still writes session breadcrumbs where servers from before this release look, so a server pinned to an older release keeps resolving. A current server reads those copies only when no assistant-tagged breadcrumb names the same session, so it does not adopt another assistant's session from a collector that has been upgraded, and only when the copy was written since the server started or a fresh ppid breadcrumb names the same session. A collector from 1.72.0 or earlier writes only the old layout and names no assistant, so a current server of another assistant can still adopt a session such a collector is still hooking. A server restarted mid-session resolves from an older collector's breadcrumb on the session's next tool call. A cwd breadcrumb filed under an assistant counts while its session logged an event in the last 12 hours, judged by that breadcrumb or a ppid breadcrumb naming the same session, so a long session behind a 1.73.0 collector keeps resolving while it stays active (on native Windows, one idle past 12 hours resolves on its next event), and a session that ended yesterday no longer shadows a live one. A server prefers its own assistant's breadcrumbs over unattributed and older ones. An assistant name spelled differently, such as `MCP_CLIENT=Kiro` or `claude_code`, is now recognized by both the hook and the MCP server, and events are tagged with the registered name (`kiro`). A name Preflight doesn't know, such as an inherited `MCP_CLIENT=vscode`, no longer hides Claude Code. When nothing else identifies the assistant, or a hook names `generic-mcp`, that hook files its breadcrumb as unattributed, and an unknown name that leaves the breadcrumb unattributed prints a warning.
- The Bash classifier no longer misses `rm -rf` after a backslash-escaped quote (`echo it\'s; rm -rf x`), an apostrophe in a `#` comment, an ANSI-C quoted argument (`$'...'`) with an escaped quote, or a heredoc body containing a quote after a `<<EOF`, `<<'EOF'` or `<<-EOF` delimiter. Quote masking now follows one shell rule: outside single quotes a backslash escapes the next character, and an escaped character never opens a quote or a comment. On 3,000 generated commands checked against real bash, the classifier went from missing 518 of 1,499 runs of `rm -rf` to missing none.

  A destructive phrase inside a trailing comment (`echo hi # rm -rf /tmp/x`) is no longer flagged, which matches what bash runs. Heredoc bodies stay visible to the check, so `$(rm -rf x)` inside one is still flagged.

- `NEW_RELIC_AI_MCP_MAX_CONTENT_LENGTH` is now bounded. Before, `0` cut every captured detail to the truncation marker, and a negative value dropped the last few characters instead of limiting the length. A value below 256 now clamps up to 256, and a value above 1,048,576 clamps down to 1,048,576, the same clamping the other bounded integer settings use. A value with no leading digits, such as `abc` or an empty string, still falls back to the 10,240 default.
- The environment variable reference in `docs/ADVANCED.md` now lists `NEW_RELIC_AI_MCP_MAX_CONTENT_LENGTH`, `NEW_RELIC_AI_LOG_LEVEL`, `NEW_RELIC_AI_PLATFORM`, and `NEW_RELIC_AI_COPILOT_DIR`. `npm run check:docs-inventory` now fails on any undocumented `NEW_RELIC_AI_*` name in `src/`, not only those in `src/config.ts`.
- A tool call's post no longer reaches the processor before its pre when a leftover drain claim cannot be renamed for adoption (for example EPERM or EBUSY on a locked file). The drain now holds the newer claims and the fresh buffer behind that claim, as it already does for a claim it cannot take, for up to 50 polls (about 5 seconds), so the call is counted once and pairs with its own pre.
- The session-end cost forecast no longer spikes after a mid-session restart. A resumed session's saved cost was divided by the minutes since the restart, so a $50 session resumed 10 minutes ago forecast $2,400. The forecast now measures the session's age from its saved start time. A session resumed from more than 8 hours ago projects no further growth.
- **Preflight now cleans up old working-directory session breadcrumbs.** The breadcrumb sweep only removed breadcrumbs for dead processes, so the per-directory ones, both under each assistant and in the old shared location, piled up forever. It now deletes a per-directory breadcrumb once it has sat untouched for 7 days and no recently touched process breadcrumb in the same place names its session, so a long-running session keeps resolving while it stays active.
- The Bash classifier no longer misses `rm -rf` after a heredoc whose delimiter is any shell word, such as `<<\EOF`, `<<'EOF-1'`, `<<"E-F"` or `<<E.F`. The delimiter is now read as the next shell word with its quotes and backslashes removed, and any quoting makes the body literal. Before, a quote in the body of these heredocs opened a quote and hid the command after it. On 9,000 generated commands (three seeds) checked against real bash, the classifier misses none.
- **Pressing Escape now closes an open info tooltip on the dashboard.** Before, a tooltip opened by hover or focus stayed open until the pointer or focus left it. Keyboard users can now dismiss it without moving focus, as WCAG 2.1 SC 1.4.13 requires.
- After the dashboard server restarts, a session that takes another turn keeps its earlier turns in session cost and Spend Today. Before, those showed only the turns billed after the restart. A `--local` dashboard's daily and weekly budget spend also no longer counts a saved session twice once that session's file joins the spend baseline, so the 80% and 100% warnings no longer fire early. A session resumed from an earlier week counts only its spend inside the 7-day window toward the weekly budget, and cost another process saves for a session the dashboard is already watching still counts.
- A tool call from a platform whose hooks send no tool-use id now counts once when one Preflight process sees its start and another sees its end, such as across an engine restart. Before, it counted twice: once as a timeout and once as an orphan. The collector now gives each such call an id at its start and hands the same id to its end. On those platforms `AiToolCall.tool_use_id` is now `minted-<uuid>` instead of `<tool>:<timestamp>:<uuid>`, so a query that parses the tool name out of that field should read `tool` instead.
- A `--stdio` engine that exits before it learns its own session id no longer marks a session it observed as completed while that session's own engine is still running. That session stays in progress in saved session records until its own engine ends it. A session with no running engine is still saved as completed, and stays completed while other such engines keep running, until the session does more work. An engine that starts for it later moves it back to in progress as soon as it boots.
- **Secrets passed as command arguments are now redacted before they reach New Relic, local storage or the dashboard.** This covers the value after `--token`, `--password`, `--passwd`, `--secret`, `--api-key`, `--access-key`, `--secret-key` or `--private-key`, in single-dash, underscore and `=` forms, and after the same names with more words joined in front by `-` or `_`, such as `--access-token`, `--client-secret` or `--db-password`. It also covers each `-p<password>` among the arguments of a `mysql`, `mysqldump`, `mysqladmin` or `mariadb` command, except a docker-style `-p3306:3306` port mapping, an `X-Api-Key`, `Api-Key`, `X-Auth-Token` or `X-Access-Token` header passed with `-H` or `--header`, and a 40-character `aws_secret_access_key` value. The value is read the way bash reads one word: quoted parts, backslash escapes such as `\ `, `$'…'` strings and `\` line continuations stay in it, and an unquoted space, tab, line break, `;`, `|`, `&`, `(`, `)`, `<`, `>` or backtick ends it, so the command after it stays in the audit trail. Inside a double-quoted string, such as a JSON value, `\"` is read as a quote and `\n`, `\r` and `\t` as whitespace. A value inside a quoted string, such as `echo "API_KEY=x" >> .env`, ends at the closing quote at the latest, and the quote stays. A quote that never closes is read as a plain character, so the value ends at the next space or operator. If a quoted part holds more than 4,096 characters, the value ends at its first quote or backslash, and the rest is not redacted. A `=` or `:` followed by spaces takes the next word, so `--password= db` hides `db`. After a name the `API_KEY=` rule matches, such as `TOKEN=`, `PASSWORD:` or `--password=`, that word may be on the next line, as on main, so `mysql --password=` followed by a line break and `rm …` hides the `rm` the same way main does. The flag or header name is redacted together with its value, the same way `API_KEY=value` already was. That `API_KEY=value` rule now also matches a longer name that ends in one of its names, such as `PGPASSWORD=`. Flags that name a file or stdin, such as `--token-file` and `--password-stdin`, are left as they are. An odd apostrophe in prose or a heredoc body reads as an open quote, so after one a single-quoted or `$'…'` value is redacted only when each quoted part holds no space, line break, backslash, quote, `$` or shell operator, and otherwise the quoted part stays raw. Also not covered: a quote nested unescaped inside `bash -c "…"`, a CRLF line continuation inside a quoted string, JSON-escaped text such as `\\ ` outside a JSON string, `--passphrase` followed by a space, `--auth` in any form, and an `Authorization:` header value without `Bearer`. An `API_KEY=`-style value hides at least the secret characters the earlier `\S+` rule hid up to the next space or shell operator. Past the end of the shell word it keeps each quote, backslash and `$`, so the command after it is read the same. Unlike the earlier rule it stops at an unquoted shell operator, so in `API_KEY=abc;rm` the `;rm` stays as the next command. The audit classifier still misses a destructive command after a `# Don't` comment or after an escaped `it\'s`, as on main.
- **A secret that crosses the 1 MB redaction limit is no longer stored in part.** Text over 1 MB is cut before it is redacted, so a token split by the cut no longer matched its pattern, and its first part was stored. The cut now also drops the word it splits. A PEM block whose end line falls past the cut is still stored up to the cut. A quoted value with a space that the cut splits reads as a quote that never closes, so its words after the first are still stored, as before.
- Tool calls that carry an id now keep separate timeline entries when several calls to one tool land in the same millisecond, across saves and across reloads of a saved session. Before, they collapsed into one entry, so a replayed session showed fewer calls than ran. Sessions saved before this release have no ids, so their same-millisecond calls can still collapse.
- Keep each day's saved first spend when a restarted local dashboard seeds a session from its saved file, and leave a day unanchored when one process seeds a legacy and an anchored session in either order. The Today page now shows the first of the aggregate, live SSE and `/api/cost` forecasts that is not below the spend on the tile instead of hiding the figure when the first one is stale. It names the forecast's scope (all sessions, all spend so far at this session's pace for the live one, or this session), and keeps the week projection when no day forecast shows.
- Today now counts a session you resumed from an earlier day in Spend today and the activity heatmap, using only its activity from today. A session that only reported tokens no longer has its saved copy added on top of the live totals on Model Usage, Quality, Tool Selection and Cost per Tool. The Concurrent sessions chart on Today stops growing past 8 rows and scales its blocks instead, and its tooltips still show the real session count.
- Hook records now drop a malformed or oversized `agent_id` or `subagent_type` (empty, longer than 128 characters, or containing control characters) instead of sending it on `AiToolCall` and `AiWorkflowRun`. A subagent that is still working is now attributed no matter how many finished or abandoned subagents the session ran before it, including after Preflight restarts mid-session. Preflight no longer re-checks transcripts that ended on a tool result nobody answered for 15 minutes, or on a final answer more than 15 minutes ago. A subagent woken shortly after its final answer is still attributed at once.

## 1.73.0 - 2026-11-13

### Minor Changes

- Custom platform adapters can set the new optional `capabilities.sessionBreadcrumbWriters` to
  name the engines whose hook breadcrumbs their MCP server may take its session id from, so
  Preflight attributes cost to the right session. Left out, it is the adapter's own
  `platformName` and then `UNATTRIBUTED_BREADCRUMB_WRITER`, the writer of a hook command that
  names no engine, which is now exported.
- **The unpriced-calls notice counts the right calls, and `droppedTokenEvents` is now `evictedToolBursts`.** Three fixes to how Preflight counts calls it could not price exactly.

  - A session that began on byte-size estimates no longer keeps their calls in its unpriced and estimated-price counts after the first real token report replaces them. The calls are now taken back out along with the estimated cost, including after a restart and when two Preflight processes save the same session. The estimate counts of a session already on disk before this version cannot be taken back out.
  - The Today page's unpriced-calls notice counts only the calls made today. A session that started yesterday used to add all of its unpriced calls beside a Spend Today figure that covered today alone. Session files now keep these counts per local day as `unpricedByDay` and `estimatedByDay`. A session saved by an older version has no day split, so the notice keeps counting all of its calls until the session is resumed. Its earlier calls are then booked to the last day it was active.
  - `nr_observe_get_cost_per_tool` now returns `evictedToolBursts` instead of `droppedTokenEvents`, so anything that reads the old field must change. The old name read as "token reports that were dropped", but every token report now reaches `AiTurnCost`. The field counts only tool-call bursts evicted without a closing report, whose cost is lost. The count is unchanged.

### Patch Changes

- A `--stdio` engine that resumes a saved session now counts that session's earlier cost exactly once in daily and weekly spend. Before, a session adopted after startup was counted twice, so budget thresholds fired early, and one picked up from a working-directory guess that was never confirmed could have its earlier cost left out, so thresholds fired late.
- **The Today view's "all-time" concurrency peak is no longer inflated by internal bookkeeping sessions.** It used to include a per-process live peak that counted `local-*`, `proxy-*` and `pending-*` ids and never reset. It now comes only from persisted sessions and today's activity.
- **A session's saved cost no longer grows by its size-based estimates when an aggregator restarts mid-session.** When a session file held a byte-estimate ledger and a restarted `--local` or unscoped engine recorded subagent spend for it, the ledger was counted twice in the saved total and in the per-day costs. The restart baseline now starts from the file's exact cost, so the ledger is added once, and never below the saved subagent figures.
- **Daily and weekly spend baselines count what a resumed session spent inside the window.** The baselines behind the daily and weekly budget alerts, the budget status, and the dashboard's today total left out a session resumed from an earlier week, because its file is named for the day it started. Preflight now also reads session files changed in the last seven days. For such a session the weekly baseline adds the days of its per-day cost record that fall inside the window, and the daily baseline takes today's entry. A session that started inside the window still counts all its cost for the week. Any session with a per-day cost record now gives the daily baseline today's entry instead of a share worked out from its tool calls. A session that started before the window and has no per-day cost record counts nothing, because its spend cannot be placed on a day. A session with no per-day cost record and no tool calls, subagent cost or timeline also counts nothing for the day, the same as the dashboard's Spend Today. With resumed sessions on disk the baselines can rise a lot, so a budget alert can fire that did not before.
- **A Preflight server whose hooks write no session breadcrumb, such as Cursor, Windsurf, or Zed, or an assistant Preflight cannot identify, no longer takes over another assistant's session.** Before, such a server could adopt the session of a Claude Code session running in the same directory or under the same parent process, and record its own cost on that session. The hook collector now records which assistant wrote each session breadcrumb, and each server reads the breadcrumbs of the writers its platform lists. Servers that list no writer read no breadcrumb and no longer wait for one. Kiro, Codex, Droid, Gemini CLI, opencode, Kilo, and the Copilot adapters also list breadcrumbs from hook commands that name no assistant, so these servers can still adopt one another's sessions. Any server that lists a writer also reads the untagged breadcrumbs an older collector writes for every assistant, so next to an older collector it can still adopt another assistant's session. A plugin that is behind the server keeps resolving through its parent-process breadcrumb.
- **`preflight doctor` no longer warns about the hook's Node path when the hook runs from a version-manager alias.** With hooks installed under an fnm or nvm alias such as `~/.local/share/fnm/aliases/default/bin`, doctor compared that symlinked folder with the real Node install it points to, reported them as different, and told you to re-run setup, which changed nothing. Doctor now resolves symlinks before comparing.
- **The Today concurrency chart no longer drops the last hour on the day clocks go back.** The grid was always 24 hours long, so on the 25-hour fall-back day activity after 23:00 was missing from the chart and today's peak, and the History bar then changed the next day. The grid now covers the local day, which gives 100 buckets on the fall-back day and 92 on the spring-forward day.
- Pull requests opened, edited, or merged through the GitHub MCP server now count. Under Claude Code those tools are named `mcp__<server>__create_pull_request` and so on, which Preflight didn't recognize, so the PR metrics, the Git tab, and the Sessions-today "ready for review" status missed them. Merges through `merge_pull_request` were never counted on any platform. Each of these events now also carries its PR number, so merging a PR through the MCP server takes the session that opened it out of "ready for review". A failed MCP create or merge no longer counts.
- **A cwd guess stops holding the wrong session's buffer.** After a correction, other Preflight processes drain the guessed session's later calls again. A guess no longer takes over the heartbeat of the guessed session's own engine. It takes the heartbeat later, once that engine exits or the ppid breadcrumb confirms the guess.
- **The History concurrency chart now counts resumed sessions, and today's bar matches the Today view.** Before, a session resumed from before the chart's window was left out, and today's bar could show a stale or inflated lifetime peak. History now loads resumed sessions and computes today's value the same way the Today view's headline peak does. A session stored across several files is counted once instead of once per file.
- **Session timelines keep the most recent 10,000 entries everywhere.** A session that crossed the cap used to keep its first 10,000 entries in memory (the live tracker and the local session aggregator) but its last 10,000 on disk, so concurrency, the activity heatmap, and replay depended on which path produced the record. The in-memory timelines now drop the oldest entries, matching the session store.
- The Kiro Power's `mcp.json` now reads its settings from `${VAR}` environment references and pins the Preflight version, and its setup skill no longer asks you to paste your New Relic license key or account ID into chat. Set `NR_AI_MODE` and `NEW_RELIC_AI_PLATFORM` in the environment Kiro launches from; for cloud mode, add `NEW_RELIC_LICENSE_KEY` and `NEW_RELIC_ACCOUNT_ID` as `${VAR}` references yourself. The README now lists what cloud mode sends.
- **The session trace no longer shows a stale "Peak N parallel" label after a failed subagent refetch.** The label now hides together with the lanes when the refetch errors.
- **Tool calls are counted under the session that made them.** When several Claude Code sessions start close together, one session's calls could be added to another's count and the other session lost them. Each session now keeps its own calls. A restarted `--local` process also adds the calls it drained to a session's saved count instead of keeping the larger number, so a restart no longer loses them.
- **Subagent spans now cover the agent's whole run.** A span used to start at the agent's first model response and end when its final turn began streaming, so parallel agents could read as sequential, single-turn agents showed zero length, and the session's peak parallel count could read low. Spans now run from the first to the last timestamped line in the agent's transcript. Turn count, tokens and cost are unchanged.
- Fix: the Today page now shows the cache savings the API reports. Sessions recorded by the shared aggregator persisted their cache tokens but no savings, so the Cache Health card read $0.00.
- Fix the end-of-day forecast disagreeing between the Today page and `/api/cost`, including after a restart. Session summaries now persist the first spend of each day (`firstActivityByDayMs`). The cross-session aggregate anchors its burn rate there instead of at the first tool call, and a restarted session seeds `/api/cost` from it instead of the restart time. A session file written before this field existed has no saved first spend, so that day stays unanchored: the tracker never saves the restart time, a later writer cannot add a first spend to a day the file already spent on, and the aggregate falls back to the first tool call today. Only events that cost something anchor the day. The page shows the aggregate forecast, falls back to the live SSE or `/api/cost` figure when the aggregate has none, and shows no forecast that is below the spend on the tile.
- **The session trace no longer keeps the old subagent time span after a failed subagent refetch.** The parent lane now spans only the parent's own tool calls once the lanes are gone.
- The end-of-week cost forecast no longer drifts by an hour in a week with a daylight saving change. It projects to the real local midnight that ends Sunday instead of counting every remaining day as 24 hours.

## 1.72.0 - 2026-11-07

### Minor Changes

- `preflight install --target-user <name>` lets a root-run script, such as a Jamf policy, configure a specific user's home instead of root's. The install runs as that user, so their `config.json`, Claude Code hooks and MCP registration are created with the right owner and the usual `0600` and `0700` modes. A root install without `--target-user` now warns which home it is configuring.
- The session view now shows the peak number of subagents that ran at the same time, with the clock time it was first reached, such as "Peak 9 parallel at 5:35 PM". A session with one subagent reads "1 subagent at a time", and a session with none shows no label. The `GET /api/sessions/:sessionId/subagents` response gains a `peak` field (`{ count, atMs }`) for this. A subagent that finishes in the same instant another starts counts as overlapping with it.

### Patch Changes

- **Session files are written atomically, and one corrupt file no longer splits a session.** Two Preflight processes saving the same session could write into the same file at once and corrupt it, after which every later save started a new per-day file. Saves now go through a temp file, retried briefly on Windows when antivirus holds the file. When a session has no other readable file, a file with extra data after a complete session is read up to the end of that first session, and unreadable files are skipped. Before a save replaces a file that is not a clean session, its bytes are kept as `*.corrupt` in the `sessions` folder, and retention deletes those by age like session files.
- Claude Code cache writes are now billed at the 1-hour rate, the tier Claude Code uses for nearly all of them. Spend Today and the other cost figures rise for Claude Code sessions. The cache-write part of each bill goes up by 60%, because those writes were priced at the cheaper 5-minute rate before. Models priced from the LiteLLM refresh get the same 1-hour rate when LiteLLM lists one.
- Preflight now finds Claude Code transcripts under `CLAUDE_CONFIG_DIR` when it is set, so token and cost data no longer go missing for installs that move Claude Code's config directory. `preflight doctor`'s Companion mode check and OTLP receiver double-count warning now also read `CLAUDE_CODE_ENABLE_TELEMETRY` and `OTEL_*` values from the `env` blocks of Claude Code's settings files, not just the shell that runs `doctor`.
- **On Windows, the GitHub Copilot hooks that `preflight install` writes failed on every tool call, so no Copilot tool calls were recorded.** PowerShell read the `NEW_RELIC_AI_PLATFORM=copilot` prefix on the hook command as a command name. Each hook entry now also has a `powershell` command, which Copilot runs on Windows instead. It sets the platform tag with `$env:` and calls the collector's `.cmd` shim, or its `.exe` shim when Preflight resolved to one, by its full path when the install can resolve it. PowerShell's default execution policy blocks npm's `.ps1` shim, so the hook never calls it. macOS and Linux keep the same command as before. Run `preflight install` again to add the `powershell` command to an existing hooks file, including when the install cannot resolve Preflight's path, as under `npx`.
- **A tool call's result no longer reaches Preflight before its start when a leftover hook file cannot be deleted.** When Preflight could not delete a leftover drain file (for example on a permissions error), it skipped that file and returned the files after it, so a result could be counted before its start and one call counted twice. It now stops at the file it could not delete and retries from there on the next poll. A leftover file taken over from a process that exited keeps the time its events were first claimed, so leftover files come back oldest first on every poll, not only the first. If a file stays undeletable, Preflight holds the files behind it for 50 polls in a row (about 5 seconds). It then logs a warning that names the stuck file and returns the files behind it, so the session's events are not held back for good. Each stuck file gets its own 50 polls. When Preflight shuts down, its last drain returns every file it can, so a result is not left behind while its start is counted as timed out. When Preflight switches to the session's own store after it learns the session id, a call still running keeps waiting for its result instead of being counted as timed out at the switch.
- The end-of-day, end-of-week, and session-end cost forecasts now stay blank until they have 10 minutes of activity to extrapolate from, instead of projecting from the first few seconds of spend. When end-of-day and end-of-week are blank, the forecast now carries a `heldReason` ("held: under 10 minutes of today's data" or "held: no spend yet today"). A session that started before local midnight in this process and has no spend yet today no longer projects yesterday's spend over today. This does not cover a mid-session restart, where the session start becomes the restart time. A resumed session with spend today treats the restart as its first activity of the day, and one with none has no daily anchor, so either can still project a spike after 10 minutes (#1033).
- **Today page shows the right hours and totals on daylight saving days.** The spend by hour and tool call charts, the spend headline, the session list and the end-of-day forecast assumed a 24-hour day, so after the clock change events landed an hour off and the last hour spilled into the next day. They now share one end-of-day and bucket by local clock hour.
- A long-running server now rechecks LiteLLM prices every hour, so a model released while it is up gets priced without a restart. It refetches only once its price cache is a day old.
- Pricing lookups that bypass model-name normalization and custom pricing aliases now fail lint, so a model named by an ARN or gateway cannot silently price at $0 from a new call site.
- Stop double counting a session that Preflight had already saved before it seeded it. A session first guessed from the working directory and confirmed later no longer has its cost and tokens doubled, and a session adopted after its first tool calls no longer has them counted twice.
- **Each tool call now counts once, with its real outcome.** Bash calls may run 11 minutes and Agent calls 30 minutes before they count as a timeout. A call that finishes after its timeout replaces the timeout record in the session summary and dashboard with its real outcome and duration. Events already sent to New Relic are not changed. A call still running at shutdown is saved as a timeout, and its finish after a restart no longer adds a second record when the post names its session. A post without a `toolUseId` no longer pairs with a pre from another session when both name their session.
- **On Windows, `preflight install` now wires hooks and the MCP server through a Node version manager's stable `.exe` shim, so they keep working after a Node upgrade.** The install used to skip a PATH directory that held only `preflight.exe`, such as mise's default shim directory, and fall back to a path inside a versioned Node install that breaks once that version is pruned. Preflight now resolves `preflight.exe`, writes the hook command as `preflight-collector.exe` in the same directory, and recognizes both forms on reinstall and uninstall. npm's global directory still resolves to the `.cmd` shim as before. A native `copilot.exe` on PATH is now found too, so `preflight install --copilot` registers the MCP server with the Copilot CLI and installs its usage extension. Registration through an npm-installed `copilot.cmd` failed before, because Node refuses to run a `.cmd` file without a shell. Preflight now runs it through `cmd.exe` with every argument quoted, for both install and uninstall.

## 1.71.0 - 2026-11-03

### Minor Changes

- `preflight install` can now read the license key from `--license-key-file <path>` and fall back to `NEW_RELIC_LICENSE_KEY` and `NEW_RELIC_ACCOUNT_ID`, so scripted and MDM installs no longer have to put the key on the command line where `ps` shows it. The flag wins over the file, and the file wins over the environment, which is used only when `config.json` has no stored `licenseKey` or `licenseKeyCommand`. A key file that other users can read produces a warning.

### Patch Changes

- **Tool calls, token counts and self-reports are no longer lost when two Preflight processes drain the same hook buffer.** A `--local` dashboard and a stdio engine that has not yet adopted its session both drain every buffer without a live owner. Both renamed the buffer onto the same `.drain` file, so the second rename could replace the first process's unread batch. Each process now drains through a file of its own, and takes over the leftover file of a process that exited mid-drain. A leftover file is counted only after it is deleted, so a failed delete no longer counts its events twice after a restart. Leftover files come back in the order they were written, so a tool call's result never arrives before its start. A `.drain` file left by an earlier version is still recovered, once that version has had a minute to recover it itself. The current buffer waits for that file during the first minute so its events keep their order. A drain that cannot claim a buffer now logs a warning instead of staying silent.
- **Preflight no longer loses GitHub Copilot usage records.** A Copilot request whose log line was larger than 4 MiB was dropped; its usage is now read from the start and end of the line with memory bounded, and a line whose usage fields cannot be recovered is counted as a parse error instead of recorded as zero. A session log that went quiet for more than `discoveryHours` while it still had unread lines is now read. A log that is truncated or replaced, even by a larger file, is read from its start instead of from a stale offset. A cursor created by another process is now noticed. A chat-only Copilot session, with cost but no tool calls, is now saved to session history and listed in History, including while it is still live.
- **A hook event is no longer lost when it is written while Preflight drains the buffer.** A hook that opened the buffer just before a drain took it, and wrote just after the drain read it, wrote into a file that was already deleted. A drain now marks the end of what it read, and a hook whose line lands after that mark writes it again to the live buffer. In a stress run of four draining processes and one fast writer, dozens to hundreds of 20,000 lines were lost per run before this change, and none after. A hook event that still cannot be written is now reported on the hook's stderr instead of dropped silently. Token lines from the optional Copilot SDK extension (`copilot-sdk-extension/extension.mjs`) are not covered yet. That file is copied by hand and still appends to the buffer directly.
- **Subagent and Copilot cost no longer double counts after a restart.** A restarted Preflight billed subagent turns again when it re-read a subagent transcript: after a restart between two lines of one message, after a repo rename moved the transcript, or after a crash tore the read-position file. Copilot sessions billed their requests again when a crash left the read-position file empty or truncated. Subagent turns and Copilot requests now go through the same billed-turn ledger as main-session turns, so each is billed once. A turn whose buffer write fails, for example on a full disk, is retried on the next poll instead of being lost.
- Running a Preflight command outside a git repository (for example `preflight setup` from your home directory) no longer prints `fatal: not a git repository` to the terminal. Preflight still checks git for your project ID and repo URL, and still falls back quietly when there is no repository.
- `preflight setup` in local mode no longer shows the New Relic ingest-cost notice or mentions your NR account ID in the Team label question. Local mode sends nothing to New Relic, so neither applied.

## 1.70.0 - 2026-11-03

### Minor Changes

- **The Claude Code plugin now runs the MCP server version it was released with, and ignores `NEW_RELIC_AI_PREFLIGHT_VERSION`.** Its `.mcp.json` launched `@newrelic/preflight@${NEW_RELIC_AI_PREFLIGHT_VERSION:-latest}`, which the Claude plugin marketplace rejects: it only lists a plugin whose `npx` launcher names an exact version. The plugin now launches its own version, so the bundled hook collector and the server always come from one release, and the server moves when the plugin updates instead of whenever npm publishes. Fleets that hold the server with `NEW_RELIC_AI_PREFLIGHT_VERSION` should set the marketplace's `source.ref` to that release's tag (`v<version>`) instead, which now holds both; the variable no longer has any effect. `docs/FLEET_DEPLOYMENT.md` has the updated managed settings.

### Patch Changes

- The Claude Code plugin has the Preflight logo as its icon, and its marketplace has a description, so marketplace listings that show them no longer leave them blank.

## 1.69.0 - 2026-11-02

### Minor Changes

- The starter alert rules now include a daily and a weekly cost rule next to the session one, so the `today` and `week` cost periods are visible in the file `preflight setup` copies. The cloud-mode setup examples in the adapter docs, `.env.example`, and the MCP Registry manifest now set `NR_AI_MODE`, so copying them no longer produces a server that refuses to start. `preflight install --kiro` writes the Kiro hook file (`.kiro/hooks/preflight-observability.json`) into the current project, which turns on automatic tool-call capture (`preflight uninstall --kiro` removes it); the Kiro adapter docs describe it.
- **New Relic now attributes all the work a skill drives to that skill, including slash-invoked skills.** A skill run opens on a named `Skill` call or a `/<skill>` prompt and lasts until your next prompt or the next skill. Every `AiToolCall` and `AiTurnCost` row inside the run carries `skill_name`, `skill_source` (`tool` or `slash`), and `skill_run_id`. So `FROM AiTurnCost SELECT sum(cost_usd) WHERE skill_name IS NOT NULL FACET skill_name` is the cost of the whole run, not only the call that loaded the skill, and `uniqueCount(skill_run_id)` counts runs. A skill opened while another skill's run is open carries `skill_parent_run_id`, so `WHERE skill_run_id = X OR skill_parent_run_id = X` adds the skills that run called directly. Grandchildren need another hop, and two skills run back to back in one turn also record a parent link, since Preflight can't see a skill finish. A subagent keeps the run that was open when it first appeared, and a prompt starting with an absolute path (`/Users/...`) no longer counts as a slash command. The Adoption & Cost dashboard gains a Skills page, and the team-view dashboard's skill widgets use the new attributes, with Skill Calls replaced by Skill Runs so slash-invoked runs count.

  - **Breaking: `skillName` is no longer sent to New Relic.** Replace `skillName` with `skill_name` in saved NRQL and dashboards. Rows sent by earlier versions keep `skillName`.
  - The local dashboard's Cost by Skill and `costBySkill` in `nr_observe_get_cost_per_tool` count the whole run the same way, so a skill's cost, tokens, and time are higher than in earlier versions. `callCount` still counts invocations, and average cost is now per invocation.

- **Model pricing was refreshed, 1-hour cache writes and audio output are now costed, and OTLP over plain `http://` is limited to localhost.** The vendored shared library is synced from ai-telemetry.

  - **Pricing corrections.** `claude-sonnet-5-5` cache reads bill at $0.10 per million tokens (was $0.20; on Bedrock $0.10 global / $0.11 geo). Bedrock `claude-haiku-5-5` prompts over 100k tokens bill cache writes at 5x the base rate. GPT-5.4, GPT-5.5 and GPT-5.6 cached input above 272k tokens bills at 2x the cached rate. Mistral Large 4 is back to its list price ($1.36 in / $4.18 out) now that the preview sale has ended. Gemini Robotics ER 2 bills cache reads.
  - **New models priced.** Kimi K3.1 Pro and highspeed, Gemini 4 Argon, Gemini Robotics ER 2 streaming, and the legacy Bedrock Claude 3.5 Sonnet v1, 2.0, 2.1 and Instant.
  - **1-hour cache writes.** Anthropic `cache_creation.ephemeral_1h_input_tokens` is read from usage and billed at the model's 1-hour rate (Anthropic direct and Bedrock Claude), instead of the 5-minute rate, wherever the proxy and SDK paths see it. Claude Code transcript costs are unchanged: they still bill every cache write at the 5-minute rate. Models with no 1-hour rate keep using the 5-minute rate.
  - **Audio output.** Gemini audio output tokens are billed at the audio output rate where the model has one.
  - **OTLP over `http://`.** A public `http://` `otlpEndpoint` now stops the server at startup; before, it only logged a warning. Plain `http://` is accepted only for localhost, so point non-local collectors at `https://`. Private-network hosts were already rejected, and `0.0.0.0` now is too.
  - **Model-name matching.** Stripping context-window suffixes such as `[1m]` from model names no longer backtracks on pathological input (CodeQL `js/polynomial-redos`).

- Telemetry tiers can read their New Relic license key from a helper command. Set `licenseKeyCommand` (an argv array) on an `nr` tier's `destination` instead of a plaintext `licenseKey`, so a multi-account setup keeps every key out of `config.json`. A failing command stops startup with an error that names the tier and field but never the command's output.
- `AiTurnCost` now includes responses that no tool call claimed: the first response after each prompt, which asks for that turn's tools, and every text-only reply. Before, Preflight dropped the token report for each of them, so their cost never reached New Relic. Each one now arrives as its own row with no `tool` or `tool_use_id` and `turn_tool_call_count` set to 0. Because those responses now count, `AiTurnCost` totals rise at the upgrade by the spend that previously never reached `AiTurnCost`. On one account over 7 days, `AiTurnCost` held $14.99 of $122.48 in `AiCodingTask` spend before this change, so spend alerts or budgets built on `sum(cost_usd) FROM AiTurnCost` will see a step up. To total cost per tool, add `WHERE tool IS NOT NULL` to your query. The local dashboard and the cost figures in `nr_observe_get_cost_per_tool` are unchanged. Its `droppedTokenEvents` now counts only tool-call bursts evicted with no closing report, whose cost was lost, so it falls sharply. Responses no tool call claimed are no longer counted there, since they now reach `AiTurnCost`.
- On macOS, `preflight setup` now offers to store your license key and API key in the login Keychain. If you accept, the wizard writes a `licenseKeyCommand` / `nrApiKeyCommand` that reads the secret back, so `config.json` holds no secret. Declining keeps the plaintext behavior.

### Patch Changes

- **The `--stdio` server answers `initialize` sooner when today's history includes work outside a git repository.** At startup Preflight replays today's earlier sessions and looks up the git repository of each tool call's working directory. A directory outside any repository, such as your home directory, was looked up again for every tool call, each time in a new `git` process. On Windows, where each `git` process takes about 150 ms, this could push startup past the MCP client's connect timeout. A failed lookup is now remembered for 3 seconds, which is enough to collapse that burst into one `git` process while still noticing a `git init` or first commit soon after. A successful lookup is still remembered for 30 seconds. On Windows, different spellings of the same path (`C:\repo`, `c:\repo`, `C:/repo/`) now share one lookup.
- **The Today view's concurrency chart now counts sessions you resumed, and its session counts are the real ones.** Before, a session resumed on a later day was left out of that day's concurrency, so the chart under-reported how many sessions ran at once. The concurrency endpoint now loads resumed sessions, and the chart shows the actual session counts instead of an approximation.
- The dashboard's Slack digest settings now say when `NEW_RELIC_AI_DIGEST_WEBHOOK_URL` or `digestWebhookUrlCommand` is overriding the webhook URL saved in `config.json`, instead of showing the file's URL as if it were the one used. A URL supplied only by env or a command now counts as configured, so "Send test now" works. The overriding value is never shown.
- **`preflight doctor` warns when Claude Code's cost may be counted twice in New Relic.** When the OTLP receiver forwards to New Relic, this shell's Claude Code OTel export points at the receiver, and companion mode is off, the Companion mode check now warns and says to set `companionMode: true` if that proxy forwards the metrics. Preflight does not turn companion mode on by itself here, because the receiver runs only in proxy mode and a silent zero in New Relic is worse than a visible double count.
- On platforms without exact token data (Kiro, Amazon Q), a restarted session now keeps its estimated cost and keeps estimating from tool I/O until the agent reports tokens, and is still labelled `estimated`.
- **Spend Today includes the current session and stays the same across a restart.** The dashboard left out the live session's cost once that session had saved a checkpoint the same day, which happens 30 seconds after it starts. A restarted Preflight also recomputed today's cost from the session timeline instead of the saved per-day total.
- **The local dashboard's Today view no longer re-resolves every repository's git identity on every refresh.** The Today aggregate and the Git Efficiency view now share one identity resolver instead of building a new one per request, so a machine with many repositories stops spawning several `git` processes per repository on each refresh, which showed up as CPU spikes while the dashboard was open.
- **The Today view in the local dashboard now shows a loading state while its data fetches, instead of blank or empty panels.** Before, the panels looked like "no data" for the first moments after the page opened. The attention list and the empty-state card now say they are loading, and the real flag counts stay visible while the rest loads.
- **Session cost no longer double counts after a restart or in a forked session.** A restarted Preflight that re-read a transcript moved to a new project directory, for example after a repo rename, billed its earlier turns again. A session started with `claude --resume <id> --fork-session` billed again every turn it copied from its parent. Preflight now records each billed message id under `~/.newrelic-preflight/billed-turns/` and bills each turn once, to the session that first reported it. A turn whose buffer write fails, for example on a full disk, is retried on the next poll instead of being lost. Two behaviors change. A turn first seen more than `retainSessionsDays` after it happened is no longer billed. A fork of a session billed before this release can still double count that session's turns once. See docs/ARCHITECTURE.md.

## 1.68.0 - 2026-10-28

### Minor Changes

- `preflight doctor` has a new "Unpriced models" check. It lists models from the last 7 days of sessions that Preflight cannot price (their cost shows as $0) with a call count, and points you at the `aliases` option in `customPricingFile`. A model drops off the list once it can be priced.
- `nr_observe_install_hooks` no longer writes to `~/.claude/settings.json` by default. Any MCP client connected to Preflight could call the tool, so it now refuses and changes nothing unless you opt in. A refusal returns `status: "disabled"`. To install the hooks, run `preflight install` in a terminal, or set `"allowHeadlessInstall": true` in your config (or `NEW_RELIC_AI_ALLOW_HEADLESS_INSTALL=true`). With the flag on, the tool installs the hooks (over stdio it previously had no installer wired in, so there it now works for the first time) and records a `HookInstall` entry in the audit trail, which is also sent to New Relic as an `AiAuditEvent`. This works on a fresh install with no hooks yet, before the session is identified, and the audit event is sent right away in that case too. Hooks already present in the project's `.claude/settings.json` count as installed, so the tool writes nothing. Before the session is identified, only Claude Code is offered the tool and told setup is required. `highSecurity` forces the flag off. `nr_observe_get_config` reports the setting. See docs/ADVANCED.md.
- Proxy HTTP upstreams now require `https://` unless the host is loopback (`localhost`, `127.0.0.1`, `::1`), so MCP traffic is no longer sent in cleartext to other hosts. An upstream at a private-range IP address that uses `http://` also needs the new `allowInsecureHttp: true` field, alongside `allowPrivateHosts`. Hostnames are not resolved for this check, so a LAN host given by name needs `https://` or its IP address.

  Migration: any existing `proxyUpstreams` entry with a non-loopback `http://` URL is now skipped at startup with an error naming it, and listed under `skippedUpstreams` in the proxy's `/health` response, which reports `status: "degraded"` while any upstream is skipped; the other upstreams still start. If every configured upstream is rejected, the proxy refuses to start. Change its URL to `https://`, or, for a private-range IP address on a trusted network, set `allowPrivateHosts: true` and `allowInsecureHttp: true` on that entry.

- Keep your license key, User API key, and Slack digest webhook out of plaintext `config.json`. New `licenseKeyCommand`, `nrApiKeyCommand`, and `digestWebhookUrlCommand` fields take a command (an argv array with an absolute path, such as macOS Keychain's `security find-generic-password ... -w`, 1Password's `op read`, or `vault kv get`) that Preflight runs once at startup to read the secret. Environment variables still win over these fields, and the command wins over a plaintext value. A `licenseKeyCommand` that fails, times out, or prints nothing stops startup with an error that names the field and never shows the command's output; a failing `nrApiKeyCommand` or `digestWebhookUrlCommand` only logs a warning and starts without that secret. `nr_observe_get_config` and `preflight doctor` now report where each secret came from (`env`, `command`, `file`, or `unset`), never the value.

  Sending the weekly digest now honors `NEW_RELIC_AI_DIGEST_WEBHOOK_URL`, which it used to ignore in favor of the config file. If you set that variable, digests will now go out to that URL where they previously did not.

### Patch Changes

- `preflight doctor` now reports the companion mode a running Preflight MCP server actually resolved, along with where it came from, instead of only what your terminal's environment would resolve. This matters for managed rollouts that set the Claude Code OTel variables in settings rather than the shell. With no server running, the detail says it reflects the shell. `nr_observe_get_config` also returns `companionModeSource`.
- The collaboration profile and personal insights tools are now described as self-coaching aids, not tools for evaluating, ranking, or monitoring individuals. PRIVACY.md explains this, and the `recordContent` and `highSecurity` comments in `example.config.js` now spell out what enabling content capture sends to New Relic.
- **GitLab tokens are now redacted, and a token in a saved repository name no longer reaches the dashboard.** GitLab personal access tokens (`glpat-...`) are caught by the redaction patterns in logs, tool output and event fields. A `project_id` set through `NEW_RELIC_AI_PROJECT_ID` or the config file is redacted like `repo_url`. Session summaries saved by older versions can hold a repository name that starts with the remote's credentials (`<token>@github.com/widgets`). Preflight now drops that prefix whenever it loads a summary, so the dashboard and every metric derived from it show `github.com/widgets`. The saved file is not rewritten, so a token already on disk stays there until that session is saved again or you edit or delete its `repoName` field.
- **A failing secret helper could stop the dashboard or send the digest to the wrong webhook.** Four cases are fixed.

  - When `licenseKeyCommand` fails, the `--local` dashboard falls back to local mode, as it does for a missing license key, instead of exiting. This matters when nobody is there to answer the helper's Keychain or 1Password prompt, such as after an automatic update. The startup warning and `/api/health` hint say the helper failed rather than that the key is missing.
  - When `digestWebhookUrlCommand` fails, the digest is not sent to a plaintext `digestWebhookUrl` left in the config file. The command outranks the file, so the file's URL is never a fallback.
  - `nr_observe_subscribe_digest` now refuses to save a webhook URL while `digestWebhookUrlCommand` is set, since the command would outrank it, and `nr_observe_send_digest` says the command supplied no URL instead of asking you to subscribe again.
  - A blank `NEW_RELIC_AI_DIGEST_WEBHOOK_URL`, `NEW_RELIC_LICENSE_KEY`, or `NEW_RELIC_API_KEY` is now treated as unset, so it no longer hides a configured `*Command` or the value in the config file.

## 1.67.3 - 2026-10-26

### Patch Changes

- **Preflight's dependencies had known vulnerabilities, and two code paths were flagged by CodeQL.** The server's dependencies (`@modelcontextprotocol/sdk`, `undici`, `hono`, `proxy-addr`, `ip-address`, `fast-uri`, `brace-expansion`) are upgraded, which clears every open Dependabot alert. The minimum versions in `package.json` are raised so installs of Preflight resolve the patched releases. Stripping `[1m]`-style suffixes from model IDs during pricing no longer uses a backtracking regular expression, so a crafted model name can't make it run for a long time. `scripts/generate-demo-data.ts` no longer prints the request URL, which contains the account ID, in its error output.
- **A session's cost could be counted twice.** Three cases are fixed.

  - A session's saved cost no longer counts the parent's spend twice when a subagent starts after a checkpoint. Preflight now folds in only the part of the saved cost that another writer added beyond what it had already checkpointed.
  - Byte-size cost estimates are taken back out once the transcript watcher's first real token report arrives, instead of staying in the total alongside the same turns reported as exact usage. The estimated share is saved with the session, so a restart before the first report doesn't keep it either. Subagent reports and single-response self-reports (`nr_observe_report_tokens`) don't remove it. Platforms that never report tokens keep their estimate.
  - A `--stdio` server that drains another session's token reports before its own session id resolves no longer adds that cost to its own session total or model usage, and no longer emits an `AiTurnCost` event for it under its own session id. The cost still goes to the other session's record. `--local` is unchanged.

- Cost metrics no longer include a `costByTask` field that was always `null`. Per-task cost is reported on the task records themselves.

## 1.67.2 - 2026-10-13

### Fixed

- A message containing "won't work" no longer counts as a correction of the assistant unless the assistant's previous turn supports it. After a turn that changed something, it counts whenever it points back at the assistant's output, as described below for a message with no turn before it, and otherwise unless it frames an option as hypothetical ("if you added a cache", though not "if you just run it on Windows"), agrees with the assistant at the start of that sentence or the one before, with no contrast between the agreement and "won't work" ("You're right that a cache won't work here", though not "Good call on the logging but the migration won't work on prod." or "Good point, but I disagree. The migration won't work on prod."), or names an idea the assistant proposed ("the cache you suggested"). A contrast is "but", "however" or "although" anywhere, "though" with a word after it, or "still", "yet" or "that said" opening a clause. A turn changed something when it ran a Bash command that doesn't only read, called an MCP tool whose name opens on a verb that changes something (`write_file`, `create_pull_request`, `close_issue`, `deploy_project`, `click`), or called any other built-in tool except those that only look something up, track the plan or ask the user (Read, Grep, Glob, WebFetch, WebSearch, the todo and task-list tools, AskUserQuestion, plan mode and the like). So editing files, starting a subagent or workflow (Task, Agent, Workflow), any PowerShell command, and a built-in tool this list doesn't know all count as changing something. A Bash command only reads when every command in its chain is `ls`, `cat`, `head`, `tail`, `wc`, `pwd`, `grep`, `rg` without `--pre`, `find` without `-delete`, `-exec`, `-ok`, `-fprint` or `-fls`, `git status`, `log`, `diff` or `show` without `--output`, or a listing `git branch`, and no `<`, `>`, backtick or `$(` appears anywhere in it, even inside quotes, so `git status 2>&1` acts. After any other turn, which only read, searched or replied, it counts only when it points back at something built: "you" with a past verb ("the migration you wrote"), "your" with something built ("your fix"), or "still won't work". When no assistant turn comes before the message, or the transcript shows no tool call yet, the text decides alone: the message counts when it opens on "won't work" with a bare pronoun, a pronoun and something built, or no subject ("That won't work", "That fix won't work", "Tried it, won't work"), or points back at the assistant's output as above or with "you" and an -ing verb ("you're mutating state"). Pressing Esc doesn't end the assistant's turn, so a correction typed after interrupting an edit is read against the edit. Neither does a `!` command such as `!npm test`: the assistant's reply to its output adds to the turn, so a correction typed after running the tests yourself is read against the edit too. The command and its output still count as user messages, but aren't read for corrections, so an error that says "won't work" doesn't count. Design talk about another option right after a turn that changed something counts too, and that includes any PowerShell command and any Bash command outside the read-only list, such as `npm test` or `cd src && git log`. Design discussion that used the phrase inflated correction rate, the high-correction-rate recommendation, and the CLAUDE.md-change verdict. Sessions recorded before this version keep their counts, so a CLAUDE.md before/after comparison that spans the upgrade can show a drop the edit didn't cause.
- A curly apostrophe, as macOS and phone keyboards type it, reads like a straight one in every correction phrase, so "Your fix won’t work" and "Don’t do that" count and "No, that’s fine" doesn't.

## 1.67.1 - 2026-10-12

### Fixed

- Idle MCP windows that never saw a tool call or token are no longer saved as empty sessions, which had skewed per-session averages and inflated the `feature` bucket in cost-per-outcome. Chat-only sessions with cost are still kept.
- `nr_observe_get_collaboration_profile` and `nr_observe_get_recommendations` now default to your configured developer instead of the literal `unknown`, and the profile reports `Insufficient data` when a developer has no sessions.
- `nr_observe_get_cost_per_outcome` now reads your saved session history instead of only the tasks seen by the current MCP server process.

## 1.67.0 - 2026-10-12

### Added

- **A new model stayed at $0 until a Preflight release shipped its price.** Preflight now fetches LiteLLM's community price file (`model_prices_and_context_window.json` in `BerriAI/litellm`) in the background at server start, caches it at `<storagePath>/pricing-cache.json`, and refetches at a later start once the cache is a day old. A failed refetch is not retried for an hour. The cached prices apply only to exact model IDs that the bundled table, the pricing overlay, and `customPricingFile` do not resolve, so they cannot change a price Preflight already knows. They take precedence over family estimates. The request goes to a fixed `https` URL with redirects refused, a 30 second timeout, and an 8 MB cap, and the response is schema-validated. Opt out with `NEW_RELIC_AI_PRICING_REFRESH=false` or `pricingRefresh: false`; `highSecurity=true` forces it off. With refresh off, nothing is fetched and no cache file is read or written.

## 1.66.0 - 2026-10-12

### Added

- **A point release of a known Claude family, such as `claude-opus-6-1`, recorded $0 when the pricing table had no exact entry.** Preflight now prices it from the newest priced release of the same family and major version, or from the family's newest release when no sibling shares the major version, and marks the price as an estimate. Bedrock and gateway spellings of the model ID are estimated the same way. An exact table entry always wins, IDs outside the `claude-<family>-<major>[-<minor>]` form are never estimated, and two differently priced candidates leave the model unpriced. Estimated calls are counted per model with the sibling they were priced from. The Today page lists them under the unpriced notice as "Spend is an estimate", `nr_observe_get_cost_breakdown` returns `estimated_by_model`, and `ai.cost.estimated_calls` is emitted tagged by `model` and `estimatedFrom`.

## 1.65.0 - 2026-10-12

### Added

- **Calls on a model with no price were recorded as $0 with nothing on the dashboard to say so, so Spend Today read low without explanation.** Preflight now counts those calls per model ID. The Today page shows a notice above the spend figures naming the models, for example "2 calls unpriced (claude-opus-5-5). Spend is understated." The counts are persisted with each session, summed across today's sessions, returned as `unpriced_by_model` by `nr_observe_get_cost_breakdown`, and emitted as the `ai.cost.unpriced_calls` metric tagged by `model`.

## 1.64.1 - 2026-10-12

### Fixed

- **An unpriced model logged "Unknown model, pricing not available" on every token event.** A session on a model missing from the pricing table repeated the warning for each call. Pricing lookups now resolve once per model ID per process, so the warning appears once per model.

## 1.64.0 - 2026-10-12

### Fixed

- **Sessions on Bedrock or behind an API gateway reported $0 when the model string was not a bare model id.** Bedrock system inference-profile ARNs (`arn:aws:bedrock:<region>:<account>:inference-profile/us.anthropic.claude-sonnet-4-6`), foundation-model ARNs, and provider-prefixed ids such as `bedrock/claude-sonnet-4-6` are now reduced to the embedded model id before pricing, so they cost the same as the bare model. Every cost, context, and CLAUDE.md-impact calculation uses the same lookup.

### Added

- The custom pricing file (`NEW_RELIC_AI_CUSTOM_PRICING_FILE`) accepts an `aliases` object that maps an opaque model name, such as a gateway alias or an application inference profile ARN, to a model Preflight already prices, without restating its rates. An alias to an unknown model is logged once and ignored. See [ADVANCED.md](./docs/ADVANCED.md).
- `nr_observe_get_cost_breakdown` returns `unpriced_models`, the models in the session that Preflight has no price for.

## 1.63.4 - 2026-10-09

### Fixed

- **A new `--stdio` MCP engine could add cost for other sessions' tool calls to its own session's persisted cost.** Before the engine learned its real session id, it drained hook activity left behind by sessions that had ended without a live owner, and estimated a cost from each call's payload size. Those estimates stayed in its cost total after the real id resolved, so they were saved as part of its session. The payload-size estimate now applies only to tool calls recorded for the engine's own session. As a result, a standalone `preflight --local` process (whose session id is always synthetic) no longer estimates cost, and `--stdio` engines on platforms that never report a session id to the collector (Cursor, Windsurf, Antigravity) show no estimated cost; platforms with exact token reports are unaffected, and saved session files are unchanged.

## 1.63.3 - 2026-10-09

### Fixed

- **Sessions on Claude Opus 5.5, Claude Sonnet 5.5, and OpenAI's GPT-6 models showed $0 cost and measured context against 200K.** Preflight's pricing table had no entries for `claude-opus-5-5`, `claude-sonnet-5-5`, `gpt-6-astra`, `gpt-6-sol`, or `gpt-6-luna`. It now prices Opus 5.5 at $4 input and $20 output, Sonnet 5.5 at $2 and $10, each with $0.20 cache read and a 1M context window, and GPT-6 at OpenAI's standard rates per million tokens (Astra $10 and $50, Sol $2 and $10, Luna $0.10 and $0.50) with a 1.05M window. Requests whose prompt exceeds 272K tokens, counting cache reads and writes, are billed at the long-context rates, including the higher cached-input rate OpenAI charges there. Claude Haiku 5.5 requests over 100K prompt tokens, counting cache, are now billed at 5x the base rates, and Gemini cache reads, previously unpriced, are now priced. This update also adds separate pricing for Gemini audio input and refreshes the pricing table for other models, including Amazon Nova, Bedrock, xAI, Moonshot, and Mistral. The dashboard's subagent cost prices each turn on its own, and a Copilot app session first seen with a prompt volume already over its model's tier threshold starts counting from that point instead of billing the backlog at the long-context rate.

## 1.63.2 - 2026-10-08

### Fixed

- The per-session Git Efficiency view and the `ai.git.commit_count` gauge no longer count a standalone `git commit` that failed, such as one a pre-commit hook rejected, or an `--amend`, so they agree with the weekly/30-day panel. Expect the count to step down. A commit message that mentions `--amend` no longer reads as an amend. One exception remains: once the next `git log` refresh runs, every 5 minutes or on restart, the per-session view can count the commit that a `git commit --amend --reset-author` rewrote a second time, since the reset author time no longer matches the original commit's. A commit made just before a `git checkout -m` or `git apply --3way` that leaves files unmerged can also go uncounted when a later commit in the same command refuses over them, since neither prints text that shows it ran.
- A chained git command reports one exit status for all its steps, so each step's outcome is now inferred from the error text and from bash's grouping, which reads `&&` and `||` left to right and a pipeline as one step whose status is its last command's. The failure goes to the step the text names: the push in `git commit -m x && git push` with a rejected push, the commit in that chain with nothing to commit (the earliest commit of the `&&` run, when it holds more than one, since the text doesn't say which failed: a failed first commit in `git commit -m a && git commit -m b` counts neither, and neither does anything in that run after the first commit, so when only `b` failed in `git commit -m a && git push && git commit -m b`, the commit and push before it don't count either), or, for conflict text, the earliest step of the `&&` run that can conflict (a plain `git stash` or `git checkout <branch>` cannot, nor can `git merge-base`, `git mergetool`, `git merge --continue` or a `--abort` or `--quit` right after the verb), such as the pull in `git pull && git commit -m merge && git checkout other`. The steps `&&` then skipped are not recorded, so they count in none of `ai.git.commit_count`, `ai.git.push_count`, the build-before-push practice or the weekly panel. A step is recorded as succeeded only when `&&` alone joins it to the step the failure goes to, such as the commit before that rejected push. Every other step keeps the command's failure, so neither commit in `git commit -m x || git commit --no-verify -m x` counts, nor the commit in `git diff --quiet || git commit -am wip && git push`, which the `||` may have skipped. When the text names no step, the failure goes to the last command, and the steps of the final `&&` run after its first are not recorded, since any of them may not have run: a failing `npm test && git add -A && git commit -m x && git push` counts no commit and no push. That run's first step counts when `&&` alone joins it to the last command, so the commit in `git commit -m x && gh pr create` counts when gh fails, and also when the commit failed with text that names no git failure, such as a gpg signing error. In `git commit -m x && git log --oneline | head -1` the `|` keeps it from counting.
- `ai.git.push_count` and the weekly panel count a push, and the build-before-push practice judges one, only when it succeeded. A push that fails on auth no longer counts, nor does the push in `git pull; git push`, or the two on separate lines, after the pull conflicts: a `;` or newline list exits with its last command's status, so the command's failure is the push's. When that push's error also shows a rejection, it counts as a rejected push, and the rejection goes to the last push that ran, not one `&&` then skipped. A push followed by a failing non-git step in a `;` or newline list, such as `git push -u origin feat` and a failing `gh pr create --fill` on the next line, doesn't count either, because nothing shows which step failed. A failed force push still counts in `ai.git.force_push_count` and the `--force-with-lease` practice, which judge the command run. Expect the push count to step down, including in the weekly panel for history recorded before this release, where a push chained with a later failing step was stored as failed.
- A step that `&` runs in the background no longer counts as a commit or push, since its exit status never reaches the command's, so the commit in `git commit -m x & git push` doesn't count. In a failed command whose quotes don't pair up, no step counts as succeeded, since bash runs no part of such a command.

## 1.63.1 - 2026-10-08

### Fixed

- When the config asks for cloud export (`mode: "cloud"` or `"both"`) but the `preflight --local` dashboard process can't see your credentials, the sessions it collects for you no longer fail to reach New Relic silently. This usually happens because the credentials are set only as shell environment variables, which the macOS dashboard LaunchAgent does not inherit. The dashboard now logs a warning once for each session it keeps only locally, and `GET /api/health` reports them under `unforwardedSessions`, with a count and the most recent session ids. To fix it, add `licenseKey` and `accountId` to the config file and restart the dashboard.
- On macOS, an MCP server launched through `npx` that took its session id from the directory it started in can now correct that id once the host's own hooks report the real one. Before, a GitHub Copilot session started in a directory where Claude Code was already running could stay filed under the Claude Code session for its whole life.

## 1.63.0 - 2026-10-08

### Added

- `ai.efficiency.*` gauges now carry a `model` attribute, matching `ai.cost.*`. `ai.cost.*`, `ai.efficiency.*`, and `ai.api.*` gauges also carry a `provider` attribute (`anthropic`, `google`, `openai`, `mistral`, `cohere`, or `bedrock` for the Bedrock model IDs in the pricing table) derived from the model ID, so dashboards can facet directly on either without joining against the corresponding event.

## 1.62.0 - 2026-10-08

### Added

- **Adding Preflight to an org that already exports Claude Code's OTel metrics to New Relic doubled its reported cost and tokens until someone turned on companion mode.** Companion mode now turns on by itself when Claude Code's telemetry is on, `OTEL_METRICS_EXPORTER` includes `otlp`, and the OTLP endpoint is an `nr-data.net` host. `NR_AI_COMPANION_MODE` or `companionMode` in the config file still wins in either direction, so `NR_AI_COMPANION_MODE=false` turns it off. `preflight doctor` shows the resolved value and its source, and `nr_observe_get_config` shows the value.

## 1.61.0 - 2026-10-07

### Added

- Fleet admins can hold the Claude Code plugin's MCP server on a specific version. The plugin's `.mcp.json` now launches `@newrelic/preflight@${NEW_RELIC_AI_PREFLIGHT_VERSION:-latest}`, which Claude Code expands at session start, so setting `NEW_RELIC_AI_PREFLIGHT_VERSION` in the managed settings `env` pins every machine that receives it, stages a rollout per device group, and rolls back without a new release. Unset, the server follows `latest` as before. `docs/PLUGIN.md` has a managed settings example that also pins the plugin to its release tag so the bundled hook collector and the server stay in lockstep.

## 1.60.0 - 2026-10-07

### Added

- **Scripts and fleet tooling could read `preflight doctor` results only by parsing its human-readable output.** `preflight doctor --json` prints the diagnostic checks as a JSON array on stdout, with each check's `check`, `status`, `detail`, and `fix`. The exit code is the same in both modes: 0 when every check passes, 1 when any check fails, and 2 when the only problems are warnings.

## 1.59.5 - 2026-10-07

### Fixed

- **Google Antigravity: every tool call failed after Preflight's `PostToolUse` hook ran.** Antigravity sends the same payload shape for `PreToolUse` and `PostToolUse`, so Preflight read each `PostToolUse` as `PreToolUse` and replied with `{"decision":"allow"}`, which Antigravity rejects for that event. Preflight now takes the event name from the hook command and replies `{}` to `PostToolUse`, and records it as the end of the tool call. Update `hooks.json` to run `preflight-collector PreToolUse` and `preflight-collector PostToolUse` (see the Antigravity section of `docs/ADAPTERS.md`). Without the argument, Preflight falls back to treating a payload with an `error` field as `PostToolUse`, so a successful call whose `PostToolUse` omits that field gets the `PreToolUse` reply and is recorded as a failed call.

## 1.59.4 - 2026-10-07

### Fixed

- A session in the "Sessions today" tile no longer stays "Ready for review" after its pull request merges, including when the merge runs from a different session or worktree of the same repo. Preflight now records the number of the pull request that `gh pr create` opened, read from the PR URL in its output (only the number is kept). Sessions saved before this release have no recorded number, so their pull requests still read as open, and a command that opens more than one pull request, or whose output names more than one, records none. A `gh pr merge` counts only when it succeeded and didn't just turn auto-merge on or off. Success is the command's exit status, so in a compound command that status must be the merge's own: `gh pr merge 42 && git pull` counts, but `gh pr merge 42 | tail`, `gh pr merge 42 || echo failed`, `gh pr merge 42 &`, a merge in the `||` fallback of another command, a merge in a command whose quotes don't pair up, a merge in a command with a `<<` heredoc that no later line ends (which usually means text such as `$((1<<N))` was misread as one) or a `<<` in quoted text with lines after it, a merge whose `||`, `&&` or `|` is followed by nothing Preflight can read as a command, and a merge in a Bash call run in the background don't. Cursor and Windsurf hooks report no exit status, so a failed merge there still counts. A `gh pr create` or `gh pr merge` that may target another repo, through `-R`/`--repo`, `GH_REPO` or an earlier `cd` or `pushd` out of the repo, is never matched to this repo's pull requests.
- Chained shell commands are split the way bash reads them, for the pull request status above and the Git Efficiency page's counts: text inside quotes or a `#` comment is not taken for a git or `gh pr` command, a backslash-newline joins two lines, a line ending in `&&`, `||` or `|` continues on the next, and `&` ends a command. A command whose quotes don't pair up is split on every operator. A `<<<` here-string is no longer taken for a heredoc, and neither is a `<<` inside quotes or a `#` comment that no later line ends, so the commands after it count. As in bash, a heredoc ends only on a line that is exactly its delimiter, and `<<-` strips leading tabs but not spaces.

## 1.59.3 - 2026-10-07

### Fixed

- **A daily auto-update scheduled on an npm, pnpm, or Homebrew install failed every run, silently.** `preflight update` runs `git pull` and a rebuild, so it only works on a source clone, but setup offered the macOS LaunchAgent on every install. Setup now skips the auto-update prompt on a package-manager or Homebrew install and prints the upgrade command instead. `preflight schedule --time` refuses on such an install with the same hint and a non-zero exit. `preflight schedule --disable` still works. `preflight doctor` has a new "Update schedule" check that warns when `com.preflight.update.plist` is installed on an install where `preflight update` cannot run, and names the fix. One shared check decides whether `update` can run, so `update`, setup, `schedule`, and `doctor` agree.

## 1.59.2 - 2026-10-07

### Fixed

- **Following the plugin's cloud-mode setup produced a server that would not start.** `docs/PLUGIN.md` now lists the three variables cloud mode needs, `NR_AI_MODE=cloud`, `NEW_RELIC_LICENSE_KEY` and `NEW_RELIC_ACCOUNT_ID`, with a complete Claude Code `env` settings example. The account ID variable is `NEW_RELIC_ACCOUNT_ID`, the name config reads, on that page and in `smithery.yaml`.

## 1.59.1 - 2026-10-07

### Fixed

- Audit trail and security events for tool calls made inside a subagent now carry the subagent's id and type (for example `Explore`) on installs whose Claude Code hook payload leaves `agent_id` or `agent_type` out, so sensitive-file access and destructive commands can be attributed to the subagent that made them. Preflight finds the call in the subagent's transcript, reading the transcript's newest lines as the call's hook record arrives, and takes the type from the metadata file Claude Code writes next to each transcript when the subagent starts. Both can still be missing on a call Claude Code has not yet written to the transcript when Preflight processes it: Claude Code writes transcript lines about 0.1 seconds after the model produces them, and a fast `Read` or `Grep` can finish sooner. They can also be missing on calls made before Preflight's scan for new transcripts, which runs every 2 seconds (10 seconds in `--local` mode), has found the subagent's transcript: a session's first subagent (in `--local` mode, its first in 24 hours), a subagent a workflow starts, and any subagent during the first scan interval after Preflight starts. Preflight checks at most 32 transcripts and reads at most 1 MiB per call, so a call can also be missed when its transcript is not among its session's 32 most recently written or sits behind more than 1 MiB of unread lines. A type the hook payload does send is kept as is, unless it is over 128 characters or contains control characters: such a value is dropped and the type is filled in the same way.
- Subagent turn events (`AiSubagentTurn`) and subagent cost by type get the subagent's type while it runs, from the same metadata file or from the type the hook payload sends with the subagent's tool calls, instead of only after the parent's `Agent` call returns.
- The long-running `--local` daemon no longer keeps a record of every subagent tool call it has ever seen. Subagent attribution now keeps at most 10,000 tool calls and 1,000 subagents, and drops entries unused for 24 hours.

## 1.59.0 - 2026-10-07

### Added

- **The Claude Code plugin now captures permission, API failure, prompt, model switch, and session lifecycle events, not just tool calls.** `plugin/hooks/hooks.json` registers every hook event that `preflight install` writes, and a test keeps the two in sync.

## 1.58.5 - 2026-10-07

### Fixed

- **The local dashboard counted a session twice once it was saved to disk.** Today's "Where today's spend went" Models table showed double the requests and cost of the "Spend today" tile beside it, and the Tool Selection and Quality panels counted the same calls and signals twice. Each session now counts once, before and after it is saved.

## 1.58.4 - 2026-10-06

### Fixed

- **The "On pace for" projection on History and Today could read ~$0.00 for the week while the month beside it read over $1,000.** The week projection only extrapolated from spend since Monday, so after a quiet Monday, and before today's spend was counted, it projected nothing for the rest of the week. The month projection had the same gap on the 1st. Both now project the remaining days from your average daily spend over the last 28 days plus today, so the week and month figures use the same pace.

## 1.58.3 - 2026-10-06

### Fixed

- A session's "Session Quality" card no longer shows "Diff Apply NaN%" and "Test Pass NaN%" on sessions with no diff or test signals. The session detail response carried the session's raw signal counts under the key the dashboard reads the two rates from, and those counts have no rate fields. Such a session now hides the card, matching what the other session-detail paths already did.

## 1.58.2 - 2026-10-06

### Fixed

- A git remote with a token in it no longer leaks the token. With a remote such as `https://<token>@github.com/widgets.git` or `ssh://git@github.com/widgets.git`, the repository name recorded on session summaries and shown in the dashboard header came out as `<token>@github.com/widgets`; it is now `github.com/widgets`. `repo_url` also drops the credential part of the remote now, including a token used as the username, which the secret patterns did not always catch; before, the value kept the token or had the whole host replaced by `[REDACTED]`. Only `ssh://`-style and `git@host:path` remotes keep a login name, and only the name. Every other kind, including the `git+https://` form used in `package.json`, loses everything up to the `@`, even when a password contains an unencoded `/`. A remote that goes through a remote helper, such as `hg::https://...` or `gcrypt::https://...`, gives no repository name, `project_id`, commit link, or `repo_url` at all, because only the helper can parse what follows the `::`; before, a token in one could reach the repository name. Without a repository name, such a checkout is handled like one with no remote: its sessions and the same day's sessions in other repositories count toward each other's git totals, on the dashboard and in the `ai.git.*` metrics. Session summaries saved before the upgrade keep the repository name they were saved with, token included, and the dashboard can still show it. Edit or delete the `repoName` field in those files, under `~/.newrelic-preflight/sessions/` by default, to remove it.
- Repository names and commit links now work for remotes with a trailing slash, an uppercase `.GIT` suffix, or a query string, and commit links from `ssh://` remotes with a port no longer put the port in the link's path. A remote whose path has no owner segment, such as `git@host:repo.git`, gets the repository name `host/repo` and the `project_id` `repo`. The host can name an internal git server, so it is sent only in `repo_url`, which can be turned off, and never in `project_id`, which goes on every event. Before, its `project_id` was `host/repo` for an `https://` remote and missing for most ssh ones. A repository name with characters other than letters, digits, `.`, `_`, and `-`, such as `~jdoe/widgets`, `acme/my+repo`, or a local `My Drive/widgets`, also gives a `project_id` now; before, it gave none. For a remote ending in `.GIT` or carrying a query string, the repository name changes (from `acme/widgets.GIT` to `acme/widgets`), so on the day of the upgrade, git activity from sessions saved earlier that day under the old name is left out of that day's git stats.

## 1.58.1 - 2026-10-06

### Fixed

- **`preflight update` on a Homebrew install no longer tells you to `npm install -g`.** Following that advice created a second, competing copy of preflight on `PATH`. It now says `brew upgrade preflight`. `preflight schedule --time` refuses on a Homebrew install with the same hint, since the daily job runs `preflight update` and would fail every run; `preflight schedule` and `preflight schedule --disable` still work, so an existing job can be removed.

## 1.58.0 - 2026-10-06

### Added

- **Preflight is now installable via Homebrew on macOS** (`brew tap newrelic-experimental/preflight && brew trust newrelic-experimental/preflight && brew install preflight`), alongside the existing npm install path. The formula tracks the npm package; the Release workflow regenerates it and opens a PR against the tap repo on every release, documented in `docs/maintaining-homebrew-tap.md`.

## 1.57.3 - 2026-10-01

### Fixed

- The Kiro Power manifest (`kiro-power/plugin.json`) now validates against the Agent Plugins 1.0.0 schema it declares. It carried a root `displayName` key, which the schema does not allow and which marketplaces validating against it rejected. Kiro's Powers documentation does not list `displayName` as a manifest field, so the key was removed rather than moved.

## 1.57.2 - 2026-09-29

### Fixed

- Crossing a budget threshold no longer clears other local alerts that are still true. A firing `cost.window` rule reported "cleared" and could not fire again for its `deduplicateSeconds`, and a firing `budget.session` rule cleared whenever a daily or weekly threshold crossed. A budget-threshold crossing now evaluates only budget rules, and every other rule is left to the periodic alert check. When the cost trackers cannot be read, cost rules skip that check instead of reading $0.

## 1.57.1 - 2026-09-29

### Fixed

- Loading an alert rules file no longer warns that `cost.window` rules with `costPeriod: "today"` or `"week"` are not yet implemented. Those periods have worked since the snapshot collector started reading daily and weekly spend from the budget tracker, so the warning was false and appeared on every load and reload of the rules file.

## 1.57.0 - 2026-09-17

### Added

- Today's "Sessions today" tile now says how many of the day's sessions need input, are ready for review, or are still working, each linking to those sessions. A session needs input when its last tool call asked you a question; it is ready for review when it opened a pull request that has not merged; it is working when it is live; otherwise it is completed.

## 1.56.0 - 2026-09-17

### Added

- Share tables in "What's contributing to your spend" now break each row's tokens down by category on hover: input, output, cache read, and cache write, on both the Tokens and Cost cells of the Skills, Subagents, and Plugins tables. Session records persist the same breakdown per skill, subagent type, and tool, and cache-write tokens now count toward every table's token total, so skills and subagents are measured the same way.

## 1.55.3 - 2026-09-17

### Fixed

- **The Plugins table in "What's contributing to your spend" had no Cost column while the Skills and Subagents tables beside it did, so a reader could not compare spend across the three.** Plugins now shows Cost in the same position as its siblings.

## 1.55.2 - 2026-09-17

### Fixed

- The Git Efficiency page could take a very long time to load, and switching to another page while it was loading appeared to hang — the dashboard server re-resolved every historical working directory's git identity from scratch on every request, blocking all other requests behind it. Historical (completed) sessions are now cached after their first resolution. Dashboard pages also now cancel their in-flight requests when you navigate away or change a query's window/scope, instead of letting them run to completion in the background.

## 1.55.1 - 2026-09-16

### Fixed

- Session timelines no longer lose entries across a Claude Code process resume: the two sides' timelines are unioned instead of keeping whichever one happened to be longer at checkpoint time.
- A tool call blocked by another PreToolUse hook (e.g. a worktree-isolation guard) is now recorded as blocked rather than folded into the timeout bucket, which had been inflating failure-rate and retry metrics with calls that never actually ran.

## 1.55.0 - 2026-09-16

### Added

- Today's spend chart carries a cumulative line dashed to the end-of-day projection with an "on pace for" week caption, History's daily spend carries this-week and this-month projections, every ranking on both pages is a sortable table with a sort-direction arrow, History's Tools table shows cost and tokens with a coverage caveat (`/api/cost-per-tool?days=N`), and the Git view shows PR counts per repo and worktree. Fixed along the way: the end-of-week figure could fall below end of day, token totals excluded thinking tokens, Needs attention showed flags from days-old sessions, the session trace pane opened empty when history existed, block charts could render huge in wide panels, and the spend lines re-animated on every refetch.

## 1.54.3 - 2026-09-16

### Changed

- **Today answered its questions in the wrong order: configuration notices sat above the numbers, the live session tail sat at the bottom, and the anti-pattern panel rendered one pill per file.** The page now opens with the KPI strip and the spend chart, then a "Needs attention" list aggregated by anti-pattern type with a link to the sessions involved, then where the spend went, the live tail, a health-card grid, and activity on one hourly scale. The watcher notice became a tooltip and one muted line, and the single-session forecast rows are gone from a page that aggregates every session of the day.

## 1.54.2 - 2026-09-16

### Changed

- **History's window labels were phrased three ways and its rankings were drawn as three different chart types.** The page now reads one page-level window (7, 30, 90 days) that every window-aware panel shares, opens with a summary KPI strip and daily spend on the shared chart, then the contribution panel, a breakdown row, a clearly labelled "Last 12 weeks" row, coaching, one merged instruction-file panel, and profile. Empty panels collapse to one line. Model performance and cost per outcome are sortable tables.

## 1.54.1 - 2026-09-16

### Fixed

- **Several coaching and recommendation thresholds were stale, mislabeled, or otherwise miscalibrated against how the tool is actually used today.** Cost-per-session coaching had no throughput denominator and could recommend breaking sessions into smaller ones — actively counterproductive under prompt caching — so it now compares cost per completed task instead, and the recommendation focuses on redundant work rather than session length. The "expensive investigation task" flag compared against a fixed $2 figure with no value side to the comparison; it now compares against the developer's own average task cost and drops the blanket "use Grep/Glob instead" framing. The compute-waste status now scales with session size instead of a fixed 2,000-token floor that fired on nearly every real session. Cost-per-outcome ROI estimates raised the hours-saved assumption for investigation tasks and gave failed attempts a small non-zero value instead of zero, both still disclosed as rough approximations. The large-CLAUDE.md-context recommendation now sources the current model's real input and cache-read rates instead of a hardcoded Sonnet 4 price, and gates on the cache-adjusted marginal cost so a large but well-cached instruction file isn't flagged as a cost problem. The "efficiency score dropped X%" recommendation reported a point-scale delta as a percentage and could fire off a single scored session; it now reports points and requires a minimum weekly sample, matching how the same comparison is already worded and gated elsewhere.

## 1.54.0 - 2026-09-15

### Added

- `/api/usage-insights` accepts `window=today`, scoping the share-of-spend report to local midnight so Today's contribution panel can match History's. New shared dashboard components: a spend-over-time bar chart with a cumulative line and an optional dashed projection (`SpendBars`), an actionable attention list with per-row advice and session links (`AttentionList`), and an inline empty-state variant.

## 1.53.2 - 2026-09-15

### Fixed

- The CLAUDE.md impact verdict and the weekly tool-call trend no longer treat "fewer tool calls per task" as automatically better — prompt-cache reads dominate real cost, not raw call count, and a CLAUDE.md change that makes the agent verify more thoroughly or delegate to subagents legitimately raises this number. It's now excluded from the verdict's majority vote entirely.
- Model recommendation ranking no longer attributes a session that used more than one model (e.g. an orchestrator model plus subagent models) to a single label — such sessions are excluded from per-model ranking instead of being credited or blamed on whichever model happened to be recorded as the session's primary one. The recommendation text also now discloses that the ranking doesn't control for task difficulty.
- The efficiency score's autonomy component no longer penalizes a single clarifying question up to 33x differently purely based on unrelated task size — one question is now free regardless of how many tool calls the task involved, with each additional question costing a fixed amount.
- The efficiency score's first-attempt-quality component was a hard cliff that could only ever produce exactly 1.0 or 0.0, and only reacted to thrashing. It's now a gradient based on the worst severity across all five detected anti-pattern types, not just thrashing.
- The collaboration profile's "Delegator" classification no longer fires for a chatty, low-detail-looking session with no actual subagent spawns — it now requires real delegation (average agent spawns per task) in addition to high autonomy.
- CLAUDE.md A/B comparison no longer labels a small or statistically incomparable effect size as "significant" — effect-size labels (small/medium/large/negligible, per Cohen's own thresholds) are now reported separately from sample-size adequacy, and comparisons below a minimum sample count per group are labeled as having insufficient data rather than being scored at all.

## 1.53.1 - 2026-09-15

### Changed

- **Money, durations, percentages, and status labels were formatted differently from panel to panel on the dashboard.** One set of formatters and shared components (`Panel`, `HealthCard`, `RankedBars`, `ShareTable`, `UsageInsightsList`) now back every panel: costs under a dollar show two or three decimals instead of four, a sub-cent cost reads `<$0.001` instead of `$0.0000`, and health-card status is one vocabulary (Healthy, Watch, Needs attention, No data).

## 1.53.0 - 2026-09-15

### Added

- Sessions detail now shows per-model input, output, cache read, cache write, and cost, lines added and removed, API versus wall duration, and cache hit rate. History gains a "What's contributing to your spend" panel with share tables by skill, subagent type, plugin, and loop, each saying how many rows its top-10 cap dropped, and the existing tool and model tables carry share-of-spend labels.

## 1.52.3 - 2026-09-15

### Fixed

- `TurnCostAttributor` dropped almost every turn's cost on models with long thinking times: a token event closing a burst of tool calls had to arrive within a fixed 5-second window, but the model's own response can take anywhere from milliseconds to minutes. Replaced the fixed window with an unbounded, order-based match — a token event now closes the oldest still-open tool-call burst regardless of how long it takes — backed by a small queue (instead of a single slot) so a new burst starting before the previous one's token event arrives no longer silently discards it. `nr_observe_get_cost_per_tool` now also reports `droppedTokenEvents` so a low `attributionRate` is explainable from the tool output.

## 1.52.2 - 2026-09-15

### Fixed

- Native Windows: a cwd-breadcrumb race could permanently bind the MCP to a short-lived, unrelated session id with no recovery path, since the PPID correction watch relies on a breadcrumb that's never written for the MCP's own `process.ppid` on that platform. The correction watch now also re-polls the cwd breadcrumb on Windows, adopting a differing session id only once its own buffer file shows real activity.

## 1.52.1 - 2026-09-15

### Fixed

- **A fourth, independent copy of the same subagent-turn/synthetic-turn rejection rule used by the shared transcript parser had drifted apart from it.** The message tracker that counts user/assistant turns and the parent-session transcript watcher now both call one shared predicate for deciding whether an assistant turn is a real, in-session turn.

## 1.52.0 - 2026-09-15

### Added

- Session records now persist spend attribution by tool, skill, and subagent type, plus high-context spend and estimated API wait time, and a new `/api/usage-insights` endpoint surfaces share-of-spend insights (high-context sessions, subagent-heavy sessions, long-running sessions, loops, and plugins) across a configurable day window.

## 1.51.4 - 2026-09-14

### Fixed

- `ToolCallRecord.agentId`/`agentType` from the hook payload never populate in practice, despite Claude Code's docs saying they should — this silently defeated per-agent anti-pattern grouping and the subagent cost-by-type breakdown. Replaced with a `toolUseId` join against subagent transcripts and a correlation on the parent's own Agent-tool-call record.

## 1.51.3 - 2026-09-14

### Fixed

- **A third copy of the transcript-line parsing logic already unified across two other files had drifted out of that shared module.** The parent-session transcript watcher now calls the same shared parser, which has been extended to also carry the sidechain flag it needs to skip subagent turns inlined into the main transcript.

## 1.51.2 - 2026-09-14

### Fixed

- **Correction detection could still false-positive on a few phrasings the original regex redesign didn't cover:** a standing instruction referencing a noun with "that" nearby (e.g. "don't push directly to that branch") no longer counts as undoing the assistant's last action, and a polite decline ("no, thanks" / "no, that's fine") no longer counts as a rejection.

## 1.51.1 - 2026-09-13

### Fixed

- **The Replay UI's anti-pattern overlay could flag parallel subagents as a single agent stuck in a loop.** Its stuck-loop, blind-editing, and re-reading detectors ran over the flat tool-call timeline with no notion of which subagent made each call, so three subagents each running the same command once (or reading the same file once) rendered as one false anti-pattern segment. These detectors now partition by agent before running, the same fix already applied to the session-wide anti-pattern tracker.

## 1.51.0 - 2026-09-13

### Added

- **A skill run as a slash command (`/simplify`, `/code-review`, …) never showed up in per-skill cost tracking — only skills invoked through the `Skill` tool were counted, and most skill usage in Claude Code is typed as a slash command.** Slash-command invocations are now attributed the same way, and session records persist how many times each skill ran so it can be queried across sessions.

## 1.50.11 - 2026-09-12

### Fixed

- **A subagent's tool call that timed out or was denied was attributed to the main agent.** The timeout and denied record shapes never carried the subagent id, and the timeout shape also dropped the transcript path and permission mode. Every record shape now copies the same attribution fields from the hook events through one helper, so a field added to the pre event reaches all of them at once.

## 1.50.10 - 2026-09-12

### Fixed

- **The Git tab's 7-day "commits" and "PRs created" counters could not be trusted: a chained `git commit -m … && git push` was recorded as a push only, so the commit vanished, while every shell segment that merely contained the text `gh pr create` counted as a new PR, including failed retries, a `gh pr comment` body, and test fixtures that quoted the phrase.** A week that GitHub and `git log` put at 24 PRs and 43 commits showed 35 PRs and 23 commits. Git commands are now classified per shell segment, so every verb in a chain is recorded; a `gh pr <verb>` counts only when the segment starts with it, and a create counts only when it succeeded. Commits from `git log` (30 days, every branch, primary checkouts first) now feed the weekly report too, paired one-to-one with the hook-observed commit that made them so worktree and session attribution survive. Where git log covers a repo it is authoritative, so failed commits, amends, and commits later rewritten away no longer inflate the count.

## 1.50.9 - 2026-09-12

### Fixed

- **Standalone and daemon `--local` dashboards now track subagent cost with no configuration.** The subagent transcript watcher previously only ran under `--stdio`, so a `--local` deployment with no `--stdio` sibling — a container, systemd unit, launchd daemon, or any platform with no MCP client to auto-launch `--stdio` — never observed any subagent spend. `NR_AI_WATCHER_MODE` is removed entirely; a `--local` watcher now runs unfiltered by default, skipping any session a live `--stdio` process already owns, and an orphan session's subagent spend persists to its own `sessions/*.json` file and survives a daemon restart.

## 1.50.8 - 2026-09-12

### Fixed

- **The Git Efficiency tree listed the same repo twice when any of its sessions had been recorded without a working directory.** The "worktree unknown" row those sessions produce carried a synthetic repo key, so the tree filed it as a second, look-alike repo next to the real one. It is now filed under the real repo whenever a resolved worktree of the same repo is known, counts toward that repo's rollup, and is left out of the parallel-isolation check, which only makes sense for rows with a real working directory.
- **Tool calls that timed out waiting for their post-hook, or whose post-hook arrived with no matching pre-hook, lost their working directory.** Those records could never be attributed to a git worktree and surfaced as "worktree unknown" or "unattributed" even on current versions. Both record shapes now carry the directory the hook reported.

## 1.50.7 - 2026-09-12

### Fixed

- **The Today view no longer shows the "this dashboard process isn't running its own subagent watcher" banner on `--local` dashboards.** Every default install runs the dashboard as a `--local` daemon that by design never runs that watcher, so the banner appeared on every visit, and the `NR_AI_WATCHER_MODE=local` instruction it gave cannot reach a launchd daemon (the plist carries only `PATH`). Watcher state remains visible on the Settings page.
- **The remaining `NR_AI_ENABLE_SUBAGENT_WATCHER=0` banner now hides when today's aggregate shows any subagent spend, instead of when it shows any subagent turns.** The turn count only counts Workflow-tool script runs, so it read 0 on any day whose subagents were ordinary Task/Agent-tool spawns, and the banner could claim subagents were excluded directly above a KPI showing their spend.

## 1.50.6 - 2026-09-11

### Changed

- **The subagent-transcript token-usage watcher and the dashboard's subagent timeline no longer each re-implement their own JSONL line parser.** Both now share one parsing module for extracting an assistant turn's model, token usage, and schema-drift fingerprints from a transcript line. Each pipeline keeps its own existing acceptance policy (which fields are required) and output shape unchanged. No behavior change.

## 1.50.5 - 2026-09-11

### Fixed

- **Cost and model-usage tracking for subagents spawned with an explicit name (the `Agent` tool's `name` parameter) was silently dropped — their tokens never counted toward session spend or appeared in the model breakdown.** Subagent transcript discovery, the dashboard's subagent timeline, and stale-cursor cleanup now recognize both the anonymous and named transcript filename shapes.

## 1.50.4 - 2026-09-10

### Fixed

- **On Windows, `alerts.rulesPath` validation rejected every path — including the default one — because the containment check hardcoded `/` as the path separator, and `path.resolve()` returns backslash-separated paths on Windows.** This logged a spurious warning on every server start (`preflight doctor` included) and silently discarded any custom `alerts.rulesPath` set via config file or `NR_AI_ALERTS_RULES_PATH`, reverting it to the default. The check now uses `path.relative()` + `path.isAbsolute()`, which is separator-agnostic — the same fix already applied to `static-handler.ts` for the identical bug class.

## 1.50.3 - 2026-09-10

### Fixed

- **The README's "Works With" list and the npm package description only named the original eight supported platforms** — Codex, Droid, Gemini CLI, Cline, opencode, Kilo Code, Pi, Antigravity, and the additional Copilot variants were shipped but invisible to anyone reading the docs or the npm listing. Both now reflect the full, current set of supported platforms, and a test now guards against the list drifting out of sync again.

## 1.50.2 - 2026-09-10

### Fixed

- **The tool selection score's penalty for redundant reads/failures/unused outputs is now actually normalized by session size**, matching what its own code comment already claimed: a session with more than 15 tool calls is no longer punished as harshly as a shorter one for the same absolute number of violations. Previously the penalty was purely absolute, so a busy day (or a session with lots of parallel/forked subagent activity) could score noticeably worse than a quiet one with an identical defect rate. Sessions of 15 calls or fewer score exactly as they did before this change.

## 1.50.1 - 2026-09-10

### Fixed

- **Kiro Power's setup docs told users the MCP server needed a global install; it's launched via `npx` and only the hook binary needs one.** The hook command also now carries an explicit platform stamp, since it runs as a separate subprocess that doesn't inherit the MCP server's environment — without it, tool-call metrics for Kiro silently reported zero.

## 1.50.0 - 2026-09-09

### Added

- **The Git Efficiency tab now tracks multiple repos and concurrent git worktrees separately**, each with its own metrics, coaching checks, and live branch-divergence state, instead of assuming a single repo and branch. An explicit time-window picker (today, yesterday, last 7/30 days, etc.) replaces the previous fixed "today" view, and each row deep-links to the exact sessions behind its numbers.

## 1.49.0 - 2026-09-09

### Added

- **`AiCodingTask` events now carry `outcome_type` and `model`**, joining the existing per-task outcome classification (`bug_fix`, `feature`, `refactor`, `investigation`, `configuration`, `documentation`, `failed_attempt`) with the model that was active when the task completed. This makes "which model works best for which kind of task" answerable in NRQL: `FROM AiCodingTask SELECT average(estimated_cost_usd) FACET model, outcome_type`. `model` is omitted when no token usage was ever reported for the session.

## 1.48.5 - 2026-09-09

### Fixed

- Correction detection now uses a small set of targeted phrase patterns instead of a single blunt first-word regex, and the unmeasured "15-25% session duration" impact estimate on the high correction rate recommendation has been removed. Previously, ordinary task instructions and refinements — "Revert the last commit", "Stop the dev server and restart it", "Actually, let's also add tests", "no rush" — were miscounted as corrections, while genuine corrections that didn't start with a trigger word — "That approach won't work because...", "You missed the null case", "This is the third time" — were missed entirely.

## 1.48.4 - 2026-09-09

### Fixed

- The tool selection score's "unused output" penalty no longer fires on `Grep`, `Glob`, `WebFetch`, `WebSearch`, or any MCP tool result, and the byte threshold for everything else rose from 4,000 to 20,000. Previously, any investigation-only tool call above 4,000 bytes — a single `Read` of a ~150-line file, one `Grep` result, one MCP query — was flagged as wasted output unless it was immediately followed by an edit, so a thorough investigation session scored close to the metric's floor while a shallow one that never looked anything up scored perfectly.

## 1.48.3 - 2026-09-09

### Fixed

- The efficiency score's speed component no longer scores zero-linesChanged tasks (investigations, reviews, delegated work) as a hard 0 — it's now excluded from the composite entirely for those tasks, renormalizing the remaining components. The speed component's own weight in the composite also dropped from 0.25 to 0.10, since a raw lines-changed-per-second ratio rewarded bulk regeneration as much as a careful, well-reasoned fix.

## 1.48.2 - 2026-09-09

### Fixed

- The over-delegation anti-pattern now fires only when sub-agent spawns fail or are interrupted, rather than on raw spawn count. Previously, any session with three or more successful parallel sub-agent spawns — an idiomatic pattern — was flagged and could trigger coaching recommendations and alerts discouraging it.

## 1.48.1 - 2026-09-09

### Fixed

- Anti-pattern and tool-selection detectors (re-reading, stuck-loop, blind-editing, redundant-reads, repeated-failures) now analyze each subagent's tool calls separately from the parent session and from other subagents, instead of treating the whole session as one flat, timestamp-ordered sequence. Previously, parallel subagents each independently doing something once — e.g. three subagents each running the same test command, or each reading the same file — could be misread as a single agent stuck in a loop or re-reading unnecessarily.

## 1.48.0 - 2026-09-08

### Changed

- A scheduled repo maintenance job now watches Claude Code's own changelog for new hook, cost, and OpenTelemetry entries and files or updates a tracking issue when something looks worth reacting to. No user-visible behavior change.

## 1.47.0 - 2026-09-08

### Added

- **Multi-tier telemetry routing.** A new optional `tiers` array in the config file lets one Preflight instance fan events out to multiple destinations by event type — several New Relic accounts, local directories on disk, or a mix of both — instead of a single account. Each tier lists a destination and the event types it should receive (or `["*"]` for all of them); config loading warns when a tier other than the primary one is routed personal-only-grade data (raw file paths, commands, or audit-trail detail), and separately warns when the primary tier itself — the one that always carries the aggregated Metric API stream, NR Logs API audit entries, OTLP export, and event-send-health counters, regardless of its own event types — isn't the operator's own default account. Existing single-account configs are unaffected; omitting `tiers` keeps the previous single-destination behavior.

## 1.46.0 - 2026-09-08

### Added

- **Homelab server mode now serves a dashboard, protected by HTTP Basic Auth.** Previously `preflight server` only accepted forwarded events over `/ingest`; visiting the server's address in a browser 404'd, and the only way to view accumulated data was inspecting session files directly. The dashboard (and its `/api/*` and `/sse` routes) now render using the shared homelab token as an HTTP Basic Auth password — any username, the token as the password — so a browser's native login prompt authenticates automatically on first visit and on every subsequent request, including static assets and the live event stream. `GET /api/health` remains open, matching local mode. `POST /ingest` keeps its existing independent Bearer-token check.

## 1.45.0 - 2026-09-08

### Added

- **Subagent cost can now be broken down by agent type, on a best-effort basis.** `nr_observe_get_cost_breakdown` gains a `by_agent_type` field, and the `AiSubagentTurn` event gains an `agent_type` attribute, alongside the existing per-agent-id data. Coverage depends on the subagent having made at least one tool call the harness reports a type for — a subagent that never does so is still counted in the overall subagent total but not broken out by type.

## 1.44.7 - 2026-09-08

### Fixed

- **An open-but-idle Claude Code window no longer disappears from the Today tab, and its buffered activity is no longer at risk of being garbage-collected before it's persisted.** The dashboard treated "hasn't made a tool call in the last 3 minutes" the same as "this session no longer exists" — an idle-but-still-open window vanished from the session list and today's session count, and its buffer file could be deleted by the background GC pass as an orphan. Sessions seen at any point today are now tracked separately from the 3-minute "actively coding" window, so an idle window stays visible and its data stays safe until it's actually persisted.
- **The hourly-spend chart on the Forecast card no longer double-highlights a "peak" hour.** Two different hours could round to the same number of blocks once cost was quantized for display, and both got the peak color even though only one was the real highest-spending hour. The chart now flags peak from the actual dollar amount instead of the rounded block count.

## 1.44.6 - 2026-09-08

### Changed

- **`DedupRing` and `DedupRingRegistry` moved out of `event-processor.ts` into their own file, `src/hooks/dedup-ring.ts`.** No behavior change.

### Added

- **A regression test locks in Claude Code platform detection from its real ambient env signals (`CLAUDECODE`, `CLAUDE_CODE_ENTRYPOINT`, `CLAUDE_CODE_SESSION_ID`).** Existing coverage only exercised the legacy `CLAUDE_CODE_VERSION` signal at the registry level.

## 1.44.5 - 2026-09-08

### Security

- Pinned transitive dependency overrides for 5 open Dependabot alerts: `fast-uri` (host-confusion/SSRF), `qs` and `browserslist` (DoS) in the root package, and `nanoid` and `js-yaml` (infinite loop / quadratic-time parsing) in `site/`. No user-visible behavior change.

## 1.44.0 - 2026-09-04

### Fixed

- **The Model Usage panel's $/1M tok rate now counts every billed token, and the "Most efficient" footer is gone.** The rate priced cache reads, cache writes, and thinking in its numerator but divided by uncached input and output tokens only. Subagent turns re-read a large cached prompt and emit a short tool call, so Haiku and Opus subagents showed rates of $1,000 to $9,000 per million while the parent Fable session showed $29, and the footer named Fable the most efficient model. The rate now divides by input, output, thinking, cache read, and cache creation tokens, which makes it comparable with list prices and with `nr_observe_get_cost_breakdown`. The History view's per-model rate uses the same denominator. The `nr_observe_get_model_usage` tool adds `totalCacheReadTokens`, `totalCacheCreationTokens`, and `totalThinkingTokens` per model. Session files written before this release lack the three fields and are read as 0, so their rate matches the old figure until they age out.

### Removed

- **`mostEfficientModel` and `costPerOutputToken` from `nr_observe_get_model_usage`.** Both were built on total cost (cache and thinking included) over output tokens alone, the ratio that ranked the priciest model as the most efficient. Clients that read either field must drop it.

## 1.43.1 - 2026-09-04

### Fixed

- **Chart tooltips no longer get clipped inside cards that hide overflow.** The Concurrent Sessions tooltip is now portaled to the page and positioned from the cursor's on-screen location, so it always renders in full instead of being cut off at the card's edge. The Forecast card's hourly-spend chart also now shares the same square-block style and tooltip as Concurrent Sessions.

## 1.43.0 - 2026-09-04

### Added

- **Audit records now name the subagent that made each tool call.** Tool calls from Task and Workflow subagents already reached the audit trail through hooks, but `AuditRecord` dropped the hook payload's `agent_id` and `agent_type`, so a search of `~/.newrelic-preflight/audit/*.jsonl` by agent id found nothing. The on-disk audit log, `AiAuditEvent`, `SecurityAlert`, the NR log entry, and the dashboard Audit page now carry `agent_id` and `agent_type` (`agentId` and `agentType` on disk and in the dashboard). Both are absent for calls the parent session made.
- **A non-recursive `rm` or `unlink` now raises a `file_deletion` alert at `medium` severity.** Only recursive forms were flagged before, so `rm -f <file>` left no alert even when it deleted an untracked file. `rm -rf` and the other recursive forms stay `destructive_command` at `critical`. The rule matches `rm` in command position only, so `git rm`, `npm rm`, and `docker rm` do not match. Disable it with the new `deletionPatterns: []` option on `AuditTrailManager`.
- **`git clean -f` and `find -delete` now raise a `destructive_command` alert at `critical`.** Both delete files with no recovery path and were flagged by nothing before. Dry-run and bare `git clean` stay unflagged.

### Changed

- `detectSecurityAlert` evaluates an ordered rule table and returns the highest-severity match instead of the first match in an if-chain. Verdicts for the three existing alert types are unchanged.

## 1.42.0 - 2026-09-04

### Added

- **`nr_observe_get_model_recommendation` ranks the models in your session history by how they actually performed.** Every model seen in persisted sessions is ranked by average efficiency score, cost, and task success rate, overall and per task outcome type (`bug_fix`, `feature`, `refactor`, and the rest). Confidence is gated on sample size, so a handful of sessions never produces a recommendation.
- **`nr_observe_get_recommendations` now compares your current model against the historical winner.** The `model_selection` recommendation fires only when the session's dominant model differs from the historically better-performing one and a comparable runner-up exists with a meaningful gap. It previously compared an arbitrary pair of models once three or more had been used.

## 1.41.0 - 2026-09-04

### Added

- **A new Adoption & Cost dashboard for engineering managers.** `dashboards/ai-coding-assistant-adoption-cost.json` has five pages (Adoption, Cost, Tools & MCP, Team Leaderboard, Team Pulse) built entirely from Preflight's own events and metrics, including per-developer outcomes, MCP usage from both the hook and proxy paths, and the git-outcome gauges (PRs, commits, edit accept rate, cost per PR). Deploy it with `npm run deploy:dashboard:all`.
- **A demo data generator for testing and demos.** `scripts/generate-demo-data.ts` seeds an account with realistic telemetry from ten developer personas covering every event type and the cumulative metric snapshots the dashboard relies on. Supports `--dry-run`, `--hours`, `--seed`, `--eu`, and `--staging`.

## 1.40.0 - 2026-09-04

### Added

- **`preflight install --copilot` (and a prompt in `preflight setup`) now configures GitHub Copilot end-to-end.** Sets up Copilot CLI hooks and MCP registration, VS Code Copilot Chat's MCP config and token-exact cost logging, and a fix for VS Code double-counting tool calls when both Claude Code and Copilot hook files are present — plus a matching `preflight uninstall --copilot`. Previously this setup was entirely manual.

### Fixed

- **GitHub Copilot tool-call capture (CLI and VS Code Copilot Chat) now actually reaches New Relic.** The hooks file Preflight generated used the wrong JSON shape, so Copilot's hooks-runner silently never executed any hook — tool-call count, tool selection, latency, audit, and session tracking were all missing for Copilot sessions, while cost tracking kept working through a separate path and masked the problem. Also fixes a related bug where a Copilot session drained by an unrelated running Preflight process could be mislabeled with that process's own platform instead of its own.

## 1.39.0 - 2026-09-04

### Added

- **Cost per tool call and per skill now reaches New Relic as a new `AiTurnCost` event.** When a turn's token usage arrives, Preflight emits one row per tool call in that turn with its share of the cost and tokens, plus `tool`, `skillName`, `tool_use_id`, and `turn_id`, so `FROM AiTurnCost SELECT sum(cost_usd) WHERE tool = 'Skill' FACET skillName` works over any window. A Cost by Skill widget is added to the team-view dashboard. Under `companionMode`, rows from Claude Code turns are tagged `cost_authority: 'external'` like `AiCodingTask`.
- **`nr_observe_get_cost_per_tool` now applies `costRateMultiplier` and `dataResidencyPremium`.** The turn-cost attributor priced at list rate while every other cost figure was scaled, so `costByToolType` and `costBySkill` did not reconcile with `AiCodingTask` for orgs with a configured multiplier. They do now.

## 1.38.0 - 2026-09-03

### Added

- **The local dashboard shows a Cost by Skill table, and the team-view New Relic dashboard gains two skill widgets.** The table lists calls, cost, tokens, and time per skill under the Cost by Tool card, and appears only once a skill has been invoked. The New Relic widgets chart skill calls and hours in skills over seven days, faceted by `skillName`.

## 1.37.0 - 2026-09-03

### Added

- **Skill invocations are now tracked per skill instead of collapsing into one `Skill` bucket.** Each `Skill` tool call now carries the invoked skill's name on its record and on the `AiToolCall` event, so `code-review` and `security-review` are distinguishable in every breakdown. The argument text itself is never recorded, only its length.
- **`nr_observe_get_cost_per_tool` returns a new `costBySkill` field.** One row per skill with call count, attributed call count, estimated cost, estimated input/output/cache-read tokens, and total duration. The existing `costByToolType` field is unchanged, and its `Skill` entry equals the sum of the skill rows.

## 1.36.0 - 2026-09-03

### Added

- **The docs site has a new landing page** with an install command for humans and a copy-to-clipboard setup prompt for coding agents, plus a What's New page summarizing recent releases in plain language.

## 1.35.0 - 2026-09-03

### Added

- **Preflight is now available as a [Kiro Power](docs/KIRO_POWER.md)** — install it from Kiro's Powers panel for the `nr_observe_*` MCP tools without manually editing `~/.kiro/settings/mcp.json`.

### Fixed

- **Session resolution failed when the MCP server was launched through a wrapper process (e.g. `npx`), which affected Kiro and could affect other launchers.**
- **Kiro sessions were misdetected as a generic MCP client, and Kiro's tool names weren't recognized** — both silently zeroed out file, edit, and shell metrics.
- **MCP clients that connect before the full tool set is registered now get notified once it is**, instead of seeing only a partial tool list for the rest of the session.

## 1.34.0 - 2026-09-03

### Added

- **Preflight now attributes telemetry to a repo's full git remote URL, not just the shorter `org/repo` form.** A new `repo_url` field ships alongside `project_id` on every NR event and metric, auto-inferred from `git remote get-url origin` and credential-stripped before being sent. It has its own opt-out (`repoUrlEnabled: false`, or `NEW_RELIC_AI_REPO_URL_ENABLED=false`), independent of `project_id`'s, and the `preflight install` setup wizard prompts for it explicitly.
- **Five recommended New Relic Scorecard rule definitions are now documented in `docs/SCORECARDS.md`**, covering AI-coding cost, anti-pattern rate, efficiency score, cost-per-file, and security alerts per team — usable against Preflight's existing custom events with no entity synthesis required.

### Fixed

- **`project_id` (and now `repo_url`) could silently resolve from the wrong repository when running under a git hook or CI subprocess.** Both are inferred via `git remote get-url origin`, but that read didn't clear `GIT_DIR`/`GIT_WORK_TREE` — environment variables git sets for hook subprocesses (including this repo's own pre-push hook) that redirect git commands to a different repository's `.git` directory.

## 1.33.2 - 2026-09-03

### Fixed

- **The MCP Registry publish step in the Release workflow was failing on every run.** `server.json`'s `description` field was 106 characters, exceeding the registry's 100-character limit; shortened it so releases reach `registry.modelcontextprotocol.io` again.

## 1.33.1 - 2026-09-03

### Added

- **Grok 4.6, Gemini 3.8 Flash, Claude Fable 5.1, and Claude Mythos 5.1 are now priced.**

### Fixed

- **Cached tokens on Bedrock's Claude 3.5 Haiku were being priced at $0.** That model's cache pricing was missing from the pricing table entirely; it now carries cache-write/cache-read rates consistent with every other Bedrock Claude entry.
- **Grok 4.5's cached-input rate and context window were stale.** Cached input now prices at $0.3 per million tokens (was $0.5) and the context window is now 500K (was overstated as 1M), matching xAI's own published pricing.
- **`ministral-3b-latest`, `ministral-8b-latest`, and `ministral-14b-latest` now resolve to real pricing instead of $0.** Mistral introduced "-latest" aliases for its Ministral 3 family; without them, sessions reporting those exact model strings had no matching entry.

## 1.33.0 - 2026-09-03

### Added

- **Preflight now recognizes the GitHub Copilot desktop app as its own platform.** Previously its sessions captured tool-call activity but no cost data and filed under the generic MCP fallback; Preflight now labels them correctly and reads token-exact cost from the app's own local usage database.

### Fixed

- **Claude Code sessions were sometimes mislabeled as a generic MCP client instead of Claude Code.** Platform detection checked environment variables Claude Code doesn't actually set, so affected sessions' cost and tool-call data filed under the wrong platform label instead of being correctly attributed.

## 1.32.1 - 2026-09-03

### Fixed

- **Tooltip value text is no longer unreadable black-on-dark on the Cost Per Outcome, Top Tools, and Cost by Tool charts.** These charts color each bar per-entry rather than on the `Bar` element itself, so Recharts fell back to a hardcoded black for the tooltip's value line while the label stayed themed — it now uses the same ink token as the rest of the tooltip.

## 1.32.0 - 2026-09-02

### Added

- **Preflight now supports correcting cost figures toward an organization's actual contracted rate.** Preflight previously computed every dollar figure from its own vendored public list-price table, with no way to reflect a negotiated discount or the data-residency inference premium — so for an org billed differently than list price, every cost figure was systematically off by a known amount. Two new config options close that gap: a flat discount multiplier, and a flag for the same 1.1× premium applied to data-residency workspaces.

## 1.31.0 - 2026-09-02

### Added

- **Turn and task boundaries are now anchored to Claude Code's own prompt-submit and stop signals, not just idle gaps.** Turn and task tracking previously inferred boundaries from a short gap in tool-call activity, which could merge two quick back-to-back turns or understate a turn's true duration by missing the time spent generating a final response. Preflight now uses Claude Code's `UserPromptSubmit` and `Stop` hooks as a precise, corroborating signal for both, falling back to the existing gap-based detection when a conversation ends without a `Stop` (e.g. a user interrupt).

## 1.30.0 - 2026-09-02

### Added

- **Preflight now understands when a resumed session's cost spike was expected.** Claude Code's `SessionStart` hook reports how long a session had been idle and its own estimate of what re-warming the prompt cache will cost when resuming a stale conversation. Preflight now surfaces that context alongside its cost forecast, so a resume-driven spike has an explanation attached instead of appearing as an unexplained cache-hit dip.

## 1.29.0 - 2026-09-02

### Added

- **Preflight now sees model switches as they happen, not just as a change in token-usage reports.** Claude Code's `PostModelSwitch` hook fires whenever the session's model changes — a deliberate `/model` switch, a persistent automatic fallback, or the model restored on resume. Preflight now records each of these as a discrete event, including how many were automatic, instead of only inferring a change happened from a different model string showing up in usage data.

## 1.28.0 - 2026-09-02

### Added

- **Instruction-file drift tracking now sees session-start loads, not just edits.** Claude Code's `InstructionsLoaded` hook fires the moment a CLAUDE.md or `.claude/rules/*.md` file enters context — including at session start, when no `Read` tool call happens at all. Preflight now uses that as the authoritative signal instead of relying solely on Edit/Write tool calls to infer when instructions changed.

## 1.27.0 - 2026-09-02

### Added

- **Tool-call records now capture which subagent, if any, made the call.** When Claude Code reports its native `agent_id`/`agent_type` hook fields, Preflight attributes the tool call to that subagent — laying groundwork for future per-subagent cost and workflow breakdowns.

## 1.26.1 - 2026-09-02

### Fixed

- **Tool-call latency no longer includes the time you spent approving a permission prompt.** Duration was measured as the wall-clock gap between when Preflight received a tool call and when it completed, which included any permission-prompt wait and PreToolUse hook overhead. Preflight now reads Claude Code's own reported tool-execution time when available, so latency percentiles and per-tool cost/latency breakdowns reflect actual tool speed.

## 1.26.0 - 2026-09-02

### Added

- **Preflight now publishes to the official MCP Registry** (registry.modelcontextprotocol.io) after each release, making it discoverable through the registry and the surfaces that federate from it.

## 1.25.0 - 2026-09-01

### Added

- **Preflight can now be installed directly as a Claude Code plugin** — `/plugin marketplace add newrelic-experimental/preflight` sets up hooks and the MCP server without a separate npm install or build step.

## 1.24.0 - 2026-09-01

### Added

- **A new `companionMode` setting prevents double-counting cost and token metrics when an org also enables Claude Code's built-in OTel export.** With it on, Preflight's own cost gauges are suppressed and cost-bearing events are tagged for reconciliation instead of dropped, so a blended "org AI spend" dashboard reflects the true total rather than counting each session twice.

## 1.23.0 - 2026-09-01

### Added

- **The inbound OTLP receiver now enriches protobuf-encoded payloads, not just JSON** — `application/x-protobuf` bodies (the default for most OTel SDKs, including Claude Code's own) are decoded, tagged with session/repo context, and re-encoded, matching what the JSON path already did. A payload using OTLP schema fields newer than the receiver's vendored descriptor loses those unrecognized fields on re-encode; a payload that fails to decode is forwarded unmodified rather than dropped.

## 1.22.0 - 2026-09-01

### Added

- **Tool-call telemetry now distinguishes user rejections, auto-mode policy denials, and mid-run interrupts from a generic timeout** — `error_type` gains `rejected`, `denied`, and `interrupted` values (previously all three exported as `timeout`), enabling acceptance-rate analysis for Edit/Write tools. Wires Claude Code's `PermissionRequest`/`PermissionDenied` hooks alongside the existing ones; after upgrading, `preflight doctor`'s hooks-wired check will report a failure until `preflight install` is re-run to register the two new hooks.

## 1.21.0 - 2026-09-01

### Added

- **Git activity — commits, pushes, force-pushes, and PR create/merge outcomes — is now exported to New Relic as `ai.git.*` metrics**, tagged with the same developer/team/project attribution as cost and efficiency metrics.

## 1.20.0 - 2026-09-01

### Added

- **Every NR event Preflight sends now carries an `event_version` field**, giving NRQL dashboards and alerts a stable way to detect and branch on schema changes going forward.

## 1.19.0 - 2026-08-31

### Fixed

- **Configs with New Relic credentials but no explicit `mode` now fail to start with a clear error instead of silently sending telemetry.** The config loader previously defaulted to `cloud` whenever a license key was present without an explicit `mode`, contradicting the project's local-first, offline-by-default default; it now requires an explicit `mode` in that case, and defaults to `local` when no credentials are configured. `preflight doctor` also reports the resolved telemetry mode and where it came from.

## 1.18.6 - 2026-09-01

### Fixed

- **Using the safe force-push variants `git push --force-with-lease` and `git push --force-if-includes` no longer triggers a critical destructive-command security alert.** The audit trail's pattern matched on the `--force` prefix alone, so these safe forms were flagged the same as a plain `--force`, contradicting documented behavior; the underlying `git push --force` and `git push -f` cases are still flagged.

## 1.18.5 - 2026-09-01

### Fixed

- **Copilot (and other hook-based platforms') sessions drained through `--local` now reach New Relic when cloud credentials are configured**, and are tagged with their real originating platform instead of always being recorded as Claude Code — previously `--local` unconditionally skipped cloud sending and every hook-sourced event lost its true platform and session attribution.

## 1.18.4 - 2026-08-31

### Added

- **The Compute Waste card now shows the most recent retry-thrashing alert live**, ahead of the next `/api/compute-waste` poll — matching the live treatment anti-pattern alerts already had.

### Fixed

- **Retry-thrashing compute waste is now attributed to the session that caused it.** The Compute Waste card's underlying `RetryDetector` drains every session's buffer in `--local` mode, so a large wasted-token number previously had no way to tell which session was responsible — two unrelated sessions retrying the same tool could also blend into one false alert. `/api/compute-waste` and `/api/retry-alerts` now include a per-session breakdown, and the Compute Waste card shows the top contributing session.
- **`RetryDetector`'s internal buffers are now bounded** for a long-running `--local` process — the alert list, per-session breakdown, and dedupe tracking all previously grew without limit.

## 1.18.3 - 2026-08-30

### Added

- **A `preflight server` subcommand runs Preflight in homelab mode** — a lightweight standalone server that accepts tool-call events forwarded from remote Preflight instances (bearer-token authenticated over `/ingest`) and accumulates them into standard session-store files on disk. Remote instances forward events via a new `homelabServerUrl`/`homelabToken` config pair (or `NEW_RELIC_AI_HOMELAB_URL`/`NEW_RELIC_AI_HOMELAB_TOKEN`), buffering in the background so a forwarding failure never blocks local observability. A Docker Compose setup and operator docs cover running the server continuously. Viewing the aggregated data through a shared dashboard is not yet implemented — see [homelab.md](../docs/homelab.md) for current scope.
- **`HomelabForwarder` validates its configured server URL before connecting** — it allows private LAN destinations (that's the whole point of homelab server mode), but refuses to connect to cloud metadata endpoints or a resolved address that turns out to be one, and only accepts `http:`/`https:`. A bad or malicious `homelabServerUrl` just disables forwarding with a logged warning instead of crashing MCP startup.

## 1.18.2 - 2026-08-28

### Added

- **A new "API Failures" dashboard panel and `nr_observe_get_api_failures` MCP tool report model-API failures observed via Claude Code's `StopFailure` hook** — turns that failed outright after Claude Code's own retries were exhausted, broken down by error type (rate limit, server error, authentication, context length exceeded) with throttle-rate alerts when a model repeatedly rate-limits in a short window. Token loss, recovery time, and retry-count fields remain unavailable, since the `StopFailure` hook does not carry that data.

## 1.18.1 - 2026-08-28

### Fixed

- **The session detail view's Model card now shows every model used during a session, not just the last one.** A session that switched models partway through (for example, via `/model`) previously showed only whichever model happened to be active when the view loaded.

## 1.18.0 - 2026-08-28

### Added

- **Sessions are now named from Claude Code's own per-session titles** — a human-given name or Claude's auto-generated title — instead of just the project directory, so sessions in the same repo no longer all show up under one identical, uninformative name. Falls back to the directory name when no title is available yet, and a name only ever gets replaced by an equally or more trustworthy one.
- **When content recording is enabled, each session's originating prompt is now available** as `session_intent` through the MCP tools, redacted the same way as all other captured content. Off by default, and never exposed on the local dashboard.

## 1.17.1 - 2026-08-28

### Changed

- **The bundled Copilot pricing gap-fill overlay is now a general-purpose pricing overlay** (`pricing-overlay/`, previously `copilot-pricing/`). Its previous entries (`grok-4.5`, `raptor-mini`, and other Copilot-visible models) are now part of the built-in pricing table directly, so the overlay itself sits unused until a future model needs a gap-fill — no change to the cost calculated for any model.
- Bumped several dependencies (testing, linting, and build tooling) to their latest compatible versions, plus two transitive `overrides` pins (`js-yaml`, `nanoid`). No user-visible behavior change.

## 1.17.0 - 2026-08-26

### Changed

- **Structural cleanup to CLI configuration and shared transport code.** Minor adjustments to the setup wizard's environment-selection flow and several install/deploy code paths.

## 1.16.4 - 2026-08-24

### Fixed

- **`nr_observe_get_retry_alerts` no longer flags genuinely distinct, successful calls to a third-party MCP tool (or any tool with no built-in input parser) as thrashing.** The similarity check previously Levenshtein-compared each call's full input hash directly; two unrelated hashes still share enough characters by chance to land above the detection threshold once a handful of calls accumulate. The hash is now compared by exact-match equality instead, which still catches genuine identical-input retries without the false-positive floor.

## 1.16.3 - 2026-08-21

### Added

- **A GitHub Copilot SDK usage-capture extension that was never installed at its documented path is now reported via the observability-health API** instead of failing silently to a log file no one normally checks. Mirrors the existing signal for the VS Code Copilot Chat integration's equivalent gap.

### Fixed

- **`nr_observe_get_git_efficiency`'s PR metrics no longer undercount pull requests created or edited through the GitHub MCP server's tools** (`create_pull_request`, `update_pull_request`) rather than the `gh` CLI. These tool calls were already captured by Preflight but were previously ignored by the PR metric entirely.
- **`nr_observe_get_retry_alerts` no longer flags genuinely distinct, successful tool calls as thrashing when they share the same working directory, transcript, and permission mode.** Session-constant metadata fields were previously compared for similarity alongside the actual command content, pulling unrelated calls into a false-positive band just above the detection threshold.

## 1.16.2 - 2026-08-20

### Fixed

- **A resumed session's tool-call and Bash-command counts no longer under-report after the MCP server process restarts mid-session.** These two counters previously stayed in-memory only and reset to zero on restart, same class of bug as the cost/token restart-recovery fixes in earlier releases.
- **An MCP process on native Windows can no longer resolve to a completely unrelated session from days or weeks earlier.** The session-id breadcrumb keyed on a shared parent process ID could be silently reused once the OS recycled that PID for an unrelated process; a breadcrumb older than the resolving process's own start time is now rejected instead of trusted.
- **Platform detection no longer misattributes a session to the wrong AI coding assistant when more than one is installed.** An explicit platform configuration (e.g. registering the MCP server for GitHub Copilot) is now always honored over an inherited ambient signal from an unrelated installed tool, regardless of adapter registration order.
- **Very long-lived or heavily-resumed sessions can no longer have older token-usage turns double-counted after certain project-rename recovery scenarios.** The in-memory dedup mechanism that guards against redelivered lines was previously shared globally across every active session; it's now scoped per session so one session's activity can no longer evict another's dedup history.

## 1.16.1 - 2026-08-20

### Fixed

- **"Spend Today" no longer inflates to wildly untrustworthy totals for a resumed multi-day session.** A session's cost is now summed from its actual per-day spend instead of pro-rating its full lifetime cost by a tool-call timeline — which previously attributed a resumed session's entire multi-week cumulative cost to a single day whenever it had no timeline to pro-rate against.
- **Token and cost totals are no longer double-counted for a session that continues after its underlying project folder is renamed or moved.** The transcript watchers now read only the newest copy of a session's transcript when more than one exists on disk, instead of applying one copy's read position to the other's unrelated content.

## 1.16.0 - 2026-08-12

### Added

- **The GitHub Copilot adapter now captures tool calls via VS Code's native agent hooks (Preview)** instead of self-reported data, giving full session and tool-call visibility for Copilot Chat users, matching the other full-hooks platforms.
- **Copilot sessions can now report token-exact cost** by reading VS Code's Copilot Chat debug log instead of estimating cost from content size. This requires enabling VS Code's `github.copilot.chat.agentDebugLog.fileLogging.enabled` setting and reloading the window — see the Copilot section of `docs/ADAPTERS.md` for setup steps. Without it, cost falls back to estimation as before.
- **New platform: GitHub Copilot CLI/SDK (`copilot-sdk`)**, distinct from the VS Code Copilot Chat adapter above — full-hooks tool-call capture via the same hook envelope, plus optional token-exact cost through a small bundled Copilot SDK extension that subscribes to the runtime's `assistant.usage` event. See the "GitHub Copilot SDK" section of `docs/ADAPTERS.md` for setup.
- **Bundled pricing overlay for Copilot-visible models missing from the vendored pricing table** (e.g. `grok-4.5`, `raptor-mini`, several `kimi`/`mai-code` variants), which previously resolved to `$0` cost. Applied automatically at startup unless a custom pricing file is configured — see `copilot-pricing/README.md` for the gap-fill contract and known limitations.

## 1.15.6 - 2026-08-18

### Fixed

- **`nr_observe_get_context_composition` no longer reports dominance percentages in the millions of percent with `fillPercent` near zero.** Under prompt caching, the turn's total context size was computed from the uncached input delta alone instead of including cache-read and cache-creation tokens, producing a denominator many orders of magnitude too small. The tool also now resolves the model's real context window instead of staying hard-coded at a 200k default.
- **`nr_observe_get_retry_alerts` no longer flags ordinary, non-repeated tool calls as thrashing for tools without dedicated metadata extraction** (e.g. the native Windows PowerShell tool). Every call to such a tool previously serialized identically for similarity comparison regardless of how different the underlying input actually was. The dedupe key and wasted-token estimate were also corrected so the same offending calls aren't re-counted repeatedly and only genuinely redundant repeats are charged as waste.

## 1.15.5 - 2026-08-17

### Fixed

- **A resumed session's file/line/test/build/agent-spawn counts, quality-proxy signal counts, and efficiency-score average no longer reset to zero when the MCP server process restarts mid-session** — closing and reopening a terminal, a laptop sleep/wake, `claude --resume`, or a crash all restart the process. These are the same restart-recovery gap fixed for cost/token totals and per-model/per-workflow-run breakdowns in 1.15.4, now closed for the remaining stateful trackers found in that same audit.
- **Session-budget threshold alerts (50%/80%/100%) no longer re-fire after a process restart.** Once the fix above correctly restores a session's pre-restart spend immediately on restart, the budget tracker now also recognizes any threshold that total already implies as already-fired, instead of alerting again for spend that isn't new.

## 1.15.4 - 2026-08-14

### Fixed

- **Local session cost and token totals no longer reset to zero when the MCP server process restarts mid-session** — closing and reopening a terminal, a laptop sleep/wake, `claude --resume`, or a crash all restart the process. Previously only activity observed since the most recent restart was ever counted; a long or repeatedly-interrupted session could silently lose most of its real cost and token totals, well beyond anything explained by subagent-tracking gaps.
- **A resumed session's per-model and per-workflow-run cost breakdowns no longer lag behind its now-correct overall total** — both are restored from the same pre-restart checkpoint as the fix above, so the Model Performance panel and per-workflow-run spend stay consistent with the session total instead of only reflecting post-restart activity.
- **A session's restored cost/token total can no longer be attributed to the wrong session.** The restart-recovery fix above only re-attaches a session's own prior totals once its identity is confirmed — previously, an unconfirmed, ambiguous session-id guess could import a different session's cost/token total before that guess was verified.

## 1.15.3 - 2026-08-14

### Added

- **New models added to the pricing tables** following a full audit of all 6 supported vendors: Anthropic's `claude-opus-5` and `claude-mythos-5`; OpenAI's GPT-5.6 family (`gpt-5.6-sol`, `gpt-5.6-terra`, `gpt-5.6-luna`); Google's `gemini-3.6-flash`, `gemini-3.7-flash`, and `gemini-3.5-flash-lite`; Mistral's Ministral 3 family; and several previously-unmapped Cohere and AWS Bedrock model IDs.

### Fixed

- **Corrected several pricing and context-window inaccuracies** found during that same audit (Anthropic, Google, OpenAI, Mistral, Cohere, and AWS Bedrock):
  - A bare `gpt-5` request was silently billed at `gpt-5.5` rates — several times higher than GPT-5's real rate — due to an incorrect alias. `gpt-5` now bills at its own correct, lower rate.
  - `claude-opus-4-6` and several Gemini and Mistral models reported a smaller context window than they actually support, which understated the context-fill percentage shown for sessions using those models.
  - AWS Bedrock's Meta Llama 3 models (both sizes) and the legacy Claude 3.5 Sonnet cache rate were corrected to match Amazon's current published pricing.
  - A `gemini-3.1-flash-lite` shorthand pointed at a preview model ID that Google has since shut down; it now resolves to the current, live model.

### Changed

- Bumped several development dependencies (testing, linting, and build tooling) to their latest compatible versions. No user-visible behavior change.

### Security

- Resolved 2 high-severity `npm audit` findings (`brace-expansion`, `js-yaml`) by updating to their patched versions.

## 1.15.2 - 2026-08-13

### Added

- **`preflight doctor` now includes three additional checks**: whether the running Node.js version meets the minimum supported version, whether a newer version of Preflight is available on npm, and whether the Node.js binary colocated with the installed Claude Code hook matches the Node currently running `doctor` (catches an nvm default that changed after install).
- **`preflight local` now also lists live `--stdio` MCP processes** (one per Claude Code window), not just `--local` dashboard processes, and `--clean` auto-flags `--stdio` processes whose recorded binary no longer exists on disk for cleanup.

## 1.15.1 - 2026-08-13

### Fixed

- **The Sessions page now shows the LIVE badge and a placeholder row for sessions running in a different Claude Code window**, not just the window the dashboard happens to be attached to — previously such sessions were invisible entirely. (Full activity detail for a cross-process session — call counts, timeline — is not yet available; only its live status and identity are.)
- **The Sessions page's Today/7-days/30-days tabs no longer hide sessions that never spawned a subagent** — most sessions — regardless of how recently they actually happened. Only "All" reliably showed every session before this fix.
- **The session-backfill script (`scripts/backfill-sessions.ts`) now writes every `FullSessionSummary` field**, so sessions it reconstructs from historical New Relic telemetry no longer permanently report zero/null for model breakdown, cache-token, and quality-proxy data that later dashboard views expect.

### Changed

- **A dashboard-only dead code path (`fetchLatency`) was removed** — no user-visible change; latency data continues to be served via the Today dashboard's aggregate endpoint.
- **Region host configuration (events-ingest host, NerdGraph URL, license-key auto-detect, deploy CLI flags) is now consolidated into one internal registry**, instead of being hand-maintained separately in four places — no change in behavior, this only reduces the risk of the four copies drifting out of sync when a region is added or changed in the future.

## 1.15.0 - 2026-08-12

### Added

- **The Today dashboard now shows a "Cost by Tool" panel** breaking down spend by tool type (Read, Edit, Bash, Agent, etc.), with call counts, so you can see which tools are driving cost without leaving the Today view.
- **The cost forecast card now shows end-of-session and end-of-week cost estimates** alongside the existing end-of-day forecast, giving a longer-range view of where spend is headed.

## 1.14.41 - 2026-08-11

### Fixed

- **The "Activity Today" heatmap now uses the viewing browser's timezone instead of the dashboard server's**, so its day boundary agrees with the rest of the page even when the server and browser run in different timezones (a cloud-hosted or containerized dashboard, or a dev box viewed from a different region). Applies to both the "today" and "history" views of the heatmap.

## 1.14.40 - 2026-08-11

### Fixed

- **The Audit page's classification column no longer shows a raw, unlabeled "other" for every routine tool call** — the common, non-flagged case now shows a proper label like every other row.
- **The Audit page now auto-refreshes and offers a retry action on load failure**, matching the other pages in this dashboard.
- **The Audit page's session ID is now a link to that session's detail view**, instead of inert text.
- **Two distinct audit entries that happen to share the same timestamp, tool, and target no longer risk colliding on the same React key** (e.g. two parallel calls landing in the same millisecond) — each entry now carries a stable, unique identifier.
- **The Audit page's target column no longer silently clips long values** — long targets now wrap and expose the full value on hover.
- **The "Anti-Pattern Frequency" chart on the History page no longer drops weeks with zero anti-patterns**, keeping its weekly axis aligned with the sibling "Daily Spend" and "Weekly Efficiency" charts — and a history with no anti-patterns at all still shows the "No anti-patterns detected" message instead of an all-zero chart.
- **The "Model Performance" panel's $/1M-token figure is no longer inflated by sessions with a real cost but no recorded token counts.**
- **The "Model Performance" panel's "elevated error rates" warning now accounts for how many of a model's sessions were actually measured**, instead of flagging any model with at least one low-success session regardless of sample size.
- **The "Collaboration Profile" panel's "Correction rate" comparison no longer shows backwards color-coding** — a developer who corrects less than their team now correctly renders as better, not worse, and the dimension is now labeled to match its actual direction.
- **The "Personal Coach" panel no longer applies full-strength regression/highlight language to a week that's barely started**, avoiding confident-sounding conclusions drawn from too small a sample.
- **The Today dashboard's "Forecast · End of Day" card's parent/subagent spend breakdown now always sums to the total spend shown above it**, including when the aggregate endpoint briefly reports a legitimate zero while other sources already know about real spend today.
- **The Cache Health panel's week-over-week trend is now computed against the same today-scoped rate as the headline number it's shown beside**, instead of a separate process's lifetime cache rate.
- **The Today dashboard's spend figures now also refresh from the `/api/cost` endpoint**, closing a gap where they could otherwise go stale across a day boundary.

## 1.14.39 - 2026-08-10

### Fixed

- **Anti-pattern data now keeps its file/command target and real occurrence count all the way to disk.** Persisted anti-patterns no longer collapse into an opaque type/count pair — the Today dashboard's persisted-session banner and the Sessions detail page's anti-pattern pills now show the actual file or command involved instead of "unknown," and a real magnitude (iterations, repeated reads, etc.) instead of a count of unrelated distinct entries. Loading an older session file still works and now expands its count faithfully into the same shape.
- **The Today dashboard's "tokens wasted" annotation on a thrashing alert no longer silently fails to render.** It compared a file path against a tool name from two unrelated detectors, so it could essentially never match; the broken lookup is now removed.
- **A nonzero "flags" count on the Today dashboard always shows something explaining it.** Previously the flag count could show a warning with no detail underneath if none of the three data sources backing the banner had loaded yet; a generic fallback message now always appears in that case.
- **A dead "subagent watcher disabled (lock conflict)" banner on the Today dashboard has been removed** — neither of its two backing signals could ever report true, so it could never actually render.
- **The Today dashboard's two "subagent watcher disabled" banners no longer contradict the subagent spend KPI shown right above them.** Both now gate on the same combined turn count the KPI uses, instead of a live-only counter that always stayed at zero.
- **The Sessions detail page's anti-pattern pills no longer show a raw, unlabeled type for over-delegation.**
- **The Sessions detail page's "Session Quality" and "Tool Selection" cards now render consistently for every session**, including completed sessions and sessions live in a different process — both previously had gaps left by an earlier partial fix.
- **The Sessions detail page's Context tab now goes through the same typed request path as the rest of the app**, so a backend error shows a real error/retry state instead of silently looking identical to "no data yet."
- **Switching sessions on the Sessions detail page no longer leaves the Tools panel stuck on a disabled tab.** The panel now resets to the default view when the selected session changes.
- **The Sessions page's KPI strip now discloses when it's describing sessions outside the currently visible list**, and the disclosed count now matches what's actually shown rather than a fixed page size.
- **A live session tracked by a different process on the Sessions detail page now scores tool selection using correctly time-ordered records.**

## 1.14.38 - 2026-08-10

### Fixed

- **The Sessions page now recovers gracefully from a bad session link.** An invalid or stale deep-linked session now shows a real error state with a "clear selection" action, instead of leaving the detail pane permanently blank.
- **A session that has already ended no longer keeps showing a "live" badge.** The live-session check is now the single source of truth for which session is live, so an ended session's badge disappears instead of lingering indefinitely.
- **Initial session selection on the Sessions page no longer races ahead of the live-session check.** The page waits for the live-session check to settle before falling back to the most recent session, so a live session is never clobbered by a premature default selection.
- **Several places that quietly capped or truncated what they showed now disclose that cap where it matters.** The Sessions page's recent-sessions notice, the History page's daily-spend sampling, model-performance and top-tools panel titles, the instruction-file-impact sample size, the collaboration-profile team size, and the Audit page's export button all now say when they're showing a partial view instead of implying completeness. The daily-spend truncation notice itself is now more precise — it only appears when the underlying sample was actually capped, not whenever an account simply doesn't have 30 days of history yet.
- **A shared KPI display component no longer renders an unknown value as a confident animated zero.** Metrics that are genuinely unavailable now fall through to their placeholder text instead of animating toward "0", and the Git Efficiency page's "behind main" KPI now shows a neutral color for an unknown value instead of a reassuring green.
- **The Git Efficiency page's worktree best-practice check no longer conflates "not enough data" with "fully evaluated, not applicable."** These are now tracked as distinct outcomes, and both are excluded from the best-practices pass ratio the same way.
- **Workflow-run duration is no longer reported as zero when it's actually unknown.** A run that's still in progress (or was killed before finishing) now reports its duration as unknown rather than a confirmed instant zero, so it no longer skews duration averages downward.

## 1.14.37 - 2026-08-09

### Fixed

- **The Git Efficiency page's force-push risk assessment no longer contradicts itself.** A dangerous bare `--force` push and safe `--force-with-lease` pushes now rank consistently across the Best Practices and Suggestions panels, and a bare push to the shared default branch is now flagged as more severe than one to a personal feature branch.
- **The "commits today" and "behind main" KPIs are more accurate on long-running, non-`--local` processes.** Commit deduplication after a process restart no longer relies on a hash match that could never succeed; branch-divergence now refreshes periodically instead of staying frozen at process startup.
- **PR-tracking KPIs no longer silently drop data.** A `git push` chained with `&&`/`;`/`|` before a `gh pr create` command is now recognized, "Time to PR" now reflects the most recent PR rather than only the first one of the session, and the worktree-usage indicators only count real `add`/`remove` activity, not read-only inspection like `git worktree list`.
- **The Best Practices and Suggestions panels no longer duplicate the same finding with disagreeing detail, and both now sort by severity** so a critical item never renders below a lower-severity one.
- **Conflict-resolution counts now correspond to real conflicts.** Accept-ours/accept-theirs/cherry-pick counts are attributed per pending conflict instead of per matching command, concurrent pending conflicts are tracked independently instead of overwriting each other, and a pull that conflicts directly is now counted as a stale-branch pull.

## 1.14.36 - 2026-08-09

### Fixed

- **The Today and History dashboards now handle local-day boundaries consistently.** Day-window math across the concurrency, activity-heatmap, and cost/tool-call/anti-pattern-flag routes now uses local (not UTC) midnight everywhere, is DST-safe, and is anchored the same way as the sibling charts it's meant to agree with — previously a developer's evening session could land on the wrong calendar day, and a "last N days" window could quietly disagree with an adjacent chart labeled the same way.
- **A session that spans local midnight now contributes its correct proportional share to today's tool-call count, flag count, and hourly spend**, instead of either being skipped entirely or counted at its full lifetime total.
- **Several timeline/history arrays (session activity, audit log, git commit/conflict history) are now sorted by timestamp before being sliced or windowed**, fixing cases where an out-of-order array could show a negative duration or silently drop the true most-recent entries.
- **Session-, repo-, and process-scoped data is now attributed to the right owner** — a live in-progress session's real model is no longer bucketed as "unknown," a different repo's git activity earlier in the day no longer counts against the currently active repo, and per-session decision-tree/turn-cost data no longer blends across concurrently-live sessions.
- **`GET /api/audit` and the underlying audit-log reader now cap how much history is read from disk per request**, bounding both the response size and the amount of work a single request can trigger.

## 1.14.35 - 2026-08-06

### Added

- **Compute waste is now a unified metric** — `AntiPatternDetector` annotates every detected anti-pattern (thrashing, re-reading, stuck loops, blind editing, over-delegation) with an estimated `tokensWasted`, combined with `RetryDetector`'s existing waste tracking into one total. Surfaced via a new "Compute Waste" panel in the Today dashboard view (headline token count, status pill, per-source breakdown, top offender, and a recommendation), a new `GET /api/compute-waste` dashboard route, and a new `nr_observe_get_compute_waste` MCP tool.

## 1.14.34 - 2026-08-06

### Added

- **History dashboard now shows a Collaboration Profile panel and an Instruction File Impact panel** — a developer-collaboration-style classification (specificity, autonomy, correction rate, task complexity vs. team baseline) and a before/after comparison for the most recent instruction-file change (CLAUDE.md, or your platform's equivalent), both previously available only through MCP tools.

## 1.14.33 - 2026-08-05

### Added

- **`nr_observe_health` now reports whether telemetry event sends are succeeding** — new `event_send_status` (`ok`/`failing`) and `consecutive_event_send_failures` fields surface consecutive failures sending events to New Relic (for example, from a misconfigured or cross-account license key), which previously had no visible signal — metrics could keep flowing successfully over a different transport while events silently failed. Both fields are omitted when event-send health tracking isn't wired up for the current server mode.
- **The MCP server now checks the running Node.js version at startup** and exits with a clear diagnostic instead of failing deep in the stack when a too-old Node binary is resolved — most commonly seen when an MCP client resolves a stale `nvm` default.

### Fixed

- **`BudgetTracker`'s daily and weekly period keys now use UTC consistently** — both previously read local-time date components before computing their period identifier, so in UTC+ timezones a budget threshold could re-arm a full day (or, for the weekly key, a full ISO week) early.

### Changed

- **README now explains what happens after enabling cloud mode** — cloud mode ships telemetry immediately, but no dashboard exists until `deploy-dashboards` is run separately with a different credential (a user API key, not the license key). The README now calls this out explicitly and shows how to query the raw data via NRQL in the meantime.

## 1.14.32 - 2026-08-05

### Added

- **`preflight install` now accepts `--mode <cloud|local|both>`** — sets the telemetry mode non-interactively, matching what the interactive setup wizard already offers. Defaults to `local` for fresh installs; an install that already has a saved mode is never overwritten by omitting the flag.

### Fixed

- **`preflight install --mode`'s "default: local" help text is now accurate** — omitting `--mode` previously left the mode unresolved until the server's own fallback resolved it to `cloud`. Installs without a saved mode now get `local` written explicitly.

## 1.14.31 - 2026-08-05

### Added

- **The History dashboard now surfaces personalized optimization recommendations** — a new panel synthesizes cost, prompt-engineering, and model-selection signals into a prioritized list, with high-priority items expanded and the rest shown as a compact list.

## 1.14.30 - 2026-08-04

### Added

- **The History dashboard's Personal Coach panel now shows the numbers behind its recommendations** — a compact table of this week's efficiency, cost per session, anti-pattern rate, and session count sits above the existing highlights and top recommendation, each metric paired with a delta badge against your rolling baseline.

## 1.14.29 - 2026-08-04

### Added

- **The context bar and session detail drawer now show what's driving context usage** — expanding a session's context bar (Sessions page) or opening the "session detail" drawer (Today's live pane) surfaces the dominant content category for the current turn and the files being re-read most often, alongside the existing token breakdown.

## 1.14.28 - 2026-08-04

### Fixed

- **Model pricing lookups now strip trailing bracketed context/variant tags** (e.g. `claude-sonnet-5[1m]`) before resolving against the pricing table, so tagged model ids no longer fall through to zero-cost defaults.

### Added

- **Transport region resolution now recognizes the Japan (`jp`) data center** — license keys and collector hosts for New Relic's Japan region resolve to the correct events/metric/log ingest hostnames. The setup wizard, license/API-key validator, and `deploy-dashboards`/`deploy-alerts` CLI commands recognize the region too: a `jp`-prefixed license key is auto-detected during setup, and `--jp` targets NR's Japan NerdGraph endpoint (`https://api.jp.newrelic.com/graphql`) for dashboard/alert deployment.

## 1.14.27 - 2026-08-04

### Added

- **The Today dashboard's live session pane now shows a context-window fill timeline** — the "session detail" drawer gains a stacked-area chart of context fill per turn, so you can see how the context window filled up over the course of a session, not just its current snapshot. On the full Sessions page, the same chart still expands inline from the context bar's own chevron, unchanged.

## 1.14.26 - 2026-08-03

### Added

- **The Today dashboard's live session pane now shows decision-tree and per-turn cost detail** — a "session detail" link opens a drawer with the current session's longest failure streak, success rate, and recovery reasoning, alongside a full breakdown of recent turns by cost, tokens, and model.

## 1.14.25 - 2026-08-02

### Added

- **The History dashboard now shows how your last instruction file change affected your sessions** — a new "Instruction Drift" panel compares session outcomes before and after your most recent edit to CLAUDE.md (or the active platform's equivalent, e.g. Cursor's `.cursorrules`), showing an improved/degraded/neutral verdict alongside the success-rate, token-usage, and thrashing deltas behind it.

## 1.14.24 - 2026-08-02

### Added

- **The Today dashboard's thrashing anti-pattern banner now shows an estimated wasted-token count when one is available** — when the retry detector has flagged the same repeated tool call behind the banner's alert, the banner appends a rough token-waste estimate next to the existing pattern type and file/command target, rather than requiring a separate lookup.

## 1.14.23 - 2026-08-02

### Added

- **Each panel on the Today dashboard now has an info icon next to its header explaining what it measures** — hover or keyboard-focus the icon for a short explanation of what's shown and how it's computed (covers Quality, Tool Selection, Latency, Model Usage, Cache Health, Session Live Tail, Recent Alerts, Activity Today, and the End-of-Day forecast). The tooltip always renders in full, even next to a panel with its own scrollable area.

## 1.14.22 - 2026-08-01

### Fixed

- **A `--stdio` MCP process that briefly adopted a stale, cwd-fallback-resolved session identity before self-correcting (see 1.14.21) could still leave lasting damage from that brief window** — if the periodic 30-second checkpoint fired before the real PPID-derived identity was confirmed, it wrote a real, non-synthetic, zero-activity session file to disk under the stale identity, orphaning it; separately, any cost/token data backfilled from an unrelated old session under that stale identity rode along uncorrected into the real session's own totals once corrected, since the correction only relabeled the tracker in place. Checkpointing is now suppressed for as long as a session's identity is unconfirmed (capped at two minutes so a session that never gets a PPID breadcrumb doesn't lose checkpointing indefinitely), and a real correction now resets the affected cost/token trackers before continuing so nothing from the wrong identity carries forward.

## 1.14.21 - 2026-08-01

### Fixed

- **A `--stdio` MCP process could permanently adopt the wrong session identity when startup resolution fell back to the cwd-keyed breadcrumb before the precise PPID-keyed one was available** — the cwd breadcrumb is shared by every session that has ever run in that directory, so a stale value left over from an unrelated prior session could win the race and be adopted for the life of the process, with no way to self-correct once the real PPID breadcrumb appeared moments later. Every metric, checkpoint, and tool call for that session would then be misattributed to the wrong session ID. The MCP now watches for a PPID-breadcrumb resolution in the background whenever it had to fall back to the cwd breadcrumb, and re-adopts the correct session identity the moment one appears, preserving all metrics already recorded under the earlier one.

## 1.14.20 - 2026-08-01

### Fixed

- **`ParentTranscriptWatcher` (added in 1.14.19) attributed every parent-session token event to "today," regardless of the turn's real timestamp** — the day-bucketed cost total is keyed by arrival time unless an explicit timestamp is passed in, and the parent-token wiring never passed one (unlike the sibling subagent-token path, which already did). This was latent and harmless while nothing replayed history, but became a real bug the moment the watcher started backfilling up to 24h of transcript history in `--local` mode: every replayed historical turn got counted as today's spend, inflating and destabilizing the "Spend Today" figure while the backlog was being processed. Parent token events are now stamped with their actual transcript timestamp before being recorded, so historical turns land in their real day's bucket instead of today's.

## 1.14.19 - 2026-08-01

### Fixed

- **Parent-session cost tracking only ever captured the single most recent assistant turn each time a tool-call hook fired, silently dropping every other turn that happened in between** — since a turn with no tool call never triggers a hook at all, any conversational reply sandwiched between tool calls (or a stretch of replies at the end of a session) was permanently lost from cost tracking, undercounting real spend by roughly half in a mostly-conversational session. Token capture is now handled by a `ParentTranscriptWatcher` that tails each session's own transcript independently of tool-call timing, via the same durable byte-cursor approach already used for subagent cost tracking, so every real turn is captured regardless of whether it called a tool.

## 1.14.18 - 2026-08-01

### Fixed

- **The `--stdio` MCP's synchronous session-ID resolution at startup only tried the job-dir and PPID-keyed breadcrumb, skipping the cwd-keyed breadcrumb that the async resolver already falls back to** — on setups where the PPID breadcrumb never matches (e.g. native Windows, where the hook collector's PPID is a transient shell process rather than the real parent), this meant every session started in the provisional window and paid an avoidable delay before cloud ingest wired up. Synchronous resolution now tries the cwd breadcrumb too, matching the async resolver's fallback order. Also added a one-time warning log when a tool record arrives while cloud mode is configured but ingest hasn't initialized yet, so a stuck provisional window is now visible in the logs instead of silently dropping events.

## 1.14.17 - 2026-07-31

### Fixed

- **The Today dashboard's Quality panel only reflected diff-apply/test-pass/backtrack/self-correction signals from whichever process happened to be serving the dashboard, and only when that process had recorded zero signals of its own** — as soon as this process recorded even one signal, every other today session's activity was ignored outright. It's now computed from every today session's activity, the same way the other cross-process Today dashboard fixes already are. A persisted session's own detail view was also simplified to read its quality signals directly instead of re-deriving them from its recorded timeline.

## 1.14.16 - 2026-07-31

### Fixed

- **The Today dashboard's Model Usage panel only reflected model/token/cost activity from whichever process happened to be serving the dashboard** — its per-model request counts and cost-per-token figures came from that one process's own in-memory tracker, silently excluding activity from every other concurrently running session and resetting whenever that process restarted. It's now computed from every today session's activity, the same way the other cross-process Today dashboard fixes already are.

## 1.14.15 - 2026-07-31

### Fixed

- **The Today dashboard's "Forecast · End of Day" card only projected spend from whichever process happened to be serving the dashboard** — its burn-rate calculation came from that one process's own in-memory cost tracker, which is empty on a dashboard-only process with no coding activity of its own, so the forecast silently failed to account for spend happening in other concurrently running sessions. It's now computed from every today session's activity, the same way the other cross-process Today dashboard fixes already are.

## 1.14.14 - 2026-07-31

### Fixed

- **The Today dashboard's Tool Selection panel only reflected tool calls handled by whichever process happened to be serving the dashboard** — its score and redundant-read/repeated-failure/unused-output counts came from that one process's own in-memory buffer, silently excluding activity from every other concurrently running session and resetting whenever that process restarted. It's now computed from every today session's activity, the same way the other cross-process Today dashboard fixes already are.

## 1.14.13 - 2026-07-30

### Fixed

- **The Today dashboard's Cache Health panel only reflected token usage seen by whichever process happened to be serving the dashboard** — its hit-rate percentage and dollar savings came from that one process's own in-memory tracker, silently excluding cache activity from every other concurrently running session. It's now computed from every today session's token usage, the same way the other cross-process Today dashboard fixes already are.

## 1.14.12 - 2026-07-31

### Fixed

- **The Today dashboard's Latency panel only reflected tool calls handled by whichever process happened to be serving the dashboard** — its p50/p95/p99 figures came from that one process's own in-memory tracker, silently excluding latency data from every other concurrently running session. It's now computed from every today session's activity, the same way the other cross-process Today dashboard fixes already are.

## 1.14.11 - 2026-07-30

### Fixed

- **The context-window bar could go blank for a session that was live only in a different process than the one serving the dashboard** — it read only that one process's own in-memory tracker, so any session running elsewhere had no context-window data to show even while active. It now recomputes the same metrics on demand from that session's pending activity, the same way the other cross-process Today dashboard fixes already do.

## 1.14.10 - 2026-07-30

### Fixed

- **The live-sessions list and the "current concurrency" count only saw sessions that the dashboard-serving process itself had handled** — with multiple Claude Code sessions running against different concurrent processes, a session live in another process never appeared in the Today selector or counted toward current concurrency, even though its activity was visible on disk. Both now also check every process's pending activity buffer, so a session shows up as live regardless of which process is serving the dashboard.

## 1.14.9 - 2026-07-30

### Fixed

- **The Today dashboard's efficiency KPI only reflected whichever process happened to be serving the dashboard** — with multiple Claude Code sessions running concurrently, only one process's own in-memory efficiency tracker ever backed the "efficiency" figure, silently excluding coding productivity data from every other session. It's now aggregated across today's sessions, the same way the other Today KPIs (activity, concurrency, spend) already were.
- **The anti-pattern detail banner could show a blank pattern name and file even when the flags count above it was non-zero** — the banner only checked the dashboard-serving process's own live anti-pattern detections, so when a pattern was detected in a different session that persisted its own state to disk, the banner had no way to retrieve it and remained blank. It now falls back to already-persisted anti-pattern data from each session, the same way the efficiency KPI now does.

## 1.14.8 - 2026-07-30

### Fixed

- **The Today dashboard's activity heatmap and concurrency chart could show a gap for a session that started before local midnight and was still running** — both read only sessions whose _start_ date matched today's, so a session crossing midnight was invisible to them even though its today-portion should have counted (the "spend today" figure already handled this case correctly via a separate helper). Both now include cross-midnight sessions, counting only their activity that actually falls within today.

## 1.14.7 - 2026-07-30

### Fixed

- **A `--local` dashboard process running alongside active `--stdio` sessions could silently steal a portion of a session's tool-call and token events.** Both processes poll for new events on the same per-session buffer file; `--local`'s cross-session drain had no way to tell that a `--stdio` process already owned and was draining that exact file itself. Whichever side won a given poll cycle kept the events, and the other side saw nothing, with no error on either side — silently undercounting that session's own stats and cost tracking, and, for a session configured for cloud telemetry, dropping those events from New Relic entirely. `--local` now skips any per-session buffer that has a live `--stdio` owner.
- **Opting a `--local` process into its own subagent watcher (`NR_AI_WATCHER_MODE=local`) while a `--stdio` sibling was also running caused both processes to redundantly tail the same subagent transcripts and race over the same cursor files.** The unfiltered watcher now skips any session that already has a live `--stdio` owner, the same way the buffer-drain fix above does.

## 1.14.6 - 2026-07-30

### Fixed

- **Subagent spend on the Today dashboard only reflected whichever session happened to be serving the dashboard** — with multiple Claude Code sessions running concurrently (a common pattern with subagents and workflows), only one process's own in-memory tracker ever backed the "subagent spend" figure, silently excluding subagent activity from every other session. It's now aggregated from each session's persisted totals, the same way overall spend already was.
- **The "subagent cost tracking is disabled" banner named the wrong cause for background dashboard processes** — a dashboard running in standalone/background mode doesn't run its own subagent watcher by default (by design), which the banner incorrectly attributed to the `NR_AI_ENABLE_SUBAGENT_WATCHER` environment variable even when that variable was never set. The banner now distinguishes the two cases and gives accurate guidance for each.
- **Closed a related double-counting risk**: opting a background dashboard process into its own subagent tracking (`NR_AI_WATCHER_MODE=local`) could have caused subagent spend it discovered to be counted twice — once via the originating session's own persisted total, and again via the background process's own unscoped watcher. That process's own live total is no longer added on top of already-persisted sessions' totals.

## 1.14.5 - 2026-07-29

### Security

- Outbound HTTP requests to the configured New Relic ingest endpoint are now validated against the same SSRF guard used for OTLP endpoints, rejecting cloud-metadata and private/loopback hosts before sending.
- OTLP endpoint validation now rejects cloud-metadata hosts under any scheme, and rejects plaintext `http://` to private-network hosts (previously only logged a warning) — use `https://` for a non-loopback collector.

### Changed

- Unified the `highSecurity` → `recordContent` gate behind a single helper function; no behavior change.
- Updated `BatchLogRecordProcessor` construction for the current OpenTelemetry Logs SDK API, and bumped the OpenTelemetry logs/exporter family (`sdk-logs`, `exporter-logs-otlp-http`, `exporter-metrics-otlp-http`, `exporter-trace-otlp-http`) from 0.219.0 to 0.221.0 to match.

## 1.14.4 - 2026-07-29

### Security

- Updated `js-yaml`, `body-parser`, `fast-uri`, and `@hono/node-server` to their patched versions, closing the remaining `npm audit` findings across the dependency tree.

### Changed

- Updated `@modelcontextprotocol/sdk`, OpenTelemetry's `resources`, `sdk-metrics`, and `sdk-trace-node` packages, `jsdom`, `@testing-library/jest-dom`, and the build/lint/test toolchain to their latest compatible versions. No user-visible behavior change.

## 1.14.3 - 2026-07-24

### Fixed

- **Subagent and transcript cursor files were never garbage-collected** — `.subagent-pos-<sessionId>-<agentId>` (written once per spawned subagent, including workflow-spawned agents) and `.transcript-pos-<sessionId>` files in the storage root accumulated indefinitely; heavy subagent or workflow usage could leave thousands of small files behind with no cleanup path. The periodic maintenance sweep now removes a subagent cursor once its parent session is no longer active and the cursor is older than the watcher's cold-scan window, and removes a transcript cursor once its session is no longer active and no companion buffer file remains for it.

## 1.14.2 - 2026-07-24

### Fixed

- **Generic-MCP self-report tools were never reachable** — `nr_observe_report_tool_call`, `nr_observe_report_session_start`, and `nr_observe_report_session_end` were fully implemented on `GenericMcpAdapter` but never registered on the running MCP server, so any client following the generic-MCP setup instructions in `docs/ADAPTERS.md` found no such tools on `tools/list`. They're now registered whenever the server starts in `--stdio` mode, with `nr_observe_report_tool_call` feeding into the same `SessionTracker`/ingest pipeline hook-driven platforms use.

## 1.14.1 - 2026-07-24

### Fixed

- **Native Windows session resolution** — the `--stdio` MCP server now resolves its Claude Code `session_id` on native Windows, where Claude Code interposes Git Bash between itself and the hook collector but launches the MCP server directly. The hook collector writes an additional breadcrumb keyed by the project's working directory (alongside the existing PID-keyed breadcrumb); the MCP server falls back to it, on any platform, whenever the PID-based lookup misses. Previously, affected sessions never resolved a real session ID, so dashboard History, weekly summaries, and model-performance metrics never populated for them.

## 1.14.0 - 2026-07-23

### Added

- **Google Antigravity platform adapter** — Preflight now detects and normalizes tool calls from Google Antigravity (2.0 / IDE / CLI) as a full `full-hooks` platform. Antigravity ships a real, first-party, documented `hooks.json` mechanism (`PreToolUse`/`PostToolUse`) covering every built-in tool call (`run_command`, `view_file`, `write_to_file`, `grep_search`, and more — see `docs/ADAPTERS.md` for the full map). Antigravity's hook payloads carry no field naming which event fired at all, so Preflight dispatches on payload shape instead (presence of a `toolCall` key means `PreToolUse`); because `PostToolUse` carries no tool name either, pairing is done by a `stepIdx`-derived ID rather than by tool name. Detection is explicit opt-in (`MCP_CLIENT=antigravity`) — no ambient environment variable is exposed for this purpose. Setup instructions (both MCP registration and the `hooks.json` entries) are in `docs/ADAPTERS.md`.

## 1.13.0 - 2026-07-23

### Added

- **Pi platform adapter** — Preflight now detects and normalizes tool calls from [Pi](https://pi.dev) (`@earendil-works/pi-coding-agent`). Pi sessions are detected via `PI_CODING_AGENT=true`, a real ambient environment variable Pi itself sets for exactly this purpose. Pi has zero MCP client support by deliberate design, so unlike every other `full-hooks` platform this adapter does not register an MCP server — setup instead uses `--local` mode (optionally backed by the existing background dashboard daemon on macOS) since nothing else keeps a Preflight process running for Pi sessions. Preflight ships a documented extension snippet (see `docs/ADAPTERS.md`) that translates Pi's own `tool_call`/`tool_result` extension events into the same shape Claude Code already sends, so built-in tool calls (`bash`, `read`, `write`, `edit`, `grep`, `find`) are captured and mapped to Preflight's standard vocabulary automatically once the extension is installed. Unlike opencode/Kilo Code, Pi's hook payload does carry a real success/failure signal (`event.isError`), so captured tool calls report their actual outcome rather than always reporting success. `ls` and any tool disabled by default have no structured coverage yet. Setup instructions are included in `docs/ADAPTERS.md`.

## 1.12.0 - 2026-07-23

### Added

- **Kilo Code platform adapter** — Preflight now detects and normalizes tool calls from [Kilo Code](https://kilocode.ai) (`@kilocode/cli`). Kilo Code sessions are detected via `MCP_CLIENT=kilocode` or `NEW_RELIC_AI_PLATFORM=kilocode` (Kilo's documentation lists no ambient environment variable for the MCP server process itself, unlike several other platforms). Kilo CLI is a confirmed fork of opencode and shares its exact plugin-based interception mechanism — no external hooks.json, only an in-process plugin. Preflight ships a documented plugin snippet (see `docs/ADAPTERS.md`) that translates Kilo's own `tool.execute.before`/`tool.execute.after` plugin events into the same shape Claude Code already sends, so built-in tool calls (`read`, `glob`, `grep`, `edit`, `write`, `apply_patch`, `bash`, `webfetch`, `websearch`, `question`, `todowrite`, `todoread`, `plan`, `task`, `skill`) are captured and mapped to Preflight's standard vocabulary automatically once the plugin is installed. Kilo's hook payload carries no success/failure signal, so every captured tool call is currently reported as successful, and only `bash`/`read`/`edit`/`write` receive structured input metadata. Setup instructions are included in `docs/ADAPTERS.md`.

## 1.11.0 - 2026-07-23

### Added

- **opencode platform adapter** — Preflight now detects and normalizes tool calls from [opencode](https://opencode.ai). opencode sessions are detected via `MCP_CLIENT=opencode` or `NEW_RELIC_AI_PLATFORM=opencode` (opencode's documentation lists no ambient environment variable for the MCP server process itself, unlike several other platforms). Unlike Claude Code, Kiro, Amazon Q, Droid, and Codex, which all send `PreToolUse`/`PostToolUse` hooks from an external hooks configuration, opencode has no external hooks file — its only interception point is an in-process plugin. Preflight ships a documented plugin snippet (see `docs/ADAPTERS.md`) that translates opencode's own `tool.execute.before`/`tool.execute.after` plugin events into the same shape Claude Code already sends, so built-in tool calls (`bash`, `read`, `write`, `edit`, `apply_patch`, `grep`, `glob`, `webfetch`, `websearch`, `skill`, `todowrite`, `question`) are captured and mapped to Preflight's standard vocabulary automatically once the plugin is installed. opencode's hook payload carries no success/failure signal, so every captured tool call is currently reported as successful, and only `bash`/`read`/`edit`/`write` receive structured input metadata. Setup instructions are included in `docs/ADAPTERS.md`.

## 1.10.0 - 2026-07-22

### Added

- **OpenAI Codex platform adapter** — Preflight now detects and normalizes tool calls from [OpenAI Codex](https://developers.openai.com/codex) (CLI, IDE extension, and desktop app). Codex sessions are detected via `MCP_CLIENT=codex` or `NEW_RELIC_AI_PLATFORM=codex` (Codex's documentation lists no ambient environment variable for the MCP server process itself, unlike several other platforms). Codex's native `PreToolUse`/`PostToolUse` hooks use the same event vocabulary and field shapes Claude Code already sends, so built-in tool calls (shell commands, unified exec, `apply_patch` file edits, MCP tool calls, and subagent spawns) are captured and mapped to Preflight's standard vocabulary automatically once hooks are configured. Hosted tools such as `WebSearch` are not observable — Codex's own documentation confirms these never reach the local function-tool hook path. Setup instructions are included in `docs/ADAPTERS.md`.

## 1.9.0 - 2026-07-22

### Added

- **Cline platform adapter** — Preflight now detects [Cline](https://cline.bot) (VS Code and JetBrains extension, formerly "Claude Dev"). Cline sessions are detected via `MCP_CLIENT=cline` or `NEW_RELIC_AI_PLATFORM=cline` (Cline doesn't forward ambient environment variables into an MCP server's own subprocess, unlike several other platforms, so there's no ambient variable to detect automatically). Cline's VS Code/JetBrains extension has no hook or callback mechanism for its built-in tool calls — confirmed against Cline's own documentation — so Preflight observes only calls Cline routes to Preflight's own MCP tools, the same visibility level as the existing Zed and Continue.dev adapters. Setup instructions are included in `docs/ADAPTERS.md`.

## 1.8.0 - 2026-07-22

### Added

- **Google Gemini CLI platform adapter** — Preflight now detects and normalizes tool calls from [Gemini CLI](https://github.com/google-gemini/gemini-cli), Google's agentic command-line coding assistant. Gemini CLI sessions are detected via `MCP_CLIENT=gemini-cli` or `NEW_RELIC_AI_PLATFORM=gemini-cli` (Gemini CLI's documentation doesn't expose an ambient environment variable for the MCP server process itself, unlike several other platforms). Gemini CLI's hooks use their own event names (`BeforeTool`/`AfterTool` rather than `PreToolUse`/`PostToolUse`) but the same field shapes Claude Code already sends, so its built-in tool calls (`read_file`, `write_file`, `replace`, `run_shell_command`, `glob`, `grep_search`, `google_web_search`, `web_fetch`) are captured and mapped to Preflight's standard vocabulary automatically once hooks are configured. Gemini CLI also requires hook output to be valid JSON, so the collector now writes an empty JSON object to stdout for Gemini CLI invocations specifically, leaving every other platform's behavior unchanged. Setup instructions are included in `docs/ADAPTERS.md`.

## 1.7.0 - 2026-07-22

### Added

- **Factory Droid platform adapter** — Preflight now detects and normalizes tool calls from [Factory Droid](https://factory.ai), Factory.ai's agentic CLI and IDE integrations. Droid sessions are detected via `MCP_CLIENT=droid` or `NEW_RELIC_AI_PLATFORM=droid` (Factory's documentation doesn't expose an ambient environment variable for automatic detection, unlike several other platforms). Droid's `PreToolUse`/`PostToolUse` hook events use the same shape Claude Code, Kiro, and Amazon Q already send, so its built-in tool calls (`Task`, `Execute`, `Glob`, `Grep`, `Read`, `Edit`, `Create`, `FetchUrl`, `WebSearch`) are captured and mapped to Preflight's standard vocabulary automatically once hooks are configured. Setup instructions are included in `docs/ADAPTERS.md`.

## 1.6.20 - 2026-07-21

### Fixed

- The client-side `AlertEvent` type in `src/web/api/client.ts` declared an optional `sessionId` field mirroring the server-side `AlertEvent` shape, but `AlertLog`'s runtime schema (`src/alerts/alert-log.ts`) never included `sessionId`, so `/api/alerts/recent` never actually returned it. Removed the dead field; `src/web/store/liveStore.ts` already had its own `AlertEvent` correctly omitting it, with a comment explaining why.

## 1.6.19 - 2026-07-21

### Fixed

- `src/web/lib/format.test.ts` and `format.test.tsx` covered disjoint sets of `format.ts` exports with zero overlap, and the `.test.ts` file silently ran under both Jest and Vitest — violating the documented Jest/Vitest routing split (`docs/TEST_PATTERNS.md`), which requires web tests to use `.test.tsx` only. Merged into a single `format.test.tsx`, and added coverage for `scoreColor`, `fmtDateTime`, `fmtTimeOfDay`, `fmtElapsed`, and `formatNumber`, which previously had no tests anywhere.

## 1.6.18 - 2026-07-21

### Fixed

- License-key/API-key validation (`install/key-validator.ts`) and the team-summary NerdGraph query (`tools/cross-session-tools.ts`) now run their outbound URL through the same SSRF validation (`validateSsrfUrl`) already applied to the proxy's outbound HTTP dispatch. Both build their URL from a fixed map of real NR hostnames, so this closes a consistency gap rather than a currently exploitable path.

## 1.6.17 - 2026-07-21

### Fixed

- OTel session spans were unconditionally tagged `'ai.platform': 'claude-code'` regardless of which platform was actually detected, so every non-Claude-Code session's trace data in New Relic was mislabeled. Spans are now tagged with the actual detected platform.
- `nr_observe_get_prompt_cache_health`'s recommendation text referenced "CLAUDE.md rules" specifically; it now says "instruction file rules" to match every platform's own instruction-file convention.

## 1.6.16 - 2026-07-21

### Added

- New MCP tool `nr_observe_mark_task_boundary` lets any AI coding assistant explicitly signal the end of a task. Claude Code already gets this boundary for free from its own `AskUserQuestion`/`TaskUpdate` tool calls, but platforms without an equivalent tool had no way to mark task boundaries, which reduced the accuracy of anti-pattern, efficiency-score, and cost-per-outcome metrics that segment activity by task.

## 1.6.15 - 2026-07-21

### Added

- Every platform adapter now declares which file(s) it treats as persistent agent instructions — Cursor's `.cursorrules`, Windsurf's `.windsurfrules` — in addition to the `CLAUDE.md`/`.claude/` convention already watched on every platform.

### Fixed

- `nr_observe_get_claudemd_impact` and `nr_observe_get_instruction_drift` only ever detected changes to a file literally named `CLAUDE.md`, so a Cursor or Windsurf project's real instruction file was invisible to both tools even though both platforms have the same tool-call visibility Claude Code does. Both tools now also watch each detected platform's actual instruction-file convention.
- `nr_observe_get_instruction_drift` previously matched any file path merely containing the substring `CLAUDE.md` (e.g. `NOT_CLAUDE.md`, `CLAUDE.md.bak`), not just the real instruction file. It now matches only the actual file.

## 1.6.14 - 2026-07-21

### Fixed

- `SubagentWatcher` decoded each 64KB poll read with a one-shot `toString('utf-8')`; a multi-byte character (emoji, non-ASCII) whose bytes straddled the read boundary was silently replaced with the Unicode replacement character and permanently lost, since the byte cursor had already advanced past those bytes. Decoding now goes through a per-file `StringDecoder`, which buffers an incomplete trailing byte sequence and reconstructs the character correctly on the next poll.

### Added

- Test coverage for `dashboard-health.ts` (`waitForHealthyDashboard()` and `getDashboardAddress()`), which had none despite gating the pass/fail signal shown by `preflight update` and the setup wizard's daemon-install flow.

## 1.6.13 - 2026-07-20

### Added

- `otlp`-related config fields are now grouped under a nested `otlp: {...}` object on the resolved server config, matching the existing `dashboard`/`alerts` nesting. The legacy flat top-level keys (`otlpEndpoint`, `otlpHeaders`, `otlpReceiverEnabled`, etc.) are still accepted in config.json for backward compatibility; using one now logs a deprecation warning naming the specific legacy keys consulted.
- Added an optional `configVersion` field to config.json (defaults to 1) establishing a documented convention for versioning non-additive config-shape changes going forward.

### Fixed

- Numeric config values sourced from a config file or CLI flag (harvest intervals, the local OTLP receiver port, the MCP server port, alert evaluation interval/log retention) bypassed the same min/max bounds that were already enforced on the equivalent environment variable — a config-file typo or a stray CLI flag could reach the harvest scheduler or HTTP server completely unclamped.
- `sessionBudgetUsd`, `dailyBudgetUsd`, `weeklyBudgetUsd`, and `retainSessionsDays` validated positivity only when sourced from an environment variable; a negative or zero value in config.json passed through untouched with no warning, silently disabling the cost guardrail or corrupting the retention window. These fields are now validated and a rejected value logs a warning before falling back to a safe default.

## 1.6.12 - 2026-07-20

### Added

- `retainSessionsDays` now defaults to 90 days instead of retention being off by default; set it to `null` explicitly in config.json to disable retention.
- Retention now also sweeps `weekly_summaries/`, not just `sessions/`, and re-runs every 6 hours instead of once at startup.
- `ContextWindowTracker.fileReadCounts` and `SessionTracker.filesRead`/`filesWritten` are now capped at 10,000 unique file paths per session, evicting the oldest-touched file first — previously unbounded, unlike every sibling capped structure in the same files.

### Fixed

- Orphan-buffer/breadcrumb/dead-instance GC only ran when the `--local` dashboard won its port bind, but the default `mode` is `cloud` (the documented stdio-MCP setup) — a crashed session in the default configuration leaked `buffer-<id>.jsonl` and heartbeat files forever. GC now runs unconditionally in every mode, independent of dashboard-bind status.

## 1.6.11 - 2026-07-20

### Added

- Every platform adapter now declares a `visibilityLevel` (`full-hooks`, `self-reported`, or `mcp-tools-only`) describing how much of a platform's built-in tool activity Preflight can actually observe — previously this distinction lived only in code comments, so a hook-visible platform and an MCP-tools-only platform looked structurally identical to every downstream consumer.
- Weekly summaries now include a `perPlatform` breakdown (sessions, cost, efficiency, tool calls, anti-patterns, tagged with visibility level), alongside the existing per-developer breakdown.

### Fixed

- `nr_observe_get_platform_comparison` and the weekly Slack digest blended metrics across platforms with different instrumentation coverage with no indication that differences might reflect what each platform lets Preflight observe rather than actual developer behavior. Both now tag results by visibility level and add a caveat when the platforms being compared span more than one level.

## 1.6.10 - 2026-07-20

### Fixed

- Proxy mode assigned every concurrent client the same fake shared session id (`sessionId: null` on every proxy tool call, one process-level id reused across all developers). Each proxy client's `AiMcpToolCall` events and per-tool metrics now carry a distinct per-connection session id, resolved from the MCP `Mcp-Session-Id` request header when present and otherwise generated per TCP connection.
- Proxy mode emitted `ai.session.duration_ms`/`unique_files_read`/`unique_files_written` gauges reflecting a single never-populated session tracker (e.g. a week-long proxy process reporting a multi-day session duration with zero file activity). These gauges are no longer emitted in proxy mode.
- The on-disk security audit log was never populated in proxy mode because no local store was wired up for it; proxied tool calls are now persisted to the audit log like stdio/local traffic.
- Documented that the proxy's stdio upstream transport shares one child-process connection across all concurrent clients — safe for stateless MCP servers, not for stateful ones.

## 1.6.9 - 2026-07-20

### Changed

- The MCP server's tool registration was centralized in one 1476-line file: a single function built the `tools/list` array from a ~30-condition if-chain and dispatched `tools/call` through a ~760-line switch, referencing tool definitions and handlers scattered across five sibling files that had no registration logic of their own. Each sibling file now exports its own `registerXTools()` — a small declarative list of its tools, their availability conditions, and their handlers — and the main registry composes all of them into the server's single `tools/list`/`tools/call` handler pair. No user-visible behavior change.
- The ~40 near-identical "tracker not available" error blocks in that dispatch switch are now built from two shared helpers (`requireTracker`/`requireAvailable`) instead of being copy-pasted per tool.

## 1.6.8 - 2026-07-20

### Fixed

- Metric tracker `reset()` signatures had drifted across `src/metrics/`: some took zero arguments, some silently ignored their `sessionId` parameter, and one tracker had no `reset()` at all — a generic session-boundary dispatch loop couldn't type-check across trackers. All ten affected trackers now implement a shared `Resettable` interface with a consistent `reset(sessionId: string): void` signature.
- `TaskDetector`'s per-task cost/token delta silently clamped to zero when `CostTracker`'s cumulative totals decreased between a task's start and close (e.g. from an out-of-order `reset()`), with no diagnostic trail. That case now logs a warning with the raw delta before clamping.
- `TaskCompletionTracker.recordToolCall()` was a literal no-op with no visibility into why; it now logs at debug level.

## 1.6.7 - 2026-07-20

### Security

- The hook collector binary's secret-redaction pattern list had fallen out of sync with the canonical list used elsewhere in the server, missing coverage for database connection strings with embedded credentials, Stripe/PyPI/HuggingFace tokens, Twilio SIDs, and Azure SAS tokens. Both now import from a single shared pattern list, so the two can no longer drift.

### Fixed

- The "Evicting non-orphan pre-event due to capacity overflow" warning was masking the actual pending-event identifier behind `***`, for the same reason as the 1.6.6 fix — the log field's own name was treated as sensitive by the secret-redaction logic. The warning now shows the real identifier.
- The `recordContent` gate (which `highSecurity` forces off) was implemented independently in two places with duplicated logic. Both now call one shared function so the behavior can't diverge between them.

## 1.6.6 - 2026-07-19

### Fixed

- The "Unknown keys in config file (ignored)" warning (and its `alerts`/`dashboard` variants) was masking the actual unrecognized key names behind `***`, since the secret-redaction logic treated the log field's own name as sensitive. The warning now shows the real key names, so a typo'd or stale config field is actually visible in the logs.

## 1.6.5 - 2026-07-19

### Removed

- `CROSS_SESSION_TOOLS`, `registerSessionTools`, and an unused internal module that only re-exported already-directly-imported tool functions — none had any real consumers.
- `TaskOutcomeEvent` and `CostAccumulationContext` (a deprecated alias) — cost-tracking types with zero references anywhere.
- `LocalAlertRuleType` and `AlertChannel` — unused alert-rule type aliases.
- `useRecentWorkflows` — a dashboard store selector with zero real consumers.

## 1.6.4 - 2026-07-19

### Fixed

- Resolved a batch of TypeScript type errors in the web dashboard's source code that weren't being caught by the project's normal build and lint checks. No user-visible behavior change.

## 1.6.3 - 2026-07-18

### Changed

- Cleaned up outdated, duplicated, and unclear comments across the entire codebase — the metrics engine, MCP server tools and installer, platform adapters, storage, proxy, alerting, transport, security, tracing, digest delivery, and the web dashboard — for accuracy. No user-visible behavior change.

## 1.6.2 - 2026-07-18

### Fixed

- Internal bookkeeping session IDs from `--local` and proxy mode could occasionally still show up in the session list, live sessions view, or concurrency chart, since each dashboard endpoint filtered them independently and inconsistently. That filtering is now applied once, centrally, wherever session data is loaded, so it can no longer be missed for any given view.

## 1.6.1 - 2026-07-18

### Fixed

- Developer collaboration profiles previously showed the same values for every developer because real conversation activity wasn't being counted. Message and correction counts are now derived from the actual session transcript, so specificity, autonomy, and correction-rate scores reflect real usage. This also corrects the correction-rate figure surfaced in CLAUDE.md impact analysis and in prompt-engineering recommendations.

## 1.6.0 - 2026-07-17

### Added

- A normalized cost-rate metric, cost per million tokens, so spend can be compared across sessions and models independent of raw token volume. A session-blended rate (across input, output, thinking, cache-read, and cache-creation tokens) is available from `nr_observe_get_cost_breakdown`, and a per-model rate (input+output tokens) is available from `nr_observe_get_model_usage` and shown in the dashboard's Today and History views.

## 1.5.6 - 2026-07-17

### Fixed

- The Today page's "Concurrent Sessions" chart could show a taller peak bar than the headline peak number above it. Both are now computed from the same activity-window model, so an idle-but-not-yet-ended session no longer inflates the chart above what the headline reports.

## 1.5.5 - 2026-07-17

### Fixed

- Opening a workflow run's detail view while the run was still in progress showed "Failed to load run details" instead of live progress. The detail view now shows in-progress agent activity and automatically upgrades to the final summary once the run completes.

## 1.5.4 - 2026-07-17

### Added

- Added test coverage across the MCP server's session and hook handling, metric trackers, platform adapters, proxy and transport layer, storage, alerting, and MCP tool handlers, plus the web dashboard's components, views, and API client — covering error paths, malformed-input handling, and edge-case behavior that previously worked but was unverified.

### Fixed

- Corrected an ambiguous assertion in the Today view's test suite that could match either of two KPI tiles rendering the same value, instead of the one it was meant to check.

## 1.5.3 - 2026-07-16

### Fixed

- The dashboard's live-session view now aggregates anti-pattern occurrences by type before returning them, instead of returning a mismatched shape the frontend couldn't render correctly.
- Replaced an unsafe type cast used to attach turn attribution to tool-call records with a properly-typed record construction; no change to the attribution data itself.
- The hook event buffer's internal type now reflects that each buffered line has a different shape depending on its mode, removing an unchecked type cast from the event-processing pipeline.

## 1.5.2 - 2026-07-16

### Changed

- Tightened internal typing across the MCP server, platform adapters, config loading, transcript parsing, and storage layers — replacing loosely-typed values with concrete types wherever the underlying data was already validated or structurally known. No user-visible behavior change.

## 1.5.1 - 2026-07-16

### Fixed

- The subagent transcript watcher now emits a health event instead of silently skipping a transcript file whose filename doesn't match the expected agent-id shape, so a future change to that format would be observable instead of silently reintroducing lost subagent cost tracking.
- The workflow watcher no longer accumulates unbounded internal bookkeeping for the life of the process; stale tracking entries are evicted on each poll instead of persisting indefinitely.
- Both the subagent and workflow watchers now go straight to the active session's own directory when tracking a single session, instead of listing every session on disk on every poll.
- The session trace's Gantt timeline no longer re-sorts and rebuilds its highlight state on every mouse movement, and its bars now expose an accessible name to assistive technology.
- Fixed a missing file extension on an internal module import.

### Added

- Added test coverage for the Sessions view's workflow-consolidation logic: KPI aggregation across workflow runs, run-source and status filtering, the session/run/agent expansion tree, and the in-place workflow-run detail view.

## 1.5.0 - 2026-07-15

### Added

- Subagent and workflow-script cost tracking: tokens spent inside Task-tool subagents and Workflow-tool script runs were previously invisible to cost tracking, meaningfully undercounting real spend on agentic sessions. Preflight now watches subagent and workflow transcripts directly, attributes their cost and token usage to the parent session, and reports it as a distinct breakdown alongside the parent session's own spend.
- A unified session trace: parent tool calls, subagent fan-out, and workflow-run structure now render together in one attributed timeline (Gantt and list views), with drill-down into individual subagent calls.
- Workflow-run visibility: a dedicated list and detail view showing per-run status, duration, agent count, and per-agent breakdown, including declared vs. observed phase and parallelism topology for script-based workflows.
- Observability health status: watcher active/disabled state, files watched, and parse-error counts are now surfaced in Settings, replacing an environment-variable-based check that never worked in the browser.

## 1.4.47 - 2026-07-15

### Fixed

- The live dashboard's pre-connection anti-pattern hydration now maps the server's anti-pattern fields (file/command, iteration/read/repeat/edit/agent counts) onto the display shape correctly, instead of leaving the target file and count blank until the first live event arrives.

## 1.4.46 - 2026-07-15

### Fixed

- The OTLP receiver now closes its outbound connection pool when stopped, and no longer hangs if closing that pool fails, instead of leaving the pool open for the life of the process.
- Corrected a test assertion in the alert banner suite that no longer matched the component's real number formatting.

## 1.4.45 - 2026-07-15

### Fixed

- Fixed `nr_observe_get_decision_tree`'s `reasoning` field always being one of 3 hardcoded template strings instead of the model's actual reasoning. When content recording is enabled and the underlying model exposes plaintext thinking or visible text for that turn, the field now reflects the model's real reasoning (passed through the existing redaction filter), falling back to the prior rule-based label when the model exposes no plaintext reasoning.

## 1.4.44 - 2026-07-15

### Fixed

- Fixed instruction/prompt drift tracking correlating on the arguments of a `Read` tool call (file path, offset, limit) instead of the target file's actual content, which produced false drift signals when re-reading an unchanged file at a different offset or limit, and missed real content changes read at an identical offset/limit.

## 1.4.43 - 2026-07-14

### Fixed

- Fixed the WSL-hosted collector failing to read Windows-style transcript paths sent by desktop Claude Code, which silently dropped all token/model/cost collection for `wsl-windows-cc` installs.
- Fixed `resolveBinaryPath()` splitting `PATH` on `:` instead of the platform delimiter and never probing npm's `.cmd`/`.ps1` shim extensions, which always returned null on native Windows — causing a false "not on PATH" warning, loss of absolute hook-path resolution, and a stalled hook upgrade when switching from WSL to native Windows installs.

## 1.4.42 - 2026-07-14

### Added

- Added test coverage for the proxy-request and context-snapshot NR event ingestion paths, the security-alert event wiring inside tool-call ingestion, additional sensitive-file/destructive-command/network-request detection patterns, and SSE heartbeat/cleanup edge cases in the live dashboard event stream.

## 1.4.41 - 2026-07-14

### Added

- Added automated test coverage for previously untested (but correct) routes and branches in `src/dashboard/routes/api-handler.ts`: cache health, quality proxy, tool selection score, git efficiency (+ repos), context, model usage, activity heatmap, settings (read + write), digest send, and the concurrency endpoint's peak/all-time-peak fields and history-view live-peak override. No behavior changes — this is a test-only hardening release.

## 1.4.40 - 2026-07-14

### Fixed

- Today.tsx's empty-state gate omitted concurrency/activity-heatmap/live-session pending state, letting the empty state show briefly even as a live session registered.
- History.tsx and Alerts.tsx now surface query load errors instead of silently rendering as "no data yet."
- Git Efficiency's branch-divergence and repo-context now derive the real default branch instead of assuming `main`.
- `formatDuration` now guards against non-finite/negative input, matching `formatNumber`'s existing guard.
- Alerts.tsx's Slack Digest card now shows a loading indicator while settings load, matching the cards above it.
- Audit.tsx's classification Pill now shows the friendly label instead of the raw internal key.
- Removed `Kpi`'s redundant `tone="accent"`, which rendered identically to `tone="good"`.
- Corrected a stale comment in `liveStore.ts` overstating cross-path dedup guarantees for live tool-call events.

## 1.4.39 - 2026-07-14

### Fixed

- Proxy stdio upstream: expanded the dangerous env-var denylist to cover non-Node interpreters (`PYTHONPATH`, `RUBYOPT`, `PERL5LIB`, and others) that an operator-configured stdio upstream command could be pointed at.
- Proxy stdio upstream: a dispatch timeout now aborts the underlying MCP client call instead of only racing past it, so a wedged child process no longer accumulates abandoned in-flight requests.
- Proxy OTLP receiver: resource-attribute enrichment no longer duplicates a key the instrumented application already set on the payload.

## 1.4.38 - 2026-07-14

### Fixed

- `undici` is now a direct runtime dependency. `src/proxy/otlp-receiver.ts` imports it directly, but it was declared only as a version `overrides` pin (added for security hardening), never as an actual dependency — so a clean `npm install`/`npm install -g` (no devDependencies) never installed it, and the proxy crashed with `ERR_MODULE_NOT_FOUND: undici` on startup. It previously worked in this repo's own dev/CI environment only because `jsdom` (a devDependency) pulls in `undici` transitively.

## 1.4.37 - 2026-07-13

- Added automated test coverage for previously untested (but correct) branches across `src/install/`: `migrate.ts`'s legacy-storage-path merge/rollback logic, the `validate` CLI command, graceful process-kill escalation, several setup-wizard prompt/fallback paths, config-diagnostics edge cases, and `json-utils.ts`'s JSON parsing helpers (which previously had no dedicated test file at all). No behavior changes — this is a test-only hardening release.

## 1.4.36 - 2026-07-13

- Typed the last 7 `client.ts` response contracts, consumed by the Settings, Alerts, ContextBar, and Audit views (`fetchAuditLog`, `fetchContext`, `fetchSettings`, `fetchDiagnostics`, `patchSettings`, `postDigestSend`), removing the `as Promise<T>` casts these views previously needed. Also removed the unused `fetchSessionToday` export, which had zero consumers. This closes the effort to type the rest of the dashboard's API layer (#141) — every exported function in `client.ts` now has a real response interface instead of `Promise<unknown>`.

## 1.4.35 - 2026-07-13

- Typed 7 more `client.ts` response contracts consumed by the History, Sessions, and Git Efficiency views (`fetchWeekly`, `fetchCostPerOutcome`, `fetchPersonalCoach`, `fetchConcurrencyHistory`, `fetchSessionDetail`, `fetchGitEfficiency`, `fetchGitEfficiencyRepos`), removing the `as Promise<T>` casts these views previously needed. Part of an ongoing effort to type the rest of the dashboard's API layer (#141).

## 1.4.34 - 2026-07-13

### Fixed

- The Today view's dashboard API client now returns fully typed response interfaces for 15 API functions (`fetchCost`, `fetchSessionCurrent`, `fetchSessionsList`, `fetchTodayAggregate`, `fetchAntiPatterns`, `fetchConcurrency`, `fetchActivityHeatmap`, `fetchLiveSessions`, `fetchQualityProxy`, `fetchToolSelectionScore`, `fetchLatency`, `fetchModelUsage`, `fetchCacheHealth`, `fetchSessionReplay`, and `fetchRecentAlerts`) instead of the previous `Promise<unknown>`, eliminating the matching type-cast assertions at their call sites. This enables compile-time type checking to catch backend/frontend field mismatches before deployment. Part of an ongoing effort to type the rest of the dashboard's API layer (#141).

## 1.4.33 - 2026-07-13

### Fixed

- Audit view's "Export JSONL" button exported every audit entry regardless of the active classification filter or the 200-row display cap. Now exports exactly what's shown on screen.
- Sessions view never rendered the `filesRead` or `antiPatterns` data the backend already computes for each session. Now shows a "Files Read" list and "Anti-Patterns" pills (reusing the same taxonomy labels used elsewhere in the session replay view) when present.
- Dashboard's System Health diagnostics panel always ran the Claude-Code-specific hooks-wired check, regardless of which coding platform was actually detected — non-Claude-Code users (Cursor, Windsurf, etc.) saw a false "Hooks wired: fail" result. Now forwards the detected platform, which the existing check already knew how to handle correctly.

## 1.4.32 - 2026-07-13

### Fixed

- The activity heatmap grid (History view's "Activity · Last 12 Weeks" panel) placed every day one row early for any user in a timezone west of UTC — the backend sends genuinely UTC-anchored day keys, but the frontend read them back with local-time accessors. Now reads them with UTC accessors to match.

### Removed

- `StatusIndicator` and `Sparkline` — two fully-built, fully-tested dashboard components with zero real consumers anywhere in the app. Removed along with their test suites.
- An unreachable dead-code branch in `HourlyCostBlocks`' internal `describeChart()` helper, guaranteed unreachable by its only caller's own guards.

## 1.4.31 - 2026-07-13

### Fixed

- The Audit view's classification Pill rendered every entry with the same neutral gray tone, even for `destructive_command`/`sensitive_file` entries with a genuinely critical or high severity. The backend now forwards the computed severity, and the Pill is color-coded accordingly (red for critical, amber for high).
- Four labels in the History view had drifted from the real fetch parameters they describe: "Weekly Efficiency · Last 8" (the real default is 12 weeks), the activity heatmap's screen-reader label claiming "last 4 weeks" (it's 12), "Peak Concurrent Sessions · All-Time" (the underlying fetch is always 30-day-bounded, never all-time), and "Daily Spend"/"Top Tools" panels that could silently understate their scope for very high-volume users due to an underlying 200-session fetch cap — both now carry a clarifying label.
- The Git Efficiency view's "Today's activity across all sessions" silently excluded a session that started before local midnight and crossed into today — hydration now uses the overlap-aware session lookup already used elsewhere in the codebase for the same cross-midnight gap. Separately, the "Verified before push" indicator couldn't see a build/test that ran in an earlier session today when replaying that session's history, always showing "no build/test detected" in that case even when verification genuinely happened; the replay path now carries that signal through correctly.

## 1.4.30 - 2026-07-12

### Fixed

- The "Alert Thresholds" card claimed these five values feed "the local alert engine" and require a server restart. Neither is true — the real (and only) consumer is the separate `deploy-alerts` CLI, which templates cloud alert conditions and reads config fresh on every invocation. Subtitle and save-confirmation copy corrected.
- Clicking "Unsubscribe" on the Slack digest webhook left an unsaved, stale edit visible in the input box even though the adjacent status Pill correctly flipped to "Not configured." The input now resets to server truth immediately.
- The session detail page's "Outcome" card always showed one of exactly two hardcoded values (`completed`/`in progress`) — no real outcome classification exists. Relabeled as "Status" to accurately reflect it as a running-state indicator, not a quality/outcome classification.
- The session detail page's "Session Quality" and "Tool Selection" cards were fully built but never rendered: the backing tracker data was never attached to any of the three `/api/sessions/:id` response branches. Now attached to the branches where the data is actually available (the live session and, for quality, persisted sessions via their own stored timeline).
- The Today view's anti-pattern banner rendered a literal `?` instead of a real count for `stuck_loop`, `blind_editing`, and `over_delegation` patterns when reached via its non-SSE API-fallback path — the fallback chain only checked 3 of the 6 possible count fields. Extended to check all of them.

## 1.4.29 - 2026-07-12

### Fixed

- `SECURITY.md`'s audit-trail network-request pattern list said `curl`, `wget`, `fetch`; the real pattern list is `curl`, `wget`, `nc`, `ssh`. Docs corrected.
- `REDACT_FIELD_KEYS` (the allowlist controlling which extra `AiToolCall` string fields get redacted before reaching New Relic) was missing five fields that `src/hooks/tool-parsers.ts` produces: `commandDescription`, `taskSubject`, `grepPath`, `globPath`, and `agentTeamName`. These now pass through `redactSensitive()` like every other tool-specific string field.

## 1.4.28 - 2026-07-12

### Fixed

- CLAUDE.md attributed hook-event buffer appends to `LocalStore`; the real writer is `collector-script.ts`'s own raw file-append logic. `LocalStore` genuinely owns the drain side (rename-then-read) — only the append-side attribution was wrong. Docs corrected.
- Multiple places claimed weekly Slack digest delivery happens automatically on a configured schedule: `docs/COMMANDS_TABLE.md`'s example response, the product documentation's feature description, and the `nr_observe_subscribe_digest` tool's own runtime response message. No scheduler exists — delivery is manual-only via `nr_observe_send_digest`. All three now say so; `digestSchedule` is documented as stored for future use only.

## 1.4.27 - 2026-07-12

### Fixed

- `LocalStore.saveSession()` and `loadRecentSessions()` were a parallel, unused session-persistence implementation with zero non-test call sites — every real session-persistence path goes through the separate `SessionStore` class instead. Removed both methods and their tests.
- `buildSessionSummary()` redacted `timeline[].filePath` via `redactSensitive()` but persisted `filesRead`/`filesModified`/`sessionName`/`repoName` unredacted, even though they're sourced from the same underlying task data. All four now go through the same redaction call for consistency.
- `SessionStore.saveSession()` now logs a warning when it's about to overwrite an existing session file for the same `sessionId`+date — the scenario a resumed/forked session running two MCP processes against one real session ID would produce. The overwrite behavior (last-write-wins) is unchanged; this only makes a previously-silent collision visible.

## 1.4.26 - 2026-07-12

### Fixed

- `json-utils.ts` exported a lenient JSON reader, `readJsonFile()`, with zero production callers — the only historical caller was replaced after it caused a real credential-wipe bug (a permission error was silently swallowed into `{}`, which was then written back over `config.json`, erasing `licenseKey`/`accountId`). The dead function has been removed; `readJsonFileStrict()` remains the only JSON reader in `src/install/`.
- `src/install/index.ts`, a barrel module re-exporting install-CLI symbols, had zero reachable consumers — every real call site already imports directly from `./cli.js` or `./install-helper.js`, and `package.json`'s `exports` field never exposed the compiled barrel to external consumers either. Removed.

## 1.4.25 - 2026-07-12

### Fixed

- `docs/ADVANCED.md` claimed the inbound OTLP receiver enriches "any OTel-instrumented app" pointing at it with session context, without noting this only applies to JSON-encoded OTLP payloads — most production OTel SDKs default to protobuf, which the receiver has always forwarded unmodified. The headline claim now states the JSON-only scope directly.
- The OTLP receiver's Bearer-token check compared header length before running its timing-safe content comparison, leaking the correct API key's length via response-time differences. Both sides are now hashed to a fixed-length digest before comparison, removing the length-dependent branch entirely.
- The OTLP receiver's per-IP rate limiter pruned expired request timestamps down to an empty array but never removed that array from its internal map, so every distinct source IP that ever made one request left a small permanent entry for the life of the process. Empty entries are now deleted instead of retained.
- Documented the previously-unlisted `otlpReceiverBindAddress` config field (env `NR_AI_OTLP_RECEIVER_BIND_ADDRESS`) in `docs/ADVANCED.md` and `CLAUDE.md`, including a note that widening it beyond the `127.0.0.1` default increases exposure to the two fixes above.

## 1.4.24 - 2026-07-12

### Fixed

- Standalone proxy mode's SSRF protection validated the literal hostname string of a configured upstream/forward URL, but re-checked the exact same unchanged string a second time immediately before every network call — providing no real protection against DNS rebinding (a hostname resolving to a safe address when first validated, then to `127.0.0.1` or a cloud metadata address before the connection is actually made). Both `HttpUpstream` (proxy forwarding) and `OtlpReceiver` (OTLP forward endpoint) now resolve the hostname exactly once at connection time via a custom DNS lookup, validate every resolved address against the same blocklist rules, and pin the actual connection to that validated address.
- Two proxy upstream transports returned raw error detail to HTTP clients on failure: `HttpUpstream` included the literal connection-error text (which can contain the upstream's host:port) in its JSON error body, and `StdioUpstream` forwarded a failed child process's raw error message (which can include file paths or tool-echoed arguments) straight through as the JSON-RPC error message. Both now return only a generic error code/message to the client; the full detail is still logged server-side.

## 1.4.23 - 2026-07-12

### Fixed

- `buildReplayResponse()`'s main persisted-session path passed its timeline straight to `analyzeReplayTimeline()` with no sort, unlike its two fallback branches which both sort before analysis. Nothing upstream guarantees a persisted timeline is chronological (session persistence is append-only), so an out-of-order timeline could silently produce wrong anti-pattern segment boundaries and iteration counts with no error raised. The persisted-session path now sorts before analysis, matching the fallback branches.
- `static-handler.ts`'s explicit path-traversal pre-check only split incoming paths on `/`, so a request built entirely from backslash-delimited `..` segments (no forward slashes at all) passed this specific check unchecked. The check now also splits on `\`, closing the gap in the primary sanitizer.
- Removed `DashboardServer.registerRoute()`, a public method with no callers and no test coverage. Corrected a stale comment on `LiveEventBus`'s `setMaxListeners(200)` call that understated both the per-connection listener count (5, not 4) and the resulting connection headroom (200 concurrent connections, not 40 or 50 — `setMaxListeners` caps per event name, not in aggregate).

## 1.4.22 - 2026-07-11

### Fixed

- `setup-wizard.ts`'s background-dashboard-daemon install step reported success right after `launchctl load` returned without throwing, which only confirms the plist loaded, not that the daemon process actually came up healthy — a plist can load successfully while the spawned process immediately crashes. It now polls the dashboard's `/api/health` endpoint via the same `getDashboardAddress()`/`waitForHealthyDashboard()` helpers `cli.ts`'s `update` command already uses, and downgrades the success message to a warning (with `launchctl list` / log-file pointers) when the health check fails.
- `checkStorageWritable()` used `accessSync(W_OK)` alone, which succeeds identically for a writable file and a writable directory — a corrupted install with a plain file sitting at the storage path would falsely report "ok" while `LocalStore`'s downstream `mkdirSync()` calls would fail with `ENOTDIR`. It now also calls `statSync().isDirectory()` and reports a distinct "exists but is not a directory" failure (with a `rm && mkdir` fix suggestion) when the path exists but isn't a directory.

## 1.4.21 - 2026-07-11

### Fixed

- Standalone HTTP-proxy mode sent zero telemetry to New Relic — `ProxyManager`'s `onToolCall`/`onRequest` callbacks were wired to `logger.debug()` only, and `NrIngestManager` was never constructed on that code path, so `AiMcpToolCall`/`AiProxyRequest` events, the `ai.mcp.*` proxy gauges, and audit-trail security recording for proxied tool calls never fired. Proxy mode now constructs and starts an `NrIngestManager` (gated on `mode !== 'local'`, matching the existing `--stdio`/`--local` behavior) and feeds it from the proxy callbacks.
- If the local OTLP/HTTP receiver failed to start (e.g. port already in use), proxy mode continued reporting itself healthy with the receiver silently absent, with no signal beyond a log line. `ProxyManager` now tracks OTLP receiver status (`disabled` / `running` / `failed`) and surfaces it in the `GET /health` response whenever the receiver is enabled, and the failure is now logged at `error` level.

## 1.4.20 - 2026-07-11

### Fixed

- `LocalStore`'s crash-recovery drain merge could silently drop a hook event that `preflight-collector` wrote in the narrow window between the merge's read of the live buffer and its overwrite of that buffer with the merged content. Recovery now extracts the leftover `.drain` file's events in memory and lets the buffer's own already-atomic claim-and-drain path (rename, not read-then-overwrite) handle the live buffer, so a concurrent append can never be clobbered.
- `WeeklySummaryGenerator.generate()`'s write was a single non-atomic `writeFileSync`; a crash mid-write (SIGKILL, OOM, host crash) left a truncated/invalid JSON file that still passed the shutdown handler's `existsSync()` check, permanently corrupting that week's backfill slot. The write now goes through a temp file plus atomic rename.
- `getLatest()` returned `null` outright if the single lexicographically-latest weekly summary file was corrupt, blinding every caller (including `nr_observe_get_weekly_summary`'s no-arg/`"latest"` path) to all older, still-valid summaries. It now falls back to the next-most-recent valid file.
- Requesting a nonexistent ISO week (e.g. `"2025-W53"` — 2025 only has 52 weeks) silently returned a real-looking but wrong date range that actually overlapped the following year's week 1. `getWeekDateRange()` now rejects such inputs, and `nr_observe_get_weekly_summary` returns a clean error instead of a misleading result.

## 1.4.19 - 2026-07-10

### Fixed

- `nr_observe_get_context_composition`'s per-turn token breakdown claims 4 categories (system prompt, conversation history, tool results, injected files), but two of them — `system_prompt` and `injected_file_content` — are always 0: the model API's usage response only reports aggregate input/cache-read/cache-creation token counts, with no breakdown by content category, so Preflight has no way to separate those two categories from the rest. `fillPercent` and the dominance alerts are unaffected and reflect real totals. The tool's response now carries an explanatory `note` field on every call, and the registered description now discloses the limitation.
- `nr_observe_get_decision_tree`'s `reasoning` field reads like extracted reasoning but is always one of 3 fixed rule-based labels (e.g. "recovery after X failure") — `DecisionTracker.recordToolCall()` has no parameter carrying actual model reasoning text. Branches are also only recorded on 3 narrow triggers, not on every turn, so `totalBranches` undercounts ordinary turns relative to a literal "per turn" reading. The tool's response (including the `post_mortem: true` path) now carries an explanatory `note` field, and the registered description no longer claims "reasoning...extraction."

## 1.4.18 - 2026-07-10

### Fixed

- `nr_observe_get_latency_decomposition`'s code comment and documentation both falsely claimed the tool "only" needs proxy-mode instrumentation to work. Verified false: Preflight's proxy mode forwards requests to MCP servers, not to the model API, so its visible latency is MCP-server latency, not model-API latency — the same architectural gap found in the `nr_observe_get_api_failures` fix above. Unlike that tool, this one's runtime behavior was already safe (it's never listed in `tools/list`, and a direct call already returns an explicit error rather than misleading data), so this fix corrects the false claims in the code comment, the direct-call error message, and the docs table — no runtime behavior, registration, or data shape change beyond adding an explanatory `note` field to the existing error response.

## 1.4.17 - 2026-07-10

### Fixed

- `nr_observe_get_api_failures` always silently reported zero API failures — `ApiFailureTracker.recordRequest()`/`.recordFailure()` had zero call sites in production. Investigating this one further than the others: model-API-level failure data (rate limits, timeouts, auth errors from the LLM provider itself) is not observable anywhere in Preflight's current architecture, in either mode. Claude Code hook events only see Claude Code's own tool calls, not the underlying model-API traffic, and Preflight's proxy mode forwards requests to MCP servers, not to the model API itself — there is no LLM-facing proxy in this codebase today. Rather than fabricate a substitute signal, the tool's response now carries an explicit `dataAvailable: false` field and an explanatory `note` on every call, so a caller can no longer mistake the permanent all-zero output for "no failures occurred." Building a real LLM-facing proxy to make this data genuinely observable remains a separate, much larger effort.

## 1.4.16 - 2026-07-10

### Fixed

- `nr_observe_get_instruction_drift` always reported an empty dataset — `InstructionDriftTracker.recordSessionOutcome()` and `.loadRecords()` had zero call sites in production. Fixing this required cross-session persistence, not just in-process wiring: each MCP server process is scoped to one Claude Code session, so recording an outcome right before shutdown alone would be lost immediately and never enable the cross-session correlation the tool exists to provide. The session's prompt hash is now persisted on the saved session summary, the last 7 days of prior sessions are reloaded into the tracker at startup, and the current session's own outcome is recorded at shutdown. Note: correlation is currently keyed on the hash of the `Read` tool's arguments (file path/offset/limit), not the file's content, so this detects read/path drift rather than CLAUDE.md content changes — hashing actual content remains a separate, larger fix.

## 1.4.15 - 2026-07-10

### Fixed

- `nr_observe_report_feedback` recorded user quality feedback but never emitted it — `FeedbackCollector.emitMetrics()` was never called from the harvest flush, so `ai.feedback.count` never reached New Relic. Fixed by wiring `emitMetrics()` into the harvest flush alongside the existing `costTracker`/`efficiencyScorer` metrics. Also fixed a latent double-counting bug found while wiring this in: `emitMetrics()` had no cursor, so calling it on every harvest flush (as this fix now does) would have re-emitted every historical feedback record on every subsequent flush; it now tracks a `lastEmittedIndex` cursor, mirroring `EfficiencyScorer`'s existing pattern. Does not implement an actual correlation between feedback and efficiency scores — that remains a separate, larger fix.

## 1.4.14 - 2026-07-10

### Fixed

- **v1.4.13's path-containment fix did not actually clear the CodeQL `js/path-injection` findings it targeted** — that release replaced a runtime-derived separator check with two hardcoded literal checks combined with `||`, but that combination is never recognized by CodeQL as a sanitizer, regardless of whether the literals are hardcoded or the check is inlined. Confirmed by pushing several candidate shapes directly to a disposable test repository and inspecting the actual scan result rather than relying on pull-request-level checks (which don't reliably reflect whether a pre-existing finding was resolved). `isWithinRoot()`'s containment check is now `path.relative()`-based, inlined directly at the point of use, which is the shape confirmed to satisfy CodeQL's sanitizer recognition. Windows correctness is now handled by Node's own platform-aware `path.relative()`/`path.isAbsolute()` rather than hand-rolled separator matching.

## 1.4.13 - 2026-07-10

### Fixed

- **Static-asset path-containment check flagged by GitHub CodeQL as a potential path-injection sanitizer gap** — `isWithinRoot()` in the dashboard's static file handler checked one hardcoded `'/'` plus a runtime `path.sep`-derived fallback (needed so Windows' backslash-joined paths still pass the containment check). CodeQL cannot statically verify that a runtime value equals `'/'`, so it stopped recognizing the fallback branch as a valid sanitizer and flagged the file reads that follow. Both branches are now hardcoded literal checks (`'/'` and `'\\'`), which CodeQL recognizes as the standard path-containment pattern, with no change in behavior on either platform.

## 1.4.12 - 2026-07-10

### Fixed

- `nr_observe_get_platform_comparison` could never differentiate platforms — `buildSessionSummary()` never set the `platform` field on persisted session summaries, so every session fell into the `'claude-code'` fallback bucket regardless of which of the 9 real platform adapters generated it. The active platform (already detected once per process by `PlatformRegistry`) is now threaded through `HookEventProcessor.activePlatform` into every persisted session summary. Does not address the related `nr_observe_get_collaboration_profile` bug (missing `userMessages`/`assistantMessages`/`userCorrections` data) — that's a separate, larger fix.

## 1.4.11 - 2026-07-10

### Fixed

- **`EACCES` reading stdin when Claude Code runs on a Windows host and spawns Preflight inside WSL via `wsl.exe`** — the hook collector read stdin by opening `/dev/stdin`, a symlink to `/proc/self/fd/0`. On Linux that path is a fresh `open()` subject to a permission check, and the stdin pipe crossing the Windows/WSL boundary is created by WSL's root-owned init/relay (`root:root`, mode `0600`), so the re-open failed for a non-root user even though the already-inherited file descriptor was readable. Hook events were silently dropped for every Windows-host/WSL-guest Claude Code setup. The collector now falls back to reading the inherited stdin file descriptor directly when `/dev/stdin` specifically fails with `EACCES`, leaving the existing POSIX and Windows read paths unchanged otherwise. (#99)

## 1.4.10 - 2026-07-10

### Fixed

- `CLAUDE.md`'s MCP Tools list and `docs/COMMANDS_TABLE.md` were missing 5 fully-implemented, registered MCP tools: `nr_observe_get_config`, `nr_observe_get_cost_per_tool`, `nr_observe_get_turn_analysis`, and `nr_observe_get_git_efficiency` (all present in `COMMANDS_TABLE.md` but absent from `CLAUDE.md`'s summary list), and `nr_observe_get_context_tracking` (missing from both docs, and even from `analytics-tools.ts`'s own header comment). All 5 are now documented in both files.

## 1.4.9 - 2026-07-10

### Added

- **`docs/ADAPTERS.md`** — canonical per-platform reference covering integration mechanism, detection env vars, tool-name mapping, known gaps, and setup steps for all 8 named platform adapters and the generic MCP fallback. Closes out the adapter-correctness series (v1.4.3–v1.4.8): the real behavior was already fixed in code, but was previously undocumented outside source comments and unit tests.

### Fixed

- **`CONTRIBUTING.md`'s "Platform Support" table was itself incorrect** — it claimed a shared `NEW_RELIC_AI_PLATFORM` env var drove auto-detection for Cursor, Windsurf, Zed, Continue.dev, and Amazon Q; in reality only the Kiro and Copilot adapters read that variable, and the other five each use distinct, undocumented env vars in `isSupported()`. Replaced with an accurate summary that points to `docs/ADAPTERS.md`.

### Changed

- `CLAUDE.md` — added a **Platform Adapter Pattern** section (mirroring the existing Metric Tracker Pattern / MCP Tool Registration sections) describing `PlatformAdapter`/`PlatformRegistry` and cross-referencing `docs/ADAPTERS.md`.
- `docs/ARCHITECTURE.md` — added `PlatformRegistry` to the Component Reference table; it was missing despite normalizing every hook-sourced tool name since v1.4.3.
- `README.md` — added `docs/ADAPTERS.md` to the Documentation list and noted under "Works With" that platform coverage isn't uniform (some platforms only observe calls made to Preflight's own MCP tools, not their built-in tools).

## 1.4.8 - 2026-07-09

### Fixed

- Amazon Q Developer CLI adapter: replaced an invented 15-entry tool-name map (only 3 entries were real) with the confirmed 9-tool built-in vocabulary, mapping the 4 with genuine Claude Code equivalents (`fs_read`, `fs_write`, `execute_bash`, `todo_list`) and leaving the rest (`introspect`, `report_issue`, `knowledge`, `thinking`, `use_aws`) unmapped rather than forced.
- `collector-script.ts`: `postToolUse` events no longer hardcode `success: true` — they now read `tool_response.success` when present, fixing a cross-platform bug where failed Kiro and Amazon Q tool calls were silently recorded as successful.
- Amazon Q Developer CLI adapter: `getHookInstallInstructions()` now documents the platform's real, genuine hook mechanism (`preToolUse`/`postToolUse` via the agent config `hooks` field) instead of only covering MCP server registration.

## 1.4.7 - 2026-07-09

### Fixed

- Continue adapter: replaced the entirely invented `CONTINUE_TOOL_MAP` (camelCase names that never matched Continue's real tool vocabulary) with Continue's actual snake_case built-in tool names, confirmed directly from Continue's own source (`core/tools/builtIn.ts`). Removed the incorrect `deleteFile: 'Delete'` mapping — Continue has no delete/remove built-in tool at all.
- Continue adapter: corrected `getHookInstallInstructions()` to honestly state that Continue's native agent has no PreToolUse/PostToolUse-style hook mechanism, describe the real (non-deprecated) `.continue/mcpServers/*.yaml` MCP config format, and note that the upstream `continuedev/continue` repository is no longer actively maintained.

## 1.4.6 - 2026-07-10

### Fixed

- **`ZedAdapter`'s tool-name map used invented tool names that don't match Zed's real built-in agent vocabulary** — `open_file`, `create_file`, `execute_command`, `search_files`, `find_in_files`, `search_in_file`, `run_command`, and `list_files` are not real Zed tool names (confirmed via https://zed.dev/docs/ai/tools.html). `ZED_TOOL_MAP` now covers Zed's confirmed real built-in tools (`read_file`, `find_path`, `grep`, `list_directory`, `fetch`, `search_web`, `edit_file`, `write_file`, `delete_path`, `terminal`, `spawn_agent`, `skill`).
- **`ZedAdapter`'s setup instructions and `initialize()` comment described a nonexistent capture mechanism** — both claimed built-in tool calls "arrive via stdio" automatically; no such mechanism exists. Unlike the Kiro/Cursor/Windsurf fixes, Zed's native agent genuinely has no hook/callback system to document instead (confirmed: no "Hooks" page exists anywhere in Zed's documentation). Instructions now accurately state that Preflight can only observe calls made to its own MCP tools in Zed, and that full tool-call observability requires running an already-supported platform (e.g. Claude Code) as a Zed External Agent instead.

## 1.4.5 - 2026-07-09

### Fixed

- **Windsurf hook events were silently dropped** — `preflight-collector` only recognized `hook_event_name` (Claude Code/Kiro/Cursor's event-name field). Windsurf's real Cascade Hooks system (`.windsurf/hooks.json`, confirmed via https://docs.windsurf.com/windsurf/cascade/hooks) sends the event name as `agent_action_name` instead, with all event data nested under a `tool_info` object rather than flat fields — so every Windsurf hook event fell through to a silent no-op. The collector now recognizes and correctly parses `pre_read_code`/`post_read_code`, `pre_write_code`/`post_write_code`, `pre_run_command`/`post_run_command`, and `pre_mcp_tool_use`/`post_mcp_tool_use`.
- **`WindsurfAdapter`'s setup instructions and `initialize()` comment described a nonexistent integration** — both claimed built-in tool calls (file edits, terminal) were captured via "extension API or file watcher events"; no such mechanism exists anywhere in this codebase. Instructions now document the real `.windsurf/hooks.json` Cascade Hooks setup.

## 1.4.4 - 2026-07-09

### Fixed

- **Cursor hook events were silently dropped** — `preflight-collector` only recognized Claude Code's/Kiro's generic `PreToolUse`/`PostToolUse` hook names. Cursor's real hooks system (`.cursor/hooks.json`) sends a completely different, per-action-type event vocabulary (`beforeShellExecution`/`afterShellExecution`, `beforeMCPExecution`/`afterMCPExecution`, `beforeReadFile`, `afterFileEdit`), so every Cursor hook event fell through to a silent no-op. The collector now recognizes and correctly parses all six events.
- **`CursorAdapter`'s setup instructions and tool-name map described a nonexistent integration** — `getHookInstallInstructions()` and `initialize()`'s comment claimed built-in tool calls (file edits, terminal) were captured via "a file watcher or Cursor extension"; no such mechanism exists anywhere in this codebase. Instructions now document the real `.cursor/hooks.json` setup, and `CURSOR_TOOL_MAP` now covers Cursor's confirmed generic `preToolUse`/`postToolUse` tool-name vocabulary (`Shell`, `Task`, `Read`, `Write`) alongside its existing built-in-action-name entries.

## 1.4.3 - 2026-07-09

### Fixed

- **Kiro hook events were silently dropped** — `preflight-collector` matched Claude Code's exact PascalCase hook event names (`PreToolUse`); Kiro sends lower-camelCase (`preToolUse`) per its own docs, so every Kiro hook event fell through to a silent no-op — nothing was written to the buffer, but the collector still exited 0. The event-name check is now case-insensitive. (#84)
- **Hook-sourced tool names were never normalized for any platform** — `PlatformAdapter.normalizeToolCall()` and `PlatformRegistry` were fully implemented and tested but never actually called from the running hook pipeline; every platform's tool names passed through to trackers and the dashboard unmapped. Added `PlatformAdapter.mapToolName()` and wired it into `HookEventProcessor`, and corrected Kiro's tool-name map with its documented aliases (`read`/`write`/`shell`/`aws`).

### Added

- **`preflight doctor --platform <name>`** — the "Hooks wired" check previously only validated Claude Code's `settings.json` and stayed green regardless of whether a non-Claude-Code platform's hooks actually worked. Passing `--platform kiro` (or any other registered platform name) now skips the Claude-Code-specific check in favor of an explicit reminder to verify that platform's own hook/MCP config and to confirm events land in `~/.newrelic-preflight/buffer-*.jsonl`.

## 1.4.2 - 2026-07-09

### Added

- **`preflight local` command** — lists every `--local` dashboard process preflight has launched (not just whichever one currently owns the dashboard port), and `preflight local --clean` offers to kill the ones that lost the port race and have been running headless ever since. Every `--local` process now registers itself in a small per-PID registry at startup regardless of port outcome; dead entries (from a process that didn't shut down cleanly) are garbage-collected automatically every 5 minutes by whichever process owns the dashboard. `preflight doctor` gained a matching "Local instances" check that reports idle processes and points at `preflight local --clean`.

## 1.4.1 - 2026-07-08

### Fixed

- **`preflight update` could report a restart succeeded when it hadn't** — both restart paths (the macOS launchd daemon and an ad-hoc `--local` process) declared success as soon as the restart _action_ didn't throw (`launchctl load` returning success, or the respawned process not throwing synchronously), without checking that the dashboard actually came back up. A daemon that crashed immediately after a "successful" `launchctl load` — for example due to a macOS Full Disk Access restriction — would print a false "restarted" message while a stale process kept serving the old version. `update` now polls the dashboard's health endpoint for a healthy response reporting the freshly-built version before declaring success, and falls back to checking for an ad-hoc process if the daemon restart can't be verified.

## 1.4.0 - 2026-07-08

### Added

- **`preflight update` offers to restart stale dashboard/daemon processes** — after a successful `git pull` + rebuild, `--local` now writes a small PID file (`local-dashboard.pid`: pid/argv/cwd) the moment it wins the dashboard port bind, giving `update` a reliable way to find its own dashboard process instead of a running instance silently continuing to serve the old cached version. If the macOS launchd dashboard daemon is installed, it's restarted automatically (no prompt). Otherwise, if a live ad-hoc `--local` process is found, `update` prompts (default yes) to restart it — killing it gracefully and respawning it detached with its original arguments. `--stdio` (Claude Code) sessions are never touched; they keep the existing "restart Claude Code" guidance.

## 1.3.1 - 2026-07-08

### Fixed

- **Dashboard 403 on Windows** — the static file handler's root-containment check only recognized `/` as a path separator, so every static asset request (including `index.html`) was rejected on Windows, where `resolve()`/`join()` produce backslash-joined paths. Added a platform-separator fallback alongside the existing literal `/` check.
- **Hook collector silently dropped all session data on Windows** — the hook collector read stdin via the POSIX-only `/dev/stdin` device path, which doesn't exist on Windows, so every `PreToolUse`/`PostToolUse` hook failed silently and the Sessions tab stayed empty with no indication of failure. Windows now reads stdin via its file descriptor directly instead.

---

## 1.3.0 - 2026-07-08

### Added

- **Prompt cache health** — `CostTracker` now aggregates a `cacheHitRate` ratio and `totalCacheSavingsUsd` from `cache_read_tokens`/`cache_creation_tokens` on every token report, and emits `ai.cost.tokens_cache_creation` and `ai.cost.cache_savings_usd` metrics. The new `nr_observe_get_prompt_cache_health` MCP tool returns a status tier (`excellent`/`can_improve`/`needs_attention`/`no_cache_activity`), hit rate percentage, total savings, and a concrete recommendation naming the actual percentage.
- **Weekly cache hit rate trend** — `TrendAnalyzer` computes `weeklyCacheHitRateTrend` across sessions (omitting the current, still-in-progress week and any week with no cache activity), surfaced via the `TRENDS` tool.
- **`CacheHealthPanel` on the Today dashboard view** — shows the current session's cache hit rate with a status pill, total savings, a week-over-week delta chip (↑/↓ _N_ pts vs. last week), and the same concrete recommendation text as the MCP tool. Backed by a new `GET /api/cache-health` route.
- `tokensCacheRead`, `tokensCacheCreation`, and `cacheSavingsUsd` are now persisted in `FullSessionSummary` (old session files without these fields default to `0`).

## 1.2.0 - 2026-07-08

### Added

- **Smithery MCP registry support** — added `smithery.yaml` at the repo root so Preflight can be discovered and installed via the [Smithery](https://smithery.ai) registry. Configures `npx -y @newrelic/preflight@latest --stdio` with a UI for `licenseKey`, `accountId`, `developer`, and `mode` (`cloud`/`local`).
- **`nr_observe_install_hooks` MCP tool** — since Smithery only wires up the MCP server and doesn't touch `~/.claude/settings.json`, this tool lets users finish setup from within a Claude Code chat session by writing the `PreToolUse`/`PostToolUse` monitoring hooks headlessly (no TTY required). A Claude Code restart is still needed to activate monitoring.
- **`nr_observe_health` reports hook status** — the health check now includes `hooks_installed` and `setup_required` booleans, so an AI tool can detect an incomplete setup (e.g. after a Smithery install) and prompt the user to call `nr_observe_install_hooks`.

---

## 1.1.1 - 2026-07-07

### Fixed

- **License key region routing for unrecognized prefixes** — Preflight no longer throws an error when a New Relic license key has a region prefix that isn't in its built-in lookup table (e.g. `ca06...NRAL`). Instead, it logs a warning and falls back to the US region. This prevents a startup crash for users whose account was provisioned in a newly launched or unsupported region. Users who need explicit region routing can set `collectorHost` in their config to override the default.

---

## 1.1.0 - 2026-07-03

### Added

- **Amazon Kiro platform adapter** — Preflight now detects and normalizes tool calls from [Amazon Kiro](https://kiro.dev), AWS's agentic, MCP-native IDE. Kiro sessions are automatically detected via environment variables (`KIRO_SESSION_ID`, `KIRO_IDE`, `MCP_CLIENT=kiro`, or `NEW_RELIC_AI_PLATFORM=kiro`) and all standard Kiro tool names are mapped to the normalized Preflight vocabulary. Install instructions are included in `preflight install` output. **Note:** tool-name mappings are best-effort pending validation against a live Kiro install — unmapped tools record as `Unknown` with the original tool name preserved in telemetry.

---

## 1.0.10 - 2026-07-03

### Fixed

- **WSL2 + fish shell session tracking** — the hook collector now walks `/proc/<pid>/stat` to find ancestor PIDs (up to 5 levels deep), so the MCP server can match a hook event to its session even when intermediate shell processes (e.g. a fish shell started by WSL2) sit between Claude Code and the collector. On macOS and Windows the behaviour is unchanged.
- **Version reporting when installed as a symlink** — `preflight --version` now resolves symlinks before locating `package.json`, fixing cases where the binary is installed via `npm link` or a package manager that places a symlink in a `bin/` directory separate from the package root.
- **`preflight doctor` false alarm for custom hook wrappers** — when a hook event type (e.g. `PostToolUse`) has a hook command that is not the official preflight collector, the doctor check now reports a **warning** rather than a failure, since the user may be wrapping `preflight-collector` in a custom script. A hook event type with no command at all still reports as a failure.

---

## 1.0.9 - 2026-07-02

### Changed

- **Pricing tables updated to 2026-07-01** — cost calculations now reflect current vendor rates:
  - **New models added:** `claude-fable-5`, `claude-sonnet-5` (introductory pricing of $2/$10 through August 31, 2026), `claude-opus-4-8`, `gemini-3.5-flash`, `mistral-medium-latest`
  - **Model alias updated:** the family alias `claude-opus-4` now resolves to `claude-opus-4-8` (previously `claude-opus-4-7`); the older generation entry is retained as a legacy entry for historical cost backfill
  - **Mistral rate corrections:** Mistral Small and Large rates revised to match current public pricing
  - **AWS Bedrock:** added `anthropic.claude-sonnet-5` and `anthropic.claude-opus-4-8` entries

---

## 1.0.8 - 2026-07-02

### Fixed

- **`preflight update` with package manager installs** — when preflight is installed via a package manager (global `npm install -g`, `pnpm add -g`, or a local `npm install` into `node_modules`), running `preflight update` now prints a clear reinstall command instead of failing with a cryptic `not a git repository` error from git
- **`preflight update` divergent branches** — when `git pull` fails (e.g. local commits ahead of remote), the error output now includes a `git fetch origin && git reset --hard origin/<branch>` command (replace `<branch>` with your default branch name) rather than a generic "check the output above" message

### Changed

- New **Improving Your Tool Selection Score** section in `docs/ADVANCED.md` — explains what triggers each of the three tool selection penalties (redundant reads, repeated failures, unused large outputs) and gives concrete prompt-writing tips to avoid them. Cross-referenced from the `nr_observe_get_tool_selection_score` entry in `docs/COMMANDS_TABLE.md`.

---

## 1.0.7 - 2026-07-01

### Added

- **`preflight uninstall --yes`** — skips the interactive confirmation prompt for scripted and CI use
- **`preflight uninstall --daemon`** — removes only the background dashboard daemon (plist + `launchctl unload`) without touching hooks, MCP config, schedule, or session history
- `preflight uninstall` now prints a full summary of exactly what will change before prompting — which hooks files, MCP config files, schedule plist, and daemon plist will be touched, with exact paths

### Changed

- Background dashboard daemon installation during `preflight setup` is now **opt-in** (`[y/N]`) rather than opt-out (`[Y/n]`). The daemon is a persistent `launchd` service and should require explicit consent to install. Existing installations are unaffected — only new setups or re-runs of `preflight setup` are impacted.
- `preflight doctor` now reports a missing daemon as a **warning** (exit code 2) rather than a **failure** (exit code 1). The daemon is optional; the MCP server functions fully without it. Scripts that previously tested `[ $? -eq 1 ]` to detect a missing daemon should be updated to check for exit code 2.

### Fixed

**`preflight uninstall`**

- Exit code is now 1 when uninstall is cancelled (non-interactive stdin or user answers `n`) or when any removal step fails — previously the process could exit 0 despite making no changes
- Non-interactive stdin (CI pipelines, `echo "" | preflight uninstall`) now cancels cleanly and exits 1 rather than hanging indefinitely waiting for confirmation input
- When one removal step fails (e.g. a permissions error on the schedule plist), the remaining steps (hooks, MCP config) still complete in the same run — previously a single failure stopped all subsequent steps
- The restart prompt (`"Restart Claude Code for changes to take effect"`) is now suppressed on a partial failure; the message distinguishes between a fully successful uninstall and an incomplete one
- WSL installations now clean both the Linux-side and Windows-side settings files in a single `preflight uninstall` run, rather than silently skipping the Windows-side path
- If a plist file cannot be deleted after the launchd job is removed (e.g. wrong permissions on the plist), the uninstall continues rather than getting stuck in a retry loop. The launchd job is already inactive at this point, so the orphaned file is harmless; its path is included in the warning log (`~/.newrelic-preflight/` or `launchctl` output) so it can be removed manually if desired.
- When a plist file disappears between the status check and the removal call (race window during interactive confirmation), `preflight uninstall` now prints an "already absent" message rather than silently producing no output
- Corrupt or unreadable settings files (`settings.json`, `.mcp.json`) are now diagnosed and reported rather than silently ignored
- The saved platform target record is cleared after a fully successful config removal and retained when the uninstall is incomplete, ensuring retry attempts continue targeting the right settings paths

**`preflight doctor`**

- NR endpoint reachability check is now correctly skipped when `licenseKey` is not configured, with an explanation in the output — previously it attempted a network request and reported a connection failure that had nothing to do with the network
- Storage path check now uses the env-var-resolved path (`NEW_RELIC_AI_MCP_STORAGE_PATH`) rather than the raw config file value, so it tests the same directory the running MCP server actually writes to
- Hooks check handles partially unparseable settings files: hooks found in valid files are reported as passing, and malformed files are surfaced as a separate warning, rather than treating any parse error as proof that no hooks are installed
- NR reachability check is now suppressed when no config file exists (first-time setup), preventing a spurious "NR unreachable" failure from appearing alongside the expected "no config file" warning
- Unreadable plist files (e.g. wrong permissions) are now reported as "unreadable" rather than "not installed", giving a more accurate diagnosis and a correct fix command
- XML entity sequences (e.g. `&amp;`, `&lt;`) in plist `PATH` values are now correctly decoded before checking for a node binary — paths with special characters were previously always reported as missing
- Daemon node-path check now probes for an actual executable `node` binary in each plist `PATH` directory; a non-executable `node` file is called out separately with its own fix advice rather than being reported the same as a missing binary. Also checks for `nodejs` as an alternate binary name (used on Debian/Ubuntu)
- Broken node symlinks in plist `PATH` dirs (dangling after a node upgrade) are now correctly identified as non-executable candidates rather than silently treated as missing entries

**Setup and daemon**

- Node binary path injected into daemon and schedule plists is now resolved by probing executables in `PATH` rather than using `dirname(process.execPath)`. Version managers (Homebrew, nvm, volta) place node at stable symlink directories that survive upgrades — the previous approach resolved to versioned Cellar paths that break after `brew upgrade node`. Re-run `preflight setup` to apply this to an existing installation.
- Dashboard daemon plist now includes `ThrottleInterval: 300` to prevent rapid crash-restart loops from filling the daemon log
- `preflight setup` no longer hangs when run in a non-interactive environment (e.g. piped stdin); it exits cleanly with an informational message

---

## 1.0.6 - 2026-06-30

### Added

- `preflight doctor` — a new CLI subcommand that runs six diagnostic checks and prints a summary with actionable fix commands. Checks: config file valid, dashboard daemon installed (macOS), daemon node path in plist PATH, PreToolUse/PostToolUse hooks wired, storage directory writable, New Relic endpoint reachable. Exit code 0 = all clear, 1 = at least one failure, 2 = warnings only. WSL installs check both the Linux-side and Windows-side settings paths.
- Configuration load errors at startup now append `Run 'preflight doctor' to diagnose.` to guide users to the new subcommand.
- **Settings → System Health panel** — a new card at the top of the Settings page that runs the same six diagnostic checks via `GET /api/diagnostics` and surfaces any failures or warnings with copy-able fix commands. Auto-refreshes every 60 seconds. Collapses to a green "System healthy" indicator when everything is passing.

### Changed

- Empty-state copy for the Tool Selection and Model Usage panels now reads "Start a Claude Code session to begin scoring / to see model cost breakdown. Resets when the process restarts." — clearer than the previous generic "after tool calls arrive" wording.

---

## 1.0.5 - 2026-06-29

### Added

- Dashboard sidebar footer now shows the installed version number, a link to the GitHub repository, and an amber "Update available" nudge when a newer version is published on npm. The npm registry check runs once at server startup in the background and never blocks the dashboard.
- `PRIVACY.md` — a data collection inventory documenting every field sent to New Relic in cloud mode, who can query it in a shared account, and a pre-cloud checklist. Linked from `README.md` and `SECURITY.md`.

### Fixed

- `highSecurity` mode was not enforced in the hook collector when set via environment variable. The collector was checking `NEW_RELIC_AI_MCP_HIGH_SECURITY` instead of the documented `NEW_RELIC_AI_HIGH_SECURITY`. Users who set the environment variable (rather than the config file) would not have had content recording suppressed in the collector. Both paths now use the same variable name.
- The `com.preflight.dashboard` and `com.preflight.update` launchd daemons crashed with `env: node: No such file or directory` (exit 127) on macOS systems where node is installed via Homebrew, nvm, volta, asdf, or any other version manager that places node outside launchd's minimal default PATH (`/usr/bin:/bin:/usr/sbin:/sbin`). The generated plists now include an `EnvironmentVariables` block that injects the directory of the node binary used during `preflight setup`, making both daemons work regardless of how node was installed. Re-run `preflight setup` to apply this fix to an existing installation.

### Changed

- `SECURITY.md` and `PRIVACY.md` moved to the repository root for discoverability. GitHub surfaces `SECURITY.md` from the root as a security policy link on the repository page.
- Updated `@opentelemetry/*` packages to 0.219.0 / 2.8.0, and dev tooling (eslint, prettier, vite, vitest, recharts, lucide-react, and others) to latest compatible versions.

---

## 1.0.4 - 2026-06-24

### Fixed

- Alert rules copy during setup now correctly locates `examples/local-alert-rules.json` when installed globally via npm. The previous path resolution walked two directories up from the entry point (`dist/index.js`), overshooting the package root; it now walks up until it finds `package.json`, making it robust regardless of entry-point depth.
- WSL install no longer defaults to Windows Claude Code mode for all WSL users. The installer previously wrote hooks to the Windows-side `.claude/settings.json` (with `wsl.exe -e` commands) whenever it detected WSL and a resolvable Windows home directory — which broke users running Linux Claude Code installed via npm inside WSL. The new behaviour: Windows CC mode is only used when explicitly requested via `--windows-cc`, or when a prior Windows CC install is recorded in `~/.newrelic-preflight/config.json`. All other WSL users get standard Linux-path hooks.
- `preflight install` now accepts a `--windows-cc` flag to explicitly opt in to Windows Claude Code mode from WSL, making first-time Windows CC setups straightforward.
- `preflight setup` now prompts WSL users to identify their Claude Code installation (Windows desktop app vs. Linux npm install inside WSL) before writing hooks, eliminating the silent misconfiguration that caused empty hook registries.
- WSL install advisory message is now always shown even when the subsequent `settings.json` read or merge fails, so the `--windows-cc` routing hint reaches the user regardless of install outcome.

---

## 1.0.3 - 2026-06-23

### Added

- Windows (WSL) support: `preflight setup` and `preflight install` now detect when running inside WSL and write hooks and MCP config to the Windows-side Claude Code settings path, so Windows Claude Code users no longer see "0 hooks in registry" or a reduced tool set
- Native Linux install support: setup wizard now shows `preflight --local &` guidance for background dashboard on Linux (previously only macOS got daemon guidance)

### Changed

- README refreshed with local-first framing, logo, demo GIF, and cleaner structure

---

## 1.0.2 - 2026-06-23

### Added

- Always-on background dashboard daemon for macOS (`local` and `both` modes). The setup wizard now offers to install a launchd agent (`com.preflight.dashboard`) that keeps the local dashboard running at `http://127.0.0.1:7777` even when Claude Code is closed. `preflight uninstall` removes it.

### Fixed

- Local dashboard now starts immediately when `--stdio` mode launches with `mode: local` or `mode: both` — no longer requires manually running `preflight --local` after a Claude Code session starts
- Background dashboard daemon correctly survives port contention with active Claude Code sessions and reclaims the dashboard port when sessions end (previously exited immediately on EADDRINUSE)
- Setup wizard daemon upgrade is now atomic — installing over an existing daemon no longer risks leaving the user with no daemon if the reinstall fails
- Session resolution polling loop is now correctly aborted when the MCP server shuts down, preventing orphaned breadcrumb poll timers
- OTel session spans no longer emit a zero-call ghost span with a placeholder session ID to OTLP backends when session ID resolution takes the async path
- `isSyntheticSessionId` now covers the provisional `pending-` prefix, preventing provisional session IDs from appearing in audit records, dashboard live-session lists, or the session history

## 1.0.1 - 2026-06-23

### Security

- Pinned transitive dependency `undici` to ≥ 7.28.0 to address a CVE in proxy cookie handling
- Pinned transitive dependency `hono` to ≥ 4.12.25 to address a CVE in header parsing
- Pinned transitive dependency `js-yaml` to ≥ 4.2.0 to address unsafe YAML load
- Pinned transitive dependency `@opentelemetry/core` to ≥ 2.8.0 to address prototype pollution
- Fixed polynomial ReDoS risk in `normalizeDeveloperName()` by splitting alternating regex into two sequential anchored calls (CodeQL `js/polynomial-redos`)
- Fixed incomplete shell string escaping in hook path generation — backslashes are now escaped before double-quotes (CodeQL `js/incomplete-sanitization`)
- Added explicit null-byte and path-traversal component guard in the static file handler (CodeQL `js/path-injection`)
- Added MIME extension allow-list gate in the static file handler to limit `readFile()` to known web-asset types (CodeQL `js/path-injection`)

## 1.0.0 - 2026-06-23

### Added

- Initial public release
