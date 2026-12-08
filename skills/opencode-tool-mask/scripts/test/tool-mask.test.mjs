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
/** A user-role message with an id: the person's prompt, or a notice OpenCode also sends as role "user" (synthetic, skill, shell). */
const userMessage = (id, text) => ({ id, role: "user", content: [{ type: "text", text }] });
/**
 * A request of `turns` assistant turns, each followed by the result of `name`; the first message is the person's prompt `msg_p1`.
 * With `promptAt`, a second prompt `promptID` comes just before assistant turn `promptAt` (`promptAt` equal to `turns`: at the end,
 * as in the first request of a new prompt).
 */
const request = (turns, name = "read", value = LONG, { promptAt, promptID = "msg_p2" } = {}) => {
  const messages = [userMessage("msg_p1", "start")];
  for (let i = 0; i < turns; i++) {
    if (i === promptAt) messages.push(userMessage(promptID, "next"));
    messages.push({ role: "assistant", content: [{ type: "tool-call", id: `call-${name}`, name }] }, toolResult(name, `${i}:${value}`));
  }
  if (promptAt === turns) messages.push(userMessage(promptID, "next"));
  return messages;
};
/** A request whose latest prompt `msg_p2` comes after every turn, so only the age of a result decides whether it is masked. */
const later = (turns, name, value) => request(turns, name, value, { promptAt: turns });
/** Masks `messages` with `msg_p2` as the person's latest prompt. */
const mask = (messages, options) => maskMessages(messages, options, "msg_p2");
/** Puts a role "user" notice with `id` right after the tool result of turn `turn`. */
const withNotice = (messages, turn, id) => {
  const at = messages.findIndex((m) => m.role === "tool" && valueOf(m).startsWith(`${turn}:`));
  messages.splice(at + 1, 0, userMessage(id, "notice"));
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
    for (const turns of [1, 20, 39]) assert.equal(mask(later(turns)), 0, `${turns} turns`);
    for (const [turns, upTo] of [[40, 20], [41, 20], [59, 20], [60, 40], [79, 40], [80, 60]]) {
      const messages = later(turns);
      assert.equal(mask(messages), upTo, `${turns} turns`);
      assert.deepEqual(maskedTurns(messages), [...Array(upTo).keys()], `${turns} turns`);
      assert.ok(turns - upTo >= 20, "at least the newest 20 turns stay whole");
    }
  });

  it("keeps the masked prefix the same from one request to the next until the boundary moves by a whole step", () => {
    const masked = (turns) => {
      const messages = later(turns);
      mask(messages);
      return JSON.stringify(messages.slice(0, 1 + 2 * 40));
    };
    assert.equal(masked(41), masked(59));
    assert.notEqual(masked(59), masked(60));
  });

  it("writes a one-line note with the size and how to get the text back, and leaves the rest of the part as it was", () => {
    const messages = later(40);
    mask(messages);
    const part = messages[2].content[0];
    assert.equal(part.result.value, "[tool output masked: 2 lines, 0.5 KB. Re-read the file or run the search again if you need it.]");
    assert.deepEqual({ ...part, result: { ...part.result, value: "" } }, { type: "tool-result", id: "call-read", name: "read", result: { type: "text", value: "" }, resultType: "text" });
  });

  it("leaves alone short results, tools that are not listed (shell), results that are not text, and every message that is not a tool result", () => {
    const short = later(40, "read", "short");
    assert.equal(mask(short), 0);
    for (const name of ["shell", "edit", "write", "task"]) assert.equal(mask(later(40, name)), 0, name);
    for (const name of DEFAULTS.tools) assert.equal(mask(later(40, name)), 20, name);
    const media = later(40);
    for (const m of media) if (m.role === "tool") m.content[0].result = { type: "media", value: [{ type: "image", data: "abc" }] };
    const before = JSON.stringify(media);
    assert.equal(mask(media), 0);
    assert.equal(JSON.stringify(media), before);
    const messages = later(40);
    const others = JSON.stringify(messages.filter((m) => m.role !== "tool"));
    mask(messages);
    assert.equal(JSON.stringify(messages.filter((m) => m.role !== "tool")), others);
  });

  it("takes its settings from the call", () => {
    assert.equal(mask(later(30), { window: 10, step: 10 }), 20);
    assert.equal(mask(later(40), { tools: ["shell"] }), 0);
    assert.equal(mask(later(40), { minChars: 10_000 }), 0);
  });

  it("never masks the results of the person's latest prompt, so a session from one prompt stays whole however long it gets", () => {
    const messages = request(45);
    const before = JSON.stringify(messages);
    assert.equal(maskMessages(messages, {}, "msg_p1"), 0);
    assert.equal(JSON.stringify(messages), before);
  });

  it("masks only before the latest prompt, even when the age of the results would mask more", () => {
    const messages = request(60, "read", LONG, { promptAt: 25 });
    assert.equal(mask(messages), 25);
    assert.deepEqual(maskedTurns(messages), [...Array(25).keys()]);
  });

  it("does not take a later role user notice for the latest prompt", () => {
    const messages = withNotice(request(60, "read", LONG, { promptAt: 25 }), 30, "msg_s1");
    assert.equal(mask(messages), 25);
    assert.deepEqual(maskedTurns(messages), [...Array(25).keys()]);
  });

  it("keeps the quantised boundary when the latest prompt comes after it", () => {
    const messages = request(60, "read", LONG, { promptAt: 50 });
    assert.equal(mask(messages), 40);
    assert.deepEqual(maskedTurns(messages), [...Array(40).keys()]);
  });

  it("masks nothing when the latest prompt is unknown or not in the request", () => {
    for (const promptID of [undefined, "msg_gone"]) {
      const messages = later(60);
      const before = JSON.stringify(messages);
      assert.equal(maskMessages(messages, {}, promptID), 0, String(promptID));
      assert.equal(JSON.stringify(messages), before, String(promptID));
    }
  });
});

describe("the plugin", () => {
  /** The stored history of a session whose latest prompt is `msg_p2`, followed by a synthetic notice. */
  const STORED = [{ type: "user", id: "msg_p1" }, { type: "assistant", id: "msg_a1" }, { type: "user", id: "msg_p2" }, { type: "synthetic", id: "msg_s1" }];
  /**
   * Runs the plugin's setup with a stand-in session.hook and session.context, and returns the registered name, callback, the dispose
   * function and the session ids the stored history was read for. `context` replaces the stand-in session.context.
   */
  const setUp = async (options, { stored = STORED, context } = {}) => {
    const calls = [];
    const reads = [];
    let callback;
    const session = {
      hook: async (name, cb) => (calls.push(name), (callback = cb), { dispose: () => calls.push("dispose") }),
      context: context ?? (async ({ sessionID }) => (reads.push(sessionID), stored)),
    };
    const dispose = await plugin.setup({ options, session });
    return { calls, callback, dispose, reads };
  };
  const event = (providerID, messages) => ({ sessionID: "ses_test", model: { providerID, id: "m" }, messages });
  /** Runs `callback` on `event` with TOOL_MASK_LOG set, and returns the log lines after setup. */
  const logged = async (callback, ...events) => {
    const log = join(temp(), "mask.log");
    process.env.TOOL_MASK_LOG = log;
    try {
      for (const e of events) await callback(e);
    } finally {
      delete process.env.TOOL_MASK_LOG;
    }
    return existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : [];
  };

  it("registers one context hook that masks for openai, claude-agent and every github-copilot model only, and disposes it", async () => {
    const { calls, callback, dispose } = await setUp();
    assert.deepEqual(calls, ["context"]);
    for (const [provider, model] of [["openai", "m"], ["claude-agent", "m"], ["github-copilot", "claude-haiku-5.5"], ["github-copilot", "gpt-5.2"]]) {
      const messages = later(40);
      await callback({ ...event(provider, messages), model: { providerID: provider, id: model } });
      assert.equal(maskedTurns(messages).length, 20, `${provider}/${model}`);
    }
    for (const provider of ["abliteration-ai", ""]) {
      const messages = later(40);
      await callback(event(provider, messages));
      assert.equal(maskedTurns(messages).length, 0, provider);
    }
    await dispose();
    assert.deepEqual(calls, ["context", "dispose"]);
  });

  it("takes OpenCode's plugin options over its defaults", async () => {
    const { callback } = await setUp({ providers: ["openai"] });
    const messages = later(40);
    await callback(event("github-copilot", messages));
    assert.equal(maskedTurns(messages).length, 0);
    await callback(event("openai", messages));
    assert.equal(maskedTurns(messages).length, 20);
  });

  it("finds the latest prompt in the stored history of the event's session, not among the role user messages of the request", async () => {
    const { callback, reads } = await setUp();
    const messages = withNotice(request(60, "read", LONG, { promptAt: 25 }), 30, "msg_s1");
    await callback(event("openai", messages));
    assert.deepEqual(maskedTurns(messages), [...Array(25).keys()]);
    assert.deepEqual(reads, ["ses_test"]);
  });

  it("leaves the request as it is when the stored history has no prompt, or its latest prompt is not in the request", async () => {
    for (const stored of [[{ type: "assistant", id: "msg_a1" }], [{ type: "user", id: "msg_p2" }, { type: "user", id: "msg_p3" }]]) {
      const { callback } = await setUp(undefined, { stored });
      const messages = later(60);
      const before = JSON.stringify(messages);
      await callback(event("openai", messages));
      assert.equal(JSON.stringify(messages), before, JSON.stringify(stored));
    }
  });

  it("leaves the request as it is and logs the failure when the stored history cannot be read", async () => {
    for (const context of [async () => { throw new Error("no history"); }, 5]) {
      const { callback } = await setUp(undefined, { context });
      const messages = later(60);
      const before = JSON.stringify(messages);
      const lines = await logged(callback, event("openai", messages));
      assert.equal(JSON.stringify(messages), before);
      assert.match(lines.at(-1), /^context: provider=openai failed: /);
    }
  });

  it("does not read the stored history for a provider it does not mask", async () => {
    const { callback, reads } = await setUp();
    await callback(event("abliteration-ai", later(60)));
    assert.deepEqual(reads, []);
  });

  it("never throws into OpenCode: a broken event leaves the request as it is, and a failed registration only warns", async () => {
    const { callback } = await setUp();
    for (const broken of [undefined, {}, { model: { providerID: "openai" } }, event("openai", null)]) await assert.doesNotReject(async () => callback(broken));
    const { callback: badOptions } = await setUp({ providers: 5 });
    await assert.doesNotReject(async () => badOptions(event("openai", later(40))));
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
      await callback(event("openai", later(40)));
      await callback(event("github-copilot", later(40)));
      await callback(event("abliteration-ai", later(40)));
    } finally {
      delete process.env.TOOL_MASK_LOG;
    }
    const lines = readFileSync(log, "utf8").trim().split("\n");
    assert.match(lines[0], /^setup: \{"window":20,"step":20,/);
    assert.equal(lines[1], "context: provider=openai messages=82 masked=20");
    assert.equal(lines[2], "context: provider=github-copilot messages=82 masked=20");
    assert.equal(lines[3], "context: provider=abliteration-ai skipped");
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
