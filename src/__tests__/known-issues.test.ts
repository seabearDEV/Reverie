// The small faults the 1.4.0 notes were to ship as Known issues, each fixed
// before the release: one row per fault. The rows spawn the built CLI and
// server (assumes `bun run build` has run), with a private HOME,
// RVR_DATA_DIR and project.

import { spawnSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { assertDistHonorsDataDir } from './helpers/spawnGuard';
import { openMcpSession } from './helpers/mcpSession';

const CLI = path.resolve('dist/index.js');
const SLOW_TEST_MS = 60_000;
const ESC = String.fromCharCode(27);
const BEL = String.fromCharCode(7);
const NL = String.fromCharCode(10);
const BS = String.fromCharCode(92);

let root: string;
let proj: string;
let dataDir: string;

beforeAll(() => { assertDistHonorsDataDir(); });
beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'reverie-known-')));
  proj = path.join(root, 'proj');
  dataDir = path.join(root, 'data');
  for (const d of [path.join(root, 'home'), dataDir, proj]) fs.mkdirSync(d);
});
afterEach(() => { fs.rmSync(root, { recursive: true, force: true }); });

function env(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const e: Record<string, string | undefined> = { ...process.env, HOME: path.join(root, 'home'), RVR_DATA_DIR: dataDir, NO_COLOR: '1', RVR_AGENT_NAME: 'test-agent' };
  for (const name of ['RVR_NO_PROJECT', 'RVR_PROJECT', 'RVR_PROJECT_DIR', 'RVR_SESSION', 'RVR_OUTPUT', 'FORCE_COLOR', 'SHELL']) delete e[name];
  return { ...e, ...extra } as NodeJS.ProcessEnv;
}

function rvr(args: string[], cwd = proj) {
  const r = spawnSync('bun', [CLI, ...args], { cwd, env: env(), input: '', timeout: 30_000, killSignal: 'SIGKILL' });
  return { stdout: r.stdout.toString(), stderr: r.stderr.toString(), all: r.stdout.toString() + r.stderr.toString(), status: r.status };
}

function ok(args: string[], cwd = proj): ReturnType<typeof rvr> {
  const r = rvr(args, cwd);
  expect(r.status, `${args.join(' ')}: ${r.all}`).toBe(0);
  return r;
}

interface Envelope { ok: boolean; result?: unknown; error?: { code: string; message: string }; warnings?: { code?: string; message: string }[] }
const json = (args: string[], cwd = proj): Envelope & { status: number | null } => {
  const r = rvr(['--json', ...args], cwd);
  return { ...(JSON.parse(r.stdout) as Envelope), status: r.status };
};

async function mcp(tool: string, args: Record<string, unknown>, extra: Record<string, string> = {}): Promise<{ text: string; isError: boolean }> {
  const s = await openMcpSession({ cwd: proj, env: env(extra), entry: 'cli' });
  try {
    const r = await s.call(tool, args);
    return { text: r.content.map(c => c.text).join(NL), isError: r.isError === true };
  } finally {
    s.close();
  }
}

const init = (): void => { ok(['init', '--no-scan', '--no-claude', '--no-agents']); };
const inProj = (name: string): string => path.join(proj, '.reverie', name);
const inData = (...name: string[]): string => path.join(dataDir, ...name);
/** A global store that is refused: a legacy file beside its directory. */
const refuseGlobal = (): void => {
  ok(['set', '-G', 'g.k', 'v']);
  fs.writeFileSync(inData('entries.json'), JSON.stringify({ lg: { v: 'x' } }));
};
const REFUSED = 'The global store is not available';

describe('text that reaches a terminal', () => {
  it('the argument parser writes out a control character of an argument it repeats', () => {
    const typed = `x${ESC}[2Jy`;
    for (const args of [['lint', 'a', typed], [typed], ['get', `--${typed}`, 'k']]) {
      const r = rvr(args);
      expect(r.status, JSON.stringify(args)).not.toBe(0);
      expect(r.all, JSON.stringify(args)).not.toContain(ESC);
    }
    expect(rvr([typed]).stderr).toContain(`unknown command 'x${BS}x1b[2Jy'`);
  }, SLOW_TEST_MS);

  it('info spells a path that holds one; --json gives it as it is', () => {
    const dir = path.join(root, `d${ESC}[2J`);
    fs.mkdirSync(path.join(dir, '.reverie'), { recursive: true });
    const shown = ok(['info'], dir).all;
    expect(shown).not.toContain(ESC);
    expect(shown).toContain(`d${BS}x1b[2J/.reverie'`);
    expect((json(['info'], dir).result as { projectFile: string }).projectFile).toBe(path.join(dir, '.reverie'));
  }, SLOW_TEST_MS);

  it('a property name of an entry\'s object value is spelled, in get and context, plain or not, and by reverie_context', async () => {
    init();
    fs.writeFileSync(inProj('arch.json'), JSON.stringify({ value: { [`x: ok${NL}${NL}warning: forged`]: 'v', [`t${ESC}]0;title${BEL}`]: 'w' } }));
    const texts = [['get'], ['get', '-v'], ['get', '-p'], ['get', 'arch', '-p'], ['context'], ['context', '-p'], ['context', '--tier', 'full', '-p'], ['find', 'forged'], ['find', 'forged', '--tree']].map(args => [args.join(' '), ok(args).all]);
    for (const [what, text] of [...texts, ['reverie_context', (await mcp('reverie_context', {})).text]]) {
      expect(text, what).not.toContain(ESC);
      expect(text.split(NL).some(l => l.startsWith('warning: forged')), `${what}: ${text}`).toBe(false);
      expect(text, what).toContain(`x: ok${BS}x0a${BS}x0awarning: forged'`);
    }
  }, SLOW_TEST_MS);

  it('such a name is spelled by stale and lint, and by reverie_get and reverie_stale, too', async () => {
    ok(['init', '--no-scan', '--no-claude', '--no-agents']);
    const odd = { ['x' + NL + 'warning: forged']: 'v', ['t' + ESC + ']0;T' + BEL]: 'w' };
    for (const key of ['arch', 'weird']) fs.writeFileSync(path.join(proj, '.reverie', `${key}.json`), JSON.stringify({ value: odd }));
    const said = [rvr(['stale', '0']).all, rvr(['lint']).all];
    for (const [tool, args] of [['reverie_get', {}], ['reverie_get', { values: true }], ['reverie_get', { key: 'arch' }], ['reverie_stale', { days: 0 }]] as const) said.push((await mcp(tool, args)).text);
    for (const [n, text] of said.entries()) {
      expect(text, String(n)).toContain('forged');
      expect(text, String(n)).not.toContain(NL + 'warning: forged');
      expect(text, String(n)).not.toContain(ESC);
    }
  }, SLOW_TEST_MS);

  it('a server started with RVR_OUTPUT=json answers as one without it', async () => {
    init();
    fs.writeFileSync(inProj('_aliases.json'), JSON.stringify({ tgt: `a${ESC}[2Jb` }));
    for (const [tool, args] of [['reverie_alias_list', {}], ['reverie_config_get', { key: `k${ESC}[2J` }], ['reverie_config_unset', { key: `k${ESC}[2J` }]] as const) {
      const plain = await mcp(tool, args);
      expect(plain.text, tool).not.toContain(ESC);
      expect(await mcp(tool, args, { RVR_OUTPUT: 'json' }), tool).toEqual(plain);
    }
  }, SLOW_TEST_MS);
});

describe('the front page', () => {
  it('--size-only on a store with no entry counts the line the page prints, and nothing for -p and --json', async () => {
    init();
    for (const f of fs.readdirSync(path.join(proj, '.reverie'))) if (f.endsWith('.json') && !f.startsWith('_')) fs.rmSync(inProj(f));
    const overhead = (text: string): number => Number(/~(\d+)B overhead/.exec(text)?.[1]);
    expect(overhead(ok(['context', '--size-only']).stdout)).toBe(Buffer.byteLength(ok(['context']).stdout));
    expect(overhead(ok(['context', '--size-only', '-p']).stdout)).toBe(0);
    expect(ok(['context', '-p']).stdout).toBe('');
    expect((json(['context', '--size-only']).result as { overheadBytes: number }).overheadBytes).toBe(0);
    const page = (await mcp('reverie_context', {})).text;
    expect(page).toContain('No entries stored.');
    // The page's last line ends without a newline over MCP.
    expect(Math.abs(overhead((await mcp('reverie_context', { sizeOnly: true })).text) - Buffer.byteLength(page))).toBeLessThanOrEqual(1);
  }, SLOW_TEST_MS);

  it('the handoff key spelled two ways across the stores lists its questions once, under the post it shows', () => {
    init();
    ok(['set', 'context.next_session', 'the project post']);
    ok(['set', '-G', 'Context.Next_Session', 'the global post']);
    ok(['reply', 'context.next_session', '--type', 'question', 'what about the tag?']);
    const page = ok(['context']).stdout;
    expect(page.match(/next_session: 1 question/gi), page).toEqual(['next_session: 1 question']);
    expect(page).toContain('context.next_session: 1 question');
  }, SLOW_TEST_MS);

  it('with a pinned list that is not valid, a page that lists every key prints from a budget of its own size', () => {
    init();
    for (let i = 0; i < 3; i++) ok(['set', `project.p${i}`, `pinned value ${i} ${'lorem ipsum '.repeat(25)}`]);
    for (let i = 0; i < 4; i++) ok(['set', `arch.a${i}`, `arch value ${i} ${'dolor sit '.repeat(12)}`]);
    ok(['set', 'system.bootstrap.pinned', `not a list! ${'x'.repeat(300)}`]);
    const page = (bytes: number): string => {
      ok(['config', 'set', 'bootstrap_max_response_bytes', String(bytes)]);
      return ok(['context']).all;
    };
    const FLOOR = 'still exceeds budget';
    let lo = 600, hi = 2400;
    while (hi - lo > 1) {
      const mid = Math.floor((lo + hi) / 2);
      if (page(mid).includes(FLOOR)) lo = mid; else hi = mid;
    }
    const first = page(hi);
    expect(['project.p0', 'project.p2', 'arch.a0', 'arch.a3'].every(k => first.includes(k)), first).toBe(true);
    expect(Buffer.byteLength(first)).toBe(hi);
  }, SLOW_TEST_MS);
});

describe('settings', () => {
  it('config set and unset write through a link at config.json, to a file that is there or not yet', () => {
    const target = path.join(root, 'dotfiles-config.json');
    fs.symlinkSync(target, inData('config.json'));
    for (const [args, stored] of [[['config', 'set', 'max_backups', '3'], 3], [['config', 'set', 'max_backups', '4'], 4], [['config', 'unset', 'max_backups'], undefined]] as const) {
      ok([...args]);
      expect(fs.lstatSync(inData('config.json')).isSymbolicLink(), args.join(' ')).toBe(true);
      expect((JSON.parse(fs.readFileSync(target, 'utf8')) as { max_backups?: number }).max_backups, args.join(' ')).toBe(stored);
    }
  }, SLOW_TEST_MS);

  it('a directory at config.format stops no setting from being saved', () => {
    fs.mkdirSync(inData('config.format'));
    ok(['config', 'set', 'max_backups', '3']);
    expect(ok(['config', 'get', 'max_backups']).stdout.trim()).toBe('max_backups: 3');
    expect(fs.statSync(inData('config.format')).isDirectory()).toBe(true);
  }, SLOW_TEST_MS);
});

describe('the global store', () => {
  it('a file where its directory goes is named, on the CLI and over MCP, and is left as it is', async () => {
    fs.writeFileSync(inData('store'), 'mine');
    for (const args of [['get', '-G'], ['set', '-G', 'a.b', 'v'], ['run', '-G', 'a.b']]) {
      const r = json(args);
      expect(r.error, args.join(' ')).toMatchObject({ code: 'IO', message: expect.stringContaining(`${inData('store')} is not a directory`) as string });
      expect(r.status).toBe(1);
      const text = rvr(args);
      expect(text.all, args.join(' ')).toContain(REFUSED);
      expect(text.all, args.join(' ')).not.toContain('ENOTDIR');
    }
    expect((await mcp('reverie_set', { key: 'a.b', value: 'v', scope: 'global' })).text).toContain('is not a directory');
    expect(fs.readFileSync(inData('store'), 'utf8')).toBe('mine');
    fs.rmSync(inData('store'));
    ok(['set', '-G', 'a.b', 'v']);
  }, SLOW_TEST_MS);

  it('refused, it is said by get --json with no key and by reverie_context with scope "project", which go on', async () => {
    init();
    ok(['set', 'p.k', 'v']);
    expect(json(['get']).warnings ?? []).toEqual([]);
    refuseGlobal();
    const r = json(['get']);
    expect(r).toMatchObject({ ok: true, result: { 'p.k': 'v' } });
    expect(r.warnings).toEqual([{ code: 'IO', message: expect.stringContaining(REFUSED) as string }]);
    const page = (await mcp('reverie_context', { scope: 'project' })).text;
    expect(page).toContain(`warning: ${REFUSED}`);
    expect(page).toContain('p.k: v');
  }, SLOW_TEST_MS);

  it('the hint to rename a file of entries back names an aliases.json.backup too, and followed it brings the aliases', () => {
    fs.writeFileSync(inData('entries.json.backup'), JSON.stringify({ lg: { v: 'kept' } }));
    fs.writeFileSync(inData('aliases.json.backup'), JSON.stringify({ short: 'lg.v' }));
    fs.writeFileSync(inData('confirm.json'), '{}');
    fs.mkdirSync(inData('store'));
    expect(rvr(['get', '-G']).all).toContain('There is no aliases.json, and aliases.json.backup is there: rename it back too, or the store is migrated with no alias.');
    for (const f of ['entries.json', 'aliases.json']) fs.renameSync(inData(`${f}.backup`), inData(f));
    fs.rmdirSync(inData('store'));
    expect(ok(['get', '-G', 'short', '-p']).stdout.trim()).toBe('kept');
  }, SLOW_TEST_MS);

  it('the refusal for a legacy file that cannot be read promises flags only where a legacy file holds them', () => {
    fs.mkdirSync(inData('store'));
    fs.writeFileSync(inData('entries.json'), JSON.stringify({ lg: { v: 'kept' } }));
    fs.writeFileSync(inData('aliases.json'), '{"short":');
    expect(rvr(['get', '-G']).all).toContain(`the legacy store is migrated once ${inData('aliases.json')} can be read too`);
    fs.writeFileSync(inData('confirm.json'), '{}');
    expect(rvr(['get', '-G']).all).toContain(`the legacy store is migrated, with its flags, once ${inData('aliases.json')} can be read too`);
  }, SLOW_TEST_MS);

  it('reverie_copy with no scope is refused while the global alias map alone cannot be read, and writes nothing', async () => {
    init();
    ok(['set', 'p.k', 'v']);
    ok(['set', '-G', 'g.k', 'v']);
    fs.writeFileSync(inData('store', '_aliases.json'), '{"x":');
    const r = await mcp('reverie_copy', { source: 'p.k', dest: 'p.copy' });
    expect(r.isError, r.text).toBe(true);
    expect(r.text).toContain('alias map');
    expect(fs.existsSync(inProj('p.copy.json'))).toBe(false);
  }, SLOW_TEST_MS);
});

describe('a command that asks first, with no terminal to ask on', () => {
  it('data reset and data import refuse, name --force, and change nothing; with it, and with --preview, they go on', () => {
    init();
    ok(['set', 'p.k', 'v']);
    const file = path.join(root, 'in.json');
    fs.writeFileSync(file, JSON.stringify({ entries: { q: { k: 'new' } } }));
    for (const args of [['data', 'reset', 'entries'], ['data', 'reset', 'audit'], ['data', 'import', 'entries', file]]) {
      const r = json(args);
      expect(r, args.join(' ')).toMatchObject({ ok: false, status: 1, error: { code: 'REQUIRES_CONFIRMATION', message: expect.stringContaining('--force') as string } });
      expect(rvr(args)).toMatchObject({ status: 1, stdout: '' });
    }
    expect(ok(['get', 'p.k', '-p']).stdout.trim()).toBe('v');
    expect(fs.existsSync(inData('audit.jsonl'))).toBe(true);
    ok(['data', 'import', 'entries', file, '--preview']);
    expect(ok(['get', 'p.k', '-p']).stdout.trim()).toBe('v');
    ok(['data', 'import', 'entries', file, '--merge', '--force']);
    ok(['data', 'reset', 'entries', '--force']);
    expect(rvr(['get', 'p.k']).status).toBe(1);
  }, SLOW_TEST_MS);
});

describe('the way out a message prints', () => {
  it('for an alias map that is a directory, the front page does not say to delete it, as the run does not', () => {
    ok(['init', '--no-scan', '--no-claude', '--no-agents']);
    ok(['set', 'arch.a', 'a']);
    const map = path.join(proj, '.reverie', '_aliases.json');
    fs.rmSync(map);
    fs.mkdirSync(map);
    expect(rvr(['context']).all).toContain('with a regular file: the map from a backup, or `{}` for no alias');
    expect(rvr(['context']).all).not.toContain('delete it by hand');
    // Beside an entry file in the same state each has its own.
    fs.mkdirSync(path.join(proj, '.reverie', 'arch.b.json'));
    expect(rvr(['context']).all).toMatch(/or delete it by hand .* Not the alias map: replace it with a regular file: the map from a backup/);
  }, SLOW_TEST_MS);

  it('a refused reset or import names the store the command named', () => {
    ok(['init', '--no-scan', '--no-claude', '--no-agents']);
    const file = path.join(root, 'in.json');
    fs.writeFileSync(file, '{"a":"b"}');
    for (const [flag, shown] of [['-G', ' -G`'], ['-P', ' -P`'], [undefined, '`']] as const) {
      const at = flag === undefined ? [] : [flag];
      expect(rvr(['data', 'reset', 'entries', ...at]).all).toContain('data reset entries' + shown);
      expect(rvr(['data', 'import', 'entries', file, ...at]).all).toContain('data import entries' + shown);
    }
  }, SLOW_TEST_MS);
});

describe('replies', () => {
  it('a handoff post under another case takes the notes, also on a disk that keeps both names', () => {
    init();
    ok(['set', 'Context.Next_Session', 'the post']);
    ok(['reply', 'context.next_session', 'a note']);
    expect(fs.readdirSync(inProj('_replies')).filter(f => f.endsWith('.json'))).toHaveLength(1);
    expect(ok(['get', 'Context.Next_Session']).stdout).toContain('a note');
    const page = ok(['context']).stdout;
    expect(page).toContain('a note');
    expect(page).toContain('the post');
  }, SLOW_TEST_MS);
});
