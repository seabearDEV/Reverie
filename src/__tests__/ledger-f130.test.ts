// #305 F130: the front page budget, where F121 stops. Through the built CLI
// and MCP server: (1) a page the budget trims counts the warnings a merge
// left, as a page it leaves whole does; (2) `--size-only -p` sizes the plain
// page; (3) `--size-only` counts the open questions the page lists. And two
// of the same kind: the pinned list's warning is counted on a trimmed page
// too, and `--size-only --json` sizes the page `context --json` budgets.
//
// Spawns the built dist (assumes `bun run build` has run) with a private
// HOME and RVR_DATA_DIR, each spawn with a timeout.

import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { openMcpSession, type McpSession } from './helpers/mcpSession';
import { assertDistHonorsDataDir } from './helpers/spawnGuard';

const CLI = path.resolve('dist/index.js');

let root: string;
let proj: string;
let dataDir: string;
let session: McpSession | undefined;
const store = () => path.join(proj, '.reverie');

function env(): NodeJS.ProcessEnv {
  const e: Record<string, string | undefined> = {
    ...process.env, HOME: path.join(root, 'home'), RVR_DATA_DIR: dataDir, RVR_COMMITTER: 'ada@example.com', RVR_AGENT_NAME: 'test-agent', GIT_CONFIG_NOSYSTEM: '1',
  };
  for (const name of ['RVR_NO_PROJECT', 'RVR_PROJECT', 'RVR_PROJECT_DIR', 'RVR_SESSION', 'RVR_OUTPUT', 'RVR_BOOTSTRAP_MAX_BYTES', 'RVR_BOOTSTRAP_GIST_CHARS', 'XDG_CONFIG_HOME']) delete e[name];
  return e as NodeJS.ProcessEnv;
}

/** Run the CLI; `status` is null when it was still running after 10 s. */
function rvr(args: string[], extra: Record<string, string> = {}) {
  const r = spawnSync('bun', [CLI, ...args], { cwd: proj, env: { ...env(), ...extra }, input: '', timeout: 10_000, killSignal: 'SIGKILL' });
  return { stdout: r.stdout.toString(), stderr: r.stderr.toString(), all: r.stdout.toString() + r.stderr.toString(), status: r.status };
}

/** rvr, which must succeed. */
function ok(args: string[]): ReturnType<typeof rvr> {
  const r = rvr(args);
  expect(r.status, `${args.join(' ')}: ${r.all}`).toBe(0);
  return r;
}

/** Entries written in one import. */
function put(entries: Record<string, string>): void {
  const file = path.join(root, 'entries.json');
  fs.writeFileSync(file, JSON.stringify(entries));
  ok(['data', 'import', 'entries', file, '--merge', '-f']);
}

interface SizeReport { fitsBudget: boolean; totalBytes: number; overheadBytes: number; questions?: number }

const BIG = 1_000_000;
const bytes = (text: string) => Buffer.byteLength(text, 'utf8');
/** The page `context` prints under a budget of `max` bytes. */
const context = (max: number, args: string[] = []) => rvr(['context', ...args], { RVR_BOOTSTRAP_MAX_BYTES: String(max) }).stdout;
/** What `context --size-only` reports under that budget. */
const size = (max: number, args: string[] = []) =>
  (JSON.parse(rvr(['context', '--size-only', '--json', ...args], { RVR_BOOTSTRAP_MAX_BYTES: String(max) }).stdout) as { result: SizeReport }).result;

/** The same report as the table `context --size-only` prints without --json: its total, its overhead and its verdict. */
function table(max: number, args: string[] = []): { totalBytes: number; overheadBytes: number; fitsBudget: boolean } {
  const out = rvr(['context', '--size-only', ...args], { RVR_BOOTSTRAP_MAX_BYTES: String(max) }).stdout;
  const total = /\n {2}total +\d+ \w+ +(\d+)B\n/.exec(out);
  const overhead = /entries \+ ~(\d+)B overhead( fit| EXCEED|$)/m.exec(out);
  expect(total, out).not.toBeNull();
  expect(overhead, out).not.toBeNull();
  return { totalBytes: Number(total![1]), overheadBytes: Number(overhead![1]), fitsBudget: overhead![2] !== ' EXCEED' };
}

/** reverie_context from a server of its own, under a budget of `max` bytes. */
async function mcpContext(max: number, args: Record<string, unknown> = {}): Promise<string> {
  session?.close();
  session = await openMcpSession({ cwd: proj, env: { ...env(), RVR_BOOTSTRAP_MAX_BYTES: String(max) } });
  return (await session.call('reverie_context', args)).content[0].text;
}

beforeAll(() => { assertDistHonorsDataDir(); });

beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'reverie-ledger-f130-')));
  proj = path.join(root, 'proj');
  dataDir = path.join(root, 'data');
  for (const d of [proj, dataDir, path.join(root, 'home')]) fs.mkdirSync(d);
  ok(['init', '--no-scan', '--no-claude', '--no-agents']);
});

afterEach(() => {
  session?.close();
  session = undefined;
  fs.rmSync(root, { recursive: true, force: true });
});

describe('#305 F130 (1): a page the budget trims counts the warnings a merge left', () => {
  const UNDER = [1, 40, 200, 700, 1500];

  beforeEach(() => {
    put({
      ...Object.fromEntries(Array.from({ length: 60 }, (_, i) => [`files.f${i}`, `file ${i} ${'y'.repeat(60)}`])),
      ...Object.fromEntries(Array.from({ length: 6 }, (_, i) => [`arch.k${i}`, `value ${i} ${'x'.repeat(40)}`])),
      'project.p': 'pinned',
    });
    // Six aliases in front of entries, as a merge leaves them: five warnings and a count of the rest.
    fs.writeFileSync(path.join(store(), '_aliases.json'), JSON.stringify(Object.fromEntries(Array.from({ length: 6 }, (_, i) => [`arch.k${i}`, 'project.p']))));
  });

  it.each([[[] as string[]], [['--plain']]])('CLI %j: a trimmed page fits its budget, warnings included', args => {
    const whole = context(BIG, args);
    expect(whole.match(/^warning: /gm)).toHaveLength(6);
    const n = bytes(whole);
    expect(context(n, args)).toBe(whole);
    for (const under of UNDER) {
      const page = context(n - under, args);
      expect(bytes(page), String(under)).toBeLessThanOrEqual(n - under);
      // The warnings are not what gives way.
      expect(page.match(/^warning: /gm), String(under)).toHaveLength(6);
      expect(page, String(under)).toMatch(/gists cut to|keys only|\[trimmed:/);
    }
  }, 60_000);

  it('CLI: --size-only says no fit where the page is trimmed', () => {
    const whole = context(BIG);
    const n = bytes(whole);
    const at = size(n);
    expect(at.fitsBudget).toBe(true);
    expect(at.totalBytes + at.overheadBytes).toBe(n);
    for (const under of UNDER) {
      expect(context(n - under), String(under)).not.toBe(whole);
      const report = size(n - under);
      expect(report.fitsBudget, String(under)).toBe(false);
      // The estimate holds the warnings: it is no smaller than the page as it is.
      expect(report.totalBytes + report.overheadBytes, String(under)).toBeGreaterThanOrEqual(n);
    }
  }, 60_000);

  it('MCP: a trimmed page fits its budget, and sizeOnly says it is trimmed', async () => {
    const whole = await mcpContext(BIG);
    expect(whole.match(/^warning: /gm)).toHaveLength(6);
    const n = bytes(whole);
    expect(await mcpContext(n)).toBe(whole);
    expect((await session!.call('reverie_context', { sizeOnly: true })).content[0].text).toContain('overhead fit');
    for (const under of [1, 700]) {
      const page = await mcpContext(n - under);
      expect(bytes(page), String(under)).toBeLessThanOrEqual(n - under);
      expect(page.match(/^warning: /gm), String(under)).toHaveLength(6);
      expect((await session!.call('reverie_context', { sizeOnly: true })).content[0].text, String(under)).toContain('EXCEED the budget');
    }
  }, 60_000);
});

describe('#305 F130 (2): --size-only -p sizes the plain page', () => {
  // Built from code points: a carriage return and an escape, which a text page breaks at and spells.
  const CR = String.fromCharCode(13);
  const ESC = String.fromCharCode(27);

  beforeEach(() => {
    put({
      // Further lines: indented on a text page, as stored on a plain one.
      'project.p': 'line one\nline two\nline three',
      // An index line's gist: spelled and broken on a text page.
      'arch.a': `red ${ESC}[31m gist${CR}over\nsecond line of it`,
      'arch.b': 'plain gist',
      // The banner: likewise.
      'context.next_session': `handoff one${CR}handoff two\nhandoff ${ESC}[1m three`,
    });
  });

  it.each([[[] as string[]], [['--tier', 'essential']], [['--tier', 'full']]])('%j: the size it reports is the page -p prints', tier => {
    const plain = context(BIG, ['--plain', ...tier]);
    const text = context(BIG, tier);
    const n = bytes(plain);
    expect(bytes(text)).toBeGreaterThan(n);

    const at = size(n, ['--plain', ...tier]);
    expect(at.fitsBudget).toBe(true);
    expect(at.totalBytes + at.overheadBytes).toBe(n);
    if (!tier.includes('full')) {
      // Whole at its own size and trimmed a byte under it, and --size-only -p says the same.
      expect(context(n, ['--plain', ...tier])).toBe(plain);
      expect(context(n - 1, ['--plain', ...tier])).not.toBe(plain);
      expect(size(n - 1, ['--plain', ...tier]).fitsBudget).toBe(false);
      expect(rvr(['context', '--size-only', '-p', ...tier], { RVR_BOOTSTRAP_MAX_BYTES: String(n) }).stdout).toContain(`B overhead fit`);
    }

    // Without -p the table sizes the text page, as before.
    const textAt = table(bytes(text), tier);
    expect(textAt.fitsBudget).toBe(true);
    expect(textAt.totalBytes + textAt.overheadBytes).toBe(bytes(text));
    if (!tier.includes('full')) expect(table(bytes(text) - 1, tier).fitsBudget).toBe(false);
  });

  it('the table without --json counts the plain page too', () => {
    const plain = context(BIG, ['--plain']);
    const at = size(BIG, ['--plain']);
    const table = rvr(['context', '--size-only', '-p']).stdout;
    expect(table).toMatch(new RegExp(`\\n  total +3 entries +${at.totalBytes}B\\n`));
    expect(table).toContain(`entries + ~${bytes(plain) - at.totalBytes}B overhead fit`);
  });
});

describe('#305 F130 (3): --size-only counts the open questions the page lists', () => {
  /** The lines under `Open questions:`. */
  const listed = (page: string) => (/\nOpen questions:\n((?: {2}.*\n)+)/.exec(page)?.[1] ?? '').split('\n').filter(l => l !== '');

  it.each([
    ['the post in the project store', 'context.next_session', 'Context.Next_Session'],
    ['the post in the global store', 'Context.Next_Session', 'context.next_session'],
  ])('a handoff key in both stores, spelled in two cases: %s', (_, inProject, inGlobal) => {
    ok(['set', inProject, 'the project handoff']);
    ok(['set', '-G', inGlobal, 'the global handoff']);
    ok(['set', 'arch.a', 'an entry']);
    // Asked with the key as the project store spells it: a disk that keeps
    // both spellings refuses the other one, which would share its thread.
    ok(['reply', inProject, '--type', 'question', 'why?']);
    ok(['reply', 'arch.a', '--type', 'question', 'how?']);

    for (const args of [[] as string[], ['--plain'], ['--tier', 'full']]) {
      const page = context(BIG, args);
      const questions = listed(page);
      expect(questions.length, args.join(' ')).toBeGreaterThan(1);
      const at = size(bytes(page), args);
      expect(at.questions, args.join(' ')).toBe(questions.length);
      expect(at.totalBytes + at.overheadBytes, args.join(' ')).toBe(bytes(page));
      expect(at.fitsBudget, args.join(' ')).toBe(true);
    }
    const json = JSON.parse(rvr(['context', '--json']).stdout) as { result: { questions: { count: number } } };
    expect(size(BIG).questions).toBe(json.result.questions.count);
  });

  it('one handoff key, spelled with a letter that folds to another of fewer bytes: its line is counted as the page spells it', () => {
    // Built from its code point: the long s, which a disk that folds names opens as `s`.
    const key = `context.next_${String.fromCodePoint(0x17f)}ession`;
    ok(['set', key, 'the handoff']);
    // Asked with the key as stored, for a disk that keeps `s` and the long s apart.
    ok(['reply', key, '--type', 'question', 'why?']);
    const page = context(BIG);
    expect(listed(page)).toEqual([expect.stringContaining(`  ${key}: 1 question`)]);
    const at = size(bytes(page));
    expect(at.questions).toBe(1);
    expect(at.totalBytes + at.overheadBytes).toBe(bytes(page));
    expect(at.fitsBudget).toBe(true);
  });

  it('one handoff key: the count is the page\'s, as before', () => {
    ok(['set', 'context.next_session', 'the handoff']);
    ok(['reply', 'context.next_session', '--type', 'question', 'why?']);
    const page = context(BIG);
    expect(listed(page)).toHaveLength(1);
    const at = size(bytes(page));
    expect(at.questions).toBe(1);
    expect(at.totalBytes + at.overheadBytes).toBe(bytes(page));
  });
});

describe('#305 F130: a page the budget trims counts the pinned list\'s warning', () => {
  const UNDER = [1, 200, 500, 700, 1500];
  const WARNING = 'system.bootstrap.pinned is not a comma-separated namespace list';

  beforeEach(() => {
    put({
      ...Object.fromEntries(Array.from({ length: 60 }, (_, i) => [`files.f${i}`, `file ${i} ${'y'.repeat(60)}`])),
      'project.p': 'pinned',
    });
    // A list that is none, and long: its warning is some 1 KB.
    ok(['set', 'system.bootstrap.pinned', `not a list! ${'z'.repeat(900)}`]);
  });

  it('MCP: a trimmed page fits its budget, and sizeOnly says it is trimmed', async () => {
    const whole = await mcpContext(BIG);
    expect(whole).toContain(`\n[warning: ${WARNING}`);
    const n = bytes(whole);
    expect(await mcpContext(n)).toBe(whole);
    expect((await session!.call('reverie_context', { sizeOnly: true })).content[0].text).toContain('overhead fit');
    for (const under of UNDER) {
      const page = await mcpContext(n - under);
      expect(page, String(under)).not.toBe(whole);
      expect(bytes(page), String(under)).toBeLessThanOrEqual(n - under);
      expect(page, String(under)).toContain(`\n[warning: ${WARNING}`);
      expect((await session!.call('reverie_context', { sizeOnly: true })).content[0].text, String(under)).toContain('EXCEED the budget');
    }
  }, 60_000);

  it.each([[[] as string[]], [['--plain']]])('CLI %j: a trimmed page and its warning on stderr fit the budget, and --size-only says it is trimmed', args => {
    const whole = rvr(['context', ...args], { RVR_BOOTSTRAP_MAX_BYTES: String(BIG) });
    expect(whole.stderr).toContain(`warning: ${WARNING}`);
    // The page and the warning beside it, which reaches an agent in the same result.
    const n = bytes(whole.stdout) + bytes(whole.stderr);
    for (const under of UNDER) {
      const max = String(n - under);
      const page = rvr(['context', ...args], { RVR_BOOTSTRAP_MAX_BYTES: max });
      expect(page.stdout, max).not.toBe(whole.stdout);
      expect(page.stderr, max).toBe(whole.stderr);
      expect(bytes(page.stdout) + bytes(page.stderr), max).toBeLessThanOrEqual(n - under);
      expect(size(n - under, args).fitsBudget, max).toBe(false);
    }
    // Whole where --size-only says it fits, at the size it reports.
    const fit = size(BIG, args);
    const at = fit.totalBytes + fit.overheadBytes;
    expect(rvr(['context', ...args], { RVR_BOOTSTRAP_MAX_BYTES: String(at) }).stdout).toBe(whole.stdout);
    expect(size(at, args).fitsBudget).toBe(true);
    expect(size(at - 1, args).fitsBudget).toBe(false);
    expect(rvr(['context', ...args], { RVR_BOOTSTRAP_MAX_BYTES: String(at - 1) }).stdout).not.toBe(whole.stdout);
  }, 60_000);
});

describe('#305 F130: --size-only --json sizes the page context --json budgets', () => {
  const CR = String.fromCharCode(13);
  const ESC = String.fromCharCode(27);
  /** Did `context --json` under a budget of `max` bytes change the page's shape? */
  const degraded = (max: number, args: string[] = [], extra: Record<string, string> = {}) =>
    (JSON.parse(rvr(['context', ...args], { RVR_BOOTSTRAP_MAX_BYTES: String(max), ...extra }).stdout) as { result: { degraded?: boolean } }).result.degraded === true;

  beforeEach(() => {
    // Values a text page prints in more bytes than they are stored in: --json and -p give them as stored.
    put({
      'project.p': 'line one\nline two\nline three',
      'arch.a': `red ${ESC}[31m gist${CR}over\nsecond line of it`,
      'arch.b': 'plain gist',
      'context.next_session': `handoff one${CR}handoff two\nhandoff ${ESC}[1m three`,
    });
  });

  it.each([[[] as string[]], [['--tier', 'essential']]])('%j: fitsBudget is what context --json does at every budget between the two pages', tier => {
    const plain = bytes(context(BIG, ['--plain', ...tier]));
    const text = bytes(context(BIG, tier));
    expect(text).toBeGreaterThan(plain);
    // The page --json budgets is the plain one: values as stored.
    const at = size(plain, tier);
    expect(at.fitsBudget).toBe(true);
    expect(at.totalBytes + at.overheadBytes).toBe(plain);
    for (const max of [plain - 1, plain, plain + 1, text - 1, text]) {
      expect(size(max, tier).fitsBudget, String(max)).toBe(!degraded(max, ['--json', ...tier]));
      expect(degraded(max, ['--json', ...tier]), String(max)).toBe(max < plain);
    }
  });

  it('RVR_OUTPUT=json is --json: the same report', () => {
    const plain = bytes(context(BIG, ['--plain']));
    const env = { RVR_OUTPUT: 'json', RVR_BOOTSTRAP_MAX_BYTES: String(plain) };
    const report = (JSON.parse(rvr(['context', '--size-only'], env).stdout) as { result: SizeReport }).result;
    expect(report.fitsBudget).toBe(true);
    expect(report.totalBytes + report.overheadBytes).toBe(plain);
    expect(degraded(plain, [], { RVR_OUTPUT: 'json' })).toBe(false);
    expect(report).toEqual(size(plain));
    expect(report).toEqual(size(plain, ['--plain']));
  });

  it('--tier full: the entries as stored', () => {
    const plain = bytes(context(BIG, ['--plain', '--tier', 'full']));
    const at = size(BIG, ['--tier', 'full']);
    expect(at.totalBytes + at.overheadBytes).toBe(plain);
  });

  it('MCP: sizeOnly sizes the text page reverie_context prints, at every budget between the two pages', async () => {
    const whole = await mcpContext(BIG);
    const n = bytes(whole);
    // The text page: further lines indented, a line holding a control spelled.
    expect(whole).toContain('project.p: line one\n  line two\n  line three\n');
    expect(whole).toContain("$'red \\x1b[31m gist'");
    for (const max of [n - 40, n - 1, n, n + 1]) {
      const page = await mcpContext(max);
      expect((await session!.call('reverie_context', { sizeOnly: true })).content[0].text.includes('overhead fit'), String(max)).toBe(page === whole);
      expect(page === whole, String(max)).toBe(max >= n);
    }
  }, 60_000);
});

// #342's review: with the warning counted on top of the allowance for
// notices, a page near the floor was shed to it, printed over its budget and
// said it still exceeded it, where the base printed every key within the
// budget. No test above budgets near the floor.
describe('#305 F130: a page that carries a standing warning is not shed while it fits demoted and narrowed', () => {
  const FLOOR = 'still exceeds budget after shedding all sheddable namespaces';
  const KEYS = [...Array.from({ length: 3 }, (_, i) => `project.p${i}`), ...Array.from({ length: 4 }, (_, i) => `arch.a${i}`)];
  const entries = (): Record<string, string> => ({
    ...Object.fromEntries(Array.from({ length: 3 }, (_, i) => [`project.p${i}`, `pinned value ${i} ${'lorem ipsum '.repeat(25)}`])),
    ...Object.fromEntries(Array.from({ length: 4 }, (_, i) => [`arch.a${i}`, `arch value ${i} ${'dolor sit '.repeat(12)}`])),
  });
  const listsEveryKey = (page: string): boolean => KEYS.every(k => page.includes(`${k}:`));

  /**
   * Every budget from 600 bytes to the whole page, in steps: a page over its
   * budget says so, and from the smallest budget that prints every key
   * within it, every larger one does. `print` gives the page's text and its
   * bytes, the warning beside it included.
   */
  async function sweep(print: (max: number) => Promise<{ text: string; total: number }>, step: number): Promise<void> {
    const whole = (await print(BIG)).total;
    const pages: { max: number; text: string; total: number }[] = [];
    for (let max = 600; max <= whole + step; max += step) pages.push({ max, ...(await print(max)) });
    for (const p of pages) {
      if (p.total > p.max) expect(p.text, `budget ${p.max}: ${p.total} bytes`).toContain(FLOOR);
    }
    const fitting = pages.filter(p => p.total <= p.max && listsEveryKey(p.text) && !p.text.includes(FLOOR));
    expect(fitting.length).toBeGreaterThan(0);
    // The size of the smallest page that lists every key: a budget that takes
    // it prints one. To within a few bytes: the count before anything is shed
    // is an upper bound (the warning is counted with its brackets and a blank line).
    const smallest = Math.min(...fitting.map(p => p.total));
    for (const p of pages.filter(q => q.max >= smallest + 16)) {
      expect(p.total, `budget ${p.max}`).toBeLessThanOrEqual(p.max);
      expect(listsEveryKey(p.text), `budget ${p.max}: ${p.text}`).toBe(true);
      expect(p.text, `budget ${p.max}`).not.toContain(FLOOR);
    }
    // And the sweep reached the floor below it, so "near the floor" was budgeted.
    expect(pages.some(p => p.text.includes(FLOOR))).toBe(true);
  }

  const cli = (args: string[]) => (max: number) => {
    const r = rvr(['context', ...args], { RVR_BOOTSTRAP_MAX_BYTES: String(max) });
    return Promise.resolve({ text: r.stdout, total: bytes(r.stdout) + bytes(r.stderr) });
  };

  describe('an invalid pinned list', () => {
    beforeEach(() => {
      put(entries());
      ok(['set', 'system.bootstrap.pinned', `not a list! ${'x'.repeat(300)}`]);
    });

    it.each([[[] as string[]], [['--tier', 'essential']], [['--plain']]])('CLI %j', async args => {
      // At essential the page holds the pinned namespace alone.
      if (args.includes('essential')) KEYS.splice(3);
      try {
        await sweep(cli(args), 20);
      } finally {
        KEYS.splice(0, KEYS.length, ...Object.keys(entries()));
      }
    }, 120_000);

    it('MCP', async () => {
      await sweep(async max => {
        const text = await mcpContext(max);
        return { text, total: bytes(text) };
      }, 60);
    }, 120_000);
  });

  describe('what a merge left', () => {
    beforeEach(() => {
      put(entries());
      // Three aliases named after entries, as a merge leaves them: each is a standing warning.
      fs.writeFileSync(path.join(store(), '_aliases.json'), JSON.stringify(Object.fromEntries(Array.from({ length: 3 }, (_, i) => [`arch.a${i}`, `project.p${i}`]))));
    });

    it('CLI', async () => {
      await sweep(cli([]), 20);
    }, 120_000);
  });
});
