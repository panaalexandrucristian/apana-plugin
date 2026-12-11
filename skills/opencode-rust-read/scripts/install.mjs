#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { accessSync, chmodSync, closeSync, constants, copyFileSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, readSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, delimiter, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const release = "2.4.4";
const commit = "5b84793faccfc258d866080ae3d9bdc3586c6ae9";
const officialStockHash = "851e507346b7c90b3ec50b3b7034bef03f70980f3f52dc38db3a9561856013c5";
const here = dirname(fileURLToPath(import.meta.url));
const patch = join(here, "../assets/v2.4.4.patch");
const digest = (value) => createHash("sha256").update(value).digest("hex");
const executable = (path) => {
  try {
    accessSync(path, constants.X_OK);
    return statSync(path).isFile();
  } catch {
    return false;
  }
};

export function stockCommand(path, launcher) {
  for (const directory of path.split(delimiter)) {
    const candidate = resolve(directory, "opencode");
    if (candidate !== launcher && executable(candidate) && realpathSync(candidate) !== launcher) return candidate;
  }
  throw new Error("OpenCode was not found on PATH after excluding the Apana launcher");
}

function hashFile(file) {
  const hash = createHash("sha256");
  const buffer = Buffer.alloc(1024 * 1024);
  const fd = openSync(file, "r");
  try {
    let length;
    while ((length = readSync(fd, buffer)) > 0) hash.update(buffer.subarray(0, length));
    return hash.digest("hex");
  } finally {
    closeSync(fd);
  }
}

function baseline(stock, expectedHash, print = () => {}) {
  const target = realpathSync(stock);
  const manifest = join(dirname(target), "../package.json");
  const metadata = readFileSync(manifest);
  const pkg = JSON.parse(metadata);
  const stockHash = hashFile(target);
  print(`stock: ${target}; package ${pkg.name} ${pkg.version}; sha256 ${stockHash}`);
  if (pkg.name !== "@opencode/cli" || pkg.version !== release ||
      target !== resolve(dirname(manifest), "bin/opencode.exe") ||
      !target.endsWith("/node_modules/@opencode/cli/bin/opencode.exe")) {
    throw new Error(`unsupported OpenCode installation at ${target}; expected npm-global @opencode/cli ${release}`);
  }
  if (stockHash !== expectedHash) throw new Error("stock OpenCode changed: unsupported npm payload SHA-256");
  return { target, stockHash, manifestHash: digest(metadata) };
}

function selectedBuild(root, id, record) {
  if (record.target !== id.target || record.stockHash !== id.stockHash) throw new Error("stock OpenCode changed");
  if (!/^[a-f0-9]{64}$/.test(record.key)) throw new Error("invalid managed build key");
  const binary = join(root, "builds", record.key, "opencode");
  if (!executable(binary) || realpathSync(binary) !== join(realpathSync(root), "builds", record.key, "opencode")) {
    throw new Error("managed artifact is missing or redirected");
  }
  if (hashFile(binary) !== record.artifactHash ||
      readFileSync(join(dirname(binary), "sha256"), "utf8") !== record.artifactHash) {
    throw new Error("managed artifact checksum mismatch");
  }
  return binary;
}

function probe(script, stock, binary) {
  // Fail closed if the host cannot enforce loopback-only networking.
  const profile = '(version 1) (allow default) (deny network*) ' +
    '(allow network-inbound (local ip "localhost:*")) ' +
    '(allow network-outbound (remote ip "localhost:*")) (allow network-bind (local ip "localhost:*"))';
  return command("/usr/bin/sandbox-exec", ["-p", profile, process.execPath, script, "--verify", binary, stock, release], {
    cwd: "/", timeout: 15 * 60 * 1000,
    env: { PATH: "/usr/bin:/bin", TMPDIR: process.env.TMPDIR || "/tmp" },
  });
}

function command(file, args, options = {}) {
  const result = spawnSync(file, args, { encoding: "utf8", ...options });
  if (result.error || result.status !== 0) {
    throw new Error(`${file} ${args.join(" ")}: ${result.error?.message || result.stderr?.trim() || result.signal || `exit ${result.status}`}`);
  }
  return result.stdout?.trim();
}

function build(stage, { bun, env }) {
  const source = join(stage, "source");
  mkdirSync(source);
  const options = { cwd: source, env };
  command("git", ["init", "-q"], options);
  command("git", ["fetch", "--depth=1", "https://github.com/anomalyco/opencode", commit], options);
  command("git", ["checkout", "--detach", "FETCH_HEAD"], options);
  if (command("git", ["rev-parse", "HEAD"], options) !== commit) throw new Error("unexpected source revision");
  command("git", ["apply", "--check", patch], options);
  command("git", ["apply", patch], options);
  command(bun, ["install", "--frozen-lockfile"], {
    ...options, env: { ...env, BUN_INSTALL_CACHE_DIR: join(stage, "bun-cache") },
  });
  command(bun, ["run", "script/build.ts", "--single", "--skip-install", `--outdir=${join(stage, "out")}`], {
    cwd: join(source, "packages/cli"),
    env: { ...env, OPENCODE_CHANNEL: "latest", OPENCODE_VERSION: release, OPENCODE_TARGET: "darwin-arm64" },
    stdio: ["ignore", "inherit", "inherit"],
  });
  const binary = join(stage, "out/cli-darwin-arm64/bin/opencode");
  const home = join(stage, "verify-home");
  mkdirSync(home);
  const native = command(binary, ["--version"], {
    ...options, env: {
      PATH: env.PATH, HOME: home, OPENCODE_TEST_HOME: home, TMPDIR: home,
      XDG_CACHE_HOME: join(home, "cache"), XDG_CONFIG_HOME: join(home, "config"),
      XDG_DATA_HOME: join(home, "data"), XDG_STATE_HOME: join(home, "state"),
      OPENCODE_READ_BACKEND: "rust", OPENCODE_READ_SELF_TEST: "1",
    },
  });
  if (native !== `Rust read scanner self-test passed\nopencode v${release}`) {
    throw new Error(`compiled CLI failed native validation: ${native}`);
  }
  return binary;
}

export function run(args, {
  env = process.env, platform = process.platform, arch = process.arch, builder = build,
  print = console.log, expectedStockHash = officialStockHash, verifier = probe,
} = {}) {
  const home = env.HOME || homedir();
  const launching = args.length === 1 && args[0] === "--resolve";
  const root = launching ? dirname(here) :
    resolve(env.XDG_DATA_HOME || join(home, ".local/share"), "apana/opencode-rust-read");
  const launcher = join(root, "bin/opencode");
  const selection = join(root, "selected");
  const stock = stockCommand(env.PATH ?? "", launcher);
  if (launching) {
    let binary = stock;
    try {
      const record = JSON.parse(readFileSync(selection, "utf8"));
      binary = selectedBuild(root, baseline(stock, expectedStockHash), record);
    } catch (error) {
      binary = stock;
      if (error.code !== "ENOENT") process.stderr.write(`Apana Rust read: ${error.message}; using stock OpenCode\n`);
    }
    print(binary);
    return 0;
  }
  if (args.length > 1 || (args.length === 1 && !["--check", "--dry-run", "--verify"].includes(args[0]))) {
    throw new Error("usage: install.mjs [--check | --dry-run | --verify]");
  }
  if (args.length) {
    print("shared service activation: unverified");
    if (args[0] !== "--verify") print("built-in read dispatch: unverified; run --verify for isolated evidence");
  }
  if (platform !== "darwin" || arch !== "arm64") throw new Error(`unsupported platform ${platform}/${arch}`);
  const id = baseline(stock, expectedStockHash, print);
  print("stock compatibility: supported npm payload");
  const patchHash = digest(readFileSync(patch));
  const runtime = join(root, "bin/install.mjs");
  const driver = readFileSync(fileURLToPath(import.meta.url));
  const launchScript = readFileSync(join(here, "opencode"));
  const smoke = join(here, "smoke.mjs");
  const current = (identity, expectedPatch) => {
    try {
      const selected = readFileSync(selection);
      const record = JSON.parse(selected);
      if (record.patchHash !== expectedPatch) throw new Error("stale managed patch");
      const binary = selectedBuild(root, identity, record);
      if (!executable(launcher)) throw new Error("missing or non-executable launcher");
      if (!readFileSync(launcher).equals(launchScript) || !readFileSync(runtime).equals(driver)) {
        throw new Error("stale launcher or installer");
      }
      return { binary, record, selectedHash: digest(selected) };
    } catch (error) {
      return { reason: error.code === "ENOENT" ? "managed files absent" : error.message };
    }
  };
  const managed = current(id, patchHash);
  if (managed.binary) {
    print(`managed files intact: ${managed.binary}; sha256 ${managed.record.artifactHash}; patch sha256 ${patchHash}`);
    if (args[0] === "--verify") {
      const probeHash = hashFile(smoke);
      print("built-in read dispatch: unverified until the isolated probe passes");
      const evidence = verifier(smoke, id.target, managed.binary);
      const latest = baseline(stockCommand(env.PATH ?? "", launcher), expectedStockHash);
      const latestPatch = hashFile(patch);
      if (JSON.stringify(latest) !== JSON.stringify(id) || latestPatch !== patchHash ||
          current(latest, latestPatch).selectedHash !== managed.selectedHash ||
          hashFile(smoke) !== probeHash || hashFile(fileURLToPath(import.meta.url)) !== digest(driver) ||
          hashFile(join(here, "opencode")) !== digest(launchScript)) {
        throw new Error("verification identities changed during the isolated probe");
      }
      print(evidence);
      print(`isolated verification passed; probe sha256 ${probeHash}; rerun after any identity change`);
    }
    return 0;
  }
  print(`managed files unverified: ${managed.reason}`);
  if (args[0] === "--check" || args[0] === "--verify") {
    print(`needs update: managed release ${release} at ${launcher}`);
    return 1;
  }
  if (args[0] === "--dry-run") {
    print(`would build ${commit} and publish ${launcher}; the running service would be unchanged`);
    return 0;
  }
  const path = [join(home, ".bun/bin"), join(home, ".cargo/bin"), env.PATH].join(delimiter);
  const buildEnv = { ...env, PATH: path };
  for (const key of ["BUN_COMPILE_RELEASE", "OPENCODE_RELEASE_NOTES", "OPENCODE_MODELS_SNAPSHOT", "CARGO_TARGET_DIR"]) delete buildEnv[key];
  const versions = ["bun", "rustc", "cargo"].map((tool) => command(tool, ["--version"], { env: buildEnv }));
  const key = digest(JSON.stringify([commit, patchHash, platform, arch, versions]));
  mkdirSync(root, { recursive: true, mode: 0o700 });
  const builds = join(root, "builds");
  let artifact = join(builds, key);
  const stage = mkdtempSync(join(root, ".stage-"));
  const publish = (target, data, mode) => {
    const temp = join(stage, "publish");
    writeFileSync(temp, data, { mode });
    renameSync(temp, target);
  };
  try {
    const valid = (directory) => {
      const file = join(directory, "opencode");
      return executable(file) && existsSync(join(directory, "sha256")) &&
        hashFile(file) === readFileSync(join(directory, "sha256"), "utf8");
    };
    if (!valid(artifact)) {
      const binary = builder(stage, { bun: "bun", env: buildEnv });
      const ready = join(stage, "ready");
      mkdirSync(ready);
      copyFileSync(binary, join(ready, "opencode"));
      chmodSync(join(ready, "opencode"), 0o755);
      const artifactHash = hashFile(join(ready, "opencode"));
      writeFileSync(join(ready, "sha256"), artifactHash);
      mkdirSync(builds, { recursive: true });
      if (existsSync(artifact) && !valid(artifact)) artifact = join(builds, digest(`${key}:${artifactHash}`));
      try {
        renameSync(ready, artifact);
      } catch (error) {
        if (!["EEXIST", "ENOTEMPTY"].includes(error.code) || !valid(artifact)) throw error;
      }
    }
    const latest = baseline(stockCommand(env.PATH ?? "", launcher), expectedStockHash);
    if (JSON.stringify(latest) !== JSON.stringify(id)) throw new Error("stock OpenCode changed during the build; retry");
    mkdirSync(dirname(launcher), { recursive: true });
    publish(runtime, driver, 0o644);
    publish(launcher, launchScript, 0o755);
    publish(selection, JSON.stringify({
      target: id.target, stockHash: id.stockHash, patchHash,
      key: basename(artifact), artifactHash: readFileSync(join(artifact, "sha256"), "utf8"),
    }), 0o600);
    print(`ok installed ${launcher}; after active sessions finish, run it with service restart`);
    print(`rollback: run ${stock} service restart and remove ${dirname(launcher)} from PATH`);
    return 0;
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
}

if (process.argv[1] && existsSync(process.argv[1]) && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    process.exitCode = run(process.argv.slice(2));
  } catch (error) {
    console.log(`fail ${error.message}`);
    process.exitCode = 2;
  }
}
