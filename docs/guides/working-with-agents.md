# Working with agents

Once a store exists, every session follows the same loop. The instruction files that `rvr init` writes teach it to your agent; this page is the same loop from your side.

## The session loop

1. **Bootstrap.** The agent runs `rvr context` and reads the [front page](../concepts/front-page.md): the handoff from the last session, the pinned namespaces in full, a line for every other entry.
2. **Check the store before the code.** Before it searches for a file or reads a subsystem, the agent opens the entries the front page points at: `rvr get files.<name>`, `rvr get arch.<area>`, `rvr get conventions.<topic>`. An entry costs a few hundred bytes; finding the same thing in the code costs thousands.
3. **Work.**
4. **Write back.** When the agent learns something the code doesn't say, such as a gotcha, a decision or a pattern, it stores it: `rvr set <key> <value>` for a new entry or a rewrite, `rvr reply <key> <text>` to note something beside an existing one.
5. **Hand off.** Before it stops, the agent leaves word for the next session: `rvr reply context.next_session <text>`. The next session's front page opens with it.

<!-- docs-check: run -->
```console
$ rvr init > /dev/null
$ rvr set context.dateTz "All dates are stored in UTC; the UI converts with the user's tz from /api/me, not the browser's."
Entry 'context.dateTz' set successfully.
$ rvr reply context.next_session "Invoice export half done: CSV works, PDF not started. Start at src/export/pdf.ts."
✓ Reply added to 'context.next_session' in the project store (note, by ada-b5fc).
$ rvr context
→ Handoff from previous session (just now, by ada-b5fc):
  Invoice export half done: CSV works, PDF not started. Start at src/export/pdf.ts.

…
```

You don't have to drive any of this. What helps is asking for it at the right moments: "store that" when the agent explains something you'll want next time, "hand off" before you end a session that left work half done.

## What is worth storing

The best entries record what the code cannot: why a choice was made, what was tried and failed, what breaks if you touch something. Ask of each one whether it lands somewhere the agent couldn't reach on its own; see [Entries as seeds](../concepts/seeds.md).

Agents tend to over-write: restating the code, logging progress into an entry, rewriting the same key every few minutes. Reverie warns about the last one (`WRITE_AMP`, the third write of a key in 30 minutes). Progress belongs in the handoff, and a running log in replies.

## Review what agents write

Agents trust the store, so a wrong entry misleads every session after it. Read `.reverie/` changes in review as you read code:

```bash
git diff .reverie                 # what changed since the last commit
rvr audit                         # every write, by whom, when, before and after
rvr audit -w --mcp                # only writes, only over MCP
```

## Keep the store current

| Command | Tells you |
|---|---|
| `rvr stale` | entries not updated in 30 days (`rvr stale 7` for a week), and threads due for a fold |
| `rvr lint` | problems that need fixing: files that cannot be read, collisions, threads with no entry |
| `rvr lint --seed-quality` | entries that look like weak seeds |
| `rvr context` | open questions: `question` replies nobody answered, and keys agents kept looking for and didn't find |
| `rvr stats` | how often reads found what they looked for, and the tokens that saved |

An open question on the front page is a request: answer it with a reply, or write the entry that was missing. A thread marked `fold due` is ready to be folded into its post; see [Posts and threads](../concepts/threads.md#folding-a-thread).

## Tune the front page

As a store grows, decide what every session needs in full: those namespaces go in `system.bootstrap.pinned`, and everything else stays one line until an agent opens it. If the front page reports demoted or trimmed namespaces, it has outgrown its budget; see [the size budget](../concepts/front-page.md#the-size-budget).

To give agents standing instructions for this project, beyond the defaults, store them:

```bash
rvr set system.llm.instructions "This is a monorepo: read arch.packages before changing shared code."
rvr config llm-instructions
```

They are appended to what the MCP server tells an agent when it connects. Agents on the CLI read `AGENTS.md` instead, so add the same lines there.

## Your own global store

Knowledge that is about you rather than one project, such as the hosts you deploy to, a command you run everywhere, or your preferences, goes in the global store with `-G`. Every project's reads fall through to it; see [Project and global stores](../concepts/stores.md).

```bash
rvr set -G ssh.bastion "ssh -J bastion.internal"
```
