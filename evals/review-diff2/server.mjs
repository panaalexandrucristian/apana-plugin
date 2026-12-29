// An OpenCode server for one live trial: the plugin under test, its own session database and configuration, and the credential store of the
// user's OpenCode (the layering of skills/make-plan2/scripts/worker.mjs, but with plugins and tools). A plain `opencode serve` on the user's
// data would share the session database, and a second server there may take over sessions that are running. Started by adapter.mjs.
//   node server.mjs <version> <credentials db> <own db> <service.json>      stops when standard input closes
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { open } from "node:fs/promises";
import { writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { pathToFileURL } from "node:url";

const [version, credentials, database, service] = process.argv.slice(2);
const parent = pathToFileURL(process.execPath).href; // npm exec puts its Node beside the OpenCode packages
const load = (name) => import(import.meta.resolve(name, parent));
const [{ Effect, Layer }, { ServerFetch }, { Credential }, { Database }, { sqliteLayer }, { Global }] = await Promise.all(
  ["effect", "@opencode/server/fetch", "@opencode/core/credential", "@opencode/core/database/database", "@opencode/core/database/sqlite.node", "@opencode/util/global"].map(load));

const credentialStore = Credential.node.mapLayer((layer) => layer.pipe(Layer.provide(Database.layer({ path: credentials }).pipe(Layer.provide(Global.layerWith({}))))));
await (await open(database, "wx", 0o600)).close();
const own = Database.configuredClient(sqliteLayer({ filename: database }));
const password = randomBytes(32).toString("hex");
await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
  const handle = yield* ServerFetch.make({
    app: { name: "apana-review-diff2-eval", version, channel: "latest" },
    password,
    config: { directory: process.env.OPENCODE_CONFIG_DIR, project: false, claude: false },
    instructions: { claude: false },
    models: { fetch: true },
    fs: { filewatcher: false, fff: false },
  }, { overrides: [Database.node.replace(own), Credential.node.replace(credentialStore)] });
  const server = createServer(async (req, res) => {
    try {
      const body = req.method === "GET" || req.method === "HEAD" ? undefined : Readable.toWeb(req);
      const response = await handle(new Request(`http://127.0.0.1:${server.address().port}${req.url}`, { method: req.method, headers: req.headers, body, duplex: "half" }));
      res.writeHead(response.status, Object.fromEntries(response.headers));
      if (response.body) await pipeline(Readable.fromWeb(response.body), res);
      else res.end();
    } catch {
      if (!res.headersSent) res.writeHead(500).end();
      else res.destroy();
    }
  });
  server.listen(0, "127.0.0.1");
  yield* Effect.promise(() => once(server, "listening"));
  writeFileSync(service, JSON.stringify({ id: "review-diff2-eval", version, url: `http://127.0.0.1:${server.address().port}`, pid: process.pid, password }), { mode: 0o600 });
  console.log("READY");
  process.stdin.resume();
  yield* Effect.promise(() => once(process.stdin, "end"));
  server.close();
  server.closeAllConnections();
})));
process.exit(0);
