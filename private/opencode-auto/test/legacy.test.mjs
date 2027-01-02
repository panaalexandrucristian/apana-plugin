import assert from "node:assert/strict";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { hasLegacy, removeLegacy } from "../legacy.mjs";

const BLOCK = '# >>> opencode-auto >>>\nexport PATH="$HOME/.config/opencode/opencode-auto:$PATH"\n# <<< opencode-auto <<<\n';

/** A HOME as the former installer left it. */
function oldInstall(t) {
  const home = mkdtempSync(join(tmpdir(), "apana-legacy-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const config = join(home, ".config", "opencode");
  const state = join(home, ".local", "state", "opencode", "apana", "auto");
  for (const folder of [join(config, "plugins"), join(config, "opencode-auto"), state]) mkdirSync(folder, { recursive: true });
  const link = join(config, "plugins", "apana-auto");
  symlinkSync(join(home, "gone"), link); // the update removed the folder the link pointed to
  writeFileSync(join(config, "opencode-auto", "opencode-auto"), "");
  writeFileSync(join(state, "enabled"), "");
  writeFileSync(join(home, ".zshrc"), `export A=1\n\n${BLOCK}`);
  return { env: { HOME: home, PATH: process.env.PATH }, link, enabled: join(state, "enabled"), rc: join(home, ".zshrc") };
}

describe("the former install of opencode-auto", () => {
  it("is removed once, with the dangling link, and the rest of the rc stays", async (t) => {
    const old = oldInstall(t);
    assert.equal(hasLegacy(old.env), true);
    assert.match(await removeLegacy(old.env), /uninstalled/);
    assert.throws(() => lstatSync(old.link));
    assert.equal(existsSync(old.enabled), false);
    assert.equal(readFileSync(old.rc, "utf8"), "export A=1\n");
    assert.equal(await removeLegacy(old.env), null);
  });
  it("runs nothing on a HOME that never had it", async (t) => {
    const home = mkdtempSync(join(tmpdir(), "apana-legacy-"));
    t.after(() => rmSync(home, { recursive: true, force: true }));
    assert.equal(await removeLegacy({ HOME: home }, "/nonexistent.py"), null);
  });
});

it("reports the exit of a script that fails, with XDG folders given", async (t) => {
  const old = oldInstall(t);
  const env = { ...old.env, XDG_CONFIG_HOME: join(old.env.HOME, ".config"), XDG_STATE_HOME: join(old.env.HOME, ".local", "state") };
  assert.match(await removeLegacy(env, "/nonexistent.py"), /exit: 2/);
});
