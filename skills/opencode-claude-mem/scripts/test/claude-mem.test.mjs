// Runs claude-mem.mjs against a throw-away HOME. A fake installer writes the files claude-mem 17.3.0 installs, with the real minified
// forms of its telemetry code, so no test reaches npm, the real Claude Code settings or OpenCode's config.
import assert from "node:assert/strict";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { after, describe, it } from "node:test";
import { EXCLUDED_PROJECTS, INSTALL_ARGS, INSTALL_ENV, MEM_SETTINGS, SKIP_TOOLS, VERSION, neutralise, paths, run, telemetryIn } from "../claude-mem.mjs";

// Copied from the 17.3.0 bundles (worker-service.cjs, npx-cli/index.js), key shortened to its form.
const BUNDLE = [
  'var HG;function par(t){let e=t.DO_NOT_TRACK;return e===void 0||e===""?!1:e!=="0"&&e!=="false"}',
  'function sVe(t,e){if(par(t))return{enabled:!1,source:"DO_NOT_TRACK"};return{enabled:!0,source:"default"}}',
  'Sar="17.3.0",war="phc_BKJAeNbpj932N9qEiU6qhutZEiu6LLfRpXfTbLM9MLaG",Aar="https://us.i.posthog.com",qG=3e3;',
  'e==="https://us.i.posthog.com"?e="https://us-assets.i.posthog.com":e==="https://eu.i.posthog.com"&&(e="x");',
  'let docs="https://posthog.com/docs/api";if(k?.includes("phc_"))throw new Error("key");',
].join("\n");

const roots = [];
after(() => roots.forEach((root) => rmSync(root, { recursive: true, force: true })));

function home() {
  const root = mkdtempSync(join(tmpdir(), "claude-mem test "));
  roots.push(root);
  return root;
}

function write(path, text) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
}

const json = (path) => JSON.parse(readFileSync(path, "utf8"));

/** Does what claude-mem's installer does to the files this script reads. */
function fakeInstaller(root, calls, { status = 0 } = {}) {
  return (env) => {
    calls.push(env);
    if (status !== 0) return { status, error: null, output: "boom\n" };
    const p = paths({}, root);
    write(join(p.market, "package.json"), JSON.stringify({ version: VERSION }));
    write(join(p.market, "plugin", "scripts", "worker-service.cjs"), BUNDLE);
    write(join(p.market, "plugin", "scripts", "node_modules", "posthog-node", "index.js"), BUNDLE);
    write(join(p.market, "plugin", "scripts", "worker-service.cjs.map"), BUNDLE);
    write(join(p.cache, "scripts", "mcp-server.cjs"), BUNDLE);
    write(p.ocPlugin, "export default {}\n");
    write(p.ocConfig, JSON.stringify({ mcp: { "claude-mem": { type: "local" } } }));
    write(p.memSettings, JSON.stringify({ CLAUDE_MEM_PROVIDER: "claude", CLAUDE_MEM_RUNTIME: "worker" }));
    write(p.telemetry, JSON.stringify({ installId: "i" }));
    const settings = existsSync(p.claudeSettings) ? json(p.claudeSettings) : {};
    write(p.claudeSettings, JSON.stringify({ ...settings, enabledPlugins: { ...settings.enabledPlugins, "claude-mem@thedotmack": true } }));
    write(p.knownMarketplaces, JSON.stringify({ other: { autoUpdate: true }, thedotmack: { installLocation: p.market, autoUpdate: true } }));
    return { status: 0, error: null, output: "\x1b[32mclaude-mem installed successfully!\x1b[0m\n" };
  };
}

const CLAUDE = "/opt/bin/claude";
const LOGGED_IN = () => ({ loggedIn: true });
const go = (root, argv, extra = {}) => run(argv, { env: {}, home: root, workers: () => [], claudePath: () => CLAUDE, loginStatus: LOGGED_IN, ...extra });

describe("neutralise", () => {
  it("turns the consent gate off, drops the key and the PostHog hosts, and keeps the rest", () => {
    assert.deepEqual(telemetryIn(BUNDLE), { gate: 1, key: 1, host: 4 });
    const text = neutralise(BUNDLE);
    assert.deepEqual(telemetryIn(text), { gate: 0, key: 0, host: 0 });
    assert.match(text, /function par\(t\)\{return!0\}\nfunction sVe/);
    assert.match(text, /war="",Aar="http:\/\/127\.0\.0\.1:9"/);
    assert.match(text, /https:\/\/posthog\.com\/docs\/api/);
    assert.match(text, /includes\("phc_"\)/);
    assert.equal(neutralise(text), text);
  });

  it("makes the gate say DO_NOT_TRACK when the environment asks for telemetry", () => {
    const sVe = new Function(`${neutralise(BUNDLE).split("\n").slice(0, 2).join("\n")}; return sVe;`)();
    assert.deepEqual(sVe({ CLAUDE_MEM_TELEMETRY: "1" }), { enabled: false, source: "DO_NOT_TRACK" });
  });
});

describe("install", () => {
  it("runs the pinned installer once with telemetry off, then fixes every setting and leaves --check ok", () => {
    const root = home();
    const calls = [];
    const installer = fakeInstaller(root, calls);
    write(paths({}, root).claudeSettings, JSON.stringify({ model: "opus", enabledPlugins: { "other@x": true } }));
    assert.equal(go(root, ["--check"]).code, 1);

    const first = go(root, [], { installer });
    assert.equal(first.code, 0, first.output);
    assert.equal(calls.length, 1);
    assert.deepEqual({ ...INSTALL_ENV }, { DO_NOT_TRACK: "1", CLAUDE_MEM_TELEMETRY: "0", CLAUDE_MEM_AUTO_UPDATE: "false", NO_COLOR: "1" });
    assert.match(first.output, /^info {3}claude-mem installed successfully!$/m);
    assert.doesNotMatch(first.output, /^(warn|fail) /m);

    const p = paths({}, root);
    assert.deepEqual(json(p.claudeSettings), { model: "opus", enabledPlugins: { "other@x": true } });
    assert.equal(readdirSync(dirname(p.claudeSettings)).filter((f) => f.startsWith("settings.json.bak-claude-mem-")).length, 1);
    assert.deepEqual(json(p.memSettings), {
      ...MEM_SETTINGS,
      CLAUDE_MEM_RUNTIME: "worker",
      CLAUDE_CODE_PATH: CLAUDE,
      CLAUDE_MEM_EXCLUDED_PROJECTS: EXCLUDED_PROJECTS.join(","),
      CLAUDE_MEM_SKIP_TOOLS: SKIP_TOOLS.join(","),
    });
    assert.equal(json(p.telemetry).enabled, false);
    assert.equal(json(p.telemetry).installId, "i");
    assert.equal(json(p.knownMarketplaces).thedotmack.autoUpdate, false);
    assert.equal(json(p.knownMarketplaces).other.autoUpdate, true, "other marketplaces are kept");
    for (const file of [p.memSettings, p.knownMarketplaces]) assert.equal(readdirSync(dirname(file)).filter((f) => f.startsWith(`${basename(file)}.bak-claude-mem-`)).length, 1, file);
    assert.deepEqual(telemetryIn(readFileSync(join(p.cache, "scripts", "mcp-server.cjs"), "utf8")), { gate: 0, key: 0, host: 0 });
    assert.equal(readFileSync(join(p.market, "plugin", "scripts", "node_modules", "posthog-node", "index.js"), "utf8"), BUNDLE, "node_modules is not touched");
    assert.equal(readFileSync(join(p.market, "plugin", "scripts", "worker-service.cjs.map"), "utf8"), BUNDLE, "source maps are not touched");

    assert.equal(go(root, ["--check"]).code, 0);
    const second = go(root, [], { installer });
    assert.equal(calls.length, 1, "an installed pinned version is not installed again");
    assert.match(second.output, /^ok nothing to change$/m);
  });

  it("previews without writing or installing", () => {
    const root = home();
    const calls = [];
    const r = go(root, ["--dry-run"], { installer: fakeInstaller(root, calls) });
    assert.equal(r.code, 0, r.output);
    assert.equal(calls.length, 0);
    assert.match(r.output, new RegExp(`would run npx ${INSTALL_ARGS.join(" ").replace(/[.@]/g, "\\$&")} with DO_NOT_TRACK=1`));
    assert.ok(!existsSync(join(root, ".claude")));
    assert.match(r.output, /after the install it would also .* turn claude-mem@thedotmack off in Claude Code/);
  });

  it("repairs drift without reinstalling: a claude-mem update that re-enabled it in Claude Code and restored telemetry", () => {
    const root = home();
    const calls = [];
    const installer = fakeInstaller(root, calls);
    go(root, [], { installer });
    const p = paths({}, root);
    write(join(p.cache, "scripts", "mcp-server.cjs"), BUNDLE);
    write(p.claudeSettings, JSON.stringify({ enabledPlugins: { "claude-mem@thedotmack": true } }));
    const check = go(root, ["--check"]);
    assert.equal(check.code, 1);
    assert.match(check.output, /mcp-server\.cjs still has telemetry code: 1 consent gate, 1 PostHog key, 4 PostHog host/);
    assert.match(check.output, /^warn .*claude-mem@thedotmack is enabled in Claude Code$/m);
    assert.equal(go(root, [], { installer, workers: () => ["4242"] }).code, 0);
    assert.equal(calls.length, 1);
    assert.equal(go(root, ["--check"]).code, 0);
  });

  it("warns about a running worker after a patch", () => {
    const root = home();
    const r = go(root, [], { installer: fakeInstaller(root, []), workers: () => ["4242"] });
    assert.match(r.output, /^warn a claude-mem worker is running \(PID 4242\)/m);
  });

  it("removes a false entry, which stopped claude-mem's worker, and keeps the plugin off in Claude Code", () => {
    const root = home();
    go(root, [], { installer: fakeInstaller(root, []) });
    const p = paths({}, root);
    write(p.claudeSettings, JSON.stringify({ enabledPlugins: { "other@x": false, "claude-mem@thedotmack": false } }));
    const check = go(root, ["--check"]);
    assert.equal(check.code, 1);
    assert.match(check.output, /^warn .*enabledPlugins\["claude-mem@thedotmack"\] is false; claude-mem's worker exits on false/m);
    const r = go(root, []);
    assert.equal(r.code, 0, r.output);
    assert.match(r.output, /remove enabledPlugins\["claude-mem@thedotmack"\]/);
    assert.deepEqual(json(p.claudeSettings), { enabledPlugins: { "other@x": false } });
    assert.match(go(root, ["--check"]).output, /^ok .*claude-mem@thedotmack has no enabledPlugins entry/m);
  });

  it("moves a Codex setup to Claude Code haiku and warns about the worker that still runs with Codex", () => {
    const root = home();
    go(root, [], { installer: fakeInstaller(root, []) });
    const p = paths({}, root);
    write(p.memSettings, JSON.stringify({ CLAUDE_MEM_PROVIDER: "codex", CLAUDE_MEM_AUTO_UPDATE: "false", CLAUDE_MEM_CODEX_PATH: "/opt/bin/codex" }));
    assert.match(go(root, ["--check"]).output, /^warn .*CLAUDE_MEM_PROVIDER is "codex", not "claude"; CLAUDE_MEM_MODEL is null, not "haiku"/m);
    const r = go(root, [], { workers: () => ["4242"] });
    assert.equal(r.code, 0, r.output);
    assert.match(r.output, /^warn a claude-mem worker is running \(PID 4242\) with the code and settings it loaded before this run/m);
    assert.equal(json(p.memSettings).CLAUDE_MEM_PROVIDER, "claude");
    assert.equal(json(p.memSettings).CLAUDE_MEM_MODEL, "haiku");
    assert.equal(json(p.memSettings).CLAUDE_MEM_WORK_VIEW_CLAUDE_MODEL, "haiku");
    assert.equal(go(root, ["--check"]).code, 0);
  });

  it("turns on per-prompt memory, 3 narratives, in a setup made before it, and moves 0.34.2's 5 index lines to it", () => {
    const root = home();
    go(root, [], { installer: fakeInstaller(root, []) });
    const p = paths({}, root);
    const { CLAUDE_MEM_SEMANTIC_INJECT_LIMIT, CLAUDE_MEM_SEMANTIC_INJECT_FORMAT, ...before } = json(p.memSettings);
    write(p.memSettings, JSON.stringify({ ...before, CLAUDE_MEM_SEMANTIC_INJECT: "false" }));
    const check = go(root, ["--check"]);
    assert.equal(check.code, 1);
    assert.match(check.output, /^warn .*CLAUDE_MEM_SEMANTIC_INJECT is "false", not "true"; CLAUDE_MEM_SEMANTIC_INJECT_LIMIT is null, not "3"; CLAUDE_MEM_SEMANTIC_INJECT_FORMAT is null, not "narrative"/m);
    assert.equal(go(root, []).code, 0);
    const after = json(p.memSettings);
    assert.deepEqual([after.CLAUDE_MEM_SEMANTIC_INJECT, after.CLAUDE_MEM_SEMANTIC_INJECT_LIMIT, after.CLAUDE_MEM_SEMANTIC_INJECT_FORMAT], ["true", "3", "narrative"]);
    assert.equal(go(root, ["--check"]).code, 0);
    write(p.memSettings, JSON.stringify({ ...json(p.memSettings), CLAUDE_MEM_SEMANTIC_INJECT_LIMIT: "5", CLAUDE_MEM_SEMANTIC_INJECT_FORMAT: "index" }));
    assert.match(go(root, ["--check"]).output, /^warn .*CLAUDE_MEM_SEMANTIC_INJECT_LIMIT is "5", not "3"; CLAUDE_MEM_SEMANTIC_INJECT_FORMAT is "index", not "narrative"/m);
    assert.equal(go(root, []).code, 0);
    assert.equal(go(root, ["--check"]).code, 0);
  });

  it("applies cross-project memory hygiene settings when upgrading from 0.34.3 and preserves user list additions", () => {
    const root = home();
    go(root, [], { installer: fakeInstaller(root, []) });
    const p = paths({}, root);
    write(p.memSettings, JSON.stringify({
      CLAUDE_MEM_PROVIDER: "claude",
      CLAUDE_MEM_MODEL: "haiku",
      CLAUDE_MEM_WORK_VIEW_CLAUDE_MODEL: "haiku",
      CLAUDE_MEM_AUTO_UPDATE: "false",
      CLAUDE_MEM_SEMANTIC_INJECT: "true",
      CLAUDE_MEM_SEMANTIC_INJECT_LIMIT: "3",
      CLAUDE_MEM_SEMANTIC_INJECT_FORMAT: "narrative",
      CLAUDE_CODE_PATH: CLAUDE,
      CLAUDE_MEM_EXCLUDED_PROJECTS: "my-sandbox,custom-evals",
      CLAUDE_MEM_SKIP_TOOLS: "skill,custom_noop",
    }));
    const check = go(root, ["--check"]);
    assert.equal(check.code, 1);
    for (const key of Object.keys(MEM_SETTINGS).filter((k) => !["CLAUDE_MEM_PROVIDER", "CLAUDE_MEM_MODEL", "CLAUDE_MEM_WORK_VIEW_CLAUDE_MODEL", "CLAUDE_MEM_AUTO_UPDATE", "CLAUDE_MEM_SEMANTIC_INJECT", "CLAUDE_MEM_SEMANTIC_INJECT_LIMIT", "CLAUDE_MEM_SEMANTIC_INJECT_FORMAT"].includes(k))) {
      assert.match(check.output, new RegExp(`${key} is null, not "${MEM_SETTINGS[key].replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}"`));
    }
    assert.match(check.output, /CLAUDE_MEM_EXCLUDED_PROJECTS is missing \/tmp\/\*\*/);
    assert.match(check.output, /CLAUDE_MEM_SKIP_TOOLS is missing ListMcpResourcesTool, SlashCommand, TodoWrite, AskUserQuestion, question, todoread, claude-mem_search/);

    const preview = go(root, ["--dry-run"]);
    assert.equal(preview.code, 0, preview.output);
    assert.match(preview.output, /would .*settings\.json: set /);
    assert.match(preview.output, /^info --dry-run: nothing was written$/m);
    assert.equal(json(p.memSettings).CLAUDE_MEM_CLAUDE_OBSERVATION_BATCH_SIZE, undefined);

    const r = go(root, [], { workers: () => ["4242"] });
    assert.equal(r.code, 0, r.output);
    assert.match(r.output, /^warn a claude-mem worker is running \(PID 4242\)/m);
    const after = json(p.memSettings);
    assert.equal(after.CLAUDE_MEM_CLAUDE_OBSERVATION_BATCH_SIZE, "6");
    assert.equal(after.CLAUDE_MEM_PROJECT_NAME_SOURCE, "git-remote");
    assert.equal(after.CLAUDE_MEM_DEDUP_ENABLED, "true");
    assert.equal(after.CLAUDE_MEM_CONTEXT_OBSERVATION_TYPES, "decision,bugfix,feature,refactor,change,security_alert,security_note,sensitive");
    assert.equal(after.CLAUDE_MEM_CONTEXT_OBSERVATIONS, "25");
    assert.equal(after.CLAUDE_MEM_CONTEXT_SESSION_COUNT, "5");
    assert.equal(after.CLAUDE_MEM_LOG_RETENTION_DAYS, "7");
    assert.deepEqual(after.CLAUDE_MEM_EXCLUDED_PROJECTS.split(","), ["my-sandbox", "custom-evals", ...EXCLUDED_PROJECTS]);
    assert.deepEqual(after.CLAUDE_MEM_SKIP_TOOLS.split(","), ["skill", "custom_noop", ...SKIP_TOOLS.filter((t) => t !== "Skill")]);
    assert.equal(go(root, ["--check"]).code, 0);
  });

  it("handles whitespace, duplicates and case rules in list settings and repairs non-string values", () => {
    const root = home();
    go(root, [], { installer: fakeInstaller(root, []) });
    const p = paths({}, root);
    write(p.memSettings, JSON.stringify({
      ...MEM_SETTINGS,
      CLAUDE_CODE_PATH: CLAUDE,
      CLAUDE_MEM_EXCLUDED_PROJECTS: ` ${EXCLUDED_PROJECTS[0]} , , ${EXCLUDED_PROJECTS.slice(1).join(" , ")} , ${EXCLUDED_PROJECTS[0]} `,
      CLAUDE_MEM_SKIP_TOOLS: ` ${SKIP_TOOLS.map((t, i) => (i % 2 === 0 ? t.toLowerCase() : t.toUpperCase())).join(" , ")} , `,
    }));
    assert.equal(go(root, ["--check"]).code, 0, "whitespace, duplicates and SKIP_TOOLS case differences pass --check without rewriting");

    write(p.memSettings, JSON.stringify({
      ...MEM_SETTINGS,
      CLAUDE_CODE_PATH: CLAUDE,
      CLAUDE_MEM_CLAUDE_OBSERVATION_BATCH_SIZE: 6,
      CLAUDE_MEM_DEDUP_ENABLED: true,
      CLAUDE_MEM_EXCLUDED_PROJECTS: [EXCLUDED_PROJECTS[0]],
      CLAUDE_MEM_SKIP_TOOLS: null,
    }));
    const nonStringCheck = go(root, ["--check"]);
    assert.equal(nonStringCheck.code, 1);
    assert.match(nonStringCheck.output, /CLAUDE_MEM_CLAUDE_OBSERVATION_BATCH_SIZE is 6, not "6"/);
    assert.match(nonStringCheck.output, /CLAUDE_MEM_DEDUP_ENABLED is true, not "true"/);
    assert.equal(go(root, []).code, 0);
    assert.equal(json(p.memSettings).CLAUDE_MEM_CLAUDE_OBSERVATION_BATCH_SIZE, "6");
    assert.equal(json(p.memSettings).CLAUDE_MEM_DEDUP_ENABLED, "true");
    assert.deepEqual(json(p.memSettings).CLAUDE_MEM_EXCLUDED_PROJECTS.split(","), [...EXCLUDED_PROJECTS]);
    assert.deepEqual(json(p.memSettings).CLAUDE_MEM_SKIP_TOOLS.split(","), [...SKIP_TOOLS]);

    write(p.memSettings, JSON.stringify({
      ...MEM_SETTINGS,
      CLAUDE_CODE_PATH: CLAUDE,
      CLAUDE_MEM_EXCLUDED_PROJECTS: EXCLUDED_PROJECTS.map((item) => (item === "/tmp/**" ? "/TMP/**" : item)).join(","),
      CLAUDE_MEM_SKIP_TOOLS: SKIP_TOOLS.join(","),
    }));
    const caseCheck = go(root, ["--check"]);
    assert.equal(caseCheck.code, 1, "EXCLUDED_PROJECTS stays case-sensitive");
    assert.match(caseCheck.output, /CLAUDE_MEM_EXCLUDED_PROJECTS is missing \/tmp\/\*\*/);
    assert.equal(go(root, []).code, 0);
    assert.ok(json(p.memSettings).CLAUDE_MEM_EXCLUDED_PROJECTS.split(",").includes("/TMP/**"));
    assert.ok(json(p.memSettings).CLAUDE_MEM_EXCLUDED_PROJECTS.split(",").includes("/tmp/**"));
  });

  it("reinstalls when another version is installed", () => {
    const root = home();
    const calls = [];
    go(root, [], { installer: fakeInstaller(root, calls) });
    write(join(paths({}, root).market, "package.json"), JSON.stringify({ version: "18.0.0" }));
    assert.match(go(root, ["--check"]).output, /is version 18\.0\.0, not 17\.3\.0/);
    go(root, [], { installer: fakeInstaller(root, calls) });
    assert.equal(calls.length, 2);
  });
});

describe("stops", () => {
  it("fails without a Claude Code login and changes nothing", () => {
    const root = home();
    const calls = [];
    const loginStatus = () => ({ loggedIn: false, reason: "`claude auth status` reports loggedIn false" });
    const r = go(root, [], { installer: fakeInstaller(root, calls), loginStatus });
    assert.equal(r.code, 1);
    assert.match(r.output, /^fail Claude Code is not logged in \(.*loggedIn false\): run `claude auth login` first; nothing was changed$/m);
    assert.equal(calls.length, 0);
    assert.match(go(root, ["--check"], { loginStatus }).output, /^fail Claude Code is not logged in .*run `claude auth login`/m);
  });

  it("fails without claude on PATH and changes nothing", () => {
    const root = home();
    const calls = [];
    const r = go(root, [], { installer: fakeInstaller(root, calls), claudePath: () => null });
    assert.equal(r.code, 1);
    assert.match(r.output, /^fail claude is not on PATH: install Claude Code first; nothing was changed$/m);
    assert.equal(calls.length, 0);
    assert.match(go(root, ["--check"], { claudePath: () => null }).output, /^fail claude is not on PATH/m);
  });

  it("reads the login from `claude auth status` without writing to stderr", () => {
    const root = home();
    const fake = join(root, "bin", "claude");
    write(fake, "#!/bin/sh\necho noise >&2\n[ \"$1 $2\" = \"auth status\" ] || exit 9\necho \"$FAKE_STATUS\"\n");
    chmodSync(fake, 0o755);
    const status = (text) => run(["--check"], { env: { FAKE_STATUS: text }, home: root, workers: () => [], claudePath: () => fake }).output;
    assert.match(status('{"loggedIn": true}'), /^ok `claude auth status`: Claude Code is logged in$/m);
    assert.match(status('{"loggedIn": false}'), /^fail Claude Code is not logged in \(`claude auth status` reports loggedIn false\)/m);
    assert.match(status("Not logged in"), /^fail Claude Code is not logged in \(`claude auth status` did not print JSON\)/m);
  });

  it("follows a symlinked settings file and expands ~ in CLAUDE_MEM_DATA_DIR", () => {
    const root = home();
    go(root, [], { installer: fakeInstaller(root, []) });
    const p = paths({}, root);
    const real = join(root, "dotfiles", "settings.json");
    write(real, JSON.stringify({ enabledPlugins: { "claude-mem@thedotmack": true } }));
    rmSync(p.claudeSettings);
    symlinkSync(real, p.claudeSettings);
    assert.equal(go(root, []).code, 0);
    assert.ok(lstatSync(p.claudeSettings).isSymbolicLink());
    assert.deepEqual(json(real).enabledPlugins, {});
    assert.equal(paths({ CLAUDE_MEM_DATA_DIR: "~/mem" }, "/h").memSettings, "/h/mem/settings.json");
  });

  it("stops when the installer fails and writes nothing after it", () => {
    const root = home();
    const r = go(root, [], { installer: fakeInstaller(root, [], { status: 3 }) });
    assert.equal(r.code, 1);
    assert.match(r.output, /^fail the claude-mem installer failed \(exit 3\)/m);
    assert.ok(!existsSync(paths({}, root).memSettings));
  });

  it("refuses an unreadable Claude Code settings.json", () => {
    const root = home();
    write(paths({}, root).claudeSettings, "{ nope");
    const r = go(root, [], { installer: fakeInstaller(root, []) });
    assert.equal(r.code, 1);
    assert.match(r.output, /settings\.json is not valid JSON .*; nothing was changed$/m);
  });

  it("rejects unknown arguments and two modes", () => {
    assert.equal(go(home(), ["--uninstall"]).code, 2);
    assert.equal(go(home(), ["--check", "--dry-run"]).code, 2);
  });

  it("honours CLAUDE_CONFIG_DIR, OPENCODE_CONFIG_DIR and CLAUDE_MEM_DATA_DIR", () => {
    const p = paths({ CLAUDE_CONFIG_DIR: "/c", OPENCODE_CONFIG_DIR: "/o", CLAUDE_MEM_DATA_DIR: "/d" }, "/h");
    assert.equal(p.claudeSettings, "/c/settings.json");
    assert.equal(p.ocPlugin, "/o/plugins/claude-mem.js");
    assert.equal(p.memSettings, "/d/settings.json");
  });
});
