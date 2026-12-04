---
name: opencode-claude-rules
description: "Makes OpenCode load the instruction files of Claude Code, global and per project (~/.claude/CLAUDE.md, ~/.claude/rules, and in each project CLAUDE.md, .claude/CLAUDE.md, CLAUDE.local.md and .claude/rules), by listing them in \"instructions\" in OpenCode's global config. Checks, previews and writes it, keeping the user's own entries and the config's comments. Use when OpenCode ignores a rule that Claude Code follows, when ~/.claude/CLAUDE.md or .claude/rules do not reach OpenCode, or when setting up OpenCode on a machine that already uses Claude Code. Romanian: \"OpenCode să folosească regulile din Claude Code\", \"încarcă CLAUDE.md și .claude/rules în OpenCode\"."
---

# opencode-claude-rules

OpenCode reads `AGENTS.md`, and `CLAUDE.md` only as a fallback. Most of what Claude Code reads never reaches it. This skill writes six entries into `"instructions"` in OpenCode's global config; OpenCode loads those files itself, in every project, so nothing runs afterwards.

What OpenCode 2.4.2 loads, without and with the entries (each row tried in a throw-away project with a unique marker per file; one run per case, model `github-copilot/claude-haiku-5.5`, an isolated config folder through `XDG_CONFIG_HOME`):

| Claude Code file | OpenCode alone | With the entries |
| --- | --- | --- |
| `~/.claude/CLAUDE.md` | only when `~/.config/opencode/AGENTS.md` does not exist; with one, the model answered that it did not see the text | always, and once when the native fallback loads it too |
| `~/.claude/rules/**/*.md` | not read (OpenCode's rules documentation lists only `~/.claude/CLAUDE.md`; not tried without the entry) | always, also from a subfolder and with `paths:` in the frontmatter (a throw-away home folder, one run) |
| `CLAUDE.md` of a project | only in a directory that has no `AGENTS.md` | also beside an `AGENTS.md`: the rules written below `@AGENTS.md` load, and so does the line `@AGENTS.md` itself; with no `AGENTS.md` the text loads once, not twice; a `CLAUDE.md` that is a symlink to `AGENTS.md`, or the other way round, loads once (three runs), while a plain copy of the same text loads twice (one run) |
| `.claude/CLAUDE.md`, `CLAUDE.local.md` | never | always |
| `.claude/rules/**/*.md` | never | always, found from a workspace two levels below the project root, with `**` over subfolders |

- **The entries, and where they are searched.** `CLAUDE.md`, `.claude/CLAUDE.md`, `CLAUDE.local.md` and `.claude/rules/**/*.md` are relative: OpenCode looks for them in each folder from the workspace up to the project root. They work from the global config, so no project needs a config of its own (tried with the entries only in the global config, n=1). `~/.claude/CLAUDE.md` and `~/.claude/rules/**/*.md` are read from the home directory. A file that does not exist is skipped.
- **Always loaded.** A rule with `paths:` in its frontmatter is loaded in every session, not only when a matching file is touched, as Claude Code does. This was the owner's choice, and a `paths:` rule in `~/.claude/rules` did load (one run).
- **A list kept as written.** The script adds only the entries that are missing, after the user's own, in the style of the list (one per line, with or without a trailing comma, or on one line). The other keys, the user's own entries and every comment stay.

## Steps

1. Look first, change nothing:

   ```bash
   node "${CLAUDE_SKILL_DIR}/scripts/claude-rules.mjs" --check
   ```

   Lines start with `ok`, `info`, `warn` or `fail`; a `warn` or a `fail` makes the exit code 1. If every entry is `ok`, say so and stop. If the user only asked to check, report and stop here. An `info` line lists the files of `~/.claude` that OpenCode will load.

2. Show what would change, write nothing:

   ```bash
   node "${CLAUDE_SKILL_DIR}/scripts/claude-rules.mjs" --dry-run
   ```

3. Write it, with the same command and no flag. The config is first copied to `<name>.bak-claude-rules-<time>`, then replaced by a rename. It is idempotent: a second run prints `nothing to change`. `--config-dir <dir>` works on another folder (default: `$XDG_CONFIG_HOME/opencode`, else `~/.config/opencode`; `opencode.jsonc`, else `opencode.json`, else a new `opencode.jsonc` with `$schema`). Then it runs the check again.

4. Handle what it reports:
   - `is not valid JSON or JSONC`: nothing was written. Show the user the file and the position from the message; do not fix it without asking.
   - `"instructions" is not an array` or `"instructions" appears more than once`: nothing was written. Show the value to the user and ask.
   - `also sets "instructions"` (the other of `opencode.json` and `opencode.jsonc`): OpenCode combines both lists. The entries there are not counted by the check; show the user `opencode debug config` and ask which file should hold them.
   - `has no CLAUDE.md or rules yet`: not a fault. The entries are in place and load files as soon as they exist.

5. Report in a few lines what changed and where the backup is. A session that is already running may not take the new entries: whether it does was not verified (OpenCode's documentation says changes to local instruction files and config reload by themselves), so tell the user a new session surely does. Do not restart OpenCode or its service yourself.

## Limits

- Only the files of the six entries. The managed policy file of Claude Code (`/Library/Application Support/ClaudeCode/CLAUDE.md`, `/etc/claude-code/CLAUDE.md`) is not listed; it did not exist on the machine this was made on.
- `@path` imports in a `CLAUDE.md` are not expanded: a file imported by `@docs/extra.md` did not reach the model (one run). The common `@AGENTS.md` import is harmless, since OpenCode loads `AGENTS.md` itself.
- `claudeMdExcludes` and Claude Code's stripping of the frontmatter and of block-level HTML comments are not applied.
- `.claude/rules` in a folder below the workspace is not found: a rule in `pkg/.claude/rules` did not load when OpenCode started in the project root (one run). A rule in a folder from the workspace up to the project root does.
- With `OPENCODE_DISABLE_PROJECT_CONFIG=1` the relative entries are searched in the global config folder, so no project file loads (one run: nothing loaded). OpenCode's documentation says the same for a workspace outside the project (not tried). The two `~/.claude` entries still apply.
- A rule file created while a session runs is not found until the next config change or a new session: OpenCode's documentation says new files matching a glob load on the next config change (not tried).
- The files are loaded as instructions and not enforced; a rule that names a Claude Code tool (`Agent`, `claude -p`) reaches OpenCode as written and means nothing there.
- A project file is trusted as much as its `AGENTS.md`: a repository cloned from someone else can put rules in `.claude/rules` that OpenCode now loads without asking.

## Undo

Delete the entries you do not want from `"instructions"` in the config, or copy the newest `opencode.jsonc.bak-claude-rules-<time>` back over it. A file the script created has no backup; delete it.

## Tests

From the root of the apana repository: `node --test skills/opencode-claude-rules/scripts/test/*.mjs` (also part of `npm test`). They work only on throw-away folders and never touch the real OpenCode config or `~/.claude`.

