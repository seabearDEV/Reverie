import { color } from '../formatting';
import { loadAuditLog, AuditEntry } from '../utils/audit';
import { parsePeriodDays } from '../utils';
import { isJsonMode, setResult } from '../utils/output';

// Co-occurrence analysis on audit.jsonl (#83). Surfaces which entries get
// pulled in the same focused-read sessions — the implicit topology of the
// knowledge base that nobody wrote down explicitly.
//
// Signal source: reverie_get calls with a specific key. Bootstraps (reverie_context)
// are deliberately excluded — they load bulk context, so every session would
// co-occur everything with everything and drown out the focused-read signal.
// reverie_find is also excluded because its results cluster by query shape, not
// by "entries you reach for together."

export interface TopologyPair {
  a: string;
  b: string;
  /** Number of distinct sessions in which both a and b were read. */
  sessions: number;
}

export interface TopologyStats {
  period: string;
  /** Total sessions that had at least one qualifying read. */
  sessionCount: number;
  /** Entries that appeared in at least one qualifying read. */
  entryCount: number;
  pairs: TopologyPair[];
  /** Entries read at least once but never co-occurring with another entry. */
  isolated: string[];
}

/** Canonical a-b ordering so pair counts don't double. */
function pairKey(a: string, b: string): string {
  return a < b ? `${a}\0${b}` : `${b}\0${a}`;
}

/** Extract the two entries from a pair key produced by pairKey(). */
function unpairKey(key: string): [string, string] {
  const [a, b] = key.split('\0');
  return [a, b];
}

/**
 * Decide whether an audit entry is a focused read that should feed the
 * co-occurrence graph. See module comment for the rationale.
 */
function isFocusedRead(e: AuditEntry): boolean {
  if (e.op !== 'read') return false;
  if (!e.success) return false;
  if (e.hit === false) return false;        // misses tell us nothing about adjacency
  if (!e.key) return false;                 // must target a specific entry
  if (e.tool === 'reverie_context') return false;
  if (e.tool === 'reverie_find') return false;
  if (e.tool === 'reverie_stale') return false;
  if (e.tool === 'reverie_export') return false;
  if (e.tool === 'reverie_alias_list') return false;
  return true;
}

export function computeTopology(periodDays = 0): TopologyStats {
  const all = loadAuditLog();
  const cutoff = periodDays > 0 ? Date.now() - periodDays * 86_400_000 : 0;
  const entries = cutoff > 0 ? all.filter(e => e.ts >= cutoff) : all;
  return computeTopologyFromEntries(entries, periodDays);
}

/** Pure co-occurrence computation over a caller-supplied audit slice. Split
 *  from computeTopology so tests can inject entries without touching disk. */
export function computeTopologyFromEntries(entries: AuditEntry[], periodDays = 0): TopologyStats {
  // Group focused reads by session → set of distinct keys accessed.
  const sessionReads = new Map<string, Set<string>>();
  for (const e of entries) {
    if (!isFocusedRead(e)) continue;
    const key = e.aliasResolved ?? e.key!;
    if (!sessionReads.has(e.session)) sessionReads.set(e.session, new Set());
    sessionReads.get(e.session)!.add(key);
  }

  // Collect all entries that appeared in any session.
  const seenEntries = new Set<string>();
  for (const keys of sessionReads.values()) {
    for (const k of keys) seenEntries.add(k);
  }

  // Accumulate co-occurrence across sessions.
  const pairCounts = new Map<string, number>();
  const hasPair = new Set<string>(); // entries that co-occurred at least once
  for (const keys of sessionReads.values()) {
    if (keys.size < 2) continue;
    const arr = [...keys];
    for (let i = 0; i < arr.length; i++) {
      for (let j = i + 1; j < arr.length; j++) {
        const pk = pairKey(arr[i], arr[j]);
        pairCounts.set(pk, (pairCounts.get(pk) ?? 0) + 1);
        hasPair.add(arr[i]);
        hasPair.add(arr[j]);
      }
    }
  }

  const pairs: TopologyPair[] = [...pairCounts.entries()]
    .map(([pk, count]) => {
      const [a, b] = unpairKey(pk);
      return { a, b, sessions: count };
    })
    .sort((x, y) => y.sessions - x.sessions || (x.a < y.a ? -1 : 1));

  const isolated = [...seenEntries].filter(k => !hasPair.has(k)).sort();

  return {
    period: periodDays > 0 ? `${periodDays}d` : 'all',
    sessionCount: sessionReads.size,
    entryCount: seenEntries.size,
    pairs,
    isolated,
  };
}

/** Escape a string for use inside a graphviz node label. */
function dotEscape(s: string): string {
  return s
    .replace(/\\/g, '\\\\')
    .replace(/"/g, '\\"');
}

/** Produce a minimal graphviz DOT document for the pairs. Nodes are entry
 *  keys; edges carry the co-occurrence count as a label and a weight that
 *  layout engines use to keep heavy pairs closer. */
export function topologyToDot(stats: TopologyStats, minSessions = 1): string {
  const lines: string[] = [];
  lines.push('graph codexTopology {');
  lines.push('  graph [overlap=false, splines=true];');
  lines.push('  node [shape=box, style=rounded, fontname="Menlo,Monaco,monospace"];');

  const shown = stats.pairs.filter(p => p.sessions >= minSessions);
  const nodesShown = new Set<string>();
  for (const p of shown) {
    nodesShown.add(p.a);
    nodesShown.add(p.b);
  }
  for (const key of nodesShown) {
    lines.push(`  "${dotEscape(key)}";`);
  }
  for (const { a, b, sessions } of shown) {
    lines.push(`  "${dotEscape(a)}" -- "${dotEscape(b)}" [label="${sessions}", weight=${sessions}];`);
  }
  lines.push('}');
  return lines.join('\n');
}

export interface TopologyOptions {
  period?: string | undefined;
  limit?: number | undefined;
  minSessions?: number | undefined;
  dot?: boolean | undefined;
  json?: boolean | undefined;
}

export function showTopology(options: TopologyOptions = {}): void {
  const periodDays = parsePeriodDays(options.period);
  const stats = computeTopology(periodDays);
  const minSessions = options.minSessions ?? 1;
  const limit = options.limit ?? 20;

  if (options.dot) {
    const dot = topologyToDot(stats, minSessions);
    // In JSON mode the DOT document rides inside the envelope's result so the
    // single-envelope guarantee holds.
    if (isJsonMode()) setResult({ dot });
    else console.log(dot);
    return;
  }

  if (isJsonMode()) {
    const filteredPairs = stats.pairs.filter(p => p.sessions >= minSessions).slice(0, limit);
    setResult({ ...stats, pairs: filteredPairs });
    return;
  }

  if (stats.sessionCount === 0) {
    console.log(color.gray(`No qualifying read sessions in the last ${stats.period}. Use the codex more and try again.`));
    return;
  }

  console.log(color.bold(`\nCodex Topology (${stats.period === 'all' ? 'all time' : `last ${stats.period}`})`));
  const count = (n: number, one: string, many: string): string => `${n} ${n === 1 ? one : many}`;
  console.log(color.gray(`${count(stats.sessionCount, 'session', 'sessions')}, ${count(stats.entryCount, 'entry', 'entries')}, ${count(stats.pairs.length, 'pair', 'pairs')}\n`));

  const visible = stats.pairs.filter(p => p.sessions >= minSessions).slice(0, limit);
  if (visible.length === 0) {
    console.log(color.gray(`No pairs at or above ${minSessions} sessions. Try --min-sessions 1.`));
  } else {
    console.log(color.bold(`Top pairs (read together in at least ${minSessions} session${minSessions === 1 ? '' : 's'}):`));
    const pad = Math.max(...visible.map(p => p.a.length));
    for (const { a, b, sessions } of visible) {
      const countTag = color.gray(`(${sessions} session${sessions === 1 ? '' : 's'})`);
      console.log(`  ${color.cyan(a.padEnd(pad))}  ${color.gray('↔')}  ${color.cyan(b)}  ${countTag}`);
    }
  }

  if (stats.isolated.length > 0) {
    console.log('');
    console.log(color.bold('Isolated entries (read but never co-occurring):'));
    for (const key of stats.isolated) {
      console.log(`  ${color.gray(key)}`);
    }
  }

  console.log('');
  console.log(color.gray('Signal source: focused reverie_get reads with a specific key.'));
  console.log(color.gray('Bootstraps (reverie_context) and searches (reverie_find) are excluded.'));
}
