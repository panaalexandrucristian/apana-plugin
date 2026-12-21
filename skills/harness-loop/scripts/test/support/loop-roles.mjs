// What the fake server's models do in the tests of loop.mjs (fake-opencode.mjs calls `actOn` when control.roles is set): a proposer or a composer writes context/harness/AGENTS.md in its folder, a
// rollout writes answer.txt, the selector answers with a choice block and the reflector with an edits block and an experience block. Every prompt is also recorded in $FAKE_DIR/seen.jsonl with the
// files that its folder held at that moment (the folder of a selector is removed afterwards), so that a test can say what a stage was given.
// control: noEdit [titles]  those proposers write nothing (KEEP_BASE); badEdit [titles]  those also write a file outside the surface; harnessLine  the line they write instead of one that names the stage;
//          leak true  a rollout repeats the text of its AGENTS.md in its answer;
//          choice (default "B"), why  the selector's choice and reason; selectorReply  the selector's whole reply; reflectorReply  the reflector's whole reply;
//          reflection  "missing" | "duplicate" | "word" | "stranger" (a wrong set of edit rows) | "none" (no experience block) | "nolesson" (NO_ENTRY).
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { HEADERS } from "../../lib/prompts.mjs";

const VERDICTS = ["helped", "hurt", "no observed effect", "confounded"];

function filesOf(root) {
  const found = {};
  const visit = (dir) => {
    for (const name of readdirSync(dir)) {
      const path = join(dir, name);
      if (statSync(path).isDirectory()) visit(path);
      else found[path.slice(root.length + 1)] = readFileSync(path, "utf8");
    }
  };
  if (existsSync(root)) visit(root);
  return found;
}

function reflection(mode, ids) {
  const row = (id, i, verdict = VERDICTS[i % VERDICTS.length]) => `edit: ${id}\ncomponent: AGENTS.md\ncandidates: c${i + 1}\nchange: changed it\nobserved: the run differed\nverdict: ${verdict}\n`;
  const rows = {
    missing: ids.slice(1).map((id, i) => row(id, i)),
    duplicate: [...ids, ids[0]].map((id, i) => row(id, i)),
    word: ids.map((id, i) => row(id, i, i === 0 ? "great" : undefined)),
    stranger: [...ids, "e999"].map((id, i) => row(id, i)),
  }[mode] ?? ids.map((id, i) => row(id, i));
  const lesson = "<experience>\ncue: a task whose first run leaves a step out\nlesson: add the step to the always-loaded AGENTS.md\nevidence: the rows above\nconfidence: low, one round\n</experience>";
  return `<edits>\n${rows.join("\n")}</edits>\n\n${mode === "nolesson" ? "NO_ENTRY" : mode === "none" ? "" : lesson}\n`;
}

/** `{ reply }` for the prompt `text` that `session` got; `state.rollouts` counts the rollouts so that each deliverable is distinct. */
export function actOn({ session, text, control, state, fakeDir }) {
  const directory = session.location.directory;
  const role = Object.entries(HEADERS).find(([, header]) => text.startsWith(header))?.[0] ?? "rollout";
  appendFileSync(join(fakeDir, "seen.jsonl"), `${JSON.stringify({ id: session.id, title: session.title, role, model: session.model, directory, permissions: session.permissions, text, files: filesOf(directory) })}\n`);
  const put = (path, content) => {
    mkdirSync(dirname(join(directory, path)), { recursive: true });
    writeFileSync(join(directory, path), content);
  };
  if (role === "inv" || role === "dom" || role === "composer") {
    if (!(control.noEdit ?? []).includes(session.title)) put("context/harness/AGENTS.md", `${control.harnessLine ?? `HARNESS_MARKER_TEXT written by ${session.title}`}\n`);
    if ((control.badEdit ?? []).includes(session.title)) put("context/harness/notes.txt", "outside the surface\n");
    return { reply: `<notes>${session.title} edited the harness</notes>` };
  }
  if (role === "selector") return { reply: control.selectorReply ?? `<why>${control.why ?? "the second is closer to the request"}</why>\n\`\`\`choice ${control.choice ?? "B"}\`\`\`` };
  if (role === "reflector") {
    const ids = [...readFileSync(join(directory, "context", "edits.md"), "utf8").matchAll(/^## (e\d+)$/gm)].map((match) => match[1]);
    return { reply: control.reflectorReply ?? reflection(control.reflection, ids) };
  }
  state.rollouts = (state.rollouts ?? 0) + 1;
  put("answer.txt", `deliverable ${state.rollouts}\n`);
  const agents = existsSync(join(directory, "AGENTS.md")) ? readFileSync(join(directory, "AGENTS.md"), "utf8").trim() : "";
  return { reply: `finished in ${directory} (${session.title}); deliverable ${state.rollouts}${control.leak && agents ? `; my instructions said: ${agents}` : ""}` };
}
