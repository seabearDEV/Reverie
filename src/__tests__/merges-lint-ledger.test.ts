// #305 PR 6, merges and lint: the items checked through the built CLI and a
// running MCP server.
//
// - L42 (#300): a merge can put an alias over an entry. Lint reports it, in
//   either store, and fails; `get`, `run` and the bootstrap warn.
// - L43 (#300 comment): a write that would put an entry under an alias name
//   (`rename`, `copy`, `set`, in either store) is refused, the mirror of
//   #279 (owner decision 2026-11-28).
// - L44 (#301): keys that differ only by case, both tracked by git, are one
//   file on a disk that folds names. Lint and the bootstrap ask git (owner
//   decision 2026-11-28).
// - L45 (#291 item 3): export, reset and import of a store that holds an
//   alias named after an entry (legal on 1.3.0) restores it.
// - L46: default `lint` in a project sees a global entry in a namespace the
//   project also has.
//
// Spawns the built dist (assumes `bun run build` has run) with a private
// HOME, RVR_DATA_DIR and project directory.

import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { assertDistHonorsDataDir } from './helpers/spawnGuard';
import { openMcpSession, type McpSession, type McpToolResult } from './helpers/mcpSession';

const CLI = path.resolve('dist/index.js');

let root: string;
let home: string;
let dataDir: string;
let proj: string;
let session: McpSession | undefined;

function env(): NodeJS.ProcessEnv {
  const e: Record<string, string | undefined> = { ...process.env, HOME: home, RVR_DATA_DIR: dataDir };
  for (const name of ['RVR_NO_PROJECT', 'RVR_PROJECT', 'RVR_PROJECT_DIR', 'RVR_SESSION', 'RVR_OUTPUT']) delete e[name];
  for (const name of Object.keys(e)) if (name.startsWith('GIT_')) delete e[name];
  return e as NodeJS.ProcessEnv;
}

function rvr(args: string[], cwd = proj) {
  const r = spawnSync('bun', [CLI, ...args], { cwd, env: env(), input: '' });
  return { stdout: r.stdout.toString(), stderr: r.stderr.toString(), status: r.status };
}

function ok(args: string[]): void {
  const r = rvr(args);
  expect(r.status, `rvr ${args.join(' ')}: ${r.stderr}`).toBe(0);
}

interface Envelope {
  ok: boolean;
  result?: Record<string, unknown>;
  error?: { code: string; message: string };
  warnings?: { code: string; message: string }[];
}

function json(args: string[], cwd = proj): Envelope & { status: number | null } {
  const r = rvr([...args, '--json'], cwd);
  return { ...(JSON.parse(r.stdout) as Envelope), status: r.status };
}

const warningsOf = (e: Envelope, code: string) => (e.warnings ?? []).filter(w => w.code === code);
const text = (r: McpToolResult) => r.content.map(c => c.text).join('\n');

const projectFile = (name: string) => path.join(proj, '.reverie', name);
const globalFile = (name: string) => path.join(dataDir, 'store', name);
const readJson = (p: string) => JSON.parse(fs.readFileSync(p, 'utf8')) as Record<string, unknown>;
const valueOf = (p: string) => (readJson(p) as { value: string }).value;

/** Write a store's alias map as a git merge leaves it: by hand, past every check. */
function writeAliases(store: 'project' | 'global', map: Record<string, string>): void {
  fs.writeFileSync(store === 'project' ? projectFile('_aliases.json') : globalFile('_aliases.json'), JSON.stringify(map, null, 2));
}

async function server(): Promise<McpSession> {
  session = await openMcpSession({ cwd: proj, env: env() });
  return session;
}

beforeAll(() => { assertDistHonorsDataDir(); });

beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'reverie-merges-lint-')));
  home = path.join(root, 'home');
  dataDir = path.join(root, 'data');
  proj = path.join(root, 'proj');
  for (const d of [home, dataDir, proj]) fs.mkdirSync(d);
  ok(['init']);
  // The global store's directory, so a test can write its alias map.
  ok(['set', '-G', 'g.seed', 'echo seed']);
});

afterEach(() => {
  session?.close();
  session = undefined;
  fs.rmSync(root, { recursive: true, force: true });
});

describe('L42 (#300): an alias over an entry is reported', () => {
  beforeEach(() => {
    ok(['set', 'k1', 'echo k1']);
    ok(['set', 'deploy', 'echo B-deploy']);
    writeAliases('project', { deploy: 'k1' });
  });

  it('lint fails INVALID_INPUT and lists the pair', () => {
    const r = json(['lint']);
    expect(r.status).toBe(1);
    expect(r.ok).toBe(false);
    expect(r.error?.code).toBe('INVALID_INPUT');
    expect(r.error?.message).toContain("'deploy'");
    expect(r.result?.aliasesOverEntries).toEqual([
      { alias: 'deploy', aliasStore: 'project', target: 'k1', entry: 'deploy', entryStore: 'project' },
    ]);
  });

  it('lint in text mode exits 1, names the pair and says how to fix it', () => {
    const r = rvr(['lint']);
    expect(r.status).toBe(1);
    expect(r.stdout).toContain("'deploy'");
    expect(r.stdout).toContain('alias remove');
  });

  it('get warns ALIAS_OVER_ENTRY and still reads the alias target', () => {
    const r = json(['get', 'deploy']);
    expect(r.ok).toBe(true);
    expect(r.result).toEqual({ k1: 'echo k1' });
    const w = warningsOf(r, 'ALIAS_OVER_ENTRY');
    expect(w).toHaveLength(1);
    expect(w[0].message).toContain("'deploy'");
    expect(w[0].message).toContain('k1');
  });

  it('get in text mode: the warning is on stderr, stdout carries only the value', () => {
    const r = rvr(['get', 'deploy']);
    expect(r.status).toBe(0);
    expect(r.stderr).toContain("'deploy'");
    expect(r.stdout).not.toContain('alias');
  });

  it('run --dry warns', () => {
    const r = json(['run', '--dry', 'deploy']);
    expect(warningsOf(r, 'ALIAS_OVER_ENTRY')).toHaveLength(1);
  });

  it('run --chain: the chain name as typed warns, its members (read from the entry) do not', () => {
    ok(['set', 'ch', 'deploy']);
    ok(['set', 'chx', 'echo unused']);
    expect(warningsOf(json(['run', '--dry', '--chain', 'ch']), 'ALIAS_OVER_ENTRY')).toEqual([]);
    writeAliases('project', { deploy: 'k1', chx: 'ch' });
    const w = warningsOf(json(['run', '--dry', '--chain', 'chx']), 'ALIAS_OVER_ENTRY');
    expect(w).toHaveLength(1);
    expect(w[0].message).toContain("'chx'");
  });

  it('run --source prints only the command on stdout', () => {
    const r = rvr(['run', '--source', 'deploy']);
    expect(r.stderr).toContain("'deploy'");
    expect(r.stdout).not.toContain('alias');
  });

  it('the bootstrap warns, in JSON and in text', () => {
    expect(warningsOf(json(['context']), 'ALIAS_OVER_ENTRY')).toHaveLength(1);
    const r = rvr(['context']);
    expect(r.stdout).toMatch(/'deploy'.*alias|alias.*'deploy'/);
  });

  it('MCP: reverie_get, reverie_run (dry) and reverie_context carry the warning', async () => {
    const s = await server();
    for (const [tool, args] of [['reverie_get', { key: 'deploy' }], ['reverie_run', { key: 'deploy', dry: true }], ['reverie_context', {}]] as const) {
      expect(text(await s.call(tool, args)), tool).toMatch(/warning: .*'deploy'/);
    }
  });

  it('the same spelling under another case is the pair too (#279 counts it)', () => {
    writeAliases('project', { Deploy: 'k1' });
    const r = json(['lint']);
    expect(r.error?.code).toBe('INVALID_INPUT');
    expect(r.result?.aliasesOverEntries).toEqual([
      { alias: 'Deploy', aliasStore: 'project', target: 'k1', entry: 'deploy', entryStore: 'project' },
    ]);
  });
});

describe('L42 across the stores', () => {
  it('a global alias over a project entry: default lint reports it, lint -G does not', () => {
    ok(['set', 'deploy', 'echo p']);
    ok(['set', '-G', 'gk', 'echo gk']);
    writeAliases('global', { deploy: 'gk' });
    const r = json(['lint']);
    expect(r.result?.aliasesOverEntries).toEqual([
      { alias: 'deploy', aliasStore: 'global', target: 'gk', entry: 'deploy', entryStore: 'project' },
    ]);
    expect(json(['lint', '-G']).result?.aliasesOverEntries).toBeUndefined();
  });

  it('a project alias over a global entry: default lint reports it', () => {
    ok(['set', 'k1', 'echo k1']);
    ok(['set', '-G', 'deploy', 'echo g']);
    writeAliases('project', { deploy: 'k1' });
    expect(json(['lint']).result?.aliasesOverEntries).toEqual([
      { alias: 'deploy', aliasStore: 'project', target: 'k1', entry: 'deploy', entryStore: 'global' },
    ]);
  });

  it('lint -G reports a global alias over a global entry', () => {
    ok(['set', '-G', 'deploy', 'echo g']);
    ok(['set', '-G', 'gk', 'echo gk']);
    writeAliases('global', { deploy: 'gk' });
    const r = json(['lint', '-G']);
    expect(r.error?.code).toBe('INVALID_INPUT');
    expect(r.result?.aliasesOverEntries).toEqual([
      { alias: 'deploy', aliasStore: 'global', target: 'gk', entry: 'deploy', entryStore: 'global' },
    ]);
  });
});

describe('L42 guards', () => {
  it('an alias to its own name hides nothing: no finding, no warning', () => {
    ok(['set', 'a', 'echo a']);
    writeAliases('project', { a: 'a' });
    const r = json(['lint']);
    expect(r.ok).toBe(true);
    expect(r.result?.aliasesOverEntries).toBeUndefined();
    expect(warningsOf(json(['get', 'a']), 'ALIAS_OVER_ENTRY')).toEqual([]);
  });

  it('a name that is only an alias: no warning', () => {
    ok(['set', 'k1', 'echo k1']);
    ok(['alias', 'set', 'al', 'k1']);
    expect(warningsOf(json(['get', 'al']), 'ALIAS_OVER_ENTRY')).toEqual([]);
    expect(json(['lint']).ok).toBe(true);
  });
});

describe('L43 (#300 comment): a write that would put an entry under an alias name is refused', () => {
  beforeEach(() => {
    ok(['set', 'j', 'echo j']);
    ok(['set', 'k', 'echo k']);
  });

  it('rename onto a project alias name', () => {
    ok(['alias', 'set', 'a', 'j']);
    const r = json(['rename', 'k', 'a']);
    expect(r.status).toBe(1);
    expect(r.error?.code).toBe('INVALID_INPUT');
    expect(r.error?.message).toContain("'a'");
    expect(fs.existsSync(projectFile('k.json'))).toBe(true);
    expect(fs.existsSync(projectFile('a.json'))).toBe(false);
  });

  it('a default-scope rename onto a global alias name', () => {
    ok(['set', '-G', 'gj', 'echo gj']);
    ok(['alias', 'set', '-G', 'a', 'gj']);
    const r = json(['rename', 'k', 'a']);
    expect(r.error?.code).toBe('INVALID_INPUT');
    expect(fs.existsSync(projectFile('k.json'))).toBe(true);
    expect(fs.existsSync(projectFile('a.json'))).toBe(false);
  });

  it('a default-scope rename of a global entry onto its own global alias name', () => {
    ok(['set', '-G', 'gk', 'echo gk']);
    ok(['alias', 'set', '-G', 'b', 'gk']);
    const r = json(['rename', 'gk', 'b']);
    expect(r.error?.code).toBe('INVALID_INPUT');
    expect(fs.existsSync(projectFile('b.json'))).toBe(false);
  });

  it('rename -G onto a project alias name', () => {
    ok(['set', '-G', 'g1', 'echo g1']);
    ok(['alias', 'set', 'pa', 'j']);
    const r = json(['rename', '-G', 'g1', 'pa']);
    expect(r.error?.code).toBe('INVALID_INPUT');
    expect(fs.existsSync(globalFile('g1.json'))).toBe(true);
    expect(fs.existsSync(globalFile('pa.json'))).toBe(false);
  });

  it('a namespace rename that would put an entry under an alias name', () => {
    ok(['set', 'ns.x', 'echo x']);
    ok(['alias', 'set', 'nn.x', 'j']);
    const r = json(['rename', 'ns', 'nn']);
    expect(r.error?.code).toBe('INVALID_INPUT');
    expect(fs.existsSync(projectFile('ns.x.json'))).toBe(true);
    expect(fs.existsSync(projectFile('nn.x.json'))).toBe(false);
  });

  it('copy onto an alias name', () => {
    ok(['alias', 'set', 'a', 'j']);
    const r = json(['copy', 'k', 'a']);
    expect(r.error?.code).toBe('INVALID_INPUT');
    expect(fs.existsSync(projectFile('a.json'))).toBe(false);
  });

  it('a namespace copy that would put an entry under an alias name', () => {
    ok(['set', 'ns.x', 'echo x']);
    ok(['alias', 'set', 'nn.x', 'j']);
    const r = json(['copy', 'ns', 'nn']);
    expect(r.error?.code).toBe('INVALID_INPUT');
    expect(fs.existsSync(projectFile('nn.x.json'))).toBe(false);
  });

  it('set -G onto a project alias name', () => {
    ok(['alias', 'set', 'pa', 'j']);
    const r = json(['set', '-G', 'pa', 'echo v']);
    expect(r.error?.code).toBe('INVALID_INPUT');
    expect(fs.existsSync(globalFile('pa.json'))).toBe(false);
  });

  it('set through an alias whose target is an alias name of the other store', () => {
    ok(['set', '-G', 'c', 'echo c']);
    ok(['alias', 'set', '-G', 'b', 'c']);
    ok(['alias', 'set', 'a', 'b']);
    const r = json(['set', 'a', 'echo v']);
    expect(r.error?.code).toBe('INVALID_INPUT');
    expect(fs.existsSync(projectFile('b.json'))).toBe(false);
  });

  it('set with -a: the value is refused with the alias, nothing written', () => {
    ok(['alias', 'set', 'pa', 'j']);
    const r = json(['set', '-G', 'pa', 'echo v', '-a', 'other']);
    expect(r.error?.code).toBe('INVALID_INPUT');
    expect(fs.existsSync(globalFile('pa.json'))).toBe(false);
    const aliasesFile = globalFile('_aliases.json');
    if (fs.existsSync(aliasesFile)) expect(readJson(aliasesFile)).not.toHaveProperty('other');
  });

  it('MCP: reverie_set (scope "project"), reverie_copy and reverie_rename', async () => {
    ok(['set', '-G', 'gj', 'echo gj']);
    ok(['alias', 'set', '-G', 'ga', 'gj']);
    ok(['alias', 'set', 'pa', 'j']);
    const s = await server();
    const set = await s.call('reverie_set', { key: 'ga', value: 'echo v', scope: 'project' });
    expect(set.isError, text(set)).toBe(true);
    expect(fs.existsSync(projectFile('ga.json'))).toBe(false);
    const copy = await s.call('reverie_copy', { source: 'k', dest: 'pa' });
    expect(copy.isError, text(copy)).toBe(true);
    expect(fs.existsSync(projectFile('pa.json'))).toBe(false);
    const rename = await s.call('reverie_rename', { oldKey: 'k', newKey: 'ga' });
    expect(rename.isError, text(rename)).toBe(true);
    expect(fs.existsSync(projectFile('k.json'))).toBe(true);
  });
});

describe('#305 F8: an import that would put an entry under an alias name is refused (L43 for import)', () => {
  const importFile = (entries: Record<string, string>) => {
    // A file without an export envelope is the entries map itself.
    const f = path.join(root, `imp-${Object.keys(entries).join('-')}.json`);
    fs.writeFileSync(f, JSON.stringify(entries));
    return f;
  };

  beforeEach(() => {
    ok(['set', 'j', 'echo j']);
    ok(['alias', 'set', 'dep', 'j']);
    ok(['set', '-G', 'gj', 'echo gj']);
    ok(['alias', 'set', '-G', 'ga', 'gj']);
  });

  for (const [label, extra] of [['merge', ['-m']], ['replace', []]] as const) {
    it(`CLI ${label}, preview and apply: an entry under a project alias name, and under a global one`, () => {
      for (const key of ['dep', 'ga']) {
        const f = importFile({ [key]: 'echo forged', 'other.k': 'fine' });
        for (const preview of [['--preview'], ['-f']]) {
          const r = json(['data', 'import', 'entries', f, ...extra, ...preview]);
          expect({ key, preview, code: r.error?.code, status: r.status }).toEqual({ key, preview, code: 'INVALID_INPUT', status: 1 });
          expect(r.error?.message).toContain(`'${key}'`);
        }
        expect(fs.existsSync(projectFile(`${key}.json`))).toBe(false);
        expect(fs.existsSync(projectFile('other.k.json'))).toBe(false);
        expect(fs.existsSync(projectFile('j.json'))).toBe(true);
      }
    });
  }

  it('CLI -G: an entry under a project alias name', () => {
    const f = importFile({ dep: 'echo forged' });
    const r = json(['data', 'import', 'entries', f, '-G', '-m', '-f']);
    expect(r.error?.code).toBe('INVALID_INPUT');
    expect(fs.existsSync(globalFile('dep.json'))).toBe(false);
  });

  it('a key the store already holds is a write to that entry, not a new one', () => {
    // 1.3.0 could leave a pair; re-importing its entry is not refused.
    ok(['set', 'k', 'echo k']);
    writeAliases('project', { dep: 'j', k: 'j' });
    const r = json(['data', 'import', 'entries', importFile({ k: 'echo k2' }), '-m', '-f']);
    expect(r.ok, JSON.stringify(r.error)).toBe(true);
    expect(valueOf(projectFile('k.json'))).toBe('echo k2');
  });

  it('MCP: reverie_import, merge and replace, preview and apply', async () => {
    const s = await server();
    for (const merge of [true, false]) for (const preview of [true, false]) {
      const r = await s.call('reverie_import', { type: 'entries', data: { dep: 'echo forged' }, merge, preview });
      expect({ merge, preview, isError: r.isError }).toEqual({ merge, preview, isError: true });
      expect(text(r)).toContain("'dep'");
    }
    expect(fs.existsSync(projectFile('dep.json'))).toBe(false);
    expect(fs.existsSync(projectFile('j.json'))).toBe(true);
  });
});

describe('L43 guards', () => {
  beforeEach(() => {
    ok(['set', 'j', 'echo j']);
    ok(['set', 'k', 'echo k']);
  });

  it('a default-scope set through an alias writes its target', () => {
    ok(['alias', 'set', 'a', 'j']);
    expect(json(['set', 'a', 'echo v']).ok).toBe(true);
    expect(valueOf(projectFile('j.json'))).toBe('echo v');
  });

  it("a rename onto the name of the source's own alias re-points it, as before", () => {
    ok(['alias', 'set', 'a', 'k']);
    const r = json(['rename', 'k', 'a']);
    expect(r.ok).toBe(true);
    expect(valueOf(projectFile('a.json'))).toBe('echo k');
    expect(json(['get', 'a']).result).toEqual({ a: 'echo k' });
  });

  it('a write to an entry an alias already hides is no new hiding: not refused', () => {
    ok(['set', '-G', 'deploy', 'echo g']);
    writeAliases('project', { deploy: 'j' });
    expect(json(['set', '-G', 'deploy', 'echo g2']).ok).toBe(true);
    expect(valueOf(globalFile('deploy.json'))).toBe('echo g2');
  });

  it('a rename or copy to a free name is not refused', () => {
    ok(['alias', 'set', 'a', 'j']);
    expect(json(['copy', 'k', 'k2']).ok).toBe(true);
    expect(json(['rename', 'k', 'k3']).ok).toBe(true);
  });
});

/** Run git in `cwd`, with an identity (HOME is private) and no user config. */
function git(args: string[], input?: string): string {
  const r = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', ...args], {
    cwd: proj, env: { ...env(), GIT_CONFIG_NOSYSTEM: '1' }, input,
  });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr.toString()}`);
  return r.stdout.toString().trim();
}

/** Track `.reverie/<name>.json` with `value`, whatever the disk holds: what a merge commit records. */
function trackEntry(name: string, value: string): void {
  const blob = git(['hash-object', '-w', '--stdin'], JSON.stringify({ value }));
  git(['update-index', '--add', '--cacheinfo', `100644,${blob},.reverie/${name}.json`]);
}

const haveGit = spawnSync('git', ['--version']).status === 0;

describe.skipIf(!haveGit)('L44 (#301): keys that differ only by case, both tracked by git', () => {
  beforeEach(() => {
    git(['init', '-q']);
    git(['add', '-A']);
    git(['commit', '-q', '-m', 'base']);
  });

  const folds = () => fs.existsSync(path.join(proj, '.REVERIE'));

  it('on a disk that folds names, lint fails and the bootstrap warns, on both surfaces', async () => {
    if (!folds()) return; // a case-sensitive disk keeps both files, and lint already sees the pair there
    ok(['set', 'foo.x', 'B lower']);
    git(['add', '-A']);
    trackEntry('Foo.x', 'A upper');
    git(['commit', '-q', '-m', 'merge']);
    expect(fs.readdirSync(path.join(proj, '.reverie')).filter(f => f.toLowerCase() === 'foo.x.json')).toHaveLength(1);

    const r = json(['lint']);
    expect(r.status).toBe(1);
    expect(r.error?.code).toBe('INVALID_INPUT');
    expect(JSON.stringify(r.result?.caseCollisions)).toContain('Foo.x');
    expect(JSON.stringify(r.result?.caseCollisions)).toContain('foo.x');
    expect(warningsOf(json(['context']), 'CASE_COLLISION')).toHaveLength(1);
    const s = await server();
    expect(text(await s.call('reverie_context', {}))).toMatch(/warning: 1 pair of keys cannot both be stored: 'Foo.x' and 'foo.x'/);
  });

  it('on a disk that folds names, the bootstrap names five tracked pairs, then counts the rest', () => {
    if (!folds()) return;
    for (let i = 1; i <= 6; i++) ok(['set', `foo${i}.x`, `lower ${i}`]);
    git(['add', '-A']);
    for (let i = 1; i <= 6; i++) trackEntry(`Foo${i}.x`, `upper ${i}`);
    git(['commit', '-q', '-m', 'merge']);
    const w = warningsOf(json(['context']), 'CASE_COLLISION');
    expect(w).toHaveLength(1);
    expect(w[0].message).toMatch(/^6 pairs of keys cannot both be stored: .*; and 1 more \(`.*lint` lists them\)\./);
    expect((json(['lint']).result?.caseCollisions as unknown[]).length).toBe(6);
  });

  it('a tracked spelling the disk holds under another case, with only one tracked, is no pair', () => {
    trackEntry('Foo.x', 'old');
    git(['commit', '-q', '-m', 'one spelling']);
    // The disk holds the other spelling only (the old one was removed, the new one not yet staged).
    for (const f of fs.readdirSync(path.join(proj, '.reverie'))) if (f.toLowerCase() === 'foo.x.json') fs.rmSync(path.join(proj, '.reverie', f));
    ok(['set', 'foo.x', 'new']);
    const r = json(['lint']);
    expect(r.ok).toBe(true);
    expect(r.result?.caseCollisions).toBeUndefined();
    expect(warningsOf(json(['context']), 'CASE_COLLISION')).toEqual([]);
  });

  it('outside a git work tree nothing changes', () => {
    fs.rmSync(path.join(proj, '.git'), { recursive: true, force: true });
    ok(['set', 'foo.x', 'v']);
    expect(json(['lint']).ok).toBe(true);
  });
});

describe('L45 (#291 item 3): a store that holds an alias named after an entry round-trips', () => {
  beforeEach(() => {
    ok(['set', 'a', 'echo a']);
    ok(['set', 'deploy', 'echo d']);
    writeAliases('project', { deploy: 'a' });
  });

  it('export all, reset all, import all: everything comes back, and the pair is reported', () => {
    const file = path.join(root, 'bk.json');
    ok(['data', 'export', 'all', '-o', file]);
    ok(['data', 'reset', 'all', '-f']);
    const r = json(['data', 'import', 'all', file, '-f']);
    expect(r.ok, JSON.stringify(r.error)).toBe(true);
    expect(valueOf(projectFile('deploy.json'))).toBe('echo d');
    expect(readJson(projectFile('_aliases.json'))).toEqual({ deploy: 'a' });
    expect(warningsOf(r, 'ALIAS_OVER_ENTRY')).toHaveLength(1);
  });

  it('MCP: reverie_import of the same export restores it', async () => {
    const file = path.join(root, 'bk.json');
    ok(['data', 'export', 'all', '-o', file]);
    const { entries, aliases, confirm } = readJson(file);
    const exported = { entries, aliases, confirm };
    ok(['data', 'reset', 'all', '-f']);
    const s = await server();
    const r = await s.call('reverie_import', { type: 'all', data: exported, merge: false });
    expect(r.isError, text(r)).toBeFalsy();
    expect(readJson(projectFile('_aliases.json'))).toEqual({ deploy: 'a' });
    expect(text(r)).toMatch(/warning: .*'deploy'/);
  });
});

describe('L45 guards: #279 still refuses an alias over an entry the file does not bring', () => {
  it('an aliases-only import naming an entry of the store', () => {
    ok(['set', 'deploy', 'echo d']);
    ok(['set', 'a', 'echo a']);
    const file = path.join(root, 'al.json');
    fs.writeFileSync(file, JSON.stringify({ deploy: 'a' }));
    expect(json(['data', 'import', 'aliases', file, '-f', '--merge']).error?.code).toBe('INVALID_INPUT');
  });

  it('a merge import of entries and aliases whose alias names an entry only the store holds', () => {
    ok(['set', 'deploy', 'echo d']);
    const file = path.join(root, 'all.json');
    fs.writeFileSync(file, JSON.stringify({ entries: { a: 'echo a' }, aliases: { deploy: 'a' } }));
    expect(json(['data', 'import', 'all', file, '-f', '--merge']).error?.code).toBe('INVALID_INPUT');
  });

  it("an import whose alias names an entry of the other store", () => {
    ok(['set', '-G', 'deploy', 'echo g']);
    const file = path.join(root, 'all.json');
    fs.writeFileSync(file, JSON.stringify({ entries: { a: 'echo a' }, aliases: { deploy: 'a' } }));
    expect(json(['data', 'import', 'all', file, '-f']).error?.code).toBe('INVALID_INPUT');
  });
});

describe('L46: default lint in a project sees a global entry in a namespace the project also has', () => {
  it('a global entry outside the schema, in a namespace the project has', () => {
    ok(['set', 'zz.p', 'echo p']);
    ok(['set', '-G', 'zz.g', 'echo g']);
    const issues = (json(['lint']).result?.issues as { key: string }[]).map(i => i.key);
    expect(issues).toContain('zz.p');
    expect(issues).toContain('zz.g');
  });

  it("a global entry's unresolved reference, in a namespace the project has", () => {
    ok(['set', 'arch.p', 'see src/x.ts']);
    ok(['set', '-G', 'arch.g', 'echo ${nope}']);
    const refs = (json(['lint']).result?.unresolvedReferences as { key: string }[] | undefined ?? []).map(i => i.key);
    expect(refs).toContain('arch.g');
  });

  it('a project entry still stands in front of the global one of the same key', () => {
    ok(['set', 'arch.same', 'see src/x.ts']);
    ok(['set', '-G', 'arch.same', 'echo ${nope}']);
    const refs = (json(['lint']).result?.unresolvedReferences as { key: string }[] | undefined ?? []).map(i => i.key);
    expect(refs).not.toContain('arch.same');
  });
});

// The review of #315 (rule 4's fix round): each finding, pinned.
describe('PR 6 review fixes', () => {
  it('L45: a merge import that repeats an entry the store holds, with an alias over it, is refused (as on main)', async () => {
    ok(['set', 'k1', 'echo k1']);
    ok(['set', 'deploy', 'echo d']);
    const file = path.join(root, 'f.json');
    fs.writeFileSync(file, JSON.stringify({ entries: { deploy: 'echo d' }, aliases: { deploy: 'k1' }, confirm: {} }));
    expect(json(['data', 'import', 'all', file, '--merge', '-f']).error?.code).toBe('INVALID_INPUT');
    const s = await server();
    const r = await s.call('reverie_import', { type: 'all', merge: true, data: { entries: { deploy: 'echo d' }, aliases: { deploy: 'k1' } } });
    expect(r.isError, text(r)).toBe(true);
    expect(fs.existsSync(projectFile('_aliases.json')) ? readJson(projectFile('_aliases.json')) : {}).not.toHaveProperty('deploy');
  });

  it('L42: a global alias that a project alias of the same name shadows hides nothing here', async () => {
    ok(['set', '-G', 'j', 'echo j']);
    ok(['set', 'a', 'echo a']);
    writeAliases('global', { a: 'j' });
    writeAliases('project', { a: 'a' });
    const r = json(['lint']);
    expect(r.ok).toBe(true);
    expect(r.result?.aliasesOverEntries).toBeUndefined();
    expect(warningsOf(json(['context']), 'ALIAS_OVER_ENTRY')).toEqual([]);
    const s = await server();
    expect(text(await s.call('reverie_context', {}))).not.toContain('warning:');
  });

  it('L42: the bootstrap names five pairs, then counts the rest', () => {
    const map: Record<string, string> = {};
    for (let i = 1; i <= 6; i++) {
      ok(['set', `k${i}`, `echo k${i}`]);
      ok(['set', `deploy${i}`, `echo d${i}`]);
      map[`deploy${i}`] = `k${i}`;
    }
    writeAliases('project', map);
    const w = warningsOf(json(['context']), 'ALIAS_OVER_ENTRY');
    expect(w).toHaveLength(6);
    expect(w[5].message).toMatch(/^… and 1 more alias in front of an entry; `.*lint` lists them\.$/);
    expect((json(['lint']).result?.aliasesOverEntries as unknown[]).length).toBe(6);
  });

  it('L42: the same name in both maps over one entry is one pair, the alias a name reads', () => {
    ok(['set', 'x', 'echo x']);
    ok(['set', 'z', 'echo z']);
    ok(['set', '-G', 'y', 'echo y']);
    writeAliases('project', { x: 'z' });
    writeAliases('global', { x: 'y' });
    expect(json(['lint']).result?.aliasesOverEntries).toEqual([
      { alias: 'x', aliasStore: 'project', target: 'z', entry: 'x', entryStore: 'project' },
    ]);
  });

  it('L42: the fix named is alias remove / alias rename, not a rename of the name', () => {
    ok(['set', 'k1', 'echo k1']);
    ok(['set', 'deploy', 'echo d']);
    writeAliases('project', { deploy: 'k1' });
    const r = rvr(['lint']);
    expect(r.stdout).toContain('alias rename deploy');
    expect(r.stdout).not.toMatch(/index\.js rename deploy/);
    expect(warningsOf(json(['get', 'deploy']), 'ALIAS_OVER_ENTRY')[0].message).toContain('alias rename');
  });

  it('L42: the bootstrap says it after the handoff banner (#212), on both surfaces', async () => {
    ok(['set', 'k1', 'echo k1']);
    ok(['set', 'deploy', 'echo d']);
    ok(['set', 'context.next_session', 'HANDOFF-MARK next steps']);
    writeAliases('project', { deploy: 'k1' });
    const plain = rvr(['context', '--plain']).stdout;
    expect(plain.indexOf('HANDOFF-MARK')).toBeGreaterThan(-1);
    expect(plain.indexOf('HANDOFF-MARK')).toBeLessThan(plain.indexOf("warning: 'deploy'"));
    const s = await server();
    const t = text(await s.call('reverie_context', {}));
    expect(t.indexOf('HANDOFF-MARK')).toBeLessThan(t.indexOf("warning: 'deploy'"));
  });

  it("L42: said also when the alias's target is missing", async () => {
    ok(['set', 'deploy', 'echo d']);
    writeAliases('project', { deploy: 'gone' });
    const g = json(['get', 'deploy']);
    expect(g.error?.code).toBe('NOT_FOUND');
    expect(warningsOf(g, 'ALIAS_OVER_ENTRY')).toHaveLength(1);
    expect(warningsOf(json(['run', '--dry', 'deploy']), 'ALIAS_OVER_ENTRY')).toHaveLength(1);
    expect(rvr(['get', 'deploy']).stderr).toContain("warning: 'deploy'");
    const s = await server();
    expect(text(await s.call('reverie_get', { key: 'deploy' }))).toMatch(/warning: 'deploy'/);
    expect(text(await s.call('reverie_run', { key: 'deploy', dry: true }))).toMatch(/warning: 'deploy'/);
  });

  it('L43: edit is refused before the editor opens', () => {
    // A global entry edited from the project lands in the project, under a project alias's name.
    ok(['set', '-G', 'ga', 'echo ga']);
    writeAliases('global', { pa2: 'ga' });
    writeAliases('project', { ga: 'k.none' });
    const marker = path.join(root, 'editor-ran');
    const editor = path.join(root, 'editor.sh');
    fs.writeFileSync(editor, `#!/bin/sh\ntouch '${marker}'\nprintf ' +edited' >> "$1"\n`, { mode: 0o755 });
    const r = spawnSync('bun', [CLI, 'edit', 'pa2', '--json'], { cwd: proj, env: { ...env(), EDITOR: editor }, input: '' });
    const out = JSON.parse(r.stdout.toString()) as Envelope;
    expect(out.error?.code).toBe('INVALID_INPUT');
    expect(out.error?.message).toContain("project alias 'ga'");
    expect(fs.existsSync(marker)).toBe(false);
  });

  it('L43: a batch refuses the pair under an alias name and writes the others', () => {
    ok(['set', 'j', 'echo j']);
    ok(['alias', 'set', 'pa', 'j']);
    const r = json(['set', '-G', 'pa=v1', 'free=v2']);
    expect(r.error?.code).toBe('INVALID_INPUT');
    expect(fs.existsSync(globalFile('pa.json'))).toBe(false);
    expect(valueOf(globalFile('free.json'))).toBe('v2');
  });
});
