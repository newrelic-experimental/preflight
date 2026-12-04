---
'@newrelic/preflight': patch
---

Preflight now ships example configs for three setups in `examples/tiers/`: a solo developer, a small team on one shared account, and an IT-managed organization with a team account and a local archive. The fleet deployment guide has a new section on adding an org-wide tier with `preflight install --tier-file`, covering which event types are safe to send to a shared account and what an administrator cannot lock.
