// #305 F71 (siblings found fixing it, in process): the `--size-only` table
// printed "   1 entries" and `rvr topology` "1 sessions, 1 entries, 1 pairs".
// A count of one is singular; the table's columns stay aligned.
import { describe, it, expect, vi } from 'vitest';
import { formatContextSizeReport, type ContextSizeReport } from '../commands/context';
import { showTopology } from '../commands/topology';
import * as audit from '../utils/audit';
import type { AuditEntry } from '../utils/audit';

describe('a count of one is singular (#305 F71)', () => {
  it('the --size-only table: "1 entry", columns aligned with "2 entries"', () => {
    const report: ContextSizeReport = {
      tier: 'standard',
      namespaces: [{ ns: 'arch', entries: 1, bytes: 10, shape: 'full' }, { ns: 'context', entries: 2, bytes: 20, shape: 'full' }],
      totalEntries: 3, totalBytes: 30, overheadBytes: 0, budgetBytes: 1000, fitsBudget: true, pinned: ['project'],
    };
    const lines = formatContextSizeReport(report).split('\n');
    const arch = lines.find(l => l.trimStart().startsWith('arch'))!;
    const ctx = lines.find(l => l.trimStart().startsWith('context'))!;
    expect(arch).toMatch(/ 1 entry {3}/);
    expect(ctx).toMatch(/ 2 entries {2}/);
    expect(arch.indexOf('10B')).toBe(ctx.indexOf('20B'));
    expect(formatContextSizeReport({ ...report, namespaces: [report.namespaces[0]!], totalEntries: 1 })).not.toContain('1 entries');
  });

  it('rvr topology: "1 session, 2 entries, 1 pair"', () => {
    const row = (key: string): AuditEntry => ({ ts: Date.now(), session: 's1', src: 'mcp', tool: 'reverie_get', op: 'read', success: true, hit: true, key });
    const load = vi.spyOn(audit, 'loadAuditLog').mockReturnValue([row('arch.a'), row('arch.b')]);
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      showTopology();
      const out = log.mock.calls.map(c => String(c[0])).join('\n');
      expect(out).toContain('1 session, 2 entries, 1 pair');
    } finally {
      log.mockRestore();
      load.mockRestore();
    }
  });
});
