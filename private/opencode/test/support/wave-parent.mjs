// A stand-in parent for one make-plan wave on a private OpenCode server: one slash command is submitted (to a session created with a model
// and a variant), and the parent model (the stub provider) answers like the skill says it should: the three folder commands, the staged
// files, the checks, `start`, then one `collect` after the last reviewer's notice, `apply --dry-run`, the decision, `apply --decision`,
// the round check, `--finalize` and the final check. Its shell is the server's own, so it reaches the server and the data root through the
// environment the server was started with. The reviewers are the same stub: each holds its report until all have entered the provider.
// No credentials and no cost. Used by runtime.test.mjs (the real host) and by the Phase 2 evidence scripts.
import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { lensesOf } from "../../../../skills/make-plan/scripts/review-wave.mjs";
import { startRuntime } from "./runtime.mjs";

const SKILL = join(import.meta.dirname, "..", "..", "..", "..", "skills", "make-plan", "SKILL.md");
const textOf = (content) => (typeof content === "string" ? content : Array.isArray(content) ? content.map((part) => part?.text ?? JSON.stringify(part)).join("\n") : JSON.stringify(content));

/** The report of one stub reviewer: a verdict for every obligation of its lens, no edits, no question, `chars` long (calculated). */
function reportOf(lens, chars) {
  const head = ["## Review report", ...lens.obligations.map((id) => `- ${id}: holds - plan.md:1`), ""].join("\n");
  const tail = "\n\n## Proposed plan edits\nNone\n\n## Questions for the owner\nNone.\n";
  const notes = `Evidence notes for ${lens.id}. ` + "The step names its test first and the check that proves it, and the file it changes exists at the pinned commit. ".repeat(Math.ceil(chars / 100));
  return `${head}\n${notes.slice(0, Math.max(0, chars - head.length - tail.length))}${tail}`;
}

/**
 * Runs the wave once. `sources`: the staged files by name (`00-request.md` with `{{SESSION}}` where the id of the parent goes). `mode`:
 * `burst` (every reviewer ends at once) or `staggered` (`gapMs` between two ends). Returns what was observed; closes the server.
 */
export async function runWaveParent({ dir, plugin, sources, checkout = join(dir, "ws"), ref = "stub/m#high", mode = "burst", gapMs = 0, reportChars = 2000, slug = "wave-run", timeout = 240000 }) {
  const aux = `${dir}.aux`;
  mkdirSync(join(aux, "src"), { recursive: true });
  const password = `pw${Math.random().toString(16).slice(2)}${Date.now().toString(16)}`;
  const port = 20000 + Math.floor(Math.random() * 20000);
  const db = join(dir, "data", "opencode", "opencode.db");
  const budget = join(aux, "budget.json");
  const route = join(aux, "route.json");
  writeFileSync(budget, JSON.stringify({ version: 1, approvals: [{ model: ref, rounds: 1, maxAttempts: 32, maxCreatePosts: 32, maxPromptPosts: 32 }] }));
  writeFileSync(route, JSON.stringify({ version: 1, server: `http://127.0.0.1:${port}`, db }));
  const lenses = lensesOf(sources["plan.md"], readFileSync(SKILL, "utf8"));
  const planRoot = join(dir, "data", "opencode", "apana", "plans", "make-plan");
  const detect = (text) => lenses.find((lens) => new RegExp(`\\b${lens.obligations[0].replace(/[-:]/g, (c) => `\\${c}`)}(?![\\w-])`).test(text));

  const state = { session: null, entered: new Map(), released: new Map(), turns: [], dryRunOnly: null, final: null, folder: null, skillDir: null };
  let allIn;
  const allEntered = new Promise((resolve) => (allIn = resolve));
  // the reviewers are held until the parent has answered with nothing to do: a real reviewer takes minutes, so the parent goes idle before the first notice
  let parentWaits;
  const parentWaiting = new Promise((resolve) => (parentWaits = resolve));
  const staged = (name) => join(aux, "src", name);
  const step = (command) => ({ tool: { name: "shell", args: { command, description: command.slice(0, 80) } } });
  const asText = (messages, role) => messages.filter((m) => m.role === role).map((m) => textOf(m.content));

  const respond = async ({ body, tools }) => {
    if (!tools.length) return { text: "title" };
    const messages = body?.messages ?? [];
    const whole = JSON.stringify(messages);
    if (/You are a subagent spawned by another session/.test(whole)) {
      const lens = detect(whole);
      if (!lens) return { text: "unknown lens" };
      if (!state.entered.has(lens.id)) {
        state.entered.set(lens.id, Date.now());
        if (state.entered.size === lenses.length) allIn();
      }
      await allEntered;
      await parentWaiting;
      await new Promise((resolve) => setTimeout(resolve, 700));
      if (mode === "staggered") await new Promise((resolve) => setTimeout(resolve, lenses.indexOf(lens) * gapMs));
      state.released.set(lens.id, Date.now());
      return { text: reportOf(lens, reportChars) };
    }
    // the parent
    const results = asText(messages, "tool");
    const users = asText(messages, "user");
    // the text of the skill itself mentions the notice, so only what the first message did not hold counts
    const countOf = (text) => text.match(/<background-result kind=/g)?.length ?? 0;
    const notices = countOf(users.join("\n")) - countOf(users[0] ?? "");
    state.turns.push({ t: Date.now(), results: results.length, notices, chars: whole.length });
    if (!state.skillDir) state.skillDir = /node (\S+)\/scripts\/review-wave\.mjs start/.exec(users.join("\n"))?.[1] ?? null;
    if (!state.skillDir) return { text: "the rendered skill carries no review-wave.mjs path" };
    const k = state.skillDir;
    const n = results.length;
    const F = state.folder;
    const snap = join(aux, "snapshot");
    const wave = (...args) => `node ${k}/scripts/review-wave.mjs ${args.join(" ")}`;
    const check = (...args) => `node ${k}/scripts/check-plan.mjs ${F} ${args.join(" ")}`;
    const lastLine = (i) => results[i]?.trim().split("\n").filter(Boolean).pop() ?? "";
    const before = [
      () => step("date +%Y%m%d-%H%M%S"),
      () => step(`mkdir -p ${planRoot}`),
      () => {
        state.folder = join(planRoot, `${/\d{8}-\d{6}/.exec(lastLine(0))?.[0]}-${slug}`);
        return step(`mkdir ${state.folder}`);
      },
      ...["00-request.md", "01-research.md", "02-approaches.md", "03-comparison.md", "plan.md"].map((name) => () => step(`cp ${staged(name)} ${state.folder}/${name}`)),
      ...["request", "research", "approaches", "comparison"].map((name) => () => step(check(name))),
      () => step(`node ${k}/scripts/files-read.mjs ${F} --project ${checkout}`),
      () => step(check("snapshot", "--out", snap)),
      () => step(wave("start", F, "--round", "1", "--snapshot", snap, "--checkout", checkout, "--rounds", "1", "--model", ref)),
    ];
    // after `start` the parent has nothing to do until the notices arrive; each one wakes it once, and the last one lets it go on
    const after = [
      () => step(wave("collect", F, "--round", "1", "--snapshot", snap)),
      () => step(wave("apply", F, "--round", "1", "--snapshot", snap, "--dry-run")),
      () => {
        const digest = /"digest":"([0-9a-f]{64})"/.exec(results[n - 1] ?? "")?.[1];
        // the folder as it is between the preview and the publication: a checker must refuse it
        cpSync(F, `${F}-dry-run-only`, { recursive: true });
        state.dryRunOnly = `${F}-dry-run-only`;
        return step(`printf '%s' '${JSON.stringify({ preview: digest, skip: [], select: [] })}' > ${join(aux, "decision.json")}`);
      },
      () => step(wave("apply", F, "--round", "1", "--snapshot", snap, "--decision", join(aux, "decision.json"))),
      () => step(check("review", "--round", "1", "--mode", "wave")),
      () => step(`node ${k}/scripts/files-read.mjs ${F} --project ${checkout}`),
      () => step(wave("apply", F, "--round", "1", "--finalize")),
      () => step(check("all", "--rounds", "1", "--verify-reviewed-plan", "--mode", "wave")),
    ];
    if (n < before.length) return before[n]();
    if (n === before.length && notices < lenses.length) {
      parentWaits();
      return { text: `waiting: ${notices} of ${lenses.length} notices` };
    }
    const next = after[n - before.length];
    if (next) return next();
    state.final ??= { text: results[n - 1] ?? "" };
    return { text: `FINAL: ${(results[n - 1] ?? "").slice(0, 400)}` };
  };

  const rt = await startRuntime({ dir, plugin, port, respond, env: { OPENCODE_SERVER_PASSWORD: password, APANA_WAVE_ROUTE_FILE: route, APANA_WAVE_BUDGET_FILE: budget, PATH: process.env.PATH } });
  try {
    await rt.ready();
    const [providerID, rest] = [ref.split("/")[0], ref.slice(ref.indexOf("/") + 1)];
    const [id, variant] = rest.split("#");
    const created = await rt.api("POST", "/api/session", { title: "make-plan benchmark parent", model: { providerID, id, ...(variant ? { variant } : {}) } });
    if (created.status !== 200) throw new Error(`session: ${created.status} ${created.text}`);
    state.session = created.json.data.id;
    for (const [name, text] of Object.entries(sources)) writeFileSync(staged(name), text.replaceAll("{{SESSION}}", state.session));
    const submitted = Date.now();
    const command = await rt.command(state.session, "apana:make-plan", `[make-plan settings] writer=${ref} reviewer=${ref} helpers=${ref} rounds=1\nRun the review of the staged draft.`);
    const end = Date.now() + timeout;
    while (Date.now() < end && !state.final) await new Promise((resolve) => setTimeout(resolve, 400));
    await new Promise((resolve) => setTimeout(resolve, 1500));
    const messages = await rt.messages(state.session);
    const info = (await rt.api("GET", `/api/session/${state.session}`)).json?.data;
    const requests = rt.requests();
    const chat = requests.filter((r) => /chat\/completions/.test(r.url ?? ""));
    const briefs = chat.filter((r) => /You are a subagent spawned by another session/.test(JSON.stringify(r.body?.messages ?? []))).map((r) => asText(r.body.messages, "user").join("\n"));
    const idles = messages.filter((m) => m.type === "idle").map((m) => ({ t: m.time?.created, outcome: m.outcome }));
    const checker = (folder) => spawnSync(process.execPath, [join(state.skillDir ?? "", "scripts", "check-plan.mjs"), folder, "all", "--rounds", "1", "--verify-reviewed-plan", "--mode", "wave"], { encoding: "utf8", env: { ...process.env, APANA_WAVE_ROUTE_FILE: route } });
    const completed = state.final ? checker(state.folder) : null;
    const dryOnly = state.dryRunOnly ? checker(state.dryRunOnly) : null;
    return {
      session: state.session,
      sessionModel: info?.model ?? null,
      commandStatus: command.status,
      submittedAt: submitted,
      lenses: lenses.map((lens) => lens.id),
      folder: state.folder,
      skillDir: state.skillDir,
      final: state.final?.text ?? null,
      finalChecker: completed && { status: completed.status, stdout: completed.stdout.trim().slice(0, 600), stderr: completed.stderr.trim().slice(0, 300) },
      dryRunOnlyChecker: dryOnly && { status: dryOnly.status, stdout: dryOnly.stdout.trim().slice(0, 600) },
      parentTurns: state.turns,
      idles,
      rowTypes: messages.reduce((counts, m) => ({ ...counts, [m.type]: (counts[m.type] ?? 0) + 1 }), {}),
      chatRequests: chat.length,
      childRequests: briefs.length,
      briefs,
      entered: Object.fromEntries(state.entered),
      released: Object.fromEntries(state.released),
      port,
      route,
      db,
    };
  } finally {
    await rt.close();
  }
}
