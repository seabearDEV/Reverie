// #226 forum slice 8 (docs/design-189-forum-threads.md, #226): open questions
// on the front page, in-process.
//
// - A question is a committed `question` reply still open, or the same key or
//   `find` query missed in two sessions within 14 days, in the store the
//   front page reads, and not answered since: by a writeback, an entry at the
//   key or under it, or an alias by that name. Age retires both kinds.
// - At most five lines, after the aliases; absent at essential; under budget
//   pressure the section collapses to one line before anything is demoted.
// - A front page with no question is byte for byte what it was.
import fs from 'fs';
import path from 'path';
import {
  composeContext, contextJsonResult, openQuestionsFor, threadLookup, computeContextSizeReport, formatContextSizeReport,
  emptyPageLines, MCP_HINTS, cliHints, type ComposeOptions,
} from '../commands/context';
import { clearStoreCaches } from '../store';
import { clearProjectFileCache } from '../utils/paths';
import { writeReply, type ThreadSummary } from '../utils/replies';
import { HANDOFF_KEY } from '../utils/handoff';
import type { MissPath } from '../utils/telemetry';
import {
  missQuestions, replyQuestions, orderQuestions, questionSectionLines, collapsedQuestionLine, questionSectionBytes,
  formatQuestionLine, missTextLabel, rowInView, type OpenQuestion,
} from '../utils/openQuestions';
import { useTempGlobalStore, otherProcess, seed } from './helpers/interleave';

const DAY = 86_400_000;
const NOW = Date.UTC(2026, 11, 2, 12, 0, 0);
const P = '/work/proj';

function row(daysAgo: number, session: string, key: string, over: Partial<MissPath> = {}): MissPath {
  const ts = NOW - daysAgo * DAY;
  return {
    ts, session, namespace: key === '' ? '*' : key.split('.')[0], key, toolCalls: 0, explorationBytes: 0,
    resolution: 'moved_on', resolvedAt: ts + 1000, project: P, ...over,
  };
}
const inProjectView = { project: P, projectId: 'github.com/a/b' };
const never = (): boolean => false;
const keysOf = (qs: OpenQuestion[]): string[] => qs.map(q => q.key);

describe('missQuestions', () => {
  it('a key missed in two sessions within 14 days is a question; one session is not', () => {
    const qs = missQuestions([row(1, 's1', 'arch.a'), row(2, 's2', 'arch.a'), row(1, 's1', 'arch.b'), row(3, 's1', 'arch.b')], inProjectView, never, NOW);
    expect(qs).toEqual([{ from: 'miss', key: 'arch.a', sessions: 2, last: NOW - DAY }]);
  });

  it('age retires it: a miss older than 14 days does not count', () => {
    expect(missQuestions([row(1, 's1', 'k'), row(15, 's2', 'k')], inProjectView, never, NOW)).toEqual([]);
    expect(missQuestions([row(1, 's1', 'k'), row(14, 's2', 'k')], inProjectView, never, NOW)).toHaveLength(1);
  });

  it('namespace-wide rows (an empty key) are left out', () => {
    expect(missQuestions([row(1, 's1', ''), row(2, 's2', '')], inProjectView, never, NOW)).toEqual([]);
  });

  it('a writeback answers the misses before it, its own included; two sessions after it ask again', () => {
    const before = [row(3, 's1', 'context.x'), row(2, 's2', 'context.x', { resolution: 'writeback' })];
    expect(missQuestions(before, inProjectView, never, NOW)).toEqual([]);
    // A session that missed before the writeback and moved on after it is answered too.
    const straddling = [row(3, 's1', 'context.x', { resolvedAt: NOW - DAY }), row(2.5, 's2', 'context.x', { resolution: 'writeback' })];
    expect(missQuestions(straddling, inProjectView, never, NOW)).toEqual([]);
    const again = [...before, row(1, 's3', 'context.x'), row(0.5, 's4', 'context.x')];
    expect(missQuestions(again, inProjectView, never, NOW)).toEqual([{ from: 'miss', key: 'context.x', sessions: 2, last: NOW - 0.5 * DAY }]);
  });

  it('keys compare as replies fold them, and the line names the newest spelling', () => {
    const qs = missQuestions([row(2, 's1', 'Arch.API'), row(1, 's2', 'arch.api')], inProjectView, never, NOW);
    expect(qs).toEqual([{ from: 'miss', key: 'arch.api', sessions: 2, last: NOW - DAY }]);
  });

  it('a key the store answers now is no question', () => {
    const rows = [row(1, 's1', 'arch.a'), row(2, 's2', 'arch.a'), row(1, 's1', 'arch.b'), row(2, 's2', 'arch.b')];
    expect(keysOf(missQuestions(rows, inProjectView, k => k === 'arch.a', NOW))).toEqual(['arch.b']);
  });

  it('two misses in one session are one session', () => {
    expect(missQuestions([row(1, 's1', 'k'), row(2, 's1', 'k')], inProjectView, never, NOW)).toEqual([]);
  });

  it('a row that is not one is left out, alone (review of #332, R1, R2)', () => {
    const good = [row(1, 's1', 'k'), row(2, 's2', 'k')];
    const bad = [
      null, 7, 'text', { ...row(1, 's3', 'x'), ts: 1e300 }, { ...row(1, 's4', 'x'), ts: Number.NaN },
      { ...row(1, 's5', 'x'), ts: '1' }, { ...row(1, 's6', 'x'), ts: Infinity },
    ] as unknown as MissPath[];
    const qs = missQuestions([...bad, ...good], inProjectView, never, NOW);
    expect(qs).toEqual([{ from: 'miss', key: 'k', sessions: 2, last: NOW - DAY }]);
    expect(() => questionSectionLines(qs)).not.toThrow();
  });

  it('a row dated after now waits until it is not, then ages out as any does (review of #332, R1)', () => {
    const later = [row(-1, 's1', 'k'), row(-2, 's2', 'k')];
    expect(missQuestions(later, inProjectView, never, NOW)).toEqual([]);
    expect(missQuestions(later, inProjectView, never, NOW + 3 * DAY)).toHaveLength(1);
    expect(missQuestions(later, inProjectView, never, NOW + 17 * DAY)).toEqual([]);
  });

  it('a writeback dated after now answers nothing until it is not (confirmation pass of #332, b)', () => {
    const misses = [row(2, 's1', 'k'), row(1, 's2', 'k')];
    const farResolved = row(3, 's3', 'k', { resolution: 'writeback', resolvedAt: 1e300 });
    const farTs = { ...row(3, 's3', 'k', { resolution: 'writeback' }), ts: 1e300, resolvedAt: undefined } as unknown as MissPath;
    for (const wb of [farResolved, farTs]) {
      expect(missQuestions([...misses, wb], inProjectView, never, NOW)).toHaveLength(1);
    }
    const tomorrow = row(3, 's3', 'k', { resolution: 'writeback', resolvedAt: NOW + DAY });
    expect(missQuestions([...misses, tomorrow], inProjectView, never, NOW)).toHaveLength(1);
    expect(missQuestions([...misses, tomorrow], inProjectView, never, NOW + 2 * DAY)).toEqual([]);
  });

  it('a writeback with no usable resolvedAt is dated at its own time', () => {
    const rows = [row(3, 's1', 'k'), row(2, 's2', 'k', { resolution: 'writeback', resolvedAt: Number.NaN }), row(1, 's3', 'k'), row(0.5, 's4', 'k')];
    expect(missQuestions(rows, inProjectView, never, NOW)).toEqual([{ from: 'miss', key: 'k', sessions: 2, last: NOW - 0.5 * DAY }]);
  });

  it('a row with no key or no time does not fail it', () => {
    const broken = [{ ...row(1, 's1', 'k'), key: undefined }, { ...row(1, 's2', 'k'), ts: undefined }] as unknown as MissPath[];
    expect(missQuestions([...broken, row(1, 's3', 'k')], inProjectView, never, NOW)).toEqual([]);
  });
});

describe('rowInView: the store the front page reads', () => {
  it('a project front page counts its own rows, by directory or by projectId', () => {
    expect(rowInView({ project: P }, inProjectView)).toBe(true);
    expect(rowInView({ project: '/other/checkout', projectId: 'github.com/a/b' }, inProjectView)).toBe(true);
    expect(rowInView({ project: '/other', projectId: 'github.com/c/d' }, inProjectView)).toBe(false);
    expect(rowInView({}, inProjectView)).toBe(false);
  });

  it('a global front page counts rows with no project, those written before slice 2 among them', () => {
    expect(rowInView({}, { project: undefined })).toBe(true);
    expect(rowInView({ project: P }, { project: undefined })).toBe(false);
    expect(rowInView({ projectId: 'x' }, { project: undefined })).toBe(false);
  });
});

describe('replyQuestions', () => {
  const t = (openQuestions: number, daysAgo: number): ThreadSummary => ({
    key: 'k', count: 3, last: { created: NOW - daysAgo * DAY, by: 'ada-e814' }, openQuestions, changed: 0,
  });
  it('an open question asked within 14 days; age and an answer retire it', () => {
    expect(replyQuestions([['arch.a', t(2, 1)], ['arch.b', t(0, 1)], ['arch.c', t(1, 15)]], NOW))
      .toEqual([{ from: 'reply', key: 'arch.a', count: 2, last: NOW - DAY, by: 'ada-e814' }]);
  });
});

describe('order and lines', () => {
  const reply = (key: string, daysAgo: number): OpenQuestion => ({ from: 'reply', key, count: 1, last: NOW - daysAgo * DAY, by: 'ada-e814' });
  const miss = (key: string, sessions: number, daysAgo: number): OpenQuestion => ({ from: 'miss', key, sessions, last: NOW - daysAgo * DAY });

  it('committed questions first, newest first; then misses by sessions, then newest', () => {
    const qs = orderQuestions([miss('m1', 2, 1), reply('r1', 3), miss('m2', 4, 5), reply('r2', 1), miss('m3', 2, 0.5)]);
    expect(keysOf(qs)).toEqual(['r2', 'r1', 'm2', 'm3', 'm1']);
  });

  it('a line per kind, dates in UTC', () => {
    expect(formatQuestionLine({ from: 'reply', key: 'arch.api', count: 2, last: Date.UTC(2026, 10, 28, 23, 59), by: 'kory-3fa2' }))
      .toBe('  arch.api: 2 questions, last 2026-11-28 by kory-3fa2');
    expect(formatQuestionLine({ from: 'reply', key: 'arch.api', count: 1, last: Date.UTC(2026, 10, 28), by: 'kory-3fa2' }))
      .toBe('  arch.api: 1 question, last 2026-11-28 by kory-3fa2');
    expect(formatQuestionLine({ from: 'miss', key: 'arch.storeTransactions', sessions: 3, last: Date.UTC(2026, 10, 26), }))
      .toBe('  arch.storeTransactions: missed in 3 sessions, last 2026-11-26 (local)');
  });

  it('a missed text that is not a plain key is quoted, cut, and stays one line', () => {
    expect(missTextLabel('caddy reload')).toBe('"caddy reload"');
    expect(missTextLabel('a\nb')).toBe('"a\\nb"');
    expect(missTextLabel('café.menu')).toBe('café.menu');
    // A plain key is cut, not quoted (review of #332, R9).
    expect(missTextLabel(`arch.${'a'.repeat(70)}`)).toBe(`arch.${'a'.repeat(55)}…`);
    const long = 'genai|GenAI|\\bAI\\b|LLM|four services|four-item|the four |Bicameral|and more';
    const label = missTextLabel(long);
    expect(label).toBe(JSON.stringify(`${long.slice(0, 60)}…`));
    expect(label).not.toContain('\n');
  });

  it('at most five lines; the header counts the rest', () => {
    const six = [1, 2, 3, 4, 5, 6].map(i => miss(`k${i}`, 2, i));
    const lines = questionSectionLines(six);
    expect(lines).toHaveLength(6);
    expect(lines[0]).toBe('Open questions (5 of 6):');
    expect(questionSectionLines(six.slice(0, 5))[0]).toBe('Open questions:');
    expect(questionSectionLines([])).toEqual([]);
    expect(questionSectionBytes([])).toBe(0);
  });

  it('none of the section\'s own words reads as a miss to MCP hit detection', () => {
    // mcp-server.ts MISS_PATTERNS: a reverie_context response containing one counts as a miss.
    const patterns = ['not found', 'no entries found', 'no entries stored', 'no results found', 'no aliases defined', 'no audit entries'];
    const text = [
      ...questionSectionLines([reply('arch.a', 1), ...[1, 2, 3, 4, 5].map(i => miss(`k${i}`, 2, i))]),
      collapsedQuestionLine(7, MCP_HINTS.full), collapsedQuestionLine(7, cliHints().full),
    ].join('\n').toLowerCase();
    for (const p of patterns) expect(text).not.toContain(p);
  });
});

describe('composeContext with open questions', () => {
  const opts = (over: Partial<ComposeOptions> = {}): ComposeOptions => ({
    tier: 'standard', meta: {}, aliases: {}, budgetBytes: 1_000_000, gistChars: 160, hints: MCP_HINTS, ...over,
  });
  const qs: OpenQuestion[] = [
    { from: 'reply', key: 'arch.api', count: 1, last: NOW, by: 'ada-e814' },
    { from: 'miss', key: 'arch.gone', sessions: 3, last: NOW - DAY },
  ];
  const flat = { 'project.a': 'alpha', 'arch.api': 'the api', 'conventions.c': 'x'.repeat(400) };

  it('five at standard; every one at full, as the collapsed line promises (review of #332, R3)', () => {
    const seven: OpenQuestion[] = [1, 2, 3, 4, 5, 6, 7].map(i => ({ from: 'miss', key: `k${i}`, sessions: 2, last: NOW - i * DAY }));
    const standard = composeContext(flat, opts({ questions: seven }));
    expect(standard.questionLines[0]).toBe('Open questions (5 of 7):');
    expect(standard.questionLines).toHaveLength(6);
    expect((contextJsonResult(standard).questions as { shown: unknown[] }).shown).toHaveLength(5);
    const full = composeContext(flat, opts({ questions: seven, tier: 'full', budgetBytes: 10 }));
    expect(full.questionLines[0]).toBe('Open questions:');
    expect(full.questionLines).toHaveLength(8);
    expect(contextJsonResult(full).questions).toEqual(expect.objectContaining({ count: 7, shown: expect.any(Array) }));
    expect((contextJsonResult(full).questions as { shown: unknown[] }).shown).toHaveLength(7);
  });

  it('lists the section at standard and full, and not at essential', () => {
    const p = composeContext(flat, opts({ questions: qs }));
    expect(p.questionLines).toEqual(questionSectionLines(qs));
    expect(composeContext(flat, opts({ questions: qs, tier: 'full', budgetBytes: 10 })).questionLines).toEqual(questionSectionLines(qs));
    const essential = composeContext(flat, opts({ questions: qs, tier: 'essential' }));
    expect(essential.questionLines).toEqual([]);
    expect(contextJsonResult(essential)).not.toHaveProperty('questions');
  });

  it('with no question, the payload and JSON are what they were without', () => {
    const without = composeContext(flat, opts());
    const none = composeContext(flat, opts({ questions: [] }));
    expect(none).toEqual(without);
    expect(contextJsonResult(none)).toEqual(contextJsonResult(without));
    expect(contextJsonResult(none)).not.toHaveProperty('questions');
  });

  it('JSON: result.questions, the count and the lines shown', () => {
    expect(contextJsonResult(composeContext(flat, opts({ questions: qs }))).questions).toEqual({
      count: 2,
      shown: [
        { key: 'arch.api', from: 'reply', count: 1, last: new Date(NOW).toISOString(), by: 'ada-e814' },
        { key: 'arch.gone', from: 'miss', sessions: 3, last: new Date(NOW - DAY).toISOString(), local: true },
      ],
    });
  });

  it('the budget: an exact fit lists them; a byte less collapses them, with nothing demoted; less still demotes', () => {
    let exact = 0;
    while (composeContext(flat, opts({ questions: qs, budgetBytes: exact })).degraded) exact += 1;
    const fits = composeContext(flat, opts({ questions: qs, budgetBytes: exact }));
    expect(fits.questionLines).toEqual(questionSectionLines(qs));

    const tight = composeContext(flat, opts({ questions: qs, budgetBytes: exact - 1 }));
    expect(tight.questionsCollapsed).toBe(true);
    expect(tight.questionLines).toEqual([collapsedQuestionLine(2, MCP_HINTS.full)]);
    expect(tight.demoted).toEqual([]);
    expect(tight.gistShrunk).toBe(false);
    expect(tight.shed).toEqual([]);
    expect(tight.degraded).toBe(true);
    expect(contextJsonResult(tight).questions).toEqual({ count: 2, shown: [] });

    // Collapsed, the section frees exactly what the step before demoting needs.
    const saved = questionSectionBytes(questionSectionLines(qs)) - questionSectionBytes([collapsedQuestionLine(2, MCP_HINTS.full)]);
    expect(composeContext(flat, opts({ questions: qs, budgetBytes: exact - saved })).demoted).toEqual([]);
    expect(composeContext(flat, opts({ questions: qs, budgetBytes: exact - saved - 1 })).demoted.map(s => s.label)).toEqual(['conventions.*']);
  });

  it('a section no longer than its collapsed line is left listed', () => {
    const short: OpenQuestion[] = [{ from: 'miss', key: 'a', sessions: 2, last: NOW }];
    expect(questionSectionBytes(questionSectionLines(short))).toBeLessThan(questionSectionBytes([collapsedQuestionLine(1, MCP_HINTS.full)]));
    const p = composeContext(flat, opts({ questions: short, budgetBytes: 100 }));
    expect(p.questionsCollapsed).toBe(false);
    expect(p.questionLines).toEqual(questionSectionLines(short));
  });
});

describe('openQuestionsFor: the store in view, and what answers a key', () => {
  const tmp = useTempGlobalStore();

  const writeRows = (rows: MissPath[]): void => {
    fs.writeFileSync(path.join(tmp.root, 'miss-paths.jsonl'), rows.map(r => `${JSON.stringify(r)}\n`).join(''));
  };
  const now = Date.now();
  const missed = (key: string, project?: string): MissPath[] => ['s1', 's2'].map((session, i) => ({
    ts: now - (i + 1) * 60_000, session, namespace: key.split('.')[0], key, toolCalls: 0, explorationBytes: 0,
    resolution: 'moved_on' as const, resolvedAt: now, ...(project !== undefined && { project }),
  }));

  function inProject(fn: (projectRoot: string, storeDir: string) => void): void {
    const projectRoot = path.join(tmp.root, 'proj');
    const storeDir = path.join(projectRoot, '.reverie');
    fs.mkdirSync(storeDir, { recursive: true });
    const saved = { noProject: process.env.RVR_NO_PROJECT, project: process.env.RVR_PROJECT };
    delete process.env.RVR_NO_PROJECT;
    process.env.RVR_PROJECT = storeDir;
    clearProjectFileCache();
    clearStoreCaches();
    try {
      fn(projectRoot, storeDir);
    } finally {
      if (saved.project === undefined) delete process.env.RVR_PROJECT; else process.env.RVR_PROJECT = saved.project;
      if (saved.noProject !== undefined) process.env.RVR_NO_PROJECT = saved.noProject;
      clearProjectFileCache();
    }
  }

  it('outside a project: rows with no project, answered by an entry, one under the key, or an alias', () => {
    seed({ entries: { arch: { here: 'h', ns: { child: 'c' } } }, aliases: { short: 'arch.here' } });
    writeRows([...missed('arch.here'), ...missed('ARCH.NS'), ...missed('short'), ...missed('arch.open'), ...missed('proj.only', '/elsewhere')]);
    expect(keysOf(openQuestionsFor(undefined, [], undefined))).toEqual(['arch.open']);
  });

  it('in a project: its own rows on the default page, rows with no project under -G', () => {
    seed({ entries: { g: { only: 'g' } } });
    inProject((projectRoot, storeDir) => {
      otherProcess(storeDir).save({ entries: { p: { only: 'p' } }, aliases: {}, confirm: {} });
      clearStoreCaches();
      // A global entry answers a project miss: a default read would find it.
      writeRows([...missed('p.open', projectRoot), ...missed('g.only', projectRoot), ...missed('g.open'), ...missed('p.only')]);
      expect(keysOf(openQuestionsFor(undefined, [], undefined))).toEqual(['p.open']);
      expect(keysOf(openQuestionsFor('project', [], undefined))).toEqual(['p.open']);
      // A project entry does not answer a miss in the global store.
      expect(keysOf(openQuestionsFor('global', [], undefined))).toEqual(['g.open', 'p.only']);
    });
  });

  it('committed questions of the keys listed, from their threads; a later non-question reply answers one', () => {
    seed({ entries: { arch: { api: 'the api', other: 'o' } } });
    writeReply(tmp.storeDir, { key: 'arch.api', type: 'question', text: 'still v2?', by: 'ada-e814' });
    const lookup = (): ((k: string) => ThreadSummary | undefined) => threadLookup('global')!;
    expect(openQuestionsFor('global', ['arch.api', 'arch.other'], lookup())).toEqual([
      expect.objectContaining({ from: 'reply', key: 'arch.api', count: 1, by: 'ada-e814' }),
    ]);
    // Only the keys listed take part.
    expect(openQuestionsFor('global', ['arch.other'], lookup())).toEqual([]);
    writeReply(tmp.storeDir, { key: 'arch.api', type: 'note', text: 'yes', by: 'bob-0a1b', now: Date.now() + 1000 });
    expect(openQuestionsFor('global', ['arch.api'], lookup())).toEqual([]);
  });

  it('a handoff thread answers a miss of the handoff key: get opens it with no post (review of #332, R5)', () => {
    seed({ entries: { a: { b: 'c' } } });
    writeRows([...missed(HANDOFF_KEY)]);
    expect(keysOf(openQuestionsFor(undefined, [], undefined))).toEqual([HANDOFF_KEY]);
    writeReply(tmp.storeDir, { key: HANDOFF_KEY, type: 'note', text: 'where things stand', by: 'ada-e814' });
    clearStoreCaches();
    expect(openQuestionsFor(undefined, [], undefined)).toEqual([]);
  });

  it('a line that is not a row, on a project page, leaves the others listed (confirmation pass of #332, c)', () => {
    seed({ entries: { g: { only: 'g' } } });
    inProject(projectRoot => {
      fs.writeFileSync(path.join(tmp.root, 'miss-paths.jsonl'),
        ['null', '7', '"text"', '[]', ...missed('p.open', projectRoot).map(r => JSON.stringify(r))].join('\n') + '\n');
      expect(keysOf(openQuestionsFor(undefined, [], undefined))).toEqual(['p.open']);
    });
  });

  it('a project directory spelled through a symbolic link is that project (review of #332, R7)', () => {
    seed({ entries: { g: { only: 'g' } } });
    inProject(projectRoot => {
      const link = path.join(tmp.root, 'link-to-proj');
      fs.symlinkSync(projectRoot, link);
      writeRows([...missed('via.link', link)]);
      expect(keysOf(openQuestionsFor(undefined, [], undefined))).toEqual(['via.link']);
      // A directory that is gone keeps its spelling, and matches nothing.
      writeRows([...missed('gone.dir', path.join(tmp.root, 'gone'))]);
      expect(openQuestionsFor(undefined, [], undefined)).toEqual([]);
    });
  });

  it('--size-only counts the section as listed, and says it collapses first (review of #332, R4)', () => {
    seed({ entries: { project: { p: 'x'.repeat(900) }, arch: { a: 'y'.repeat(400) } } });
    const before = computeContextSizeReport({ 'project.p': 'x'.repeat(900), 'arch.a': 'y'.repeat(400) }, 'standard', undefined, cliHints());
    expect(before).not.toHaveProperty('questions');
    writeRows([1, 2, 3, 4, 5, 6, 7].flatMap(i => missed(`open.q${i}`)));
    const flat = { 'project.p': 'x'.repeat(900), 'arch.a': 'y'.repeat(400) };
    const report = computeContextSizeReport(flat, 'standard', undefined, cliHints());
    expect(report.questions).toBe(7);
    const lines = questionSectionLines(openQuestionsFor(undefined, Object.keys(flat), undefined));
    expect(report.overheadBytes - before.overheadBytes).toBe(questionSectionBytes(lines));
    process.env.RVR_BOOTSTRAP_MAX_BYTES = String(report.totalBytes + report.overheadBytes - 1);
    try {
      const tight = computeContextSizeReport(flat, 'standard', undefined, cliHints());
      expect(formatContextSizeReport(tight)).toEndWith('EXCEED the budget; a bootstrap at this tier will collapse its open questions to one line, demote, shorten gists, or shed');
    } finally {
      delete process.env.RVR_BOOTSTRAP_MAX_BYTES;
    }
  });

  it('--size-only at full counts every question, and still fits (#305 F57)', () => {
    seed({ entries: { project: { p: 'x'.repeat(900) }, arch: { a: 'y'.repeat(400) } } });
    const flat = { 'project.p': 'x'.repeat(900), 'arch.a': 'y'.repeat(400) };
    const before = computeContextSizeReport(flat, 'full', undefined, cliHints());
    writeRows([1, 2, 3, 4, 5, 6, 7].flatMap(i => missed(`open.q${i}`)));
    const report = computeContextSizeReport(flat, 'full', undefined, cliHints());
    expect(report.questions).toBe(7);
    const all = openQuestionsFor(undefined, Object.keys(flat), undefined);
    expect(report.overheadBytes - before.overheadBytes).toBe(questionSectionBytes(questionSectionLines(all, all.length)));
    process.env.RVR_BOOTSTRAP_MAX_BYTES = '10';
    try {
      expect(computeContextSizeReport(flat, 'full', undefined, cliHints()).fitsBudget).toBe(true);
    } finally {
      delete process.env.RVR_BOOTSTRAP_MAX_BYTES;
    }
  });

  it('a page with nothing to list names the handoff thread and the entries off the pinned set, in no miss phrase (#305 F55, F63)', () => {
    seed({ entries: { arch: { a: 'x' } } });
    expect(emptyPageLines({}, 'standard', undefined, MCP_HINTS)).toEqual([]);
    writeReply(tmp.storeDir, { key: HANDOFF_KEY, type: 'changed', text: 'moved', by: 'ada-e814' });
    writeReply(tmp.storeDir, { key: HANDOFF_KEY, type: 'question', text: 'still?', by: 'ada-e814' });
    clearStoreCaches();
    // mcp-server.ts MISS_PATTERNS: a reverie_context response containing one counts as a miss.
    const patterns = ['not found', 'no entries found', 'no entries stored', 'no results found', 'no aliases defined', 'no audit entries'];
    for (const hints of [MCP_HINTS, cliHints()]) {
      const lines = emptyPageLines({ 'arch.a': 'x' }, 'essential', undefined, hints);
      expect(lines).toHaveLength(2);
      expect(lines[0]).toStartWith(`${HANDOFF_KEY} has no post, and 2 replies: open them with `);
      for (const p of patterns) expect(lines.join('\n').toLowerCase()).not.toContain(p);
    }
    // standard says nothing of the pinned set: an empty page there is not for want of a pinned entry.
    expect(emptyPageLines({ 'arch.a': 'x' }, 'standard', undefined, MCP_HINTS)).toHaveLength(1);
    expect(emptyPageLines({ 'project.a': 'x' }, 'essential', undefined, MCP_HINTS)).toHaveLength(1);
  });

  it('no miss log, or one that cannot be read: no question, and no failure', () => {
    seed({ entries: { a: { b: 'c' } } });
    expect(openQuestionsFor(undefined, [], undefined)).toEqual([]);
    fs.mkdirSync(path.join(tmp.root, 'miss-paths.jsonl'));
    expect(openQuestionsFor(undefined, [], undefined)).toEqual([]);
  });
});
