# Sharing a store through git

Commit `.reverie/` with your code. Everyone who clones the repository, and every agent they run, then starts from the same knowledge, and changes to it are reviewed like any other change.

What git tracks in `.reverie/`:

| File | What it is |
|---|---|
| `<key>.json` | one entry |
| `_replies/` | reply threads, one file per reply |
| `_aliases.json`, `_confirm.json` | aliases and confirmation flags |
| `_README.md`, `.gitignore` | a do-not-edit note, and the ignore list below |

`_epoch.json` is per-clone state, and the store's own `.gitignore` keeps it out. A repository that committed it before Reverie 1.4.0 untracks it once: `git rm --cached .reverie/_epoch.json`.

## What merges cleanly

Every entry is its own file, so two branches that write different keys merge without a conflict. So do two branches that add replies, even to the same entry: every reply is a new file. Most of the knowledge a team adds day to day is one of the two.

Some habits keep it that way:

- **Hand off with a note.** `rvr reply context.next_session <text>` writes a note of your own, where `set` would rewrite a post that everyone shares.
- **Say what changed in a reply.** A `changed` or `note` reply beside an entry merges where two rewrites of it would not. Fold the thread into the entry later, on one branch.
- **Rewrite an entry where the code that it describes changes**, in the same pull request, so the rewrite rides with the change.

## When two branches rewrite one entry

Then git conflicts on that entry's file, as it would on any file. Reverie reads a file with conflict markers as an error, never as a missing entry: `get` fails with `STORE_UNREADABLE`, writes over it are refused, and the front page opens with a list of such files. `rvr resolve` shows both sides and keeps the one you choose; the other side becomes a note in the entry's thread, so nothing is lost.

<!-- docs-check: run -->
```console
$ rvr init --no-scan --no-claude --no-agents > /dev/null
$ rvr set arch.cache "Redis, 5 minute TTL."
Entry 'arch.cache' set successfully.
$ git add -A && git commit -qm "Cache notes"
$ git switch -qc longer-ttl
$ rvr set arch.cache "Redis, 10 minute TTL; product pages 1 hour."
Entry 'arch.cache' set successfully.
$ git commit -qam "Longer TTL"
$ git switch -q -
$ rvr set arch.cache "Memcached since the move off Redis; 5 minute TTL."
Entry 'arch.cache' set successfully.
$ git commit -qam "Memcached"
$ git merge longer-ttl
…
CONFLICT (content): Merge conflict in .reverie/arch.cache.json
Automatic merge failed; fix conflicts and then commit the result.
[exit 1]
$ rvr resolve arch.cache
.reverie/arch.cache.json has a merge conflict. Both sides:

  ours (HEAD), updated 2026-12-03 18:03Z:
    Memcached since the move off Redis; 5 minute TTL.

  theirs (longer-ttl), updated 2026-12-03 18:03Z:
    Redis, 10 minute TTL; product pages 1 hour.

Which side to keep is the user's call (under a rebase, ours is the branch being rebased onto).
`rvr resolve arch.cache --keep ours` (or `theirs`) keeps one and saves the other as a note in its thread; then `git add .reverie/arch.cache.json`.
$ rvr resolve arch.cache --keep ours
✓ Kept ours (HEAD) of 'arch.cache' in the project store. The other side, theirs (longer-ttl), is a note in its thread: `rvr get --exact arch.cache` shows it. Mark the file resolved: `git add .reverie/arch.cache.json .reverie/_replies`.
$ git add .reverie && git commit -qm "Merge longer-ttl"
$ rvr get arch.cache
arch.cache: Memcached since the move off Redis; 5 minute TTL.

Replies (1):
- 2026-12-03 18:03Z ada-b5fc (note): Redis, 10 minute TTL; product pages 1 hour.
  [the side `rvr resolve` did not keep: theirs (longer-ttl)]
```

Which side to keep is a person's decision. An agent that meets `STORE_UNREADABLE` should show you `rvr resolve <key>` and wait, not pick a side or write the entry again under another key. `rvr resolve _aliases` and `rvr resolve _confirm` merge the two sidecars name by name and keep every confirmation flag either side had. The [schema guide](../schema-guide.md#when-a-store-file-cannot-be-read-merge-conflicts) has every case, including a conflict where one side deleted the entry.

## What merges cleanly but still needs a look

Two branches can each make a legal change that git merges without a conflict, into a store that no single command would have written:

- **An alias with the name of an entry**: one branch adds the alias `deploy`, the other the entry `deploy`. The alias wins and the entry can't be reached by its name.
- **Two keys that differ only by case**, `Foo.x` and `foo.x`. On a disk that ignores case (macOS and Windows by default) the checkout holds only one of the two files. So does a Mac's disk for `k.sx` and `k.ſx` (long s), or one key in two Unicode forms, which a Linux checkout can hold as two.
- **A thread whose entry is gone**: one branch removed the entry, the other replied to it.

`rvr lint` fails on each, and says how to fix it. Run it in CI:

```bash
rvr lint
```

## Pull before you start

`rvr context` reads the store as it is in your working tree. A checkout behind its remote shows an old handoff as current, and what you write there is invisible to others until you push. Pull first.

## Upgrading Reverie

Everyone who shares a store should upgrade together: an older `rvr` doesn't know what a newer one writes, and can commit what the newer one's `lint` fails on. Each release's notes say what to do; for 1.4.0, see [the release notes](../release-notes/v1.4.0.md#upgrading).

After upgrading, run `rvr lint` before your CI does, and regenerate the agent instructions so they describe the new release: `rvr init --force --no-scan` rewrites `CLAUDE.md` and `AGENTS.md` and leaves the store alone. It replaces each file whole, so look at `--dry-run` first and carry over any lines you added.
