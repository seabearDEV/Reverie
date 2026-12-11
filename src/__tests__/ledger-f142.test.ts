// #305 F142: `exact` on the MCP write tools, as #341 gave the CLI `--exact`.
//
// With an alias that has an entry's name (no write makes one but an import
// of a file that holds both; a clone can ship one, a merge can bring one in),
// `reverie_set` and `reverie_remove` on that name wrote and removed the
// alias's target, and a call that passed `exact: true` was answered as one
// without it. With `exact: true` the name is the key itself, as with
// `rvr set --exact` and `rvr rm --exact`: no alias is looked up and no
// trailing colon dropped.
//
// Each case makes one state in two sandboxes, runs the command in the first
// and the tool in the second, and compares what the two then hold: each
// store's entries (their values), alias map, flags, and the keys that have
// replies. What the stores are is asserted outright as well, so that two
// wrong answers that agree do not pass.
//
// Each case also reads the call's row in the audit log on both sides (its
// key, success, value before and after, alias resolved, error code), and
// asserts what each is. With exact, in the states this file builds, the two
// rows are the same but in three:
//   - a name that is no entry: the command warns and ends 0, the tool answers
//     NOT_FOUND (the same without exact, which the last tests show);
//   - an entry file that does not parse, under an alias of its name, written
//     to: both refuse and write nothing, the command because it cannot read
//     the file, the tool because the name is an alias's;
//   - is_alias with exact: the command is refused before it writes a row,
//     as a removal or as an alias's removal, so the tool's row alone is read.
// Without exact the rows name the key differently through an alias, as
// before (the last tests say how), and the removal with is_alias that those
// tests make has its rows read by none.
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
const SCOPES: Where[] = ['project', 'global'];
const G = (where: Where) => (where === 'global' ? ['-G'] : []);
const scoped = (where: Where) => (where === 'global' ? { scope: 'global' } : {});

interface Ran { stdout: string; all: string; status: number | null }
interface Answer { text: string; isError: boolean }
/** What the audit log says of one call. */
interface Row { src: string; tool: string; key?: string; success: boolean; before?: string; after?: string; aliasResolved?: string; errorCode?: string }

/** What a store directory holds: each entry's value, the alias map, the flags, and whose threads there are. */
function held(dir: string) {
  if (!fs.existsSync(dir)) return null;
  const sidecar = (name: string): unknown => {
    const file = path.join(dir, name);
    if (!fs.existsSync(file)) return null;
    const text = fs.readFileSync(file, 'utf8');
    try { return JSON.parse(text) as unknown; } catch { return text; }
  };
  const entries: Record<string, unknown> = {};
  for (const name of fs.readdirSync(dir).sort()) {
    if (!name.endsWith('.json') || name.startsWith('_')) continue;
    const text = fs.readFileSync(path.join(dir, name), 'utf8');
    // A file that does not parse is held as its text.
    try { entries[name.slice(0, -'.json'.length)] = (JSON.parse(text) as { value: unknown }).value; } catch { entries[name.slice(0, -'.json'.length)] = text; }
  }
  const replies = path.join(dir, '_replies');
  const threads = fs.existsSync(replies) ? fs.readdirSync(replies).map(name => name.split('@')[0]).sort() : [];
  return { entries, aliases: sidecar('_aliases.json'), flags: sidecar('_confirm.json'), threads };
}

/** One sandbox: a project with a store, a data directory, and the command and the server that use them. */
function sandbox() {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'reverie-f142-')));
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
    aliases(where: Where, map: Record<string, string> | string) {
      fs.mkdirSync(dir(where), { recursive: true });
      fs.writeFileSync(path.join(dir(where), '_aliases.json'), typeof map === 'string' ? map : JSON.stringify(map));
    },
    /** What both stores hold. */
    holds: () => ({ project: held(dir('project')), global: held(dir('global')) }),
    /** The newest row of the audit log for `tool` called from `src`, its fields that say which entry the call was about. */
    row(src: 'cli' | 'mcp', tool: string) {
      // --include-test: the suite's rows are tagged as test traffic (RVR_TEST), which the listing leaves out.
      const rows = (JSON.parse(ok(['--json', 'audit', '--include-test', '-n', '100']).stdout) as { result: Row[] }).result.filter(r => r.src === src && r.tool === tool);
      expect(rows.length, `no ${src} row for ${tool}`).toBeGreaterThan(0);
      const newest = rows[0];
      return { key: newest.key, success: newest.success, before: newest.before, after: newest.after, aliasResolved: newest.aliasResolved, errorCode: newest.errorCode };
    },
    /** How many rows the audit log has for `tool` called from `src`. */
    count(src: 'cli' | 'mcp', tool: string): number {
      return (JSON.parse(ok(['--json', 'audit', '--include-test', '-n', '100']).stdout) as { result: Row[] }).result.filter(r => r.src === src && r.tool === tool).length;
    },
    close() {
      session?.close();
      fs.rmSync(root, { recursive: true, force: true });
    },
  };
}
type Sandbox = ReturnType<typeof sandbox>;

/** The newest row of `tool` on each side is `want`: the tool's in the second sandbox, the command's in the first. */
function rows(cli: Sandbox, mcp: Sandbox, tool: string, want: Partial<Row>) {
  const none = { key: undefined, success: undefined, before: undefined, after: undefined, aliasResolved: undefined, errorCode: undefined };
  expect(mcp.row('mcp', tool), `the tool's row for ${tool}`).toEqual({ ...none, ...want });
  expect(cli.row('cli', tool), `the command's row for ${tool}`).toEqual({ ...none, ...want });
}

const open: Sandbox[] = [];
/** The same state in two sandboxes: the command runs in the first, the tool in the second. */
function twice(make: (s: Sandbox) => void): [Sandbox, Sandbox] {
  const pair: [Sandbox, Sandbox] = [sandbox(), sandbox()];
  open.push(...pair);
  for (const s of pair) make(s);
  return pair;
}

/** An entry that is stored, flagged, and has a reply: `oth`, which the aliases point at, unless another is named. */
function other(s: Sandbox, where: Where, key = 'oth') {
  s.ok(['set', ...G(where), key, `echo ${key}`]);
  s.ok(['confirm', 'set', ...G(where), key]);
  s.ok(['reply', ...G(where), key, `a note on ${key}`]);
}

/**
 * `Dxp`, an entry, and an alias `Dxp` of `oth` in the same store; `al`, an alias of `oth` that is no entry.
 * Both entries are flagged and have a reply, so that a call on the wrong one shows in each.
 */
const pairIn = (where: Where) => (s: Sandbox) => {
  other(s, where);
  other(s, where, 'Dxp');
  s.aliases(where, { Dxp: 'oth', al: 'oth' });
};

beforeAll(() => { assertDistHonorsDataDir(); });

afterEach(() => {
  for (const s of open.splice(0)) s.close();
});

describe('#305 F142: reverie_set and reverie_remove with exact read the name as the key itself, as rvr set --exact and rvr rm --exact do', () => {
  it.each(SCOPES)('reverie_set, in the %s store: writes the entry of that name, never an alias\'s target', async where => {
    const [cli, mcp] = twice(pairIn(where));
    const before = mcp.holds();

    cli.ok(['set', ...G(where), '--exact', 'Dxp', 'NEW']);
    const set = await mcp.tool('reverie_set', { key: 'Dxp', value: 'NEW', exact: true, ...scoped(where) });

    expect(set.isError, set.text).toBe(false);
    expect(set.text).toContain('Set: Dxp ');
    const after = mcp.holds();
    expect(after[where]?.entries, 'the entry of that name has the value, and the alias\'s target is as it was').toEqual({ ...before[where]?.entries, Dxp: 'NEW' });
    expect(after, 'the tool left what the command left').toEqual(cli.holds());
    // The audit log's row is that entry's: its key, its value before, and no alias resolved.
    rows(cli, mcp, 'reverie_set', { key: 'Dxp', success: true, before: 'echo Dxp', after: 'NEW' });
  }, 60_000);

  it.each(SCOPES)('reverie_set, in the %s store: writes no new entry under an alias\'s name', async where => {
    const [cli, mcp] = twice(pairIn(where));
    const before = mcp.holds();

    const refused = cli.rvr(['set', ...G(where), '--exact', 'al', 'NEW']);
    const set = await mcp.tool('reverie_set', { key: 'al', value: 'NEW', exact: true, ...scoped(where) });

    expect(refused.status, refused.all).toBe(1);
    expect(refused.all).toContain('Refusing to write \'al\'');
    expect(set.isError, set.text).toBe(true);
    expect(set.text).toContain('Refusing to write \'al\'');
    expect(mcp.holds(), 'nothing is written').toEqual(before);
    expect(mcp.holds()).toEqual(cli.holds());
    // The row is the refused name's, with no value before: the alias's target is not read for it.
    rows(cli, mcp, 'reverie_set', { key: 'al', success: false, errorCode: 'INVALID_INPUT' });
  }, 60_000);

  it.each(SCOPES)('reverie_remove, in the %s store: removes the entry of that name, never an alias\'s target; a name that is an alias only is not found', async where => {
    const [cli, mcp] = twice(pairIn(where));
    const before = mcp.holds();
    expect(before[where]?.threads, 'each entry has a reply').toEqual(['Dxp', 'oth']);
    expect(Object.keys(before[where]?.flags as object).sort(), 'each entry is flagged').toEqual(['Dxp', 'oth']);
    const entries = { ...before[where]?.entries };
    delete entries.Dxp;

    cli.ok(['rm', '-f', ...G(where), '--exact', 'Dxp']);
    const removed = await mcp.tool('reverie_remove', { key: 'Dxp', exact: true, ...scoped(where) });

    expect(removed.isError, removed.text).toBe(false);
    expect(removed.text).toContain('Removed: Dxp');
    const after = mcp.holds();
    expect(after[where], 'the entry of that name is gone, and its reply; the alias\'s target, its reply, both flags and both aliases are as they were').toEqual({ ...before[where], entries, threads: ['oth'] });
    expect(after).toEqual(cli.holds());
    rows(cli, mcp, 'reverie_remove', { key: 'Dxp', success: true, before: 'echo Dxp' });

    // `al` names no entry: nothing goes.
    const miss = cli.rvr(['rm', '-f', ...G(where), '--exact', 'al']);
    const none = await mcp.tool('reverie_remove', { key: 'al', exact: true, ...scoped(where) });
    expect(miss.all).toContain('Entry \'al\' not found');
    expect(none.isError, none.text).toBe(true);
    expect(none.text).toContain('Key \'al\' not found');
    expect(mcp.holds(), 'nothing more is removed').toEqual(after);
    expect(mcp.holds()).toEqual(cli.holds());
    // The tool answers with an error, where the command warns and ends 0: each as it does without exact for a
    // name that is no entry (the last tests of this file). Neither row has the value of the alias's target.
    expect(miss.status, miss.all).toBe(0);
    expect(mcp.row('mcp', 'reverie_remove')).toEqual({ key: 'al', success: false, before: undefined, after: undefined, aliasResolved: undefined, errorCode: 'NOT_FOUND' });
    expect(cli.row('cli', 'reverie_remove')).toEqual({ key: 'al', success: true, before: undefined, after: undefined, aliasResolved: undefined, errorCode: undefined });
  }, 60_000);

  it('a project\'s entry whose name is an alias in the global store: the project\'s entry is written and removed, the global alias\'s target left', async () => {
    const [cli, mcp] = twice(s => {
      other(s, 'global', 'goth');
      s.ok(['set', 'Dxp', 'v']);
      s.aliases('global', { Dxp: 'goth' });
    });
    const before = mcp.holds();

    cli.ok(['set', '--exact', 'Dxp', 'NEW']);
    const set = await mcp.tool('reverie_set', { key: 'Dxp', value: 'NEW', exact: true });
    expect(set.isError, set.text).toBe(false);
    expect(mcp.holds()).toEqual({ ...before, project: { ...before.project, entries: { ...before.project?.entries, Dxp: 'NEW' } } });
    expect(mcp.holds()).toEqual(cli.holds());
    rows(cli, mcp, 'reverie_set', { key: 'Dxp', success: true, before: 'v', after: 'NEW' });

    cli.ok(['rm', '-f', '--exact', 'Dxp']);
    const removed = await mcp.tool('reverie_remove', { key: 'Dxp', exact: true });
    expect(removed.isError, removed.text).toBe(false);
    expect(mcp.holds().global, 'the global store is as it was').toEqual(before.global);
    expect(mcp.holds().project?.entries).toEqual({});
    expect(mcp.holds()).toEqual(cli.holds());
    rows(cli, mcp, 'reverie_remove', { key: 'Dxp', success: true, before: 'NEW' });
  }, 60_000);

  it('a trailing colon is part of the key', async () => {
    const [cli, mcp] = twice(s => {
      other(s, 'project', 'xk');
      fs.writeFileSync(path.join(s.dir('project'), 'xk:.json'), '{"value": "colon"}');
    });
    const before = mcp.holds();

    cli.ok(['set', '--exact', 'xk:', 'NEW']);
    const set = await mcp.tool('reverie_set', { key: 'xk:', value: 'NEW', exact: true });
    expect(set.isError, set.text).toBe(false);
    expect(mcp.holds().project?.entries, 'the entry whose key ends in the colon is written, the one without it left').toEqual({ ...before.project?.entries, 'xk:': 'NEW' });
    expect(mcp.holds()).toEqual(cli.holds());
    // The row keeps the colon, and its value before is that entry's.
    rows(cli, mcp, 'reverie_set', { key: 'xk:', success: true, before: 'colon', after: 'NEW' });

    cli.ok(['rm', '-f', '--exact', 'xk:']);
    const removed = await mcp.tool('reverie_remove', { key: 'xk:', exact: true });
    expect(removed.isError, removed.text).toBe(false);
    const entries = { ...before.project?.entries };
    delete entries['xk:'];
    expect(mcp.holds().project, 'the entry whose key ends in the colon is removed; the one without it, its flag and its thread are as they were').toEqual({ ...before.project, entries });
    expect(mcp.holds()).toEqual(cli.holds());
    rows(cli, mcp, 'reverie_remove', { key: 'xk:', success: true, before: 'NEW' });
  }, 60_000);

  it('with alias: the alias is made for the key itself', async () => {
    const [cli, mcp] = twice(pairIn('project'));

    cli.ok(['set', '--exact', 'Dxp', 'NEW', '-a', 'dx']);
    const set = await mcp.tool('reverie_set', { key: 'Dxp', value: 'NEW', alias: 'dx', exact: true });

    expect(set.isError, set.text).toBe(false);
    expect(mcp.holds().project?.aliases).toEqual({ Dxp: 'oth', al: 'oth', dx: 'Dxp' });
    expect(mcp.holds().project?.entries).toEqual({ Dxp: 'NEW', oth: 'echo oth' });
    expect(mcp.holds()).toEqual(cli.holds());
    rows(cli, mcp, 'reverie_set', { key: 'Dxp', success: true, before: 'echo Dxp', after: 'NEW' });
  }, 60_000);

  it('with fold: the replies to that entry go, and the replies to the alias\'s target stay', async () => {
    const [cli, mcp] = twice(s => {
      other(s, 'project');
      s.ok(['set', 'Dxp', 'v']);
      s.ok(['reply', 'Dxp', 'a note on Dxp']);
      s.aliases('project', { Dxp: 'oth' });
    });
    expect(mcp.holds().project?.threads).toEqual(['Dxp', 'oth']);

    cli.ok(['set', '--exact', 'Dxp', 'NEW', '--fold']);
    const set = await mcp.tool('reverie_set', { key: 'Dxp', value: 'NEW', fold: true, exact: true });

    expect(set.isError, set.text).toBe(false);
    expect(mcp.holds().project?.threads).toEqual(['oth']);
    expect(mcp.holds().project?.entries).toEqual({ Dxp: 'NEW', oth: 'echo oth' });
    expect(mcp.holds()).toEqual(cli.holds());
    rows(cli, mcp, 'reverie_set', { key: 'Dxp', success: true, before: 'v', after: 'NEW' });
  }, 60_000);

  // Two states for which `rvr lint` names `rm --exact <key>`, each under an alias of the key's name.
  it('an entry file that does not parse: reverie_remove with exact removes that file, and leaves the alias\'s target', async () => {
    const [cli, mcp] = twice(s => {
      other(s, 'project');
      s.ok(['set', 'Dxp', 'v']);
      fs.writeFileSync(path.join(s.dir('project'), 'Dxp.json'), '{"value": "tru');
      s.aliases('project', { Dxp: 'oth' });
    });
    const before = mcp.holds();
    expect(before.project?.entries).toEqual({ Dxp: '{"value": "tru', oth: 'echo oth' });

    cli.ok(['rm', '-f', '--exact', 'Dxp']);
    const removed = await mcp.tool('reverie_remove', { key: 'Dxp', exact: true });

    expect(removed.isError, removed.text).toBe(false);
    expect(removed.text).toContain('Removed: Dxp');
    expect(mcp.holds().project, 'the file is gone; the alias\'s target, its flag, its reply and the alias are as they were').toEqual({ ...before.project, entries: { oth: 'echo oth' } });
    expect(mcp.holds()).toEqual(cli.holds());
    // No value before: the file could not be read, and the alias's target is not read in its place.
    rows(cli, mcp, 'reverie_remove', { key: 'Dxp', success: true });
  }, 60_000);

  it('an entry file that does not parse: reverie_set with exact writes nothing, as the command; the two refuse by different rules', async () => {
    const [cli, mcp] = twice(s => {
      other(s, 'project');
      s.ok(['set', 'Dxp', 'v']);
      fs.writeFileSync(path.join(s.dir('project'), 'Dxp.json'), '{"value": "tru');
      s.aliases('project', { Dxp: 'oth' });
    });
    const before = mcp.holds();

    const refused = cli.rvr(['set', '--exact', 'Dxp', 'NEW']);
    const set = await mcp.tool('reverie_set', { key: 'Dxp', value: 'NEW', exact: true });

    expect(refused.status, refused.all).toBe(1);
    expect(refused.all).toContain('is not a valid store file');
    expect(set.isError, set.text).toBe(true);
    expect(set.text).toContain('Refusing to write \'Dxp\'');
    expect(mcp.holds(), 'nothing is written: not the file, and not the alias\'s target').toEqual(before);
    expect(mcp.holds()).toEqual(cli.holds());
    // The command refuses the file it cannot read, the tool the name of an alias. Neither row has the value of the alias's target.
    const unset = { before: undefined, after: undefined, aliasResolved: undefined };
    expect(cli.row('cli', 'reverie_set')).toEqual({ ...unset, key: 'Dxp', success: false, errorCode: 'STORE_UNREADABLE' });
    expect(mcp.row('mcp', 'reverie_set')).toEqual({ ...unset, key: 'Dxp', success: false, errorCode: 'INVALID_INPUT' });
  }, 60_000);

  it('replies left without their entry: reverie_remove with exact removes them, and leaves the replies to the alias\'s target', async () => {
    const [cli, mcp] = twice(s => {
      other(s, 'project');
      s.ok(['set', 'Dxp', 'v']);
      s.ok(['reply', 'Dxp', 'a note on Dxp']);
      fs.rmSync(path.join(s.dir('project'), 'Dxp.json'));
      s.aliases('project', { Dxp: 'oth' });
    });
    const before = mcp.holds();
    expect(before.project?.threads).toEqual(['Dxp', 'oth']);

    cli.ok(['rm', '-f', '--exact', 'Dxp']);
    const removed = await mcp.tool('reverie_remove', { key: 'Dxp', exact: true });

    expect(removed.isError, removed.text).toBe(false);
    expect(removed.text).toContain('1 reply to Dxp');
    expect(mcp.holds().project, 'the replies to that key are gone, and nothing else').toEqual({ ...before.project, threads: ['oth'] });
    expect(mcp.holds()).toEqual(cli.holds());
    rows(cli, mcp, 'reverie_remove', { key: 'Dxp', success: true });
  }, 60_000);

  it('reverie_remove with is_alias and exact is refused: one names an alias, the other a key', async () => {
    const [cli, mcp] = twice(pairIn('project'));
    const before = mcp.holds();

    const refused = cli.rvr(['--json', 'rm', '-a', '--exact', 'al']);
    const removed = await mcp.tool('reverie_remove', { key: 'al', is_alias: true, exact: true });

    expect(refused.status, refused.all).toBe(1);
    expect((JSON.parse(refused.stdout) as { error: { code: string } }).error.code).toBe('INVALID_INPUT');
    expect(removed.isError, removed.text).toBe(true);
    expect(removed.text).toContain('exact');
    // The tool's row is the refused name's: no value before, no alias resolved.
    expect(mcp.row('mcp', 'reverie_remove')).toEqual({ key: 'al', success: false, before: undefined, after: undefined, aliasResolved: undefined, errorCode: 'INVALID_INPUT' });
    // The command is refused before it writes a row: `rm -a` writes its rows as reverie_alias_remove, `rm` as reverie_remove.
    expect(cli.count('cli', 'reverie_alias_remove') + cli.count('cli', 'reverie_remove'), 'the command wrote a row').toBe(0);
    expect(mcp.holds(), 'nothing is removed').toEqual(before);
    expect(mcp.holds()).toEqual(cli.holds());
  }, 60_000);

  it('beside an alias map that cannot be read: an entry that is there is written, a new one is refused, and a removal is refused', async () => {
    const [cli, mcp] = twice(s => {
      other(s, 'project');
      s.ok(['set', 'Dxp', 'v']);
      s.aliases('project', '{"Dxp": "oth", <<<');
    });
    const before = mcp.holds();

    cli.ok(['set', '--exact', 'Dxp', 'NEW']);
    const set = await mcp.tool('reverie_set', { key: 'Dxp', value: 'NEW', exact: true });
    expect(set.isError, set.text).toBe(false);
    const written = { ...before, project: { ...before.project, entries: { ...before.project?.entries, Dxp: 'NEW' } } };
    expect(mcp.holds()).toEqual(written);
    expect(mcp.holds()).toEqual(cli.holds());
    rows(cli, mcp, 'reverie_set', { key: 'Dxp', success: true, before: 'v', after: 'NEW' });

    const noNew = cli.rvr(['set', '--exact', 'fresh.key', 'V']);
    const fresh = await mcp.tool('reverie_set', { key: 'fresh.key', value: 'V', exact: true });
    expect(noNew.status, noNew.all).toBe(1);
    expect(fresh.isError, fresh.text).toBe(true);
    rows(cli, mcp, 'reverie_set', { key: 'fresh.key', success: false, errorCode: 'STORE_UNREADABLE' });

    const noRm = cli.rvr(['rm', '-f', '--exact', 'Dxp']);
    const removed = await mcp.tool('reverie_remove', { key: 'Dxp', exact: true });
    expect(noRm.status, noRm.all).toBe(1);
    expect(removed.isError, removed.text).toBe(true);
    rows(cli, mcp, 'reverie_remove', { key: 'Dxp', success: false, before: 'NEW', errorCode: 'STORE_UNREADABLE' });
    expect(mcp.holds(), 'neither refusal changed a store').toEqual(written);
    expect(mcp.holds()).toEqual(cli.holds());
  }, 60_000);

  for (const [said, exact] of [['without exact', {}], ['with exact: false', { exact: false }]] as const) it(`${said}, a name is read as before: through the aliases, a trailing colon dropped`, async () => {
    const [cli, mcp] = twice(pairIn('project'));
    const before = mcp.holds();

    // The alias named as an entry: its target is written, and the row says which alias was resolved.
    cli.ok(['set', '-f', 'Dxp', 'ONE']);
    const viaPair = await mcp.tool('reverie_set', { key: 'Dxp', value: 'ONE', ...exact });
    expect(viaPair.isError, viaPair.text).toBe(false);
    expect(viaPair.text).toContain('Set: oth ');
    expect(mcp.holds().project?.entries).toEqual({ Dxp: 'echo Dxp', oth: 'ONE' });
    // Through an alias the two rows name the key differently, as before: the tool's row has the name it was
    // given, the command's the key that name meant. Both say which key the alias was resolved to.
    const unset = { before: undefined, after: undefined, errorCode: undefined };
    expect(mcp.row('mcp', 'reverie_set')).toEqual({ ...unset, key: 'Dxp', success: true, before: 'echo oth', after: 'ONE', aliasResolved: 'oth' });
    expect(cli.row('cli', 'reverie_set')).toEqual({ ...unset, key: 'oth', success: true, before: 'echo oth', after: 'ONE', aliasResolved: 'oth' });

    cli.ok(['set', '-f', 'oth:', 'TWO']);
    const viaColon = await mcp.tool('reverie_set', { key: 'oth:', value: 'TWO', ...exact });
    expect(viaColon.isError, viaColon.text).toBe(false);
    expect(mcp.holds().project?.entries).toEqual({ Dxp: 'echo Dxp', oth: 'TWO' });
    expect(mcp.holds()).toEqual(cli.holds());
    expect(mcp.row('mcp', 'reverie_set')).toEqual({ ...unset, key: 'oth:', success: true, before: 'ONE', after: 'TWO', aliasResolved: 'oth' });
    expect(cli.row('cli', 'reverie_set')).toEqual({ ...unset, key: 'oth', success: true, before: 'ONE', after: 'TWO', aliasResolved: 'oth' });

    // is_alias removes the alias and keeps its target, as before.
    cli.ok(['rm', '-f', '-a', 'al']);
    const unaliased = await mcp.tool('reverie_remove', { key: 'al', is_alias: true, ...exact });
    expect(unaliased.isError, unaliased.text).toBe(false);
    expect(unaliased.text).toContain('Alias removed: al');
    expect(mcp.holds().project, 'the alias is gone, and nothing else').toEqual({ ...before.project, entries: { Dxp: 'echo Dxp', oth: 'TWO' }, aliases: { Dxp: 'oth' } });
    expect(mcp.holds()).toEqual(cli.holds());

    // The alias named as an entry: its target is removed, with its reply, and the entry of that name is left.
    cli.ok(['rm', '-f', 'Dxp']);
    const removed = await mcp.tool('reverie_remove', { key: 'Dxp', ...exact });
    expect(removed.isError, removed.text).toBe(false);
    expect(removed.text).toContain('Removed: oth');
    expect(mcp.holds().project?.entries).toEqual({ Dxp: 'echo Dxp' });
    expect(mcp.holds().project?.threads).toEqual(['Dxp']);
    expect(mcp.holds().project?.flags).toEqual(before.project?.flags);
    expect(mcp.holds()).toEqual(cli.holds());
    expect(mcp.row('mcp', 'reverie_remove')).toEqual({ ...unset, key: 'Dxp', success: true, before: 'TWO', aliasResolved: 'oth' });
    expect(cli.row('cli', 'reverie_remove')).toEqual({ ...unset, key: 'oth', success: true, before: 'TWO', aliasResolved: 'oth' });

    // A name that is no entry: the tool answers with an error, where the command warns and ends 0.
    const miss = cli.rvr(['rm', '-f', 'nope']);
    const none = await mcp.tool('reverie_remove', { key: 'nope', ...exact });
    expect(miss.status, miss.all).toBe(0);
    expect(miss.all).toContain('Entry \'nope\' not found');
    expect(none.isError, none.text).toBe(true);
    expect(none.text).toContain('Key \'nope\' not found');
    expect(mcp.row('mcp', 'reverie_remove')).toEqual({ key: 'nope', success: false, before: undefined, after: undefined, aliasResolved: undefined, errorCode: 'NOT_FOUND' });
    expect(cli.row('cli', 'reverie_remove')).toEqual({ key: 'nope', success: true, before: undefined, after: undefined, aliasResolved: undefined, errorCode: undefined });
    expect(mcp.holds()).toEqual(cli.holds());
  }, 60_000);
});
