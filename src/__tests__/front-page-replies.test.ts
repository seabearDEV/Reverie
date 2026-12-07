// #189 forum slice 5 (docs/design-189-forum-threads.md, Front page): reply
// counts on the front page, in-process.
//
// - Every rendered line with a thread, pinned or indexed (owner decision
//   2026-12-01), carries ` (3 replies, last 2026-08-28 by ada-e814)` after
//   its age tag, and the budget sizes the line with it.
// - JSON carries `result.replies` beside the entries; `.entries[key]` stays
//   a string. Nothing changes for a store without threads.
// - A key's thread comes from the store that holds its entry, as a read finds
//   it, never from the other store.
import { spawnSync } from 'child_process';
import fs from 'fs';
import path from 'path';
import {
  composeContext, contextJsonResult, contextLines, estimateBootstrapOverheadBytes, formatContextFooter, threadLookup,
  MCP_HINTS, type ComposeOptions, type ContextPayload,
} from '../commands/context';
import { clearStoreCaches } from '../store';
import { formatIndexText, indexEntryOf } from '../utils/contextBudget';
import { clearProjectFileCache } from '../utils/paths';
import { REPLIES_DIR, formatReplyTag, writeReply, type ThreadSummary } from '../utils/replies';
import { useTempGlobalStore, otherProcess, seed } from './helpers/interleave';

const AUG_28 = Date.UTC(2026, 7, 28, 23, 59, 59, 999);
const thread = (count: number, by = 'ada-e814'): ThreadSummary => ({
  key: '', count, last: { created: AUG_28, by }, openQuestions: 0, changed: 0,
});

describe('formatReplyTag', () => {
  it('counts the replies and names the newest one\'s UTC date and full handle', () => {
    expect(formatReplyTag(thread(1))).toBe(' (1 reply, last 2026-08-28 by ada-e814)');
    expect(formatReplyTag(thread(3, 'kory-3fa2'))).toBe(' (3 replies, last 2026-08-28 by kory-3fa2)');
  });

  it('the date is UTC\'s in a zone east of it and one west of it', () => {
    // A process started in the zone: switching TZ mid-process is not reliable under bun test.
    const script = `import { formatReplyTag } from ${JSON.stringify(path.resolve('src/utils/replies.ts'))};
      const at = ms => formatReplyTag({ count: 1, last: { created: ms, by: 'ada-e814' } });
      console.log(JSON.stringify([at(${AUG_28}), at(${Date.UTC(2026, 7, 28)})]));`;
    for (const TZ of ['Asia/Tokyo', 'America/Los_Angeles']) {
      const r = spawnSync('bun', ['-e', script], { env: { ...process.env, TZ } });
      expect(JSON.parse(r.stdout.toString()), `${TZ}: ${r.stderr.toString()}`).toEqual(Array(2).fill(' (1 reply, last 2026-08-28 by ada-e814)'));
    }
  });
});

describe('composeContext with reply threads', () => {
  const now = Date.now();
  const opts = (over: Partial<ComposeOptions> = {}): ComposeOptions => ({
    tier: 'standard', meta: {}, aliases: {}, budgetBytes: 1_000_000, gistChars: 160, hints: MCP_HINTS, ...over,
  });
  const rendered = (p: ContextPayload, meta: Record<string, number>): string[] =>
    contextLines(p, meta).map(l => `${l.key}: ${l.text}${l.ageTag}${l.replyTag}`);
  const bytesOf = (lines: string[]): number => lines.reduce((n, l) => n + Buffer.byteLength(`${l}\n`, 'utf8'), 0);

  it('tags a pinned line and an index line, after the age tag, at every tier', () => {
    const flat = { 'project.a': 'alpha', 'arch.b': 'beta', 'arch.c': 'gamma' };
    const threads = (k: string) => (k === 'project.a' ? thread(1) : k === 'arch.b' ? thread(2) : undefined);
    const p = composeContext(flat, opts({ threads }));
    expect(p.full).toHaveProperty(['project.a']);
    expect(p.index).toHaveProperty(['arch.b']);
    expect(rendered(p, {})).toEqual([
      'project.a: alpha [untracked] (1 reply, last 2026-08-28 by ada-e814)',
      'arch.b: beta [untracked] (2 replies, last 2026-08-28 by ada-e814)',
      'arch.c: gamma [untracked]',
    ]);
    expect(rendered(composeContext(flat, opts({ threads, tier: 'essential' })), {}))
      .toEqual(['project.a: alpha [untracked] (1 reply, last 2026-08-28 by ada-e814)']);
    expect(rendered(composeContext(flat, opts({ threads, tier: 'full' })), {})[1])
      .toBe('arch.b: beta [untracked] (2 replies, last 2026-08-28 by ada-e814)');
  });

  it('with no thread, the payload is what it was without the lookup', () => {
    const flat = { 'project.a': 'alpha', 'arch.b': 'beta' };
    const without = composeContext(flat, opts());
    const none = composeContext(flat, opts({ threads: () => undefined }));
    expect(none).toEqual(without);
    expect(without.replies).toEqual({});
    expect(contextJsonResult(none)).toEqual(contextJsonResult(without));
    expect(contextJsonResult(none)).not.toHaveProperty('replies');
  });

  it('keys named like Object.prototype members take no tag and do not fail the bootstrap (review of #326, B1)', () => {
    const flat = { 'project.a': 'alpha', toString: 't', valueOf: 'v', hasOwnProperty: 'h' };
    for (const tier of ['essential', 'standard', 'full'] as const) {
      for (const threads of [undefined, (k: string) => (k === 'project.a' ? thread(1) : undefined)]) {
        const p = composeContext(flat, opts({ tier, threads }));
        const lines = contextLines(p, {});
        expect(lines.filter(l => l.replyTag !== '').map(l => l.key)).toEqual(threads ? ['project.a'] : []);
        expect(Object.keys(contextJsonResult(p).replies ?? {})).toEqual(threads ? ['project.a'] : []);
      }
    }
  });

  it('JSON: result.replies beside the entries, which stay strings', () => {
    const flat = { 'project.a': 'alpha', 'arch.b': 'beta' };
    const result = contextJsonResult(composeContext(flat, opts({ threads: k => (k === 'project.a' ? thread(2) : undefined) })));
    expect(result.entries).toEqual({ 'project.a': 'alpha' });
    expect(result.replies).toEqual({ 'project.a': { count: 2, last: new Date(AUG_28).toISOString(), by: 'ada-e814' } });
  });

  it('the budget counts the tag: a store that fits exactly without its threads sheds with them', () => {
    const flat = { 'project.a': 'alpha', 'arch.b': 'beta' };
    const meta = { 'project.a': now, 'arch.b': now };
    // #305 F121: the page as it is, its own footer included.
    const footer = formatContextFooter(composeContext(flat, opts({ meta })), MCP_HINTS)!;
    const budgetBytes = bytesOf(['project.a: alpha', 'arch.b: beta', '', footer]);
    const fits = composeContext(flat, opts({ meta, budgetBytes }));
    expect(fits.degraded).toBe(false);

    const tagged = composeContext(flat, opts({ meta, budgetBytes, threads: k => (k === 'arch.b' ? thread(1) : undefined) }));
    expect(tagged.degraded).toBe(true);
    expect(tagged.shed.map(s => s.label)).toEqual(['arch.*']);
    // A shed line's thread is not reported either.
    expect(tagged.replies).toEqual({});
    expect(contextJsonResult(tagged)).not.toHaveProperty('replies');
  });

  it('a demoted pinned entry keeps its tag, and the page fits to the byte', () => {
    const value = `headline\n${'x'.repeat(2000)}`;
    const flat = { 'project.big': value };
    const meta = { 'project.big': now };
    const threads = (k: string) => (k === 'project.big' ? thread(4) : undefined);
    const overhead = estimateBootstrapOverheadBytes(undefined, {}, 'standard', 1, MCP_HINTS);
    // The page as demoted: the entry's index line, with its tag.
    const indexLine = `project.big: ${formatIndexText(indexEntryOf(value, 160))}${formatReplyTag(thread(4))}`;
    const exact = overhead + bytesOf([indexLine]);

    const p = composeContext(flat, opts({ meta, budgetBytes: exact, threads }));
    expect(p.demoted.map(s => s.label)).toEqual(['project.*']);
    expect(p.gistShrunk).toBe(false);
    expect(rendered(p, meta)).toEqual([indexLine]);
    expect(overhead + bytesOf(rendered(p, meta))).toBeLessThanOrEqual(exact);

    // One byte less and the gist narrows: the tag is counted there too.
    const tighter = composeContext(flat, opts({ meta, budgetBytes: exact - 1, threads }));
    expect(tighter.gistShrunk).toBe(true);
    expect(rendered(tighter, meta)[0]).toEndWith(formatReplyTag(thread(4)));
    // The demote notice's "→ N" is what the namespace costs as printed, tag included.
    expect(tighter.demoted[0].bytesAfter).toBe(bytesOf(rendered(tighter, meta)));
  });
});

describe('threadLookup: the thread of the store that holds the entry', () => {
  const tmp = useTempGlobalStore();
  afterEach(() => { process.exitCode = 0; });

  const reply = (dir: string, key: string, by = 'ada-e814'): void => {
    writeReply(dir, { key, type: 'note', text: `on ${key}`, by });
  };

  /** Run `fn` with a project store at <root>/proj/.reverie, resolved the way the CLI does. */
  function inProject(fn: (projectDir: string) => void): void {
    const projectDir = path.join(tmp.root, 'proj', '.reverie');
    fs.mkdirSync(projectDir, { recursive: true });
    const saved = { noProject: process.env.RVR_NO_PROJECT, project: process.env.RVR_PROJECT };
    delete process.env.RVR_NO_PROJECT;
    process.env.RVR_PROJECT = projectDir;
    clearProjectFileCache();
    clearStoreCaches();
    try {
      fn(projectDir);
    } finally {
      if (saved.project === undefined) delete process.env.RVR_PROJECT; else process.env.RVR_PROJECT = saved.project;
      if (saved.noProject !== undefined) process.env.RVR_NO_PROJECT = saved.noProject;
      clearProjectFileCache();
    }
  }

  it('the default scope: a project entry over a global one does not take the global post\'s thread', () => {
    seed({ entries: { arch: { both: 'global twin' }, g: { only: 'g' } } });
    reply(tmp.storeDir, 'arch.both');
    reply(tmp.storeDir, 'g.only');
    inProject(projectDir => {
      otherProcess(projectDir).save({ entries: { arch: { both: 'project' }, p: { only: 'p' } }, aliases: {}, confirm: {} });
      reply(projectDir, 'p.only');
      clearStoreCaches();
      const auto = threadLookup(undefined)!;
      expect(auto('arch.both')).toBeUndefined();
      expect(auto('g.only')?.count).toBe(1);
      expect(auto('p.only')?.count).toBe(1);
      expect(threadLookup('global')!('arch.both')?.count).toBe(1);
      expect(threadLookup('project')!('g.only')).toBeUndefined();
    });
  });

  it('outside a project, the default scope reads the global store\'s threads', () => {
    seed({ entries: { g: { only: 'g' } } });
    reply(tmp.storeDir, 'g.only');
    expect(threadLookup(undefined)!('g.only')?.count).toBe(1);
  });

  it('a filename that spells the key in another case is the same thread', () => {
    seed({ entries: { Arch: { Scope: 'x' } } });
    reply(tmp.storeDir, 'arch.scope');
    reply(tmp.storeDir, 'Arch.Scope', 'bob-0a1b');
    const t = threadLookup('global')!('Arch.Scope');
    expect(t?.count).toBe(2);
  });

  it('no `_replies/` in view: no lookup at all', () => {
    seed({ entries: { g: { only: 'g' } } });
    expect(threadLookup(undefined)).toBeUndefined();
    expect(threadLookup('global')).toBeUndefined();
  });

  it('a `_replies` that is a symbolic link: no tags, and no failure', () => {
    seed({ entries: { g: { only: 'g' } } });
    const elsewhere = path.join(tmp.root, 'elsewhere');
    fs.mkdirSync(elsewhere);
    reply(elsewhere, 'g.only');
    fs.symlinkSync(path.join(elsewhere, REPLIES_DIR), path.join(tmp.storeDir, REPLIES_DIR));
    expect(threadLookup('global')).toBeUndefined();
  });

  it('a reply another process writes shows on the next front page', () => {
    seed({ entries: { g: { only: 'g' } } });
    reply(tmp.storeDir, 'g.only');
    expect(threadLookup('global')!('g.only')?.count).toBe(1);
    // Another process's file: not through writeReply, so only the directory says it changed.
    const dir = path.join(tmp.storeDir, REPLIES_DIR);
    const [first] = fs.readdirSync(dir);
    fs.writeFileSync(path.join(dir, 'g.only@20261201T120000000Z-q-bob-0a1b-abcdef.json'), fs.readFileSync(path.join(dir, first)));
    const later = new Date(Date.now() + 10_000);
    fs.utimesSync(dir, later, later);
    const t = threadLookup('global')!('g.only');
    expect(t?.count).toBe(2);
  });
});
