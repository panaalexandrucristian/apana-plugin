import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const SKILL = join(ROOT, "skills", "review-diff", "SKILL.md");
const source = () => readFileSync(SKILL, "utf8");
// The text from a heading to the next heading of the same or a higher level.
const section = (heading) => {
  const text = source();
  const start = text.indexOf(`\n${heading}\n`);
  assert.ok(start >= 0, heading);
  const level = heading.match(/^#+/)[0].length;
  const rest = text.slice(start + heading.length + 2);
  const end = rest.search(new RegExp(`^#{1,${level}} `, "m"));
  return end < 0 ? rest : rest.slice(0, end);
};

describe("review-diff skill", () => {
  it("exists and has the right frontmatter", () => {
    assert.ok(existsSync(SKILL));
    const match = source().match(/^---\n([\s\S]*?)\n---\n/);
    assert.ok(match, "frontmatter");
    assert.match(match[1], /^name: review-diff$/m);
    assert.match(match[1], /^argument-hint: \[base-ref\]$/m);
    assert.match(match[1], /^allowed-tools: Bash\(node \$\{CLAUDE_SKILL_DIR\}\/scripts\/diff-target\.mjs \*\)$/m);
    assert.match(match[1], /description: "Review a diff before it is committed, using a fresh reviewer subagent without the conversation that produced the code:/);
    assert.match(match[1], /the main agent applies the edits it proposes on the state the reviewer saw and has a fresh reviewer check the result, in a full pass or a targeted confirmation/);
    assert.match(match[1], /Use when the user runs \/apana:review-diff or asks to challenge, double-check or find the weak points of the changes in the diff\."$/m);
    assert.doesNotMatch(match[1], /context: fork|Agent/);
  });

  it("takes the reviewer model from the settings line that the terminal command writes, before it reads the argument", () => {
    const text = section("## Settings");
    assert.match(text, /`\[review-diff settings\] reviewer=<ref>`/);
    assert.match(text, /a `<ref>` is `providerID\/modelID` or `providerID\/modelID#variant`/);
    assert.match(text, /Remove that line: everywhere below, `\$ARGUMENTS` means what is left, and it is empty when nothing is left/);
    assert.match(text, /Pass `reviewer` as the `model` of each reviewer subagent, on every pass/);
    assert.match(text, /with no setting, and for the Briefing agent, pass no `model`/);
    assert.ok(source().indexOf("\n## Settings\n") < source().indexOf("\n## What to review\n"));
    assert.match(section("### Start a fresh reviewer"), /or on the `reviewer` model of the settings line when it has one/);
  });

  it("puts the text of the request and the research of the make-plan plan, when there is a plan, in the brief of every reviewer", () => {
    const text = section("## The plan");
    assert.ok(source().indexOf("\n## The requirement\n") < source().indexOf("\n## The plan\n"));
    assert.ok(source().indexOf("\n## The plan\n") < source().indexOf("\n## Where fixes go\n"));
    assert.match(text, /that is the absolute path of a folder holding `00-request\.md` is that plan's folder; remove it, and the rest is the target/);
    assert.match(text, /Do this before "What to review" reads `\$ARGUMENTS`: when nothing is left, `\$ARGUMENTS` is empty and you ask "What should I review\?"/);
    assert.match(text, /look in `~\/\.claude\/plans\/make-plan\/` \(the adapter note names the folder where this differs\) for a `00-request\.md` with the line `Session: \$\{CLAUDE_SESSION_ID\}`/);
    assert.match(text, /using the file search tool, not a shell command/);
    assert.match(text, /No match means there is no plan: say so in the report and go on/);
    assert.match(text, /Several matches mean you ask which one, in one message that lists the folder names, and wait; do not pick one/);
    assert.match(text, /the reviewers also get the plan's request and research/);
    assert.match(text, /Put the text of `00-request\.md` and `01-research\.md`, only those that exist in the folder, in every reviewer's brief under its own heading, verbatim and without line numbers/);
    assert.match(text, /In OpenCode `start-reviewer\.mjs` copies each file from the folder into the brief \(see "Start a fresh reviewer"\), so you do not read them\. Where that program is not used, read each one yourself, once, whole, and write its text in the brief/);
    assert.match(text, /the reviewer does not read the folder, so do not give it the path/);
    assert.match(text, /Do not give it `05-files-read\.md`: it lists what the plan's agents read before the plan was carried out, which is not the state of the diff/);
    assert.doesNotMatch(text, /the ranges are those of the planning time|opens a file listed in `05-files-read\.md`/);
    assert.match(text, /treats `01-research\.md` as leads and not as evidence/);
    assert.match(text, /If the request in `00-request\.md` does not match the requirement of the brief, it returns that as a question for the owner; it does not change the requirement/);
    assert.match(text, /Give every reviewer the same text/);
    assert.doesNotMatch(text, /itself, read-only|do not paste or summarize/);
    assert.match(section("### Start a fresh reviewer"), /the text of `00-request\.md` and `01-research\.md`, those that exist, each under its own heading, when there is a plan \(see "The plan"\)/);
    assert.match(section("## Report"), /Name the plan folder whose files were given to the reviewers, or say that none was found/);
  });

  it("asks what to review when it gets no argument, and reviews nothing before the answer", () => {
    const text = source();
    assert.match(text, /If `\$ARGUMENTS` is empty, review nothing yet/);
    assert.match(text, /"What should I review\?"/);
    for (const choice of ["uncommitted changes", "one commit", "a pull request", "something else"]) {
      assert.ok(text.includes(choice), choice);
    }
    assert.match(text, /gh pr diff N -R <owner\/repo>/);
  });

  it("takes one diff against the merge base, untracked files included, when the target is a ref", () => {
    const text = source();
    assert.match(text, /everything since the merge base of the ref and `HEAD`, committed or not, and the untracked files\. Run the `ref` command below with it/);
    assert.ok(!text.includes("git diff $ARGUMENTS...HEAD"));
  });

  it("takes the hunks and the new files from diff-target and keeps the git commands as a fallback", () => {
    const text = source();
    assert.match(text, /from the `hunks` list of the script; do not rebuild the list/);
    assert.match(text, /files marked `A` in the script's `files` list \(untracked ones too\)/);
    assert.match(text, /Only with no Node at all, take the diff by hand: `git diff HEAD` plus `git ls-files --others --exclude-standard` for uncommitted changes/);
    assert.match(text, /for a pull request, its head and base commits from `gh pr view N -R <owner\/repo> --json title,body,headRefOid,baseRefOid`/);
    assert.match(text, /\(not `gh pr diff N -R <owner\/repo>`, which is not bound to the commits\)/);
  });

  it("reports a table per part with the five answers and the action", () => {
    assert.match(source(), /^\| hunk or class \| why \| necessary \| aligned \| right place \| optimal \| action \|$/m);
  });

  it("asks whether each hunk and each new class is in the right place, without moving anything alone", () => {
    const text = source();
    assert.match(text, /\*\*Is it in the right place\?\*\*/);
    assert.match(text, /Do not move anything without the user's agreement/);
    assert.match(text, /Place questions/);
  });

  it("fixes a commit or PR on another branch in a sibling worktree", () => {
    const text = source();
    assert.match(text, /sibling worktree `\.\.\/<repo>-review-<sha8 or prN>`/);
    assert.match(text, /git fetch origin pull\/N\/head/);
    assert.match(text, /Do not commit and do not delete the worktree/);
  });

  it("starts a read-only Briefing sibling only for a technical question the repo does not settle", () => {
    const brief = section("## Briefing agent");
    assert.match(brief, /^\nBy default there is no Briefing agent\. Start one only when a verdict may depend on how an API, a library or a version behaves and the repo does not settle it; that the diff imports a library is not enough/);
    assert.match(brief, /for that precise question, not for a summary/);
    assert.match(brief, /It is a sibling of the reviewers, not their child: the workflow needs no nesting/);
    assert.match(brief, /must not edit any file/);
    assert.match(brief, /It answers in its final message, not a file: the version context and the primary source \(URL and short quote\), or "unverified"/);
    assert.match(brief, /Pass the answer verbatim to the reviewer as a lead, not evidence/);
    assert.match(brief, /Without such a question, do not start Briefing and do not make a brief wait for a Briefing report, in the fallback too/);
    assert.doesNotMatch(brief, /Once per invocation/);
  });

  it("treats a late Briefing question as a blocker and does not close the review on an unverified answer", () => {
    const brief = section("## Briefing agent");
    assert.match(brief, /If a reviewer raises such a question, it records it as a blocker for the verdict it affects, even when it proposes no edit/);
    assert.match(brief, /reuses the answers that still apply/);
    assert.match(brief, /ask a fresh reviewer for a new verdict on that point, within the pass limit and only on a snapshot that still verifies; do not apply the edits that depend on it before that verdict/);
    assert.match(brief, /If the question stays unverified or no pass remains, report it as unresolved and do not close the review as finding nothing\. Do not present an inline answer or verdict as independent/);
  });

  it("runs Parts A, B and C on the same snapshot and reports all three before anything is applied", () => {
    const pass = section("## Each pass");
    assert.match(pass, /A pass reviews one snapshot: Part C for every changed behavior first, then Part A for every hunk, then Part B for every new class, on the same snapshot/);
    assert.match(pass, /A part with nothing to report is stated in one line and does not end the pass either/);
    assert.match(pass, /A finding that needs a fix does not end the pass: record it with its fix specification or test action and go on, so that one report covers all three parts/);
    assert.match(pass, /Reuse what you already gathered in this pass on the same verified snapshot \(complete source ranges and complete search results of the same scope and revision, `file:line` citations, completed contract traces\) instead of reading, searching or tracing it again, and batch independent reads and searches where the platform allows it/);
    assert.match(pass, /Read again or widen the range when an earlier output was truncated, ambiguous or not enough; a read of another revision, or of a whole file where the brief requires it, is a distinct read\. Still do every distinct check of Part C, Part A and Part B, and never take a verdict over without its own evidence/);
    assert.match(pass, /A "right place" finding is not a fix: note it and go on/);
    assert.match(pass, /if something the review needs is missing \(the requirement, access to the snapshot\), the reviewer stops and says why, without verdicts/);
    assert.match(pass, /if a fix depends on a decision of the owner, it returns that as a question, without assuming the answer or moving code/);
    assert.doesNotMatch(pass, /ends the pass/);
    assert.match(section("### Part B: every new class"), /^\nRun this part after Part A, on the same snapshot, also when Part A found something to fix\./);
    assert.ok(!source().includes("`git diff --diff-filter=A` plus untracked files"));
    assert.match(section("### Part B: every new class"), /If the fix needs a decision about the requirement, return it as a blocker question under `## Questions for the owner` instead of guessing/);
    assert.doesNotMatch(section("### Part B: every new class"), /ask instead of guessing/);
    assert.match(section("### Apply the proposed edits"), /^\nApply nothing from a report that stopped on a missing prerequisite, even if it has partial proposals/);
  });

  it("gives the children the snapshot and read-only access to the reviewed patch and files", () => {
    const intake = section("## What to review");
    assert.match(intake, /Tell each child the digest, the manifest, the review checkout, the `verify` command with the script's absolute path, that the whole patch is in the brief, and how to read the files, read-only/);
    assert.match(intake, /The snapshot does not print the patch/);
    assert.match(intake, /read untracked files whole; the command the `diff` field names, run in the review checkout, gives the patch again with its context lines/);
    assert.match(intake, /the checkout may be at a later commit: tell the child to read the new side with `git show <new>:<path>`/);
    assert.match(intake, /treat the checkout's files as context, not as the reviewed state/);
    assert.match(intake, /Do not rebuild the lists, create a separate worktree for a child, or switch the review checkout silently/);
    assert.match(intake, /a child that cannot read the patch or the files reports it as a blocker/);
  });

  it("puts the whole patch of the snapshot in the brief of every reviewer, last, as the patch command prints it", () => {
    const intake = section("## What to review");
    assert.match(intake, /^ {4}node \$\{CLAUDE_SKILL_DIR\}\/scripts\/diff-target\.mjs -C <review checkout> patch <target>$/m);
    assert.match(intake, /prints only the whole patch that the digest covers, read twice like a snapshot and refused for the same reasons: git's patch of the target without context lines and, for uncommitted changes and a ref, each untracked file as a new file/);
    assert.match(intake, /In OpenCode `start-reviewer\.mjs` runs this command itself, so the patch never enters your conversation: do not run it and do not read it/);
    assert.match(intake, /Where that program is not used, run it right after each snapshot, and read the result whole and in order; if one tool result cannot hold it, read it in parts, never cut or summarised/);
    assert.match(intake, /and run full passes only\. There is no `patch` command either: take the patch with that same `git diff` command, and add each untracked file whole, as a new file/);
    const start = section("### Start a fresh reviewer");
    assert.match(start, /Give it the current snapshot \(the target, the `files` and `hunks` lists, the digest and the manifest\), how to read and verify it \(see "The snapshot"\), the whole patch of that snapshot \(the `patch` command of "The snapshot"\),/);
    assert.match(start, /Put the patch last in the brief, under the heading `## Patch`, verbatim and without a code fence \(it may hold fences of its own\), so that nothing after it can be taken for part of it/);
    assert.match(start, /The reviewer reads the patch in the brief and the files itself, and cites a `file:line` it read for every defect, every Part C trace, every test row or `Useful tests:` entry and every failing or uncertain check\./);
    assert.doesNotMatch(start, /a passing Part A or Part B check is a bare `yes`/);
  });

  it("starts the reviewer in OpenCode with one command that takes the patch, the plan's files and the skill's sections from their files, so that none passes through the conversation", () => {
    const start = section("### Start a fresh reviewer");
    assert.match(start, /In OpenCode one command writes that brief and starts the reviewer, so that the patch, the plan's files and the instructions of this skill go from their files into the brief and never through this conversation\. You write only what no file holds, as the text part on standard input/);
    assert.match(start, /^ {4}node \$\{CLAUDE_SKILL_DIR\}\/scripts\/start-reviewer\.mjs --description "Diff review pass <n>" --model <reviewer> --text - --md \$\{CLAUDE_SKILL_DIR\}\/SKILL\.md "## Each pass" /m);
    assert.match(start, /--section-optional "The plan's request \(00-request\.md\)" <plan folder>\/00-request\.md --section-optional "The plan's research \(01-research\.md\)" <plan folder>\/01-research\.md --section-cmd "Patch" "node \$\{CLAUDE_SKILL_DIR\}\/scripts\/diff-target\.mjs -C <review checkout> patch <target>" <<'EOF'$/m);
    assert.match(start, /The parts go into the brief in the order of the command \(Part C first, then Part A, then Part B\), so the patch stays last, under `## Patch`; leave out `--model` when there is no `reviewer` setting and the two plan parts when there is no plan/);
    assert.match(start, /Every pass, a targeted confirmation too, runs the same command with the new snapshot and the text part of that pass/);
    assert.match(start, /check `"ok":true` and `"verified":true`/);
    assert.match(start, /If it prints `"verified":null`, the reviewer started but its brief could not be read back: do not run the command again, which would start a second reviewer; wait for its report and say in your report of the pass that its brief was not confirmed/);
    assert.match(start, /do not fall back to `subagent` on your own, because that puts the patch in this conversation: say why and ask the owner/);
    for (const heading of ["## Each pass", "### Part A: every changed hunk", "### Part B: every new class", "### Part C: changed behavior", "### What the reviewer returns", "### The reviewer's tables", "## Web lookup"]) {
      assert.ok(start.includes(`"${heading}"`), heading);
    }
    const tables = section("### The reviewer's tables");
    assert.match(tables, /\| hunk or class \| why \| necessary \|/);
    assert.match(tables, /The Part C table has one row per changed behavior/);
    assert.doesNotMatch(tables, /relay|worktree|Do not stage/);
    assert.match(section("## Report"), /Then the "Place questions" list\. Say which checks you actually ran \(build, tests\); do not claim a green build you did not run\. Give the worktree path and ask what to do with the fixes, as in "Where fixes go"\. Do not stage or commit\.\n\n### The reviewer's tables\n/);
  });

  it("keeps the whole patch out of the main conversation where start-reviewer.mjs is used, also when it picks the eligible tests, and gives the reviewer the scope rule", () => {
    const accept = section("### Accept the report");
    assert.match(accept, /Where `start-reviewer\.mjs` is used the whole patch stays out of this conversation: read the hunks of the test files only, with `git diff <base> -- <test paths>` for `uncommitted` and `ref` and `git diff <base> <new> -- <test paths>` for a commit or a PR/);
    assert.doesNotMatch(accept, /read the patch and the test definitions/);
    assert.match(section("### Start a fresh reviewer"), /the instructions of this paragraph, the scope rule of "Apply the proposed edits" \(an edit touches only files and lines already in the diff\) and the evidence of a failed check:/);
  });

  it("gives a targeted confirmation the same parts as a full pass, with the delta in its text part", () => {
    const next = section("### The next pass");
    assert.match(next, /The brief of a targeted confirmation has the same parts as that of a full pass, for the new snapshot \(its whole patch, the plan's files and the instructions come from the same command, so they cost this conversation nothing\), and its text part gives besides them: the new snapshot and the earlier digest; the applied edits/);
    assert.doesNotMatch(next, /instead of the whole diff/);
  });

  it("takes a snapshot of the reviewed state before any child starts and has the child verify it read the same state", () => {
    const intake = section("## What to review");
    assert.match(intake, /Once the review checkout is fixed \(see "Where fixes go"\) and before any child starts, take the snapshot of the reviewed state there/);
    assert.match(intake, /^ {4}node \$\{CLAUDE_SKILL_DIR\}\/scripts\/diff-target\.mjs -C <review checkout> snapshot <target>$/m);
    assert.match(intake, /the fixed revisions of the comparison/);
    assert.match(intake, /the SHA-256 of the exact patch and of the index/);
    assert.match(intake, /every other file changed in the checkout and every untracked file/);
    assert.match(intake, /For a commit or a PR, `local changes` lists the checkout's own changes outside the target/);
    assert.match(intake, /It reads everything twice and refuses when the two reads disagree/);
    assert.match(intake, /The child runs `verify` before its first read and after its last one and bases verdicts only on what it read between two matches; otherwise it reports a blocker/);
    assert.match(intake, /The PR number and unchanged hunk coordinates do not show that a child saw the same patch: the digest does/);
    assert.match(intake, /for a deleted file or the old side of a rename, the pre-change revision and the old path/);
    assert.match(intake, /The script's `files` and `hunks` lists stay authoritative/);
    assert.match(section("### Start a fresh reviewer"), /Give it the current snapshot \(the target, the `files` and `hunks` lists, the digest and the manifest\), how to read and verify it/);
  });

  it("counts only exit 0 of verify as a match, never works around a refusal, and keeps a read-only fallback without Node", () => {
    const intake = section("## What to review");
    assert.match(intake, /^ {4}node \$\{CLAUDE_SKILL_DIR\}\/scripts\/diff-target\.mjs -C <review checkout> verify sha256:<digest> <target>$/m);
    assert.match(intake, /exit 0 is a match, exit 4 a mismatch \(it prints the manifest it found\), exit 3 means it could not verify, with the reason\. Only exit 0 is a match; a missing, partial or unreadable result is not\. A match is not atomic with any later read or write/);
    assert.match(intake, /do not work around a refused snapshot by hand/);
    assert.match(intake, /With no Node, record the same facts by hand, read-only, twice, and compare the two records/);
    assert.match(intake, /`git -c diff\.autoRefreshIndex=false diff --no-ext-diff --no-textconv <revisions> \| git hash-object --stdin`/);
    assert.match(intake, /If the records differ or a step cannot run, stop and say why/);
    assert.match(intake, /With no Node there is no `expect`: check each edit by hand \(its old text once, the lines it changes inside the hunks\) and run full passes only/);
  });

  it("establishes the requirement before any child starts and hands over a chat-only requirement verbatim", () => {
    const req = section("## The requirement");
    assert.match(req, /^\nEstablish the requirement before you start Briefing or a reviewer/);
    assert.match(req, /quote only the owner's relevant request and decisions verbatim, marking each decision as an owner decision/);
    assert.match(req, /Do not paraphrase, add reasoning, include rejected options or routine confirmations/);
    assert.match(req, /ask which requirement the diff serves instead of inferring it from the implementation/);
    assert.match(req, /even if a later run of the script prints `\(detached HEAD\)`/);
    assert.match(req, /carry only the owner's relevant answers and approvals, verbatim/);
    assert.ok(source().indexOf("## The requirement") < source().indexOf("## Briefing agent"));
  });

  it("starts a fresh non-fork reviewer for each pass and sends it nothing of the parent conversation", () => {
    const start = section("### Start a fresh reviewer");
    assert.match(start, /starts a fresh generic child on the platform's configured model, or on the `reviewer` model of the settings line when it has one: with `Agent` in Claude Code, where it must be a non-fork subagent \(a fork inherits the whole conversation\), and with `start-reviewer\.mjs` in OpenCode \(below\), not with `subagent`, which takes the brief as text that you would write in this conversation, patch included/);
    assert.match(start, /Do not resume a child, fork the conversation, or ask the child to invoke this skill/);
    assert.match(start, /Start the brief with `Independent review pass: review the current diff\.`/);
    assert.match(start, /a Briefing answer verbatim if there is one/);
    assert.match(start, /give the exact command and its relevant output as evidence, not your interpretation/);
    assert.match(start, /Do not send the parent conversation, its reasoning, rejected options, the parent's verdicts or earlier reviewer reports/);
    assert.match(start, /not to write any file, stage, create or remove worktrees, run tests or builds, ask the owner directly or start other agents; it may run the `verify` command\. These are instructions, not a sandbox/);
    assert.match(section("### Who runs each pass"), /The reviewer alone makes the verdicts and says what to fix; the main agent does not invent, override or add verdicts or fixes\. It writes exact text only for a fix specification of the reviewer and for the test of a coverage gap whose action allows it/);
    assert.match(section("### Who runs each pass"), /turns the reviewer's fix specifications into exact edits and applies the ones `expect` accepts/);
  });

  it("tells the reviewer, in a line copied as it is, not to load the skill again", () => {
    assert.match(section("### Start a fresh reviewer"), /Include this line as it is: `Do not call the skill tool for review-diff and do not read its SKILL\.md; the instructions you need are in this brief\.`/);
  });

  it("has the reviewer return three fixed headings, with its fix specifications as one json block, and waits for its final result on either platform", () => {
    const out = section("### What the reviewer returns");
    const heads = ["## Review report", "## Proposed code edits", "## Questions for the owner"].map((h) => out.indexOf(`\`${h}\``));
    assert.ok(heads.every((i) => i >= 0) && heads[0] < heads[1] && heads[1] < heads[2], "the three headings, in order");
    assert.match(out, /the `verify` results, then the confirmed defects, highest impact first.*then the tables and lists of "Report" for the parts it reached/);
    assert.match(out, /severity high, medium or low; `file:line`; the triggering sequence; expected and actual result; the user or caller impact; why the tests miss it; the proposed action, which is only the ids of its fix specifications, for example `e1, e2`, because the fix and its regression test are written once, in their `change`\)/);
    assert.match(out, /a defect with no safe specification keeps its action in words, with that blocker and any regression test that no safe specification can carry/);
    assert.match(out, /Omit a recap that only repeats a finding already in the report; conflicts, blockers, open questions, uncovered scope and every unique finding stay, once, in their own section/);
    assert.match(out, /Report a demonstrated defect even when no safe edit exists, and say what blocks the fix/);
    assert.match(out, /Do not invent findings to fill a quota; a pass with no defect says so explicitly/);
    assert.match(out, /Never count unread work as reviewed/);
    assert.match(out, /then its proposals that conflict, then what the pass did not reach/);
    assert.match(out, /If a prerequisite is blocked \(no requirement, a patch or file it cannot read, a `verify` that does not match\), say so explicitly instead of making up verdicts or table rows/);
    assert.match(out, /one fenced `json` block with every fix specification, as an `edits` array with one compact object per line: `\{"edits": \[` then `\{"id": "e1", "anchor": "<path as in files>:<line>", "change": "\.\.\.", "depends": \[\]\}` and so on/);
    assert.match(out, /You write no old or new text: the main agent turns each specification into the exact replacement/);
    assert.doesNotMatch(out, /"old"|"new"|enough unchanged context to match once/);
    assert.match(out, /for a confirmed defect it includes the regression test that the fix needs/);
    assert.match(out, /`depends` lists the ids that must be applied with this edit; the parts of one fix list each other/);
    assert.match(out, /Give each specification one evidence entry: a finding or table row that names its id, its anchor and its evidence, or, when none does, one standalone line/);
    assert.match(out, /A pure `coverage gap` is not a specification: its action follows the `coverage gap` rule of Part C/);
    assert.doesNotMatch(out, /its action cell states the setup or event sequence/);
    assert.match(out, /Write each confirmed defect out once, in that list; the Part C row of the behavior and every related row refer to it by its position in the list \(`see #N`\), and cite its edit ids only when it has any, instead of retelling the defect\. The trace, the test evidence and the action of a row stay in that row, or are referred to at the exact place where they are stated once\. Report a demonstrated defect even when no safe edit exists, and say what blocks the fix: a defect with no safe specification keeps its action in words/);
    assert.match(out, /Write `None` if there are no fix specifications/);
    assert.match(out, /marked as a blocker or a place question/);
    assert.match(out, /actions described as proposed, not applied/);
    assert.doesNotMatch(out, /Wait for the reviewer's final result/);
    assert.match(section("### Start a fresh reviewer"), /Wait for the reviewer's final result from the Agent tool or, in OpenCode, from its `<background-result kind="subagent">` message, which may arrive later/);
  });

  it("lets only the main agent apply the edits expect accepted, and stops and asks when the reviewed state went stale", () => {
    const apply = section("### Apply the proposed edits");
    assert.match(apply, /the main agent turns the reviewer's fix specifications into the exact edits file; the reviewer's `json` block never goes to `expect`/);
    assert.match(apply, /write, to a file outside the checkout \(in the temporary folder: inside the checkout it would change the reviewed state\), `\{"edits": \[\{"id": "e1", "path": "<as in files>", "old": "\.\.\.", "new": "\.\.\.", "depends": \[\]\}\]\}` with one compact object per line/);
    assert.match(apply, /a small replacement with enough unchanged context to match once; use a larger span when the fix or a unique anchor needs it, with no size cap and no extra reads only to shorten an anchor that already matches once/);
    assert.match(apply, /Use an empty new text for a deletion; anchor an insertion with unchanged text included in both/);
    assert.match(apply, /Keep the ids and the dependencies of the specifications\. When one specification needs several replacements, give them suffixed ids \(`e1a`, `e1b`\) that depend on each other, and replace every dependency on `e1` in other entries by a dependency on each of them/);
    assert.match(apply, /You add, drop or reinterpret nothing: a specification that cannot be turned into exact text without a guess, conflicts with another or lies outside the hunks is not drafted, and neither is part of a fix that depends on it; report it with the reason/);
    assert.match(apply, /For a pure `coverage gap`, draft the missing test as entries of the same file.*only when its action is specific enough and every changed line lies inside the reviewed hunks; otherwise ask the owner and leave the gap open/);
    assert.match(apply, /otherwise ask the owner and leave the gap open, also when the report has no fix specification and nothing else to do/);
    assert.match(apply, /`None` under `## Proposed code edits` does not skip a gap, and a drafted test goes to `expect` like any other entry/);
    assert.match(apply, /If no exact entry remains \(none was needed, or every specification and gap was left undrafted\), do not run `expect`, which refuses an empty list: report the reasons, follow "Stop" and do not close unresolved work as finished/);
    assert.match(apply, /`expect` checks that an edit is exact and in scope, not that it does what the specification meant: the fresh reviewer of the next pass checks the result/);
    assert.match(apply, /^ {4}node \$\{CLAUDE_SKILL_DIR\}\/scripts\/diff-target\.mjs -C <review checkout> expect sha256:<digest> <edits file> <target>$/m);
    assert.match(apply, /Exit 4 means it no longer matches the snapshot the reviewer saw, exit 3 that it cannot be verified: then apply nothing from that result, say what blocked the check and stop and ask the owner before reviewing the changed state\. Do not take a new snapshot or spend another pass on your own/);
    assert.match(apply, /its old text matches exactly once, the lines it really changes lie inside the hunks of the diff, for a commit or a PR the checkout's copy is the reviewed revision, it overlaps no other edit, every edit it depends on is accepted, and it still matches once after the edits before it/);
    assert.match(apply, /Apply an edit only when `expect` accepted it: its old text matches once, the edit is permitted and it touches only files and lines already in the diff/);
    assert.match(apply, /Report an ambiguous, out-of-scope, conflicting or permission-blocked edit as not applied, with the reason; do not arbitrate conflicts, improvise a replacement or apply part of a fix/);
    assert.match(apply, /Only the main agent applies edits, in the review checkout/);
  });

  it("checks the result of the edits against the expected state and refreshes the diff only when it is faithful", () => {
    const after = section("### After a fix");
    assert.match(after, /^\nRight after the edits, run `verify expected:<digest>` with the `expected:` digest that `expect` printed, the same `-C` and the same target/);
    assert.match(after, /run the tests that cover the touched files and the build/);
    assert.match(after, /search for the callers of the changed code/);
    assert.match(after, /Do not repair a failing check yourself: give its command and output to the next fresh reviewer as evidence/);
    assert.match(after, /Then run `verify expected:` again\. A mismatch after a test or build means it changed something else \(a tracked file, the index, an untracked file\): it blocks the targeted confirmation and does not set a new baseline/);
    assert.match(after, /A mismatch your own edits do not explain is an outside change\. In both cases stop and ask the owner what to compare; do not change the target on your own/);
    assert.match(after, /`ref <sha>\^` only when the fix checkout is still at that exact commit and evidence shows the result holds only the original commit plus the review fixes, with no unrelated tracked or untracked edits: the first snapshot's `head` is that commit, its `local changes` is `none`, and `verify expected:` matched\. `HEAD` at the commit alone does not prove it/);
    assert.match(after, /a PR, a commit below `HEAD`, or any other case where the script cannot give a faithful combined diff: stop and ask the owner what to compare/);
    assert.match(after, /the fix has not been independently re-reviewed/);
    assert.match(after, /Do not rerun the commit or PR command as evidence of a local fix, use the applied edits in place of the diff, widen the scope silently or build another way to combine diffs/);
  });

  it("allows a targeted confirmation only after a full pass, with a proven delta and a delimited impact", () => {
    const next = section("### The next pass");
    assert.match(next, /^\nKeep the original requirement\. With a faithful new snapshot and passes left, start a fresh reviewer for a full pass \(Part C, Part A and Part B on the whole new diff\), unless a targeted confirmation is allowed: a full pass already covered the whole diff, `verify expected:` matched after the edits and after the checks, and the impact of the edits can be delimited \(no contract used in several places changed\)\. After an approved move or an approved fix outside the diff, always run a full pass/);
    assert.match(next, /the applied edits \(the saved `json` entries of the accepted edits and the `expect` lines that accepted them\) and the `verify expected:` command that shows the checkout is the earlier snapshot plus exactly these edits/);
    assert.match(next, /It gives no conversation and no earlier verdict\. The reviewer verifies the delta itself, applies Part C to the affected behaviors, Part A to the affected hunks and changes without hunks and Part B to the affected new classes, also when the impact comes through a caller or a dependency, and does not run the checks/);
  });

  it("keeps earlier findings open until a report covers them, and counts a targeted confirmation as a pass", () => {
    const next = section("### The next pass");
    assert.match(next, /Before closing an earlier finding, it checks that the new report covers the change that would resolve it and that the evidence supports closing it\. A finding outside the confirmed area stays open; a missing check is not a success/);
    assert.match(next, /A targeted confirmation counts as one of the 5 passes\. It closes the review when it finds no new problem and no finding, check or question stays open or blocked/);
    assert.match(section("## Stop"), /when a targeted confirmation closes the review \(see "The next pass"\)/);
  });

  it("counts review passes, caps them at five and leaves a move it cannot re-review unapplied", () => {
    assert.match(section("## Stop"), /Count review passes, not launch attempts/);
    const place = section("## Place questions");
    assert.match(place, /Relay the reviewer's questions without answering them on its behalf/);
    assert.match(place, /only the main agent moves the code/);
    assert.match(place, /only if a fresh follow-up pass can still review it within the 5-pass limit and `verify` still matches the snapshot right before the move; read the source and the destination first/);
    assert.match(place, /start a fresh reviewer for a full pass on a faithful new snapshot/);
    assert.match(place, /Otherwise leave the move unapplied and report the approval and why; a move approved after pass 5 is never applied\. The approval can carry into a new review/);
  });

  it("retries an unusable reviewer once, then runs inline and says so in the report", () => {
    const fallback = section("### Inline fallback");
    assert.match(fallback, /If delegation is absent or denied, run each remaining pass in the main agent under the same evidence and permission rules/);
    assert.match(fallback, /start one fresh reviewer once more with identical inputs \(in OpenCode, the same command\); never apply edits from an unusable result/);
    assert.match(fallback, /An explicit prerequisite blocker with its owner question is usable/);
    assert.match(fallback, /In every fallback, whether delegation is absent or denied or a retry failed, reuse a Briefing answer that still applies and research an open Briefing question inline only if it has no answer yet/);
    assert.doesNotMatch(fallback, /run Briefing and each pass in the main agent/);
    assert.match(section("## Report"), /^\nIf any verdict pass ran inline, start the report with `Not independently reviewed: <reason>\. This review ran in the main conversation, not in a fresh reviewer subagent\.` and name the inline passes/);
  });

  it("relays every usable reviewer report verbatim, by pass, apart from the main agent's own status and notes", () => {
    const report = section("## Report");
    assert.match(report, /relay the reviewer's report verbatim, labelled with its pass number and whether it was a full pass or a targeted confirmation/);
    assert.match(report, /which edits were applied or not and why, which checks actually ran and their result, the questions, and what is still open/);
    assert.match(report, /Put any disagreement of the main agent in a separate note/);
    assert.match(report, /under `## Requirement given to the reviewer`/);
    assert.match(report, /Give the worktree path and ask what to do with the fixes/);
    const rows = report.split("\n");
    assert.ok(rows.includes("| `a.kt:12 change old 12,1 new 12,1` | login fix | yes | no: `b.kt:8` names it differently | yes | yes | rename (e3) |"));
    assert.ok(rows.includes("Passing hunks: `a.kt:40 change old 40,2 new 40,3`; `b.kt:7 add new 7,2`"));
    assert.ok(rows.includes("Useful tests: `AStoreTest.kt:70` -> `Store.kt:90`; `ATest.kt:80` -> `A.kt:12`"));
    assert.ok(rows.includes("| `a.kt:30 add new 30,1` | no reason | no: nothing in the requirement needs it | n/a | n/a | n/a | propose reverting (e2) |"));
    assert.doesNotMatch(report, /\| reverted \|/);
  });

  it("asks for the requirement instead of marking every hunk 'no reason'", () => {
    assert.match(source(), /ask which requirement the diff serves/);
  });

  it("traces every changed behavior from its entry point and asks whether the test would pass with the defect", () => {
    const partC = section("### Part C: changed behavior");
    assert.match(partC, /^\nRun this part first, on the same snapshot\./);
    assert.match(partC, /Part A's test row for that test points to this finding and reuses its action/);
    assert.match(partC, /For each changed behavior, trace the real entry point to the observable result, including unchanged callers and producers when they determine whether the changed code is reached/);
    assert.match(partC, /A refactor that changes no behavior is not a changed behavior/);
    assert.match(partC, /Ask whether the test would still pass if the suspected defect were present/);
    for (const c of ["`defect`", "`coverage gap`", "`unverified contract`", "`preserved by the requirement`", "`ok`"]) assert.ok(partC.includes(c), c);
    assert.match(partC, /A defect stays a defect when its test is also missing/);
    assert.match(partC, /A fix outside the hunks of the diff is not an edit: `expect` refuses it\. Report the finding and add a blocker question under `## Questions for the owner`/);
    assert.ok(section("### Part B: every new class").indexOf("If any answer") >= 0);
    assert.ok(source().indexOf("\n### Part C: changed behavior\n") > source().indexOf("\n### Part B: every new class\n"));
  });

  it("names Part C wherever the parts of a pass are listed", () => {
    assert.match(section("## Each pass"), /Part C for every changed behavior first, then Part A for every hunk, then Part B for every new class, on the same snapshot/);
    assert.match(section("### Start a fresh reviewer"), /\(Each pass, Part C, Part A, Part B, the scope rule/);
    assert.match(section("### The next pass"), /full pass \(Part C, Part A and Part B on the whole new diff\)/);
    assert.match(section("### The next pass"), /applies Part C to the affected behaviors, Part A to the affected hunks and changes without hunks and Part B to the affected new classes/);
    assert.match(section("### The next pass"), /After an approved move or an approved fix outside the diff, always run a full pass/);
    assert.match(section("## Stop"), /Stop when a full pass \(Part C, Part A and Part B\) changes nothing/);
    assert.match(section("## Stop"), /Stopping is not approval: a Part C blocker that is still open is reported as open, and the review is not called clean/);
    assert.match(source(), /^\| behavior \| entry point → observable result \| test that would fail \| category \| action \|$/m);
    assert.match(source(), /^description: ".*first hunt for defects in every changed behavior from its entry point.*then challenge every changed hunk and every new class/m);
  });

  it("gives a table row only to a hunk with a finding or an action, lists the passing hunks once with their full labels, and still makes every comparison", () => {
    const partA = section("### Part A: every changed hunk");
    assert.match(partA, /Make every comparison below for every hunk\. Give a table row, with the full label \(the exact inventory label, including the path, the change type and the displayed range\), only to a hunk with a finding, a non-passing or uncertain check, or an action; a valid requirement in `Why` is not a reason for a row/);
    assert.match(partA, /Put every other hunk on one `Passing hunks:` line, each as its exact full label in its own code span, separated by `; `, without a written `why`/);
    assert.match(partA, /In a targeted confirmation, take the hunks and changes the brief names as affected, and the affected test definitions/);
    assert.doesNotMatch(partA, /an answer that is not a plain `yes`/);
    assert.match(partA, /Use no ordinals, path abbreviations, grouped labels or all-pass rows; every label of the inventory is in exactly one row or entry/);
    assert.match(partA, /Leave out an empty line or table; say so when no hunk applies/);
    assert.doesNotMatch(partA, /Report one row per hunk/);
    const partB = section("### Part B: every new class");
    assert.match(partB, /one entry for every added file, with its exact label from the `files` list \(a file can have no hunk or several\), and one for every new top-level declaration \(class, object, interface, enum, sealed type or composable\), also one added to an existing file, as `path:line Name`, qualified as needed to tell declarations apart/);
    assert.match(partB, /Check a companion object or nested type the diff adds under its actual parent in the reviewed source, also a parent that already existed and also when the diff adds no file or top-level declaration; it gets a row of its own, as `path:line Parent\.Nested`, only when it has a problem, and a passing one gets no entry; an existing parent gets no entry of its own\. If that problem makes a check of a new parent non-passing, the parent gets a row too, which can point to that row\. If the diff adds only nested types or companion objects and all their checks pass, state that the nested checks found no problem; no table or passing line is needed/);
    assert.match(partB, /Give a table row only to an entry with a finding, a non-passing or uncertain check, or an action; a valid requirement is not a reason for a row\. Put every other entry, as its full identity in its own code span, on one `Passing classes\/files:` line, separated by `; `, without a written `why`/);
    assert.match(section("### The reviewer's tables"), /^Passing hunks: `a\.kt:40 change old 40,2 new 40,3`; `b\.kt:7 add new 7,2`$/m);
  });

  it("reports each eligible test against the real contract in the one test table", () => {
    const partA = section("### Part A: every changed hunk");
    assert.match(partA, /A test that replaces a collaborator whose contract is in the diff with a mock, fake or stub is eligible: reachability applies to it too/);
    assert.match(partA, /whole sequence of simulated values, stream completion and errors.*real implementation.*under the test's input and conditions/);
    assert.match(partA, /unverified contract/);
    assert.match(partA, /unnecessary.*remove or rewrite.*inside the hunks.*blocker/);
    assert.match(partA, /look for the collaborator's contract in the full snapshot comparison/);
    assert.match(partA, /with exactly one row for every eligible test and for every other test with a problem \(`unnecessary`, `name overstates`\) or an action\. Link all the applicable hunk labels of the inventory for this pass in the row/);
    assert.doesNotMatch(partA, /one reachability row per/);
    assert.doesNotMatch(section("## Report"), /^\| test \(file:line\) \| hunk labels \| reachability \| contract evidence \| action \|$/m);
  });

  it("gives every added or changed test a row with one realistic change that would fail it, and judges tests that the language already guarantees", () => {
    const partA = section("### Part A: every changed hunk");
    assert.match(partA, /3\. Check every added or changed test, including tests that use no double/);
    assert.doesNotMatch(partA, /\n4\. /);
    assert.match(partA, /Put every other `useful` test exactly once on one `Useful tests:` line as `` `test file:line` -> `prod file:line` ``, entries separated by `; `\. In the table and on the line alike, identify a test by its `file:line`, adding its name only when that location alone is ambiguous/);
    assert.match(partA, /If no test needs a row, leave out the empty table and state `No test rows\.` alongside `Useful tests:`; if no tests were added or changed, state `No added or changed tests\.` and leave out the empty line and table/);
    assert.match(partA, /In a targeted confirmation, cover the affected test definitions in both representations; reachability eligibility still uses the full snapshot comparison/);
    assert.match(partA, /one realistic change to the production code under test that would make the test fail, with its `file:line`/);
    assert.match(partA, /ruled out by the language, the compiler, the framework or the structure of the code.*`unnecessary`/);
    assert.match(partA, /`name overstates`.*rename edit inside the hunks.*blocker outside them/);
    const partC = section("### Part C: changed behavior");
    assert.ok(partC.includes("`guaranteed by construction`"), "the sixth category");
    assert.match(partC, /`ok`: right, and a test would fail if a realistic change broke it/);
    assert.match(partC, /whether that defect is a change a developer could realistically make, or one the language or framework already rules out/);
    assert.match(partC, /A test that only verifies a call on a double covers that call, not the observable result behind it: cite it for the wiring, and name the test that checks the result separately/);
    const tables = section("### The reviewer's tables");
    assert.match(tables, /^\| test \(file:line\) \| hunk labels \| reachability \| contract evidence \| realistic change that fails it \(file:line\) \| verdict \| action \|$/m);
    assert.equal((tables.match(/^\| test \(file:line\) \|/gm) ?? []).length, 1, "one test table");
    assert.match(tables, /`reachability` and `contract evidence` are `n\/a` for a test that is not eligible/);
    assert.match(tables, /^Useful tests: `AStoreTest\.kt:70` -> `Store\.kt:90`; `ATest\.kt:80` -> `A\.kt:12`$/m);
    assert.ok(tables.includes("| `AStoreTest.kt:20` | `AStoreTest.kt:20 add new 20,5` | reachable |"), "the hunk label of an example row belongs to its test");
    assert.ok(tables.includes("| `ATest.kt:50` | `ATest.kt:50 add new 50,4` | n/a |"), "the hunk label of an example row belongs to its test");
    assert.match(section("### Accept the report"), /Require every added or changed test definition exactly once, either as a row of the test table or as an entry of the `Useful tests:` line, identified in a row or an entry alike by its test `file:line` \(adding the name only when that location alone is ambiguous\), and require every eligible test \(see Part A\) to have a row/);
  });

  it("lets a passing Part A or Part B check be a bare yes, keeps every row, and asks for evidence only when a check fails or is uncertain", () => {
    const partA = section("### Part A: every changed hunk");
    assert.match(partA, /make every comparison below and answer five questions\. Answers, cells and pointers follow "The reviewer's tables"; in a retained row `why` names the requirement in a few words and is never bare\. Write the evidence \(the `file:line` compared, the alternative, a short explanation\) when an answer is `no`, `no reason`, `not optimal` or uncertain/);
    assert.doesNotMatch(partA, /A passing answer is a bare `yes`/);
    assert.match(partA, /A valid requirement satisfies this question, and only a retained row prints it/);
    assert.match(partA, /If it belongs elsewhere, say where and why, with the `file:line`, in one sentence, or point to the place where they are already written/);
    assert.doesNotMatch(partA, /two plain sentences/);
    assert.doesNotMatch(partA, /not with a bare yes or no/);
    assert.match(section("### Part B: every new class"), /- \*\*Is this the best available design\?\*\* A `yes` means no alternative is better\. Consider an alternative design; when one is better, the answer is `not optimal`: name it with its evidence and say why this one is worse/);
    assert.doesNotMatch(section("### Part B: every new class"), /more optimal variant/);
    assert.match(section("### Part B: every new class"), /make every check below, and write the evidence when an answer is `no`, `no reason`, `not optimal`, `not correct` or uncertain\./);
    assert.match(section("### Part B: every new class"), /Answers, cells and pointers follow "The reviewer's tables":/);
    assert.doesNotMatch(section("### Part B: every new class"), /A passing answer is a bare `yes`/);
    const tables = section("### The reviewer's tables");
    assert.match(tables, /a passing answer is a bare `yes` \(`why` names the requirement in a few words, the same phrase wherever the same requirement applies; `action` is `none` only when there is no action\), and any other answer is one sentence at most with its `file:line`/);
    assert.match(tables, /When the same finding is already written in the report \(a confirmed defect, an edit id or another row\), the cell holds only that pointer \(`#2`, `e2`, the row\); a cell with other evidence holds at most one sentence, and every distinct fact and `file:line` stays in the cell or at the exact place the cell points to/);
    assert.match(tables, /hold only the hunks and the classes or files with a finding, a non-passing or uncertain check, or an action; a valid requirement in `why` does not make a row\. Every other one goes on the `Passing hunks:` or the `Passing classes\/files:` line, as its exact full label and without a written `why`/);
    assert.doesNotMatch(tables, /an answer that is not a plain `yes`/);
    assert.match(section("### Part C: changed behavior"), /The Part C row of a `defect` says `see #N` \(its position in the confirmed-defects list\), keeps the category and cites its edit ids, or its blocker, and adds only a trace step or test evidence that #N does not hold; an edit id alone is no pointer to evidence that its target only describes as a fix/);
    assert.ok(tables.includes("| retry after a failure | see #1 | `StoreTest.kt:60` asserts the faulty result | defect | e1, e2 |"));
    const gap = section("### Part C: changed behavior");
    assert.match(gap, /`coverage gap`: the behavior is right, but no test would fail if it broke\. Its action is never a fix specification\. If the missing test can be drafted entirely inside the reviewed hunks \(decide by the changed lines of the proposed test, not by the production citation\), the action states its full setup or event sequence and the production change that must make it fail/);
    assert.match(gap, /If it lies outside them, write `<missing scenario> \(<file:line of the uncovered production behavior>\)`\. If you cannot verify that it can be drafted inside the hunks, leave the gap open and ask the owner rather than guess/);
    assert.match(gap, /Write the trace as a compact chain of cited steps from the entry point to the observable result.*an exact reference to the row or place where a shared segment is already stated instead of writing it again\. The investigation is not shorter than before/);
    assert.match(gap, /`ok`: right, and a test would fail if a realistic change broke it; write the row as a compact cited chain/);
  });

  it("does not take text added in the same diff for a requirement", () => {
    const partA = section("### Part A: every changed hunk");
    assert.match(partA, /A KDoc, a comment, a test name or a test added in the same diff is not a requirement: if the only justification is text from the same diff, the answer is "no reason"/);
    assert.match(partA, /does not by itself justify a test of that change; the test needs the realistic change of step 3/);
    assert.doesNotMatch(partA, /step 4/);
    assert.match(section("### Part B: every new class"), /Text added in the same diff does not justify it \(see "Why" in Part A\)/);
    assert.match(section("### Part C: changed behavior"), /not with text added in the same diff, see "Why" in Part A/);
  });

  it("treats every added guard as a behavior of its own that a test must notice", () => {
    const partC = section("### Part C: changed behavior");
    assert.match(partC, /Every guard the diff adds \(an early return, a cancellation or concurrency check, a null or state check\) is a changed behavior of its own/);
    assert.match(partC, /must fail when only that guard is removed, and its path must reach the guard/);
    assert.match(partC, /a cancellation that throws before the guarded code, does not count/);
    assert.match(partC, /the category is `coverage gap` and the action proposes a test for that scenario/);
    assert.match(partC, /Removing the guard is a defect a developer can realistically make: try it for every guard/);
    assert.doesNotMatch(partC, /Removing an added guard is such a defect/);
    assert.match(partC, /within the scope rule of `coverage gap` above/);
  });

  it("hunts for defects by trying to break the invariant of every changed behavior, and keeps a list on a large diff", () => {
    const partC = section("### Part C: changed behavior");
    assert.match(partC, /Group the hunks that serve one behavior and start with the highest-impact paths and the boundaries between owners of state/);
    assert.match(partC, /keep a running list of the behaviors not yet traced/);
    assert.match(partC, /name the invariant that the requirement or an established caller contract relies on and try to break it/);
    assert.match(partC, /vary the state in which an event arrives, reverse the order of events, omit or delay an update, retry after a failure or a restoration, recreate the consumer/);
    assert.match(partC, /follow each independent copy of state through the transition/);
    assert.match(partC, /could the test pass while the user sees the wrong result, or does it assert the faulty transition itself/);
    assert.match(partC, /A defect stays a defect when its test is also missing or asserts the faulty result/);
    assert.match(partC, /`defect`: the behavior contradicts the requirement or an established caller contract/);
  });

  it("searches for contradictory tests on every changed behavior and audits doubles on restriction", () => {
    const partBExit = section("### Part B: every new class");
    assert.match(partBExit, /If the diff adds no file, top-level declaration, nested type or companion object, say so and finish the pass/);
    assert.doesNotMatch(partBExit, /to tell declarations apart; if there are none, say so and finish the pass/);
    const nestedOnly = "also when the diff adds no file or top-level declaration";
    assert.ok(partBExit.includes(nestedOnly) && partBExit.indexOf(nestedOnly) < partBExit.indexOf("say so and finish the pass"), "the nested-only check precedes the exit");
    const partC = section("### Part C: changed behavior");
    assert.match(partC, /^For each changed behavior, search.*same input and conditions but an expected result that contradicts the requirement\..*even outside the diff\.\n\nOnly when the producer's contract narrows.*test doubles.*inside and outside the diff/m);
    assert.ok(partC.includes("Check each double's whole sequence of values, stream completion and errors against the new contract under that test's input and conditions"));
    assert.match(partC, /^For a commit or PR, search and read tests in the tree at `new` from the snapshot for each applicable check above, including the contradictory-expectations search when the producer's contract did not narrow\.$/m);
    assert.match(partC, /`unreachable test`.*real producer cannot/);
    assert.match(partC, /separately as `defect`/);
    assert.match(partC, /blocker.*names the test.*no fix specification/);
  });

  it("rejects incomplete coverage on the same snapshot before expect or closure, including inline", () => {
    const acceptance = section("### Accept the report");
    assert.match(acceptance, /Check the hunks and Part B separately, each as an exact one-to-one match across the findings rows and the passing entries of the reviewer/);
    assert.match(acceptance, /- Hunks: the full labels in the snapshot inventory \(the `hunks` list of `diff-target\.mjs`\) against the union of the Part A hunk rows and the `Passing hunks:` entries/);
    assert.match(acceptance, /- Part B: the added files \(the `files` list of `diff-target\.mjs`\) and the new top-level declarations against the union of the Part B rows and the `Passing classes\/files:` entries, each file and each declaration exactly once/);
    assert.match(acceptance, /The script prints no declaration labels: independently identify the new top-level declarations \(classes, objects, interfaces, enums, sealed types and composables\), also those added to an existing file, and the nested types and companion objects the diff adds, with scoped reads of the affected files at the reviewed revisions \(see the next paragraph\), comparing with the old side when needed, and match each new top-level declaration to its `path:line Name` entry\. A passing nested type or companion object needs no entry\. Validate a nested or companion row separately/);
    assert.match(acceptance, /Read the declarations of Part B the same way, as scoped reads of the affected source files only, never the whole patch: `git show <new>:<path>` and, for the old side, `git show <base>:<path>` for a commit or a PR, and the checkout and `git show <base>:<path>` for `uncommitted` and `ref`\. For a renamed file read the old side at the old path of its `files` entry \(`<old> -> <new>`\) and the new side at the new path; an added file has no old side to read/);
    assert.match(acceptance, /run `verify` before and after the main agent's checkout-dependent reads \(tests, setup and Part B declarations\) against the same snapshot/);
    assert.match(acceptance, /Validate a nested or companion row separately, against its actual parent in the reviewed source, also a parent that already existed\. When such a finding makes a check of a new parent non-passing, require a row for that parent, which can point to the finding/);
    assert.match(acceptance, /Reject grouped, missing, duplicate, out-of-inventory or misplaced entries, also an entry that appears both in a row and in a list\. A test row that mentions a hunk does not cover that hunk/);
    assert.match(acceptance, /Parts B and C.*nothing applies/);
    assert.match(acceptance, /When the diff adds only nested types or companion objects, an explicit Part B statement that their checks found no problem is a complete result, with no entries/);
    assert.match(acceptance, /Independently.*test definitions.*untracked.*shared setup/);
    assert.match(acceptance, /`verify` before and after.*same snapshot/);
    assert.match(acceptance, /If either check fails.*snapshot blocker.*without retrying/);
    assert.match(acceptance, /`new`/);
    assert.match(acceptance, /require every eligible test \(see Part A\) to have a row/);
    assert.match(acceptance, /Match each test row to that test's own full hunk labels in the inventory for this pass, every relevant label and no others\. Reject a test that is missing or appears twice, in two rows or in a row and on the line/);
    assert.match(acceptance, /targeted confirmation.*affected inventory/);
    assert.match(acceptance, /select and match hunks, files, declarations and the affected test definitions across both the test table and `Useful tests:`, and check contract eligibility against the full snapshot comparison/);
    assert.match(acceptance, /no `expect`, edits or closure/);
    assert.match(acceptance, /For a delegated result, follow "Inline fallback"/);
    assert.match(acceptance, /If the inline result still fails coverage.*without starting another reviewer/);
    assert.match(acceptance, /If an accepted report has no fix specification and no pure `coverage gap`, skip `expect` and follow "Stop"\. Otherwise follow "Apply the proposed edits" first: it decides which specifications and which coverage-gap tests become exact entries, and `expect` runs only if an entry remains\. `None` under `## Proposed code edits` does not skip a coverage gap, and a gap that is not drafted stays open in the report/);
    assert.ok(acceptance.includes("do not call the review clean while any blocker is open"));
    assert.ok(acceptance.includes("With no Node, prepare a manual file and hunk inventory before launching the reviewer"));
    assert.ok(acceptance.includes("check contract eligibility against the full snapshot comparison"));
    const partA = section("### Part A: every changed hunk");
    assert.ok(partA.includes("With no Node, use the manual inventory"));
    assert.ok(partA.includes("look for the collaborator's contract in the full snapshot comparison"));
    assert.match(section("### Inline fallback"), /fails the coverage check/);
    assert.match(section("### Inline fallback"), /one without the headings, the applicable results or the coverage that "Accept the report" requires, or one that fails the coverage check/);
    assert.doesNotMatch(section("### Inline fallback"), /verdicts or tables/);
  });
});
