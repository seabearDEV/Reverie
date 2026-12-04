# Teams

A committed store is shared knowledge: every person and every agent on the repository starts from it. This page covers what changes when more than one person writes to it. [Sharing a store through git](../concepts/git.md) explains the mechanics underneath.

## Set up once

- **Commit `.reverie/`**, `CLAUDE.md` and `AGENTS.md`. Everyone's agents then follow the same instructions.
- **Agree on the version.** Everyone upgrades `rvr` together; an older `rvr` can commit what a newer one's `lint` fails on. Pin the version in CI (below) and move it with the team.
- **Check the store in CI** with `rvr lint`.

## Review it like code

The store changes in pull requests, beside the code it describes. Review those changes as you review code: a wrong entry misleads every agent that reads it. Things to look for:

- an entry that restates the code, or will be wrong after the next refactor;
- a new command, and whether it should ask before it runs (`rvr confirm set <key>`);
- a change to `_confirm.json` that removes a flag, or to `_aliases.json` that points a familiar name somewhere new.

If your repository uses a `CODEOWNERS` file, consider an owner for `.reverie/_confirm.json` and `.reverie/_aliases.json`.

## Who wrote what

Replies carry their writer as a handle, a short name and four hex digits (`ada-b5fc`), derived from git's `user.email` for the repository. Nobody's email address is stored. Where git has no email, as in some CI jobs or containers, set `RVR_COMMITTER`, or `rvr config set committer <email or name>` once per machine.

The audit log (`rvr audit`) records every write on your machine, with the agent that made it when `RVR_AGENT_NAME` is set. It stays on your machine: it is not part of the store.

## Handoffs on a team

Each person's handoff is a note of their own on `context.next_session`, and their next note replaces only their own. Two people can hand off on two branches and merge without a conflict; the front page shows the newest note. For state that the whole team keeps up, such as what is in flight, use an entry that people reply to with `changed` notes, and fold the replies into it now and then.

## Conflicts

Two branches that rewrite the same entry conflict in git. `rvr resolve <key>` shows both sides and keeps one; the other side is saved as a note, so nothing is lost. Choosing the side is a person's call: agents are told to stop and ask. See [When two branches rewrite one entry](../concepts/git.md#when-two-branches-rewrite-one-entry).

## Secrets

Don't put secrets in a committed store. `rvr set -e` encrypts a value with a password, but everyone who clones the repository gets the ciphertext, and sharing the password is a problem Reverie does not solve. Keep secrets in your secret manager, and store how to fetch them:

```bash
rvr set commands.dbUrl 'op read op://dev/my-app/database-url'
```

## CI

`rvr lint` exits 1 when the store has a problem a merge can leave behind: a file with conflict markers, two keys that differ only by case or that a Mac stores as one file, an alias in front of an entry, a thread whose entry is gone. A GitHub Actions job:

```yaml
lint-reverie:
  runs-on: ubuntu-latest
  steps:
    - uses: actions/checkout@v4
    - name: rvr lint
      run: |
        curl -fsSL https://github.com/seabearDEV/reverie/releases/download/v1.4.0/rvr-linux-x64 -o rvr
        chmod +x rvr
        ./rvr lint
```

`lint` checks the project store of the working directory. Pin the release you use, and move it when the team upgrades.
