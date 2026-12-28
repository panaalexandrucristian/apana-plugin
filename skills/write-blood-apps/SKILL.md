---
name: write-blood-apps
description: Loads a working manual for Anomaly's Blood language. Use when asked to learn Blood ("învață limbajul Blood") or to write, change, debug, or build `.blood` code, `package.blood`, or `workspace.blood`.
---

# Write applications in Blood

This manual covers [Anomaly Blood](https://github.com/anomalyco/blood). The syntax, code and bundled references are for **Blood 0.0.25**. Resolve the paths below from `${CLAUDE_SKILL_DIR}`.

- **Invoked without an application task or question:** Load this manual as working context for the current session. Acknowledge readiness briefly; stop there. This invocation does not create files, run commands, install anything, or start an exercise.
- **Asked to write or change an app:** Use the steps below on the actual task. Read the relevant application and language references before using unfamiliar APIs. An explicitly requested example or tutorial can use the runnable code below.
- **Asked a question:** Use the relevant section and version-matched reference to answer. Use a focused compiler probe only when needed to settle a technical detail.

## 1. Select the compiler and set up the project

1. **Existing project:** Read `workspace.blood` if it is a workspace, otherwise `package.blood`. Keep its `toolchain: "X.Y.Z"` pin and `package.lock`. Inspect `git status` and existing entry points. Use a compiler matching the pin: look on `PATH` and in `~/.blood/toolchains/vX.Y.Z/`. `blood --version` identifies the invoked binary; set `BLOOD_TOOLCHAIN_AUTO=0` for project commands to avoid an implicit download. Use the same version for syntax, `std`, dependencies, and builds.
2. **New project:** Run `blood new labels` (or `--lib` for a library, `--workspace` for a multi-package workspace). An application consists of `package.blood` and one or more `.blood` files, each in a namespace. The entry is a public zero-argument `main` returning `()` or a `u8` exit status. Pin `0.0.25` for the worked example or the selected release for a new app. Verify the supported host, linker and target in the [build targets guide](references/v0.0.25/docs/targets.md).
3. **If the compiler is missing:** For implementation work, use the [official release](https://github.com/anomalyco/blood/releases) matching the pin. Inspect the installer at the matching source tag. On macOS/Linux, a disposable installation can use `HOME="$scratch/home" sh ./install.sh --root "$scratch/home/.blood" --version "$version" --no-default`; invoke `"$scratch/home/.blood/toolchains/v$version/blood"` with the same `HOME`. Keep an overridden `XDG_CACHE_HOME` absolute and outside the app checkout. On Windows see the matching [Windows bootstrap](references/v0.0.25/docs/windows-bootstrap.md). If a compiler or target is unavailable, use matching docs and report which checks could not run.

Discover exact API signatures in the app directory: `blood guide <topic>`, `blood guide std`, `blood show --docs <symbol>` (plain `blood show` for fields and variants), `blood map --sig 'namespace.*'` (use quotes to avoid shell expansion). CLI syntax comes from `blood <verb> --help`. Use the bundled docs offline for `0.0.25`; for another version use `blood guide` from that toolchain or its tagged source. Blood is pre-alpha and APIs can change between releases.

## 2. Know the language before writing

| Area | How Blood works |
|---|---|
| Files and names | `namespace app.feature` scopes declarations to the next namespace or EOF. No imports: write `std.sys.Stdio`, `other.fn_name`, or bare prelude names such as `Vec`, `Option`, `Result`, `Map`. Use `pub` for the API, `priv` for implementation details. Use `//` or `///`, one statement per line, and no trailing semicolons. |
| Values and control flow | `let` locals can be reassigned; no `let mut`. Annotate ambiguous numeric literals and collection types, e.g. `let items: Vec<Item> = []`. `[T; N]` is an array, `[T]` a borrowed slice. Use `if`, `match`, `for i in 0..n`, `for x in xs`, `while`, or `loop (i: u64 = 0) { ... continue(i + 1) }`. `if` and `match` are expressions; `match` must be exhaustive. |
| Data and abstraction | Structs can have defaults, shorthand fields (`Item { name }`), and methods (`fn Item.label(item: Item) -> str`). Model variants with `enum`; use `.Some(x)`, `.None`, `.Ok(x)`, `.Err(e)`, `if x is .Some(v)`, or `let .Some(v) = x else { return }`. Use generic bounds `T: Trait`, `@derive(Copy, Eq, Show)` where appropriate, and inline closures such as `xs.filter { x => x.active }`. Capturing closures go directly to calls; stored `fn(T) -> U` values cannot capture. |
| Ownership | `x: T` borrows to read; `mut x: T` borrows exclusively; `move x: T` consumes. Mirror `mut`/`move` at free-function call sites; dot calls infer a `mut` receiver. `for x in mut xs` edits in place; `for x in move xs` consumes a vector. `view T`, `v[i]` on non-`Copy` elements and text slices borrow storage; views must not outlive owners. Use `.clone()` when you need an independent copy. Consume or close a linear resource once; put `defer` next to acquisition. |
| Services | `fn f(x: T) -> U needs { S } fails { E }` puts the return type first. `needs` names **services**, interfaces passed to the function; a `layer` implements a service and may hold state. Wire layers at a boundary with `provide { Layer } { ... }`. `main` can use default host layers for services it declares, or explicitly provide replacements. Tests supply their own layers. Keep domain logic pure when it does not need I/O. |
| Errors | `fails { E }` names checked error types. `fail Error { ... }` raises an error and `?` propagates it. Catch with `try { ... } catch { Error { .. } => ... }`; list enum **variants** rather than destructuring the enum as a struct. Use `??` only when a fallback is valid; for `Option` it supplies a value for `.None`. `defer` runs on structured exits, including failures; `errdefer` runs only on failure. Traps such as out-of-bounds indexing and integer overflow are not recoverable typed failures and skip cleanup. |
| Text, bytes and JSON | Use `"$name"` or `"${item.name}"`, `.push()` to append, and `.len()` for byte length. Text slices must land on UTF-8 boundaries. Use `std.bytes.Bytes` for incremental binary I/O and `.to_str()?` to validate text. Use `@derive(std.Json)` and `std.json.decode<T>(s)?` / `std.json.encode(value)` for typed JSON. For dynamic data, inspect `std.json.Value` or `std.json.Cursor` signatures. |

Use `.get_view(i)` for optional borrowing rather than unchecked indexing at input boundaries; `.get(i)?` fails when absent and clones when present. Check integer ranges before narrowing with `.to_u8()` etc.; integer conversions can wrap. For exact syntax and diagnostic names, see [language](references/v0.0.25/docs/guide/language.md), [ownership](references/v0.0.25/docs/guide/ownership.md), [effects](references/v0.0.25/docs/guide/effects.md), [bytes](references/v0.0.25/docs/guide/bytes.md), and [traps](references/v0.0.25/docs/guide/traps.md). The [stdlib signature card](references/v0.0.25/std.txt) covers strings, collections, I/O, JSON and paths.

## 3. Build the actual application

Write the data types and one complete behavior first: input boundary → domain operation → output boundary. Parse and validate input before doing I/O that changes state. Give the boundary a typed error or an observable error response. Test the domain directly; test the boundary with an in-memory layer or loopback where available.

| Application | Starting point and reference |
|---|---|
| CLI, JSON or files | `std.os.args()` (argument zero is the first user argument), `std.sys.Env`, `std.sys.Fs`, and `std.sys.Stdio`. For typed commands and options see the release's [`std/cli/`](https://github.com/anomalyco/blood/tree/v0.0.25/std/cli). Return a meaningful `u8` code from `main`, write data to stdout, and send diagnostics to stderr. See the worked CLI below and the [checklist app](examples/checklist/main.blood) with its [manifest](examples/checklist/package.blood) for typed JSON, UTF-8, files, and `MemFs`/`Stdio.Capture`. |
| HTTP client or server | Read [HTTP](references/v0.0.25/pkg/http/README.md) for complete samples and manifest wiring. A client helper needs `http.Client`; provide a live layer at `main` and `http.Client.Stub` in tests. For servers, declare a service with `@derive(http.Api)` and route annotations, implement its layer, provide the generated `.Http.App`, and call `http.serve`. Test route/status/body with `http.Call.Loopback`. Bound request sizes and deadlines, and keep user input on recoverable paths. The release's TLS and crypto are unaudited; its docs exclude them from production use. |
| Database app | Read [SQL](references/v0.0.25/pkg/sql/README.md) and the [SQLite](references/v0.0.25/pkg/sql/sqlite/README.md) or [PostgreSQL](references/v0.0.25/pkg/sql/pg/README.md) adapter. A repository function needs `sql.Db` and can fail with `sql.Error`. Use `@derive(sql.Row)` and `sql"..."` with interpolated **bound values**. Choose the database layer at the entry point; use `sql.sqlite.Memory` for tests. Use migrations for schema changes and a transaction when writes must succeed or fail together. |
| Terminal app | Read the [TUI guide](references/v0.0.25/docs/guide/ui.md#terminal-uis) and [TUI package](references/v0.0.25/pkg/tui/README.md). Use `tui.View<Msg>` to render state, update it on messages, and let `tui.Runtime` drive input/rendering. Test with `tui.TestApp`; render external strings with `text_untrusted`. |
| Desktop, mobile or web UI | Read [Native UI and Terminal UI](references/v0.0.25/docs/guide/ui.md), [Native UI](references/v0.0.25/pkg/ui/README.md), and [build targets](references/v0.0.25/docs/targets.md). Start with `ui.app.run` for desktop; use the documented platform host for mobile/web. Keep state, `draw`, and message updates separate; use stable keys for controls and headless tests where possible. Platform SDKs, app wrappers and linking differ by target. |
| Library, foreign code or parallel work | Scaffold a library with `blood new name --lib`. See [FFI](references/v0.0.25/docs/guide/ffi.md) for `extern service`, `@export`, ABI, library builds and Wasm; [concurrency](references/v0.0.25/docs/guide/concurrency.md) for scoped tasks, channels, cancellation and ownership across tasks. |

**Dependencies:** See [packages, manifests and capabilities](references/v0.0.25/docs/guide/packages.md) and the [first-party package index](references/v0.0.25/pkg/README.md). `blood pkg add NAME` adds a first-party package from the compiler's release tag (`source: .Blood`); local workspace packages and pinned Git sources also work. If it reports `authority approval required`, it has left the manifest unchanged. Review the printed `Dep`/`Grant` declarations, apply the needed ones, then run `blood pkg lock`. A direct dependency gets its permissions on `Dep`, so don't also grant it through another package. Transitive `grants` go in `workspace.blood` or the standalone `package.blood`. Keep `package.lock` with the project. For a package outside this manual, open its README and examples at the matching tag and inspect installed signatures before calling it.

## 4. Worked example: scaffold to executable

This is a reference for a real task or an explicitly requested tutorial. Run `blood new labels`, enter that folder, and replace the generated files with:

`package.blood`:

```blood
Package {
    name: "labels"
    entry: "labels.main"
    toolchain: "0.0.25"
    caps: [.Env, .Stdio]
}
```

`main.blood`:

```blood
namespace labels

priv fn label(name: str) -> str {
    "Name: ${name.trim()}\n"
}

pub fn main() -> u8 needs { std.sys.Env, std.sys.Stdio } {
    let args = std.os.args()
    if args.len() != 1 {
        std.sys.Stdio.eprintln("Usage: labels NAME")
        return 2
    }

    try {
        std.sys.Stdio.write_out(label(args[0]))?
        0
    } catch {
        std.sys.IoError { .. } => {
            std.sys.Stdio.eprintln("labels: could not write to stdout")
            1
        },
    }
}

test "trims the name" {
    assert label(" Ada ") == "Name: Ada\n"
}
```

```sh
blood test --engine native
blood check
blood lint
blood build -o ./labels
./labels ' Ada '  # stdout: Name: Ada; exit 0
./labels         # stderr: Usage: labels NAME; exit 2
```

## 5. Verify the result

- Iterate with `blood test`; use `blood test --engine native` for host-backed tests and `--engine vm` for supported VM cases such as tape/fiber tests. `test` may only inspect what selected tests reach; confirm the selected tests actually ran (zero matches exits `2`). Use the [testing guide](references/v0.0.25/docs/guide/testing.md) for `provide` doubles, fixtures, and test selection.
- Finish with `blood check` and `blood lint`. `check`, `test`, and `build` sync source into the Blood store. If diagnostics cascade, fix the first source error, then rerun the smallest check. Diagnose `service_wiring`/`missing_provider` separately from manifest capability errors.
- Use `blood run [ENTRY] -- ARGS` during development. For delivery, compile with `blood build [ENTRY] -o OUTPUT` (add `--target` where needed). Run the built artifact through its normal entry point with valid input and a relevant failure case. Check exit status, stdout/stderr, or the observable HTTP, database, or UI result. A cross-build is not a runtime test. For a library, test the supported caller or consumer instead.
- Report the compiler version, target, behavior that was exercised, and verification limits. For further work see the [release reference index](references/v0.0.25/README.md) for style, troubleshooting, upgrades and performance.
