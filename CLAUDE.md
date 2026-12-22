@AGENTS.md

## GitHub description

- At every release, after the tag is pushed, correct the repository description on GitHub so that it matches the release: what the plugin does and `Current version: X.Y.Z`. Use `gh repo edit panaalexandrucristian/apana-plugin --description "..."` (at most 350 characters), then read it back with `gh repo view panaalexandrucristian/apana-plugin --json description`.
