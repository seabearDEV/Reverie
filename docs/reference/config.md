# Settings

Settings are per machine: they live in `config.json` in the data directory (`~/.reverie`), never in a store, so they are not committed. Store-wide choices that should travel with a repository are entries instead, under `system.*` (below).

```bash
rvr config get                                   # every setting
rvr config get bootstrap_max_response_bytes      # one
rvr config set bootstrap_gist_chars 120
rvr config unset bootstrap_gist_chars            # back to the default
```

`config.json` holds only the settings you changed. A setting you never set follows the default, including a later release's new default. `config set` of a value equal to the default unsets it, and a value `config set` rejects, or an unknown setting, fails (`INVALID_INPUT`, `NOT_FOUND`) and changes nothing.

| Setting | What it does | Accepts | Default |
|---|---|---|---|
| `colors` | Colored output on a terminal. | `true`, `false` | `true` |
| `theme` | The color theme. | `default`, `dark`, `light` | `default` |
| `max_backups` | How many automatic backups to keep per store. `data reset` and a replacing `data import` back the store up first, into `.reverie.backups/` beside a project store or `.backups/` in the data directory. | an integer, `0` or more; `0` keeps every backup | `10` |
| `import_max_bytes` | The largest file `data import` (or `reverie_import`) reads. | a positive integer, in bytes | `52428800` (50 MB) |
| `bootstrap_max_response_bytes` | The size budget of `rvr context` / `reverie_context`. Past it the front page demotes pinned namespaces to index lines, then narrows the gists; see [The front page](../concepts/front-page.md). | a positive integer, in bytes | `28672` (28 KB) |
| `bootstrap_gist_chars` | The longest gist on a front-page index line. The size budget can narrow it further. | a positive integer, in characters | `160` |
| `committer` | The identity replies are written as, when `RVR_COMMITTER` is unset and git has no `user.email` for the store. Only a short handle derived from it is stored. | an email address or a name, up to 254 characters | none |

`RVR_BOOTSTRAP_MAX_BYTES` and `RVR_BOOTSTRAP_GIST_CHARS` override the two bootstrap settings for one process; see [Environment variables](environment.md).

## Store entries that act as settings

These are ordinary entries, so they are committed with the store and apply to everyone who uses it.

| Key | What it does |
|---|---|
| `system.bootstrap.pinned` | The namespaces the front page shows in full, comma-separated: `rvr set system.bootstrap.pinned "conventions,commands"`. Default: `project`, `commands`, `conventions`. An unusable value falls back to the default with a warning. |
| `system.llm.instructions` | Text appended, as `PROJECT CONTEXT`, to the instructions the MCP server sends an agent and to `rvr config llm-instructions`. |

## Shell integration

`rvr config completions install` installs tab completion and the shell wrapper (which lets `rvr run` change your shell's directory) into your shell profile; `rvr config completions bash` or `zsh` prints the script instead. See [Using the CLI](../guides/using-the-cli.md#shell-integration).
