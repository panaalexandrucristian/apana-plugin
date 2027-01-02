// Automatic handoff, server part (OpenCode 2.4.x): hands a marked session off to a new one before its context fills up.
// The TUI part (tui.mjs) marks the sessions of a TUI (unless APANA_OPENCODE_AUTO=0; metadata apana.auto, which carries the settings)
// and follows `apana.next` to the new session; this part never sees the TUI's environment, so the mark is the only thing it goes by.
// What it relies on was measured, not read: see PRIVATE.md, "opencode-auto". In short: there is one instance of this plugin per location and
// every instance receives the events of every location (so an instance acts only on its own location's sessions); metadata is replaced
// as a whole on update; interrupt ends a running tool and the step at once but not the background subagents; the handoff must precede
// OpenCode's own compaction, which starts at the next turn once the context reaches its ceiling. When that compaction comes first anyway, the
// `compaction` hook hands the session off in its place (measured on 2.6.7: the hook also runs for the background summary and for /compact; a throw
// fails that compaction, and the turn too when it is the automatic one). Anything this plugin would not hand off keeps its session and gets the
// handoff note as the hook's `result`, so that OpenCode asks no model for a summary.
import { createHash } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { HANDOFF_TIMEOUT_MS, parseHandoff, parseResumeIndex, runHandoffScript } from "../opencode/handoff.mjs";
import { ceilingOf, windowOf } from "../opencode/window.mjs";
import { cacheSource, registerCacheHooks } from "./cache.mjs";
import { goalHandoff, pausedByInterrupt, sameGoal, samePause } from "./goal-handoff.mjs";

export { parseHandoff, unquote } from "../opencode/handoff.mjs";
export { ceilingOf, windowOf } from "../opencode/window.mjs";

// import.meta.url is the real path of the file, also when the plugin folder is reached through a link (measured).
const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");

const REQUIRED = [
  "event.subscribe", "model.list", "session.get", "session.create", "session.prompt", "session.update", "session.interrupt", "session.remove",
  "tool.hook",
];
export const EVENT_TYPES = Object.freeze([
  "session.created", "session.execution.started", "session.execution.succeeded", "session.execution.failed", "session.execution.interrupted",
  "session.step.started", "session.step.ended",
]);
const ENDED = new Set(["session.execution.succeeded", "session.execution.failed", "session.execution.interrupted"]);

export const DEFAULTS = Object.freeze({ tokens: 200_000, margin: 15_000, deferExtra: 30_000, cooldown: 60, max: 0, skills: "none" });
const RETRY_MS = 60_000;
const LIST_TIMEOUT_MS = 30_000;
const INTERRUPT_WAIT_MS = 10_000;
const TRACKED = 2000;
// A mode that stays on until the user ends it: reloaded after the handoff when the session loaded it (same list as claude-auto).
const KEPT_SKILLS = ["caveman"];

const IN_PLACE =
  " Contextul acestei sesiuni a fost compactat: nota este a ei, iar lucrul continuă aici, nu într-o sesiune nouă. " +
  "Excepție de la regula „răspunde și așteaptă”: după ce ai citit ce îți trebuie, reia imediat lucrul din punctul în care a rămas, fără să repeți acțiuni deja terminate. " +
  "Păstrează cerințele pentru răspunsul final, inclusiv formatul exact.";
const VETO = "Apana auto: this session is handed off to a new one instead of being compacted.";
const REFUSAL = "Apana auto: the context is nearly full, so this session is being handed off to a new one. Stop here and do not retry this call.";
/** The refusal once the new session exists: the old one is still refused, also in a later turn, so its model must not tell the user that nothing happened. */
export const refusalAfter = (next) =>
  `Apana auto: this session was handed off to a new session, ${next}, which continues the work; tool calls in this session are refused. ` +
  `Do not retry this call. Tell the user to continue in ${next}: \`opencode -s ${next}\`.`;

/** The size of the context at the end of a step, the way OpenCode counts it for its compaction; null when the event carries no usage. */
export function contextOf(tokens) {
  if (!tokens || !Number.isFinite(tokens.input) || !Number.isFinite(tokens.output)) return null;
  return tokens.input + (tokens.cache?.read ?? 0) + (tokens.cache?.write ?? 0) + tokens.output + (tokens.reasoning ?? 0);
}

/**
 * Where a handoff starts: `step` at the end of a step, `tool` before a tool call (`margin` earlier, so that a tool result does not land in a
 * context that is almost full). Both stay `margin` below OpenCode's compaction ceiling, so that the handoff comes first.
 */
export function limitsOf(settings, window) {
  const cap = window ? ceilingOf(window) : Infinity;
  return { step: Math.max(1, Math.min(settings.tokens, cap - settings.margin)), tool: Math.max(1, Math.min(settings.tokens, cap) - settings.margin) };
}

const whole = (value, min, max, fallback) => (Number.isSafeInteger(value) && value >= min && value <= max ? value : fallback);

/** The settings in `metadata.apana.auto`, each checked on its own; what is missing or wrong falls back to the default. */
export function settingsOf(raw) {
  const a = raw && typeof raw === "object" ? raw : {};
  const tokens = whole(a.tokens, 1_000, 10_000_000, DEFAULTS.tokens);
  return {
    tokens,
    margin: whole(a.margin, 0, tokens, Math.min(DEFAULTS.margin, tokens)),
    deferExtra: whole(a.deferExtra, 0, 10_000_000, DEFAULTS.deferExtra),
    cooldown: whole(a.cooldown, 0, 86_400, DEFAULTS.cooldown),
    max: whole(a.max, 0, 1_000_000, DEFAULTS.max),
    skills: typeof a.skills === "string" && /^[\w:.,-]{0,200}$/.test(a.skills) ? a.skills.trim() || DEFAULTS.skills : DEFAULTS.skills,
    dir: typeof a.dir === "string" && isAbsolute(a.dir) && !a.dir.includes("\0") ? a.dir : null,
    chain: whole(a.chain, 0, 1_000_000, 0),
  };
}

/** What the new session is told after the note's own prompt: keep working (the note itself says "answer and wait"), and who was still running. */
export function continuation(tokens, running = [], excerpt = false) {
  return (
    ` Sesiunea precedentă a fost oprită automat la ~${Math.round(tokens / 1000)}k tokeni de context, ca lucrul să continue în această sesiune nouă. ` +
    `Excepție de la regula „răspunde și așteaptă”: după ce ai citit ${excerpt ? "extrasul" : "nota"}, reia imediat lucrul din punctul în care a rămas (ultimul lucru din transcript), ` +
    "fără să repeți acțiuni deja terminate. Dacă pasul următor este ireversibil sau cere decizia mea, oprește-te și întreabă." +
    " Mesajele, comenzile și evaluările `/goal` din transcript sunt istoric; numai goal-ul activ al acestei sesiuni este în vigoare." +
    (running.length
      ? ` Subagenții (sesiuni copil) cu id-urile ${running.join(", ")} încă rulau când s-a făcut handoff-ul. Continuă în fundal, dar rezultatul lor ajunge în sesiunea veche, nu în aceasta: ` +
        "verifică ce au făcut și relansează-i numai dacă lucrul lor nu e terminat și nu i-am oprit eu. Nu aștepta o notificare de la ei."
      : "") +
    " Aceasta este continuarea aceleiași sarcini, nu o cerere de rezumat al transferului. Păstrează cerințele utilizatorului pentru răspunsul final, inclusiv formatul exact. " +
    "Dacă utilizatorul a cerut doar un anumit text, răspunsul final conține numai acel text, fără rezumat, explicații sau raport suplimentar despre transfer."
  );
}

const has = (ctx, path) => typeof path.split(".").reduce((value, key) => value?.[key], ctx) === "function";
const describe = (error) => String(error?.message ?? error).replace(/\s+/g, " ").slice(0, 300);
const real = (path) => {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
};

// What stops a second handoff of a session is shared by the instances of one real directory: a directory reached by two paths has two instances.
const shares = (globalThis[Symbol.for("apana-auto.shares")] ??= new Map()); // on globalThis: the loader may give each instance its own copy of this module
const shareOf = (key) => {
  if (key === null) return { claims: new Set(), failedAt: new Map(), handedTo: new Map(), cooldowns: new Map() };
  if (!shares.has(key)) shares.set(key, shareOf(null));
  const share = shares.get(key);
  share.cooldowns ??= new Map();
  return share;
};

/**
 * @param ctx plugin context. @param options paths and clocks, all replaceable by a test: stateDir (auto.log), dataDir (the notes),
 * db, script, run(args, timeoutMs) -> {code, stdout, stderr}, now, log(message), waitMs (how long to wait for execution.interrupted).
 */
export function createAuto(ctx, options = {}) {
  const env = options.env ?? process.env;
  const dataHome = env.XDG_DATA_HOME || join(homedir(), ".local", "share");
  const stateDir = options.stateDir ?? join(env.XDG_STATE_HOME || join(homedir(), ".local", "state"), "opencode", "apana", "auto");
  const dataDir = options.dataDir ?? join(dataHome, "opencode", "apana");
  const db = options.db ?? join(dataHome, "opencode", "opencode.db");
  const script = options.script ?? join(ROOT, "skills", "compact-handoff", "scripts", "make_context.py");
  const now = options.now ?? Date.now;
  const pause = options.pause ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  const waitMs = options.waitMs ?? INTERRUPT_WAIT_MS;
  const processes = new Set();
  const run = options.run ?? ((args, timeoutMs, input) => runHandoffScript(script, args, timeoutMs, { env, children: processes, input }));
  const log =
    options.log ??
    ((message) => {
      try {
        mkdirSync(stateDir, { recursive: true });
        appendFileSync(join(stateDir, "auto.log"), `${new Date(now()).toISOString()} ${message}\n`);
      } catch {
        // The log is a convenience; losing a line must not stop a handoff.
      }
    });
  const here = ctx.location?.directory ? real(ctx.location.directory) : null;

  const last = new Map(); // session -> context at the end of its last step
  const stepModel = new Map(); // session -> model of its last step: a session that runs the default model has no `model` of its own
  const children = new Map(); // subagent session -> { parent, running }
  const share = shareOf(here);
  const { claims, failedAt, handedTo } = share; // sessions whose handoff is running or done in this process (a written `next` covers a restart), the failures, the new sessions
  const goalJobs = (share.goalJobs ??= new Set()); // live transfers and reconciliation, including across reloads
  const pendingGoals = (share.pendingGoals ??= new Set()); // sources whose journal still needs to be resolved
  const compacting = (share.compacting ??= new Set()); // subagents asked to compact and not yet back under their limit
  const goals = goalHandoff(ctx);
  const inFlight = new Set(); // the claims of this instance whose handoff has not ended: given back when the instance is disposed
  let disposed = false;
  const waiters = new Map(); // session -> resolvers waiting for the end of its execution
  const noted = new Set();
  const models = { at: 0, list: [] };

  const isOwn = (directory) => here === null || (typeof directory === "string" && real(directory) === here);
  const cap = (map) => {
    while (map.size > TRACKED) {
      const oldest = [...map.keys()].find((key) => !map.get(key)?.running) ?? map.keys().next().value;
      map.delete(oldest);
    }
  };
  const note = (key, message) => {
    if (noted.has(key)) return;
    noted.add(key);
    if (noted.size > TRACKED) noted.delete(noted.values().next().value);
    log(message);
  };

  const getInfo = async (sessionID) => {
    try {
      return await ctx.session.get({ sessionID });
    } catch {
      return null;
    }
  };
  const rootOf = (id) => {
    let current = id;
    for (let hops = 0; hops < 16 && children.has(current); hops += 1) current = children.get(current).parent;
    return current;
  };
  const runningUnder = (root) => [...children].filter(([id, child]) => child.running && rootOf(id) === root).map(([id]) => id);

  async function windowFor(model) {
    if (!model?.id) return null;
    if (now() - models.at > 60_000) {
      try {
        models.list = (await ctx.model.list())?.data ?? [];
        models.at = now();
      } catch {
        return null;
      }
    }
    return windowOf(models.list.find((m) => m.id === model.id && (m.providerID ?? m.provider) === model.providerID)?.limit);
  }

  /** The settings of a session this plugin may hand off: a root session that is marked and has not been handed off. Else null. */
  function marked(info) {
    if (!info || info.parentID) return null;
    const apana = info.metadata?.apana;
    if (!apana || typeof apana !== "object" || apana.next !== undefined) return null;
    return apana.auto && typeof apana.auto === "object" ? settingsOf(apana.auto) : null;
  }

  /** Why a handoff must not start now (a reason), or the subagents that are running. Nothing here awaits: the claim that follows is atomic with it. */
  function admit(sessionID, total, settings, limits) {
    if (claims.has(sessionID) || goalJobs.has(sessionID) || pendingGoals.has(sessionID)) return { why: "claimed" };
    const cooldown = share.cooldowns.get(sessionID);
    if (cooldown && now() < cooldown.until) return {
      why: "cooldown",
      text: cooldown.until === Infinity
        ? `${total} tokens but the preceding handoff is still submitting the prompt; skipped`
        : `${total} tokens but the last handoff is younger than ${cooldown.seconds}s; skipped`,
    };
    const failed = failedAt.get(sessionID);
    if (failed !== undefined && now() - failed < RETRY_MS) return { why: "failed" };
    if (settings.max > 0 && settings.chain >= settings.max) return { why: "max", text: `${total} tokens but the limit of ${settings.max} handoffs is reached; skipped` };
    const busy = runningUnder(sessionID);
    if (busy.length && total < limits.step + settings.deferExtra) return { why: "deferred", text: `${total} tokens >= ${limits.step} but ${busy.length} subagent(s) still running (${busy.join(", ")}); handoff deferred` };
    return { busy };
  }

  /** Starts a handoff when one is due and allowed -> its promise, or false. The claim is taken before anything is awaited. */
  function trigger(sessionID, info, settings, total, limits, via) {
    if (disposed) return false;
    const verdict = admit(sessionID, total, settings, limits);
    if (verdict.why) {
      if (verdict.text) note(`${sessionID}:${verdict.why}`, `${sessionID} ${verdict.text}`);
      return false;
    }
    claims.add(sessionID);
    inFlight.add(sessionID);
    return handoff(sessionID, info, settings, total, verdict.busy, via);
  }

  function waitForEnd(sessionID) {
    let resolve;
    const promise = new Promise((r) => (resolve = r));
    if (!waiters.has(sessionID)) waiters.set(sessionID, new Set());
    waiters.get(sessionID).add(resolve);
    const timer = setTimeout(resolve, waitMs);
    const cancel = () => {
      clearTimeout(timer);
      waiters.get(sessionID)?.delete(resolve);
    };
    return { promise: promise.then(cancel), cancel };
  }

  async function interrupt(sessionID) {
    const waiting = waitForEnd(sessionID);
    let result;
    try {
      result = await ctx.session.interrupt({ sessionID, resume: false });
    } catch (error) {
      waiting.cancel();
      throw error;
    }
    if (!result?.interrupted) {
      waiting.cancel();
      return false;
    }
    await waiting.promise;
    return true;
  }

  async function goalAfterInterrupt(sessionID, before) {
    // The native goal plugin handles the execution event separately from this plugin's waiter.
    for (let remaining = waitMs; ; remaining -= 100) {
      const current = await goals.read(sessionID);
      if (current && !sameGoal(before, current)) throw new Error("the goal changed after interruption");
      if (current?.status !== "active") return current;
      if (remaining <= 0 || disposed) throw new Error("the goal stayed active after interruption");
      await pause(Math.min(100, remaining));
    }
  }

  async function link(sessionID, destinationID, confirm = false) {
    for (let attempt = 0; ; attempt++) {
      try {
        const latest = await ctx.session.get({ sessionID });
        if (!latest) throw new Error("no source session");
        const previous = latest.metadata?.apana?.next;
        if (previous !== undefined && previous !== destinationID) {
          log(`${sessionID}: the new session ${destinationID} is running but \`next\` was not written (conflicting destination)`);
          return false;
        }
        if (previous === undefined) {
          await ctx.session.update({ sessionID, metadata: { ...latest.metadata, apana: { ...(latest.metadata?.apana ?? {}), next: destinationID } } });
          if (confirm && (await ctx.session.get({ sessionID })).metadata?.apana?.next !== destinationID) throw new Error("the link could not be confirmed");
        }
        if (!latest.time?.archived) await archiveSource(sessionID);
        return true;
      } catch (error) {
        if (attempt === 2) {
          log(`${sessionID}: the new session ${destinationID} is running but \`next\` was not written (${describe(error)})`);
          return false;
        }
        await pause(100 * (attempt + 1));
      }
    }
  }

  async function archiveSource(sessionID) {
    for (let attempt = 0; ; attempt++) {
      try {
        if (attempt > 0 && (await ctx.session.get({ sessionID })).time?.archived) return;
        await ctx.session.update({ sessionID, archived: true });
        if (!(await ctx.session.get({ sessionID })).time?.archived) {
          log(`${sessionID}: server did not archive the source; the TUI can archive it after following the handoff`);
        }
        return;
      } catch (error) {
        if (attempt === 2) {
          log(`${sessionID}: could not archive the handoff source (${describe(error)})`);
          return;
        }
      }
      await pause(100 * (attempt + 1));
    }
  }

  async function clearJournal(entry) {
    await goals.remove(entry);
    pendingGoals.delete(entry.sourceID);
  }

  async function finishGoal(entry, onAdmission = () => {}) {
    const { sourceID, destinationID } = entry;
    const journal = await goals.get(sourceID);
    if (journal?.id !== entry.id || !await goals.admitted(journal)) {
      log(`${sourceID}: goal handoff to ${destinationID} has no durable admission proof; kept for recovery`);
      return false;
    }
    claims.add(sourceID);
    handedTo.set(sourceID, destinationID);
    onAdmission();
    if (await link(sourceID, destinationID, true)) await clearJournal(entry);
    return true;
  }

  async function recoverGoals() {
    for await (const entry of goals.pending()) {
      const { sourceID, destinationID, directory, phase } = entry;
      if (disposed || !isOwn(directory) || goalJobs.has(sourceID)) continue;
      goalJobs.add(sourceID);
      pendingGoals.add(sourceID);
      try {
        if (phase === "prepared") {
          const source = await ctx.session.get({ sessionID: sourceID });
          if (source.metadata?.apana?.next !== undefined) throw new Error("the source already has a handoff destination");
          await goals.discard(entry);
          await clearJournal(entry);
        } else {
          await finishGoal(entry);
        }
      } catch (error) {
        log(`${sourceID}: could not recover goal handoff to ${destinationID} (${describe(error)})`);
      } finally {
        goalJobs.delete(sourceID);
      }
    }
  }
  let recovery;
  const recover = () => (recovery ??= recoverGoals().catch((error) => log(`could not scan goal handoffs (${describe(error)})`)));

  /** The make_context.py options for the skills: none (also unset), all, or names. A kept skill that the session loaded is always added. */
  async function skillsArgs(want, sessionID) {
    if (want === "all") return [];
    const names = want === "none" ? [] : [...new Set(want.split(",").map((n) => n.trim()).filter(Boolean))];
    const listed = await run(["--opencode", db, "--session", sessionID, "--list-skills"], LIST_TIMEOUT_MS);
    if (listed.code !== 0) {
      log(`${sessionID}: --list-skills exit ${listed.code}; no skills reloaded`);
      return ["--no-skills"];
    }
    const loaded = listed.stdout.split("\n").filter((l) => l.startsWith("skill: ") && l.endsWith(" characters") && l.includes(" | ")).map((l) => l.slice(7, l.lastIndexOf(" | ")));
    const chosen = names.filter((n) => loaded.includes(n));
    for (const name of loaded) if (KEPT_SKILLS.includes(name.split(":").pop()) && !chosen.includes(name)) chosen.push(name);
    return chosen.length ? ["--skills", chosen.join(",")] : ["--no-skills"];
  }

  /** What a session is told to read of a fresh note, from the output of make_context.py. */
  function resumeOf(note, stdout) {
    const status = /^auto status: (.+)$/m.exec(stdout)?.[1];
    let inline = "";
    try {
      const parsed = status === undefined ? null : JSON.parse(status);
      if (typeof parsed === "string" && parsed) inline = "\n\n" + parsed;
    } catch {
      // A missing or unreadable status does not prevent the handoff.
    }
    const index = parseResumeIndex(stdout);
    const excerpt = index?.excerpt;
    const useExcerpt = typeof excerpt === "string" && excerpt.length > 0 && Buffer.byteLength(excerpt) <= 12_000;
    let resume = note.prompt;
    if (useExcerpt) {
      resume = `Reia ultima sarcină din extrasul istoric. Între mesaje pot lipsi pași și rezultate. Verifică starea înainte de a retrimite comenzi istorice.
Arhiva este ${note.ready}. Dacă lipsește o cerință, decizie sau dovadă, caută în notă, apoi citește cu offset și limit doar pasajele relevante. Pentru un marcaj, citește fișierul cu acel ID din blobs/, lângă notă. Citește antetul notei dacă ai nevoie de instrucțiunile de reluare sau de notele părinte.
Extras istoric (JSON): ${JSON.stringify(excerpt)}\n`;
    } else if (index?.required.length) {
      const range = ([file, start, end]) =>
        `- ${JSON.stringify(join(dirname(note.ready), file))}: offset=${start}, limit=${end - start + 1}`;
      resume = `Citește ${note.ready} mai întâi cu read/Read, offset=1, limit=${index.header} (instrucțiunile de reluare).
În loc să urmezi imediat planul de citire integrală, citește mai întâi aceste pasaje pentru cererea și starea de la rotație:
${index.required.map(range).join("\n")}
Pasaje suplimentare, inclusiv din notele părinte, dacă sunt relevante:
${index.matches.map(range).join("\n") || "- Niciun pasaj suplimentar găsit."}
Indexul este orientativ. Verifică în textul original cerințele, deciziile și starea de care depinde următoarea acțiune. Dacă pasajele sunt incomplete, neclare sau se contrazic, extinde citirea până la planul integral și notele părinte. Recuperează liniile trunchiate și blob-urile conform instrucțiunilor din notă. Reîncarcă skill-urile cerute după citirea necesară, înainte de lucru.`;
    }
    return { resume, inline, index, useExcerpt };
  }

  /** A new folder for the note of a session, and the --auto-parent options when the session came from a handoff in the same root. */
  function noteFolder(sessionID, info, settings) {
    const digest = createHash("sha256").update(sessionID).digest("hex");
    const root = settings.dir ?? join(dataDir, "handoffs", "auto");
    mkdirSync(root, { recursive: true });
    const folder = mkdtempSync(join(root, `${digest}-`));
    const previousNote = info.metadata?.apana?.handoffNote;
    const parent = typeof previousNote === "string" && isAbsolute(previousNote) && !previousNote.includes("\0") ? resolve(previousNote) : null;
    const parentOptions = parent && basename(parent) === "HANDOFF.md" && dirname(dirname(parent)) === resolve(root)
      ? ["--auto-parent", parent] : [];
    return { folder, parentOptions };
  }

  /**
   * The handoff without a new session: its note, written for this session, takes the place of the model's summary. For what cannot move to a
   * new session: a subagent (its parent waits for its answer here), /compact, an unmarked session, a handoff that is not allowed or has failed.
   */
  async function compactInPlace(event, info) {
    const { sessionID } = event;
    try {
      const settings = settingsOf(info.metadata?.apana?.auto);
      const { folder, parentOptions } = noteFolder(sessionID, info, settings);
      const skillOptions = await skillsArgs(settings.skills, sessionID);
      const result = await run(["--opencode", db, folder, "--session", sessionID, "--auto-status", ...parentOptions, ...skillOptions], HANDOFF_TIMEOUT_MS);
      const note = result.code === 0 ? parseHandoff(result.stdout) : null;
      if (!note) throw new Error(`make_context.py exit ${result.code}: ${(result.stderr || result.stdout).slice(-300).trim()}`);
      const { resume, inline } = resumeOf(note, result.stdout);
      event.result = { summary: resume + IN_PLACE + inline };
      log(`${sessionID}: compacted in the same session, note ${note.ready}`);
    } catch (error) {
      log(`${sessionID}: compaction in the same session failed (${describe(error)})`);
      // A review-diff reviewer has its own replacement (compaction.mjs), which is asked after this one.
      if (info.metadata?.apana?.review === "diff") return;
      const failure = new Error("Apana: the handoff note could not be written; the context is unchanged and no summary was requested.");
      failure.stack = failure.message;
      throw failure;
    }
  }

  /** The handoff itself. An uncertain goal submission keeps its journal instead of starting a second destination. */
  async function handoff(sessionID, info, settings, total, busy, via) {
    let made = null;
    let ownsGoalJob = false;
    let pausedGoal;
    let entry;
    let submitted = false;
    let accepted = false;
    const stoppedWork = () => {
      if (disposed && pausedGoal) throw new Error("the plugin unloaded before goal submission");
      return disposed;
    };
    try {
      const journal = await goals.get(sessionID);
      if (disposed || handedTo.has(sessionID)) return;
      if (journal) {
        pendingGoals.add(sessionID);
        throw new Error("a goal handoff is already journaled");
      }
      const before = await goals.read(sessionID, true);
      if (disposed) return;
      if (before?.status === "active") {
        if (!goals.supported) throw new Error("OpenCode does not offer goal handoff admission and recovery");
        goalJobs.add(sessionID);
        ownsGoalJob = true;
      }
      const stopped = await interrupt(sessionID);
      if (ownsGoalJob) {
        if (!stopped) throw new Error("the handoff did not interrupt the active goal's execution");
        const after = await goalAfterInterrupt(sessionID, before);
        if (pausedByInterrupt(before, after)) pausedGoal = after;
      }
      if (stoppedWork()) return;
      const { folder, parentOptions } = noteFolder(sessionID, info, settings);
      const skillOptions = await skillsArgs(settings.skills, sessionID);
      if (stoppedWork()) return;
      const objective = typeof pausedGoal?.objective === "string" ? pausedGoal.objective : undefined;
      const queryOptions = objective ? ["--index-query-stdin"] : [];
      const reuseCache = options.cacheHooks && info.model?.providerID === "openai";
      const inlineResume = env.APANA_AUTO_INLINE_RESUME === "1" || reuseCache;
      const resumeOptions = inlineResume ? ["--inline-resume"] : [];
      const result = await run(["--opencode", db, folder, "--session", sessionID, "--auto-status",
        ...parentOptions, ...skillOptions, ...queryOptions, ...resumeOptions], HANDOFF_TIMEOUT_MS, objective);
      if (stoppedWork()) return;
      const note = result.code === 0 ? parseHandoff(result.stdout) : null;
      if (!note) throw new Error(`make_context.py exit ${result.code}: ${(result.stderr || result.stdout).slice(-300).trim()}`);
      // The title or metadata may have changed while the note was written.
      const fresh = (await getInfo(sessionID)) ?? info;
      if (stoppedWork()) return;
      const apana = { ...(fresh.metadata?.apana ?? {}) };
      delete apana.next;
      delete apana.goalHandoff;
      apana.handoffNote = note.ready;
      const auto = { ...(apana.auto && typeof apana.auto === "object" ? apana.auto : {}), chain: settings.chain + 1 };
      if (reuseCache) auto.cacheSourceID = cacheSource(fresh);
      const title = fresh.title ? `${fresh.title.replace(/ \([0-9]+\)$/, "")} (${auto.chain + 1})` : undefined;
      if (pausedGoal) {
        if (fresh.metadata?.apana?.next !== undefined) {
          pausedGoal = undefined;
          throw new Error("the source already has a handoff destination");
        }
        entry = goals.reserve(sessionID, fresh.location?.directory ?? here);
        await goals.save(entry, "prepared");
        pendingGoals.add(sessionID);
        apana.goalHandoff = { id: entry.id, sourceID: sessionID };
      }
      made = await ctx.session.create({
        ...(entry ? { id: entry.destinationID } : {}),
        ...(title ? { title } : {}),
        ...(fresh.agent ? { agent: fresh.agent } : {}),
        ...(fresh.model ? { model: fresh.model } : {}),
        ...(fresh.location ? { location: fresh.location } : {}),
        metadata: { ...fresh.metadata, apana: { ...apana, auto } },
      });
      if (disposed) {
        if (entry) throw new Error("the plugin unloaded before goal submission");
        await ctx.session.remove({ sessionID: made.id }).catch(() => {});
        return;
      }
      for (const [id, { until }] of share.cooldowns) if (until <= now()) share.cooldowns.delete(id);
      if (settings.cooldown > 0) share.cooldowns.set(made.id, { until: Infinity, seconds: settings.cooldown });
      const startCooldown = () => {
        if (settings.cooldown > 0) share.cooldowns.set(made.id, { until: now() + settings.cooldown * 1000, seconds: settings.cooldown });
      };
      const titleLine = title ? `\n\nTitlul sesiunii noi: ${JSON.stringify(title)}` : "";
      const { resume, inline, index, useExcerpt } = resumeOf(note, result.stdout);
      const text = resume + continuation(total, busy, useExcerpt) + inline + titleLine;
      if (entry) {
        if (made.id !== entry.destinationID) throw new Error("OpenCode returned a different goal destination");
        await ctx.session.instructions.entry.put({
          sessionID: made.id, key: "apana-handoff",
          value: text + (index?.required.length
            ? " La reluarea goal-ului, verifică pasajele necesare dacă nu le-ai citit deja în această sesiune."
            : " Citește nota înainte de lucru dacă nu ai parcurs-o deja integral în sesiunea aceasta."),
        });
        await goals.save(entry, "submitting");
        const current = await goals.read(sessionID);
        stoppedWork();
        if (!samePause(pausedGoal, current)) {
          pausedGoal = undefined;
          throw new Error("the source goal changed before submission");
        }
        // This read authorizes the transfer. OpenCode has no atomic compare-and-submit across sessions.
        submitted = true;
        inFlight.delete(sessionID);
        try {
          await goals.submit(entry, current.objective);
        } catch (error) {
          log(`${sessionID}: goal handoff to ${entry.destinationID} (${describe(error)})`);
        }
        if (!await finishGoal(entry, startCooldown)) {
          claims.delete(sessionID);
          return;
        }
        accepted = true;
      } else {
        submitted = true;
        inFlight.delete(sessionID); // dispose must not release a claim once submission starts
        await ctx.session.prompt({ sessionID: made.id, text });
        accepted = true;
        startCooldown();
        handedTo.set(sessionID, made.id);
        await link(sessionID, made.id);
      }
      log(`${sessionID}: ${total} tokens; handoff (${via}) to ${made.id}, note ${note.ready}${busy.length ? `, subagents left running: ${busy.join(", ")}` : ""}`);
    } catch (error) {
      if (accepted || (disposed && !submitted && !ownsGoalJob)) return;
      if (entry && submitted) {
        if (!handedTo.has(sessionID)) claims.delete(sessionID);
        log(`${sessionID}: could not finish goal handoff to ${entry.destinationID} (${describe(error)}); kept for recovery`);
        return;
      }
      if (made) share.cooldowns.delete(made.id);
      if (entry) {
        try {
          await goals.discard(entry);
          await clearJournal(entry);
        } catch (cleanupError) {
          pendingGoals.add(sessionID);
          claims.delete(sessionID);
          log(`${sessionID}: could not discard goal handoff to ${entry.destinationID} (${describe(cleanupError)}); kept for recovery`);
          return;
        }
      } else if (made) {
        await ctx.session.remove({ sessionID: made.id }).catch(() => {});
      }
      failedAt.set(sessionID, now());
      claims.delete(sessionID);
      if (pausedGoal) {
        try {
          if (samePause(pausedGoal, await goals.read(sessionID))) await ctx.session.command({ sessionID, name: "goal", text: "resume" });
        } catch {
          log(`${sessionID}: could not resume the source goal after a failed handoff`);
        }
      }
      log(`${sessionID}: handoff failed (${describe(error)}); a retry waits ${RETRY_MS / 1000}s`);
    } finally {
      inFlight.delete(sessionID);
      if (ownsGoalJob) goalJobs.delete(sessionID);
    }
  }

  /**
   * A subagent cannot move to a new session: at the same limit as the session it works for, it is asked to compact in place (the `compaction`
   * hook then gives it the handoff note). Its own limits come from its model's window; the settings from the marked session above it.
   */
  async function compactSubagent(sessionID, info, total) {
    if (env.APANA_OPENCODE_AUTO === "0" || !has(ctx, "session.compact") || info.metadata?.apana?.makePlan2 === true) return;
    let root = info;
    for (let hops = 0; hops < 16 && root?.parentID; hops += 1) root = await getInfo(root.parentID);
    const raw = root?.metadata?.apana?.auto;
    if (!raw || typeof raw !== "object") return;
    const limits = limitsOf(settingsOf(raw), await windowFor(info.model ?? stepModel.get(sessionID)));
    if (total < limits.step) return void compacting.delete(sessionID);
    // Once per crossing: a context that stays over the limit after its compaction is left to OpenCode's ceiling.
    if (disposed || compacting.has(sessionID)) return;
    compacting.add(sessionID);
    if (compacting.size > TRACKED) compacting.delete(compacting.values().next().value);
    try {
      await ctx.session.compact({ sessionID, delivery: "steer" });
      log(`${sessionID}: subagent at ${total} tokens >= ${limits.step}; asked for a compaction`);
    } catch (error) {
      compacting.delete(sessionID);
      log(`${sessionID}: could not ask for the compaction of a subagent (${describe(error)})`);
    }
  }

  async function onStepEnded(event) {
    const data = event.data ?? {};
    const total = contextOf(data.tokens);
    if (typeof data.sessionID !== "string" || total === null) return; // a step without usage says nothing about the context
    if (event.location?.directory !== undefined && !isOwn(event.location.directory)) return; // another location's instance handles it
    last.set(data.sessionID, total);
    cap(last);
    // Recovery can write `next`, so read the session for admission only after it finishes.
    await recover();
    const info = await getInfo(data.sessionID);
    if (!info || !isOwn(info.location?.directory)) return;
    // A step that ends the turn carries the answer the parent waits for: nothing is left to compact for.
    if (info.parentID) return data.finish === "stop" ? undefined : compactSubagent(data.sessionID, info, total);
    const settings = marked(info);
    if (!settings) return;
    const limits = limitsOf(settings, await windowFor(info.model ?? stepModel.get(data.sessionID)));
    if (total >= limits.step) trigger(data.sessionID, info, settings, total, limits, "step");
  }

  async function onEvent(event) {
    const data = event?.data ?? {};
    switch (event?.type) {
      case "session.created":
        if (typeof data.parentID === "string" && typeof data.sessionID === "string") {
          children.set(data.sessionID, { parent: data.parentID, running: false });
          cap(children);
        }
        break;
      case "session.execution.started":
        if (children.has(data.sessionID)) children.get(data.sessionID).running = true;
        break;
      case "session.step.started":
        if (typeof data.sessionID === "string" && data.model?.id) {
          stepModel.set(data.sessionID, data.model);
          cap(stepModel);
        }
        break;
      case "session.step.ended":
        await onStepEnded(event);
        break;
      default:
        if (ENDED.has(event?.type)) {
          if (children.has(data.sessionID)) children.get(data.sessionID).running = false;
          for (const resolve of waiters.get(data.sessionID) ?? []) resolve();
        }
    }
  }

  const refusal = (sessionID) => (handedTo.has(sessionID) ? refusalAfter(handedTo.get(sessionID)) : REFUSAL);

  /**
   * Before a tool call: refuses it (by throwing) once the handoff is due or under way. Measured on 2.3.2: the refused call does not run, but the handoff
   * interrupts the session at once, so its model gets no further request and never reads this text; a call the interrupt reaches first does not
   * run either, which is why only the unit tests (not the runtime test) show the throw itself matters. A parallel call of the same step is refused too.
   * A user who goes on typing in the old session gets every later call refused, and its model reads that text (2026-11-21, n=2 sessions): after
   * the handoff it names the new session, so that the model does not tell the user the handoff never happened.
   */
  async function beforeTool(event) {
    const sessionID = event?.sessionID;
    if (typeof sessionID !== "string") return;
    if (claims.has(sessionID)) throw new Error(refusal(sessionID)); // a parallel call of the step that started the handoff, or one that came after it
    const total = last.get(sessionID);
    if (total === undefined) return;
    await recover();
    if (claims.has(sessionID)) throw new Error(refusal(sessionID));
    const info = await getInfo(sessionID);
    if (!info || !isOwn(info.location?.directory)) return;
    const settings = marked(info);
    if (!settings) return;
    const limits = limitsOf(settings, await windowFor(info.model ?? stepModel.get(sessionID)));
    if (total < limits.tool) return;
    if (claims.has(sessionID) || trigger(sessionID, info, settings, total, limits, "tool")) throw new Error(refusal(sessionID));
  }

  /**
   * Before OpenCode summarises a session (the `compaction` hook): no summary is asked of a model. A session this plugin hands off gets the handoff
   * instead of the automatic summary; every other compaction keeps the session and takes the handoff note as its summary.
   * APANA_OPENCODE_AUTO=0 in the server's environment leaves everything to OpenCode.
   */
  async function beforeCompaction(event) {
    const sessionID = event?.sessionID;
    if (typeof sessionID !== "string" || env.APANA_OPENCODE_AUTO === "0") return;
    let latest;
    let unread = false;
    try {
      latest = (await ctx.session.context({ sessionID })).at(-1);
    } catch {
      unread = true; // which compaction this is is unknown: keep the session and give it the note, never a model's summary
    }
    // OpenCode records a compaction as running before it asks for the summary; the background summary has no such record.
    const running = latest?.type === "compaction" && latest.status === "running";
    // The user's compact-session asks for its own replacement (compaction.mjs).
    if ((await ctx.storage?.get?.(`compact/${sessionID}`))?.state === "requested") return;
    await recover();
    const info = await getInfo(sessionID);
    // make-plan2 hands its workers off itself.
    if (info && (!isOwn(info.location?.directory) || info.metadata?.apana?.makePlan2 === true)) return;
    if (info && !unread && (!running || latest.reason === "auto")) {
      if (claims.has(sessionID) && !handedTo.has(sessionID)) throw new Error(VETO);
      const settings = marked(info);
      const failed = failedAt.get(sessionID);
      if (settings && !handedTo.has(sessionID) && (failed === undefined || now() - failed >= RETRY_MS) && !(settings.max > 0 && settings.chain >= settings.max)) {
        if (!running) throw new Error(VETO); // a summary made ahead of time would be thrown away with the session
        const limits = limitsOf(settings, await windowFor(info.model ?? stepModel.get(sessionID)));
        const ended = waitForEnd(sessionID);
        const job = trigger(sessionID, info, settings, Math.max(last.get(sessionID) ?? 0, limits.step), limits, "compaction");
        if (job) await Promise.race([ended.promise, job]);
        ended.cancel();
        if (claims.has(sessionID)) throw new Error(VETO); // a failed handoff has given the claim back
      }
    }
    await compactInPlace(event, info ?? {});
  }

  async function consume(events) {
    for await (const event of events) {
      try {
        await onEvent(event);
      } catch (error) {
        log(`event ${event?.type}: ${describe(error)}`);
      }
    }
  }

  return {
    beforeTool,
    beforeCompaction,
    consume,
    markGoalPrompt: goals.supported ? goals.markPrompt : undefined,
    start(signal) {
      const events = ctx.event.subscribe({ types: [...EVENT_TYPES], signal });
      void recover();
      return consume(events);
    },
    dispose: () => {
      if (disposed) return;
      disposed = true;
      for (const id of inFlight) claims.delete(id); // another instance of the directory may take these over
      inFlight.clear();
      for (const child of processes) child.kill("SIGKILL");
      for (const set of waiters.values()) for (const resolve of set) resolve();
    },
  };
}

/** Registers the tool hook and the event subscription. Throws, with nothing left registered, when OpenCode lacks a capability. */
export async function setupAuto(ctx, env = process.env, options = {}) {
  for (const path of REQUIRED) if (!has(ctx, path)) throw new Error(`OpenCode does not offer ${path}`);
  const cacheHooks = env.APANA_AUTO_INLINE_RESUME === "0" ? [] : await registerCacheHooks(ctx);
  const auto = createAuto(ctx, { env, ...options, cacheHooks: cacheHooks.length > 0 });
  const controller = new AbortController();
  let hook;
  let goalHook;
  let compactionHook;
  let running;
  try {
    hook = await ctx.tool.hook("execute.before", auto.beforeTool);
    if (auto.markGoalPrompt) goalHook = await ctx.session.hook("prompt", auto.markGoalPrompt);
    if (has(ctx, "session.hook") && has(ctx, "session.context")) compactionHook = await ctx.session.hook("compaction", auto.beforeCompaction);
    running = auto.start(controller.signal).catch(() => {});
  } catch (error) {
    // A failed registration or subscription is rolled back before the entry reports the plugin unavailable.
    controller.abort();
    await Promise.allSettled([hook?.dispose(), goalHook?.dispose(), compactionHook?.dispose(), ...cacheHooks.map((hook) => hook.dispose())]);
    throw error;
  }
  return {
    dispose: async () => {
      controller.abort();
      auto.dispose();
      await Promise.allSettled([hook.dispose(), goalHook?.dispose(), compactionHook?.dispose(), running, ...cacheHooks.map((hook) => hook.dispose())]);
    },
  };
}
