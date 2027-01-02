// Runs uninstall.mjs against a throw-away HOME. The uninstaller, npx and the process list are fakes, so no test reaches
// npm, the real processes, the real Claude Code settings, OpenCode's config or the real memory.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { FETCH_ARGS, UNINSTALL_ARGS, VERSION, memProcesses, observations, paths, uninstall } from "../uninstall.mjs";

const SCRIPT = join(dirname(fileURLToPath(import.meta.url)), "..", "uninstall.mjs");
const roots = [];
after(() => roots.forEach((root) => rmSync(root, { recursive: true, force: true })));

function write(path, text) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
}
const json = (path) => JSON.parse(readFileSync(path, "utf8"));
const hasSqlite = spawnSync("sqlite3", ["-version"]).status === 0;

/** What claude-mem 17.3.0's installer leaves, as far as these scripts read it. */
function install(p) {
  write(join(p.market, "package.json"), JSON.stringify({ version: VERSION }));
  write(join(p.cache, "scripts", "mcp-server.cjs"), "x\n");
  write(p.ocPlugin, "export default {}\n");
  write(p.ocConfig, JSON.stringify({ model: "m", mcp: { "claude-mem": { type: "local" }, other: { type: "local" } } }));
  const settings = existsSync(p.claudeSettings) ? json(p.claudeSettings) : {};
  write(p.claudeSettings, JSON.stringify({ ...settings, enabledPlugins: { ...settings.enabledPlugins, "claude-mem@thedotmack": true } }));
  write(p.knownMarketplaces, JSON.stringify({ other: {}, thedotmack: {} }));
  write(join(dirname(p.knownMarketplaces), "installed_plugins.json"), JSON.stringify({ plugins: { "claude-mem@thedotmack": [1], "a@b": [2] } }));
  if (!existsSync(join(p.data, "settings.json"))) write(join(p.data, "settings.json"), JSON.stringify({ CLAUDE_MEM_PROVIDER: "claude" }));
}

/** A HOME with claude-mem installed and a memory in it, and the fakes around it. */
function setup({ env = {}, memory = true } = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "claude-mem uninstall ")));
  roots.push(root);
  const p = paths(env, root);
  const { data } = p;
  write(p.claudeSettings, JSON.stringify({ model: "opus" }));
  install(p);
  if (memory) {
    write(join(data, "MY-RULES.md"), "rules\n");
    write(join(data, "logs", "a.log"), "old\n");
    if (hasSqlite) spawnSync("sqlite3", [join(data, "claude-mem.db"), "create table observations(id); insert into observations values (1),(2),(3)"]);
    else write(join(data, "claude-mem.db"), "db");
  }
  const calls = [];
  const go = (argv, deps = {}) =>
    uninstall(argv, {
      env: { PATH: process.env.PATH, ...env },
      home: root,
      processes: () => [],
      signal: () => {},
      pause: () => {},
      time: "T",
      fetcher: () => (calls.push("fetch"), { error: null, output: "" }),
      uninstaller: () => (calls.push("uninstall"), { error: null, output: "gone\n" }),
      ...deps,
    });
  return { root, p, data, calls, go };
}

/** Every file under a folder with its content, to prove that nothing was touched. */
const snapshot = (root) => Object.fromEntries(readdirSync(root, { recursive: true }).sort().map((name) => [name, lstatSync(join(root, name)).isFile() ? readFileSync(join(root, name), "base64") : null]));

describe("arguments", () => {
  it("does nothing unless asked by name", () => {
    const { root, calls, go } = setup();
    const before = snapshot(root);
    for (const argv of [[], ["--check"], ["--fresh-data"], ["--delete-memory", "--dry-run"], ["--delete-memory", "--delete-memory"], ["x"]]) {
      const r = go(argv);
      assert.equal(r.code, 2, argv.join(" "));
      assert.match(r.output, /^fail usage: uninstall\.mjs --dry-run \| --delete-memory; the uninstall deletes the memory/);
    }
    assert.deepEqual(calls, []);
    assert.deepEqual(snapshot(root), before);
  });

  it("runs as a command and rejects a bare call", () => {
    const r = spawnSync(process.execPath, [SCRIPT], { encoding: "utf8" });
    assert.equal(r.status, 2);
    assert.match(r.stdout, /^fail usage/);
  });

  it("previews without writing, stopping or fetching", { skip: !hasSqlite }, () => {
    const { root, data, calls, go } = setup();
    const before = snapshot(root);
    const signals = [];
    const r = go(["--dry-run"], { signal: (...a) => signals.push(a) });
    assert.equal(r.code, 0, r.output);
    assert.ok(r.output.includes(`would run npx ${UNINSTALL_ARGS.join(" ")}`));
    assert.ok(r.output.includes(`would delete the data folder ${data} (3 observations)`), r.output);
    assert.match(r.output, /nothing was written/);
    assert.deepEqual([calls, signals], [[], []]);
    assert.deepEqual(snapshot(root), before);
  });
});

describe("uninstall", () => {
  it("uninstalls, deletes the memory with no copy, installs nothing and keeps everything else", () => {
    const { root, p, data, calls, go } = setup();
    const r = go(["--delete-memory"]);
    assert.equal(r.code, 0, r.output);
    assert.deepEqual(calls, ["fetch", "uninstall"]);
    assert.deepEqual([data, p.market, p.ocPlugin, dirname(p.cache)].filter(existsSync), []);
    assert.deepEqual(readdirSync(root).filter((f) => f.startsWith(".claude-mem")), [], "no copy of the memory");
    if (hasSqlite) assert.match(r.output, /^ok the memory is deleted: .* held 3 observations$/m);
    assert.equal(json(p.claudeSettings).model, "opus");
    assert.deepEqual(json(p.ocConfig), { model: "m", mcp: { other: { type: "local" } } });
  });

  it("removes what an uninstaller that did nothing leaves behind", () => {
    const { p, go } = setup();
    write(join(dirname(p.cache), "18.0.0", "x"), "x");
    const r = go(["--delete-memory"]);
    assert.equal(r.code, 0, r.output);
    assert.deepEqual([dirname(p.cache), p.market, p.ocPlugin].filter(existsSync), []);
    assert.deepEqual(Object.keys(json(p.ocConfig).mcp), ["other"]);
    assert.deepEqual(Object.keys(json(p.installedPlugins).plugins), ["a@b"]);
    assert.deepEqual(Object.keys(json(p.knownMarketplaces)), ["other"]);
    assert.deepEqual(json(p.claudeSettings).enabledPlugins, {});
  });

  it("works with no memory and nothing installed, also a second time", () => {
    const { p, data, calls, go } = setup({ memory: false });
    for (const path of [data, dirname(p.cache), p.market, p.ocPlugin]) rmSync(path, { recursive: true, force: true });
    for (let run = 0; run < 2; run++) {
      const r = go(["--delete-memory"]);
      assert.equal(r.code, 0, r.output);
      assert.doesNotMatch(r.output, /memory is deleted/);
    }
    assert.deepEqual(calls, ["fetch", "uninstall", "fetch", "uninstall"]);
  });

  it("deletes a linked data folder and the link", () => {
    const { root, data, go } = setup();
    const target = join(root, "elsewhere");
    mkdirSync(target);
    write(join(target, "claude-mem.db"), "db");
    rmSync(data, { recursive: true });
    symlinkSync(target, data);
    const r = go(["--delete-memory"]);
    assert.equal(r.code, 0, r.output);
    assert.equal(lstatSync(data, { throwIfNoEntry: false }), undefined);
    assert.ok(!existsSync(target));
  });

  it("deletes the folder that CLAUDE_MEM_DATA_DIR names and leaves the usual one", () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "claude-mem named ")));
    roots.push(root);
    const named = join(root, "named");
    const s = setup({ env: { CLAUDE_MEM_DATA_DIR: named } });
    write(join(s.root, ".claude-mem", "keep"), "k");
    const r = s.go(["--delete-memory"]);
    assert.equal(r.code, 0, r.output);
    assert.ok(!existsSync(named));
    assert.ok(existsSync(join(s.root, ".claude-mem", "keep")));
  });
});

describe("stops before deleting", () => {
  const untouched = (s, deps, pattern, made = []) => {
    const before = snapshot(s.root);
    const r = s.go(["--delete-memory"], deps);
    assert.notEqual(r.code, 0, r.output);
    assert.match(r.output, pattern);
    assert.deepEqual(s.calls, made);
    assert.deepEqual(snapshot(s.root), before);
  };

  it("with a broken settings file", () => {
    for (const pick of [(p) => p.ocConfig, (p) => p.claudeSettings, (p) => p.knownMarketplaces]) {
      const s = setup();
      write(pick(s.p), "{ nope");
      untouched(s, {}, /is not valid JSON.*nothing was changed$/m);
    }
  });

  it("with a data folder that is the HOME, holds the config or is not claude-mem's", () => {
    const home = setup();
    for (const [dir, pattern] of [
      [home.root, /contains .*nothing was changed$/m],
      [dirname(home.root), /contains /],
      [dirname(home.p.ocConfig), /contains /],
    ]) {
      const before = snapshot(home.root);
      const r = uninstall(["--delete-memory"], { env: { CLAUDE_MEM_DATA_DIR: dir }, home: home.root });
      assert.equal(r.code, 1, r.output);
      assert.match(r.output, pattern);
      assert.deepEqual(snapshot(home.root), before);
    }
    const foreign = join(home.root, "Documents");
    write(join(foreign, "thesis.txt"), "t");
    write(join(foreign, "settings.json"), "{}");
    const file = join(home.root, "file");
    write(file, "f");
    for (const [dir, pattern] of [[foreign, /does not look like a claude-mem data folder/], [file, /is not a folder/]]) {
      const r = uninstall(["--delete-memory"], { env: { CLAUDE_MEM_DATA_DIR: dir }, home: home.root });
      assert.equal(r.code, 1, r.output);
      assert.match(r.output, pattern);
    }
    assert.ok(existsSync(join(foreign, "thesis.txt")) && existsSync(file));
  });

  it("when claude-mem cannot be fetched", () => {
    const s = setup();
    untouched(s, { fetcher: () => ({ error: "exit 1", output: "offline\n" }) }, /^fail claude-mem 17\.3\.0 cannot be fetched \(exit 1\); nothing was changed$/m);
    assert.deepEqual(FETCH_ARGS, ["-y", "claude-mem@17.3.0", "version"]);
  });

  it("when the running processes cannot be listed", () => {
    const processes = () => {
      throw new Error("ps failed");
    };
    untouched(setup(), { processes }, /^fail cannot see the running processes \(ps failed\); nothing was removed$/m, ["fetch"]);
  });

  it("in a preview that cannot list the processes", () => {
    const s = setup();
    const r = s.go(["--dry-run"], {
      processes: () => {
        throw new Error("ps failed");
      },
    });
    assert.equal(r.code, 1);
    assert.match(r.output, /^fail cannot see the running processes \(ps failed\); nothing was written$/m);
  });

  it("when a claude-mem process does not stop", () => {
    const s = setup();
    const signals = [];
    const processes = () => [{ pid: 999999, command: `node ${join(s.p.market, "plugin", "scripts", "worker-service.cjs")} --daemon` }];
    untouched(s, { processes, signal: (pid, name) => signals.push(name) }, /^fail claude-mem processes do not stop \(PID 999999\)/m, ["fetch"]);
    assert.deepEqual(signals, ["SIGTERM", "SIGKILL"]);
  });
});

describe("stops half way", () => {
  it("keeps the memory when the uninstaller fails", () => {
    const { data, calls, go } = setup();
    const r = go(["--delete-memory"], { uninstaller: () => ({ error: "exit 1", output: "boom\n" }) });
    assert.equal(r.code, 1);
    assert.match(r.output, /^fail the claude-mem uninstaller failed \(exit 1\); run this again to finish$/m);
    assert.ok(existsSync(join(data, "MY-RULES.md")));
    assert.deepEqual(calls, ["fetch"]);
  });

  it("keeps the memory when the uninstaller leaves a process that does not stop", () => {
    const s = setup();
    let uninstalled = false;
    const r = s.go(["--delete-memory"], {
      uninstaller: () => ((uninstalled = true), { error: null, output: "" }),
      processes: () => (uninstalled ? [{ pid: 999999, command: `node ${join(s.p.market, "worker-service.cjs")}` }] : []),
    });
    assert.equal(r.code, 1);
    assert.match(r.output, /^fail claude-mem processes do not stop \(PID 999999\); run this again to finish$/m);
    assert.ok(existsSync(join(s.data, "MY-RULES.md")));
  });
});

describe("memProcesses", () => {
  const p = paths({}, "/h");
  const mine = [
    `node ${join(p.market, "plugin", "scripts", "mcp-server.cjs")}`,
    `bun ${join(p.cache, "scripts", "worker-service.cjs")} --daemon`,
    `bun ${join(dirname(p.cache), "18.0.0", "scripts", "server-service.cjs")}`,
    "python chroma-mcp --client-type persistent --data-dir /h/.claude-mem/chroma",
  ];
  const others = [
    "node /elsewhere/plugins/marketplaces/thedotmack/plugin/scripts/mcp-server.cjs",
    "python chroma-mcp --data-dir /h/.claude-mem-other/chroma",
    `tail -f ${join(p.market, "log")}`,
    "node worker-service.cjs",
  ];
  it("takes this install's worker, MCP and chroma processes, and no others", () => {
    const all = [...mine, ...others].map((command, i) => ({ pid: 1_000_000 + i, command }));
    assert.deepEqual(memProcesses(all, p, "/h/.claude-mem").map((x) => x.command), mine);
    assert.deepEqual(memProcesses([{ pid: process.pid, command: mine[0] }], p, "/h/.claude-mem"), []);
  });
});

describe("observations", () => {
  it("is null without a database", () => {
    const { root } = setup({ memory: false });
    assert.equal(observations(join(root, "none"), process.env), null);
  });
});
