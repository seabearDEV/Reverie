# Schema Guide

How a `.reverie/` store is laid out — and why it's structured the way it is.

## The problem this solves

Every time an AI agent opens a project, it faces the same question: *what do I need to know?* Without stored context, agents burn tokens re-exploring the codebase, re-reading README files, and re-discovering architectural decisions. Developers switching between projects face the same problem — they grep, they read, they forget.

The `.reverie/` store solves this by giving every project a structured knowledge base that both humans and AI agents can read. But "structured" only works if the structure is consistent and intentional. This guide explains the design behind that structure.

## Store anatomy

A store is a directory. Every entry is its own file, named by its key, and a few `_`-prefixed sidecar files hold what is shared across entries:

```
.reverie/
├── project.name.json        one file per entry
├── commands.build.json
├── arch.api.json
├── _aliases.json            short names for entries
├── _confirm.json            entries that ask before they run
├── _replies/                reply threads: one file per reply
├── _README.md               "do not hand-edit" note
├── .gitignore               keeps _epoch.json out of git
└── _epoch.json              per-clone write counter, not committed
```

The project store lives in `.reverie/` at the project root and is meant to be committed. The global store has the same layout under `~/.reverie/store/`.

You never edit the entry files or the two sidecars by hand — `rvr` and the MCP tools maintain them, along with the timestamps, alias integrity and audit log that hand edits would skip. (A file that can no longer be parsed is removed through them too: see [When a store file cannot be read](#when-a-store-file-cannot-be-read-merge-conflicts).) This section describes the layout so that a diff or a merge makes sense when you see one.

### Entries — one file per key

All project knowledge lives in entries, addressed by dot notation: `project.name`, `commands.build`, `arch.api`. The first segment is the **namespace**. `rvr set arch.api "…"` writes `.reverie/arch.api.json`:

```json
{
  "value": "Express REST API with versioned routes under /api/v1",
  "meta": {
    "created": 1775347230199,
    "updated": 1775353132791
  }
}
```

The dots are for addressing; the tools present entries as a tree. `rvr get arch` lists the keys under `arch.*`, and `rvr get arch -v` prints their values too.

A key is either a leaf with a value or a parent of other keys, never both, and a write that would break that is refused. Writing a value to a parent (`rvr set arch "…"` when `arch.api` exists) would remove every entry under it; writing under a leaf (`rvr set arch.api.v2 "…"` when `arch.api` holds a value) would remove the leaf. Both fail with an error naming the entries in the way, and nothing is written. Remove or rename those entries first. There is no flag to force it: `-f` only skips the overwrite prompt for the same key.

Keys keep the case you give them and compare case-insensitively. `arch.authFlow` and `arch.authflow` are one file on a case-insensitive filesystem (default macOS, Windows), so a write to the second spelling is refused on every machine, naming the first. To change only the case of a key, rename it through a temporary key. `rvr lint` flags a pair that already exists.

The same goes for spellings that APFS, the default macOS filesystem, reads as one name: `ſ` for `s`, `ﬁ` for `fi`, `ß` for `ss`. A write of one beside the other is refused on every machine, naming the stored key; on Linux, where both would be stored, a checkout on a Mac would keep only one of the two files. An accented letter has two Unicode forms (`é` as one character, or `e` and a combining accent): on a disk that keeps both, a write in the other form is refused; on one that folds them, it writes the stored key. An import file holding two such keys is refused. `rvr lint` does not yet report such a pair already stored.

The same refusals apply to `copy`, `rename`, `rvr data import --merge` and the MCP tools.

An alias is looked up before an entry, so a name can't be both. Adding an alias named after an entry is refused, and so is writing a new entry under an alias's name (`rename`, `copy`, `set`, `edit`), in either store: remove the alias first. (An import of entries is not checked for this yet.)

One file per entry is what makes a committed store workable for a team: two branches that add or change *different* entries merge without conflict. Two branches that write the *same* entry conflict in that entry's file. Reverie then refuses to read or overwrite the file until one side is chosen — see [When a store file cannot be read](#when-a-store-file-cannot-be-read-merge-conflicts).

### Timestamps

Each entry file records when it was created and last updated (Unix ms). They are maintained for you and power two features:
- **Staleness detection** — `rvr stale` surfaces entries not updated in N days
- **Age tags** — the bootstrap marks entries older than 30 days, so agents know what might be outdated

### `_aliases.json` — shortcuts for common lookups

Aliases map short names to full keys:

```json
{
  "chk": "commands.check",
  "dev": "context.devWorkflow",
  "mcp": "arch.mcp"
}
```

When you run `rvr get mcp`, the alias resolves to `arch.mcp`. This works in the CLI, MCP tools, and interpolation references. Aliases save keystrokes for entries you access frequently. An entry has at most one alias: giving it a second replaces the first.

**Important:** aliases always win in key resolution. If you have both an alias `mcp -> arch.mcp` and an entry at `mcp.something`, the alias takes precedence. Avoid naming aliases the same as top-level namespaces.

### `_confirm.json` — safety for dangerous commands

Marks commands that should prompt before execution:

```json
{
  "commands.release": true
}
```

When `rvr run commands.release` is called, the user gets a confirmation prompt before the command executes. This is useful for deploy scripts, destructive operations, or anything you don't want to fire accidentally. Set the flag with `rvr set <key> <value> --confirm` or `rvr confirm set <key>`.

### `_replies/` — threads

An entry is a post: the current truth, rewritten with `set`. Replies are its talk page — `rvr reply <key> <text>` (MCP `reverie_reply`) adds one, append-only, as a file of its own in `_replies/` named `<key>@<UTC time>-<n|v|c|q>-<writer>-<6 hex>.json`. Every reply takes a new name, so two clones adding replies never conflict in git. The types are `note` (the default), `verified` (names the commit it checked: `--commit <sha>`), `changed` and `question`. The writer is a handle, the committer's short name and 4 hex of a hash of their identity (`RVR_COMMITTER`, else git's `user.email`, else `rvr config set committer <email or name>`), so a committed store never publishes an email.

Replies never load at bootstrap, except [handoff notes](#contextnext_session--the-handoff). The front page tags each entry that has a thread (see [Index lines](#index-lines)), and `rvr get <key>` prints the thread under the post. A thread follows its post: `rm` takes it, `rename` moves it, `copy` takes none, `data reset entries` empties `_replies/`, and `data export entries` / `all` carry it. An import adds the replies the store lacks, and a replace takes the threads of the entries it removes. A thread whose entry is gone (left by a 1.3.0 `rm`, or by a merge) fails `rvr lint`, and `rvr rm <key>` clears it.

When the replies have settled, fold them in: rewrite the post to take in what they settled and `rvr set <key> <value> --fold`, which deletes the thread. The front page marks a thread `fold due` at five replies, or at a `changed` reply on a pinned entry, and `rvr stale` lists them. A new `verified` reply retires the older ones on its thread.

### The other files

- **`_epoch.json`** — a counter the store bumps on every write so that a reader can tell it overlapped a writer. It is per-clone state: the seeded `.gitignore` keeps it out of commits, and a fresh clone starts without one.
- **`.gitignore`** and **`_README.md`** — written when the store is created, and again by the next write if either goes missing. An existing file is never overwritten, so both are safe to extend.

## The namespace schema

Reverie recommends 8 namespaces. Each has a specific purpose — this matters because agents use namespace names to decide *where to look* and *what to store*.

### `project.*` — identity and goals

What is this project? Who is it for? What are we trying to achieve?

| Key | Purpose |
|---|---|
| `project.name` | Project name |
| `project.description` | One-line summary |
| `project.stack` | Tech stack overview |
| `project.vision` | Long-term direction |
| `project.goals` | Current priorities |

**Why it matters:** This is the first thing an agent reads. It sets the frame for everything else — a CLI tool requires different advice than a web app or a machine learning pipeline.

**Good:** `"Widget REST API serving mobile and web clients, backed by PostgreSQL"`
**Bad:** `"A project"` (too vague to be useful)

### `commands.*` — executable knowledge

Build, test, lint, deploy, and any other commands worth remembering.

| Key | Purpose |
|---|---|
| `commands.build` | Build the project |
| `commands.test` | Run tests |
| `commands.lint` | Run linters |
| `commands.deploy` | Deploy to production |
| `commands.check` | Full validation pipeline |

**Why it matters:** Agents can execute these via `reverie_run`. Developers can run them via `rvr run`. Having commands stored means nobody has to remember or look up the exact invocation.

**Good:** `"npm run build && npm run lint && npm test"` (the full pipeline, ready to execute)
**Bad:** `"run the build"` (not executable)

Commands support interpolation — `${commands.build} && ${commands.test}` composes commands from other entries.

### `arch.*` — architecture and design decisions

How the system is built, and *why* it's built that way.

| Key | Purpose |
|---|---|
| `arch.storage` | Data storage approach |
| `arch.api` | API design and patterns |
| `arch.auth` | Authentication/authorization |
| `arch.mcp` | MCP server design |
| `arch.scope` | Scoping and resolution logic |

**Why it matters:** Architecture entries prevent agents from suggesting changes that conflict with established design decisions. They're the difference between "why don't you just use SQLite?" and understanding that the project deliberately chose file-based storage for portability.

**Good:** `"Atomic writes via tmp file + rename with file locking. Prevents partial writes on crash."`
**Bad:** `"We use files"` (states the obvious without explaining the decision)

### `conventions.*` — coding patterns and rules

How code should be written in this project. Style, patterns, and non-obvious rules.

| Key | Purpose |
|---|---|
| `conventions.types` | Type system conventions |
| `conventions.tests` | Testing approach and tools |
| `conventions.errors` | Error handling patterns |
| `conventions.naming` | Naming conventions |
| `conventions.output` | User-facing output rules |

**Why it matters:** Conventions prevent agents from writing code that *works* but doesn't match the project's style. These are the rules that aren't in the linter config.

**Good:** `"exactOptionalPropertyTypes: true — optional interface fields need | undefined"` (specific, actionable)
**Bad:** `"Follow TypeScript best practices"` (every project says this; it means nothing)

### `context.*` — gotchas, edge cases, and historical decisions

Things that would surprise someone new to the project. The stuff that makes you say "oh, I wish someone had told me that."

| Key | Purpose |
|---|---|
| `context.migration` | Data migration history and caveats |
| `context.legacy` | Legacy code that can't be changed (and why) |
| `context.performance` | Performance constraints or known bottlenecks |
| `context.gotchas` | Non-obvious pitfalls |

**Why it matters:** Context entries prevent agents from making the same mistakes that humans already made. They capture institutional knowledge that lives in people's heads but not in the code.

**Good:** `"Alias always wins in resolveKey — no way to bypass and access an entry with the same name as an alias. Known limitation."` (specific, explains the consequence)
**Bad:** `"Be careful with aliases"` (careful how?)

#### `context.next_session` — the handoff

One key is special: the handoff, where a session leaves "where things stand" for the next one. Write it as a note — `rvr reply context.next_session "<text>"` / `reverie_reply` — not with `set` ([#215](https://github.com/seabearDEV/reverie/issues/215)). Each note is a file of its own under `_replies/`, so two people who hand off on parallel branches never conflict in git, as they did when every session rewrote one entry file. A writer's new note removes their older notes in that store, so each committer keeps one; a writer whose identity is `unknown` keeps every note. A note `rvr resolve` saved from the side it did not keep is marked `keptAside`: no later note removes it, and it leads the banner only when no other handoff can, as a note dated in the future does ([see below](#when-a-store-file-cannot-be-read-merge-conflicts); [#305](https://github.com/seabearDEV/reverie/issues/305) F111). The handoff key takes notes with no post.

The bootstrap opens with the handoff banner: the newest of the post and the notes, in full, with its writer, then the other handoffs from the last 7 days as one line each, newest first — at most 5, then a line counting the rest, so the banner stays short enough to lead a 2 KB preview. A handoff dated more than 5 minutes ahead (a clock that runs fast, or a file a clone shipped) leads only when every one is, the nearest first, as `dated in the future` (`--json`: `future: true`, no `ageDays`); otherwise it is listed under Earlier after the dated ones, nearest first, so the cap of 5 drops those first ([#305](https://github.com/seabearDEV/reverie/issues/305) F48). A post with no timestamp loses to any note. A post the banner does not show (it lost to a note and is older than 7 days, has no timestamp, or is past the 5) stays on the front page as an ordinary `context.next_session` line. `--json` carries the banner as `result.handoff` (`value`, `ageDays`, `stale`; `by` when a note leads, `earlier` when there are other handoffs to list, `earlierMore` when the list was cut). `rvr get context.next_session` shows the post, if there is one, and every reply on the key; with replies and no post it shows the replies alone, and `get -p` stays `NOT_FOUND`.

Every reply on the handoff key goes to, and the banner and `get` read it from, one store per scope: the store a `set` there writes — the project store in a project, the global one with `-G` (MCP `scope: "global"`). A global handoff post does not draw a project's notes into the global store. A front page of the global store in a project names `-G` (MCP `scope:"global"`) in its `get` hint. `set` on the key still writes the post, and warns. The write-amplification guard never counts the handoff, post or notes.

### `files.*` — key file paths and their roles

A directory to the most important files in the project, with enough context to know *why* each matters.

| Key | Purpose |
|---|---|
| `files.entry` | Application entry point |
| `files.config` | Configuration file |
| `files.types` | Shared type definitions |
| `files.routes` | Route definitions |
| `files.store` | Data store implementation |

**Why it matters:** Agents spend significant tokens globbing and grepping to find the right file. A `files.*` entry short-circuits that search — one `reverie_get` call instead of ten file searches.

**Good:** `"src/store.ts — ScopedStore class, mtime caching, auto-migration, meta timestamps, atomic writes via file locking"` (path + what's in it + why it matters)
**Bad:** `"src/store.ts"` (the path alone isn't enough — agents need to know if this is the file they're looking for)

### `deps.*` — notable dependencies

Dependencies that are worth documenting because of *why* they were chosen, version constraints, or non-obvious usage.

| Key | Purpose |
|---|---|
| `deps.chalk` | Why this version? |
| `deps.zod` | What it's used for |
| `deps.esbuild` | Build tooling rationale |

**Why it matters:** Not every dependency needs an entry — only the ones with a story. If someone would ask "why are we on chalk v4 instead of v5?" or "what is postject for?", that's a deps entry.

**Good:** `"chalk ^4 (CJS) — terminal colors. Pinned to v4 for CommonJS compatibility; v5+ is ESM-only."` (version rationale)
**Bad:** `"chalk — colors"` (derivable from package.json)

### `system.*` — internal configuration

Reserved for Reverie's own configuration, like custom LLM instructions.

| Key | Purpose |
|---|---|
| `system.llm.instructions` | Custom instructions appended to the built-in MCP prompt |
| `system.bootstrap.pinned` | Namespaces the bootstrap renders in full, overriding the default (see [Pinned namespaces](#pinned-namespaces)) |

Most projects don't need entries here. The main use cases are appending project-specific agent guidance beyond what the built-in instructions cover, and choosing which namespaces lead the bootstrap.

## What makes a good entry

The guiding principle: **store what would otherwise be lost between sessions.**

### Store

- Architecture decisions and the reasoning behind them
- Non-obvious constraints, gotchas, and edge cases
- Conventions that aren't enforced by a linter
- File roles that aren't obvious from the filename
- Dependency choices that have a story
- Commands that are hard to remember or compose

### Don't store

- Anything derivable from `package.json`, `README.md`, or the code itself
- Obvious file paths (`files.readme = "README.md"`)
- Generic advice (`conventions.style = "Write clean code"`)
- Rapidly changing state (current sprint tasks, in-progress work)
- Large blobs of text (entries should be one sentence or a short command)

### The conciseness test

Every entry should pass this test: *Can an AI agent read this in one line and immediately act on it?*

If an entry needs multiple paragraphs, it's probably better as a doc file referenced by a shorter entry, or split into multiple entries under the same namespace.

## Putting it all together

Here's what a minimal store holds for a new project. `rvr init` creates `.reverie/` and fills in what it can detect from the codebase — in a Node project, `project.name`, `project.stack` and the build and test commands. Entries like these are then added with `rvr set`:

```bash
rvr set project.description "REST API for widget management"
rvr set commands.check "npm run build && npm run lint && npm test"
rvr set conventions.errors "All API errors return { error: string, code: number }. Never throw raw strings."
rvr set context.auth "Auth middleware reads JWT from Authorization header, not cookies. Mobile clients can't use cookies."
```

Each command writes one entry file. In a terminal, `rvr set` on a key that `init` already filled in asks before replacing it.

Four entries across four namespaces, on top of what `init` detected, and an agent already knows: what the project is, how to build and test it, how errors should look, and why auth works the way it does. That's enough to be useful on day one. Add `arch.*`, `files.*`, and `deps.*` entries as you discover things worth keeping.

The Reverie project's own [`.reverie/`](https://github.com/seabearDEV/reverie/tree/main/.reverie) is the reference implementation — entries across seven of the eight namespaces (it has no `system.*` entries), with aliases for common lookups and confirm metadata for the release command. Use it as a model for comprehensive coverage.

## Bootstrap tiers

`reverie_context` is the bootstrap entry point — agents call it at session start. Since [#188](https://github.com/seabearDEV/reverie/issues/188) it renders a **front page** rather than every value: pinned namespaces in full, and one index line for every other entry. The `tier` parameter picks how much to materialize.

### The three tiers

| Tier | Renders in full | Renders as index lines | When to use |
|---|---|---|---|
| `essential` | pinned namespaces | nothing | Focused work; or when even the standard tier would demote |
| `standard` (default) | pinned namespaces | every other entry — `arch.*` included | Typical session start: every key is visible, only unpinned values are gisted |
| `full` | everything | nothing | Refactoring a subsystem, onboarding, or any task where you would open most entries anyway |

`essential ⊂ standard ⊂ full` still holds: standard adds the index; full replaces gists with values.

### Pinned namespaces

Default: `project.*`, `commands.*`, `conventions.*`. Override per store with an entry:

```bash
rvr set system.bootstrap.pinned "conventions,commands"
```

The override travels with the repo (it is store content, not `config.json`) and applies to both surfaces. An unusable value falls back to the default with a warning.

### Index lines

```
context.releaseTagStaleLocal: Release-tag hazard hit 2026-06-09 during v1.2.1: a STALE LOCAL tag v1.2.1 already existed… [+1.0K] [88d]
```

The gist is the entry's first line, cut at a word boundary within `bootstrap_gist_chars` (default 160) — a maximum: the size budget can narrow it, see below. `[+1.0K]` is what opening the entry costs; the age tag is the usual one. An entry that fits on one line renders whole, exactly as before. Open an entry with `reverie_get <key>` / `rvr get <key>`, or a whole namespace with `rvr get context -v`. The footer repeats the hint: `[tier: standard (89 entries: 24 in full, 65 indexed) — open an entry with rvr get <key>, or use --tier full for everything]`.

An entry with replies (`rvr reply`) ends its line, pinned or indexed, with ` (3 replies, last 2026-08-28 by kory-3fa2)` after the age tag: the count, the newest reply's date (UTC) and its writer's handle. The size budget counts it as part of the line. The replies themselves never load here: opening the entry (`rvr get <key>` / `reverie_get`) prints them after the post, oldest first (`get -p` keeps stdout the bare value; `get --json` adds `result._replies`).

Write entries so the first sentence stands alone — it *is* the gist. `rvr lint --seed-quality` flags entries that don't.

### Relationship to the size budget (#100, #188, #211)

When the projected response would exceed `bootstrap_max_response_bytes` (default 28KB):

1. **Demote** — pinned namespaces fall back to index lines, largest first, never `context.next_session`. Notice: `[demoted to index: project.* (21 entries, 21.7K → 4.1K) — open entries with reverie_get <key>]`. Nothing is lost.
2. **Narrow** — every index line's gist shrinks to one shared width, a step at a time: 80 characters, then 40, then keys only (`context.someKey: … [+1.6K] [88d]` — the key and what opening it costs). Only steps below `bootstrap_gist_chars` apply, and a line is never made longer, so a short value still renders whole. Every key stays on the front page. The footer names the width: `… 316 indexed, gists cut to 40 chars) — open an entry with rvr get <key> …` or `… keys only) …`.
3. **Drop** — only when keys-only still does not fit: the #100 order over what remains, `files.*` first, then `arch.*`, then large `context.*` largest-first. `project.*`, `conventions.*`, `commands.*`, `deps.*`, and `context.next_session` are never dropped. Notice: `[trimmed: …]`.
4. If the never-dropped namespaces still exceed the budget as keys-only lines you get the `[warning: … still exceeds budget …]` notice (`rvr context output` on the CLI, `reverie_context payload` over MCP).

Output order on both surfaces is handoff banner, entries, aliases, notices, tier footer (#212): the banner leads so a harness that truncates a large result to a short preview still shows it, and the notices sit beside the footer that carries the fetch hint. The default budget (28KB) is sized to the Claude Code Bash tool's 30,000-character inline limit — output past it is saved to a file and the model sees a 2KB preview.

`tier: "full"` opts out of all of it. In JSON output the notices appear in `warnings[]` and as `result.degraded`, `result.demotedNamespaces`, `result.shedNamespaces`; `result.gistChars` is present when the gists were narrowed (0 = keys only); `result.entries` holds the values rendered in full and `result.index` the gists (`{ gist, bytes, truncated }`); `result.replies` is present when a rendered entry has replies (`{ count, last, by }` per key, `last` an ISO time).

### Configuring the budget and gist length

```bash
rvr config get bootstrap_max_response_bytes
rvr config set bootstrap_max_response_bytes 102400   # hosts with larger tool-result limits
rvr config set bootstrap_gist_chars 120              # shorter index lines (the maximum; the budget may narrow further)
rvr config unset bootstrap_max_response_bytes        # back to the default, and to later changes of it
```

For test/integration workflows, `RVR_BOOTSTRAP_MAX_BYTES` and `RVR_BOOTSTRAP_GIST_CHARS` override the config.

## CLI agent sessions (`RVR_SESSION`, harness detection)

The CLI is one process per invocation, so session-scoped guardrails need an id that spans invocations. It is resolved in this order:

1. **`RVR_SESSION=<any-id>`** — explicit, always wins.
2. **The harness's own session id** ([#207](https://github.com/seabearDEV/reverie/issues/207)) — when the environment identifies a harness that exports one. Today that is Claude Code (`CLAUDE_CODE_SESSION_ID`, honored only alongside the Claude Code fingerprint). Nothing to configure; telemetry and audit rows carry `sessionDetected: true`.
3. **Otherwise** each invocation is its own session and no state files are written. Agents on a harness with no detected session variable (Codex, for now) should still export `RVR_SESSION` once at session start.

With a shared id (1 or 2), every invocation counts as one session, with state persisted to `~/.reverie/sessions/<id>.json` (TTL-pruned after 24h). This enables the same guardrails MCP sessions get ([#119](https://github.com/seabearDEV/reverie/issues/119)):

- **Write-amplification warnings** (#101): the 3rd+ write of the same key within 30 minutes adds a `WRITE_AMP` warning to the envelope's `warnings[]` (with `count`) and to stderr in human mode.
- **Miss-path tracking**: read misses open exploration windows that close on writeback/hit across invocations, feeding the same `reverie_stats` calibration as MCP sessions.

The warning is advisory and never fails the write. Writes are counted per entry: the same key in another project, or in the global store, has its own count. Only a stored value counts: `rvr set <key> --confirm`, `--no-confirm` or `-a <alias>` without a value updates metadata and is not a write. One key is exempt on both surfaces: the handoff, `context.next_session`, is never counted, whether its post is set or a note is added. It is rewritten as a session progresses by design, so the guard's question — has this entry stabilized? — does not apply to it. The exemption is that exact key, including when it is written through an alias; nothing else under `context.*` is exempt, and there is no setting to add keys.

## When a store file cannot be read (merge conflicts)

`.reverie/` is committed, so two people who write the **same** key on parallel branches get a git conflict in that entry's file at the next merge (different keys merge cleanly). The keys every session rewrites are where this happens; the handoff no longer is one when it is written as a note (see [the handoff](#contextnext_session--the-handoff)). A file with conflict markers in it is not valid JSON.

Reverie treats a store file that exists but does not parse as an error, never as a missing entry ([#215](https://github.com/seabearDEV/reverie/issues/215)), and so it treats an entry file it cannot read: one without read permission, a directory at `<key>.json`, or a symbolic link, which it never follows ([#305](https://github.com/seabearDEV/reverie/issues/305) F64):

- **Reading it fails** with error code `STORE_UNREADABLE` (not `NOT_FOUND`), naming the file and the reason. So does `get` of a name that is no entry while an alias map it would look in is unreadable: the name may be an alias there. An `_aliases.json` whose targets are not all strings counts as unreadable.
- **Writing over it is refused** — `set`, `copy`, `rename`, `import`, and for the sidecars `alias set` / `confirm set`. Nothing is written: a command that touches several files checks them all first. While `_aliases.json` or `_confirm.json` is unreadable, `rename` and `rm` are refused for every key (they have to carry aliases and confirm flags along), and so are `set -a` / `set --confirm`. Plain `set` and `copy` on other keys keep working. No alias may be named after an unreadable entry.
- **What the file hides is not acted on.** `alias remove` / `alias rename` and `confirm remove` are refused while their sidecar is unreadable (it would read as empty). `rm` and `rename` of a parent key are refused while an entry under it is unreadable, and so is a write to a child or a parent of an unreadable entry. A broken file in the global store does not block writes to the project store.
- **The bootstrap opens with the list** of unreadable files, ahead of the handoff banner; `--json` adds `result.unreadable`. Other commands warn (`warnings[]` code `STORE_UNREADABLE`, stderr in text mode).
- **`rvr lint` fails** and lists each file.
- **`rvr run` fails closed**: while `_confirm.json` is unreadable every entry requires confirmation, and while the global `_aliases.json` is unreadable so does every run in a project except a `-G` one.

To resolve, use `rvr resolve` (CLI only; [#215](https://github.com/seabearDEV/reverie/issues/215) step 3), then mark the file resolved:

```bash
rvr resolve arch.store                  # both sides: value and updated time of each
rvr resolve arch.store --keep theirs    # keep one; the other becomes a note in its thread
git add .reverie/arch.store.json .reverie/_replies
```

- **Both sides** come from git's stages of the unmerged file (2 and 3). The side a merge brought in can hold lines shaped like markers, so in a git work tree `resolve` never reads the markers: where git does not answer, or has no unmerged stages for the file (it was added, committed with its markers, or taken out of the index, among others), it refuses. With no unmerged stages, which side to keep is the user's call, taken from git's history: the refusal names `git log` and `git show` of the file (the `log` names the other side's ref, `MERGE_HEAD`, `REBASE_HEAD` or `CHERRY_PICK_HEAD`, only while that merge, rebase or cherry-pick is in progress), or, in a repository with no commit yet, which has no history, the way out by hand ([#305](https://github.com/seabearDEV/reverie/issues/305) F94). Where git has no unmerged stages for a confirmation list, no flag either side has may be dropped: the refusal says to take both sides from git's history and keep every `"<key>": true` line either holds; for an alias map, which aliases to keep is the user's call ([#305](https://github.com/seabearDEV/reverie/issues/305) F52). It never names `git checkout -m -- <file>`, which replaces the file with the conflict git recorded when it was last added, which can be an older one than the markers now in it (resolving that could drop a flag only the newer file had), or, with no record, with git's index copy ([#305](https://github.com/seabearDEV/reverie/issues/305) F52). A store reached through a symbolic link into a work tree is in that work tree. A repository with no `.git` anywhere above the store (yadm, vcsh, `--git-dir`) is not seen. Only outside a work tree do the sides come from the conflict markers (either `merge.conflictStyle`; a diff3 base section belongs to neither side), and `resolve` says so. Either side's text can imitate the markers, so there `resolve <key>` shows both sides marked untrusted and keeps neither: `--keep` refuses (`STORE_UNREADABLE`) with nothing written, and names the way out, the version control that tracks the store (its `checkout --ours|--theirs` of the file, then its `add`), or, with none, by hand: copy the value to keep from the file, delete the file, then `rvr set <key> <value>` ([#305](https://github.com/seabearDEV/reverie/issues/305) F53, F72). When the two sides are not two valid store files, or git does not answer, `resolve` refuses and names `git checkout --ours|--theirs` in a work tree, and the way by hand outside one; for a confirmation list it names neither side, but editing the file by hand, keeping every `"<key>": true` line in it, then `git add` ([#305](https://github.com/seabearDEV/reverie/issues/305) F102). Ours and theirs swap under a rebase, so neither is offered as the default.
- **`--keep ours|theirs`** writes that side with its own `created` and `updated`, and saves the other side's value as a `note` reply, dated at that side's own `updated`, never later than now ([#305](https://github.com/seabearDEV/reverie/issues/305) F48), and written by you, so `rvr get <key>` still shows it. The note is marked `keptAside` (`get --json` shows `keptAside: true`): on `context.next_session` it leads the banner only when no other handoff can, as a note dated in the future does, and is otherwise an earlier line at its own date; no later note retires it, your own next handoff included, and an import neither supersedes it nor lets it supersede another ([#305](https://github.com/seabearDEV/reverie/issues/305) F111). When both sides hold the same value no note is written. A key stored beside a twin (another case, Unicode form or long s, on a disk that keeps both files) is refused whatever its two sides hold, with nothing written ([#305](https://github.com/seabearDEV/reverie/issues/305) F39). The note is written first: if the entry then cannot be written, the note is taken back and the conflict stays as it was. If an error comes after the entry was written, the note stays, and the command says so.
- **Only that conflict is replaced.** The store checks under its lock that the file still holds the bytes `resolve` read; a file changed since (resolved through git, merged again) refuses the write, and nothing is written. `resolve` never runs `git add`.
- **The sidecars** merge name by name: `rvr resolve _aliases` keeps every alias of both sides, unless the two sides point one name at different entries, or give one entry different names (an entry has one alias). Each such clash is the user's call: `--keep ours|theirs` decides every clash, and the rest of both sides is kept. With the merge base (git's stage 1), an alias one side removed or changed while the other left it alone takes that side's change, as git's own merge would; without it, an alias only one side has is kept. `rvr resolve _confirm` keeps every flag either side has, so a flag one side removed comes back while the other side still has it (remove it again with `rvr confirm remove`); from the markers, every flag line in the file counts. A side that holds any value but `true` is no list (a `data export confirm` file, a hand-written `false`), and `resolve` then merges nothing: edit the file by hand, keeping every `"<key>": true` line. Outside a git work tree `rvr resolve _aliases` refuses, as `--keep` of an entry does, and names the same way out (by hand: delete the file and re-add each alias to keep); `rvr resolve _confirm` still merges there ([#305](https://github.com/seabearDEV/reverie/issues/305) F53).
- **A modify/delete conflict** (one side changed the entry, the other deleted it) leaves no markers. `rvr resolve <key>` explains it and writes nothing, and `rvr lint` fails on it (in whichever store it lints, `-G` included): keep the file with `git add`, or drop it with `rvr rm --exact <key>`, then `git rm`. For `_confirm.json`, keep the file: dropping it drops every flag the side that changed it holds, and `lint`'s fix names keeping it only ([#305](https://github.com/seabearDEV/reverie/issues/305) F102).

A file that is not a conflict but simply invalid — truncated, emptied — is reported the same way, with a different fix: restore it from version control or a backup, or remove it: `rvr rm --exact <key>` for an entry, `rvr data reset aliases` for the alias map (which empties it; it asks first, so where there is no terminal to answer at, add `--force`). With `--exact` the name is the key itself: without it `rm` reads a name through the aliases, and an alias of that name would send it to another entry ([#341](https://github.com/seabearDEV/reverie/issues/341)). Never remove or empty `_confirm.json`: every entry it flags would then run unasked. Restore it from version control or a backup copy of the file (a `data export` file is not one), or edit it by hand and keep every `"<key>": true` line ([#305](https://github.com/seabearDEV/reverie/issues/305) F122). A list that holds any value but `true` is not valid either, and every run asks until it is repaired (F128). `rvr rm` still refuses a file with conflict markers. An entry file rvr cannot read is reported with its own fix: give it read permission or replace it with a regular file, or delete it by hand, which `rvr rm` will not do. A write onto a symbolic link (`set`, or `copy` or `rename` to its key) is the one write not refused: it replaces the link with a regular file and never writes to the link's target. `rvr data reset` removes every file it cannot read in the sections it resets, conflicts included, after its automatic backup.

Any way of repairing the file works, including an editor save or `cp` over it; a running MCP server picks the repair up on its next call.

Which side to keep is a human decision — an agent that picks one to unblock itself puts the other committer's entry aside. Combining the two sides by editing the JSON is not supported (see `_README.md` in the store). If you are an agent and hit `STORE_UNREADABLE`: do not write a replacement entry under another key and do not choose a side yourself; show the user `rvr resolve <key>` and keep the side they choose.

### What merges cleanly but still needs a look

Two branches can each make a legal change that git merges without a conflict, into a store no single `rvr` command would write. `rvr lint` fails on both of these, and the bootstrap warns:

- **An alias named after an entry**: one branch adds the alias `deploy`, the other the entry `deploy`. The alias wins, and the entry can't be reached by its name. `rvr alias remove deploy`, or give the alias another name with `rvr alias rename deploy <new name>` (`-G` for a global alias). Not `rvr rename deploy …`: it resolves the name through the alias and moves the alias's target.
- **Two keys that differ only by case**: `Foo.x` on one branch, `foo.x` on the other. On a disk that folds names (default macOS, Windows), the checkout holds one file for both, with one side's value; the other value is only in git (`git show HEAD:.reverie/Foo.x.json`), and the next `git add -A` records the one over the other. Lint and the bootstrap ask git (`git ls-files`) for these. Keep the spelling the disk lists (`ls .reverie`): `git rm --cached .reverie/<the other spelling>.json`, commit, then set the value you want under the spelling you kept.

## Validation

Run `rvr lint` to check that all entries follow the namespace schema:

```bash
# Check project entries
rvr lint

# Check global entries
rvr lint -G

# JSON output for CI integration (envelope; lint payload is under `.result`)
rvr lint --json
```

In JSON mode the lint payload (`issues`, `allowed`, optional `seedQuality`, and `unresolvedReferences` when an entry holds a `${name}` that does not resolve) is nested inside the standard envelope's `result` field — parse `.result.issues`, and branch on the top-level `ok` / exit code. See [JSON output](reference/json-output.md) for the full envelope contract and error codes.

For namespaces, lint is guidance, not a gate: it lists entries outside the recommended set and still exits 0. Declaring extra namespaces is not supported for directory stores yet, so a project that genuinely needs one will see it listed — that is expected, not an error.
