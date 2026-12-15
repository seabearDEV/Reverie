// #305 F158: a copy of a flagged entry was an entry with no flag.
//
// `rvr copy cmd.deploy cmd.again` copied the command and not its flag, and
// `rvr run cmd.again` ran it unasked; the same on 1.3.0 and over MCP. A
// rename has carried the flag since #234. A copy now carries it (owner,
// 2026-12-14: fix now): the copy of every entry the run gate would ask for
// is flagged, in the list of the store the copy lands in, in the same store
// write as its value. Where the gate would not rely on a list (one that does
// not parse; one that is not on the disk while git tracks it; one git tracks
// a second path for) the copy is refused, since it could not tell.
//
// The rows spawn the built CLI and server (assumes `bun run build` has run),
// with a private HOME, RVR_DATA_DIR and project. Each command leaves a file
// when it runs: a refusal quotes the command, so its words in the output say
// nothing.

import { spawnSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { assertDistHonorsDataDir } from './helpers/spawnGuard';
import { openMcpSession, type McpSession } from './helpers/mcpSession';

const CLI = path.resolve('dist/index.js');
const SLOW_TEST_MS = 60_000;
const PLAIN_ASK = 'Entry requires confirmation. Re-run with --yes to execute.';
const haveGit = Bun.which('git') !== null;

let root: string;
let proj: string;
let session: McpSession | undefined;

beforeAll(() => { assertDistHonorsDataDir(); });
beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'reverie-f158-')));
  proj = path.join(root, 'proj');
  for (const d of [path.join(root, 'home'), path.join(root, 'data'), path.join(proj, '.reverie')]) fs.mkdirSync(d, { recursive: true });
  ok(['set', 'cmd.deploy', 'touch deployed.mark', '--confirm']);
  ok(['set', 'cmd.test', 'touch tested.mark']);
});
afterEach(() => {
  session?.close();
  session = undefined;
  fs.rmSync(root, { recursive: true, force: true });
});

function env(): NodeJS.ProcessEnv {
  const e: Record<string, string | undefined> = {
    ...process.env, HOME: path.join(root, 'home'), RVR_DATA_DIR: path.join(root, 'data'), NO_COLOR: '1', RVR_AGENT_NAME: 'test-agent', GIT_CONFIG_NOSYSTEM: '1',
  };
  for (const name of ['RVR_NO_PROJECT', 'RVR_PROJECT', 'RVR_PROJECT_DIR', 'RVR_SESSION', 'RVR_OUTPUT', 'FORCE_COLOR', 'XDG_CONFIG_HOME', 'GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE']) delete e[name];
  return e as NodeJS.ProcessEnv;
}

function rvr(args: string[]) {
  const r = spawnSync(process.execPath, [CLI, ...args], { cwd: proj, env: env(), input: '', timeout: 30_000, killSignal: 'SIGKILL' });
  return { stdout: r.stdout.toString(), stderr: r.stderr.toString(), all: r.stdout.toString() + r.stderr.toString(), status: r.status };
}

function ok(args: string[]): ReturnType<typeof rvr> {
  const r = rvr(args);
  expect(r.status, `${args.join(' ')}: ${r.all}`).toBe(0);
  return r;
}

interface Envelope {
  ok: boolean;
  result?: Record<string, unknown>;
  error?: { code: string; message: string };
}

function json(args: string[]): Envelope {
  return JSON.parse(rvr(['--json', ...args]).stdout) as Envelope;
}

function git(args: string[], input = ''): string {
  const r = spawnSync('git', ['-c', 'user.email=git@example.com', '-c', 'user.name=Git', ...args], { cwd: proj, env: env(), input });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr.toString()}`);
  return r.stdout.toString().trim();
}

const storeDir = () => path.join(proj, '.reverie');
const globalStore = () => path.join(root, 'data', 'store');
const listOf = (dir: string): Record<string, unknown> => JSON.parse(fs.readFileSync(path.join(dir, '_confirm.json'), 'utf8')) as Record<string, unknown>;
const entryFiles = (): string[] => fs.readdirSync(storeDir()).filter(f => !f.startsWith('_') && !f.startsWith('.')).sort();

/** Did the entry's command run? Asked, and the mark taken away for the next ask. */
function ran(which: 'deployed' | 'tested'): boolean {
  const mark = path.join(proj, `${which}.mark`);
  const there = fs.existsSync(mark);
  fs.rmSync(mark, { force: true });
  return there;
}

/** The key asks before it runs, by its flag alone, and does not run. */
function asks(key: string): void {
  const run = json(['run', key]);
  expect(run.error?.code, key).toBe('REQUIRES_CONFIRMATION');
  expect(run.error?.message, key).toBe(PLAIN_ASK);
  expect(ran('deployed'), key).toBe(false);
}

async function mcp(tool: string, args: Record<string, unknown>): Promise<{ isError?: boolean; text: string }> {
  session ??= await openMcpSession({ cwd: proj, env: env() });
  const r = await session.call(tool, args);
  return { isError: r.isError, text: r.content.map(c => c.text).join('\n') };
}

describe('F158: a copy carries the flag of what it copies', () => {
  it('the copy of a flagged entry asks before it runs, its flag is in the list beside it, and the reply says so; the copy of an entry with no flag has none (CLI and reverie_copy)', async () => {
    const copied = json(['copy', 'cmd.deploy', 'cmd.again']);
    expect(copied.result).toEqual({ source: 'cmd.deploy', dest: 'cmd.again', flagged: ['cmd.again'] });
    expect(listOf(storeDir())).toEqual({ 'cmd.deploy': true, 'cmd.again': true });
    asks('cmd.again');
    expect(ok(['copy', 'cmd.deploy', 'cmd.third']).stdout).toContain("'cmd.third' requires confirmation to run, as 'cmd.deploy' does.");
    asks('cmd.third');

    const overMcp = await mcp('reverie_copy', { source: 'cmd.deploy', dest: 'cmd.mcp' });
    expect(overMcp.isError).not.toBe(true);
    expect(overMcp.text).toContain('Copied: cmd.deploy -> cmd.mcp');
    expect(overMcp.text).toContain("'cmd.mcp' requires confirmation to run, as 'cmd.deploy' does.");
    asks('cmd.mcp');

    const plain = json(['copy', 'cmd.test', 'cmd.plain']);
    expect(plain.result).toEqual({ source: 'cmd.test', dest: 'cmd.plain' });
    expect((await mcp('reverie_copy', { source: 'cmd.test', dest: 'cmd.plain2' })).text).toBe('Copied: cmd.test -> cmd.plain2');
    expect(Object.keys(listOf(storeDir())).sort()).toEqual(['cmd.again', 'cmd.deploy', 'cmd.mcp', 'cmd.third']);
    for (const key of ['cmd.plain', 'cmd.plain2']) {
      ok(['run', key]);
      expect(ran('tested'), key).toBe(true);
    }
  }, SLOW_TEST_MS);

  it('a copy of a namespace flags the copy of each gated entry in it and no other (CLI and reverie_copy)', async () => {
    ok(['set', 'ns.a', 'touch deployed.mark', '--confirm']);
    ok(['set', 'ns.deep.b', 'touch deployed.mark', '--confirm']);
    ok(['set', 'ns.c', 'touch tested.mark']);
    const copied = json(['copy', 'ns', 'two']);
    expect(copied.result).toEqual({ source: 'ns', dest: 'two', flagged: ['two.a', 'two.deep.b'] });
    expect(ok(['copy', 'ns', 'three']).stdout).toContain("2 copied entries require confirmation to run, as their sources do: 'three.a', 'three.deep.b'.");
    const overMcp = await mcp('reverie_copy', { source: 'ns', dest: 'four' });
    expect(overMcp.text).toContain("2 copied entries require confirmation to run, as their sources do: 'four.a', 'four.deep.b'.");
    for (const to of ['two', 'three', 'four']) {
      asks(`${to}.a`);
      asks(`${to}.deep.b`);
      ok(['run', `${to}.c`]);
      expect(ran('tested'), to).toBe(true);
    }
    expect(Object.keys(listOf(storeDir())).filter(k => k.endsWith('.c'))).toEqual([]);
  }, SLOW_TEST_MS);

  it('which entries are gated is the run gate\'s answer: a flag listed under another case of the key, and a flag in the global store\'s list; the copy\'s flag goes in the list of the store the copy lands in', () => {
    // The flag as an older build or another tool may have listed it.
    fs.writeFileSync(path.join(storeDir(), '_confirm.json'), `${JSON.stringify({ 'CMD.DEPLOY': true })}\n`);
    asks('cmd.deploy');
    expect(json(['copy', 'cmd.deploy', 'cmd.cased']).result?.flagged).toEqual(['cmd.cased']);
    asks('cmd.cased');

    ok(['set', '-G', 'g.flagged', 'touch deployed.mark', '--confirm']);
    expect(json(['copy', 'g.flagged', 'p.copy']).result?.flagged).toEqual(['p.copy']);
    expect(listOf(storeDir())['p.copy']).toBe(true);
    expect(listOf(globalStore())['p.copy']).toBeUndefined();
    asks('p.copy');
    expect(json(['copy', '-G', 'g.flagged', 'g.copy']).result?.flagged).toEqual(['g.copy']);
    expect(listOf(globalStore())['g.copy']).toBe(true);
    asks('g.copy');
  }, SLOW_TEST_MS);

  it('a flag under an alias\'s own name (a list written by an import or by hand), which a run by that name asks for: a copy made by that name is flagged and says by which name; one made by the entry\'s key, which runs unasked, is not (CLI and reverie_copy)', async () => {
    ok(['alias', 'set', 'tt', 'cmd.test']);
    fs.writeFileSync(path.join(storeDir(), '_confirm.json'), `${JSON.stringify({ tt: true })}\n`);
    // The run gate's own answer for each name.
    const byAlias = json(['run', 'tt']);
    expect(byAlias.error?.code).toBe('REQUIRES_CONFIRMATION');
    expect(ran('tested')).toBe(false);
    ok(['run', 'cmd.test']);
    expect(ran('tested')).toBe(true);

    expect(json(['copy', 'tt', 'c.alias']).result).toEqual({ source: 'cmd.test', dest: 'c.alias', flagged: ['c.alias'] });
    expect(ok(['copy', 'tt', 'c.said']).stdout).toContain("'c.said' requires confirmation to run, as 'tt' does.");
    const overMcp = await mcp('reverie_copy', { source: 'tt', dest: 'c.mcp' });
    expect(overMcp.text).toContain("'c.mcp' requires confirmation to run, as 'tt' does.");
    for (const key of ['c.alias', 'c.said', 'c.mcp']) {
      expect(json(['run', key]).error?.message, key).toBe(PLAIN_ASK);
      expect(ran('tested'), key).toBe(false);
    }

    expect(json(['copy', 'cmd.test', 'c.key']).result).toEqual({ source: 'cmd.test', dest: 'c.key' });
    expect((await mcp('reverie_copy', { source: 'cmd.test', dest: 'c.key2' })).text).toBe('Copied: cmd.test -> c.key2');
    expect(Object.keys(listOf(storeDir())).sort()).toEqual(['c.alias', 'c.mcp', 'c.said', 'tt']);
    ok(['run', 'c.key']);
    expect(ran('tested')).toBe(true);
  }, SLOW_TEST_MS);

  // The confirmation pass on #351: the copy's names were rebuilt from the typed string, and `tt:` was none the list held.
  it('that name with a trailing colon, which a run reads as the name: a copy made by it is flagged as well (CLI and reverie_copy)', async () => {
    ok(['alias', 'set', 'tt', 'cmd.test']);
    fs.writeFileSync(path.join(storeDir(), '_confirm.json'), `${JSON.stringify({ tt: true })}\n`);
    expect(json(['run', 'tt:']).error?.code).toBe('REQUIRES_CONFIRMATION');
    expect(ran('tested')).toBe(false);

    expect(json(['copy', 'tt:', 'c.colon']).result).toEqual({ source: 'cmd.test', dest: 'c.colon', flagged: ['c.colon'] });
    const overMcp = await mcp('reverie_copy', { source: 'tt:', dest: 'c.mcp' });
    expect(overMcp.text).toContain("'c.mcp' requires confirmation to run, as 'tt' does.");
    for (const key of ['c.colon', 'c.mcp']) {
      expect(json(['run', key]).error?.message, key).toBe(PLAIN_ASK);
      expect(ran('tested'), key).toBe(false);
    }
  }, SLOW_TEST_MS);

  // The same pass: the gate adds the global map's answer for a name a project alias holds (#279), and the copy did not.
  it('a project alias in front of a global alias of its name to a flagged entry, which a run by the name asks for: a copy made by the name is flagged and names that entry; one made by the key the project alias gives, which runs unasked, is not (CLI and reverie_copy)', async () => {
    ok(['set', '-G', 'g.flagged', 'touch deployed.mark', '--confirm']);
    ok(['alias', 'set', '-G', 'tt', 'g.flagged']);
    ok(['alias', 'set', 'tt', 'cmd.test']);
    expect(json(['run', 'tt']).error?.code).toBe('REQUIRES_CONFIRMATION');
    expect(ran('tested')).toBe(false);
    ok(['run', 'cmd.test']);
    expect(ran('tested')).toBe(true);

    expect(json(['copy', 'tt', 'c.shadow']).result).toEqual({ source: 'cmd.test', dest: 'c.shadow', flagged: ['c.shadow'] });
    expect(ok(['copy', 'tt', 'c.said']).stdout).toContain("'c.said' requires confirmation to run, as 'g.flagged' does.");
    const overMcp = await mcp('reverie_copy', { source: 'tt', dest: 'c.mcp' });
    expect(overMcp.text).toContain("'c.mcp' requires confirmation to run, as 'g.flagged' does.");
    for (const key of ['c.shadow', 'c.said', 'c.mcp']) {
      expect(json(['run', key]).error?.message, key).toBe(PLAIN_ASK);
      expect(ran('tested'), key).toBe(false);
    }

    expect(json(['copy', 'cmd.test', 'c.key']).result).toEqual({ source: 'cmd.test', dest: 'c.key' });
    expect((await mcp('reverie_copy', { source: 'cmd.test', dest: 'c.key2' })).text).toBe('Copied: cmd.test -> c.key2');
    expect(Object.keys(listOf(storeDir())).sort()).toEqual(['c.mcp', 'c.said', 'c.shadow', 'cmd.deploy']);
    ok(['run', 'c.key']);
    expect(ran('tested')).toBe(true);
  }, SLOW_TEST_MS);

  // Found beside it: with the global map unreadable the gate cannot see that answer, the run asks (#303), and the copy went through with no flag.
  it('the global alias map cannot be read, so a run in the project asks: a copy there is refused and nothing of it is written; with the map back, the copy by the name is flagged (CLI and reverie_copy)', async () => {
    ok(['set', '-G', 'g.flagged', 'touch deployed.mark', '--confirm']);
    ok(['alias', 'set', '-G', 'tt', 'g.flagged']);
    ok(['alias', 'set', 'tt', 'cmd.test']);
    const map = path.join(globalStore(), '_aliases.json');
    const text = fs.readFileSync(map, 'utf8');
    fs.writeFileSync(map, '{ not json\n');
    const run = json(['run', 'tt']);
    expect(run.error?.code).toBe('REQUIRES_CONFIRMATION');
    expect(run.error?.message).toContain('the global alias map cannot be read');
    expect(ran('tested')).toBe(false);

    const before = entryFiles();
    for (const source of ['tt', 'cmd.test']) {
      const refused = json(['copy', source, 'c.x']);
      expect(refused.error?.code, source).toBe('STORE_UNREADABLE');
      expect(refused.error?.message, source).toContain("Refusing to copy 'cmd.test' while an alias map its name is looked up in cannot be read");
      expect(entryFiles(), source).toEqual(before);
    }
    const overMcp = await mcp('reverie_copy', { source: 'tt', dest: 'c.x' });
    expect(overMcp.isError).toBe(true);
    expect(overMcp.text).toContain("Refusing to copy 'cmd.test' while an alias map its name is looked up in cannot be read");
    expect(entryFiles()).toEqual(before);
    expect(fs.readFileSync(map, 'utf8')).toBe('{ not json\n');

    fs.writeFileSync(map, text);
    expect(json(['copy', 'tt', 'c.x']).result).toEqual({ source: 'cmd.test', dest: 'c.x', flagged: ['c.x'] });
    expect(json(['run', 'c.x']).error?.message).toBe(PLAIN_ASK);
    expect(ran('tested')).toBe(false);
  }, SLOW_TEST_MS);

  it('a flag already on the destination stays when an entry with no flag is copied over it', () => {
    ok(['set', 'cmd.kept', 'touch deployed.mark', '--confirm']);
    expect(json(['copy', 'cmd.test', 'cmd.kept', '-f']).result).toEqual({ source: 'cmd.test', dest: 'cmd.kept' });
    expect(listOf(storeDir())['cmd.kept']).toBe(true);
    const run = json(['run', 'cmd.kept']);
    expect(run.error?.code).toBe('REQUIRES_CONFIRMATION');
    expect(ran('tested')).toBe(false);
  }, SLOW_TEST_MS);

  it('a list that does not parse, in either store: the copy is refused and nothing of it is written, flagged source or not (CLI and reverie_copy)', async () => {
    const conflict = '<<<<<<< HEAD\n{"cmd.deploy": true}\n=======\n{}\n>>>>>>> other\n';
    fs.writeFileSync(path.join(storeDir(), '_confirm.json'), conflict);
    const before = entryFiles();
    for (const source of ['cmd.deploy', 'cmd.test']) {
      const refused = json(['copy', source, 'cmd.copy']);
      expect(refused.error?.code, source).toBe('STORE_UNREADABLE');
      expect(refused.error?.message, source).toContain(`Refusing to copy '${source}' while the project store's confirmation list cannot be read`);
      expect(entryFiles(), source).toEqual(before);
    }
    const overMcp = await mcp('reverie_copy', { source: 'cmd.test', dest: 'cmd.copy' });
    expect(overMcp.isError).toBe(true);
    expect(overMcp.text).toContain("Refusing to copy 'cmd.test' while the project store's confirmation list cannot be read");
    expect(entryFiles()).toEqual(before);
    expect(fs.readFileSync(path.join(storeDir(), '_confirm.json'), 'utf8')).toBe(conflict);

    fs.writeFileSync(path.join(storeDir(), '_confirm.json'), '{"cmd.deploy": true}\n');
    ok(['set', '-G', 'g.one', 'v', '--confirm']);
    fs.writeFileSync(path.join(globalStore(), '_confirm.json'), conflict);
    const refused = json(['copy', 'cmd.test', 'cmd.copy']);
    expect(refused.error?.code).toBe('STORE_UNREADABLE');
    expect(refused.error?.message).toContain("Refusing to copy 'cmd.test' while the global store's confirmation list cannot be read");
    expect(entryFiles()).toEqual(before);
  }, SLOW_TEST_MS);

  it.skipIf(!haveGit)('what git shows of the list: gone from the disk while git tracks it, or tracked under a second path (a link stands in for a disk that folds names), the copy is refused and nothing of it is written; put right, the copy is flagged', async () => {
    git(['init', '-q', '-b', 'main']);
    git(['add', '-A']);
    git(['commit', '-qm', 'base']);
    const before = entryFiles();
    const list = fs.readFileSync(path.join(storeDir(), '_confirm.json'), 'utf8');

    fs.rmSync(path.join(storeDir(), '_confirm.json'));
    const gone = json(['copy', 'cmd.deploy', 'cmd.copy']);
    expect(gone.error?.code).toBe('STORE_UNREADABLE');
    expect(gone.error?.message).toContain("Refusing to copy 'cmd.deploy' while the project store's confirmation list is missing");
    expect((await mcp('reverie_copy', { source: 'cmd.deploy', dest: 'cmd.copy' })).isError).toBe(true);
    expect(entryFiles()).toEqual(before);
    git(['checkout', '--', '.reverie/_confirm.json']);

    git(['update-index', '--add', '--cacheinfo', `100644,${git(['hash-object', '-w', '--stdin'], '{}\n')},alt/_confirm.json`]);
    git(['commit', '-qm', 'a second path']);
    fs.symlinkSync('.reverie', path.join(proj, 'alt'));
    const twice = json(['copy', 'cmd.deploy', 'cmd.copy']);
    expect(twice.error?.code).toBe('STORE_UNREADABLE');
    expect(twice.error?.message).toContain("Refusing to copy 'cmd.deploy' while git tracks more than one path for a file of the project store");
    expect((await mcp('reverie_copy', { source: 'cmd.test', dest: 'cmd.copy' })).isError).toBe(true);
    expect(entryFiles()).toEqual(before);
    expect(fs.readFileSync(path.join(storeDir(), '_confirm.json'), 'utf8')).toBe(list);

    fs.rmSync(path.join(proj, 'alt'));
    expect(json(['copy', 'cmd.deploy', 'cmd.copy']).result?.flagged).toEqual(['cmd.copy']);
    asks('cmd.copy');
  }, SLOW_TEST_MS);
});
