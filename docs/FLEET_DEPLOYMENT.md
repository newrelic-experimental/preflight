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

## What has been tested

- **Tested.** On Linux with Claude Code 2.1.304 and a `managed-settings.json` in
  `/etc/claude-code/`, values in the managed `env` reach the plugin's MCP
  server. A license key with no mode failed the server, and the same key with
  `NR_AI_MODE=cloud` connected.
- **Not yet tested.** Delivery as a macOS configuration profile through Jamf.
  Whether the managed `env` reaches hook processes. Whether Claude Code installs
  the plugin without a prompt on first launch, as opposed to an admin running
  `claude plugin install`. Whether changing `ref` moves a machine that already
  has the plugin to the new tag without `claude plugin marketplace update`.
  Confirm these on one pilot machine before widening the rollout.

## What this does not do

Preflight has no machine-level config file an administrator can lock, and no
installer subcommand that writes managed settings. Anything `env` cannot
express, such as a multi-tier `tiers` array, still comes from the user's own
`~/.newrelic-preflight/config.json`. Packaged
installers for hosts without Node.js are tracked separately.
