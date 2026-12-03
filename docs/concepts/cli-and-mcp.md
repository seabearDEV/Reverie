# CLI and MCP

An agent reaches a store in one of two ways. Both read and write the same files, and each MCP tool has exactly one `rvr` command that does the same thing.

| | `rvr` CLI | MCP server (`rvr mcp-server`) |
|---|---|---|
| How the agent calls it | runs `rvr` in its shell, with `--json` | calls `reverie_*` tools |
| Works in | any agent that can run a shell command | any MCP client, including apps with no shell |
| Set up | nothing beyond install: the generated `AGENTS.md` tells the agent how | register the server with each client, in that client's config format |
| Tells the agent how to use it | `AGENTS.md` / `CLAUDE.md`, and `rvr config llm-instructions --surface cli` | instructions sent when the client connects |
| Reading | pipe `--json` through `jq` so only the answer enters the agent's context | the tool result, whole |
| Writing | values are shell arguments: quote them, or pipe them on stdin | values are JSON parameters: nothing to quote |
| Confirmation before `run` | `REQUIRES_CONFIRMATION`, then a second call with `--yes` | a preview and a one-time `confirm_token` that runs only what the preview showed |

## Which to use

**If the agent has a shell, use the CLI.** Claude Code, Codex, Cursor's agent and most coding agents run shell commands. The CLI needs no per-client setup, one `AGENTS.md` serves every agent, and an agent can filter what it reads before it reads it. Some organizations do not allow MCP servers at all; the CLI is complete without one.

**If the agent has no shell, use MCP.** Claude Desktop and other chat apps reach tools only through MCP. Register the server once in the app.

You can run both against the same store; a write through one shows on the next read through the other. Pick one per agent, so that one instruction file tells it what to do. The `AGENTS.md` and `CLAUDE.md` that `rvr init` writes describe both, and tell an agent to use the MCP tools when they are connected and `rvr` otherwise.

## The CLI as an agent interface

Every command takes `--json` and then prints exactly one envelope on stdout:

```bash
rvr get arch.auth --json | jq -r '.result["arch.auth"]'
rvr context --json | jq '.result.index | keys'
```

An agent branches on `ok` and `error.code`, never on the wording of a message. `rvr manifest --json` lists every command and option, and maps each MCP tool to its command. See [JSON output](../reference/json-output.md).

## Sessions

Reverie counts a session to warn when an agent rewrites one entry over and over (`WRITE_AMP`), and to notice keys an agent looked for and did not find. An MCP connection is one session. CLI calls are separate processes, so Reverie joins them by an id: `RVR_SESSION` if you set it, else Claude Code's own session id when it runs under Claude Code, else each call stands alone. Set `RVR_AGENT_NAME` in each agent's environment, and `rvr stats` and `rvr audit` tell agents apart.

See [MCP tools](../reference/mcp-tools.md) for the tools and their parameters, and [Getting started](../guides/getting-started.md) for connecting each agent.
