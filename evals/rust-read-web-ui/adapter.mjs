#!/usr/bin/env node
// System adapter for eval_harness.py: observes one behaviour of the candidate binary and, where parity matters, of the
// stock binary. It reports what it saw and judges nothing. usage: node adapter.mjs --candidate <binary> [--stock <binary>]
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { createServer } from "node:net";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { brotliDecompressSync } from "node:zlib";
import { stockCommand } from "../../skills/opencode-rust-read/scripts/install.mjs";

const smoke = fileURLToPath(new URL("../../skills/opencode-rust-read/scripts/smoke.mjs", import.meta.url));
// The same loopback-only profile as the installer's own probe: the servers started here reach nothing outside.
const profile = '(version 1) (allow default) (deny network*) (allow network-inbound (local ip "localhost:*")) ' +
  '(allow network-outbound (remote ip "localhost:*")) (allow network-bind (local ip "localhost:*"))';
const password = "eval-only";

const { values } = parseArgs({ options: { candidate: { type: "string" }, stock: { type: "string" } } });
if (!values.candidate) throw new Error("--candidate <binary> is required");
const candidate = realpathSync(values.candidate);
const stock = realpathSync(values.stock ??
  stockCommand(process.env.PATH ?? "", join(homedir(), ".local/share/apana/opencode-rust-read/bin/opencode")));

const request = JSON.parse(readFileSync(0, "utf8"));
const scratch = mkdtempSync(join(request.trial_dir || tmpdir(), "web-"));

function isolated(name) {
  const home = join(scratch, name);
  mkdirSync(home, { recursive: true });
  return {
    home,
    env: {
      PATH: "/usr/bin:/bin", HOME: home, OPENCODE_TEST_HOME: home, TMPDIR: home, OPENCODE_PASSWORD: password,
      XDG_CACHE_HOME: join(home, "cache"), XDG_CONFIG_HOME: join(home, "config"),
      XDG_DATA_HOME: join(home, "data"), XDG_STATE_HOME: join(home, "state"),
    },
  };
}

const freePort = () => new Promise((done, fail) => {
  const probe = createServer().once("error", fail).listen(0, "127.0.0.1", () => {
    const { port } = probe.address();
    probe.close(() => done(port));
  });
});

// node:http and not fetch: the path goes out as written (no ".." clean-up) and the body arrives still compressed.
const send = (port, { method = "GET", path, headers = {}, auth = false }) => new Promise((done, fail) => {
  const all = auth ? { ...headers, authorization: `Basic ${Buffer.from(`opencode:${password}`).toString("base64")}` } : headers;
  const call = httpRequest({ host: "127.0.0.1", port, method, path, headers: all, timeout: 20000 }, (reply) => {
    const parts = [];
    reply.on("data", (part) => parts.push(part));
    reply.on("end", () => done({ status: reply.statusCode, headers: reply.headers, body: Buffer.concat(parts) }));
    reply.on("error", fail);
  });
  call.on("timeout", () => call.destroy(new Error(`no answer for ${path}`)));
  call.on("error", fail);
  call.end();
});

async function withServer(binary, name, action) {
  const { home, env } = isolated(name);
  const port = await freePort();
  const child = spawn("/usr/bin/sandbox-exec", ["-p", profile, binary, "serve", "--hostname", "127.0.0.1", "--port", String(port)],
    { env, cwd: home, stdio: "ignore" });
  const exited = new Promise((done) => child.once("exit", done));
  try {
    for (let tries = 0; ; tries++) {
      try {
        await send(port, { path: "/api/health" });
        break;
      } catch (error) {
        if (tries > 150 || child.exitCode !== null) throw new Error(`server of ${name} did not start: ${error.message}`);
        await sleep(200);
      }
    }
    return await action((options) => send(port, options));
  } finally {
    child.kill("SIGKILL");
    await exited;
  }
}

const decoded = (reply) => reply.headers["content-encoding"] === "br" ? brotliDecompressSync(reply.body) : reply.body;
const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");

function observe(reply) {
  const body = decoded(reply);
  return {
    status: reply.status,
    contentType: reply.headers["content-type"] ?? null,
    encoding: reply.headers["content-encoding"] ?? null,
    bytes: body.length,
    sha256: sha256(body),
    csp: reply.headers["content-security-policy"] ?? null,
    nosniff: reply.headers["x-content-type-options"] ?? null,
    cacheControl: reply.headers["cache-control"] ?? null,
    start: body.subarray(0, 80).toString(),
  };
}

// The web files embedded in a binary: u32 length, JSON index of [offset, length], brotli bodies (OpenCode's AppArchive).
function archive(binary) {
  const buffer = readFileSync(binary);
  const found = [];
  for (let hit = buffer.indexOf('"index.html":['); hit !== -1; hit = buffer.indexOf('"index.html":[', hit + 1)) {
    for (let at = hit - 1; at > Math.max(4, hit - 200000); at--) {
      if (buffer[at] !== 0x7b) continue;
      const length = buffer.readUInt32LE(at - 4);
      if (length < hit - at || length > 200000) continue;
      try {
        found.push({ body: at + length, index: JSON.parse(buffer.subarray(at, at + length).toString()) });
        break;
      } catch {}
    }
  }
  if (found.length !== 1) throw new Error(`expected one web archive in ${binary}, found ${found.length}`);
  const [{ body, index }] = found;
  return new Map(Object.entries(index).map(([key, [offset, size]]) =>
    [key, brotliDecompressSync(buffer.subarray(body + offset, body + offset + size))]));
}

const both = async (action) => ({
  candidate: await withServer(candidate, "candidate", action),
  stock: await withServer(stock, "stock", action),
});

const kinds = {
  request: ({ kind, ...options }) => both(async (get) => observe(await get(options))),

  revalidate: ({ path }) => both(async (get) => {
    const first = await get({ path });
    const etag = first.headers.etag;
    const second = await get({ path, headers: etag ? { "if-none-match": etag } : {} });
    return { first: first.status, etag: Boolean(etag), second: second.status, secondBytes: second.body.length };
  }),

  async sweep({ encoding }) {
    const files = archive(stock);
    const headers = { "accept-encoding": encoding };
    const fetchAll = async (get) => {
      const replies = new Map();
      for (const key of files.keys()) replies.set(key, await get({ path: `/${encodeURI(key)}`, headers }));
      return replies;
    };
    const fromStock = await withServer(stock, "stock", fetchAll);
    const fromCandidate = await withServer(candidate, "candidate", fetchAll);
    const same = (replies, key) => {
      const reply = replies.get(key);
      return reply.status === 200 && reply.headers["content-type"] === fromStock.get(key).headers["content-type"] &&
        decoded(reply).equals(files.get(key));
    };
    const different = [...files.keys()].filter((key) => !same(fromCandidate, key));
    return {
      total: files.size,
      stockMatches: [...files.keys()].filter((key) => same(fromStock, key)).length,
      candidateMatches: files.size - different.length,
      compressed: [...fromCandidate.values()].filter((reply) => reply.headers["content-encoding"] === "br").length,
      stockCompressed: [...fromStock.values()].filter((reply) => reply.headers["content-encoding"] === "br").length,
      different: different.slice(0, 10),
      missingRequired: ["index.html", "boot.js", "app.js", "app_bg.wasm"].filter((key) => different.includes(key) || !files.has(key)),
    };
  },

  "self-test"() {
    const { home, env } = isolated("self-test");
    const run = (binary, extra) => spawnSync(binary, ["--version"], { cwd: home, env: { ...env, ...extra }, encoding: "utf8", timeout: 60000 });
    const result = run(candidate, { OPENCODE_READ_BACKEND: "rust", OPENCODE_READ_SELF_TEST: "1" });
    return { exit: result.status, stdout: (result.stdout ?? "").trim(), stockVersion: (run(stock).stdout ?? "").trim() };
  },

  "read-differential"() {
    const release = String(spawnSync(stock, ["--version"], { env: isolated("version").env, encoding: "utf8" }).stdout)
      .match(/\d+\.\d+\.\d+/)?.[0];
    // smoke.mjs sandboxes nothing by itself, so it runs under the same profile as in the installer.
    const result = spawnSync("/usr/bin/sandbox-exec", ["-p", profile, process.execPath, smoke, "--verify", candidate, stock, release],
      { cwd: "/", env: { PATH: "/usr/bin:/bin", TMPDIR: process.env.TMPDIR || "/tmp" }, encoding: "utf8", timeout: 14 * 60 * 1000 });
    // Only the evidence lines: a failure dump carries local paths.
    const lines = (result.stdout ?? "").split("\n").filter((line) => /^(stock|native|rust|typescript|unavailable): /.test(line));
    return { exit: result.status, lines: lines.join("\n") };
  },
};

try {
  const { kind } = request.input;
  if (!Object.hasOwn(kinds, kind)) throw new Error(`unknown input kind: ${kind}`);
  process.stdout.write(JSON.stringify({ output: await kinds[kind](request.input) }));
} finally {
  rmSync(scratch, { recursive: true, force: true });
}
