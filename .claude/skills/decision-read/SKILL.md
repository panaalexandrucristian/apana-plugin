---
name: decision-read
description: "Reads project decisions from docs/decisions/DECISIONS.md and linked detail files (docs/decisions/NNNN-*.md). Use before making design, architecture, or scope choices, or when asked what was decided, why something was chosen, or what is still open. Romanian: ce am decis, istoricul deciziilor, de ce am ales X, citeste deciziile."
---

# decision-read

Read-only lookup over this project's decision log (`docs/decisions/DECISIONS.md`). Answer in the user's language.

## Rules

1. **Always start with the index:** Read `docs/decisions/DECISIONS.md` first. Do not scan all detail files blindly.
2. **Default to `active` decisions:** Ignore `superseded` and `reversed` entries unless the user asks about history, why something changed, or a specific older ID. Mention `open` decisions clearly as unconfirmed, never as decided.
3. **Open only relevant detail files:** When a matching index line links to `docs/decisions/NNNN-<slug>.md`, read that file to get the full context, rejected alternatives, consequences, and source.
4. **Cite IDs and paths:** Reference every decision you use by its ID (e.g. `D-0001`) and file path (`docs/decisions/DECISIONS.md` or `docs/decisions/0002-...md`).
5. **Do not invent decisions:** If the log does not cover the question (or `docs/decisions/DECISIONS.md` is missing), say so plainly and do not infer an unrecorded decision.
6. **Check for conflicts:** If the current request contradicts an `active` decision, point out the decision ID and ask whether to keep it or supersede it (then use `decision-save` once confirmed).
