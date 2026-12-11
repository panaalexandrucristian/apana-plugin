import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, mkdir, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

const [binaryArg, stockArg = binaryArg, ...extra] = process.argv.slice(2);
assert.ok(binaryArg && extra.length === 0, "usage: node smoke.mjs <managed CLI> [stock CLI]");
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
const model = createServer(async (request, response) => {
  try {
    assert.equal(request.url, "/v1/chat/completions");
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks));
    assert.equal(body.model, "fixture");
    const result = body.messages.findLast((message) => message.role === "tool");
    if (result) observed = result.content;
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
  const child = spawn(file, args, { env, cwd, stdio: ["ignore", "pipe", "pipe"], timeout });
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
    OPENCODE_DISABLE_AUTOUPDATE: "true", OPENCODE_FLAGS: "-full_codemode",
    OPENCODE_READ_BACKEND: mode, OPENCODE_READ_BACKEND_TRACE: "1",
  };
  const reservation = createServer();
  const servicePort = await bind(reservation);
  await close(reservation);
  await writeFile(join(config, "service.json"), JSON.stringify({ hostname: "127.0.0.1", port: servicePort }));
  const server = launch(restart ? stock : daemon, ["serve", "--service", "--hostname", "127.0.0.1", "--port", String(servicePort)], { env, cwd: home });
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
      const client = await launch(stock, ["run", "--model", "fixture/fixture", "Read the fixture"], { env, cwd: project, timeout: 30000 }).done;
      assert.equal(client.code, 0, client.output);
      const content = JSON.stringify(observed);
      assert.match(content ?? client.output, expected);
      assert.doesNotMatch(content, /must not be returned/);
      results.push(content.replaceAll(project, "<project>"));
    }
    const native = mode === "rust";
    if (restart) {
      assert.equal((await readdir(join(cache, "opencode/bin/opencode-read-native"))).length, 1);
      const patchedPid = JSON.parse(await readFile(registration, "utf8")).pid;
      const rolledBack = await serviceCommand(stock, "restart");
      assert.equal(rolledBack.code, 0, rolledBack.output);
      assert.notEqual(JSON.parse(await readFile(registration, "utf8")).pid, patchedPid);
      console.log("activation: stock daemon replaced by managed daemon; stock restart rolled back");
    } else {
      for (const symbol of ["read_count_newlines", "read_nth_newline", "read_step", "read_model_content"]) {
        assert.equal(server.output().includes(symbol), native, `${label}: ${server.output()}`);
      }
      console.log(`${label}: ${native ? "native state machine, formatter, count and nth calls" : "no native calls"}; ${results.length} read outcomes`);
    }
    return results;
  } finally {
    if (restart) await serviceCommand(stock, "stop");
    server.child.kill();
    await server.done;
  }
}

try {
  const port = await bind(model);
  const native = await trial("native", binary, "rust", false, port);
  assert.deepEqual(await trial("typescript", binary, "ts", false, port), native);
  assert.deepEqual(await trial("unavailable", binary, "auto", true, port), native);
  if (stock !== binary) {
    assert.deepEqual(await trial("stock", stock, "auto", false, port), native);
    assert.deepEqual(await trial("activation", binary, "rust", false, port, true), native);
  }
} finally {
  await close(model);
  await rm(root, { recursive: true, force: true });
}
