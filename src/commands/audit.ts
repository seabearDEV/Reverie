import fs from 'fs';
import path from 'path';
import { queryAuditLog, tailAuditLog, getAuditPath, AuditEntry } from '../utils/audit';
import { parsePeriodDays } from '../utils';
import { color } from '../formatting';
import { isJsonMode, setResult, emitEnvelope } from '../utils/output';
import { printableName } from '../utils/keyCollision';
import { shownLogValue } from '../utils/wordWrap';

export interface AuditCommandOptions {
  period?: string;
  writes?: boolean;
  mcp?: boolean;
  cli?: boolean;
  json?: boolean;
  limit?: number;
  project?: string;
  hits?: boolean;
  misses?: boolean;
  redundant?: boolean;
  detailed?: boolean;
  follow?: boolean;
  includeTest?: boolean;
  includeSelfRef?: boolean;
  excludeSession?: string;
}

const MONTHS = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];

function formatTs(ts: number): { date: string; time: string } {
  const d = new Date(ts);
  const date = `${MONTHS[d.getMonth()]} ${String(d.getDate()).padStart(2, '0')}`;
  const time = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
  return { date, time };
}

function shortTool(tool: string): string {
  return tool.replace(/^codex_/, '');
}

function srcLabel(entry: AuditEntry): string {
  if (entry.src === 'mcp') {
    return entry.agent ? `mcp/${printableName(entry.agent)}` : 'mcp';
  }
  return 'cli';
}

function projectLabel(entry: AuditEntry): string {
  if (!entry.project) return '';
  return printableName(path.basename(entry.project));
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes}B`;
  return `${(bytes / 1024).toFixed(1)}K`;
}

function metricsLine(entry: AuditEntry): string {
  const tags: string[] = [];
  if (entry.duration !== undefined) tags.push(`${entry.duration}ms`);
  if (entry.aliasResolved) tags.push(`alias\u2192${printableName(entry.aliasResolved)}`);
  if (entry.responseSize !== undefined) tags.push(`res=${formatBytes(entry.responseSize)}`);
  if (entry.requestSize !== undefined) tags.push(`req=${formatBytes(entry.requestSize)}`);
  if (entry.hit !== undefined) tags.push(entry.hit ? 'hit' : 'miss');
  if (entry.tier !== undefined) tags.push(`tier=${entry.tier}`);
  if (entry.entryCount !== undefined) tags.push(`n=${entry.entryCount}`);
  if (entry.redundant) tags.push('redundant');
  return tags.length > 0 ? tags.join('  ') : '';
}

/**
 * A logged value or error as the log prints it, cut to `maxLen`. #305 F131:
 * a line that holds a terminal control is spelled `$'…'` (shownLogValue),
 * as a value's line is on the other text surfaces. Printed raw, a value a
 * cloned store shipped, logged when it was replaced or removed, cleared the
 * screen, retitled the window or wrote the clipboard. The `…` of a cut goes
 * after the quotes, as an index gist's does. A carriage return on its own
 * breaks the line: raw, what followed it overprinted the row. `--json` gives
 * the row as logged.
 */
function truncate(str: string, maxLen: number): string {
  if (maxLen <= 0 || str.length <= maxLen) return shownLogValue(str);
  return shownLogValue(str.slice(0, maxLen - 1)) + '\u2026';
}

// ── Shared formatting ──────────────────────────────────────────────

interface FormatContext {
  lastDate: string;
  showProject: boolean;
  detailed: boolean;
  diffMax: number;
}

/**
 * Format a single audit entry into printable lines.
 * Mutates ctx.lastDate for date collapsing across consecutive entries.
 */
function formatAuditEntry(entry: AuditEntry, ctx: FormatContext): string[] {
  const { date, time } = formatTs(entry.ts);
  const hasDiff = entry.before !== undefined || entry.after !== undefined || entry.error;

  const dateCol = date === ctx.lastDate ? '      ' : color.white(date);
  ctx.lastDate = date;

  const timeCol = color.gray(time);
  const tool = shortTool(entry.tool);
  // #305 F131: the key is the name a caller typed, the agent and the project
  // names its environment gave: one holding a control character is spelled.
  const keyStr = entry.key ? color.cyan(printableName(entry.key)) : color.gray('(bulk)');
  const srcStr = color.gray(srcLabel(entry));
  const status = entry.success ? color.green('OK') : color.red('FAIL');
  const scope = entry.scope && entry.scope !== 'auto' ? `  ${color.gray('[' + entry.scope + ']')}` : '';
  const proj = ctx.showProject ? `  ${color.gray(projectLabel(entry) || 'global')}` : '';

  const lines: string[] = [];
  lines.push(`${dateCol} ${timeCol}  ${tool}  ${keyStr}  ${srcStr}  ${status}${scope}${proj}`);

  const pad = ' '.repeat(14); // "Mon DD " (7) + "HH:MM" (5) + "  " (2) = 14
  // A value's further lines go under its first, as `get` prints them: at the margin one could pass for a row of the log.
  const detail = (lead: string, text: string): string => (lead + truncate(text, ctx.diffMax)).replace(/\n(?=[^\r\n])/g, `\n${pad}  `);
  if (entry.before !== undefined) {
    lines.push(`${pad}${color.red(detail('- ', entry.before))}`);
  }
  if (entry.after !== undefined) {
    lines.push(`${pad}${color.green(detail('+ ', entry.after))}`);
  }
  if (entry.error) {
    lines.push(`${pad}${color.red(detail('error: ', entry.error))}`);
  }
  const metrics = ctx.detailed ? metricsLine(entry) : '';
  if (metrics) {
    lines.push(`${pad}${color.gray(metrics)}`);
  }
  if (hasDiff || metrics) lines.push('');

  return lines;
}

// ── Snapshot mode ──────────────────────────────────────────────────

export function showAuditLog(key: string | undefined, options: AuditCommandOptions): void {
  const days = parsePeriodDays(options.period);
  const limit = options.limit ?? 50;

  const src = options.mcp ? 'mcp' as const : options.cli ? 'cli' as const : undefined;

  const entries = queryAuditLog({
    key,
    periodDays: days,
    writesOnly: options.writes,
    src,
    project: options.project,
    hitsOnly: options.hits,
    missesOnly: options.misses,
    redundantOnly: options.redundant,
    limit,
    includeTest: options.includeTest,
    includeSelfRef: options.includeSelfRef,
    excludeSession: options.excludeSession,
  });

  if (isJsonMode()) {
    setResult(entries);
    return;
  }

  if (entries.length === 0) {
    console.log(color.gray('No audit entries found.'));
    return;
  }

  const periodLabel = options.period === 'all' ? 'all time' : `last ${printableName(options.period ?? '30d')}`;
  console.log(color.bold(`\nAudit Log \u2014 ${periodLabel}, ${entries.length} ${entries.length === 1 ? 'entry' : 'entries'}\n`));

  const termWidth = process.stdout.columns || 80;
  const diffMax = termWidth - 14 - 2;

  const projectNames = new Set(entries.map(e => e.project ?? ''));
  const showProject = projectNames.size > 1 || (projectNames.size === 1 && !projectNames.has(''));

  const ctx: FormatContext = { lastDate: '', showProject, detailed: Boolean(options.detailed), diffMax };

  for (const entry of entries) {
    for (const line of formatAuditEntry(entry, ctx)) {
      console.log(line);
    }
  }

  // Trailing newline if last entry didn't already add one via diff/metrics
  const last = entries[entries.length - 1];
  const lastHasDetail = last.before !== undefined || last.after !== undefined || Boolean(last.error) || Boolean(options.detailed && metricsLine(last));
  if (!lastHasDetail) {
    console.log('');
  }
}

// ── Follow mode ────────────────────────────────────────────────────

function matchesFilter(entry: AuditEntry, options: AuditCommandOptions, key: string | undefined): boolean {
  const keyPrefix = key ? key + '.' : undefined;
  return (
    (options.includeTest === true || entry.test !== true) &&
    // Self-exclusion (#134): follow mode does not stream the observability
    // calls of other shells watching the same log unless asked to.
    (options.includeSelfRef === true || entry.selfRef !== true) &&
    // #135: a watcher agent excludes its own session's traffic
    (!options.excludeSession || entry.session !== options.excludeSession) &&
    (!key || entry.key === key || !!entry.key?.startsWith(keyPrefix!)) &&
    (!options.writes || entry.op === 'write') &&
    (!options.mcp || entry.src === 'mcp') &&
    (!options.cli || entry.src === 'cli') &&
    (!options.project || entry.project === options.project) &&
    (!options.hits || entry.hit === true) &&
    (!options.misses || entry.hit === false) &&
    (!options.redundant || entry.redundant === true)
  );
}

export function followAuditLog(key: string | undefined, options: AuditCommandOptions): Promise<void> {
  const auditPath = getAuditPath();
  const termWidth = process.stdout.columns || 80;
  const diffMax = termWidth - 14 - 2;
  const ctx: FormatContext = { lastDate: '', showProject: true, detailed: Boolean(options.detailed), diffMax };

  // Watch mode (#135): in JSON mode the stream is NDJSON \u2014 one raw
  // AuditEntry per line, no envelope. An unbounded stream can't satisfy the
  // single-envelope contract (#117 WS1), and watcher agents want machine
  // rows, not rendered text. Banner/spacing stay on the human path only.
  const json = isJsonMode();

  if (!json) console.log(color.bold('\nFollowing audit log\u2026 (Ctrl+C to stop)\n'));

  // Drain any entries already in the cache so tailAuditLog starts clean
  tailAuditLog();

  const onFileChange = (): void => {
    const newEntries = tailAuditLog();
    for (const entry of newEntries) {
      if (!matchesFilter(entry, options, key)) continue;
      if (json) {
        process.stdout.write(JSON.stringify(entry) + '\n');
      } else {
        for (const line of formatAuditEntry(entry, ctx)) {
          console.log(line);
        }
      }
    }
  };

  fs.watchFile(auditPath, { interval: 250 }, onFileChange);

  return new Promise<void>((resolve) => {
    const cleanup = (): void => {
      fs.unwatchFile(auditPath, onFileChange);
      if (json) {
        // Mark the envelope emitted with a no-op writer so the main()
        // fallback doesn't append an envelope line after the NDJSON stream.
        emitEnvelope(() => { /* stream mode: rows only, no envelope */ });
      } else {
        console.log('');
      }
      resolve();
    };
    process.on('SIGINT', cleanup);
    process.on('SIGTERM', cleanup);
  });
}
