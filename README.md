<div align="center">
  <img src="demo/preflight-logo.svg" alt="Preflight" width="96" height="96" />
  <h1>Preflight</h1>
  <p><strong>Observability for AI Coding Assistants</strong></p>

[![License](https://img.shields.io/badge/License-Apache%202.0-blue)](LICENSE)
[![Node 22+](https://img.shields.io/badge/Node-22%2B-brightgreen)](.nvmrc)
[![Local First](https://img.shields.io/badge/Local%20First-Offline%20by%20default-brightgreen)](#quick-start)
[![Dashboards Included](https://img.shields.io/badge/Dashboards-7%20Included-blue)](#dashboards)

[**Docs**](https://newrelic-experimental.github.io/preflight/) • [**What's New**](https://newrelic-experimental.github.io/preflight/whats-new/) • [**Examples**](examples/) • [**Community**](https://support.newrelic.com/s/) • [**Contributing**](CONTRIBUTING.md)

</div>

---

## Why Your AI Tool Needs Observability

Your AI coding assistant makes hundreds of decisions every session — what to read, what to edit, when to run commands. But you can't see any of it. You know it was fast, but was it _efficient_? You got a PR merged, but how much did it cost? You fixed a bug, but did it get stuck in a loop first?

**Preflight is observability for agentic coding** — the actions, cost, and efficiency of your AI coding assistant as it works. See exactly what's happening, how much it costs, and where your AI is wasting time.

**Local-first by design.** Preflight runs entirely on your machine and sends your data nowhere by default. A live dashboard at `localhost:7777` shows your sessions in real time, fully offline. Connect a New Relic account only when you want more — team rollups, alerting, and cross-session history. You choose: **local-only**, **New Relic**, or **both**.

**Cost and AI activity, not productivity.** Preflight reports what AI coding costs and what the assistant did. In New Relic mode, the Adoption & Cost dashboard shows AI activity signals, such as tasks per developer and PRs the assistant created or merged. These signals are not a measure of developer or team productivity, which is out of scope, because a session has no link to a ticket and Preflight misses work done outside the assistant, such as a merge on GitHub. `nr_observe_get_cost_per_outcome` splits cost by inferred task type, and its ROI estimate comes from fixed hours-saved assumptions, not measured time.

---

## Demo

![Preflight dashboard animation](demo/preflight-readme.gif)

See cost breakdown, efficiency scoring, anti-patterns, and live session tracking in action.

---

## What You Get

### Visibility

- **Every action captured** — file reads, edits, commands, searches
- **Live session dashboard** — see what's happening right now
- **Historical trends** — analyze patterns over weeks and months

### Cost Control

- **USD spend tracking** — per session, day, and week
- **Per-model and cache breakdown** — know which models cost most and how efficiently context is reused
- **Budget alerts** — get notified before you overspend
- **Forecasting** — project monthly burn rate

### Efficiency Insights

- **Efficiency score** — 0–100 score per task, based on how directly the AI worked
- **Anti-pattern detection** — catches re-reads, blind edits, stuck loops
- **Personalized recommendations** — optimize your AI workflow
- **Weekly coaching reports** — narrative analysis vs. your historical baseline

### Dashboards

- **Local dashboard** — live session view at `localhost:7777`, no account required
- **9 pre-built New Relic dashboards** — deploy in seconds _(New Relic mode)_:
  - **Overview** — session stats, cost summary, top tools
  - **Personal** — 30-day self-reflection scoped to you
  - **Session Detail** — deep-dive into a single session's tool calls
  - **Team View** — aggregated cost and efficiency across developers
  - **Manager View** — high-level team metrics, no tool-call content
  - **Adoption & Cost** — adoption momentum, spend, skill and MCP usage, and per-developer activity for engineering managers
  - **Platform Comparison** — Claude Code vs. Cursor vs. Devin, etc.
  - **Security Audit** — audit trail of sensitive file access
  - **Anti-Patterns** — review of identified anti-patterns with recommendations for how to avoid in the future

---

## Quick Start

### 1. Install

```bash
npm install -g @newrelic/preflight
```

> **Using [Smithery](https://smithery.ai)?** Installing Preflight from the Smithery MCP registry wires up the MCP server for you, but Smithery has no mechanism to write Claude Code hooks. After install, either run `preflight install` in a terminal, or set `"allowHeadlessInstall": true` in your Preflight config (or `NEW_RELIC_AI_ALLOW_HEADLESS_INSTALL=true`) and ask Claude Code to call the `nr_observe_install_hooks` MCP tool. The tool refuses by default, because any connected MCP client can call it. With the flag on, it offers to do this automatically once `nr_observe_health` reports `setup_required: true`. Then restart Claude Code to activate monitoring.

### 2. Run setup

```bash
preflight setup
```

The wizard defaults to **local mode** — press Enter through the prompts and you're set. It wires Preflight into your AI tool (hooks + MCP server) and writes config to `~/.newrelic-preflight/`. Takes under a minute, no account required.

> **Using GitHub Copilot?** The wizard also asks to install Copilot hooks — saying yes configures both the Copilot CLI and VS Code Copilot Chat automatically (hooks, MCP registration, and the fix for VS Code's hook double-capture), so Copilot gets the same tool-call and cost metrics Claude Code does. Run it standalone anytime with `preflight install --copilot`. See [docs/ADAPTERS.md](./docs/ADAPTERS.md#github-copilot-copilot) for details.

When prompted, pick a mode:

| Mode                  | What it does                                                                                                                          | New Relic account? |
| --------------------- | ------------------------------------------------------------------------------------------------------------------------------------- | ------------------ |
| **local** _(default)_ | Everything stays on your machine unless [usage reports](./PRIVACY.md#usage-reports-opt-in) are on; live dashboard at `localhost:7777` | Not needed         |
| **cloud**             | Ships telemetry to New Relic                                                                                                          | Required           |
| **both**              | Local dashboard **and** New Relic                                                                                                     | Required           |

The wizard's last question is whether to share usage reports with the Preflight team at New Relic: a daily count of how you use Preflight, identified only by a random install ID. Nothing is sent unless you say yes, or an administrator turns reports on for you. `preflight usage-reports show`, or Settings in the dashboard, shows exactly what would be sent and what has been. [PRIVACY.md](./PRIVACY.md#usage-reports-opt-in) lists every field.

### 3. Start coding

Restart your AI tool — hooks and the MCP server load at session start. Every tool call is captured automatically. Open **http://localhost:7777** to watch your session live.

> **Using Kiro?** Add Preflight as a [Kiro Power](docs/KIRO_POWER.md) for the
> `nr_observe_*` query tools — see the doc for install steps and how to add
> automatic tool-call capture on top.

> **Using Claude Code?** You can skip the npm install above and add Preflight as a [Claude Code plugin](docs/PLUGIN.md) instead:
>
> ```
> /plugin marketplace add newrelic-experimental/preflight
> /plugin install newrelic-preflight@newrelic-preflight-marketplace
> ```

### Other ways to install

**Cursor** — [Add to Cursor](https://cursor.com/en/install-mcp?name=newrelic-preflight&config=eyJjb21tYW5kIjoibnB4IiwiYXJncyI6WyIteSIsIkBuZXdyZWxpYy9wcmVmbGlnaHQiLCItLXN0ZGlvIl19) installs the MCP server via a one-click deeplink; run `preflight setup` afterwards for hook capture.

**Homebrew (macOS)**:

```bash
brew tap newrelic-experimental/preflight
brew trust newrelic-experimental/preflight
brew install preflight
```

Run `preflight setup` afterwards for hook capture.

---

## Works With

**Claude Code** • **Amazon Kiro** • **Amazon Q Developer CLI** (deprecated) • **Factory Droid** • **OpenAI Codex** • **opencode** • **Kilo Code** • **Pi** • **GitHub Copilot** • **GitHub Copilot SDK** • **GitHub Copilot app** • **Google Gemini CLI** • **Qwen Code** • **Cursor** • **Devin** • **Google Antigravity** • **Zed** • **Continue.dev** (deprecated) • **Cline**

Coverage isn't uniform — some platforms capture every built-in tool call, others (Zed, Continue.dev, Cline) only see calls routed to Preflight's own MCP tools. See [ADAPTERS.md](docs/ADAPTERS.md) for what each platform can and can't observe, and per-platform setup steps.

---

## Connect New Relic (optional)

Local mode is fully featured on its own. Connect a New Relic account to unlock:

- **Team & manager dashboards** across multiple developers
- **Alerting** on cost spikes, low efficiency, and stuck loops
- **Cross-session history**, trends, and weekly coaching reports

Re-run `preflight setup` and choose **cloud** or **both**, or configure it non-interactively:

```bash
preflight install \
  --mode cloud \
  --license-key YOUR_LICENSE_KEY \
  --account-id YOUR_ACCOUNT_ID
```

EU accounts add `--eu`. FedRAMP accounts add `--fedramp`. Japan accounts add `--jp`.

A key passed with `--license-key` is visible to every local user through `ps`. For scripts, read it from a file instead (`--license-key-file ~/.nr-key`, which warns if other users can read the file) or set `NEW_RELIC_LICENSE_KEY` and `NEW_RELIC_ACCOUNT_ID` in the environment. The flag wins over the file, and the file wins over the environment. The environment is used only when `config.json` has no stored `licenseKey` or `licenseKeyCommand`, so a shell that already exports these variables for an APM agent never overwrites your stored key. To replace a stored key, pass `--license-key-file`. With `--copilot`, the key is still handed to `copilot mcp add` as an argument, so it is briefly visible in `ps` for that one call.

Then deploy the prebuilt dashboards:

```bash
NEW_RELIC_API_KEY=NRAK-... NEW_RELIC_ACCOUNT_ID=12345 \
  preflight deploy-dashboards --all
```

You'll need a **license key** (telemetry ingest). To deploy dashboards and alerts you also need your **account ID** and a **user API key** (`NRAK-…`). See [ADVANCED.md](docs/ADVANCED.md) for alerts, OTLP export to other backends, and Terraform.

> **No dashboard until you run `deploy-dashboards`.** Cloud mode ships telemetry to New Relic as soon as it's configured, but nothing creates a dashboard automatically — that's the separate step above, and it needs a **different** credential (a user API key, not your license key). Until you run it, there's no UI to look at. In the meantime, query the raw events directly in New Relic's **Query Builder**, e.g.:
>
> ```sql
> SELECT * FROM AiToolCall SINCE 1 hour ago
> ```
>
> Once `deploy-dashboards` succeeds, find the dashboards under your New Relic account's **Dashboards** section.

> **Data ingest note:** Telemetry sent to New Relic counts against your account's data ingest. On paid plans, standard ingest rates apply. Monitor your usage under **NR One → Data Management → Data Ingestion**.

---

## Requirements

### Required

- **Node.js v22 or higher** ([get it](https://nodejs.org) or use [nvm](https://github.com/nvm-sh/nvm))
- **An AI coding tool** (Claude Code recommended for deepest integration)

### Optional

- **New Relic account** — only for `cloud`/`both` mode. Skip it to run local-only (the default).
- **User API key** (`NRAK-…`) — only needed to deploy dashboards and alerts

---

## Other Commands

```bash
preflight doctor               # Run 10 diagnostic checks and print actionable fix commands
preflight validate             # Check config for syntax errors and unknown keys
preflight update               # Pull latest version, rebuild, and offer to restart a running dashboard (source installs only — npm installs: npm install -g @newrelic/preflight@latest; Homebrew installs: brew upgrade preflight)
preflight local                # List running --local dashboard processes and live --stdio MCP processes
preflight local --clean        # Kill orphaned --local processes and --stdio processes with a missing binary (prompts for confirmation)
preflight uninstall            # Remove hooks and MCP config (prompts with a summary first)
preflight uninstall --yes      # Skip the confirmation prompt (for scripts and CI)
preflight uninstall --daemon   # Remove only the background dashboard daemon
preflight usage-reports status # Whether usage reports are on, and why
preflight usage-reports show   # Print exactly what usage reports send, and what they've sent
```

Add `--project` to `install`/`uninstall` to scope changes to the current directory only.

**WSL users:** `preflight setup` will ask which Claude Code you're running. You can also set it explicitly:

- `--windows-cc` — Windows Claude Code (the desktop app); uses `wsl.exe` hooks and Windows paths
- `--linux-cc` — Linux Claude Code installed via npm inside WSL

---

## Documentation

- [**ADVANCED.md**](docs/ADVANCED.md) — Configuration, dashboards, alerts, Terraform
- [**SCORECARDS.md**](docs/SCORECARDS.md) — New Relic Scorecard rules for team attribution
- [**ARCHITECTURE.md**](docs/ARCHITECTURE.md) — Data flow, component reference, and operating modes
- [**ADAPTERS.md**](docs/ADAPTERS.md) — Per-platform integration mechanism, setup steps, and known gaps
- [**FLEET_DEPLOYMENT.md**](docs/FLEET_DEPLOYMENT.md) — Roll out the Claude Code plugin to many machines with managed settings and MDM
- [**TROUBLESHOOTING.md**](docs/TROUBLESHOOTING.md) — Common setup and connection problems, and how to fix them
- [**CONTRIBUTING.md**](CONTRIBUTING.md) — Development, testing, submitting PRs
- [**SECURITY.md**](./SECURITY.md) — Security guidelines and best practices
- [**PRIVACY.md**](./PRIVACY.md) — Data collection inventory and pre-cloud checklist
- [**COMPLIANCE.md**](docs/COMPLIANCE.md): for security reviews, the data flow from the developer machine to New Relic, the controls at each hop, the New Relic certifications that cover stored data (such as SOC 2 and ISO 27001), and a security FAQ

---

## From Source

Develop, test, or run the latest unreleased version:

```bash
git clone https://github.com/newrelic-experimental/preflight
cd preflight
nvm use              # Switch to Node v24
npm ci               # Install dependencies from the lockfile
npm run build        # Build the server and the dashboard bundle
npm link             # Register preflight on PATH
```

Then run `preflight setup` as usual.

---

## License

Preflight is open source under the [Apache License 2.0](LICENSE).

---

## Contributing

We welcome contributions! See [CONTRIBUTING.md](CONTRIBUTING.md) for how to get started. Join the [New Relic Community](https://support.newrelic.com/s/) to share ideas, ask questions, or discuss features.

---

<div align="center">
  <p><strong>Built by New Relic • Designed for developers who use AI</strong></p>
</div>
