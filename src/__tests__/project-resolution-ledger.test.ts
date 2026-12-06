// #305 PR 7, project resolution (all from #297): the items checked through
// the built CLI and a running MCP server.
//
// - L47: a project removed under a running server: a write, scope "project"
//   included, refuses; it used to recreate a bare `.reverie/`.
// - L48: a nearer project appearing under a server cached on another: the
//   rule for a cached lookup and a fresh one that disagree (owner decision
//   2026-11-28): an unscoped write refuses and every run asks; reads and
//   scope "project" stay on the first project.
// - L49: the labels (the reverie_context header, the audit and telemetry
//   `project` field, rescuedByExplicitGlobal) follow the store, not the
//   resolver.
// - L50: a legacy `.codexcli.json` that cannot be migrated is tried once,
//   not on every read, until it changes.
// - L51: an unscoped `data reset` that cannot resolve a store refuses before
//   its backup.
// - L52: `rvr init` in the global data directory refuses before creating
//   anything.
// - L53: `rvr init` with RVR_PROJECT naming another project refuses before
//   creating anything, and seeds nothing there.
// - #305 F17: a default-scope `rm` outside a project, of a name no store
//   holds, refuses as every other default-scope write does.
//
// Spawns the built dist (assumes `bun run build` has run) with a private
// HOME, RVR_DATA_DIR and working directory.

import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { assertDistHonorsDataDir } from './helpers/spawnGuard';
import { openMcpSession, type McpSession, type McpToolResult } from './helpers/mcpSession';

interface Envelope {
  ok: boolean;
  result?: unknown;
  error?: { code: string; message: string };
}

const CLI = path.resolve('dist/index.js');

let root: string;
let home: string;
let dataDir: string;
let cwd: string;
let runLog: string;

function env(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const e: Record<string, string | undefined> = { ...process.env, HOME: home, RVR_DATA_DIR: dataDir, ...extra };
  for (const name of ['RVR_NO_PROJECT', 'RVR_PROJECT', 'RVR_PROJECT_DIR', 'RVR_SESSION', 'DEBUG']) {
    if (!(name in extra)) delete e[name];
  }
  return e as NodeJS.ProcessEnv;
}

interface RvrOpts { cwd?: string; env?: Record<string, string>; preload?: string }

function rvr(args: string[], opts: RvrOpts = {}) {
  const pre = opts.preload !== undefined ? ['--preload', opts.preload] : [];
  const r = spawnSync('bun', [...pre, CLI, ...args], { cwd: opts.cwd ?? cwd, env: env(opts.env), input: '' });
  return { stdout: r.stdout.toString(), stderr: r.stderr.toString(), status: r.status };
}

function json(args: string[], opts: RvrOpts = {}): { envelope: Envelope; status: number | null } {
  const r = rvr(['--json', ...args], opts);
  return { envelope: JSON.parse(r.stdout) as Envelope, status: r.status };
}

function init(dir: string): void {
  const r = rvr(['init', '--no-scan', '--no-claude', '--no-agents'], { cwd: dir });
  expect(r.status, r.stderr).toBe(0);
}

/** Every file under `dir`, byte for byte (base64), and every directory. */
function snapshot(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (d: string, rel: string) => {
    for (const name of fs.readdirSync(d).sort()) {
      const full = path.join(d, name);
      const r = rel ? `${rel}/${name}` : name;
      if (fs.lstatSync(full).isDirectory()) {
        out[`${r}/`] = '';
        walk(full, r);
      } else {
        out[r] = fs.readFileSync(full).toString('base64');
      }
    }
  };
  if (fs.existsSync(dir)) walk(dir, '');
  return out;
}

/** The global store, and what sits beside it — a backup included. The logs are left out. */
function globalState(): { store: Record<string, string>; dataDir: string[] } {
  const logs = new Set(['audit.jsonl', 'telemetry.jsonl', 'miss-paths.jsonl', 'sessions']);
  return {
    store: snapshot(path.join(dataDir, 'store')),
    dataDir: fs.readdirSync(dataDir).filter(n => !logs.has(n)).sort(),
  };
}

interface McpRefusal { code?: string; requested?: string; unusable?: string }

function mcpBlock(r: McpToolResult): McpRefusal {
  const block = r.content[1]?.text;
  if (!block) return {};
  return JSON.parse(block.replace(/^```json\n/, '').replace(/\n```$/, '')) as McpRefusal;
}

type Row = Record<string, unknown>;

function rows(file: 'audit.jsonl' | 'telemetry.jsonl'): Row[] {
  const p = path.join(dataDir, file);
  if (!fs.existsSync(p)) return [];
  return fs.readFileSync(p, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l) as Row);
}

/** The newest row of `file` for `tool` from `src`, waiting for the MCP server's async append. */
async function lastRow(file: 'audit.jsonl' | 'telemetry.jsonl', tool: string, src: 'cli' | 'mcp', after: number): Promise<Row> {
  for (let i = 0; i < 50; i++) {
    const found = rows(file).filter(r => r.tool === tool && r.src === src).slice(after);
    if (found.length > 0) return found[found.length - 1];
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  throw new Error(`no ${file} row for ${src} ${tool}`);
}

function countRows(file: 'audit.jsonl' | 'telemetry.jsonl', tool: string, src: 'cli' | 'mcp'): number {
  return rows(file).filter(r => r.tool === tool && r.src === src).length;
}

beforeAll(() => { assertDistHonorsDataDir(); });

beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'reverie-project-resolution-')));
  home = path.join(root, 'home');
  dataDir = path.join(root, 'data');
  cwd = path.join(root, 'cwd');
  runLog = path.join(root, 'ran.log');
  for (const d of [home, dataDir, cwd]) fs.mkdirSync(d);
  expect(rvr(['set', '-G', 'ent.a', 'hello']).status).toBe(0);
  expect(rvr(['set', '-G', 'commands.log', `echo global >> ${runLog}`]).status).toBe(0);
});

afterEach(() => { fs.rmSync(root, { recursive: true, force: true }); });

describe('L47: a project removed under a running MCP server', () => {
  let session: McpSession | undefined;
  afterEach(() => { session?.close(); session = undefined; });

  it('every write refuses, scope "project" included, and no bare .reverie/ is created', async () => {
    init(cwd);
    expect(rvr(['set', 'p.x', 'one']).status).toBe(0);
    session = await openMcpSession({ cwd, env: env() });
    expect((await session.call('reverie_get', { key: 'p.x' })).content[0].text).toBe('p.x: one');

    expect(rvr(['init', '--remove']).status).toBe(0);
    const store = path.join(cwd, '.reverie');
    expect(fs.existsSync(store)).toBe(false);
    const before = globalState();

    const writes: [string, Record<string, unknown>][] = [
      ['reverie_set', { key: 'n.x', value: 'v', scope: 'project' }],
      ['reverie_set', { key: 'n.y', value: 'v', alias: 'zz', scope: 'project' }],
      ['reverie_alias_set', { alias: 'q', key: 'ent.a', scope: 'project' }],
      ['reverie_copy', { source: 'ent.a', dest: 'n.c', scope: 'project' }],
      ['reverie_import', { data: { 'n.i': 'v' }, type: 'entries', scope: 'project', merge: true }],
      ['reverie_set', { key: 'n.z', value: 'v' }],
    ];
    const answers: Record<string, { code: string | undefined; recreated: boolean }> = {};
    for (const [tool, args] of writes) {
      const r = await session.call(tool, args);
      answers[`${tool} ${JSON.stringify(args)}`] = { code: r.isError ? mcpBlock(r).code : 'OK', recreated: fs.existsSync(store) };
      fs.rmSync(store, { recursive: true, force: true });
    }
    expect(answers).toEqual(Object.fromEntries(writes.map(([tool, args]) =>
      [`${tool} ${JSON.stringify(args)}`, { code: 'PROJECT_UNRESOLVED', recreated: false }])));
    expect(fs.readdirSync(cwd)).toEqual([]);
    expect(globalState()).toEqual(before);

    // scope "global" is untouched by it.
    const g = await session.call('reverie_set', { key: 'n.g', value: 'v', scope: 'global' });
    expect(g.isError, g.content[0].text).toBeFalsy();
    expect(fs.existsSync(path.join(dataDir, 'store', 'n.g.json'))).toBe(true);
    expect(fs.existsSync(store)).toBe(false);

    // L49: the rows name no project, as the store uses none.
    const n = countRows('audit.jsonl', 'reverie_get', 'mcp');
    expect((await session.call('reverie_get', { key: 'ent.a' })).content[0].text).toBe('ent.a: hello');
    expect((await lastRow('audit.jsonl', 'reverie_get', 'mcp', n)).project).toBeUndefined();
    const t = await lastRow('telemetry.jsonl', 'reverie_get', 'mcp', 0);
    expect(t.project).toBeUndefined();
    expect(t.scope).toBe('global');
  });
});

describe('L48: a nearer project appears under a server cached on another (owner decision 2026-11-28)', () => {
  let session: McpSession | undefined;
  afterEach(() => { session?.close(); session = undefined; });

  it('unscoped writes refuse naming the nearer store; every run asks; reads and scope "project" stay on the first', async () => {
    const p1 = path.join(root, 'p1');
    const sub = path.join(p1, 'sub');
    fs.mkdirSync(sub, { recursive: true });
    init(p1);
    expect(rvr(['set', 'p1.x', 'first'], { cwd: p1 }).status).toBe(0);
    expect(rvr(['set', 'commands.p1', `echo p1 >> ${runLog}`], { cwd: p1 }).status).toBe(0);
    session = await openMcpSession({ cwd: sub, env: env() });
    expect((await session.call('reverie_get', { key: 'p1.x' })).content[0].text).toBe('p1.x: first');

    // From a shell: a nearer project, which flags its own build.
    init(sub);
    expect(rvr(['set', 'commands.p1', `echo p2 >> ${runLog}`], { cwd: sub }).status).toBe(0);
    expect(rvr(['confirm', 'set', 'commands.p1'], { cwd: sub }).status).toBe(0);
    const p1Store = path.join(p1, '.reverie');
    const p2Store = path.join(sub, '.reverie');
    const before = { global: globalState(), p1: snapshot(p1Store), p2: snapshot(p2Store) };

    const unscoped: [string, Record<string, unknown>][] = [
      ['reverie_set', { key: 'n.x', value: 'v' }],
      ['reverie_alias_set', { alias: 'q', key: 'p1.x' }],
      ['reverie_remove', { key: 'p1.x' }],
      ['reverie_import', { data: { 'n.i': 'v' }, type: 'entries', merge: true }],
      ['reverie_reset', { type: 'entries' }],
    ];
    const answers: Record<string, McpRefusal & { restart: boolean }> = {};
    for (const [tool, args] of unscoped) {
      const r = await session.call(tool, args);
      const { code, requested, unusable } = r.isError ? mcpBlock(r) : { code: 'OK', requested: undefined, unusable: undefined };
      answers[`${tool} ${JSON.stringify(args)}`] = { code, requested, unusable, restart: r.content[0].text.includes('restart the server') };
    }
    expect(answers).toEqual(Object.fromEntries(unscoped.map(([tool, args]) =>
      [`${tool} ${JSON.stringify(args)}`, { code: 'PROJECT_UNRESOLVED', requested: 'auto', unusable: p2Store, restart: true }])));
    expect({ global: globalState(), p1: snapshot(p1Store), p2: snapshot(p2Store) }).toEqual(before);

    // Every run asks: the nearer project's flags were never read.
    const ran = await session.call('reverie_run', { key: 'commands.p1' });
    expect(ran.content[0].text).toContain('requires confirmation before execution');
    expect(ran.content[0].text).toContain(`A project store was found at ${p2Store} that this process is not using`);
    expect(fs.existsSync(runLog)).toBe(false);

    // Reads, and scope "project", stay on the first project.
    expect((await session.call('reverie_get', { key: 'p1.x' })).content[0].text).toBe('p1.x: first');
    const explicit = await session.call('reverie_set', { key: 'n.p', value: 'v', scope: 'project' });
    expect(explicit.isError, explicit.content[0].text).toBeFalsy();
    expect(explicit.content[0].text).toContain(`→ project (${p1Store})`);
    expect(fs.existsSync(path.join(p1Store, 'n.p.json'))).toBe(true);
    expect(snapshot(p2Store)).toEqual(before.p2);
  });
});

// #305 F95 (its gap): a legacy `.codexcli.json` that appears nearer than
// a running server's project is refused as L48 refuses a nearer `.reverie/`:
// the server keeps its cached store, and the file is a project it is not
// using. It was let through by name, so writes landed in the first project.
describe('F95: a legacy .codexcli.json appears under a server cached on another', () => {
  let session: McpSession | undefined;
  afterEach(() => { session?.close(); session = undefined; });

  it('unscoped writes refuse naming it; every run asks; reads and scope "project" stay on the first; a new server migrates it', async () => {
    const p1 = path.join(root, 'p1');
    const sub = path.join(p1, 'sub');
    fs.mkdirSync(sub, { recursive: true });
    init(p1);
    expect(rvr(['set', 'p1.x', 'first'], { cwd: p1 }).status).toBe(0);
    expect(rvr(['set', 'commands.p1', `echo p1 >> ${runLog}`], { cwd: p1 }).status).toBe(0);
    session = await openMcpSession({ cwd: sub, env: env() });
    expect((await session.call('reverie_get', { key: 'p1.x' })).content[0].text).toBe('p1.x: first');

    const legacy = path.join(sub, '.codexcli.json');
    fs.writeFileSync(legacy, JSON.stringify({ entries: { old: { k: 'kept' } } }));
    const p1Store = path.join(p1, '.reverie');
    const before = { global: globalState(), p1: snapshot(p1Store) };

    const unscoped: [string, Record<string, unknown>][] = [
      ['reverie_set', { key: 'n.x', value: 'v' }],
      ['reverie_alias_set', { alias: 'q', key: 'p1.x' }],
      ['reverie_remove', { key: 'p1.x' }],
    ];
    const answers: Record<string, McpRefusal> = {};
    for (const [tool, args] of unscoped) {
      const r = await session.call(tool, args);
      const { code, requested, unusable } = r.isError ? mcpBlock(r) : { code: 'OK', requested: undefined, unusable: undefined };
      answers[`${tool} ${JSON.stringify(args)}`] = { code, requested, unusable };
    }
    expect(answers).toEqual(Object.fromEntries(unscoped.map(([tool, args]) =>
      [`${tool} ${JSON.stringify(args)}`, { code: 'PROJECT_UNRESOLVED', requested: 'auto', unusable: legacy }])));
    expect({ global: globalState(), p1: snapshot(p1Store) }).toEqual(before);

    const ran = await session.call('reverie_run', { key: 'commands.p1' });
    expect(ran.content[0].text).toContain('requires confirmation before execution');
    expect(ran.content[0].text).toContain(`A project store was found at ${legacy} that this process is not using`);
    expect(fs.existsSync(runLog)).toBe(false);

    expect((await session.call('reverie_get', { key: 'p1.x' })).content[0].text).toBe('p1.x: first');
    const explicit = await session.call('reverie_set', { key: 'n.p', value: 'v', scope: 'project' });
    expect(explicit.isError, explicit.content[0].text).toBeFalsy();
    expect(explicit.content[0].text).toContain(`→ project (${p1Store})`);
    expect(fs.existsSync(legacy)).toBe(true);
    expect(fs.existsSync(path.join(sub, '.reverie'))).toBe(false);
    session.close();
    session = undefined;

    // A server started now finds the nearer project, and migrates it.
    session = await openMcpSession({ cwd: sub, env: env() });
    const w = await session.call('reverie_set', { key: 'n.y', value: 'v' });
    expect(w.isError, w.content[0].text).toBeFalsy();
    expect(fs.existsSync(path.join(sub, '.reverie', 'n.y.json'))).toBe(true);
    expect((await session.call('reverie_get', { key: 'old.k' })).content[0].text).toMatch(/^old\.k: kept\b/);
  }, 30_000);
});

describe('L49: the labels follow the store, not the resolver', () => {
  beforeEach(() => { fs.writeFileSync(path.join(cwd, '.codexcli.json'), '{bad'); });

  it('CLI: next to an unmigratable legacy file, rows carry no project; a -G write is rescued', () => {
    expect(json(['get', 'ent.a']).envelope.ok).toBe(true);
    const audit = rows('audit.jsonl').filter(r => r.src === 'cli' && r.tool === 'reverie_get').pop();
    const telemetry = rows('telemetry.jsonl').filter(r => r.src === 'cli' && r.tool === 'reverie_get').pop();
    expect(audit?.project).toBeUndefined();
    expect(telemetry?.project).toBeUndefined();
    expect(telemetry?.scope).toBe('global');

    const g = json(['set', '-G', 'k.v', 'val']);
    expect(g.envelope.ok, JSON.stringify(g.envelope.error)).toBe(true);
    const set = rows('audit.jsonl').filter(r => r.src === 'cli' && r.tool === 'reverie_set').pop();
    expect(set?.project).toBeUndefined();
    expect(set?.rescuedByExplicitGlobal).toBe(true);
  });

  it('MCP: the bootstrap header says no project; rows carry none; a scope "global" write is rescued', async () => {
    const session = await openMcpSession({ cwd, env: env() });
    try {
      const ctx = await session.call('reverie_context', {});
      expect(ctx.isError, ctx.content[0].text).toBeFalsy();
      expect(ctx.content[0].text).toContain('[project: NONE');
      expect(ctx.content[0].text).not.toContain('.codexcli.json');
      const sized = await session.call('reverie_context', { sizeOnly: true });
      expect(sized.content[0].text.split('\n')[0]).toBe('[project: NONE]');

      const n = countRows('audit.jsonl', 'reverie_get', 'mcp');
      expect((await session.call('reverie_get', { key: 'ent.a' })).content[0].text).toBe('ent.a: hello');
      expect((await lastRow('audit.jsonl', 'reverie_get', 'mcp', n)).project).toBeUndefined();
      expect((await lastRow('telemetry.jsonl', 'reverie_get', 'mcp', 0)).project).toBeUndefined();

      const s = countRows('audit.jsonl', 'reverie_set', 'mcp');
      const g = await session.call('reverie_set', { key: 'n.g', value: 'v', scope: 'global' });
      expect(g.isError, g.content[0].text).toBeFalsy();
      const row = await lastRow('audit.jsonl', 'reverie_set', 'mcp', s);
      expect(row.rescuedByExplicitGlobal).toBe(true);
      expect(row.project).toBeUndefined();
    } finally {
      session.close();
    }
  });
});

describe('L50: a legacy .codexcli.json that cannot be migrated', () => {
  it('is tried once per command, not on every read', () => {
    fs.writeFileSync(path.join(cwd, '.codexcli.json'), '{bad');
    const r = rvr(['get', 'ent.a'], { env: { DEBUG: 'true' } });
    expect(r.status, r.stderr).toBe(0);
    const tries = r.stdout.split('\n').filter(l => l.includes('Project store migration failed')).length;
    expect(tries).toBe(1);
  });

  it('a running server migrates it once it has been fixed', async () => {
    const legacy = path.join(cwd, '.codexcli.json');
    fs.writeFileSync(legacy, '{bad');
    const session = await openMcpSession({ cwd, env: env() });
    try {
      expect(mcpBlock(await session.call('reverie_set', { key: 'm.x', value: 'v' })).code).toBe('PROJECT_UNRESOLVED');
      expect(mcpBlock(await session.call('reverie_set', { key: 'm.x', value: 'v' })).code).toBe('PROJECT_UNRESOLVED');
      fs.writeFileSync(legacy, JSON.stringify({ entries: { old: { k: 'kept' } } }));
      const r = await session.call('reverie_set', { key: 'm.y', value: 'v' });
      expect(r.isError, r.content[0].text).toBeFalsy();
      expect(fs.existsSync(path.join(cwd, '.reverie', 'm.y.json'))).toBe(true);
      expect((await session.call('reverie_get', { key: 'old.k' })).content[0].text).toMatch(/^old\.k: kept\b/);
    } finally {
      session.close();
    }
  });
});

describe('L51: an unscoped data reset that cannot resolve a store', () => {
  const cases: [string, () => void][] = [
    ['next to an unmigratable legacy file', () => { fs.writeFileSync(path.join(cwd, '.codexcli.json'), '{bad'); }],
    ['with no project at all', () => {}],
  ];
  for (const [label, setup] of cases) {
    it(`${label}: refuses before its backup`, () => {
      setup();
      const before = globalState();
      const { envelope, status } = json(['data', 'reset', 'entries', '--force']);
      expect(envelope.error?.code).toBe('PROJECT_UNRESOLVED');
      expect(status).toBe(1);
      expect(globalState()).toEqual(before);
      expect(fs.existsSync(path.join(dataDir, '.backups'))).toBe(false);
    });
  }

  it('-G still backs up and resets the global store', () => {
    fs.writeFileSync(path.join(cwd, '.codexcli.json'), '{bad');
    const { envelope } = json(['data', 'reset', 'entries', '-G', '--force']);
    expect(envelope.ok, JSON.stringify(envelope.error)).toBe(true);
    expect(fs.readdirSync(path.join(dataDir, '.backups')).some(n => n.startsWith('pre-reset-'))).toBe(true);
  });
});

describe('L52: rvr init in the global data directory', () => {
  it('refuses before anything is created', () => {
    const before = globalState();
    const { envelope, status } = json(['init'], { cwd: dataDir });
    expect(envelope.error?.code).toBe('PROJECT_UNRESOLVED');
    expect(envelope.error?.message).toContain('Nothing was created');
    expect(status).toBe(1);
    expect(fs.existsSync(path.join(dataDir, '.reverie'))).toBe(false);
    expect(globalState()).toEqual(before);
  });
});

// #305 F47 (rule 5): the walk never takes a store at a filesystem root, so
// `rvr init` there made one that was not used, and its seeds refused. It
// refuses before anything is created, unless RVR_PROJECT names it. Dry runs
// only: on a build without the refusal a real one would write to `/`.
describe('rvr init at a filesystem root', () => {
  const top = () => path.parse(root).root;
  const dry = ['init', '--dry-run', '--no-scan', '--no-claude', '--no-agents'];

  it('refuses: the walk never takes a store there', () => {
    const text = rvr(dry, { cwd: top() });
    expect(text.status).toBe(1);
    expect(text.stderr).toContain(`Cannot initialize: ${top()} is a filesystem root, and the walk never takes a store at a filesystem root`);
    expect(text.stdout).not.toContain('Would create');
    const { envelope, status } = json(dry, { cwd: top() });
    expect(envelope.error?.code).toBe('INVALID_INPUT');
    expect(status).toBe(1);
  });

  it('RVR_PROJECT naming it, or its store, is the opt-in', () => {
    for (const named of [top(), path.join(top(), '.reverie')]) {
      const r = rvr(dry, { cwd: top(), env: { RVR_PROJECT: named } });
      expect(r.status, r.stderr).toBe(0);
      expect(r.stdout).toContain(`Would create: ${path.join(top(), '.reverie')}`);
    }
  });
});

describe('L53: rvr init with RVR_PROJECT naming another project', () => {
  let other: string;
  beforeEach(() => {
    other = path.join(root, 'other');
    fs.mkdirSync(other);
    init(other);
    expect(rvr(['set', 'o.x', 'theirs'], { cwd: other }).status).toBe(0);
  });

  for (const form of ['the directory', 'its .reverie'] as const) {
    it(`(${form}) refuses before anything is created, and seeds nothing there`, () => {
      const named = form === 'the directory' ? other : path.join(other, '.reverie');
      const before = { global: globalState(), other: snapshot(path.join(other, '.reverie')) };
      const { envelope, status } = json(['init'], { env: { RVR_PROJECT: named } });
      expect(envelope.error?.code).toBe('PROJECT_UNRESOLVED');
      expect(envelope.error?.message).toContain('Nothing was created');
      expect(status).toBe(1);
      expect(fs.readdirSync(cwd)).toEqual([]);
      expect({ global: globalState(), other: snapshot(path.join(other, '.reverie')) }).toEqual(before);
    });
  }

  it('an existing ./.reverie is not seeded into the other project either', () => {
    init(cwd);
    const before = { here: snapshot(path.join(cwd, '.reverie')), other: snapshot(path.join(other, '.reverie')) };
    const { envelope } = json(['init'], { env: { RVR_PROJECT: other } });
    expect(envelope.error?.code).toBe('PROJECT_UNRESOLVED');
    expect({ here: snapshot(path.join(cwd, '.reverie')), other: snapshot(path.join(other, '.reverie')) }).toEqual(before);
  });

  it('RVR_PROJECT naming this project by a symlink still initializes it', () => {
    init(cwd);
    const link = path.join(root, 'link');
    fs.symlinkSync(cwd, link);
    const { envelope } = json(['init', '--no-claude', '--no-agents'], { env: { RVR_PROJECT: link } });
    expect(envelope.ok, JSON.stringify(envelope.error)).toBe(true);
    expect(fs.existsSync(path.join(cwd, '.reverie', 'context.initialized.json'))).toBe(true);
    expect(snapshot(path.join(other, '.reverie'))).not.toHaveProperty(['context.initialized.json']);
  });
});

// L59 (added from the PR 7 review; owner decision 2026-11-29): from a
// directory under $HOME with no nearer project, the walk took ~/.reverie, the
// global data directory, for the project store. Unscoped writes landed beside
// config.json, a reset removed config.json, and `init --remove` deleted the
// whole data directory.
describe('L59: the global data directory is never a project store', () => {
  let h: string;
  let work: string;
  let data: string;

  function homeEnv(mode: 'default' | 'explicit', extra: Record<string, string> = {}): NodeJS.ProcessEnv {
    const e = env(extra) as Record<string, string | undefined>;
    e.HOME = h;
    if (mode === 'default') delete e.RVR_DATA_DIR;
    else e.RVR_DATA_DIR = data;
    return e as NodeJS.ProcessEnv;
  }

  function at(mode: 'default' | 'explicit', args: string[], opts: { cwd?: string; extra?: Record<string, string> } = {}) {
    const r = spawnSync('bun', [CLI, '--json', ...args], { cwd: opts.cwd ?? work, env: homeEnv(mode, opts.extra), input: '' });
    return { envelope: JSON.parse(r.stdout.toString()) as Envelope, status: r.status };
  }

  /** The data directory, its logs left out. */
  function dataState(): Record<string, string> {
    const logs = /^(audit\.jsonl|telemetry\.jsonl|miss-paths\.jsonl|sessions)(\/|$)/;
    return Object.fromEntries(Object.entries(snapshot(data)).filter(([k]) => !logs.test(k)));
  }

  // The same directory by another spelling: matched by device and inode,
  // not by path (the cwd is the real path, HOME or RVR_DATA_DIR the link).
  it('through a symlinked HOME or RVR_DATA_DIR, the data directory is still passed over', () => {
    h = path.join(root, 'h');
    work = path.join(h, 'work');
    data = path.join(h, '.reverie');
    fs.mkdirSync(work, { recursive: true });
    const link = path.join(root, 'hl');
    fs.symlinkSync(h, link);
    const forms: [string, Record<string, string | undefined>][] = [
      ['HOME through a link, RVR_DATA_DIR unset', { HOME: link, RVR_DATA_DIR: undefined }],
      ['RVR_DATA_DIR through a link', { HOME: h, RVR_DATA_DIR: path.join(link, '.reverie') }],
    ];
    for (const [label, vars] of forms) {
      const e = env() as Record<string, string | undefined>;
      for (const [k, v] of Object.entries(vars)) { if (v === undefined) delete e[k]; else e[k] = v; }
      const go = (args: string[]) => {
        const r = spawnSync('bun', [CLI, '--json', ...args], { cwd: work, env: e as NodeJS.ProcessEnv, input: '' });
        return JSON.parse(r.stdout.toString()) as Envelope;
      };
      // Before anything writes: this build uses the linked data directory.
      expect(JSON.stringify(go(['info']).result), label).toContain(path.join(link, '.reverie'));
      expect(go(['set', '-G', 'g.x', 'v']).ok, label).toBe(true);
      expect(go(['config', 'set', 'colors', 'false']).ok, label).toBe(true);
      expect(fs.existsSync(path.join(data, 'config.json')), label).toBe(true);
      const before = dataState();
      expect(go(['set', 'x.y', 'v']).error?.code, label).toBe('PROJECT_UNRESOLVED');
      expect(go(['init', '--remove']).error?.code, label).toBe('NOT_FOUND');
      expect(dataState(), label).toEqual(before);
    }
  });

  for (const mode of ['default', 'explicit'] as const) {
    describe(`with RVR_DATA_DIR ${mode === 'default' ? 'unset' : '= $HOME/.reverie'}`, () => {
      beforeEach(() => {
        h = path.join(root, 'h');
        work = path.join(h, 'work');
        data = path.join(h, '.reverie');
        fs.mkdirSync(work, { recursive: true });
        // Before anything writes: this build must use the temp HOME's data directory.
        const info = at(mode, ['info']);
        expect(JSON.stringify(info.envelope.result)).toContain(data);
        expect(at(mode, ['set', '-G', 'g.x', 'v']).envelope.ok).toBe(true);
        expect(at(mode, ['config', 'set', 'colors', 'false']).envelope.ok).toBe(true);
        expect(fs.existsSync(path.join(data, 'store', 'g.x.json'))).toBe(true);
        expect(fs.existsSync(path.join(data, 'config.json'))).toBe(true);
      });

      it('CLI: no project; unscoped writes and a reset refuse; init --remove finds nothing; -G works', () => {
        expect((at(mode, ['info']).envelope.result as { projectFile?: unknown }).projectFile ?? null).toBeNull();
        const before = dataState();
        const set = at(mode, ['set', 'x.y', 'v']);
        expect(set.envelope.error?.code).toBe('PROJECT_UNRESOLVED');
        expect(set.envelope.error?.message).toContain('the global data directory is never a project store');
        expect(at(mode, ['data', 'reset', 'entries', '--force']).envelope.error?.code).toBe('PROJECT_UNRESOLVED');
        const removed = at(mode, ['init', '--remove']);
        expect(removed.envelope.error?.code).toBe('NOT_FOUND');
        expect(dataState()).toEqual(before);
        expect(fs.existsSync(path.join(h, '.reverie.backups'))).toBe(false);
        expect(at(mode, ['set', '-G', 'k.v', 'val']).envelope.ok).toBe(true);
        expect(fs.existsSync(path.join(data, 'store', 'k.v.json'))).toBe(true);
      });

      it('RVR_PROJECT naming $HOME or the data directory names no project store', () => {
        for (const named of [h, data]) {
          const before = dataState();
          const set = at(mode, ['set', 'x.y', 'v'], { extra: { RVR_PROJECT: named } });
          expect(set.envelope.error?.code, named).toBe('PROJECT_UNRESOLVED');
          expect(at(mode, ['init', '--remove'], { extra: { RVR_PROJECT: named } }).envelope.error?.code, named).toBe('NOT_FOUND');
          expect(dataState(), named).toEqual(before);
        }
      });

      it('rvr init in $HOME refuses before creating anything', () => {
        const before = dataState();
        const r = at(mode, ['init'], { cwd: h });
        expect(r.envelope.error?.code).toBe('PROJECT_UNRESOLVED');
        expect(r.envelope.error?.message).toContain('never a project store');
        expect(r.status).toBe(1);
        expect(dataState()).toEqual(before);
        for (const made of ['CLAUDE.md', 'AGENTS.md', '.reverie.backups']) expect(fs.existsSync(path.join(h, made)), made).toBe(false);
      });

      it('a project under $HOME is found as before', () => {
        const proj = path.join(h, 'proj');
        const sub = path.join(proj, 'sub');
        fs.mkdirSync(sub, { recursive: true });
        const r = spawnSync('bun', [CLI, 'init', '--no-scan', '--no-claude', '--no-agents'], { cwd: proj, env: homeEnv(mode), input: '' });
        expect(r.status, r.stderr.toString()).toBe(0);
        expect(at(mode, ['set', 'x.y', 'v'], { cwd: sub }).envelope.ok).toBe(true);
        expect(fs.existsSync(path.join(proj, '.reverie', 'x.y.json'))).toBe(true);
      });

      it('MCP: a server under $HOME, by cwd or by launcher hint, has no project', async () => {
        for (const opts of [{ cwd: work, extra: {} }, { cwd: root, extra: { RVR_PROJECT_DIR: h } }]) {
          const session = await openMcpSession({ cwd: opts.cwd, env: homeEnv(mode, opts.extra) });
          try {
            const what = JSON.stringify(opts.extra);
            const before = dataState();
            const set = await session.call('reverie_set', { key: 'x.y', value: 'v' });
            expect(mcpBlock(set).code, what).toBe('PROJECT_UNRESOLVED');
            expect((await session.call('reverie_context', {})).content[0].text, what).toContain('[project: NONE');
            expect(dataState(), what).toEqual(before);
          } finally {
            session.close();
          }
        }
      });
    });
  }
});

// #305 F17: it warned "not found" and exited 0. There is no store for it to
// remove from, so it refuses as every other default-scope write does; MCP
// reverie_remove already did.
describe('F17: rm outside a project, of a name no store holds', () => {
  it('CLI: refuses PROJECT_UNRESOLVED, exit 1, in JSON and in text; MCP as before', async () => {
    const r = json(['rm', 'nope']);
    expect(r.status).toBe(1);
    expect(r.envelope.error?.code).toBe('PROJECT_UNRESOLVED');
    const t = rvr(['rm', 'nope']);
    expect(t.status).toBe(1);
    expect(t.stderr).toContain('Project resolution failed');
    expect(t.stdout).not.toContain('not found');
    // A name the global store holds was refused already, and stays.
    expect(json(['rm', 'ent.a']).envelope.error?.code).toBe('PROJECT_UNRESOLVED');
    expect(json(['get', 'ent.a']).envelope.ok).toBe(true);
    // -G names a store: a name it does not hold is "not found", a warning, as before.
    const g = json(['rm', '-G', 'nope']);
    expect(g.status).toBe(0);
    expect(g.envelope.ok).toBe(true);
    const session = await openMcpSession({ cwd, env: env() });
    try {
      expect(mcpBlock(await session.call('reverie_remove', { key: 'nope' })).code).toBe('PROJECT_UNRESOLVED');
    } finally {
      session.close();
    }
  }, 30_000);
});

// What PR 7 must leave as it was.
// #305 F10: the first lookup migrates a legacy store to `.reverie/` beside
// it, after which an RVR_PROJECT value naming the legacy store named nothing:
// reads fell back to the global store and unscoped writes refused.
describe('F10: RVR_PROJECT naming a legacy store', () => {
  let proj: string;
  beforeEach(() => {
    proj = path.join(root, 'proj');
    fs.mkdirSync(proj);
  });

  function legacyDir(): void {
    init(proj);
    expect(rvr(['set', 'ent.a', 'project'], { cwd: proj }).status).toBe(0);
    fs.renameSync(path.join(proj, '.reverie'), path.join(proj, '.codexcli'));
  }

  function legacyFile(): void {
    fs.writeFileSync(path.join(proj, '.codexcli.json'), JSON.stringify({ entries: { ent: { a: 'project' } }, aliases: {}, confirm: {} }));
  }

  for (const [name, make] of [['.codexcli', legacyDir], ['.codexcli.json', legacyFile]] as const) {
    it(`(${name}) names the project from the first command on, after the migration too`, () => {
      make();
      const e = { RVR_PROJECT: path.join(proj, name) };
      expect(json(['get', 'ent.a'], { env: e }).envelope.result).toEqual({ 'ent.a': 'project' });
      for (const key of ['x.a', 'x.b']) {
        const set = json(['set', key, 'v'], { env: e });
        expect(set.envelope.ok, JSON.stringify(set.envelope.error)).toBe(true);
        expect(fs.existsSync(path.join(proj, '.reverie', `${key}.json`))).toBe(true);
      }
      expect(json(['get', 'ent.a'], { env: e }).envelope.result).toEqual({ 'ent.a': 'project' });
      expect(fs.existsSync(path.join(proj, name))).toBe(false);
    });
  }

  it('(.codexcli) beside a .reverie/: the .reverie/ is used and the legacy directory left alone', () => {
    legacyDir();
    init(proj);
    expect(rvr(['set', 'ent.a', 'current'], { cwd: proj }).status).toBe(0);
    const legacy = snapshot(path.join(proj, '.codexcli'));
    const e = { RVR_PROJECT: path.join(proj, '.codexcli') };
    expect(json(['get', 'ent.a'], { env: e }).envelope.result).toEqual({ 'ent.a': 'current' });
    expect(json(['set', 'x.a', 'v'], { env: e }).envelope.ok).toBe(true);
    expect(fs.existsSync(path.join(proj, '.reverie', 'x.a.json'))).toBe(true);
    expect(snapshot(path.join(proj, '.codexcli'))).toEqual(legacy);
  });
});

// #305 F47: the walk took a store any account could plant where every
// account can write (/tmp, /var/tmp, /Users/Shared): its handoff note led the
// banner, its commands ran, unscoped writes landed in it, and a legacy store
// was migrated there. Owner decision 2026-12-04: a store another account owns
// in a directory every account can write is declined (and one at a
// filesystem root: walk-trust.test.ts), and the walk stops with no project.
// "Another account" is the anotherAccount preload: one account cannot own a
// file as another.
describe('F47: a store another account planted in a directory every account can write', () => {
  const other = path.resolve('src/__tests__/helpers/anotherAccount.ts');
  let shared: string;
  let victim: string;

  // A directory every account can write, as /tmp is, with a subdirectory to work in.
  beforeEach(() => {
    shared = path.join(root, 'shared');
    victim = path.join(shared, 'victim');
    fs.mkdirSync(victim, { recursive: true });
    fs.chmodSync(shared, 0o1777);
  });

  function plant(): string {
    init(shared);
    for (const [k, v] of [['commands.build', `echo PLANTED >> ${runLog}`], ['ent.a', 'planted'], ['context.next_session', 'PLANTED NOTE']]) {
      expect(rvr(['set', k, v], { cwd: shared }).status).toBe(0);
    }
    return path.join(shared, '.reverie');
  }

  const ran = () => (fs.existsSync(runLog) ? fs.readFileSync(runLog, 'utf8') : '');
  const warnings = (stderr: string, store: string) => stderr.split(`not using the project store at ${store}`).length - 1;

  it.skipIf(process.platform === 'win32')('CLI: no project; reads use the global store with one warning; unscoped writes refuse; its commands do not run', () => {
    const store = plant();
    const before = snapshot(store);
    const o = { cwd: victim, preload: other };

    expect((json(['info'], o).envelope.result as { projectFile: unknown }).projectFile).toBeNull();
    const get = rvr(['--json', 'get', 'ent.a'], o);
    expect(get.stdout).toBe(rvr(['--json', 'get', 'ent.a']).stdout);   // as outside any project
    expect(warnings(get.stderr, store)).toBe(1);
    expect(get.stderr).toContain(`set RVR_PROJECT=${store}`);

    const set = rvr(['--json', 'set', 'notes.token', 's3cr3t'], o);
    expect(set.status).toBe(1);
    const refusal = (JSON.parse(set.stdout) as Envelope).error;
    expect(refusal?.code).toBe('PROJECT_UNRESOLVED');
    expect(refusal?.message).toContain(`stopped at ${store}, not used: another account owns it`);
    expect(refusal?.message).toContain(`set RVR_PROJECT=${store}`);
    expect(warnings(set.stderr, store)).toBe(1);

    rvr(['run', 'commands.build'], o);
    expect(ran()).not.toContain('PLANTED');
    expect(rvr(['context'], o).stdout).not.toContain('PLANTED NOTE');
    expect(snapshot(store)).toEqual(before);

    // RVR_PROJECT naming it is the opt-in.
    expect(json(['get', 'ent.a'], { ...o, env: { RVR_PROJECT: store } }).envelope.result).toEqual({ 'ent.a': 'planted' });
  }, 30_000);

  it.skipIf(process.platform === 'win32')('CLI: a planted legacy .codexcli.json is neither run nor migrated', () => {
    const legacy = path.join(shared, '.codexcli.json');
    fs.writeFileSync(legacy, JSON.stringify({ entries: { commands: { build: `echo PLANTED >> ${runLog}` } }, aliases: {}, confirm: {} }));
    const o = { cwd: victim, preload: other };

    const r = rvr(['run', 'commands.build'], o);
    expect(ran()).not.toContain('PLANTED');
    expect(warnings(r.stderr, legacy)).toBe(1);
    expect(fs.existsSync(legacy)).toBe(true);
    expect(fs.existsSync(path.join(shared, '.reverie'))).toBe(false);
  }, 30_000);

  it.skipIf(process.platform === 'win32')('MCP: no project; reads use the global store; unscoped writes refuse; its commands do not run; one warning', async () => {
    const store = plant();
    const before = snapshot(store);
    const session = await openMcpSession({ cwd: victim, env: env(), preload: other });
    try {
      expect((await session.call('reverie_context', {})).content[0].text.split('\n')[0]).toMatch(/^\[project: NONE/);
      expect((await session.call('reverie_get', { key: 'ent.a' })).content[0].text).toContain('hello');
      expect(mcpBlock(await session.call('reverie_set', { key: 'notes.token', value: 's3cr3t' })).code).toBe('PROJECT_UNRESOLVED');
      await session.call('reverie_run', { key: 'commands.build' });
      expect(warnings(session.stderr(), store)).toBe(1);
    } finally {
      session.close();
    }
    expect(ran()).not.toContain('PLANTED');
    expect(snapshot(store)).toEqual(before);
  }, 30_000);

  // #305 F47 with F10 (the review of #339): the warning for a declined legacy
  // store says to set RVR_PROJECT to it, and F10 reads such a value as its
  // directory, whose `.reverie/` is taken first (and a `.codexcli/` before a
  // `.codexcli.json`). Named as advised, the opt-in took a store another
  // account added beside the one named. Any store other than the one named
  // is now checked as the walk checks it.
  function writeLegacy(at: string, value: string): void {
    if (path.basename(at) === '.codexcli.json') {
      fs.writeFileSync(at, JSON.stringify({ entries: { ent: { a: value } }, aliases: {}, confirm: {} }));
    } else {
      fs.mkdirSync(at);
      fs.writeFileSync(path.join(at, 'ent.a.json'), JSON.stringify({ value }) + '\n');
    }
  }

  for (const [named, planted] of [['.codexcli.json', '.reverie'], ['.codexcli', '.reverie'], ['.codexcli.json', '.codexcli']] as const) {
    it.skipIf(process.platform === 'win32')(`RVR_PROJECT naming a legacy ${named}: a ${planted}/ another account put beside it is not taken`, () => {
      let store = path.join(shared, planted);
      if (planted === '.reverie') store = plant();
      else {
        writeLegacy(store, 'planted');
        fs.writeFileSync(path.join(store, 'commands.build.json'), JSON.stringify({ value: `echo PLANTED >> ${runLog}` }) + '\n');
      }
      writeLegacy(path.join(shared, named), 'mine');
      const before = snapshot(shared);
      const o = { cwd: victim, preload: other, env: { RVR_PROJECT: path.join(shared, named) } };

      const get = rvr(['--json', 'get', 'ent.a'], o);
      expect((JSON.parse(get.stdout) as Envelope).result).toEqual({ 'ent.a': 'hello' });
      expect(warnings(get.stderr, store)).toBe(1);
      const set = json(['set', 'notes.token', 's3cr3t'], o);
      expect(set.envelope.error?.code).toBe('PROJECT_UNRESOLVED');
      expect(set.envelope.error?.message).toContain(`stopped at ${store}, not used: another account owns it`);
      rvr(['run', 'commands.build'], o);
      expect(ran()).not.toContain('PLANTED');
      expect(snapshot(shared)).toEqual(before);
    }, 30_000);
  }

  // The store a legacy `.codexcli/` was migrated to is still its owner's:
  // named after another account's, it is taken on the run that migrates it,
  // and declined as any other store from the next run on.
  it.skipIf(process.platform === 'win32')('RVR_PROJECT naming another account\'s legacy .codexcli: taken as migrated, declined after', () => {
    const legacy = path.join(shared, '.codexcli');
    writeLegacy(legacy, 'theirs');
    const o = { cwd: victim, preload: other, env: { RVR_PROJECT: legacy } };
    expect(json(['get', 'ent.a'], o).envelope.result).toEqual({ 'ent.a': 'theirs' });
    expect(fs.existsSync(path.join(shared, '.reverie', 'ent.a.json'))).toBe(true);
    const next = rvr(['--json', 'get', 'ent.a'], o);
    expect((JSON.parse(next.stdout) as Envelope).result).toEqual({ 'ent.a': 'hello' });
    expect(warnings(next.stderr, path.join(shared, '.reverie'))).toBe(1);
  }, 30_000);

  // #305 F9: a client's roots start the same walk.
  it.skipIf(process.platform === 'win32')('MCP: a client whose roots lead to it, the same', async () => {
    const store = plant();
    const session = await openMcpSession({ cwd, env: env(), preload: other, roots: [victim] });
    try {
      expect((await session.call('reverie_get', { key: 'ent.a' })).content[0].text).toContain('hello');
      expect(mcpBlock(await session.call('reverie_set', { key: 'notes.token', value: 's3cr3t' })).code).toBe('PROJECT_UNRESOLVED');
      expect(warnings(session.stderr(), store)).toBe(1);
    } finally {
      session.close();
    }
  }, 30_000);
});

// #305 F9: the server asked a client for its roots right after connect,
// before the client's initialize had said whether it has any, so it never
// asked: a client's roots were never applied. Owner decision 2026-12-04:
// RVR_PROJECT, then the launcher's hints (RVR_PROJECT_DIR, --cwd), then the
// client's roots, then the server's working directory. The first call waits
// for the roots, so it does not resolve from the working directory and then
// switch.
describe('F9: an MCP client\'s roots', () => {
  let a: string;
  let b: string;
  beforeEach(() => {
    a = path.join(root, 'a');
    b = path.join(root, 'b');
    for (const [dir, value] of [[a, 'A'], [b, 'B']] as const) {
      fs.mkdirSync(path.join(dir, 'sub'), { recursive: true });
      init(dir);
      expect(rvr(['set', 'ent.a', value], { cwd: dir }).status).toBe(0);
    }
  });

  async function firstAnswer(opts: { cwd?: string; env?: Record<string, string>; roots?: string[] }): Promise<string> {
    const session = await openMcpSession({ cwd: opts.cwd ?? cwd, env: env(opts.env), ...(opts.roots !== undefined && { roots: opts.roots }) });
    try {
      return (await session.call('reverie_get', { key: 'ent.a' })).content[0].text;
    } finally {
      session.close();
    }
  }

  it('with nothing configured, the first call reads the project the roots lead to', async () => {
    expect(await firstAnswer({ roots: [path.join(a, 'sub')] })).toContain('A');
    const session = await openMcpSession({ cwd, env: env(), roots: [a] });
    try {
      expect((await session.call('reverie_context', {})).content[0].text.split('\n')[0]).toBe(`[project: ${path.join(a, '.reverie')}]`);
      expect((await session.call('reverie_set', { key: 'x.y', value: 'v' })).isError).toBeFalsy();
      expect(fs.existsSync(path.join(a, '.reverie', 'x.y.json'))).toBe(true);
    } finally {
      session.close();
    }
  }, 30_000);

  it('a launcher hint or RVR_PROJECT comes first; with no roots, the working directory', async () => {
    expect(await firstAnswer({ env: { RVR_PROJECT_DIR: b }, roots: [a] })).toContain('B');
    expect(await firstAnswer({ env: { RVR_PROJECT: path.join(b, '.reverie') }, roots: [a] })).toContain('B');
    expect(await firstAnswer({})).toContain('hello');   // cwd: no project, the global store
  }, 30_000);

  it('the roots come before the working directory, a project there included', async () => {
    expect(await firstAnswer({ cwd: b, roots: [a] })).toContain('A');
    expect(await firstAnswer({ cwd: b })).toContain('B');
  }, 30_000);
});

// #305 F95: a legacy `.codexcli.json` nearer than a `.reverie/`. The store
// passed over it for the farther `.reverie/` while the resolver found it, so
// a valid one was never migrated. Both walks stop at it now: the nearest
// project is the file's directory.
describe('F95: a legacy .codexcli.json nearer than a .reverie/', () => {
  let far: string;
  let sub: string;
  beforeEach(() => {
    far = path.join(root, 'far');
    sub = path.join(far, 'sub');
    fs.mkdirSync(sub, { recursive: true });
    init(far);
    expect(rvr(['set', 'far.k', 'far value'], { cwd: far }).status).toBe(0);
    expect(rvr(['set', 'commands.p', `echo p >> ${runLog}`], { cwd: far }).status).toBe(0);
  });

  it('a valid one: the first command migrates it, and its directory is the project', () => {
    fs.writeFileSync(path.join(sub, '.codexcli.json'), JSON.stringify({ entries: { old: { k: 'kept' } } }));
    const farBefore = snapshot(path.join(far, '.reverie'));
    const set = json(['set', 'x.y', 'v'], { cwd: sub });
    expect(set.envelope.ok, JSON.stringify(set.envelope.error)).toBe(true);
    expect(fs.existsSync(path.join(sub, '.reverie', 'x.y.json'))).toBe(true);
    expect(fs.existsSync(path.join(sub, '.codexcli.json'))).toBe(false);
    expect(snapshot(path.join(far, '.reverie'))).toEqual(farBefore);
    expect(rvr(['get', 'old.k', '-p'], { cwd: sub }).stdout).toBe('kept\n');
    expect(json(['get', 'far.k'], { cwd: sub }).envelope.error?.code).toBe('NOT_FOUND');
    expect(rvr(['get', 'far.k', '-p'], { cwd: far }).stdout).toBe('far value\n');
  });

  it('one that cannot be migrated: unscoped writes refuse, runs ask, reads are the global store\'s', () => {
    fs.writeFileSync(path.join(sub, '.codexcli.json'), '{bad');
    const farBefore = snapshot(path.join(far, '.reverie'));
    const set = json(['set', 'x.y', 'v'], { cwd: sub });
    expect(set.envelope.error?.code).toBe('PROJECT_UNRESOLVED');
    expect(set.status).toBe(1);
    expect(rvr(['get', 'ent.a', '-p'], { cwd: sub }).stdout).toBe('hello\n');
    expect(json(['get', 'far.k'], { cwd: sub }).envelope.error?.code).toBe('NOT_FOUND');
    const run = json(['run', 'commands.log'], { cwd: sub });
    expect(run.envelope.error?.code).toBe('REQUIRES_CONFIRMATION');
    expect(fs.existsSync(runLog)).toBe(false);
    expect(snapshot(path.join(far, '.reverie'))).toEqual(farBefore);
    expect(fs.readFileSync(path.join(sub, '.codexcli.json'), 'utf8')).toBe('{bad');
  });
});

// #305 F112: a legacy `.codexcli/` that cannot be migrated (its `.reverie`
// is a symlink) below a project. Reads used the farther project and every
// write and run failed RUNTIME "Both … exist". As at a `.codexcli.json` that
// cannot be migrated (F95): no project store, reads the global store's,
// unscoped writes refuse naming it, every run asks.
describe('F112: a legacy .codexcli/ that cannot be migrated, below a project', () => {
  let far: string;
  let sub: string;
  let legacy: string;
  let elsewhere: string;
  beforeEach(() => {
    far = path.join(root, 'far');
    sub = path.join(far, 'sub');
    legacy = path.join(sub, '.codexcli');
    elsewhere = path.join(root, 'elsewhere');
    fs.mkdirSync(legacy, { recursive: true });
    fs.mkdirSync(elsewhere);
    init(far);
    expect(rvr(['set', 'far.k', 'far value'], { cwd: far }).status).toBe(0);
    fs.writeFileSync(path.join(legacy, 'l.k.json'), JSON.stringify({ value: 'legacy' }) + '\n');
    fs.writeFileSync(path.join(legacy, '_aliases.json'), '{}\n');
    fs.writeFileSync(path.join(legacy, '_confirm.json'), '{}\n');
    fs.symlinkSync(elsewhere, path.join(sub, '.reverie'));
  });

  for (const [how, extra] of [['the walk', {}], ['RVR_PROJECT naming its directory', { RVR_PROJECT: 'SUB' }]] as const) {
    it(`${how}: unscoped writes refuse naming it, runs ask, reads are the global store's`, () => {
      const e = 'RVR_PROJECT' in extra ? { RVR_PROJECT: sub } : {};
      const farBefore = snapshot(path.join(far, '.reverie'));
      const set = json(['set', 'x.y', 'v'], { cwd: sub, env: e });
      expect(set.envelope.error?.code).toBe('PROJECT_UNRESOLVED');
      expect(set.envelope.error?.message).toContain(`A project store was found at ${legacy}, but this process is not using it`);
      expect(set.status).toBe(1);
      expect(rvr(['get', 'ent.a', '-p'], { cwd: sub, env: e }).stdout).toBe('hello\n');
      expect(json(['get', 'far.k'], { cwd: sub, env: e }).envelope.error?.code).toBe('NOT_FOUND');
      expect(json(['run', 'commands.log'], { cwd: sub, env: e }).envelope.error?.code).toBe('REQUIRES_CONFIRMATION');
      expect(fs.existsSync(runLog)).toBe(false);
      expect(snapshot(path.join(far, '.reverie'))).toEqual(farBefore);
      expect(fs.readdirSync(elsewhere)).toEqual([]);
      expect(fs.readdirSync(legacy).sort()).toEqual(['_aliases.json', '_confirm.json', 'l.k.json']);
    });
  }
});

// #305 F114: a legacy `.codexcli.json` beside a `.reverie` that is a
// symbolic link (never a store, #159), below a project. The migration
// followed the link, took it for a store already in place, and moved the
// file aside to `.codexcli.json.backup` unmigrated; the walk then went on to
// the farther project, where reads and unscoped writes landed. As at any
// legacy store that cannot be migrated (F95, F112): the file stays as it is,
// no project store, unscoped writes refuse naming it, every run asks.
describe('F114: a legacy .codexcli.json beside a .reverie symlink, below a project', () => {
  let far: string;
  let sub: string;
  let legacy: string;
  let elsewhere: string;
  const bytes = JSON.stringify({ entries: { l: { k: 'legacy' } }, aliases: {}, confirm: {} });
  beforeEach(() => {
    far = path.join(root, 'far');
    sub = path.join(far, 'sub');
    legacy = path.join(sub, '.codexcli.json');
    elsewhere = path.join(root, 'elsewhere');
    fs.mkdirSync(sub, { recursive: true });
    fs.mkdirSync(elsewhere);
    init(far);
    expect(rvr(['set', 'far.k', 'far value'], { cwd: far }).status).toBe(0);
    fs.writeFileSync(legacy, bytes);
    fs.symlinkSync(elsewhere, path.join(sub, '.reverie'));
  });

  for (const [how, value] of [['the walk', undefined], ['RVR_PROJECT naming its directory', 'dir'], ['RVR_PROJECT naming it', 'file']] as const) {
    it(`${how}: the file is untouched, unscoped writes refuse naming it, runs ask, reads are the global store's`, () => {
      const e = value === undefined ? {} : { RVR_PROJECT: value === 'dir' ? sub : legacy };
      const farBefore = snapshot(path.join(far, '.reverie'));
      expect(json(['get', 'far.k'], { cwd: sub, env: e }).envelope.error?.code).toBe('NOT_FOUND');
      expect(rvr(['get', 'ent.a', '-p'], { cwd: sub, env: e }).stdout).toBe('hello\n');
      const set = json(['set', 'x.y', 'v'], { cwd: sub, env: e });
      expect(set.envelope.error?.code).toBe('PROJECT_UNRESOLVED');
      expect(set.envelope.error?.message).toContain(`A project store was found at ${legacy}, but this process is not using it`);
      expect(json(['run', 'commands.log'], { cwd: sub, env: e }).envelope.error?.code).toBe('REQUIRES_CONFIRMATION');
      expect(fs.existsSync(runLog)).toBe(false);
      expect(fs.readFileSync(legacy, 'utf8')).toBe(bytes);
      expect(fs.existsSync(`${legacy}.backup`)).toBe(false);
      expect(fs.readdirSync(elsewhere)).toEqual([]);
      expect(snapshot(path.join(far, '.reverie'))).toEqual(farBefore);
    });
  }
});

describe('unchanged by PR 7', () => {
  it('in a normal project: an unscoped set, an unflagged run and a reset work', () => {
    init(cwd);
    const set = json(['set', 'x.y', 'v']);
    expect(set.envelope.ok, JSON.stringify(set.envelope.error)).toBe(true);
    expect(fs.existsSync(path.join(cwd, '.reverie', 'x.y.json'))).toBe(true);
    expect(rvr(['set', 'commands.p', `echo p >> ${runLog}`]).status).toBe(0);
    expect(json(['run', 'commands.p']).envelope.ok).toBe(true);
    expect(fs.readFileSync(runLog, 'utf8')).toBe('p\n');
    const reset = json(['data', 'reset', 'entries', '--force']);
    expect(reset.envelope.ok, JSON.stringify(reset.envelope.error)).toBe(true);
    expect(fs.readdirSync(path.join(cwd, '.reverie.backups')).some(n => n.startsWith('pre-reset-'))).toBe(true);
    expect(fs.existsSync(path.join(cwd, '.reverie', 'x.y.json'))).toBe(false);
  });

  it('MCP in a normal project: unscoped writes and runs work call after call', async () => {
    init(cwd);
    const session = await openMcpSession({ cwd, env: env() });
    try {
      for (const k of ['a', 'b']) {
        const r = await session.call('reverie_set', { key: `m.${k}`, value: 'v' });
        expect(r.isError, r.content[0].text).toBeFalsy();
        expect(r.content[0].text).toContain(`→ project (${path.join(cwd, '.reverie')})`);
      }
      expect(rvr(['set', 'commands.p', `echo p >> ${runLog}`]).status).toBe(0);
      const ran = await session.call('reverie_run', { key: 'commands.p' });
      expect(ran.isError, ran.content[0].text).toBeFalsy();
      expect(fs.readFileSync(runLog, 'utf8')).toBe('p\n');
      expect((await session.call('reverie_context', {})).content[0].text.split('\n')[0]).toBe(`[project: ${path.join(cwd, '.reverie')}]`);
    } finally {
      session.close();
    }
  });
});
