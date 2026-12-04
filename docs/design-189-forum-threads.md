# Design: Forum threads — replies, the handoff, conflict resolution, open questions, compaction

**Issues:** [#189](https://github.com/seabearDEV/reverie/issues/189) (replies), [#215](https://github.com/seabearDEV/reverie/issues/215) steps 2–3 (routine collisions, resolution path), [#226](https://github.com/seabearDEV/reverie/issues/226) (open questions), [#227](https://github.com/seabearDEV/reverie/issues/227) (compaction) · **Umbrella:** [#186](https://github.com/seabearDEV/reverie/issues/186)
**Status:** APPROVED 2026-11-27: O1–O7 as recommended, and both points below that needed an explicit yes (recorded on #186). Slices 1 (store layer), 3 (the reply verb, cascades, orphan lint), 4 (`get` opens the thread) and 5 (front-page reply counts) are implemented, which is all of #189, and slice 6 (the handoff thread). Owner decisions 2026-12-01 for slice 6: handoff notes go to and are read from the store a `set` in that scope writes (every other reply on the handoff key follows them, decided in #328, review B3); `get` of the handoff key with notes and no post shows the notes, `-p` stays `NOT_FOUND`; the banner lists the other handoffs of the last 7 days, at most 5 then a count, under one line that names the `get` hint; O4 (status entries) moves to slice 9 with the fold. Slice 7 (`rvr resolve`) is implemented, which closes #215 apart from O4. Owner decision 2026-12-02 for slice 7: the side not kept is a note dated at that side's own `updated`, on every key, so the handoff banner orders the two sides by when each was written. Slice 9 (compaction, #227, with O4) is implemented. Owner decision 2026-12-02 for slice 9: the handoff thread is never due and takes no `--fold`. Slice 8 (open questions, #226) is implemented. Owner decisions 2026-12-02 for slice 8: a committed question's line is read from filenames alone; age retires a committed question as it does a miss; a miss counts on the front page of the store it was missed in; a missed text is taken as a key, whether `get` or `find` missed it. Slice 10 (export and import, docs) is implemented, which closes #186. Owner decisions 2026-12-02 for slice 10: an import never deletes a reply whose entry stays, and a replace takes the threads of the entries it removes; a reply on a key that will hold no entry is refused; the replies are hashed apart from the other sections, so 1.3.0 still imports the file.
**Scope:** all four issues ship in v1.4.0. This document orders the work; it does not move any of it.
**Builds on:** #188 (front page), #222 (an unreadable store file is an error), #216 and #224 (key collisions are refused).

## What is fixed already

These come from #186, #189 and #215 and are not reopened here.

- The agent-facing surface is three verbs: `context` (front page), `get` (open a thread), one reply verb. `set` keeps creating and editing posts.
- The post is the current truth and stays editable. Replies are append-only and never load at bootstrap, except handoff notes (#215 step 2, below).
- A reply's identity is the **committer**, not the agent. The agent name identifies the harness, so two people on Claude Code report the same one.
- Per-agent key prefixes are rejected. Store files are never hand-edited.
- A key is a leaf or a parent, never both, and a write that would break that is refused (#224). Keys compare case-insensitively (#216).

## Decisions for the owner

Each has a recommendation. The design below assumes the recommended option. The owner took every recommended option on 2026-11-27.

| # | Question | Options | Recommended |
|---|---|---|---|
| **O1** | What identity is committed in a reply? | (a) a handle plus 4 hex of the email's hash, `kory-3fa2` · (b) the raw git `user.email` · (c) a configured name | **(a)**. The store is committed and shared, so a raw email is published with it. The hash keeps two people with the same handle apart. |
| **O2** | How does `get` show a thread? | (a) text and MCP print the post, then the replies; `-p` stays value-only with a one-line pointer on stderr; `--json` adds `result._replies` · (b) replies only behind `--thread` · (c) `-p` appends replies | **(a)**. Scripts read `-p` as the bare value. `_replies` cannot collide with a key, so `.result[key]` stays a string. A flag would be a fourth thing agents have to know. |
| **O3** | How is the handoff written, and what leads the banner? | (a) `reply context.next_session`; `set` on that key still writes the post and warns; the banner shows the newest of post and notes, with other notes from the last 7 days as one line each · (b) `set` on the handoff key is silently routed to a note file | **(a)**. Under (b), `set` stops writing what `get`, the audit log and the handoff readers expect. See the two exceptions under [Handoff](#215-step-2--the-handoff-and-status-entries). |
| **O4** | How do status entries such as `project.inFlight` stop colliding? | (a) sessions append `changed` replies and the post is rewritten when they are folded in; a post with unfolded `changed` replies carries a visible marker · (b) also render those replies under the pinned post at bootstrap · (c) no mechanism: split the entry into per-topic keys | **(a)**, knowing its limits: it is a convention plus a nudge, the post lags between folds, and two concurrent folds still collide (step 3 handles that). |
| **O5** | How are two edits to one post resolved? | (a) `rvr resolve <key>` prints both sides; `--keep ours\|theirs` writes one and saves the other as a `note` reply · (b) the newer `meta.updated` wins automatically · (c) a git merge driver | **(a)**. #222 made the side the user's call. (b) trusts clocks across machines. (c) needs `git config` in every clone, and the store can only seed files. |
| **O6** | May the front page differ per clone? | (a) local misses, marked as local, plus committed `question` replies · (b) committed questions only | **(a)**. The miss log is per machine; hiding it leaves the section empty for most stores. |
| **O7** | Who declares replies settled, and what happens to the files? | (a) `set <key> … --fold` (MCP `fold: true`) deletes the reply files visible in that clone · (b) a separate verb · (c) any edit of the post retires older replies | **(a)**, with deletion. (c) loses replies nobody incorporated. A comment on #84 already rejected an archive folder: git keeps the history. |

Two points need an explicit yes beyond picking options:

- **O3 deletes files.** Under (a), a writer's older handoff notes are removed when they write a new one. #215 sanctions showing a reply at bootstrap; nothing yet sanctions that deletion.
- **#227 departs from its issue text.** The issue says compaction is "driven by #84's signals". #84 is unbuilt and unmilestoned, and its coldness signal is per machine. The design below defines "settled" from committed state only. If #84 must come first, it joins the milestone.

## #189 — replies

**Layout.** One flat directory per store:

```
.reverie/_replies/<key>@<YYYYMMDDTHHMMSSmmmZ>-<n|v|c|q>-<who>-<6hex>.json
```

- Entry scans skip names that start with `_`, and a key cannot start with `_` (`isEntryFilename`, `isValidEntryKey` in `src/utils/directoryStore.ts`). The post therefore never becomes a parent, and neither function changes.
- A unique name per write means two clones adding replies never conflict in git.
- The suffix is fixed-shape lowercase and parsed from the right, because a key may contain any character except `/` and `\`. The key part compares case-insensitively.
- A per-key directory, as #189's example shows, would need a stat per thread on every bootstrap. The flat directory needs one.

**File.** `{ "reply", "type", "meta": { created, by, agent, commit? } }`. It has no `value` field, so `parseEntryWrapper` can never load one as an entry. Types: `note`, `verified` (carries a commit SHA), `changed`, `question`.

**Cache.** The store's directory-mtime fast skip is untouched. Replies get their own index (count, last date and handle, open questions, unfolded changes), built from filenames only, behind its own mtime token on `_replies/`. An atomic write creates its temp file beside the target, so a new reply moves the mtime of `_replies/` and not the store's. Cost per `context`: one extra stat when nothing changed, one readdir when something did. Reply writes do not bump the epoch.

**Verb.** `rvr reply <key> [--type note|verified|changed|question] [--commit <sha>] <text>` and `reverie_reply`. The key must be an existing leaf, except the handoff key. A reply lands in the store that holds its post. The verb refuses where `set` refuses (an unresolved project). Two stored keys that fold to one thread are refused, naming both; on a disk that keeps both forms, NFC and NFD spellings would otherwise share a thread. No short flag for `--type` (`context.shortFlagAudit`).

**`get`** (per O2). A `get` of one entry prints the post as before, then `Replies (2):` and one line per reply, oldest first: `- 2026-08-28 14:03Z kory-3fa2 (verified 1a2b3c4): <text>`, the time in UTC. A reply's further lines are indented, so no reply text starts a line the way a reply does. `-p` keeps stdout the bare value and says on stderr that there are replies; `--json` adds `result._replies` (`{ type, by, created, text, agent?, commit? }` each, `created` an ISO time) only when there are some. The replies are those of the store that holds the entry, as the read found it. A listing, a subtree and a key with no entry open no thread, and until the handoff slice that includes the handoff key with notes and no post. Reply text is printed as stored: it is never interpolated and `run` cannot reach it. A store without `_replies/` reads byte for byte as before.

**Front page.** ` (3 replies, last 2026-08-28 by kory-3fa2)` after the age tag on every line, pinned or indexed (owner decision 2026-12-01), sized through the same path as the age tag so the budget sees it. The date is the newest reply's, in UTC; the writer is the full handle. A key takes the thread of the store that holds its entry, as a read finds it: a project entry over a global one does not take the global post's. JSON adds `result.replies` (`{ count, last, by }` per key), beside the entries, so `.entries[key]` stays a string. A store without `_replies/` renders byte for byte as before, and an unreadable `_replies/` shows no counts and no warning.

**Identity** (resolved at write time only, `src/utils/committer.ts`): `RVR_COMMITTER`, then `git -C <store> config --get user.email`, then the `committer` setting (`rvr config set committer <email or name>`, owner decision 2026-11-30), then `unknown` with a warning. git is asked the way `src/utils/trackedKeys.ts` asks it (#315): only inside a work tree, from the home directory, no shell, a timeout. The MCP server's working directory is not the project, hence `-C`. #45 can reuse the resolver later.

**Handle** (O1, pinned by tests in slice 1): the identity is put in Unicode NFC, trimmed and lower-cased; the 4 hex are the start of its SHA-256. The short name is the part before the last `@` (all of it when there is none), kept to `[a-z0-9]` and cut at 16 characters; a GitHub noreply address gives its user name; nothing left gives `user`. So `Ada.Lovelace@example.com` is `adalovelace-e814`. `unknown` has no hash, so no real identity produces it. A key takes replies up to 178 UTF-8 bytes: the reply filename, with the longest handle and the write's temp suffix, must fit in 255.

**Lifecycle.** `rename` moves the thread; `remove` cascades; `copy` does not copy replies; `data reset` deletes them; export and import gain a `replies` section. Backups already recurse. Each cascade is decided from filenames under the store's lock and done after the write commits. A failure leaves the files behind for lint and never loses a reply the post still has. A thread a remaining key still folds to stays. A rename moves by renaming the key part only, so a clone's over-long key still moves; it refuses a new key too long to take replies. A default-scope rename of a global entry copies it, and the thread stays with the global post.

**Orphans** (owner decisions 2026-11-30): a thread whose key no stored entry owns (a merge, a failed cascade, a 1.3.0 `rm`) fails `lint` with `INVALID_INPUT`. A new entry at that key would take it as its own. The handoff key is exempt. `rm <key>` removes the orphaned thread of the key and of keys under it when the store it writes holds no entry there, even if the other store does (it then says so). An entry file the store cannot read still owns its thread, so no cascade or orphan removal takes that thread. Handoff notes with no post are no orphans: a removal of the namespace they sit in leaves them, and only a removal of the handoff key itself takes them.

**An unreadable reply file** is a new kind beside entry and sidecar (`reply`; `_replies` itself has no key). `get` of its entry and `lint` report it, and no other command warns: the store's scans never list one. It never blocks the post: `get` warns (stderr, `warnings[]` with `STORE_UNREADABLE`, a block of its own over MCP), leaves the file out and still succeeds. The count `get` prints is of the replies it shows; the front page counts filenames, so the two differ while a reply file cannot be read.

**Guard and logs.** The write-amp guard counts a reply as a write to the parent key (#189). The reply tool joins `classifyOp`. Audit `before` must not capture the post.

**Handshake budget.** The tool count is pinned by a test, at 21 with `reverie_reply`. Its description brought the total to 2,984 of 3,000 bytes. The built-in instructions are 2,022 of 2,048 bytes, so the reply clause (slice 6) has to replace words in the hand-off step, not add to them.

**Export and import** (as built, slice 10; `src/utils/replySection.ts`, `src/replyData.ts`). Replies ride with the entries, as a reset of the entries takes them: `data export entries` / `all` and `reverie_export` add `replies`, `{ <reply filename>: <file as stored> }`, only when an exported key has a thread, so a store without `_replies/` exports what it did. Each key's thread is the one of the store its entry is in (`entryStoreOf`), the handoff key's the one store its notes go to in that scope (`handoffStoreOf`), notes with no post included; an orphaned thread is not exported. Ciphertext in a reply (a `resolve` note from an encrypted side) is masked as `[encrypted]` unless `--include-encrypted`. A reply file that cannot be read is left out with a warning (stderr, or an MCP block of its own after the file's JSON). The envelope hashes the section apart from the others, `$reverie.repliesSha256` beside `sha256`, so 1.3.0, which hashes only the sections it knows, imports the file and leaves the replies out (owner decision 2026-12-02). A bare file carries replies only in the `all` shape: a bare `entries` file is the entries themselves, where `replies` is a namespace.

An import (both surfaces, both modes) writes each reply the store lacks, under its own name, to the store the import writes: writer, time, type and id stay, and importing a file twice adds nothing. Every reply is checked before anything is written, as the store would read it (a name `replyFilename` gives back, a body that agrees with it); so is the `[encrypted]` placeholder. Under the store's lock, a reply on a key that will hold no entry (the file's and the store's entries for a merge, the file's for a replace, entry files the store cannot read, the handoff key) refuses the import with nothing written (owner decision 2026-12-02). A replace takes the threads of the entries it removes (exact keys; a thread a key that stays folds to is spared), and never a reply whose entry stays (owner decision 2026-12-02): files removed, then files added, after the write commits. `--preview` lists both, `[remove] <key>: N replies (the entry goes)` before `[add] <key>: N replies`, and refuses what the apply would. A replace backs up first on both surfaces (the MCP one did not until #305 F26, owner decision 2026-12-02), and asks the same before its backup, so a replace refused for its replies leaves no backup behind. Other refusals are as they were (#305 F28): a CLI replace backs up before it validates its aliases and confirm sections (and its entries, when the file has no replies), and a replace refused under the store's lock (an alias that collides, say) has made its backup by then on either surface. An envelope that lists `repliesSha256` with no `replies` section is refused: the replies were taken out.

## #215 step 2 — the handoff and status entries

The handoff and `project.inFlight` are per-committer state under one shared key, which is why they collide at nearly every merge.

- **Handoff** (per O3): a handoff is a `note` reply on `context.next_session`. The banner shows the newest of the post and the notes. Readers that change: the banner (`src/utils/handoff.ts`), the context composer, the budget's never-dropped rule, and the write-amp exemption (handoff notes stay exempt).
- **Two exceptions to the fixed rules**, both confined to the handoff key: a reply is shown at bootstrap, and a writer's older notes are deleted by their next one. Notes are never retired when the identity is `unknown`.
- **Status entries** (per O4): sessions append `changed` replies; the post is rewritten at fold.
- **Migration:** none on disk. An existing handoff post stays and loses to newer notes. The instruction text ships in the binary, so generated `CLAUDE.md` / `AGENTS.md` files lag until regenerated; `set` on the handoff key keeps working and warns.

## #215 step 3 — `rvr resolve`

For the residual case, two edits to one post.

- `rvr resolve <key>` rebuilds both sides from index stages 2 and 3, and from the conflict markers in the file only outside a git work tree (#305 L66: the side a merge brought in can hold lines shaped like markers), and prints each side's value and `updated` time. In a work tree, a file git has no unmerged stages for is refused. Ours and theirs swap under a rebase, so it shows both and names neither as the default.
- `--keep ours|theirs` writes that side and saves the other as a `note` reply, so nothing is discarded. The note is dated at the other side's own `updated` (owner decision 2026-12-02) and written first; a failed post write takes it back.
- Sidecars (`rvr resolve _aliases`, `_confirm`): a key-wise merge of both maps, three-way when the merge base is at hand (stage 1, or diff3 markers outside a work tree), so an alias one side removed stays removed; a clash on one name needs `--keep`. So does one entry with a different alias on each side (an entry has one alias). Flags are the union: none is dropped. From the markers, every flag line in the file counts (#305 L65).
- It is the one writer allowed past #222's refusal, and only while the file classifies as a conflict. It does not run `git add`. CLI only.
- A modify/delete conflict leaves no markers. Only `resolve` and `lint`, through `git ls-files -u`, would see one.

## #226 — open questions on the front page

- A miss row has no project field today. Add it on both surfaces first; without it the section cannot tell stores apart.
- A question is the same key or `find` query missed in two sessions within 14 days, excluding namespace-wide (`*`) rows and anything written back since.
- It is answered by an entry at that key, a later non-question reply, or age.
- At most five lines, after the aliases and before the notices. Under budget pressure the section collapses to one line before any namespace is demoted. It is absent at `essential`.
- Committed `question` replies appear on every clone; local misses are marked as local (O6).

As built (slice 8):

- **Committed questions.** A thread whose newest replies are `question`s (`openQuestions` in the reply index), on a key the front page lists, from the store that holds the entry as a read finds it (the reply tag's rule); and on the handoff key when no listed key folds to it, from its handoff store, since that thread needs no post (#305 F55). The line is read from filenames alone, so no reply file is opened at bootstrap (owner decision 2026-12-02): `  arch.api: 2 questions, last 2026-11-28 by kory-3fa2`. A later reply of another type answers it; so does age: 14 days after the newest open question (owner decision 2026-12-02), and a fold.
- **Local misses** (`src/utils/openQuestions.ts`, pure). Rows of the last 14 days, with a key (namespace-wide rows have none), folded as replies fold a key. A line that is not a row (not an object, or a time that is not a finite number) is left out alone, and a row dated after now waits until it is not, so it ages out like any other and its date can be printed; a writeback dated after now answers nothing until then. A writeback answers the rows before it, its own included, so only misses after a key's newest writeback count. Two distinct sessions make a question. A row counts on the front page of the store it was missed in (owner decision 2026-12-02): a project page takes its project's rows (same `projectId`, or same directory, compared by real path so a symbolic link or an `RVR_PROJECT` spelling is the same one), and a page of the global store alone (`-G`, or no project) takes the rows with no project, which includes every row written before slice 2. A row does not say whether `get` or `find` missed it, so the text is taken as a key (owner decision 2026-12-02): it is answered when a default read of that store would find it — an entry at it, an entry under it, an alias by that name, or for the handoff key a handoff thread, which `get` opens with no post. The comparison folds case and Unicode form, as reply threads do, so `Api` is answered by an alias `api`. A `find` query is in practice answered by a writeback or age. Line: `  arch.storeTransactions: missed in 3 sessions, last 2026-11-26 (local)`; a text is cut at 60 characters, and one that is not a plain key is quoted as JSON, so it stays one line.
- **Order and size.** Committed questions first, newest first; then misses, most sessions first, then newest. At most five lines under `Open questions:`, and `Open questions (5 of 8):` when there are more. The section follows the aliases and precedes the notices, on both surfaces; it is absent at `essential`, and `full` lists every question. A store with no entry and a question shows the question rather than "No entries stored". A page with nothing to list names the handoff thread when it has one (`context.next_session has no post, and 1 reply: open it with rvr get context.next_session.`), and at `essential` the entries outside the pinned namespaces (`No pinned entries (project, commands, conventions); 3 other entries: use --tier standard to list them.`); neither line holds a miss phrase (#305 F55, F63).
- **Budget.** The section is sized with the fixed overhead. When the page does not fit, it collapses to `Open questions: 8, unlisted to fit the size budget (use --tier full to list them)` (MCP: `pass tier:"full"`) before demotion, and only when that line is shorter than the list. A collapse counts as degraded. `--size-only` counts the section as listed (every question at `full`), reports `questions` (the count) when there are some, and when the page exceeds the budget names collapsing them among what the bootstrap will do; `full` bypasses the budget, so it always fits (#305 F57).
- **JSON.** `result.questions` (`{ count, shown }`), beside the entries, only when there are some: `shown` is what the text lists: five, every one at `full`, none when collapsed. Each is `{ key, from: "reply", count, last, by }` or `{ key, from: "miss", sessions, last, local: true }`, `last` an ISO time.
- **Instructions.** The CLI instructions gain one line on the section. The MCP instructions and tool descriptions have no room (see #227).
- **Hit detection.** The section's own words hold none of the MCP miss phrases, so a bootstrap that lists questions is still a hit. A missed text is printed as typed, so a query containing "not found" makes that bootstrap a miss, as an entry value containing it already does (Risks).

## #227 — compaction

- **Settled** is defined from committed state only. Superseded replies retire mechanically: an older `verified`, and a writer's older handoff notes. Everything else retires by `--fold` (O7).
- A thread is **due** at five replies, or at any `changed` reply on a pinned post. That shows in the index-line tag and in a new section of `rvr stale`.
- Local read counts only order that list. They decide nothing, because they differ per machine.

As built (slice 9):

- **Retirement.** A new `verified` reply removes every older `verified` reply on its thread, by any writer: a verification says the post held at a commit, and the newest is the one a reader needs. Done after the write, as for handoff notes; a failure leaves the older reply and warns, and never fails the reply.
- **`--fold`.** `set <key> <value> --fold` (MCP `reverie_set` with `fold: true`) writes the post and deletes the key's thread in the store written. It deletes every reply visible in that clone, of every type. The files are decided in the same store write, under its lock, from filenames, and removed once it commits, as `rm` takes a thread. It prints `Folded 3 replies into 'arch.api'.` (`result.folded`). A reply that cannot be removed stays in the thread, named in a warning, and the write stands: `Folded 2 of 3 replies into 'arch.api'.` A key typed in another form than the store lists it (`café` in NFC, stored in NFD, on a disk that opens both as one file) folds that entry's thread. Refused before anything is written: no value (`-a` or `--confirm` alone), a batch, the handoff key, a key whose thread another stored key shares (case or Unicode form, as `reply` refuses it), and a global-only entry with replies, written to the project store (the default scope inside a project, or MCP `scope: "project"`, owner 2026-12-02 on review R4): the write would make a project entry over it and fold nothing, and the refusal names `-G` / `scope: "global"`. Under the lock, a key that folds to the same thread spares it.
- **Due.** The front-page tag ends `, fold due` (` (5 replies, last 2026-08-28 by ada-e814, fold due)`), and JSON adds `due: true` to that key's `result.replies` entry. Whether a thread is due is decided before the budget steps, from the pinned namespaces rather than from where the budget puts the line, so the tag the budget sizes is the tag that prints. A thread that is not due renders as before. The handoff thread is never due (owner decision 2026-12-02): each writer's new note already retires their older ones, and a fold there would delete other writers' current notes.
- **`stale`.** After the stale entries, whatever the days threshold, a section lists the threads due among the entries in view (`2 threads due for a fold:`, then `arch.api  5 replies` or `project.status  1 reply, 1 changed`), with how to fold one. A thread in the global store needs the global scope to fold, inside a project or outside one: when every thread listed is global the hint's commands carry `-G` (MCP `scope "global"`); when the list holds both stores', each global one ends `[global]` and the hint says to add `-G` for it. JSON adds `result.due` (`{ key, store, replies, changed, last, by }` each) beside `stale`, only when there are some. The list is ordered by this machine's reads of each key (audit-log `get` rows from the last 30 days, in this project), then by length, then by key. Read counts are asked only when there are two threads to order.
- **Instructions.** The CLI instructions gain one line on `fold due`. The MCP instructions (2,041 of 2,048 bytes) and tool descriptions (2,993 of 3,000) have no room. An MCP agent learns the fold from `reverie_stale` and the `fold` parameter's description.
- **`get`** (owner's yes, 2026-12-02, beyond the two surfaces above): under a thread due for a fold, one line says what to do, with the command: ``Due for a fold: rewrite the entry to take in what these replies settled, then `rvr set arch.api <value> --fold`.`` A post in the global store adds `-G` (MCP: `and scope "global"`), inside a project or outside one: a default-scope write goes to the project's store in one and is refused (#99) in the other. Over MCP the line ends `reverie_set it with fold: true`. `-p` prints it on stderr after the pointer, and `--json` adds `result._foldDue: true` beside `_replies`. It is counted from the replies `get` read, with the pinned set from the store entry `system.bootstrap.pinned` as a read finds it, which is how the front page resolves it.

## Slices

Each is one PR with its own tests.

| # | Slice | Size | Needs |
|---|---|---|---|
| 1 | Store layer: `utils/replies.ts`, `utils/committer.ts` (new files only) | M | O1 decided |
| 2 | Miss rows carry the project | S | nothing |
| 3 | The reply verb, the remove / rename / reset cascade, orphan `lint` | L | 1; #216 and #224 merged |
| 4 | `get` opens the thread | M | 1; #216 and #224 merged |
| 5 | Front-page reply counts | M | 1 |
| 6 | Handoff thread | M | 3, 5 |
| 7 | `rvr resolve` | M–L | #216 and #224 merged; the keep-the-other-side note needs 3 |
| 8 | Open questions | M | 2, 3, 5 |
| 9 | Compaction | M | 3, 4, 5 |
| 10 | Export / import, docs, smoke lines; close #186 (done) | S–M | all |

Slice 2 can start now. Slice 1 can start as soon as O1 is decided, since it carries the committer identity, and the two can run in parallel. Slices 3, 4 and 5 can run in parallel once 1 lands. Slice 7 can run beside 4–6. No reply file can exist before slice 3, which carries the cascades, so nothing is orphaned in between.

Which issue each slice closes: #189 after 3–5; #215 after 6 and 7; #226 after 8; #227 after 9; #186 after 10.

## Risks

- **The miss signal is thin.** This machine's log has 43 rows, mostly `find` queries or namespace-wide rows, with three writebacks. The open-questions section will usually be empty until committed `question` replies exist.
- **False misses over MCP.** Hit detection matches "not found" anywhere in a response, so reply text containing that phrase would count a read as a miss.
- **`-p` and stderr.** Agents commonly pass `-p`. Whether a given harness shows stderr to the agent is unverified, so the pointer to a thread may go unseen.
- **Clocks.** Reply order and "newest" trust each machine's clock.
- **Old advice persists.** `_README.md` is seeded without overwriting, so existing stores keep the pre-`resolve` text about conflicts.
- **Security gate.** This adds a clone-supplied read surface (`_replies/`) and a second git subprocess (the first is #315's `trackedKeys.ts`). Both belong in the security audit before the release.
- **Dependencies outside the milestone.** #140 (miss-path surfacing), #84 (entry health) and #45 (attribution) are unmilestoned. This design does not wait for them: #226 reads the miss log itself, #227 does not use #84's signals, and #189 ships its own identity resolver.

## Verified against the code

The claims above about existing code were checked on `main` at `41ce9df`: the `_` filename and key rules, `parseEntryWrapper` requiring `value`, the directory-mtime fast skip, the atomic write's temp-file placement, the miss row's fields, the handshake test's three caps and the current instruction size, the write-amp gate and its handoff exemption, and the absence of any git subprocess in `src` (true then; #315 added one). Not checked by running anything: the shape git leaves in a conflicted entry file beyond what #215 and #222 already reproduced, and the parameter-description budget.
