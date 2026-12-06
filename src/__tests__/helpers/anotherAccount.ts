// Preloaded into a spawned CLI or MCP server (`bun --preload`): from the
// process's point of view, every file is another account's (#305 F47). One
// account cannot own a file as another, so the process's own uid moves.
const me = process.getuid?.();
if (me !== undefined) process.getuid = () => me + 1;
