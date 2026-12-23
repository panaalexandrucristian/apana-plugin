#!/usr/bin/env node
// Builds the candidate with an installer into a throwaway data home that starts as a copy of this machine's managed
// build, so an installer that reuses the earlier artifact is caught. The real data home is only read.
// usage: node build-candidate.mjs <install.mjs> <new or empty dir>; on success <dir>/binary names the built binary.
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, join, resolve } from "node:path";

const [installer, destination, ...extra] = process.argv.slice(2);
if (!installer || !destination || extra.length) throw new Error("usage: node build-candidate.mjs <install.mjs> <new or empty dir>");
const home = resolve(destination);
mkdirSync(home, { recursive: true });
if (readdirSync(home).length) throw new Error(`${home} is not empty`);

const real = resolve(process.env.XDG_DATA_HOME || join(homedir(), ".local/share"), "apana/opencode-rust-read");
const root = join(home, "apana/opencode-rust-read");
const selected = (directory) => JSON.parse(readFileSync(join(directory, "selected"), "utf8"));
let seed;
if (existsSync(join(real, "selected"))) {
  seed = selected(real);
  mkdirSync(root, { recursive: true, mode: 0o700 });
  for (const entry of ["selected", "bin", join("builds", seed.key)]) cpSync(join(real, entry), join(root, entry), { recursive: true });
  console.log(`seeded with the managed build ${seed.key.slice(0, 12)}`);
} else {
  console.log("no managed build on this machine: the reuse of an old artifact is not tested");
}

// The installer must find the npm opencode, not the real managed launcher.
const path = (process.env.PATH ?? "").split(delimiter).filter((entry) => resolve(entry) !== join(real, "bin")).join(delimiter);
const result = spawnSync(process.execPath, [resolve(installer)],
  { stdio: "inherit", env: { ...process.env, XDG_DATA_HOME: home, PATH: path } });
if (result.status !== 0) {
  console.error(`the installer failed with exit ${result.status}`);
  process.exit(1);
}

const record = selected(root);
if (seed && record.artifactHash === seed.artifactHash) {
  console.error("the installer reused the seeded build: there is no new binary to test");
  process.exit(1);
}
// Written only on success, so that a failed build cannot be followed by a run.
const binary = join(root, "builds", record.key, "opencode");
writeFileSync(join(home, "binary"), binary);
console.log(binary);
