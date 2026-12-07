# plugins/

Sibling Hivekeep plugins live here, one folder per plugin.

## Important constraint

Hivekeep's **Install from Git URL** flow clones a repository and reads
`plugin.json` **from the repository root** (`installFromGit` in
`src/server/services/plugins.ts`). It does not scan subdirectories. So:

- The **root of this repository is the `hivekeep-froggy` plugin** and is what a
  Git URL install gets.
- A plugin in `plugins/<name>/` is **not** installed by that same Git URL. To
  ship it, either:
  1. publish it to npm (tag `hivekeep-plugin`) and install it from the
     marketplace, or
  2. move it to its own repository whose root is the plugin, and use the Git
     URL install there.

This monorepo (`workspaces: ["plugins/*"]` in the root `package.json`) keeps
all of them developed and versioned together while allowing independent npm
publication.

## Adding a plugin

1. Copy `templates/plugin/` to `plugins/<your-plugin>/`.
2. Replace the placeholders in `plugin.json`, `package.json` and `index.ts`.
3. `bun install` at the repo root, then `bun test` / `bunx tsc --noEmit`.
4. Publish with `npm publish --workspace plugins/<your-plugin>` when ready.

Keep each plugin self-contained: its own tools, its own tests, and a README.
Shared skill texts can be copied from the root `skills/` directory (a plugin
installed from its own repo cannot read files outside its package).
