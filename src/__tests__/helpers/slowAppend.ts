// Preloaded into a spawned MCP server (`bun --preload`): every async append
// (the audit, telemetry and miss-path rows, utils/jsonl.ts) starts writing
// late, so a reply sent before its rows are written arrives before them
// (#305 F19). A miss-path row starts two seconds late, the others one, so a
// reply that waits for the audit and telemetry rows alone still arrives
// before it (#305 F92).
import fs from 'fs';

type Append = (...args: unknown[]) => void;
const append = fs.appendFile.bind(fs) as Append;
(fs as unknown as { appendFile: Append }).appendFile = (...args) => {
  const delay = String(args[0]).endsWith('miss-paths.jsonl') ? 2000 : 1000;
  setTimeout(() => { append(...args); }, delay);
};
