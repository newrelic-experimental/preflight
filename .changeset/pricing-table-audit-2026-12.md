---
'@newrelic/preflight': patch
---

Corrects and extends the built-in model pricing table after checking it against the vendors' live pricing pages. `mistral-large-4` and `mistral-large-latest` now cost $0.70 / $2.10 per million input / output tokens (`mistral-large-4` was priced at $1.36 / $4.18, about twice the real cost). `gpt-5.6-sol` returns to its list price of $5 / $30 now that OpenAI's promotional rate has ended, and `gemini-4-argon` bills at Gemini 4 Carbon's $4 / $20, the rate Google now routes it to. New models are priced: Claude Fable 5.2 and Mythos 5.2 (direct and on Bedrock), GPT-6.3 Astra, GPT-6.2 Astra, GPT-6.2 Sol, GPT-6.1 Terra, MAI Code 2 and MAI Code 2 Flash (at their promotional rates until 2027-05-17), and Gemini 4 Carbon, Neon, Helium and Hydrogen. The retired `open-mistral-nemo` model ID no longer prices at $0 in historical backfills.
