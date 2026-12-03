# Reverie

> Memory for AI coding agents, committed with your code.

A coding agent starts every session knowing nothing about your project. It reads code to rediscover what the last session already worked out: why the cache is keyed that way, which test is flaky and why, what was half done. Then the session ends and it forgets again.

Reverie keeps that knowledge in a store, `.reverie/`, committed beside your code. An agent reads the store's front page when a session starts, opens the entries its task needs, and writes back what it learns before it stops. The next session, yours or a teammate's, starts from there.

- **Short entries, not documents.** An entry records what the code can't tell an agent: a decision, a gotcha, a command. One file per entry, so branches that add different entries merge cleanly.
- **A front page sized for one read.** Every key, with the essential namespaces in full and one line for everything else.
- **Threads.** Replies beside an entry: a handoff to the next session, a question, a note that the code moved. Each reply is its own file, so they never conflict in git.
- **Any agent.** A CLI, `rvr`, with JSON output for any agent that has a shell, and an MCP server for apps that don't.
- **Safe to clone.** Stored commands run only when asked, flagged ones only after a look, and a repository's store can't reach into yours.

Documentation: [reverie.seabear.dev](https://reverie.seabear.dev) (source in [`docs/`](docs/index.md)) · A SeaBear Studios product: [seabear.dev/work/reverie](https://seabear.dev/work/reverie/)

## A session

<!-- docs-check: run -->
```console
# Once per repository:
$ rvr init
✓ Created: ~/my-app/.reverie
  + project.name: my-app
  + project.stack: Node.js
  + commands.build: npm run build
  + commands.test: npm run test
  + conventions.modules: CommonJS (default Node.js module system)
✓ Scaffolded 5 entries.
…
✓ Created: ~/my-app/CLAUDE.md
✓ Created: ~/my-app/AGENTS.md
# An agent's session, as CLAUDE.md and AGENTS.md tell it to run one.
# It reads the front page, works, and writes back what it learned:
$ rvr context
…
$ rvr set context.dateTz "All dates are stored in UTC; the UI converts with the user's tz from /api/me, not the browser's."
Entry 'context.dateTz' set successfully.
$ rvr reply context.next_session "Invoice export half done: CSV works, PDF not started. Start at src/export/pdf.ts."
✓ Reply added to 'context.next_session' in the project store (note, by ada-b5fc).
# The next session, on any clone, starts from there:
$ rvr context
→ Handoff from previous session (just now, by ada-b5fc):
  Invoice export half done: CSV works, PDF not started. Start at src/export/pdf.ts.

context.dateTz: All dates are stored in UTC; the UI converts with the user's tz from /api/me, not the browser's.
context.initialized: scaffold — arch.* and context.* namespaces need deep analysis by an AI agent
commands.build: npm run build
commands.test: npm run test
…
[tier: standard (8 entries: 6 in full, 2 indexed) — open an entry with rvr get <key>, or use --tier full for everything]
```

The store is plain files in your repository. Commit it, and review its changes as you review code.

## Install

With Homebrew, on macOS or Linux:

```bash
brew tap seabearDEV/reverie
brew install rvr
```

Or download a binary from [GitHub Releases](https://github.com/seabearDEV/reverie/releases/latest) (macOS, Linux, Windows):

```bash
curl -fsSL https://github.com/seabearDEV/reverie/releases/latest/download/rvr-macos-arm64 -o rvr
chmod +x rvr && sudo mv rvr /usr/local/bin/
```

Then, in a repository:

```bash
rvr init
git add .reverie CLAUDE.md AGENTS.md && git commit -m "Add a Reverie store"
```

Claude Code reads `CLAUDE.md`; Codex and Cursor read `AGENTS.md`. Apps with no shell, such as Claude Desktop, connect to `rvr mcp-server`. [Getting started](docs/guides/getting-started.md) covers each, and the first session.

Upgrading from 1.3.0? Read [the 1.4.0 release notes](docs/release-notes/v1.4.0.md#upgrading) first: everyone who shares a store upgrades together.

## Documentation

| | |
|---|---|
| **Start** | [Getting started](docs/guides/getting-started.md) · [Working with agents](docs/guides/working-with-agents.md) · [Teams](docs/guides/teams.md) · [Using the CLI](docs/guides/using-the-cli.md) |
| **Concepts** | [Entries as seeds](docs/concepts/seeds.md) · [Posts and threads](docs/concepts/threads.md) · [The front page](docs/concepts/front-page.md) · [Project and global stores](docs/concepts/stores.md) · [CLI and MCP](docs/concepts/cli-and-mcp.md) · [Sharing a store through git](docs/concepts/git.md) · [Running commands](docs/concepts/running-commands.md) |
| **Reference** | [Commands](docs/reference/commands.md) · [MCP tools](docs/reference/mcp-tools.md) · [Settings](docs/reference/config.md) · [Environment variables](docs/reference/environment.md) · [JSON output](docs/reference/json-output.md) · [Schema guide](docs/schema-guide.md) |
| **Project** | [Changelog](CHANGELOG.md) · [Roadmap](docs/ROADMAP.md) · [Security policy](SECURITY.md) |

Reverie was called codexCLI before 1.0; the [changelog](CHANGELOG.md) has the history.

## Development

Building and testing need [Bun](https://bun.sh).

```bash
bun install
bun run build                       # compile to dist/
bun run test                        # the suite, in parallel workers (not plain `bun test`)
bun run lint
bun scripts/sea-build.js            # a single-file binary in dist/
bun scripts/docs/generate.mjs       # regenerate docs/reference/{commands,mcp-tools}.md after changing a command
bun scripts/docs/check.mjs          # check the docs against the build
```

Contributor and agent conventions are in [AGENTS.md](AGENTS.md), and the project keeps its own Reverie store in [`.reverie/`](.reverie).

## License

MIT. See [LICENSE](LICENSE).
