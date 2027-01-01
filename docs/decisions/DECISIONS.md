# Decisions

Project decision log (source of truth for confirmed decisions).

## Rules

- **One index, small detail files:** Short decisions (<= 5 lines and <= 400 chars, no long alternatives/evidence) stay inline below. Larger decisions move to `docs/decisions/NNNN-<slug>.md`, leaving only a 1-line summary and link here.
- **Statuses:** `active` | `superseded` (replaced by a newer ID) | `reversed` (undone without replacement) | `open` (not confirmed yet).
- **History:** Never delete old decisions. When a new decision replaces an older one, mark the old entry `superseded by D-NNNN` and link back with `Supersedes: D-XXXX` in the new entry.
- **Default reads** use `active` entries only; include `superseded`/`reversed`/`open` when asked about history or rationale.

## Log

- **D-0001** | `active` | 2027-01-01 | *Markdown decision log with two project-only skills* — Store decisions in `docs/decisions/DECISIONS.md`, extract larger ones to `docs/decisions/NNNN-<slug>.md`, and use `.claude/skills/decision-read` and `.claude/skills/decision-save` (excluded from the `apana` plugin). Why: simple git-versioned history without noise or plugin coupling. *(Scope: docs/decisions, .claude/skills)*
