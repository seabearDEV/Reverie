// #341 and #305 F126-F128, through the built CLI and MCP server.
//
// A hint names a command for one key: `confirm remove Dep`, `rm Dxp`,
// `set Dxp <value>`. Read as any typed name, that key goes through the
// aliases and loses one trailing colon, so the printed command could act on
// another entry: ungate it (F126), delete or overwrite it (F127). With
// `--exact` the name is the key itself, and the hints print it.
//
// Each case here runs the command a hint prints, as printed, against an
// alias of that name to another entry (`oth`), there before the hint or
// brought in after it, and checks that entry's file, flag and thread byte
// for byte: the command acted on the key it names, or was refused.
//
// Spawns the built dist (assumes `bun run build` has run) with a private
// HOME and RVR_DATA_DIR.

import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { openMcpSession, type McpSession } from './helpers/mcpSession';
import { assertDistHonorsDataDir } from './helpers/spawnGuard';

const CLI = path.resolve('dist/index.js');
/** What the CLI calls itself when run as `bun dist/index.js` (getBinaryName). */
const BIN = path.basename(CLI);

let root: string;
let proj: string;
let dataDir: string;
let session: McpSession | undefined;
const store = () => path.join(proj, '.reverie');
const globalStore = () => path.join(dataDir, 'store');

function env(): NodeJS.ProcessEnv {
  const e: Record<string, string | undefined> = {
    ...process.env, HOME: path.join(root, 'home'), RVR_DATA_DIR: dataDir, RVR_COMMITTER: 'ada@example.com', RVR_AGENT_NAME: 'test-agent', GIT_CONFIG_NOSYSTEM: '1',
  };
  for (const name of ['RVR_NO_PROJECT', 'RVR_PROJECT', 'RVR_PROJECT_DIR', 'RVR_SESSION', 'RVR_OUTPUT', 'XDG_CONFIG_HOME']) delete e[name];
  return e as NodeJS.ProcessEnv;
}

/** Run the CLI; `status` is null when it was still running after 10 s. */
function rvr(args: string[], cwd = proj) {
  const r = spawnSync('bun', [CLI, ...args], { cwd, env: env(), input: '', timeout: 10_000, killSignal: 'SIGKILL' });
  return { stdout: r.stdout.toString(), stderr: r.stderr.toString(), all: r.stdout.toString() + r.stderr.toString(), status: r.status };
}

/** rvr, which must succeed. */
function ok(args: string[], cwd = proj): ReturnType<typeof rvr> {
  const r = rvr(args, cwd);
  expect(r.status, `${args.join(' ')}: ${r.all}`).toBe(0);
  return r;
}

/** Run a printed command in a shell, the CLI's own name standing for the built CLI. */
function sh(cmd: string) {
  const r = spawnSync('sh', ['-c', cmd.replace(new RegExp(`^${BIN.replace('.', '\\.')} `), `bun '${CLI}' `)], { cwd: proj, env: env(), input: '', timeout: 10_000 });
  return { status: r.status, all: r.stdout.toString() + r.stderr.toString() };
}

/** A tool's text blocks, from one server per test. */
async function mcp(tool: string, args: Record<string, unknown> = {}): Promise<string[]> {
  session ??= await openMcpSession({ cwd: proj, env: env() });
  return (await session.call(tool, args)).content.map(t => t.text);
}

/** The commands `text` names in backticks. */
const commands = (text: string) => [...text.matchAll(/`([^`]+)`/g)].map(m => m[1]).filter(c => c.startsWith(`${BIN} `));

/** The `rm`, `set` and `confirm remove` among them: the commands a hint names for a key. */
const keyed = (text: string) => [...new Set(commands(text).filter(c => new RegExp(`^${BIN.replace('.', '\\.')} (rm|set|confirm remove) `).test(c)))];

/** Run each as printed, a value filled in where the hint leaves one to the reader. */
const runAll = (cmds: string[]) => cmds.map(c => sh(c.replace('<value>', 'NEW')));

const flags = (dir: string) => JSON.parse(fs.readFileSync(path.join(dir, '_confirm.json'), 'utf8')) as Record<string, unknown>;
const aliases = (dir: string, map: Record<string, string>) => { fs.writeFileSync(path.join(dir, '_aliases.json'), JSON.stringify(map)); };
const entry = (dir: string, key: string) => path.join(dir, `${key}.json`);
const value = (dir: string, key: string) => (JSON.parse(fs.readFileSync(entry(dir, key), 'utf8')) as { value: unknown }).value;
const thread = (dir: string, key: string): [string, string][] => {
  const replies = path.join(dir, '_replies');
  if (!fs.existsSync(replies)) return [];
  return fs.readdirSync(replies).filter(f => f.startsWith(`${key}@`)).sort().map(f => [f, fs.readFileSync(path.join(replies, f), 'utf8')]);
};

/** The entry `key` in `dir`: its file, its flag and its thread, as they are on disk. */
const snapshot = (dir: string, key: string) => ({
  file: fs.existsSync(entry(dir, key)) ? fs.readFileSync(entry(dir, key), 'utf8') : null,
  flag: flags(dir)[key] ?? null,
  thread: thread(dir, key),
});

type Where = 'project' | 'global';
const G = (where: Where) => (where === 'global' ? ['-G'] : []);
const g = (where: Where) => (where === 'global' ? ' -G' : '');
const dirOf = (where: Where) => (where === 'global' ? globalStore() : store());

/** The entry the alias points at: stored, flagged, with a reply. Returns how it stands. */
function other(where: Where, key = 'oth') {
  ok(['set', ...G(where), key, `echo ${key}`]);
  ok(['confirm', 'set', ...G(where), key]);
  ok(['reply', ...G(where), key, `a note on ${key}`]);
  return snapshot(dirOf(where), key);
}

const SCOPES: Where[] = ['project', 'global'];
/** The alias with the key's name: in the map when the hint is printed, or brought in after it (a merge, a repaired map). */
const WHEN = ['before', 'after'] as const;
const CASES = SCOPES.flatMap(where => WHEN.map(when => [where, when] as const));

beforeAll(() => { assertDistHonorsDataDir(); });

beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'reverie-exact-')));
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

describe('#341: --exact reads the name as the key itself', () => {
  it.each(SCOPES)('rm, in the %s store: the entry of that name, never an alias\'s target', where => {
    const dir = dirOf(where);
    const oth = other(where);
    ok(['set', ...G(where), 'Dxp', 'v']);
    aliases(dir, { Dxp: 'oth', al: 'oth' });
    ok(['rm', '-f', ...G(where), '--exact', 'Dxp']);
    expect(fs.existsSync(entry(dir, 'Dxp'))).toBe(false);
    // A name that is an alias only names no entry: nothing goes.
    const miss = rvr(['rm', '-f', ...G(where), '--exact', 'al']);
    expect(miss.all).toContain("Entry 'al' not found");
    expect(snapshot(dir, 'oth')).toEqual(oth);
    expect(JSON.parse(fs.readFileSync(path.join(dir, '_aliases.json'), 'utf8'))).toEqual({ Dxp: 'oth', al: 'oth' });
  });

  it.each(SCOPES)('set, in the %s store: writes the entry of that name, and no new one under an alias\'s name', where => {
    const dir = dirOf(where);
    const oth = other(where);
    ok(['set', ...G(where), 'Dxp', 'v']);
    aliases(dir, { Dxp: 'oth', al: 'oth' });
    const set = JSON.parse(ok(['--json', 'set', ...G(where), '--exact', 'Dxp', 'NEW']).stdout) as { result: { key: string } };
    expect(set.result.key).toBe('Dxp');
    expect(value(dir, 'Dxp')).toBe('NEW');
    // A pair too: each key is the key itself.
    ok(['set', ...G(where), '--exact', 'Dxp=PAIR']);
    expect(value(dir, 'Dxp')).toBe('PAIR');
    // The store's own refusal stands (#305 L43): no new entry behind an alias.
    const refused = rvr(['set', ...G(where), '--exact', 'al', 'NEW']);
    expect(refused.status, refused.all).toBe(1);
    expect(refused.all).toContain("Refusing to write 'al'");
    expect(fs.existsSync(entry(dir, 'al'))).toBe(false);
    expect(snapshot(dir, 'oth')).toEqual(oth);
  });

  it.each(SCOPES)('confirm remove, in the %s list: the flag of that name, never an alias\'s target\'s', where => {
    const dir = dirOf(where);
    other(where);
    ok(['set', ...G(where), 'dep', 'echo dep']);
    fs.writeFileSync(path.join(dir, '_confirm.json'), JSON.stringify({ Dep: true, oth: true }));
    aliases(dir, { Dep: 'oth' });
    const r = JSON.parse(ok(['--json', 'confirm', 'remove', ...G(where), '--exact', 'Dep']).stdout) as { result: { key: string } };
    expect(r.result.key).toBe('Dep');
    expect(flags(dir)).toEqual({ oth: true });
  });

  it('a trailing colon is part of the key', () => {
    const dir = store();
    const xk = other('project', 'xk');
    fs.writeFileSync(entry(dir, 'xk:'), '{"value": "colon"}');
    fs.writeFileSync(path.join(dir, '_confirm.json'), JSON.stringify({ xk: true, 'xk:': true }));
    ok(['set', '--exact', 'xk:', 'NEW']);
    expect(value(dir, 'xk:')).toBe('NEW');
    ok(['confirm', 'remove', '--exact', 'xk:']);
    expect(flags(dir)).toEqual({ xk: true });
    ok(['rm', '-f', '--exact', 'xk:']);
    expect(fs.existsSync(entry(dir, 'xk:'))).toBe(false);
    expect(snapshot(dir, 'xk')).toEqual(xk);
  });

  it('without it, a name is read as before: through the aliases, a trailing colon dropped', () => {
    const dir = store();
    ok(['set', 'oth', 'v']);
    aliases(dir, { al: 'oth' });
    ok(['set', '-f', 'al', 'ONE']);
    expect(value(dir, 'oth')).toBe('ONE');
    ok(['set', '-f', 'oth:', 'TWO']);
    expect(value(dir, 'oth')).toBe('TWO');
    ok(['rm', '-f', 'al']);
    expect(fs.existsSync(entry(dir, 'oth'))).toBe(false);
  });

  it('rm -a --exact is refused: one names an alias, the other a key', () => {
    ok(['set', 'oth', 'v']);
    aliases(store(), { al: 'oth' });
    const r = rvr(['--json', 'rm', '-a', '--exact', 'al']);
    expect(r.status).toBe(1);
    expect((JSON.parse(r.stdout) as { error: { code: string } }).error.code).toBe('INVALID_INPUT');
    expect(JSON.parse(fs.readFileSync(path.join(store(), '_aliases.json'), 'utf8'))).toEqual({ al: 'oth' });
  });

  // #341's points to settle: set --exact beside set's other ways to name a key.
  it('set --exact with -a, a batch of pairs and --single: each key is the key itself', () => {
    const dir = store();
    ok(['set', 'oth', 'v']);
    aliases(dir, { al: 'oth' });
    // -a: the key is exact, and the alias is made for it as without the flag.
    ok(['set', '--exact', 'new', 'v', '-a', 'nw']);
    expect(JSON.parse(fs.readFileSync(path.join(dir, '_aliases.json'), 'utf8'))).toEqual({ al: 'oth', nw: 'new' });
    // A batch: no pair goes through an alias. The one under an alias's name is refused, the rest are written.
    const batch = rvr(['set', '--exact', 'al=ONE', 'x1=TWO']);
    expect(batch.status).toBe(1);
    expect(batch.all).toContain('Refusing to write \'al\'');
    expect(value(dir, 'oth')).toBe('v');
    expect(fs.existsSync(entry(dir, 'al'))).toBe(false);
    expect(value(dir, 'x1')).toBe('TWO');
    // --single: the whole first argument, `=` and a trailing colon included.
    ok(['set', '--single', '--exact', 'a=b:', 'THREE']);
    expect(value(dir, 'a=b:')).toBe('THREE');
    expect(fs.existsSync(entry(dir, 'a'))).toBe(false);
  });

  // #305 F133: the two other commands a hint names for a key.
  it.each(SCOPES)('get, in the %s store: shows the entry of that name, never an alias\'s target', where => {
    const dir = dirOf(where);
    ok(['set', ...G(where), 'oth', 'OTH value']);
    ok(['set', ...G(where), 'Dxp', 'DXP value']);
    aliases(dir, { Dxp: 'oth' });
    // As any typed name it is the alias, and get says the entry cannot be reached by it.
    const typed = ok(['get', ...G(where), 'Dxp']);
    expect(typed.stdout).toContain('OTH value');
    expect(typed.all).toContain('An alias is looked up before an entry');
    const exact = ok(['get', ...G(where), '--exact', 'Dxp']);
    expect(exact.stdout).toContain('DXP value');
    expect(exact.all).not.toContain('OTH value');
    // No alias stood in front of the name, so nothing is said of one.
    expect(exact.all).not.toContain('alias');
    const json = JSON.parse(ok(['--json', 'get', ...G(where), '--exact', 'Dxp']).stdout) as { result: unknown; warnings?: unknown[] };
    expect(json.result).toEqual({ Dxp: 'DXP value' });
    expect(json.warnings ?? []).toEqual([]);
  });

  it.each(SCOPES)('confirm set, in the %s list: flags the entry of that name, never an alias\'s target', where => {
    const dir = dirOf(where);
    ok(['set', ...G(where), 'oth', 'echo oth']);
    ok(['set', ...G(where), 'Dxp', 'echo dxp']);
    aliases(dir, { Dxp: 'oth' });
    ok(['confirm', 'set', ...G(where), '--exact', 'Dxp']);
    expect(flags(dir)).toEqual({ Dxp: true });
    // Without it the name is the alias, as before.
    ok(['confirm', 'set', ...G(where), 'Dxp']);
    expect(flags(dir)).toEqual({ Dxp: true, oth: true });
  });

  it('get and confirm set: a trailing colon is part of the key', () => {
    const dir = store();
    ok(['set', 'xk', 'echo plain']);
    fs.writeFileSync(entry(dir, 'xk:'), '{"value": "echo colon"}');
    expect(ok(['get', '--exact', 'xk:']).stdout).toContain('echo colon');
    expect(ok(['get', 'xk:']).stdout).toContain('echo plain');
    ok(['confirm', 'set', '--exact', 'xk:']);
    expect(flags(dir)).toEqual({ 'xk:': true });
  });

  it('get --exact with no key is refused: a listing reads no name', () => {
    ok(['set', 'k', 'v']);
    const r = rvr(['--json', 'get', '--exact']);
    expect(r.status).toBe(1);
    expect((JSON.parse(r.stdout) as { error: { code: string } }).error.code).toBe('INVALID_INPUT');
  });

  it('--help names it on set, rm, confirm remove, confirm set and get', () => {
    for (const args of [['set'], ['rm'], ['confirm', 'remove'], ['confirm', 'set'], ['get']]) expect(ok([...args, '--help']).stdout, args.join(' ')).toContain('--exact');
  });
});

describe('#305 F126: the fix for a flag under another spelling clears that flag, and no other entry\'s', () => {
  const gated = (args: string[]) => {
    const r = rvr(['run', ...args]);
    expect(r.status, r.all).not.toBe(0);
    expect(r.all).toContain('requires confirmation');
  };
  const CLEARS = [
    (where: Where) => ['confirm', 'remove', ...G(where), 'dep'],
    (where: Where) => ['set', ...G(where), 'dep', '--no-confirm'],
  ];

  it.each(CASES.flatMap(([where, when]) => CLEARS.map((clear, i) => [where, when, i === 0 ? 'confirm remove' : 'set --no-confirm', clear] as const)))(
    '%s list, an alias with the flag\'s name %s the hint: %s', (where, when, _how, clear) => {
      const dir = dirOf(where);
      ok(['set', ...G(where), 'dep', 'echo dep']);
      ok(['set', ...G(where), 'oth', 'echo oth']);
      // As a clone can ship them: the flag spelled in another case, and an alias of that name.
      fs.writeFileSync(path.join(dir, '_confirm.json'), JSON.stringify({ Dep: true, oth: true }));
      if (when === 'before') aliases(dir, { Dep: 'oth' });
      const named = keyed(rvr(clear(where)).all);
      expect(named).toEqual([`${BIN} confirm remove${g(where)} --exact Dep`]);
      // Brought in since: an alias with the flag's name, and one with the name that was typed.
      if (when === 'after') aliases(dir, { Dep: 'oth', dep: 'oth' });
      runAll(named);
      expect(flags(dir)).toEqual({ oth: true });
      gated([...G(where), 'oth']);
    });

  it.each(SCOPES)('%s alias map in conflict when the hint is printed, repaired with the alias in it', where => {
    const dir = dirOf(where);
    ok(['set', ...G(where), 'dep', 'echo dep']);
    ok(['set', ...G(where), 'oth', 'echo oth']);
    fs.writeFileSync(path.join(dir, '_confirm.json'), JSON.stringify({ Dep: true, oth: true }));
    fs.writeFileSync(path.join(dir, '_aliases.json'), '<<<<<<< ours\n{\n  "mine": "dep"\n}\n=======\n{\n  "Dep": "oth",\n  "dep": "oth"\n}\n>>>>>>> theirs\n');
    const named = keyed(rvr(['confirm', 'remove', ...G(where), 'dep']).all);
    expect(named).toEqual([`${BIN} confirm remove${g(where)} --exact Dep`]);
    aliases(dir, { Dep: 'oth', dep: 'oth', mine: 'dep' });
    runAll(named);
    expect(flags(dir)).toEqual({ oth: true });
    gated([...G(where), 'oth']);
  });

  it('a flag whose name ends in a colon is named so that it, and no other, is removed', () => {
    ok(['set', 'dep', 'echo dep']);
    fs.writeFileSync(entry(store(), 'dep:'), '{"value": "echo colon"}');
    fs.writeFileSync(path.join(store(), '_confirm.json'), JSON.stringify({ 'Dep:': true, dep: true }));
    const named = keyed(rvr(['confirm', 'remove', 'dep::']).all);
    expect(named).toEqual([`${BIN} confirm remove --exact Dep:`]);
    runAll(named);
    expect(flags(store())).toEqual({ dep: true });
  });
});

describe('#305 F126: the flag a removal leaves is cleared under its own name', () => {
  // `rm` leaves the flag (#244) and says how to clear it. The command had no
  // key, and completed with the key it went through the aliases: with an
  // alias of that name made since, which `alias set` accepts once the entry
  // is gone, it cleared the flag of the alias's entry.
  it.each(SCOPES)('rm in the %s store names a confirm remove for that flag, and it clears no other', where => {
    const dir = dirOf(where);
    const oth = other(where);
    ok(['set', ...G(where), 'k', 'echo k']);
    ok(['confirm', 'set', ...G(where), 'k']);
    const named = keyed(ok(['rm', '-f', ...G(where), 'k']).all);
    expect(named).toEqual([`${BIN} confirm remove${g(where)} --exact k`]);
    ok(['alias', 'set', ...G(where), 'k', 'oth']);
    const [clear] = runAll(named);
    expect(clear.status, clear.all).toBe(0);
    expect(flags(dir)).toEqual({ oth: true });
    expect(snapshot(dir, 'oth')).toEqual(oth);
    const run = rvr(['run', ...G(where), 'oth']);
    expect(run.status, run.all).not.toBe(0);
    expect(run.all).toContain('requires confirmation');
  });

  it('several flags left by the removal of a namespace: the command is named once, with --exact', () => {
    for (const k of ['ns.a', 'ns.b']) { ok(['set', k, 'echo x']); ok(['confirm', 'set', k]); }
    const out = ok(['rm', '-f', 'ns']).all;
    expect(out).toContain('listed under \'ns.a\', \'ns.b\' stay');
    expect(commands(out)).toEqual([`${BIN} confirm remove --exact <name>`]);
    ok(['confirm', 'remove', '--exact', 'ns.a']);
    expect(flags(store())).toEqual({ 'ns.b': true });
  });
});

describe('#305 F127: the rm and set a hint names act on the key they name', () => {
  it.each(CASES)('an entry file that is not valid, %s store, an alias of its name %s the hint', (where, when) => {
    const dir = dirOf(where);
    const oth = other(where);
    ok(['set', ...G(where), 'Dxp', 'v']);
    fs.writeFileSync(entry(dir, 'Dxp'), '{"val');
    if (when === 'before') aliases(dir, { Dxp: 'oth' });
    const named = keyed(rvr(['lint', ...G(where)]).all);
    expect(named).toEqual([`${BIN} rm${g(where)} --exact Dxp`]);
    if (when === 'after') aliases(dir, { Dxp: 'oth' });
    runAll(named);
    expect(fs.existsSync(entry(dir, 'Dxp'))).toBe(false);
    expect(snapshot(dir, 'oth')).toEqual(oth);
  });

  it('an entry file that is not valid, whose key ends in a colon: the entry without the colon stays', () => {
    const dir = store();
    const xk = other('project', 'xk');
    fs.writeFileSync(entry(dir, 'xk:'), '{"val');
    const named = keyed(rvr(['lint']).all);
    expect(named).toEqual([`${BIN} rm --exact xk:`]);
    runAll(named);
    expect(fs.existsSync(entry(dir, 'xk:'))).toBe(false);
    expect(snapshot(dir, 'xk')).toEqual(xk);
  });

  it('several files that are not valid: the fix stated once names it too', () => {
    for (const k of ['x1', 'x2']) fs.writeFileSync(entry(store(), k), '{"val');
    expect(rvr(['context']).all).toContain(`\`${BIN} rm --exact <key>\` for an entry`);
  });

  it.each(CASES)('the by-hand way out of a conflict outside a git work tree, %s store, an alias of its name %s the hint', (where, when) => {
    const dir = dirOf(where);
    const oth = other(where);
    ok(['set', ...G(where), 'Dxp', 'v']);
    fs.writeFileSync(entry(dir, 'Dxp'), '<<<<<<< ours\n{"value": "a"}\n=======\n{"value": "b"}\n>>>>>>> theirs\n');
    if (when === 'before') aliases(dir, { Dxp: 'oth' });
    const named = keyed(rvr(['lint', ...G(where)]).all);
    expect(named).toEqual([`${BIN} set${g(where)} --exact Dxp <value>`]);
    if (when === 'after') aliases(dir, { Dxp: 'oth' });
    // As it says: the file deleted by hand, then the set. Behind an alias it is refused, and says so.
    fs.rmSync(entry(dir, 'Dxp'));
    const [set] = runAll(named);
    expect(set.status, set.all).toBe(1);
    expect(set.all).toContain("Refusing to write 'Dxp'");
    expect(fs.existsSync(entry(dir, 'Dxp'))).toBe(false);
    expect(snapshot(dir, 'oth')).toEqual(oth);
    // With the alias out of the way it writes that key.
    aliases(dir, {});
    expect(runAll(named)[0].status).toBe(0);
    expect(value(dir, 'Dxp')).toBe('NEW');
    expect(snapshot(dir, 'oth')).toEqual(oth);
  });

  it.each(CASES)('lint\'s fix for a thread with no entry, %s store, an alias of its name %s the hint', (where, when) => {
    const dir = dirOf(where);
    const oth = other(where);
    ok(['set', ...G(where), 'Dxp', 'v']);
    ok(['reply', ...G(where), 'Dxp', 'left behind']);
    fs.rmSync(entry(dir, 'Dxp'));
    if (when === 'before') aliases(dir, { Dxp: 'oth' });
    const named = keyed(rvr(['lint', ...G(where)]).all);
    expect(named).toEqual([`${BIN} rm${g(where)} --exact Dxp`, `${BIN} set${g(where)} --exact Dxp <value>`]);
    if (when === 'after') aliases(dir, { Dxp: 'oth' });
    // Each on its own, from the same state: the set is refused behind the alias, the rm takes that thread only.
    const [, set] = named;
    expect(runAll([set])[0].all).toContain("Refusing to write 'Dxp'");
    expect(thread(dir, 'Dxp')).toHaveLength(1);
    expect(snapshot(dir, 'oth')).toEqual(oth);
    runAll([named[0]]);
    expect(thread(dir, 'Dxp')).toHaveLength(0);
    expect(snapshot(dir, 'oth')).toEqual(oth);
  });

  it.each(CASES)('lint\'s fix for a key stored as an entry and as a namespace, %s store, an alias of its name %s the hint', (where, when) => {
    const dir = dirOf(where);
    const oth = other(where);
    fs.writeFileSync(entry(dir, 'pair'), '{"value": "x"}');
    fs.writeFileSync(entry(dir, 'pair.sub'), '{"value": "y"}');
    if (when === 'before') aliases(dir, { pair: 'oth' });
    const named = keyed(rvr(['lint', ...G(where)]).all);
    expect(named).toEqual([`${BIN} rm${g(where)} --exact pair`]);
    if (when === 'after') aliases(dir, { pair: 'oth' });
    runAll(named);
    expect(fs.existsSync(entry(dir, 'pair'))).toBe(false);
    expect(fs.existsSync(entry(dir, 'pair.sub'))).toBe(false);
    expect(snapshot(dir, 'oth')).toEqual(oth);
  });

  it('rename\'s refusal of such a pair names the same rm', () => {
    fs.writeFileSync(entry(store(), 'pair'), '{"value": "x"}');
    fs.writeFileSync(entry(store(), 'pair.sub'), '{"value": "y"}');
    expect(keyed(rvr(['rename', 'pair', 'z']).all)).toEqual([`${BIN} rm --exact pair`]);
  });

  it.each(WHEN)('a modify/delete conflict: lint and resolve name an rm of that key, an alias of its name %s the hint', when => {
    const dir = store();
    const git = (...args: string[]) => spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { cwd: proj, env: env() });
    const oth = other('project');
    ok(['set', 'Dxp', 'v']);
    git('init', '-q', '-b', 'main');
    git('add', '-A');
    git('commit', '-qm', 'base');
    git('checkout', '-qb', 'theirs');
    ok(['set', '-f', 'Dxp', 'changed']);
    git('commit', '-qam', 'theirs');
    git('checkout', '-q', 'main');
    git('rm', '-q', '.reverie/Dxp.json');
    git('commit', '-qm', 'ours');
    expect(git('merge', 'theirs').status).toBe(1);
    if (when === 'before') aliases(dir, { Dxp: 'oth' });
    const named = keyed(rvr(['lint']).all);
    expect(named).toEqual([`${BIN} rm --exact Dxp`]);
    expect(keyed(rvr(['resolve', 'Dxp']).all)).toEqual(named);
    if (when === 'after') aliases(dir, { Dxp: 'oth' });
    runAll(named);
    expect(fs.existsSync(entry(dir, 'Dxp'))).toBe(false);
    expect(snapshot(dir, 'oth')).toEqual(oth);
  }, 30_000);

  it.each(SCOPES)('the fold a thread is due for, %s store: the set rewrites that entry and folds its replies only', where => {
    const dir = dirOf(where);
    const oth = other(where);
    ok(['set', ...G(where), 'Dxp', 'v']);
    for (let i = 0; i < 5; i++) ok(['reply', ...G(where), 'Dxp', `reply ${i}`]);
    const named = keyed(rvr(['get', ...G(where), 'Dxp']).all);
    expect(named).toEqual([`${BIN} set${g(where)} --exact Dxp <value> --fold`]);
    // Since then a merge brought in an alias of that name.
    aliases(dir, { Dxp: 'oth' });
    const [set] = runAll(named);
    expect(set.status, set.all).toBe(0);
    expect(value(dir, 'Dxp')).toBe('NEW');
    expect(thread(dir, 'Dxp')).toHaveLength(0);
    expect(snapshot(dir, 'oth')).toEqual(oth);
  }, 30_000);

  // The recipe `stale` prints reads a listed key and rewrites it: both steps
  // carry --exact (#305 F133), so both name that entry. With --exact on the
  // set alone, an alias of a listed key's name made `get` show the alias's
  // entry while the set rewrote the listed one and folded replies the reader
  // never saw; with it on neither, both steps acted on the alias's entry.
  it('stale\'s recipe reads and rewrites the listed entry, also where an alias has its name', () => {
    const dir = store();
    ok(['set', 'arch.k', 'K value']);
    for (let i = 0; i < 5; i++) ok(['reply', 'arch.k', `k reply ${i}`]);
    ok(['set', 'arch.oth', 'OTH value']);
    ok(['reply', 'arch.oth', 'oth reply']);
    aliases(dir, { 'arch.k': 'arch.oth' });
    const oth = { file: fs.readFileSync(entry(dir, 'arch.oth'), 'utf8'), thread: thread(dir, 'arch.oth') };
    const recipe = commands(rvr(['stale']).all);
    expect(recipe).toEqual([`${BIN} get --exact <key>`, `${BIN} set --exact <key> <value> --fold`]);
    const [get, set] = recipe.map(c => sh(c.replace('<key>', 'arch.k').replace('<value>', 'NEW')));
    // What `get` showed is the listed entry, and it is what the set rewrote and folded.
    expect(get.all).toContain('K value');
    expect(get.all).toContain('k reply 4');
    expect(get.all).not.toContain('OTH value');
    expect(get.all).not.toContain('oth reply');
    expect(set.status, set.all).toBe(0);
    expect(value(dir, 'arch.k')).toBe('NEW');
    expect(thread(dir, 'arch.k')).toHaveLength(0);
    // The alias's entry and its reply are as they were.
    expect(fs.readFileSync(entry(dir, 'arch.oth'), 'utf8')).toBe(oth.file);
    expect(thread(dir, 'arch.oth')).toEqual(oth.thread);
  }, 30_000);

  it('the fold note `get` prints names the entry it showed, reached through an alias or not', () => {
    ok(['set', 'e.due', 'v']);
    for (let i = 0; i < 5; i++) ok(['reply', 'e.due', `reply ${i}`]);
    aliases(store(), { al: 'e.due' });
    for (const name of ['al', 'e.due']) expect(keyed(rvr(['get', name]).all), name).toEqual([`${BIN} set --exact e.due <value> --fold`]);
  }, 30_000);

  it('a new store\'s _README.md names rm with --exact for a file that is not valid', () => {
    ok(['set', 'k', 'v']);   // the store's first write puts it there
    const readme = fs.readFileSync(path.join(store(), '_README.md'), 'utf8');
    expect(readme).toContain('`rvr rm --exact <key>` for an entry');
    expect(readme).toContain('`rvr set --exact`');
  });

  it('over MCP the same hints name the same commands', async () => {
    ok(['set', 'Dxp', 'v']);
    fs.writeFileSync(entry(store(), 'Dxp'), '{"val');
    const text = (await mcp('reverie_get', { key: 'Dxp' })).join('\n');
    expect(keyed(text)).toEqual([`${BIN} rm --exact Dxp`]);
  });
});

describe('#305 F133: the confirm set and get a hint names act on the key they name', () => {
  /** The `confirm set` and `get` among the commands `text` names. */
  const named = (text: string, verb: string) => [...new Set(commands(text).filter(c => c.startsWith(`${BIN} ${verb} `)))];

  it.each(WHEN)('a flag kept in the project\'s list while the global list cannot be read, an alias of its name %s the hint', when => {
    const dir = globalStore();
    const list = path.join(dir, '_confirm.json');
    // Stored only in the global store, so its flag belongs in the global list (#256).
    ok(['set', '-G', 'Dxp', 'echo dxp']);
    ok(['set', '-G', 'oth', 'echo oth']);
    fs.writeFileSync(list, '{"x": ');
    if (when === 'before') aliases(dir, { Dxp: 'oth' });
    const kept = ok(['confirm', 'set', '--exact', 'Dxp']);
    expect(flags(store())).toEqual({ Dxp: true });
    const cmds = named(kept.all, 'confirm set');
    expect(cmds).toEqual([`${BIN} confirm set -G --exact Dxp`]);
    // The list is repaired, and the command run as printed.
    fs.writeFileSync(list, '{}');
    if (when === 'after') aliases(dir, { Dxp: 'oth' });
    const [set] = runAll(cmds);
    expect(set.status, set.all).toBe(0);
    // The key the note was about is listed there, and the alias's entry is not flagged in its place.
    expect(flags(dir)).toEqual({ Dxp: true });
  }, 30_000);

  it.each(WHEN)('resolve --keep: the get it names shows the entry it kept and the note beside it, an alias of its name %s the hint', when => {
    const dir = store();
    const git = (...args: string[]) => spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { cwd: proj, env: env() });
    ok(['set', 'oth', 'OTH value']);
    ok(['set', 'Dxp', 'base']);
    git('init', '-q', '-b', 'main');
    git('add', '-A');
    git('commit', '-qm', 'base');
    git('checkout', '-qb', 'theirs');
    ok(['set', '-f', 'Dxp', 'THEIR value']);
    git('commit', '-qam', 'theirs');
    git('checkout', '-q', 'main');
    ok(['set', '-f', 'Dxp', 'OUR value']);
    git('commit', '-qam', 'ours');
    expect(git('merge', 'theirs').status).toBe(1);
    if (when === 'before') aliases(dir, { Dxp: 'oth' });
    const kept = ok(['resolve', 'Dxp', '--keep', 'ours']);
    const cmds = named(kept.all, 'get');
    expect(cmds).toEqual([`${BIN} get --exact Dxp`]);
    if (when === 'after') aliases(dir, { Dxp: 'oth' });
    const [get] = runAll(cmds);
    expect(get.status, get.all).toBe(0);
    expect(get.all).toContain('OUR value');
    expect(get.all).toContain('THEIR value');
    expect(get.all).not.toContain('OTH value');
  }, 30_000);
});

describe('#305 F128: a confirmation list holding anything but true is not read as a list, and every run asks', () => {
  const marker = () => path.join(root, 'ran');
  const asks = (args: string[]) => {
    const r = rvr(['run', ...args]);
    expect(r.status, r.all).toBe(1);
    expect(r.all).toContain('requires confirmation');
    expect(fs.existsSync(marker())).toBe(false);
  };

  it.each(SCOPES)('a `data export confirm` file in the place of the %s list: the entry it flagged still asks', where => {
    const dir = dirOf(where);
    ok(['set', ...G(where), 'k', `touch ${marker()}`]);
    ok(['confirm', 'set', ...G(where), 'k']);
    const file = path.join(root, 'exported.json');
    ok(['data', 'export', 'confirm', ...G(where), '-o', file]);
    fs.copyFileSync(file, path.join(dir, '_confirm.json'));
    asks([...G(where), 'k']);
    const read = rvr(['get', ...G(where), 'k']);
    expect(read.stderr).toContain('_confirm.json is not a valid store file');
    expect(read.stderr).toContain('every entry is treated as requiring confirmation');
    expect(rvr(['lint', ...G(where)]).status).toBe(1);
  });

  it.each([[false], ['yes'], [1], [null], ['true'], [{ on: true }], [[true]]])('a value %j beside a flag: every run asks, and no command that sets or clears a flag rewrites the list', v => {
    ok(['set', 'k', `touch ${marker()}`]);
    ok(['set', 'u', `touch ${marker()}`]);
    const list = path.join(store(), '_confirm.json');
    const bytes = JSON.stringify({ k: true, off: v });
    fs.writeFileSync(list, bytes);
    asks(['k']);
    asks(['u']);
    for (const args of [['confirm', 'set', 'u'], ['confirm', 'remove', 'k'], ['set', 'k', '--no-confirm'], ['set', 'n', 'v', '--confirm']]) {
      const r = JSON.parse(rvr(['--json', ...args]).stdout) as { ok: boolean; error?: { code: string } };
      expect(r.ok, args.join(' ')).toBe(false);
      expect(r.error?.code, args.join(' ')).toBe('STORE_UNREADABLE');
    }
    expect(fs.readFileSync(list, 'utf8')).toBe(bytes);
  });

  it('the global list read in a project: a value that is not true there makes the project\'s runs ask too', () => {
    ok(['set', 'u', `touch ${marker()}`]);
    ok(['set', '-G', 'g', 'echo g']);
    fs.writeFileSync(path.join(globalStore(), '_confirm.json'), JSON.stringify({ g: 'yes' }));
    asks(['u']);
  });

  it('a list of true values, and an empty one, read as before', () => {
    ok(['set', 'k', 'echo k']);
    ok(['set', 'u', 'echo u']);
    const list = path.join(store(), '_confirm.json');
    fs.writeFileSync(list, JSON.stringify({ k: true }));
    expect(ok(['run', 'u']).stdout).toContain('u');
    expect(rvr(['run', 'k']).status).toBe(1);
    fs.writeFileSync(list, '{}');
    ok(['run', 'k']);
    ok(['confirm', 'set', 'u']);
    expect(flags(store())).toEqual({ u: true });
  });

  it('over MCP: reverie_run asks for every entry, and the front page names the file', async () => {
    ok(['set', 'u', `touch ${marker()}`]);
    fs.writeFileSync(path.join(store(), '_confirm.json'), JSON.stringify({ off: false }));
    const run = (await mcp('reverie_run', { key: 'u' })).join('\n');
    expect(run).toContain('confirm_token');
    expect(fs.existsSync(marker())).toBe(false);
    expect((await mcp('reverie_context')).join('\n')).toContain('_confirm.json is not a valid store file');
  });
});
