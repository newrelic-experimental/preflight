---
'@newrelic/preflight': patch
---

`nr_observe_get_agent_team_cost`, `nr_observe_get_platform_comparison` and `nr_observe_get_model_recommendation` now count a session that started before their window and was resumed inside it. Before, they picked sessions by start date, so that work was left out. The agent team and platform cost and tool-call figures count only the part inside the window. The model recommendation ranks such a session whole, as it ranks every session. Without `since`, the agent team and model recommendation results are unchanged.
