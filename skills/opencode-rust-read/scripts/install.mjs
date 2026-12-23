#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { accessSync, chmodSync, closeSync, constants, copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, readSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { brotliDecompressSync } from "node:zlib";

const platformPackage = "@opencode/cli-darwin-arm64";
const upstream = "https://github.com/anomalyco/opencode";
const registry = "https://registry.npmjs.org";
const maxArchive = 512 * 1024 * 1024;
const here = dirname(fileURLToPath(import.meta.url));
const patch = join(here, "../assets/read-backend.patch");
const digest = (value) => createHash("sha256").update(value).digest("hex");
// Part of the artifact key: change it when the build steps change what ends up in the binary, so that an artifact
// built the old way is not reused.
const recipe = "web-ui-from-stock";
const semver = /^\d+\.\d+\.\d+$/;
const commitPattern = /^[0-9a-f]{40}$/;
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

function command(file, args, options = {}) {
  const result = spawnSync(file, args, { encoding: "utf8", ...options });
  if (result.error || result.status !== 0) {
    throw new Error(`${file} ${args.join(" ")}: ${result.error?.message || result.stderr?.trim() || result.signal || `exit ${result.status}`}`);
  }
  return result.stdout?.trim();
}

function download(url) {
  if (!url.startsWith(`${registry}/`)) throw new Error(`refusing download outside ${registry}: ${url}`);
  const result = spawnSync("curl", ["-q", "-fsS", "--proto", "=https", "--max-redirs", "0", "--max-time", "300", "--max-filesize", String(maxArchive), url], {
    maxBuffer: maxArchive + 1,
  });
  if (result.error || result.status !== 0) {
    throw new Error(`download failed for ${url}: ${result.error?.message || result.stderr?.toString().trim() || `exit ${result.status}`}`);
  }
  return result.stdout;
}

const gitEnv = { GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_TERMINAL_PROMPT: "0" };

function listRefs(ref) {
  return command("git", ["ls-remote", "--tags", upstream, ref, `${ref}^{}`], {
    cwd: tmpdir(), env: { PATH: process.env.PATH, ...gitEnv },
  });
}

export function toolPath(name, home, pathValue) {
  const candidates = [join(home, ".bun/bin", name), join(home, ".cargo/bin", name)];
  for (const directory of (pathValue ?? "").split(delimiter)) if (directory) candidates.push(resolve(directory, name));
  const found = candidates.find((candidate) => executable(candidate));
  if (!found) throw new Error(`build tool ${name} not found in ~/.bun/bin, ~/.cargo/bin or PATH`);
  return resolve(found);
}

function identify(stock, print = () => {}) {
  const target = realpathSync(stock);
  const manifest = join(dirname(target), "../package.json");
  const metadata = readFileSync(manifest);
  const pkg = JSON.parse(metadata);
  const stockHash = hashFile(target);
  print(`stock: ${target}; package ${pkg.name} ${pkg.version}; sha256 ${stockHash}`);
  if (pkg.name !== "@opencode/cli" || !semver.test(String(pkg.version)) ||
      target !== resolve(dirname(manifest), "bin/opencode.exe") ||
      !target.endsWith("/node_modules/@opencode/cli/bin/opencode.exe") ||
      pkg.optionalDependencies?.[platformPackage] !== pkg.version) {
    throw new Error(`unsupported OpenCode installation at ${target}; expected npm-global @opencode/cli X.Y.Z with ${platformPackage} at the same version`);
  }
  return { target, stockHash, manifestHash: digest(metadata), release: pkg.version };
}

function payload(id, fetchBytes, scratch) {
  const wrapper = JSON.parse(fetchBytes(`${registry}/@opencode/cli/${id.release}`).toString("utf8"));
  if (wrapper.name !== "@opencode/cli" || wrapper.version !== id.release ||
      wrapper.optionalDependencies?.[platformPackage] !== id.release) {
    throw new Error(`registry wrapper @opencode/cli ${id.release} does not depend on ${platformPackage} ${id.release}`);
  }
  const metadata = JSON.parse(fetchBytes(`${registry}/${platformPackage}/${id.release}`).toString("utf8"));
  const tarball = metadata.dist?.tarball;
  if (metadata.name !== platformPackage || metadata.version !== id.release ||
      JSON.stringify(metadata.os) !== '["darwin"]' || JSON.stringify(metadata.cpu) !== '["arm64"]' ||
      typeof tarball !== "string" || new URL(tarball).origin !== registry || !String(metadata.dist?.integrity).startsWith("sha512-")) {
    throw new Error(`registry metadata for ${platformPackage} ${id.release} is not the official darwin-arm64 payload`);
  }
  const archive = fetchBytes(tarball);
  const integrity = `sha512-${createHash("sha512").update(archive).digest("base64")}`;
  if (integrity !== metadata.dist.integrity) throw new Error(`tarball integrity mismatch for ${platformPackage} ${id.release}`);
  const file = join(scratch, "payload.tgz");
  writeFileSync(file, archive, { mode: 0o600 });
  command("tar", ["-xzf", file, "-C", scratch, "package/bin/opencode"]);
  const member = join(scratch, "package/bin/opencode");
  if (!lstatSync(member).isFile() || hashFile(member) !== id.stockHash) {
    throw new Error("stock OpenCode is not the official npm payload");
  }
  return metadata.dist.integrity;
}

function upstreamCommit(release, refs) {
  const ref = `refs/tags/v${release}`;
  const rows = refs(ref).split("\n").filter(Boolean).map((line) => line.split("\t"));
  const direct = rows.filter(([, name]) => name === ref);
  const peeled = rows.filter(([, name]) => name === `${ref}^{}`);
  if (direct.length !== 1 || peeled.length > 1) throw new Error(`upstream tag v${release} is missing or ambiguous`);
  const commit = (peeled[0] ?? direct[0])[0];
  if (!commitPattern.test(commit)) throw new Error(`upstream tag v${release} does not resolve to a commit`);
  return commit;
}

function discover(id, { fetchBytes, refs }) {
  const scratch = mkdtempSync(join(tmpdir(), "rust-read-payload-"));
  try {
    const payloadIntegrity = payload(id, fetchBytes, scratch);
    return { release: id.release, commit: upstreamCommit(id.release, refs), payloadIntegrity };
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

function artifactDigest(root, entry) {
  const directory = join(root, entry);
  const binary = join(directory, "opencode");
  if (!executable(binary) || realpathSync(binary) !== join(realpathSync(root), entry, "opencode")) {
    throw new Error("managed artifact is missing or redirected");
  }
  const checksum = join(directory, "sha256");
  const hash = hashFile(binary);
  if (!lstatSync(checksum).isFile() || readFileSync(checksum, "utf8") !== hash) {
    throw new Error("managed artifact checksum mismatch");
  }
  return hash;
}

function selectedBuild(root, id, record) {
  if (!semver.test(record.release ?? "") || !commitPattern.test(record.commit ?? "") ||
      !/^[a-f0-9]{64}$/.test(record.manifestHash ?? "") ||
      !String(record.payloadIntegrity ?? "").startsWith("sha512-") || !/^[a-f0-9]{64}$/.test(record.probeHash ?? "")) {
    throw new Error("selection predates provenance; reinstall to certify it");
  }
  if (record.release !== id.release || record.target !== id.target ||
      record.stockHash !== id.stockHash || record.manifestHash !== id.manifestHash) {
    throw new Error("stock OpenCode changed");
  }
  if (!/^[a-f0-9]{64}$/.test(record.key)) throw new Error("invalid managed build key");
  const entry = join("builds", record.key);
  if (artifactDigest(root, entry) !== record.artifactHash) {
    throw new Error("managed artifact checksum mismatch");
  }
  return join(root, entry, "opencode");
}

function probe(script, stock, binary, release) {
  // Fail closed if the host cannot enforce loopback-only networking.
  const profile = '(version 1) (allow default) (deny network*) ' +
    '(allow network-inbound (local ip "localhost:*")) ' +
    '(allow network-outbound (remote ip "localhost:*")) (allow network-bind (local ip "localhost:*"))';
  return command("/usr/bin/sandbox-exec", ["-p", profile, process.execPath, script, "--verify", binary, stock, release], {
    cwd: "/", timeout: 15 * 60 * 1000,
    env: { PATH: "/usr/bin:/bin", TMPDIR: process.env.TMPDIR || "/tmp" },
  });
}

// The web UI embedded in an OpenCode binary (upstream packages/cli/src/app-archive.ts): a little-endian u32 length,
// a JSON index of path -> [offset, length], then the brotli bodies. Returns path -> decompressed bytes.
function webFiles(binary) {
  const data = readFileSync(binary);
  const marker = '"index.html":[';
  const maxIndex = 4 * 1024 * 1024;
  const found = [];
  for (let hit = data.indexOf(marker); hit !== -1; hit = data.indexOf(marker, hit + 1)) {
    for (let at = hit - 1; at >= 4 && hit - at < maxIndex; at--) {
      if (data[at] !== 0x7b) continue;
      const length = data.readUInt32LE(at - 4);
      if (length <= hit - at || length > maxIndex) continue;
      try {
        found.push({ body: at + length, index: JSON.parse(data.toString("utf8", at, at + length)) });
        break;
      } catch {
        // Not the start of the index.
      }
    }
  }
  if (found.length !== 1) throw new Error(`expected one web archive in ${binary}, found ${found.length}`);
  const [{ body, index }] = found;
  return new Map(Object.entries(index).map(([name, [offset, size]]) => {
    // The names become files under the stage.
    if (/[\\\0]/.test(name) || name.split("/").some((part) => ["", ".", ".."].includes(part))) {
      throw new Error(`unsafe path in the web archive: ${name}`);
    }
    return [name, brotliDecompressSync(data.subarray(body + offset, body + offset + size))];
  }));
}

function build(stage, { bun, env, release, commit, stock }) {
  const source = join(stage, "source");
  mkdirSync(source);
  const options = { cwd: source, env: { ...env, ...gitEnv } };
  const stepOf = (name, action) => {
    try {
      return action();
    } catch (error) {
      throw new Error(`stage ${name} failed: ${error.message}`);
    }
  };
  // Upstream builds its web UI from a separate Rust/wasm project (PowerShell, wasm-bindgen). The stock binary, already
  // checked against the npm payload, carries the same files: take them from there.
  const web = join(stage, "web");
  const files = stepOf("web", () => {
    const found = webFiles(stock);
    for (const [name, bytes] of found) {
      mkdirSync(dirname(join(web, name)), { recursive: true });
      writeFileSync(join(web, name), bytes);
    }
    return found;
  });
  stepOf("fetch", () => {
    command("git", ["init", "-q"], options);
    command("git", ["fetch", "--depth=1", upstream, `refs/tags/v${release}`], options);
    command("git", ["checkout", "--detach", "FETCH_HEAD"], options);
  });
  if (command("git", ["rev-parse", "HEAD"], options) !== commit) throw new Error("stage fetch failed: upstream tag moved");
  for (const manifest of ["package.json", "packages/cli/package.json"]) {
    const file = join(source, manifest);
    if (existsSync(file) && JSON.parse(readFileSync(file, "utf8")).version !== release) {
      throw new Error(`stage source failed: ${manifest} is not version ${release}`);
    }
  }
  stepOf("patch", () => {
    command("git", ["apply", "--check", patch], options);
    command("git", ["apply", patch], options);
  });
  stepOf("install", () => command(bun, ["install", "--frozen-lockfile"], {
    ...options, env: { ...env, BUN_INSTALL_CACHE_DIR: join(stage, "bun-cache") },
  }));
  stepOf("compile", () => command(bun, ["run", "script/build.ts", "--single", "--skip-install", `--outdir=${join(stage, "out")}`], {
    cwd: join(source, "packages/cli"),
    env: { ...env, OPENCODE_CHANNEL: "latest", OPENCODE_VERSION: release, OPENCODE_TARGET: "darwin-arm64", OPENCODE_WEB_DIR: web },
    stdio: ["ignore", "inherit", "inherit"],
  }));
  const binary = join(stage, "out/cli-darwin-arm64/bin/opencode");
  stepOf("web check", () => {
    const built = webFiles(binary);
    if (built.size !== files.size || [...files].some(([name, bytes]) => !built.get(name)?.equals(bytes))) {
      throw new Error("the built binary does not carry the stock web files");
    }
  });
  const home = join(stage, "verify-home");
  mkdirSync(home);
  const native = stepOf("native self-test", () => command(binary, ["--version"], {
    ...options, env: {
      PATH: env.PATH, HOME: home, OPENCODE_TEST_HOME: home, TMPDIR: home,
      XDG_CACHE_HOME: join(home, "cache"), XDG_CONFIG_HOME: join(home, "config"),
      XDG_DATA_HOME: join(home, "data"), XDG_STATE_HOME: join(home, "state"),
      OPENCODE_READ_BACKEND: "rust", OPENCODE_READ_SELF_TEST: "1",
    },
  }));
  if (native !== `Rust read scanner self-test passed\nopencode v${release}`) {
    throw new Error(`stage native self-test failed: ${native}`);
  }
  return binary;
}

export function run(args, {
  env = process.env, platform = process.platform, arch = process.arch, builder = build,
  print = console.log, verifier = probe, fetchBytes = download, refs = listRefs,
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
      binary = selectedBuild(root, identify(stock), record);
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
  const id = identify(stock, print);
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
      if (args[0] !== "--verify" && record.probeHash !== hashFile(smoke)) {
        throw new Error("stale compatibility probe");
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
      const evidence = verifier(smoke, id.target, managed.binary, id.release);
      const latest = identify(stockCommand(env.PATH ?? "", launcher));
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
    print(`needs update: managed release ${id.release} at ${launcher}`);
    return 1;
  }
  const found = discover(id, { fetchBytes, refs });
  if (args[0] === "--dry-run") {
    print(`would build v${found.release} at upstream commit ${found.commit} and publish ${launcher}; the running service would be unchanged; no compatibility claim until the differential passes`);
    return 0;
  }
  const bunBin = toolPath("bun", home, env.PATH);
  const cargoBin = toolPath("cargo", home, env.PATH);
  const rustcBin = toolPath("rustc", home, env.PATH);
  mkdirSync(root, { recursive: true, mode: 0o700 });
  const builds = join(root, "builds");
  let stage;
  const publish = (target, data, mode) => {
    const temp = join(stage, "publish");
    writeFileSync(temp, data, { mode });
    renameSync(temp, target);
  };
  try {
    stage = mkdtempSync(join(root, ".stage-"));
    const buildHome = join(stage, "home");
    const buildTmp = join(stage, "tmp");
    const cargoHome = join(stage, "cargo");
    mkdirSync(buildHome);
    mkdirSync(buildTmp);
    mkdirSync(cargoHome);
    const toolDirectories = new Set([dirname(bunBin), dirname(cargoBin), dirname(rustcBin)]);
    const searchDirectories = [resolve(home, ".bun/bin"), resolve(home, ".cargo/bin"),
      ...(env.PATH ?? "").split(delimiter).filter(Boolean).map((directory) => resolve(directory))];
    const buildEnv = {
      PATH: [...new Set([...searchDirectories.filter((directory) => toolDirectories.has(directory)), "/usr/bin", "/bin"])].join(delimiter),
      HOME: buildHome, TMPDIR: buildTmp, XDG_CACHE_HOME: join(buildHome, "cache"),
      XDG_CONFIG_HOME: join(buildHome, "config"), XDG_DATA_HOME: join(buildHome, "data"),
      XDG_STATE_HOME: join(buildHome, "state"),
      RUSTUP_HOME: resolve(env.RUSTUP_HOME || join(home, ".rustup")), CARGO_HOME: cargoHome,
      GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_TERMINAL_PROMPT: "0",
    };
    const versions = [[bunBin, "--version"], [rustcBin, "--version"], [cargoBin, "--version"]]
      .map(([tool, flag]) => command(tool, [flag], { env: buildEnv }));
    const key = digest(JSON.stringify([recipe, found.release, found.commit, patchHash, platform, arch, versions, found.payloadIntegrity]));
    const cachedDigest = (key) => {
      try {
        return artifactDigest(root, join("builds", key));
      } catch {
        return undefined;
      }
    };
    let artifactKey = key;
    let artifactHash;
    try {
      const record = JSON.parse(readFileSync(selection, "utf8"));
      if (record.buildKey === key || record.key === digest(`${key}:${record.artifactHash}`)) {
        selectedBuild(root, id, record);
        artifactKey = record.key;
        artifactHash = record.artifactHash;
      }
    } catch {
      // An unusable selection does not prevent lookup by the build key.
    }
    let candidateRoot = root;
    let candidateEntry = join("builds", artifactKey);
    artifactHash ??= cachedDigest(artifactKey);
    if (artifactHash === undefined) {
      const binary = builder(stage, { bun: bunBin, env: buildEnv, release: found.release, commit: found.commit, stock: id.target });
      candidateRoot = stage;
      candidateEntry = "ready";
      const ready = join(candidateRoot, candidateEntry);
      mkdirSync(ready);
      copyFileSync(binary, join(ready, "opencode"));
      chmodSync(join(ready, "opencode"), 0o755);
      artifactHash = hashFile(join(ready, "opencode"));
      writeFileSync(join(ready, "sha256"), artifactHash);
    }
    const candidate = join(candidateRoot, candidateEntry, "opencode");
    const probeHash = hashFile(smoke);
    let evidence;
    try {
      evidence = verifier(smoke, id.target, candidate, found.release);
    } catch (error) {
      throw new Error(`differential failed; nothing published: ${error.message}`);
    }
    const again = discover(id, { fetchBytes, refs });
    const late = identify(stockCommand(env.PATH ?? "", launcher));
    if (JSON.stringify(late) !== JSON.stringify(id) || JSON.stringify(again) !== JSON.stringify(found) ||
        hashFile(smoke) !== probeHash || digest(readFileSync(patch)) !== patchHash ||
        artifactDigest(candidateRoot, candidateEntry) !== artifactHash) {
      throw new Error("stock OpenCode changed during the build; retry");
    }
    if (candidateRoot === stage) {
      mkdirSync(builds, { recursive: true });
      if (realpathSync(builds) !== join(realpathSync(root), "builds")) {
        throw new Error("managed builds directory is redirected");
      }
      const ready = join(candidateRoot, candidateEntry);
      const publishArtifact = () => {
        let destinationKey = key;
        for (let collision = 0; ; collision++) {
          const destination = join(builds, destinationKey);
          if (!lstatSync(destination, { throwIfNoEntry: false })) {
            try {
              renameSync(ready, destination);
              return destinationKey;
            } catch (error) {
              if (!lstatSync(destination, { throwIfNoEntry: false })) throw error;
            }
          }
          if (cachedDigest(destinationKey) === artifactHash) return destinationKey;
          destinationKey = collision === 0
            ? digest(`${key}:${artifactHash}`)
            : digest(`${key}:${artifactHash}:${collision}`);
        }
      };
      try {
        artifactKey = publishArtifact();
      } catch (error) {
        throw new Error(`managed artifact publication failed: ${error.message}`, { cause: error });
      }
    }
    mkdirSync(dirname(launcher), { recursive: true });
    publish(runtime, driver, 0o644);
    publish(launcher, launchScript, 0o755);
    publish(selection, JSON.stringify({
      target: id.target, stockHash: id.stockHash, manifestHash: id.manifestHash, patchHash, probeHash,
      release: found.release, commit: found.commit, payloadIntegrity: found.payloadIntegrity,
      buildKey: key, key: artifactKey, artifactHash,
    }), 0o600);
    print(evidence);
    print(`ok installed ${launcher}; after active sessions finish, run it with service restart`);
    print(`rollback: run ${stock} service restart and remove ${dirname(launcher)} from PATH`);
    return 0;
  } finally {
    if (stage) rmSync(stage, { recursive: true, force: true });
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
