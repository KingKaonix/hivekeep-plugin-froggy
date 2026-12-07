# hivekeep-froggy

Multi-agent orchestration, durable project memory, and general-purpose tools for
[Hivekeep](https://github.com/MarlBurroW/hivekeep), guided by Extreme Programming.

This is a port of [opencode-froggy](https://github.com/smartfrog/opencode-froggy)
(MIT) from the OpenCode plugin API to the Hivekeep plugin SDK. The memory model,
the coordination loop and the bundled XP guidance are preserved; the parts that
depend on OpenCode-only concepts are documented in
[Not ported](#not-ported) instead of being silently dropped.

The repository is also the home for future Froggy plugins and skills. See
[Repository layout](#repository-layout).

## Install

Hivekeep installs plugins one of three ways (Settings → Plugins):

| Method | How | What it needs |
| --- | --- | --- |
| **Git URL** | Settings → Plugins → Install from URL → paste `https://github.com/<you>/hivekeep-froggy` | `plugin.json` at the **repository root**; HTTPS/HTTP URL |
| **npm** | Publish the package (keyword `hivekeep-plugin`) and install it from the marketplace | `plugin.json` inside the published package |
| **Manual** | Copy this folder to `<hivekeep>/plugins/hivekeep-froggy/` | Local access to the server |

The Git URL flow clones the repo with `git clone --depth 1` and reads
`plugin.json` from the root. That is why the root of this repository *is* the
`hivekeep-froggy` plugin.

After installing, enable the plugin globally, then enable the tools each Agent
should see in **Settings → Agents → Tools** (plugin tools are opt-in).

## Repository layout

```
.                       ← the hivekeep-froggy plugin (Git-installable root)
├── plugin.json         ← manifest read by the Git URL installer
├── index.ts            ← plugin entry point
├── src/                ← memory, orchestration, guides, utility tools
├── agents/             ← agent personas (bundled, served by froggy_guide)
├── skills/             ← working practices (bundled, served by froggy_guide)
├── plugins/            ← future sibling plugins (npm-published, see plugins/README.md)
└── templates/plugin/   ← scaffold for a new sibling plugin
```

Only the root is installable by Git URL. Sibling plugins under `plugins/` are
published to npm independently (they are workspace packages), or moved to their
own repository when they need Git installs. `plugins/README.md` has the details.

## Tools

| Tool (`plugin_hivekeep-froggy_…`) | What it does |
| --- | --- |
| `memory_overview` | Task counts by status and knowledge entries per topic |
| `task_board` | `list`, `get`, `save`, `remove`, `history`, `restore` on the shared task board |
| `knowledge` | `topics`, `list`, `search`, `get`, `save`, `remove`, `history`, `restore` on durable project knowledge |
| `memory_review` | Paginated read-only inventory for an on-demand memory review |
| `memory_backup` | Export every record (including retained versions) to a JSON file |
| `orchestrator_loop_start` | Start a persistent coordination reminder loop for the calling Agent |
| `orchestrator_loop_tick` | Enqueue one reminder immediately |
| `orchestrator_loop_stop` | Stop the loop and forget its schedule |
| `orchestrator_loop_status` | Show the loop state |
| `froggy_guide` | Read a bundled agent persona or skill |
| `gitingest` | Fetch a repository's summary, tree and contents via gitingest.com |
| `pdf_to_markdown` | Convert a text-based PDF into Markdown |

## Project memory

The original stores project memory in a SQLite database (FTS5 + revisions).
Hivekeep plugins cannot open the host database, so this port uses the plugin's
own KV storage (`ctx.storage`), which is scoped to the plugin and shared by
every Agent on the instance.

Preserved semantics:

- **Versioned writes.** Every record has a version. Updates, removals and
  restores require the current `expected_version`; a stale version is rejected
  with the current one in the message.
- **Current + one previous version.** Only the last two versions are retained,
  exactly like the original. Two successive edits replace the recovery buffer.
- **Removal is restorable.** A removal keeps the last saved content and a
  removal version; `history` shows it and `restore` brings it back as a new
  current version.
- **Ranked knowledge search.** Titles, topics and content are scored per query
  term and returned with an excerpt. The original uses SQLite FTS5/BM25; the
  ranking here is a small in-process approximation.
- **Code-point slicing.** `knowledge get` offsets and limits count Unicode
  code points, and continuation reads can pass the `version` they started on.
- **Backups include history.** `memory_backup` exports tasks and knowledge
  including removed records and their previous version.

Task statuses: `todo`, `in-progress`, `review`, `blocked`, `done`.

### Write gate

opencode-froggy only lets the `memory-manager` agent write to memory. Hivekeep
plugins see an Agent id, not an Agent name, so the equivalent is the
`memoryWriterAgentIds` config: a comma-separated list of Agent ids allowed to
`save`, `remove`, `restore` or back up. Reads are always allowed. Leave it empty
to let every Agent write.

## Orchestration loop

`orchestrator_loop_start` schedules a `setInterval` for the calling Agent. On
each tick the reminder is enqueued through `ctx.agents.enqueueMessage`, which
wakes the Agent exactly like an incoming webhook. Loops are persisted in the
plugin store and restored on activation; `deactivate()` clears the timers.

This is the reduced form described by the porting analysis. The original also
inspects the OpenCode session (agent identity, parent session), lists and
cancels pending inbox reminders, and verifies delivery. Hivekeep's plugin API
only exposes enqueueing, so `stop` cancels the timer and future ticks but cannot
retract a reminder that was already queued. `orchestrator_loop_status` reports
the persisted schedule and tick count, not delivery confirmation.

The reminder text is the original coordination check (minus the workspace
reconciliation line, which has no Hivekeep equivalent).

## Skills and agent personas

Hivekeep has no command or skill registry, so froggy's assets ship as Markdown
at the repository root and are read on demand with `froggy_guide`:

- `agents/`: `orchestrator`, `product-owner`, `architect`, `code-reviewer`,
  `code-simplifier`, `doc-writer`, `memory-manager`, `memory-reviewer`,
  `partner`, `rubber-duck` — paste a persona into an Agent's instructions.
- `skills/`: `extreme-programming`, `tdd`, `backlog-management`,
  `ask-questions-if-underspecified`, `implementation-comparison`.

Add a new `.md` file in either directory and it is served automatically on the
next plugin load. Keep README-style files out of those directories: every
Markdown file there is treated as a guide.

## Not ported

These depend on OpenCode-only APIs and have no Hivekeep plugin equivalent:

| Feature | Why |
| --- | --- |
| `session-context` | Needs OpenCode session inventory, message parts and model limits |
| `list-child-sessions` | Needs the OpenCode parent-session API |
| `agent-promote` / `/agent-demote` | Hivekeep has no primary/subagent mode registry reachable from plugins |
| `/memory`, `/task-board`, … slash commands | Hivekeep has no command registry; use the tools directly |
| `skill({id})` activation | No skill registry; use `froggy_guide` |
| Native `subagent` tool / background child sessions | Hivekeep has its own sub-Agent tasks (`await`/`async`) |
| Model pools (`.opencode/orchestrator.md`) | OpenCode-specific config convention |
| TUI plugin (`tui.ts`) | OpenCode TUI-only |

The agent personas in `agents/` still reference OpenCode tools in places
(worktrees, session rename, subagent). Treat them as role descriptions and adapt
the concrete tool names to Hivekeep's native tools when pasting them.

## Configuration

| Field | Default | Meaning |
| --- | --- | --- |
| `loopIntervalMinutes` | `10` | Default tick interval when `orchestrator_loop_start` gets no interval |
| `loopReminder` | *(built-in)* | Default reminder enqueued on each tick |
| `memoryWriterAgentIds` | *(empty)* | Comma-separated Agent ids allowed to mutate memory |

Manifest permissions: `storage`, `agents`, `http:gitingest.com` (only for the
`gitingest` tool).

## Development

```bash
bun install
bun test        # 23 tests
bunx tsc --noEmit
```

The `@hivekeep/sdk` dev dependency is the published npm package; at runtime the
Hivekeep host resolves its own SDK through the peer dependency. Tests use an
in-memory KV instead of a running Hivekeep instance.

## Attribution

Ported from `opencode-froggy` by Fred (MIT). The bundled agent and skill texts
are copied from that project and remain under its MIT license. This port is MIT
as well.
