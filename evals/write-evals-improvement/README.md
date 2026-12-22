# write-evals: frozen measurement protocol

The owner's near-100% description has no measured denominator. The tracked
trigger eval was not run and tests activation only (`PRIVATE.md`, the
`evals/write-evals-trigger/` entry). Baseline is plugin 0.50.0 at `a6827bc`;
unit-test counts measure regression protection, not the quality of generated
evals.

Run `python3 -B evals/write-evals-improvement/offline.py --skill skills/write-evals`
and `npm run test:write-evals` before skill edits and again after them. Run
`npm test` alone at the end. Use `git archive a6827bc skills/write-evals` for
red checks and common mutations without changing the working tree. The runner
records input digests, environment, numeric errors, denominators, and exclusions.
The fixed cases, rubrics, replies and labels are synthetic. Counts are an exact
census of these fixtures, with no sampling interval.

* **CLI correctness:** correct, incorrect and unsupported assertions are separate.
  Correct new evidence without a legacy discrepancy improves fixture coverage;
  equal support and error is unchanged; a new discrepancy or larger numeric error
  is worse. Broken controls or incomparable evidence mean cannot tell. Interval
  availability, method, width and denominators are measured separately; absence
  is not zero width.
* **Detection:** accept valid alternatives and reject known wrong outputs, keeping
  false passes, false failures, errors and ungraded separate. Additional correct
  decisions without a protected regression improve detection on these fixtures;
  equal outcomes are unchanged; a new false decision is worse. Missing or invalid
  evidence cannot establish improvement.
* **Mutations:** `python3 -B evals/write-evals-improvement/offline.py --skill
  skills/write-evals --mutations`. Edit a scratch copy once per mutation; a kill
  requires the intended assertion to fail with a passing unmutated control.
  Import or setup failures are invalid. More common kills with no losses is
  improved, equal unchanged, loss worse, broken controls cannot tell. Report
  unsupported feature mutations separately and require all applicable new
  mutations killed.
* **Instrument controls:** before any number is reported, `offline.py` feeds its
  own comparison, parsing, attribution and decision code deliberately wrong
  input and requires each to fail (`instrument_controls` in its output, with the
  check count per group). A failed control stops the run with no report. Each
  control is an explicit `raise`, so optimization cannot remove it; `offline.py`
  still refuses to run under `python -O`, where the `assert` statements of the
  code it measures and tests would be removed. It also checks that the commands
  published below take the flags they are shown with. `--mutations` runs skip
  these controls, so run the ordinary measurement first.
* **Statistics:** exact paired coverage at n=30 with gain/loss probabilities
  (0.10, 0), (0.05, 0.05); exact Wilson coverage at n=30 and n=100 for p=0.8
  and 0.95. Repeated-case cells cross n=30 and 100, p=0.8 and 0.95, independent
  or identical repeats, K=4, with 2,000 replicates each. Include an uneven
  eligibility oracle and a bounded repeated paired probe. Seed: 20261219.
  Report coverage, binomial Monte Carlo intervals and mean width. Reject
  conservative coverage below 95% by exact enumeration or if a Bonferroni-adjusted
  one-sided Monte Carlo upper bound is below 95%. Wilson coverage is descriptive.
  Any naive pooled Wilson result is a diagnostic proxy, not the baseline. Compare
  widths only at equal validity, confidence and estimand. Use a paired 95%
  interval on mean width differences and a one-percentage-point tolerance:
  improved below the band, worse above, unchanged wholly inside, otherwise
  cannot tell. No baseline interval means new support, not a measured gain in
  width. Fixed planning example: variance 1/9, delta 0.03, two-sided alpha
  0.05 and power 0.80. Check required n and inverse detectable effect against
  arithmetic; smaller alone is not better.
* **Cost and guidance:** fewer adapter calls at retained validity is better,
  equal is unchanged, more without new usable evidence is worse. Opt-in diagnostic
  calls for distinct evidence are a tradeoff; missing counts mean cannot tell.
  Report timing descriptively. Review each decision card against the cited
  sections: check its required action, expected decision and prohibited shortcut.
  Count a card as covered only if the guidance establishes all three. Record
  partial, missing and contradictory guidance separately. `offline.py` records
  the reviewed text and findings against exact file digests; word matches are
  descriptive only. Re-review changed passages before claiming coverage.
  Check documented flags against the CLI and fields at their actual report paths.
  Additional correct guidance with no losses improves written coverage; equal
  is unchanged, incorrect new advice worse, and ambiguous evidence means cannot
  tell. More than three added lines in `SKILL.md` fails the size budget.

Planned interaction strength (inference): t=3 for K, eligibility and outcome,
and for truth applicability, prediction validity and independent outcome. Each
can affect denominators. The live scorer controls use exhaustive t=4 across
the chosen case-set, grader, rationale-review and case-review states because
all four can affect artifact status. Exhaustive t=2 for the two ordered judge responses,
including adapter error. Report feasible combinations exercised, not structural
coverage. All-perfect before/after counts cannot show improvement.

## Live arm: not run, measured n=0

The three commands, one line each (`offline.py` checks their flags against
`--help`):

```
python3 -B evals/write-evals-improvement/live.py generate --out DIR
python3 -B evals/write-evals-improvement/live.py score --task ID --artifact FILE --confirmed-rationale yes --confirmed-cases yes
python3 -B evals/write-evals-improvement/live.py decide --baseline FILE --candidate FILE --pilot FILE --skill skills/write-evals
```

The three inputs of `decide` are JSONL files that you assemble: `score` prints one
object without the task ID, so copy each object unchanged and add the exact
generated ID in a `task` field. Write one file for the baseline and one for the
candidate (72 rows each), and a third for the pilot (the baseline on the 12
pilot tasks). Each ID appears exactly once in its file, including a missing
artifact, whose row (`cannot tell`) stays.

`generate` writes the paired task prompts and separate review records.
The prompts name the competing values without identifying the correct choice.
The replays and grader test that choice.
The prompts name no command or option of either skill version, so both arms
are graded on the same self-contained task contract.
In each family the correct value is the first-mentioned of the two competing
values in exactly three of the six evaluation variants, and in six of the twelve
pilot tasks, so position carries no information (calculated by the instrument
control, not sampled).
There are 72 evaluation tasks: 12 families by 6 variants, 36 general and 36
new-guidance (calculated, not drawn with replacement). `offline.py` checks that
all seven variants per family, including the pilot, have distinct scenario
signatures and distinct decisive inputs. In `live.py` these inputs are counts,
bounds, trial patterns, booleans and categorical states, or the two routing
values already in the answer slots for structured reply and tool arguments.
The semantic states were checked by hand against the descriptions; no family
relies on prose alone. Signatures exclude wording and identifiers. Controls
reject wording-only changes and check renaming for every generator that accepts
identifiers (held-out leak). Within a family, the ordered correct and competing
answer pair repeats for 38 of 72 evaluation variants and 48 of 84 including
the pilot (measured). Reviewer criteria are identical within each family and
are not part of the signature. The competing answer that the adversarial near
miss needs follows from the prompt alone. A
12-task pilot, the seventh
variant of each family and disjoint from the 72, runs on the baseline only and
is discarded. Use only after owner approval for inference: `openai/gpt-6.2-sol`,
eligible subscription route and quota verified before launch. Planned requests:
12 pilot + 72 baseline + 72 candidate = 156 (calculated), no retries, live judge
or underlying-system calls. Use fresh, tool-disabled single-step sessions and
identical settings. Include only the assigned skill snapshot and prompt; record
provenance and actual request counts. Collect the pristine baseline first. Blind
reviewers to treatment. Score reviewed
JSON artifacts with `live.py score`, which rejects non-finite numbers (`NaN`,
`Infinity`, `-Infinity`), floats and integers that cannot be converted to a finite
float, repeated keys and unpaired surrogates at any depth. No generated
program or command is executed. Require every row to meet the prompt schema and
match its independent label, with coverage for the ordinary valid report, valid
alternative, plausible wrong answer, and malformed evidence.

Review the plan only against the criteria quoted from its prompt in
`review-only.jsonl`. Record independent decisions with `--confirmed-rationale` for the plan and
`--confirmed-cases` for the cases. For the latter, compare **every** submitted
input with the scenario in `review-only.jsonl`. Confirm only if each input
describes that scenario and its expected verdict follows from the scenario and
replay. A ticket ID plus filler, a conflicting scenario, or a label that only
happens to match the grader does not suffice. Use `no` if any row fails,
`unresolved` if review is incomplete, and `yes` only after all rows are confirmed.
No case coverage is credited without confirmation.

A missing or invalid grader leaves replays ungraded. Malformed delivered
artifacts and rejected reviews fail. A missing artifact or an unresolved review
of an otherwise eligible artifact means cannot tell. A missing artifact has no
critical-flag value (null, not false), so it never creates a protected
regression, and `decide` takes a score file that contains it.

Primary endpoint: complete artifacts that meet all essential requirements,
accept correct replays and catch designated defects. Record plan, cases, graders,
valid accepts, designated rejects, false alarms, protected defects, gains/losses,
disagreements, actual calls, interval width and planning n or detectable effect.
Paired 95% by subtracting opposite endpoints of two exact 97.5% Clopper–Pearson
intervals, one each for the gain and loss proportions, over the 72 task pairs.
Inference targets independent task pairs drawn from the frozen challenge mixture,
not deployment traffic. Each pair with an unresolved artifact (cannot tell) in
one or both arms counts as one loss for the lower endpoint and one gain for
the upper endpoint. The same rule applies within each stratum. `decide` prints the combined result, which
decides, and the same evidence (pairs, unresolved pairs, gains and losses
under both counts, interval endpoints, protected task ids) for the general and
the new-guidance stratum, so a regression in one stratum stays visible when
the other one hides it in the combined interval.

* **Improved:** lower endpoint > +10 percentage points and no protected regression.
  At zero losses the exact interval needs 20 or more gains of 72 (calculated by
  `offline.py` from the harness under test).
* **Worse:** upper endpoint < −10 points. A protected regression is reported and
  blocks improved only; one pair alone does not make the candidate worse, and an
  otherwise unchanged result stays unchanged with the regression listed.
* **Practically unchanged:** lower endpoint ≥ −15 points counting each unresolved
  pair as one loss, upper endpoint ≤ +15 points counting each as one gain,
  and resolved baseline outcomes holding both a pass and a fail. Against a
  baseline whose resolved outcomes are all the same the candidate can move only
  one way (it can still lose against all passes or gain against all fails, and
  the report shows it), so a band around zero says little: the decision is
  cannot tell. At zero losses the exact interval stays within the
  margin only up to 4 gains; one gain and one loss gives [-0.0852, +0.0852]
  (calculated, n=72 pairs), so a mixed baseline can be unchanged with losses,
  but most real differences end as cannot tell.
* **Cannot tell:** everything else, including all-perfect ties and a pilot on
  which more than 6 of 12 may have passed. The pilot passes and its unresolved
  artifacts are reported separately; an unresolved artifact counts toward the
  bound only as a possible pass and is never reported as a pass (the suite may
  not discriminate). The pilot does not enter the 72 pairs.

A protected regression is a pair whose baseline artifact rejected every designated
invalid replay and whose candidate artifact accepted at least one; a missing grader
is neither. Fewer calls at retained correctness are better; equal unchanged; more
without correctness gain worse; missing evidence means cannot tell. The separate
trigger eval is unrun and needs owner approval.
