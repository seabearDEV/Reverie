# Entries as seeds

A Reverie store holds entries. An entry is a key in dot notation (`arch.auth`), a value of plain text, and two timestamps. Each one is a file of its own in the store, `.reverie/arch.auth.json`, written only through `rvr` or the MCP tools.

```bash
rvr set arch.auth "Sessions are JWTs signed in src/auth/token.ts; refresh tokens live in Redis, never in the JWT."
rvr get arch.auth
```

## What an entry is for

An agent that opens your project already knows how JWTs, Redis and React work. What it can't know is what your project chose: that refresh tokens never go in the JWT, that the date column is UTC, that the flaky test is flaky because of a port. It finds those by reading code, or never.

An entry is a seed: a few bytes that point the model at what it already knows, plus the part it couldn't have guessed. It does not have to hold the whole explanation, because the model supplies the rest. So the measure of an entry is what it adds per byte, not how complete it is.

Before you write an entry, ask: does this land somewhere the model couldn't reach on its own?

| Entry | Verdict |
|---|---|
| `commands.test`: `npm test runs the tests` | Skip it. Any agent reads that in `package.json`. |
| `context.flakyCheckout`: `checkout.spec fails when port 4000 is taken: the mock payment server binds it. Kill stray node processes, not the test.` | Keep it. Nothing in the code says so. |
| `arch.api`: three paragraphs restating the Express docs | Cut it to the one decision Express doesn't make for you. |

Seeds age well. A better model reads the same entry and does more with it.

## Write the first sentence to stand alone

The [front page](front-page.md) shows most entries as one line: the start of the value, cut at about 160 characters. Put the point first, so that the line alone is useful and an agent can decide from it whether to open the entry.

`rvr lint --seed-quality` flags entries that look like weak seeds: a short value with nothing specific to the project in it (no path, identifier or reference), or a stock phrase such as "npm test runs the tests". Its warnings are suggestions; some entries, like a literal command, are short on purpose.

## Namespaces

The first part of a key is its namespace. Reverie suggests these, and the front page treats some of them specially:

| Namespace | Holds |
|---|---|
| `project.*` | What the project is, its goals, where work stands. Pinned: shown in full at every session start. |
| `commands.*` | Commands worth running, and how. Pinned. `rvr run commands.test` runs one. |
| `conventions.*` | Rules for writing code here. Pinned. |
| `arch.*` | Architecture decisions and why they were made. |
| `context.*` | Gotchas, edge cases, history that explains odd code. `context.next_session` is the [handoff](threads.md#the-handoff). |
| `files.*` | What a key file does, when its name doesn't say. |
| `deps.*` | Why a dependency is there, or pinned. |
| `system.*` | Store settings, such as `system.bootstrap.pinned`. |

An entry outside them is fine: `rvr lint` lists it, and still exits 0. The [schema guide](../schema-guide.md) goes through each namespace with examples, and through the files of a store.

## What not to store

- What a reader finds in `package.json`, the README or the code in one look.
- Restatements of common knowledge, such as how a framework works.
- Secrets. A value can be encrypted (`rvr set -e`), but a committed store is shared with everyone who clones it.
- Scratch notes for the current task. Keep those in the session and write back what turned out to matter.

An entry that is wrong is worse than none: agents trust the store. Rewrite an entry when the code changes, or say what changed in a [reply](threads.md).
