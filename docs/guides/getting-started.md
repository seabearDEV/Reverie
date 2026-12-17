# Getting started

This guide installs `rvr`, gives a repository a store, connects an agent to it, and runs the first session.

## Install

With Homebrew, on macOS or Linux:

```bash
brew tap seabearDEV/reverie
brew install rvr
```

Or download the binary for your platform from [GitHub Releases](https://github.com/seabearDEV/reverie/releases/latest): `rvr-macos-universal` (Apple silicon and Intel), `rvr-linux-x64`, `rvr-linux-arm64` or `rvr-win-x64.exe`.

```bash
curl -fsSL https://github.com/seabearDEV/reverie/releases/latest/download/rvr-macos-universal -o rvr
chmod +x rvr && sudo mv rvr /usr/local/bin/
rvr --version
```

To build from source you need [Bun](https://bun.sh) 1.4.3 or later: `bun install && bun run build`, then `bun scripts/sea-build.js` builds the binary into `dist/`.

`rvr config completions install` adds tab completion and the [shell wrapper](using-the-cli.md#shell-integration) to your shell profile. It is optional.

## Create a store

In the root of a repository:

```bash
rvr init
```

`init` creates `.reverie/`, scans the project for what it can tell without reading code (name, stack, build and test commands), and writes two instruction files for agents: `CLAUDE.md` and `AGENTS.md`. Each tells an agent to read the store at the start of a session, to check it before exploring code, and to write back what it learns. If you already have one of these files, `init` leaves it alone and says so (`--force` replaces it). Then copy the text of the generated `AGENTS.md` into yours; `rvr init --dry-run` prints it without writing anything.

Commit all of it:

```bash
git add .reverie CLAUDE.md AGENTS.md
git commit -m "Add a Reverie store"
```

## Connect your agent

Most coding agents run shell commands and read an instruction file from the repository, so they need nothing more: the instruction file tells them to use `rvr`. See [CLI and MCP](../concepts/cli-and-mcp.md) for the choice.

| Agent | Reads | To do |
|---|---|---|
| Claude Code | `CLAUDE.md` | nothing |
| Codex | `AGENTS.md` | nothing |
| Cursor | `AGENTS.md` | nothing; with a version that does not read it, add a project rule that points at it |
| Another agent with a shell | its own instruction file | point that file at `AGENTS.md`, or copy its text in |
| Claude Desktop, or another app with no shell | MCP | register the server (below) |

Optionally, give each agent a name, so that `rvr stats` and `rvr audit` tell them apart. Set `RVR_AGENT_NAME` in the environment the agent runs commands in: for Claude Code, the `env` block of `~/.claude/settings.json`; for Codex, `~/.codex/config.toml`:

```json
{ "env": { "RVR_AGENT_NAME": "claude" } }
```

```toml
[shell_environment_policy]
set = { RVR_AGENT_NAME = "codex" }
```

### Over MCP

An app with no shell reaches the store through the MCP server, `rvr mcp-server`, over stdio. Give the app the full path to `rvr` (`command -v rvr` prints it), since apps often start with a shorter `PATH` than your shell, and tell the server which project to use. In Claude Desktop's `claude_desktop_config.json`:

```json
{
  "mcpServers": {
    "reverie": {
      "command": "/opt/homebrew/bin/rvr",
      "args": ["mcp-server"],
      "env": { "RVR_PROJECT": "/Users/you/code/my-app" }
    }
  }
}
```

Without `RVR_PROJECT` (or `--cwd <dir>` in `args`), the server looks for a project from the first workspace root the app reports, else from the directory the app starts it in. With none, it reads the global store and refuses writes that name no scope. Claude Code can also use the server: `claude mcp add reverie -- rvr mcp-server`, run from the project's root.

To check that the server answers:

```bash
echo '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"check","version":"0"}}}' | rvr mcp-server
```

The reply includes `"serverInfo":{"name":"reverie"`.

## The first session

Start your agent in the repository and give it a task. Following its instructions, it first reads the front page:

```bash
rvr context
```

On a new store the front page holds only what `init` found, and `context.initialized` says `scaffold`. The instructions tell the agent that this means a first session: before your task, it reads the code and writes down what it learns, as `arch.*` entries (how the system is built and why), `context.*` (gotchas), `files.*` (what key files do), then sets `context.initialized` to `complete`. That happens once.

When it is done, look at what it wrote, as you would review code:

```bash
git diff --stat .reverie
rvr context --tier full
```

Fix or remove what is wrong (`rvr set`, `rvr rm`), then commit. The next session starts from it.

Next: [Working with agents](working-with-agents.md), for the loop every session follows after that.
