import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, lstatSync, mkdirSync, readFileSync, readlinkSync, rmdirSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { it } from "node:test";
import { ROOT } from "../catalog.mjs";
import { tempDir } from "./support/fake-ctx.mjs";
import { SEARCH_NOTE } from "../../../skills/install-opencode-plugin/scripts/install.mjs";

const installer = join(ROOT, "skills", "install-opencode-plugin", "scripts", "install.mjs");

function profile() {
  const home = tempDir("apana-install-");
  const xdg = join(home, "config");
  const config = join(xdg, "opencode");
  const bin = join(home, "bin");
  mkdirSync(bin);
  const opencode = join(bin, "opencode");
  // APANA_TEST_EMPTY answers that many plugin queries with an empty list first, as a service still opening the directory does.
  const calls = join(home, "calls");
  writeFileSync(opencode, `#!/bin/sh\nif [ "$1" = service ]; then exit 0; fi\necho x >> "${calls}"\n` +
    `if [ "$(/usr/bin/wc -l < "${calls}")" -le "\${APANA_TEST_EMPTY:-0}" ]; then printf '{"data":[]}'; else printf '%s' "$APANA_TEST_STATUS"; fi\n`, { mode: 0o755 });
  const link = join(config, "plugins", "apana");
  const cwd = join(home, "project");
  mkdirSync(cwd);
  const run = (args, rows = [], entry = installer, env = {}) => {
    rmSync(calls, { force: true });
    const result = spawnSync(process.execPath, [entry, ...args], {
      cwd, encoding: "utf8",
      env: { HOME: home, XDG_CONFIG_HOME: xdg, PATH: bin, APANA_TEST_STATUS: JSON.stringify({ data: rows }), APANA_PLUGIN_STATUS_WAIT_MS: "0", ...env },
    });
    assert.ifError(result.error);
    return { code: result.status, output: result.stdout + result.stderr };
  };
  return { config, link, run, cwd, home };
}

const apana = (features, path = ROOT) => ({
  id: "apana", features, state: { status: "active" }, source: { type: "local", path },
});

it("previews, installs idempotently and removes only its own Apana link", () => {
  const { config, link, run } = profile();
  assert.match(run(["--check"]).output, /not active/);
  assert.match(run(["--dry-run"]).output, /Would link/);
  assert.equal(existsSync(config), false);
  assert.equal(run([]).code, 0);
  assert.equal(readlinkSync(link), ROOT);
  const first = lstatSync(link).ino;
  assert.match(run([], [apana({ server: true, tui: true })]).output, /server=true, tui=true/);
  assert.equal(lstatSync(link).ino, first);
  assert.match(run(["--uninstall", "--dry-run"]).output, /Would remove/);
  assert.equal(existsSync(link), true);
  const lock = join(config, ".apana-plugin-install.lock");
  mkdirSync(lock);
  assert.equal(run(["--uninstall"]).code, 2);
  assert.equal(readlinkSync(link), ROOT);
  rmdirSync(lock);
  assert.equal(run(["--uninstall"]).code, 0);
  assert.equal(existsSync(link), false);
  symlinkSync(ROOT, link);
  assert.match(run(["--uninstall"]).output, /Unmanaged entry preserved/);
  assert.equal(readlinkSync(link), ROOT);
});

it("reports server-only installs and previews or migrates only the legacy entries", () => {
  const { config, link, run } = profile();
  mkdirSync(config, { recursive: true });
  const serverFile = join(config, "opencode.jsonc");
  const terminalFile = join(config, "cli.json");
  const server = `{\n  // keep this\n  "plugins": [${JSON.stringify(ROOT)}, /* also keep */ "other",],\n` +
    `  "skills": {"paths": ["another", ${JSON.stringify(join(ROOT, "skills"))}], "urls": ["https://example.test"]},\n  "model": "p/m"\n}\n`;
  const cli = '{"plugins": ["./apana-advisor-cli", "other-cli"], "tabs": {"enabled": true}}\n';
  writeFileSync(serverFile, server);
  writeFileSync(terminalFile, cli);
  const serverOnly = [apana({ server: true })];
  const check = run(["--check"], serverOnly);
  assert.equal(check.code, 1);
  assert.match(check.output, /server=true, tui=false/);
  assert.match(check.output, /opencode service restart/);
  assert.match(check.output, /direct Apana skills path/);
  assert.match(check.output, /temporary Advisor TUI adapter/);
  assert.equal(run([], serverOnly).code, 0);
  assert.equal(existsSync(link), false);
  const preview = run(["--migrate", "--dry-run"], serverOnly);
  assert.equal(preview.code, 0, preview.output);
  assert.match(preview.output, /Would remove redundant entries/);
  assert.equal(readFileSync(serverFile, "utf8"), server);
  assert.equal(readFileSync(terminalFile, "utf8"), cli);
  assert.equal(existsSync(link), false);
  const migration = run(["--migrate"], serverOnly);
  assert.equal(migration.code, 0, migration.output);
  assert.equal(readlinkSync(link), ROOT);
  assert.equal(readFileSync(serverFile, "utf8"), server
    .replace(`${JSON.stringify(ROOT)},`, "")
    .replace(`, ${JSON.stringify(join(ROOT, "skills"))}`, " "));
  assert.equal(readFileSync(terminalFile, "utf8"), cli.replace('"./apana-advisor-cli",', ""));
  assert.doesNotMatch(run(["--migrate"], [apana({ server: true, tui: true })]).output, /Removing|Linking/);
});

it("preserves plugin options, a project-local source, and a link replaced by the user", () => {
  const { link, run, cwd } = profile();
  const projectConfig = join(cwd, "opencode.json");
  const content = JSON.stringify({ plugins: [{ package: ROOT, options: { retained: true } }] });
  writeFileSync(projectConfig, content);
  assert.equal(run(["--migrate"]).code, 2);
  assert.equal(readFileSync(projectConfig, "utf8"), content);
  assert.equal(existsSync(link), false);
  unlinkSync(projectConfig);
  assert.equal(run([]).code, 0);
  unlinkSync(link);
  symlinkSync(ROOT, link);
  assert.match(run(["--uninstall"]).output, /Unmanaged entry preserved/);
  assert.equal(readlinkSync(link), ROOT);
});

it("uses the stable marketplace checkout when started from the Claude Code plugin cache", () => {
  const { link, run, home } = profile();
  const plugins = join(home, ".claude", "plugins");
  const cached = join(plugins, "cache", "apana-private", "apana", "0.27.0");
  const marketplace = join(plugins, "marketplaces", "apana-private");
  const script = "skills/install-opencode-plugin/scripts/install.mjs";
  for (const file of [script, "skills/opencode-shell-guard/scripts/rules.mjs", "skills/opencode-shell-guard/scripts/shell-guard.mjs"]) {
    const target = join(cached, file);
    mkdirSync(dirname(target), { recursive: true });
    copyFileSync(join(ROOT, file), target);
  }
  mkdirSync(dirname(marketplace), { recursive: true });
  symlinkSync(ROOT, marketplace);
  const result = run([], [], join(cached, script));
  assert.equal(result.code, 0, result.output);
  assert.equal(readlinkSync(link), ROOT);
});

it("checks that the link on disk still leads to Apana, since the service keeps a plugin it already loaded", () => {
  const { config, link, run } = profile();
  const healthy = [apana({ server: true, tui: true })];
  const missing = run(["--check"], healthy);
  assert.equal(missing.code, 1);
  assert.match(missing.output, /Not installed on disk: no link at/);
  mkdirSync(join(config, "plugins"), { recursive: true });
  symlinkSync("/nonexistent", link);
  const broken = run(["--check"], healthy);
  assert.equal(broken.code, 1);
  assert.match(broken.output, /Broken entry: .* does not lead to an Apana checkout/);
  unlinkSync(link);
  assert.equal(run(["--migrate"], healthy).code, 0);
  const ok = run(["--check"], healthy);
  assert.equal(ok.code, 0, ok.output);
  assert.doesNotMatch(ok.output, /Broken entry|Not installed on disk/);
});

it("writes the search_read note into the AGENTS.md beside the config, checks it and removes it on uninstall", () => {
  const { config, link, run } = profile();
  const agents = join(config, "AGENTS.md");
  const healthy = [apana({ server: true, tui: true })];
  const own = "- my own rule\n";
  const noted = `${own}\n${SEARCH_NOTE}\n`;
  assert.match(SEARCH_NOTE, /^<!-- apana-search-read -->\n- search_read [^\n]+`searches`[^\n]+\n<!-- \/apana-search-read -->$/);
  assert.match(run(["--dry-run"]).output, /Would write the search_read note in/);
  assert.equal(existsSync(config), false);
  mkdirSync(config, { recursive: true });
  writeFileSync(agents, own);
  assert.equal(run(["--migrate"], healthy).code, 0);
  assert.equal(readFileSync(agents, "utf8"), noted);
  assert.equal(run(["--check"], healthy).code, 0);
  writeFileSync(agents, noted.replace("search_read finds", "search_read once found"));
  const outdated = run(["--check"], healthy);
  assert.equal(outdated.code, 1);
  assert.match(outdated.output, /Outdated search_read note in /);
  assert.match(run([], healthy).output, /Writing the search_read note in/);
  assert.equal(readFileSync(agents, "utf8"), noted);
  writeFileSync(agents, own);
  assert.match(run(["--check"], healthy).output, /Missing search_read note in /);
  writeFileSync(agents, `${own}<!-- apana-search-read -->\n`);
  const broken = run(["--migrate"], healthy);
  assert.equal(broken.code, 2);
  assert.match(broken.output, /not one pair/);
  assert.equal(readFileSync(agents, "utf8"), `${own}<!-- apana-search-read -->\n`);
  writeFileSync(agents, noted);
  assert.match(run(["--uninstall", "--dry-run"]).output, /Would remove the search_read note from/);
  assert.equal(readFileSync(agents, "utf8"), noted);
  assert.equal(run(["--uninstall"]).code, 0);
  assert.equal(readFileSync(agents, "utf8"), own);
  assert.equal(existsSync(link), false);
  writeFileSync(agents, `${SEARCH_NOTE}\n`);
  assert.equal(run(["--uninstall"]).code, 0);
  assert.equal(existsSync(agents), false, "a file that held only the note is removed");
});

it("asks again while the service answers an empty list for a directory it is still opening", () => {
  const { run } = profile();
  const healthy = [apana({ server: true, tui: true })];
  assert.equal(run(["--migrate"], healthy).code, 0);
  const waited = run(["--check"], healthy, installer, { APANA_TEST_EMPTY: "2", APANA_PLUGIN_STATUS_WAIT_MS: "3000" });
  assert.equal(waited.code, 0, waited.output);
  assert.match(waited.output, /Apana active: server=true, tui=true/);
  const gaveUp = run(["--check"], healthy, installer, { APANA_TEST_EMPTY: "100", APANA_PLUGIN_STATUS_WAIT_MS: "300" });
  assert.equal(gaveUp.code, 1);
  assert.match(gaveUp.output, /not active in this directory/);
});
