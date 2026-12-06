# Environment variables

All are optional. `rvr info` shows the data directory and project store in use, and marks a data directory set by `RVR_DATA_DIR`.

## Stores

| Variable | What it does | Default |
|---|---|---|
| `RVR_DATA_DIR` | The global data directory: the global store (`store/`), `config.json`, the audit and telemetry logs, session state. Must be an absolute path; a relative one is an error. | `~/.reverie` |
| `RVR_PROJECT` | The project store to use: a `.reverie/` directory, or the directory holding one. When it names nothing, commands fail rather than search from the working directory. It is also how to use a store the search passes over (see [Project and global stores](../concepts/stores.md#when-there-is-no-project)). | unset: search upward from the working directory |
| `RVR_PROJECT_DIR` | For `rvr mcp-server`: the directory the server takes as its project root, as `--cwd <dir>` does. `RVR_PROJECT` takes precedence over it, and it over the workspace roots the MCP client reports. | unset |
| `RVR_NO_PROJECT` | Any non-empty value turns project lookup off: reads use the global store, and a write needs `-G`. | unset |

## Agents and sessions

| Variable | What it does | Default |
|---|---|---|
| `RVR_AGENT_NAME` | The name the audit and telemetry logs record for the calling agent, which `rvr stats` and `rvr audit` break down by. Set it in each harness's environment. | unset: detected from the harness's own variables, and marked as detected |
| `RVR_SESSION` | A session id shared by CLI calls, so that a run of `rvr` commands counts as one session: the write-amplification warning and miss tracking work across calls, with state in `<data dir>/sessions/<id>.json` (removed after 24 hours). | unset: Claude Code's session id when Reverie runs under Claude Code, else each call is its own session |
| `RVR_COMMITTER` | The identity a reply is written as. Only a short handle derived from it is stored, never the address itself. | unset: git's `user.email` for the store, then the `committer` setting |
| `RVR_OUTPUT` | `json` makes every command print the [JSON envelope](json-output.md), as `--json` does. | unset |

Reverie reads these harness variables to name the agent and the session when the variables above are unset: `CLAUDECODE`, `CLAUDE_CODE_ENTRYPOINT` and `CLAUDE_CODE_SESSION_ID` (Claude Code), `CODEX_*` (Codex), `CURSOR_TRACE_ID` and `CURSOR_AGENT*` (Cursor), `COPILOT_AGENT*` (Copilot), `GEMINI_CLI` (Gemini CLI), `AIDER_*` (Aider). Only Claude Code exports a session id that Reverie uses.

## Commands and input

| Variable | What it does | Default |
|---|---|---|
| `RVR_PASSWORD` | The password for an encrypted value, where nothing can prompt for one (CI). `rvr` warns once that it read it; clear it after use. `--password-file <path>` is the safer route. | unset: prompt on a terminal |
| `RVR_STDIN_WAIT_MS` | How long a `set` that carries only `-a`, `--confirm` or `--no-confirm` waits for a first byte on a stdin that is open and silent before it applies the flag alone (warning `STDIN_SILENT`). `0` does not wait. | `2000` |
| `RVR_PAGER` | The pager for long output on a terminal. | `$PAGER`, else `less -FRX` |
| `SHELL` | The shell that `run` and `$(key)` references run commands in. | `/bin/sh` |
| `VISUAL`, `EDITOR` | The editor `rvr edit` opens, `VISUAL` first. | none: `edit` fails |
| `RVR_TMPFILE` | Not read from your environment: `rvr edit` sets it for the editor's command, naming the temporary file being edited. | |
| `RVR_INVOKED_AS` | Not for you to set: the development commands `npm run install-local` links (`rvr-dev`, `rvr-dev-mcp`) set it to the name they were run by, which hints then use. It is read once at start and removed, so a command `run` starts does not inherit it; the Homebrew `rvr` never reads it. | |
| `DEBUG` | `true` prints debug output, as `--debug` does. | unset |

## Front page

| Variable | What it does | Default |
|---|---|---|
| `RVR_BOOTSTRAP_MAX_BYTES` | Overrides the `bootstrap_max_response_bytes` setting: the size budget of `rvr context`. | the setting |
| `RVR_BOOTSTRAP_GIST_CHARS` | Overrides the `bootstrap_gist_chars` setting: the longest gist on an index line. | the setting |

## For Reverie's own tests

These exist for Reverie's test suite. Do not set them elsewhere.

| Variable | What it does |
|---|---|
| `RVR_TEST` | `1` or `true` marks audit and telemetry rows as test rows, which `stats` and `audit` leave out unless asked (`--include-test`). It also makes the store refuse to write inside the checkout named by `RVR_TEST_CHECKOUT`. |
| `RVR_TEST_CHECKOUT` | The Reverie checkout the test suite runs from, which a store write under `RVR_TEST` refuses to touch. |
| `RVR_DISABLE_LOCKING` | `1` lets a store write go ahead without its file lock when the lock cannot be taken. Writes otherwise fail closed. |
