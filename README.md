# apana

A Claude Code plugin (with an OpenCode 2.4.x side, see [OpenCode](#opencode)) with commands, skills and hooks that do not need the jev plugin (only `android-navigate` calls Jev, over its direct API with the user's own key). Split out of `jev-mcp-private` (the `jev` plugin) on 2026-10-19.

Install:

    claude plugin marketplace add panaalexandrucristian/apana-plugin
    claude plugin install apana@apana-private

Update on each machine: `claude plugin marketplace update apana-private && claude plugin update apana@apana-private`.

## Skills

| Skill | What it does |
| --- | --- |
| `apana:compact-handoff` | Writes a compact handoff of the current session (or of a named OpenCode session) for a new session to continue from. |
| `apana:compact-session` | Compacts the active conversation in the same session, with verified text and recoverable local archives; explicit invocation only. |
| `apana:class-graph` | Kotlin/Java: where a function starts and ends, who uses a class or member, dependency chains between classes. |
| [`apana:write-blood-apps`](skills/write-blood-apps/SKILL.md) | Loads a working manual for Anomaly's Blood: language rules, project setup, runnable examples and versioned references for writing and verifying applications. |
| `apana:logic-test-debug` | Rules for reading Boolean conditions, testing combined conditions and debugging; started by a hook on code prompts. |
| `apana:variant-check` | Before a matcher or filter over text is written or changed: lists every distinct variant of the matched token in the real data (script with counts) and requires a before/after diff. |
| `apana:challenge-task` | Asks ten questions about any task's necessity, duplicated work and tool calls, alternatives, retries, independent checks, and measurable outcomes. |
| `apana:explica-clar` | A mode, switched on by the user, in which every explanation is clear. |
| `apana:android-emulator-tuning` | Find Android Emulator source, audit effective AVD settings, tune graphics and boot, or update the SDK emulator package and verify boot. |
| `apana:android-navigate` | Uses the bundled CLI to reach and verify the screen under test in a running Android app. |
| `apana:android-ui-step` | Taps a label on an Android emulator and prints a digest of the new screen. |
| `apana:review-diff` | Ask what to review (uncommitted changes, a commit, a PR) when given no argument; a fresh reviewer subagent, without the conversation that produced the code, first hunts for defects in every changed behavior (it traces the behavior from its real entry point to its observable result, tries to break its invariant and asks whether a test would fail for a realistic change), then challenges every changed hunk and every new class of the diff (why, necessary, aligned with the project standard, in the right place, optimal) and gives every added or changed test its own row, in one report that lists the confirmed defects first; the main agent applies its exact edits only on the state the reviewer saw, then has a fresh reviewer check the result in a full pass or a targeted confirmation. A bundled read-only script (`diff-target.mjs`) lists the files and hunks of the target, takes and verifies a snapshot of the reviewed state, prints its whole patch for the reviewer's brief, and checks a batch of edits against it before any write. |
| `apana:make-plan` | Write a plan that is grounded before it is drafted. It asks only the functional questions the repository cannot answer (plain wording, one batch, a recommended answer for each) and answers every technical question itself; it runs the research of `review-plan` first (project standards, official practices, the newest comparable implementations, the application's layers), drafts at least two approaches, compares each with pros and cons and keeps one. The plan has phases, is test-first (unit tests and an end-to-end test, on a device for Android), changes only what is necessary, lists the network requests before and after and justifies each new one against the responses the flow already receives, moves files with `git mv` and has no assumptions and no open questions. Every step is saved in files outside the repository (`~/.claude/plans/make-plan/<time>-<slug>/`, `00-request.md` to `plan.md`, plus `05-files-read.md`, the project files each agent of the plan read and which parts, rewritten after every step and given to every reviewer as context) and nothing is committed; fresh reviewers then review the plan in rounds (2 by default; in OpenCode each round is a wave, one fresh reviewer for each phase of the plan and for three fixed concerns, at most nine, started together and merged by `review-wave.mjs`; in Claude Code each round is one reviewer). |
| `apana:review-plan` | Ask what plan to review when given no argument; four subagents first (one finds written project standards, one looks up official best practices, one finds the most recently introduced comparable implementations with `git log`, one maps the application's layers), then a fresh reviewer subagent without the planning conversation checks each proposal across the layers it affects and challenges every step of the plan, every new class or file it adds and what it leaves out (why, necessary, aligned with the project standard, holds, in the right place, optimal); the plan text, never the code, is fixed and the pass repeated. |
| `apana:pr-convention-check` | Read-only check of a diff against the conventions of the repository: splits it into features and technical decisions, compares each decision with the 3-4 most recent comparable commits of a reference branch you name, and classifies deviations as justified, to fix or to decide. |
| `apana:opencode-agent-prompt` | Installs the optional `apana-build` agent with a concise prompt, leaving `build` on its native prompt. Also runs from `apana:opencode-setup`. |
| `apana:raspuns-50` | Opt into replies with 50 words plus a 50-word `Detalii?` section. |
| `apana:certain-decisions` | A mode, switched on by the user, instructing the model to take only 100% sure decisions in the session and search for more details first whenever unsure. |
| `apana:update-sessions` | Updates the apana plugin on disk, then types `/reload-plugins` at the empty prompt of every idle Claude Code session in iTerm2 and checks each `Reloaded:` line. Started by hand only; other terminals are skipped with the command to type. |
| `apana:uninstall-claude-scope` | Remove an old standalone launcher and its marked PATH block without removing reports or unrelated files. |
| `apana:install-claude-auto`, `apana:uninstall-claude-auto` | Put the `claude-auto` wrapper (a fresh session at a token threshold) on PATH, or remove it. |
| `apana:uninstall-opencode-auto` | Remove the former separate install of `opencode-auto` (the plugin does it by itself at the first terminal start after an update; the automatic handoff now comes with the plugin). Runs in OpenCode and in Claude Code. |
| `apana:opencode-claude-rules` | Check, preview or write the entries in OpenCode's global `"instructions"` that make it load the files Claude Code reads, global and per project: `~/.claude/CLAUDE.md`, `~/.claude/rules`, and in each project `CLAUDE.md`, `.claude/CLAUDE.md`, `CLAUDE.local.md` and `.claude/rules`. Keeps the user's own entries and the config's comments, and backs the config up first. |
| `apana:opencode-plugin-skills-sync` | Set up, check or repair a background job (LaunchAgent, systemd user unit or scheduled task) that keeps one link per skill of every enabled Claude Code plugin except apana in OpenCode's config folder, so plugin updates reach OpenCode by themselves. |
| `apana:opencode-claude-mem` | Check, preview, install or repair claude-mem 17.3.0 for OpenCode only: runs its installer with `--ide opencode` when the pinned version is missing, disables the plugin in Claude Code, stops its auto-updates, makes the worker summarise in batches with Claude Code's haiku, unifies git worktrees by remote, enables deduplication, filters temp workspaces, OpenCode interactive/todo tools, and claude-mem MCP tools, keeps startup context lean, adds the 3 best-matching memories, in full, to each prompt and neutralises its PostHog telemetry code in every installed script. No uninstall. |
| `apana:opencode-setup` | Check, preview or update, in one command, the skills that install something into OpenCode (`install-opencode-plugin`, `opencode-shell-guard`, `opencode-tool-mask`, `opencode-claude-rules`, `opencode-plugin-skills-sync`, `opencode-claude-mem`), by running their own scripts: one `ok`, `needs update` or `failed` line per skill, and only the skills that are not ok are updated, stopping at the first failure. An update first updates the apana plugin (`claude plugin update`) and runs the steps from the copy it installed. Adds no backups of its own; no uninstall. |
| `apana:opencode-shell-guard` | Check, preview or set bash as OpenCode's shell, link a plugin that refuses `grep` with advice to use `rg` and `find` with advice to use `fd`, and write a marked note in the `AGENTS.md` beside the config. Removes the old grep `permissions` rules and keeps the user's own rules and the rest of `AGENTS.md`. |
| `apana:opencode-tool-mask` | Check, preview, install or uninstall a link to an OpenCode plugin that, for openai, claude-agent and github-copilot, keeps the newest 20 turns of each request and every result of the person's latest prompt whole, and replaces older long `read`, `grep`, `glob`, `list`, `websearch` and `webfetch` results with a one-line note (`shell` output stays whole; the stored history is not changed). Moves a hand-made copy in `plugins/tool-mask` to a backup. |
| `apana:openrouter-connector` | Add, update, list or remove an OpenCode V2 provider `or-<slug>` based on OpenRouter that exposes exactly one model with its own key (Keychain plus a per-connector env var), so the model picker does not show the whole OpenRouter catalog. Optionally pins the upstream provider (`models.<slug>.body.provider`), using prices from the public OpenRouter endpoints API (`scripts/endpoints.py`, no key). Backs up and previews the config edit first; never writes or prints a key. Config loading checked on OpenCode 2.4.4 with an isolated config; whether `body.provider` reaches OpenRouter is not verified (needs a real request). In the OpenCode TUI, `/connect-openrouter` and `/disconnect-openrouter` do the same through dialogs and store the key in OpenCode's credential store (flow checked under a pty in an isolated 2.4.4; a real chat is not verified; the key prompt shows what is typed). |
| `apana:write-evals` | Writes evals for an AI model, LLM feature or agent: an eval plan with a measurable decision rule, a JSONL case set (normal, edge, adversarial, should-trigger and should-not-trigger), code checks and LLM-judge rubrics, and a bundled standard-library Python harness (`run`, `check-graders`, `compare`) that separates pass, fail, execution error, grading error and ungraded with denominators. Checks graders against known-valid and known-invalid examples, keeps judges UNVALIDATED pending human calibration and disagreement review, and compares answers in both orders. Uses the user's own Claude, ChatGPT or Google subscription CLIs and includes deterministic offline adapters. Derived in part from evals-ops of 0xDarkMatter/claude-mods (MIT), see `skills/write-evals/NOTICE`. |

OpenCode: see [OpenCode](#opencode) below. The skills that manage Claude Code itself (the launchers and their uninstallers, `install-claude-auto`, `update-sessions`) are Claude Code only.

## Android navigator CLI

With Node 22+, `adb` and the `android` CLI on your Mac, open the starting screen on the connected device and run:

```bash
node skills/android-navigate/scripts/android-navigate.mjs \
  --serial emulator-5554 --app com.android.settings \
  --goal 'Show the display and font size controls' \
  --expect '{"role":"SeekBar","description":"Font size"}' \
  --expect '{"role":"SeekBar","description":"Display size"}'
```

A package installation exposes the same CLI as `android-navigate`. With no `--expect`, Jev proposes whether the destination is open. Save stdout to a file and pass `--reject-arrival REPORT.json` with the same device, package and goal to continue from a screen whose Jev verdict you rejected. Screenshots are taken separately by the calling agent if needed.

The CLI reads credentials from macOS Keychain, preferring TypeSafe direct before OpenRouter. Set `JEV_PROVIDER=typesafe` or `JEV_PROVIDER=openrouter` to choose one. A missing key result includes the registration command. Progress is printed to stderr; stdout contains one JSON report with the current or last readable in-app screen, judgments, actions and timings. Exit codes: `0` for `reached`, `3` for `blocked`, `2` for invalid arguments. At a blocker, the report includes Jev's recommendation when one is available. The CLI stops when navigation needs text, authentication, a change to data or settings, or leaves the requested package.

## OpenCode

The supported line is OpenCode **2.4.x**, verified on **2.4.2** (the V2 plugin API; V1 is not supported). Either clone this repository and list the folder (a folder, not `opencode-plugin.js`) in `plugins` of `opencode.json` or `opencode.jsonc`, or use OpenCode's own Git install with your own Git credentials (`opencode plugin add github:panaalexandrucristian/apana-plugin`; the tests of this repository load the folder and an extracted `npm pack`, not a Git install). Restart OpenCode (or update the package) after a change: the text of the skills and commands is read when the plugin is set up, not watched.

**What runs there.** `android-emulator-tuning`, `android-navigate`, `android-ui-step`, `certain-decisions`, `challenge-task`, `class-graph`, `compact-handoff`, `compact-session`, `explica-clar`, `install-opencode-auto`, `install-opencode-plugin`, `logic-test-debug`, `make-plan`, `make-plan2`, `opencode-agent-prompt`, `opencode-claude-mem`, `opencode-claude-rules`, `opencode-plugin-skills-sync`, `opencode-setup`, `opencode-shell-guard`, `opencode-tool-mask`, `openrouter-connector`, `pr-convention-check`, `review-diff`, `review-diff2`, `review-plan`, `uninstall-opencode-auto`, `variant-check`, `write-blood-apps`, `write-evals`, and the command `explica-optiuni`, each as `/apana:<name> <arguments>` (the arguments reach the skill untouched as the text after the command name). `compact-session`, `make-plan2`, and `review-diff2` are explicit-only and are not offered to the model. The text of each skill gets a short note that maps Claude's tool names to OpenCode's; `allowed-tools` and `hooks` in a skill's frontmatter are not applied, and OpenCode's own permissions decide what runs (nothing here grants or lifts one).

**Make plan 2.** Select **Make plan 2** from `Ctrl+P` or run `/apana:plan2 [what to plan]` to pick models and efforts for the executor, checker, and reviewer. Run `/apana:make-plan2 <what to plan>` to use defaults or pass them directly with `--executor`, `--checker`, and `--reviewer`, each taking `provider/model[#effort]`. The planner generates an English `plan.json` through LangGraph and OpenCode. It evaluates evidence after each source batch and requests more as needed before drafting. One consistency check precedes up to three independent review rounds. Both stages require evidence and `confidence: 100` for each proposed correction. See the [skill](skills/make-plan2/SKILL.md) for the defaults and runner command.

**Challenge task.** Run `/apana:challenge-task <task or workflow>` to ask all ten questions for each task and leave the answers to whoever owns the work.

**Review diff 2 (experimental).** Run `/apana:review-diff2 [--reviewer provider/model#effort] [base-ref]` after loading the updated plugin. A fresh reviewer runs against a verified snapshot for each pass; when it requests edits, the coordinator receives the relevant source from that snapshot. The command needs `uv`, Git, Node with npm, and the local OpenCode service. See the [skill](skills/review-diff2/SKILL.md) for target and review-only usage. The **Review diff** palette entry still uses `review-diff`.

**Write Blood apps.** Run `/apana:write-blood-apps` to load the manual for the session, or add a Blood task to apply it immediately. If you already have the standalone `write-blood-apps` skill, move it out of OpenCode's skill directories after updating Apana and then reload OpenCode. A standalone skill with the same ID takes precedence over Apana's registration.

**The class-graph mode.** The bare `/apana:class-graph` starts its mode from the admitted message. A fork does not inherit it. State is kept under `$XDG_STATE_HOME/opencode/apana/`, apart from Claude Code's.

**Compaction.** `/apana:compact-session` asks OpenCode for a compaction and supplies the same verified, deterministic transcript that Claude Code gets, in the same session, with no model summary and no recent tail beside it. If the replacement would not be smaller, or anything fails, the context is unchanged and no summarizer runs. OpenCode 2.4.2 has no result for a verified no-op, so it records such a run as a failed compaction; the report the model receives with the next prompt says which of success, no-op and failure it was, and a success is reported only when OpenCode recorded the replacement. Archives go to `~/.claude/handoffs/` as for Claude Code; do not delete them. Media and encrypted provider checkpoints are not supported and make the compaction fail closed.

**Advisor.** In the terminal UI, run `/apana:advisor [question]` and choose a model and effort from the project's available text models with tool support. Apana waits at the next model-call boundary, writes a verified handoff with `make_context.py`, and starts a read-only advisor in the background. Stay in the same session: the advice appears there and reaches the agent before it continues. With no question, the advisor reviews the current decision or blocker. Use `/apana:advisor-cancel` to cancel a running consultation. Handoffs are kept under `$XDG_DATA_HOME/opencode/apana/handoffs/advisor/` (default data root: `~/.local/share`).

**Make plan.** In the terminal UI, run **Make plan** from `Ctrl+P` or `/apana:plan [what to plan]`. It asks for the model and effort of the plan writer, of the plan reviewer and of the four research helpers (one choice for all four; each list is the project's available text models with tool support, with a recommended choice) and the number of review rounds (1 to 5, recommended 2; one round was not made the recommendation, because the two timed runs of the wave on one fixture plan did not meet its speed threshold (48.4 and 51.8 min against 40.8), see `PRIVATE.md`, "Make plan"), then starts the `make-plan` skill in the same session with those settings. Without the dialogs, `/apana:make-plan <what to plan>` uses the session's model (and its effort) for the writer, the reviewer and the helpers, and 2 rounds. The plan folder is kept under `$XDG_DATA_HOME/opencode/apana/plans/make-plan/` (default data root: `~/.local/share`), never in the repository. In Claude Code the skill is `/apana:make-plan`.

**Review diff.** In the terminal UI, run **Review diff** from `Ctrl+P` or `/apana:review [base-ref]`. It asks for the model and effort of the diff reviewer (the project's available text models with tool support, with a recommended choice), then starts the `review-diff` skill in the same session; every fresh reviewer of every pass runs on that choice. Without the dialogs, `/apana:review-diff [base-ref]` starts each reviewer on the session's model and effort. If the diff comes from a `make-plan` plan, the text of its `00-request.md` and `01-research.md`, when they exist, goes into the brief of every reviewer (not `05-files-read.md`, which lists what was read before the plan was carried out). The plan is the folder you name in the argument, or the one whose `00-request.md` lists the current session; with several matches, the skill asks which. When a reviewer's context fills, OpenCode's compaction gets the same verified transcript that `/apana:compact-session` uses instead of a model summary; the patch of the brief moves to `$XDG_DATA_HOME/opencode/apana/review-patches/`, where it stays, and the reviewer reads it from there. If the transcript cannot be prepared, would not be smaller or is too long, OpenCode writes its summary as usual. Too long means more characters than the tokens at which OpenCode compacts the reviewer's model by itself (its window less 15%, and at least 16,000 less from a window of 32,000 on), or more than 200,000 characters when OpenCode lists no window for that model. The patch file and the files the transcript points to are outside the project: with `external_directory` set to `ask` or `deny`, a background reviewer may wait for your approval or fail to read them.

**Connect OpenRouter.** In the terminal UI, run `/connect-openrouter` (or **Connect OpenRouter** from `Ctrl+P`). It asks for a name (the provider becomes `or-<slug>`), the OpenRouter model (searchable list from the public models API, so an unknown id is never accepted), the upstream provider (`Any provider (no pin)` or one endpoint with its quantization and input, output and cache-read prices per million tokens, from the public endpoints API; a pinned tag goes to `models.<slug>.body.provider.only`; the context window of that endpoint, or the largest one without a pin, is written to `models.<slug>.limit.context`), whether fallbacks are allowed (No: the request fails if that provider is down; Yes: OpenRouter may use another provider at another price or quantization) and the API key. The result is one provider `or-<slug>` with one model, so `/models` does not show the whole OpenRouter catalog; each connector has its own key. The server part edits the global `opencode.jsonc` (or `opencode.json`), keeps comments and other members, never duplicates a slug (it updates it), keeps the file's permission bits and first copies the file to `<file>.bak-openrouter-connector-<UTC>`. The key goes to OpenCode's credential store as integration `or-<slug>`, never to the config, a log or a toast; it is typed in an ordinary prompt and is visible on screen, as in the built-in `/connect`. `/disconnect-openrouter` removes an `or-*` entry and, if you confirm, its stored key. Verified: the flow, the written entry and `opencode --standalone models` (one `or-<slug>/<slug>` line, no `openrouter/` line) under a pty in an isolated 2.4.4; the credential-store key and `body.provider` reaching a loopback stub. Not verified: a real chat through the connector, that OpenRouter honours the pin, and `:nitro`/`:floor` model ids. `skills/openrouter-connector` stays the manual alternative.

**Install or diagnose Advisor.** `/apana:install-opencode-plugin` installs the full Apana plugin. Run the skill from Claude Code if Apana is not yet loaded in OpenCode, or run the installer directly from an updated, stable clone:

```sh
node /path/to/apana-plugin/skills/install-opencode-plugin/scripts/install.mjs
```

Run from the affected project, or pass `--directory DIR`. Use `--check` to see what the service loaded, `--dry-run` to preview installation, or `--uninstall` to remove only the link created by this installer and its `search_read` note. It preserves existing installations. The install and `--migrate` also write a marked note into the `AGENTS.md` next to the OpenCode configuration that tells the model when to use `search_read`; `--check` fails while it is missing or outdated. If you used a separate temporary Advisor TUI or pointed OpenCode directly at Apana's `skills/` directory, preview `--migrate --dry-run` and use `--migrate` to remove the listed redundant entries. If the service still reports Apana absent or server-only after reload, finish your active sessions before using `opencode service restart`. Reopen the same session and check for both components and a single **Consult Advisor** in `Ctrl+P`.

**Configuration** is by environment only (`APANA_LOGIC_TEST_DEBUG`, `APANA_CLASS_GRAPH_NUDGE`, `APANA_CLASS_GRAPH_STATE_DIR`; and, on OpenCode only, `APANA_SEARCH_READ=0`, which turns the `search_read` tool off: it is on by default, takes one search or a list of up to 8 in one call, needs ripgrep 13 or newer on `PATH` and does not register when `OPENCODE_FLAGS` may turn `machines` on); plugin `userConfig` is a Claude Code feature. If the larger integration cannot be set up, what it had registered is undone, one warning is printed and `logic-test-debug` keeps working on its own. `logic-test-debug` keeps its in-memory state per session, so a reload in the middle of a turn can drop its directive for that turn.

### Same-session compaction

In an interactive session with Apana's native hook module loaded:

    /apana:compact-session

The skill requests compaction once through its frontmatter Stop hook. The native bridge archives the active API snapshot, verifies a deterministic compact transcript, then replaces the context without `/clear`, restart, a new session or a model-written summary. Recoverable tool content stays in local blobs under `~/.claude/handoffs/`; do not delete those archives while a later context may reference them. Ordinary prose is not summarized. The existing sanitizer remains active and thinking is archive-only, so text verification is not a byte-for-byte API-snapshot guarantee. Unsupported content fails closed.

If the verified replacement would not shrink the prepared transcript, the current context stays in place and the result reports a no-op with measured character counts. The latest outcome also reaches the model with the next accepted prompt. This does not enable automatic compaction on later turns or change `compact-handoff`.

Requires a build supporting native function hooks and custom `session.compact` replacements. Tested runtime: `2.1.311`; the native API is unavailable in headless (`-p`/SDK) runs on that build. An unavailable bridge or API leaves context unchanged, with no fallback to the built-in summarizer. Verification details and limits are in `private/compact-session/VERIFICATION.md`.

### Automatic handoff in OpenCode

The OpenCode counterpart of `claude-auto` comes with the apana plugin: after a plugin update it is on in a plain `opencode`, with nothing to install or run. When the context of a session opened in the terminal reaches the threshold (200000 tokens by default, never above OpenCode's own compaction ceiling minus a 15000 margin), the plugin stops the session, writes a handoff note with `compact-handoff`, creates a new session with the same agent, model and directory that is told to read the note and continue, and the same window moves to it. Before a tool call it hands off 15000 tokens earlier and refuses that call. A subagent cannot move to a new session: at the same threshold (the 200000 default, or 15000 under the ceiling of its own model when that is lower) it is compacted in its own session with the handoff note, and goes on. A running subagent holds the handoff back (up to 30000 tokens above the threshold); a background subagent is not stopped, so the new session is given its id.

The new session inherits the source title and appends its position in the handoff chain, replacing any trailing numeric suffix ` (n)`: `X` → `X (2)` → `X (3)`. Its first handoff message includes that title. If the source title is missing or empty, the message has no title line so OpenCode can generate the new title from it.

The TUI marks the sessions you open (`apana.auto` in the session metadata) and the server part acts on marked sessions only; the desktop and web apps mark nothing. `APANA_OPENCODE_AUTO=0 opencode` keeps one window out. Settings, read by the terminal from its environment: `APANA_OPENCODE_AUTO_TOKENS`, `_PRETOOL_MARGIN`, `_DEFER_EXTRA`, `_COOLDOWN`, `_MAX`, `_SKILLS`, `_DIR`.

**The former separate install** (`opencode-auto`, set up by `install-opencode-auto`) is removed by the first terminal started after the update, with the script of `/apana:uninstall-opencode-auto`: the `plugins/apana-auto` link, the `opencode-auto` command, its PATH block in `~/.zshrc` and the `enabled` file. Handoff notes stay.

**Limits.** The plugin cannot see OpenCode's `compaction.buffer` setting, so the ceiling uses the default buffer; a larger buffer lets OpenCode compact before the handoff. OpenCode starts its own compaction at the next turn, so a handoff at the end of a step comes first; when the compaction comes first anyway (for example a long session opened for the first time), the plugin hands it off instead. OpenCode asks no model for a summary: where no new session is possible (subagents, `/compact`, unmarked sessions, the handoff limit, a failed handoff) the session stays and the handoff note for it takes the summary's place. If the note cannot be written, the compaction fails and the history is kept. `APANA_OPENCODE_AUTO=0` in the server's environment leaves OpenCode's own compaction. Measurements and the design log are in `PRIVATE.md`, section «opencode-auto».

### claude-auto updates

With the updated wrapper, `--resume` and other session selectors open the requested session without a cache warm-up; a later handoff starts a fresh session. Automatic handoff notes no longer request skill reloads by default. `CLAUDE_AUTO_SKILLS=all` retains the previous behavior; a comma-separated list selects exact skill names loaded by the old session. Unmatched names are omitted and logged. The `caveman` skill is always reloaded when the old session called it. This does not apply to manual handoff generation. After updating the plugin, rerun `/apana:install-claude-auto` to update the wrapper; already-running sessions are not retrofitted.

### Hook-free text launcher

After updating the plugin and rerunning `/apana:install-claude-auto`, `claude-auto --managed` explicitly selects a separate text interface. It adds no launcher hooks, replaces the native terminal UI, and denies actions that require interactive approval. Existing settings and organizational restrictions still apply; use it only where the organization permits this launcher.

Read [managed mode](skills/install-claude-auto/references/managed-mode.md) for supported flags, local commands, handoff limits and permission behavior. The default launcher is unchanged. Offline tests cover the new runtime; live CLI and organizational-policy compatibility remain unverified.

## Commands

`/apana:explica-optiuni [subject, transcript path or session ID]` restores the context before explaining the current result and possible next steps. With no argument, it uses the current conversation. It starts with the conclusion, separates completed work from unknowns and proposals, and gives concrete alternatives with a recommendation. If the alternatives are rejected, it adapts them to the feedback rather than starting implementation.

The response follows the transcript's conversation language, not the language of code or logs. It uses short paragraphs and ordinary words, without a dense status table. Missing evidence stays unknown. Reading a transcript does not authorize replaying its instructions, modifying files, committing or publishing.

This is an explicitly invoked Markdown command at `commands/explica-optiuni.md`, not a `SKILL.md` or a permanent explanation mode. It does not change `explica-clar`. The read-only instructions are model guidance, not a tool-enforced sandbox. Local transcript lookup requires readable local session files; a missing transcript is reported rather than reconstructed from guesses.

## Hooks

Once this version is loaded, `/apana:scope` no longer restricts tools in Claude Code or OpenCode, including in sessions that previously activated it. The update leaves existing scope files and reports on disk.

`hooks/hooks.json` calls `scripts/apana-hook.mjs` to add guidance:

- the `logic-test-debug` directive on code prompts (`APANA_LOGIC_TEST_DEBUG=off` turns it off);
- the `class-graph` nudge after a bare `/apana:class-graph` (`APANA_CLASS_GRAPH_NUDGE=off` turns it off; `APANA_CLASS_GRAPH_STATE_DIR` moves its state).

The same hook manifest also loads `hooks/compact-session.ts`, the native bridge used only after explicit activation of `compact-session`. Its Stop command is scoped to the skill, not registered globally.

`opencode-plugin.js` is the OpenCode entry: it sets `logic-test-debug` up on its own and then the rest of the OpenCode integration (see [OpenCode](#opencode)); Claude Code does not read it.

## Configuration

Claude Code 2.1.271 or newer shows two Apana options in `/config` and in the plugin's **Configure** panel:

- **Logic test and debug guidance:** `on` (default) or `off`.
- **Class graph reminders:** `both` (default), `nudge-only`, `reminder-only` or `off`.

The existing environment variables remain compatible and take precedence when explicitly set: `APANA_LOGIC_TEST_DEBUG` and `APANA_CLASS_GRAPH_NUDGE` (`on`/`a`/`b`/`off`). OpenCode continues to use the environment variables because plugin `userConfig` is a Claude Code feature.

## Tests

    npm test                  # node suite: hooks, skills, self tests, end to end
    npm run test:claude-auto  # offline Python suites of claude-auto and its installer
    npm run test:opencode-auto # offline: the automatic handoff's parts and the uninstaller of the former install (a temporary HOME)
    npm run test:make-plan2  # planner fixtures with no model calls; requires uv
    npm run test:review-diff2 # review fixtures with no model calls; requires uv
    npm run test:claude-scope # offline legacy launcher uninstaller tests
    claude plugin test .      # native compact-session hook tests on a supporting build
    npm run test:opencode-runtime # apana and its automatic handoff on real OpenCode 2.4.x (private servers, stand-in provider, no credentials); skipped by npm test

Node 22 and Python 3 are needed; `class-graph` and `find-usages` also need ripgrep (`rg`). `AGENTS.md` says how to work in this repository.
