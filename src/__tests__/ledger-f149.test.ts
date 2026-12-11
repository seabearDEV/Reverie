// #305 F149: `exact` on reverie_get, and the fold steps printed for MCP carry it.
//
// A thread that is due for a fold is listed by reverie_stale, with the steps
// to fold one: read the entry, rewrite it to take in what its replies
// settled, write it with fold. The CLI's steps name `get --exact` and
// `set --exact` (#341, #305 F133); the steps printed for MCP named neither,
// and reverie_get had no exact form. So with an alias that has a listed
// entry's name, the steps could read and fold another entry than the one
// listed: with an entry `Dxp` and an alias `Dxp` of `oth` in one store, they
// showed `oth` and folded it.
//
// The tests here call what the printed text says, parameter for parameter,
// and hold one thing of every fold they make: the replies it deleted are the
// replies the read before it showed, and they are the listed entry's. Each
// state is made in two sandboxes; the second is driven through the tools and
// the first through `rvr get --exact` and `rvr set --exact --fold`, and what
// the two stores then hold is compared.
//
// Spawns the built dist (assumes `bun run build` has run), each sandbox with
// a private HOME and RVR_DATA_DIR.

import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { openMcpSession, type McpSession } from './helpers/mcpSession';
import { assertDistHonorsDataDir } from './helpers/spawnGuard';

const CLI = path.resolve('dist/index.js');

type Where = 'project' | 'global';
const G = (where: Where) => (where === 'global' ? ['-G'] : []);

interface Ran { stdout: string; all: string; status: number | null }
interface Answer { text: string; isError: boolean }
/** What the audit log says of one call. */
interface Row { src: string; tool: string; key?: string; success: boolean; aliasResolved?: string; errorCode?: string }

/** What a store directory holds: each entry's value, the alias map, and how many replies each key has. */
function held(dir: string) {
  if (!fs.existsSync(dir)) return null;
  const entries: Record<string, unknown> = {};
  for (const name of fs.readdirSync(dir).sort()) {
    if (!name.endsWith('.json') || name.startsWith('_')) continue;
    entries[name.slice(0, -'.json'.length)] = (JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8')) as { value: unknown }).value;
  }
  const aliasFile = path.join(dir, '_aliases.json');
  const aliases = fs.existsSync(aliasFile) ? JSON.parse(fs.readFileSync(aliasFile, 'utf8')) as unknown : null;
  const replies: Record<string, number> = {};
  const dirOfReplies = path.join(dir, '_replies');
  for (const name of fs.existsSync(dirOfReplies) ? fs.readdirSync(dirOfReplies) : []) {
    const key = name.split('@')[0];
    replies[key] = (replies[key] ?? 0) + 1;
  }
  return { entries, aliases, replies };
}

/** One sandbox: a project with a store, a data directory, and the command and the server that use them. */
function sandbox() {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'reverie-f149-')));
  const proj = path.join(root, 'proj');
  const dataDir = path.join(root, 'data');
  for (const d of [proj, dataDir, path.join(root, 'home')]) fs.mkdirSync(d);
  let session: McpSession | undefined;

  const env = (): NodeJS.ProcessEnv => {
    const e: Record<string, string | undefined> = {
      ...process.env, HOME: path.join(root, 'home'), RVR_DATA_DIR: dataDir, RVR_COMMITTER: 'ada@example.com', RVR_AGENT_NAME: 'test-agent', GIT_CONFIG_NOSYSTEM: '1',
    };
    for (const name of ['RVR_NO_PROJECT', 'RVR_PROJECT', 'RVR_PROJECT_DIR', 'RVR_SESSION', 'RVR_OUTPUT', 'XDG_CONFIG_HOME']) delete e[name];
    return e as NodeJS.ProcessEnv;
  };
  /** Run the CLI; `status` is null when it was still running after 10 s. */
  const rvr = (args: string[]): Ran => {
    const r = spawnSync('bun', [CLI, ...args], { cwd: proj, env: env(), input: '', timeout: 10_000, killSignal: 'SIGKILL' });
    return { stdout: r.stdout.toString(), all: r.stdout.toString() + r.stderr.toString(), status: r.status };
  };
  /** rvr, which must succeed. */
  const ok = (args: string[]): Ran => {
    const r = rvr(args);
    expect(r.status, `${args.join(' ')}: ${r.all}`).toBe(0);
    return r;
  };
  const dir = (where: Where) => (where === 'global' ? path.join(dataDir, 'store') : path.join(proj, '.reverie'));

  ok(['init', '--no-scan', '--no-claude', '--no-agents']);
  return {
    rvr, ok, dir,
    /** Call a tool of this sandbox's server. */
    async tool(name: string, args: Record<string, unknown>): Promise<Answer> {
      session ??= await openMcpSession({ cwd: proj, env: env() });
      const r = await session.call(name, args);
      return { text: r.content.map(c => c.text).join('\n'), isError: r.isError === true };
    },
    /** Write a store's alias map as a file brought in from outside would be. */
    aliases(where: Where, map: Record<string, string>) {
      fs.mkdirSync(dir(where), { recursive: true });
      fs.writeFileSync(path.join(dir(where), '_aliases.json'), JSON.stringify(map));
    },
    /** What both stores hold. */
    holds: () => ({ project: held(dir('project')), global: held(dir('global')) }),
    /** The newest row of the audit log for `tool` called from `src`: which entry the call was about. */
    row(src: 'cli' | 'mcp', tool: string) {
      // --include-test: the suite's rows are tagged as test traffic (RVR_TEST), which the listing leaves out.
      const rows = (JSON.parse(ok(['--json', 'audit', '--include-test', '-n', '200']).stdout) as { result: Row[] }).result.filter(r => r.src === src && r.tool === tool);
      expect(rows.length, `no ${src} row for ${tool}`).toBeGreaterThan(0);
      const newest = rows[0];
      return { key: newest.key, success: newest.success, aliasResolved: newest.aliasResolved, errorCode: newest.errorCode };
    },
    close() {
      session?.close();
      fs.rmSync(root, { recursive: true, force: true });
    },
  };
}
type Sandbox = ReturnType<typeof sandbox>;

const open: Sandbox[] = [];
/** The same state in two sandboxes: the command runs in the first, the tools in the second. */
function twice(make: (s: Sandbox) => void): [Sandbox, Sandbox] {
  const pair: [Sandbox, Sandbox] = [sandbox(), sandbox()];
  open.push(...pair);
  for (const s of pair) make(s);
  return pair;
}

/** An entry whose thread is due for a fold: five replies, `about <key> 1` to `about <key> 5`. */
function due(s: Sandbox, where: Where, key: string) {
  s.ok(['set', ...G(where), key, `echo ${key}`]);
  for (let i = 1; i <= 5; i++) s.ok(['reply', ...G(where), key, `about ${key} ${i}`]);
}

/** Whose replies a text shows: each key K with an `about K n` in it. */
const shows = (text: string): string[] => [...new Set([...text.matchAll(/about (\S+) \d/g)].map(m => m[1]))].sort();

/** The parameters a clause of a printed step names: `with fold: true and exact: true`, `with scope "global"`. */
function named(clause: string | undefined): Record<string, unknown> {
  const c = clause ?? '';
  return {
    ...(c.includes('fold: true') && { fold: true }),
    ...(c.includes('exact: true') && { exact: true }),
    ...(c.includes('scope "global"') && { scope: 'global' }),
  };
}

/** The keys reverie_stale lists as due, each with whether it is marked [global], and the two calls its steps name. */
function staleSays(text: string) {
  const lines = text.split('\n');
  const at = lines.findIndex(l => /^\d+ threads? due for a fold:$/.test(l));
  expect(at, text).toBeGreaterThanOrEqual(0);
  const end = lines.findIndex(l => l.startsWith('To fold one:'));
  expect(end, text).toBeGreaterThan(at);
  const listed = lines.slice(at + 1, end).map(l => {
    const m = /^(\S+) {2}\(.*\)( \[global\])?$/.exec(l);
    expect(m, l).not.toBeNull();
    return { key: m![1], global: m![2] !== undefined };
  });
  const m = /^To fold one: reverie_get it( with [^,]*)?, rewrite the entry to take in what its replies settled, then reverie_set it( with [^.]*)\.( For one marked \[global\], use scope "global"( on both calls)?\.)?$/.exec(lines[end]);
  expect(m, lines[end]).not.toBeNull();
  // #305 F150: for one marked [global] the hint names the global scope, and says which calls take it: both.
  // A hint that names the scope and not the calls is followed here with the scope on neither.
  const marked = (k: { global: boolean }) => (k.global && m![4] !== undefined ? { scope: 'global' } : {});
  return {
    listed,
    /** Whether the hint for a mixed list says which calls take the global scope. */
    scopeOnBoth: m![3] === undefined ? undefined : m![4] !== undefined,
    get: (k: { key: string; global: boolean }) => ({ key: k.key, ...named(m![1]), ...marked(k) }),
    set: (k: { key: string; global: boolean }, value: string) => ({ key: k.key, value, ...named(m![2]), ...marked(k) }),
  };
}

/** The call the line under a thread that is due names: the key it gives (the name the reader passed, where it says `it`) and its parameters. */
function foldLineSays(text: string, typed: string, value: string) {
  const line = text.split('\n').find(l => l.startsWith('Due for a fold:'));
  expect(line, text).toBeDefined();
  const m = /, then reverie_set (it|'[^']*') with ([^.]*)\.$/.exec(line!);
  expect(m, line).not.toBeNull();
  return { key: m![1] === 'it' ? typed : m![1].slice(1, -1), value, ...named(m![2]) };
}

beforeAll(() => { assertDistHonorsDataDir(); });

afterEach(() => {
  for (const s of open.splice(0)) s.close();
});

/** `Dxp` and `oth`, both due, and an alias `Dxp` of `oth` in the same store; `al`, an alias of `oth` that is no entry. */
const pair = (s: Sandbox) => {
  due(s, 'project', 'oth');
  due(s, 'project', 'Dxp');
  s.aliases('project', { Dxp: 'oth', al: 'oth' });
};

describe('#305 F149: reverie_get with exact reads the name as the key itself, as rvr get --exact does', () => {
  it('shows the entry of that name and its replies, with no word of the alias; the row has no alias resolved', async () => {
    const [cli, mcp] = twice(pair);
    const before = mcp.holds();

    const command = cli.ok(['get', '--exact', 'Dxp']);
    const got = await mcp.tool('reverie_get', { key: 'Dxp', exact: true });

    expect(got.isError, got.text).toBe(false);
    expect(got.text.startsWith('Dxp: echo Dxp'), got.text).toBe(true);
    expect(shows(got.text), 'the replies shown are that entry\'s').toEqual(['Dxp']);
    expect(shows(command.all)).toEqual(['Dxp']);
    // No alias stood in front of the name: neither says one did.
    expect(got.text).not.toContain('alias');
    expect(command.all).not.toContain('is a project alias');
    expect(mcp.row('mcp', 'reverie_get')).toEqual({ key: 'Dxp', success: true, aliasResolved: undefined, errorCode: undefined });
    expect(cli.row('cli', 'reverie_get')).toEqual({ key: 'Dxp', success: true, aliasResolved: undefined, errorCode: undefined });
    expect(mcp.holds(), 'a read changes nothing').toEqual(before);
  }, 120_000);

  for (const [said, exact] of [['without exact', {}], ['with exact: false', { exact: false }]] as const) it(`${said}, a name is read as before: through the alias, with the warning`, async () => {
    const [cli, mcp] = twice(pair);

    const command = cli.ok(['get', 'Dxp']);
    const got = await mcp.tool('reverie_get', { key: 'Dxp', ...exact });

    expect(got.isError, got.text).toBe(false);
    expect(got.text.startsWith('oth: echo oth'), got.text).toBe(true);
    expect(shows(got.text)).toEqual(['oth']);
    expect(shows(command.all)).toEqual(['oth']);
    expect(got.text).toContain('\'Dxp\' is a project alias (-> oth) and also names an entry');
    expect(command.all).toContain('\'Dxp\' is a project alias (-> oth) and also names an entry');
    expect(mcp.row('mcp', 'reverie_get')).toEqual({ key: 'Dxp', success: true, aliasResolved: 'oth', errorCode: undefined });
  }, 120_000);

  it('a name that is an alias only is not found; a trailing colon is part of the key; a namespace is listed, not the alias\'s target', async () => {
    const [cli, mcp] = twice(s => {
      s.ok(['set', 'oth', 'echo oth']);
      s.ok(['set', 'ns.a', 'A']);
      s.ok(['set', 'ns.b', 'B']);
      s.aliases('project', { al: 'oth', ns: 'oth' });
    });

    const noAlias = await mcp.tool('reverie_get', { key: 'al', exact: true });
    expect(noAlias.isError, noAlias.text).toBe(true);
    expect(noAlias.text).toContain('Key \'al\' not found');
    expect(mcp.row('mcp', 'reverie_get')).toEqual({ key: 'al', success: false, aliasResolved: undefined, errorCode: 'NOT_FOUND' });
    const noAliasCli = cli.rvr(['--json', 'get', '--exact', 'al']);
    expect((JSON.parse(noAliasCli.stdout) as { error: { code: string } }).error.code).toBe('NOT_FOUND');

    const colon = await mcp.tool('reverie_get', { key: 'oth:', exact: true });
    expect(colon.isError, colon.text).toBe(true);
    expect(colon.text).toContain('Key \'oth:\' not found');
    expect((JSON.parse(cli.rvr(['--json', 'get', '--exact', 'oth:']).stdout) as { error: { code: string } }).error.code).toBe('NOT_FOUND');
    // Without exact the colon is dropped, as before.
    expect((await mcp.tool('reverie_get', { key: 'oth:' })).text.startsWith('oth: echo oth')).toBe(true);

    const space = await mcp.tool('reverie_get', { key: 'ns', exact: true });
    expect(space.isError, space.text).toBe(false);
    expect(space.text.split('\n').sort()).toEqual(['ns.a', 'ns.b']);
    expect(Object.keys((JSON.parse(cli.ok(['--json', 'get', '--exact', 'ns']).stdout) as { result: Record<string, unknown> }).result).sort()).toEqual(['ns.a', 'ns.b']);
    // Without exact the name is the alias: its target is shown.
    expect((await mcp.tool('reverie_get', { key: 'ns' })).text.startsWith('oth: echo oth')).toBe(true);
  }, 120_000);

  it('exact with no key is refused: a listing has no name to read', async () => {
    const [cli, mcp] = twice(pair);

    const refused = cli.rvr(['--json', 'get', '--exact']);
    const got = await mcp.tool('reverie_get', { exact: true });

    expect(refused.status, refused.all).toBe(1);
    expect((JSON.parse(refused.stdout) as { error: { code: string } }).error.code).toBe('INVALID_INPUT');
    expect(got.isError, got.text).toBe(true);
    expect(got.text).toContain('exact names an entry by its key');
    expect(mcp.row('mcp', 'reverie_get').errorCode).toBe('INVALID_INPUT');
    // The same with `aliases_only`, and with a key that is empty, as `get --exact -a` and `get --exact ''`.
    for (const [args, command] of [[{ exact: true, aliases_only: true }, ['--exact', '-a']], [{ key: '', exact: true }, ['--exact', '']]] as const) {
      const said = await mcp.tool('reverie_get', args);
      expect(said.isError, `${JSON.stringify(args)}: ${said.text}`).toBe(true);
      expect(said.text, JSON.stringify(args)).toContain('exact names an entry by its key');
      expect(mcp.row('mcp', 'reverie_get').errorCode, JSON.stringify(args)).toBe('INVALID_INPUT');
      expect((JSON.parse(cli.rvr(['--json', 'get', ...command]).stdout) as { error: { code: string } }).error.code, command.join(' ')).toBe('INVALID_INPUT');
    }
    // exact: false with no key is a listing, as before.
    const listing = await mcp.tool('reverie_get', { exact: false });
    expect(listing.isError, listing.text).toBe(false);
    expect(listing.text).toContain('Dxp');
  }, 120_000);
});

describe('#305 F149: the fold steps printed for MCP, called as they are written, fold the entry they were printed for', () => {
  it('reverie_stale\'s steps, for each entry it lists: the read shows that entry\'s replies, and the write folds them and no others', async () => {
    const [cli, mcp] = twice(pair);

    const says = staleSays((await mcp.tool('reverie_stale', {})).text);
    expect(says.listed.map(k => k.key).sort()).toEqual(['Dxp', 'oth']);

    for (const k of says.listed) {
      const before = mcp.holds();
      const read = await mcp.tool('reverie_get', says.get(k));
      expect(read.isError, read.text).toBe(false);
      expect(shows(read.text), `the read of ${k.key} shows its replies`).toEqual([k.key]);

      const written = await mcp.tool('reverie_set', says.set(k, `folded ${k.key}`));
      expect(written.isError, written.text).toBe(false);
      const replies = { ...before.project?.replies };
      delete replies[k.key];
      expect(mcp.holds().project, `${k.key} is rewritten and its replies are gone; nothing else changed`)
        .toEqual({ ...before.project, entries: { ...before.project?.entries, [k.key]: `folded ${k.key}` }, replies });

      // The CLI's steps, for the same entry.
      expect(shows(cli.ok(['get', '--exact', k.key]).all)).toEqual([k.key]);
      cli.ok(['set', '--exact', k.key, `folded ${k.key}`, '--fold']);
      expect(mcp.holds()).toEqual(cli.holds());
    }
    expect(mcp.holds().project?.replies, 'every thread that was due is folded').toEqual({});
  }, 180_000);

  it('the line under a thread that reverie_get shows, read with exact: it names that entry, and the write it names folds it', async () => {
    const [cli, mcp] = twice(pair);
    const before = mcp.holds();

    const read = await mcp.tool('reverie_get', { key: 'Dxp', exact: true });
    expect(shows(read.text)).toEqual(['Dxp']);
    const call = foldLineSays(read.text, 'Dxp', 'folded');
    expect(call).toEqual({ key: 'Dxp', value: 'folded', fold: true, exact: true });
    const written = await mcp.tool('reverie_set', call);

    expect(written.isError, written.text).toBe(false);
    expect(mcp.holds().project, 'the entry read is the entry folded; the alias\'s target and its replies are as they were')
      .toEqual({ ...before.project, entries: { Dxp: 'folded', oth: 'echo oth' }, replies: { oth: 5 } });
    cli.ok(['set', '--exact', 'Dxp', 'folded', '--fold']);
    expect(mcp.holds()).toEqual(cli.holds());
  }, 120_000);

  it('the line under a thread read through an alias names the entry that was shown, not the name that was typed', async () => {
    const [cli, mcp] = twice(pair);
    const before = mcp.holds();

    // `Dxp` without exact is the alias: its target's thread is shown.
    const read = await mcp.tool('reverie_get', { key: 'Dxp' });
    expect(shows(read.text)).toEqual(['oth']);
    const call = foldLineSays(read.text, 'Dxp', 'folded');
    expect(call.key, 'the line names the entry it showed').toBe('oth');
    const written = await mcp.tool('reverie_set', call);

    expect(written.isError, written.text).toBe(false);
    expect(mcp.holds().project, 'the replies that were shown are the replies that are gone; the entry of the typed name is as it was')
      .toEqual({ ...before.project, entries: { Dxp: 'echo Dxp', oth: 'folded' }, replies: { Dxp: 5 } });
    cli.ok(['set', '--exact', 'oth', 'folded', '--fold']);
    expect(mcp.holds()).toEqual(cli.holds());
  }, 120_000);

  it('the line under a thread read through an alias, where an alias has the name of that alias\'s target too: the write it names folds the entry shown', async () => {
    // `al` is an alias of `Dxp`, and `Dxp` is an entry and an alias of `oth`.
    const [cli, mcp] = twice(s => {
      pair(s);
      s.aliases('project', { Dxp: 'oth', al: 'Dxp' });
    });
    const before = mcp.holds();

    // `al` means the key `Dxp`: the entry of that name is shown.
    const read = await mcp.tool('reverie_get', { key: 'al' });
    expect(shows(read.text)).toEqual(['Dxp']);
    // The line's call. Naming `Dxp` without exact, it would go through the alias `Dxp` to `oth`.
    const written = await mcp.tool('reverie_set', foldLineSays(read.text, 'al', 'folded'));

    expect(written.isError, written.text).toBe(false);
    expect(mcp.holds().project, 'the replies that were shown are the replies that are gone; `oth` and its replies are as they were')
      .toEqual({ ...before.project, entries: { Dxp: 'folded', oth: 'echo oth' }, replies: { oth: 5 } });
    expect(shows(cli.ok(['get', 'al']).all)).toEqual(['Dxp']);
    cli.ok(['set', '--exact', 'Dxp', 'folded', '--fold']);
    expect(mcp.holds()).toEqual(cli.holds());
  }, 120_000);

  it('the line under a thread read through a project\'s alias into the global store: the write it names folds the entry shown', async () => {
    // `gx` and `Gk` are entries of the global store, both due; in the project, `Gk` is an alias of `gx`.
    const [cli, mcp] = twice(s => {
      due(s, 'global', 'gx');
      due(s, 'global', 'Gk');
      s.aliases('project', { Gk: 'gx' });
    });
    const before = mcp.holds();

    // `Gk` without exact is the project's alias: `gx` is shown, from the global store.
    const read = await mcp.tool('reverie_get', { key: 'Gk' });
    expect(shows(read.text)).toEqual(['gx']);
    // The line's call. It carries the global scope, under which the project's alias is not looked up: naming `Gk`, it would fold the entry `Gk`.
    const written = await mcp.tool('reverie_set', foldLineSays(read.text, 'Gk', 'folded'));

    expect(written.isError, written.text).toBe(false);
    // Its entries and replies: a fold also leaves the global store an alias file, empty, where it had none.
    const after = mcp.holds();
    expect({ entries: after.global?.entries, replies: after.global?.replies }, 'the replies that were shown are the replies that are gone; `Gk` and its replies are as they were')
      .toEqual({ entries: { Gk: 'echo Gk', gx: 'folded' }, replies: { Gk: 5 } });
    expect(after.project, 'the project\'s store is as it was').toEqual(before.project);
    expect(shows(cli.ok(['get', 'Gk']).all)).toEqual(['gx']);
    cli.ok(['set', '-G', '--exact', 'gx', 'folded', '--fold']);
    expect(mcp.holds()).toEqual(cli.holds());
  }, 120_000);

  it('a project\'s entry under a global alias of its name, and the alias\'s target in the global store: each listed thread is folded in its own store', async () => {
    const [cli, mcp] = twice(s => {
      due(s, 'global', 'goth');
      due(s, 'project', 'Dxp');
      s.aliases('global', { Dxp: 'goth' });
    });

    const says = staleSays((await mcp.tool('reverie_stale', {})).text);
    expect(says.listed, 'both stores\' threads are listed, the global one marked').toEqual(expect.arrayContaining([{ key: 'Dxp', global: false }, { key: 'goth', global: true }]));
    expect(says.listed.length).toBe(2);
    expect(says.scopeOnBoth, 'the hint says which calls take the global scope: both (F150)').toBe(true);

    for (const k of says.listed) {
      const where: Where = k.global ? 'global' : 'project';
      const before = mcp.holds();
      const read = await mcp.tool('reverie_get', says.get(k));
      expect(read.isError, read.text).toBe(false);
      expect(shows(read.text), `the read of ${k.key} shows its replies`).toEqual([k.key]);
      // The line under the thread names the same call as the listing's steps.
      expect(foldLineSays(read.text, k.key, `folded ${k.key}`)).toEqual(says.set(k, `folded ${k.key}`));

      const written = await mcp.tool('reverie_set', says.set(k, `folded ${k.key}`));
      expect(written.isError, written.text).toBe(false);
      const after = mcp.holds();
      expect(after[where]?.entries[k.key]).toBe(`folded ${k.key}`);
      expect(after[where]?.replies[k.key], `${k.key}'s replies are gone`).toBeUndefined();
      const other: Where = k.global ? 'project' : 'global';
      expect(after[other], 'the other store is as it was').toEqual(before[other]);

      expect(shows(cli.ok(['get', ...G(where), '--exact', k.key]).all)).toEqual([k.key]);
      cli.ok(['set', ...G(where), '--exact', k.key, `folded ${k.key}`, '--fold']);
      expect(mcp.holds()).toEqual(cli.holds());
    }
  }, 180_000);

  it('a listing of the global store alone: the steps carry the scope and exact on both calls', async () => {
    const [cli, mcp] = twice(s => {
      due(s, 'global', 'goth');
      due(s, 'global', 'gDxp');
      s.aliases('global', { gDxp: 'goth' });
    });

    const says = staleSays((await mcp.tool('reverie_stale', { scope: 'global' })).text);
    expect(says.listed.map(k => k.key).sort()).toEqual(['gDxp', 'goth']);
    const first = { key: 'gDxp', global: false };
    expect(says.get(first)).toEqual({ key: 'gDxp', exact: true, scope: 'global' });
    expect(says.set(first, 'folded')).toEqual({ key: 'gDxp', value: 'folded', fold: true, exact: true, scope: 'global' });

    const before = mcp.holds();
    const read = await mcp.tool('reverie_get', says.get(first));
    expect(shows(read.text)).toEqual(['gDxp']);
    const written = await mcp.tool('reverie_set', says.set(first, 'folded'));
    expect(written.isError, written.text).toBe(false);
    expect(mcp.holds().global, 'the listed entry is folded; the alias\'s target and its replies are as they were')
      .toEqual({ ...before.global, entries: { gDxp: 'folded', goth: 'echo goth' }, replies: { goth: 5 } });
    cli.ok(['set', '-G', '--exact', 'gDxp', 'folded', '--fold']);
    expect(mcp.holds()).toEqual(cli.holds());
  }, 120_000);
});
