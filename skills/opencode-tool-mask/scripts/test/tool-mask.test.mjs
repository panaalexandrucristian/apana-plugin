// Tests of opencode-tool-mask on made-up requests and throw-away config folders (never the real OpenCode config): the masking, the
// OpenCode plugin that applies it, tool-mask.mjs that links and unlinks it, and the skill package. Node stdlib.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { after, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import plugin, { DEFAULTS, maskMessages } from "../../plugin/server.js";
import { pluginSource, run } from "../tool-mask.mjs";

const SKILL = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const SCRIPT = join(SKILL, "scripts", "tool-mask.mjs");
const PLUGIN = join(SKILL, "plugin");
const temporaries = [];
const temp = () => {
  const dir = mkdtempSync(join(tmpdir(), "tool-mask-"));
  temporaries.push(dir);
  return dir;
};
after(() => temporaries.forEach((dir) => rmSync(dir, { recursive: true, force: true })));

const LONG = "x".repeat(399) + "\n" + "y".repeat(100);
/** A tool result as OpenCode 2.4.2 builds it for a request: role "tool", one tool-result part with a text result. */
const toolResult = (name, value) => ({ role: "tool", content: [{ type: "tool-result", id: `call-${name}`, name, result: { type: "text", value }, resultType: "text" }] });
/** A request of `turns` assistant turns, each followed by the result of `name`; the first message is the user's. */
const request = (turns, name = "read", value = LONG) => {
  const messages = [{ role: "user", content: [{ type: "text", text: "start" }] }];
  for (let i = 0; i < turns; i++) messages.push({ role: "assistant", content: [{ type: "tool-call", id: `call-${name}`, name }] }, toolResult(name, `${i}:${value}`));
  return messages;
};
const valueOf = (message) => message.content[0].result.value;
const maskedTurns = (messages) => messages.filter((m) => m.role === "tool").map((m, turn) => [turn, valueOf(m).startsWith("[tool output masked")]).filter(([, masked]) => masked).map(([turn]) => turn);
const linkOf = (dir) => join(dir, "plugins", "opencode-tool-mask");
const legacyCopy = (dir) => {
  const folder = join(dir, "plugins", "tool-mask");
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, "index.js"), 'export default { id: "tool-mask", async setup() {} };\n');
  writeFileSync(join(folder, "options.json"), '{ "window": 10 }\n');
  return folder;
};

describe("maskMessages", () => {
  it("keeps the newest 20 turns, masks in steps of 20, and starts only once 40 turns exist", () => {
    assert.equal(DEFAULTS.window, 20);
    assert.equal(DEFAULTS.step, 20);
    for (const turns of [1, 20, 39]) assert.equal(maskMessages(request(turns)), 0, `${turns} turns`);
    for (const [turns, upTo] of [[40, 20], [41, 20], [59, 20], [60, 40], [79, 40], [80, 60]]) {
      const messages = request(turns);
      assert.equal(maskMessages(messages), upTo, `${turns} turns`);
      assert.deepEqual(maskedTurns(messages), [...Array(upTo).keys()], `${turns} turns`);
      assert.ok(turns - upTo >= 20, "at least the newest 20 turns stay whole");
    }
  });

  it("keeps the masked prefix the same from one request to the next until the boundary moves by a whole step", () => {
    const masked = (turns) => {
      const messages = request(turns);
      maskMessages(messages);
      return JSON.stringify(messages.slice(0, 1 + 2 * 40));
    };
    assert.equal(masked(41), masked(59));
    assert.notEqual(masked(59), masked(60));
  });

  it("writes a one-line note with the size and how to get the text back, and leaves the rest of the part as it was", () => {
    const messages = request(40);
    maskMessages(messages);
    const part = messages[2].content[0];
    assert.equal(part.result.value, "[tool output masked: 2 lines, 0.5 KB. Re-read the file or run the search again if you need it.]");
    assert.deepEqual({ ...part, result: { ...part.result, value: "" } }, { type: "tool-result", id: "call-read", name: "read", result: { type: "text", value: "" }, resultType: "text" });
  });

  it("leaves alone short results, tools that are not listed (shell), results that are not text, and every message that is not a tool result", () => {
    const short = request(40, "read", "short");
    assert.equal(maskMessages(short), 0);
    for (const name of ["shell", "edit", "write", "task"]) assert.equal(maskMessages(request(40, name)), 0, name);
    for (const name of DEFAULTS.tools) assert.equal(maskMessages(request(40, name)), 20, name);
    const media = request(40);
    for (const m of media) if (m.role === "tool") m.content[0].result = { type: "media", value: [{ type: "image", data: "abc" }] };
    const before = JSON.stringify(media);
    assert.equal(maskMessages(media), 0);
    assert.equal(JSON.stringify(media), before);
    const messages = request(40);
    const others = JSON.stringify(messages.filter((m) => m.role !== "tool"));
    maskMessages(messages);
    assert.equal(JSON.stringify(messages.filter((m) => m.role !== "tool")), others);
  });

  it("takes its settings from the call", () => {
    assert.equal(maskMessages(request(30), { window: 10, step: 10 }), 20);
    assert.equal(maskMessages(request(40), { tools: ["shell"] }), 0);
    assert.equal(maskMessages(request(40), { minChars: 10_000 }), 0);
  });
});

describe("the plugin", () => {
  /** Runs the plugin's setup with a stand-in session.hook and returns the registered name, callback and the dispose function. */
  const setUp = async (options) => {
    const calls = [];
    let callback;
    const dispose = await plugin.setup({ options, session: { hook: async (name, cb) => (calls.push(name), (callback = cb), { dispose: () => calls.push("dispose") }) } });
    return { calls, callback, dispose };
  };
  const event = (providerID, messages) => ({ model: { providerID, id: "m" }, messages });

  it("registers one context hook that masks for openai and claude-agent only, and disposes it", async () => {
    const { calls, callback, dispose } = await setUp();
    assert.deepEqual(calls, ["context"]);
    for (const provider of ["openai", "claude-agent"]) {
      const messages = request(40);
      callback(event(provider, messages));
      assert.equal(maskedTurns(messages).length, 20, provider);
    }
    for (const provider of ["github-copilot", "abliteration-ai", ""]) {
      const messages = request(40);
      callback(event(provider, messages));
      assert.equal(maskedTurns(messages).length, 0, provider);
    }
    await dispose();
    assert.deepEqual(calls, ["context", "dispose"]);
  });

  it("takes OpenCode's plugin options over its defaults", async () => {
    const { callback } = await setUp({ providers: ["github-copilot"] });
    const messages = request(40);
    callback(event("github-copilot", messages));
    assert.equal(maskedTurns(messages).length, 20);
  });

  it("never throws into OpenCode: a broken event leaves the request as it is, and a failed registration only warns", async () => {
    const { callback } = await setUp();
    for (const broken of [undefined, {}, { model: { providerID: "openai" } }, event("openai", null)]) assert.doesNotThrow(() => callback(broken));
    const { callback: badOptions } = await setUp({ providers: 5 });
    assert.doesNotThrow(() => badOptions(event("openai", request(40))));
    const warn = console.warn;
    const warned = [];
    console.warn = (message) => warned.push(message);
    try {
      assert.equal(await plugin.setup({}), undefined);
    } finally {
      console.warn = warn;
    }
    assert.match(warned[0], /^\[opencode-tool-mask\] .*not masked/);
  });

  it("writes one line per request to TOOL_MASK_LOG when it is set", async () => {
    const log = join(temp(), "mask.log");
    process.env.TOOL_MASK_LOG = log;
    try {
      const { callback } = await setUp();
      callback(event("openai", request(40)));
      callback(event("github-copilot", request(40)));
    } finally {
      delete process.env.TOOL_MASK_LOG;
    }
    const lines = readFileSync(log, "utf8").trim().split("\n");
    assert.match(lines[0], /^setup: \{"window":20,"step":20,/);
    assert.equal(lines[1], "context: provider=openai messages=81 masked=20");
    assert.equal(lines[2], "context: provider=github-copilot skipped");
  });
});

describe("pluginSource", () => {
  const silent = () => {};
  it("is the skill's own plugin folder outside the plugin cache", () => {
    assert.equal(pluginSource(PLUGIN, temp(), silent), PLUGIN);
  });

  it("is the marketplace clone's folder for a copy in the plugin cache, which every update replaces, and warns without a clone", () => {
    const home = temp();
    const cached = join(home, ".claude", "plugins", "cache", "apana-private", "apana", "0.30.0", "skills", "opencode-tool-mask", "plugin");
    const warnings = [];
    assert.equal(pluginSource(cached, home, (level, message) => warnings.push([level, message])), cached);
    assert.equal(warnings[0][0], "warn");
    assert.match(warnings[0][1], /marketplace clone has no/);
    const clone = join(home, ".claude", "plugins", "marketplaces", "apana-private", "skills", "opencode-tool-mask", "plugin");
    mkdirSync(clone, { recursive: true });
    writeFileSync(join(clone, "server.js"), "export default {};\n");
    assert.equal(pluginSource(cached, home, silent), clone);
  });
});

describe("tool-mask.mjs", () => {
  const mask = (dir, ...flags) => run(["--config-dir", dir, ...flags]);

  it("links the plugin folder, reports it, and a second run changes nothing", () => {
    const dir = temp();
    assert.equal(mask(dir, "--check").code, 1);
    const first = mask(dir);
    assert.equal(first.code, 0, first.output);
    assert.equal(readlinkSync(linkOf(dir)), PLUGIN);
    assert.match(first.output, /^ok .*the masking plugin is linked$/m);
    assert.deepEqual(readdirSync(dir), ["plugins"], "nothing else is written to the config folder");
    const second = mask(dir);
    assert.equal(second.code, 0);
    assert.match(second.output, /^ok nothing to change in /m);
    const check = mask(dir, "--check");
    assert.equal(check.code, 0, check.output);
  });

  it("previews with --dry-run and writes nothing", () => {
    const dir = temp();
    legacyCopy(dir);
    const result = mask(dir, "--dry-run");
    assert.equal(result.code, 0);
    assert.match(result.output, /^info .*a new link$/m);
    assert.match(result.output, /^info .*the hand-made copy is moved to /m);
    assert.match(result.output, /^info --dry-run: nothing was written$/m);
    assert.deepEqual(readdirSync(join(dir, "plugins")), ["tool-mask"]);
    assert.deepEqual(readdirSync(dir), ["plugins"]);
  });

  it("uninstalls: removes the link and keeps the folder it points to; a second uninstall has nothing to remove", () => {
    const dir = temp();
    const target = join(temp(), "plugin");
    mkdirSync(target);
    writeFileSync(join(target, "server.js"), "export default {};\n");
    mkdirSync(join(dir, "plugins"));
    symlinkSync(target, linkOf(dir));
    assert.equal(mask(dir, "--uninstall", "--dry-run").code, 0);
    assert.ok(lstatSync(linkOf(dir)).isSymbolicLink(), "--dry-run kept the link");
    const result = mask(dir, "--uninstall");
    assert.equal(result.code, 0, result.output);
    assert.match(result.output, /^ok removed /m);
    assert.ok(!existsSync(linkOf(dir)) && existsSync(join(target, "server.js")));
    const again = mask(dir, "--uninstall");
    assert.equal(again.code, 0);
    assert.match(again.output, /^ok nothing to remove: /m);
  });

  it("moves the hand-made copy in plugins/tool-mask out of plugins/ on install and on uninstall, and leaves another tool-mask folder", () => {
    for (const flags of [[], ["--uninstall"]]) {
      const dir = temp();
      legacyCopy(dir);
      assert.match(mask(dir, "--check").output, /^warn .*hand-made copy/m);
      const result = mask(dir, ...flags);
      assert.equal(result.code, 0, result.output);
      assert.ok(!existsSync(join(dir, "plugins", "tool-mask")), flags.join(" "));
      const [backup] = readdirSync(dir).filter((name) => name.startsWith("tool-mask.bak-tool-mask-"));
      assert.ok(backup, flags.join(" "));
      assert.deepEqual(readdirSync(join(dir, backup)).sort(), ["index.js", "options.json"]);
      assert.equal(existsSync(linkOf(dir)), flags.length === 0);
    }
    const dir = temp();
    mkdirSync(join(dir, "plugins", "tool-mask"), { recursive: true });
    writeFileSync(join(dir, "plugins", "tool-mask", "index.js"), 'export default { id: "someone-else" };\n');
    assert.equal(mask(dir).code, 0);
    assert.ok(existsSync(join(dir, "plugins", "tool-mask", "index.js")));
  });

  it("replaces a link to another folder, and warns on --check about a link to it or to a folder without server.js", () => {
    const dir = temp();
    const other = join(temp(), "plugin");
    mkdirSync(other);
    mkdirSync(join(dir, "plugins"));
    symlinkSync(other, linkOf(dir));
    assert.match(mask(dir, "--check").output, /^warn .*which has no server\.js/m);
    writeFileSync(join(other, "server.js"), "export default {};\n");
    assert.match(mask(dir, "--check").output, /^warn .*, not to /m);
    const result = mask(dir);
    assert.equal(result.code, 0, result.output);
    assert.match(result.output, /replaces the link to /);
    assert.equal(readlinkSync(linkOf(dir)), PLUGIN);
    assert.deepEqual(readdirSync(join(dir, "plugins")), ["opencode-tool-mask"], "no temporary link is left");
  });

  it("writes nothing when the link's place holds something that is not a link", () => {
    for (const flags of [[], ["--uninstall"]]) {
      const dir = temp();
      mkdirSync(linkOf(dir), { recursive: true });
      const result = mask(dir, ...flags);
      assert.equal(result.code, 1, result.output);
      assert.match(result.output, /^fail .*is not a link; nothing was changed$/m);
      assert.ok(lstatSync(linkOf(dir)).isDirectory());
    }
    const dir = temp();
    mkdirSync(linkOf(dir), { recursive: true });
    assert.match(mask(dir, "--check").output, /^fail .*is not a link$/m);
  });

  it("uses $XDG_CONFIG_HOME/opencode, else ~/.config/opencode", () => {
    const xdg = temp();
    assert.equal(run([], { env: { XDG_CONFIG_HOME: xdg }, home: temp() }).code, 0);
    assert.ok(lstatSync(linkOf(join(xdg, "opencode"))).isSymbolicLink());
    const home = temp();
    assert.equal(run([], { env: {}, home }).code, 0);
    assert.ok(lstatSync(linkOf(join(home, ".config", "opencode"))).isSymbolicLink());
  });

  it("links the marketplace clone's plugin when it runs from a copy in the plugin cache", () => {
    const home = temp();
    const clone = join(home, ".claude", "plugins", "marketplaces", "apana-private", "skills", "opencode-tool-mask", "plugin");
    mkdirSync(clone, { recursive: true });
    writeFileSync(join(clone, "server.js"), "export default {};\n");
    const cached = join(home, ".claude", "plugins", "cache", "apana-private", "apana", "0.30.0", "skills", "opencode-tool-mask", "plugin");
    const dir = temp();
    assert.equal(run(["--config-dir", dir], { home, ownPlugin: cached }).code, 0);
    assert.equal(readlinkSync(linkOf(dir)), clone);
  });

  it("refuses a wrong argument", () => {
    assert.equal(run(["--nope"]).code, 2);
    assert.equal(run(["--config-dir"]).code, 2);
    assert.equal(run(["--check", "--dry-run"]).code, 2);
    assert.equal(run(["--check", "--uninstall"]).code, 2);
  });

  it("runs as a command: prints the report and sets the exit code", () => {
    const dir = temp();
    const ran = spawnSync(process.execPath, [SCRIPT, "--config-dir", dir, "--check"], { encoding: "utf8" });
    assert.equal(ran.status, 1);
    assert.match(ran.stdout, /^warn .*is missing, so OpenCode does not mask old tool output$/m);
  });
});

describe("the skill package", () => {
  const text = readFileSync(join(SKILL, "SKILL.md"), "utf8");
  const [, frontmatter] = /^---\n([\s\S]*?)\n---\n/.exec(text) ?? [];

  it("has the folder's name and a quoted description under 1024 characters that says when to use it", () => {
    assert.match(frontmatter, new RegExp(`^name: ${basename(SKILL)}$`, "m"));
    const description = JSON.parse(/^description: (".*")$/m.exec(frontmatter)[1]);
    assert.ok(description.length < 1024, `description is ${description.length} characters`);
    for (const cue of ["Use when", "uninstall", "plugin", "20", "Romanian:"]) assert.ok(description.includes(cue), cue);
  });

  it("runs the script it ships with node, the plugin folder holds only server.js, and no file carries a local user path", () => {
    for (const flags of ["--check", "--dry-run", "--uninstall"]) assert.ok(text.includes(`node "\${CLAUDE_SKILL_DIR}/scripts/tool-mask.mjs" ${flags}`), flags);
    assert.deepEqual(readdirSync(PLUGIN), ["server.js"], "OpenCode loads the plugin folder; nothing else belongs in it");
    for (const file of [join(SKILL, "SKILL.md"), SCRIPT, join(PLUGIN, "server.js")]) assert.doesNotMatch(readFileSync(file, "utf8"), /\/Users\//, file);
  });
});
