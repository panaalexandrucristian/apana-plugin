# Eval plan: web UI in the managed Rust read build (extraction variant)

Sections 1-8 were filled before the variant existed (section 1 "Version" and the last paragraph of "Run it" were updated after). Sections 9-13 hold the runs of 2026-12-23. The cases, the graders, the adapter and the decision rule were not changed after the variant was built.

## Run it

From the root of the checkout that has the variant (macOS ARM64, npm-global `@opencode/cli`). The build needs network, Bun and Cargo.

```sh
D=$(mktemp -d)
node evals/rust-read-web-ui/build-candidate.mjs skills/opencode-rust-read/scripts/install.mjs "$D" &&
python3 -B skills/write-evals/scripts/eval_harness.py run --cases evals/rust-read-web-ui/cases.jsonl \
  --system "node evals/rust-read-web-ui/adapter.mjs --candidate $(cat "$D/binary")" --timeout 900 --out evals/rust-read-web-ui/runs/variant
rm -rf "$D"
```

`build-candidate.mjs` exits 1 when the installer fails or reuses the seeded build, and the harness then does not start. `--out` must be new or empty. Graders only:

```sh
python3 -B skills/write-evals/scripts/eval_harness.py check-graders --cases evals/rust-read-web-ui/cases.jsonl \
  --examples evals/rust-read-web-ui/grader-examples.jsonl --out evals/rust-read-web-ui/runs/graders
```

`runs/` is git-ignored: the harness writes local paths into it.

Once this machine's managed build has the web UI, the installer reuses it for the same release and `build-candidate.mjs` exits 1. To re-check that build, skip the script and pass it straight to the adapter: `--candidate ~/.local/share/apana/opencode-rust-read/builds/<key>/opencode`, with `<key>` from the `selected` file there. For a new OpenCode release the block above works as written.

## 1. System under test

- Component: the OpenCode binary that `skills/opencode-rust-read/scripts/install.mjs` builds, under the extraction variant (the web files are taken out of the stock binary and given to the build through `OPENCODE_WEB_DIR`, in place of `--skip-web-ui`).
- Version: written before the variant existed, against branch `fix/rust-read-web-bundle` (uncommitted, 0.54.1) and stock `@opencode/cli` 2.6.7. The variant was implemented on that branch on 2026-12-23.
- Model: none.
- Tools and state: `opencode serve` on 127.0.0.1 under a loopback-only `sandbox-exec` profile with a fresh `HOME`; the installer's differential probe `smoke.mjs`.
- Adapter: `node evals/rust-read-web-ui/adapter.mjs --candidate <binary> [--stock <binary>]`.
- Deterministic: expected yes; one trial per case.

## 2. Intended behaviour

The managed build serves the same web UI as the stock binary, leaves the API's authentication as it is, and keeps the Rust read.

## 3. Objective

Decide whether the extraction variant may replace `--skip-web-ui`. The same set is the regression check for later OpenCode releases.

## 4. Decision rule (fixed before running)

Ship only if `build-candidate.mjs` exits 0 and the run has 16/16 `pass`, with 0 `fail`, `execution_error`, `grading_error` and `ungraded`. Every case is a hard requirement of a deterministic system, so no share below all is acceptable.

## 5. Cases

- Sources: written from the owner's requirement ("add the web interface to the Rust build"); expected statuses measured on stock 2.6.7 and on the headless managed build. No personal data.
- File: `cases.jsonl`, sha256 `951662cb93a262b6224589bb0e4654218da466cd28db74ffd39f77eec0f3230a`.
- 16 cases: normal 7, edge 6, adversarial 3. No trigger decision, no dev/test split.
- Labels: all `confirmed` in the sense that the expectation is what the stock binary does (or the Rust probe says). The owner has not reviewed the cases one by one.

## 6. Graders

All code checks. "parity" and "sweep" are `checks.mjs`.

| Requirement | Cases | Check | Known-invalid example |
|---|---|---|---|
| Pages and assets as on stock, with their headers | `web-home`, `web-app-js`, `web-wasm-brotli`, `web-deep-link`, `web-unknown-path`, `web-traversal` | status, parity | headless output; other page, missing CSP, uncompressed wasm |
| Every file of the archive, plain and brotli | `web-all-files`, `web-all-files-brotli` | sweep | headless output; one wrong file, 4-file extractor, broken measurement, no brotli |
| 404 for a missing asset, 405 for POST, 304 revalidation | `web-missing-asset`, `web-wrong-method`, `web-revalidate` | status, parity | headless output; HTML for a missing asset, ignored ETag |
| API behaves as before | `api-with-password`, `api-without-password`, `api-double-slash` | status, parity | constructed only: open API, other data |
| Rust read still works | `rust-self-test`, `rust-read-differential` | contains, exit, version | stock output; other version, no native calls |

`check-graders`: 43 examples (16 valid, 27 invalid), 0 defects, 0 check errors, 0 incomplete, every case has a known-valid and a known-invalid example. Valid examples are real outputs of stock (web, API) or of the headless build (Rust).

## 7. Judge

Not applicable: no judge check, no pairwise judging.

## 8. Run settings

- 1 trial per case, timeout 900 s, all cases.
- Isolation: every server starts in a fresh temporary `HOME` and reaches only loopback. The build goes into a temporary data home seeded with a copy of the machine's managed build; the real one is only read.
- Model calls: 0. No account or billing involved.
- Adapter and `command` checks run by hand before `check-graders`: yes.

## 9. Results

2026-12-23, macOS ARM64, stock `@opencode/cli` 2.6.7, one run each, from `summary.json`:

| Candidate | pass | fail | error / ungraded | pass rate, 95% Wilson | failed cases |
|---|---|---|---|---|---|
| **variant** (web UI from stock) | **16/16** | 0/16 | 0 | 1.000 [0.806, 1.000] | none |
| control: stock 2.6.7 | 14/16 | 2/16 | 0 | 0.875 [0.640, 0.965] | the 2 Rust cases |
| control: headless managed build | 6/16 | 10/16 | 0 | 0.375 [0.185, 0.614] | the 10 web cases |

`trials_note`: "Each case ran 1 trial. For a nondeterministic system one trial is one sample per case, so a case's pass or fail is not a reliable per-case pass rate. Aggregates count 16 cases with 1 trial each." Judge: `NOT_USED`.

Variant, measured (n=1):

- `build-candidate.mjs`: exit 0 after 142 s, seeded with the headless build `c334a1b55e28`, which the installer did not reuse; the real selection was unchanged.
- Web sweep: 286/286 files identical to the stock archive, plain and brotli; 286 replies compressed by both binaries.
- `rust-read-differential`: exit 0, 6 read outcomes in each of stock, automatic Rust, forced Rust, forced TypeScript and unavailable library.
- Against the headless control: 10 cases changed from fail to pass, none from pass to fail.
- Binary size: 236,463,618 bytes (headless 215,840,130; stock 234,697,600).

Second run of the variant the same day, same installer (sha256 `1ba7839013424728…`), on the final tree: `build-candidate.mjs` exit 0 after 206 s, 16/16 `pass`, 0 errors and ungraded, binary 236,463,618 bytes, real selection unchanged; `check-graders` found 0 grader defects on 43 examples.

Control with the headless installer of 0.54.0-to-be: `build-candidate.mjs` exit 1, "the installer reused the seeded build", real selection unchanged.

## 10. Decision

**Ship**, by the rule of section 4: `build-candidate.mjs` exit 0 and 16/16 `pass`, with 0 `fail`, `execution_error`, `grading_error` and `ungraded`. The rule says nothing about section 12.

## 11. Failure review

| Cases | Outcome | Cause | Action |
|---|---|---|---|
| none on the variant | | | |
| 10 web cases on the headless build | fail | no web UI: 404 where stock answers | none, this is the control |
| 2 Rust cases on stock | fail | no Rust read in stock | none, this is the control |

`web-missing-asset`, `api-with-password`, `api-without-password` and `api-double-slash` pass on both controls: they guard against a regression and do not tell the two builds apart.

## 12. Limitations

- HTTP parity only. No browser opens the app and no TUI is started.
- The installer's refusal of an unreadable or unsafe web archive is not covered here (it only accepts the official stock payload, so it cannot be fed another one from outside). Unit tests in `skills/opencode-rust-read/scripts/test/install.test.mjs` cover it.
- The adapter reads the stock archive with its own parser of an internal OpenCode format, and the installer finds the archive the same way: a misreading could be common to both. A changed format is an `execution_error`, not a pass. A file absent from the archive index cannot be discovered over HTTP; the floor of 200 files (2.6.7 has 286) and four required names bound that.
- Binary size is not checked.
- macOS ARM64, one OpenCode release, one run.

## 13. Changes for the next run

At the next OpenCode release, run the block above again.
