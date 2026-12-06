import path from 'path';

/**
 * #305 F101: the name bin/rvr-dev or bin/rvr-dev-mcp (what npm links) was
 * run by. Bun gives a script started through a link the link's target as
 * argv[1], never the link. Read once and removed, so a command this process
 * runs does not inherit it.
 */
const LAUNCHED_AS = process.env.RVR_INVOKED_AS;
delete process.env.RVR_INVOKED_AS;

/**
 * #305 F99: the CLI beside each name the standalone MCP entry starts under
 * (mcp-server.ts's auto-start line). A hint the server gives names a
 * command to run in a shell: the server's own name starts a server.
 */
const CLI_BESIDE_SERVER: Record<string, string> = {
  'mcp-server.js': 'index.js',
  'rvr-dev-mcp': 'rvr-dev',
  'rvr-mcp': 'rvr',
};

/** The name of the CLI, for a hint that names a command: the invoked name, or the CLI's beside an MCP server's. */
export function getBinaryName(): string {
  const name = getInvokedName();
  return CLI_BESIDE_SERVER[name] ?? name;
}

/** The name this process was invoked as (the MCP server's included). */
export function getInvokedName(): string {
  const arg1 = process.argv[1];
  // bun --compile: argv[0] is "bun", argv[1] is "/$bunfs/root/<build-time-outfile>".
  // Neither reflects the runtime invocation name. process.execPath IS the actual
  // path the user invoked (or the symlink target), so basename gives the right
  // command name (e.g. "rvr-beta" when invoked via `rvr-beta`).
  if (arg1?.startsWith('/$bunfs/')) {
    return path.basename(process.execPath);
  }
  // In normal Node.js (including npm link), argv[1] is a script file path (contains /)
  // In SEA mode, argv[1] is the first user argument (e.g. "get") or undefined
  if (arg1 && (arg1.includes('/') || arg1.includes('\\'))) {
    if (LAUNCHED_AS && !/[/\\]/.test(LAUNCHED_AS)) return LAUNCHED_AS;
    return path.basename(arg1);
  }
  // SEA binary: argv[0] is the binary itself (e.g. /usr/local/bin/rvr)
  return path.basename(process.argv[0] ?? 'rvr');
}
