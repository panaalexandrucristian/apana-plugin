import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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
    assert.match(match[1], /^allowed-tools: Bash\(git log \*\) Bash\(git show \*\) Bash\(mkdir \*\) Bash\(date \*\) Bash\(node \*files-read\.mjs \*\) Bash\(node \*check-plan\.mjs \*\)$/m);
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
});
