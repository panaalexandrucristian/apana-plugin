import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtemp, mkdir, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

const verify = process.argv[2] === "--verify";
const [binaryArg, stockArg = binaryArg, version, ...extra] = process.argv.slice(verify ? 3 : 2);
assert.ok(binaryArg && extra.length === 0 && (verify ? version : !version),
  "usage: node smoke.mjs <managed CLI> [stock CLI]");
const binary = resolve(binaryArg);
const stock = resolve(stockArg);
const root = await realpath(await mkdtemp(join(tmpdir(), "opencode-rust-smoke-")));
const bind = (server) => new Promise((done, fail) => {
  server.once("error", fail);
  server.listen(0, "127.0.0.1", () => done(server.address().port));
});
const close = (server) => new Promise((done) => server.close(done));
let observed;
let input;
let beforeRead;
const model = createServer(async (request, response) => {
  try {
    assert.equal(request.url, "/v1/chat/completions");
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks));
    assert.equal(body.model, "fixture");
    const result = body.messages.findLast((message) => message.role === "tool");
    if (result) {
      assert.equal(result.tool_call_id, "call_read");
      observed = result.content;
    } else {
      assert.ok(body.tools?.some((tool) => tool.function?.name === "read"), "built-in read was not advertised");
      beforeRead?.();
    }
    const delta = result ? { content: "fixture complete" } : {
      role: "assistant",
      tool_calls: [{ index: 0, id: "call_read", type: "function", function: { name: "read", arguments: JSON.stringify(input) } }],
    };
    response.writeHead(200, { "content-type": "text/event-stream" });
    for (const choices of [
      [{ index: 0, delta, finish_reason: null }],
      [{ index: 0, delta: {}, finish_reason: result ? "stop" : "tool_calls" }],
      [],
    ]) {
      response.write(`data: ${JSON.stringify({ id: "fixture", choices, usage: { prompt_tokens: 10, completion_tokens: 1, total_tokens: 11 } })}\n\n`);
    }
    response.end("data: [DONE]\n\n");
  } catch (error) {
    response.writeHead(500);
    response.end(error.message);
  }
});

function launch(file, args, { env, cwd, timeout }) {
  const child = spawn(file, args, { env, cwd, stdio: ["ignore", "pipe", "pipe"], timeout, killSignal: "SIGKILL" });
  let output = "";
  child.stdout.on("data", (chunk) => { output += chunk; });
  child.stderr.on("data", (chunk) => { output += chunk; });
  const done = new Promise((finished) => {
    child.once("error", (error) => finished({ code: 1, output: error.message }));
    child.once("close", (code) => finished({ code, output }));
  });
  return { child, done, output: () => output };
}

async function trial(label, daemon, mode, unavailable, modelPort, restart = false) {
  const home = join(root, label);
  const config = join(home, "config");
  const cache = join(home, "cache");
  const project = join(home, "client-project");
  for (const directory of [config, project, join(cache, "opencode/bin")]) await mkdir(directory, { recursive: true });
  if (unavailable) await writeFile(join(cache, "opencode/bin/opencode-read-native"), "");
  const filename = join(project, "lines.txt");
  await writeFile(filename, "one\r\ntwo\r\nthree\nlast");
  const large = join(project, "large.txt");
  await writeFile(large, "x".repeat(131072) + "\r\nafter\nend");
  const denied = join(project, "private.txt");
  await writeFile(denied, "must not be returned");
  const image = join(project, "pixel.png");
  await writeFile(image, Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/l1sAAAAASUVORK5CYII=", "base64"));
  await writeFile(join(home, "models.json"), "{}");
  await writeFile(join(config, "opencode.json"), JSON.stringify({
    update: "disable",
    model: "fixture/fixture",
    permission: { read: { "*": "allow", "*private.txt": "deny" } },
    providers: {
      fixture: {
        name: "Fixture", package: "aisdk:@ai-sdk/openai-compatible",
        settings: { apiKey: "fixture", baseURL: `http://127.0.0.1:${modelPort}/v1` },
        models: { fixture: { name: "Fixture", capabilities: { tools: true, input: ["text", "image"], output: ["text"] },
          limit: { context: 100000, output: 10000 }, cost: { input: 0, output: 0 } } },
      },
    },
  }));
  const env = {
    PATH: process.env.PATH, HOME: home, TMPDIR: home, OPENCODE_TEST_HOME: home,
    XDG_CONFIG_HOME: join(home, "xdg-config"), XDG_DATA_HOME: join(home, "data"),
    XDG_STATE_HOME: join(home, "state"), XDG_CACHE_HOME: cache,
    OPENCODE_CONFIG_DIR: config, OPENCODE_CONFIG: join(config, "opencode.json"),
    OPENCODE_DB: join(home, "db"), OPENCODE_MODELS_PATH: join(home, "models.json"),
    OPENCODE_DISABLE_AUTOUPDATE: "true", OPENCODE_DISABLE_MODELS_FETCH: "true", OPENCODE_FLAGS: "-full_codemode",
    OPENCODE_READ_BACKEND: mode, OPENCODE_READ_BACKEND_TRACE: "1",
  };
  const reservation = createServer();
  const servicePort = await bind(reservation);
  await close(reservation);
  const password = randomBytes(32).toString("base64url");
  await writeFile(join(config, "service.json"), JSON.stringify({ hostname: "127.0.0.1", port: servicePort, password }));
  if (verify) {
    const cli = await launch(daemon, ["--version"], { env, cwd: home, timeout: 10000 }).done;
    assert.equal(cli.code, 0, cli.output);
    assert.equal(cli.output.trim(), `opencode v${version}`);
  }
  const server = launch(restart ? stock : daemon, ["serve", "--service", "--hostname", "127.0.0.1", "--port", String(servicePort)], { env, cwd: home });
  const traces = () => server.output().split(/\r?\n/).filter((line) => line.startsWith("opencode read: "));
  const serviceCommand = (file, action) => launch(file, ["service", action], { env, cwd: home, timeout: 15000 }).done;
  try {
    const registration = join(env.XDG_STATE_HOME, "opencode/service.json");
    let service;
    for (let attempt = 0; attempt < 150; attempt++) {
      if (server.child.exitCode !== null) break;
      try {
        service = JSON.parse(await readFile(registration, "utf8"));
        break;
      } catch {
        await sleep(100);
      }
    }
    assert.ok(service, `service did not register: ${server.output()}`);
    assert.equal(service.pid, server.child.pid, "unexpected isolated service PID");
    beforeRead = () => {
      assert.deepEqual(traces(), [], `${label}: native trace before the first read`);
      beforeRead = undefined;
    };
    if (restart) {
      const activated = await serviceCommand(daemon, "restart");
      assert.equal(activated.code, 0, activated.output);
      assert.notEqual(JSON.parse(await readFile(registration, "utf8")).pid, service.pid);
    }
    const results = [];
    for (const [request, expected] of [
      [{ path: filename, offset: 2, limit: 2 }, /2: two.*3: three/],
      [{ path: large, offset: -2 }, /2: after.*3: end/],
      [{ path: project, limit: 1 }, /large\.txt/],
      [{ path: join(project, "missing.txt") }, /not found/i],
      [{ path: denied }, /reject|denied|permission/i],
      [{ path: image }, /Image read successfully|image\/png/i],
    ]) {
      input = request;
      observed = undefined;
      const target = verify ? ["--server", `http://127.0.0.1:${servicePort}`] : [];
      const client = await launch(stock, ["run", ...target, "--model", "fixture/fixture", "Read the fixture"], {
        env: verify ? { ...env, OPENCODE_PASSWORD: password } : env, cwd: project, timeout: 30000,
      }).done;
      assert.equal(client.code, 0, client.output);
      assert.ok(observed !== undefined, `fixture did not receive a read result: ${client.output}\n${server.output()}`);
      const content = JSON.stringify(observed);
      assert.match(content ?? client.output, expected);
      assert.doesNotMatch(content, /must not be returned/);
      results.push(content.replaceAll(project, "<project>"));
    }
    const native = mode === "rust" || (daemon !== stock && !unavailable && mode !== "ts");
    if (restart) {
      assert.equal((await readdir(join(cache, "opencode/bin/opencode-read-native"))).length, 1);
      const patchedPid = JSON.parse(await readFile(registration, "utf8")).pid;
      const rolledBack = await serviceCommand(stock, "restart");
      assert.equal(rolledBack.code, 0, rolledBack.output);
      assert.notEqual(JSON.parse(await readFile(registration, "utf8")).pid, patchedPid);
      console.log("activation: stock daemon replaced by managed daemon; stock restart rolled back");
    } else {
      const symbols = ["read_count_newlines", "read_model_content", "read_nth_newline", "read_step"];
      assert.deepEqual(traces().sort(), native ? symbols.map((symbol) => `opencode read: ${symbol}`) : [],
        `${label}: unexpected native dispatch evidence`);
      if (unavailable) assert.equal(await readFile(join(cache, "opencode/bin/opencode-read-native"), "utf8"), "");
      console.log(`${label}: ${native ? "native state machine, formatter, count and nth calls" : "no native calls"}; ${results.length} read outcomes`);
    }
    return results;
  } finally {
    beforeRead = undefined;
    if (restart) await serviceCommand(stock, "stop");
    server.child.kill();
    const forceStop = setTimeout(() => server.child.kill("SIGKILL"), 3000);
    try {
      await server.done;
    } finally {
      clearTimeout(forceStop);
    }
  }
}

try {
  const port = await bind(model);
  const baseline = stock !== binary ? await trial("stock", stock, "auto", false, port) : undefined;
  if (verify) assert.notEqual(await realpath(binary), await realpath(stock), "managed and stock executables must differ");
  const native = await trial("native", binary, verify ? "auto" : "rust", false, port);
  if (baseline) assert.deepEqual(native, baseline);
  if (verify) assert.deepEqual(await trial("rust", binary, "rust", false, port), baseline ?? native);
  assert.deepEqual(await trial("typescript", binary, "ts", false, port), baseline ?? native);
  assert.deepEqual(await trial("unavailable", binary, "auto", true, port), baseline ?? native);
  if (!verify && stock !== binary) {
    assert.deepEqual(await trial("activation", binary, "rust", false, port, true), baseline);
  }
} finally {
  model.closeAllConnections();
  await close(model);
  await rm(root, { recursive: true, force: true });
}
