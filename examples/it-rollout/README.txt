Preflight IT rollout: example files
===================================

Quick start: install-preflight.sh
---------------------------------
Minimum Preflight version: 1.82.0 (the first release with the per-tier "logs": false setting that
it-tier.json uses, on top of what 1.81.0 added: `preflight install` registers the MCP server at
user scope, plus `--tier-file` and the per-tier `collectorHost`). The script refuses a lower
--version before installing anything.

Keep these files together in one folder (your MDM package): install-preflight.sh,
it-tier.json, nr-preflight-key. Run it as root, once per machine.

  1. Dry run. Reports every problem at once and changes nothing:
       ./install-preflight.sh --check --version X.Y.Z --account-id <IT account id> \
           --key-file /path/to/it-license-key
  2. Real run: the same command without --check.

What it does, in order: checks the OS, the logged-in user, Node.js >= 22, npm, jq, that
@newrelic/preflight@X.Y.Z exists on the npm registry, and that the key file is a real
ingest key (not the placeholder, not an NRAK- user API key). Then it installs the package
globally at exactly that version (with --ignore-scripts, so root runs no dependency install
scripts), installs the helper and the key file, backs up the user's config, updates an nr-it
tier that is already in it, runs
`preflight install --target-user --tier-file --tier-position last`, which merges the nr-it
tier into the config and registers the MCP server at user scope, proves the helper prints a key
when run as that user, and runs `preflight validate` and `preflight doctor`. The license key
is never printed or logged.

  --version      exact version, no ranges, or the word `latest`. Use 1.82.0 or later (it has the
                 "logs": false setting and registers the MCP server at user scope during install). `latest` is looked up once
                 per run and logged as the exact version it resolved to (see "Keeping machines
                 up to date" below).
  --account-id   the IT account ID (replaces the placeholder in it-tier.json).
  --key-file     the IT ingest license key, one line. Copied to the key directory.
  --user         default: the macOS console user (or $SUDO_USER on Linux).
  --registry     npm mirror URL, if the machines must not reach the public registry.
  --install-node macOS only, needs root. Installs Node.js when it is missing or older than 22
                 (see "Node.js" below). Off by default.
  --tier-position first|last
                 where the IT tier goes. Default last: a developer's own account stays primary, so
                 the audit log (tool names, file paths, commands) goes to their account and not to
                 the IT account. first makes nr-it the primary tier. While it-tier.json sets
                 "logs": false, no account then receives the audit log, including the developer's
                 own, which is second.
                 A machine with no New Relic account of its own has nr-it as its primary tier even
                 at last. it-tier.json sets "logs": false, so nr-it does not receive the audit log
                 there, and the script installs it with a NOTE. If you remove "logs": false from
                 it-tier.json, a new install on such a machine is refused (FAIL, nothing is
                 changed), and an nr-it already in its config is still updated, with a WARN,
                 because the audit log then flows to the IT account on that machine.
  --libexec-dir / --key-dir / --log   override the install locations (see below).

A Jamf Scripts payload passes the mount point, computer name and user name as $1 to $3 before
the policy's own parameters. The script drops them when $1 is "/", so put the options above
in the policy's parameter fields.

Re-running with the same arguments changes nothing. Re-running with a newer --version
upgrades the package and keeps the config. The log is /var/log/nr-preflight-rollout.log.
Exit codes: 0 success, 1 a check or step failed (nothing half-applied before the install
step), 2 bad arguments, 3 installed, but the machine will not send data yet (for example the
Claude Code CLI is missing, the install could not register the MCP server at user scope, or
`preflight validate` failed). Treat 3 as a failure: fix the cause named in the WARN lines and
re-run, which is safe. `preflight doctor` warnings are repeated in the output but do not
change the exit code.

Before the first change to a user's config that does not yet have the nr-it tier, the script
copies it to config.json.pre-it-rollout.<timestamp>.<random>, made as that user with mode 600.
A re-run on a config that already has the tier makes no backup, so there is nothing to pile up.

If no one is logged in (macOS login window), the script stops with a clear message.
Re-run it when a user is logged in, or pass --user.

MCP server registration
-----------------------
`preflight install` writes the Preflight MCP server to ~/.mcp.json. Claude Code treats that
as a project file: it does not start the server until the user approves it in an
interactive prompt (a user who declines it sees it as "Rejected (see disabledMcpjsonServers
in settings)"), and it does not find the file at all when it is opened in a folder outside
the user's home. The hooks still write events to a local buffer, but nothing sends them to
New Relic, with no error anywhere.

`preflight install` therefore also registers the server at user scope with Claude Code's own
CLI, as the user. A user-scope server starts in every folder with no prompt, and it still
starts when the ~/.mcp.json entry was rejected. The script does not repeat that step. After the
install it reads ~/.claude.json and checks that the entry is there. When it is not, usually
because the Claude Code CLI is missing for that user, the script warns and ends with exit 3,
because that machine sends nothing yet. Install Claude Code and re-run the script, which is
safe to re-run. The install's own message about the missing CLI is in the log file. To
register it by hand instead, see "Register the MCP server at user scope" in
docs/FLEET_DEPLOYMENT.md.

The script also reads back, after the install, that the hooks, the MCP entry (in ~/.mcp.json and at user scope)
and a cloud or both mode are in place, repeats the `preflight doctor` failures and warnings in its own
output, and warns when Claude Code is already running for the user (they must quit it fully
and start it again).

Node.js
-------
The script needs Node.js 22 or later installed system-wide (/usr/local/bin or
/opt/homebrew/bin). A copy managed by nvm, volta or fnm lives in a user's home and is not
visible to a script that MDM runs as root, so it does not count. Two ways to provide it:

  A. A separate MDM policy that installs the official Node.js .pkg first. This is the
     simplest to manage when IT already ships Node.
  B. Pass --install-node. When Node.js is missing or older than 22, the script downloads
     exactly Node.js 22.23.5 from https://nodejs.org, refuses it unless the SHA-256 matches
     the value pinned in the script and the package is signed by the Node.js Foundation
     (Apple team ID HX7739G8FX), then installs it with `installer`. A failed check installs
     nothing. Machines that need a proxy must have https_proxy set, and nodejs.org must be
     reachable. The npm registry check is skipped in --check when Node is about to be
     installed, and runs right after the install, before Preflight is touched.

To move to a newer Node.js 22 release, change NODE_VERSION, NODE_PKG_SHA256 and
NODE_PKG_TEAM_ID together near the top of install-preflight.sh, after copying the new hash
from https://nodejs.org/dist/vX.Y.Z/SHASUMS256.txt.

Before the first fleet run, confirm the team ID once on a pilot Mac: download the .pkg and
run `pkgutil --check-signature node-v22.23.5.pkg`. If the ID differs, the script stops with
"not signed by Apple Developer Team" and installs nothing.

The sections below describe each file and the manual steps the script automates.

Where each file goes on a user's machine
----------------------------------------
File in this folder      Install at                                                          Owner / mode
install-preflight.sh     run by MDM as root; not installed on the machine
nr-preflight-key         /usr/local/libexec/nr-preflight-key                                 root, 0755
it-license-key           /Library/Application Support/NewRelic/Preflight/it-license-key      root, 0644
                         (not in this folder: your MDM writes it from its secret store, and the
                         script copies the file you pass with --key-file)
it-tier.json             not installed; input to `preflight install --tier-file` (the nr-it tier definition)
example-input-config.json / example-output-config.json
                         not installed; show what the merge does to a real-shaped config. Every key
                         and ID in them is fake (account 999). The output is what the real merge
                         (`preflight install --tier-file --tier-position last`) produces from the
                         input, not written by hand.

The merged result is each user's own ~/.newrelic-preflight/config.json (0600, owned by
the user). `preflight install --target-user` writes it as that user, so install-preflight.sh
needs no chown. If you write the file yourself as root instead, chown it back to the user and
keep mode 0600.

Order of operations
-------------------
1. Write it-license-key (the IT account's ingest license key, one line).
   Deliver it through your MDM secret mechanism. Do not commit the real key anywhere.
2. Install nr-preflight-key. It reads it-license-key and prints only the key.
3. Merge it-tier.json into each user's config. Edit "accountId" in it-tier.json
   (1234567 is a placeholder) to the IT account's ID, then run, as root:
     preflight install --target-user USER --tier-file /abs/path/it-tier.json --tier-position last
   The path must be absolute and readable by USER: the install reads it as that user.
   --tier-position first makes nr-it the primary tier; last appends it and the user's own
   account stays primary. install-preflight.sh does this step, with last as its default and
   --tier-position first to make nr-it primary. The merge leaves a tier of the same name as
   it is, so the script first updates an nr-it that is already in the config (see below).
4. Restart the user's AI tool so Preflight reloads the config.

What the merge produces
-----------------------
The user's own account stays the primary tier (audit log, OTLP, send-health, gauges) and
keeps every event type. nr-it is added after it, with the safe-shared event types and
metrics: true, so the FROM Metric dashboards work in the IT account too.
Users who already have their own `tiers` array keep it as-is; only nr-it is added.
A user whose mode is "local" or unset ends up in "both".

Updating an nr-it that is already in a config
---------------------------------------------
Running the install twice changes nothing, and the merge leaves a tier of the same name as
it is. So an nr-it written by an earlier run, for example with event types ["*"] and in first
position, would never change. install-preflight.sh therefore compares the nr-it tier in the
user's config with it-tier.json (account, helper path, region, event types, metrics, logs) and with
--tier-position. When they differ it backs the config up, then rewrites only that tier: the
body comes from it-tier.json, and the tier moves to the end (or the start with first). When
nr-it is the user's only New Relic tier it stays where it is. The file is written as the user,
mode 600, and replaced in one step. When nothing differs there is no backup and no change, so
a scheduled re-run is safe.

Event types and collectorHost in it-tier.json
---------------------------------------------
eventTypes lists the 11 safe-shared event types: AiProxyRequest, AiCodingTask, AiSubagentTurn,
AiRetryAlert, AiTurnCost, AiSkillRun, AiWorkUnit, AiSkillRunSummary, AiContextSnapshot,
AiBudgetWarning and AiObservabilityHealth. They carry counts, durations and costs, with no
file paths or commands. The personal-only types (AiToolCall, AiMcpToolCall, AiWorkflowRun,
AiAntiPattern, AiAuditEvent, AiSkillRunNote) are left out, so the IT dashboards that read them
(security audit, file lists, command log) stay empty. A dashboard built on the aggregated
gauges still works, because metrics is true. The gauges carry developer, session_id, repo_url, project_id and a tool
attribute with tool names (ai.tool.call_count and similar, and MCP tool and server names in
ai.mcp.tool_popularity), but no file paths or commands.

The primary tier alone receives the audit log entries (tool names, file paths, commands),
whatever eventTypes lists. "logs": false in it-tier.json (Preflight 1.82.0 and later) stops
that log reaching nr-it, so no file paths or commands reach it even where nr-it is the only New Relic tier,
and the script accepts a new install there at the default position. nr-it still goes last by
default so a developer's own account stays primary. "logs": false does not cover OTLP export,
which is off unless a user turns it on, and the gauges still carry developer, session_id,
repo_url, project_id and tool names.
Data sent before this setting was in place stays in the IT account until someone deletes it.

collectorHost sits inside destination in it-tier.json and is set to "us". It is a per-tier
setting: it applies to nr-it only, so the user's own "default" tier and any collectorHost the
user's config already has are left alone. Set it to the region of the IT account ("us", "eu",
"jp", "gov", "staging", or a literal host), or delete the line to let nr-it use the user's
top-level collectorHost, then its own key's prefix. Note that a user whose own key starts with
eu01 has an implicit top-level "eu", so a tier without its own collectorHost would inherit it;
set one explicitly, such as "us", when the IT account is not in that region.
One exception: a user whose config has no key at all gets nr-it's key as the top-level key, and
nr-it's collectorHost is copied to the top level with it, unless the config already has one.
install-preflight.sh prints a NOTE with the region nr-it will use, and which one the user's
own config sets.
An older it-tier.json with "collectorHost" beside "destination" (not inside) still works: the
merge moves it inside.

Keeping machines up to date
---------------------------
Preflight's own auto-update (`preflight schedule`, `preflight update`) only works on a git clone,
and is macOS only, so it does nothing for the global npm install this script makes. To get
version bumps without a new rollout, have your MDM run this script on a schedule (for example
daily or weekly, as root) with `--version latest`:

  ./install-preflight.sh --version latest --account-id <IT account id> --key-file /path/to/it-license-key

Each run looks up what `latest` is, upgrades the package only when it differs, and leaves a
config that already has the nr-it tier alone (no new backup file either). The log line
"'latest' is @newrelic/preflight@X.Y.Z" shows what each machine got. Users pick up the new
version when they next restart their AI tool. Trade-offs: every machine follows `latest` on
its own schedule, so you cannot hold the fleet on a known-good build while a bad release is
investigated. A middle way is a pilot group on `latest` and everyone else on an exact
`--version` that you bump once the pilot looks fine. The log grows by a few lines per run;
rotate /var/log/nr-preflight-rollout.log if you run it often.

Requirements
------------
Needs Preflight 1.82.0 or later: `preflight install --tier-file`, the per-tier `metrics` flag, the
per-tier `collectorHost`, the user-scope MCP registration (all 1.81.0) and the per-tier `logs` flag
(1.82.0) ship in it. A build older than 1.82.0 does not know `logs`, so it would keep sending
the audit log.
The script stops after the package install, before touching any config, if the installed version
lacks --tier-file. Older builds ignore `metrics`, so the old account just keeps events only.

it-license-key
--------------
The license key is an ingest key, not a user API key (NRAK-...). It is readable by every
local user because Preflight runs the helper as the logged-in user. If that is not
acceptable, replace the body of nr-preflight-key with a Keychain read or a secrets-manager
CLI. A Keychain read can show an access prompt on first use; see docs/ADVANCED.md
("Secret Helper Commands").

nr-preflight-key
----------------
Exit 1 if it-license-key is missing or empty. That stops Preflight at startup with a clear
licenseKeyCommand error. Edit KEY_FILE in the script if your MDM writes the key elsewhere.
Contains no real key.

Deploying dashboards and alerts is separate and uses a user API key (NRAK-...) per account:
  NEW_RELIC_API_KEY=NRAK-... NEW_RELIC_ACCOUNT_ID=<id> preflight deploy-dashboards --all
Do not distribute an NRAK to users.
