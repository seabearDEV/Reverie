# Reverie

> Bicameral memory for AI-assisted development.

Reverie gives your coding agents a memory that outlives the session. It keeps what a project has learned, its decisions, gotchas and commands, in a store committed with the code. Every agent reads it when a session starts and writes back what it finds.

New here? Start with [Getting started](guides/getting-started.md): install, create a store, connect your agent, run the first session.

## Concepts

- [Entries as seeds](concepts/seeds.md): what an entry is for, and what is worth storing.
- [Posts and threads](concepts/threads.md): replies, the handoff between sessions, folding.
- [The front page](concepts/front-page.md): what an agent reads at the start of every session.
- [Project and global stores](concepts/stores.md): where an entry lives, and which store a command uses.
- [CLI and MCP](concepts/cli-and-mcp.md): two ways for an agent to reach a store, and which to use.
- [Sharing a store through git](concepts/git.md): merges, conflicts, upgrading.
- [Running commands](concepts/running-commands.md): stored commands, references, confirmation, and what a cloned store can do.

## Guides

- [Getting started](guides/getting-started.md)
- [Working with agents](guides/working-with-agents.md): the session loop, and keeping a store current.
- [Teams](guides/teams.md): review, identity, handoffs, conflicts and CI when several people share a store.
- [Using the CLI](guides/using-the-cli.md): `rvr` as your own tool: aliases, encryption, export, shell integration, scripting.

## Reference

- [Commands](reference/commands.md): every `rvr` command and option.
- [MCP tools](reference/mcp-tools.md): every tool and parameter.
- [Settings](reference/config.md)
- [Environment variables](reference/environment.md)
- [JSON output](reference/json-output.md): the envelope, error codes and warning codes.
- [Schema guide](schema-guide.md): the files of a store, each namespace in depth, the front page's budget, merge conflicts.
- [Token savings](token-savings.md): how `rvr stats` estimates what the store saves.

## Releases

- [Release notes for 1.4.0](release-notes/v1.4.0.md): upgrading, and what behaves differently.
- [Changelog](https://github.com/seabearDEV/reverie/blob/main/CHANGELOG.md) and [roadmap](ROADMAP.md).
- Source, issues and releases: [github.com/seabearDEV/reverie](https://github.com/seabearDEV/reverie).
