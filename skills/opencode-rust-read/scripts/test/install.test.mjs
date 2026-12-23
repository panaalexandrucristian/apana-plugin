import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { brotliCompressSync } from "node:zlib";

const platformPackage = "@opencode/cli-darwin-arm64";
const registry = "https://registry.npmjs.org";
const commit = "c".repeat(40);

async function setup(t, release) {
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
  const writeManifest = (version, optional = version) => writeFileSync(manifest, JSON.stringify({
    name: "@opencode/cli", version, optionalDependencies: { [platformPackage]: optional },
  }));
  writeManifest(release);
  const tools = join(root, ".bun/bin");
  mkdirSync(tools, { recursive: true });
  for (const tool of ["bun"]) writeExe(join(tools, tool), tool);
  const cargoTools = join(root, ".cargo/bin");
  mkdirSync(cargoTools, { recursive: true });
  for (const tool of ["cargo", "rustc"]) writeExe(join(cargoTools, tool), tool);
  const env = { HOME: root, PATH: [stockBin, dirname(process.execPath), "/usr/bin", "/bin"].join(delimiter) };
  const state = join(root, ".local/share/apana/opencode-rust-read");
  const launcher = join(state, "bin/opencode");
  const selected = join(state, "selected");
  const builds = join(state, "builds");
  const metadataUrl = `${registry}/${platformPackage}/${release}`;
  const wrapperUrl = `${registry}/@opencode/cli/${release}`;
  const tarballUrl = `${registry}/@opencode/cli-darwin-arm64/-/cli-darwin-arm64-${release}.tgz`;
  const net = { metadata: {}, archive: Buffer.alloc(0), requests: [], wrapper: { name: "@opencode/cli", version: release, optionalDependencies: { [platformPackage]: release } }, onFetch() {} };
  const tags = { lines: `${commit}\trefs/tags/v${release}` };
  const publishPayload = (bytes, overrides = {}) => {
    const dir = mkdtempSync(join(root, "payload-"));
    mkdirSync(join(dir, "package/bin"), { recursive: true });
    writeFileSync(join(dir, "package/bin/opencode"), bytes, { mode: 0o755 });
    const made = spawnSync("tar", ["-czf", join(dir, "cli.tgz"), "-C", dir, "package"]);
    assert.equal(made.status, 0, String(made.stderr));
    net.archive = readFileSync(join(dir, "cli.tgz"));
    net.metadata = {
      name: platformPackage, version: release, os: ["darwin"], cpu: ["arm64"],
      dist: { tarball: tarballUrl, integrity: `sha512-${createHash("sha512").update(net.archive).digest("base64")}` },
      ...overrides,
    };
  };
  publishPayload(readFileSync(stock));
  const fetchBytes = (url) => {
    net.requests.push(url);
    net.onFetch(url);
    if (url === wrapperUrl) return Buffer.from(JSON.stringify(net.wrapper));
    if (url === metadataUrl) return Buffer.from(JSON.stringify(net.metadata));
    if (url === tarballUrl) return net.archive;
    throw new Error(`unexpected download ${url}`);
  };
  const refs = (ref) => {
    assert.equal(ref, `refs/tags/v${release}`);
    return tags.lines;
  };
  const messages = [];
  const counts = { probes: 0, builds: 0 };
  const fault = { build: false, probe: undefined, afterProbe: () => {} };
  const options = {
    env, platform: "darwin", arch: "arm64", fetchBytes, refs,
    print(message) { messages.push(message); },
    verifier(script, target, binary, version) {
      counts.probes++;
      assert.equal(version, release);
      if (fault.probe) throw new Error(fault.probe);
      fault.afterProbe();
      return "native and fallback evidence";
    },
    builder(stage) {
      counts.builds++;
      if (fault.build) throw new Error("fixture interrupted build");
      const executable = join(stage, "test-artifact");
      writeExe(executable, "managed");
      return executable;
    },
  };
  return {
    root, copied, run, stock, stockBin, manifest, writeManifest, writeExe, env, state, launcher, selected,
    builds, net, publishPayload, tags, messages, counts, fault, options,
  };
}

for (const release of ["2.4.4", "2.5.1"]) {
  test(`${release}: discovers the stock npm payload and tag, previews, publishes, verifies and falls back`, async (t) => {
    const s = await setup(t, release);
    const { run, options, messages, counts, fault, env, launcher, selected, builds, state, stock, stockBin } = s;
    assert.equal(run(["--check"], options), 1);
    assert.equal(run(["--verify"], options), 1);
    assert.equal(counts.probes, 0);
    assert.equal(run(["--dry-run"], options), 0);
    assert.match(messages.at(-1), new RegExp(`would build v${release} at upstream commit ${commit}`));
    assert.equal(existsSync(state), false);
    assert.equal(run([], options), 0);
    assert.equal(run(["--check"], options), 0);
    assert.equal(counts.builds, 1);
    assert.equal(counts.probes, 1);
    chmodSync(launcher, 0o644);
    assert.equal(run(["--check"], options), 1);
    assert.match(messages.at(-1), /^needs update:/);
    assert.equal(run(["--verify"], options), 1);
    assert.equal(run([], options), 0);
    assert.ok(statSync(launcher).mode & 0o100);
    assert.equal(counts.builds, 1);
    assert.equal(run(["--check"], options), 0);
    env.PATH = `${dirname(launcher)}${delimiter}${env.PATH}`;
    const { run: installed } = await import(pathToFileURL(join(dirname(launcher), "install.mjs")));
    const launch = () => {
      installed(["--resolve"], options);
      return messages.at(-1);
    };
    const before = readFileSync(selected);
    const record = JSON.parse(before);
    assert.equal(record.release, release);
    assert.equal(record.commit, commit);
    assert.match(record.payloadIntegrity, /^sha512-/);
    const binary = join(builds, record.key, "opencode");
    assert.equal(launch(), binary);
    const managedLaunch = spawnSync(launcher, [], { env, encoding: "utf8" });
    assert.equal(managedLaunch.status, 0, managedLaunch.stderr);
    assert.equal(managedLaunch.stdout.trim(), "managed");
    assert.equal(run(["--verify"], options), 0);
    assert.match(messages.at(-1), /isolated verification passed/);
    assert.ok(messages.includes("shared service activation: unverified"));
    assert.deepEqual(readFileSync(selected), before);
    fault.probe = "native dispatch unproven";
    assert.throws(() => run(["--verify"], options), /native dispatch unproven/);
    fault.probe = undefined;
    const manifestBytes = readFileSync(s.manifest);
    fault.afterProbe = () => writeFileSync(s.manifest, Buffer.concat([manifestBytes, Buffer.from("\n")]));
    assert.throws(() => run(["--verify"], options), /identities changed/);
    writeFileSync(s.manifest, manifestBytes);
    fault.afterProbe = () => {};
    const patch = join(s.copied, "assets/read-backend.patch");
    writeFileSync(patch, Buffer.concat([readFileSync(patch), Buffer.from("\n")]));
    fault.build = true;
    assert.equal(run(["--check"], options), 1);
    assert.throws(() => run([], options), /fixture interrupted build/);
    assert.deepEqual(readFileSync(selected), before);
    assert.equal(launch(), binary);
    fault.build = false;
    assert.equal(run([], options), 0);
    assert.equal(run(["--check"], options), 0);
    const chosen = join(builds, JSON.parse(readFileSync(selected)).key, "opencode");
    s.writeExe(chosen, "damaged managed");
    assert.equal(run(["--check"], options), 1);
    assert.equal(run(["--verify"], options), 1);
    assert.equal(launch(), join(stockBin, "opencode"));
    const stockLaunch = spawnSync(launcher, [], { env, encoding: "utf8" });
    assert.equal(stockLaunch.status, 0, stockLaunch.stderr);
    assert.equal(stockLaunch.stdout.trim(), "stock");
    assert.match(stockLaunch.stderr, /using stock OpenCode/);
    s.writeExe(stock, "npm replaced stock");
    assert.equal(launch(), join(stockBin, "opencode"));
    assert.equal(run(["--check"], options), 1);
    assert.match(messages.at(-1), /^needs update:/);
    assert.throws(() => run([], options), /stock OpenCode is not the official npm payload/);
    s.writeManifest("2.5.0", "2.4.4");
    assert.throws(() => run(["--check"], options), /unsupported OpenCode installation/);
    assert.equal(launch(), join(stockBin, "opencode"));
  });

  test(`${release}: failed differential publishes nothing and keeps a previous valid install`, async (t) => {
    const s = await setup(t, release);
    const { run, options, fault, launcher, selected, builds, counts } = s;
    assert.equal(run([], options), 0);
    const runtime = join(s.state, "bin/install.mjs");
    const before = { selected: readFileSync(selected), launcher: readFileSync(launcher), runtime: readFileSync(runtime), builds: readdirSync(builds).sort() };
    const patch = join(s.copied, "assets/read-backend.patch");
    writeFileSync(patch, Buffer.concat([readFileSync(patch), Buffer.from("\n")]));
    fault.probe = "differential mismatch on the read of lines.txt";
    assert.throws(() => run([], options), /differential failed; nothing published: differential mismatch/);
    assert.equal(counts.probes, 2);
    assert.deepEqual(readFileSync(selected), before.selected);
    assert.deepEqual(readFileSync(launcher), before.launcher);
    assert.deepEqual(readFileSync(runtime), before.runtime);
    assert.deepEqual(readdirSync(builds).sort(), before.builds);
    fault.probe = undefined;
    s.env.PATH = `${dirname(launcher)}${delimiter}${s.env.PATH}`;
    const { run: installed } = await import(pathToFileURL(join(dirname(launcher), "install.mjs")));
    installed(["--resolve"], options);
    assert.equal(s.messages.at(-1), join(builds, JSON.parse(before.selected).key, "opencode"));
  });

  test(`${release}: a fresh root with a failed differential publishes no launcher, selection or build`, async (t) => {
    const s = await setup(t, release);
    s.fault.probe = "differential mismatch";
    assert.throws(() => s.run([], s.options), /nothing published/);
    assert.equal(existsSync(s.launcher), false);
    assert.equal(existsSync(s.selected), false);
    assert.equal(existsSync(s.builds), false);
  });
}

test("rejects unofficial or inconsistent provenance before any build", async (t) => {
  const cases = [
    ["tarball bytes do not match dist.integrity", async (s) => {
      s.net.archive = Buffer.concat([s.net.archive, Buffer.from("x")]);
    }, /tarball integrity mismatch/],
    ["payload member differs from the installed executable", async (s) => {
      s.publishPayload(Buffer.from("#!/bin/sh\necho other\n"));
    }, /stock OpenCode is not the official npm payload/],
    ["registry metadata is not darwin/arm64", async (s) => {
      s.net.metadata.os = ["linux"];
    }, /not the official darwin-arm64 payload/],
    ["registry wrapper does not name the same platform release", async (s) => {
      s.net.wrapper.optionalDependencies = { [platformPackage]: "9.9.9" };
    }, /registry wrapper @opencode\/cli 2\.4\.4 does not depend on/],
    ["tarball is served from outside the official registry", async (s) => {
      s.net.metadata.dist.tarball = "https://example.invalid/cli-darwin-arm64-2.4.4.tgz";
    }, /not the official darwin-arm64 payload/],
    ["upstream tag is missing", async (s) => {
      s.tags.lines = "";
    }, /upstream tag v2\.4\.4 is missing or ambiguous/],
    ["upstream tag is ambiguous", async (s) => {
      s.tags.lines = `${commit}\trefs/tags/v2.4.4\n${"d".repeat(40)}\trefs/tags/v2.4.4`;
    }, /upstream tag v2\.4\.4 is missing or ambiguous/],
  ];
  for (const [label, mutate, pattern] of cases) {
    await t.test(label, async (t) => {
      const s = await setup(t, "2.4.4");
      await mutate(s);
      assert.throws(() => s.run([], s.options), pattern);
      assert.equal(s.counts.builds, 0);
      assert.equal(s.counts.probes, 0);
      assert.equal(existsSync(s.launcher), false);
      assert.equal(existsSync(s.selected), false);
    });
  }
  await t.test("optionalDependencies do not name the same release", async (t) => {
    const s = await setup(t, "2.4.4");
    s.writeManifest("2.4.4", "9.9.9");
    assert.throws(() => s.run(["--dry-run"], s.options), /unsupported OpenCode installation/);
    assert.equal(s.net.requests.length, 0);
  });
  await t.test("unsupported platform", async (t) => {
    const s = await setup(t, "2.4.4");
    assert.throws(() => s.run([], { ...s.options, platform: "linux" }), /unsupported platform linux\/arm64/);
    assert.equal(s.net.requests.length, 0);
  });
});

test("a valid selection written before provenance was recorded is not accepted", async (t) => {
  const s = await setup(t, "2.4.4");
  assert.equal(s.run([], s.options), 0);
  const { target, stockHash, patchHash, key, artifactHash } = JSON.parse(readFileSync(s.selected));
  writeFileSync(s.selected, JSON.stringify({ target, stockHash, patchHash, key, artifactHash }));
  assert.equal(s.run(["--check"], s.options), 1);
  assert.ok(s.messages.includes("managed files unverified: selection predates provenance; reinstall to certify it"));
  s.env.PATH = `${dirname(s.launcher)}${delimiter}${s.env.PATH}`;
  const { run: installed } = await import(pathToFileURL(join(dirname(s.launcher), "install.mjs")));
  installed(["--resolve"], s.options);
  assert.equal(s.messages.at(-1), join(s.stockBin, "opencode"));
});

test("a byte-changed stock manifest falls back to stock offline and nothing else changes", async (t) => {
  const s = await setup(t, "2.4.4");
  assert.equal(s.run([], s.options), 0);
  const selected = readFileSync(s.selected);
  const manifestBytes = readFileSync(s.manifest);
  writeFileSync(s.manifest, JSON.stringify(JSON.parse(manifestBytes), null, 2));
  assert.notDeepEqual(readFileSync(s.manifest), manifestBytes);
  s.env.PATH = `${dirname(s.launcher)}${delimiter}${s.env.PATH}`;
  const { run: installed } = await import(pathToFileURL(join(dirname(s.launcher), "install.mjs")));
  const requests = s.net.requests.length;
  installed(["--resolve"], s.options);
  assert.equal(s.messages.at(-1), join(s.stockBin, "opencode"));
  assert.equal(s.net.requests.length, requests);
  assert.deepEqual(readFileSync(s.selected), selected);
});

test("a stock manifest change during the second discovery cannot publish", async (t) => {
  const s = await setup(t, "2.4.4");
  let wrapperFetches = 0;
  s.net.onFetch = (url) => {
    if (url === `${registry}/@opencode/cli/2.4.4` && ++wrapperFetches === 2) {
      writeFileSync(s.manifest, JSON.stringify({ name: "@opencode/cli", version: "2.4.4", optionalDependencies: { [platformPackage]: "2.4.4" }, changed: true }));
    }
  };
  assert.throws(() => s.run([], s.options), /stock OpenCode changed during the build; retry/);
  assert.equal(existsSync(s.launcher), false);
  assert.equal(existsSync(s.selected), false);
  assert.equal(existsSync(s.builds), false);
});

test("a competing artifact under the build key with another hash is not selected", async (t) => {
  const s = await setup(t, "2.4.4");
  assert.equal(s.run([], s.options), 0);
  const first = JSON.parse(readFileSync(s.selected));
  rmSync(s.selected);
  rmSync(s.launcher);
  rmSync(join(s.builds, first.key), { recursive: true, force: true });
  s.fault.afterProbe = () => {
    const competing = join(s.builds, first.key);
    mkdirSync(competing, { recursive: true });
    s.writeExe(join(competing, "opencode"), "competing");
    writeFileSync(join(competing, "sha256"), createHash("sha256").update(readFileSync(join(competing, "opencode"))).digest("hex"));
  };
  assert.equal(s.run([], s.options), 0);
  const record = JSON.parse(readFileSync(s.selected));
  assert.notEqual(record.key, first.key);
  const published = join(s.builds, record.key, "opencode");
  assert.equal(createHash("sha256").update(readFileSync(published)).digest("hex"), record.artifactHash);
  assert.equal(readFileSync(join(s.builds, first.key, "sha256"), "utf8") !== record.artifactHash, true);
});

test("publication handles a complete competing artifact arriving during rename", async (t) => {
  const { default: fs } = await import("node:fs");
  const { syncBuiltinESMExports } = await import("node:module");
  for (const matching of [true, false]) {
    await t.test(matching ? "same hash" : "different hash", async (t) => {
      const s = await setup(t, "2.4.4");
      assert.equal(s.run([], s.options), 0);
      const first = JSON.parse(readFileSync(s.selected));
      const primary = join(s.builds, first.key);
      const prepared = join(s.root, "competing-ready");
      const rename = fs.renameSync;
      rename(primary, prepared);
      rmSync(s.selected);
      const competitor = join(prepared, "opencode");
      if (!matching) s.writeExe(competitor, "competing");
      const competitorBytes = readFileSync(competitor);
      writeFileSync(join(prepared, "sha256"), createHash("sha256").update(competitorBytes).digest("hex"));

      let raced = false;
      fs.renameSync = (source, destination) => {
        if (destination === primary) {
          assert.equal(existsSync(primary), false);
          rename(prepared, primary);
          raced = true;
        }
        return rename(source, destination);
      };
      try {
        syncBuiltinESMExports();
        assert.equal(s.run([], s.options), 0);
      } finally {
        fs.renameSync = rename;
        syncBuiltinESMExports();
      }

      assert.equal(raced, true);
      const selected = JSON.parse(readFileSync(s.selected));
      assert.equal(selected.key === first.key, matching);
      assert.equal(selected.artifactHash, first.artifactHash);
      assert.deepEqual(readFileSync(join(primary, "opencode")), competitorBytes);
      assert.equal(s.run(["--check"], s.options), 0);
      assert.equal(readdirSync(s.state).some((entry) => entry.startsWith(".stage-")), false);
    });
  }
});

test("installation replaces a redirected cached artifact with a build the launcher accepts", async (t) => {
  for (const entry of ["opencode", "sha256", "."]) {
    await t.test(entry, async (t) => {
      const s = await setup(t, "2.5.1");
      assert.equal(s.run([], s.options), 0);
      const before = JSON.parse(readFileSync(s.selected));
      const directory = join(s.builds, before.key);
      const redirected = join(directory, entry);
      const copy = join(s.root, "redirected");
      cpSync(redirected, copy, { recursive: true });
      rmSync(redirected, { recursive: true });
      symlinkSync(copy, redirected);

      const { run: installed } = await import(pathToFileURL(join(dirname(s.launcher), "install.mjs")));
      installed(["--resolve"], s.options);
      assert.equal(s.messages.at(-1), join(s.stockBin, "opencode"));
      assert.equal(s.run(["--check"], s.options), 1);
      assert.equal(s.run([], s.options), 0);
      assert.equal(s.counts.builds, 2);
      assert.equal(s.run(["--check"], s.options), 0);
      const record = JSON.parse(readFileSync(s.selected));
      assert.notEqual(record.key, before.key);
      installed(["--resolve"], s.options);
      assert.equal(s.messages.at(-1), join(s.builds, record.key, "opencode"));

      const legacy = { ...record };
      delete legacy.buildKey;
      writeFileSync(s.selected, JSON.stringify(legacy));
      const smoke = join(s.copied, "scripts/smoke.mjs");
      const recertify = (key) => {
        const probesBefore = s.counts.probes;
        assert.equal(s.run([], {
          ...s.options,
          verifier(script, stock, binary, version) {
            assert.equal(script, smoke);
            assert.equal(stock, s.stock);
            assert.equal(binary, join(s.builds, key, "opencode"));
            return s.options.verifier(script, stock, binary, version);
          },
        }), 0);
        assert.equal(s.counts.probes, probesBefore + 1);
      };
      writeFileSync(smoke, Buffer.concat([readFileSync(smoke), Buffer.from("\n")]));
      assert.equal(s.run(["--check"], s.options), 1);
      recertify(record.key);
      assert.equal(s.counts.builds, 2);
      assert.equal(JSON.parse(readFileSync(s.selected)).key, record.key);
      assert.equal(s.run(["--check"], s.options), 0);

      s.writeExe(join(s.builds, record.key, "opencode"), "damaged managed");
      assert.equal(s.run([], s.options), 0);
      assert.equal(s.counts.builds, 3);
      const repaired = JSON.parse(readFileSync(s.selected));
      assert.notEqual(repaired.key, record.key);
      assert.equal(s.run(["--check"], s.options), 0);
      installed(["--resolve"], s.options);
      assert.equal(s.messages.at(-1), join(s.builds, repaired.key, "opencode"));

      const changedProbe = Buffer.concat([readFileSync(smoke), Buffer.from("\n")]);
      writeFileSync(smoke, changedProbe);
      assert.equal(s.run(["--check"], s.options), 1);
      recertify(repaired.key);
      assert.equal(s.counts.builds, 3);
      const recertified = JSON.parse(readFileSync(s.selected));
      assert.equal(recertified.key, repaired.key);
      assert.equal(recertified.probeHash, createHash("sha256").update(changedProbe).digest("hex"));
    });
  }
});

test("a changed probe requires recertification without blocking standalone verification", async (t) => {
  const s = await setup(t, "2.5.1");
  assert.equal(s.run([], s.options), 0);
  const before = readFileSync(s.selected);
  const smoke = join(s.copied, "scripts/smoke.mjs");
  const changedProbe = Buffer.concat([readFileSync(smoke), Buffer.from("\n")]);
  writeFileSync(smoke, changedProbe);

  const requests = s.net.requests.length;
  assert.equal(s.run(["--check"], s.options), 1);
  assert.ok(s.messages.includes("managed files unverified: stale compatibility probe"));
  assert.equal(s.run(["--verify"], s.options), 0);
  assert.equal(s.net.requests.length, requests);
  assert.deepEqual(readFileSync(s.selected), before);

  const { run: installed } = await import(pathToFileURL(join(dirname(s.launcher), "install.mjs")));
  const previous = JSON.parse(before);
  const assertPreviousSelection = () => {
    assert.deepEqual(readFileSync(s.selected), before);
    installed(["--resolve"], s.options);
    assert.equal(s.messages.at(-1), join(s.builds, previous.key, "opencode"));
  };
  s.fault.probe = "new probe rejected the existing artifact";
  assert.throws(() => s.run([], s.options), /differential failed; nothing published/);
  assertPreviousSelection();
  s.fault.probe = undefined;

  assert.equal(s.run([], s.options), 0);
  assert.equal(s.counts.builds, 1);
  assert.equal(s.counts.probes, 4);
  const selected = JSON.parse(readFileSync(s.selected));
  assert.equal(selected.key, previous.key);
  assert.equal(selected.probeHash, createHash("sha256").update(changedProbe).digest("hex"));
  assert.equal(s.run(["--check"], s.options), 0);
  assert.equal(s.run([], s.options), 0);
  assert.equal(s.counts.probes, 4);
});

// OpenCode's embedded web UI (packages/cli/src/app-archive.ts): u32 length, JSON index, brotli bodies.
function webArchive(files) {
  let at = 0;
  const index = {};
  const bodies = Object.entries(files).map(([name, text]) => {
    const body = brotliCompressSync(Buffer.from(text));
    index[name] = [at, body.length];
    at += body.length;
    return body;
  });
  const json = Buffer.from(JSON.stringify(index));
  const header = Buffer.alloc(4);
  header.writeUInt32LE(json.length);
  return Buffer.concat([header, json, ...bodies]);
}

const webUi = { "index.html": "<html>stock</html>", "app.js": "app()", "assets/deep/style.css": "body{}" };

function embedInStock(s, files) {
  writeFileSync(s.stock, Buffer.concat([Buffer.from("#!/bin/sh\necho stock\nexit 0\n"), webArchive(files), Buffer.from("trailer")]));
  s.publishPayload(readFileSync(s.stock));
}

// Stand-ins for git and bun, so that the installer's own build steps run. The bun one does with the web UI what
// upstream's build.ts does: it embeds the files of OPENCODE_WEB_DIR, nothing under --skip-web-ui, and fails otherwise.
function standInBuild(s, { drop = "" } = {}) {
  const tools = join(s.root, ".bun/bin");
  const compile = join(s.root, "compile.mjs");
  const fetched = join(s.root, "git-ran");
  const embedded = join(s.root, "embedded.json");
  writeFileSync(join(tools, "git"), `#!/bin/sh\ntouch '${fetched}'\ncase "$1" in rev-parse) echo ${commit} ;; checkout) mkdir -p packages/cli ;; esac\n`, { mode: 0o755 });
  writeFileSync(join(tools, "bun"), `#!/bin/sh\ncase "$1" in --version) echo bun ;; run) exec '${process.execPath}' '${compile}' "$@" ;; esac\n`, { mode: 0o755 });
  writeFileSync(compile, `
    import { chmodSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
    import { join } from "node:path";
    import { brotliCompressSync } from "node:zlib";
    ${webArchive}
    const args = process.argv.slice(2);
    const root = process.env.OPENCODE_WEB_DIR;
    const files = {};
    if (!args.includes("--skip-web-ui")) {
      if (!root) { console.error("Rune Web bundle not found"); process.exit(1); }
      for (const name of readdirSync(root, { recursive: true }).sort()) {
        if (name !== ${JSON.stringify(drop)} && statSync(join(root, name)).isFile()) files[name] = readFileSync(join(root, name), "utf8");
      }
    }
    writeFileSync(${JSON.stringify(embedded)}, JSON.stringify(files));
    const out = join(args.find((arg) => arg.startsWith("--outdir=")).slice(9), "cli-darwin-arm64/bin");
    mkdirSync(out, { recursive: true });
    const head = '#!/bin/sh\\necho "Rust read scanner self-test passed"\\necho "opencode v2.6.7"\\nexit 0\\n';
    writeFileSync(join(out, "opencode"), Buffer.concat([Buffer.from(head), webArchive(files)]));
    chmodSync(join(out, "opencode"), 0o755);
  `);
  return { fetched, embedded, options: { ...s.options, builder: undefined } };
}

test("the built binary carries the web UI of the stock binary", async (t) => {
  const s = await setup(t, "2.6.7");
  embedInStock(s, webUi);
  const stand = standInBuild(s);
  assert.equal(s.run([], stand.options), 0);
  assert.deepEqual(JSON.parse(readFileSync(stand.embedded, "utf8")), webUi);
  assert.equal(s.run(["--check"], s.options), 0);
});

test("a build whose web files differ from stock is not published", async (t) => {
  const s = await setup(t, "2.6.7");
  embedInStock(s, webUi);
  const stand = standInBuild(s, { drop: "app.js" });
  assert.throws(() => s.run([], stand.options), /stage web check failed: the built binary does not carry the stock web files/);
  assert.equal(existsSync(s.selected), false);
  assert.equal(existsSync(s.launcher), false);
  assert.equal(existsSync(s.builds), false);
});

test("a stock binary whose web UI cannot be read safely stops the install before anything is fetched", async (t) => {
  for (const [label, files, pattern] of [
    ["no archive", undefined, /stage web failed: expected one web archive in .*, found 0/],
    ["a path that leaves the folder", { "index.html": "x", "../escaped": "y" }, /stage web failed: unsafe path in the web archive: \.\.\/escaped/],
    ["an absolute path", { "index.html": "x", "/etc/escaped": "y" }, /stage web failed: unsafe path in the web archive: \/etc\/escaped/],
  ]) {
    await t.test(label, async (t) => {
      const s = await setup(t, "2.6.7");
      if (files) embedInStock(s, files);
      const stand = standInBuild(s);
      assert.throws(() => s.run([], stand.options), pattern);
      assert.equal(existsSync(stand.fetched), false);
      assert.equal(existsSync(s.selected), false);
      assert.equal(existsSync(s.builds), false);
    });
  }
});

test("an artifact built before the recipe was part of the key is not reused", async (t) => {
  const s = await setup(t, "2.6.7");
  const sha = (value) => createHash("sha256").update(value).digest("hex");
  // The artifact key as 0.54.0 computed it, without the recipe: the same release, commit, patch, tools and payload.
  // A managed build without the web UI has that key.
  const oldKey = sha(JSON.stringify(["2.6.7", commit, sha(readFileSync(join(s.copied, "assets/read-backend.patch"))),
    "darwin", "arm64", ["bun", "rustc", "cargo"], s.net.metadata.dist.integrity]));
  assert.equal(s.run([], s.options), 0);
  const record = JSON.parse(readFileSync(s.selected));
  if (record.key !== oldKey) {
    cpSync(join(s.builds, record.key), join(s.builds, oldKey), { recursive: true });
    rmSync(join(s.builds, record.key), { recursive: true });
  }
  writeFileSync(s.selected, JSON.stringify({ ...record, key: oldKey, buildKey: oldKey }));
  // An upgrade: the installed copy of the installer is the older one.
  writeFileSync(join(s.state, "bin/install.mjs"), "// 0.54.0\n");
  assert.equal(s.run([], s.options), 0);
  assert.equal(s.counts.builds, 2);
  assert.notEqual(JSON.parse(readFileSync(s.selected)).key, oldKey);
});

test("tools found only on PATH build in an isolated HOME with a disposable CARGO_HOME", async (t) => {
  const s = await setup(t, "2.4.4");
  rmSync(join(s.root, ".bun"), { recursive: true, force: true });
  rmSync(join(s.root, ".cargo"), { recursive: true, force: true });
  const pathTools = join(s.root, "path-tools");
  const preferredRust = join(s.root, "preferred-rust");
  mkdirSync(pathTools, { recursive: true });
  mkdirSync(preferredRust, { recursive: true });
  for (const tool of ["bun", "cargo", "rustc"]) s.writeExe(join(pathTools, tool), tool);
  s.writeExe(join(preferredRust, "rustc"), "preferred rustc");
  s.env.PATH = [preferredRust, pathTools, s.env.PATH].join(delimiter);
  const seen = [];
  const builder = (stage, { bun, env }) => {
    seen.push({ bun, env: { ...env } });
    const executable = join(stage, "test-artifact");
    s.writeExe(executable, "managed");
    return executable;
  };
  assert.equal(s.run([], { ...s.options, builder }), 0);
  assert.equal(seen.length, 1);
  assert.equal(seen[0].bun, join(pathTools, "bun"));
  assert.notEqual(seen[0].env.HOME, s.root);
  assert.equal(seen[0].env.GIT_CONFIG_GLOBAL, "/dev/null");
  assert.equal(seen[0].env.GIT_CONFIG_NOSYSTEM, "1");
  assert.ok(seen[0].env.CARGO_HOME.startsWith(s.root) && !seen[0].env.CARGO_HOME.startsWith(join(s.root, ".cargo")));
  assert.deepEqual(seen[0].env.PATH.split(delimiter).slice(0, 2), [preferredRust, pathTools]);
  const actualRust = spawnSync("rustc", ["--version"], { env: seen[0].env, encoding: "utf8" });
  assert.equal(actualRust.status, 0, actualRust.stderr);
  assert.equal(actualRust.stdout.trim(), "preferred rustc");
  assert.equal(readdirSync(s.state, { withFileTypes: true }).filter((entry) => entry.name.startsWith(".stage-")).length, 0);
});

test("relative home paths stay anchored to the installer directory during the build", async (t) => {
  const { relative } = await import("node:path");
  for (const rustupDirectory of [".rustup", "custom-rustup"]) {
    await t.test(rustupDirectory, async (t) => {
      const s = await setup(t, "2.4.4");
      s.env.HOME = relative(process.cwd(), s.root);
      const rustupHome = join(s.root, rustupDirectory);
      if (rustupDirectory === "custom-rustup") {
        s.env.RUSTUP_HOME = relative(process.cwd(), rustupHome);
      }
      const builder = (stage, { env }) => {
        assert.deepEqual(env.PATH.split(delimiter).slice(0, 2), [
          join(s.root, ".bun/bin"), join(s.root, ".cargo/bin"),
        ]);
        assert.equal(env.RUSTUP_HOME, rustupHome);
        return s.options.builder(stage);
      };
      assert.equal(s.run([], { ...s.options, builder }), 0);
    });
  }
});

test("a failed tool lookup leaves no stage directory behind", async (t) => {
  const s = await setup(t, "2.4.4");
  rmSync(join(s.root, ".bun"), { recursive: true, force: true });
  s.env.PATH = [s.stockBin, dirname(process.execPath)].join(delimiter);
  assert.throws(() => s.run([], s.options), /build tool bun not found/);
  assert.equal(existsSync(s.state) ? readdirSync(s.state).filter((name) => name.startsWith(".stage-")).length : 0, 0);
});

test("tool fingerprints use the invoked path, not the realpath of a shared rustup target", async (t) => {
  const { toolPath } = await import(pathToFileURL(join(process.cwd(), "skills/opencode-rust-read/scripts/install.mjs")));
  const root = realpathSync(mkdtempSync(join(tmpdir(), "rust-read-tool-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const shared = join(root, "rustup");
  writeFileSync(shared, "#!/bin/sh\nprintf '%s %s\\n' \"$(basename \"$0\")\" 1.91.1\n");
  chmodSync(shared, 0o755);
  const bin = join(root, "bin");
  mkdirSync(bin);
  symlinkSync(shared, join(bin, "cargo"));
  symlinkSync(shared, join(bin, "rustc"));
  const cargo = toolPath("cargo", root, bin);
  const rustc = toolPath("rustc", root, bin);
  assert.equal(cargo, join(bin, "cargo"));
  assert.equal(rustc, join(bin, "rustc"));
  assert.equal(spawnSync(cargo, ["--version"], { encoding: "utf8" }).stdout.trim(), "cargo 1.91.1");
  assert.equal(spawnSync(rustc, ["--version"], { encoding: "utf8" }).stdout.trim(), "rustc 1.91.1");
});
