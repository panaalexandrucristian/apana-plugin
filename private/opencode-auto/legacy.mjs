// The handoff used to be installed apart from the apana plugin (install-opencode-auto: a plugin link, a launcher, a PATH block and an `enabled`
// file). It now comes with the plugin, so the first terminal after the update removes that install with the uninstall skill's own script.
import { execFile } from "node:child_process";
import { existsSync, lstatSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const SCRIPT = fileURLToPath(new URL("../../skills/uninstall-opencode-auto/scripts/uninstall.py", import.meta.url));

/** Whether the old install left something that the script removes; what it leaves in place on purpose does not count, so it runs once. */
export function hasLegacy(env) {
  const home = env.HOME || homedir();
  const config = join(env.XDG_CONFIG_HOME || join(home, ".config"), "opencode");
  const state = env.XDG_STATE_HOME || join(home, ".local", "state");
  let linked = false;
  try {
    linked = lstatSync(join(config, "plugins", "apana-auto")).isSymbolicLink();
  } catch {
    // Not there.
  }
  return linked || existsSync(join(config, "opencode-auto", "opencode-auto")) || existsSync(join(state, "opencode", "apana", "auto", "enabled"));
}

/** Runs the uninstall script when there is something to remove -> the text it printed, or null when there was nothing. The notes are kept. */
export function removeLegacy(env, script = SCRIPT) {
  if (!hasLegacy(env)) return Promise.resolve(null);
  return new Promise((resolve) => {
    execFile("python3", ["-I", script], { env, timeout: 30_000 }, (error, stdout, stderr) =>
      resolve(`${stdout}${stderr}${error ? `\nexit: ${error.code ?? error.signal}` : ""}`));
  });
}
