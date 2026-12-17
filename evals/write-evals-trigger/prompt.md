---
name: write-evals-trigger
runs: 2
model: haiku
max_turns: 4
timeout_seconds: 120
allowed_tools: [Skill]
---

We have an LLM feature that sorts incoming customer support emails into one of five queues and decides whether to escalate to a human. Before we change its prompt, write the evals for it: what goes into the dataset, how each requirement is graded (code checks or an LLM judge), how to run them with the AI subscriptions we already pay for, and when the judge can be trusted. Do not claim to have run anything.
