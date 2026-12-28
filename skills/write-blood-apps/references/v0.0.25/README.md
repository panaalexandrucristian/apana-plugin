# Blood 0.0.25 reference

These are unmodified excerpts of the [Anomaly Blood v0.0.25 source tree](https://github.com/anomalyco/blood/tree/427981f4d5a53da52eaa1f70b75170bd23c2de46), with the original [MIT license](LICENSE). `std.txt` is the output of `blood guide std` from that release. The paths match upstream. If a link in an excerpt points to a file outside this selection, open the same path in the linked source tree.

| What you need | Read |
|---|---|
| Syntax and semantics | [Language](docs/guide/language.md), [ownership](docs/guide/ownership.md), [services and errors](docs/guide/effects.md), [guide examples](docs/guide/examples.blood) |
| Standard library and data | [Signature card](std.txt), [bytes and UTF-8](docs/guide/bytes.md), [first-party package index](pkg/README.md) |
| Dependencies and builds | [Packages and toolchain pins](docs/guide/packages.md), [targets](docs/targets.md), [build defaults](docs/blood-defaults.md), [Windows bootstrap](docs/windows-bootstrap.md) |
| HTTP and databases | [HTTP](pkg/http/README.md), [SQL](pkg/sql/README.md), [SQLite adapter](pkg/sql/sqlite/README.md), [SQLite engine](pkg/bsqlite/README.md), [PostgreSQL adapter](pkg/sql/pg/README.md) |
| Interfaces | [Native and terminal UI guide](docs/guide/ui.md), [native UI package](pkg/ui/README.md), [TUI package](pkg/tui/README.md), [TUI conventions](pkg/tui/INTERFACE.md) |
| Tests and diagnostics | [Testing](docs/guide/testing.md), [traps and compiler diagnostics](docs/guide/traps.md), [performance](docs/guide/perf.md) |
| Interop and maintenance | [FFI](docs/guide/ffi.md), [concurrency](docs/guide/concurrency.md), [style](docs/guide/style.md), [naming](docs/guide/naming.md), [upgrading](docs/guide/upgrading.md) |
