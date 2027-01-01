---
name: decision-save
description: "Automatically records confirmed project decisions in docs/decisions/DECISIONS.md, extracting larger decisions into docs/decisions/NNNN-<slug>.md and updating superseded/reversed statuses. Use whenever a concrete design, architecture, tooling, process, or scope decision is confirmed in the session, or when asked to save a decision. Romanian: salveaza decizia, tine minte ce am decis, actualizeaza deciziile."
---

# decision-save

Records confirmed decisions in this project's decision log (`docs/decisions/DECISIONS.md`). This skill is project-only and is not part of the `apana` plugin.

## What to save (and what to skip)

- **Save:** Confirmed choices about architecture, behavior, tooling, file layout, process, or scope — including *why* it was chosen and any alternatives explicitly rejected.
- **Skip:** Brainstorming, unconfirmed suggestions, hypotheticals, routine bug fixes with no design choice, or duplicate entries already in `DECISIONS.md`. Use `open` only if the user explicitly wants an unresolved decision tracked.

## Steps

1. **Read `docs/decisions/DECISIONS.md`** (create it with its standard header if missing). Find:
   - The highest existing `D-NNNN` ID (next ID is `+1`, zero-padded to 4 digits).
   - Whether an identical decision is already recorded (if so, skip or update only if new info/status changed).
   - Whether the new decision replaces or undoes an existing `active` decision.
2. **Decide inline vs. extracted file:**
   - **Inline** (stay in `DECISIONS.md`): concise entry, `<= 5` lines and `<= 400` characters, with no long alternatives list, trade-offs, or evidence excerpts.
     ```markdown
     - **D-NNNN** | `active` | YYYY-MM-DD | *Short title* — 1-line summary of the decision. Why: short reason. *(Scope: area)*
     ```
   - **Extracted** (create `docs/decisions/NNNN-<kebab-slug>.md`): anything `> 5` lines, `> 400` characters, or containing rejected alternatives, consequences, links, or multi-paragraph rationale.
     - Put only a 1-line index entry in `DECISIONS.md`:
       ```markdown
       - **D-NNNN** | `active` | YYYY-MM-DD | *Short title* — 1-line summary. *(Scope: area)* → [details](NNNN-<kebab-slug>.md)
       ```
     - Write `docs/decisions/NNNN-<kebab-slug>.md` using this template:
       ```markdown
       # D-NNNN: Short title

       - **Status:** active
       - **Date:** YYYY-MM-DD
       - **Scope:** area or paths
       - **Supersedes:** none (or D-XXXX)
       - **Source:** request, plan, commit, or conversation

       ## Context
       What needed to be decided and why.

       ## Decision
       What was chosen.

       ## Alternatives rejected
       - Option — why rejected.

       ## Consequences
       Key trade-offs, constraints, or follow-up work.
       ```
   - If an **existing inline decision** grows past the threshold when updated, extract its full content into `docs/decisions/NNNN-<kebab-slug>.md` and replace the inline line with the compact link line.
3. **Update superseded/reversed history:** Never delete old entries. If the new decision replaces `D-XXXX`, update `D-XXXX` in `DECISIONS.md` to `` `superseded` by `D-NNNN` `` (and update `Status:` / `Superseded by:` in its detail file if it has one). If a decision is undone with no replacement, mark it `` `reversed` `` with a brief reason.
4. **Report briefly:** State what was saved (ID, title, inline vs. extracted path, and any older ID marked `superseded`/`reversed`). Do not commit or push unless asked.
