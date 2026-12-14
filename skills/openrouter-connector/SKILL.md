---
name: openrouter-connector
description: "Adds, updates, lists or removes an OpenCode V2 provider `or-<slug>` (a connector) that is based on OpenRouter and exposes exactly one model, with its own API key, so the model picker does not show the whole OpenRouter catalog. Can optionally pin the upstream provider (by price, speed or a named tag). Use when the user wants a single OpenRouter model in /models, a connector for one OpenRouter model, one key per model, or a fixed upstream provider for it, for example \"adaugă un conector OpenRouter pentru un singur model\", \"vreau doar un model OpenRouter în /models\", \"listează conectorii OpenRouter\", \"scoate conectorul or-<slug>\"."
---

# openrouter-connector

Manages providers in OpenCode's config, one OpenRouter model per provider. Mode from `$ARGUMENTS`: add or update (default), `list`, `remove <slug>`. Never claim a connector works: tell the user to restart OpenCode and confirm with `/models`. The model is selected as `or-<slug>/<slug>`. Fetch https://opencode.ai/docs/providers first if in doubt and follow it over this text.

## Status

Checked on OpenCode v2.4.4 with an isolated config (own `HOME` and `XDG_*`, fake key `OPENROUTER_KEY_TEST=dummy`, no real key, no inference request):

- **Verified:** the entry below loads; `opencode --standalone models` lists exactly one line `or-<slug>/<slug>` for it and no `openrouter/` line; `opencode --standalone debug config` shows the entry, `modelID` and `body.provider` kept. With a fake `OPENROUTER_API_KEY` set, the same command lists the `openrouter/` catalog (339 lines) next to the connector.
- **Verified, with a limit:** `models` also listed the connector with `OPENROUTER_KEY_TEST` unset, so listing proves the config shape, not that the key works. A wrong-type `body` (`"notanobject"`) was not rejected by `models`, so loading does not prove `body` is validated.
- **NOT VERIFIED (needs a real request):** that `models.<slug>.body.provider` reaches OpenRouter and selects the upstream; that the `openrouter` package honours `body` on a custom provider; that a `modelID` with `:` (`:nitro`, `:floor`) passes through unchanged; that a chat works at all. The v1 form `provider.openrouter.models.<slug>.options.provider` is untested too: try it only if `body` has no effect.

Report only what you checked in the current run.

## Alternative: `/connect-openrouter` (OpenCode TUI)

The plugin's TUI part adds `/connect-openrouter` and `/disconnect-openrouter`: a dialog flow (name, searchable model list from the public models API, upstream provider with prices from the public endpoints API, fallbacks yes or no, key) that writes the same entry without `env` and `settings.apiKey` and stores the key in OpenCode's credential store under the integration id `or-<slug>`. This skill stays the manual fallback.

- **Verified (2.4.4, isolated config, loopback stub, no real key):** a provider with no `env` and no `settings.apiKey` gets a `key` integration; a credential with `integrationID` `or-<slug>` is sent as `Authorization: Bearer`; `body.provider` reaches the request body; `POST /api/location/reload` shows a rewritten config without restart; through the real TUI under a pty the flow wrote the entry (plus a `.bak-openrouter-connector-<UTC>` backup), stored the credential, and `opencode --standalone models` listed one `or-<slug>/<slug>` line and no `openrouter/` line; the disconnect flow removed the entry and the credential.
- **Verified:** the key prompt is an ordinary prompt: the typed key is visible on screen (as in the built-in `/connect`). Type it only where nobody watches.
- **Not verified:** a real chat through the new provider; that OpenRouter honours a tag in `only` and that `allow_fallbacks: false` fails when it is down; `:nitro` and `:floor` ids; editing the real `~/.config/opencode` (both `opencode.json` and `opencode.jsonc` exist there; the file that already holds the slug is used, else `opencode.jsonc`).

## Add or update

1. Ask for the OpenRouter model id (for example `anthropic/claude-sonnet-5.5`) and a slug matching `^[a-z0-9][a-z0-9-]{0,30}$`. Offer to check the id against `https://openrouter.ai/api/v1/models` (public, no key; match `data[].id`). If it is absent, show close matches and ask; never guess.
2. Derive: provider id `or-<slug>`, env var `OPENROUTER_KEY_<SLUG>` (upper case, `-` to `_`), Keychain service `openrouter-<slug>`, model key `<slug>`.
3. Optional: pin the upstream provider (next section). Skip it if the user does not ask.
4. Config file: `~/.config/opencode/opencode.jsonc` (the folder also holds an `opencode.json`; ask if unclear which one OpenCode loads). Read it. If `providers."or-<slug>"` exists, show it and treat the run as an update: replace that one entry, never duplicate it.
5. Back up first: `cp <file> <file>.bak-openrouter-connector-<UTC yyyymmddThhmmss>`.
6. Edit with the `edit` tool by exact-text replacement, so comments and unrelated settings stay. Create `providers` only if it is missing. The entry has exactly one model:

```jsonc
"or-<slug>": {
  "name": "OpenRouter <model id>",
  "env": ["OPENROUTER_KEY_<SLUG>"],
  "package": "@opencode/ai/providers/openrouter",
  "settings": { "apiKey": "{env:OPENROUTER_KEY_<SLUG>}" },
  "models": { "<slug>": { "modelID": "<openrouter id>", "limit": { "context": <context window> } } }
}
```

   `limit.context` is the context window of the model. OpenCode uses a default (200000 seen for a connector without it), so set it from `https://openrouter.ai/api/v1/models/<id>/endpoints`: `context_length` of the pinned endpoint, or the largest one of the endpoints when there is no pin. If the API gives none, leave `limit` out and say so. `/connect-openrouter` does this by itself.

   Show the exact text or diff and get the user's confirmation before writing. After writing, re-read the file, diff it against the backup, and check that only that entry changed and braces and commas look valid. Report that; do not say OpenCode accepted it.

## Pin the upstream provider (optional)

OpenRouter routes a request to one of several upstream providers of the model. The user may fix it.

1. Run `python3 -I <skill dir>/scripts/endpoints.py <model id>`. It reads the public endpoint `https://openrouter.ai/api/v1/models/<id>/endpoints` (no key) and prints per endpoint `tag`, quantization, input, output and cache-read price per million tokens, cheapest input first; `-` means the field is missing.
2. Let the user choose: **lowest price** (a coding agent resends a large input, mostly cached, so look at the input and the cache-read columns together; this is a claim from research, not measured), **speed**, or a **named tag** from the table.
3. Speed is best-effort. The API fields `latency_last_30m` and `throughput_last_30m` were null for all 46 endpoints of `z-ai/glm-5.3-flash` (research session, not re-checked), so they are no use. P50 tokens per second and latency exist only in the HTML of `https://openrouter.ai/<author>/<model>/providers`. That page is fragile, a single-moment P50, and its rows match API tags only by name and price, so some are ambiguous. No scraper ships here; read the page and say when a match is a guess.
4. The cheap and fast endpoints are usually `fp4` or `nvfp4`. Their output quality was not tested; say so.
5. Ask whether fallbacks are allowed. `allow_fallbacks: false`: if that provider is down, the request fails. `true`: OpenRouter may use another provider, at another price or quantization. Do not choose silently.
6. Put the pin in the model entry (the tag is the `tag` column):

```jsonc
"models": {
  "<slug>": {
    "modelID": "<openrouter id>",
    "body": { "provider": { "only": ["<tag>"], "allow_fallbacks": false } }
  }
}
```

`order` instead of `only` prefers a tag but allows others. OpenRouter also has slug suffixes `:nitro` (sort by throughput) and `:floor` (sort by price); whether OpenCode passes a `modelID` with `:` through is NOT VERIFIED, so offer them only as an experiment.

## The key

Never write a key into any file, never print it, never put it on a command line you run. The user runs this in their own terminal (it prompts for the key; add `-U` to replace one):

```
security add-generic-password -a "$USER" -s openrouter-<slug> -w
```

and exports it for the OpenCode server (or sets the variable by their own means):

```
export OPENROUTER_KEY_<SLUG>="$(security find-generic-password -a "$USER" -s openrouter-<slug> -w)"
```

Show that line; do not append it to any rc file without asking. You may check only that the item exists: `security find-generic-password -a "$USER" -s openrouter-<slug> >/dev/null && echo present`. Never use `-w` or `-g`. Tell the user to restart the OpenCode server so the variable reaches it.

**Warning.** A global `OPENROUTER_API_KEY` activates the built-in `openrouter` provider with the full catalog (verified, see Status). Check read-only, without printing values: `rg -n OPENROUTER_API_KEY ~/.zprofile ~/.zshrc ~/.config/opencode/opencode.jsonc`. Report it. Do not remove or edit it without asking and explaining the effect (the full catalog stays visible while it is exported; other tools may use it).

## List

Read the config and print each `or-*` provider: id, model key, `modelID`, pinned `body.provider` if any, env var name, and whether the variable is set in the current shell (`[ -n "${VAR-}" ]`, yes or no, never the value).

## Remove

Show the entry, back up as in step 5, remove only that entry (drop an empty `providers` only if the user agrees), then re-read and diff. Tell the user the Keychain item and the export line stay until they delete them (`security delete-generic-password -a "$USER" -s openrouter-<slug>`, run by the user). Delete neither without asking.

Re-running for an existing slug updates it.
