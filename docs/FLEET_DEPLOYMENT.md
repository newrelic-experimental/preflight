---
title: Fleet Deployment
description: Roll Preflight out to a fleet of Claude Code machines with managed settings and MDM, with no per-user files touched.
---

# Fleet Deployment

This page is for an administrator rolling Preflight out to many machines
running Claude Code, through Jamf or another MDM tool or a file-based
configuration manager. It uses Claude Code's
[managed settings](https://code.claude.com/docs/en/managed-settings) to install
the [plugin](./PLUGIN.md) and to hand every machine the same Preflight
configuration. Preflight itself needs no machine-level config file for this.

Nothing under `~/.claude/` or `~/.newrelic-preflight/` is written by your MDM
script. (The npm-package alternative in
[Installing the npm package from a root-run script](#installing-the-npm-package-from-a-root-run-script)
does write there, as the user.) Claude Code applies managed settings above every user and project
setting, so a developer cannot override a key you set.

## What to deploy

One managed settings document does three jobs.

- `extraKnownMarketplaces` registers the Preflight marketplace.
- `enabledPlugins` turns the plugin on.
- `env` hands the plugin's MCP server its configuration.

```json
{
  "extraKnownMarketplaces": {
    "newrelic-preflight-marketplace": {
      "source": {
        "source": "github",
        "repo": "newrelic-experimental/preflight",
        "ref": "v<version>"
      },
      "autoUpdate": false
    }
  },
  "enabledPlugins": {
    "newrelic-preflight@newrelic-preflight-marketplace": true
  },
  "env": {
    "NR_AI_MODE": "cloud",
    "NEW_RELIC_LICENSE_KEY": "<your-license-key>",
    "NEW_RELIC_ACCOUNT_ID": "1234567",
    "NEW_RELIC_AI_ORG_ID": "<org-identifier>",
    "NEW_RELIC_AI_TEAM_ID": "<team-identifier>"
  }
}
```

> **Warning:** a `ref` tag from before the plugin pinned its server, whose
> `plugin/.mcp.json` launches `@newrelic/preflight@${NEW_RELIC_AI_PREFLIGHT_VERSION:-latest}`,
> gets a server that follows npm's `latest`. See
> [PLUGIN.md](./PLUGIN.md#pinning-the-version-for-managed-deployments).

| `env` key                    | Purpose                                                                                                                                                                                                                                                    |
| ---------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `NR_AI_MODE`                 | `cloud` or `both`. Required, or a license key stops the server starting.                                                                                                                                                                                   |
| `NEW_RELIC_LICENSE_KEY`      | Ingest license key for the destination account.                                                                                                                                                                                                            |
| `NEW_RELIC_ACCOUNT_ID`       | Optional. Numeric account ID, 1 to 12 digits.                                                                                                                                                                                                              |
| `NEW_RELIC_AI_ORG_ID`        | Organization identifier stamped on every event.                                                                                                                                                                                                            |
| `NEW_RELIC_AI_TEAM_ID`       | Team identifier stamped on every event.                                                                                                                                                                                                                    |
| `NEW_RELIC_AI_USAGE_REPORTS` | Optional. `false` turns [usage reports](../PRIVACY.md#usage-reports-opt-in) off for every developer, who then isn't asked. `true` is ignored: each developer still chooses, and Preflight logs a warning and `preflight doctor` names the ignored setting. |

Set `<version>` in `ref` to the release you want. `ref` holds the plugin on
that release tag, and with it the hook collector bundled with the plugin and
the MCP server, which the plugin launches at its own version. Omit `ref` and
the plugin tracks `main`, which can carry unreleased changes.

The license key sits in a file readable by every local user. Use an ingest
license key scoped to this purpose, never a user API key (`NRAK-…`).

## Where to put it

Claude Code reads one managed source by default and ignores the others, so
pick one mechanism per machine.

| Platform      | Location                                                                                                       |
| ------------- | -------------------------------------------------------------------------------------------------------------- |
| macOS profile | Configuration profile for the `com.anthropic.claudecode` preferences domain                                    |
| macOS file    | `/Library/Application Support/ClaudeCode/managed-settings.json`                                                |
| Linux and WSL | `/etc/claude-code/managed-settings.json`                                                                       |
| Windows       | `C:\Program Files\ClaudeCode\managed-settings.json`, or the `HKLM\SOFTWARE\Policies\ClaudeCode` registry value |

A profile uses the same top-level keys as the JSON file, with nested objects as
dictionaries. If your organization already manages Claude Code settings, merge
the three keys above into the existing document or profile instead of adding a
second source. A second source would be ignored.

Claude Code's [Deploy managed settings](https://code.claude.com/docs/en/managed-settings)
page covers precedence between sources, and `/status` inside Claude Code shows
which one is in force.

## Who the data belongs to

The plugin's hooks and MCP server run as the user who is logged in, not as the
account your MDM script ran under. `developer` resolves from that user's
`$USER` (or `%USERNAME%` on Windows), lowercased and made safe for NRQL, so each
person is attributed individually without a per-machine setting.

## Prerequisites

- **Node.js 22 or later** on the `PATH` that Claude Code sees. The plugin starts
  its MCP server with `npx`. An app launched from the macOS GUI does not read
  your shell profile, so check the `PATH` of the launching environment rather
  than a terminal.
- **Network access** from each machine to npm (the server is fetched on first
  start) and to your New Relic ingest endpoints.

## Checking a machine

1. Run `/status` in Claude Code and confirm the setting sources line names your
   managed source.
2. Run `claude mcp list`. The Preflight server should show `Connected`.
3. Run `preflight doctor` if the npm package is also installed, or call the
   `nr_observe_health` tool from a session.

If the server shows `Failed to connect`, the most common cause is a license key
with no `NR_AI_MODE`. See [Cloud mode](./PLUGIN.md#cloud-mode) in PLUGIN.md.

## Installing the npm package from a root-run script

This is the per-user alternative to the managed settings above: it writes
`~/.claude/` and `~/.newrelic-preflight/` for the user instead of setting
machine-wide managed settings.

MDM tools such as Jamf run scripts as root, and `preflight install` configures
the home directory of whoever runs it. Add `--target-user` to configure the
logged-in user instead:

```bash
preflight install --mode cloud --target-user "$LOGGED_IN_USER" \
  --license-key-file /path/to/key --account-id 123456
```

The install re-runs itself as that user with their `HOME`, so `config.json`
(`0600`), `~/.claude/settings.json`, `~/.mcp.json` and the storage directory
belong to them, and nothing is written under root's home. The license key is
read as root and passed to the child through its environment, so the key file
can stay root-only and the key never appears in `ps`, except with `--copilot`,
where `copilot mcp add` still receives it as an argument. `--target-user` works
on macOS and Linux, and not with `--project` or `--kiro`. Without it, a root-run install warns
which home it is configuring.

Install `@newrelic/preflight` globally (`npm install -g`) before running this.
The child runs as the user, so it cannot read a `preflight` that `npx` put under
root's home, or a Node.js that lives there (for example one managed by `nvm`).

### Node.js

A root-run script needs Node.js 22 or later installed system-wide, for example in
`/usr/local/bin` or `/opt/homebrew/bin`. A Node.js managed by `nvm`, `volta` or `fnm`
lives in the user's home and root cannot see it, so it does not count. Install the
official Node.js `.pkg` with a separate MDM policy before the Preflight script runs.
Version 1.79.0 or later is required for `--tier-file` and a per-tier `collectorHost`.

### Register the MCP server at user scope

`preflight install` writes the MCP server entry to `~/.mcp.json`. Claude Code treats
that file as project scope. It does not start the server until the user approves it
in an interactive prompt, so for a new user the server shows as `Pending` or
`Rejected`. The hooks still write events to a local buffer, but nothing drains the
buffer and sends it to New Relic, and no error appears anywhere. A fleet user who
never saw the prompt sends no data.

A user-scope server starts in every folder with no prompt, and it still starts when the
`~/.mcp.json` entry was rejected. `preflight install` registers it at user scope itself
when it can find the Claude Code CLI, in `PATH` or in `~/.local/bin`, `~/.claude/local`,
`/opt/homebrew/bin`, `/usr/local/bin` or `~/.npm-global/bin`. A successful run prints
`MCP server registered at user scope`. Running it again replaces the entry, so a moved
`preflight` binary is picked up. The user-scope entry carries only the command and its
arguments. An `env` block you added to the `~/.mcp.json` entry is not copied, because the
CLI would take its values as command-line arguments.

Without that line, the install did not register the server. Either the release predates
user-scope registration, the install was a `--project` one, or the install printed a
warning and the command below: the CLI was not found, or the CLI refused the
registration. Run it as the target user once Claude Code is installed:

```bash
sudo -u "$LOGGED_IN_USER" -H claude mcp add --scope user newrelic-preflight \
  -- /usr/local/bin/preflight --stdio
```

Run it only when `claude mcp list` does not already show `newrelic-preflight` at user
scope, so a re-run adds no duplicate. `preflight uninstall` removes the user-scope entry
too, as long as it still finds Preflight's hooks or `~/.mcp.json` entry to remove. `--project`
and `--windows-cc` uninstalls leave it alone.

Users must quit Claude Code fully and start it again before the change takes effect.
Running the install again on a machine with a rejected or half-finished install is
safe and needs no uninstall first.

### Check that a machine is wired up

After a run, read back the result instead of trusting the exit code:

- `~/.claude/settings.json` has the Preflight hooks.
- `claude mcp list`, run as the user, shows `newrelic-preflight` connected.
- `mode` in `~/.newrelic-preflight/config.json` is `cloud` or `both`.
- `preflight doctor` shows no failures. Hold the rollout on any `✗`.

In New Relic, the first event per developer in the window shows when the rollout
reached them. A developer who already ran Preflight before the rollout shows the
start of the window instead, so judge only developers who are new to Preflight:

```sql
FROM AiToolCall SELECT min(timestamp), count(*) FACET developer SINCE 7 days ago
```

The tool name is the `tool` attribute on `AiToolCall`, not `tool_name`.

### Keeping machines up to date

`preflight schedule` and `preflight update` only work on a git clone and only on
macOS, so on a global npm install they refuse to run and exit with an error.
Re-run your MDM script on a schedule instead. Have it upgrade the package only when
the version you pin changes, and leave a config that already has your tier alone
(`preflight install --tier-file` does that, since a second run with the same tier
name changes nothing).

Pin an exact version for production machines, and move the pin once a pilot group
looks healthy. Following `latest` on every machine gives you no way to hold the fleet
on a known-good build while a bad release is investigated.

## Example rollout kit

[`examples/it-rollout/`](../examples/it-rollout) holds a tested starting point for the root-run script described above: `install-preflight.sh` checks the machine, installs a pinned `@newrelic/preflight`, merges an org tier, lets `preflight install` register the MCP server at user scope and reads the result back. Its README covers the arguments, the Node.js options, and how to deploy the dashboards to the org account with a user API key. Read it before the first run and run `--check` first. It changes nothing and reports every problem at once.

## Adding an org-wide tier

A tier sends a copy of each developer's events to an account or directory your organization owns, while the developer's own account keeps working. Managed settings `env` cannot express a `tiers` array, so add the tier with `preflight install --tier-file` in the same root-run script. It merges one tier into each user's `config.json` and leaves everything else in it alone.

Write the tier definition once and ship it with the script. Use a key helper so the license key is never written to `config.json`:

```json
{
  "name": "org",
  "destination": {
    "type": "nr",
    "licenseKeyCommand": ["/usr/local/libexec/nr-preflight-key"],
    "accountId": "1234567"
  },
  "eventTypes": ["AiCodingTask", "AiTurnCost", "AiSkillRunSummary", "AiBudgetWarning"],
  "metrics": true
}
```

```bash
preflight install --target-user "$LOGGED_IN_USER" \
  --tier-file /absolute/path/org-tier.json
```

The path must be absolute and readable by the user, because the install runs as that user. See [Adding a tier with `preflight install`](./ADVANCED.md#adding-a-tier-with-preflight-install) for everything the merge does. Three points matter for a rollout:

- **Developers keep their own account.** A developer's existing license key becomes a `default` tier that still receives every event and the aggregated gauges. Your tier is added beside it, so a developer can add more tiers of their own later. A second run with the same tier name changes nothing, so the script can run on every machine and on every upgrade.
- **Position decides who is primary.** By default your tier goes last, so a developer who already has a license key keeps their own account primary. On a machine with no key of its own, such as a new machine or a `local`-only config, your tier would be the only New Relic tier and so the primary, and `install` refuses unless you pass `--tier-position first` or the tier sets `"logs": false`. The primary tier alone receives the audit log entries (tool names, file paths, commands), OTLP and send-health counters, whatever its `eventTypes` say. Either give each developer their own key before adding your tier, or set `"logs": false` on your tier so the audit log is not sent to the organization account. Pass `--tier-position first` only when the organization account should receive all of that.
- **Choose event types for the audience.** `eventTypes` takes a list of types or `["*"]`. A shared account should list only the `safe-shared` types: aggregated counts, durations and costs, with no file paths or commands. `AiToolCall`, `AiMcpToolCall`, `AiWorkflowRun`, `AiAntiPattern`, `AiAuditEvent` and `AiSkillRunNote` are `personal-only`: they carry raw or lightly redacted per-call detail. Preflight warns when one is routed to any tier other than `default`, and then sends it. The full lists are in [Event-type sensitivity](./ADVANCED.md#event-type-sensitivity). Routing is by event type only, so there is no way to send a personal-only type with its detail removed.

Set `"metrics": true` on an account tier that should receive the aggregated gauges, or the dashboards and alerts that read `FROM Metric` stay empty there. The gauges carry `developer`, `session_id` and `repo_url` whatever `eventTypes` lists, as [PRIVACY.md](../PRIVACY.md#tiers--routes-events-to-additional-destinations) notes. Set `collectorHost` in the tier file when your account is not in the region the developer's own key selects. It applies to your tier only, so a developer's own `collectorHost` is never rerouted. A tier without one uses the config's top-level `collectorHost`, so a developer whose own account is in the EU should have the tier set `"collectorHost": "us"` if the organization account is in the US.

### Example configs

[`examples/tiers/`](../examples/tiers) holds a complete `config.json` for three common setups. Each passes `preflight validate` once the key helper scripts it names exist and print a key. Replace the account IDs and helper paths with your own.

| File                                                                         | Setup                                                                                                                                                                                                                                                                          |
| ---------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| [`solo-dev.json`](../examples/tiers/solo-dev.json)                           | One developer, nothing leaves the machine.                                                                                                                                                                                                                                     |
| [`small-team.json`](../examples/tiers/small-team.json)                       | Everyone sends to one shared account. No `tiers` array is needed. That account receives every event type, so everyone with access to it sees each other's file paths and commands. See [Who can see this data](../PRIVACY.md#who-can-see-this-data-in-your-new-relic-account). |
| [`enterprise-it-managed.json`](../examples/tiers/enterprise-it-managed.json) | The developer's own account stays primary. A team account receives safe-shared types and gauges, and an organization archive directory receives a subset.                                                                                                                      |

`enterprise-it-managed.json` shows a shape a developer's config can end up in, not something to copy to machines: copying it over a developer's `config.json` would replace their own settings.

### What an administrator cannot lock

Preflight reads one `config.json` per user, so a tier added this way is a default, not a policy. A developer who edits `config.json` can remove your tier, and the next run of your script adds it back. There is no machine-level layer that merges an administrator file under the user's, and no way to require a tier.

## What has been tested

- **Tested.** On Linux with Claude Code 2.1.304 and a `managed-settings.json` in
  `/etc/claude-code/`, values in the managed `env` reach the plugin's MCP
  server. A license key with no mode failed the server, and the same key with
  `NR_AI_MODE=cloud` connected.
- **Tested.** On one macOS machine, a Jamf policy ran the root script, installed
  the npm package, merged an org-wide tier with `--tier-file`, and registered the
  MCP server at user scope. A real Claude Code session then sent identical events
  to the developer's account and the org account. Pilot users who skipped the
  user-scope registration sent no data until it was added.
- **Tested.** On the same Mac, which had Node.js only through nvm (a root-run
  script cannot see that), `--install-node` verified and installed Node.js 22.23.5
  system-wide and the run completed. That run was on Preflight 1.79.0, before the
  script's current 1.81.0 minimum.
- **Tested.** On Linux, in a `node:22-bookworm-slim` container against Preflight
  1.81.0, the root-run script worked for root, with `--user`, with the
  Claude Code CLI missing and installed (including only under `~/.local/bin`), on a
  repeat run, with the tier first and last, and with Jamf-style arguments.
  `--install-node` is macOS-only. On Linux, install Node.js 22 or later first.
- **Not yet tested.** A Linux machine with no Node.js. A Mac with no Node.js and
  no version manager. A second Mac,
  and the script on macOS with Preflight 1.81.0 or later. Delivery as a macOS
  configuration profile through Jamf (the script route above is the tested
  one). Whether the managed `env` reaches hook processes. Whether Claude Code installs
  the plugin without a prompt on first launch, as opposed to an admin running
  `claude plugin install`. Whether changing `ref` moves a machine that already
  has the plugin to the new tag without `claude plugin marketplace update`.
  Confirm these on one pilot machine before widening the rollout.

## What this does not do

Preflight has no machine-level config file an administrator can lock, and no
installer subcommand that writes managed settings. Anything `env` cannot
express, such as a multi-tier `tiers` array, is added to the user's own
`~/.newrelic-preflight/config.json` with
[`preflight install --tier-file`](#adding-an-org-wide-tier). Packaged
installers for hosts without Node.js are tracked separately.
