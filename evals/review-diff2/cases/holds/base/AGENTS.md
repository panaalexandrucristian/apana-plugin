# Orders service

- Node 22, ES modules, no dependencies. Run the tests with `npm test`.
- Domain code in `src/stock/` never knows about HTTP. `src/http/` turns domain results into responses.
- State that has two copies (a map and a counter) is changed in one function, so that both change together.
- Tests sit in `test/`, one file per source file, and check results, not calls.
