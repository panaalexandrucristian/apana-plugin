import { once } from "node:events";
import { open } from "node:fs/promises";
import { createServer } from "node:http";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { pathToFileURL } from "node:url";

const [version, credentials, database] = process.argv.slice(2);
const password = process.env.APANA_WORKER_PASSWORD;
delete process.env.APANA_WORKER_PASSWORD;
if (!password) throw new Error("The isolated worker requires a private password");

// npm exec installs the pinned Node binary beside the OpenCode packages.
const parent = pathToFileURL(process.execPath).href;
const load = (name) => import(import.meta.resolve(name, parent));
const [
  { Context, Effect, Layer },
  { ServerFetch },
  { ConfigPluginSource },
  { Credential },
  { Database },
  { sqliteLayer },
  { Global },
  { PluginHooks },
] = await Promise.all([
  load("effect"),
  load("@opencode/server/fetch"),
  load("@opencode/core/config/plugin/source"),
  load("@opencode/core/credential"),
  load("@opencode/core/database/database"),
  load("@opencode/core/database/sqlite.node"),
  load("@opencode/util/global"),
  load("@opencode/core/plugin/hooks"),
]);

const env = process.env;
const disabled = (value) => value === "1" || value === "true";

const credentialStore = Credential.node.mapLayer((layer) => layer.pipe(
  Layer.provide(Database.layer({ path: credentials }).pipe(
    Layer.provide(Global.layerWith(env.OPENCODE_CONFIG_DIR ? { config: env.OPENCODE_CONFIG_DIR } : {})),
  )),
));
const pinnedHooks = PluginHooks.node.mapLayer((layer) => layer.pipe(
  Layer.flatMap((services) => {
    const hooks = Context.get(services, PluginHooks.Service);
    return Layer.succeed(PluginHooks.Service, {
      ...hooks,
      trigger(domain, name, event) {
        if (domain === "session" && name === "compaction") {
          return Effect.die(new Error("Apana make-plan2: this worker needs a verified handoff."));
        }
        if (domain !== "session" || name !== "experimental.model.resolve") return hooks.trigger(domain, name, event);
        const { providerID, id, variant } = event.model;
        return hooks.trigger(domain, name, event).pipe(Effect.map((result) => {
          if (result.model.providerID !== providerID || result.model.id !== id || result.model.variant !== variant) {
            throw new Error("The selected planner model or effort requires runtime routing");
          }
          return result;
        }));
      },
    });
  }),
));

try {
  // OpenCode's injected client runs the schema migrations without importing legacy credentials.
  await (await open(database, "wx", 0o600)).close();
  const archive = Database.configuredClient(sqliteLayer({ filename: database }));
  await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const handle = yield* ServerFetch.make({
      app: { name: "apana-make-plan2", version, channel: "latest" },
      password,
      config: {
        directory: env.OPENCODE_CONFIG_DIR,
        project: !disabled(env.OPENCODE_CONFIG_PROJECT_DISABLE ?? env.OPENCODE_DISABLE_PROJECT_CONFIG),
        claude: false,
        file: env.OPENCODE_CONFIG,
        content: env.OPENCODE_CONFIG_CONTENT,
      },
      instructions: { claude: false },
      models: {
        url: env.OPENCODE_MODELS_URL,
        file: env.OPENCODE_MODELS_PATH,
        fetch: !disabled(env.OPENCODE_DISABLE_MODELS_FETCH),
      },
      fs: { filewatcher: false, fff: false },
    }, { overrides: [
      ConfigPluginSource.node.replace(ConfigPluginSource.empty),
      Database.node.replace(archive),
      Credential.node.replace(credentialStore),
      PluginHooks.node.replace(pinnedHooks),
    ] });

    const server = createServer(async (req, res) => {
      try {
        const body = req.method === "GET" || req.method === "HEAD" ? undefined : Readable.toWeb(req);
        const response = await handle(new Request(`http://127.0.0.1:${server.address().port}${req.url}`, {
          method: req.method, headers: req.headers, body, duplex: "half",
        }));
        res.writeHead(response.status, Object.fromEntries(response.headers));
        if (response.body) await pipeline(Readable.fromWeb(response.body), res);
        else res.end();
      } catch {
        if (!res.headersSent) res.writeHead(500).end();
        else res.destroy();
      }
    });
    yield* Effect.addFinalizer(() => Effect.sync(() => {
      server.close();
      server.closeAllConnections();
    }));
    server.listen(0, "127.0.0.1");
    yield* Effect.promise(() => once(server, "listening"));
    console.log(`APANA_WORKER http://127.0.0.1:${server.address().port}`);
    const stopped = once(process.stdin, "end");
    process.stdin.resume();
    yield* Effect.promise(() => stopped);
  })));
} catch {
  console.error("Could not run the isolated make-plan2 OpenCode worker");
  process.exitCode = 1;
}
