// #305 F130: the front page budget, where F121 stops. Through the built CLI
// and MCP server: (1) a page the budget trims counts the warnings a merge
// left, as a page it leaves whole does; (2) `--size-only -p` sizes the plain
// page; (3) `--size-only` counts the open questions the page lists.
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

    // Without -p it sizes the text page, as before.
    const textAt = size(bytes(text), tier);
    expect(textAt.fitsBudget).toBe(true);
    expect(textAt.totalBytes + textAt.overheadBytes).toBe(bytes(text));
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
    ok(['reply', 'context.next_session', '--type', 'question', 'why?']);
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
    ok(['reply', 'context.next_session', '--type', 'question', 'why?']);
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
