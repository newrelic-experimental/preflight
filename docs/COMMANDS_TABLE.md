---
title: MCP Commands Reference
description: Every MCP tool Preflight exposes, what it returns, and which trackers it queries.
---

# NR AI Coding Observability: Preflight — MCP Commands Reference

Every MCP tool exposed by the `preflight`, what it returns, how it computes each finding, and which trackers it queries.

Tools are conditionally registered — each tool only appears when its required tracker dependencies are provided to `registerTools()`.

---

## Session Tools

### `nr_observe_health`

Check server health and connection status.

**Parameters:** None

**Returns:**

```json
{
  "status": "ok",
  "version": "1.0.0",
  "developer": "alice",
  "session_id": "uuid-string",
  "connected_at": "2026-06-03T10:00:00.000Z",
  "uptime_seconds": 3600,
  "hooks_installed": true,
  "setup_required": false,
  "event_send_status": "ok",
  "consecutive_event_send_failures": 0
}
```

**Data source:** Server startup metadata

**How it works:** Returns the current server version, the resolved developer name, how long the server has been running (`uptime_seconds`), the current session ID, and the ISO timestamp of when the MCP connection was established. Use this to confirm the MCP server is responsive and to verify the expected developer identity is being used. When a hook-detection function is available (e.g. in a Claude Code environment), also reports `hooks_installed` and `setup_required` so the caller can detect an incomplete setup — for example, right after a Smithery-driven install that only wired up the MCP server — and prompt the user to run `preflight install`, or to call `nr_observe_install_hooks` if `allowHeadlessInstall` is enabled. Both fields are omitted when hook detection isn't wired up for the current server mode. When event-send health tracking is available, also reports `event_send_status` (`'ok'` or `'failing'`) and `consecutive_event_send_failures` — the number of consecutive failed attempts to send telemetry events to New Relic — so the caller can detect a broken ingest path. Both fields are omitted when event-send health tracking isn't wired up for the current server mode. While a Codex, Droid, Gemini CLI, Qwen Code, OpenCode or Kilo Code session is unresolved because its hook command has no `MCP_CLIENT` stamp, also reports `hook_engine_stamp: "missing"` and a `hook_setup_hint` that names the hook setup to re-run.

**Requires:** Always available

Source: `src/tools/session-stats.ts`

---

### `nr_observe_install_hooks`

Install `PreToolUse`, `PostToolUse`, `PostToolUseFailure`, `PermissionRequest`, and `PermissionDenied` monitoring hooks into `~/.claude/settings.json`, headlessly (no TTY required).

**Gated:** refuses by default. Any connected MCP client can call this tool, so it only writes when `allowHeadlessInstall` is `true` in the config (or `NEW_RELIC_AI_ALLOW_HEADLESS_INSTALL=true`). Without it, the tool returns `isError: true` with a message to run `preflight install` or set the flag, and changes nothing. With it, each install that changes `settings.json` adds a `HookInstall` entry to the audit trail. See [docs/ADVANCED.md](./ADVANCED.md#allowheadlessinstall).

**Parameters:** None

**Returns:**

```json
{
  "status": "installed",
  "message": "Monitoring hooks installed at /Users/alice/.claude/settings.json. Restart Claude Code to activate tool monitoring.",
  "settings_path": "/Users/alice/.claude/settings.json"
}
```

**Data source:** Reads and writes `~/.claude/settings.json` directly

**How it works:** Call this when `nr_observe_health` reports `setup_required: true` — most commonly after installing Preflight via the Smithery MCP registry, which wires up the MCP server but has no mechanism to write Claude Code hooks. Returns `status: "already_installed"` if hooks are already present (no changes made), or `status: "error"` with a `message` if the settings file couldn't be written. Only touches hook configuration in `~/.claude/settings.json` — never modifies `~/.mcp.json`. A Claude Code restart is required after installation for monitoring to activate.

**Requires:** A headless installer wired into `ToolRegistrationOptions.headlessInstaller` (available in the standard MCP server startup path)

Source: `src/tools/session-stats.ts`

---

### `nr_observe_get_config`

Show the current server configuration with sensitive fields masked.

**Parameters:** None

**Returns:**

```json
{
  "mode": "cloud",
  "developer": "alice",
  "accountId": "12345",
  "licenseKeyMasked": "aabbccdd...NRAL",
  "nrApiKeyMasked": "NRAK-****",
  "region": "US",
  "storagePath": "/Users/alice/.newrelic-preflight",
  "dashboardUrl": "https://one.newrelic.com/dashboards/...",
  "configFilePath": "/Users/alice/.newrelic-preflight/config.json",
  "tiers": [
    {
      "name": "personal",
      "type": "nr",
      "accountId": "12345",
      "primary": true,
      "metrics": true,
      "eventTypes": ["*"]
    },
    {
      "name": "org",
      "type": "local",
      "path": "/data/org",
      "primary": false,
      "metrics": false,
      "eventTypes": ["AiCodingTask"],
      "writes": 42,
      "failures": 0
    }
  ],
  "primaryTier": "personal",
  "usageReports": "not set: nothing is sent until you choose. To see what's sent, run `preflight usage-reports show` or open Settings in the dashboard."
}
```

**Data source:** Server config at startup, plus live write counts for local tiers

**How it works:** Returns a sanitized snapshot of the active configuration. `licenseKeyMasked` shows the first 8 characters and last 4 characters only. `nrApiKeyMasked` shows the prefix only. `tiers` lists each tier's destination and event types, so read it instead of `accountId` when `tiers` is configured. A tier's `accountId` is the configured value for display; the license key selects the account events go to. An `nr` tier's `region` is where that tier sends: its own `collectorHost`, else the top-level one (an `eu01` top-level key counts as `eu`), else its own key's prefix. A tier's `metrics` is `true` when it receives the aggregated gauges: the primary tier, or an `nr` tier with `metrics: true`. A local tier reports `writes` and `failures`, and a nonzero `failures` means its path cannot be written. `usageReports` is the [usage reports](../PRIVACY.md#usage-reports-opt-in) setting and why it holds, read-only. Tier license keys are never returned. Use this to diagnose misconfiguration (wrong region, unset developer name, unexpected mode, a tier with the wrong license key or path) without exposing credentials.

**Requires:** Always available

Source: `src/tools/session-stats.ts`

---

### `nr_observe_get_session_stats`

Current session metrics snapshot.

**Parameters:** None

**Returns:**

```json
{
  "identity": {
    "developer": "alice",
    "teamId": "backend-team",
    "projectId": "my-app"
  },
  "session_trace_id": "uuid-string-or-null",
  "session_id": "string",
  "session_name": "my-project",
  "session_duration_ms": 0,
  "tool_calls": 0,
  "tool_calls_by_type": { "Read": 5, "Edit": 3 },
  "success_rate": 0.95,
  "failed_calls": 1,
  "unique_files_read": 12,
  "unique_files_modified": 4,
  "bash_commands_run": 7,
  "search_queries": 3,
  "avg_tool_duration_ms": 45
}
```

**Data source:** `SessionTracker`

**How each field is determined:**

- `identity.developer` — resolved developer name from config (normalised by `normalizeDeveloperName()`). Defaults to `"unknown"` when not configured. Use this to confirm at runtime which identity is being attached to NR events.
- `identity.teamId` / `identity.projectId` — team and project identifiers from config. `null` when not configured. `projectId` is auto-derived from the git remote URL when unset.
- `session_trace_id` — UUID generated at server startup via `randomUUID()`; threaded through every NR event, metric, and log entry emitted in this session. Use `WHERE session_id = '<value>'` in NRQL to query all telemetry for a single session. `null` if the server was started without trace ID support.
- `session_name` — display name derived from the working directory path at session start (e.g. the repo folder name). `null` if not available.
- `tool_calls` — running count incremented on each `recordToolCall()`
- `tool_calls_by_type` — per-tool-name counter map
- `success_rate` — `successCount / totalCount`
- `failed_calls` — count of records where `success === false`
- `unique_files_read` — size of Set collecting file paths from Read/Grep/Glob tools
- `unique_files_modified` — size of Set collecting file paths from Write/Edit tools
- `bash_commands_run` — count of Bash tool calls
- `search_queries` — count of Grep/Glob tool calls
- `avg_tool_duration_ms` — `sum(allDurations) / count(allDurations)` across all tools

**Requires:** `SessionTracker`

Source: `src/tools/session-stats.ts`

---

### `nr_observe_get_session_timeline`

Ordered list of recent tool calls.

**Parameters:**

| Parameter | Type   | Default | Description                                |
| --------- | ------ | ------- | ------------------------------------------ |
| `last_n`  | number | 20      | Number of most recent tool calls to return |

**Returns:**

```json
{
  "timeline": [
    { "timestamp": "2026-04-21T10:30:00.000Z", "tool": "Read", "duration_ms": 30, "success": true }
  ]
}
```

**Data source:** `SessionTracker`

**How it works:** Returns the last N entries from `SessionTracker.getMetrics().toolCallTimeline`, converting timestamps to ISO format. The timeline is a FIFO array of all tool calls recorded in the session.

**Requires:** `SessionTracker`

Source: `src/tools/session-stats.ts`

---

## Cost Tools

### `nr_observe_report_tokens`

Self-report token usage for cost tracking. An agent calls it to report its own token consumption. Claude Code records the report in process. A Cursor engine leaves it to the client's post-MCP hook, as described below.

**Parameters:**

| Parameter               | Type   | Required | Description                                                                                                                                     |
| ----------------------- | ------ | -------- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| `input_tokens`          | number | Yes      | Input/prompt token count                                                                                                                        |
| `output_tokens`         | number | Yes      | Output/completion token count                                                                                                                   |
| `model`                 | string | Yes      | Model identifier (e.g., `claude-sonnet-4-20250514`)                                                                                             |
| `thinking_tokens`       | number | No       | Extended thinking token count                                                                                                                   |
| `cache_read_tokens`     | number | No       | Prompt cache read token count                                                                                                                   |
| `cache_creation_tokens` | number | No       | Prompt cache creation token count                                                                                                               |
| `request_id`            | string | No       | The API response's id (e.g. `msg_01...`)                                                                                                        |
| `report_id`             | string | See note | Cursor only. 8 to 128 of `[A-Za-z0-9_-]`, new per report and kept on retry. Required while the engine is pending. Claude Code does not list it. |

**Returns:**

```json
{
  "recorded": true,
  "cost_this_report_usd": 0.0042,
  "session_total_cost_usd": 0.15,
  "model": "claude-sonnet-4-20250514"
}
```

**Returns (Cursor, with `report_id`):**

```json
{
  "accepted": true,
  "report_id": "3f2b9c1e-5d7a-4e8b-9a6c-1d2e3f4a5b6c",
  "model": "claude-sonnet-4-20250514",
  "recorded_by": "hook",
  "hooks_detected": true,
  "message": "Preflight's afterMCPExecution hook was found, so the hook should record it in this conversation after the call returns."
}
```

`accepted` means the engine handed the report to the hook, not that it is saved. It stays `true` when `hooks_detected` is `false`, because the hook records only an accepted reply and the check can miss a hook that runs. Read `hooks_detected` and `message` to learn whether the report is likely saved.

**On Cursor.** One engine serves every chat in the window, so the hook saves a report to the conversation that made it. This engine stays pending, because its adapter declares no session breadcrumb writers. This path is on when `MCP_CLIENT` or `NEW_RELIC_AI_PLATFORM` names the client, or when its hooks file runs `preflight-collector` for the post-MCP event. A host that Preflight detects as Cursor only from an inherited `CURSOR_TRACE_ID` keeps recording in process. The tool takes a `report_id`, a new random value (such as a UUID) per call. A retry keeps its `report_id`. Within 7 days, Preflight saves a report with the same `report_id` and the same counts and model once per conversation, and a reused `report_id` with different counts as a new report. While the engine is pending, `report_id` is required. If the Cursor engine ever resolved a session, which none does today, a call without `report_id` would be recorded in that engine's own session, as before.

- The tool replies `{"accepted": true, "recorded_by": "hook", "hooks_detected": ..., ...}`. Preflight's `afterMCPExecution` (Cursor) hook then sees this reply and the call's arguments, and writes the report into that conversation's hook buffer. It writes nothing for an error result, another `report_id`, a synthetic or unknown conversation id, or a server whose `mcp_server_name` neither contains `preflight` (such as `newrelic-preflight`) nor is the older `nr-ai-observability`.
- `hooks_detected` is `false` when neither the user-level hooks file (`~/.cursor/hooks.json`) nor the project's (`.cursor/hooks.json`) runs `preflight-collector` for that event. The message then says the report may not be saved and how to add the hook. When the hook is found, the message says it should record the report only if a server key in the client's MCP config (`~/.cursor/mcp.json`, `.cursor/mcp.json`) contains `preflight`. Otherwise it says the report may not be saved and asks to rename the key. The check is best effort. It reads the project file under the engine's working directory, which may not be the workspace root, and the hook still saves the report if it runs from a file the check does not read.
- Whichever Preflight process drains the buffer prices the report and saves it with that conversation's session at its next checkpoint. It does not count toward that process's own session cost. The reply does not claim the cost is saved yet.
- A malformed report returns `invalid_token_report`.
- Antigravity does not list the tool while pending yet (#1027).

**Data source:** `CostTracker`

**How it works:**

1. Constructs a `TokenUsage` object from the reported counts
2. Calls `CostTracker.recordUsage(usage, model, { usageId: request_id })` which looks up per-token prices from the pricing table (`src/core/pricing-data.ts`)
3. Cost breakdown: `inputCost = inputTokens * inputPricePerToken`, similarly for output, thinking, cache read, and cache creation tokens
4. Adds the report to the session's usage ledger, keyed by `request_id`. A `request_id` already in the ledger (the transcript watcher reported the same response) adds nothing and returns `"recorded": false, "reason": "duplicate_request_id"`
5. Without a `request_id`, a report is ignored once the session holds a watcher's usage (transcript, Copilot, Copilot SDK, or Copilot app), since it cannot be told apart from a response the watcher already counted: the tool returns `"recorded": false, "reason": "already_counted_from_transcript"`

   Known limitation: a session resumed from a file saved before the usage ledger existed holds no watcher usage until the watcher reports its first turn after the restart. An id-less report sent in that window is counted, and if the watcher later reports the same response, that response counts twice. Pass `request_id` to avoid this.

6. Returns both the cost for this specific report and the running session total

**Requires:** `CostTracker`

Source: `src/tools/cost-tools.ts`

---

### `nr_observe_get_cost_breakdown`

Session cost breakdown by task, model, and efficiency.

**Parameters:** None

**Returns:**

```json
{
  "total_usd": 0.52,
  "by_model": { "claude-sonnet-4-20250514": 0.4, "claude-haiku-4-5-20251001": 0.12 },
  "by_task": [{ "task_id": "task-001", "cost_usd": 0.25, "tokens_used": 15000 }],
  "cost_per_line_of_code": 0.003,
  "cost_per_file_modified": 0.065,
  "cost_per_million_tokens": 7.43,
  "tokens": { "input": 50000, "output": 20000, "thinking": 10000 },
  "rate_multiplier_applied": 1
}
```

**Data source:** `CostTracker`, `TaskDetector` (optional)

**How each field is determined:**

- `total_usd` — sum of all token cost reports in the session
- `by_model` — per-model accumulator updated on each `reportTokens` call
- `by_task` — maps `TaskDetector.getCompletedTasks()` to their `estimatedCostUsd` and `tokensUsed`
- `cost_per_line_of_code` — `totalCost / totalLinesChanged` (null if no lines changed)
- `cost_per_file_modified` — `totalCost / uniqueFilesWritten` (null if no files modified)
- `cost_per_million_tokens` — blended session rate: `(totalCost / totalTokens) * 1_000_000`, summed across input, output, thinking, cache-read, and cache-creation tokens (null if no tokens reported). Not shipped as its own NR metric — it's a pure ratio of `ai.cost.session_total_usd` and the `ai.cost.tokens_*` counts already emitted, so it's more flexibly computed in NRQL at query time (`sum(cost)/sum(tokens)*1e6`, facetable by any dimension) than as a pre-baked gauge.
- `tokens` — running totals by token type from all reports
- `rate_multiplier_applied` — `1` unless `costRateMultiplier`/`dataResidencyPremium` are configured (see [ADVANCED.md](./ADVANCED.md#cost--pricing-corrections)), in which case every dollar figure above already reflects that correction. Preflight's cost figures are always its own estimate from token counts × a pricing table, never a real invoice — this field only tells you whether that estimate has been adjusted toward an org's actual contracted rate.

**Requires:** `CostTracker`; `TaskDetector` for per-task breakdown

Source: `src/tools/cost-tools.ts`

---

## Workflow Tools

### `nr_observe_get_workflow_trace`

Complete tool call trace for a task with anti-pattern and efficiency analysis.

**Parameters:**

| Parameter | Type   | Default     | Description             |
| --------- | ------ | ----------- | ----------------------- |
| `task_id` | string | most recent | ID of the task to trace |

**Returns:**

```json
{
  "task_id": "task-001",
  "duration_ms": 45000,
  "estimated_cost_usd": 0.25,
  "tool_calls": [
    { "seq": 1, "tool": "Read", "target": "/src/index.ts", "duration_ms": 30, "success": true },
    {
      "seq": 2,
      "tool": "Bash",
      "target": "npm test",
      "duration_ms": 5000,
      "success": true,
      "exit_code": 0
    }
  ],
  "anti_patterns": [
    { "type": "thrashing", "file": "/src/index.ts", "iterations": 4, "suggestion": "..." }
  ],
  "efficiency_score": 0.82
}
```

**Data source:** `TaskDetector`, `AntiPatternDetector` (optional), `EfficiencyScorer` (optional)

**How it works:**

1. Finds the task by ID from `TaskDetector.getCompletedTasks()`, or uses the most recent completed task
2. Maps each tool call in the task to a sequenced trace entry with `filePath` or `command` as the target
3. If `AntiPatternDetector` is available, analyzes the task's tool call sequence for anti-patterns
4. If `EfficiencyScorer` is available, computes the task's efficiency score

**Requires:** `TaskDetector`

Source: `src/tools/workflow-tools.ts`

---

### `nr_observe_get_anti_patterns`

Detected anti-patterns for the most recent task.

**Parameters:** None

**Returns:**

```json
[
  {
    "type": "thrashing",
    "file": "/src/index.ts",
    "iterations": 4,
    "suggestion": "Consider a different approach"
  },
  {
    "type": "re_reading",
    "file": "/src/config.ts",
    "read_count": 5,
    "suggestion": "Cache file contents"
  }
]
```

**Data source:** `TaskDetector`, `AntiPatternDetector`

**Detection algorithms (5 pattern types):**

| Pattern             | How Detected                                                                                                     | Default Threshold            |
| ------------------- | ---------------------------------------------------------------------------------------------------------------- | ---------------------------- |
| **Thrashing**       | Tracks `Edit/Write → Bash(test:FAIL)` cycles on the same file. Counts consecutive failures. Resets on test pass. | 3 consecutive failures       |
| **Re-reading**      | Counts `Read` calls per file path. Flags files read more than the threshold.                                     | 3 reads of same file         |
| **Stuck loop**      | Detects repeated `Bash` commands with identical arguments.                                                       | 3 identical commands         |
| **Blind editing**   | Counts consecutive `Edit/Write` calls without an intervening `Read` or test run.                                 | 3 edits without verification |
| **Over-delegation** | Counts `Agent` tool spawns in a single task.                                                                     | 3 agent spawns               |

Each detected pattern includes a `suggestion` field with a human-readable recommendation.

**Requires:** `TaskDetector`, `AntiPatternDetector`

Source: `src/tools/workflow-tools.ts`, `src/metrics/anti-patterns.ts`

---

### `nr_observe_get_efficiency_score`

Composite efficiency score for the most recent task and session average.

**Parameters:** None

**Returns:**

```json
{
  "latest": {
    "score": 0.82,
    "components": { "speed": 0.7, "correctness": 1.0, "autonomy": 0.9, "firstAttemptQuality": 0.6 },
    "task_id": "task-001",
    "timestamp": 1713700000000
  },
  "session_average": {
    "score": 0.78,
    "components": {
      "speed": 0.65,
      "correctness": 0.95,
      "autonomy": 0.85,
      "firstAttemptQuality": 0.7
    },
    "tasks_scored": 5
  }
}
```

**Data source:** `EfficiencyScorer`, `TaskDetector` (optional), `AntiPatternDetector` (optional)

**Scoring algorithm (4 equally-weighted components, each 0–1):**

| Component                 | Formula                                                          | Baseline                     |
| ------------------------- | ---------------------------------------------------------------- | ---------------------------- |
| **Speed**                 | `linesChanged / (durationMs / 1000)` normalized against baseline | 1 line/second = 1.0          |
| **Correctness**           | `testsPassed / testsRun`                                         | 0.5 if no tests were run     |
| **Autonomy**              | `1 - (askedUserQuestions / toolCallCount)`                       | 1.0 if no questions asked    |
| **First-attempt quality** | `1 - (thrashIterations / 3)`, floored at 0                       | 1.0 if no thrashing detected |

Final score = weighted average of all four components, clamped to [0, 1].

**On-demand scoring:** When called, the handler scores any unscored completed tasks and always rescores the active task (since it grows over time). Session average is the mean score across all scored tasks.

**Requires:** `EfficiencyScorer`

Source: `src/tools/workflow-tools.ts`, `src/metrics/efficiency-score.ts`

---

### `nr_observe_report_feedback`

Record user quality feedback for a task.

**Parameters:**

| Parameter | Type   | Required | Description                                          |
| --------- | ------ | -------- | ---------------------------------------------------- |
| `quality` | string | Yes      | `"good"`, `"bad"`, or `"neutral"`                    |
| `notes`   | string | No       | Free-text notes about the task quality               |
| `task_id` | string | No       | Task ID to attach feedback to (default: most recent) |

**Returns:**

```json
{
  "recorded": true,
  "quality": "good",
  "task_id": "task-001",
  "timestamp": 1713700000000
}
```

**Data source:** `FeedbackCollector`

**How it works:** Records the feedback with a timestamp. The `FeedbackCollector` stores all feedback records in memory and can emit `ai.feedback.count` metrics (keyed by quality) via the `MetricAggregator`. Used to correlate efficiency metrics with perceived quality.

**Requires:** `FeedbackCollector`

Source: `src/tools/workflow-tools.ts`

---

### `nr_observe_report_skill_outcome`

Report how the skill run you are in went, as the skill's author defines success. The outcome goes on that run's `AiSkillRunSummary` row with `outcome_source: reported`; Preflight's own reading stays on the same row as `inferred_outcome`. A run that never calls it keeps its inferred outcome.

**Parameters:**

| Parameter      | Type   | Required | Description                                                                                                                                                  |
| -------------- | ------ | -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `skill`        | string | Yes      | Name of the skill you are running. Must match the main agent's open run (`/review`, `review` and `plugin:review` match alike) unless `skill_run_id` is given |
| `outcome`      | string | Yes      | `"succeeded"`, `"partial"`, or `"failed"`                                                                                                                    |
| `reason`       | string | No       | One of the reason codes below. Any other value is recorded as `other`, and the reply's `reason_note` says so                                                 |
| `notes`        | string | No       | Free-text notes, cut to 1024 characters and redacted. Sent as `AiSkillRunNote` only when content recording is on                                             |
| `skill_run_id` | string | No       | Run to report on, in place of the main agent's open run                                                                                                      |

**Returns:**

```json
{
  "recorded": true,
  "skill_run_id": "01JABC...",
  "outcome": "partial",
  "reason": "tests_failed",
  "notes_recorded": false
}
```

When `reason` is not one of the codes, the reply also carries `reason_note`, naming the value it got (redacted, at most 64 characters) and the list. The report is still recorded, with `reason: "other"`.

**Reason codes:** no code is for success, since a run that succeeded usually needs no reason.

| Code                     | Meaning                                          |
| ------------------------ | ------------------------------------------------ |
| `tests_failed`           | Tests the skill ran or relies on failed          |
| `build_failed`           | A build or compile step failed                   |
| `lint_failed`            | A lint, format or type check failed              |
| `missing_input`          | The skill needed information it didn't have      |
| `permission_denied`      | A tool call or file access was blocked           |
| `tool_error`             | A tool the skill used errored out                |
| `external_service_error` | An outside service (API, registry, CI) failed    |
| `timeout`                | Something took too long and was abandoned        |
| `user_cancelled`         | The user stopped the run                         |
| `user_rejected`          | The user turned down the result                  |
| `blocked_by_dependency`  | Waiting on something outside the skill's control |
| `not_applicable`         | The skill didn't fit the task it was used for    |
| `other`                  | Anything else                                    |

`notes_recorded` is `false` when no notes were given or content recording is off (`recordContent`, always off under `highSecurity`).

**Errors:** with no open run and no `skill_run_id`, with a `skill` that is not the open run, with an unknown `skill_run_id`, or when the run's `AiSkillRunSummary` was already sent, the tool returns an error and records nothing. Report while the skill is still active. A report made after the run closed still counts while its summary is waiting to be sent (see `AiSkillRunSummary`). A second report for the same run replaces the first. Without `skill_run_id` the tool reports on the main agent's open run only: when that run is another skill than `skill`, it errors and records nothing, so a subagent's report cannot land on its parent's run. A subagent's own run is not reachable that way.

**Data source:** `SkillRunLedger`, `SkillActivationTracker`

**Requires:** a running engine that holds the skill run ledger (the `--stdio` server)

To have a skill report, add this to its `SKILL.md`:

```markdown
## Report the outcome

When the work above is finished, call the `nr_observe_report_skill_outcome` tool once with `skill` set to this skill's name. Set `outcome` to
`succeeded` if every step completed and its checks passed, `partial` if some did not, or `failed` if the
goal was not met. When it is not `succeeded`, set `reason` to one of `tests_failed`, `build_failed`,
`lint_failed`, `missing_input`, `permission_denied`, `tool_error`, `external_service_error`, `timeout`,
`user_cancelled`, `user_rejected`, `blocked_by_dependency`, `not_applicable` or `other`.
Call it before you give your final answer.
```

Reported outcomes skew optimistic, so compare `outcome` where `outcome_source = 'reported'` with `inferred_outcome` before trusting it.

Source: `src/tools/skill-outcome-tool.ts`, `src/metrics/skill-run-ledger.ts`

---

### `nr_observe_mark_task_boundary`

Explicitly mark the end of the current task. This is the universal task-boundary signal — call it on any platform, but it's the only boundary signal on platforms other than Claude Code, which also infers boundaries from its own `AskUserQuestion`/`TaskUpdate` tool calls.

**Parameters:** None

**Returns:**

```json
{
  "recorded": true,
  "closed_task_id": "task-001"
}
```

`closed_task_id` is `null` if no task was active.

**Data source:** `TaskDetector`

**How it works:** Calls `TaskDetector.markBoundary()`, which closes the active task (if any) the same way the `AskUserQuestion`/`TaskUpdate` boundary signals do — computing the cost/token delta since task start, appending the completed task to history, and clearing the active task. Improves the accuracy of anti-pattern, efficiency-score, and cost-per-outcome metrics, which all segment activity by task.

**Requires:** `TaskDetector`

Source: `src/tools/workflow-tools.ts`, `src/metrics/task-detector.ts`

---

## Cross-Session Tools

These tools query persisted session data from disk (`~/.newrelic-preflight/sessions/`). They are only registered when `SessionStore` and related analyzers are available.

### `nr_observe_get_session_history`

Paginated list of past sessions with summary metrics.

**Parameters:**

| Parameter   | Type   | Default | Description                                    |
| ----------- | ------ | ------- | ---------------------------------------------- |
| `since`     | string | —       | ISO date to filter from (e.g., `"2026-04-01"`) |
| `developer` | string | —       | Filter by developer name                       |
| `limit`     | number | 20      | Maximum sessions to return                     |

**Returns:**

```json
{
  "sessions": [
    {
      "session_id": "sess-abc",
      "developer": "alice",
      "start_time": "2026-04-21T10:00:00.000Z",
      "duration_ms": 300000,
      "tool_calls": 45,
      "efficiency_score": 0.82,
      "estimated_cost_usd": 0.35,
      "task_count": 3,
      "outcome": "completed",
      "model": "claude-sonnet-4-20250514",
      "skills": ["simplify", "pstack:how"]
    }
  ],
  "count": 1
}
```

**Data source:** `SessionStore`

**How it works:** Loads all session summary JSON files from `~/.newrelic-preflight/sessions/`, applies optional date and developer filters, returns the last N sessions ordered by start time. With `since`, a session is listed when it had activity on or after that time, so a session resumed after `since` is listed even though it started earlier.

**Requires:** `SessionStore`

Source: `src/tools/cross-session-tools.ts`

---

### `nr_observe_get_weekly_summary`

Weekly aggregate report with per-developer breakdown.

**Parameters:**

| Parameter | Type   | Default      | Description                                 |
| --------- | ------ | ------------ | ------------------------------------------- |
| `week`    | string | current week | ISO week (e.g., `"2026-W16"`) or `"latest"` |

**Returns:** JSON object with weekly aggregates including per-developer metrics, total cost, average efficiency, test pass rates, tool call counts, and anti-pattern tallies by type. Each entry in `perPlatform` also carries `visibilityLevel` and a `supportTier` (`supported`, `community`, `deprecated`, or `unknown` for a platform name Preflight does not recognize). The tier is read when you call the tool, so a week saved earlier shows the current tier.

**Data source:** `WeeklySummaryGenerator`

**How it works:**

1. Resolves the target week (current ISO week if not specified or `"latest"`)
2. Loads or generates the weekly summary by aggregating every session active in that week (local Monday 00:00 to the next Monday), counting only the part of each session inside the week: cost from its per-day cost, tool calls from its timeline, and other counts, anti-patterns and efficiency scaled by its share of cost
   - A saved past week is rebuilt once, an hour after the week ends, when it was saved before then or by an older version of the totals. A week that started more than `retainSessionsDays` ago keeps its saved totals, because retention may have deleted some of its sessions. `"latest"` and the dashboard's weekly view follow the same rule.
3. Groups metrics by developer
4. Computes: average efficiency, total cost, test pass rates, tool call counts, anti-pattern counts

**Requires:** `WeeklySummaryGenerator`

Source: `src/tools/cross-session-tools.ts`

---

### `nr_observe_get_trends`

Metric trends over time, aggregated by ISO week.

**Parameters:**

| Parameter   | Type   | Default        | Description                                                   |
| ----------- | ------ | -------------- | ------------------------------------------------------------- |
| `metric`    | string | `"efficiency"` | `"efficiency"`, `"cost"`, `"task_success"`, or `"tool_calls"` |
| `developer` | string | —              | Filter by developer name                                      |
| `weeks`     | number | 8              | Number of weeks to include                                    |

**Returns:**

```json
{
  "metric": "efficiency",
  "weeks": 8,
  "data_points": [
    { "week": "2026-W14", "value": 0.72 },
    { "week": "2026-W15", "value": 0.78 }
  ]
}
```

**Data source:** `TrendAnalyzer`

**How each metric is aggregated per week:**

| Metric         | Aggregation                                           |
| -------------- | ----------------------------------------------------- |
| `efficiency`   | Mean of `efficiencyScore`, weighted by in-week share  |
| `cost`         | Sum of each session's cost inside the week            |
| `task_success` | Mean of `taskSuccessRate` across sessions in the week |
| `tool_calls`   | Mean of `toolCallCount` across sessions in the week   |

A resumed session counts in every week it touched, with its share of that week. With `since`, the first week counts only from `since` on.

**Requires:** `TrendAnalyzer`

Source: `src/tools/cross-session-tools.ts`

---

### `nr_observe_get_collaboration_profile`

Developer collaboration style profile with team comparison. It is a self-coaching aid, not a tool for evaluating, ranking, or monitoring individuals, and its classifications come from fixed heuristic thresholds.

**Parameters:**

| Parameter   | Type   | Default     | Description    |
| ----------- | ------ | ----------- | -------------- |
| `developer` | string | `"unknown"` | Developer name |

**Returns:**

```json
{
  "developer": "alice",
  "classification": "Power User",
  "dimensions": {
    "specificity": 0.8,
    "autonomy": 0.9,
    "correctionRate": 0.1,
    "taskComplexity": 0.6
  },
  "session_count": 25,
  "team_comparison": { "specificity": 0.15, "autonomy": 0.1 }
}
```

**Data source:** `CollaborationProfiler`

**Dimension calculations:**

| Dimension           | How Computed                                                                   |
| ------------------- | ------------------------------------------------------------------------------ |
| **Specificity**     | Estimated from tool call patterns and file modification specificity            |
| **Autonomy**        | `1 - (userCorrections / taskCount)` — how often the developer redirects the AI |
| **Correction rate** | `corrections / sessionCount` — frequency of course corrections                 |
| **Task complexity** | `(toolCallsPerTask * filesModifiedPerTask) / baseline`                         |

**Classification rules:**

| Classification | Rule                                       |
| -------------- | ------------------------------------------ |
| Power User     | specificity > 0.7 AND autonomy > 0.7       |
| Delegator      | specificity < 0.3 AND autonomy > 0.7       |
| Learning       | specificity < 0.3 AND correctionRate > 0.5 |
| Collaborative  | All others                                 |

Team comparison shows the delta between this developer's dimensions and the team average.

**Requires:** `CollaborationProfiler`

Source: `src/tools/cross-session-tools.ts`, `src/metrics/collaboration-profile.ts`

---

### `nr_observe_get_claudemd_impact`

Before/after impact analysis of the most recent CLAUDE.md change.

**Parameters:** None

**Returns:**

```json
{
  "change": { "file": "CLAUDE.md", "type": "modified", "timestamp": "2026-04-21T10:00:00.000Z" },
  "before": { "avgEfficiencyScore": 0.72, "avgCostUsd": 0.45, "sessionCount": 10 },
  "after": { "avgEfficiencyScore": 0.85, "avgCostUsd": 0.38, "sessionCount": 8 },
  "deltas": { "efficiencyScore": { "value": 0.13, "percentChange": 18.1 } },
  "context_tokens": 1250,
  "verdict": "Positive impact"
}
```

**Data source:** `ClaudeMdTracker`

**How it works:**

1. Detects CLAUDE.md changes by monitoring Write/Edit tool calls targeting `CLAUDE.md` or `.claude/` files
2. Partitions sessions into before/after windows around the change timestamp
3. Computes aggregate metrics for each window (average efficiency, cost, correction rate, tool calls per task, task success rate)
4. Calculates deltas with percent change
5. Estimates context token cost: `charCount * 0.25` (tokens-per-char heuristic)
6. Generates verdict: compares the top changed metrics — "Positive impact" if 2+ improved, "Negative impact" if 2+ degraded, "Mixed impact" otherwise

**Requires:** `ClaudeMdTracker`

Source: `src/tools/cross-session-tools.ts`, `src/metrics/claudemd-tracker.ts`

---

### `nr_observe_get_cost_per_outcome`

Cost attribution by outcome type with waste ratio and ROI estimate.

**Parameters:**

| Parameter | Type   | Default | Description                   |
| --------- | ------ | ------- | ----------------------------- |
| `since`   | string | —       | ISO date to filter tasks from |

**Returns:**

```json
{
  "outcome_distribution": {
    "bug_fix": { "count": 3, "totalCost": 0.45, "avgCost": 0.15 },
    "feature": { "count": 2, "totalCost": 0.8, "avgCost": 0.4 },
    "failed_attempt": { "count": 1, "totalCost": 0.2, "avgCost": 0.2 }
  },
  "waste_ratio": 0.12,
  "total_cost": 1.65,
  "total_tasks": 8,
  "roi_estimate": {
    "totalAiCost": 1.65,
    "estimatedHoursSaved": 12.5,
    "estimatedValueUsd": 937.5,
    "roi": 56718
  }
}
```

**Data source:** `CostPerOutcomeAnalyzer`, `TaskDetector`, and persisted sessions when a `SessionStore` is available. With `since`, each session active since then counts with only its cost after `since`, and as that share of one outcome, so `count` can be fractional.

**Outcome classification (priority order — first match wins):**

| Outcome          | Detection Rule                                                       |
| ---------------- | -------------------------------------------------------------------- |
| `failed_attempt` | Tests failed and never recovered within the task                     |
| `bug_fix`        | Sequence: test FAIL → Edit → test PASS                               |
| `feature`        | New files created (Write tool calls)                                 |
| `configuration`  | Only config files modified (`.json`, `.yaml`, `.yml`, `.toml`, etc.) |
| `documentation`  | Only `.md` files modified                                            |
| `investigation`  | Mostly Read/Grep/Glob calls with few or no modifications             |
| `refactor`       | Default — existing files modified, tests pass                        |

**ROI estimation:**

- Hours saved per outcome type: bug_fix=2h, feature=4h, refactor=1.5h, investigation=0.5h, configuration=0.5h, documentation=1h, failed_attempt=0h
- `estimatedValueUsd = hoursSaved * hourlyRate` (default: $75/hr)
- `roi = (estimatedValueUsd - totalAiCost) / totalAiCost * 100`
- `wasteRatio = failedAttemptCost / totalCost`

**Requires:** `CostPerOutcomeAnalyzer`, `TaskDetector`

Source: `src/tools/cross-session-tools.ts`, `src/metrics/cost-per-outcome.ts`

---

### `nr_observe_get_recommendations`

Personalized optimization recommendations from multiple analyzers.

**Parameters:**

| Parameter   | Type   | Default     | Description                       |
| ----------- | ------ | ----------- | --------------------------------- |
| `developer` | string | `"unknown"` | Developer name                    |
| `topN`      | number | —           | Maximum recommendations to return |

**Returns:**

```json
{
  "recommendations": [
    {
      "id": "abc123",
      "category": "cost",
      "priority": "high",
      "title": "Reduce failed attempts",
      "detail": "12% of your spend is on tasks that ultimately failed.",
      "evidence": "3 failed tasks totaling $0.20",
      "estimatedSavings": "$0.15/week"
    }
  ],
  "count": 5
}
```

**Data source:** `RecommendationEngine` (aggregates from multiple sub-analyzers)

**Recommendation categories and sources:**

| Category           | Source Analyzer          | Example                                |
| ------------------ | ------------------------ | -------------------------------------- |
| Cost optimization  | `CostPerOutcomeAnalyzer` | "Reduce failed attempts"               |
| Efficiency         | `TrendAnalyzer`          | "Speed is declining week-over-week"    |
| Prompt engineering | `PromptFeedbackEngine`   | "Multi-step tasks improve efficiency"  |
| CLAUDE.md          | `ClaudeMdTracker`        | "Update CLAUDE.md with task patterns"  |
| Model selection    | `TrendAnalyzer`          | "Consider switching to a faster model" |

Recommendations are deduplicated by ID (hash of title + category), sorted by priority (high > medium > low), and optionally limited to `topN`.

**Requires:** `RecommendationEngine`

Source: `src/tools/cross-session-tools.ts`, `src/metrics/recommendation-engine.ts`

---

### `nr_observe_get_personal_insights`

Narrative coaching report comparing this week's personal AI coding metrics against the developer's historical baseline. Generates highlights, regressions, streaks, and a top recommendation as plain English strings — no LLM call is made; narrative is built from template expressions over computed deltas. It is a self-coaching aid, not a tool for evaluating, ranking, or monitoring individuals, and its comparisons come from fixed heuristic thresholds.

**Parameters:** None

**Returns (when ≥ 2 weeks of history exist):**

```json
{
  "status": "ok",
  "developer": "alice",
  "generatedAt": 1747526400000,
  "weeksAnalyzed": 4,
  "highlights": ["Your efficiency score this week (78) is 8 points above your historical average."],
  "regressions": ["Cost per session this week ($0.62) is 35% above your average ($0.46)."],
  "streaks": ["Efficiency score has improved for 3 consecutive weeks. Keep it up."],
  "topRecommendation": "Review your longest sessions this week and identify which tasks could be broken into smaller, more focused sessions.",
  "thisWeek": {
    "weekId": "2026-W20",
    "totalCostUsd": 6.2,
    "avgCostPerSession": 0.62,
    "avgEfficiencyScore": 78,
    "antiPatternCount": 4,
    "antiPatternRate": 0.02,
    "sessionsCount": 10,
    "avgToolCallsPerSession": 20,
    "topAntiPattern": "stuck_loop"
  },
  "lastWeek": { "weekId": "2026-W19", "...": "same shape as thisWeek" },
  "baseline": { "weekId": "baseline", "...": "mean across all loaded weeks" }
}
```

**Returns (when fewer than 2 weeks exist):**

```json
{
  "status": "insufficient_data",
  "developer": "alice",
  "weeksAvailable": 1,
  "weeksRequired": 2,
  "message": "Need at least 2 weeks of session history to generate personal insights. Currently have 1. Keep using the AI coding assistant and check back next week."
}
```

**Data source:** `WeeklySummaryGenerator.loadRecentWeeks(8)` — pulls up to 8 weeks of `WeeklySummary` from disk (a past week saved before it ended is rebuilt once, as `nr_observe_get_weekly_summary` describes), filters to the configured `developer`, and ignores weeks with zero sessions for that developer.

**How each section is determined:**

| Section             | Trigger                                                                                                                                                                                                              |
| ------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `highlights`        | Efficiency ≥ 5 points above baseline; cost-per-session ≥ 15% below baseline; anti-pattern rate ≥ 20% below last week                                                                                                 |
| `regressions`       | Efficiency ≥ 5 points below baseline; cost-per-session ≥ 25% above baseline; anti-pattern rate ≥ 25% above baseline (with the dominant pattern named)                                                                |
| `streaks`           | ≥ 2 consecutive weeks of efficiency improvement, or ≥ 2 consecutive weeks of cost-per-session reduction (only when 3+ weeks of data exist)                                                                           |
| `topRecommendation` | First non-empty match against: anti-pattern spike → cost spike → efficiency drop → first regression. If no regressions: positive reinforcement when efficiency ≥ 70, otherwise a generic "maintain patterns" message |

`baseline` is the mean of each metric across all loaded weeks (up to 8). `topAntiPattern` in the baseline is the pattern that appears most frequently as the per-week top anti-pattern.

**Requires:** `WeeklySummaryGenerator` and a configured `developer` identity (registered conditionally — the tool is omitted when either is missing).

Source: `src/tools/cross-session-tools.ts`, `src/metrics/personal-coach.ts`

---

### `nr_observe_get_agent_team_cost`

What each Claude Code agent team run cost. In split-pane mode (`--teammate-mode tmux`) every teammate is its own session; this tool adds the teammate sessions that share a team to the lead session that started them.

**Parameters:**

| Parameter | Type   | Default | Description                                               |
| --------- | ------ | ------- | --------------------------------------------------------- |
| `since`   | string | —       | ISO date to filter sessions from (e.g., `"2026-04-01"`)   |
| `limit`   | number | 20      | Maximum teams to return, highest cost first (maximum 500) |

**Returns:**

```json
{
  "teams": [
    {
      "team_name": "session-1a2b3c4d",
      "lead_session_id": "1a2b3c4d-0000-4000-8000-000000000000",
      "teammate_count": 2,
      "total_cost_usd": 3.4,
      "unpriced_sessions": 0,
      "total_tool_calls": 210,
      "members": [
        {
          "session_id": "1a2b3c4d-0000-4000-8000-000000000000",
          "role": "lead",
          "teammate_name": null,
          "estimated_cost_usd": 1.2,
          "tool_calls": 60,
          "duration_ms": 900000
        },
        {
          "session_id": "9f8e7d6c-0000-4000-8000-000000000000",
          "role": "teammate",
          "teammate_name": "researcher",
          "estimated_cost_usd": 1.1,
          "tool_calls": 70,
          "duration_ms": 800000
        }
      ]
    }
  ],
  "count": 1
}
```

**Data source:** `SessionStore`

**How it works:** Teammate sessions record a `teamName` of `session-<first 8 characters of the lead's session id>`. Sessions are grouped by that name and the lead is the session whose id starts with the same 8 characters. Only teams with at least one teammate session appear. With `since`, a session counts when it had activity on or after that time, so a teammate resumed after `since` is included, and each member's `estimated_cost_usd` and `tool_calls` cover only its part from `since` on. `duration_ms` stays the whole session's. `lead_session_id` is `null` and the lead's cost is missing from the total when the lead session had no activity in the `since` window or was never recorded. A session with no price reports `estimated_cost_usd: null`; `total_cost_usd` sums the priced members only, and `unpriced_sessions` counts the rest, so a total of 0 with unpriced sessions means unknown, not free. A `limit` that is not a number falls back to 20. In-process teammates share the lead's session, so their cost is already in the lead's figure.

**Requires:** `SessionStore`

Source: `src/tools/cross-session-tools.ts`, `src/metrics/agent-team-cost.ts`

---

### `nr_observe_get_platform_comparison`

Side-by-side comparison of AI coding platforms on a given metric.

**Parameters:**

| Parameter | Type   | Default        | Description                                                                   |
| --------- | ------ | -------------- | ----------------------------------------------------------------------------- |
| `metric`  | string | `"efficiency"` | `"efficiency"`, `"cost"`, `"task_success"`, `"tool_calls"`, or `"error_rate"` |
| `weeks`   | number | 4              | Number of weeks to include                                                    |

**Returns:**

```json
{
  "metric": "efficiency",
  "weeks": 4,
  "platforms": {
    "claude-code": {
      "session_count": 20,
      "average": 0.78,
      "visibility_level": "full-hooks",
      "support_tier": "supported"
    },
    "cursor": {
      "session_count": 5,
      "average": 0.65,
      "visibility_level": "full-hooks",
      "support_tier": "community"
    }
  },
  "caveat": "These platforms have different support tiers (see support_tier per platform) — ..."
}
```

`support_tier` is `supported`, `community` or `deprecated`, or `unknown` for a platform name Preflight does not recognize (for example a session recorded by an older or newer Preflight). `caveat` appears only when the compared platforms span more than one `visibility_level` or more than one `support_tier`; when both differ, it holds both notes.

**Data source:** `SessionStore`

**How each metric is computed per platform:**

| Metric         | Aggregation                                          |
| -------------- | ---------------------------------------------------- |
| `efficiency`   | Mean of `efficiencyScore` across platform's sessions |
| `cost`         | Mean of each session's cost inside the window        |
| `task_success` | Mean of `taskSuccessRate`                            |
| `tool_calls`   | Mean of each session's tool calls inside the window  |
| `error_rate`   | `(1 - toolSuccessRate)`, weighted by in-window calls |

Sessions are grouped by platform (defaults to `"claude-code"` if not set). A session counts when it had activity in the lookback window, so one resumed inside the window counts even though it started earlier. Cost and tool calls count only the part inside the window; the scores are the whole session's.

**Requires:** `SessionStore`

Source: `src/tools/cross-session-tools.ts`

---

## Cost and Budget Tools

### `nr_observe_get_budget_status`

Current spend against configured session/daily/weekly budget caps.

**Parameters:** None

**Returns:**

```json
{
  "session": {
    "budgetUsd": 5.0,
    "spentUsd": 2.15,
    "remainingUsd": 2.85,
    "pctUsed": 43,
    "exceeded": false
  },
  "daily": {
    "budgetUsd": 10.0,
    "spentUsd": 4.32,
    "remainingUsd": 5.68,
    "pctUsed": 43,
    "exceeded": false
  },
  "weekly": {
    "budgetUsd": 50.0,
    "spentUsd": 18.9,
    "remainingUsd": 31.1,
    "pctUsed": 38,
    "exceeded": false
  }
}
```

**Data source:** `BudgetTracker`

**How it works:**

- Tracks cumulative spend per period (session, day, week)
- Compares against thresholds from config: `sessionBudgetUsd`, `dailyBudgetUsd`, `weeklyBudgetUsd`
- Returns `null` for any budget not configured
- Returns `exceeded: true` when spend >= budget

**Requires:** `BudgetTracker`

**Config fields:**

- `NEW_RELIC_AI_SESSION_BUDGET_USD` — session spend limit in USD
- `NEW_RELIC_AI_DAILY_BUDGET_USD` — daily spend limit in USD
- `NEW_RELIC_AI_WEEKLY_BUDGET_USD` — weekly spend limit in USD

Source: `src/tools/cost-tools.ts`

---

### `nr_observe_get_prompt_cache_health`

Cache hit rate, savings, and a concrete recommendation for improving cache efficiency. A high hit rate means more context is served cheaply from cache rather than priced as fresh input.

**Parameters:** None

**Returns:**

```json
{
  "status": "can_improve",
  "cache_hit_rate_pct": 42,
  "total_cache_read_tokens": 145000,
  "total_cache_creation_tokens": 12000,
  "total_savings_usd": 1.83,
  "recommendation": "Cache hit rate is 42%. To improve: place stable content (CLAUDE.md rules, recurring file reads) before variable content (user messages, dynamic tool results) in your prompts.",
  "data_quality": "self_reported"
}
```

**Data source:** `CostTracker`

**How each field is determined:**

- `status` — `no_cache_activity` when no cache tokens have been reported yet; otherwise `excellent` (hit rate ≥ 60%), `can_improve` (≥ 30%), or `needs_attention` (< 30%)
- `cache_hit_rate_pct` — `round(cacheReadTokens / (inputTokens + cacheReadTokens + cacheCreationTokens) * 100)`; `null` when no cache tokens have been seen
- `total_cache_read_tokens` / `total_cache_creation_tokens` — running totals accumulated from every token report
- `total_savings_usd` — sum of `savingsFromCacheUsd` (cache-read discount vs. full input price) across all reports
- `recommendation` — status-specific guidance string that includes the actual hit-rate percentage
- `data_quality` — `self_reported` when at least one `reportTokens` call has been made this session, otherwise `estimated`

**Requires:** `CostTracker`

Source: `src/tools/cost-tools.ts`

---

### `nr_observe_get_cost_forecast`

Projects future spend based on current session burn rate. When this session was resumed after being stale, the response also includes a `resumeContext` field (`resumeCount`, `totalEstimatedCacheWriteUsd`, `lastResume`) — Claude Code's own SessionStart report of how long it had been and its estimated cost to re-warm the prompt cache, sourced from `SessionResumeTracker`. Riding alongside the forecast as extra JSON; it never changes the forecast fields themselves.

**Parameters:** None

**Returns:**

```json
{
  "current_session": {
    "startTime": "2026-04-21T10:00:00.000Z",
    "elapsedMs": 3600000,
    "currentCostUsd": 0.45,
    "burnRateUsd_per_hour": 0.45
  },
  "projections": {
    "end_of_session": {
      "estimatedCostUsd": 0.9,
      "confidence": "medium",
      "basis": "Assumes 2-hour session"
    },
    "end_of_day": {
      "estimatedCostUsd": 2.7,
      "confidence": "low",
      "basis": "Assumes 6 more hours of coding today"
    },
    "end_of_week": {
      "estimatedCostUsd": 15.75,
      "confidence": "low",
      "basis": "Assumes 5 more days at current rate"
    }
  }
}
```

**Data source:** `CostTracker`, `BudgetTracker`, session start time

**How it works:**

1. Computes `burnRateUsd_per_hour = currentCostUsd / elapsedHours`
2. **End-of-session** projection: assumes typical 2-hour session, medium confidence
3. **End-of-day** projection: assumes remaining hours until midnight at current burn rate, low confidence
4. **End-of-week** projection: extrapolates 5 more days at current rate, low confidence
5. Confidence decreases with longer horizons due to variability in work patterns

**Requires:** `BudgetTracker`, `CostTracker`

Source: `src/tools/cost-tools.ts`

---

## Analytics Tools

### `nr_observe_get_context_efficiency`

Context window efficiency: unique vs. repeated file reads.

**Parameters:** None

**Returns:**

```json
{
  "uniqueFilesRead": 12,
  "totalReadOperations": 28,
  "repeatedReadCount": 16,
  "repeatedReadRatio": 0.57,
  "topRepeatedFiles": [
    { "file": "src/app.ts", "readCount": 5 },
    { "file": "src/utils.ts", "readCount": 3 }
  ],
  "estimatedWasteRatio": 0.57
}
```

**Data source:** `ContextWindowTracker`

**How it works:**

- Tracks every Read tool call and the file path accessed
- Counts how many times each file was read
- `repeatedReadCount` = sum of `(readCount - 1)` for files read > 1 time
- `repeatedReadRatio` = `repeatedReadCount / totalReadOperations`
- High ratio suggests the model is losing context and re-reading instead of retaining

**Requires:** `ContextWindowTracker`

Source: `src/tools/analytics-tools.ts`, `src/metrics/context-window-tracker.ts`

---

### `nr_observe_get_latency_percentiles`

Tool call latency: p50, p95, p99 per tool type.

**Parameters:** None

**Returns:**

```json
{
  "global": { "p50": 45, "p95": 280, "p99": 1200 },
  "by_tool": {
    "Read": { "p50": 25, "p95": 120, "p99": 450, "sample_count": 15 },
    "Edit": { "p50": 60, "p95": 320, "p99": 2100, "sample_count": 8 },
    "Bash": { "p50": 150, "p95": 800, "p99": 5000, "sample_count": 3 }
  }
}
```

**Data source:** `LatencyTracker`

**How it works:**

- Collects `durationMs` from every tool call
- Computes percentiles globally and per tool type
- Percentiles indicate typical (p50), slow (p95), and very slow (p99) performance
- Helps identify bottleneck tools

**Requires:** `LatencyTracker`

Source: `src/tools/analytics-tools.ts`, `src/metrics/latency-tracker.ts`

---

### `nr_observe_get_task_completion_rate`

Task lifecycle tracking: completed vs. in-progress vs. abandoned.

**Parameters:** None

**Returns:**

```json
{
  "detected_tasks": 8,
  "completed": 6,
  "in_progress": 1,
  "abandoned": 1,
  "completion_rate": 0.75,
  "avg_duration_ms": 480000,
  "avg_tool_calls_per_task": 12
}
```

**Data source:** `TaskCompletionTracker`

**How it works:**

- Uses `TaskDetector` output to identify task boundaries
- Tracks state transitions: new → in-progress → completed (or abandoned if work stops)
- `completion_rate` = `completed / (completed + abandoned)`
- Helps identify whether tasks are finishing successfully

**Requires:** `TaskCompletionTracker`, `TaskDetector`

Source: `src/tools/analytics-tools.ts`, `src/metrics/task-completion-tracker.ts`

---

### `nr_observe_get_model_usage`

Which AI model was used per request, cost-efficiency per model, and any model switches during the session.

**Parameters:** None

**Returns:**

```json
{
  "byModel": {
    "claude-sonnet-4-6": {
      "requestCount": 25,
      "totalInputTokens": 120000,
      "totalOutputTokens": 45000,
      "totalCacheReadTokens": 15000,
      "totalCacheCreationTokens": 5000,
      "totalThinkingTokens": 0,
      "totalCostUsd": 0.42,
      "costPerMillionTokens": 2.27,
      "avgOutputTokensPerRequest": 1800
    },
    "claude-opus-4-7": {
      "requestCount": 3,
      "totalInputTokens": 20000,
      "totalOutputTokens": 8000,
      "totalCacheReadTokens": 2000,
      "totalCacheCreationTokens": 1000,
      "totalThinkingTokens": 0,
      "totalCostUsd": 0.18,
      "costPerMillionTokens": 5.81,
      "avgOutputTokensPerRequest": 2666.67
    }
  },
  "mostUsedModel": "claude-sonnet-4-6",
  "totalModelsUsed": 2,
  "switchCount": 2,
  "automaticSwitchCount": 1,
  "recentSwitches": [
    {
      "timestamp": 1767225600000,
      "fromModel": "claude-sonnet-4-6",
      "toModel": "claude-opus-4-7",
      "source": "command",
      "requestedModel": "opus"
    },
    {
      "timestamp": 1767225660000,
      "fromModel": "claude-opus-4-7",
      "toModel": "claude-sonnet-4-6",
      "source": "auto",
      "requestedModel": null
    }
  ]
}
```

**Field notes:**

- `costPerMillionTokens` — per-model rate: `(totalCostUsd / (totalInputTokens + totalOutputTokens + totalThinkingTokens + totalCacheReadTokens + totalCacheCreationTokens)) * 1_000_000` (null if no tokens). Counts every billed token, so it is comparable with list prices and with `nr_observe_get_cost_breakdown`'s session-blended `cost_per_million_tokens`.
- `mostUsedModel` — the model with the highest `requestCount`
- `switchCount` / `automaticSwitchCount` — total `PostModelSwitch` events seen this session, and the subset where `source === 'auto'` (a persistent automatic change, e.g. a sustained fallback — not a one-turn fallback-chain substitution, which Claude Code doesn't fire this hook for)
- `recentSwitches` — the most recent switches (newest last, bounded to 100); `requestedModel` is `null` for an automatic switch or session-resume restore

**Data source:** `ModelUsageTracker`

**How it works:**

- Tracks `model` field from each request (e.g., "claude-sonnet-4-6")
- Aggregates request count, input/output/thinking/cache tokens, and cost per model
- Picks `mostUsedModel` (highest request count)
- Records each Claude Code `PostModelSwitch` hook event as a discrete switch (deliberate `/model` change, persistent automatic fallback, or resume) via `recordModelSwitch()`

**Requires:** `ModelUsageTracker`

Source: `src/tools/analytics-tools.ts`, `src/metrics/model-usage-tracker.ts`

---

### `nr_observe_get_model_recommendation`

Data-driven model recommendation ranked by historical efficiency score, cost, and task success rate across past sessions, both overall and broken down by task outcome type.

**Parameters:**

- `developer` (optional) — Developer name to scope the ranking to; aggregate across all developers if omitted.
- `since` (optional) — ISO date string. Sessions active at or after this time are included, each counted whole, so average cost can include spend from before it.

**Returns:**

```json
{
  "ranked": [
    {
      "model": "claude-sonnet-4-20250514",
      "sessionCount": 25,
      "avgCostUsd": 0.04,
      "avgEfficiencyScore": 0.82,
      "avgTaskSuccessRate": 0.95
    },
    {
      "model": "claude-opus-4-20250805",
      "sessionCount": 12,
      "avgCostUsd": 0.08,
      "avgEfficiencyScore": 0.78,
      "avgTaskSuccessRate": 0.92
    }
  ],
  "recommendedModel": "claude-sonnet-4-20250514",
  "confidence": "high",
  "byOutcome": [
    {
      "outcome": "bug_fix",
      "ranked": [
        {
          "model": "claude-sonnet-4-20250514",
          "sessionCount": 15,
          "avgCostUsd": 0.03,
          "avgEfficiencyScore": 0.85,
          "avgTaskSuccessRate": 0.97
        }
      ],
      "recommendedModel": "claude-sonnet-4-20250514",
      "confidence": "high"
    }
  ],
  "generatedAt": 1746345600000
}
```

**Field notes:**

- `ranked` — All models ranked by efficiency score (descending), with ties broken by lower cost. Models with no scored sessions (`avgEfficiencyScore: null`) sort last.
- `recommendedModel` — Top-ranked model, or `null` if insufficient data.
- `confidence` — `insufficient_data` unless there's a runner-up model with at least 3 sessions of its own AND the gap between the top and runner-up average efficiency scores is at least 0.05; otherwise gated by the top model's own session count: `high` (≥20 sessions), `medium` (≥8), `low` (≥3).
- `byOutcome` — Rankings broken down by task outcome type (bug_fix, feature, refactor, investigation, configuration, documentation, failed_attempt).
- `avgTaskSuccessRate` — `testPassCount / testRunCount` for sessions of that outcome, 0 if no tests run.

**Data source:** `TrendAnalyzer.rankModelsByOutcome()`

**How it works:**

- Loads all sessions (optionally filtered by `developer` and/or `since`). With `since`, a session counts when it had activity on or after that time, so one resumed after `since` is ranked, whole, like one that started after it.
- Groups by model and outcome type (using `classifySessionOutcome`).
- Computes per-model averages (cost, efficiency, task success).
- Ranks by efficiency descending, cost ascending on ties, null-efficiency last.
- Assigns confidence tier based on the top-ranked model's session count.

**Published file:** For consumers that cannot call an MCP tool, such as a SessionStart hook, the overall verdict is also written to `model-recommendation.json` in the configured storage directory (`~/.newrelic-preflight/` by default). It is first written about 10 seconds after startup, then hourly, only while `confidence` is `high`. When confidence drops, the file is removed. The file is rewritten only when the recommended model or its ranked stats change. Writes are atomic (temp file, then rename), and temp files left by a crashed write are removed on the next publish. No hook reads it by default.

```json
{
  "schemaVersion": 1,
  "recommendedModel": "claude-sonnet-4-20250514",
  "confidence": "high",
  "basedOn": {
    "ranked": [
      {
        "model": "claude-sonnet-4-20250514",
        "sessionCount": 25,
        "avgCostUsd": 0.04,
        "avgEfficiencyScore": 0.82,
        "avgTaskSuccessRate": 0.95
      }
    ]
  },
  "generatedAt": 1746345600000
}
```

`basedOn.ranked` is the same list the tool returns. `generatedAt` is the time of the last write, not the verdict's age.

**Requires:** `TrendAnalyzer`

Source: `src/metrics/trend-analyzer.ts`, `src/tools/cross-session-tools.ts`

---

### `nr_observe_get_context_tracking`

Per-turn context window tracking: token growth, category breakdown (system/tools/user/assistant), fill percentage, and per-tool output contribution.

**Parameters:** None

**Returns:**

```json
{
  "turnCount": 6,
  "growth": {
    "startTokens": 4200,
    "currentTokens": 18500,
    "deltaTokens": 14300
  },
  "currentBreakdown": {
    "system": 3800,
    "tools": 11200,
    "user": 900,
    "assistant": 2600
  },
  "fillPercent": 9.25,
  "contextWindow": 200000,
  "toolContributions": [
    { "tool": "Read", "totalBytes": 48200, "estimatedTokens": 12050, "percentOfToolOutput": 61.4 }
  ]
}
```

**Data source:** `ContextTrackerRegistry`

**How it works:**

- Tracks token growth per turn (`recordTurn`) and per-tool output bytes (`recordToolCall`)
- Splits current context usage into system/tools/user/assistant categories via a byte/token-based estimate, not hardcoded proportions
- `fillPercent` is `currentInputTokens / contextWindow`, where `contextWindow` is resolved per-model
- With no `sessionId` argument, falls back to the most recently active tracker (single-active-session stdio server)

**Requires:** `ContextTrackerRegistry`

Source: `src/tools/analytics-tools.ts`, `src/metrics/context-tracker.ts`

---

### `nr_observe_get_cost_per_tool`

Cost attribution per tool type — approximate, based on turn-level token correlation.

**Parameters:** None

**Returns:**

```json
{
  "turns": [
    {
      "turnId": "turn-001",
      "startTime": 1713700000000,
      "endTime": 1713700005000,
      "toolCalls": ["Read", "Edit"],
      "inputTokens": 2000,
      "outputTokens": 500,
      "cacheReadTokens": 800,
      "model": "claude-sonnet-4-6",
      "estimatedCostUsd": 0.003,
      "costPerToolCall": 0.0015
    }
  ],
  "costByToolType": {
    "Read": { "totalCost": 0.012, "callCount": 15, "avgCost": 0.0008 },
    "Edit": { "totalCost": 0.025, "callCount": 8, "avgCost": 0.003 },
    "Skill": { "totalCost": 0.042, "callCount": 4, "avgCost": 0.0105 }
  },
  "costBySkill": {
    "code-review": {
      "callCount": 2,
      "attributedCallCount": 2,
      "totalCost": 0.025,
      "avgCost": 0.0125,
      "inputTokens": 3500,
      "outputTokens": 280,
      "cacheReadTokens": 15000,
      "totalDurationMs": 4200
    },
    "pstack:how": {
      "callCount": 2,
      "attributedCallCount": 2,
      "totalCost": 0.017,
      "avgCost": 0.0085,
      "inputTokens": 2100,
      "outputTokens": 120,
      "cacheReadTokens": 8000,
      "totalDurationMs": 2800
    }
  },
  "totalAttributedCost": 0.042,
  "attributionRate": 0.85,
  "evictedToolBursts": 0
}
```

**Data source:** `TurnCostAttributor`

**How it works:** Attributes token costs reported via `nr_observe_report_tokens` to the tool calls that occurred within the same conversation turn. Each turn's cost is split evenly across its tool calls, then aggregated by tool type. `attributionRate` is the fraction of tool calls whose turn had a token report. Results are approximate — cost is correlated at the turn level, not the individual call level. `evictedToolBursts` counts tool-call bursts dropped without a closing token report, either because the burst went stale or the pending queue overflowed. Each one's cost is lost, so a value above zero means `totalAttributedCost` understates real spend. A token report that no burst claims is not counted: it becomes its own response turn.

`costBySkill` has one row per skill name (`code-review`, `pstack:how`) and covers every tool call made inside that skill's runs. A run opens on a named `Skill` call or a `/<skill>` prompt and lasts until the next prompt or the next skill. In a session that has never sent a prompt event, a main-agent call that starts after more than 30 seconds with no call running also ends the run, so a hook install without prompt events does not keep one run open for the rest of the session. Users of current installs, whose hooks send prompt events, see no change. `callCount` counts invocations, and `avgCost` is cost per invocation. `attributedCallCount`, `totalDurationMs`, cost, and tokens cover the tool calls inside the runs, each with the same even split of its turn that `costByToolType` uses, so a Read inside a skill run counts in both `costByToolType.Read` and that skill's row. Skill calls that arrive without a skill name (some non-Claude-Code adapters) open no run. Runs, calls, and time per skill over any window are also available in New Relic, since every `AiToolCall` inside a run carries `skill_name`, `skill_source`, and `skill_run_id`. `AiSkillRun` is emitted once when each run opens, so `runs` also counts runs whose replies made no tool calls. `calls` and `hours` come from `AiToolCall` alone:

```sql
FROM AiToolCall, AiSkillRun SELECT uniqueCount(skill_run_id) AS runs, filter(count(*), WHERE eventType() = 'AiToolCall') AS calls, sum(duration_ms)/3.6e6 AS hours WHERE skill_name IS NOT NULL FACET skill_name SINCE 1 week ago
```

Cost and tokens per skill over any window come from `AiTurnCost`:

```sql
FROM AiTurnCost SELECT sum(cost_usd) WHERE skill_name IS NOT NULL FACET skill_name SINCE 1 week ago
```

**Requires:** `TurnCostAttributor`

Source: `src/tools/session-stats.ts`, `src/metrics/turn-cost-attributor.ts`

---

### `nr_observe_get_turn_analysis`

Conversation turn analysis: groups tool calls by AI response, shows parallelism and turn patterns.

**Parameters:** None

**Returns:**

```json
{
  "totalTurns": 12,
  "avgToolsPerTurn": 2.4,
  "maxToolsPerTurn": 5,
  "avgTurnDurationMs": 1850,
  "avgParallelism": 1.8,
  "recentTurns": [
    {
      "turnId": "turn-012",
      "turnNumber": 12,
      "startTime": 1713700060000,
      "endTime": 1713700061850,
      "durationMs": 1850,
      "toolCalls": [
        {
          "toolName": "Read",
          "toolUseId": "toolu_001",
          "success": true,
          "durationMs": 30,
          "timestamp": 1713700060100
        }
      ],
      "toolCount": 3,
      "parallelism": 2,
      "uniqueTools": ["Read", "Bash"]
    }
  ],
  "turnsByToolCount": { "1": 4, "2": 3, "3": 3, "5": 2 }
}
```

**Data source:** `TurnTracker`

**How it works:** Groups tool calls into conversation turns — a turn is all tool calls issued between two consecutive AI responses. `parallelism` is the maximum number of tool calls running concurrently within the turn (detected from overlapping timestamps). `avgParallelism` > 1 indicates the AI is making parallel tool calls efficiently. `turnsByToolCount` shows the distribution of tools-per-turn across the session.

**Requires:** `TurnTracker`

Source: `src/tools/session-stats.ts`, `src/metrics/turn-tracker.ts`

---

### `nr_observe_get_git_efficiency`

Git workflow efficiency metrics: merge conflicts, aborted operations, force pushes, stale branch detection, and actionable suggestions.

**Parameters:** None

**Returns:**

```json
{
  "totalGitCommands": 24,
  "mergeConflicts": 1,
  "rebaseConflicts": 0,
  "abortedOperations": 0,
  "forcePushes": 0,
  "resetHards": 1,
  "discardedChanges": 0,
  "pullCount": 5,
  "pushCount": 3,
  "commitCount": 8,
  "branchOperations": 4,
  "conflictResolutionRate": 1.0,
  "avgConflictResolutionMs": 45000,
  "staleBranchPulls": 0,
  "gitCommandTimeline": [],
  "conflictHistory": [],
  "suggestions": [
    {
      "type": "merge_conflict_rate",
      "message": "Consider rebasing more frequently to reduce merge conflicts.",
      "severity": "medium"
    }
  ]
}
```

**Data source:** `GitEfficiencyTracker`

**How it works:** Classifies Bash tool calls that invoke `git` commands by inspecting the command string and output. Detects merge/rebase conflicts from command output patterns, flags force pushes and hard resets as risky operations, and identifies stale branch pulls (pulls that bring in a large number of incoming commits). `conflictResolutionRate` is the fraction of detected conflicts that were resolved rather than aborted. `suggestions` surfaces actionable recommendations when patterns exceed configured thresholds.

**Requires:** `GitEfficiencyTracker`

Source: `src/tools/session-stats.ts`, `src/metrics/git-efficiency-tracker.ts`

---

## Extended Analytics Tools

These tools expose deeper session-level analysis. They are always registered when the trackers are available (no cross-session store dependency).

### `nr_observe_get_retry_alerts`

Thrashing and retry detection alerts within a sliding window.

**Parameters:** None

**Returns:**

```json
{
  "alerts": [
    { "type": "repeated_failure", "input": "npm test", "occurrences": 4, "windowSize": 5 }
  ],
  "totalTokensWasted": 2400,
  "totalAlertsEmitted": 1
}
```

**Data source:** `RetryDetector`

**How it works:** Within a rolling window (default: 5 calls), takes a tool's first failed call and the calls after it. Fires an alert when there are 3+ of them and every one failed or every one repeats the failed call's input exactly. Successful calls before the first failure never count. `totalTokensWasted` estimates tokens consumed on redundant calls (`inputSize / 4`).

**Requires:** `RetryDetector`

Source: `src/tools/extended-analytics-tools.ts`, `src/metrics/retry-detector.ts`

---

### `nr_observe_get_context_composition`

Per-turn token breakdown by category with context fill percentage and dominance alerts.

**Parameters:** None

**Returns:**

```json
{
  "currentFillPercent": 62.5,
  "currentBreakdown": {
    "systemPrompt": 8000,
    "conversationHistory": 45000,
    "toolResults": 12000,
    "injectedFiles": 10000
  },
  "turnCount": 12,
  "thresholdAlerts": [{ "fillPercent": 62.5, "threshold": 50, "turnIndex": 11 }],
  "dominanceAlerts": [],
  "history": []
}
```

**Data source:** `ContextCompositionTracker`

**How it works:** Receives per-turn token reports categorized as `systemPrompt`, `conversationHistory`, `toolResults`, or `injectedFiles`. Tracks fill percentage against the model's context window size. Fires threshold alerts when fill crosses 50%/75%/90% (configurable). Fires dominance alerts when a single category exceeds a configured fraction of total tokens.

**Requires:** `ContextCompositionTracker`

Source: `src/tools/extended-analytics-tools.ts`, `src/metrics/context-composition-tracker.ts`

---

### `nr_observe_get_latency_decomposition`

Time split between LLM API calls, tool execution, and overhead — with p50/p95 percentiles for each component.

**Status: not currently functional.** Neither Claude Code hook events nor proxy mode observe the model-API-level timing this tool needs. It is not registered in `tools/list`; calling it directly by name returns an explanatory error.

**Parameters:** None

**Data source:** `LatencyDecompositionTracker` (implemented, correctly, but never fed — see `src/index.ts` for why)

---

### `nr_observe_get_decision_tree`

Decision branch analysis with reasoning extraction and failure chain post-mortem.

**Parameters:**

| Parameter     | Type    | Default | Description                                |
| ------------- | ------- | ------- | ------------------------------------------ |
| `post_mortem` | boolean | `false` | If true, return only failure-zone branches |

**Returns (full):**

```json
{
  "totalBranches": 24,
  "successRate": 0.79,
  "failurePoints": [
    { "index": 3, "reasoning": "Expected test to pass...", "action": "Bash", "outcome": "failure" }
  ],
  "longestFailureStreak": 3,
  "firstFailureIndex": 3
}
```

**Returns (post_mortem: true):**

```json
{
  "postMortem": [{ "index": 3, "reasoning": "...", "action": "Bash", "outcome": "failure" }]
}
```

**Data source:** `DecisionTracker`

**How it works:** Records a branch for each tool call with extracted reasoning (from assistant message preceding the call, up to 500 chars), the action taken, and the outcome (success/failure). Computes `successRate`, identifies the longest consecutive failure streak, and can filter to only failure branches for post-mortem debugging.

**Requires:** `DecisionTracker`

Source: `src/tools/extended-analytics-tools.ts`, `src/metrics/decision-tracker.ts`

---

### `nr_observe_get_instruction_drift`

CLAUDE.md and system prompt change correlations with session outcomes.

**Parameters:** None

**Returns:**

```json
{
  "currentPromptHash": "a1b2c3d4",
  "uniquePromptVariants": 3,
  "variantStats": [
    { "hash": "a1b2c3d4", "sessionCount": 5, "avgSuccessRate": 0.82, "avgTokensPerSession": 45000 }
  ],
  "recentCorrelations": [
    { "fromHash": "old123", "toHash": "a1b2c3d4", "deltaSuccessRate": 0.08, "deltaTokens": -3000 }
  ],
  "currentVariantSessionCount": 5
}
```

**Data source:** `InstructionDriftTracker`

**How it works:** Hashes the system prompt / CLAUDE.md content at each session start. Groups sessions by prompt hash and computes per-variant averages (success rate, token usage, thrashing). When the prompt changes, emits a correlation record showing how outcomes shifted. Requires ≥3 sessions per variant before comparisons are surfaced.

**Requires:** `InstructionDriftTracker`

Source: `src/tools/extended-analytics-tools.ts`, `src/metrics/instruction-drift-tracker.ts`

---

### `nr_observe_get_tool_selection_score`

Tool selection quality score with penalty breakdown for redundant reads, repeated failures, and unused large outputs.

**Parameters:** None

**Returns:**

```json
{
  "score": 0.87,
  "totalCalls": 42,
  "penalizedCalls": 5,
  "penalties": [
    { "tool": "Read", "file": "src/app.ts", "reason": "redundant_read", "penaltyWeight": 0.1 }
  ],
  "worstOffenders": [],
  "redundantReadCount": 3,
  "repeatedFailureCount": 2,
  "unusedOutputCount": 0
}
```

**Data source:** `ToolSelectionScorer`

Redundant-read and repeated-failure checks compare calls within one agent, so a call without `agent_id` can be counted against the parent session instead of its subagent. Preflight fills `agent_id` from the subagent transcripts when the hook payload omits it. The live process repeats that fill when it saves the session summary, so the saved `toolSelectionMetrics` resolve more calls than were known at intake. This tool, the dashboard and the stored-session rollups score records as they were saved, so a record the intake pass could not attribute stays unattributed there.

**How it works:** Scores the full session tool call sequence. Penalizes: redundant reads (same file read again without intervening modification), repeated failures (same Bash command failed twice), and unused large outputs (tool returned a large response that was never referenced). Score 0–1 where 1 is perfect selection. `worstOffenders` lists the highest-penalty calls. See [Improving Your Tool Selection Score](ADVANCED.md#improving-your-tool-selection-score) for prompt-writing tips to reduce penalties.

**Requires:** `ToolSelectionScorer`

Source: `src/tools/extended-analytics-tools.ts`, `src/metrics/tool-selection-scorer.ts`

---

### `nr_observe_get_quality_proxy`

Quality signal tracking: diff apply rate, test pass rate, self-correction count, and degradation detection.

**Parameters:** None

**Returns:**

```json
{
  "totalSignals": 18,
  "diffApplyRate": 0.92,
  "testPassRate": 0.75,
  "backtrackCount": 2,
  "selfCorrectionCount": 3,
  "qualityByTurnBucket": [],
  "degradationDetected": false,
  "events": []
}
```

**Data source:** `QualityProxyTracker`

**How it works:** Aggregates quality signals from tool call outcomes: Edit/Write success rate (diff apply), test pass/fail outcomes from Bash calls, backtrack detection (reverting to a previous file state), and self-corrections (re-editing a file shortly after a prior edit). Detects degradation when the trailing-window quality drops below a configured threshold.

**Requires:** `QualityProxyTracker`

Source: `src/tools/extended-analytics-tools.ts`, `src/metrics/quality-proxy-tracker.ts`

---

### `nr_observe_get_api_failures`

API failure tracking: per-model reliability scorecards, tokens lost, throttle alerts, and mean time to recovery. **Limitation:** model-API-level failure data is not observable in Preflight's current architecture (neither Claude Code hook events nor proxy mode see raw model-API traffic) — this tool currently always returns empty/zero metrics, with `dataAvailable: false` and a `note` field explaining why.

**Parameters:** None

**Returns:**

```json
{
  "totalFailures": 3,
  "byErrorType": { "rate_limit": 2, "server_error": 1 },
  "byModel": {
    "claude-sonnet-4-6": {
      "totalRequests": 40,
      "failureCount": 2,
      "reliabilityScore": 0.95,
      "tokensLost": 8000,
      "estimatedCostLostUsd": 0.024,
      "meanTimeToRecoveryMs": 4200
    }
  },
  "bySessionPhase": { "early": 1, "mid": 2, "late": 0 },
  "totalTokensLost": 8000,
  "totalEstimatedCostLostUsd": 0.024,
  "meanTimeToRecoveryMs": 4200,
  "throttleAlerts": [],
  "recentFailures": []
}
```

**Data source:** `ApiFailureTracker`

**How it works:** Records every failed AI API call with its error type, model, token count, and timestamp. Computes per-model reliability scorecards (`failureCount / totalRequests`). Fires throttle alerts when rate-limit errors exceed a threshold (default: 3 within 10 minutes). Estimates tokens and cost lost on failed requests. MTTR is the average time from failure to next success per model.

**Requires:** `ApiFailureTracker`

Source: `src/tools/extended-analytics-tools.ts`, `src/metrics/api-failure-tracker.ts`

---

### `nr_observe_get_compute_waste`

Total tokens spent on retried tool calls and on anti-pattern activity, with a per-pattern breakdown and a status.

**Parameters:** None

**Returns:**

```json
{
  "total_tokens_wasted": 5200,
  "retry_tokens_wasted": 2400,
  "anti_pattern_tokens_wasted": 2800,
  "waste_ratio": 0.04,
  "breakdown": [{ "type": "stuck_loop", "tokens_wasted": 2800, "instances": 2 }],
  "status": "clean"
}
```

**Data source:** `RetryDetector`, `AntiPatternDetector`, `CostTracker` (optional)

**How it works:** Adds the tokens wasted by retries to the tokens wasted by anti-patterns. When the session has token counts from a `CostTracker`, `waste_ratio` is that total divided by all session tokens, and `status` is `clean`, `moderate`, or `needs_attention` from that ratio. Otherwise `waste_ratio` is `null` and `status` comes from absolute token counts.

**Requires:** `RetryDetector`, `AntiPatternDetector`

Source: `src/tools/extended-analytics-tools.ts`, `src/metrics/retry-detector.ts`, `src/metrics/anti-patterns.ts`

---

## Cross-Session and Team Tools

### `nr_observe_get_team_summary`

Aggregated AI coding cost and efficiency metrics for all developers in the configured team, queried via New Relic NRQL.

**Parameters:**

| Parameter | Type   | Default        | Description                                      |
| --------- | ------ | -------------- | ------------------------------------------------ |
| `since`   | string | `"7 days ago"` | Time window (e.g. `"7 days ago"`, `"1 day ago"`) |

**Returns:**

```json
{
  "teamId": "backend-team",
  "since": "7 days ago",
  "developers": [
    { "developer": "alice", "costUsd": 4.2, "efficiencyScore": 0.78, "antiPatterns": 3 },
    { "developer": "bob", "costUsd": 2.15, "efficiencyScore": 0.65, "antiPatterns": 7 }
  ],
  "totals": {
    "costUsd": 6.35,
    "developerCount": 2
  }
}
```

**Data source:** New Relic NerdGraph (NRQL queries against `Metric` and `AiAntiPattern` event types)

**How it works:**

1. Runs three parallel NRQL queries against NR via NerdGraph: cost sum, avg efficiency score, and anti-pattern count — all faceted by `developer` and filtered by `team_id`
2. Merges results by developer name
3. Returns error message (not stack trace) when `teamId` or `nrApiKey` is not configured

**Requires:** `teamId` and `nrApiKey` (`NEW_RELIC_API_KEY`) both configured

**Config fields:**

- `NEW_RELIC_AI_TEAM_ID` — a label you choose (e.g. `"platform-eng"`) to group your team's NR events. **Not** your NR account ID — pick any alphanumeric slug that identifies your team.
- `NEW_RELIC_API_KEY` — User API key (NRAK-...) for NerdGraph queries

Source: `src/tools/cross-session-tools.ts`

---

## Generic MCP Tools

These tools cover activity that MCP does not capture on its own. An assistant calls them to report its non-MCP tool calls and its session boundaries. They need the `GenericMcpAdapter`.

### `nr_observe_report_tool_call`

Reports one non-MCP tool call, such as a file read, a file write, or a terminal command.

**Parameters:**

- `tool` (string, required): tool name, such as `Read`, `Edit`, or `Bash`
- `success` (boolean, required): whether the call succeeded
- `input` (object): tool input parameters
- `input_size_bytes` (number): size of the input in bytes
- `output_size_bytes` (number): size of the output in bytes
- `duration_ms` (number): duration in milliseconds
- `error` (string): error message for a failed call
- `timestamp` (number): epoch milliseconds when the call occurred, defaults to now

**Returns:**

```json
{ "recorded": true, "tool": "Edit", "timestamp": 1767225600000 }
```

**Data source:** `GenericMcpAdapter`, `SessionTracker`, NR ingest

**How it works:** Normalizes the call through the adapter, records it in the session tracker. In cloud mode, it also sends the call to New Relic as an `AiToolCall` event. Local mode sends nothing.

**Requires:** `GenericMcpAdapter`

Source: `src/tools/generic-mcp-tools.ts`, `src/platforms/generic-mcp-adapter.ts`

---

### `nr_observe_report_session_start`

Reports that a new AI coding session has begun and sets its platform metadata.

**Parameters:**

- `platform` (string, required): platform name, such as `my-ai-assistant`
- `model` (string): AI model in use
- `developer` (string): developer name or identifier

**Returns:**

```json
{ "recorded": true, "platform": "my-ai-assistant" }
```

**Data source:** `GenericMcpAdapter`

**How it works:** Validates the input and passes it to the adapter's session handler, which stores the session metadata that later events use.

**Requires:** `GenericMcpAdapter`

Source: `src/tools/generic-mcp-tools.ts`, `src/platforms/generic-mcp-adapter.ts`

---

### `nr_observe_report_session_end`

Reports that the current AI coding session has ended.

**Parameters:**

- `summary` (string): brief summary of what was accomplished

**Returns:**

```json
{ "recorded": true, "summary": "Fixed the login redirect." }
```

**Data source:** None. The handler validates the input and echoes the summary back. It does not change tracker state.

**Requires:** `GenericMcpAdapter`

Source: `src/tools/generic-mcp-tools.ts`

---

## Digest and Subscription Tools

### `nr_observe_subscribe_digest`

Register a Slack webhook URL to receive weekly AI coding cost and efficiency summaries.

**Parameters:**

| Parameter    | Type   | Required | Description                                                             |
| ------------ | ------ | -------- | ----------------------------------------------------------------------- |
| `webhookUrl` | string | Yes      | Slack incoming webhook URL (must start with `https://hooks.slack.com/`) |

**Returns:**

```json
{
  "ok": true,
  "message": "Webhook registered. Delivery is manual — call nr_observe_send_digest to send this week's digest."
}
```

**Data source:** Config file (`~/.newrelic-preflight/config.json`)

**How it works:**

1. Validates the webhook URL starts with `https://hooks.slack.com/`
2. Reads the existing config file (or starts with an empty object)
3. Writes `digestWebhookUrl` to the config file with `0o600` permissions

**Config fields:**

- `NEW_RELIC_AI_DIGEST_WEBHOOK_URL` — Slack incoming webhook endpoint

**Note:** Digest delivery is manual. Preflight does not send a digest on a timer. To deliver one on a schedule, run an external cron job or CI schedule that calls `nr_observe_send_digest`.

**Requires:** `configFilePath`

Source: `src/tools/cross-session-tools.ts`

---

### `nr_observe_unsubscribe_digest`

Remove the registered Slack webhook for weekly digests.

**Parameters:** None

**Returns:**

```json
{
  "ok": true,
  "message": "Webhook removed."
}
```

**Data source:** Config file (`~/.newrelic-preflight/config.json`)

**How it works:**

- Reads the existing config file
- Deletes `digestWebhookUrl` from the config and writes it back

**Requires:** `configFilePath`

Source: `src/tools/cross-session-tools.ts`

---

### `nr_observe_send_digest`

Generate the current weekly AI coding summary and POST it to the configured Slack webhook immediately.

**Parameters:** None

**Returns:**

```json
{
  "ok": true,
  "week": "2026-W20",
  "message": "Digest sent successfully."
}
```

**Data source:** `WeeklySummaryGenerator` + config file webhook URL

**How it works:**

1. Reads `digestWebhookUrl` from the config file at call time
2. Generates the current week's summary via `WeeklySummaryGenerator`
3. Formats a Slack Block Kit payload via `formatSlackDigest()`
4. POSTs the payload to the webhook URL

**Requires:** `configFilePath` + `WeeklySummaryGenerator`

Source: `src/tools/cross-session-tools.ts`

---

### `nr_observe_get_digest_preview`

Return the current week's digest as `nr_observe_send_digest` would deliver it, as Block Kit blocks plus plain text. Nothing is sent, and no webhook is needed.

**Parameters:** None

**Returns:**

```json
{
  "week": "2026-W20",
  "blocks": [
    { "type": "header", "text": { "type": "plain_text", "text": "🤖 Weekly AI Coding Summary" } }
  ],
  "text": "🤖 Weekly AI Coding Summary\nTotal Cost: $12.5000\n..."
}
```

**Data source:** `WeeklySummaryGenerator`. The same builder that the send tool uses, so the content matches for the same moment.

**Requires:** `WeeklySummaryGenerator`

Source: `src/tools/cross-session-tools.ts`
