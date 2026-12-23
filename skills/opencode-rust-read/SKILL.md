---
name: opencode-rust-read
description: Check, preview, install or verify a managed OpenCode build with in-process Rust read and a TypeScript fallback on macOS ARM64, based on the npm-global @opencode/cli release on PATH.
---

# OpenCode Rust read

Run `node "${CLAUDE_SKILL_DIR}/scripts/install.mjs" --check` to inspect the installation, or `--dry-run` to preview. Run without an argument to build and install on request. `opencode-setup` runs these same modes. On macOS ARM64, the installer attempts to build and certify the release of the first `opencode` executable on PATH after excluding the managed launcher. That executable must come from an npm-global `@opencode/cli X.Y.Z` install. The build needs Git, Bun compatible with that release's upstream, Cargo, Rust and the macOS compiler tools.

The managed build carries the same web UI as the stock binary. Upstream builds that UI from a separate project that needs PowerShell, so the installer takes the files out of the stock executable (the one checked against the npm payload below), gives them to the build through `OPENCODE_WEB_DIR`, and refuses a build whose embedded files differ. It reads an internal OpenCode archive format: a release that changes it stops the install at the `web` step, with nothing published.

Provenance, checked at install time (network used only there):
- The installed `package.json` must be `@opencode/cli X.Y.Z` with `optionalDependencies["@opencode/cli-darwin-arm64"]` at the same version, and the executable must be `bin/opencode.exe` of that package.
- The registry metadata of `@opencode/cli-darwin-arm64@X.Y.Z` must be darwin/arm64 and its tarball must come from `https://registry.npmjs.org`. The tarball SHA-512 must match `dist.integrity`. Its `package/bin/opencode` member must have the same SHA-256 as the installed executable.
- The upstream tag `refs/tags/vX.Y.Z` in `github.com/anomalyco/opencode` must exist exactly once. The commit it resolves to is recorded and the build uses that commit. No other release is ever substituted.

Compatibility is checked before publication: the patch `assets/read-backend.patch` must apply to the discovered commit, the build must compile, and the isolated differential (`scripts/smoke.mjs`) must pass. The differential compares normalized model-visible built-in `read` results for its fixtures on stock JavaScript and on the managed build in forced TypeScript, forced Rust, automatic Rust, and automatic fallback modes. It checks native symbol traces in the Rust modes and their absence in the other modes. Version equality and patch applicability alone do not establish compatibility, and the differential covers only its fixtures.

After the differential passes, the installer rechecks stock identity and provenance before publishing. A failure before publication leaves the launcher, runtime, selection and existing artifacts untouched. The artifact key includes the build recipe, release, commit, patch, platform, tool versions and payload integrity. Selection records written before provenance was recorded must be recertified by reinstalling.

`--check` reports stock identity and managed files on disk, with no network. If the compatibility probe changes, `--check` reports that an update is needed. Rerun the installer to recertify the build with the new probe; it can reuse an intact cached build and updates the recorded probe digest only after the comparison passes. `--verify` can run the new probe on the installed selection without repeating the registry or tag checks or writing a new selection. The running shared service's backend remains unverified, even after an isolated pass.

The installer prints the absolute launcher path under `${XDG_DATA_HOME:-$HOME/.local/share}/apana/opencode-rust-read/bin`. When all active sessions are finished, run that absolute launcher with `service restart`. The currently running daemon keeps its old backend until this step. The launcher uses OpenCode's regular shared service and existing data. Prepend the launcher's directory to PATH in your shell if you want future launches to use the managed build even after the daemon stops. OpenCode clients explicitly attached to another server use that server's backend. `--resolve`, which the launcher calls, is offline: it accepts the managed build only if the current stock identity and the artifact checksum still match, and otherwise uses stock.

On the server, `OPENCODE_READ_BACKEND=ts` selects the original TypeScript backend; `rust` requires the Rust library, and `auto` (default) falls back to TypeScript if the library cannot load. Set the override in the environment that launches the server, not merely a client attached to it.

Rust drives the regular file-read sequence, numbers text lines for model output, and scans LF bytes in process. The selected upstream release still owns authorization, file access and routing, paging policy, skill URIs, and the output envelope.

To roll back, remove the launcher directory from PATH and explicitly run the npm-installed OpenCode command with `service restart` once active sessions finish. The installer never restarts a service. If npm changes the stock version or binary, the launcher selects stock and reports the mismatch. Rerun `--check` to inspect the new stock identity, then run the installer to attempt certification.
