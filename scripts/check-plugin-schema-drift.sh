#!/usr/bin/env bash
# Usage: check-plugin-schema-drift.sh <live-schema-file>
# Fails with a unified diff when the live Agent Plugins 1.0.0 plugin schema
# differs from the vendored copy that test/plugin-manifest.test.ts validates
# kiro-power/plugin.json against. The schema URL is versioned, so a difference
# means upstream edited it in place: review the diff, then copy the live file
# over the fixture.
set -euo pipefail

fixture="$(dirname "$0")/../test/fixtures/agent-plugins-1.0.0-plugin.schema.json"
live="${1:?usage: check-plugin-schema-drift.sh <live-schema-file>}"

if diff -u --label vendored "$fixture" --label live "$live"; then
  echo "Vendored Agent Plugins schema matches the live one."
else
  echo "::error::The live Agent Plugins 1.0.0 plugin schema differs from test/fixtures/agent-plugins-1.0.0-plugin.schema.json (diff above)."
  exit 1
fi
