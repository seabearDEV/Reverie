// #305 F83: F70's class where a name is printed, not stored. An alias whose
// target holds a control character is kept (dropped, its name would reach
// the entry or global alias of that name), and its target printed raw in
// `alias list`, `get -a`, `find`, `get <alias>`'s not-found line and the
// alias-over-entry warning (get, context, lint, MCP); a typed name printed
// raw in the copy and rename refusals (an invalid destination, a source not
// found) and the not-found lines of get, run and rm; `data reset` printed a directory's path raw. Raw, such a name
// prints lines and terminal escapes of its own. Now each is spelled as bash
// and zsh read it, `$'…'`, as lint spells one; JSON output keeps the name
// as it is (JSON escapes it).
//
// Through the built CLI and MCP server (assumes `bun run build` has run).

import { spawnSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { hasControlCharacter } from '../utils/keyCollision';
import { MCP_HINTS, estimateBootstrapOverheadBytes } from '../commands/context';
import { assertDistHonorsDataDir } from './helpers/spawnGuard';
import { openMcpSession, type McpSession } from './helpers/mcpSession';

const CLI = path.resolve('dist/index.js');
const SLOW_TEST_MS = 60_000;
const ch = (code: number) => String.fromCharCode(code);
const NL = ch(10);
const ESC = ch(27);
/** An alias target that prints a line of its own. */
const FORGED = `x${NL}fake.line`;
const FORGED_SPELLED = "$'x\\x0afake.line'";
/** An alias target that is a terminal escape. */
const ESCAPED = `x.b${ESC}[2J`;
const ESCAPED_SPELLED = "$'x.b\\x1b[2J'";
/** A name typed. */
const TYPED = `typed${ESC}]0;t${ch(7)}`;
const TYPED_SPELLED = "$'typed\\x1b]0;t\\x07'";

/** The control characters in `s`, line breaks aside. */
function rawControls(s: string): string[] {
  return [...s].filter(c => c !== NL && hasControlCharacter(c));
}

let root: string;
let home: string;
let dataDir: string;
let proj: string;
let session: McpSession | undefined;

function env(color = false): NodeJS.ProcessEnv {
  const e: Record<string, string | undefined> = { ...process.env, HOME: home, RVR_DATA_DIR: dataDir };
  for (const name of ['RVR_NO_PROJECT', 'RVR_PROJECT', 'RVR_PROJECT_DIR', 'RVR_SESSION', 'RVR_OUTPUT', 'NO_COLOR', 'FORCE_COLOR', 'VISUAL']) delete e[name];
  e.EDITOR = 'true';   // `edit` reaches its lookup
  if (color) e.FORCE_COLOR = '1';
  else e.NO_COLOR = '1';
  return e as NodeJS.ProcessEnv;
}
function rvr(args: string[], color = false) {
  const r = spawnSync('bun', [CLI, ...args], { cwd: proj, env: env(color), input: '' });
  return { stdout: r.stdout.toString(), stderr: r.stderr.toString(), status: r.status };
}
function json(args: string[]): { ok: boolean; result?: unknown; error?: { code: string; message: string }; warnings?: { code: string; message: string }[] } {
  return JSON.parse(rvr([...args, '--json']).stdout) as { ok: boolean; result?: unknown; error?: { code: string; message: string }; warnings?: { code: string; message: string }[] };
}
const storeDir = () => path.join(proj, '.reverie');

beforeAll(() => { assertDistHonorsDataDir(); });
beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'reverie-printed-names-')));
  home = path.join(root, 'home');
  dataDir = path.join(root, 'data');
  proj = path.join(root, 'proj');
  for (const d of [home, dataDir, storeDir()]) fs.mkdirSync(d, { recursive: true });
  for (const [k, v] of [['src', 'v'], ['commands.x', 'echo hi']]) expect(rvr(['set', k, v]).status).toBe(0);
  // As a clone ships it: `src` an alias in front of the entry `src`.
  fs.writeFileSync(path.join(storeDir(), '_aliases.json'), JSON.stringify({ src: FORGED, t: ESCAPED }));
});
afterEach(() => {
  session?.close();
  session = undefined;
  fs.rmSync(root, { recursive: true, force: true });
});

describe('a name holding a control character is spelled where it is printed (#305 F83)', () => {
  it('alias targets: alias list, get -a, find', () => {
    for (const args of [['alias', 'list'], ['get', '-a'], ['find', 'x']]) {
      const r = rvr(args);
      expect(r.status, args.join(' ')).toBe(0);
      expect(rawControls(r.stdout + r.stderr), args.join(' ')).toEqual([]);
      expect(r.stdout, args.join(' ')).toContain(FORGED_SPELLED);
      expect(r.stdout, args.join(' ')).toContain(ESCAPED_SPELLED);
    }
    expect(rvr(['alias', 'list']).stdout).toBe(`src -> ${FORGED_SPELLED}\nt -> ${ESCAPED_SPELLED}\n`);
    // -p as it was: the target itself.
    expect(rvr(['get', '-a', '-p']).stdout).toBe(`src: ${FORGED}\nt: ${ESCAPED}\n`);
    // JSON as it was: the target itself.
    expect(json(['alias', 'list']).result).toEqual({ aliases: { src: FORGED, t: ESCAPED } });
  }, SLOW_TEST_MS);

  it('spelled before it is coloured: the only escapes left are the colours', () => {
    const r = rvr(['alias', 'list'], true);
    expect(r.stdout).toMatch(/\x1b\[3\dm/);   // coloured
    expect(r.stdout).toContain(ESCAPED_SPELLED);
    expect(r.stdout.replace(/\x1b\[[0-9;]*m/g, '')).toBe(`src -> ${FORGED_SPELLED}\nt -> ${ESCAPED_SPELLED}\n`);
  }, SLOW_TEST_MS);

  it("get <alias>: the not-found line and the alias-over-entry warning; --json keeps the name", () => {
    const t = rvr(['get', 't']);
    expect(t.status).toBe(1);
    expect(t.stderr).toContain(`Entry ${ESCAPED_SPELLED} not found.`);
    expect(rawControls(t.stdout + t.stderr)).toEqual([]);

    const src = rvr(['get', 'src']);
    expect(src.status).toBe(1);
    expect(rawControls(src.stdout + src.stderr)).toEqual([]);
    expect(src.stderr).toContain(`'src' is a project alias (-> ${FORGED_SPELLED}) and also names an entry in the project store. `
      + `An alias is looked up before an entry, so 'src' means ${FORGED_SPELLED}, and that entry cannot be reached by this name.`);
    expect(src.stderr).toContain(`Entry ${FORGED_SPELLED} not found.`);

    const j = json(['get', 'src']);
    expect(j.error).toEqual({ code: 'NOT_FOUND', message: `Entry '${FORGED}' not found` });
    expect(j.warnings?.find(w => w.code === 'ALIAS_OVER_ENTRY')?.message).toContain(`(-> ${FORGED}) and also names`);
  }, SLOW_TEST_MS);

  it('the alias-over-entry warning in context and lint', () => {
    // The warning; the page's own alias section is below (#305 F83).
    const warning = rvr(['context']).stdout.split(NL).find(l => l.startsWith('warning: '));
    expect(warning).toContain(`'src' is a project alias (-> ${FORGED_SPELLED})`);
    expect(rawControls(warning ?? '')).toEqual([]);

    const lint = rvr(['lint']);
    expect(lint.status).toBe(1);
    expect(lint.stdout).toContain(`the project alias 'src' (-> ${FORGED_SPELLED}) over the project entry 'src'`);
    expect(lint.stdout).toContain(`An alias is looked up before an entry, so 'src' means ${FORGED_SPELLED}.`);
    expect(rawControls(lint.stdout + lint.stderr)).toEqual([]);
    expect(json(['lint']).error?.message).toContain(`(-> ${FORGED}) over the project entry 'src'`);
  }, SLOW_TEST_MS);

  it('typed names: the copy and rename refusals, the not-found lines of get, run and rm; --json keeps the name', () => {
    expect(rvr(['set', 'commands.c', `commands.x ${TYPED}`]).status).toBe(0);
    const rows: [string[], string][] = [
      [['copy', 'commands.x', TYPED, '--force'], `Cannot copy 'commands.x' to ${TYPED_SPELLED}: that is not a valid key.`],
      [['rename', 'commands.x', TYPED], `Cannot rename 'commands.x' to ${TYPED_SPELLED}: that is not a valid key.`],
      [['get', TYPED], `Entry ${TYPED_SPELLED} not found.`],
      [['run', TYPED], `Entry ${TYPED_SPELLED} not found.`],
      [['rm', TYPED, '--force'], `Entry ${TYPED_SPELLED} not found.`],
      [['copy', TYPED, 'c.new'], `Entry ${TYPED_SPELLED} not found.`],
      [['rename', TYPED, 'r.new'], `Entry ${TYPED_SPELLED} not found.`],
      [['run', '--chain', '--dry', TYPED], `Entry ${TYPED_SPELLED} not found.`],
      [['run', '--chain', '--dry', 'commands.c'], `Entry ${TYPED_SPELLED} not found.`],   // a chain's member
    ];
    for (const [args, line] of rows) {
      const r = rvr(args);
      expect(r.stdout + r.stderr, args[0]).toContain(line);
      expect(rawControls(r.stdout + r.stderr), args[0]).toEqual([]);
    }
    expect(json(['copy', 'commands.x', TYPED, '--force']).error?.message).toBe(`Cannot copy 'commands.x' to '${TYPED}': that is not a valid key.`);
    expect(json(['run', TYPED]).error?.message).toBe(`Entry '${TYPED}' not found.`);
    expect(json(['rename', TYPED, 'r.new']).error?.message).toBe(`Entry '${TYPED}' not found.`);
    expect(json(['rm', TYPED, '--force']).warnings?.[0]?.message).toBe(`Entry '${TYPED}' not found.`);
    // An ordinary name reads as it did.
    expect(rvr(['get', 'no.such']).stderr).toContain("Entry 'no.such' not found.");
  }, SLOW_TEST_MS);

  it("data reset names a directory left in an entry's place, spelled", () => {
    const dir = `d${ESC}[2Jdir`;
    fs.mkdirSync(path.join(storeDir(), `${dir}.json`));
    const r = rvr(['data', 'reset', 'entries', '--force']);
    expect(r.status).toBe(0);
    expect(r.stdout + r.stderr).toContain("$'.reverie/d\\x1b[2Jdir.json' was left: it is a directory in an entry's place");
    expect(rawControls(r.stdout + r.stderr)).toEqual([]);
  }, SLOW_TEST_MS);

  it('over MCP: alias listings, find, the not-found lines, the refusals, the warning and reset', async () => {
    expect(rvr(['set', 'commands.c', `commands.x ${TYPED}`]).status).toBe(0);
    session = await openMcpSession({ cwd: proj, env: env() });
    const text = async (tool: string, args: Record<string, unknown>) => (await session!.call(tool, args)).content.map(c => c.text).join(NL);
    const rows: [string, Record<string, unknown>, string][] = [
      ['reverie_alias_list', {}, `t -> ${ESCAPED_SPELLED}`],
      ['reverie_get', { aliases_only: true }, `src -> ${FORGED_SPELLED}`],
      ['reverie_find', { query: 'x.b' }, `[alias] t -> ${ESCAPED_SPELLED}`],   // not commands.c, a value
      ['reverie_get', { key: 'src' }, `'src' is a project alias (-> ${FORGED_SPELLED})`],
      ['reverie_get', { key: TYPED }, `Key ${TYPED_SPELLED} not found.`],
      ['reverie_run', { key: TYPED }, `Key ${TYPED_SPELLED} not found.`],
      ['reverie_run', { key: 'commands.c', chain: true, dry: true }, `Chain key ${TYPED_SPELLED} not found.`],
      ['reverie_remove', { key: TYPED }, `Key ${TYPED_SPELLED} not found.`],
      ['reverie_copy', { source: 'commands.x', dest: TYPED }, `Cannot copy 'commands.x' to ${TYPED_SPELLED}: that is not a valid key.`],
      ['reverie_rename', { oldKey: 'commands.x', newKey: TYPED }, `Cannot rename 'commands.x' to ${TYPED_SPELLED}: that is not a valid key.`],
      ['reverie_copy', { source: TYPED, dest: 'c.new' }, `Key ${TYPED_SPELLED} not found.`],
      ['reverie_rename', { oldKey: TYPED, newKey: 'r.new' }, `Key ${TYPED_SPELLED} not found.`],
    ];
    for (const [tool, args, line] of rows) {
      const out = await text(tool, args);
      expect(out, tool).toContain(line);
      expect(rawControls(out), tool).toEqual([]);
    }
    fs.mkdirSync(path.join(storeDir(), `d${ESC}[2Jdir.json`));
    const reset = await text('reverie_reset', { type: 'entries' });
    // The path in full, as reverie_reset gives it.
    expect(reset).toContain(`warning: $'${path.join(storeDir(), 'd')}\\x1b[2Jdir.json' was left: it is a directory in an entry's place`);
    expect(rawControls(reset)).toEqual([]);
  }, SLOW_TEST_MS);
});

// #305 F83: the context page's own alias section, `--plain` included, and
// the size budget, which counts the page as it prints.
describe("the context page's aliases (#305 F83)", () => {
  const stripColour = (s: string) => s.replace(/\x1b\[[0-9;]*m/g, '');
  const aliasSection = (out: string) => out.slice(out.indexOf('Aliases:')).split(NL).slice(0, 3).join(NL);
  const SECTION = `Aliases:\n  src -> ${FORGED_SPELLED}\n  t -> ${ESCAPED_SPELLED}`;

  it('rvr context, --plain and coloured: spelled; --json keeps the target', () => {
    const plain = rvr(['context', '--plain']);
    expect(plain.status).toBe(0);
    expect(aliasSection(plain.stdout)).toBe(SECTION);
    expect(rawControls(plain.stdout + plain.stderr)).toEqual([]);

    const coloured = rvr(['context'], true);
    expect(coloured.stdout).toMatch(/\x1b\[3\dm/);   // coloured
    expect(aliasSection(stripColour(coloured.stdout))).toBe(SECTION);
    expect(rawControls(stripColour(coloured.stdout + coloured.stderr))).toEqual([]);

    expect((json(['context']).result as { aliases: unknown }).aliases).toEqual({ src: FORGED, t: ESCAPED });
  }, SLOW_TEST_MS);

  it('the budget counts the spelled line', () => {
    const counted = estimateBootstrapOverheadBytes(undefined, { t: ESCAPED }, 'full', 0, MCP_HINTS);
    expect(counted).toBe(Buffer.byteLength(`\nAliases:\n  t -> ${ESCAPED_SPELLED}\n`, 'utf8'));
  });

  it('reverie_context: spelled', async () => {
    session = await openMcpSession({ cwd: proj, env: env() });
    const out = (await session.call('reverie_context', {})).content.map(c => c.text).join(NL);
    expect(aliasSection(out)).toBe(SECTION);
    expect(rawControls(out)).toEqual([]);
  }, SLOW_TEST_MS);

  it('an alias name holding one never reaches the page: it is dropped at load (#305 F70)', () => {
    fs.writeFileSync(path.join(storeDir(), '_aliases.json'), JSON.stringify({ [`n${ESC}ame`]: 'commands.x', t: ESCAPED }));
    const out = rvr(['context', '--plain']).stdout;
    expect(aliasSection(out)).toBe(`Aliases:\n  t -> ${ESCAPED_SPELLED}\n`);
    expect(out).not.toContain('ame -> commands.x');
  }, SLOW_TEST_MS);
});

// #305 F83: the rest of F83's class. A typed name in the alias commands'
// "Alias '<name>' not found.", the not-found lines of confirm, edit and
// reply; an alias target in the global-alias refusals and notes and in
// the refusal to write an entry under an alias's name.
describe("the rest of F83's class (#305 F83)", () => {
  it('typed names: the alias commands, confirm, edit and reply; --json keeps the name', () => {
    const rows: [string[], string][] = [
      [['rm', '-a', TYPED], `Alias ${TYPED_SPELLED} not found.`],
      [['alias', 'remove', TYPED], `Alias ${TYPED_SPELLED} not found.`],
      [['alias', 'rename', TYPED, 'al.x'], `Alias ${TYPED_SPELLED} not found.`],
      [['confirm', 'set', TYPED], `Entry ${TYPED_SPELLED} not found. Cannot update confirm on a non-existent entry.`],
      [['edit', TYPED], `Entry ${TYPED_SPELLED} not found.`],
      [['reply', TYPED, 'hello'], `Entry ${TYPED_SPELLED} not found. A reply goes to an existing entry: write the entry first.`],
    ];
    for (const [args, line] of rows) {
      const r = rvr(args);
      expect(r.status, args.join(' ')).toBe(1);
      expect(r.stdout + r.stderr, args.join(' ')).toContain(line);
      expect(rawControls(r.stdout + r.stderr), args.join(' ')).toEqual([]);
    }
    expect(json(['alias', 'remove', TYPED]).error?.message).toBe(`Alias '${TYPED}' not found.`);
    expect(json(['reply', TYPED, 'hello']).error?.message).toBe(`Entry '${TYPED}' not found. A reply goes to an existing entry: write the entry first.`);
  }, SLOW_TEST_MS);

  it('alias targets: the global-alias refusals and notes, and the refusal to write under an alias name', () => {
    expect(rvr(['set', '-G', 'g.x', 'v']).status).toBe(0);
    expect(rvr(['set', 'commands.w', 'v']).status).toBe(0);
    // Before the global map names `t`: with -G, a global alias `t` would be followed.
    const under = rvr(['set', '-G', 't', 'v']);
    expect(under.stderr).toContain(`Refusing to write 't': it is the name of the project alias 't' (-> ${ESCAPED_SPELLED}), and an alias is looked up before an entry`);
    expect(rawControls(under.stdout + under.stderr)).toEqual([]);
    // The global aliases, as a store shared between machines may hold them.
    fs.writeFileSync(path.join(dataDir, 'store', '_aliases.json'), JSON.stringify({ ga: FORGED, t: 'commands.x', src: 'commands.w' }));
    const rows: [string[], string][] = [
      [['alias', 'remove', 'ga'], `Alias 'ga' is a global alias (-> ${FORGED_SPELLED}), not one of this project's, so nothing was removed.`],
      [['alias', 'rename', 'ga', 'al.y'], `Alias 'ga' is a global alias (-> ${FORGED_SPELLED}), not one of this project's, so nothing was renamed.`],
      [['rm', 'commands.w', '--force'], `The global alias 'src' still points at 'commands.w'. In this project the project's alias 'src' (-> ${FORGED_SPELLED}) is read instead`],
      [['rename', 'commands.x', 'commands.y'], `The global alias 't' still points at 'commands.x'. In this project the project's alias 't' (-> ${ESCAPED_SPELLED}) is read instead`],
    ];
    for (const [args, line] of rows) {
      const r = rvr(args);
      expect(r.stdout + r.stderr, args.join(' ')).toContain(line);
      expect(rawControls(r.stdout + r.stderr), args.join(' ')).toEqual([]);
    }
  }, SLOW_TEST_MS);

  it('over MCP: the alias removals and rename, reply, and the global-alias refusal', async () => {
    expect(rvr(['set', '-G', 'g.x', 'v']).status).toBe(0);
    fs.writeFileSync(path.join(dataDir, 'store', '_aliases.json'), JSON.stringify({ ga: FORGED }));
    session = await openMcpSession({ cwd: proj, env: env() });
    const rows: [string, Record<string, unknown>, string][] = [
      ['reverie_remove', { key: TYPED, is_alias: true }, `Alias ${TYPED_SPELLED} not found.`],
      ['reverie_alias_remove', { alias: TYPED }, `Alias ${TYPED_SPELLED} not found.`],
      ['reverie_rename', { oldKey: TYPED, newKey: 'al.x', is_alias: true }, `Alias ${TYPED_SPELLED} not found.`],
      ['reverie_reply', { key: TYPED, text: 'hello' }, `Entry ${TYPED_SPELLED} not found.`],
      ['reverie_alias_remove', { alias: 'ga' }, `Alias 'ga' is a global alias (-> ${FORGED_SPELLED})`],
    ];
    for (const [tool, args, line] of rows) {
      const out = (await session.call(tool, args)).content.map(c => c.text).join(NL);
      expect(out, tool).toContain(line);
      expect(rawControls(out), tool).toEqual([]);
    }
  }, SLOW_TEST_MS);
});

// #305 F83: `confirm remove <alias>` names the alias's target, and so does
// the note that the key may still be gated.
describe('confirm remove names an alias target spelled (#305 F83)', () => {
  it('"did not require confirmation"; --json keeps the target', () => {
    const r = rvr(['confirm', 'remove', 'src']);
    expect(r.status).toBe(0);
    expect(r.stdout).toBe(`${FORGED_SPELLED} did not require confirmation: no flag is listed for it.\n`);
    expect(rawControls(r.stdout + r.stderr)).toEqual([]);
    expect((json(['confirm', 'remove', 'src']).result as { key: string }).key).toBe(FORGED);
  }, SLOW_TEST_MS);

  it('the note that a list that cannot be read may still gate it', () => {
    expect(rvr(['set', '-G', 'g.x', 'v']).status).toBe(0);
    fs.writeFileSync(path.join(dataDir, 'store', '_confirm.json'), '{broken');
    const r = rvr(['confirm', 'remove', 't']);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain(`${ESCAPED_SPELLED} may still require confirmation: the global store's confirmation list cannot be read`);
    expect(rawControls(r.stdout + r.stderr)).toEqual([]);
    expect(json(['confirm', 'remove', 't']).error?.message).toContain(`'${ESCAPED}' may still require confirmation`);
  }, SLOW_TEST_MS);
});

// #305 F107: a reference name is taken from a stored value, which a clone
// ships, and the messages about one printed it raw: the warning that
// `${name}` reaches no key, and run's "Interpolation failed" and "Exec
// interpolation failed". Spelled as F83 spells a name; `--json` raw.
describe('a reference name from a stored value is spelled (#305 F107)', () => {
  const SOH = ch(1);
  const REF = `zz${ESC}[2Jboo`;
  const REF_SPELLED = "$'${zz\\x1b[2Jboo}'";
  const ESCAPED_REF_SPELLED = "$'\\x5c${zz\\x1b[2Jboo}'";
  const lineWith = (out: string, text: string) => out.split(NL).find(l => l.includes(text)) ?? '';

  beforeEach(() => {
    expect(rvr(['set', 'k.v', `\${${REF}}`]).status).toBe(0);
    expect(rvr(['set', 'cmd.r', `echo $(cmd.x${SOH})`]).status).toBe(0);
    expect(rvr(['set', 'cmd.s', `echo \${miss${ESC}}`]).status).toBe(0);
  });

  it("the unresolved-reference warning, from set and get; --json keeps the name", () => {
    const warning = `'k.v' refers to ${REF_SPELLED}, which is not a stored key. Its value is returned as written. `
      + `If that is literal text, store it escaped: ${ESCAPED_REF_SPELLED}.`;
    const set = rvr(['set', 'k.v', `\${${REF}}`]);
    expect(set.stdout + set.stderr).toContain(warning);
    expect(rawControls(set.stdout + set.stderr)).toEqual([]);
    const get = rvr(['get', 'k.v']);
    expect(lineWith(get.stdout + get.stderr, 'refers to')).toBe(`warning: ${warning}`);
    expect(json(['get', 'k.v']).warnings?.[0]?.message).toContain(`refers to \${${REF}}, which`);
  }, SLOW_TEST_MS);

  it('lint lists it spelled; --json keeps the name', () => {
    const lint = rvr(['lint']);
    const line = lineWith(lint.stdout, "'k.v' refers to");
    expect(line).toContain(`'k.v' refers to ${REF_SPELLED}, which is not a stored key.`);
    expect(rawControls(line)).toEqual([]);
    expect(JSON.stringify(json(['lint']).result)).toContain(JSON.stringify(`'k.v' refers to \${${REF}}, which`).slice(1, -1));
  }, SLOW_TEST_MS);

  it('run: "Exec interpolation failed" and "Interpolation failed"; --json keeps the name', () => {
    const exec = rvr(['run', 'cmd.r', '--yes']);
    expect(exec.status).toBe(1);
    const execLine = lineWith(exec.stderr, 'interpolation failed');
    expect(execLine).toContain("Exec interpolation failed: $'cmd.x\\x01' not found");
    expect(rawControls(execLine)).toEqual([]);
    const missing = rvr(['run', 'cmd.s', '--yes']);
    expect(missing.status).toBe(1);
    const missingLine = lineWith(missing.stderr, 'Interpolation failed');
    expect(missingLine).toContain("Interpolation failed: $'miss\\x1b' not found");
    expect(rawControls(missingLine)).toEqual([]);
    expect(json(['run', 'cmd.r', '--yes']).error?.message).toBe(`Exec interpolation failed: "cmd.x${SOH}" not found`);
  }, SLOW_TEST_MS);

  it('over MCP: reverie_get and reverie_run', async () => {
    session = await openMcpSession({ cwd: proj, env: env() });
    const text = async (tool: string, args: Record<string, unknown>) => (await session!.call(tool, args)).content.map(c => c.text).join(NL);
    const get = await text('reverie_get', { key: 'k.v' });
    expect(lineWith(get, 'refers to')).toContain(`refers to ${REF_SPELLED}, which is not a stored key.`);
    expect(rawControls(lineWith(get, 'refers to'))).toEqual([]);
    for (const [key, line] of [['cmd.r', "Exec interpolation failed: $'cmd.x\\x01' not found"], ['cmd.s', "Interpolation failed: $'miss\\x1b' not found"]]) {
      const out = await text('reverie_run', { key, force: true });
      expect(out, key).toContain(line);
      expect(rawControls(lineWith(out, 'nterpolation failed')), key).toEqual([]);
    }
  }, SLOW_TEST_MS);
});

// #305 F107: a `${x:?message}`'s message is stored text, and run's and get's
// error, and lint's "Interpolation would fail" line, printed it raw. One that
// holds a control, bidi or invisible character is spelled `$'…'`, as a
// run's `$` line is (F103); a plain one prints as it did; `--json` raw.
describe("a `${x:?message}`'s stored message is spelled (#305 F107)", () => {
  const RLO = ch(0x202e);
  const write = (key: string, value: string) => { fs.writeFileSync(path.join(storeDir(), `${key}.json`), JSON.stringify({ value })); };
  const lineWith = (out: string, text: string) => out.split(NL).find(l => l.includes(text)) ?? '';

  beforeEach(() => {
    write('cmd.q', `echo \${need:?bad${ESC}[2Jmsg}`);
    write('k.b', `\${need:?ok${RLO}txt}`);
    write('k.plain', '${need:?set NEED first}');
    write('arch.x', `The build reads src/index.ts first: \${need:?bad${ESC}[2Jmsg}`);
  });

  it('run and get; a plain message as before; --json keeps it', () => {
    const run = rvr(['run', 'cmd.q', '--yes']);
    expect(run.status).toBe(1);
    expect(lineWith(run.stderr, 'bad')).toMatch(/ \$'bad\\x1b\[2Jmsg'$/);
    expect(rawControls(run.stderr)).toEqual([]);
    const get = rvr(['get', 'k.b']);
    expect(get.status).toBe(1);
    expect(lineWith(get.stderr, 'ok')).toMatch(/ \$'ok\\xe2\\x80\\xaetxt'$/);
    expect(get.stderr).not.toContain(RLO);
    expect(lineWith(rvr(['get', 'k.plain']).stderr, 'NEED')).toMatch(/ set NEED first$/);
    expect(json(['run', 'cmd.q', '--yes']).error?.message).toBe(`bad${ESC}[2Jmsg`);
    expect(json(['get', 'k.b']).error?.message).toBe(`ok${RLO}txt`);
  }, SLOW_TEST_MS);

  it("lint --seed-quality's interpolation landmine; --json keeps it", () => {
    const lint = rvr(['lint', '--seed-quality']);
    expect(lineWith(lint.stdout, 'would fail').trim()).toBe("Interpolation would fail: $'bad\\x1b[2Jmsg'. Backslash-escape the syntax or rewrite in prose.");
    expect(rawControls(lint.stdout + lint.stderr)).toEqual([]);
    expect(JSON.stringify(json(['lint', '--seed-quality']).result)).toContain(JSON.stringify(`Interpolation would fail: bad${ESC}[2Jmsg.`).slice(1, -1));
  }, SLOW_TEST_MS);

  it('over MCP: reverie_run and reverie_get', async () => {
    session = await openMcpSession({ cwd: proj, env: env() });
    const text = async (tool: string, args: Record<string, unknown>) => (await session!.call(tool, args)).content.map(c => c.text).join(NL);
    const run = await text('reverie_run', { key: 'cmd.q', force: true });
    expect(run).toContain("$'bad\\x1b[2Jmsg'");
    expect(rawControls(run)).toEqual([]);
    const get = await text('reverie_get', { key: 'k.b' });
    expect(get).toContain("$'ok\\xe2\\x80\\xaetxt'");
    expect(get).not.toContain(RLO);
  }, SLOW_TEST_MS);
});

