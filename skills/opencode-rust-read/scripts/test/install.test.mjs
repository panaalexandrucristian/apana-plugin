import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";

test("copied skill previews, publishes, retries and falls back to npm stock", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "rust-read-install-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const copied = join(root, "copied skill");
  cpSync(new URL("../../", import.meta.url), copied, { recursive: true });
  const { run } = await import(pathToFileURL(join(copied, "scripts/install.mjs")));
  const stock = join(root, "prefix/lib/node_modules/@opencode/cli/bin/opencode.exe");
  const stockBin = join(root, "prefix/bin");
  mkdirSync(dirname(stock), { recursive: true });
  mkdirSync(stockBin, { recursive: true });
  const writeExe = (file, text) => {
    writeFileSync(file, `#!/bin/sh\nprintf '%s\\n' '${text}'\n`);
    chmodSync(file, 0o755);
  };
  writeExe(stock, "stock");
  symlinkSync(stock, join(stockBin, "opencode"));
  const manifest = join(dirname(stock), "../package.json");
  writeFileSync(manifest, JSON.stringify({ name: "@opencode/cli", version: "2.4.4" }));
  const tools = join(root, ".bun/bin");
  mkdirSync(tools, { recursive: true });
  for (const tool of ["bun", "cargo", "rustc"]) writeExe(join(tools, tool), tool);
  const env = { HOME: root, PATH: [stockBin, dirname(process.execPath), "/usr/bin", "/bin"].join(delimiter) };
  const state = join(root, ".local/share/apana/opencode-rust-read");
  const launcher = join(state, "bin/opencode");
  const selected = join(state, "selected");
  let builds = 0;
  let fail = false;
  const options = {
    env, platform: "darwin", arch: "arm64", print() {},
    builder(stage) {
      builds++;
      if (fail) throw new Error("fixture interrupted build");
      const executable = join(stage, "test-artifact");
      writeExe(executable, "managed");
      return executable;
    },
  };
  assert.equal(run(["--check"], options), 1);
  assert.equal(run(["--dry-run"], options), 0);
  assert.equal(existsSync(state), false);
  assert.equal(run([], options), 0);
  assert.equal(run(["--check"], options), 0);
  assert.equal(run([], options), 0);
  assert.equal(builds, 1);
  env.PATH = `${dirname(launcher)}${delimiter}${env.PATH}`;
  const launch = () => spawnSync("opencode", [], { env, encoding: "utf8" });
  assert.equal(launch().stdout.trim(), "managed");
  const before = readFileSync(selected);
  const patch = join(copied, "assets/v2.4.4.patch");
  writeFileSync(patch, Buffer.concat([readFileSync(patch), Buffer.from("\n")]));
  fail = true;
  assert.equal(run(["--check"], options), 1);
  assert.throws(() => run([], options), /fixture interrupted build/);
  assert.deepEqual(readFileSync(selected), before);
  assert.equal(launch().stdout.trim(), "managed");
  fail = false;
  assert.equal(run([], options), 0);
  assert.equal(run(["--check"], options), 0);
  writeExe(stock, "npm replaced stock");
  assert.match(launch().stderr, /stock OpenCode changed/);
  assert.equal(launch().stdout.trim(), "npm replaced stock");
  assert.equal(run(["--check"], options), 1);
  writeFileSync(manifest, JSON.stringify({ name: "@opencode/cli", version: "2.5.0" }));
  assert.throws(() => run(["--check"], options), /unsupported OpenCode installation/);
  assert.equal(launch().stdout.trim(), "npm replaced stock");
});
