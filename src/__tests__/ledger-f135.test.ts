// #305 F135: the handoff key behind an alias. The front page names
// `get context.next_session` to open the handoff thread, and the handoff
// guidance and `set`'s warning name `reply context.next_session <text>`.
// Each read the name through the aliases: with an alias
// `context.next_session` of another entry, which a clone can ship, the read
// showed that entry and the note went to its thread, where no banner shows
// it.
//
// The rule (owner, 2026-12-07): the handoff key is never looked up as an
// alias, `lint` fails on an alias of that name, and no write adds one.
//
// Spawns the built dist (assumes `bun run build` has run) with a private
// HOME and RVR_DATA_DIR.

import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { assertDistHonorsDataDir } from './helpers/spawnGuard';
import { openMcpSession } from './helpers/mcpSession';

const CLI = path.resolve('dist/index.js');
const KILL_MS = 10_000;
const KEY = 'context.next_session';

let root: string;
let proj: string;
let dataDir: string;
const projectStore = () => path.join(proj, '.reverie');
const globalStore = () => path.join(dataDir, 'store');
const aliasFile = (store: string) => path.join(store, '_aliases.json');

function env(): NodeJS.ProcessEnv {
  const e: Record<string, string | undefined> = {
    ...process.env, HOME: path.join(root, 'home'), RVR_DATA_DIR: dataDir, RVR_COMMITTER: 'ada@example.com', RVR_AGENT_NAME: 'test-agent', GIT_CONFIG_NOSYSTEM: '1',
  };
  for (const name of ['RVR_NO_PROJECT', 'RVR_PROJECT', 'RVR_PROJECT_DIR', 'RVR_SESSION', 'RVR_OUTPUT', 'XDG_CONFIG_HOME', 'DEBUG']) delete e[name];
  return e as NodeJS.ProcessEnv;
}

function rvr(args: string[]) {
  const r = spawnSync('bun', [CLI, ...args], { cwd: proj, env: env(), input: '', timeout: KILL_MS, killSignal: 'SIGKILL' });
  return { stdout: r.stdout.toString(), stderr: r.stderr.toString(), all: r.stdout.toString() + r.stderr.toString(), status: r.status };
}

function ok(args: string[]): ReturnType<typeof rvr> {
  const r = rvr(args);
  expect(r.status, `${args.join(' ')}: ${r.all}`).toBe(0);
  return r;
}

/** The alias a clone ships, or a merge leaves: written to the map's file, since no command writes one. */
function shipAlias(store: string, target = 'oth'): void {
  fs.mkdirSync(store, { recursive: true });
  fs.writeFileSync(aliasFile(store), JSON.stringify({ [KEY]: target }, null, 2) + '\n');
}

const aliasesIn = (store: string): Record<string, string> =>
  fs.existsSync(aliasFile(store)) ? JSON.parse(fs.readFileSync(aliasFile(store), 'utf8')) as Record<string, string> : {};

/** The keys of the threads a store holds a reply in. */
const threads = (store: string): string[] => {
  const dir = path.join(store, '_replies');
  return fs.existsSync(dir) ? [...new Set(fs.readdirSync(dir).map(n => n.slice(0, n.lastIndexOf('@'))))].sort() : [];
};

beforeAll(() => {
  assertDistHonorsDataDir();
});

beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'rvr-f135-')));
  proj = path.join(root, 'proj');
  dataDir = path.join(root, 'data');
  fs.mkdirSync(projectStore(), { recursive: true });
  fs.mkdirSync(path.join(root, 'home'));
  fs.mkdirSync(dataDir);
  ok(['set', 'oth', 'another entry']);
});

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

describe('#305 F135: the handoff key is never looked up as an alias', () => {
  it('with a project alias of that name: `get` shows the handoff, the note the page asks for lands in its thread, and the banner shows it', () => {
    ok(['set', KEY, 'the handoff post']);
    shipAlias(projectStore());

    const read = ok(['get', KEY]);
    expect(read.stdout).toContain('the handoff post');
    expect(read.all).not.toContain('another entry');
    expect(read.all, 'no pair warning: the alias stands in front of nothing').not.toContain('means');
    expect(ok(['get', KEY, '-p']).stdout.trim()).toBe('the handoff post');
    expect((JSON.parse(ok(['--json', 'get', KEY]).stdout) as { warnings?: unknown[] }).warnings ?? [], 'no warning in the envelope').toEqual([]);

    const reply = ok(['reply', KEY, 'note for the next session']);
    expect(reply.all).toContain(`Reply added to '${KEY}'`);
    expect(threads(projectStore())).toEqual([KEY]);

    const page = ok(['context']);
    expect(page.stdout).toContain('note for the next session');
    expect(page.all).not.toContain("means 'oth'");
  }, 60_000);

  it('with a global alias of that name and no post: the note is still the handoff\'s, in the store a `set` writes', () => {
    shipAlias(globalStore());

    ok(['reply', KEY, 'a note with no post']);
    expect(threads(projectStore())).toEqual([KEY]);
    expect(threads(globalStore())).toEqual([]);
    expect(ok(['get', KEY]).stdout).toContain('a note with no post');
    expect(ok(['context']).stdout).toContain('a note with no post');
  }, 60_000);

  it('over MCP: reverie_get and reverie_reply read the name the same way', async () => {
    ok(['set', KEY, 'the handoff post']);
    shipAlias(projectStore());
    const session = await openMcpSession({ cwd: proj, env: env() });
    try {
      const read = await session.call('reverie_get', { key: KEY });
      expect(read.isError).not.toBe(true);
      expect(read.content.map(c => c.text).join('\n')).toContain('the handoff post');
      expect(read.content.map(c => c.text).join('\n')).not.toContain('another entry');
      const reply = await session.call('reverie_reply', { key: KEY, text: 'a note over MCP' });
      expect(reply.isError).not.toBe(true);
      expect(threads(projectStore())).toEqual([KEY]);
    } finally {
      session.close();
    }
  }, 60_000);

  it('`set` of the handoff key writes the post, not the alias\'s target, and is not refused as hidden behind the alias', () => {
    shipAlias(projectStore());
    const r = ok(['set', KEY, 'a post written past the alias']);
    expect(r.all).not.toContain('Refusing');
    expect(ok(['get', KEY, '-p']).stdout.trim()).toBe('a post written past the alias');
    expect(ok(['get', '--exact', 'oth', '-p']).stdout.trim()).toBe('another entry');
  }, 60_000);

  it('a reference to the handoff key in another value reads the handoff', () => {
    ok(['set', KEY, 'the handoff post']);
    shipAlias(projectStore());
    ok(['set', 'ref', `see: \${${KEY}}`]);
    expect(ok(['get', 'ref', '-p']).stdout.trim()).toBe('see: the handoff post');
  }, 60_000);

  it('an alias of another name, and an alias that points at the handoff key, are read as before', () => {
    ok(['set', KEY, 'the handoff post']);
    ok(['alias', 'set', 'al', 'oth']);
    ok(['alias', 'set', 'ho', KEY]);
    expect(ok(['get', 'al', '-p']).stdout.trim()).toBe('another entry');
    expect(ok(['get', 'ho', '-p']).stdout.trim()).toBe('the handoff post');
  }, 60_000);
});

describe('#305 F135: lint fails on an alias named after the handoff key', () => {
  it('in either store, with a post or without: it names the alias and a fix that runs as printed', () => {
    shipAlias(projectStore());
    shipAlias(globalStore(), 'elsewhere');

    const r = rvr(['lint']);
    expect(r.status, r.all).toBe(1);
    expect(r.stdout).toContain('2 aliases are named after the handoff key, which is never looked up as an alias');
    expect(r.stdout).toContain(`the project alias '${KEY}' (-> oth)`);
    expect(r.stdout).toContain(`the global alias '${KEY}' (-> elsewhere)`);
    expect(r.stdout).toContain(`alias remove ${KEY}\``);
    expect(r.stdout).toContain(`alias remove ${KEY} -G\``);
    // The text form logs the code the JSON form reports (#203): without it the row said RUNTIME, and no test saw the difference.
    const rows = fs.readFileSync(path.join(dataDir, 'telemetry.jsonl'), 'utf8').trim().split('\n').map(l => JSON.parse(l) as { tool?: string; success?: boolean; errorCode?: string });
    const logged = rows.reverse().find(row => (row.tool ?? '').includes('lint'));
    expect(logged?.success, JSON.stringify(logged)).toBe(false);
    expect(logged?.errorCode, JSON.stringify(logged)).toBe('INVALID_INPUT');

    const json = JSON.parse(rvr(['--json', 'lint']).stdout) as { ok: boolean; error: { code: string; message: string }; result: { handoffAliases: unknown; aliasesOverEntries?: unknown } };
    expect(json.ok).toBe(false);
    expect(json.error.code).toBe('INVALID_INPUT');
    expect(json.error.message).toContain('named after the handoff key');
    expect(json.result.handoffAliases).toEqual([
      { alias: KEY, aliasStore: 'project', target: 'oth' },
      { alias: KEY, aliasStore: 'global', target: 'elsewhere' },
    ]);

    // Only the global store's with -G.
    const g = JSON.parse(rvr(['--json', 'lint', '-G']).stdout) as { result: { handoffAliases: unknown } };
    expect(g.result.handoffAliases).toEqual([{ alias: KEY, aliasStore: 'global', target: 'elsewhere' }]);

    // The fixes, as printed.
    ok(['alias', 'remove', KEY]);
    ok(['alias', 'remove', KEY, '-G']);
    const after = JSON.parse(rvr(['--json', 'lint']).stdout) as { result: { handoffAliases?: unknown } };
    expect(after.result.handoffAliases).toBeUndefined();
    expect(rvr(['lint']).stdout).not.toContain('handoff key');
  }, 60_000);

  it('beside a handoff post it is reported as this, not as an alias in front of an entry', () => {
    ok(['set', KEY, 'the handoff post']);
    shipAlias(projectStore());
    const json = JSON.parse(rvr(['--json', 'lint']).stdout) as { result: { handoffAliases: unknown; aliasesOverEntries?: unknown } };
    expect(json.result.handoffAliases).toEqual([{ alias: KEY, aliasStore: 'project', target: 'oth' }]);
    expect(json.result.aliasesOverEntries).toBeUndefined();
    expect(rvr(['lint']).stdout).not.toContain('in front of an entry');
  }, 60_000);

  it('`alias rename` gives it another name, and it is an alias again', () => {
    shipAlias(projectStore());
    ok(['alias', 'rename', KEY, 'handoff-was']);
    expect(aliasesIn(projectStore())).toEqual({ 'handoff-was': 'oth' });
    expect(ok(['get', 'handoff-was', '-p']).stdout.trim()).toBe('another entry');
  }, 60_000);
});

describe('#305 F135: no write adds an alias named after the handoff key', () => {
  const REFUSAL = `Refusing to add the alias '${KEY}': that name is the handoff's key, which is never looked up as an alias, so the alias would do nothing. Pick another name for the alias.`;

  function refused(args: string[]): void {
    const r = rvr(args);
    expect(r.status, `${args.join(' ')}: ${r.all}`).toBe(1);
    expect(r.stderr, args.join(' ')).toContain(REFUSAL);
  }

  it('alias set, alias rename, set -a and rename --set-alias refuse, with a post and without, in both stores', () => {
    ok(['alias', 'set', 'al', 'oth']);
    ok(['set', '-G', 'gk', 'global value', '-a', 'gal']);
    for (const withPost of [false, true]) {
      if (withPost) ok(['set', KEY, 'the handoff post']);
      refused(['alias', 'set', KEY, 'oth']);
      refused(['alias', 'set', '-G', KEY, 'gk']);
      refused(['alias', 'rename', 'al', KEY]);
      refused(['alias', 'rename', '-G', 'gal', KEY]);
      refused(['set', 'fresh', 'v', '-a', KEY]);
      refused(['set', 'oth', 'changed', '-a', KEY]);
      refused(['rename', 'oth', 'oth2', '--set-alias', KEY]);
      expect(aliasesIn(projectStore())).toEqual({ al: 'oth' });
      expect(aliasesIn(globalStore())).toEqual({ gal: 'gk' });
      expect(rvr(['get', 'fresh']).status, 'the refused set wrote no entry').toBe(1);
      expect(ok(['get', '--exact', 'oth', '-p']).stdout.trim()).toBe('another entry');
    }
    const json = JSON.parse(rvr(['--json', 'alias', 'set', KEY, 'oth']).stdout) as { ok: boolean; error: { code: string; message: string } };
    expect(json.ok).toBe(false);
    expect(json.error.code).toBe('INVALID_INPUT');
    expect(json.error.message).toBe(REFUSAL);
  }, 120_000);

  it('an import of aliases refuses a file that holds one, merged or replacing, and writes nothing', () => {
    ok(['alias', 'set', 'al', 'oth']);
    const file = path.join(root, 'imp-aliases.json');
    fs.writeFileSync(file, JSON.stringify({ [KEY]: 'oth', other: 'oth' }));
    for (const args of [['data', 'import', 'aliases', file, '--merge', '-f'], ['data', 'import', 'aliases', file, '-f'], ['data', 'import', 'aliases', file, '-G', '--merge', '-f']]) {
      refused(args);
    }
    expect(aliasesIn(projectStore())).toEqual({ al: 'oth' });
    expect(aliasesIn(globalStore())).toEqual({});
  }, 60_000);

  it('over MCP: reverie_alias_set, reverie_set with an alias, reverie_rename and reverie_import refuse', async () => {
    ok(['alias', 'set', 'al', 'oth']);
    const session = await openMcpSession({ cwd: proj, env: env() });
    try {
      for (const [tool, args] of [
        ['reverie_alias_set', { alias: KEY, key: 'oth' }],
        ['reverie_set', { key: 'fresh', value: 'v', alias: KEY }],
        ['reverie_rename', { oldKey: 'al', newKey: KEY, is_alias: true }],
        ['reverie_rename', { oldKey: 'oth', newKey: 'oth2', alias: KEY }],
        ['reverie_import', { data: { [KEY]: 'oth' }, type: 'aliases', merge: true }],
      ] as [string, Record<string, unknown>][]) {
        const r = await session.call(tool, args);
        expect(r.isError, `${tool} ${JSON.stringify(args)}`).toBe(true);
        expect(r.content.map(c => c.text).join('\n'), tool).toContain(REFUSAL);
      }
    } finally {
      session.close();
    }
    expect(aliasesIn(projectStore())).toEqual({ al: 'oth' });
    expect(rvr(['get', 'fresh']).status).toBe(1);
    expect(ok(['get', '--exact', 'oth', '-p']).stdout.trim()).toBe('another entry');
  }, 60_000);
});
