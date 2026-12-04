# Using the CLI

`rvr` is also a tool for you: a notebook of commands, paths and facts, at the same keys your agents read. This page is a tour; [Commands](../reference/commands.md) lists every option.

The examples run inside a project, where writes go to its store. Anywhere else, a write needs `-G` and goes to your global store; without it, `rvr` refuses rather than guess (see [Project and global stores](../concepts/stores.md)).

## Store and read

```bash
rvr set server.prod.ip 10.0.1.17
rvr set server.prod.ip 10.0.1.18 -f           # overwrite without asking
rvr set k1=v1 k2=v2                           # several at once
echo "multi-line text" | rvr set notes.today  # the value from stdin
rvr set notes.todo -p                         # type the value at a prompt: no shell expansion

rvr get                                       # every key in the store
rvr get server -v                             # a namespace, with values
rvr get -t -k 1                               # the top-level namespaces, as a tree
rvr get server.prod.ip -p                     # the bare value, for scripts
rvr get -A                                    # project and global stores, under headings
rvr find redis                                # keys and values that contain "redis"
rvr find '^deploy\.' -x -k                    # keys only, by regular expression
```

Keys are dot-separated. A key can hold a value or have keys under it, never both: `set arch` fails while `arch.api` exists.

## Change and remove

```bash
rvr edit arch.api                             # open the value in $VISUAL or $EDITOR
rvr copy deploy.staging deploy.prod           # copy a value (not its replies)
rvr rename deploy.prod deploy.production      # move an entry, its thread and its aliases
rvr rm deploy.production                      # asks first; -f does not
```

A key that differs from a stored one only by case, or by a spelling a Mac's disk reads as the same name (`ſ` for `s`, `ﬁ` for `fi`), is refused on every machine, naming the stored key. So is an accented letter typed in its other Unicode form, on a disk that keeps both forms; a disk that folds them writes it to the stored key. To change only the case of a key, rename it through a temporary key.

## Aliases

An alias is a short name for a key, usable wherever a key is:

```bash
rvr alias set build commands.build
rvr run build
rvr set commands.test "bun test" -a test      # set a value and its alias at once
rvr alias list
rvr alias rename build b
rvr alias remove b
```

An entry has at most one alias. An alias cannot have the name of an entry.

## Run commands

```bash
rvr run commands.build                        # run a stored command
rvr run commands.build commands.test          # several, joined by &&
rvr run commands.scp:files.config:hosts.prod  # one command from three values, joined by spaces
rvr set macros.ship "commands.build commands.test commands.deploy"
rvr run macros.ship --chain                   # an entry that lists keys runs them joined by &&
rvr run commands.deploy --dry                 # print it, run nothing
rvr run commands.version -c | tee version.txt # capture output instead of passing the terminal through
```

References (`${key}`, `$(key)`), confirmation flags and what a cloned store can and cannot do are in [Running commands](../concepts/running-commands.md).

## Encryption

```bash
rvr set api.token "tok_123" -e                # asks for a password, twice
rvr get api.token                             # api.token: [encrypted]
rvr get api.token -d                          # asks, then shows the value
rvr get api.token -d -c                       # ...or copies it to the clipboard
rvr run deploy.withToken -d                   # decrypt a stored command, then run it
rvr set api.token -e -p -c                    # type it at a masked prompt, then clear the terminal
```

Where nothing can prompt, `--password-file <path>` reads the password from the first line of a file (keep it `chmod 600`). `RVR_PASSWORD` works too, with a warning. Encryption protects a value at rest; it is not a way to share secrets through a committed store (see [Teams](teams.md#secrets)).

## Export, import and backups

```bash
rvr data export all -o backup.json            # entries, threads, aliases and flags in one file
rvr data import all backup.json --preview     # what an import would change
rvr data import all backup.json --merge       # add and update; remove only replies newer ones supersede
rvr data import all backup.json               # replace the store with the file
rvr data reset entries                        # empty the store's entries (asks first)
```

The sections are `entries`, `aliases`, `confirm` and `all`; `-G` and `-P` pick the store. Encrypted values export as `[encrypted]` unless you pass `--include-encrypted`. A replacing import and a reset back the store up first, into `.reverie.backups/` beside a project store (add it to your `.gitignore`) or `.backups/` in the data directory; `max_backups` sets how many to keep.

## Shell integration

```bash
rvr config completions install
```

This adds two things to your `~/.zshrc` or `~/.bashrc`: tab completion of commands, options, keys and aliases, and a shell wrapper. Without the wrapper, `rvr run` runs a command in a child process, so a stored `cd` or `export` has no effect on your shell. With it, `rvr run` asks `rvr run --source` for the resolved command and evaluates that in your shell. Everything else passes through unchanged. Run the install again after upgrading, then `source` your profile.

To set it up by hand instead: `eval "$(rvr config completions zsh)"` (or `bash`) in your profile.

## Scripting

```bash
ssh "$(rvr get server.prod.ip -p)"
rvr get server.prod.ip --json | jq -r '.result["server.prod.ip"]'
```

`-p` prints the bare value. `--json` prints the [JSON envelope](../reference/json-output.md) on any command; branch on `ok` and `error.code`. `--debug` shows what `rvr` is doing. `rvr config examples` prints more examples.

## Statistics and the audit log

`rvr stats` reports how much agents read and write, how often a read finds what it looks for, and an estimate of the tokens saved ([how it is estimated](../token-savings.md)). `rvr audit` lists each write with the value before and after; `rvr audit -f` follows it live. `rvr topology` shows which entries are read together. All three read logs in your data directory, about your machine only.
