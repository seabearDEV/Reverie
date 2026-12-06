# The front page

Every session starts the same way: the agent runs `rvr context` (or calls `reverie_context`) and reads the front page of the store. It is built to fit in one tool result, so the agent sees all of it.

```text
→ Handoff from previous session (just now, by ada-b5fc):
  Auth refactor half done: token.ts moved, middleware not yet. Start at src/auth/middleware.ts.

context.dateTz: All dates are stored in UTC; the UI converts with the user's tz from /api/me, not the browser's.
context.initialized: scaffold — arch.* and context.* namespaces need deep analysis by an AI agent
arch.auth: Sessions are JWTs signed in src/auth/token.ts; refresh tokens live in Redis, never in the JWT. (1 reply, last 2026-12-03 by ada-b5fc)
commands.build: npm run build
commands.test: npm run test
conventions.modules: CommonJS (default Node.js module system)
conventions.persistence: .reverie/ = project knowledge store (any agent, file-per-entry layout). CLAUDE.md = Claude behavioral directives. MEMORY.md = personal user preferences. Rule: if another agent would benefit, it belongs in .reverie/.
project.name: my-app
project.stack: Node.js

Open questions:
  arch.auth: 1 question, last 2026-12-03 by ada-b5fc

[tier: standard (9 entries: 6 in full, 3 indexed) — open an entry with rvr get <key>, or use --tier full for everything]
```

From the top:

1. **The handoff**: the newest note on `context.next_session`, or its post if that is newer; one dated in the future leads only when every one is. See [the handoff](threads.md#the-handoff).
2. **Every entry, one per line.** The pinned namespaces (`project`, `commands` and `conventions` unless the store says otherwise) show their values in full. Every other entry is an index line: its key and the start of its value, cut at about 160 characters. A short entry fits whole, as all three do here; a longer one ends with `…` and what opening it costs, such as `[+1.0K]`.
3. **Aliases**, then **open questions**: unanswered `question` replies, and keys that reads on this machine kept missing (marked `(local)`).
4. **Notices** and the footer, which counts what was shown in full and what as index lines.

A tag after a line says more about the entry: its age when it has not been updated in a while (`[88d]`), and its thread when it has one (`(3 replies, last 2026-11-28 by kory-3fa2)`), with `fold due` when the thread is ready to [fold](threads.md#folding-a-thread).

## Open what you need

The front page shows every key, but not every value. An agent decides from the index line whether an entry matters to its task, then opens it:

```bash
rvr get arch.auth          # one entry, with its thread
rvr get arch -v            # a whole namespace, with values
```

So write each entry's first sentence to stand alone. It is the line the agent judges it by.

## Tiers

| Tier | Shows in full | Shows as index lines | Use it for |
|---|---|---|---|
| `essential` | pinned namespaces | nothing | narrow tasks, or a store too big for `standard` |
| `standard` (default) | pinned namespaces | everything else | the start of most sessions |
| `full` | everything | nothing | onboarding, a refactor, any task that would open most entries anyway |

```bash
rvr context --tier full
```

## Pinned namespaces

Pin what every session needs in full; leave the rest to index lines. A store chooses its own with an entry, which is committed with it:

```bash
rvr set system.bootstrap.pinned "project,commands,conventions,arch"
```

## The size budget

The front page is held to 28 KB by default (`bootstrap_max_response_bytes`), which fits what Claude Code's Bash tool shows inline. A larger result is saved to a file, and the agent sees only the start of it. When a store outgrows the budget, the front page gives way in this order, and says so in a notice:

1. Pinned namespaces fall back to index lines, the largest first.
2. Index lines are narrowed: shorter gists, then keys alone.
3. Only if keys alone still don't fit, entries are dropped: `files.*` first, then `arch.*`, then the largest `context.*`. `project`, `commands`, `conventions`, `deps` and the handoff are never dropped.

`--tier full` ignores the budget. `rvr context --size-only` reports how big each namespace is against it. If your agent's tool results can be larger, raise it with `rvr config set bootstrap_max_response_bytes <bytes>`.

The [schema guide](../schema-guide.md#bootstrap-tiers) has the details, and [JSON output](../reference/json-output.md) the shape of `rvr context --json`.
