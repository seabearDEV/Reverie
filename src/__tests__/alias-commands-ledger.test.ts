// #305 PR 5, alias commands: the items checked through the built CLI and a
// running MCP server.
//
// - L28 (#291 item 1): `set a --confirm -a b`, where `b` is an entry, sets
//   the flag and refuses only the alias (owner decision 2026-11-28); so does
//   the value form.
// - L29 (#302): a name every object inherits (`toString`) is no alias:
//   removing or renaming it is "not found".
// - L30 (#302): the CLI audit row of a command on an alias whose target is
//   itself an alias holds the entry the command acted on.
// - L31 (#302): a default-scope rename of a global-only alias is refused as
//   a removal is (#260): NOT_FOUND, naming the alias as global.
// - L32 (#302): `rm` of a project entry names the global aliases it leaves.
// - L33 (#302): a scope "project" rename names them too.
// - L34 (#302): one alias per entry, one rule: `alias set` and
//   `rename --set-alias` take every other alias of the key away, as `set -a`
//   does (owner decision 2026-11-28).
// - L35 (#302): in a scope "project" call, a chain's members resolve as the
//   references in an entry do — by the store of the chain (owner decision
//   2026-11-28: what the call names follows its scope, what an entry holds
//   follows the entry's store).
// - L36 (#303 item 4): the CLI import preview diffs against the store -G / -P
//   names.
// - L37: the import preview diffs against the store the import writes, not
//   the merged view — every section (owner decision 2026-11-28), on both
//   surfaces.
// - L38: a rename note calls a namespace a namespace.
// - L39: the global-only alias refusal says, in a structured field, that the
//   alias is global.
// - L40: the audit row of `alias remove __proto__` has no before-value.
// - L41: `get -G` labels a global entry with global alias names only.
// - #305 F7 / F68: an alias name or target, or a `set` key, that no key may
//   have is refused as invalid input, in one line.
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
  result?: unknown;
  error?: { code: string; message: string; alias?: { name: string; scope: string; target: string } };
  warnings?: { code: string; message: string }[];
}

function json(args: string[], cwd = proj): Envelope & { status: number | null } {
  const r = rvr([...args, '--json'], cwd);
  return { ...(JSON.parse(r.stdout) as Envelope), status: r.status };
}

const warningText = (e: Envelope) => (e.warnings ?? []).map(w => w.message).join('\n');

function text(r: McpToolResult): string {
  return r.content.map(c => c.text).join('\n');
}

const projectFile = (name: string) => path.join(proj, '.reverie', name);
const globalFile = (name: string) => path.join(dataDir, 'store', name);
const readJson = (p: string) => JSON.parse(fs.readFileSync(p, 'utf8')) as Record<string, unknown>;
const projectAliases = () => readJson(projectFile('_aliases.json'));
const valueOf = (p: string) => (readJson(p) as { value: string }).value;

interface AuditRow { tool: string; key?: string; before?: unknown; after?: unknown; success: boolean }
function auditRows(tool: string): AuditRow[] {
  return fs.readFileSync(path.join(dataDir, 'audit.jsonl'), 'utf8').trim().split('\n')
    .map(l => JSON.parse(l) as AuditRow).filter(r => r.tool === tool);
}

async function server(): Promise<McpSession> {
  session = await openMcpSession({ cwd: proj, env: env() });
  return session;
}

function writeImport(data: unknown): string {
  const f = path.join(root, `imp-${Math.random().toString(36).slice(2)}.json`);
  fs.writeFileSync(f, JSON.stringify(data));
  return f;
}

beforeAll(() => { assertDistHonorsDataDir(); });

beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'reverie-alias-commands-')));
  home = path.join(root, 'home');
  dataDir = path.join(root, 'data');
  proj = path.join(root, 'proj');
  for (const d of [home, dataDir, proj]) fs.mkdirSync(d);
  ok(['init']);
});

afterEach(() => {
  session?.close();
  session = undefined;
  fs.rmSync(root, { recursive: true, force: true });
});

describe('L28 (#291 item 1): set --confirm -a <entry> flags the key and refuses only the alias', () => {
  beforeEach(() => {
    ok(['set', 'a', 'echo A']);
    ok(['set', 'b', 'echo B']);
  });

  it('flag only: the flag is set, the alias refused, exit 1', () => {
    const r = json(['set', 'a', '--confirm', '-a', 'b']);
    expect(r.status).toBe(1);
    expect(r.ok).toBe(false);
    expect(r.error?.code).toBe('INVALID_INPUT');
    expect(r.error?.message).toContain("Refusing to add the alias 'b'");
    expect(r.error?.message).toContain("'a' now requires confirmation to run");
    expect(readJson(projectFile('_confirm.json'))).toEqual({ a: true });
    expect(Object.hasOwn(projectAliases(), 'b')).toBe(false);
    expect(r.result).toMatchObject({ key: 'a', confirm: true });
  });

  it('with a value: the value and the flag are written, the alias refused', () => {
    const r = json(['set', 'a', 'echo A2', '--confirm', '-a', 'b']);
    expect(r.status).toBe(1);
    expect(r.error?.code).toBe('INVALID_INPUT');
    expect(r.error?.message).toContain("Refusing to add the alias 'b'");
    expect(r.error?.message).toContain("'a' now requires confirmation to run");
    expect(valueOf(projectFile('a.json'))).toBe('echo A2');
    expect(readJson(projectFile('_confirm.json'))).toEqual({ a: true });
    expect(Object.hasOwn(projectAliases(), 'b')).toBe(false);
  });

  it('with a value: the audit row records the value written, though the call failed', () => {
    json(['set', 'a', 'echo A2', '--confirm', '-a', 'b']);
    const row = auditRows('reverie_set').pop() as AuditRow & { errorCode?: string };
    expect(row?.success).toBe(false);
    expect(row?.errorCode).toBe('INVALID_INPUT');
    expect(row?.before).toBe('echo A');
    expect(row?.after).toBe('echo A2');
  });

  it('with a value: the stored value is still checked for an unresolved reference (#202)', () => {
    const r = json(['set', 'a', 'echo ${nope}', '--confirm', '-a', 'b']);
    expect(r.error?.code).toBe('INVALID_INPUT');
    expect(valueOf(projectFile('a.json'))).toBe('echo ${nope}');
    expect(warningText(r)).toContain('nope');
  });

  it('text mode: the flag line, then the refusal on stderr, said once', () => {
    const r = rvr(['set', 'a', '--confirm', '-a', 'b']);
    expect(r.status).toBe(1);
    expect(r.stdout).toContain("'a' now requires confirmation to run");
    expect(r.stderr).toContain("Refusing to add the alias 'b'");
    expect(r.stderr).toContain('Only the alias was refused.');
    expect(r.stderr).not.toContain('now requires confirmation');
    expect(readJson(projectFile('_confirm.json'))).toEqual({ a: true });
  });

  it('a free alias name still goes in with the flag', () => {
    const r = json(['set', 'a', '--confirm', '-a', 'al']);
    expect(r.ok).toBe(true);
    expect(readJson(projectFile('_confirm.json'))).toEqual({ a: true });
    expect(projectAliases()).toEqual({ al: 'a' });
  });

  it('--no-confirm with an alias named after an entry still refuses the whole command', () => {
    ok(['confirm', 'set', 'a']);
    const r = json(['set', 'a', '--no-confirm', '-a', 'b']);
    expect(r.error?.code).toBe('INVALID_INPUT');
    expect(readJson(projectFile('_confirm.json'))).toEqual({ a: true });
  });
});

describe('L29 (#302): a name every object inherits is no alias', () => {
  beforeEach(() => {
    ok(['set', 'k', 'v']);
    ok(['alias', 'set', 'pa', 'k']);
  });

  it('CLI: alias remove / rename of toString is NOT_FOUND and writes nothing', () => {
    const before = fs.readFileSync(projectFile('_aliases.json'), 'utf8');
    expect(json(['alias', 'remove', 'toString']).error?.code).toBe('NOT_FOUND');
    expect(json(['alias', 'remove', 'valueOf', '-G']).error?.code).toBe('NOT_FOUND');
    expect(json(['alias', 'rename', 'toString', 'x']).error?.code).toBe('NOT_FOUND');
    expect(json(['rename', '-a', 'hasOwnProperty', 'x']).error?.code).toBe('NOT_FOUND');
    expect(json(['remove', '-a', 'toString']).error?.code).toBe('NOT_FOUND');
    expect(fs.readFileSync(projectFile('_aliases.json'), 'utf8')).toBe(before);
  });

  it('CLI: renaming an alias onto an inherited name is no "already exists"', () => {
    const r = json(['alias', 'rename', 'pa', 'toString']);
    expect(r.ok).toBe(true);
    expect(projectAliases()).toEqual({ toString: 'k' });
  });

  it('CLI: renaming an alias onto a name no alias may have is refused as invalid', () => {
    const r = json(['alias', 'rename', 'pa', '__proto__']);
    expect(r.error?.code).toBe('INVALID_INPUT');
    expect(r.error?.message).toContain('Invalid alias name');
    expect(projectAliases()).toEqual({ pa: 'k' });
  });

  it('MCP: reverie_rename is_alias onto a name no alias may have is refused as invalid', async () => {
    const s = await server();
    const r = await s.call('reverie_rename', { oldKey: 'pa', newKey: '__proto__', is_alias: true });
    expect(r.isError).toBe(true);
    expect(text(r)).toContain('Invalid alias name');
    expect(projectAliases()).toEqual({ pa: 'k' });
  });

  it('MCP: reverie_alias_remove, reverie_remove is_alias and reverie_rename is_alias say not found', async () => {
    const s = await server();
    for (const [tool, args] of [
      ['reverie_alias_remove', { alias: 'toString' }],
      ['reverie_remove', { key: 'toString', is_alias: true }],
      ['reverie_rename', { oldKey: 'toString', newKey: 'x', is_alias: true }],
    ] as const) {
      const r = await s.call(tool, args);
      expect(r.isError, tool).toBe(true);
      expect(text(r), tool).toContain("Alias 'toString' not found.");
    }
    expect(projectAliases()).toEqual({ pa: 'k' });
  });
});

// #305 F7 / F68: a name no key may have (`__proto__`, a leading dot) as an
// alias name or target, as `set -a`'s alias, or as `set`'s key went past the
// command's own checks to the store's: `alias set` printed a stack trace and
// answered RUNTIME in JSON; `set` answered RUNTIME and printed "Failed to set
// entry:: Invalid …"; MCP answered with no error code. Each is now refused as
// `alias rename` refuses such a name (#314): INVALID_INPUT, one line, and
// nothing written.
describe('F7 / F68: a name no key may have is refused as invalid input, in one line', () => {
  beforeEach(() => {
    ok(['set', 'k', 'v']);
    ok(['alias', 'set', 'pa', 'k']);
  });

  /** Both stores' files, by name, but the epoch. */
  function stores(): Record<string, string> {
    const out: Record<string, string> = {};
    for (const dir of [path.join(proj, '.reverie'), path.join(dataDir, 'store')]) {
      if (!fs.existsSync(dir)) continue;
      for (const name of fs.readdirSync(dir)) {
        if (name === '_epoch.json') continue;
        const full = path.join(dir, name);
        if (fs.statSync(full).isFile()) out[full] = fs.readFileSync(full, 'utf8');
      }
    }
    return out;
  }

  it.each([
    [['alias', 'set', '__proto__', 'k'], 'Invalid alias name: "__proto__"'],
    [['alias', 'set', '.bad', 'k'], 'Invalid alias name: ".bad"'],
    [['alias', 'set', '-G', 'constructor', 'k'], 'Invalid alias name: "constructor"'],
    [['alias', 'set', 'fine', '__proto__'], 'Invalid alias target: "__proto__"'],
    [['set', 'k', 'v2', '-a', '__proto__'], 'Invalid alias name: "__proto__"'],
    [['set', 'k', '-a', '__proto__'], 'Invalid alias name: "__proto__"'],
    [['set', 'k', '--confirm', '-a', 'prototype'], 'Invalid alias name: "prototype"'],
    [['set', '__proto__', 'v'], 'Invalid store key: "__proto__"'],
    [['set', '__proto__=v'], 'Invalid store key: "__proto__"'],
    // copy's destination, as rename's (found fixing F7: "Failed to copy entry:: Invalid …", RUNTIME).
    [['copy', 'k', '__proto__'], "Cannot copy 'k' to '__proto__': that is not a valid key."],
    [['copy', 'k', '.lead'], "Cannot copy 'k' to '.lead': that is not a valid key."],
  ])('CLI %j: INVALID_INPUT, one line on stderr, nothing written', (args, message) => {
    const before = stores();
    const j = json(args);
    expect(j.status).toBe(1);
    expect(j.error?.code).toBe('INVALID_INPUT');
    expect(j.error?.message).toBe(message);
    const t = rvr(args);
    expect(t.status).toBe(1);
    expect(t.stderr.trimEnd().split('\n')).toEqual([`✗ ${message}`]);
    expect(stores()).toEqual(before);
  }, 30_000);

  it('MCP: reverie_alias_set and reverie_set say only why, and the row carries INVALID_INPUT', async () => {
    const before = stores();
    const s = await server();
    const cases: [string, Record<string, unknown>, string][] = [
      ['reverie_alias_set', { alias: '__proto__', key: 'k' }, 'Invalid alias name: "__proto__"'],
      ['reverie_alias_set', { alias: 'fine', key: '__proto__' }, 'Invalid alias target: "__proto__"'],
      ['reverie_set', { key: '__proto__', value: 'v' }, 'Invalid store key: "__proto__"'],
      ['reverie_set', { key: 'k', value: 'v2', alias: '__proto__' }, 'Invalid alias name: "__proto__"'],
      ['reverie_copy', { source: 'k', dest: '__proto__' }, "Cannot copy 'k' to '__proto__': that is not a valid key."],
    ];
    for (const [tool, args, message] of cases) {
      const r = await s.call(tool, args);
      expect(r.isError, tool).toBe(true);
      expect(text(r).split('\n')[0], tool).toBe(message);
    }
    // An MCP result carries no code: the audit row does. The server appends
    // it without waiting, so wait for the rows while the session is open.
    type Coded = AuditRow & { src?: string; errorCode?: string };
    const refused = (): Coded[] => [...auditRows('reverie_alias_set'), ...auditRows('reverie_set'), ...auditRows('reverie_copy')]
      .filter((r: Coded) => r.src === 'mcp' && !r.success);
    for (let i = 0; i < 100 && refused().length < cases.length; i++) await new Promise(res => setTimeout(res, 50));
    expect(refused().map(r => r.errorCode)).toEqual(cases.map(() => 'INVALID_INPUT'));
    expect(stores()).toEqual(before);
  }, 30_000);
});

describe('L30 (#302): the CLI audit row resolves the typed name once', () => {
  beforeEach(() => {
    // An alias whose target is itself an alias, over an entry of that name:
    // possible in 1.3.0 data. `a` means the entry `b`.
    ok(['set', 'b', 'B']);
    ok(['set', 'c', 'C']);
    fs.writeFileSync(projectFile('_aliases.json'), JSON.stringify({ a: 'b', b: 'c' }));
  });

  it('rm a: the before-value is the entry removed (b), not its alias target', () => {
    const r = json(['rm', 'a', '-f']);
    expect(r.ok).toBe(true);
    expect(fs.existsSync(projectFile('b.json'))).toBe(false);
    const row = auditRows('reverie_remove').pop();
    expect(row?.key).toBe('b');
    expect(row?.before).toBe('B');
  });

  it('confirm set a: the before- and after-value are both the entry flagged (b)', () => {
    const r = json(['confirm', 'set', 'a']);
    expect(r.ok).toBe(true);
    const row = auditRows('reverie_confirm_set').pop() as AuditRow & { redundant?: boolean };
    expect(row?.key).toBe('b');
    expect(row?.before).toBe('B');
    expect(row?.after).toBe('B');
    expect(row?.redundant).toBe(true);
  });

  it('rename -a keeps the before-value it had: the name there is the alias, resolved once (a -> b)', () => {
    expect(json(['rename', '-a', 'a', 'a2']).ok).toBe(true);
    expect(auditRows('reverie_rename').pop()?.before).toBe('B');
  });

  it('copy a: the after-value is the entry copied (b)', () => {
    const r = json(['copy', 'a', 'd']);
    expect(r.ok).toBe(true);
    expect(valueOf(projectFile('d.json'))).toBe('B');
    const row = auditRows('reverie_copy').pop();
    expect(row?.after).toBe('B');
  });
});

describe('L31 / L39 (#302, #260): a global-only alias, in the default scope', () => {
  beforeEach(() => {
    ok(['set', '-G', 'k.g', 'gv']);
    ok(['alias', 'set', '-G', 'ga', 'k.g']);
  });

  it('L31 CLI: alias rename and rename -a refuse NOT_FOUND, naming the alias as global', () => {
    for (const args of [['alias', 'rename', 'ga', 'gb'], ['rename', '-a', 'ga', 'gb']]) {
      const r = json(args);
      expect(r.error?.code, args.join(' ')).toBe('NOT_FOUND');
      expect(r.error?.message, args.join(' ')).toContain("Alias 'ga' is a global alias (-> k.g), not one of this project's, so nothing was renamed. To rename it, pass -G.");
      expect(r.error?.alias, args.join(' ')).toEqual({ name: 'ga', scope: 'global', target: 'k.g' });
    }
    expect(readJson(globalFile('_aliases.json'))).toEqual({ ga: 'k.g' });
  });

  it('L31 MCP: reverie_rename is_alias refuses NOT_FOUND, naming the alias as global', async () => {
    const s = await server();
    const r = await s.call('reverie_rename', { oldKey: 'ga', newKey: 'gb', is_alias: true });
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toBe(`Alias 'ga' is a global alias (-> k.g), not one of this project's, so nothing was renamed. To rename it, pass scope: "global".`);
    expect(JSON.parse(r.content[1].text.replace(/^```json\n|\n```$/g, ''))).toEqual({ code: 'NOT_FOUND', alias: { name: 'ga', scope: 'global', target: 'k.g' } });
    expect(readJson(globalFile('_aliases.json'))).toEqual({ ga: 'k.g' });
  });

  it('L31: a rename -G still renames it', () => {
    expect(json(['alias', 'rename', 'ga', 'gb', '-G']).ok).toBe(true);
    expect(readJson(globalFile('_aliases.json'))).toEqual({ gb: 'k.g' });
  });

  it('L31: a project alias of the new name still answers "already exists"', () => {
    ok(['set', 'k.p', 'pv']);
    ok(['alias', 'set', 'pa', 'k.p']);
    ok(['alias', 'set', 'pb', 'k.g']);
    const r = json(['alias', 'rename', 'pa', 'pb']);
    expect(r.error?.code).toBe('INVALID_INPUT');
    expect(r.error?.message).toBe("Alias 'pb' already exists.");
  });

  it('L39 CLI: alias remove and rm -a carry error.alias', () => {
    for (const args of [['alias', 'remove', 'ga'], ['rm', '-a', 'ga']]) {
      const r = json(args);
      expect(r.error?.code, args.join(' ')).toBe('NOT_FOUND');
      expect(r.error?.alias, args.join(' ')).toEqual({ name: 'ga', scope: 'global', target: 'k.g' });
    }
  });

  it('L39 CLI: a plain "not found" has no error.alias', () => {
    const r = json(['alias', 'remove', 'nope']);
    expect(r.error?.code).toBe('NOT_FOUND');
    expect(r.error?.alias).toBeUndefined();
  });

  it('L39 MCP: reverie_alias_remove and reverie_remove is_alias add the JSON block', async () => {
    const s = await server();
    for (const [tool, args] of [
      ['reverie_alias_remove', { alias: 'ga' }],
      ['reverie_remove', { key: 'ga', is_alias: true }],
    ] as const) {
      const r = await s.call(tool, args);
      expect(r.isError, tool).toBe(true);
      expect(r.content[0].text, tool).toContain("Alias 'ga' is a global alias (-> k.g)");
      expect(JSON.parse(r.content[1].text.replace(/^```json\n|\n```$/g, '')), tool).toEqual({ code: 'NOT_FOUND', alias: { name: 'ga', scope: 'global', target: 'k.g' } });
    }
  });
});

describe('L32 (#302): rm of a project entry names the global aliases it leaves', () => {
  beforeEach(() => {
    ok(['set', 'k.p', 'pv']);
    ok(['alias', 'set', '-G', 'gk', 'k.p']);
  });

  it('CLI: a warning names the global alias, and it is left', () => {
    const r = json(['rm', 'k.p', '-f']);
    expect(r.ok).toBe(true);
    expect(warningText(r)).toContain("The global alias 'gk' still points at 'k.p'");
    expect(readJson(globalFile('_aliases.json'))).toEqual({ gk: 'k.p' });
  });

  it('CLI: when the global store holds that key, it says the alias now reaches it', () => {
    ok(['set', '-G', 'k.p', 'gv']);
    const r = json(['rm', 'k.p', '-f']);
    expect(warningText(r)).toContain("The global alias 'gk' still points at 'k.p', and in this project it now reaches the global entry 'k.p'");
  });

  it("CLI: the note's remedy removes the global alias, and only it", () => {
    ok(['set', '-G', 'k.p', 'gv']);
    const r = json(['rm', 'k.p', '-f']);
    const m = /To remove it too: `\S+ (alias remove -G gk)`\./.exec(warningText(r));
    expect(m).not.toBeNull();
    ok(m![1].split(' '));
    expect(readJson(globalFile('_aliases.json'))).toEqual({});
    expect(valueOf(globalFile('k.p.json'))).toBe('gv');
  });

  it('MCP: reverie_remove adds a note', async () => {
    const s = await server();
    const r = await s.call('reverie_remove', { key: 'k.p' });
    expect(r.isError).toBeFalsy();
    expect(text(r)).toContain("note: The global alias 'gk' still points at 'k.p'");
    expect(text(r)).toContain('To remove it too: reverie_alias_remove with alias "gk" and scope: "global".');
  });

  it('rm -G says nothing of it: the global store was written, its aliases with it', () => {
    ok(['set', '-G', 'k.p', 'gv']);
    const r = json(['rm', 'k.p', '-f', '-G']);
    expect(r.ok).toBe(true);
    expect(warningText(r)).not.toContain('global alias');
  });
});

describe('L33 (#302): a scope "project" rename names the global aliases of the source', () => {
  it('MCP: reverie_rename scope project adds the note', async () => {
    ok(['set', 'k.p', 'pv']);
    ok(['alias', 'set', '-G', 'gk', 'k.p']);
    const s = await server();
    const r = await s.call('reverie_rename', { oldKey: 'k.p', newKey: 'k.q', scope: 'project' });
    expect(r.isError).toBeFalsy();
    expect(text(r)).toContain(`note: The global alias 'gk' still points at 'k.p': a rename with scope: "project" re-points only this project's aliases`);
    expect(readJson(globalFile('_aliases.json'))).toEqual({ gk: 'k.p' });
  });
});

describe('L34 (#302): one alias per entry, the same rule for every command', () => {
  beforeEach(() => {
    ok(['set', 'k', 'v']);
    ok(['data', 'import', 'aliases', writeImport({ a1: 'k', a2: 'k' }), '--merge', '-f']);
    expect(projectAliases()).toEqual({ a1: 'k', a2: 'k' });
  });

  it('alias set takes every other alias of the key away', () => {
    ok(['alias', 'set', 'a3', 'k']);
    expect(projectAliases()).toEqual({ a3: 'k' });
  });

  it('rename --set-alias takes every other alias of the new key away', () => {
    ok(['rename', 'k', 'k2', '--set-alias', 'a3']);
    expect(projectAliases()).toEqual({ a3: 'k2' });
  });

  it('MCP: reverie_alias_set and reverie_rename with alias do the same', async () => {
    const s = await server();
    expect((await s.call('reverie_alias_set', { alias: 'a3', key: 'k' })).isError).toBeFalsy();
    expect(projectAliases()).toEqual({ a3: 'k' });
    ok(['data', 'import', 'aliases', writeImport({ a1: 'k', a2: 'k' }), '--merge', '-f']);
    expect((await s.call('reverie_rename', { oldKey: 'k', newKey: 'k2', alias: 'a4' })).isError).toBeFalsy();
    expect(projectAliases()).toEqual({ a4: 'k2' });
  });
});

describe('L35 (#302): scope "project": a chain member resolves as a reference in the chain does', () => {
  beforeEach(() => {
    ok(['set', '-G', 'g.flag', 'echo G-FLAG']);
    ok(['confirm', 'set', '-G', 'g.flag']);
    ok(['set', '-G', 'x', 'echo GX']);
    ok(['alias', 'set', '-G', 'ga', 'g.flag']);
    ok(['set', 'p.cmd', 'echo P']);
    ok(['set', 'ch.x', 'p.cmd x']);
    ok(['set', 'ch.ga', 'p.cmd ga']);
  });

  it('a member that is a global entry runs, as $(x) in a project entry does', async () => {
    const s = await server();
    const r = await s.call('reverie_run', { key: 'ch.x', chain: true, scope: 'project' });
    expect(r.isError).toBeFalsy();
    expect(text(r)).toContain('P');
    expect(text(r)).toContain('GX');
  });

  it('a member that is a global alias to a flagged entry asks', async () => {
    const s = await server();
    const r = await s.call('reverie_run', { key: 'ch.ga', chain: true, scope: 'project' });
    expect(text(r)).toContain('requires confirmation');
    expect(text(r)).toContain('$ echo P && echo G-FLAG');
    expect(text(r)).not.toMatch(/^G-FLAG$/m); // shown, not run
  });

  it('a member named like a project entry and a global alias resolves as the scope-omitted call does', async () => {
    // Hand-written (an alias named after an entry is refused, #279): the
    // global alias stands in front of the project entry in the layered view.
    ok(['set', 'pe', 'echo PE']);
    ok(['set', 'ch.pe', 'p.cmd pe']);
    fs.writeFileSync(globalFile('_aliases.json'), JSON.stringify({ ga: 'g.flag', pe: 'g.flag' }));
    const s = await server();
    for (const args of [{ key: 'ch.pe', chain: true, scope: 'project' }, { key: 'ch.pe', chain: true }]) {
      const r = await s.call('reverie_run', args);
      expect(text(r), JSON.stringify(args)).toContain('$ echo P && echo G-FLAG');
      expect(text(r), JSON.stringify(args)).toContain('requires confirmation');
    }
  });

  it('the name the call gives still reads the project map only', async () => {
    const s = await server();
    const r = await s.call('reverie_run', { key: 'ga', scope: 'project' });
    expect(r.isError).toBe(true);
    expect(text(r)).toContain("Key 'ga' not found.");
  });
});

describe('L36 / L37 (#303): the import preview diffs against the store the import writes', () => {
  beforeEach(() => {
    ok(['set', 'k.p', 'pv']);
    ok(['set', '-G', 'k.g', 'gv']);
    ok(['alias', 'set', '-G', 'ga', 'k.g']);
    ok(['confirm', 'set', '-G', 'k.g']);
    // A global key under no project namespace: the merged view merges top
    // levels, so the project's `k` hid `k.g` from it, but not `g.x`.
    ok(['set', '-G', 'g.x', 'gx']);
    ok(['confirm', 'set', '-G', 'g.x']);
  });

  it('entries: a replace preview lists no global entry — default, -P, and MCP', async () => {
    const f = writeImport({ 'k.p': 'pv' });
    for (const args of [['data', 'import', 'entries', f, '--preview'], ['data', 'import', 'entries', f, '--preview', '-P']]) {
      const r = rvr(args);
      expect(r.status, args.join(' ')).toBe(0);
      expect(r.stdout, args.join(' ')).not.toContain('g.x');
    }
    const s = await server();
    expect(text(await s.call('reverie_import', { data: JSON.stringify({ 'k.p': 'pv' }), type: 'entries', merge: false, preview: true }))).not.toContain('g.x');
  });

  it('confirm: -P diffs against the project list, -G against the global one', () => {
    // The project list is empty: g.x is added there, and no global flag shows.
    const p = rvr(['data', 'import', 'confirm', writeImport({ 'g.x': true }), '--preview', '-P']);
    expect(p.stdout).toMatch(/\[add\]\s+g\.x/);
    expect(p.stdout).not.toContain('k.g');
    const g = rvr(['data', 'import', 'confirm', writeImport({ 'g.x': true }), '--preview', '-G']);
    expect(g.stdout).toMatch(/\[remove\]\s+k\.g/);
    expect(g.stdout).not.toContain('k.p');
    expect(g.stdout).not.toMatch(/\[add\]\s+g\.x/);
  });

  it('L36 CLI -G: aliases diffed against the global map', () => {
    ok(['alias', 'set', 'ga', 'k.p']); // a project alias over the global one
    const r = rvr(['data', 'import', 'aliases', writeImport({ ga: 'k.g' }), '--merge', '--preview', '-G']);
    expect(r.status).toBe(0);
    expect(r.stdout).toContain('Aliases (merge):\n  No changes');
  });

  it('L36 CLI -G: entries diffed against the global store', () => {
    const r = rvr(['data', 'import', 'entries', writeImport({ 'k.g': 'gv', 'g.x': 'gx' }), '--preview', '-G']);
    expect(r.status).toBe(0);
    expect(r.stdout).not.toContain('k.p');
    expect(r.stdout).toContain('No changes');
  });

  it('L36 CLI -P: entries diffed against the project store', () => {
    const r = rvr(['data', 'import', 'entries', writeImport({ 'k.p': 'pv' }), '--preview', '-P']);
    expect(r.stdout).not.toContain('k.g');
  });

  it('L37 CLI: a merge preview shows the global alias name it adds to the project', () => {
    const r = rvr(['data', 'import', 'aliases', writeImport({ newa: 'k.p', ga: 'k.g' }), '--merge', '--preview']);
    expect(r.stdout).toContain('newa');
    expect(r.stdout).toMatch(/\[add\]\s+ga/);
  });

  it('L37 CLI: a replace preview of entries and confirm does not list the global store', () => {
    const e = rvr(['data', 'import', 'entries', writeImport({ 'k.p': 'pv' }), '--preview']);
    expect(e.stdout).not.toContain('k.g');
    const c = rvr(['data', 'import', 'confirm', writeImport({ 'k.p': true }), '--preview']);
    expect(c.stdout).not.toContain('k.g');
  });

  it('L37 MCP: reverie_import preview, every section against the project store', async () => {
    const s = await server();
    const a = text(await s.call('reverie_import', { data: JSON.stringify({ newa: 'k.p', ga: 'k.g' }), type: 'aliases', preview: true }));
    expect(a).toMatch(/\[add\]\s+newa/);
    expect(a).toMatch(/\[add\]\s+ga/);
    const e = text(await s.call('reverie_import', { data: JSON.stringify({ 'k.p': 'pv' }), type: 'entries', merge: false, preview: true }));
    expect(e).not.toContain('k.g');
    const c = text(await s.call('reverie_import', { data: JSON.stringify({ 'k.p': true }), type: 'confirm', merge: false, preview: true }));
    expect(c).not.toContain('k.g');
  });
});

describe('L38: a rename note calls a global namespace a namespace', () => {
  it('rename ns ns2 with a global alias to the namespace ns', () => {
    ok(['set', 'ns.x', 'v']);
    ok(['set', '-G', 'ns.y', 'w']);
    ok(['alias', 'set', '-G', 'b', 'ns']);
    const r = json(['rename', 'ns', 'ns2']);
    expect(r.ok).toBe(true);
    expect(warningText(r)).toContain("in this project it now reaches the global namespace 'ns'");
    expect(warningText(r)).not.toContain("global entry 'ns'");
  });
});

describe('L40: alias remove __proto__', () => {
  it('is NOT_FOUND, and its audit row has no before-value', () => {
    const r = json(['alias', 'remove', '__proto__']);
    expect(r.error?.code).toBe('NOT_FOUND');
    const row = auditRows('reverie_alias_remove').pop();
    expect(row).toBeDefined();
    expect(row && 'before' in row).toBe(false);
  });
});

describe('L41: get -G labels global entries with global aliases only', () => {
  it('a project alias of a global key is not shown with -G', () => {
    ok(['set', '-G', 'k.g', 'gv']);
    ok(['alias', 'set', '-G', 'ga', 'k.g']);
    ok(['set', 'k.p', 'pv']);
    ok(['alias', 'set', 'pk', 'k.g']);
    for (const args of [['get', '-G'], ['get', '-G', 'k.g'], ['get', '-G', 'k']]) {
      const r = rvr(args);
      expect(r.status, args.join(' ')).toBe(0);
      expect(r.stdout, args.join(' ')).toContain('ga');
      expect(r.stdout, args.join(' ')).not.toContain('pk');
    }
  });
});
