# Running commands

An entry can hold a shell command, and `rvr run <key>` runs it. That turns `commands.*` into the project's runbook: the agent, or you, runs `rvr run commands.test` instead of working out the incantation again.

```bash
rvr set commands.test "bun test --parallel"
rvr run commands.test
rvr run commands.build commands.test     # several keys run as one command, joined by &&
rvr run commands.test --dry              # print what would run, run nothing
```

## References

A value can refer to other entries, resolved each time it is read:

| Syntax | Means |
|---|---|
| `${key}` | the value of `key` |
| `${key:-fallback}` | the value of `key`, or `fallback` when there is no such key |
| `${key:?message}` | the value of `key`, or fail with `message` |
| `$(key)` | run the command stored at `key` and use its output; only when the entry is run |
| `\${key}` | the literal text `${key}` |

<!-- docs-check: run in a store -->
```console
$ rvr set paths.app "/srv/my-app"
Entry 'paths.app' set successfully.
$ rvr set deploy.logs 'tail -n 50 ${paths.app}/logs/app.log'
Entry 'deploy.logs' set successfully.
$ rvr get deploy.logs
deploy.logs: tail -n 50 /srv/my-app/logs/app.log
$ rvr get deploy.logs --source
deploy.logs: tail -n 50 ${paths.app}/logs/app.log
$ rvr set app.version "echo 2.4.1"
Entry 'app.version' set successfully.
$ rvr set release.tag 'echo v$(app.version)'
Entry 'release.tag' set successfully.
$ rvr run release.tag
$ echo v$(app.version)
v2.4.1
```

Single quotes keep your shell from expanding `${…}` and `$(…)` before `rvr` sees them; `rvr set <key> -p` reads the value at a prompt instead. In a stored command, use backticks for your own shell substitution, since `$(…)` means a stored key.

A reference that names no key leaves the value as written: `get` returns it with a warning (`INTERPOLATION_UNRESOLVED`), and `run` refuses it. The output of a `$(key)` is data: if it holds shell syntax (quotes, `;`, `|`, `$` and the like) or more than one line, the run stops instead of pasting it in. A `$(key)` command is given 10 seconds.

## Confirmation

Flag an entry whose command you don't want run without a look, and `run` shows the command and asks first:

```bash
rvr confirm set deploy.prod                 # or: rvr set deploy.prod "<command>" --confirm
rvr run deploy.prod                         # shows the command, asks y/N
rvr run deploy.prod --yes                   # runs without asking
rvr confirm list
rvr confirm remove deploy.prod
```

Where nothing can answer the prompt, `run` refuses with `REQUIRES_CONFIRMATION` and the command it would have run. An agent on the CLI shows you that preview and runs it with `--yes` once you agree; over MCP, `reverie_run` returns a preview and a one-time `confirm_token` that runs exactly what the preview showed, and nothing else if the entries change in between.

The flag is on a name, not on a file. It gates the name however the run reaches it: typed, through an alias, or inside a `${…}` or `$(…)` of another entry. It stays on the name when the entry is renamed or removed, until `rvr confirm remove`.

The flags are a file, `_confirm.json`, and a run asks whenever Reverie cannot be sure it read the right one. That is while the list cannot be read: a merge conflict, a value that is not `true`, an empty file (a list that flags nothing is `{}`), a file its directory lists under another spelling of the name. An alias map listed under another spelling of its name is not read either, and every run that looks a name up in it asks: a name it holds would be looked up as an entry. For the same reason a run asks while an alias map it reads cannot be read at all, as with a merge conflict in it, or when it is an empty file: every run for the global map, and for a project's map every run that reads it (one with `-G` does not). And, in a git work tree, when git and the disk do not agree about a file of the store: a second tracked path that is the same file on a disk that folds names (the list, the alias map or an entry file), the list or the alias map tracked while the disk has none, or the list or the map tracked only under a path that spells its name, or `.reverie`, another way. There a run that would otherwise go unasked asks git first, once for each store in a work tree, and a git that gives no answer makes the run ask too. The refusal says which it is and prints the commands that are the way out. Until then Reverie does not build on those files: it makes no new list or alias map where one is missing in a git work tree, it does not change one that git tracks a second path for, and `rename` and `copy` are refused in each of those three states, since each takes a flag with it. (A git that gives no answer refuses no write while both files are on the disk.) A store that git ignores gets two more questions, because git writes any path a branch tracks over an ignored file, the list's own path included, and a checkout back deletes it. A run asks when the repository the store is in tracks a file of the store that its own rules ignore, and, in a git work tree, when the list or the alias map is not on the disk at all, whatever git tracks: Reverie makes a store with both (`rvr init`, a migration, and the global store's first write, unless git tracks one of the two there or gives no answer at that write), so a store without one is not taken for one that never had one. The refusal prints the way out: the `git rm --cached` that leaves the file, or the command that makes an empty list or map (`{}`) by hand. No commit holds an ignored list to compare with, so look over what it holds afterwards. Some things are still not seen, each from a branch someone else wrote, merged or checked out where git ignores the store: a branch that also takes the store out of the ignore rules; one that has git take the whole ignored directory away (a link where `.reverie` was, or every file of it tracked and checked out again), after which the project has no store; the same done to the global store in a home directory kept in git, where Reverie follows the link and the branch's command runs under a flagged name; and a repository above the project's own that ignores the project, which is not asked about a list it can write over. The 1.4.0 release notes describe each.

A copy of a flagged entry is flagged too, as a renamed one is: `rvr copy` writes the flag with the value. So is a copy made by a name a run would ask for. Where a run asks because of a file it cannot read (a confirmation list; the global alias map, or the project's own for a run that reads it; an alias map listed under another spelling), the copy is refused.

The check is made once, before the command runs, over the store as it is at that moment, and the run executes what the check saw. A `$(…)` command that writes entries partway through a run, or another session that writes one while `rvr run` waits at its prompt, does not change what a later reference in that run executes; a `$(key)` that names no entry at the check fails the run as missing, even if an earlier command creates it. The check is not a sandbox: a command that can write the store can also run `rvr run <flagged> --yes` itself.

## What a cloned store can do

A project store comes with the repository, and anyone who can push to the repository can write it. Reverie is built so that cloning a repository and reading its store is safe:

- **Reading never runs anything.** `get`, `context`, `find`, `--dry` and every MCP read show `$(key)` as written; only `run` executes.
- **A project cannot reach into your global store.** A global entry's references resolve only in the global store, and with `-G` names resolve only through your global aliases, so a project's entries cannot change what your global commands do.
- **A project cannot unflag your commands.** A flag in either store's list gates the run, so a project's `_confirm.json` cannot turn off a flag you set globally, and a project alias cannot steer a flagged name at a command of its own.
- **A command's output stays data**, as above, so one stored command cannot smuggle another into a run.
- **The shell wrapper evaluates only what `rvr run --source` prints**: the resolved command, nothing else. Reinstall it after upgrading: `rvr config completions install`.

What Reverie does not do is decide whether a project's commands are safe to run. Read `.reverie/` changes in review as you read code, flag anything destructive, and use `--dry` on a command you have not run before. A flag is a prompt, not a sandbox: a command you approve can do whatever your shell can.

Report a vulnerability as [SECURITY.md](https://github.com/seabearDEV/reverie/blob/main/SECURITY.md) says.
