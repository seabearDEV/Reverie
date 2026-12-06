# Project and global stores

Reverie keeps two stores, with the same layout:

| Store | Where | Holds | Shared |
|---|---|---|---|
| **Project** | `.reverie/` at the root of a repository | what is true of this project | committed with the code, so everyone who clones it has it |
| **Global** | `~/.reverie/store/` | what is true of you: your machines, your habits, commands you use everywhere | nobody: it stays on your machine |

`rvr init` creates the project store. The global store exists from your first write to it.

## Which store a command uses

`rvr` looks for a project store from the working directory upward, as git looks for `.git`. Inside a project:

- **A write goes to the project store.** `-G` (`--global`) writes to the global store instead.
- **A read of one key looks in the project store, then the global store.** So a global `ssh.prod` is still there in every project, unless the project has its own.
- **A listing shows the project store.** `-G` shows the global store, `-A` both, under headings.

Outside any project, reads use the global store, and a write needs `-G`. Over MCP, `scope: "project"` or `"global"` does what `-P` and `-G` do; omitted, it is the same as the CLI's default.

```bash
rvr set deploy.host "app-1.internal"        # project store
rvr set -G editor.theme "solarized"         # global store
rvr get editor.theme                        # found in the global store
rvr get -A                                  # both stores, under headings
```

## When there is no project

A write that names no store, outside any project, refuses with `PROJECT_UNRESOLVED` and writes nothing. The usual cause is an agent working in the wrong directory, and a refusal is better than a project's knowledge landing in your global store. The message says what was searched; run `rvr init` to make a project there, or add `-G` to mean the global store.

A command that asks for the project store and finds none refuses the same way: `-P` on the `data` commands, and MCP `scope: "project"`, reads included. The global data directory (`~/.reverie`) is never taken for a project.

Nor is a store someone else could have left above you. The search passes over a store at the root of a filesystem, and, on Linux and macOS, one that another account owns in a directory every account can write, such as `/tmp`. It says which store it passed over and goes on with no project, as above; to use that store anyway, set `RVR_PROJECT` to it.

`rvr info` names the project store in use, if any, and the global data directory.

## References stay in their own store

A value can refer to another entry with `${key}` (see [Running commands](running-commands.md)). A reference resolves in the store of the entry that holds it: a project entry's references look in the project store, then the global one; a global entry's look only in the global store. So a repository you clone cannot change what your global commands do by defining entries with the same names.

## Pointing `rvr` at a store

| To | Use |
|---|---|
| use a project store from anywhere | `RVR_PROJECT=/path/to/repo` |
| tell the MCP server where the project is | `rvr mcp-server --cwd /path/to/repo`, or `RVR_PROJECT` in its environment; without either, the first workspace root the client reports |
| ignore project stores (reads use the global store; writes need `-G`) | `RVR_NO_PROJECT=1` |
| keep global data somewhere else | `RVR_DATA_DIR=/absolute/path` |

An MCP server looks for its project once, when it starts. If you create one with `rvr init` while it runs, restart the server: until then it refuses unscoped writes rather than put them in the wrong store, and asks before every run. See [Environment variables](../reference/environment.md).
