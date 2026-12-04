// Preloaded into a spawned MCP server (`bun --preload`): every async append
// (the audit, telemetry and miss-path rows, utils/jsonl.ts) starts writing
// a second late, so a reply sent before its rows are written arrives before
// them (#305 F19).
import fs from 'fs';

type Append = (...args: unknown[]) => void;
const append = fs.appendFile.bind(fs) as Append;
(fs as unknown as { appendFile: Append }).appendFile = (...args) => { setTimeout(() => { append(...args); }, 1000); };
