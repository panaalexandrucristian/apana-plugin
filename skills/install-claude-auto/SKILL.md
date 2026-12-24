---
name: install-claude-auto
description: "Installs claude-auto, the wrapper that starts `claude`, writes a compact handoff when the context reaches 200k tokens and continues in a new session in the same terminal window, and puts it on PATH through ~/.zshrc. Use this whenever the user wants to install, set up, reinstall, update, repair or check claude-auto, or says things like \"pune claude-auto în zshrc\", \"instalează claude-auto\", \"fă claude-auto disponibil în terminal\", \"claude-auto: command not found\", even if they never say \"skill\". For removing it use apana:uninstall-claude-auto instead."
---

# install-claude-auto

`claude-auto` is a Python wrapper you start instead of `claude`. When the context of the running session reaches the threshold (200000 tokens), it writes a handoff note with the apana plugin's compact-handoff skill, ends that session and starts a fresh `claude` that reads the note, all in the same terminal window. Sessions started with plain `claude` are never affected: the hooks reach only the session the wrapper starts (through `--settings`), and `~/.claude/settings.json` stays untouched. A subagent that is working holds the handoff back (up to 30000 tokens above the threshold, `CLAUDE_AUTO_DEFER_EXTRA`): ending `claude` would end it without an answer. A subagent that is still unfinished when the handoff goes ahead (or that never announced its stop) is named by id in the prompt of the new session, which is asked to check it and relaunch it.

For an explicitly chosen **hook-free text interface**, read [managed mode](references/managed-mode.md) before recommending or running `claude-auto --managed`. It replaces the native terminal UI, adds no launcher hooks, and denies actions that need an interactive approval. It still requires organizational permission; installing it does not activate it.

This skill puts it in place. The bundled `scripts/install.py` does the work, so run it instead of copying files or editing `~/.zshrc` by hand. It is idempotent, and it saves the original rc once as `~/.zshrc.claude-auto.bak`.

## Steps

1. Run the installer:

   ```bash
   python3 -I ${CLAUDE_SKILL_DIR}/scripts/install.py
   ```

   It does three things:
   - copies `claude-auto`, its managed-mode module and test suites from `assets/` to `~/.claude/claude-auto/` (only what differs);
   - adds one marked block to the zsh rc (`$ZDOTDIR/.zshrc`, else `~/.zshrc`) that puts that folder on PATH. A block from an older install is updated in place, so there is never a second one;
   - checks the result: the script compiles, `claude-auto --version` reaches `claude`, and the compact-handoff script exists.

   Useful flags: `--dry-run` shows what would change and writes nothing (use it when the user wants to see first); `--no-rc` skips the rc edit; `--rc FILE` edits another file; `--run-tests` runs claude-auto's own test suite afterwards (about a minute; use it when the user asks to verify or after changing `assets/claude-auto`).

2. Read the output. Lines start with `ok`, `info`, `warn` or `fail`; a `warn` makes the exit code 1 even though the install went through.
   - `claude is not on PATH`: nothing to fix here; claude-auto cannot start a session without it. Tell the user.
   - `make_context.py was not found`: the apana plugin is missing, so the hook cannot write the note and no handoff will ever happen. Tell the user plainly; the fix is installing the apana plugin or setting `CLAUDE_AUTO_MAKE_CONTEXT` to the script. Do not make up a replacement.
   - `markers ... unbalanced`: the rc has half a block, probably from a hand edit. The installer left the rc alone on purpose, because guessing which lines to keep could damage it. Show the user the two marker lines (`# >>> claude-auto >>>` / `# <<< claude-auto <<<`) and ask what to do.
   - `mentions claude-auto outside the block`: a line the user wrote (an alias, an export). It is left alone, but it may shadow the PATH entry. Mention it.

3. Report in a few lines: what was new, updated or unchanged; that the rc got the block (and where the backup is); that the current terminal does not see the change until the user opens a new one or runs `exec zsh`; then `claude-auto` in place of `claude`. Quote the threshold line the installer prints.

## Things worth knowing

- **Do not print the rc file.** It often holds API keys and tokens. The installer never prints its contents, and you have no reason to either.
- **Why PATH and not an alias:** a PATH entry also works from scripts and non-interactive shells, and one marked block is easy to remove exactly.
- **Resuming a session.** Explicit session selectors such as `--resume` and `--continue` skip the initial cache warm-up so the requested session opens. Later automatic handoffs start a new session rather than reopening the original one.
- **Status at handoff.** The new session's first prompt includes what was reported as done, pending and next in the latest three sessions of this handoff chain, or fewer if fewer are available. Missing status is marked unconfirmed. Older sessions remain in the handoff archive.
- **Skill reload after handoff.** By default, the note does not ask the next session to reload skills. Set `CLAUDE_AUTO_SKILLS=all` for the previous behavior, or a comma-separated list of exact loaded names (for example `CLAUDE_AUTO_SKILLS=apana:logic-test-debug,android-cli`). Unset, empty and `none` disable reload instructions; `none`/`all` are case-insensitive. The one exception is `caveman` (also as `plugin:caveman`): if the closed session called it, the note asks the next session to reload it whatever the setting is, because that mode stays on until the user ends it. Names absent from the session are omitted and logged; if no names match or listing fails, the handoff still proceeds without reload instructions. This does not apply to manually created handoffs.
- **The threshold** is the default in `assets/claude-auto` (`env_num("CLAUDE_AUTO_TOKENS", 200000)`, and the same number in the docstring). Before a tool call the guard hands off earlier, `CLAUDE_AUTO_PRETOOL_MARGIN` (default 15000) tokens below the threshold, so at 185000. For one run: `CLAUDE_AUTO_TOKENS=120000 claude-auto`. For good: the user exports that variable in their own rc, outside the marked block; or the default in `assets/claude-auto` is changed and the installer run again.
- **Edit `assets/`, not `~/.claude/claude-auto/`.** The assets (in the apana plugin repository, `skills/install-claude-auto/assets/`) are the source of truth and every install overwrites the installed copy, so a fix made only there disappears. This is also what lets the install work again after an uninstall. A change to `assets/` reaches the user only after a plugin release and `claude plugin update apana@apana-private`, then a new run of this skill.
- **Tests.** `assets/test_claude_auto.py` (claude-auto, offline, about a minute) and `scripts/test_setup.py` (this skill and `apana:uninstall-claude-auto`, on a throw-away HOME). `scripts/live_check.py` runs scenarios with a real `claude --model haiku` in a pty; it uses real sessions (cost), so run it only when the user asks or after a change to the wrapper's signal, lock or argument handling.
- **Other settings** (`CLAUDE_AUTO_NEXT_ARGS`, `CLAUDE_AUTO_COOLDOWN`, `CLAUDE_AUTO_MAX`, ...) are documented at the top of `claude-auto`. Read the docstring there only if the user asks about one.
- Handoff notes and `auto.log` go to `~/.claude/handoffs/auto/`.
