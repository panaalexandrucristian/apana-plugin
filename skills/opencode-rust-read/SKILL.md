---
name: opencode-rust-read
description: Check, preview, install or verify the matching OpenCode build with in-process Rust read and a TypeScript fallback on macOS ARM64.
---

# OpenCode Rust read

Run `node "${CLAUDE_SKILL_DIR}/scripts/install.mjs" --check` to inspect the installation, or use `--dry-run` to preview. Run without an argument to build and install on request. `opencode-setup` runs these same modes. This supports the npm-global `@opencode/cli` 2.4.4 on macOS ARM64 and requires Git, Bun compatible with upstream's `bun@1.4.4`, Cargo, Rust and the macOS compiler tools for the build.

`--check` reports stock identity and managed files on disk. The supported stock executable must match the published npm ARM64 payload checksum; the version string alone is insufficient. Run `node "${CLAUDE_SKILL_DIR}/scripts/install.mjs" --verify` for a deeper check with the exact stock and managed executables, disposable servers and a local model fixture. A pass proves built-in `read` used Rust in automatic mode and matched stock output in forced TypeScript and automatic fallback modes for the fixture cases. No evidence is saved; rerun after any identity change. Both checks leave the installed state and shared service untouched. The running shared service's backend remains unverified, even after an isolated pass.

The installer prints the absolute launcher path under `${XDG_DATA_HOME:-$HOME/.local/share}/apana/opencode-rust-read/bin`. When all active sessions are finished, run that absolute launcher with `service restart`. The currently running daemon keeps its old backend until this step. The launcher uses OpenCode's regular shared service and existing data. Prepend the launcher's directory to PATH in your shell if you want future launches to use the managed build even after the daemon stops. OpenCode clients explicitly attached to another server use that server's backend.

On the server, `OPENCODE_READ_BACKEND=ts` selects the original TypeScript backend; `rust` requires the Rust library, and `auto` (default) falls back to TypeScript if the library cannot load. Set the override in the environment that launches the server, not merely a client attached to it.

Rust drives the regular file-read sequence, numbers text lines for model output, and scans LF bytes in process. The pinned release still owns authorization, file access and routing, paging policy, skill URIs, and the output envelope.

To roll back, remove the launcher directory from PATH and explicitly run the npm-installed OpenCode command with `service restart` once active sessions finish. The installer never restarts a service. If npm changes the stock version or binary, the launcher selects stock and reports the mismatch. Rerun the check to see whether the current skill supports reapplying.
