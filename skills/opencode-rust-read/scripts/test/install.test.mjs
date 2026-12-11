import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";

test("copied skill previews, publishes, retries and falls back to npm stock", async (t) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "rust-read-install-")));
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
  const messages = [];
  let verification = "native and fallback evidence";
  let afterProbe = () => {};
  let probes = 0;
  let builds = 0;
  let fail = false;
  const options = {
    env, platform: "darwin", arch: "arm64", print(message) { messages.push(message); },
    expectedStockHash: createHash("sha256").update(readFileSync(stock)).digest("hex"),
    verifier() {
      probes++;
      if (!verification) throw new Error("native dispatch unproven");
      afterProbe();
      return verification;
    },
    builder(stage) {
      builds++;
      if (fail) throw new Error("fixture interrupted build");
      const executable = join(stage, "test-artifact");
      writeExe(executable, "managed");
      return executable;
    },
  };
  assert.equal(run(["--check"], options), 1);
  assert.equal(run(["--verify"], options), 1);
  assert.equal(probes, 0);
  assert.equal(run(["--dry-run"], options), 0);
  assert.equal(existsSync(state), false);
  assert.equal(run([], options), 0);
  assert.equal(run(["--check"], options), 0);
  assert.equal(run([], options), 0);
  assert.equal(builds, 1);
  chmodSync(launcher, 0o644);
  assert.equal(run(["--check"], options), 1);
  assert.match(messages.at(-1), /^needs update:/);
  assert.equal(run(["--verify"], options), 1);
  assert.equal(probes, 0);
  assert.equal(run([], options), 0);
  assert.ok(statSync(launcher).mode & 0o100);
  assert.equal(builds, 1);
  assert.equal(run(["--check"], options), 0);
  env.PATH = `${dirname(launcher)}${delimiter}${env.PATH}`;
  const { run: installed } = await import(pathToFileURL(join(dirname(launcher), "install.mjs")));
  const launch = () => {
    installed(["--resolve"], options);
    return messages.at(-1);
  };
  const before = readFileSync(selected);
  const binary = join(state, "builds", JSON.parse(before).key, "opencode");
  assert.equal(launch(), binary);
  assert.equal(run(["--verify"], options), 0);
  assert.match(messages.at(-1), /isolated verification passed/);
  assert.ok(messages.includes("shared service activation: unverified"));
  assert.deepEqual(readFileSync(selected), before);
  verification = "";
  assert.throws(() => run(["--verify"], options), /native dispatch unproven/);
  verification = "native and fallback evidence";
  const manifestBytes = readFileSync(manifest);
  afterProbe = () => writeFileSync(manifest, Buffer.concat([manifestBytes, Buffer.from("\n")]));
  assert.throws(() => run(["--verify"], options), /identities changed/);
  writeFileSync(manifest, manifestBytes);
  afterProbe = () => {};
  const patch = join(copied, "assets/v2.4.4.patch");
  writeFileSync(patch, Buffer.concat([readFileSync(patch), Buffer.from("\n")]));
  fail = true;
  assert.equal(run(["--check"], options), 1);
  assert.throws(() => run([], options), /fixture interrupted build/);
  assert.deepEqual(readFileSync(selected), before);
  assert.equal(launch(), binary);
  fail = false;
  assert.equal(run([], options), 0);
  assert.equal(run(["--check"], options), 0);
  const chosen = join(state, "builds", JSON.parse(readFileSync(selected)).key, "opencode");
  writeExe(chosen, "damaged managed");
  assert.equal(run(["--check"], options), 1);
  assert.equal(run(["--verify"], options), 1);
  assert.equal(launch(), join(stockBin, "opencode"));
  writeExe(stock, "npm replaced stock");
  assert.equal(launch(), join(stockBin, "opencode"));
  assert.throws(() => run(["--check"], options), /unsupported npm payload/);
  writeFileSync(manifest, JSON.stringify({ name: "@opencode/cli", version: "2.5.0" }));
  assert.throws(() => run(["--check"], options), /unsupported OpenCode installation/);
  assert.equal(launch(), join(stockBin, "opencode"));
  assert.equal(probes, 3);
});
