# JSON output

With `--json`, or `RVR_OUTPUT=json` in the environment, every command prints exactly one JSON envelope on stdout, reads and writes alike. Prompts and diagnostics go to stderr. This is how a script or an agent reads `rvr`: branch on `ok` and `error.code`, never on the wording of a message.

```bash
rvr get project.name --json
RVR_OUTPUT=json rvr set deploy.cmd "kubectl apply -f ."
```

## The envelope

```json
{
  "reverie": "1",
  "ok": true,
  "command": "get",
  "result": { "project.name": "my-app" }
}
```

| Field | Present | Meaning |
|---|---|---|
| `reverie` | always | The envelope version, `"1"`. |
| `ok` | always | `true` when the command did what it was asked. `false` exactly when the exit status is not 0. |
| `command` | always | The command that ran, such as `get` or `alias set`. |
| `result` | most commands | What the command returns. Its shape is the command's own; a read nests the value under `result`. |
| `error` | when `ok` is `false` | `{ "code", "message" }`, and for some codes more (below). |
| `warnings` | when there are any | `[{ "code", "message", "count"? }]`: notices that did not stop the command. |

A failure:

```json
{
  "reverie": "1",
  "ok": false,
  "command": "get",
  "error": { "code": "NOT_FOUND", "message": "Entry 'missing.key' not found" }
}
```

A `run` of an entry flagged for confirmation, without `--yes`, fails with the command it would have run in `error.preview`, so a caller can show it and ask:

```json
{
  "reverie": "1",
  "ok": false,
  "command": "run",
  "result": { "keys": ["ops.wipe"], "command": "echo wiping" },
  "error": {
    "code": "REQUIRES_CONFIRMATION",
    "message": "Entry requires confirmation. Re-run with --yes to execute.",
    "preview": "echo wiping"
  }
}
```

Two outputs are not envelopes: `rvr run --source` prints only the command, for the shell wrapper to evaluate, and `rvr audit --follow --json` streams one raw JSON row per line.

## Error codes

The set is fixed: a new code is a breaking change.

| Code | Meaning |
|---|---|
| `PROJECT_UNRESOLVED` | The command needs a project store and there is none: an explicit project scope (`-P`, MCP `scope: "project"`) outside a project, or a write that would otherwise land in the global data directory. Nothing was written. Run it inside a project, or use `-G`. |
| `NOT_FOUND` | No entry, alias, flag or setting by that name. A key that only the global store holds answers `NOT_FOUND` to `rm` without `-G`, and the message says so. |
| `INVALID_INPUT` | The input was refused: a malformed key, a key that collides with a stored one (by case, by a spelling a Mac's disk reads as the same name, or as an entry beside a namespace), an alias named after an entry, an unknown tier. The message names what is in the way. |
| `REQUIRES_CONFIRMATION` | `run` of a flagged entry without `--yes`, or of any entry while its flags cannot be relied on (the message says why); `error.preview` holds the command. Also `data reset` and `data import` without `--force` where there is no terminal to ask on; nothing was changed. |
| `ENCRYPTED_NO_PASSWORD` | The value is encrypted and no password was given: pass `--decrypt` (and `--password-file` where nothing can prompt). |
| `DECRYPT_FAILED` | The password was wrong, or the ciphertext is damaged. |
| `COMMAND_FAILED` | A command that `run` started exited non-zero, or could not be started. |
| `INPUT_REQUIRED` | A value was needed and none came: `set` with no value and no flag that stands alone. |
| `IO` | A store write failed, or could not get the store's lock within a second. The store is as it was. Also every command that reaches the global store, reads included, while a file an older version left in the data directory (`data.json`, `entries.json`, `aliases.json`, `confirm.json`) cannot be read as a JSON object, or its migration was tried and did not finish (the message says what stopped it), or it stands beside a store directory, whatever that directory holds (the message names the legacy files and says which to move: the files out of the data directory, or the directory aside): no command reads an empty store in the legacy store's place, or a store beside legacy files that were not migrated into it. For a file that cannot be read, nothing is migrated, renamed or overwritten until the file the message names is repaired. A migration that did not finish may have got as far as writing the unified `data.json` and renaming `entries.json`, `aliases.json` and `confirm.json` aside (`.backup`): nothing is lost, and the next command goes on from there. One killed between its last two steps leaves `data.json` beside the store directory it filled, and is refused as above until that file is moved out. |
| `STORE_UNREADABLE` | A store file exists but does not parse, usually a git conflict. Reads of it fail and writes over it are refused; see [Sharing a store through git](../concepts/git.md). Also a write refused for what git shows of the store in a git work tree: a confirmation list or an alias map that the disk does not have, or a file git tracks under a second path, only under a path that is not its own, or while its own rules ignore it (the message prints the way out). A name that is no entry, while an alias map its lookup reads is such a file, gets this code too, not `NOT_FOUND`, from `get`, `run`, `rm`, `copy`, `rename`, `edit`, `reply`, `confirm set`, `confirm remove` and a `set` (with a value, or with only `-a`, `--confirm` or `--no-confirm`), and from their MCP tools: it may be an alias there. |
| `RUNTIME` | Anything else, such as a reference cycle in a value or a `${key:?message}` guard. |

## Warning codes

A warning never fails the command. In text mode it goes to stderr.

| Code | Meaning |
|---|---|
| `WARNING` | A notice with no code of its own. |
| `ALIAS_OVER_ENTRY` | An alias has the name of an entry, so the entry cannot be reached by that name. `rvr lint` fails on it. |
| `CASE_COLLISION` | Two keys differ only by case, or git tracks two files that a case-insensitive disk keeps as one. |
| `COMMITTER_UNKNOWN` | A reply (from `reply` or `resolve`) was written with no identity found (no `RVR_COMMITTER`, git `user.email` or `committer` setting), so its writer is `unknown`. |
| `CONFIG` | The store's `system.bootstrap.pinned` entry is unusable, so `rvr context` pinned the default namespaces. |
| `ENTRY_NAMESPACE_PAIR` | A key is stored both as an entry and as a namespace (`ns.k` beside `ns.k.sub`). |
| `HANDOFF_POST` | `set context.next_session` wrote the handoff post. A note, `rvr reply context.next_session <text>`, is a file of its own that never conflicts in git. |
| `INTERPOLATION_CYCLE` | The value just written completes a reference cycle. |
| `INTERPOLATION_UNRESOLVED` | A `${key}` in the value names no stored key; the value is returned as written. |
| `STDIN_SILENT` | A `set` with only a flag (`-a`, `--confirm`, `--no-confirm`) gave up waiting on a silent stdin and applied the flag alone. |
| `STORE_UNREADABLE` | A store file the command did not need cannot be read. |
| `WRITE_AMP` | The third or later write of one key within 30 minutes of a session: the entry is being used as a scratchpad. `count` holds the number of writes. |

## Discovering commands

`rvr manifest --json` returns every command with its options and short forms, the error codes above, and the map from each MCP tool to its command. It is the CLI's answer to MCP's `tools/list`.

```bash
rvr manifest --json | jq -r '.result.mcpToolMap | to_entries[] | "\(.key)\t\(.value)"'
```
