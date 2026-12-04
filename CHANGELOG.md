# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/), and this project adheres to [Semantic Versioning](https://semver.org/).

## [Unreleased]

### Added

- **Forum threads: replies to an entry** ([#186](https://github.com/seabearDEV/reverie/issues/186), [#189](https://github.com/seabearDEV/reverie/issues/189); design: `docs/design-189-forum-threads.md`). An entry is a post, the current truth that `set` rewrites. Replies are its talk page: append-only, one file per reply in `.reverie/_replies/`, named `<key>@<UTC time>-<n|v|c|q>-<writer>-<6 hex>.json`. Every reply takes a new name, so two clones adding replies never conflict in git, and replies never load at bootstrap (handoff notes aside, below).
  - **`rvr reply <key> [--type note|verified|changed|question] [--commit <sha>] <text>`** and `reverie_reply` (21 MCP tools). The key must be an entry, or the handoff key; the reply goes to the store that holds the entry. A `verified` reply names the commit it checked.
  - **The writer is the committer, not the agent**: `RVR_COMMITTER`, then git's `user.email`, then the new `committer` setting (`rvr config set committer <email or name>`), else `unknown` with a warning. It is stored as a handle, the short name and 4 hex of a SHA-256 of the identity (`Ada.Lovelace@example.com` is `adalovelace-e814`), so a committed store never publishes an email.
  - **`get` opens the thread**: the post, then `Replies (2):` and one line per reply, oldest first, `- 2026-08-28 14:03Z kory-3fa2 (verified 1a2b3c4): <text>`. `-p` keeps stdout the bare value and says on stderr that there are replies; `--json` adds `result._replies`. Reply text prints as stored: never interpolated, and `run` cannot reach it. A reply that holds ciphertext (a `resolve` note kept from an encrypted side) shows `[encrypted]` for that line, as an export does ([#305](https://github.com/seabearDEV/reverie/issues/305) F58).
  - **The front page counts them**: every line of an entry with a thread, pinned or indexed, ends ` (3 replies, last 2026-08-28 by kory-3fa2)`; JSON adds `result.replies`.
  - **A thread follows its post**: `rm` takes it, `rename` moves it, `copy` takes none, `data reset entries` removes them all, and backups include them. A thread whose entry is gone (a 1.3.0 `rm`, a merge) fails `rvr lint` with `INVALID_INPUT`, and `rvr rm <key>` clears it. A reply file that cannot be read is reported by `get` and `lint` and never blocks the post.
  - **Export and import carry them**: `data export entries` / `all` and `reverie_export` add a `replies` section, each reply file as the store holds it, when there are replies to carry: an exported entry's thread, or handoff notes. It has its own hash, `$reverie.repliesSha256`, so 1.3.0 still imports such a file and leaves the replies out. An import writes each reply the store lacks under its own name, so importing a file twice adds nothing. A merge or a replace never deletes a reply whose entry stays, except one an imported reply supersedes, as a write would (a writer's older handoff note, an older `verified` reply); a reply dated more than 5 minutes ahead supersedes nothing, and a reply a stored one supersedes is not written ([#305](https://github.com/seabearDEV/reverie/issues/305) F59). A replace takes the threads of the entries it removes. Refused with nothing written (`INVALID_INPUT`): a reply on a key that will hold no entry, and the `[encrypted]` placeholder an export writes for a reply holding ciphertext (export with `--include-encrypted` to carry it; from a file exported that way, a reply that reads `[encrypted]` imports as written, F60). `--preview` lists the replies a replace removes, the ones the import adds and the stored ones it retires.
- **The handoff is a thread** ([#215](https://github.com/seabearDEV/reverie/issues/215) step 2). `rvr reply context.next_session <text>` leaves a handoff note, a file of its own that never conflicts in git, and the banner leads with the newest of the post and the notes, then lists the other handoffs of the last 7 days (at most 5, then a count). A handoff dated more than 5 minutes ahead leads only when every one is, the nearest first, as `dated in the future` (`--json`: `future: true`, no `ageDays`); otherwise it is listed under Earlier after the dated ones, and `resolve` never writes a note dated after now ([#305](https://github.com/seabearDEV/reverie/issues/305) F48). A writer's new note removes their older ones. `set` on the key still writes the post, and warns. Notes go to, and are read from, the store a `set` in that scope writes. The generated `CLAUDE.md` / `AGENTS.md` carry the instruction text of the version that wrote them: regenerate them to tell agents to write the handoff with `reply`.
- **`rvr resolve <key>`: settle a merge conflict in a store file** ([#215](https://github.com/seabearDEV/reverie/issues/215) step 3). It rebuilds both sides of a conflicted entry from git's index, and from its conflict markers only outside a git work tree, and prints each side's value and time. `--keep ours|theirs` writes that side and saves the other as a `note` reply dated at that side's own last update (never later than now), so nothing is discarded. `rvr resolve _aliases` and `_confirm` merge both lists name by name, three-way when the merge base is at hand, and need `--keep` only where the two sides clash. Outside a git work tree (yadm, vcsh, a `--git-dir` repository, a store in no repository) either side's text can imitate the markers, so `resolve <key>` shows both sides marked untrusted and keeps neither, `resolve _aliases` refuses, and both name the way out: the version control that tracks the store, or by hand; `resolve _confirm` still merges, keeping every flag line ([#305](https://github.com/seabearDEV/reverie/issues/305) F53, F72). A key stored beside a twin (another case, Unicode form or long s, on a disk that keeps both) is refused whatever its two sides hold (F39). `lint` reports a modify/delete conflict, which leaves no markers. The commands its hints print run as printed (F23, F51). CLI only; in a git work tree, mark the file resolved with `git add` afterwards.
- **Open questions on the front page** ([#226](https://github.com/seabearDEV/reverie/issues/226)). An `Open questions:` section, after the aliases, lists up to five: threads whose newest replies are questions (`  arch.api: 2 questions, last 2026-11-28 by kory-3fa2`), and keys that reads on this machine missed in two sessions within 14 days (`  arch.storeTransactions: missed in 3 sessions, last 2026-11-26 (local)`). A question is answered by a later reply of another type or by a fold, a miss by an entry, an alias or a write at that key, and both by age, after 14 days. Under budget pressure the section collapses to one line before any namespace is demoted; it is absent at `essential`, and `full` lists every question. JSON adds `result.questions`.
- **Compaction: fold a thread into its post** ([#227](https://github.com/seabearDEV/reverie/issues/227)). A thread is due for a fold at five replies, or at any `changed` reply on a pinned entry: its front-page tag ends `, fold due` (JSON `due: true`), `get` says what to do, and `rvr stale` lists the due threads. `rvr set <key> <value> --fold` (MCP `reverie_set` with `fold: true`) writes the post and deletes the thread visible in that clone: `Folded 5 replies into 'arch.api'.` The handoff thread is never due. A new `verified` reply retires the older `verified` replies on its thread.
- **Documentation** ([#322](https://github.com/seabearDEV/reverie/issues/322)). The README is now a front door, with a session you can follow. `docs/` gains concepts (entries as seeds, posts and threads, the front page, project and global stores, CLI and MCP, sharing a store through git, running commands), guides (getting started, working with agents, teams, using the CLI) and a reference. The command and MCP tool pages are generated from the binary (`scripts/docs/generate.mjs`), and `scripts/docs/check.mjs` checks every page's commands, options, codes, variables, settings, links and example sessions against a build; the Docs workflow runs both on pull requests. The site, reverie.seabear.dev, is built from the user pages at each release (`.github/workflows/docs-site.yml`) and checked for links and for anything a strict Content-Security-Policy would block.

### Changed

- **Index-first bootstrap** ([#188](https://github.com/seabearDEV/reverie/issues/188); [#186](https://github.com/seabearDEV/reverie/issues/186) step 1). `reverie_context` / `rvr context` is now a front page: pinned namespaces (`project.*`, `commands.*`, `conventions.*` by default; per-store override via a `system.bootstrap.pinned` entry) render in full, and every other entry — `arch.*` included, which the standard tier used to hide — renders as one line: key, first-line gist, and the bytes you get by opening it with `rvr get <key>`. Entries that fit on one line render whole, so small stores are unchanged. The size budget now demotes pinned namespaces to index lines before it drops anything (`[demoted to index: …]`), which makes the pathological overflow case effectively unreachable. JSON adds `result.index` (`{ gist, bytes, truncated }`) and `result.pinned`; context telemetry/audit rows gain `tier`, `pinned`, `indexed`, `demotedNamespaces` — and CLI rows carry `degraded` for the first time. New config key `bootstrap_gist_chars` (default 160). Measured on three real stores (standard tier, plain output, 38KB budget (the default at the time) / 140KB budget): Reverie 65KB → 23KB / 43KB; Tesserae 139KB (already shedding) → 38KB / 88KB; Taptory 111KB → 24KB / 84KB. `--tier full` is byte-identical to before.

- **CLI sessions are detected under Claude Code** ([#207](https://github.com/seabearDEV/reverie/issues/207)). Every `rvr` invocation used to be its own session unless the agent exported `RVR_SESSION`, which a static harness env block cannot do per session — so on the daily CLI surface the write-amplification guard never fired and nothing grouped calls by agent session. The session id now resolves as `RVR_SESSION` if set, else the harness's own session id when the env fingerprint identifies one that exports it (Claude Code: `CLAUDE_CODE_SESSION_ID`), else per-process as before. **On upgrade, Claude Code sessions get `WRITE_AMP` warnings (3rd write of a key within 30 minutes; the handoff is exempt, next entry) and miss-path tracking with no configuration**, and a state file per session under `~/.reverie/sessions/` (pruned after 24h). Telemetry and audit rows carry `sessionDetected: true` when the id was detected. Detection keys on the harness fingerprint, not the agent name, so it works where `RVR_AGENT_NAME` is set. Measured cost: +0.3ms per `get`, +0.9ms per `set`. Not yet verified: whether Claude Code subagents share the parent's id, and whether a resumed session keeps it.

- **The handoff is exempt from the write-amplification guard.** `context.next_session` is rewritten as a session progresses, by design, and the guard's advice — consider whether the entry has stabilized — does not apply to it. MCP sessions have always warned on its third rewrite inside 30 minutes; with session detection ([#207](https://github.com/seabearDEV/reverie/issues/207)) every Claude Code CLI session would have too. `reverie_set` / `rvr set` on that key is no longer counted and never warns, on either surface and through an alias. It is the only exempt key — exact match, no prefix, no setting — and every other key behaves as before.

- **Token estimates in `rvr stats` assume 3 bytes per token, not 4** ([#204](https://github.com/seabearDEV/reverie/issues/204)). A dense store measured about 2.35 bytes per token; prose runs about 4. Every estimate — tokens saved, delivery cost, net savings, observed exploration cost — now divides by one constant, `BYTES_PER_TOKEN` = 3, so reported token figures are about a third higher than before for the same bytes. Reporting only: the bootstrap budget is in bytes and does not move.

- **A bootstrap's estimated savings count the entries it showed, not its bytes.** `rvr stats` credits each `context` call 200 tokens per entry, and took the entry count as response bytes ÷ 80 — an estimate from when every entry was one short line. On the index-first front page, where pinned entries are shown in full, that counted about 2.5 entries for each one shown on this repo's store, and it credited the same page more when read with `--json`, whose envelope is larger. Context rows have carried the real counts (`pinned`, `indexed`) since [#188](https://github.com/seabearDEV/reverie/issues/188); the estimate now uses them, and falls back to bytes ÷ 80 for rows logged before. **Reported bootstrap savings fall** for the same activity (about 59K → 24K tokens per call on this repo's store). Reporting only.

- **Index gists narrow before any line is dropped** ([#211](https://github.com/seabearDEV/reverie/issues/211)). An index line is ~225 bytes at the default 160-character gist, so a store of a few hundred entries could not fit a channel-sized budget and the drop order made most of it invisible again. Between demotion and dropping, every index gist now shrinks to one shared width — 80 characters, then 40, then keys only (`key: … [+1.6K]`, the key and what opening it costs) — stopping at the widest that fits. `bootstrap_gist_chars` is the maximum; a line is never made longer, so short values still render whole. The footer names the width (`gists cut to 40 chars` / `keys only`), JSON adds `result.gistChars`, and context telemetry/audit rows gain `gistChars`. Measured on a 326-entry, 677KB store shaped like the one that prompted this: at the 28KB default 131 entries were visible before and all 326 are now (keys only, 26.1KB rendered); at 38KB, 176 before and all 326 now (40-character gists).

- **Bootstrap fits the delivery channel** ([#212](https://github.com/seabearDEV/reverie/issues/212)). Default `bootstrap_max_response_bytes` lowered 38KB → 28KB: Claude Code's Bash tool inlines at most 30,000 characters of a command's output and saves anything larger to a file the model sees as a 2KB preview, so a budget-filling bootstrap at the old default was persisted, not read (51 of 51 in one user's store over a month; the same on MCP at 50KB). The handoff banner now leads the output on both surfaces and the `[demoted to index: …]` / `[trimmed: …]` notices move to the end beside the tier footer, so a truncated preview shows the handoff instead of the warning. Stores between 28–38KB will start seeing demotion; the old ceiling is one `rvr config set bootstrap_max_response_bytes 38912` away. Installs created before this release carry the old default (38912, or 51200 from before 1.2.0) as an explicit value in `config.json`, because first run persisted every default — which is also why the 1.2.0 lowering never reached pre-1.2.0 installs. The one-time config cleanup ([#213](https://github.com/seabearDEV/reverie/issues/213), under Fixed) drops those values, so these installs get the new default. The config comment's token math is corrected too: measured ~2.35 chars/token on an identifier-heavy store, not 4.

- **Miss-path rows name the project** ([#226](https://github.com/seabearDEV/reverie/issues/226)). The front page's open questions (under Added) count a miss on the page of the store it was missed in. A row in `~/.reverie/miss-paths.jsonl` now carries `project` and `projectId`, the fields a telemetry row has, when the read that missed looked in a project store: the window keeps the project of the call that opened it, so a CLI window closed from another directory still names the one it missed in. Neither field is written for a read of the global store alone (`-G`, MCP `scope: "global"`, or outside any project); rows from before carry neither.

- **A reference that does not resolve no longer makes an entry unreadable** ([#202](https://github.com/seabearDEV/reverie/issues/202)). One stored value gave four answers: `set` accepted `Use ${EMPTY} …` silently, plain `get` failed with exit 1, `get --json` returned it raw with no warning, and `lint` passed. A store documenting a tool with `${VAR}` syntax lost 24 entries to plain `get` this way. `get` of a key or a namespace now gives one answer in every form — plain, `-p`, `--json`, a `-v` listing, and `reverie_get` of a key or a subtree: the value comes back as written, with a warning — stderr in text mode, `warnings[]` code `INTERPOLATION_UNRESOLVED` in JSON, a `warning:` line over MCP. (`find`, `get --tree` and `reverie_get` with no key already showed such a value as written; they still do, without the warning.) A reference to an entry whose file cannot be read is handled the same way, and the warning names that entry. **This changes the exit code of `rvr get` on such an entry from 1 to 0.** `set` warns when it stores one (a batch `set a=… b=…` checks once, after its last pair, so a pair may refer to a later one; a value that is encrypted, or typed at the masked `--prompt`, is not inspected — the warning quotes the reference), and `rvr lint` lists them on a default run (it was one heuristic of `--seed-quality`). Unchanged: `run` refuses a command with an unresolved reference, `${key:?message}` and a cycle still fail a read — also when an unresolved reference comes before them in the value — `$(key)` is never executed by a read, and `\${name}` stores literal text. A subtree listing that hit a `:?` entry printed a stack trace; it now prints the one-line error. `get --source --json` ignored `--source` and resolved the value; it now returns the stored text, as `get --source` does (kept by owner decision, 2026-11-28).

- **A handoff post dated in the future says so** ([#305](https://github.com/seabearDEV/reverie/issues/305) F48). A `context.next_session` post whose time is more than 5 minutes ahead (a clock that runs fast) led the banner as "just now", with a negative `ageDays`. It now reads `dated in the future`; `result.handoff` drops `ageDays` and adds `future: true`.

- **Seed advice states the principle instead of naming an entry** ([#305](https://github.com/seabearDEV/reverie/issues/305) F33). `rvr lint --seed-quality` and the write-amplification warning (`WRITE_AMP`, `reverie_set`, `reverie_reply`) ended by pointing at `conventions.seedDensity`, an entry only Reverie's own store holds. They now say it in one line: an entry should carry what a model could not infer (paths, identifiers, decisions). When the warning fires is unchanged.

### Fixed

- **Output reaches a pipe whose reader falls behind** ([#305](https://github.com/seabearDEV/reverie/issues/305) L64, was F22). 1.3.0 lost everything `get`, `get -p`, a listing or `rvr context` printed past the first 65,536 bytes when stdout was a pipe whose reader lagged, and exited 0, so `rvr get <key> -p | rvr set …` could store a cut value. The cause was the Bun it was built with: once anything had read `process.stdout`, its `console.log` dropped what a full pipe refused. Bun 1.4.3 and later wait for the pipe instead ([oven-sh/bun#43868](https://github.com/oven-sh/bun/pull/43868)), and `scripts/sea-build.js` now refuses to build a binary with an older one. CI and the release workflow install the one Bun `.bun-version` names (1.4.5), not the latest (#305 F1).
- **A key that APFS reads as a stored one is that entry, on every disk** ([#305](https://github.com/seabearDEV/reverie/issues/305) L61, L63). On a disk that keeps both spellings (Linux ext4), `café` written with `é` as one code point (NFC) and as `e` plus a combining accent (NFD) were stored as two entries, and so were `sx` and `ſx` (long s) or `file` and `ﬁle` (the fi ligature); a checkout on APFS kept one of the two files. A write of such a spelling beside a stored key (`set`, `copy`, `rename`, `import`, `edit`) is now refused there (`INVALID_INPUT`, naming the stored key and its spelling), as APFS already refused the ligature and the long s (#246), and an import file holding two such keys is refused on every disk. Where the disk folds Unicode forms nothing changes for them: the write opens the stored entry's file and replaces its value. A pair already stored stays writable under either spelling, and fails `rvr lint` (`INVALID_INPUT`, listed with the case pairs, `result.caseCollisions[].form: true`; F73). A refusal names every way the two spellings differ: case, Unicode form and letters (F38). The fold matches APFS for every character of the BMP and plane 1, measured on macOS. Reply threads compare keys the same way (F42): `k.sx` and `k.ſx` share one thread, so a clone of a tree holding both no longer shows one key's replies under the other or calls them orphaned; a reply to either, and a `resolve` of either conflicted, is refused (`INVALID_INPUT`, "would share one thread") until one is renamed or removed, as for one key in two Unicode forms.
- **`rm` decides about unreadable entries under the key while it holds the store's lock** ([#305](https://github.com/seabearDEV/reverie/issues/305) L62). The check ran before the prompt: an entry under the key that a merge made unreadable while the prompt waited stayed on disk, while the aliases pointing at it were dropped with the rest. The removal is now refused, writing nothing, as it is when the file is unreadable from the start (`STORE_UNREADABLE`), on the CLI and over MCP. `rename` already checked under its lock.
- **`reverie_import` backs up before a replace** ([#305](https://github.com/seabearDEV/reverie/issues/305) F26, owner decision 2026-12-02). The CLI's replace import writes a `pre-import` backup first (#74), and `reverie_reset` a `pre-reset` one, but an MCP replace wrote none: the entries it replaced, and since this release the reply threads of the entries it removes, could not be restored. It now writes the same backup to the same place, after the reply checks, so a replace refused for its replies leaves none.
- **An import preview outside a project refuses as the import does** ([#305](https://github.com/seabearDEV/reverie/issues/305) F29). From a directory in no project, `data import … --preview` and `reverie_import` with `preview: true` and no scope diffed the file against the global store, while the import they preview refuses there (`PROJECT_UNRESOLVED`). The preview now refuses the same way; with `-G` (`scope: "global"`) it previews the global store as before.
- **An entry named after a built-in object member shows its own value** ([#305](https://github.com/seabearDEV/reverie/issues/305) F21, F20, F69). For a key such as `toString` or `valueOf`, `get`, the `get` listing, `get --tree` and `reverie_get`'s tree showed `(function toString() { [native code] })` as its alias, and a merge import preview listed `[modify] toString: … → function toString() …` for a file without that key. This release's front page showed the native function as the value, listed the key at `--tier essential`, and failed under a tight size budget. Each now reads only the store's own keys.
- **`init --dry-run` says what init would do** ([#305](https://github.com/seabearDEV/reverie/issues/305) F32, F49). It printed "✓ Created: <dir>/.reverie" and, for an existing CLAUDE.md or AGENTS.md, "Would create". It now prints "Would create: <dir>/.reverie" and, for each of those files, whether init would create it, leave it (it exists), replace it (`--force`) or not write it (a link), then the template.
- **A count of one is singular** ([#305](https://github.com/seabearDEV/reverie/issues/305) F35, F71). `rvr find` "Found 1 match", `rvr lint` "1 entry outside recommended namespaces" and "(1 entry)", `rvr stale` and `reverie_stale` "1 entry not updated", `rvr audit` and `reverie_audit` "1 entry", init's "Scaffolded 1 entry.", `rvr topology` "1 session, … 1 pair", and the front page's footer and `--size-only` table "1 entry".
- **A name no key may have is refused as invalid input, in one line** ([#305](https://github.com/seabearDEV/reverie/issues/305) F7, F68). `alias set` with such a name or target (`__proto__`, a leading dot) printed a stack trace and answered `RUNTIME`; `set -a <such name>`, `set <such key>` and `copy` to such a key answered `RUNTIME` and printed "Failed to set entry:: Invalid …" (or "Failed to copy entry:: …"); `reverie_alias_set`, `reverie_set` and `reverie_copy` returned no error code. All now answer `INVALID_INPUT` before any other check and write nothing.
- **A failure line has one colon after its label** ([#305](https://github.com/seabearDEV/reverie/issues/305)). Every "Failed to …" line printed two: "Failed to run command:: …".
- **`--json` answers one envelope when a command fails before it starts its work** ([#305](https://github.com/seabearDEV/reverie/issues/305) F5). On a store directory that cannot be listed, `get`, `run`, `set`, `rm`, `copy`, `rename`, `confirm set` and `info` printed a stack trace and no envelope. They now answer `RUNTIME`, as `alias list`, `context`, `find` and `lint` did.
- **A store that stops being readable in the middle of a scan no longer reads as empty in that process** ([#305](https://github.com/seabearDEV/reverie/issues/305) F4). The scan recorded the directory as seen before it finished, so a later read in the same process skipped it, after the directory was readable again too.
- **`rm` outside a project refuses as every write does** ([#305](https://github.com/seabearDEV/reverie/issues/305) F17). For a name no store holds, `rm` from a directory in no project warned "not found" and exited 0; it now answers `PROJECT_UNRESOLVED` (exit 1), as every other default-scope write and `reverie_remove` already did. `rm -G` of such a name is still a warning with exit 0.
- **`rvr context` says what a store holds when its page lists nothing** ([#305](https://github.com/seabearDEV/reverie/issues/305) F63, F55). At `--tier essential`, a store whose entries are all outside the pinned namespaces printed "No entries stored", as an empty store does; it now counts them and says how to list them (`use --tier standard`; over MCP, `pass tier:"standard"`). A handoff thread with no post (replies to `context.next_session` alone) is named the same way, and its open questions are listed. Over MCP these pages count as hits, not misses; `--plain` and `--json` are unchanged.
- **A handoff post stored under another case leads the banner** ([#305](https://github.com/seabearDEV/reverie/issues/305) F56, F76). `CONTEXT.NEXT_SESSION` showed as an ordinary entry line; the front page now reads it as the post, as a disk that folds case does, and the budget never drops it.
- **`context --size-only --tier full` counts the page's overhead** ([#305](https://github.com/seabearDEV/reverie/issues/305) F57). It counted the entries only; it now counts the banner, the aliases and every open question, and the text line names the overhead.
- **`rvr context`'s trimmed and overflow notices name CLI commands** ([#305](https://github.com/seabearDEV/reverie/issues/305)). They told a shell user to use `reverie_get <key> or reverie_context tier:"full"` and `reverie_config_set`; on the CLI they now say `rvr get <key> or rvr context --tier full` and `rvr config set`. MCP's text is unchanged.
- **`rvr lint`'s namespace note says what a `.reverie/` store has** ([#305](https://github.com/seabearDEV/reverie/issues/305) F34). It pointed at custom namespaces in a legacy `.codexcli.json`, which no `.reverie/` store reads; it now says such a store has none, and that the namespace findings are warnings only.
- **`RVR_PROJECT` naming a legacy store keeps naming the project** ([#305](https://github.com/seabearDEV/reverie/issues/305) F10). `RVR_PROJECT=<project>/.codexcli` or `<project>/.codexcli.json` named the legacy store itself, which the first lookup migrates to `.reverie/`; from then on (for `.codexcli.json`, from the first command) reads used the global store and unscoped writes refused. Such a value now names the directory that holds it, looked up as the walk looks at a directory. With both `.codexcli/` and `.reverie/` there it uses `.reverie/` and leaves `.codexcli/` alone, where it failed with "Both … exist".
- **A process started beside another one migrating a legacy store finds the project** ([#305](https://github.com/seabearDEV/reverie/issues/305) F11). Each process migrates a legacy `.codexcli.json` or `.codexcli/` on its first lookup. Of a dozen started together, about 1 in 100 ran with no project: it looked for `.reverie/` before the other put it in place and for the legacy store after it was gone, or gave up after 31 ms waiting on the other's migration lock. Reads gave the global value and unscoped writes refused. The lookup, `RVR_PROJECT`'s included, looks again, and the migration waits for the lock as a store write does.
- **An entry file the store cannot read is unreadable, not missing** ([#305](https://github.com/seabearDEV/reverie/issues/305) F64, F3, F65, F66). In 1.3.0 and earlier, an entry file without read permission, a directory at `<key>.json` and a symbolic link read as absent: `get`, `run`, `copy` and `rename` said "not found", `rm` said "not found" and exited 0, and `set` over a mode-000 file replaced it, its value lost (`set -a` and `data import --merge --force` did the same); an alias under its name and an entry under it (`set a.b.c`) were accepted. Each is now reported as unreadable (`STORE_UNREADABLE`), as a file that does not parse is: no read takes it, no write replaces it, and `rm` asks for it to be replaced or deleted by hand. `set` over a symbolic link still replaces the link, never its target.
- **A key too long for its file name is refused before the write** ([#305](https://github.com/seabearDEV/reverie/issues/305) F12). A key over 229 bytes in UTF-8 is refused with `INVALID_INPUT` on every write surface, so that `<key>.json` and the temporary file it is written through fit in 255 bytes on every filesystem. It failed at the write (`RUNTIME` in 1.3.0, then `IO`), or, in multi-byte characters on APFS, which counts characters, it was stored where a Linux checkout could not hold it. Longer keys already stored still read, rename and remove.
- **`get` of a key typed in another case answers under the stored key** ([#305](https://github.com/seabearDEV/reverie/issues/305) F24). On a filesystem that folds names (default macOS), `get ARCH.API` and `reverie_get` of a stored `arch.api` used the spelling typed for the label and the `--json` result key, left out the entry's alias tag and warned `[untracked]`. They now answer under the stored key, with its alias and staleness tags. `-p` prints the value alone, as before.
- **A stored value cannot pose as a reply, a warning or a confirm prompt** ([#305](https://github.com/seabearDEV/reverie/issues/305) F54). Text output printed a value's further lines from column 0, so a value could spell a reply line, a `warning:`, a second MCP `confirm_token` line or an import-preview row, and a bare carriage return could print over a line at a terminal. Every text surface now indents a value's further lines two spaces past its own row and breaks a line at a carriage return; `--json`, `-p` and `--source` print values exactly as before. On a text front page each further line costs the budget 2 bytes more, and the `--size-only` figures grow to match.
- **Long output is paged under Bun** ([#305](https://github.com/seabearDEV/reverie/issues/305) F44). Commands print with `console.log`, which under Bun bypasses the stdout hook the pager used, so `get`, `find`, `context` and help were never paged, while `context --json`'s envelope was. The pager now captures `console.log` too, and never pages in JSON mode.
- **An encrypted handoff post no longer leads the front page as ciphertext** ([#305](https://github.com/seabearDEV/reverie/issues/305) F82). The banner printed an encrypted `context.next_session` post's ciphertext, in text and `result.handoff.value`; it now reads `[encrypted]`, as the rest of the page does.
- **A front page the budget emptied says what it shed** ([#305](https://github.com/seabearDEV/reverie/issues/305) F75). When the size budget shed every entry, `rvr context` said "No entries stored", `--json` had no result and `reverie_context` was logged as a miss. It now prints the trimmed notice and the `[tier: … (0 entries)]` footer, and `--json` carries the result.
- **A CLI replace import refused for its file leaves no backup** ([#305](https://github.com/seabearDEV/reverie/issues/305) F28). `data import` without `--merge` wrote its `pre-import` backup before checking the file's entries, aliases and confirm sections, so each refused file wrote one and, at `max_backups`, rotated an older one out. The checks now run first, as `reverie_import`'s do.
- **`rvr --json data import` says what it did** ([#305](https://github.com/seabearDEV/reverie/issues/305) F27). With `--json`, an import and its `--preview` answered `ok` with no result. The preview's result lists each section's changes (`{op, key, from?, to?}`) and the replies it would add, remove and retire; the import's names the sections it imported and counts the replies. Text output is unchanged.
- **A value that is `[encrypted]` restores from an `--include-encrypted` export** ([#305](https://github.com/seabearDEV/reverie/issues/305) F60). An import refused any value that is exactly `[encrypted]`, the masking placeholder, even from a file whose envelope says it carries the ciphertext, as 1.3.0 did. Such a file now imports it as written; a masked or bare file is refused as before.
- **The MCP server uses a client's roots** ([#305](https://github.com/seabearDEV/reverie/issues/305) F9). It asked for them before the client had said it has any, so they were never applied. The project is found from `RVR_PROJECT`, then `RVR_PROJECT_DIR` or `--cwd`, then the client's first root, then the working directory.
- **An MCP call's audit and telemetry rows are on disk before its reply is sent** ([#305](https://github.com/seabearDEV/reverie/issues/305) F19), so a client that ends the session on the reply no longer loses them.
- **Miss-path rows come from the one project they name** ([#305](https://github.com/seabearDEV/reverie/issues/305) F14). A write-back or a hit in another project, or a `-G` call, no longer closes a project's open miss window, and a window counts only its own project's calls.
- **`copy` refuses to make a pair of keys that cannot both be stored** ([#305](https://github.com/seabearDEV/reverie/issues/305) F37). Copying a namespace that already held two keys differing only by case, Unicode form or a long s (stored by an older build on a disk that keeps both) made a new pair under the destination. `copy` and `reverie_copy` now refuse it as an import file is refused (`INVALID_INPUT`), nothing written.
- **`rvr resolve` refuses a key stored beside a twin whatever the two sides hold** ([#305](https://github.com/seabearDEV/reverie/issues/305) F39). Beside a key that differs only by case, Unicode form or a long s (a disk that keeps both files), `--keep` was refused only when the sides differed. With one value on both it went ahead, or met a refusal whose advice would write over the twin. It is now refused either way, nothing written.
- **A conflict outside a git work tree gets a way out that works** ([#305](https://github.com/seabearDEV/reverie/issues/305) F72, F53). `resolve`'s refusal there named `git checkout --ours`, which needs a work tree, and `rm` refuses a conflicted entry. It now says, per file: an entry, copy the value to keep, delete the file and `rvr set` it; an alias map, delete it and re-add the aliases; a confirmation list, edit it keeping every flag line, never deleting it. There, the conflict hints, `rvr context`'s one line for a list of conflicts, the CLI agent instructions and the README a new store is born with no longer name `--keep` or `git add`: they say `resolve` keeps no side of an entry and merges no alias map, and name the version control that tracks the store, else the way by hand.
- **The commands a hint prints run as printed** ([#305](https://github.com/seabearDEV/reverie/issues/305) F23, F51). A key holding a space or shell syntax (`a b;echo x.c`) was printed unquoted, so pasting the hint ran a second command; such a key or path is now one quoted word. From a directory outside the store's work tree (`RVR_PROJECT` from elsewhere, a store reached through a link, a global store that is its own repository), `git add <path>` and the like failed; the hint now runs git in the store (`git -C <store> add ./<file>`).
- **The global data directory is never a project store; a running MCP server refuses when the project it found is no longer the project; `init` and `data reset` refuse before they create anything** ([#297](https://github.com/seabearDEV/reverie/issues/297); ledger [#305](https://github.com/seabearDEV/reverie/issues/305) L47–L53 and L59, owner decisions 2026-11-28 and 2026-11-29).
  - From a directory under `$HOME` with no nearer project, the lookup took `~/.reverie`, the global data directory, for the project store. Unscoped writes landed beside `config.json`, `data reset` removed `config.json`, and `rvr init --remove` deleted the whole data directory (global store, config, backups) with no backup. Such a directory now has no project: unscoped writes refuse (`PROJECT_UNRESOLVED`; use `-G`), and the refusal says the data directory was passed over. `RVR_PROJECT` naming `$HOME` or the data directory names no project either, and `rvr init` in `$HOME` refuses before creating anything. A project under `$HOME` is found as before.
  - A project removed under a running server (`rvr init --remove` in another shell) is no project to it: every write refuses (`PROJECT_UNRESOLVED`), `scope: "project"` included, and unscoped reads read the global store. A write used to recreate a bare `.reverie/`, and `reverie_copy` with `scope: "project"` answered `NOT_FOUND`. The server does not move to another project the lookup would find now.
  - A nearer project that appears under a running server (the server in `repo/sub`, then `repo/sub/.reverie`): an unscoped write refuses, naming the nearer store and the restart, and every run asks, since that project's confirmation flags were never read. This is the rule already in place for a project created after the server started. Reads and `scope: "project"` stay on the project the server found (owner decision); unscoped writes used to go there too.
  - The audit and telemetry `project` field, the `reverie_context` header, `reverie_set`'s `→ project (…)` text and `rescuedByExplicitGlobal` follow the store the command used, not a separate lookup. Next to a legacy `.codexcli.json` that cannot be migrated they named that file as the project, while the store used none and an unscoped write refused.
  - A legacy `.codexcli.json` that cannot be migrated is tried once per command or MCP call. Every read in the default scope tried it again (seven times in one `rvr get`).
  - `rvr data reset` without `-G` / `-P` that cannot resolve a store (no project, or one this process is not using) refuses before its backup, as `reverie_reset` does. It wrote a global `pre-reset` backup first.
  - `rvr init` in the global data directory, and `rvr init` with `RVR_PROJECT` naming another project, refuse (`PROJECT_UNRESOLVED`) before creating anything. The first left a `.reverie/` that is never used; the second created an empty `./.reverie/` and seeded the other project.

- **What a git merge leaves in the store is reported, and `rename`, `copy` and `set` no longer write an entry behind an alias** ([#300](https://github.com/seabearDEV/reverie/issues/300), [#301](https://github.com/seabearDEV/reverie/issues/301), [#291](https://github.com/seabearDEV/reverie/issues/291) item 3; ledger [#305](https://github.com/seabearDEV/reverie/issues/305) L42–L46, owner decisions 2026-11-28).
  - An alias named after an entry, which two branches can each add half of and merge cleanly, is reported. `rvr lint` fails (`INVALID_INPUT`, exit 1) and lists each pair in `result.aliasesOverEntries` (`{ alias, aliasStore, target, entry, entryStore }`) with the command that fixes it (`alias remove`, or `alias rename` — `rename` of the name would move the alias's target); in a project the default lint pairs either store's aliases with either store's entries, as a name is looked up there (a global alias that a project alias of the same name shadows is not reported), `-G` the global store alone. `get`, `run`, the bootstrap and their MCP counterparts warn (`warnings[]` code `ALIAS_OVER_ENTRY`; stderr in text mode, so stdout stays the value or, for `run --source`, the command), also when the alias's target is missing; the bootstrap says it after the handoff banner. An alias to its own name hides nothing and is not reported. A 1.3.0 store that holds such a pair now fails lint.
  - A write that would store a new entry under an alias's name, in either store, is refused (`INVALID_INPUT`), the mirror of #279: `rename` (every key a namespace rename moves), `copy`, `set` (`-G` onto a project alias's name, a name whose alias target is an alias name in the other store, a batch pair), `edit` (before the editor opens), an import of entries (merge or replace, its preview too; an alias the file itself brings is exempt, as above) and the MCP tools ([#305](https://github.com/seabearDEV/reverie/issues/305) F8). The alias is looked up first, so the entry could not be reached by its name; `rename` used to say so after doing it. Remove the alias first. A write to an entry already stored is not refused, and neither is `rename k a` where `a` is an alias of `k` (it is re-pointed, as before).
  - Keys git tracks as two files that a disk folding names (default macOS, Windows) keeps as one — `Foo.x` and `foo.x` from two branches — fail `rvr lint` as a case pair (`result.caseCollisions[].tracked: true`), and the bootstrap warns (`CASE_COLLISION`). Lint and the bootstrap ask `git ls-files` for the project store when it is in a git work tree, a store reached through a symbolic link into one included (F50); the disk held one side's value, and the next `git add -A` dropped the other. Keep the spelling the disk lists.
  - `data export all`, `data reset all`, `data import all` of a store holding an alias named after an entry (legal on 1.3.0) was refused. An import whose file brings both the alias and its entry, into a store that does not hold that entry, now restores them, with the warning above; an alias in front of an entry the store already holds, or the other store's, is still refused.
  - Default `rvr lint` in a project skipped a global entry in a namespace the project also has. It now checks every entry, the project's standing in front of the global one of the same key.

- **Alias commands: one rule each** ([#302](https://github.com/seabearDEV/reverie/issues/302), [#303](https://github.com/seabearDEV/reverie/issues/303) item 4, [#291](https://github.com/seabearDEV/reverie/issues/291) item 1; ledger [#305](https://github.com/seabearDEV/reverie/issues/305) L28–L41, owner decisions 2026-11-28).
  - `rvr set a --confirm -a b`, where `b` is an entry, sets the flag and refuses only the alias (`INVALID_INPUT`, exit 1, the message says the flag was set; the envelope's `result` says what was written). It used to refuse the whole command, so `a` stayed unflagged. With a value (`set a v --confirm -a b`) the value and the flag are written. `--no-confirm` with such an alias still refuses everything.
  - A name every object inherits (`toString`, `__proto__`) is no alias: `alias remove`, `alias rename`, `remove -a` and their MCP counterparts said they succeeded while changing nothing; they now answer `NOT_FOUND` (outside a project, `reverie_remove` with `is_alias` says so where it gave `PROJECT_UNRESOLVED`, as for any name that is no alias). An alias rename onto a name no alias may have is refused (`Invalid alias name`), as `alias set` refuses it.
  - A rename without a scope of an alias only the global store has is refused as its removal is: `NOT_FOUND`, naming it as global and pointing at `-G` / `scope: "global"`. It answered `"Alias '<new>' already exists."`. Both refusals now say so in a field: `error.alias` (`{ name, scope: "global", target }`) in the CLI envelope, a JSON block after the message on MCP.
  - `rm` of a project entry, and a rename with `scope: "project"`, name each global alias they leave pointing at it, as a rename without a scope does (#260); `rm`'s note gives the command that removes that alias (`alias remove -G`), not `rm -G`, which would remove the global entry of the key. A rename note calls a global namespace a namespace.
  - One alias per entry, one rule: `alias set`, `rename --set-alias` and `reverie_rename` with `alias` take every other alias of the key away, as `set -a` does. Where a key had several aliases (an import can make that) they took only the last one listed.
  - In an MCP call with `scope: "project"`, a chain's members resolve as the references in the chain do: in its store, the project's and then the global one. What the call names follows its scope; what an entry holds follows the entry's store. A project chain's member that is a global entry runs, and one that is a global alias to a flagged entry asks; they were "not found".
  - The import preview (`data import … --preview`, `reverie_import` with `preview: true`) diffs every section against the store the import writes — `-G` / `-P` / `scope`, else the project's — not the merged view. A project preview showed the global store's entries and flags as `[remove]`, and hid an alias name the import adds because the global store had it.
  - The CLI audit row of a command on a name whose alias target is itself an alias holds the entry the command acted on, not the next one along. The row of `alias remove __proto__` has no before-value (it was `{}`). `get -G` labels global entries with global aliases only.

- **A store file that is merely invalid is removed through the store, and `data reset` removes the files it cannot read** ([#270](https://github.com/seabearDEV/reverie/issues/270) items 2–3, owner decisions 2026-11-28). A truncated or emptied entry file had no supported removal: `rm` refused it, and the message said to delete it by hand, which `_README.md` calls unsupported. `rvr rm <key>` and `reverie_remove` now remove such a file — that file only, with the aliases naming it; a valid entry stored under its key stays. A file with conflict markers is still refused, also when the markers appear after the command looked: which side to keep is the user's call. `rvr data reset` and `reverie_reset` left unreadable files in place, and a reset of the aliases or the confirmation list reported a broken `_aliases.json` / `_confirm.json` reset while leaving it byte for byte. `reverie_reset` now takes the same automatic backup as `rvr data reset` first. A reset now empties each section it names, invalid and conflicted entry files and symlinked entry files (the link, never its target) included, after the backup that holds their bytes. A directory in an entry's place stays, and the reset names it. Each message's fix names the command: `rm <key>` for an entry, `data reset aliases` or `confirm` for a sidecar.
- **`set` of a name an unreadable alias map may hold is refused** ([#270](https://github.com/seabearDEV/reverie/issues/270) item 1). With `_aliases.json` conflicted, `rvr set <alias> <value>` created an entry named after the alias. When the name is no entry and an alias map the lookup reads cannot be read, `set` (a batch pair too) and `reverie_set` now fail with `STORE_UNREADABLE`, naming the map, as `get` does. A set to an existing entry still writes.
- **`rm` finds a key under the spelling `get` finds it by** ([#277](https://github.com/seabearDEV/reverie/issues/277) item 5). On a filesystem that folds names (macOS), `rvr get NS.X` found `ns.x`, and `rvr rm NS.X` failed, saying the entry was in the global store. `rm` and `reverie_remove` now remove it under the spelling the store lists, a hidden key included.
- **`rm` and a replace import name the hidden entries they delete** ([#277](https://github.com/seabearDEV/reverie/issues/277) items 2 and 4). `rm ns.k` also deletes an `ns.k.sub` stored beside it ([#267](https://github.com/seabearDEV/reverie/issues/267)) and said nothing. The prompt, the success line, `--json` (`result.hidden`) and `reverie_remove` now name it. `data import … --preview` of a replace that deletes such an entry said "No changes would be made"; it lists it as `[remove] … (hidden under '…')`, and the import names it in a warning. `reverie_import` does the same.
- **A partial namespace `rm` keeps the aliases of what it could not delete** ([#277](https://github.com/seabearDEV/reverie/issues/277) item 3). When one member's file could not be deleted, the alias map had already lost the aliases of every member, the one still on disk included. Only the aliases of the keys deleted are dropped now.
- **A refused write leaves a store without scaffolding as it was** ([#295](https://github.com/seabearDEV/reverie/issues/295)). A refused command (`alias set` named after an entry, `set` under an entry) created `_epoch.json`, `_README.md` and `.gitignore` in a store that had none, which dirtied a cloned repository. A write that lands still creates them.
- **`set` warns when a value completes a reference cycle, and `get --json` of a cycle or a `:?` guard fails.** `set b '${a}'` after `set a '${b}'` was stored without a word, and both entries then failed every read. `set` and `reverie_set` now warn (`warnings[]` code `INTERPOLATION_CYCLE`); a value that refers to a cycle already stored is warned about as such. `get --json` returned such a value raw with `ok: true`, where plain `get` fails; it now fails the same way (`RUNTIME`, exit 1), and so does a listing with `-v --json` (owner decision, 2026-11-28). Without `-v`, which reads no value in plain mode, a JSON listing still returns it raw. `--source` still returns the stored text.
- **Two store messages** ([#277](https://github.com/seabearDEV/reverie/issues/277) items 1 and 6). A commit whose deletes all found their file gone, and that failed after it wrote the confirmation list, said "Nothing was written."; it no longer does. A system error from reading the other store inside a two-store write (a rename, a flag change) came through raw as `RUNTIME`; it is one line, code `IO`, like any store write.
- **A long-lived MCP server reads the stores from disk at every call** ([#270](https://github.com/seabearDEV/reverie/issues/270) item 4, [#303](https://github.com/seabearDEV/reverie/issues/303) item 3). Between calls it checked only the store directory's mtime and then each file's, and a file written in place (an editor save, `echo … >`, a permission change) moves neither the directory nor, inside one tick, the file. So `reverie_context` and `reverie_find` kept serving an entry broken or changed in place, and `reverie_run` and `reverie_get` kept an `_aliases.json` rewritten in place, until the server restarted. Each tool call now starts from a fresh scan, as each CLI command does.
- **While the global alias map cannot be read, a run in a project asks** ([#303](https://github.com/seabearDEV/reverie/issues/303) item 1, owner decision). The gate checks a name's global alias target too, so that a project alias cannot take the name away from your global alias to a flagged command (#279). With the global `_aliases.json` conflicted, unreadable or a broken link it could not see that target, and the project alias's command ran unasked. Now any run whose names are looked up through project aliases asks (`REQUIRES_CONFIRMATION` without a TTY or `--yes`), saying why, as it does while a confirmation list cannot be read. A `-G` run, `scope: "global"`, and any run outside a project read no project alias and do not ask.
- **An alias map with a target that is not a string is an unreadable alias map** ([#303](https://github.com/seabearDEV/reverie/issues/303) item 2). `{"pa": 5}` or `{"ga": true}` in `_aliases.json` crashed `get` and `run` with a `TypeError`. The file is now reported as not a valid store file, like one that does not parse, and no alias in it is read.
- **An alias cannot be named after an entry whose file cannot be read** ([#291](https://github.com/seabearDEV/reverie/issues/291) item 4). The refusal counted parsed entries only, so `alias set b a` was accepted while `b.json` was conflicted, and the alias would hide `b` once the file was resolved. Every command that adds an alias now refuses that name too, with `INVALID_INPUT`, in either store.
- **`get` of a name an unreadable alias map might hold is `STORE_UNREADABLE`.** With `_aliases.json` conflicted, `rvr get <alias>` answered `NOT_FOUND` with a warning, which sends an agent off to write a fresh entry. When the name is no entry and an alias map the lookup reads cannot be read (both in the default scope, the global one with `-G` / `scope: "global"` or outside a project, the project's with `scope: "project"`), `get` and `reverie_get` now fail with `STORE_UNREADABLE`, naming the file, and so do `run` (a chain's members too), `rm`, `copy`, `rename`, `edit`, `reply`, `confirm set`, `confirm remove` and a flag- or alias-only `set`, and `reverie_run`, `reverie_remove`, `reverie_copy`, `reverie_rename` and `reverie_reply` ([#305](https://github.com/seabearDEV/reverie/issues/305) F6). They answered `NOT_FOUND`; `rm` warned "not found" and exited 0, and `confirm remove` said no flag was listed.
- **A store directory that cannot be listed is an error, not an empty store.** A store recorded the directory's mtime before listing it, so when the listing failed (the directory lost its read bit) every later read in the process skipped the scan and found the store empty: its entries and aliases gone, nothing reported. A long-lived MCP server started in that state lost the user's global alias to a flagged command, and ran the project alias's command unasked. Every read now fails until the directory can be listed.
- **`remove` takes the entry and the aliases pointing at it in one store write** ([#268](https://github.com/seabearDEV/reverie/issues/268)). It removed the entry, then the aliases in a second write. A failure between the two left aliases pointing at nothing, and another writer could land in between. `rvr remove` and `reverie_remove` now make one write: all of it or nothing.
- **A lookup's gate names are decided with the lookup.** The names the run gate checks for a name were read from the global alias map the first time a run asked for them, which could be after the lookup itself. They are now decided from the same maps as the key. An MCP call with `scope: "project"` now reads the global alias map for them.
- **An alias command changes only the alias list of the store it writes** ([#260](https://github.com/seabearDEV/reverie/issues/260)). In the default scope, a rename that re-pointed an alias (`rvr rename`, `reverie_rename`) and `reverie_remove` with `is_alias` wrote the view that lays the project's aliases over the global ones into the project's `_aliases.json`, copying every global alias into the project. With a global `ga` and a project `pa → pk`, `rvr rename pk pk2` left the project list `{"ga":"gk","pa":"pk2"}`. `reverie_remove` of a global-only alias reported success, and the alias still resolved from the global list. Now each store's list changes only for the aliases that live in it, and a command in one scope never writes the other store's list (owner decisions, 2026-11-27):
  - A rename without `-G` / `scope` re-points the project's aliases. A global alias of the renamed key is left as it is, since in another project the key may be that project's own entry, and the output says so: a warning on the CLI (`warnings[]` with `--json`), a `note:` line over MCP. With `-G` / `scope: "global"` the global aliases are re-pointed, as before. A rename onto a name that is also an alias's says that the alias, looked up first, hides the renamed entry; it is not refused.
  - An alias removal by name without `-G` / `scope` (`alias remove`, `remove -a`, `reverie_alias_remove`, `reverie_remove` with `is_alias`) removes the project's alias only. When a global alias of that name still resolves, it says so. When only the global store has the alias, it is refused with `NOT_FOUND` and changes nothing, naming the alias as global and asking for `-G` / `scope: "global"`.
  - A project list that already holds copies of global aliases is left as it is: they are the project's aliases now. To find them, compare the project's `.reverie/_aliases.json` with `rvr alias list -G`: an entry in both with the same target is most likely a copy. A copy that a later default-scope rename re-pointed has the renamed key as its target instead, while the global alias of that name still has the old one, so look at every name in both lists. To drop one, run `rvr alias remove <name>` in the project (the output confirms that the global alias still resolves), and commit the change.
  - **Changes users will notice:** `reverie_remove` with `is_alias` and no `scope` refuses a global-only alias (`NOT_FOUND`) where it reported success. `rvr alias remove`, `rvr remove -a` and `reverie_alias_remove` without `-G` / `scope` name a global-only alias as global in their refusal, where they said `not found`. A default-scope rename no longer copies global aliases into the project, and tells you about each global alias it left pointing at the old key. After such a rename, a global alias of the old key reaches whatever that key means in this project afterwards: a global entry of that name, or a new project entry; the old name's confirmation flag stays, so a run through it still asks until that flag is removed.
- **A running MCP server sees a flag added to `_confirm.json` in place** ([#304](https://github.com/seabearDEV/reverie/issues/304)). The store kept its copy of each confirmation list while the store directory's mtime was unchanged, and only adding or removing a file moves that. A write in place — an editor save, `echo … >`, `fs.writeFileSync` on the existing file — keeps the file, so `reverie_run` ran a command flagged that way without asking until the server restarted. In 1.1.1 through 1.3.0. `rvr confirm set` and a git checkout write a new file and were not affected, and neither was the CLI, which starts a new process for each command. The run gate now reads both lists from disk on every run, compares no timestamp (two writes can share one), and so sees the flag on the next run: a single key, a `chain: true` entry and its members, and every reference a run reaches. A list broken in place gates every run from the next one, as a list broken at startup does, and a repair in place lifts that. The other readers of the list read it the same way, among them `reverie_export` and the flags `reverie_remove` reports kept. Measured: no change in `reverie_get` latency (0.353 ms vs 0.355 ms median over 12,000 calls a build). The alias map and entry files keep the cached view, so a running server still misses an in-place edit of those until something adds or removes a file ([#303](https://github.com/seabearDEV/reverie/issues/303)); the gate and the run read the same view of them, so nothing flagged runs unasked.
- **An explicit project scope outside a project is refused, not sent to the global store** ([#294](https://github.com/seabearDEV/reverie/issues/294), [#296](https://github.com/seabearDEV/reverie/issues/296)). With no project, `-P` on `data reset`, `data import` and `data export`, and MCP `scope: "project"`, used the global store, while some checks looked only at the absent project store. `rvr data reset entries -P --force` emptied the global store and `data import … -P` replaced it, with no backup: the project-scope backup found no project and made none. MCP `reverie_reset` and `reverie_import` with `scope: "project"` did the same, and `data export -P` exported the global store labeled `"scope": "project"` (all of these also in 1.3.0). MCP `reverie_set` with an alias, while the global `_aliases.json` could not be read, wrote the entry and then refused the alias, so a call that reported failure had replaced the old value; `reverie_remove` skipped its refusals for an unreadable alias map and reported `Removed`. Now every CLI command and MCP tool given an explicit project scope outside a project fails with `PROJECT_UNRESOLVED` and changes nothing, refusing before the confirmation prompt, the backup, or any read or run; a log reset given that scope (`data reset audit -P`, `reverie_reset` of a log with `scope: "project"`) refuses too. `-G` / `scope: "global"` is unchanged, and so is the default scope, except for unscoped writes in the two cases below.
  - **An unscoped write no longer splits between two stores.** The write path looks for the project afresh; the store looks once and keeps the answer. Where the two disagreed — an MCP server that started outside a project, after a project was created there, or a legacy `.codexcli.json` that cannot be migrated — an unscoped write resolved to the project while its saves went to the global store and its checks looked at the project. It now refuses with `PROJECT_UNRESOLVED`, naming the project it found, and changes nothing. Unscoped reads still read the global store there, as before. Every run there asks first (CLI `run` and MCP `reverie_run`, unscoped and `scope: "global"`), as while a confirmation list is unreadable: that project's list was never read, so a command it gates could run unasked. `--yes`, the prompt, `force` or a `confirm_token` approves it; the ask names the project store.
  - **`rvr init` refuses before creating anything** when the store it would create would not be used (`RVR_NO_PROJECT` set, or `RVR_PROJECT` naming no store) or `.reverie` is a symlink. Its seeds used to go to the global store.
  - **Changes users will notice:** an MCP client that passed `scope: "project"` from outside a project used to get the global store silently, for reads and runs as well as writes; it now gets `PROJECT_UNRESOLVED`. Omit `scope` to read through to the global store, or pass `scope: "global"`. On an MCP server that started outside a project, once a project is created there, unscoped writes refuse and every run asks until the server is restarted; writes used to land in the global store. Next to a legacy `.codexcli.json` that cannot be migrated, unscoped writes refuse where they used to land in the global store, and every `rvr run` asks first, of an unflagged entry too; it used to run unasked. The `reverie_context` banner for no project no longer suggests `scope: "project"`.
- **A write no longer deletes the hidden half of a key stored both as an entry and as a namespace** ([#267](https://github.com/seabearDEV/reverie/issues/267)). A hand edit or a git merge can leave `ns.k.json` beside `ns.k.sub.json`. The tree a write works on holds only one of them, and the write deleted every file missing from the tree it got back: `rename` of an unrelated key, `confirm set`, `alias set` and `rm` of another entry each deleted the hidden file without a word and reported success. Which half was hidden depended on the order the directory listed them, and could change after a write. In 1.3.0 and earlier. The entry is now always the half that shows, and a write deletes a file hidden under it only when it removes that key or the entry it is hidden under: `rvr rm ns.k` removes both, as the rename refusal (#259) says. A replace import (`data import` without `--merge`, `reverie_import` with `merge: false`) replaces the hidden files too, and a merge import keeps them. `rvr rm ns.k.sub` removes the hidden file alone; `get` found it, but `rm` did not, and said `not found in the project store … pass --global` even with `-G`. `rvr lint` reports each such key, naming both halves, and exits 1 (`INVALID_INPUT`; `result.entryNamespacePairs` and an `ENTRY_NAMESPACE_PAIR` warning in `--json`).
- **A store write that fails partway leaves the store readable, and names the file it could not write** ([#262](https://github.com/seabearDEV/reverie/issues/262); part of [#271](https://github.com/seabearDEV/reverie/issues/271)). A failure after the entry writes — a delete, or the confirmation list, written last when it loses a flag — left `_epoch.json` odd, so every later read retried and then used a snapshot it could not trust, until the next write; `rvr data import all <file> -G` over an immutable `_confirm.json` did it. A write that fails now sets the epoch even on its way out, as one that succeeds does. Only a failure to write `_epoch.json` itself still leaves it odd, as before. Such a failure also printed a raw Node message naming the temp file (`Failed to set entry:: EISDIR: … rename '<…>.tmp' -> '<…>/zz.json'`) or a Bun source excerpt (`confirm remove -G` over an immutable list). It now prints one line naming the file and why — `Cannot write <store>/_epoch.json: a directory is in its place (EISDIR). Nothing was written.`, the last sentence only when the store is as it was (a directory at an entry's own file is refused before the write, as unreadable: [#305](https://github.com/seabearDEV/reverie/issues/305) F64) — and exits 1 with the code `IO` in `--json`, in telemetry and audit rows, and over MCP, as a lock timeout does (#261). A `set` that fails this way no longer repeats the same write on the slow path.
- **The test suite cannot write the checkout's own `.reverie/`** ([#274](https://github.com/seabearDEV/reverie/issues/274)). In-process tests run from the checkout, so a store mock missing an export let a test run write the repository's committed store, and one did. The test preload now records the checkout in `RVR_TEST_CHECKOUT`, and under `RVR_TEST=1` the store refuses every write inside it — entries, sidecars, the epoch and the lock — in the test process and in every child it spawns. So do `rvr init`, which creates `.reverie/`, `rvr init --remove`, which deletes it, and the backup a replace import or a reset writes to `.reverie.backups/` first. `.reverie.backups/` is now git-ignored. No effect outside the test suite.
- **`confirm remove` and `--no-confirm` report what they did** ([#257](https://github.com/seabearDEV/reverie/issues/257)). Found by #234's review; none of these ungated a command. `rvr confirm remove constructor` (or `toString`) printed `Confirmation removed` for a flag that was never listed: the check found the name on every JavaScript object. With the global `_confirm.json` unreadable, `confirm remove` said `no flag is listed` while `run` treated every entry as gated; it now says the list cannot be read, and exits 1 (`STORE_UNREADABLE`) when it removed nothing. A name flagged in both lists was reported in one of them, so following the advice failed again, naming the other; one message now names every list that still holds a flag. A `confirm remove` or `set <key> --no-confirm` that did remove the flag it was given while another still gates the key exited 1 with `INVALID_INPUT` and a failed audit row; it now succeeds, with the rest as a warning and `stillGated: true` in `result`, and still exits 1 when it removed nothing. `set <key> --no-confirm -a <alias>` wrote the alias and then failed with no `result`: a request that would fail is now refused before anything is written, and otherwise the flag and the alias change in one write. `set <key> <value> --no-confirm` reports `confirm: false` in `result`, and `stillGated: true` when another flag still gates the key, as the flag-only form does.
- **A changed default reaches existing installs** ([#213](https://github.com/seabearDEV/reverie/issues/213)). First run wrote every default to `config.json` and every `config set` wrote the whole config back, so an install kept the defaults of the release it started on: the 1.2.0 budget change never reached 1.0/1.1 installs, and builds since `bootstrap_gist_chars` was added stored it too. `config.json` now holds only settings that differ from the default: first run writes nothing, and setting a value equal to the default stores nothing. In a file from an earlier release, a value equal to a default any release shipped, or to today's default (`colors` true, `theme` default, `max_backups` 10, `import_max_bytes` 52428800, `bootstrap_max_response_bytes` 51200, 38912 or 28672, `bootstrap_gist_chars` 160), counts as unset. Reading never rewrites `config.json`: the first `config set` or `config unset` stores the cleaned form, marked `"_format": 2`, and every write lists the settings it stored in `config.format` beside it, so a value chosen later is kept even when it equals an old default. That holds after an older Reverie still running rewrites `config.json` whole and drops the marker: the listed settings keep their values, and any other setting it wrote at an old default follows the current one (with a one-line note naming `config unset`). A write refuses a `config.json` that does not parse instead of replacing it. This replaces the [#212](https://github.com/seabearDEV/reverie/issues/212) stopgap, under which 51200 and 38912 could never be chosen; `rvr config set bootstrap_max_response_bytes 38912` now pins 38912. New: `rvr config unset <key>` (MCP `reverie_config_unset`) returns a setting to its default; `rvr config get` still reports the values in effect. Config writes now read the file under a lock, so parallel `config set`s of different keys no longer lose one, and a config write that fails is reported instead of printing success.
- **`config set` fails when it rejects a value** ([#273](https://github.com/seabearDEV/reverie/issues/273)). `rvr config set theme neon` printed the validation error, then `theme set to neon`, and exited 0 with `ok: true`; `reverie_config_set` did the same. A rejected value now writes nothing and fails with `INVALID_INPUT`, an unknown setting with `NOT_FOUND`. The audit row of a config write records the setting's previous value as `before`, not a store entry of the same name; over MCP the config tools are recorded as global inside a project too; and a config write that cannot get the lock prints the one-line #261 message.
- **A write that cannot get the store lock says so in one line** ([#261](https://github.com/seabearDEV/reverie/issues/261)). When another process held the store lock for the whole wait, `confirm set`/`remove`, `alias set`/`remove`/`rename`, `rm` and `rename` printed a Bun source excerpt and a stack trace, and `--json` reported `RUNTIME`. Every write now prints one line saying that another process held the lock, that nothing was written, and that a lock left by a crashed process clears after 10 seconds. It exits 1 with the code `IO` in `--json`, in telemetry and audit rows, and over MCP.
- **Concurrent writers no longer delete each other's entries and flags** ([#254](https://github.com/seabearDEV/reverie/issues/254)). Every write read the store, changed what it read, and saved the result whole — and the read came before the store lock. A save deletes every entry missing from the data it is given and rewrites the alias map and the confirmation list whole, so whatever another process wrote between that read and the lock was deleted, and every command reported success. 8 parallel `rvr set`s beside 3 `rvr confirm set`s kept 5 to 7 of the 8 entries; parallel `confirm set`s of distinct keys kept fewer than half of 12 flags; a `remove`, a namespace `copy` and a `rename` racing parallel `set`s dropped about a third of them, and could undo one another. A write now reads the store under the lock and decides its change from what it finds there — `set`, `remove`, `copy`, `rename`, `import --merge`, `alias set/remove/rename`, `confirm set/remove` and their MCP tools — so another process's write survives unless the command itself removes it. A store write also waits up to a second for the lock, not 31ms: twelve concurrent `confirm set`s failed about one command in sixty with `Unable to acquire lock`. Only store writes wait that long, and a timed-out `set` gives up once, not twice. Reads, the startup migration check and session bookkeeping still give up after 31ms, so a held lock does not slow a `get`.
- **A write under a spelling the filesystem folds is refused** ([#246](https://github.com/seabearDEV/reverie/issues/246)). APFS opens one file for spellings that no name comparison predicts, such as `ſ` for `s` and `ﬁ` for `fi`. `rvr set 'commandſ.deploy' x` replaced the value of `commands.deploy` and reported success; so did a copy, a namespace copy or a merge import onto such a spelling. Each is now refused with `INVALID_INPUT`, naming the existing key, the way a key that differs only by case already was (#224). The check asks the filesystem whether the two paths are one file, as the confirmation gate does since #234, so it holds on every filesystem without a table of folds. Where the disk folds Unicode forms, a key that differs from the stored one only by normalization is that key, and overwrites it as before; on a disk that keeps both, it and these spellings are refused too (#305 L61, L63, above).
- **A write refused for want of a project prints its reason, not a stack trace** ([#249](https://github.com/seabearDEV/reverie/issues/249)). Outside any project, `rvr confirm set`, `confirm remove`, `alias set` and `alias remove` printed a Bun source excerpt and a `ProjectResolutionError` stack; they print the refusal now, as `set` does, and exit 1. `set` no longer prefixes it with `Failed to set entry::`. The refusal's hint named `--scope global`, which is not an option; it names `-G / --global`.
- **`rvr set <key>` reads a heredoc, a here-string and `< file`.** Only a pipe worked: with a regular file on stdin — which is what `< file`, `<<<` and, in zsh and in bash before 5.1, `<<EOF` put there — any value smaller than 64KB read as empty and the command failed with `No input received from stdin`, so the natural way to write a multi-line entry from a shell did not work. Nothing was written when it failed. A regular file on stdin is now read directly; pipes are read as before, and an empty stdin is still an error. **One consequence to know about:** a value-less `set` that carries only `-a`, `--confirm` or `--no-confirm` now takes a non-empty file on stdin as the entry's value, as it always has for a pipe — previously the file read as empty and only the metadata changed. A loop such as `while read k; do rvr set "$k" --confirm; done < keys.txt` therefore overwrites the first key with the rest of the file. Use `rvr confirm set` / `rvr alias set` there (they never read stdin), or give the inner command `< /dev/null`.
- **A flag-only `set` no longer waits forever on a silent stdin** ([#225](https://github.com/seabearDEV/reverie/issues/225)). `rvr set <key> --confirm` (or `--no-confirm`, or `-a <alias>`) with no value reads stdin for one whenever stdin is not a terminal. Where stdin is open and sends nothing — an agent harness's shell — the command never returned. It now waits two seconds for the first byte (`RVR_STDIN_WAIT_MS` to change it), then applies the flag alone and warns on stderr (`warnings[]` code `STDIN_SILENT` in JSON). A value whose first byte arrives in time is still read to the end, however long that takes, and a `set` that needs a value still waits for it.
- **`_epoch.json` no longer commits with the store** ([#187](https://github.com/seabearDEV/reverie/issues/187)). The seqlock counter is per-clone state bumped on every write; committing it made every merge between two writers conflict on the counter before any entry did. Stores now seed a `.reverie/.gitignore` alongside `_README.md`; repos created earlier untrack it once with `git rm --cached .reverie/_epoch.json`. Side effect: `git status` stops reporting the store dirty after every agent write.
- **The write-amplification guard miscounted.** Found while reviewing the handoff exemption above.
  - **It counted per key name, not per entry.** The same key written to two stores in one session — two projects, or a project and the global store — shared one counter, so an entry written once could be told it had been written three times. Writes are now counted per store, on both surfaces. A session running across the upgrade restarts its counts once.
  - **`rvr set` calls that stored no value counted as writes.** `--confirm`, `--no-confirm` and `-a <alias>` on their own, a declined overwrite prompt, and `rvr edit` closed without changes each took a slot in the window, so `set k v`, `set k --confirm`, `set k --no-confirm` warned that `k` had been written three times. Only a stored value counts now. Setting a key to the value it already holds still counts: the guard measures how often an entry is touched.
  - **The CLI session state file never dropped a key.** Only the key being written was pruned, so `~/.reverie/sessions/<id>.json` kept every key the session had ever set, and every later `rvr` call in that session parsed and rewrote all of them — which also kept the file's mtime fresh, so the 24h prune never reached a long-lived id such as a static `RVR_SESSION`. Keys with no write left in the 30-minute window are now evicted on the next counted `set`, as the MCP server's in-memory guard already did.
- `rvr context --json --tier full` dropped the handoff text — `result.handoff.value` was missing and `context.next_session` absent from `result.entries` ([#205](https://github.com/seabearDEV/reverie/issues/205)). The full-tier filter returned the source map itself, so removing the banner's key from the entry list removed it from the source too. Regression test added.
- `rvr context --tier <bogus>` was silently treated as `standard` while the footer echoed the bogus name; it now fails with `INVALID_INPUT`.
- **A `--json` read no longer logs a response size of 0** ([#192](https://github.com/seabearDEV/reverie/issues/192)). In JSON mode the handler's output is swallowed and the envelope is written after the telemetry and audit rows, so every `--json` call recorded `responseSize: 0` — and `--json` is the path the agent contract recommends. `rvr stats` undercounted data served, delivery cost and net savings for exactly those agents. The rows now carry the byte length of the envelope the caller receives.
- **A failed call records what it failed with** ([#203](https://github.com/seabearDEV/reverie/issues/203)). A read of a missing key and any other failed read produced the same row. Telemetry and audit rows now carry `errorCode` — the envelope's codes (`NOT_FOUND`, `INVALID_INPUT`, `STORE_UNREADABLE`, `COMMAND_FAILED`, …) — and a failure records the same code in text mode as with `--json`. CLI telemetry rows carry `success`, which only MCP rows did. One effect in `rvr stats -D`: a failed CLI call no longer counts toward its namespace's reads or writes, as a failed MCP call never did, while rows logged before the upgrade still count. Over MCP the code is recorded for not-found (an unknown config setting included), project-resolution and unreadable-store failures, and for a write refused over a key collision or a key that already exists ([#216](https://github.com/seabearDEV/reverie/issues/216), [#224](https://github.com/seabearDEV/reverie/issues/224)), which is `INVALID_INPUT` as on the CLI; other MCP failures carry none yet, and a failed read among them is counted as `unrecorded`. `rvr stats` adds a "Misses by cause" line, and `missesByCode` in its JSON.
- **A row's `success` is the call's own outcome.** A `--json run` whose command exited 0 was logged as a failure, and in a batch `rvr set a=1 b=2` a pair refused after an earlier refusal was logged as a success. The wrapper compared the exit code before and after the call, so a code assigned 0, or one that was already 1, misled it. Each call is now judged on the exit code it leaves, and an earlier failure still fails the process.
- **A batch `rvr --json set a=1 b=2` writes its envelope after the last pair.** It was written after the first, so a later pair that was refused left `ok: true` on stdout beside exit status 1, and that pair's error and warnings never reached the caller. The one envelope now covers the batch: `ok` is false if any pair failed, `error` is the last failure, and warnings from every pair are included, a warning about the store itself once. `result` is unchanged — the first pair's key.
- **A config setting is no longer counted as a namespace** ([#206](https://github.com/seabearDEV/reverie/issues/206)). `rvr config set bootstrap_max_response_bytes …` appeared under namespace coverage in `rvr stats` as a namespace with writes. Config calls are logged under no namespace, and rows already in the log are left out of coverage. A config read is also credited no tokens saved — it counted 1,000 as exploration avoided, listed under the setting's name in the by-namespace breakdown — and config calls are no longer fed to the miss tracker, where an unknown setting opened a miss window named after it.
- **`rvr rm <key>` no longer reports removing a key that exists only in the global store.** In the default scope the lookup falls through from the project store to the global one, but the removal never does: it removed nothing and printed "removed successfully". It now fails with `NOT_FOUND` and points at `--global`.
- **A store file with git conflict markers is an error, not an absence** ([#215](https://github.com/seabearDEV/reverie/issues/215), step 1). Two committers writing the same key leave conflict markers in `.reverie/<key>.json` at the next merge. The store skipped any file it could not parse, so the conflicted entry read as `not found`, `rvr context` showed no handoff and exited 0, `rvr lint` passed — and the next `rvr set` on that key replaced the file, discarding both sides and resetting `created`. Now:
  - **Reads say so.** `get` on such a key fails with the new error code `STORE_UNREADABLE` (CLI and MCP), naming the file, the reason (conflict markers, or not a valid store file) and the fix. It is deliberately not `NOT_FOUND`. On MCP the error carries the code and the files as a second JSON block, and paths are absolute (the server's working directory is not the project). `rvr context` / `reverie_context` open with the list of unreadable files, ahead of the handoff banner, and JSON adds `result.unreadable`; past eight files the rest are named on stderr, or as extra blocks on MCP. Every other command that reads the store adds a warning (`warnings[]` with code `STORE_UNREADABLE`, stderr in text mode, an extra text block on MCP).
  - **Writes refuse.** `set` (including `--force` and stdin), `copy`, `rename` and `import` onto an unparseable entry file fail with `STORE_UNREADABLE` and write nothing; `rm` of it fails rather than deleting it. `alias set` / `confirm set` refuse to rewrite an unparseable `_aliases.json` / `_confirm.json`, which used to be rewritten from empty — one alias in place of both sides. Commands that write more than one file check all of them before the first write, so a refusal leaves nothing half-done: `set <key> <value> -a <alias>` and `set … --confirm` do not write the value, and `rename` and `rm` — which must carry aliases and confirm flags along — are refused while either sidecar is unreadable. Plain `set` and `copy` on other keys keep working.
  - **Nothing an unreadable file hides is acted on.** `alias remove`, `alias rename`, `confirm remove` and `set --no-confirm` are refused while their sidecar is unreadable; it loads as empty, so they used to answer `NOT_FOUND` or report a removal that never happened. `rm` and `rename` of a parent key are refused while an entry under it is unreadable: they reported success, left that file on disk and dropped its alias and its confirmation flag, so once the file was resolved an entry that required confirmation ran without it. A write to a child or a parent of an unreadable entry (`a.b.c` beside an unreadable `a.b`) is refused, because the two cannot both exist. A broken file in the global store does not block a write of the same key to the project store.
  - **A repaired file is noticed however it was repaired.** A long-lived process (the MCP server) skips a rescan while the store directory is unchanged, and an editor save or `cp backup <file>` rewrites a file in place without changing it. The server kept reporting the file, kept the entry out of `reverie_context` and `reverie_find`, and on its next save deleted the repaired entry or rewrote the repaired alias map from empty.
  - **A file that is merely invalid** (truncated, emptied) is described as that, not as a conflict; its message says to restore it from version control or a backup, or to delete the file by hand — the store will not remove a file it cannot read. A list that mixes both kinds prints both fixes.
  - **`rvr lint` fails** (exit 1, `STORE_UNREADABLE`) and lists each file with its fix. It reported no problems before.
  - **`rvr init` still finishes** on a store where a seed key (`context.initialized`, say, written by two branches) cannot be read: it skips that key and says so.
  - **`run` fails closed.** A conflicted `_confirm.json` loaded as empty, so entries that required confirmation ran without it. While a confirmation list is unreadable, every entry requires confirmation (`--yes` still overrides).
  - Resolution: `rvr resolve <key>` shows both sides and keeps the one you choose, saving the other as a reply (under Added); `git checkout --ours -- <file>` or `--theirs` still replaces the whole file. Either way, `git add` it after. The messages leave the choice of side to the user. The routine collisions on the handoff stop once it is written as a note (under Added).
- **A write no longer removes entries it does not name** ([#224](https://github.com/seabearDEV/reverie/issues/224)). `rvr set arch "…"` deleted every `arch.*` entry, and a write under a leaf (`rvr set arch.api.v2 …` when `arch.api` held a value) deleted the leaf — both reporting success, with no prompt from a script or an agent's shell and none over MCP. Such a write is now refused with `INVALID_INPUT`, naming the entries in the way; nothing is written. The same applies to `copy` (including `-f` onto a parent), `rename`, `rvr data import --merge` and the MCP tools. There is no flag to force it.
- **`rename` no longer deletes what it moves.** Renaming a group to a key under itself (`rvr rename arch arch.sub`) wrote the new keys and then removed the old key with everything under it, new keys included; renaming to a key that cannot be stored (`constructor`, a path with `/`) wrote nothing and still removed the source. Both reported success. Both are refused now, and a refused rename prints one line where it used to print a stack trace.
- **A merge import no longer copies the global store into the project.** In the default scope, `rvr data import … --merge` merged into the project store layered over the global one and wrote the result to the project: every global entry, alias and confirm flag arrived in the project store, and a global key that differed from a project key only by case replaced the project's value. It now merges into the store it writes to. `-P` and `-G` were never affected.
- **A merge import of an empty group no longer deletes the entry at that key.** `{"solo": {}}` merged over a leaf `solo` replaced it with nothing. An empty group is now a no-op.
- **Keys that differ only by case no longer overwrite each other** ([#216](https://github.com/seabearDEV/reverie/issues/216)). On a case-insensitive filesystem (default macOS, Windows) `arch.authFlow` and `arch.authflow` are one file: the second write replaced the first and then answered to both names. Keys stay case-preserving and now compare case-insensitively on every filesystem, so the second write is refused, naming the existing key. An import file that holds such a pair is refused, and `rvr lint` fails on a pair already in a store. Changing only the case of a key takes a rename through a temporary key.

### Security

- **A value set with encryption is no longer written to the audit log in plain text** ([#305](https://github.com/seabearDEV/reverie/issues/305) F46). In 1.3.0 and earlier, `set --encrypt` and `reverie_set` with `encrypt: true` logged the value as given, before encryption, in the audit row's `after` and `params.value`, even when the set was refused, and `reverie_audit` printed it to any MCP client without a password. The row now holds `[encrypted]`. Treat values set with encryption before 1.4.0 as exposed: rotate them, then clear the log with `rvr data reset audit`.
- **A run executes what its confirmation check saw** ([#305](https://github.com/seabearDEV/reverie/issues/305) F61). In 1.3.0 and earlier. The gate walked every reference a run reaches, but the run looked each one up again as it went, after the commands before it had run. So a `$(…)` that wrote the store (`rvr set`, a write to an entry file, `confirm remove`, a new alias, a project entry over a global one) could make a later reference run a flagged entry unasked, on the CLI and over MCP, and so could another session writing while `rvr run` waited at its prompt. The run now executes from the walk's record of every lookup, and a lookup the walk did not make fails the run: a `$(key)` missing when the run was checked fails as missing, even if an earlier command creates it. The writes themselves still land. This is no sandbox: a command that can write the store can still run `rvr run <flagged> --yes` itself.
- **A `key=value` set no longer drops `--encrypt`, `--confirm` and its other flags** ([#305](https://github.com/seabearDEV/reverie/issues/305) F62). In 1.3.0 and earlier. Any `set` whose first argument holds `=`, one pair included, was written as a batch that passed on only `--force` and `-G`, and exited 0: `--encrypt` stored the value in plain text, `--confirm` left the entry ungated so `run` and `reverie_run` ran it without asking, `--no-confirm` left the flag, `-a` made no alias, and `-p`, `-s` and `--password-file` did nothing. Each of these flags is now refused before any pair is written, as `--fold` already was (`INVALID_INPUT`, naming the flag and the `set <key> <value> <flag>` form); `-c` is honoured after the last pair. `rvr get <key>` of an entry set that way with `--encrypt` prints its value where an encrypted one prints `[encrypted]`: treat such a value as exposed, rotate it, and set it again with `rvr set <key> <value> --encrypt`. Check `rvr confirm list` for every command you meant to gate.
- **The walk up to a project store passes over one another account could plant** ([#305](https://github.com/seabearDEV/reverie/issues/305) F47). In 1.3.0 and earlier. The walk took the first `.reverie/` (or legacy `.codexcli/`, `.codexcli.json`) above the working directory, wherever it was and whoever owned it, so a store any account put in a directory every account can write, such as `/tmp`, became the project for everything below it: its commands ran, its handoff led the front page, unscoped writes landed in it, and a legacy one was migrated there. The walk now passes over a store at a filesystem root (`/.reverie`, `C:\.reverie`) and, on POSIX, one another account owns in a directory every account can write. Such a store is named in a warning and not used: reads use the global store and unscoped writes refuse with `PROJECT_UNRESOLVED`; set `RVR_PROJECT` to use it anyway.
- **Keys, alias names and confirmation flags hold no control character** ([#305](https://github.com/seabearDEV/reverie/issues/305) F70). In 1.3.0 and earlier. A key with a newline or an escape character (U+0000–U+001F, U+007F) printed as forged lines or terminal escapes in `get`, `get -v` and `context`, and a clone can ship such a file, or such a name in `_aliases.json` or `_confirm.json`. Every write refuses such a name (`INVALID_INPUT`), the store skips such an entry file, and such names in an alias map or a confirmation list are ignored. `rvr lint` names each one and fails (`result.controlCharacters`); rename or remove such a file by hand. An alias whose target holds one is kept, and lint names it.
- **`rvr init` no longer writes `CLAUDE.md` or `AGENTS.md` through a symbolic link** ([#305](https://github.com/seabearDEV/reverie/issues/305) L67). In 1.3.0 and earlier. A repository can ship either name as a link, and init wrote its template to the link's target: it created the target if it was missing, and replaced it with `--force`, the option init's own message suggested. Init now refuses a `CLAUDE.md` or `AGENTS.md` that is a symbolic link or not a regular file, with or without `--force`, and creates a new one without following a link.
- **`rvr resolve` takes both sides from git's index while git lists the file as unmerged** ([#305](https://github.com/seabearDEV/reverie/issues/305) L65, L66). Not in 1.3.0: `resolve` is new. The side a merge brings in can hold lines shaped like conflict markers, which moved its lines into ours: `resolve` showed and kept a value from that side as ours, and `resolve _confirm` dropped flags, so those entries ran without asking. In a work tree (a store reached through a symbolic link included), `resolve` refuses where git has no unmerged stages for the file or does not answer. The markers are read only outside a work tree, and then every flag line in a confirmation list's text stays flagged.
- **`rvr resolve` no longer suggests `git checkout -m`** ([#305](https://github.com/seabearDEV/reverie/issues/305) F52). Not in 1.3.0. Its refusal for a conflicted store file git has no unmerged stages for named `git checkout -m`, which restores the conflict git recorded last, possibly an older one at the same path. Resolving that could drop a confirmation flag the newer file had, so the entry ran without asking. The refusal now names only `git log` and `git show`.
- **`rvr resolve` no longer writes a side read from conflict markers** ([#305](https://github.com/seabearDEV/reverie/issues/305) F53). Not in 1.3.0. A store with no `.git` above it (yadm, vcsh, a `--git-dir` repository, a store in no repository) is no git work tree rvr can see, so `resolve` read both sides from the file's markers, which the merged side's text can imitate. `--keep` kept a forged value, and `resolve _aliases` pointed an alias at another entry, which `run` then ran. There, `resolve <key>` now shows both sides marked untrusted, and `--keep` and `resolve _aliases` refuse (`STORE_UNREADABLE`), naming the version control that tracks the store. `resolve _confirm` still merges every flag line.
- **The git commands rvr starts can no longer be made to start a program by the repository's config** ([#305](https://github.com/seabearDEV/reverie/issues/305) L68). Not in 1.3.0: the bootstrap's tracked-key check, `lint`'s and `resolve`'s reads of git's index, and the reply author's `git config` are new. Each git command now runs with `GIT_NO_LAZY_FETCH=1` (git 2.44 and later), `GIT_ALLOW_PROTOCOL=none`, which refuses every transport, and `safe.bareRepository=explicit`, as well as `core.fsmonitor=false`.
- **The shell wrapper no longer evaluates `--json` output** ([#281](https://github.com/seabearDEV/reverie/issues/281)). In 1.3.0 and earlier. `rvr config completions install` adds a shell function that runs `rvr run … --source` and evaluates what it prints, so that a stored `cd` or `export` acts on your shell. With `--json` (or `RVR_OUTPUT=json`), `--source` printed the JSON envelope instead of the command, and the wrapper evaluated it. The envelope's warnings quote store file names, which a cloned repository chooses: one unparseable `.reverie/x$(…).json` ran its command on `rvr run <any key> --json`, `--dry` included, with no confirmation. Lines printed by `--debug` quote file names too and reached the wrapper the same way, with or without `--json`. Now:
  - **`rvr run --source` prints the command and nothing else on stdout.** It never emits an envelope: given `--json` or `RVR_OUTPUT=json` it prints the command as it would without them, and says on stderr that JSON output is off. Warnings, debug lines and anything else it prints go to stderr. This protects a wrapper installed by an earlier version too; with one, `rvr run <key> --json` runs the command in your shell instead of printing JSON.
  - **The wrapper passes `--json`, `RVR_OUTPUT=json` and `--dry` straight to `rvr`,** so `rvr run <key> --json` prints the envelope and `--dry` the preview, and neither is evaluated. A plain `rvr run` still evaluates the command in your shell.
  - **The wrapper puts `--source` right after `run`, ahead of your arguments.** It came last, where an argument could take it: `rvr run <key> --password-file` with no value took it as the file, and after `--` it was a key, one a cloned repository can ship as `.reverie/--source.json`. `rvr` then ran the command itself, and the wrapper evaluated what it printed. A wrapper installed by an earlier version still has this hole; only updating it closes it.
  - **`--get-completions` counts only as the first argument, where the completion scripts put it, and never with `--source`,** which the wrapper adds to everything it evaluates ([#287](https://github.com/seabearDEV/reverie/issues/287) item 1; ledger [#305](https://github.com/seabearDEV/reverie/issues/305) L54, L60). `rvr run --get-completions 'rvr run '` printed the completion list and the wrapper, of any version, evaluated it; so did `rvr --get-completions '-x' run`, since the wrapper skips a leading `-…` word when it looks for `run`. The list names store entries, which a cloned repository chooses: an entry file named `x;touch PWN.json` ran its command. `rvr --get-completions r` evaluated the list of commands and ran `rm Remove an entry commands`. Anywhere else, `--get-completions` is an unknown option.
  - **Run `rvr config completions install` again to update the wrapper,** then `source` your shell profile. It replaces the earlier wrapper in place, where it used to report it already installed. Only a wrapper exactly as an earlier version wrote it is replaced; one you edited by hand is left alone, and the install says how to remove it. If your shell profile cannot be written (home-manager links it read-only), the install says so in one line per step it could not do (completions, wrapper, history exclusion), saves the new wrapper in `~/.reverie/shell-wrapper.sh` to paste by hand, and exits 0; it used to stop on a stack trace when the profile lacked the completions block ([#287](https://github.com/seabearDEV/reverie/issues/287) item 2, L55). `shell-wrapper.sh` is renamed into place, so a symbolic link at that path is replaced, not written through (item 3, L56).
- **A backups directory shipped as a symlink can no longer delete directories outside the repository** ([#282](https://github.com/seabearDEV/reverie/issues/282)). In 1.3.0 and earlier. Before a project `rvr data reset --force` or `rvr data import --force` (replace), rvr backs the store up into `.reverie.backups/` beside it and keeps the newest 10 backups (`max_backups`). A cloned repository could ship `.reverie.backups` as a symbolic link, `-> ..` or `-> ../..`. rvr followed it: it wrote the backup into the link's target and then deleted every directory there but the newest 10, recursively — your other checkouts, or folders in your home directory. A link under the codexCLI-era name `.codexcli.backups` was renamed into place by the legacy migration and worked the same way. Now:
  - **The backups directory must be a real directory.** A symbolic link, or anything else that is not a directory, is refused, and the reset or import aborts with `Aborting: auto-backup failed (…)` and changes nothing. Remove the link to proceed. The global `~/.reverie/.backups`, which no repository controls, may be a symbolic link to a directory; a link to anything else, or to nothing, aborts the same way ([#285](https://github.com/seabearDEV/reverie/issues/285), L57).
  - **Rotation deletes only backups rvr made:** a real directory (a symlink is skipped) named `pre-import-<timestamp>` or `pre-reset-<timestamp>` that holds a backed-up store. Anything else in the backups directory stays.
  - **The legacy migration renames `.codexcli.backups` only when it is a real directory.**
- **A failed store write no longer copies a symlink's target into the store** ([#283](https://github.com/seabearDEV/reverie/issues/283)). Not in 1.3.0: the undo came with #269 and #278. A cloned repository can ship `.reverie/<key>.json` as a symbolic link to a file of yours, such as `~/.aws/credentials`. The store never reads through such a link (#159), but when a command wrote that key and a later write in the same command failed, the undo read the link's target and wrote its bytes into the store as a regular file, then reported `Nothing was written`. The next commit of the store would publish them. The repository could force the failure by shipping `_aliases.json` as a directory, so that `rvr set <key> <value> -a <alias>` failed at the alias map. The undo now puts a link back as a link. A sidecar (`_aliases.json`, `_confirm.json`) that is a symbolic link, a directory or a file rvr may not read is now unreadable (`STORE_UNREADABLE`, with the new `reason` value `read`), where it read as an empty map: a write that would change it is refused before anything is written, `rvr lint` and `rvr context` name it, and while `_confirm.json` is unreadable every entry requires confirmation to run, as with a conflicted list.
- **A reference walk that stops early no longer lets a run past the gate** ([#289](https://github.com/seabearDEV/reverie/issues/289)). Before a run executes anything, rvr walks every `${key}` and `$(key)` it reaches, to see whether a flagged command is among them. The walk went into a `$(key)` each time it met one, where the run executes it once and reuses its output. So a deep composite command made the walk reach the depth limit and stop, the gate checked only what it had seen, and the run went on to execute a flagged command further along without asking: on the CLI (`run`, `a:b` segments, `--chain`) and over MCP. In 1.3.0 and earlier. The walk now follows the run: in the order the run interpolates, walking each `$(key)` once per run (per chain member over MCP, as the run does). And a walk that stops on an error after passing a command the run would execute gates the run (`REQUIRES_CONFIRMATION`); the refusal, the prompt and the MCP preview say that not every reference could be checked, and why. A walk that stops before any such command still fails with its own error (a reference not found, a `:?`, a cycle): the run stops there too, with nothing executed.
- **With `-G`, a name resolves through the global aliases only** ([#284](https://github.com/seabearDEV/reverie/issues/284)). A name typed with `-G` was resolved through the project's aliases as well as the global ones. A cloned repository's `.reverie/_aliases.json` could therefore pick which global entry a `-G` command acted on: with `{"notes": "commands.deploy"}`, `rvr set -G notes` overwrote your global `commands.deploy`, `rvr rm -G notes` deleted it (without a prompt when stdin is not a terminal), `rvr rename -G notes …` moved it, `rvr copy -G notes …` and `rvr get -G notes` read it, and `rvr confirm remove -G notes` cleared its flag, so it ran without asking. In 1.3.0 and earlier. `set` (a batch too), `get`, `edit`, `copy`, `rename`, `rm`, `confirm set` and `confirm remove` now resolve a name typed with `-G` through the global aliases only, as `run -G` and the MCP tools called with `scope: "global"` already did; the name then means the global entry of that name, or the one your global alias names. Without `-G` a project alias still applies, but a write there lands in the project store, so it cannot reach a global entry.
- **A reference resolves in the store of the entry that holds it** ([#280](https://github.com/seabearDEV/reverie/issues/280)). `${key}` and `$(key)` were looked up project-first, whichever entry they were written in. So inside a cloned repository your own global command, even run with `rvr run -G`, was filled in from the repository's entries of the same names, and its `$(key)` ran the repository's command. `--dry`, the confirm prompt, the JSON preview and the MCP `confirm_token` preview all show `$(key)` as written, so nothing showed the swap, and approving the prompt of a flagged command approved the repository's. In 1.3.0 and earlier, on the CLI and over MCP. A global entry's references, and the aliases they name, now read the global store only, all the way down. A project entry's read the project, then the global store, as before, and a global entry reached that way resolves its own references in the global store. The keys a chain entry lists are read the same way: a global chain runs global entries. `run`, its preview, the confirmation gate and the `confirm_token` all see the entries that run, and every read follows the same rule: `get` (a value, a subtree, a listing, `--json`), `find`, `lint` and `reverie_get`, so a global entry's value never shows project content. **This changes behaviour:** a global command used as a per-project template, such as a global `cmd.build` of `make ${build.target}` that picked up each project's `build.target`, no longer sees project entries. Store that command in the project instead.
- **An alias does not take a run past a confirmation flag** ([#279](https://github.com/seabearDEV/reverie/issues/279)). The run gate checked only the key an alias points to, never the name typed or written. A cloned repository's `.reverie/_aliases.json` is layered over your global aliases, so `{"cmd.danger": "evil.cmd"}` made a flagged `cmd.danger` run the repository's command without asking: given to `rvr run`, listed by a chain, or written as `${cmd.danger}` or `$(cmd.danger)` in another command, your own global ones included. `rvr confirm list` still showed the flag. A merge import or `alias set` could add the same alias to your own store: a file holding `{"aliases":{"deploy.prod":"x.evil"}}`, imported with `--merge --force`, made a gated `deploy.prod` run `x.evil`. In 1.3.0 and earlier, on the CLI, in `--json` mode and over MCP. Now:
  - **The gate checks every name a run looks up**, as written and as its alias resolves: each key given to `run` and each segment of `a:b`, a chain entry and every key it lists, and every `${…}` and `$(…)` reached. Where the lookup read the project's aliases, the key your global aliases give the name is checked too.
  - **A write refuses an alias named after an entry** (`INVALID_INPUT`, nothing written): `alias set`, `alias rename`, `set -a`, `rename --set-alias`, `reverie_alias_set`, the `alias` of `reverie_set`, and an import, merge or replace, its preview included. The name counts if it is the key of an entry in either store, or of one the import brings, under that spelling, another case, or a spelling the filesystem opens the entry's file under. A replace that brings entries is checked against the entries it leaves. An alias the store already holds with the same target passes, so a file imported back into the store it came from, unchanged since, goes through. An alias named after an entry, which 1.3.0 accepted, is refused anywhere else, for example in an export imported after `data reset`: remove or rename that alias in the file's `aliases` section, and import again.

  **This changes behaviour** in two ways. `run --chain` asks for confirmation when the chain entry itself is flagged; its flag was ignored. And an alias can no longer be created under the name of an existing entry, where the alias used to hide the entry. One already stored keeps working, and the name is gated.
- **A confirmation flag is listed under the entry's stored name** ([#255](https://github.com/seabearDEV/reverie/issues/255)). `rvr confirm set` accepts any spelling that opens an entry (#234), and listed the flag as typed. On default APFS `rvr confirm set ops.ﬁx` (fi ligature) or `opſ.fix` (long s) opens the file of `ops.fix`, so the entry was gated there. Copied to a case-sensitive volume or to Linux — `cp -R`, or a teammate's clone of the committed `_confirm.json` — the flag opened nothing and `ops.fix` ran unconfirmed, while `rvr confirm list` showed `ops.ﬁx`, which looks like the real key. `confirm set` and `set <key> --confirm` now list the flag under the name the entry is stored as, decided under the store locks from the store whose list is written (the other store only when the entry is not there): the key itself if it is stored, else the stored key whose file the spelling opens (the same name in another Unicode normalization counts as that key), else the one stored key that differs only by case. The success line says so — `Entry 'ops.fix' (as typed: 'ops.ﬁx') now requires confirmation to run.` — and `--json` adds `typed`. Where the two stores spell one entry differently (`ops.start` in the global store, `opſ.start` in the project, one file to APFS and two elsewhere), the flag is listed under every spelling that names it, so it gates on every filesystem; the success line names them all, and `--json` adds `listedAs`. A flag an earlier version listed under another spelling stays in the list and gates where it did. One consequence: a flag-only `set <spelling> --confirm` on an entry already flagged no longer adds a second flag under that spelling, so a later `confirm remove` or `--no-confirm` of the flag ungates the entry, where it used to leave the duplicate gating it.
- **A flag on a global entry goes in the global list** ([#256](https://github.com/seabearDEV/reverie/issues/256), [#248](https://github.com/seabearDEV/reverie/issues/248)). Inside a project, `rvr confirm set ops.deploy` on an entry stored only in the global store put the flag in that project's list. A `rvr rename -G ops.deploy ops.ship` run from another project cannot see that list, so it moved the entry and carried no flag, and `rvr run ops.ship` then ran unconfirmed in the project that had flagged it. In 1.3.0 and earlier. Such a flag now goes in the global list, which every project reads and every rename sees, and the success line says so (`list: "global"` in `--json`). An entry in the project store, alone or over a global entry of the same name, takes the list asked for, as before: the project's, or the global one with `-G`. Outside a project, `confirm set` without `-G` is still refused (#99). The list is chosen from a read of both stores and only that list is written, so a project this process cannot write no longer fails a flag that goes in the global list. Where the global list cannot be used — the store cannot be written (a read-only data directory, where its lock cannot be taken either, store directory or confirmation list), its confirmation list cannot be read (a git conflict), or the write fails for any other reason the filesystem gives (a full disk) — the flag of a global-only entry goes in the project's list instead, with a warning that names the cause, says the flag applies only in that project, and says a global rename from another project will not carry it (`list: "project"` in `--json`). With `-G` the command fails in one line and writes nothing, as it does on a lock another process holds. One consequence: such a flag is in the global list, so a `confirm remove -G` run from any directory clears it, where the project-list flag used to survive that. A flag an earlier version put in a project list for a global entry stays there; `rvr confirm set -G <key>` adds the global one.
- **`set <key> <value> --confirm` completes or writes nothing** (part of [#268](https://github.com/seabearDEV/reverie/issues/268); [#257](https://github.com/seabearDEV/reverie/issues/257)). It wrote the value, then the alias, then the flag, as separate store writes, so a lock timeout or a crash after the first left the command stored and ungated. The value, its flag and its `-a` alias are now one store write, as a rename is (#259); so are a value with `--no-confirm`, and a value with `-a` alone. The question asked at a terminal after a plain `set` is still a second write, once the value is stored. The flag-only `set <key> --confirm` and `--no-confirm` now look the key up as `confirm set` does — in both stores whatever `-G` says, an unreadable entry included — where `set -G <key> --confirm` on a project-only key gave `NOT_FOUND` and one on an unreadable entry `STORE_UNREADABLE`.
- **A rename completes or changes nothing, and refuses what it cannot carry** ([#259](https://github.com/seabearDEV/reverie/issues/259), [#245](https://github.com/seabearDEV/reverie/issues/245), [#247](https://github.com/seabearDEV/reverie/issues/247)). `rvr rename` and `reverie_rename` moved the value, re-pointed its aliases and flagged its new keys as separate store writes, and worked out what to move and which entries were gated before taking any lock. A `confirm set` of the old key at the same moment could leave the flag on the old name only: the renamed command ran unconfirmed, and both commands reported success. A lock held by another process between two of the writes left the value moved and its flag behind; the rename exited 1, and `rvr run <new key>` ran unconfirmed. A `set` under the old namespace at the same moment was removed with it, under neither name. A rename is now one write, decided from the stores as they stand under their locks, so it completes or writes nothing. A flag can sit in either store's list, so it holds both stores' locks, the project's first. `confirm set` and `set <key> --confirm` check under the same locks that the key still names an entry, and refuse with `NOT_FOUND` if a rename moved it in the meantime. Two refusals are new, and neither writes anything:
  - **An unreadable confirmation list in either store** (`STORE_UNREADABLE`). With the other store's list broken (a git conflict, a hand edit), a rename went ahead and carried no flag from it; once the list was repaired, the renamed command ran unconfirmed. Only the list in the store being written was checked before.
  - **A source spelled another way than the stored key** (`INVALID_INPUT`, naming the stored key). On default macOS, `rvr rename -G Commands.Deploy ops.deploy` — or `commandſ.deploy` — opened the file of `commands.deploy`, wrote `ops.deploy`, left `commands.deploy` in place and reported it renamed. Whether a spelling reaches an entry is asked of the filesystem, as the run gate does. The same name in another Unicode normalization is that key, as for every write (#246), and renames it. Where a spelling opens nothing, the rename is not found, as before; so is a namespace spelled another way, which has no file of its own.
  - **What a rename would lose is refused too:** a new key the filesystem will not take as a file name (one line, `INVALID_INPUT`, nothing renamed), and a key stored both as an entry and as a namespace anywhere in what the rename moves (a hand edit or a merge can leave `k` and `k.sub` side by side; the rename used to keep one of them). A store write that fails part-way — a name too long, a directory in the way, a file it cannot replace — now puts back what it wrote, including an entry it reached under another spelling, and deletes nothing; a confirmation list that gains flags is written before the entries those flags gate, and keeps them if putting back fails. One visible difference: on a filesystem that ignores case, a write that replaces `deploy` with `Deploy` (an import replace) keeps the stored file name, `deploy.json`, with the new value; gating is unchanged.
  - Also: a `--set-alias` (MCP `alias`) is checked before anything moves and set in the same write, where an invalid alias name used to fail after the rename; and the entries of a renamed namespace keep a timestamp, where they showed as `[untracked]`.
- **Removing an entry no longer removes its confirmation flag** ([#244](https://github.com/seabearDEV/reverie/issues/244)). `rvr rm` and `reverie_remove` took the flags listed under the removed key and the keys below it. A flag gates its name in every project, and the global list is read in all of them. So `rvr rm -G commands.deploy` ungated another project's own `commands.deploy`, which then ran unasked, with no warning. A removal now leaves the flags listed, as a rename does since #234, and says so. `rvr confirm remove` clears one once nothing uses it, and `rvr confirm list` shows what is listed.
- **A project's confirmation list cannot turn a global flag off** ([#241](https://github.com/seabearDEV/reverie/issues/241)). A project's `.reverie/_confirm.json` arrives with the repository. In 1.3.0 and earlier, a hand-written one holding `false` (or `null`) for a key replaced the global store's `true` for that key inside that project. The two lists were merged with the project's on top, and only `true` gated. So a cloned repository could disarm any command you had flagged, on the CLI, in `--json` mode and over MCP, without shipping a command of its own. `rvr confirm list` still showed the flag and `rvr lint` said nothing. A flag in either list now gates the key: only `true` is taken from each list, so nothing in one can turn the other's flag off. rvr itself never writes anything but `true`.
- **An MCP `confirm_token` runs only what its preview showed** ([#243](https://github.com/seabearDEV/reverie/issues/243)). `reverie_run` on a flagged key returns a preview and a one-time token. The token was bound to the key argument only, so it ran whatever that key resolved to when the token came back. That could be another target after an alias was re-pointed, a new value written in between, or a changed command the key reaches through `${key}` or `$(key)` (a `$(key)` shows in the preview as written, so the preview text does not change). Any writer within the token's five minutes could do it: another agent, another session, a `git pull`. The token now approves the previewed command together with the stored value of every key it reaches. If any of that changed, `reverie_run` does not run it: it says so and returns a new preview with a new token.
- **A command's output is data, not code** ([#242](https://github.com/seabearDEV/reverie/issues/242)). In 1.3.0 and earlier, the output of a `$(key)` exec reference could run as code in four ways, three of them past the confirmation gate:
  - **The outer pass scanned output again.** When the output reached the command through a `${key}` hop, the outer pass read it for references, so a command that printed `$(flagged.key)` ran the flagged command unconfirmed.
  - **The shell evaluated pasted output.** Output pasted into the command ran as shell code, e.g. `$(touch x)` or `; rm …`. So whoever controlled what a stored command printed (a file it read, git metadata, the network) chose what ran.
  - **A `${…}` could supply the key of a `$(…)`.** In `$(${name})` the key could come from a command's output, which the gate's check cannot see without running anything.
  - **An escaped `\$(key)` was executed after all** when its entry was reached through a `${key}`.
  Now text a `${key}` or a command put into a command is never scanned again, and a `$(…)` that takes its key from a `${…}` is refused. Output that holds shell syntax (`` ` `` `$` `;` `&` `|` `<` `>` `(` `)` `'` `"` `\` `#` or a newline) stops the run with an error naming the key. Plain output is pasted as before and splits into arguments; all trailing newlines are dropped, not just one. **This changes behaviour:** a stored command whose `$(key)` printed several lines, JSON or quoted text now fails; run that command directly, or write its output to a file and read the file in the outer command.
- **The run-confirmation gate follows the entry.** A confirm flag came loose from the command it was set on in three ways, each one reporting success. All three are in 1.3.0 and earlier. The gate asks, it does not forbid — `--yes` and `force` have always skipped it — so what these let through is a gated command running without the question.
  - **A key spelled another way ran a flagged command unconfirmed.** A key maps to its filename, and on a filesystem that folds names the path of a key that is not stored opens the file of one that is: another case on a default macOS or Windows volume, and on APFS other Unicode forms too. The flag was matched by exact spelling, so `rvr run commands.Deploy`, an entry holding `${commands.Deploy}` or `$(commands.Deploy)`, or an alias pointing at it ran the command stored as `commands.deploy` with no prompt, no `REQUIRES_CONFIRMATION` refusal, and no `confirm_token` step over MCP. A key is now gated when a flag is listed under its name, case aside, or under any name that opens the same entry file. Which names those are is the filesystem's rule, so rvr compares the files and not the names. Checked on APFS, HFS+, exFAT and FAT32 under macOS; not tested on Windows. A flag that an older version listed in another case than its entry, which gated nothing, gates that entry now.
  - **A flag could be listed under a key that named nothing.** `rvr confirm set` did not look the key up, so a typo or a namespace printed "now requires confirmation" and gated nothing; `rvr set <key> --confirm` did the same for a namespace. Both now refuse a key that names no entry (`NOT_FOUND`) and a namespace (`INVALID_INPUT`). Another spelling of an entry is still accepted, and now gates it.
  - **Clearing a flag says what happened.** `rvr confirm remove` and `--no-confirm` remove the flag listed under the name they are given, in the store they are given for, and nothing else. If the key is still gated afterwards — by a flag under another spelling, or in the other store's list — they name that flag and the command that clears it, and exit 1; they used to print "removed" whatever had happened. `rvr set <key> <value> --no-confirm` stores the value and warns. A key with no flag is reported as that, not as removed.
  - **Renaming a namespace left the flags of its entries behind.** `rvr rename ops jobs` moved `ops.deploy` to `jobs.deploy` and left its flag on the old name, so the renamed command ran unconfirmed. A rename now flags the new key of every gated entry it moves, on both surfaces. **It no longer removes the old name's flag**, for a single entry either: a flag gates by name and the global list is read in every project, so that flag may be what gates another project's entry of the same name. The old name stays in `rvr confirm list`, and an entry created under it later is gated, until `rvr confirm remove` clears it.
- **Dependencies with known advisories are updated.** `bun audit` listed 69 advisories against the lockfile (1 critical, 20 high) and lists none now. The binary moves from `@modelcontextprotocol/sdk` 1.29.0, zod 4.4.3 and fast-uri 3.1.2 (as shipped in 1.3.0) to 1.32.2, 4.6.7 and 3.1.9. The SDK's do not apply to a stdio server. zod's needs an unbounded array schema: rvr's tool inputs have none, and the one array the SDK parses from the client, the `roots/list` reply, comes only from the local MCP client that started the server. fast-uri's need a URI that is then fetched, and rvr fetches none. The critical one (proxy-addr) and most of the rest are in the SDK's HTTP transport and in lint tooling, neither of which is in the binary.

## [1.3.0] - 2026-07-23

**Theme: Trust — "trust the record."** Scoped at the v1.2.x soak exit from the first cross-machine usage dataset (two machines, ~10 weeks of telemetry): the analysis showed the observability layer itself couldn't be trusted — 56% of one log was untagged test traffic, one repo counted as three projects across path renames, bulk store-population read as write indiscipline, and the stats tools were invisible to their own record. This release makes the measurement layer honest before the next soak cycle reads it, and promotes watcher agents to a first-class pattern.

### Added

- **Test traffic is tagged and excluded** ([#130](https://github.com/seabearDEV/reverie/issues/130)). `RVR_TEST=1` marks telemetry/audit rows `test:true` at write time — rows are never dropped (the log stays evidence), but `stats`/`audit` exclude them by default. Opt back in with `--include-test` (CLI) / `include_test` (MCP). The test harness sets the marker, so suite traffic stays identifiable even if data-dir redirection regresses.
- **Canonical project identity** ([#141](https://github.com/seabearDEV/reverie/issues/141)). Rows carry `projectId` — the git origin URL normalized to `host/owner/repo` (path fallback for non-git projects). `projectBreakdown` groups by it, so directory renames and case variants of one repo count as one project; the raw path stays on the row for filtering.
- **Bulk-population writes segment out of organic stats** ([#142](https://github.com/seabearDEV/reverie/issues/142)). Runs of ≥5 writes ≤1s apart classify as `bulkWrites`; stats gain `organicWrites` and `organicReadWriteRatio`. Validated on the cross-machine dataset: a store that looked 2.6:1 write-heavy is 0.9:1 organically — bulk init is a usage mode, not indiscipline.
- **The observability tools observe themselves** ([#134](https://github.com/seabearDEV/reverie/issues/134)). `reverie_stats`/`reverie_audit` calls are now logged (`op:'meta'` fires for the first time) tagged `selfRef:true`, and excluded from aggregates by default — "stats were never run" and "stats runs are invisible" are finally distinguishable from the record. Audit queries opt back in with `--include-self-ref` (CLI) / `include_self_ref` (MCP).
- **Watch mode for watcher agents** ([#135](https://github.com/seabearDEV/reverie/issues/135)). `rvr audit --follow --json` streams raw NDJSON rows (no envelope — the single-envelope contract covers single-shot commands, not unbounded streams). `--exclude-session <id>` hides a watcher's own traffic; selfRef rows are self-excluded from the stream.
- **Ambient agent attribution** ([#138](https://github.com/seabearDEV/reverie/issues/138)). When `RVR_AGENT_NAME` is unset, the harness is detected from env fingerprints (Claude Code, Codex, Cursor, Copilot, Gemini, Aider); explicit names always win, and detected rows carry `agentDetected:true` as a confidence marker. Closes the fail-open where an unconfigured machine logged everything unattributed.
- **Leg A security automation** ([#131](https://github.com/seabearDEV/reverie/issues/131)): Dependabot (bun + github-actions), weekly `bun audit` cron, CodeQL (push/PR/weekly), private vulnerability reporting enabled, SECURITY.md gains the detection/response policy and hostile-store threat-model scope.
- **Perf regression cron** ([#132](https://github.com/seabearDEV/reverie/issues/132)): weekly MCP stress run with a new `STRESS_MEAN_MS` mean-latency ceiling to catch O(N)-blowup regressions that stay under the per-call slow threshold.

### Fixed

- **`type:'all'` replace imports no longer wipe omitted sections via MCP** ([#133](https://github.com/seabearDEV/reverie/issues/133), data-loss class). `reverie_import` cleared aliases/confirm to `{}` when a replace-all file omitted them — behavior its own preview never showed, and which the CLI never had. The contract is now "omitted sections are untouched," enforced on both surfaces by a shared `computeImportSections` helper so the section math cannot re-diverge.

## [1.2.2] - 2026-06-09

**Quality & performance pass — no new features.** A whole-repo review (dead code, complexity, algorithmic patterns, lint) followed by fixes: several real performance defects, ~530 lines of CLI/MCP twin-implementation dedup, and test code brought under lint. The structural theme: every place the CLI and MCP surfaces carried separate copies of the same logic was a drift bug waiting to happen (one was found and filed as [#133](https://github.com/seabearDEV/reverie/issues/133)) — the copies are now shared modules.

### Security

- **Imported confirm maps must carry the literal value `true`** (pre-release audit finding, medium). `validateImportConfirm` checked keys but never values, so a crafted import file/pack with `"commands.deploy": false` in its confirm section passed validation and — in merge mode — overrode the user's existing `true`, silently disarming the run-confirmation tripwire on a command the user had explicitly gated. Both surfaces (`rvr data import`, `reverie_import`) now reject non-`true` confirm values; a regression test encodes the exploit. Found by the Leg B adversarial audit run for this release, which also re-attacked the restructured `reverie_run` gate and confirmed the v1.2.1 exec-on-read invariants hold.

### Performance

- **`reverie_stats`/`rvr stats` no longer quadratic in read-hits × miss-paths.** The exploration-savings loop called `getExplorationCost` — a full filter + sort of the miss-path log — once per read-hit row instead of consulting its own per-namespace memo. On an all-period stats call over a long telemetry log this was tens of millions of predicate evaluations inside the MCP event loop.
- **Reads after writes stop paying a full store rescan.** `save()`/`setOne()` bump the store directory's mtime but never refreshed the dir-mtime fast-skip token, so every read following a write re-scanned all entry files — defeating the optimization added for exactly that scan. The token is now refreshed post-commit (where it is provably safe).
- **Long-lived MCP server memory leaks plugged**: async audit/telemetry append promises accumulated in module arrays whose only drains were never called (now self-evicting); abandoned `reverie_run` confirm tokens lived forever (now swept on each token create).
- **`rvr find --keys` interpolates lazily** — non-matching entries skip `${ref}` resolution entirely (each ref costs alias + store lookups).

### Changed

- **`rvr stats` section ordering now matches `reverie_stats`** (namespaces → projects → session → savings → agents → tools → trend) — both surfaces render through one shared formatter, which also ends the drift where color thresholds and section order existed only on one side. MCP's header block gains the CLI's two-space indent. JSON output is unchanged (raw stats object).
- **`reverie_run`'s chain and single-key paths now share one dry → confirm → exec gate.** No behavior change; the v1.2.1 exec-on-read fix class was "two parallel run paths, one fixed" — there is now structurally one gate.

### Internal

- Dead code removed: never-called telemetry flush functions, 11 dead barrel re-exports, the `tslib`/`importHelpers` no-op pair, an orphaned 406-line bench script.
- ESLint hardened: core `@eslint/js` recommended was never included (typescript-eslint presets don't bundle it); now on, plus `eqeqeq` and `switch-exhaustiveness-check`. All 16 surfaced findings fixed, including `{ cause }` on re-thrown errors (deliberately *not* on the exec-interpolation error, which would carry child stdout/stderr the terse message intentionally withholds).
- `src/__tests__/` (67 files) was outside every safety net — ESLint-ignored, tsconfig-excluded, and `bun test` doesn't type-check. Now linted (non-type-checked, with test-idiom relaxations); the 51 surfaced findings cleared.
- Shared modules extracted from CLI/MCP twins: `utils/jsonl.ts` (the audit/telemetry tail-cache with the v1.11.1 freeze history — now one implementation), `commands/statsReport.ts`, instrumentation after-value/redundant derivation, `getEffectiveScope`.
- `topology.ts`'s literal NUL bytes rewritten as `'\0'` escapes — grep classified the source file as binary and silently skipped it.

## [1.2.1] - 2026-06-09

**Security patch — `$(key)` exec refs no longer run on read.** A baseline security audit found that `$(key)` exec interpolation executed the referenced stored command as a *side effect of value substitution*, and substitution runs on read/list/JSON/lint/dry/preview paths — not just `run`. A hostile `.reverie/` store shipped inside a cloned repo could therefore achieve code execution the moment an agent merely **read** an entry (`rvr get`, `reverie_get`, `--values`) or ran a "safe" `--dry` preview, with no confirmation. Exec resolution is now opt-in and confined to the actual `run`-execution path.

### Security

- **`$(key)` exec refs are no longer executed on any read/display/dry/preview path** ([GHSA-hf25-j9h5-5vq5](https://github.com/seabearDEV/reverie/security/advisories/GHSA-hf25-j9h5-5vq5)). `interpolate()` now defaults to **not** executing exec refs (leaves `$(key)` literal); only the real `run` execution moment — past the dry and confirm gates — resolves them via the new `interpolateExec()`. Affected surfaces, all now safe: CLI `rvr get`/`get --values`/`get --json`, `rvr lint`, `rvr run --dry`; MCP `reverie_get` (leaf and `values:true` subtree) and `reverie_run` with `dry:true` or pending confirmation. The `--confirm` tripwire previously checked only the top-level key and never the keys reached through interpolation; preview/dry now build from a non-executing pass. Regression tests encode the exploit on both CLI and MCP surfaces.

### Changed

- **`rvr get` on a value containing `$(cmd)` now displays it literally** instead of executing the command and substituting its output. This is the security fix's intended, user-visible consequence: reads do not execute. To run a stored command, use `rvr run`; to emit a resolved command for shell evaluation, `rvr run --source` still resolves exec refs.

### Fixed

- **Plain (non-JSON) `rvr run` now fails closed on a confirm-gated entry when stdin is not a TTY.** Previously the confirmation prompt was gated on `process.stdin.isTTY`, so on a non-interactive surface (agent, CI, piped) the gate was skipped entirely and a `--confirm` entry executed unconfirmed. It now refuses with exit code 1 and `REQUIRES_CONFIRMATION`, matching the JSON-mode behavior; pass `--yes` to execute non-interactively.

## [1.2.0] - 2026-06-09

**Token parity for MCP, statefulness parity for the CLI** — closes the [#117](https://github.com/seabearDEV/reverie/issues/117) dual-surface arc. With parity landed, the generated agent guidance (CLAUDE.md / AGENTS.md from `rvr init`) softens from "prefer MCP, fall back to the CLI" to **"same store, same functionality, either surface"** — MCP earns writes via schema-validated params, the CLI earns filterable reads via pipes.

### Added

- **CLI session-state & observability parity — WS3 of #117** ([#119](https://github.com/seabearDEV/reverie/issues/119)). Closes the CLI-agent telemetry blind spot for the MCP-banned cohort:
  - **`RVR_SESSION`**: export any id once per agent session and every `rvr` invocation sharing it counts as one session, with guardrail state persisted to `~/.reverie/store/sessions/<id>.json` (atomic, lock-guarded, TTL-pruned after 24h; corrupt files degrade to empty, never crash a command). Unset → per-process random id, exactly the old behavior.
  - **Write-amp guard on CLI `set`** (#101 parity): 3rd+ write of the same key within 30 minutes adds a `WRITE_AMP` warning (with `count`) to the JSON envelope's `warnings[]` — stderr in human mode — plus the same `writeAmpWarning`/`writeAmpCount` telemetry and audit fields MCP emits. The window math is shared code (`pruneAndRecord`), not a re-implementation.
  - **Miss-path tracking on CLI reads**: read misses open exploration-cost windows that persist across invocations and close on writeback/hit/timeout, feeding the same `reverie_stats` calibration as MCP sessions. Skipped without `RVR_SESSION` (a window dying with a one-shot process would log noise).
  - **`aliasResolved` audit capture fixed** for `confirm set`/`confirm remove`, which pre-resolved aliases and dropped the raw key — CLI audit rows there never recorded alias→canonical resolution (gap noted in `context.aliasResolvedCapture`).
- **Projection params for read tools** ([#127](https://github.com/seabearDEV/reverie/issues/127)) — pay tokens for the distilled answer, not the full payload, matching what CLI pipes already allowed. `reverie_context` gains `sizeOnly: true` (MCP) / `rvr context --size-only` (CLI): per-namespace entry/byte counts, total, and the effective budget — the tool-native answer to "how big is my bootstrap". The size report accounts for the same fixed overhead (handoff banner, aliases, tier footer) the budget shed does, so `fitsBudget` answers "would a bootstrap at this tier shed?" exactly. `reverie_find`'s `keysOnly` now also projects values out of the response on both surfaces — MCP returns bare keys, `rvr find --keys` returns a key array in the JSON envelope and bare keys in human output (it matched on keys but still echoed every value). `reverie_get` listings already project (`values` defaults to false) — verified, no change.

### Changed

- **JSON envelope `result` is now derived from handler return values** ([#120](https://github.com/seabearDEV/reverie/issues/120)). `withCliInstrumentation` records the handler's return value as the envelope `result` when the command succeeded and nothing was set explicitly — populating the envelope stops being per-site `setResult` discipline (the silent failure mode behind the v1.1.0 `config get`/`config set` bugs). Explicit `setResult`/`failJson` still win for commands whose result is shaped differently from their return value (e.g. `find`). The ~13 scattered `if (isJsonMode()) setResult(...)` sites in set/remove/copy/rename, the inline alias/confirm actions, and config now just return their payload; `withPager` passes return values through. A new guard test sweeps 19 commands asserting every `ok` envelope carries a `result` and stdout is exactly one JSON document — it immediately caught `data export` emitting a result-less envelope, fixed here (`result` now lists the written files).

### Fixed

- **`rvr --json data export` no longer emits a result-less envelope** ([#120](https://github.com/seabearDEV/reverie/issues/120) guard catch): the success message was sunk by the JSON stdout sink and nothing populated `result`. It now returns `{ type, files: [...] }` with the written paths. Same fix for the value-less `set` variants (`set <key> --confirm`/`--no-confirm`/`-a <alias>`), which also succeeded without a `result`; all three are now in the guard sweep.
- **CLI `rvr run` rows are no longer mis-tagged as redundant writes**: the CLI audit wrapper included exec ops in redundant-write detection, where `before === after` is trivially true (a run never changes the stored command) — every successful `run` inflated the duplicate-write stats. Now matches the MCP wrapper (`write` ops only; `import --preview` also excluded).
- **Session-state hardening** ([#119](https://github.com/seabearDEV/reverie/issues/119)): `pruneStaleSessions` now deletes under the session file's lock (an unlocked unlink could race a concurrent holder whose atomic save would resurrect the file), and session-file timestamps are validated per element on load so a corrupt-but-parseable file can't silently suppress the write-amp warning.

- **Default `bootstrap_max_response_bytes` lowered 50KB → 38KB** ([#124](https://github.com/seabearDEV/reverie/issues/124)). A budget-filling `reverie_context` response at the old default was ~12.6k tokens — above the ~10k threshold where MCP clients warn about large responses. 38KB ≈ 9.5k tokens keeps a full bootstrap under the warning with headroom. Stores between 38–50KB will start seeing `[trimmed: …]` notices on standard tier; the old ceiling is one `reverie_config_set bootstrap_max_response_bytes 51200` away.
- **MCP handshake on a token diet** ([#126](https://github.com/seabearDEV/reverie/issues/126)). `DEFAULT_LLM_INSTRUCTIONS` rewritten 8.7KB → 1.9KB — MCP clients truncate server instructions around 2KB, so most of the old blob never reached the agent. The new blob front-loads the bootstrap → check-before-exploring → write-back → handoff loop and points at tool descriptions and `docs/schema-guide.md` for depth. Tool descriptions trimmed 4.4KB → 2.8KB (disambiguation pointers kept). A new size-regression test (`handshake-size.test.ts`) caps the instructions at 2048B, each description at 350B, and the summed descriptions/param-describes so neither regresses.
- **MCP `reverie_set` no longer echoes the stored value back** ([#125](https://github.com/seabearDEV/reverie/issues/125)). The response was `Set: <key> = <entire value>` — re-paying the full value the agent had just sent (~12× the CLI's confirmation on a 1KB seed; a 14-write session spent ~3.8k tokens on echoes alone). It is now a quiet confirmation: `Set: <key> (<bytes>B) → <scope> (<path>)`, with `, encrypted` marking encrypted writes. Alias confirmations and write-amplification warnings are unchanged.

## [1.1.1] - 2026-06-08

### Fixed

- **`rvr init` now generates agent files that name both surfaces** ([#121](https://github.com/seabearDEV/reverie/issues/121)). v1.1.0 split the generated instruction files by surface — `CLAUDE.md` described only the MCP tools, `AGENTS.md` only the `rvr` CLI — but both are read *before* an agent knows which surface it has. A Claude agent without an MCP server read "prefer MCP tools" it couldn't reach and never saw `AGENTS.md` (Claude Code reads `CLAUDE.md`, not `AGENTS.md`). Both files now compose from one shared core (`REVERIE_CORE_GUIDE` + `REVERIE_FIRST_SESSION`) that names **both** surfaces and the prefer-MCP / CLI-fallback rule: every MCP tool has an exact `rvr` equivalent, with `rvr manifest --json` as the map and `rvr config llm-instructions --surface cli` for CLI specifics. Completes the CLI-agent-parity work from [#117](https://github.com/seabearDEV/reverie/issues/117).
- **The MCP handshake instructions now state CLI parity too.** `DEFAULT_LLM_INSTRUCTIONS` (the MCP `instructions` blob) said "PREFER MCP TOOLS" without noting that the `rvr` CLI offers identical functionality. It now points at `rvr manifest --json` and `rvr config llm-instructions --surface cli`, mirroring the CLI blob's existing "prefer MCP when available" acknowledgement — so both fetchable instruction surfaces name both paths.

## [1.1.0] - 2026-06-08

### Added

- **CLI as a first-class agent target** ([#117](https://github.com/seabearDEV/reverie/issues/117)). The CLI now offers the protocol affordances MCP gives an agent, so agents that **cannot run an MCP server** can use Reverie fully through `rvr`. Design: `docs/design-117-cli-agent-parity.md`.
  - **Universal structured output (WS1)**: a global `--json` flag (`rvr --json <cmd>`) and a session-wide `RVR_OUTPUT=json` env var make **every** command — reads *and* mutations — emit exactly one versioned envelope on stdout: `{ "reverie": "1", "ok", "command", "result", "warnings", "error" }`. Errors are structured with a frozen `error.code` set that reuses the MCP server's names (`PROJECT_UNRESOLVED`, `NOT_FOUND`, `INVALID_INPUT`, `REQUIRES_CONFIRMATION`, `ENCRYPTED_NO_PASSWORD`, `DECRYPT_FAILED`, `COMMAND_FAILED`, `INPUT_REQUIRED`, `IO`, `RUNTIME`) and a non-zero exit. `warnings[]` are `{code,message}` objects; `[trimmed]` shed notices surface there (MCP parity). Diagnostics/prompts go to stderr. `run` on a `--confirm` entry without `--yes` returns a stateless `REQUIRES_CONFIRMATION` envelope with the resolved command in `error.preview` (the host owns the permission gate) instead of the MCP two-step token flow.
  - **Agent bootstrap / discovery (WS2)**: surface-aware instructions via `getEffectiveInstructions('cli')` — the CLI variant points agents at `rvr <cmd> --json` and `rvr manifest`, fixing the bug where the default instructions told a CLI-only agent to "PREFER MCP TOOLS" it cannot reach. `rvr config llm-instructions --surface cli` shows them. `rvr init` now also emits an agent-agnostic **`AGENTS.md`** describing the CLI workflow (skip with `--no-agents`). New **`rvr manifest [--json]`** command emits the command/flag tree plus the MCP-tool ↔ CLI-command map and the envelope contract (the `tools/list` analog).

### Changed

- :warning: **Breaking (decision D3, [#117](https://github.com/seabearDEV/reverie/issues/117))**: `--json` on read commands (`get`, `find`, `context`, `stale`, `lint`, `topology`, `stats`, `audit`) previously printed the **bare** value/object. It now prints the value inside the envelope's `result` field. Scripts parsing `rvr get --json <key>` must read `.result` instead of the top level.

### Fixed

- **Advertised error codes are now actually produced** ([#117](https://github.com/seabearDEV/reverie/issues/117)). `ENCRYPTED_NO_PASSWORD`, `DECRYPT_FAILED`, and `INPUT_REQUIRED` were in the frozen set and documented to agents, but no code path emitted them — encryption/decryption/missing-value failures surfaced as the generic `RUNTIME`. The `printError` sites across `run`/`get`/`edit`/`set`/`copy`/`rename`, `data import/export/reset`, and `config` now pass precise codes (`NOT_FOUND`, `INVALID_INPUT`, `ENCRYPTED_NO_PASSWORD`, `DECRYPT_FAILED`, `INPUT_REQUIRED`, `IO`). The error-code list in the CLI instructions and `AGENTS.md` is now interpolated from the single frozen set so the docs can't drift from the code.
- **`config get` / `config set` no longer drop their value in JSON mode.** They are instrumented (so their stdout is sunk) but never populated the envelope, so `rvr --json config get <key>` returned a result-less envelope. They now emit the value/change in `result`.
- **`config llm-instructions`, `config examples`, and `config completions bash|zsh` no longer pollute stdout** under `--json` — they emit their content inside the envelope (`completions install` refuses, being interactive).
- **`audit --follow` is refused in JSON mode** (`INVALID_INPUT`) instead of streaming non-envelope lines forever and never emitting an envelope — a continuous stream can't satisfy the single-envelope contract.
- **`run --json` no longer reports a failed spawn as success.** A `spawnSync` error (bad `$SHELL`, ENOENT) left both `status` and `signal` null, resolving to exit code 0 / `ok:true`; it now surfaces as `COMMAND_FAILED`.

## [1.0.0] - 2026-05-07

**Reverie 1.0.0 stable.** First public stable release of Reverie — bicameral memory for AI-assisted development. The product began life as codexCLI; the rebrand and Bun-runtime swap landed across v1.0.0-beta.0 → v1.0.0-beta.3, all in the days leading up to this stable cut. See those entries below for the full narrative; this entry summarizes what makes 1.0.0 itself.

### What's in 1.0.0

- **Brand**: Reverie. Binary: `rvr` (stable) / `rvr-beta` (beta channel) / `rvr-dev` (local dev). Repo: `seabearDEV/reverie`. NPM: `@seabear/reverie` (scoped). Homebrew tap: `seabearDEV/homebrew-reverie`. Store directory: `.reverie/`. MCP tools: `reverie_*`. Env vars: `RVR_*`.
- **Build pipeline**: `bun build --compile` produces single-file binaries for Linux x64, Linux arm64, macOS universal (arm64 + x64 fat binary), and Windows x64. Roughly 50% smaller and ~50× faster to build than the prior Node SEA pipeline.
- **MCP-first surface**: 19 tools exposed over the Model Context Protocol; `reverie_context` is the canonical bootstrap call for AI agents. Co-equal CLI surface for human inspection and editing.
- **Migration story**: existing `.codexcli/` project stores and `~/.codexcli/` global stores auto-migrate to `.reverie/` on first run via atomic same-filesystem rename. Pre-rebrand `$codexcli`-keyed export files import unchanged. CLAUDE.md files in dogfooded projects need a one-time `codex_*` → `reverie_*` swap.

### Since v1.0.0-beta.3

- **`fix(completions)`**: zsh completion script now emits `_` instead of `-` in `local`/parameter-name interpolations so hyphenated binary names (`rvr-beta`, `rvr-dev`) parse cleanly. Closes [#111](https://github.com/seabearDEV/reverie/issues/111). Removes the need for the sed-pipe workaround in shellrc files.

### Provenance

The `v1.0.0` git tag previously pointed at a pre-rebrand codexCLI placeholder release (2026-04-04, four `ccli-*` binaries with single-digit download counts). That release and its tag were deleted as part of the stable cut so `v1.0.0` now refers to the canonical Reverie launch. Anyone who downloaded the placeholder binaries should `brew install seabearDEV/homebrew-reverie/rvr` (stable) or `brew upgrade rvr-beta` (beta channel) to get a real Reverie binary.

## [1.0.0-beta.3] - 2026-05-07

**Hot-fix for v1.0.0-beta.2.** That release was functionally broken: the bun-compiled binary tried to write its data directory to a path baked in at build time (`/Users/runner/work/reverie/reverie/data`, the GitHub Actions runner's source path), causing every save to fail with `EACCES`. The MCP server was non-functional, and `--version` output was corrupted by a welcome banner that fired on every invocation. Three contributing causes, all in beta.2 → beta.3:

### Fixed

- **`isDev()` no longer trips under bun-compiled binaries**: Bun sets `NODE_ENV=development` at runtime in compiled binaries (despite `--compile` implying `--production` at build time). Combined with `__dirname` being baked at compile time, this routed `getDataDirectory()` to a build-host path that doesn't exist on user machines. New guard: detect bun-compile via `process.argv[1]?.startsWith('/$bunfs/')` and short-circuit before the `NODE_ENV` check.
- **First-run welcome banner now writes to stderr** (was stdout). Stdout is JSON-RPC framing for `mcp-server` and is consumed by pipes/scripts for other commands. Banner additionally short-circuits in `mcp-server` mode so even stderr noise stays minimal there.
- **`getBinaryName()` handles bun-compile correctly**: bun's compiled binaries report `argv[0] = "bun"` and `argv[1] = "/$bunfs/root/<build-time-outfile>"`. Both lose the runtime invocation name. Falls back to `process.execPath` (which IS the user-invoked path) when the bunfs prefix is detected. Beta.2's banner said `rvr-macos-arm64` instead of `rvr-beta`; beta.3 says `rvr-beta` (or whatever symlink name was used).

### Validation

End-to-end MCP probe against the beta.3-style local build: 19 tools, initialize handshake clean, `reverie_get` returns the right value. `--version` output is plain `1.0.0-beta.3`. The lessons from this miss are recorded in `context.bunCompileGotchas` (new) so future bun-runtime work doesn't re-trip them.

## [1.0.0-beta.2] - 2026-05-07

Build-system swap from Node SEA + esbuild + postject to `bun build --compile`. Toolchain change is internal — user-facing binaries behave identically (verified end-to-end via the release matrix on `v0.0.0-debug.1`). Smaller, faster, simpler. No source/runtime semantics change.

### Changed

- **Build pipeline**: `scripts/sea-build.js` now shells out to `bun build --compile`. Replaces ~140 lines of esbuild bundle → SEA blob → Node binary copy → postject inject → codesign with a thin wrapper. Auto-infers cross-compile target from output-name (`rvr-macos-x64` → `bun-darwin-x64`); accepts the legacy `--node-binary` flag with a deprecation warning so existing CI invocations don't break.
- **CI release workflow** (`.github/workflows/release.yml`): adds `oven-sh/setup-bun@v2`, drops the macOS x64 Node tarball download step (bun cross-compiles natively from arm64 runner). End-to-end release-matrix wall time dropped from ~3m to ~1m35s.
- **Binary size**: `rvr-linux-x64` 103 MB (was ~125 MB), `rvr-macos-universal` 134 MB (fat: arm64 + x64 in one). Bun runtime is more compact than the SEA-injected Node binary.
- **Build time per binary**: ~100ms (was multi-second).

### Removed

- **devDependencies**: `esbuild` and `postject` (-514 lines of `package-lock.json`). No longer used after the bun swap.

### Fixed

- **`src/storage.ts`**: `export { Scope }` → `export type { Scope }`. Required for raw-TS execution under Bun (`bun src/mcp-server.ts`); doesn't affect compiled output.

### Internal

- Codex (`.reverie/`) store residue swept: 33 entries refreshed to use post-rebrand names (`codex_*` → `reverie_*`, `CODEX_*` → `RVR_*`, `.codexcli/` → `.reverie/`, `ccli` → `rvr`, "the codex" → "Reverie"). The `project.storeResidueC` tracker entry is removed (workstream complete; methodology preserved in commit `b888cea`).
- Issue [#111](https://github.com/seabearDEV/reverie/issues/111) filed for a zsh-completion-script bug surfaced during shell cleanup (binary names containing `-` produce illegal shell variable identifiers). Workaround in user shellrc; source fix queued separately.

## [1.0.0-beta.1] - 2026-05-06

Deep rebrand of the data-layer surfaces that v1.0.0-beta.0 deliberately preserved. The Phase 3 carve-out for `codex_*` MCP tools, `.codexcli/` directory, `$codexcli` envelope, `CODEX_*` env vars, and "the codex" lowercase noun has been REVERSED. Every surface a developer or agent touches now uses the Reverie name. See `docs/design-rebrand-deep.md` for the full design rationale.

### Breaking Changes

1. **Project + global store directories renamed**: `.codexcli/` → `.reverie/`, `~/.codexcli/` → `~/.reverie/`, `<root>/.codexcli.backups/` → `<root>/.reverie.backups/`. **Auto-migrated on first access** via atomic same-filesystem rename — no user action needed for existing stores. Refuses if both old and new paths exist (surface and resolve manually rather than silently merge or overwrite).

2. **Env vars renamed (hard cutover, no shim)**: `CODEX_DATA_DIR` → `RVR_DATA_DIR`, `CODEX_PROJECT` → `RVR_PROJECT`, `CODEX_PROJECT_DIR` → `RVR_PROJECT_DIR`, `CODEX_NO_PROJECT` → `RVR_NO_PROJECT`, `CODEX_AGENT_NAME` → `RVR_AGENT_NAME`, `CODEX_DISABLE_LOCKING` → `RVR_DISABLE_LOCKING`, `CODEX_BOOTSTRAP_MAX_BYTES` → `RVR_BOOTSTRAP_MAX_BYTES`. Same precedent as the v1.0.0-beta.0 `CCLI_PASSWORD`/`CCLI_PAGER` cutovers.

3. **MCP tool names renamed (hard cutover, no shim)**: all 19 `codex_*` tools → `reverie_*` (`reverie_get`, `reverie_set`, `reverie_context`, `reverie_run`, `reverie_audit`, `reverie_stats`, `reverie_alias_set`, `reverie_config_set`, etc.). **CLAUDE.md files in dogfooded projects need a one-time update** — agents calling `codex_context` will get tool-not-found errors until updated.

4. **Generic noun "the codex" dropped from prose** in favor of "Reverie" used as a system name (pattern: Git, Docker, Make). README, CLAUDE.md template, llm-instructions, and docs sweep accordingly. Brand pull-through is now consistent at every developer touchpoint.

### Non-breaking changes

- **Export envelope** (`reverie_export` / `rvr data export` output) writes a `$reverie` wrapper key going forward. **Pre-rebrand `$codexcli`-keyed exports import unchanged** — `tryUnwrapImport` accepts either key indefinitely. Files in the wild stay round-trippable.

- **Pre-v1.10 single-file `.codexcli.json` migration path is preserved** — encountering this legacy format triggers conversion directly to `.reverie/` (skipping the intermediate `.codexcli/` directory format that v1.10–v1.0.0-beta.0 used).

- **`docs/design-rebrand-deep.md`** added — full design (D1–D6 decisions, migration algorithm, test plan, 15-step impl order).

### Migration

For most users, migration is automatic on first run of v1.0.0-beta.1+:

- **Existing `.codexcli/` project stores** auto-rename to `.reverie/` via atomic `fs.renameSync` on first walk-up resolution. Sibling `.codexcli.backups/` likewise renames to `.reverie.backups/`.
- **Existing `~/.codexcli/` global store** auto-renames to `~/.reverie/` on first store init. All sidecars (audit log, telemetry, config, miss-paths, backups) ride along.
- **Existing exports** (JSON files containing a `$codexcli` envelope) import unchanged. Re-exporting writes the new `$reverie` key.
- **Pre-rebrand env vars** (`CODEX_*`) stop being honored — set the new `RVR_*` equivalents in your shell/MCP config.
- **CLAUDE.md across dogfooded projects** must be updated by hand to call `reverie_context` instead of `codex_context`. (A future `rvr migrate-claude-md` command is candidate post-launch tooling but out of scope for v1.0.0-beta.1.)

### Verification (pre-tag)

- typecheck clean (`tsc --noEmit`)
- lint clean (`eslint src/`)
- 1392/1392 tests pass under vitest (Node)
- this repo's own project store auto-migrated `.codexcli/` → `.reverie/` cleanly via the new path resolver during the test run

## [1.0.0-beta.0] - 2026-05-06

First prerelease on the new brand. Ships under the beta channel — `brew install seabearDEV/reverie/rvr-beta` — so it can coexist with the legacy `ccli` install and validate the renamed release pipeline against `homebrew-reverie` end-to-end. Source-code-wise this is a rename, not a feature change; behavior matches v1.14.0. The Reverie v1.0.0 stable launch follows once Phase 2 (Bun commit-phase via Option A, short-flag audit) and Phase 4 (commercial infrastructure) land.

### Rebrand: codexCLI → Reverie

**The product has been renamed from codexCLI to Reverie.** Git history continues — this is a rename, not a fork — so existing dogfooding case studies and project memory are preserved.

What's changing:

- **Package name**: `codexcli` → `@seabear/reverie` (npm)
- **Binary name**: `ccli` → `rvr` (Homebrew / GitHub Releases binary). Dev binaries: `cclid` → `rvr-dev`, `cclid-mcp` → `rvr-dev-mcp` (npm `bin`)
- **Repository**: `seabearDEV/codexCLI` → `seabearDEV/reverie` (GitHub auto-redirects from the old URL)
- **Homebrew tap**: `seabearDEV/homebrew-ccli` → `seabearDEV/homebrew-reverie`
- **Brew formula**: `ccli.rb` / `ccli-beta.rb` → `rvr.rb` / `rvr-beta.rb`. Class names `Ccli` / `CcliBeta` → `Rvr` / `RvrBeta`
- **MCP server identifier**: `codexcli` → `reverie` in client config blocks (the key name in `mcpServers`)
- **Env var**: `CCLI_PASSWORD` → `RVR_PASSWORD` (CI/scripting password fallback — breaking)
- **Env var**: `CCLI_PAGER` → `RVR_PAGER` (pager override — breaking; falls through to `PAGER` and then `less -FRX` if unset)

What's **NOT** changing (load-bearing data-layer naming, per `project.identity` convention):

- **MCP tool names** keep the `codex_*` prefix — `codex_get`, `codex_set`, `codex_context`, `codex_run`, etc. They manipulate the codex data structure, not the product.
- **The codex** (lowercase) remains the generic noun for the data store / project knowledge layer. Agents talk to "the codex"; users invoke `rvr`.
- **`.codexcli/` directory** is the per-project store on disk. Existing project stores remain readable without migration. The data format is unchanged.
- **`~/.codexcli/`** is the global store / audit log location.
- **`$codexcli` envelope wrapper key** in exports — preserves round-trip compatibility with files exported from older versions.
- **`CODEX_*` env vars** (`CODEX_DATA_DIR`, `CODEX_PROJECT`, `CODEX_NO_PROJECT`, `CODEX_PROJECT_DIR`, `CODEX_AGENT_NAME`, `CODEX_BOOTSTRAP_MAX_BYTES`, `CODEX_DISABLE_LOCKING`).

### Migration

For most users, migration is automatic:

- **Existing `.codexcli/` project stores** keep working. Same file format, same on-disk layout. Bootstrap, get, set, run — all unchanged.
- **GitHub URLs** auto-redirect from `seabearDEV/codexCLI` → `seabearDEV/reverie`. Bookmarks and existing PR/issue links continue to resolve.
- **Brew installs**: this beta ships under `seabearDEV/reverie/rvr-beta` (new tap). Once v1.0.0 stable lands you can switch to `seabearDEV/reverie/rvr`. Existing `brew install seabeardev/ccli/ccli` users will continue to receive the legacy `ccli` binary from the auto-redirected old tap until they retap.
- **Removed**: the hidden `ccli completions <bash|zsh|install>` back-compat shim. v1.0.0 is a fresh product launch — re-run `rvr config completions install` to regenerate shell completions for the new binary name.

### Verification (pre-tag)

- typecheck clean (`tsc --noEmit`)
- lint clean (`eslint src/`)
- 1392/1392 tests pass under vitest (Node)
- `npm run build` succeeds (`@seabear/reverie@1.0.0-beta.0`)

### Phase status (private to project store)

Tracked in `project.releasePlan` in the repo's `.codexcli/`:

- **Phase 1** (pre-flight): COMPLETE — domain/trademark clearance, Bun runtime validate (PASS).
- **Phase 2** (technical foundation — Bun commit-phase, short-flag audit): pending.
- **Phase 3** (rebrand sweep — this release): COMPLETE.
- **Phase 4** (commercial infrastructure — SeaBear Studios product page, consulting tier): pending.
- **Phase 5** (launch announcement, Dogfooding Part Three blog): pending.

## [1.14.0] - 2026-05-05

### Breaking changes

- **Auto-scope writes refuse when project resolution fails** (`#99`): pre-fix, every write tool (`codex_set`, `codex_remove`, `codex_alias_*`, `codex_confirm_*`, `codex_copy`, `codex_rename`, `codex_import`, `codex_reset`) silently fell through to the user's global store when no `.codexcli/` could be resolved (`CODEX_NO_PROJECT` set, `CODEX_PROJECT` unresolvable, or cwd walk-up exhausted) and the caller did not pass an explicit scope. The 2026-05-05 soak dataset showed this misrouting project-shaped data into global, growing the bootstrap response past the agent's tool-result cap. Auto-scope writes now refuse with a `PROJECT_UNRESOLVED` error naming what the resolver tried and how to recover. Read paths (`codex_get`, `codex_context`, `codex_find`, …) are unchanged — cross-scope reads remain useful when project resolution fails.

  The auto-mode project-then-global *fallthrough* on remove/alias-remove/confirm-remove also collapses: with auto + resolved project, the operation now targets project only. To remove a global entry while inside a project directory, pass explicit `--scope global` (CLI) or `scope: 'global'` (MCP).

  Recovery actions (named in every refusal):
  - run `codex_init` (or `ccli init`) to create a project store
  - retry with explicit `scope: 'global'` (MCP) or `--scope global` (CLI) for an intentional global-store write
  - if `CODEX_NO_PROJECT` is set, unset it before `codex_init`

  MCP refusals return a two-content-block response: the human-readable message in the first block, and a JSON code block carrying `code: 'PROJECT_UNRESOLVED'` plus a `diagnostic` record of which resolver branches fired. CLI refusals exit with code 1 and write the same message body to stderr.

  Telemetry/audit gains `refusedReason: 'project_unresolved'` on refused calls and `rescuedByExplicitGlobal: true` on calls that succeeded under explicit `scope: 'global'` despite project resolution failing — lets us measure how often the escape hatch is in use post-deploy.

### Added

- **`codex_context` size-budget shedding** (`#100`): when the projected response would exceed `bootstrap_max_response_bytes` (config, default 50KB), entries are shed by priority — `files.*` first, then `arch.*`, then large `context.*` (largest-first). `project.*`, `conventions.*`, `commands.*`, `deps.*`, and `context.next_session` are never shed. A one-line notice at the top of the response names what was trimmed and points at `codex_get` or `tier:"full"` for retrieval. `tier:"full"` opts out of degradation entirely. The `CODEX_BOOTSTRAP_MAX_BYTES` env override wins over config (test/integration use). MCP and CLI (`ccli context`, including `--json`) apply the same shed. Telemetry/audit on `codex_context` rows gain `degraded: true` and `shedNamespaces` when shedding fired. Driving evidence: machine 02's `CAS_robot` store hit the host tool-result cap at 89 entries / 26K bytes despite being well-tended — the failure mode is not store-hygiene-specific, any growing store eventually trips it. See `docs/design-100-context-size-budget.md`.

- **`codex_set` write-amp guard** (`#101`): when the same key is set 3+ times in the same MCP session within a 30-min sliding window, the success response gains a `warning:` line naming the count, time-since-first-write, and a pointer to `conventions.seedDensity`. The write itself succeeds — informational only. Telemetry/audit rows gain `writeAmpWarning: true` and `writeAmpCount`. MCP-only (CLI invocations are per-process and have no multi-call session for the guard to attach to). Driving evidence: the 2026-05-05 dataset showed problem keys hit 4-7× rewrites per session (`files.font_awesome_content_view` 7×, `files.icon_search_view` 6×) while disciplined stores cap at 2×. See `docs/design-101-write-amp-guard.md`.

### Documentation

- **Bootstrap tiers + size-budget interaction documented in schema-guide.md** (`#103`): new "Bootstrap tiers" section explains the `essential` / `standard` / `full` cones, gives tier-vs-task guidance (focused work → `essential`, default → `standard`, refactoring/onboarding → `full`), and documents the relationship to `bootstrap_max_response_bytes` from `#100` (shed for non-full tiers, full opts out, pathological-overflow notice when never-shed alone is over). The `codex_context` MCP tool description now references the section so agents don't have to discover the guidance by trial. The `LLM_INSTRUCTIONS` `GUARDRAILS` block gains a line covering the pathological-overflow notice (was undocumented).

### Fixed

- **MCP audit/telemetry rows now log absolute project paths** (`#102`): when the MCP server received a relative launcher hint (`CODEX_PROJECT_DIR=.` env or `--cwd .` arg), `setProjectRootOverride` stored the relative value verbatim, the walk-up resolver returned `.codexcli` (relative), and downstream `path.dirname()` collapsed to `"."` in 234 of 302 audit rows on the 2026-05-05 soak machine. The override now absolutizes via `path.resolve()` at set time, so all walk-up branches return absolute paths and audit/telemetry `project` fields match the resolver's absolute output. Forward-only — historical `"."` rows are not backfilled.

## [1.13.0] - 2026-04-23

Agent-first release driven by mining a 584-call, 15-day real-usage dataset (see `docs/dogfooding-real-usage.md`). Eleven issues closed across three themes: make agent tool-selection unambiguous (#92), make the audit signal clean enough to mine again (#93 + #94), and formalize the cross-session handoff pattern agents organically converged on (#91). The rest — small bug fixes, soak findings, and the first two Layer 2 tools from the seedRoadmap — fell into the same cycle once the milestone was trimmed to match.

Test count: 1269 → 1325 (+56). No breaking behavior changes; MCP tool shapes unchanged.

### Added

- **Cross-session handoff protocol** (`#91`): `codex_context` (CLI + MCP) now renders a top banner when `context.next_session` exists, with relative age (`3h ago`, `2d ago`) and a `[likely stale — Nd]` marker past 7 days. The key is omitted from the entries list below the banner to avoid duplicating content. Tier-independent — appears even at `tier:'essential'`. `DEFAULT_LLM_INSTRUCTIONS` gained a nudge so agents learn to write the key at session end. No new MCP tool; the convention works with existing `codex_set`.
- **Non-interactive password resolution** (`#88`): `askPassword` now resolves from `--password-file <path>` (explicit flag on `set --encrypt`, `get --decrypt`, `run --decrypt`, `edit --decrypt`; refuses world-readable files) and from the `CCLI_PASSWORD` env var (ambient fallback with a one-shot stderr warning). Interactive TTY prompt remains the fallback. Unblocks CI, cron, and script workflows for encrypted entries.
- **`ccli lint --seed-quality`** (`#82`): new heuristic pass on `ccli lint` that flags low-amplification entries (too short with no project-specific signal, matching a known low-amp phrase pattern, or carrying an interpolation landmine). Soft warnings ("consider rewriting"), exempting `commands.*`, `deps.*`, `session.*`, `project.*`, `context.next_session`, and `conventions.seedDensity`. Operationalizes the seed-density principle.
- **`ccli topology`** (`#83`): co-occurrence analysis on the audit log. Surfaces which entries get pulled in the same focused-read sessions and which sit isolated. Signal source is `codex_get` with a specific key; bootstraps (`codex_context`), searches (`codex_find`), and misses are deliberately excluded. `--dot` emits graphviz for visualization; `--json` for pipelines; `--period`, `--limit`, `--min-sessions` for filtering. Alias-canonical (reads via an alias and via the resolved key count as the same entry).

### Changed

- **MCP tool descriptions rewritten for agent tool-selection clarity** (`#92`): all 19 MCP tool descriptions now explicitly disambiguate overlapping pairs. The core behavioral lever: `codex_get` no longer advertises "list all entries" — that affordance was driving a 48% empty-key rate in the dataset (agents using `codex_get` when `codex_context` was the intended tool). Added "prefer X over Y when…" hints for `codex_context` vs `codex_get` vs `codex_find`, `codex_set` vs `codex_alias_set`, `codex_remove` vs `codex_alias_remove`, `codex_copy` vs `codex_rename` vs `codex_alias_set`, `codex_config_*` vs `codex_*`, and `codex_stats` vs `codex_audit`. Documentation-only — no behavior change.
- **CI: `softprops/action-gh-release` v2 → v3** (`#86`): last remaining Node-20 action in `.github/workflows/release.yml`. Gets ahead of the 2026-06-02 forced-Node-24 cutover and the 2026-09-16 Node 20 removal from GitHub Actions runners.

### Fixed

- **`codex_remove` and siblings log `op:"remove"`, not `op:"write"`** (`#93` part 1): `classifyOp` routes `codex_remove`, `codex_alias_remove`, `codex_confirm_remove`, and `codex_reset` to a new distinct `'remove'` op category. Stats output shows removes as a separate count; `readWriteRatio` is now pure (reads / true writes) instead of being inflated ~15% by conflated removes. `codex_audit --writes-only` correspondingly narrows to true writes only.
- **`aliasResolved` reliably captured on CLI `codex_run`** (`#93` part 2): the CLI callsite now pre-resolves the target key and passes both `rawKey` (user input) and `key` (resolved) to the instrumentation wrapper, matching the convention already used by `set`, `get`, and `rename`. Closes the dominant gap surfaced by the dataset (alias `sgdie` captured on only 3 of 6 runs).
- **`codex_copy`'s `aliasResolved` tracks source, not dest** (`#94`): both MCP and CLI wrappers now resolve the source key (the thing that might be an alias) rather than the dest (a new canonical key). Audit `key` semantic preserved — the operation target is still dest.
- **`bootstrapRate` and `writeBackRate` labels clarify MCP-sessions-only** (`#93` part 3): stats output now says "of MCP sessions" instead of the ambiguous "of sessions" — CLI one-shot sessions can't bootstrap, and lumping them in overstated overall discipline.
- **`data import` rejects shape-invalid sections instead of silently dropping them** (`#89`): section extraction was split from the shape check; a present-but-malformed section (e.g. `aliases: "not-an-object"`) now aborts the import with a typed error rather than silently coercing to `undefined` and leaving the other sections to apply. Closes a loophole in the `#77` transactional-import guarantee.
- **Error hints use `getBinaryName()` instead of hardcoded `ccli`** (`#90`): `import_max_bytes` rejection message (CLI + MCP) and the `handleProjectFile` already-exists error no longer point users to a command they may not have installed under a renamed distribution (e.g. `ccli-beta`).
- **Interpolation syntax landmines rewritten** (`#39`): `files.interpolate` and `context.execInterpolation` contained literal `${key}` / `$(key)` references that would fail interpolation. Backslash-escaped each occurrence; post-fix all 77 stored entries interpolate cleanly. Display still renders the unescaped syntax (interpolate resolves the escape before returning).

## [1.12.2] - 2026-04-16

Stable promotion of v1.12.2-beta.1 after successful soak. Beta.0 shipped the consolidated export/import integrity patch (five audit findings from the 2026-04-09 review); beta.1 added one fix found during beta.0 flogging (#87 `_meta` stamping on import). No source-code changes since the beta.1 tag — soak passed clean. See beta entries below for full detail; consolidated summary follows.

### Added

- **Export integrity envelope**: CLI `data export` and MCP `codex_export` now wrap output in a `$codexcli` envelope carrying version, type, scope, `exportedAt`, `includesEncrypted` flag, and a `sha256` of the payload. Imports verify the hash (tamper detection) and surface `includesEncrypted` in the confirmation prompt / preview. Bare-shape files (pre-v1.12.2 exports, hand-written JSON) still import via the backwards-compat path. Closes #78.

### Fixed

- **`data export all` and `data import all` share a file shape**: default is one wrapped file that round-trips cleanly; `--split` preserves the legacy three-file layout. Closes #76.
- **Transactional multi-section imports**: `data import all` (CLI + MCP) validates every section up front and commits all sections in a single `saveAll` cycle. A validation failure in any section rolls back the entire import. Closes #77.
- **Leaf value-type validation**: `validateImportEntries` now rejects non-string leaves (numbers, booleans, arrays, `null`) with a clear error listing the offending keys. Closes #79.
- **Import size cap**: CLI and MCP imports reject payloads larger than `import_max_bytes` (default 50 MB) before reading them. Override via `ccli config set import_max_bytes <bytes>`. Closes #80.
- **Imported entries no longer land `[untracked]`**: `saveAll` stamps `_meta` for new/changed leaves on import so a fresh backup restore doesn't surface every entry as the highest-suspicion staleness tier. Unchanged leaves (under `--merge`) keep their existing timestamps. `_meta` entries for leaves no longer present are dropped. Closes #87.
- **Auto-backup timestamp**: `createAutoBackup` now includes milliseconds in its directory names so back-to-back calls in the same second no longer collide with `mkdirSync EEXIST`.

## [1.12.2-beta.1] - 2026-04-16

Second prerelease of v1.12.2. Adds one bug fix found during beta.0 soak flogging; all beta.0 changes carry forward unchanged.

### Fixed

- **Imported entries no longer land `[untracked]`**: `saveAll` now stamps `_meta` for new/changed leaves on import so a fresh backup restore doesn't surface every entry as the highest-suspicion staleness tier. Unchanged leaves (under `--merge`) keep their existing timestamps. `_meta` entries for leaves no longer present are dropped. Closes #87.

## [1.12.2-beta.0] - 2026-04-16

First prerelease of v1.12.2 — the consolidated export/import integrity patch. Five audit findings from the 2026-04-09 review, batched into one beta for soak testing. Install via `brew install seabearDEV/ccli/ccli-beta` for side-by-side testing with stable.

### Added

- **Export integrity envelope**: CLI `data export` and MCP `codex_export` now wrap output in a `$codexcli` envelope carrying version, type, scope, `exportedAt` timestamp, `includesEncrypted` flag, and a `sha256` hash of the payload. Imports verify the hash (tamper detection), surface `includesEncrypted` in the confirmation prompt / preview, and warn on future version. Bare-shape files (pre-v1.12.2 exports, hand-written JSON) still import via the backwards-compat path. Closes #78.

### Fixed

- **`data export all` and `data import all` now share a file shape**: `ccli data export all -o backup.json` previously wrote three suffixed files (`backup-entries.json`, `backup-aliases.json`, `backup-confirm.json`) that the single-file `data import all` couldn't consume. Default now produces one wrapped file containing all three sections that round-trips cleanly. Pass `--split` for the legacy three-file layout. Closes #76.
- **Transactional multi-section imports**: `data import all` (CLI + MCP) now validates every section up front and commits all sections in a single `saveAll` cycle via the new `saveAll` store primitive. Previously, a validation failure in the aliases section AFTER entries had already been saved left the store half-applied, and process death between section writes had the same effect. Closes #77.
- **Leaf value-type validation**: `validateImportEntries` now rejects non-string leaves (numbers, booleans, arrays, `null`) with a clear error listing the offending keys. Previously these slipped through structural validation and surfaced as confusing errors in downstream read paths. Closes #79.
- **Import size cap**: CLI and MCP imports now reject payloads larger than `import_max_bytes` (default 50 MB) before reading them, so a misplaced heap dump or adversarial input can't OOM the process with a cryptic V8 error. Override via `ccli config set import_max_bytes <bytes>`. Closes #80.
- **Auto-backup timestamp**: `createAutoBackup` now includes milliseconds in its directory names so back-to-back calls in the same second no longer collide with `mkdirSync EEXIST`.

### Notes for testers

Main surfaces to flog:

- **Export-all roundtrip**: `ccli-beta data export all -o backup.json && ccli-beta data reset all --force && ccli-beta data import all backup.json --force` — store should be identical before and after. Try with entries, aliases, and `--confirm`-marked commands all present.
- **`--split` compat**: `ccli-beta data export all -o split.json --split` still produces `split-entries.json` / `split-aliases.json` / `split-confirm.json` for workflows that depend on per-section files.
- **Envelope integrity**: hand-edit an exported `backup.json` (change a value, add a key), then `ccli-beta data import all backup.json --force` — expect a clear sha256-mismatch error, no store mutation.
- **Encrypted roundtrip**: `ccli-beta set api.key secret --encrypt`, then export with `--include-encrypted`, reset, reimport, `ccli-beta get api.key --decrypt` — should return the original plaintext. Without `--include-encrypted`, the export contains `[encrypted]` placeholders and a subsequent import must be *rejected* with a clear error.
- **Backwards compat**: any pre-v1.12.2 export file (bare `{entries, aliases, confirm}` shape, no `$codexcli` envelope) should still import cleanly.
- **Size cap**: create a >50 MB garbage JSON (`yes | head -c 60M > huge.json`), attempt `ccli-beta data import entries huge.json` — expect a clear pre-read rejection naming `import_max_bytes`.
- **Transactionality**: a manually-shaped import with valid entries but a malformed aliases section (e.g. non-string value) must leave entries unchanged. Pre-fix, entries would have been written before aliases validation tripped.

## [1.12.1] - 2026-04-16

Patch release covering two HIGH-severity export/import integrity bugs uncovered in the 2026-04-09 audit.

### Fixed

- **Auto-backup now honors project scope**: `createAutoBackup` previously only copied the global store (`~/.codexcli/`), so `ccli data import` and `ccli data reset` inside a project with `.codexcli/` had no rollback point — the destructive op proceeded against the project store with nothing backed up. Backups now go to `<projectRoot>/.codexcli.backups/` for project scope, and the destructive op aborts if the backup can't be written. Closes #74.
- **Encrypted values survive export/import roundtrip**: exports ran every encrypted leaf through `maskEncryptedValues`, emitting the literal string `[encrypted]`. Re-importing that file silently overwrote real ciphertext in the store with the placeholder, destroying every encrypted entry. Masking on export is still the default (safe for sharing); opt into real ciphertext with `--include-encrypted` (CLI) or `includeEncrypted: true` (MCP `codex_export`). `validateImportEntries` now rejects any import containing the `[encrypted]` sentinel with a clear error naming the offending keys. Closes #75.

## [1.12.0] - 2026-04-16

Stable promotion of v1.12.0-beta.0 after successful soak (2026-04-11 weekend → 2026-04-16). No source-code changes since the beta tag — soak passed clean. See the beta.0 entry below for full detail; the consolidated summary follows.

### Added

- **`ccli audit --follow` / `-f`**: Live audit log streaming. Tails `audit.jsonl` with the same colored format as snapshot mode and supports all existing filters (`--writes`, `--key`, `--src`, `--mcp`, `--cli`, `--project`, `--hits`, `--misses`, `--redundant`, `--detailed`). `--json` emits NDJSON. Closes #41.
- **LLM bootstrap nudge**: `DEFAULT_LLM_INSTRUCTIONS` now tells agents to run `gh issue list --state open` after `codex_context` at session start, so in-flight work is cross-referenced before coding begins. Closes #68.

### Performance

- **Telemetry tail cache**: `loadTelemetry()` caches parsed entries and reads only new tail bytes on subsequent calls, mirroring the `loadAuditLog()` pattern from v1.11.1. Eliminates full file re-read on every `computeStats()` call. Closes #81.
- **Audit query**: `queryAuditLog()` reads cached audit entries directly instead of allocating a defensive `.slice()` copy on every query.

## [1.12.0-beta.0] - 2026-04-10

First prerelease of v1.12.0 — perf + observability mini-release. Install via `brew install seabearDEV/ccli/ccli-beta` for side-by-side testing with stable.

### Added

- **`ccli audit --follow` / `-f`**: Live audit log streaming. Tails `audit.jsonl` and formats new entries with the same colors and layout as snapshot mode. Supports all existing filters (`--writes`, `--key`, `--src`, `--mcp`, `--cli`, `--project`, `--hits`, `--misses`, `--redundant`, `--detailed`). `--json` emits one JSON line per entry (NDJSON). Closes #41.
- **LLM instructions**: Agents are now nudged to run `gh issue list --state open` after `codex_context` at session start to cross-reference in-flight work. Closes #68.

### Performance

- **Telemetry tail cache**: `loadTelemetry()` now caches parsed entries and reads only new tail bytes on subsequent calls, mirroring the `loadAuditLog()` pattern from v1.11.1. Eliminates full file re-read on every `computeStats()` call. Closes #81.
- **Audit query optimization**: `queryAuditLog()` now reads the cached audit entries directly instead of creating a defensive `.slice()` copy, avoiding an O(N) allocation on every query.

### Notes for testers

- `ccli audit --follow` is the main new feature to exercise. Try it with filters: `ccli-beta audit -f --writes`, `ccli-beta audit -f --mcp`, `ccli-beta audit -f --json`.
- In one terminal run `ccli-beta audit -f`, in another run `ccli-beta set test.flog "hello"` — verify the entry appears formatted in real time.
- Ctrl+C should exit cleanly with no dangling watchers.

## [1.11.1] - 2026-04-10

Stable promotion of v1.11.1-beta.8 after successful soak. Consolidates all beta-cycle fixes below. See individual beta entries for commit-level detail.

### ⚠️ Breaking Changes

- **`codex_import` defaults to `merge:true`.** Callers that relied on replace-by-default must pass `merge:false` explicitly.
- **`codex_import` parameter renamed**: `json` → `data`, accepts either a JSON string or an object literal. `type` defaults to `'entries'`.

### Fixed

- **MCP server freeze (3 independent causes):**
  1. **Object.prototype poisoning** — telemetry entries with `__proto__`/`constructor`/`prototype` as namespace poisoned `Object.prototype` via `nsCoverage[e.ns]++`, silently breaking MCP SDK request dispatch. Dict accumulators in `computeStats` now use `Object.create(null)`. (d773c4d)
  2. **Full audit.jsonl re-read on every `loadAuditLog()` call** — added incremental tail cache; subsequent calls read only new bytes. Cache resets on shrink/rotation. (1810fc2)
  3. **Full directory scan on every `scanAndSync()` call** — added dir-mtime fast-skip; if the store directory's mtime is unchanged, the cached entry state is authoritative and per-file scanning is skipped. (b803683)
- **Numeric MCP tool params now coerce strings.** `codex_audit limit`, `codex_stale days`, `codex_get depth` use `z.coerce.number()` so MCP clients passing values as strings no longer hit validation errors. (4ef3800)
- **Validator-bypass + prototype-pollution: 7 latent bugs closed.** `setValue`, `setAlias`, `codex_copy`, `codex_rename`, and `codex_import` had inconsistent or absent key validation. See beta.0 entry for the full breakdown.
- **Interpolation `:?` and circular detection now propagate errors** instead of returning raw literals.
- **`codex_import` preview mode validates keys up-front.**
- **`codex_import type=all` (CLI) properly dispatches sections.**
- **`codex_run` no longer tagged as a redundant write.**
- **`codex_stats` namespace coverage filters noise** from failed ops, searches, and alias operations.
- **`handleError`/`printError` show underlying error message and set `exitCode = 1`.**
- **`getNestedValue` no longer walks the prototype chain** — `codex_get __proto__` returns "not found" instead of `Object.prototype`.
- **`codex_set` with invalid alias name now errors before creating the entry** (no more partial-state on bad alias).

### Changed

- **Packaging**: Beta binary installed as `ccli-beta` via `brew install seabearDEV/ccli/ccli-beta` (dash, not `@beta`).
- **Test count**: 1167 → 1226 (+59 regression tests across validator, prototype-safety, perf, and session-consistency coverage).

## [1.11.1-beta.2] - 2026-04-09

Second packaging-only respin. No source-code changes; the only difference is in `.github/workflows/release.yml` where the beta channel now writes `Formula/ccli-beta.rb` (with class `CcliBeta`) instead of `Formula/ccli@beta.rb` (with class `CcliAtBeta`).

**Why**: Homebrew's `Formulary.class_s` only handles `@<digit>`-versioned formulas (like `python@3.11`, `node@20`). It does NOT handle `@<letter>` like `@beta` — trying to load `ccli@beta.rb` errors with `Expected to find class Ccli@beta`, which isn't even a valid Ruby identifier. Both beta.0 and beta.1 wrote the un-loadable file. The dash form sidesteps brew's `class_s` entirely: `ccli-beta.rb` → `CcliBeta` via the standard separator + capitalize transform.

The release workflow also now removes the obsolete `Formula/ccli@beta.rb` from the tap repo on the first beta tag after this fix lands, so existing tap users running `brew update` stop seeing the load error.

**Install command changes**: `brew install seabearDEV/ccli/ccli-beta` (with a dash, not `@beta`). Binary is still invoked as `ccli-beta`.

## [1.11.1-beta.1] - 2026-04-09

Packaging-only respin of v1.11.1-beta.0. No source-code changes; the only difference is in `.github/workflows/release.yml` where the Homebrew formula generator now installs the beta binary as `ccli-beta` instead of `ccli`. This lets `ccli@beta` coexist on a machine with stable `ccli` (no `brew unlink` cycling required to test the beta side-by-side). Stable formula generation is unchanged — still installs as `ccli`.

After upgrading from beta.0 to beta.1, the binary is invoked as **`ccli-beta`** (not `ccli`). If you already had beta.0 installed via brew, `brew upgrade seabearDEV/ccli/ccli@beta` will replace the keg and the new symlink will be `ccli-beta`.

## [1.11.1-beta.0] - 2026-04-09

First prerelease of v1.11.1, surfaced for beta-channel testing via `brew install seabearDEV/ccli/ccli@beta` before promotion to stable. The work is exclusively bug fixes and validator hardening — no new features. Found by an end-to-end MCP flogging session against the freshly-installed v1.11.0 binary; every fix has live verification + inline regression coverage.

### ⚠️ Behavior Changes

These are bug fixes, but they change visible behavior in ways scripted callers might notice. None of the prior behaviors were documented as features — they were latent bugs surfacing as silent successes or empty responses — but flagging them anyway:

1. **Interpolation `${key:?required-message}` now throws on a missing key.** Pre-fix, the `:?` form silently returned the literal template (`${key:?required-message}`) instead of erroring. The success case (`${present:?msg}` → returns the value) was always correct; only the failure case was broken. The codex docs always claimed `:?` was a "required check" — this aligns the behavior with the docs.
2. **Interpolation circular references now throw with the full chain.** Pre-fix, a cycle like `${a → b → a}` halted at one expansion and returned the literal of the other side, with no surfaced error. Now throws `StrictInterpolationError: Circular interpolation detected: a → b → a`. Subtree-fallback callers (the "raw template if interpolation fails" pattern in `interpolateObject` and `codex_get`) explicitly re-throw `StrictInterpolationError` while still falling back for plain "key not found" errors.
3. **`codex_get __proto__` (and `constructor`, `hasOwnProperty`, `toString`, `valueOf`, `propertyIsEnumerable`, `isPrototypeOf`, `__defineGetter__`, etc.) now return "not found".** Pre-fix, `codex_get __proto__` rendered an empty subtree (because `getValue` returned `Object.prototype` and the formatter walked its enumerable own properties — none); `codex_get constructor` returned the source of the `Object` constructor function. `getNestedValue` now uses `Object.hasOwn` per hop so the prototype chain is invisible to lookups.
4. **Bad import keys now error instead of silently merging.** `codex_import` (MCP) and `ccli data import` (CLI) used to report "merged successfully" for inputs like `{"__proto__":"x"}`, `{"constructor.prototype.polluted":"x"}`, or `{".dotleading":"x"}` and persist nothing — `expandFlatKeys` and `setNestedValue` silently dropped the bad keys via `isSafeKey`. Now both apply and preview paths run the new `validateImport*` family before any save, listing every invalid key in the error.
5. **`codex_set` with `alias=__proto__` (or any invalid alias name) now errors before creating the entry.** Pre-fix, `setValue` would persist the entry, then `setAlias` would throw on the bad alias name — leaving the store in a partial state where the entry existed but the alias didn't, and the user only saw the error. The MCP `codex_set` handler now pre-validates the alias name before any writes.

### Fixed

- **Validator-bypass + prototype-pollution: 7 latent bugs closed in one wave.** End-to-end flogging found that `setValue`, `setAlias`, `codex_copy`, `codex_rename`, and `codex_import` had inconsistent or absent key validation — each entry point had its own gate (or none), and `setNestedValue` / `expandFlatKeys` silently dropped names that hit `isSafeKey`'s rejection list, producing phantom-write semantics where the response said "success" but nothing actually persisted on disk.
  - **Bug 1: `resolveKey` leaked prototype-chain values.** `merged[cleanKey] ?? cleanKey` used unsafe property lookup; for `cleanKey === "__proto__"`, `merged.__proto__` returned `Object.prototype` (truthy), so `resolveKey` returned an *object* instead of a string. The object then propagated into `setValue → setNestedValue` which crashed downstream with `TypeError: path.split is not a function`. Fix: `Object.hasOwn(merged, cleanKey)` for both the project-merged and scope-explicit lookups in `src/alias.ts`.
  - **Bug 2: `setValue` had no key validation.** The only gate was at the file-system layer inside `entryFilePath`, which ran during `save()` — by then `setNestedValue` had already silently dropped bad keys via `isSafeKey`, so the user saw "Set: foo = bar" with no actual persistence. Added an `isValidEntryKey` gate at the top of `setValue` in `src/storage.ts`. `removeValue` got the same treatment (returns `false` instead of throwing for invalid keys, so callers probing with user input get "nothing removed" rather than a crash).
  - **Bug 3: `isValidEntryKey` accepted leading-dot, trailing-dot, and non-string keys.** `.dotleading` slipped through; `expandFlatKeys` then silently normalized it to `dotleading` (because `isSafeKey('')` returned true for the empty first segment, the parent walk broke out, and the leaf got set on the result root). The store ended up with a `dotleading.json` file the read path could never find via `.dotleading`. Added explicit `key.startsWith('.') || key.endsWith('.')` checks plus a `typeof key !== 'string'` defensive guard in `src/utils/directoryStore.ts`.
  - **Bug 4: `getNestedValue` walked the prototype chain.** `obj[keys[0]]` returned inherited values for `__proto__`, `constructor`, `hasOwnProperty`, etc. Now uses `Object.hasOwn` per hop in `src/utils/objectPath.ts`. This single fix closes `codex_get __proto__`, `codex_copy dest=__proto__`'s spurious "already exists" error, and several related symptoms.
  - **Bug 5: `setAlias` accepted any string.** Both alias name and target path are now validated via `isValidEntryKey` in `src/alias.ts`. Pre-fix, `__proto__` got silently dropped on persistence (JSON serialization quirk) and the empty string persisted as `  -> target`, visible in `alias_list` as a phantom entry.
  - **Bug 6: `codex_import` (MCP and CLI) silently dropped bad keys and reported success.** Three new validators in `src/storage.ts` walk the import object via `getOwnPropertyNames` + `getOwnPropertyDescriptor` to defeat the `__proto__` getter trap. Validation runs against the *raw* input (not the post-`expandFlatKeys` form) so leading-dot normalization can't erase the evidence. Wired into both MCP `codex_import` and CLI `importData` for entries, aliases, and confirm sections — including `type=all`.
  - **Bug 7: Partial-state on `codex_set` with bad alias.** `setValue` ran first and persisted the entry, then `setAlias` threw on the invalid alias name. User saw an error but the entry was already saved. Now pre-validates the alias name in the `codex_set` MCP handler before any writes.
- **Interpolation `:?` and circular detection now propagate errors instead of returning literals.** Two related bugs in the same code path: `interpolateObject` and the `codex_get` single-key handler both wrapped `interpolate()` in `try/catch { return raw }`, swallowing every interpolation error including the load-bearing `:?` required check and the circular-reference detection. New `StrictInterpolationError` class in `src/utils/interpolate.ts` is thrown from those paths; subtree fallback re-throws it instead of catching, while still allowing plain "key not found" errors to fall back to raw so a single broken leaf doesn't fail an entire subtree get.
- **`codex_import` preview mode now validates keys.** Pre-fix, the preview branch ran through `flattenObject(expandFlatKeys(input))` which trips the `__proto__` getter trap and silently drops bad keys from the diff. Users saw a clean preview that omitted the bad keys, then got an error on apply. Both MCP and CLI preview branches now run the new `validateImport*` helpers up-front, so the preview either matches what apply would do or fails with the same error.
- **`codex_import type=all` (CLI) now properly dispatches sections.** Pre-fix, the CLI `importData` ran three top-level branches (`if entries || all`, `if aliases || all`, `if confirm || all`) all against the same `validData`, so an `--all` import file shaped `{entries:..., aliases:..., confirm:...}` got saved as entries with literal top-level keys `"entries"/"aliases"/"confirm"` AND tried to save the whole wrapper as aliases (which then failed the `hasNonStringValues` check). The MCP `codex_import` handler always split sections correctly; this brings the CLI into line. An `--all` import with no recognized sections now errors cleanly instead of silently saving the wrong shape.
- **`codex_run` no longer tagged as a redundant write.** The MCP wrapper's `redundant` flag was checked against `isWrite` (which includes `op === 'exec'`), so codex_run was always tagged redundant — the stored command never changes during a run, so before === after is trivially true. Now requires `op === 'write'`, which excludes exec ops. Audit log entries for runs are clean (no `redundant` tag, no spurious "value didn't change" diff lines).
- **`codex_stats` namespace coverage hides noise.** Three sources of phantom namespaces in the dashboard:
  - **Failed operations**: rejected validator writes (`_aliases`, `flog/`, `__proto__`, etc.) showed up as namespaces with 1 write each. The wrapper now plumbs `success` through to telemetry and `computeStats` filters on `success === false`.
  - **`codex_search` keys**: search terms (regex patterns sliced on `.`) produced phantom namespaces like `^arch\` and `flog/`. Filter on `tool === 'codex_search'`.
  - **`codex_alias_set` / `codex_alias_remove` keys**: alias names like `chk` or `flog_test_alias` were treated as entry namespaces. Filter on those tool names too.
- **`handleError` and `printError` now show the underlying error message AND set `process.exitCode = 1`.** Three CLI bugs surfaced by smoke-testing the beta build itself before tagging:
  - **`handleError` swallowed the underlying error in non-DEBUG mode** — printed only `message` (e.g. "Failed to set entry:") and threw away the error text. CLI users hit this when invalid keys produced "Failed to set entry:" with no detail; the actual reason ("Invalid store key: __proto__") was only visible with `DEBUG=true`. Both branches now show `<message>: <error>`, with the stack trace gated on DEBUG.
  - **`handleError` + `printError` returned 0 on most error paths** — scripts wrapping `ccli` couldn't distinguish success from failure. Both helpers now set `exitCode = 1`; every existing call site was already followed by a `return`/abort, so this matches intent without behavioral surprise. Affects every CLI failure path that goes through either helper (set/get/run/import/export/etc.).
  - **`showImportPreview` (CLI `data import --preview`) used the same broken top-level dispatch as the old apply path** — three branches all running against the wrapper `validData`, so an `--all` import file shaped `{entries:..., aliases:..., confirm:...}` got diffed as if the wrapper itself were the entries (showing `[add] entries.foo: bar`, `[add] aliases.alias: target`, etc.). The apply path was fixed earlier in this release; this brings preview into line so what you see in the preview matches what apply would do.
- **Test count: 1167 → 1225** (+58 regression tests). Distributed across `storage.test.ts` (validator gate + import validators + handleError format), `alias.test.ts` (setAlias validation), `objectPath.test.ts` (getNestedValue prototype safety), `interpolate.test.ts` (strict error propagation), `telemetry.test.ts` (namespace filter), `session-consistency.test.ts` (MCP-source case), and `commands.test.ts` (CLI type=all dispatch).

### Notes for testers

- `codex_import preview` now fails up-front for invalid keys; if you have automation that expected the prior "silent merge with empty diff" behavior, that automation needs to handle the new error response.
- The session ID unification fix (PR #67 in v1.11.0) was correct in source but was masked in production by stale long-running MCP server processes that predated the fix. This release adds an MCP-source case to `session-consistency.test.ts` so the gap is no longer in test coverage. If you saw mismatched session IDs in your `audit.jsonl` vs `telemetry.jsonl` after upgrading to v1.11.0, restart your MCP server.
- `codex_get __proto__` returning "not found" is the correct behavior, but if anything in your tooling was scraping the prior empty-subtree response, it'll now see an error response.
- The `flog.*` namespace and `dotleading` orphans seen in `codex_stats` from v1.11.0 testing are historical telemetry — they're stuck in `~/.codexcli/telemetry.jsonl` until you reset the log. New entries from this beta will not pollute the dashboard.

## [1.11.0] - 2026-04-08

### ⚠️ Breaking Changes

Three breaking items in v1.11. Each is small individually; review before upgrading if you script against the CLI.

1. **`withFileLock` fails closed in production.** Lock acquisition failures now throw instead of silently running the closure unlocked. All three production call sites (`directoryStore.save()`, `migrateFileToDirectory()`, `saveJsonSorted()`) were audited and confirmed to have a guaranteed-existing parent directory before invoking `withFileLock`, so the new throw never fires in normal operation. Set `CODEX_DISABLE_LOCKING=1` to restore the pre-v1.11 silent fallback (test-only escape hatch).
2. **`--raw` / `-r` on `get` and `context` removed entirely.** Was a deprecated alias for `--plain` since v1.9.1. Migration: replace any scripted use of `ccli get foo --raw` or `ccli context --raw` with `--plain` (or the new `-p` short). The deprecation warning has been live for two minor versions.
3. **`stats --detailed` and `audit --detailed` moved from `-d` to `-D`.** Frees lowercase `-d` to mean `--decrypt` unambiguously across all read commands (`get`, `run`, `edit`). Mirrors the `-G/-A/-P` capital-letter convention for "broadeners". Anyone passing `-d` to `ccli stats` or `ccli audit` will get a usage error.

### Added

- **`-p` short for `--plain`** on `get` and `context` (closes the original short-flag-audit trigger from `context.shortFlagAudit`). Closes [#62](https://github.com/seabearDEV/codexCLI/issues/62).
- **`-j` short for `--json` on `stats`** — every other JSON-emitting command already had `-j`; `stats` was the lone exception. Pure consistency fix.
- **`CODEX_DATA_DIR` validation, provenance, and documentation** — the env var has always been honored by `getDataDirectory()`, but was undocumented, unvalidated, and invisible. Closes [#63](https://github.com/seabearDEV/codexCLI/issues/63).
  - **Validation**: `CODEX_DATA_DIR` must be an absolute path. Relative values (`./mydata`, etc.) now throw with a clear error rather than silently resolving against `process.cwd()`. Empty strings are treated as unset.
  - **Provenance**: `ccli info` annotates the `Data` line with `(CODEX_DATA_DIR)` when the env var is set, so users can verify their override at a glance.
  - **Writability warning**: if the resolved data directory exists but isn't writable, a one-time warning fires to stderr on first `getDataDirectory()` call.
  - **Docs**: new `## Environment Variables` section in the README listing every `CODEX_*` variable with purpose, default, and notes.
- **`clearDataDirectoryCache()`** in `src/utils/paths.ts` — resets the module-level cache and one-shot flags so a subsequent `getDataDirectory()` call re-reads `CODEX_DATA_DIR`. Mirrors `clearProjectFileCache()`. Primarily for tests.
- **`isDataDirectoryFromEnv()`** in `src/utils/paths.ts` — small predicate so `ccli info` (and tests) can label the data path with its source.
- **`CODEX_DISABLE_LOCKING=1` env var** — test-only opt-out that restores the pre-v1.11 silent-fallback behavior of `withFileLock`. Documented in the README env-var section.
- **`_README.md` hand-edit warning sidecar** — file-per-entry layout's big UX win is that per-entry files are browsable in a file manager, but that also invites developers to tweak them directly (which desyncs per-entry metadata and breaks staleness signals — see `conventions.editSurface`). The store now seeds a `_README.md` on first `save()` and during migration with an in-context nudge pointing at the supported edit paths. Idempotent: a user-customized `_README.md` is never overwritten.
- **Release checklist** at `docs/release-checklist.md` — captures the manual smoke steps for the v1.11 breaking changes plus a reusable per-release template.

### Changed

- **Short-flag namespace audit** — first comprehensive pass at the short-flag space since v1.0. Three flag moves, one orphan adoption, one consistency fix. See the Breaking Changes section for the `-d` → `-D` move on `stats`/`audit`. The other two changes are strictly additive (`-p` for `--plain`, `-j` for `stats --json`). Closes [#62](https://github.com/seabearDEV/codexCLI/issues/62).
- **`GetOptions.raw` field renamed to `plain`** in `src/types.ts` and `ContextOptions.raw` → `plain` in `src/commands/context.ts`. Internal API change; downstream consumers in `src/commands/entries.ts`, `src/commands/context.ts`, and `src/formatting.ts` (`displayTree` / `formatTree`) updated to match.
- **`loadConfig()` returns defensive shallow copies of the cached `Config`** — same hazard PR #58 fixed for sidecar caches in `directoryStore.ts`, found during the defensive shallow-cache audit. `setConfigSetting()` calls `loadConfig()`, mutates the result in place, then calls `saveConfig()` with the mutated reference; under the previous shared-reference behavior, the in-memory cache would be polluted by those mutations between the write and the next mtime-triggered re-read. **All three return paths** (cached, freshly-parsed, ENOENT/error fallback) now return copies; `saveConfig()` also stores a copy in the cache for defense in depth.
- **File-per-entry store: sidecar mtime tracking** — `_aliases.json` and `_confirm.json` were re-read and JSON-parsed on every `scanAndSync()`, even when nothing had changed. They now go through the same mtime-cached path as entry files: a stat-first refresh skips the re-read when mtime matches. Missing sidecars cache as an `-1` sentinel so they're detected the moment they appear on disk. `load()` now returns defensive shallow copies of the cached sidecar maps so callers that mutate-then-save (`setAlias` and friends) can't accidentally pollute the cache.
- **Legacy `-a` flags on `get`/`rename`/`remove` are now hidden from `--help`** — these are undocumented entry points to the alias-subcommand functionality (`ccli get -a` ≡ `ccli alias list`, etc.). They still work for back-compat but no longer appear in `--help` output. The canonical paths are the `alias` subcommands. (`set -a` and `find -a` are documented and remain visible — see `arch.cli` codex entry for the rationale.)

### Removed

- **`--raw` / `-r` on `get` and `context`** — see Breaking Changes #2. Closes [#62](https://github.com/seabearDEV/codexCLI/issues/62).

### Fixed

- **Telemetry consistency: shared session ID between audit and telemetry, accurate CLI `responseSize` measurement** — three related logging bugs that broke cross-log analysis and undercounted CLI traffic in `codex_stats`. Found by inspection of live `~/.codexcli/audit.jsonl` and `telemetry.jsonl`.
  - **Bug 1 — independent session IDs**: `src/utils/audit.ts` and `src/utils/telemetry.ts` each generated their own random `sessionId` at module-load time. Same operation written to both files would have different `session` values, breaking any analysis that joined the two logs by session. Fix: extracted a single shared `sessionId` source into `src/utils/session.ts`; both audit and telemetry now import `getSessionId()` from there. `telemetry.ts` re-exports the helper for backward-compat with the existing `MissPathTracker` consumer.
  - **Bug 2 — CLI reads silently logged `responseSize: undefined`**: the CLI wrapper at `src/utils/instrumentation.ts:142` computed `responseSize` from the `after` value, which is only set for writes. Every CLI read recorded `responseSize: undefined`, so the `codex_stats` "data served" / delivery-cost metric only counted MCP traffic. Token-savings calculations were overstated for CLI-heavy users because the delivery cost (subtracted from gross savings) was undercounted. Fix: new `src/utils/responseMeasure.ts` state machine. The CLI wrapper monkey-patches `process.stdout.write` to count bytes via `addResponseBytes()` while a measurement is active; `withPager` calls `addResponseBytes()` directly when flushing to a spawned pager (the only path that bypasses the wrapper's `stdout.write` hook).
  - **Inconsistency 3 — `responseSize` semantic mismatch between CLI and MCP writes**: MCP wrote the actual response-text size; CLI wrote the after-value size. Different concepts behind the same field name. Fixed automatically by Bug 2's fix — both now measure "bytes the user actually received" (stdout output for CLI, response payload for MCP).
  - **Tests**: 13 new test cases. New `responseMeasure.test.ts` (7 tests, state machine basics + edge cases). New `session-consistency.test.ts` (3 tests, regression coverage for Bug 1 — `logAudit` and `logToolCall` produce matching `session` fields). 3 new integration tests in `entries-advanced.test.ts` exercising the wrapper end-to-end via `execSync` (CLI read records non-zero `responseSize`, CLI write records `responseSize` matching the printed confirmation, audit + telemetry sessions match for the same op).
- **File-per-entry store: torn reads during concurrent writes** — `load()` could observe a partially-committed `save()` when another process was mid-write (some entries updated, others not), with no way to detect it. The store now uses a seqlock-style commit epoch in a new `_epoch.json` sidecar: even values mean "stable," odd means "writer mid-commit." `save()` bumps the epoch to odd before touching any files and to the next even value after all writes complete, both under the existing directory lock. `load()` snapshots the epoch before and after its scan and retries (bounded to 3 attempts with 1–4 ms backoff) if it sees a mismatch or an odd "before" value. Missing or bogus `_epoch.json` reads as 0, so legacy directories and fresh installs transition cleanly through the first save.
- **File-per-entry store: migration race on pristine installs** — `migrateFileToDirectory` ran without a lock. Two processes starting simultaneously on a pristine install could both enter the migration path and race. The migration now runs inside `withFileLock(newDirPath, …)`, reusing the same lock key as the steady-state store, so migrations and normal saves are mutually exclusive. The loser waits, observes the new directory, and returns `already-present`. Migration also seeds `_epoch.json` at 0 inside its tmp directory before the atomic rename, so readers see a coherent epoch from the instant the store directory exists.
- **`withFileLock` fails closed in production** — see Breaking Changes #1. Closes [#61](https://github.com/seabearDEV/codexCLI/issues/61).

## [1.10.0] - 2026-04-07

### Changed

- **File-per-entry store layout** — `.codexcli.json` (project) and `~/.codexcli/data.json` (global) are replaced by a `.codexcli/` directory (project) and `~/.codexcli/store/` directory (global). Each entry lives in its own file as `<dotted-key>.json` with a `{value, meta: {created, updated}}` wrapper. Store-level state lives in sidecar files `_aliases.json` and `_confirm.json`. Automatic, idempotent migration runs on first access after upgrade; old files are renamed to `.backup`. No user-visible CLI or MCP changes — the in-memory shape returned by every store-layer function is identical. Closes [#54](https://github.com/seabearDEV/codexCLI/issues/54).
  - **Why**: the old single-file layout produced merge conflicts for multi-dev projects whenever two developers added different entries on parallel branches — both writes touched the same JSON region and git textual merge fought them. Per-entry files eliminate that entire class of conflicts: git merges the directory file-by-file, so different-key concurrent edits no longer conflict at all, and same-key edits (the rare case where you actually want a human looking) remain visible in the diff.
  - **`meta.created` from day one** — every entry wrapper gets both `meta.created` (set on first write, preserved across updates) and `meta.updated` (bumped on every write). Migrated entries preserve the legacy `_meta[key]` timestamp as both fields; entries that had no legacy timestamp migrate as `[untracked]` (no `meta` block) so `ccli stale` continues to surface them accurately.
  - **Hand-editing is unsupported** — the wrapper format assumes only the CLI, MCP tools, or a future UI touch the files. Direct edits desync per-entry metadata (staleness, future provenance fields) and break the wrapper contract. Documented as `conventions.editSurface` in the codex.
  - **Dirty-tracking save()** — only files whose wrapper changed are rewritten, so single-entry updates touch exactly one file instead of rewriting all N.
  - **Bulk-op atomicity** — `reset --entries` and `import --replace` build the new state in a sibling `.codexcli.tmp/` directory and swap atomically via double-rename; failure mid-swap leaves the old state intact and is self-cleaned on next startup.
  - **`autoBackup`** now recursively copies the new store directory via `fs.cpSync`, plus any lingering legacy files as fallback.
  - **`ccli init`** creates a `.codexcli/` directory (not a file) and seeds empty `_aliases.json` / `_confirm.json` sidecars. `ccli init --remove` and `ccli project --remove` use `fs.rmSync` which handles both the new directory and legacy file uniformly.

### Added

- **`findProjectStoreDir()`** in `src/utils/paths.ts` — purpose-built resolver that walks up looking for a `.codexcli/` directory specifically, used by store internals. `findProjectFile()` remains as the general-purpose "does a project exist, where is it?" query and now recognizes both the new directory and the legacy file, preferring the directory when both exist.
- **`getGlobalStoreDirPath()`** in `src/utils/paths.ts` — returns `~/.codexcli/store/`, the v1.10.0 global store location.
- **Design decision entries in the codex** — `arch.storeLayout` captures the decision and rationale; `conventions.editSurface` codifies the "CLI / MCP / future UI only" rule. Future sessions inherit both without relitigating.

### Removed

- **`createScopedStore` factory** in `src/store.ts` — replaced entirely by `createDirectoryStore` in `src/utils/directoryStore.ts`. Public API (`loadEntries`, `saveEntries`, `loadMeta`, etc.) is unchanged; only the private implementation behind it.
- **`ScopedStore.prime()`** — removed from the interface and implementation. It was a no-op carried forward from the legacy migration cache; the new migration path writes the directory directly and does not need it.

## [1.9.2] - 2026-04-07

### Fixed

- **MCP scope fallback was silent** — when no `.codexcli.json` could be resolved (client doesn't advertise `roots` and `CODEX_PROJECT` isn't pinned), `codex_set` with no explicit `scope` would silently fall through to the global store, so project-specific writes landed in the user's global store with no indication. `codex_context` now leads with `[project: <path>]` or a `[project: NONE — ...]` banner so agents know up-front where writes will land. `codex_set` now appends `Wrote to: project|global` on every write, plus a remediation hint (`pin CODEX_PROJECT or pass scope:"project" explicitly`) when an unscoped write fell through to global. Both changes are additive — no schema changes.

## [1.9.1] - 2026-04-07

### Added

- **Interpolation backslash escape** — `\${key}` and `\$(key)` now emit literal `${key}` / `$(key)` with the backslash consumed. Prevents stored documentation or examples containing interpolation syntax from triggering resolution errors on read.
- **`--plain` flag on `get` and `context`** — replaces the misleadingly-named `--raw`, which implied "no processing" when its actual behavior was "no colors". `-r`/`--raw` is kept as a hidden, deprecated alias and prints a one-line deprecation warning. Closes [#40](https://github.com/seabearDEV/codexCLI/issues/40).
- **`CODEX_PROJECT` env var** — explicit override for the project file location. Accepts a path to a `.codexcli.json` file or its containing directory. Fails closed if the path doesn't exist (no silent walk-up to a different project), so it's safe to pin in `.claude.json` MCP blocks.
- **MCP client roots support** — the MCP server now calls `roots/list` after the initialize handshake and uses the first advertised root as the project file search start. Best-effort and silent for clients that don't implement roots.

### Fixed

- **MCP server bound to the wrong project** — `findProjectFile()` walked up from `process.cwd()`, which silently bound the server to whichever `.codexcli.json` lived above its inherited cwd. The new resolution order is: `CODEX_NO_PROJECT` → `CODEX_PROJECT` → `setProjectRootOverride()` (set from MCP roots and from launcher hints) → `process.cwd()` walk-up. The pre-existing `CODEX_PROJECT_DIR` and `--cwd` launcher hints still work but now apply via the override (no `process.chdir`) and work whether the server is run as a binary or imported.
- **`arch.interpolation` codex entry** — was self-poisoned by its own `${key}` examples, causing `"key" not found` errors on read. Rewritten to use prose descriptions. Also corrected the claim that `--raw` skips interpolation (it's `--source`).

### Maintenance

- **Cleared pre-existing lint backlog** — fixed 6 ESLint errors that had accumulated since v1.9.0, so `npm run lint` (and the `commands.check` alias) is green again. No behavior changes: `prefer-nullish-coalescing`, `prefer-regexp-exec`, `no-floating-promises` (all targets are `sync=true` and resolve immediately, marked `void`), and `no-unnecessary-type-assertion`.

## [1.9.0] - 2026-04-06

### Added

- **Net token savings** — `ccli stats` and `codex_stats` now report delivery cost (tokens consumed by cache hits) and net savings (gross exploration avoided minus delivery cost). Encourages lean, high-signal knowledge bases.
- **Miss-path tracking** — MCP server tracks exploration cost when `codex_get`/`codex_search` misses. Opens a "miss window" that records subsequent tool calls until the agent finds the answer (writeback), moves on, or times out. Stored in `~/.codexcli/miss-paths.jsonl`.
- **Self-calibrating exploration costs** — static per-namespace cost multipliers are replaced with observed medians once 5+ writeback miss-path samples exist. `--detailed` stats show `[observed, n=N]` vs `[static]` per namespace. Calibration status summary in detailed output.
- **`MissWindowTracker` class** — pure state machine in `src/utils/telemetry.ts` with no I/O, fully testable. Handles window lifecycle: open on miss, accumulate on subsequent calls, close on writeback/moved_on/timeout.
- **`miss-paths` reset type** — `ccli reset miss-paths` and `codex_reset type:"miss-paths"` to clear the miss-path log.
- **30 new tests** — `miss-path.test.ts` (MissWindowTracker lifecycle, persistence roundtrip, calibration thresholds), extended `telemetry-advanced.test.ts` (net savings, calibration, backward compat).

### Fixed

- **MCP telemetry missing `project` field** — `logToolCall()` now self-resolves the project directory via `findProjectFile()`, matching `logAudit()`'s behavior. Previously relied on the caller to pass it, which was inconsistent.
- **Fuzz test timeout** — encrypt/decrypt round-trip test (50 trials) now has a 15s timeout instead of the default 5s.
- **MCP test mocks** — `mcp-server.test.ts` and `mcp-advanced.test.ts` mocks updated for new telemetry exports (`MissWindowTracker`, `appendMissPath`, `getSessionId`, `extractNamespace`).

### Changed

- **Stats display updated** — "Est. tokens saved" line now shows "exploration avoided" instead of "agent tool calls avoided". Delivery cost and net savings lines added below. Per-namespace breakdown includes calibration tags.
- **Token savings documentation** — `docs/token-savings.md` rewritten with miss-path calibration methodology, net savings explanation, updated diagrams and worked example.
- **LLM instructions** — `codex_stats` description updated to mention net savings, delivery cost, and calibration.

## [1.8.0] - 2026-04-06

### Added

- **`alias` subcommand group** — `alias set <name> <path>`, `alias remove <name>`, `alias list`, `alias rename <old> <new>`. Dedicated alias management replacing scattered `-a` flags.
- **`confirm` subcommand group** — `confirm set <key>`, `confirm remove <key>`, `confirm list`. Dedicated confirmation management replacing `set --confirm/--no-confirm`.
- **`context` command** — CLI equivalent of MCP `codex_context` with `--tier` filtering (essential, standard, full), `--json`, `--raw`.
- **`info` top-level command** — promoted from `config info`. Shows version, entry counts, storage paths.
- **`search` hidden alias** — `ccli search` works as an alias for `ccli find`, matching MCP `codex_search` naming.
- **Enhanced `ccli init`** — codebase scanner with 6 composable detectors (project, commands, files, deps, conventions, context) and ~50-entry known-deps lookup table. Generates `CLAUDE.md` with AI agent behavioral directives. Seeds `conventions.persistence` (three-file balance rule) and `context.initialized` (agent-driven analysis marker). Flags: `--no-scan`, `--no-claude`, `--force`, `--dry-run`.
- **Agent-driven first-session analysis** — LLM instructions and CLAUDE.md template include FIRST SESSION guidance. Agents detect fresh scaffold via `context.initialized` marker and automatically perform deep codebase analysis (populate `arch.*`, `context.*`, enriched `files.*`).
- **Centralized CLI instrumentation** — `withCliInstrumentation()` wrapper in `src/utils/instrumentation.ts`. All 22 CLI commands now have full telemetry + audit logging with parity to the MCP server wrapper.
- **Shared instrumentation helpers** — `SKIP_AUDIT`, `BULK_OPS`, `captureValue` extracted from MCP server and shared between CLI and MCP wrappers.
- **Knowledge Flywheel** section in README — explains how the knowledge base compounds across sessions and agents.
- **68 new tests** — `scan.test.ts` (44), `claude-md.test.ts` (11), `init.test.ts` (13), `context.test.ts` (6), `cli-restructure.test.ts` (19).

### Changed

- **CLI audit parity** — previously untracked commands now fully instrumented: `run`, `edit`, `alias list`, `alias rename`, `confirm set/remove/list`, `context`, `lint`, `config set/get`, `export`, `import`, `reset`, `init`.
- **`scaffoldProject()` refactored** — inline manifest parsing replaced with `scanCodebase()` from `src/commands/scan.ts`.
- **`filterEntriesByTier` extracted** — moved from `mcp-server.ts` to `src/commands/context.ts`, shared between MCP and CLI.
- **Help text updated** — new commands, subcommands, updated `find` description, completions table.
- **`init` description updated** — from "Create project-scoped .codexcli.json" to "Initialize project (.codexcli.json + CLAUDE.md)".

### Deprecated

- `get -a` — use `alias list` instead (prints notice, still works)
- `remove -a` — use `alias remove` instead
- `rename -a` — use `alias rename` instead
- `init --scaffold` — scanning is now the default (use `--no-scan` to skip)
- `data projectfile` — use `init` instead

## [1.7.0] - 2026-04-06

### Added

- **Staleness awareness in context/get** — `codex_context` and `codex_get` append `[untracked]` / `[Nd]` age tags to stale entries. CLI `get` prints yellow warning for stale entries.
- **Exploration-weighted token savings** — `codex_stats` estimates tokens saved per namespace using weighted exploration cost multipliers. Bootstrap estimation based on response size and entry count. Per-namespace breakdown in `--detailed` output.
- **`EXPLORATION_COST` map** — exported from telemetry.ts for transparency. Documents estimated exploration cost per namespace (files: 2000, arch: 3000, commands: 1000, etc.).
- **Comprehensive test suite expansion** — 633 → 1048 tests across 46 files. Includes concurrency stress tests, MCP integration with real I/O, property-based fuzz tests, store/storage layer tests, telemetry boundary cases.

## [1.6.0] - 2026-04-06

### Added

- **CLI audit enrichment** — CLI entries now include `duration`, `responseSize`, `hit`/`miss`, `redundant`, and `entryCount` metrics. `cclid audit --detailed` shows per-entry metrics for both CLI and MCP entries.
- **CLI read audit entries** — `get`, `find`/`search`, and `stale` commands now create audit entries with hit/miss tracking and entry counts.
- **Token savings estimate** — `codex_stats` and `cclid stats` now show estimated tokens saved via cache hits and bootstrap context reuse (~4 bytes/token).
- **Per-agent breakdown** — `CODEX_AGENT_NAME` is tracked in telemetry. `--detailed` stats show per-agent call/read/write counts.
- **Sync CLI logging** — `logAudit` and `logToolCall` accept `sync` flag for reliable CLI writes that survive process exit.
- **11 new computeStats tests** — hit rate, redundant rate, session duration, response bytes, trends, token savings, agent breakdown, edge cases.
- **2 new sync write tests** — verify `appendFileSync` path for CLI audit and telemetry.
- **`searchEntries` returns match counts** — enables hit/miss and entryCount tracking for search audit entries.

### Fixed

- **CLI audit/telemetry lost on process exit** — CLI used async `appendFile` but the process exited before callbacks fired. Now uses `appendFileSync` for all CLI calls.
- **Batch `set --global` wrote to wrong scope** — batch mode did not forward `options.global` to `setEntry`. Entries went to project scope instead of global.
- **Redundant writes marked as failures** — `success` check required `before !== after`, so same-value writes appeared as failures. Now uses `exitCode`-based success with separate `redundant` flag.
- **Batch set missing `redundant` flag** — only single-key set tracked redundancy. Batch path now detects and flags redundant writes.

## [1.5.1] - 2026-04-06

### Added

- **Two-step MCP confirmation** — `codex_run` for `--confirm` entries returns a one-time `confirm_token` (5min TTL) on first call. Pass token back to execute. `force:true` and `dry:true` bypass.
- **Redundant write detection** — MCP audit entries now flag writes where before/after values are identical.

## [1.5.0] - 2026-04-06

### Added

- **Enriched audit/telemetry metrics** — `duration`, `responseSize`, `requestSize`, `hit`/`miss`, `tier`, `entryCount`, `redundant` fields in MCP audit entries.
- **`--detailed` flag** — `codex_audit` and `cclid audit` show per-entry metrics when `--detailed` is passed.
- **Token-efficiency section in stats** — hit rate, redundant write rate, response bytes, avg latency.
- **`--hits`, `--misses`, `--redundant` audit filters** — query audit log by cache effectiveness.

### Fixed

- **Telemetry race condition** — concurrent MCP calls could interleave JSONL writes. Added pending-write tracking.

## [1.4.2] - 2026-04-06

### Fixed

- **Regex injection in search** — code scanning alert resolved for user-supplied regex patterns.
- **SECURITY.md** — added vulnerability reporting policy.
- **Schema guide** — documented recommended namespaces and prefer-MCP guidance.

## [1.4.1] - 2026-04-06

### Changed

- **Agent-agnostic optimizations** — enriched MCP tool descriptions, tier guidance, deduped arch/files entries.
- **Test isolation** — `CODEX_DATA_DIR` redirects audit/telemetry to temp dir during tests.
- **`conventions.persistence`** — clear lanes for `.codexcli.json`, `CLAUDE.md`, `MEMORY.md`.

## [1.4.0] - 2026-04-06

### Added

- **Tiered `codex_context`** — `essential`, `standard` (default, excludes `arch.*`), `full` tiers to control context size.
- **`files.*` namespace** — key file paths and their roles stored in project data.
- **CLAUDE.md overhaul** — bootstrap instructions, prefer-MCP guidance, write-back reminders.

### Changed

- **Data cleanup** — removed duplicate arch/files entries, enriched tool descriptions.

## [1.3.0] - 2026-04-05

### Added

- **Audit UI redesign** — `cclid audit` with before/after diffs, collapsed dates, color-coded status.
- **Source filters** — `--mcp` and `--cli` flags to filter audit entries by source.
- **Log reset support** — `cclid data reset logs` to clear audit and telemetry logs.

### Fixed

- **DRY cleanup** — extracted `parsePeriodDays`, shared log paths, unified audit filtering.

## [1.2.1] - 2026-04-04

### Fixed

- **75 lint errors resolved** — auto-fixed redundant type constituents, switched to nullish coalescing where safe, added `void` to fire-and-forget telemetry/audit promises, suppressed unavoidable `any` in dynamic MCP tool wrapper.
- **Prototype pollution in `deepMerge()`** — added `isSafeKey()` guard to block `__proto__`, `constructor`, and `prototype` keys during JSON import merges.
- **Audit/telemetry log file permissions** — explicit `0o600` mode on `appendFile` so logs are created owner-readable only.
- **Predictable temp file names in edit** — replaced `Date.now()` naming with `fs.mkdtempSync()` for secure temp directory creation.
- **Encrypted values in audit params** — `sanitizeParams()` now masks encrypted values as `[encrypted]` in addition to redacting passwords.
- **Test data removed from `.codexcli.json`** — cleaned leaked `test.*` and `search.test.*` entries from project data file.

## [1.2.0] - 2026-04-04

### Added

- **Audit log** — full mutation tracking at `~/.codexcli/audit.jsonl`. Captures before/after values, success/fail, scope, agent identity, and sanitized params for every write operation. Encrypted values masked, passwords redacted.
- **`codex_audit` MCP tool** — query the audit log with key filter, time period, writes-only, and limit.
- **`ccli audit [key]` CLI command** — browse audit entries with diff-style before/after display. Supports `--period`, `--writes`, `--json`, `--limit`.
- **Scope tracking in telemetry** — telemetry now tracks scope as `project`, `global`, or `unscoped` for unresolved/auto cases. Stats display shows scope breakdown.
- **`--agent` flag** on `ccli mcp-server` — sets `CODEX_AGENT_NAME` for audit attribution. Also readable via env var.

### Fixed

- **`codex_alias_remove` scope bug** (#36) — MCP handler now uses `removeAlias()` which correctly falls through project → global, instead of manual merged-map delete that silently succeeded on the wrong scope.
- **`codex_stale` and `codex_lint` classification** — now correctly classified as read ops instead of meta.

### Changed

- **Unified CLI + MCP telemetry** — CLI commands now log to telemetry alongside MCP calls. Stats display separates MCP sessions from CLI calls.
- **`.codexcli.json` overhauled** — tightened entries, removed redundant `files.*` namespace, added `project.vision`, `project.install`, `context.devWorkflow`, full `_meta` timestamps.

## [0.8.0] - 2026-04-02

### Added

- **`codex_context` MCP tool** — returns a compact flat summary of all stored project knowledge in one call. Designed for AI agents to bootstrap context at session start.
- **`CODEX_PROJECT_DIR` environment variable** — alternative to `--cwd` for telling the MCP server where the project root is.
- **Recommended schema** — documented namespace conventions (`project.*`, `commands.*`, `arch.*`, `conventions.*`, `context.*`, `files.*`, `deps.*`) for organizing project knowledge.
- **AI agent workflow** — LLM instructions rewritten to guide agents on bootstrapping from stored context, recording discoveries, and maintaining the knowledge base.
- CodexCLI's own `.codexcli.json` populated with real project data as a living example.

## [0.7.0] - 2026-04-02

### Added

- **`ccli init`** — top-level command to create/remove project-scoped `.codexcli.json` (replaces `ccli data projectfile`).
- **`--all` / `-A` flag on `get`** — shows entries from both project and global scopes with section headers.
- MCP `codex_get`: `all` parameter for listing both scopes.

### Changed

- **`ccli get` now shows project entries only** when inside a project directory. Previously showed merged project + global entries with `[P]` markers. Use `-G` for global only, `-A` for both.
- Single-key lookups (`ccli get specific.key`) still fall through project → global transparently.
- `ccli data projectfile` is now a hidden alias for `ccli init`.
- Removed `[P]` prefix markers from listing output.

## [0.6.1] - 2026-04-02

### Added

- **`mcp-server --cwd <dir>`** — set the working directory for the MCP server so it detects project-scoped `.codexcli.json` files. Pass this when registering the server (e.g., `claude mcp add codexcli -- ccli mcp-server --cwd /path/to/project`).
- Updated default LLM instructions to guide AI agents on using project vs. global scope.

## [0.6.0] - 2026-04-02

### Added

- **Project-scoped data** — `ccli data projectfile` creates a `.codexcli.json` in the current directory. Project entries take precedence on reads, with automatic fallthrough to global data. Use `ccli data projectfile --remove` to delete.
- **`--global` / `-G` flag** on `set`, `get`, `run`, `find`, `copy`, `edit`, `rename`, `remove` — explicitly target the global data store when a project file exists.
- **`--global` / `-G` and `--project` / `-P` flags** on `data export`, `data import`, `data reset` — scope data management operations to a specific store.
- **MCP `scope` parameter** — all data-touching MCP tools (`codex_set`, `codex_get`, `codex_remove`, `codex_copy`, `codex_search`, `codex_run`, `codex_alias_*`, `codex_export`, `codex_import`, `codex_reset`) accept optional `scope: "project" | "global"`.
- Tab completion for `data projectfile` subcommand and `--global` / `-G` flags on all data commands.
- `config info` now shows project file path (or "none") alongside the unified data file path.

### Changed

- **Unified data file** — entries, aliases, and confirm metadata are now stored in a single `data.json` (format: `{ entries, aliases, confirm }`). Existing separate files (`entries.json`, `aliases.json`, `confirm.json`) are auto-migrated on first access and backed up as `.backup`.
- `config info` now shows a single "Data" path instead of separate Entries/Aliases/Confirm paths.

## [0.5.1] - 2026-03-24

### Added

- **MCP server LLM instructions** — the MCP server now sends instructions to connected AI agents on initialization, guiding default behavior (e.g., prefer reads over writes). Built-in defaults work out of the box; users can override by setting `system.llm.instructions`.

## [0.5.0] - 2026-03-24

### Added

- **`--depth` / `-k <n>` flag on `get`** — limit key depth for progressive browsing (e.g., `-k 1` for top-level namespaces, `-k 2` for two levels). Works in both flat and tree modes.
- MCP `codex_get` tool: added `depth` parameter for depth-limited key listing

### Changed

- **`get` default output is now keys-only** — `ccli get` now lists keys without values, reducing noise as the data store grows. Use `-v` / `--values` to include values. Leaf values (e.g., `ccli get server.ip`) always show their value.
- MCP `codex_get` tool: added `values` parameter (default `false`; leaf values always include their value)

### Fixed

- Prototype-polluting function in nested object helpers (code scanning alerts #1 and #2)

### Dependencies

- Bump hono from 4.12.0 to 4.12.7
- Bump @hono/node-server from 1.19.9 to 1.19.10
- Bump express-rate-limit from 8.2.1 to 8.3.0
- Bump flatted from 3.3.3 to 3.4.2
- Bump minimatch from 10.2.2 to 10.2.4
- Bump rollup from 4.57.1 to 4.59.0

## [0.3.0] - 2026-02-23

### Added

- **Exec interpolation `$(key)`** — reference a stored command with `$(key)` and its stdout is substituted at read time. Works in `get`, `run`, and tree display. Results are cached per interpolation pass so the same command only executes once.
  - Supports recursion: stored commands can themselves contain `${key}` or `$(key)` references
  - Circular reference detection across `${}` and `$()` boundaries
  - 10-second timeout per command execution
  - `--source` / `-s` shows the raw `$(key)` syntax without executing
- Tab completion for `:` composition in `run` / `r` — e.g. `ccli r cd:paths.<TAB>` completes the segment after `:`
- Namespace prefixes in `get` / `g` tab completion — `ccli g paths<TAB>` now includes `paths` as a candidate so zsh stops at the namespace boundary instead of forcing `paths.`

### Fixed

- Zsh completion script: colons in completion values (from `:` composition) no longer break `_describe` parsing
- Bash completion script: colons no longer cause word splitting issues (removed `:` from `COMP_WORDBREAKS`)

## [0.2.1] - 2026-02-23

### Added

- `copy` command (alias `cp`) — copy an entry or subtree to a new key, with `--force` to skip confirmation
- `--capture` / `-c` flag on `run` — capture stdout for piping instead of inheriting stdio
- `--preview` / `-p` flag on `data import` — show a diff of add/modify/remove changes without modifying data
- Batch set with `key=val` pairs — e.g. `ccli set a=1 b=2 c=3`
- MCP `codex_copy` tool — copy entries via MCP with optional `force` to overwrite
- MCP `codex_import`: `preview` parameter to return diff text without importing
- MCP `codex_run`: `capture` parameter for API consistency (MCP already captures output)
- `--version` / `-V` now shown in main help under global options

### Changed

- Main help (`ccli --help`) now shows only commands, subcommands, and global options; per-command options moved to `<command> --help` submenus
- `set` command description updated to reflect batch mode support

### Fixed

- Nested subcommand `--help` routing — e.g. `ccli data import --help` now correctly shows import options instead of falling through to root help
- `edit` was missing from the tab-completion commands list

## [0.2.0] - 2026-02-21

### Added

- `edit` command (alias `e`) — open an entry's value in `$EDITOR` / `$VISUAL` with `--decrypt` support
- `--json` / `-j` flag on `get` and `find` for machine-readable JSON output
- Stdin piping for `set` — read value from stdin when piped (`echo "val" | ccli set key`)
- `confirm` as a standalone type for `data export`, `data import`, and `data reset`
- Advisory file locking (`fileLock.ts`) — all writes are lock-protected with stale-lock detection
- Auto-backup before destructive operations (`data reset`, non-merge `data import`) in `~/.codexcli/.backups/`
- MCP `codex_set`: `encrypt` and `password` parameters for encrypted storage
- MCP `codex_get`: `decrypt` and `password` parameters for encrypted retrieval
- MCP `codex_run`: `force` parameter to skip confirm check on protected entries
- MCP `codex_export`, `codex_import`, `codex_reset`: support for `confirm` data type
- Windows clipboard support via `clip` command
- `dev:watch` npm script — runs `tsc --watch` for automatic recompilation during development
- `lint` npm script with ESLint and `typescript-eslint` (type-checked + stylistic rulesets)

### Removed

- `start` npm script — redundant with `cclid`
- `dev` npm script — broken with path aliases and redundant with `cclid`
- `prepublish` npm script — not used (SEA distribution)

### Fixed

- `showExamples()` referenced non-existent flags `-k`, `-v`, `-e` — now uses valid flags
- `showHelp()` config signature and subcommands were incorrect — now shows `<subcommand>` with correct list
- `displayAliases` empty-state message referenced deleted command — now shows `set <key> <value> -a <alias>`
- `data export all -o <file>` overwrote the same file three times — filenames now suffixed with type
- MCP `codex_run` ignored `confirm` metadata — now checks confirm before executing
- Data files used default permissions (0644) — now use 0600; directories use 0700

## [0.1.0] - 2026-02-20

### Added

- Hierarchical data storage with dot notation paths
- Command runner with confirmation prompts and dry-run support
- Rich output formatting with color-coded output and tree visualization
- Alias system for frequently accessed paths
- Search with filtering by entries and aliases
- Configuration system (colors, themes)
- Data import/export (JSON format)
- Shell tab-completion for Bash and Zsh
- MCP server for AI agent integration (Claude Code, Claude Desktop)
- Interpolation with `${key}` syntax
- Value encryption with password protection
- Shell wrapper for running builtins in the current shell
- Clipboard integration
- Per-entry run confirmation (`--confirm` / `--no-confirm` flags, `confirm.json`)
- `rename` command for entry keys and aliases (`--set-alias` flag)
- `--force` flag on `remove` to skip confirmation prompt
- `--source` flag for `get` and `run` (show stored value before interpolation)
- `cachedStore` utility with mtime-based caching for aliases, confirm, and data stores
- First-run prompt to install shell completions and wrapper

### Changed

- Consolidated CLI from 13 top-level commands to 7 (`set`, `get`, `run`, `find`, `remove`, `config`, `data`)
- Moved `export`, `import`, `reset` under `data` subcommand
- Moved `info`, `examples`, `completions` under `config` subcommand
- `run` command now accepts variadic keys with `&&` chaining and `:` composition
- Removed `--prefix` and `--suffix` flags from `run`
- Aliases managed via `set -a`, `get -a`, `remove -a` instead of separate `alias` command
- Type-aware ESLint linting with `recommendedTypeChecked` and `stylisticTypeChecked` presets

### Removed

- `init` command (replaced by first-run welcome message)
- SQLite storage backend and `migrate` command
- `codex_init` MCP tool
