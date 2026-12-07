// #305 F134, through the built CLI and MCP server.
//
// A confirmation list the store cannot read loads as empty. `data export
// confirm` and `all`, and `reverie_export`, wrote that empty list, warned,
// and reported success: a store restored from the file held no flag, and
// every entry the list had flagged ran unasked. With F128 a list holding a
// value that is not `true` is such a list too.
//
// The export refuses instead, before it writes any file, and only for the
// list it would read: both lists with no scope, else the one named.
//
// Spawns the built dist (assumes `bun run build` has run) with a private
// HOME and RVR_DATA_DIR.

import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { openMcpSession, type McpSession, type McpToolResult } from './helpers/mcpSession';
import { assertDistHonorsDataDir } from './helpers/spawnGuard';

const CLI = path.resolve('dist/index.js');

let root: string;
let proj: string;
let dataDir: string;
let out: string;
let session: McpSession | undefined;

type Where = 'project' | 'global';
const dirOf = (where: Where) => (where === 'global' ? path.join(dataDir, 'store') : path.join(proj, '.reverie'));
const listOf = (where: Where) => path.join(dirOf(where), '_confirm.json');

function env(): NodeJS.ProcessEnv {
  const e: Record<string, string | undefined> = {
    ...process.env, HOME: path.join(root, 'home'), RVR_DATA_DIR: dataDir, RVR_COMMITTER: 'ada@example.com', RVR_AGENT_NAME: 'test-agent', GIT_CONFIG_NOSYSTEM: '1',
  };
  for (const name of ['RVR_NO_PROJECT', 'RVR_PROJECT', 'RVR_PROJECT_DIR', 'RVR_SESSION', 'RVR_OUTPUT', 'XDG_CONFIG_HOME']) delete e[name];
  return e as NodeJS.ProcessEnv;
}

function rvr(args: string[], cwd = proj) {
  const r = spawnSync('bun', [CLI, ...args], { cwd, env: env(), input: '', timeout: 10_000, killSignal: 'SIGKILL' });
  return { stdout: r.stdout.toString(), all: r.stdout.toString() + r.stderr.toString(), status: r.status };
}

function ok(args: string[], cwd = proj): ReturnType<typeof rvr> {
  const r = rvr(args, cwd);
  expect(r.status, `${args.join(' ')}: ${r.all}`).toBe(0);
  return r;
}

async function mcp(tool: string, args: Record<string, unknown> = {}): Promise<McpToolResult> {
  session ??= await openMcpSession({ cwd: proj, env: env() });
  return session.call(tool, args);
}

/** The files an export left in the output directory. */
const written = () => fs.readdirSync(out).sort();
const exported = (file: string) => JSON.parse(fs.readFileSync(path.join(out, file), 'utf8')) as { confirm?: Record<string, unknown>; entries?: unknown; aliases?: unknown };

const REFUSAL = 'Refusing to export a confirmation list that cannot be read';

/** A list in each shape the store does not read as one. */
const BROKEN: [string, (file: string) => void][] = [
  ['a truncated file', file => fs.writeFileSync(file, '{"p.cmd": ')],
  ['a value that is not true', file => fs.writeFileSync(file, JSON.stringify({ 'p.cmd': true, 'g.cmd': true, x: false }))],
  ['a data export file', file => fs.writeFileSync(file, JSON.stringify({ $reverie: { version: '1.4.0', type: 'confirm', scope: 'project' }, confirm: { 'p.cmd': true } }))],
  ['conflict markers', file => fs.writeFileSync(file, '<<<<<<< ours\n{"p.cmd": true}\n=======\n{"q.cmd": true}\n>>>>>>> theirs\n')],
  ['a directory', file => { fs.rmSync(file, { force: true }); fs.mkdirSync(file); }],
];
const FORMS: string[][] = [['confirm'], ['all'], ['all', '--split']];
const SCOPES: Where[] = ['project', 'global'];

beforeAll(() => { assertDistHonorsDataDir(); });

beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'reverie-f134-')));
  proj = path.join(root, 'proj');
  dataDir = path.join(root, 'data');
  out = path.join(root, 'out');
  for (const d of [proj, dataDir, out, path.join(root, 'home')]) fs.mkdirSync(d);
  ok(['init', '--no-scan', '--no-claude', '--no-agents']);
  // One flagged entry and one alias in each store.
  ok(['set', 'p.cmd', 'echo p']);
  ok(['confirm', 'set', 'p.cmd']);
  ok(['alias', 'set', 'pa', 'p.cmd']);
  ok(['set', '-G', 'g.cmd', 'echo g']);
  ok(['confirm', 'set', '-G', 'g.cmd']);
  ok(['alias', 'set', '-G', 'ga', 'g.cmd']);
});

afterEach(() => {
  session?.close();
  session = undefined;
  fs.rmSync(root, { recursive: true, force: true });
});

describe('#305 F134: an export of a confirmation list that cannot be read is refused', () => {
  const CASES = BROKEN.flatMap(([shape, breakIt]) => SCOPES.flatMap(where => FORMS.map(form => [shape, where, form.join(' '), breakIt, form] as const)));

  it.each(CASES)('%s as the %s list: `data export %s` writes no file', (_shape, where, _name, breakIt, form) => {
    breakIt(listOf(where));
    const r = rvr(['data', 'export', ...form, '-o', path.join(out, 'x.json')]);
    expect(r.status, r.all).toBe(1);
    expect(r.all).toContain(REFUSAL);
    expect(r.all).toContain('_confirm.json');
    expect(r.all).toContain('Nothing was written.');
    expect(r.all).not.toContain('exported to');
    // Not the entries or aliases file of `all --split` either.
    expect(written()).toEqual([]);
  });

  it.each(SCOPES)('the %s list: a file already at the output path stays as it was', where => {
    BROKEN[1][1](listOf(where));
    for (const form of FORMS) {
      const target = path.join(out, 'kept.json');
      fs.writeFileSync(target, 'KEEP');
      expect(rvr(['data', 'export', ...form, '-o', target]).status).toBe(1);
      expect(fs.readFileSync(target, 'utf8')).toBe('KEEP');
      expect(written()).toEqual(['kept.json']);
    }
  });

  it('--json: ok is false and the code is STORE_UNREADABLE', () => {
    BROKEN[1][1](listOf('project'));
    const r = rvr(['--json', 'data', 'export', 'confirm', '-o', path.join(out, 'x.json')]);
    expect(r.status).toBe(1);
    const envelope = JSON.parse(r.stdout) as { ok: boolean; error?: { code: string; message: string } };
    expect(envelope.ok).toBe(false);
    expect(envelope.error?.code).toBe('STORE_UNREADABLE');
    expect(envelope.error?.message).toContain(REFUSAL);
    expect(written()).toEqual([]);
  });

  it('with no default file name either: nothing lands in the working directory', () => {
    BROKEN[0][1](listOf('project'));
    const before = fs.readdirSync(proj).sort();
    for (const form of FORMS) expect(rvr(['data', 'export', ...form]).status).toBe(1);
    expect(fs.readdirSync(proj).sort()).toEqual(before);
  });

  it('outside a project, the global list stops it', () => {
    const elsewhere = path.join(root, 'elsewhere');
    fs.mkdirSync(elsewhere);
    BROKEN[1][1](listOf('global'));
    const r = rvr(['data', 'export', 'confirm', '-o', path.join(out, 'x.json')], elsewhere);
    expect(r.status, r.all).toBe(1);
    expect(r.all).toContain(REFUSAL);
    expect(written()).toEqual([]);
  });
});

describe('#305 F134: only the list the export reads stops it', () => {
  it('the project list broken: -P is refused, -G exports the global list', () => {
    BROKEN[1][1](listOf('project'));
    expect(rvr(['data', 'export', 'confirm', '-P', '-o', path.join(out, 'p.json')]).status).toBe(1);
    ok(['data', 'export', 'confirm', '-G', '-o', path.join(out, 'g.json')]);
    expect(written()).toEqual(['g.json']);
    expect(exported('g.json').confirm).toEqual({ 'g.cmd': true });
    ok(['data', 'export', 'all', '-G', '-o', path.join(out, 'g-all.json')]);
    expect(exported('g-all.json').confirm).toEqual({ 'g.cmd': true });
  });

  it('the global list broken: -G is refused, -P exports the project list', () => {
    BROKEN[1][1](listOf('global'));
    expect(rvr(['data', 'export', 'confirm', '-G', '-o', path.join(out, 'g.json')]).status).toBe(1);
    ok(['data', 'export', 'confirm', '-P', '-o', path.join(out, 'p.json')]);
    expect(written()).toEqual(['p.json']);
    expect(exported('p.json').confirm).toEqual({ 'p.cmd': true });
    ok(['data', 'export', 'all', '-P', '-o', path.join(out, 'p-all.json')]);
    expect(exported('p-all.json').confirm).toEqual({ 'p.cmd': true });
  });

  it.each(SCOPES)('the %s list broken: entries and aliases are exported as before', where => {
    BROKEN[1][1](listOf(where));
    ok(['data', 'export', 'entries', '-o', path.join(out, 'e.json')]);
    ok(['data', 'export', 'aliases', '-o', path.join(out, 'a.json')]);
    expect(written()).toEqual(['a.json', 'e.json']);
    expect(exported('a.json').aliases).toEqual({ pa: 'p.cmd', ga: 'g.cmd' });
  });

  it('both lists read: the export holds the flags of both, as before', () => {
    ok(['data', 'export', 'confirm', '-o', path.join(out, 'c.json')]);
    expect(exported('c.json').confirm).toEqual({ 'g.cmd': true, 'p.cmd': true });
    ok(['data', 'export', 'all', '--split', '-o', path.join(out, 's.json')]);
    expect(written()).toEqual(['c.json', 's-aliases.json', 's-confirm.json', 's-entries.json']);
    expect(exported('s-confirm.json').confirm).toEqual({ 'g.cmd': true, 'p.cmd': true });
  });
});

describe('#305 F134: reverie_export', () => {
  it.each(SCOPES)('the %s list broken: confirm and all are refused, with no envelope', async where => {
    BROKEN[1][1](listOf(where));
    for (const type of ['confirm', 'all']) {
      const r = await mcp('reverie_export', { type });
      const text = r.content.map(t => t.text).join('\n');
      expect(r.isError, text).toBe(true);
      expect(text).toContain(REFUSAL);
      expect(text).toContain('"code": "STORE_UNREADABLE"');
      // No envelope, and no `confirm` section, empty or not.
      expect(text).not.toContain('$reverie');
      expect(text).not.toMatch(/"confirm":/);
    }
  });

  it('a scope names the list: the other store\'s broken list does not stop it', async () => {
    BROKEN[1][1](listOf('project'));
    const refused = await mcp('reverie_export', { type: 'confirm', scope: 'project' });
    expect(refused.isError).toBe(true);
    const r = await mcp('reverie_export', { type: 'confirm', scope: 'global' });
    expect(r.isError ?? false).toBe(false);
    expect((JSON.parse(r.content[0].text) as { confirm: unknown }).confirm).toEqual({ 'g.cmd': true });
  });

  it('entries and aliases are exported as before', async () => {
    BROKEN[1][1](listOf('project'));
    for (const type of ['entries', 'aliases']) {
      const r = await mcp('reverie_export', { type });
      expect(r.isError ?? false, r.content.map(t => t.text).join('\n')).toBe(false);
      expect(r.content[0].text).toContain('$reverie');
    }
  });
});
