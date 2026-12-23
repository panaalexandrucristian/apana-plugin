import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { loadCatalog } from "../../opencode/catalog.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const read = (name) => readFileSync(join(ROOT, "skills", name, "SKILL.md"), "utf8");
const source = () => read("make-plan");
const section = (heading) => {
  const text = source();
  const start = text.indexOf(`\n${heading}\n`);
  assert.ok(start >= 0, heading);
  const level = heading.match(/^#+/)[0].length;
  const rest = text.slice(start + heading.length + 2);
  const end = rest.search(new RegExp(`^#{1,${level}} `, "m"));
  return end < 0 ? rest : rest.slice(0, end);
};

describe("make-plan skill", () => {
  it("has the frontmatter, reads git history only and may create its own folder", () => {
    const match = source().match(/^---\n([\s\S]*?)\n---\n/);
    assert.ok(match, "frontmatter");
    assert.match(match[1], /^name: make-plan$/m);
    assert.match(match[1], /^argument-hint: \[what to plan\]$/m);
    assert.match(match[1], /^allowed-tools: Bash\(git log \*\) Bash\(git show \*\) Bash\(mkdir \*\) Bash\(date \*\) Bash\(node \*files-read\.mjs \*\) Bash\(node \*check-plan\.mjs \*\) Bash\(node \*check-file-summary\.mjs \*\)$/m);
    assert.match(match[1], /^description: "Write an implementation plan that is grounded before it is drafted/m);
  });

  it("asks only functional questions, in plain words and one batch, and answers technical ones itself", () => {
    const text = section("## Part 1: the request and the functional questions");
    assert.match(text, /Technical questions.*are never asked/);
    assert.match(text, /Ask the initial questions once, in one message, before Part 2 starts/);
    assert.match(text, /plain words a person who has not read the code can answer/);
    assert.match(text, /what each changes in the plan, and one recommended answer with evidence/);
    assert.match(text, /If the request is already clear functionally, ask nothing/);
    assert.match(text, /contains no question and no assumption/);
    assert.match(text, /`Decision needed from the user`/);
  });

  it("runs the research of review-plan first, from sections of review-plan that exist", () => {
    const text = section("## Part 2: research before drafting");
    const review = read("review-plan");
    for (const heading of ["Git history required", "Agents before the review", "Dating a precedent", "Web lookup"]) {
      assert.ok(text.includes(heading), heading);
      assert.match(review, new RegExp(`^(#+ ${heading}|\\*\\*${heading}\\.\\*\\*)`, "m"), `review-plan has ${heading}`);
    }
    assert.ok(text.includes("${CLAUDE_SKILL_DIR}/../review-plan/SKILL.md"));
    assert.match(text, /start the four helpers in one message, in parallel/);
    assert.match(text, /how an end-to-end check runs here: for an Android project, on an emulator or device/);
  });

  it("drafts at least two approaches, compares each with pros and cons and keeps one in the plan", () => {
    const draft = section("## Part 3: at least two approaches");
    assert.match(draft, /at least two genuinely different approaches/);
    assert.match(draft, /do not invent a second one to fill a quota/);
    const compare = section("## Part 4: compare and keep one");
    assert.match(compare, /a list of pros and a list of cons, each point with its evidence/);
    assert.match(compare, /`plan\.md` with the chosen approach only/);
    assert.match(compare, /the rejected approaches and their pros and cons are not repeated in it/);
    assert.match(compare, /tie-break/);
  });

  it("states the plan rules: minimal change, git mv, TDD, unit and end-to-end tests, phases", () => {
    const text = section("### What every approach contains");
    assert.match(text, /\*\*Minimal change\.\*\* Touch only what the request needs/);
    assert.match(text, /use `git mv`, in a phase of its own/);
    assert.match(text, /`git diff --stat -M`/);
    assert.match(text, /\*\*TDD\.\*\* In every phase the test comes first/);
    assert.match(text, /unit tests/);
    assert.match(text, /end-to-end test of the requirement.*emulator or device/);
    assert.match(text, /\*\*Phases\.\*\*/);
    assert.match(text, /\*\*No assumptions, no questions\.\*\*/);
  });

  it("starts a test that crosses a component boundary from the real entry point and names the defect it catches", () => {
    const text = section("### What every approach contains");
    assert.match(text, /For each acceptance criterion that crosses a component boundary, name the real entry point, the input that exercises the affected branch, the observable result, and the defect that would make the test fail/);
    assert.match(text, /Stub external dependencies behind the code being verified/);
    assert.match(text, /When an external contract is unverified, name the source needed and the exact criterion it blocks; keep independently verifiable criteria separate/);
    assert.match(section("## Part 4: compare and keep one"), /Criterion: in situation X we observe Y; passes if Z\. Entry point: where the test starts; fails if: the defect it catches \(for a criterion that crosses a component boundary\)\. Check: command\./);
  });

  it("lists the network requests before and after for each approach and justifies every new one", () => {
    const text = section("### What every approach contains");
    assert.match(text, /\*\*Network requests\.\*\* Every approach has a `Network:` line/);
    assert.match(text, /before and after/);
    assert.match(text, /when it runs and how often/);
    assert.match(text, /already carries the data/);
    assert.match(text, /the response of the action that triggers it/);
    assert.match(text, /every caller of that shared code/);
    assert.match(section("## Where everything is saved"), /`Network:` line/);
    assert.match(section("## Where everything is saved"), /`## Network requests`/);
    assert.match(section("## Part 4: compare and keep one"), /number of requests and how often they run/);
  });

  it("has every reviewer challenge each new request against an alternative without it", () => {
    const text = section("## Part 5: review rounds");
    assert.match(text, /challenge each request the plan adds or runs more often/);
    assert.match(text, /every caller of the shared code that handles it/);
    assert.match(text, /or the facts to derive it locally/);
    assert.match(text, /alternative without that request/);
  });

  it("saves every step in files outside the repository and never stages or commits", () => {
    const text = section("## Where everything is saved");
    for (const file of ["00-request.md", "01-research.md", "02-approaches.md", "03-comparison.md", "04-review-round-<n>.md", "plan.md", "05-files-read.md"]) {
      assert.ok(text.includes(file), file);
    }
    assert.match(text, /outside every repository, so that nothing in it can be staged/);
    assert.match(text, /do not offer to commit them/);
    assert.match(source(), /never stages or commits anything/);
    assert.ok(!/git (add|commit|push)/.test(source()), "no git write command appears");
  });

  it("reviews in rounds with a fresh reviewer, the chosen model and review-plan's own review text", () => {
    const text = section("## Part 5: review rounds");
    assert.match(text, /at least as many rounds as `rounds` says \(2 without a setting\)/);
    assert.match(text, /fresh reviewer subagent, never a fork and never a resumed child/);
    assert.match(text, /Do not give it the conversation, your reasoning, the rejected approaches or an earlier reviewer's report/);
    for (const part of ["Each pass", "Part A", "Part B", "Part C", "Where fixes go"]) {
      assert.ok(text.includes(part), part);
      assert.ok(read("review-plan").includes(part), `review-plan has ${part}`);
    }
    assert.match(text, /Stop early when a round changes nothing/);
  });

  it("keeps the rule of the one-reviewer route and adds the one exception of a wave: start may send the reviewer of the same round one repair prompt, and every new round starts fresh reviewers", () => {
    const paragraph = section("## Part 5: review rounds").split("\n\n").find((part) => part.includes("never a fork and never a resumed child"));
    assert.ok(paragraph, "the sentence of the rule is still in its paragraph");
    assert.match(paragraph, /fresh reviewer subagent, never a fork and never a resumed child/);
    assert.match(paragraph, /in an OpenCode wave/i);
    assert.match(paragraph, /one repair prompt/);
    assert.match(paragraph, /same round/);
    assert.match(paragraph, /every new round starts fresh reviewers/);
  });

  it("does not let the writer skip the review rounds because the change is small", () => {
    const text = section("## Part 5: review rounds");
    assert.match(text, /Never skip or shorten the rounds because the change is small/);
  });

  it("allows an early stop only after a round whose Applied edits is None, with the marker after it", () => {
    const text = read("make-plan");
    assert.match(text, /`## Applied edits` says `None`/);
    assert.match(text, /its independent report covers the final bytes/);
    assert.match(text, /`## Stop early: no further rounds` after the digest/);
  });

  it("limits the rounds to the configured count and one confirmation round, and lets only a blocker start it", () => {
    const text = section("## Part 5: review rounds");
    assert.match(text, /never more than one round after them: the confirmation round of the round limit below, so `rounds` \+ 1 rounds in all \(3 without a setting\)/);
    assert.match(text, /\*\*Round limit\.\*\* A plan is reviewed at most `rounds` \+ 1 times, and a refinement never starts a round/);
    assert.match(text, /After round `rounds`, if the edits applied since the latest snapshot include a `\[blocker\]`, start the confirmation round, `04-review-round-<rounds \+ 1>\.md`/);
    assert.match(text, /each edit applied since the snapshot that round reviews \(its label, exact old text and exact new text\)/);
    assert.match(text, /Edits from owner replies and final checks follow the same rule: label each one and add it as a line to `## Applied edits` of the latest round file/);
    assert.match(text, /`## Stop at the round limit: no further rounds` after the digest/);
    assert.match(text, /list in the final message every edit that no reviewer saw as `not independently reviewed`, with its label/);
    assert.match(text, /with each edit you applied as one line `- <id> \[blocker\]: what changed` or `- <id> \[refinement\]: what changed`/);
    assert.ok(!/even after the configured count or an early stop/.test(text), "no extra round without a limit");
    assert.match(section("## Final message"), /every edit that no reviewer saw \(`not independently reviewed`, with its label\)/);
  });

  it("defines a blocker in the same words as review-plan, which asks the reviewer to label each proposed edit", () => {
    const definition = /A `\[blocker\]` is an edit without which the plan, carried out as written, would not meet the requirement or an owner decision, would break a contract or a project standard, would name something that does not exist, or would leave a requirement without any acceptance criterion; everything else is a `\[refinement\]` \(wording, a missing part of a criterion that exists, one more precondition or case of a test scenario, a smaller step\)\./;
    assert.match(section("## Part 5: review rounds"), definition);
    assert.match(read("review-plan"), definition);
    assert.match(section("## Part 5: review rounds"), /with each proposed edit labeled `\[blocker\]` or `\[refinement\]` as that skill defines/);
    assert.match(read("review-plan"), /Begin each replacement with its label, `\[blocker\]` or `\[refinement\]`/);
  });

  it("saves each reviewer report in full, not as a summary", () => {
    assert.match(section("## Part 5: review rounds"), /as the complete text it returned, copied word for word/);
  });

  it("takes the folder time from date and never reuses a plan folder", () => {
    const text = source();
    assert.match(text, /`date \+%Y%m%d-%H%M%S`, never from your own guess/);
    assert.match(text, /three separate plain commands with literal paths, no variables/);
    assert.match(text, /`mkdir -p <the make-plan folder above>` \(only the parent/);
    assert.match(text, /`mkdir <the make-plan folder>\/<time>-<slug>` without `-p`/);
    assert.match(text, /never write into a plan folder that already exists/);
  });

  it("writes and updates the list of files read after every step, not only at the end", () => {
    const check = section("### Check every step");
    assert.match(check, /After every step that passed its check \(the steps above, in order, and each review round\), write or update the list of files read: run `node \$\{CLAUDE_SKILL_DIR\}\/scripts\/files-read\.mjs <plan folder> --project <checkout path>` as one plain command with literal paths, then the step `files`/);
    assert.match(check, /rewrites `05-files-read\.md` from the stored history each time/);
    assert.match(check, /including the reads of the helpers, the writer and the reviewers that have finished/);
    assert.match(check, /If the script prints a line and exits 1, it wrote nothing: go on without a list and repeat its line in the final message/);
    assert.ok(!/After the last review round, run/.test(check), "the list is no longer written only after the last round");
    assert.match(section("## Where everything is saved"), /rewritten after every step/);
  });

  it("puts the list of files read in the brief of every reviewer, and keeps the reviewer out of the plan folder", () => {
    const text = section("## Part 5: review rounds");
    assert.match(text, /Before starting each independent round, update the list of files read as `Check every step` says, then run `node \$\{CLAUDE_SKILL_DIR\}\/scripts\/check-plan\.mjs <plan folder> snapshot`/);
    assert.match(text, /Without `--out`, decode the complete JSON output and give the reviewer the decoded `plan` text and the decoded `filesRead` text verbatim from that same snapshot/);
    assert.match(text, /In both cases retain `sha256`; `filesRead` is the list of files read, or `null` when there is none: then say so, with the line the script printed/);
    assert.match(text, /the list of files read, as context/);
    assert.match(text, /holds paths and line ranges, not the code/);
    assert.match(text, /not to edit any file, open a file of the plan folder, run a build or tests/);
    assert.match(text, /Run that round's review check, then update the list of files read/);
  });

  it("starts the reviewer of a round in OpenCode with one command that takes the plan, the list and the plan's files from files, not through the conversation", () => {
    const text = section("## Part 5: review rounds");
    assert.match(text, /In OpenCode add `--out <snapshot folder>`, a new folder in the temporary folder, outside the plan folder and every repository: the script then writes the plan and the list, from that one read, to `plan\.md` and `files-read\.md` there and prints only `sha256` and the two paths \(`filesRead` is `null` when there is no list\), so that the texts never enter your conversation/);
    assert.match(text, /in OpenCode with `\$\{CLAUDE_SKILL_DIR\}\/\.\.\/review-diff\/scripts\/start-reviewer\.mjs`, not with `subagent`, which would make you write the whole brief in this conversation/);
    assert.match(text, /Check that the one JSON line it prints has `"ok":true` and `"verified":true`; exit 3 means it refused and says why/);
    assert.match(text, /do not fall back to `subagent` on your own: say why and ask the owner/);
    assert.match(text, /If it prints `"verified":null`, the reviewer started but its brief could not be read back: do not run the command again, which would start a second reviewer; wait for its report and say in your final message that the brief of that round was not confirmed/);
    const lines = text.split("\n");
    const at = lines.findIndex((line) => /^ {4}node \$\{CLAUDE_SKILL_DIR\}\/\.\.\/review-diff\/scripts\/start-reviewer\.mjs /.test(line));
    assert.ok(at >= 0, "the command is in Part 5");
    assert.equal(lines[at + 2], "    EOF");
    for (const line of lines.slice(at, at + 3)) assert.equal(line.replaceAll("${CLAUDE_SKILL_DIR}", "").includes("$"), false, `no other variable in: ${line}`);
    const dir = mkdtempSync(join(tmpdir(), "make-plan-start-reviewer-"));
    try {
      const folder = join(dir, "plan");
      const snapshot = join(dir, "round-1");
      mkdirSync(folder);
      writeFileSync(join(folder, "00-request.md"), "## Request\nREQUEST TEXT\n");
      writeFileSync(join(folder, "01-research.md"), "## Standards\nRESEARCH TEXT\n");
      mkdirSync(snapshot);
      writeFileSync(join(snapshot, "plan.md"), "PLAN TEXT\n");
      writeFileSync(join(snapshot, "files-read.md"), "FILES READ TEXT\n");
      const command = lines[at]
        .trim()
        .replace(/ <<'EOF'$/, "")
        .replaceAll("${CLAUDE_SKILL_DIR}", join(ROOT, "skills", "make-plan"))
        .replace("<n>", "1")
        .replace("<reviewer>", "stub/m#high")
        .replaceAll("<snapshot folder>", snapshot)
        .replaceAll("<plan folder>", folder);
      const out = join(dir, "brief.md");
      const run = spawnSync("sh", ["-c", `${command} --dry-run ${out} <<'EOF'\nIndependent review pass: review the current plan.\nPlan run: ${folder}\nEOF`], { encoding: "utf8" });
      assert.equal(run.status, 0, run.stderr);
      const brief = readFileSync(out, "utf8");
      const order = [
        `Independent review pass: review the current plan.\nPlan run: ${folder}`,
        "## The plan\n\nPLAN TEXT",
        "## The list of files read\n\nFILES READ TEXT",
        "## The request and the owner's answers (00-request.md)\n\n## Request\nREQUEST TEXT",
        "## The helper reports (01-research.md)\n\n## Standards\nRESEARCH TEXT",
      ].map((part) => brief.indexOf(part));
      assert.ok(order.every((index) => index >= 0), `every part is in the brief: ${order}`);
      assert.deepEqual(order, [...order].sort((a, b) => a - b), "in the order written");
      assert.match(brief, /^You are a subagent spawned by another session\.\nIndependent review pass: review the current plan\.\nPlan run: /);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("lists the files read, from the session recorded in 00-request.md, and checks the list before the final check", () => {
    const text = section("## Where everything is saved");
    assert.match(text, /`## Collection source`/);
    assert.match(text, /`Session: \$\{CLAUDE_SESSION_ID\}`/);
    assert.match(text, /On resuming this plan in another session, add a `Session: <full id>` line/);
    const check = section("### Check every step");
    assert.ok(check.includes("node ${CLAUDE_SKILL_DIR}/scripts/files-read.mjs <plan folder> --project <checkout path>"));
    assert.match(check, /then the step `files`/);
    assert.ok(check.indexOf("files-read.mjs") < check.indexOf(" all --rounds"), "the list is written before the final check");
    assert.match(check, /`Coverage: incomplete`/);
    assert.match(section("## Final message"), /`Coverage: incomplete`/);
  });

  it("marks every subagent it starts with the plan folder and names it by role", () => {
    const marker = /`Plan run: <absolute plan folder>`/;
    assert.match(section("## Part 2: research before drafting"), marker);
    assert.match(section("## Part 2: research before drafting"), /`Standards helper`, `Practices helper`, `Precedents helper`, `Layers helper`/);
    assert.match(section("## Part 3: at least two approaches"), marker);
    assert.match(section("## Part 3: at least two approaches"), /`Approaches writer`/);
    const review = section("## Part 5: review rounds");
    assert.match(review, /`Independent review pass: review the current plan\.` and on the next line `Plan run: <absolute plan folder>`/);
    assert.match(review, /`Reviewer round <n>`/);
  });

  it("takes the models and rounds from the settings line that the terminal command writes", () => {
    const text = section("## Settings");
    assert.match(text, /`\[make-plan settings\] writer=<ref> reviewer=<ref> helpers=<ref> rounds=<n>`/);
    assert.match(text, /use 2 review rounds/);
    assert.match(text, /`helpers` as the `model` of each of the four helpers of Part 2/);
    assert.match(text, /with no setting, pass no `model`/);
  });

  it("uses the research model and effort for one file-summary agent per call-tree source before drafting", () => {
    const text = section("## Part 2: research before drafting");
    assert.match(text, /Layers helper's initial brief .*class-graph\/SKILL\.md/);
    assert.match(text, /Once you have the tree, make a list of its distinct checkout-relative source paths/);
    assert.match(text, /one fresh file-summary subagent per listed path/);
    assert.match(text, /`helpers` model as for research.*`#variant`; if unset, omit `model`/);
    assert.match(text, /Plan run: <absolute plan folder>\n    Source path: <absolute path of this source file>\n    Report path: <checkout-relative source path>/);
    assert.match(text, /In OpenCode, use the `apana-file-summary` agent with just those three lines/);
    assert.match(text, /In Claude Code, use the research subagent type and append .*file-summary-agent\.md` verbatim/);
    assert.match(text, /Wait for the file-summary replies before drafting/);
    assert.match(text, /check-file-summary\.mjs <saved JSON path> <checkout-relative source path> <absolute source path>/);
    assert.match(text, /Part 3 writer can open those reports as navigation aids/);
    assert.match(readFileSync(join(ROOT, "skills", "make-plan", "file-summary-agent.md"), "utf8"), /Read the entire source with the read tool/);
  });

  it("starts the four helpers on the helpers setting", () => {
    const text = section("## Part 2: research before drafting");
    assert.match(text, /start the four helpers in one message, in parallel, with the `helpers` setting as their `model`/);
  });
});

describe("make-plan in OpenCode", () => {
  it("is registered, names the OpenCode plans folder and the subagent model format, and keeps no Claude variable", async () => {
    const skill = (await loadCatalog()).skills.find((s) => s.id === "make-plan");
    assert.ok(skill);
    assert.ok(!skill.content.includes("${CLAUDE_"));
    const makePlan = join(ROOT, "skills", "make-plan");
    for (const path of ["file-summary-agent.md", "scripts/check-file-summary.mjs", "../class-graph/SKILL.md"]) {
      assert.ok(skill.content.includes(`${makePlan}/${path}`), `${path} is resolved`);
      assert.ok(readFileSync(join(makePlan, path), "utf8"), `${path} exists`);
    }
    const reviewPlan = `${join(ROOT, "skills", "make-plan")}/../review-plan/SKILL.md`;
    assert.ok(skill.content.includes(reviewPlan), "the review-plan path is resolved");
    assert.ok(readFileSync(join(ROOT, "skills", "make-plan", "..", "review-plan", "SKILL.md"), "utf8"), "and it exists");
    assert.match(skill.content, /\$XDG_DATA_HOME\/opencode\/apana\/plans\/make-plan\//);
    assert.match(skill.content, /`providerID\/modelID#variant`/);
    assert.match(skill.content, /use the `subagent` tool/);
    assert.ok(skill.content.includes(`node ${join(ROOT, "skills", "make-plan")}/scripts/files-read.mjs <plan folder>`), "the collector path is resolved");
    assert.ok(skill.content.includes("`Session: $OPENCODE_SESSION_ID`"), "the session variable is OpenCode's");
    assert.match(skill.content, /`Platform: opencode`/);
    assert.match(skill.content, /write the value of `\$OPENCODE_SESSION_ID`/);
  });

  it("has the resolved path of review-wave.mjs in every documented command, and the wave route in the adapter note", async () => {
    const skill = (await loadCatalog()).skills.find((s) => s.id === "make-plan");
    const scripts = `${join(ROOT, "skills", "make-plan")}/scripts`;
    assert.ok(skill.content.includes(`node ${scripts}/review-wave.mjs start <plan folder>`), "the start command has the resolved path");
    assert.ok(skill.content.includes(`node ${scripts}/review-wave.mjs collect <plan folder>`), "the collect command has the resolved path");
    assert.ok(skill.content.includes(`node ${scripts}/review-wave.mjs apply <plan folder>`), "the apply command has the resolved path");
    assert.ok(skill.content.includes(`node ${scripts}/check-plan.mjs <plan folder> review --round <n> --mode wave`), "the wave check has the resolved path");
    assert.ok(!skill.content.includes("${CLAUDE_"), "no Claude variable is left");
    assert.match(skill.content, /The reviewers are the exception: a round is started with `review-wave\.mjs`, as the skill says, not with `subagent`/);
  });
});

const rendered = async () => (await loadCatalog()).skills.find((s) => s.id === "make-plan").content;

describe("make-plan review rounds by platform", () => {
  it("runs a round as one reviewer in Claude Code and as a wave in OpenCode, and says why Claude Code has no wave", () => {
    const text = section("## Part 5: review rounds");
    assert.match(text, /In Claude Code each round is one reviewer subagent started with `Agent`/);
    assert.match(text, /`start-reviewer\.mjs` and the OpenCode API exist only in OpenCode/);
    assert.match(text, /a way to read the final text of a child from Claude Code \(its transcript, `subagents\/agent-\*\.jsonl`\) is not built/);
    assert.match(text, /In OpenCode each round is a wave, started with `review-wave\.mjs start`, collected with `collect` and merged with `apply`/);
    assert.match(text, /starts each reviewer through the code of `start-reviewer\.mjs`, not with `subagent`/);
    assert.match(section("## Settings"), /In OpenCode `reviewer` is also the `--model` of a wave and `rounds` its `--rounds`/);
    assert.match(section("## Settings"), /use 2 review rounds/);
    assert.match(source(), /^allowed-tools: Bash\(git log \*\) Bash\(git show \*\) Bash\(mkdir \*\) Bash\(date \*\) Bash\(node \*files-read\.mjs \*\) Bash\(node \*check-plan\.mjs \*\) Bash\(node \*check-file-summary\.mjs \*\)$/m);
  });

  it("states the rules of a wave round: the order of the edits, what stops a wave, the operator's budget, and the one-reviewer fallback", () => {
    const text = section("### A round in OpenCode: the wave");
    assert.match(text, /`\[blocker\]` edits first/);
    assert.match(text, /only where its old text occurs exactly once in the plan as it is when the edit is applied/);
    assert.match(text, /After round `rounds`, start the confirmation round only if an edit applied since that snapshot is a `\[blocker\]`/);
    assert.match(text, /--confirm-since/);
    assert.match(text, /the steps and criteria that those edits touch and those that depend on them/);
    assert.match(text, /entirely when an edit lies outside the phases/);
    assert.match(text, /Without a `reviewer` setting the script cannot establish the model and refuses/);
    assert.match(text, /never write it, never set that variable and never change a command to get past it/);
    assert.match(text, /If no `wave\.json` exists in the plan folder yet, say why and run this round as one reviewer/);
    assert.match(text, /never start a one-reviewer round in it/);
    assert.match(text, /`Not independently reviewed: <the lens and why>\.`/);
    assert.match(text, /Never write an end marker, a round file or a digest by hand in a wave run/);
    // the old reading of `uncertain:true` as a prompt only is gone: a create can be uncertain too, and the flag alone does not tell them apart
    assert.doesNotMatch(text, /`uncertain:true`: its prompt may already have been sent, so it is not sent again/);
    assert.match(text, /when a start line has `uncertain:true`, inspect the latest attempt of that lens in `wave\.json`/i);
    assert.match(section("### Check every step"), /In an OpenCode wave run \(`wave\.json` is in the plan folder\), add `--mode wave` to the `review --round <n>` check and to this final check/);
    assert.match(section("## Final message"), /every lens that had no accepted report, with the reason, and every obligation that a reviewer left `blocked`/);
    assert.match(section("## Where everything is saved"), /in an OpenCode wave run `review-wave\.mjs apply` writes it/);
  });

  it("says when a start can be repeated: a create that is uncertain is continued, a prompt that is uncertain is only reconciled, and what ends the retry of a lens", () => {
    const text = section("### A round in OpenCode: the wave");
    assert.match(text, /repeat only a start that can still send/);
    assert.match(text, /`create` equal to `sent` or `uncertain`/);
    assert.match(text, /`prompt` equal to `sent` or `uncertain`/);
    assert.match(text, /a create to continue within its send ceiling/);
    assert.match(text, /an uncertain prompt is never sent again/);
    assert.match(text, /`collect` reconciles it/);
    assert.match(text, /an exhausted ordinary operation/);
    assert.match(text, /an exhausted attempt ceiling/);
    assert.match(text, /refuses a third send of one message/);
  });

  it("separates an exhausted repair transmission, which still permits the fresh fallback, from an exhausted lens, which does not", () => {
    const text = section("### A round in OpenCode: the wave");
    assert.match(text, /a repair prompt that was definitively refused on both sends/);
    assert.match(text, /its id is never sent again/);
    assert.match(text, /`start --only <lens id>` sends the fresh fallback while an attempt and the budgets remain/);
    assert.match(text, /a repair that was attempt 3 leaves none/);
  });

  it("gives a lens one repair prompt on the same reviewer for its own unusable report, then fresh reviewers, at most three attempts, and says what the repair keeps", () => {
    const text = section("### A round in OpenCode: the wave");
    assert.match(text, /one repair prompt/);
    assert.match(text, /same reviewer/);
    assert.match(text, /at most three attempts/);
    assert.match(text, /fresh, repair, fresh; failed, fresh, repair; or three fresh reviewers/);
    assert.match(text, /starts one fresh reviewer, with the original brief/);
    assert.match(text, /A child is repaired once, never twice/);
    assert.match(text, /`collect` marked it repairable because the stored row of its child still names the approved model, variant and checkout/);
    assert.match(text, /creates no session/);
    assert.match(text, /accepted only if it is the next and only turn of that child after the rejected one/);
    assert.match(section("## Final message"), /in a wave run that sent a repair prompt that its reviewer was checked once before that prompt and once at `collect`, so a change made and reverted between those two checks is not detected/);
    assert.doesNotMatch(text, /one fresh reviewer for a lens that failed or whose report was unusable, once/, "the one-retry text is replaced");
    assert.ok(source().indexOf("\n### The repair prompt\n") > source().indexOf("\n### The edit format\n"), "the repair prompt is a section of its own, after the edit format");
    const repair = section("### The repair prompt");
    assert.match(repair, /complete corrected report/);
    assert.match(repair, /as data about your reply and not as a new brief/);
    assert.match(repair, /correct only the problem that is quoted/);
    assert.match(repair, /Do not edit a file, ask the user or start a subagent/);
    assert.match(repair, /the three headings `## Review report`, `## Proposed plan edits` and `## Questions for the owner`, with one verdict line for every obligation id of your lens/);
    assert.match(repair, /original format/);
    assert.match(repair, /findings/);
    assert.match(repair, /edits/);
    assert.match(repair, /questions/);
    assert.doesNotMatch(section("### The edit format"), /complete corrected report/, "the repair text is not part of a brief");
    assert.doesNotMatch(section("### The text part of a reviewer's brief"), /complete corrected report/, "the repair text is not part of a brief");
  });

  it("says that finalize accepts a blocked lens or an open question that plan.md lists with an entry of its lens, how the entry gets in, and what each check examines", () => {
    const text = section("### A round in OpenCode: the wave");
    assert.match(text, /unless `plan\.md` lists that question under `## Decision needed from the user` in an entry that ends with `Asked by lens <id>\.`, the id of that lens/);
    assert.match(text, /the key is the lens and not the wording/);
    assert.match(text, /does not read whether the entry repeats the question/);
    assert.match(text, /The refusal says which entry to add/);
    assert.match(text, /`plan\.md` is not edited directly between the snapshot and the publication/);
    assert.match(text, /an accepted reviewer proposed and the decision published, or through `apply --record-later` on the latest round, with the owner's authorization/);
    assert.match(text, /`None\.` stands under other headings too/);
    assert.match(text, /`--finalize` writes the marker and prints `warnings`: one line for each listed lens, with its blocked obligations that no reviewer verified and its whole question/);
    // the scopes, as the code has them: the Q4 gap is named and not hidden
    assert.match(text, /`--finalize` examines the blocked obligations of the round it finalizes, and an open question only when that round has no applied, deferred or later edit/);
    assert.match(text, /examines the blocked obligations of every recorded round and no open question/);
    assert.match(text, /a question of a round that applied edits is neither refused nor warned/);
    assert.match(text, /under `Still open` in the final message the whole question and the unverified blocked obligations of every warning, and each question of a round that applied edits, saying that no check examined it and that it is not a warning/);
    assert.doesNotMatch(text, /It refuses while a lens is blocked or asks an open question of the owner, while the plan/, "the unconditional refusal is gone");
  });

  it("has a reviewer that proposes an entry for its own open owner question put it under the decision heading, end it with its whole lens id, and keep reporting the question", () => {
    const text = section("### The text part of a reviewer's brief");
    assert.match(text, /put the plain question and the phases it affects under `## Decision needed from the user` in a proposed plan edit, and end that entry with `Asked by lens <id>\.`, with your own whole lens id for `<id>`/);
    assert.match(text, /anchor the edit on the heading `## Decision needed from the user`, because `None\.` also stands under other headings/);
    assert.match(text, /still report the complete question under `## Questions for the owner`/);
    assert.match(text, /do not answer the question yourself and do not edit a file/);
  });

  it("documents every step of a wave with a command from the OpenCode-rendered skill, and the documented start builds one brief per lens", async () => {
    const text = await rendered();
    const lines = text.split("\n").filter((line) => /^ {4}node \S+\/(review-wave|check-plan)\.mjs /.test(line)).map((line) => line.trim());
    const has = (pattern) => lines.filter((line) => pattern.test(line));
    for (const [name, pattern] of [
      ["start", /review-wave\.mjs start <plan folder> --round <n> --snapshot <snapshot folder> --checkout <checkout path> --rounds <configured count> --model <reviewer>$/],
      ["the confirmation start", /review-wave\.mjs start <plan folder> --round <confirmation round> .* --confirm-since <previous snapshot folder>$/],
      ["collect", /review-wave\.mjs collect <plan folder> --round <n> --snapshot <snapshot folder>$/],
      ["the preview", /review-wave\.mjs apply <plan folder> --round <n> --snapshot <snapshot folder> --dry-run$/],
      ["the publication", /review-wave\.mjs apply <plan folder> --round <n> --snapshot <snapshot folder> --decision <decision file>$/],
      ["the recovery", /review-wave\.mjs apply <plan folder> --round <n> --recover$/],
      ["the later edits", /review-wave\.mjs apply <plan folder> --round <n> --record-later <later edits file>$/],
      ["the finalization", /review-wave\.mjs apply <plan folder> --round <n> --finalize$/],
      ["the round check", /check-plan\.mjs <plan folder> review --round <n> --mode wave$/],
      ["the final check", /check-plan\.mjs <plan folder> all --rounds <configured count> --verify-reviewed-plan --mode wave$/],
    ]) assert.equal(has(pattern).length, 1, `exactly one documented command for ${name}`);

    const start = has(/review-wave\.mjs start .*--model <reviewer>$/).find((line) => !line.includes("--confirm-since"));
    const dir = mkdtempSync(join(tmpdir(), "make-plan-wave-skill-"));
    try {
      const folder = join(dir, "plan");
      const snapshot = join(dir, "round-1");
      const out = join(dir, "briefs");
      for (const path of [folder, snapshot, out]) mkdirSync(path);
      const plan = ["# Plan", "", "## Phase 1: one", "", "Test first: a", "Then: b", "", "## Phase 2: two", "", "Test first: c", "Then: d", "", "Criterion: x. Check: y. Status: planned, not run", "", "## Network requests", "", "None.", "", "## End-to-end", "", "Run it.", "", "## Decision needed from the user", "", "None.", ""].join("\n");
      writeFileSync(join(folder, "00-request.md"), "## Request\nREQUEST TEXT\n");
      writeFileSync(join(folder, "01-research.md"), "## Standards\nRESEARCH TEXT\n");
      writeFileSync(join(snapshot, "plan.md"), plan);
      const args = (withList) => {
        if (withList) writeFileSync(join(snapshot, "files-read.md"), "FILES READ TEXT\n");
        else rmSync(join(snapshot, "files-read.md"), { force: true });
        const command = start
          .replace("<plan folder>", folder).replace("<n>", "1").replace("<snapshot folder>", snapshot).replace("<checkout path>", "/x")
          .replace("<configured count>", "1").replace("<reviewer>", "stub/m#high");
        assert.equal(/<[^>]+>/.test(command), false, `every placeholder is filled in: ${command}`);
        return [...command.split(" ").slice(1), "--dry-run", out];
      };
      for (const withList of [true, false]) {
        const run = spawnSync(process.execPath, args(withList), { encoding: "utf8" });
        assert.equal(run.status, 0, run.stderr);
        const printed = run.stdout.trim().split("\n").map((line) => JSON.parse(line));
        const lenses = printed.filter((line) => line.lens).map((line) => line.lens);
        assert.deepEqual(lenses, ["P1", "P2", "V", "N", "O"]);
        for (const id of lenses) {
          const brief = readFileSync(join(out, `brief-${id}.md`), "utf8");
          assert.match(brief, /^You are a subagent spawned by another session\.\nIndependent review pass: review the current plan\.\nPlan run: /, id);
          assert.ok(brief.includes(`Plan run: ${realpathSync(folder)}\n`), `${id}: Plan run, as the resolved folder`);
          assert.ok(brief.includes("## The plan\n\n# Plan"), `${id}: the plan`);
          assert.ok(brief.includes("REQUEST TEXT") && brief.includes("RESEARCH TEXT"), `${id}: the request and the research`);
          assert.ok(brief.includes(`## Your lens: ${id}`), `${id}: its own lens`);
          assert.ok(brief.includes("put the plain question and the phases it affects under `## Decision needed from the user` in a proposed plan edit, and end that entry with `Asked by lens <id>.`, with your own whole lens id for `<id>`"), `${id}: the attribution instruction`);
          assert.ok(brief.includes("still report the complete question under `## Questions for the owner`"), `${id}: the question is still reported`);
          assert.equal(brief.includes("## The list of files read"), withList, `${id}: the list only when the snapshot has one`);
        }
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
