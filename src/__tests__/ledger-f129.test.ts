// #305 F129: a FIFO in the data directory at `config.json`, or at a legacy
// `data.json`, `entries.json`, `aliases.json` or `confirm.json`, hangs no
// command, and a legacy file that is not a regular file is not read as an
// absent one: the migration refuses, so no store is migrated without its
// confirmation flags.
//
// The migration is all or nothing: a legacy file that is there and cannot be
// read as a JSON object (not a regular file, unreadable, truncated, an array,
// a unified `data.json` with a section that is no object) stops it, and
// nothing is migrated, renamed or overwritten. Until the file
// is dealt with there is no global store: a command that reaches it fails,
// and none makes a store directory beside the legacy files. Beside a store
// directory the global store is not available either (F141): the store was
// read as it is, with a warning, and a legacy file that read was renamed
// aside unmigrated.
//
// Spawns the built dist (assumes `bun run build` has run) with a private
// HOME and RVR_DATA_DIR. Every spawn has a kill timeout, the MCP server's
// too: a command that waits on a FIFO fails its test and never hangs the
// suite. Each assertion on a finish stops its test at the first hang.

import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { assertDistHonorsDataDir } from './helpers/spawnGuard';
import { openMcpSession } from './helpers/mcpSession';

const CLI = path.resolve('dist/index.js');
const MCP = path.resolve('dist/mcp-server.js');
/** A spawn still running after this is killed, and its status is null. */
const KILL_MS = 10_000;

const LEGACY = ['data.json', 'entries.json', 'aliases.json', 'confirm.json'] as const;
const FIVE = ['config.json', ...LEGACY] as const;

let root: string;
let proj: string;
let dataDir: string;
const at = (name: string) => path.join(dataDir, name);
const globalStore = () => at('store');
/** What the legacy store's flagged entry leaves behind when it runs. */
const ran = () => path.join(root, 'ran');

function env(): NodeJS.ProcessEnv {
  const e: Record<string, string | undefined> = {
    ...process.env, HOME: path.join(root, 'home'), RVR_DATA_DIR: dataDir, RVR_COMMITTER: 'ada@example.com', RVR_AGENT_NAME: 'test-agent', GIT_CONFIG_NOSYSTEM: '1',
  };
  for (const name of ['RVR_NO_PROJECT', 'RVR_PROJECT', 'RVR_PROJECT_DIR', 'RVR_SESSION', 'RVR_OUTPUT', 'XDG_CONFIG_HOME', 'DEBUG']) delete e[name];
  return e as NodeJS.ProcessEnv;
}

/** Run the CLI; `status` is null when it was still running after KILL_MS. */
function rvr(args: string[], cwd = proj) {
  const r = spawnSync('bun', [CLI, ...args], { cwd, env: env(), input: '', timeout: KILL_MS, killSignal: 'SIGKILL' });
  return { stdout: r.stdout.toString(), stderr: r.stderr.toString(), all: r.stdout.toString() + r.stderr.toString(), status: r.status };
}

/** rvr, which must succeed. */
function ok(args: string[], cwd = proj): ReturnType<typeof rvr> {
  const r = rvr(args, cwd);
  expect(r.status, `${args.join(' ')}: ${r.all}`).toBe(0);
  return r;
}

/** rvr, which must finish, whatever it answers. */
function finishes(args: string[], cwd = proj): ReturnType<typeof rvr> {
  const r = rvr(args, cwd);
  expect(r.status, `${args.join(' ')} was still running after ${KILL_MS} ms`).not.toBeNull();
  return r;
}

/**
 * Start the MCP server, initialize it and call each tool, as a client that
 * then quits: the server answers what it was sent and exits. `status` is
 * null when it was still running after KILL_MS; `replies` holds each tool's
 * text, by position.
 */
function mcp(calls: [tool: string, args: Record<string, unknown>][], cwd = proj) {
  const lines = [
    { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'test', version: '1.0' } } },
    { jsonrpc: '2.0', method: 'notifications/initialized' },
    ...calls.map(([name, args], i) => ({ jsonrpc: '2.0', id: i + 2, method: 'tools/call', params: { name, arguments: args } })),
  ];
  const r = spawnSync('bun', [MCP], { cwd, env: env(), input: lines.map(l => JSON.stringify(l)).join('\n') + '\n', timeout: KILL_MS, killSignal: 'SIGKILL' });
  const answers = new Map<number, { result?: { content?: { text: string }[]; isError?: boolean } }>();
  for (const line of r.stdout.toString().split('\n')) {
    try {
      const msg = JSON.parse(line) as { id?: number; result?: { content?: { text: string }[]; isError?: boolean } };
      if (typeof msg.id === 'number') answers.set(msg.id, msg);
    } catch { /* not a message */ }
  }
  return {
    status: r.status,
    stderr: r.stderr.toString(),
    initialized: answers.has(1),
    replies: calls.map((_, i) => answers.get(i + 2)?.result?.content?.map(c => c.text).join('\n')),
    errors: calls.map((_, i) => answers.get(i + 2)?.result?.isError === true),
  };
}

function fifo(p: string): void {
  fs.rmSync(p, { recursive: true, force: true });
  expect(spawnSync('mkfifo', [p], { timeout: KILL_MS }).status).toBe(0);
}

/** A unix socket at `p`, left by a process that has exited. Bound by a relative name: a socket's path is short. */
function socket(p: string): void {
  fs.rmSync(p, { recursive: true, force: true });
  const r = spawnSync('bun', ['-e', `require('net').createServer().listen(${JSON.stringify(path.basename(p))}, () => process.exit(0))`], { cwd: path.dirname(p), timeout: KILL_MS });
  expect(r.status, r.stderr.toString()).toBe(0);
  expect(fs.lstatSync(p).isSocket()).toBe(true);
}

/** The legacy single files: one entry, `a.b`, flagged, with an alias. `data.json` in its form before the rename, entries only. */
const LEGACY_FILES: Record<string, () => string> = {
  'data.json': () => JSON.stringify({ a: { b: `touch ${ran()}` } }),
  'entries.json': () => JSON.stringify({ a: { b: `touch ${ran()}` } }),
  'aliases.json': () => JSON.stringify({ al: 'a.b' }),
  'confirm.json': () => JSON.stringify({ 'a.b': true }),
};

/**
 * Write the legacy store's files, all but `skip`; returns each one's bytes by
 * name. With `entries.json` there, `data.json` is not written; without it,
 * `data.json` holds the entries, unless `dataJson` is false.
 */
function legacyStore(skip: string, dataJson = skip === 'entries.json'): Record<string, string> {
  const names = LEGACY.filter(n => n !== skip && (n !== 'data.json' || dataJson));
  const written: Record<string, string> = {};
  for (const n of names) {
    written[n] = LEGACY_FILES[n]();
    fs.writeFileSync(at(n), written[n]);
  }
  return written;
}

/**
 * Nothing was migrated, renamed aside or overwritten: each legacy file as
 * written, byte for byte, no `.backup` beside any, and no legacy file made
 * (a unified `data.json`) beyond those and `broken`, the one in the way.
 */
function expectLegacyUntouched(written: Record<string, string>, broken?: string): void {
  for (const [n, bytes] of Object.entries(written)) expect(fs.readFileSync(at(n), 'utf8'), n).toBe(bytes);
  expect(fs.readdirSync(dataDir).filter(n => n.endsWith('.backup'))).toEqual([]);
  const there = new Set([...Object.keys(written), ...(broken !== undefined ? [broken] : [])]);
  expect(fs.readdirSync(dataDir).filter(n => (LEGACY as readonly string[]).includes(n)).sort()).toEqual([...there].sort());
}

/** No command made a global store, or took a backup of one. */
function expectNoStore(): void {
  expect(fs.existsSync(globalStore()), 'no store directory').toBe(false);
  expect(fs.existsSync(at('.backups')), 'no backup').toBe(false);
}

/** The legacy store, migrated whole: its flag and its alias in the store, and each of `names` renamed aside. */
function expectMigrated(names: string[]): void {
  expect(JSON.parse(fs.readFileSync(path.join(globalStore(), '_confirm.json'), 'utf8'))).toEqual({ 'a.b': true });
  expect(JSON.parse(fs.readFileSync(path.join(globalStore(), '_aliases.json'), 'utf8'))).toEqual({ al: 'a.b' });
  for (const n of names) {
    expect(fs.existsSync(at(n)), `${n} renamed aside`).toBe(false);
    expect(fs.existsSync(at(`${n}.backup`)), `${n}.backup`).toBe(true);
  }
}

/** What a command that reaches the global store answers while a legacy file stops the migration and there is no store. */
const refusal = (name: string, why = 'is not a regular file') =>
  `The global store is not available: the legacy store file ${at(name)} ${why}, so nothing was migrated, renamed or overwritten. ${WAY_OUT[name] ?? 'Repair it, or move it away and the legacy store is migrated without it.'}`;
/** A file that holds the confirmation flags is never skipped: "move it away" is no way out for it (#342's review). */
const WAY_OUT: Record<string, string> = {
  'confirm.json': 'Repair it, or put a confirm.json that holds every confirmation flag in its place. It is not skipped: migrated without its flags, every entry it flags would run unasked.',
  'data.json': 'Repair it, or put a data.json that holds the store in its place. It is not skipped: it holds the confirmation flags, and without them every entry they flag would run unasked.',
};
/** F141: what a command answers when legacy files are beside a store directory that holds a store, up to its advice. */
const besideStore = (names: string[]) =>
  `The global store is not available: the store directory ${globalStore()} holds a store, and the legacy store beside it (${names.join(', ')} in ${dataDir}) was not migrated. Nothing is migrated into a store directory that exists, and nothing was renamed or overwritten. To keep the store that is in ${globalStore()}, move `;
/** How that refusal ends when one of the legacy files cannot be read. */
const onceRead = (name: string, why = 'is not a regular file') =>
  `move ${globalStore()} aside and run the command again: the legacy store is migrated, with its flags, once ${at(name)} can be read too (it ${why}). What only ${globalStore()} holds (an entry, an alias, a flag) is not in the migrated store.`;
/** The legacy files that are there, in the order a refusal names them. */
const present = () => LEGACY.filter(n => fs.lstatSync(at(n), { throwIfNoEntry: false }) !== undefined);
/** What is wrong with a legacy path that is a symbolic link to nothing. */
const NO_TARGET = 'is a symbolic link that leads to no file';
const configWarning = () => `Warning: ${at('config.json')} could not be read (Refusing to read a config file that is not a regular file: ${at('config.json')}); using the default settings.`;

/** An import file, named so that it is no legacy file wherever it is put. */
function importFile(): string {
  const p = path.join(root, 'imp-entries.json');
  fs.writeFileSync(p, '{"i.x": "1"}');
  return p;
}

/** Commands that read: none of them creates the global store directory. */
const reads = (): string[][] => [
  ['get'], ['get', 'k.v'], ['get', '-G'], ['get', '-G', 'a.b'], ['context'], ['context', '-G'], ['find', 'hi'], ['find', '-G', 'hi'],
  ['data', 'export', 'all', '-o', path.join(root, 'out-all.json')], ['data', 'export', 'entries', '-G', '-o', path.join(root, 'out-entries.json')],
  ['info'], ['lint'], ['lint', '-G'], ['stale'], ['alias', 'list', '-G'], ['confirm', 'list', '-G'], ['config'], ['config', 'get', 'theme'],
];
/** Commands that write, the resets last. */
const writes = (): string[][] => [
  ['set', 'p.q', '1'], ['set', '-G', 'z.z', '1'], ['rm', '-f', '-G', 'z.z'], ['data', 'import', 'entries', importFile(), '--merge', '--force', '-G'],
  ['data', 'reset', 'entries', '--force'], ['data', 'reset', 'entries', '-G', '--force'], ['data', 'reset', 'all', '-G', '--force'],
];

beforeAll(() => { assertDistHonorsDataDir(); });

beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'reverie-ledger-f129-')));
  proj = path.join(root, 'proj');
  dataDir = path.join(root, 'data');
  for (const d of [proj, dataDir, path.join(root, 'home')]) fs.mkdirSync(d);
  ok(['init', '--no-scan', '--no-claude', '--no-agents']);
  ok(['set', 'k.v', 'echo hi']);
  // Neither made a global store: a test starts with none.
  expect(fs.existsSync(globalStore())).toBe(false);
});

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

describe('#305 F129: a FIFO at a legacy file\'s path, with no global store yet', () => {
  it.each(LEGACY)('%s: every command finishes, and one that reaches the global store is refused', name => {
    const written = legacyStore(name);
    fifo(at(name));

    const read = finishes(['get', '-G', 'a.b']);
    expect(read.status, read.all).toBe(1);
    // One line, with the way out: never "move it away" for the confirmation list.
    expect(read.stderr).toBe(`✗ ${refusal(name)}\n`);
    // The project's own entry too: a typed name is looked up among the global aliases first.
    const own = finishes(['get', 'k.v']);
    expect(own.status, own.all).toBe(1);
    expect(own.stderr).toBe(`✗ ${refusal(name)}\n`);
    // What does not reach the global store answers as ever.
    expect(ok(['config', 'get', 'theme']).stderr).toBe('');
    expect(ok(['--version']).stderr).toBe('');

    for (const args of reads()) finishes(args);
    // The refusal comes before the backup a reset takes first.
    const reset = finishes(['data', 'reset', 'entries', '-G', '--force']);
    expect(reset.status, reset.all).toBe(1);
    expect(reset.stderr).toBe(`✗ ${refusal(name)}\n`);
    for (const args of writes()) finishes(args);

    expect(fs.lstatSync(at(name)).isFIFO(), 'left in place').toBe(true);
    expectNoStore();
    expectLegacyUntouched(written, name);
  }, 120_000);

  it('confirm.json: the flagged entry is not migrated without its flag, and does not run', () => {
    const written = legacyStore('confirm.json');
    fifo(at('confirm.json'));
    for (const args of [['run', '-G', 'a.b'], ['run', '-G', 'a.b', '-y'], ['run', 'al', '-y'], ['set', '-G', 'z.z', '1'], ['run', '-G', 'a.b', '-y']]) {
      const r = finishes(args);
      expect(r.status, args.join(' ')).toBe(1);
      expect(r.stderr, args.join(' ')).toBe(`✗ ${refusal('confirm.json')}\n`);
    }
    expect(fs.existsSync(ran())).toBe(false);
    expectNoStore();
    expectLegacyUntouched(written, 'confirm.json');
  }, 60_000);

  it.each(LEGACY)('%s: the MCP server starts, and answers', name => {
    const written = legacyStore(name);
    fifo(at(name));
    const r = mcp([
      ['reverie_context', {}], ['reverie_get', { key: 'k.v' }], ['reverie_get', { key: 'a.b', scope: 'global' }],
      ['reverie_run', { key: 'a.b', scope: 'global', force: true }], ['reverie_set', { key: 'z.z', value: '1', scope: 'global' }],
    ]);
    expect(r.status, r.stderr).toBe(0);
    expect(r.initialized).toBe(true);
    // The project's front page is the project store's alone.
    expect(r.replies[0]).toContain('k.v');
    expect(r.errors[0]).toBe(false);
    // Each tool that reaches the global store: an error result, not a protocol error.
    for (const i of [1, 2, 3, 4]) {
      expect(r.replies[i], `call ${i}`).toBe(refusal(name));
      expect(r.errors[i], `call ${i}`).toBe(true);
    }
    expect(fs.existsSync(ran())).toBe(false);
    expectNoStore();
    expectLegacyUntouched(written, name);
  }, 60_000);
});

describe('#305 F129: a FIFO at a legacy file\'s path, beside a global store', () => {
  // F141: the store was read, with a warning. Beside a store directory the
  // global store is not available, and no command waits on the FIFO to say so.
  it.each(LEGACY)('%s: every command finishes; the global store is refused, and nothing is renamed aside', name => {
    ok(['set', '-G', 'g.v', `touch ${ran()}`, '--confirm']);
    const written = legacyStore(name);
    fifo(at(name));

    const read = finishes(['get', '-G', 'g.v']);
    expect(read.status, read.all).toBe(1);
    expect(read.stderr).toContain(`✗ ${besideStore(present())}`);
    expect(read.stderr).toEndWith(`${onceRead(name)}\n`);
    expect(finishes(['run', '-G', 'g.v', '-y']).status).toBe(1);
    expect(fs.existsSync(ran())).toBe(false);

    for (const args of reads()) finishes(args);
    const reset = finishes(['data', 'reset', 'entries', '-G', '--force']);
    expect(reset.status, reset.all).toBe(1);
    expect(reset.stderr).toContain(`✗ ${besideStore(present())}`);
    expect(fs.existsSync(at('.backups')), 'no backup').toBe(false);
    expect(fs.existsSync(path.join(globalStore(), 'g.v.json')), 'the reset removed nothing').toBe(true);

    for (const args of writes()) finishes(args);
    const server = mcp([['reverie_context', { scope: 'global' }], ['reverie_get', { key: 'g.v', scope: 'global' }], ['reverie_reset', { type: 'entries', scope: 'global' }], ['reverie_get', { key: 'g.v', scope: 'global' }]]);
    expect(server.status, server.stderr).toBe(0);
    expect(server.errors.slice(1)).toEqual([true, true, true]);
    expect(server.replies[1]).toStartWith(besideStore(present()));
    expect(server.replies[2]).toStartWith(besideStore(present()));
    expect(server.replies[3]).toBe(server.replies[1]);
    expect(fs.lstatSync(at(name)).isFIFO(), 'left in place').toBe(true);
    expect(fs.existsSync(path.join(globalStore(), 'g.v.json')), 'the store is as it was').toBe(true);
    expectLegacyUntouched(written, name);
  }, 120_000);
});

describe('#305 F129: a legacy file that is not a regular file is not an absent one', () => {
  const kinds: [string, (p: string) => void, (st: fs.Stats) => boolean][] = [
    ['a directory', p => { fs.mkdirSync(p); }, st => st.isDirectory()],
    ['a socket', socket, st => st.isSocket()],
    ['a symbolic link to a FIFO', p => { fifo(path.join(root, 'pipe')); fs.symlinkSync(path.join(root, 'pipe'), p); }, st => st.isSymbolicLink()],
    ['a symbolic link to a directory', p => { fs.mkdirSync(path.join(root, 'dir')); fs.symlinkSync(path.join(root, 'dir'), p); }, st => st.isSymbolicLink()],
  ];

  it.each(kinds)('confirm.json as %s: the migration refuses, and the entry it flagged does not run', (_, make, still) => {
    const written = legacyStore('confirm.json');
    make(at('confirm.json'));
    const read = finishes(['get', '-G', 'a.b']);
    expect(read.status, read.all).toBe(1);
    expect(read.stderr).toBe(`✗ ${refusal('confirm.json')}\n`);
    for (const args of [['run', '-G', 'a.b'], ['run', '-G', 'a.b', '-y'], ['context', '-G'], ['info'], ['lint', '-G'], ['set', '-G', 'z.z', '1'], ['data', 'reset', 'entries', '-G', '--force']]) finishes(args);
    expect(fs.existsSync(ran())).toBe(false);
    expectNoStore();
    expect(still(fs.lstatSync(at('confirm.json'))), 'left in place').toBe(true);
    expectLegacyUntouched(written, 'confirm.json');
  }, 60_000);
});

describe('#305 F129: while the migration refuses, there is no global store', () => {
  const inTheWay: [string, (p: string) => void, string][] = [
    ['a FIFO', fifo, 'is not a regular file'],
    ['a truncated file', p => { fs.writeFileSync(p, '{"a.b": '); }, 'is not valid JSON'],
  ];

  it.each(inTheWay)('confirm.json as %s: a write is refused and makes no store; once the list is in place, everything migrates', (_, make, why) => {
    const written = legacyStore('confirm.json');
    make(at('confirm.json'));

    const write = finishes(['set', '-G', 'x', '1']);
    expect(write.status, write.all).toBe(1);
    expect(write.stderr).toBe(`✗ ${refusal('confirm.json', why)}\n`);
    const envelope = JSON.parse(finishes(['set', '-G', 'x', '1', '--json']).stdout) as { ok: boolean; error: { code: string; message: string } };
    expect(envelope.ok).toBe(false);
    expect(envelope.error).toEqual({ code: 'IO', message: refusal('confirm.json', why) });
    // A read too, and not as a miss.
    const miss = JSON.parse(finishes(['get', '-G', 'no.such', '--json']).stdout) as { error: { code: string } };
    expect(miss.error.code).toBe('IO');
    expectNoStore();
    expectLegacyUntouched(written, 'confirm.json');

    // The file dealt with, the next command migrates as if nothing had happened.
    fs.rmSync(at('confirm.json'));
    fs.writeFileSync(at('confirm.json'), LEGACY_FILES['confirm.json']());
    const read = ok(['get', '-G', 'a.b']);
    expect(read.stdout).toContain('touch');
    expect(read.stderr).toBe('');
    expectMigrated(['entries.json', 'aliases.json', 'confirm.json']);
    // The flag came with it: the entry asks.
    const run = finishes(['run', '-G', 'a.b']);
    expect(run.status, run.all).toBe(1);
    expect(run.stderr).toContain('requires confirmation');
    expect(fs.existsSync(ran())).toBe(false);
    ok(['set', '-G', 'x', '1']);
  }, 60_000);

  // A truncated file, which no read waits on: the session's requests have a timeout of their own.
  it('one MCP session: refused, then the file is repaired, then it answers, with no restart', async () => {
    const written = legacyStore('confirm.json');
    fs.writeFileSync(at('confirm.json'), '{"a.b": ');
    const session = await openMcpSession({ cwd: proj, env: env() });
    try {
      const refused: [string, Record<string, unknown>][] = [
        ['reverie_set', { key: 'x', value: '1', scope: 'global' }], ['reverie_get', { key: 'a.b', scope: 'global' }],
        ['reverie_run', { key: 'a.b', scope: 'global', force: true }], ['reverie_get', { key: 'k.v' }], ['reverie_set', { key: 'x', value: '1', scope: 'global' }],
      ];
      for (const [tool, args] of refused) {
        const r = await session.call(tool, args);
        expect(r.isError, tool).toBe(true);
        expect(r.content.map(c => c.text).join('\n'), tool).toBe(refusal('confirm.json', 'is not valid JSON'));
      }
      expect(fs.existsSync(ran())).toBe(false);
      expectNoStore();
      expectLegacyUntouched({ ...written, 'confirm.json': '{"a.b": ' });

      fs.writeFileSync(at('confirm.json'), LEGACY_FILES['confirm.json']());
      const read = await session.call('reverie_get', { key: 'a.b', scope: 'global' });
      expect(read.isError).not.toBe(true);
      expect(read.content[0].text).toContain('touch');
      expectMigrated(['entries.json', 'aliases.json', 'confirm.json']);
      const run = await session.call('reverie_run', { key: 'a.b', scope: 'global' });
      expect(run.content[0].text).toContain('requires confirmation');
      expect(fs.existsSync(ran())).toBe(false);
      const write = await session.call('reverie_set', { key: 'x', value: '1', scope: 'global' });
      expect(write.isError).not.toBe(true);
      expect(ok(['get', '-G', 'x']).stdout).toContain('1');
    } finally {
      session.close();
    }
  }, 60_000);
});

describe('#305 F129: a legacy file that cannot be read as a JSON object stops the whole migration', () => {
  const truncate = (p: string): string => {
    const text = fs.readFileSync(p, 'utf8').slice(0, -2);
    fs.writeFileSync(p, text);
    return text;
  };
  /** The file, how it is broken (its bytes then, or undefined when they are as written), what the refusal says of it, and its repair. */
  const cases: [string, string, (p: string) => string | undefined, string, (p: string, bytes: string) => void][] = [
    ['confirm.json', 'truncated', truncate, 'is not valid JSON', (p, bytes) => { fs.writeFileSync(p, bytes); }],
    ['confirm.json', 'a JSON array', p => { fs.writeFileSync(p, '["a.b"]'); return '["a.b"]'; }, 'does not hold a JSON object', (p, bytes) => { fs.writeFileSync(p, bytes); }],
    ['confirm.json', 'unreadable', p => { fs.chmodSync(p, 0o000); return undefined; }, 'cannot be read (permission denied, EACCES)', p => { fs.chmodSync(p, 0o600); }],
    ['entries.json', 'truncated', truncate, 'is not valid JSON', (p, bytes) => { fs.writeFileSync(p, bytes); }],
    ['aliases.json', 'truncated', truncate, 'is not valid JSON', (p, bytes) => { fs.writeFileSync(p, bytes); }],
    // Before the rename, entries only, beside the other two.
    ['data.json', 'truncated', truncate, 'is not valid JSON', (p, bytes) => { fs.writeFileSync(p, bytes); }],
  ];
  // Root reads a file whatever its mode.
  const run = cases.filter(([, how]) => how !== 'unreadable' || process.getuid?.() !== 0);

  it.each(run)('%s, %s: nothing is migrated, renamed or overwritten, and the flagged entry does not run', (name, _how, breakIt, why, repair) => {
    const written = legacyStore(name === 'data.json' ? 'entries.json' : 'data.json');
    const asWritten = written[name];
    const broken = breakIt(at(name));
    if (broken !== undefined) written[name] = broken;

    const gated = finishes(['run', '-G', 'a.b']);
    expect(gated.status, gated.all).toBe(1);
    expect(gated.stderr).toBe(`✗ ${refusal(name, why)}\n`);
    for (const args of [['run', '-G', 'a.b', '-y'], ['run', 'al', '-y'], ['set', '-G', 'x', '1'], ['get', '-G'], ['data', 'reset', 'all', '-G', '--force']]) {
      const r = finishes(args);
      expect(r.status, args.join(' ')).toBe(1);
      expect(r.stderr, args.join(' ')).toBe(`✗ ${refusal(name, why)}\n`);
    }
    expect(fs.existsSync(ran()), 'the flagged entry did not run').toBe(false);
    expectNoStore();
    if (broken === undefined) fs.chmodSync(at(name), 0o600);   // to compare its bytes
    expectLegacyUntouched(written);

    repair(at(name), asWritten);
    const read = ok(['get', '-G', 'a.b']);
    expect(read.stdout).toContain('touch');
    expect(read.stderr).toBe('');
    expectMigrated(Object.keys(written));
    const asked = finishes(['run', '-G', 'a.b']);
    expect(asked.status, asked.all).toBe(1);
    expect(asked.stderr).toContain('requires confirmation');
    expect(fs.existsSync(ran())).toBe(false);
  }, 60_000);

  it('a truncated unified data.json is not overwritten with an empty store', () => {
    const unified = JSON.stringify({ entries: { a: { b: `touch ${ran()}` } }, aliases: { al: 'a.b' }, confirm: { 'a.b': true } });
    const written = { 'data.json': unified.slice(0, -3) };
    fs.writeFileSync(at('data.json'), written['data.json']);
    for (const args of [['run', '-G', 'a.b'], ['set', '-G', 'x', '1'], ['get', '-G']]) {
      const r = finishes(args);
      expect(r.status, args.join(' ')).toBe(1);
      expect(r.stderr, args.join(' ')).toBe(`✗ ${refusal('data.json', 'is not valid JSON')}\n`);
    }
    expectNoStore();
    expectLegacyUntouched(written);

    fs.writeFileSync(at('data.json'), unified);
    expect(ok(['get', '-G', 'a.b']).stdout).toContain('touch');
    expectMigrated(['data.json']);
    expect(finishes(['run', '-G', 'a.b']).status).toBe(1);
    expect(fs.existsSync(ran())).toBe(false);
  }, 60_000);

  // A unified data.json has sections, and each one that is there has to be a JSON object.
  const unifiedFile = (sections: Record<string, unknown> = {}): string =>
    JSON.stringify({ entries: { a: { b: `touch ${ran()}` } }, aliases: { al: 'a.b' }, confirm: { 'a.b': true }, ...sections });
  const brokenSections: [string, string, unknown][] = [
    ['confirm', 'a number', 7], ['confirm', 'an array', ['a.b']], ['confirm', 'null', null],
    ['aliases', 'a number', 7], ['entries', 'null', null], ['entries', 'an array', []],
  ];

  it.each(brokenSections)('a unified data.json whose %s is %s: nothing is migrated, and the flagged entry does not run unasked', (section, _what, value) => {
    const written = { 'data.json': unifiedFile({ [section]: value }) };
    fs.writeFileSync(at('data.json'), written['data.json']);
    const why = `holds ${section === 'entries' ? 'an' : 'a'} "${section}" section that is not a JSON object`;
    for (const args of [['run', '-G', 'a.b'], ['run', '-G', 'a.b', '-y'], ['set', '-G', 'x', '1'], ['get', '-G']]) {
      const r = finishes(args);
      expect(r.status, args.join(' ')).toBe(1);
      expect(r.stderr, args.join(' ')).toBe(`✗ ${refusal('data.json', why)}\n`);
    }
    expect(fs.existsSync(ran()), 'the flagged entry did not run').toBe(false);
    expectNoStore();
    expectLegacyUntouched(written);

    // The section repaired, the store migrates with its flags.
    fs.writeFileSync(at('data.json'), unifiedFile());
    expect(ok(['get', '-G', 'a.b']).stdout).toContain('touch');
    expectMigrated(['data.json']);
    const asked = finishes(['run', '-G', 'a.b']);
    expect(asked.status, asked.all).toBe(1);
    expect(asked.stderr).toContain('requires confirmation');
    expect(fs.existsSync(ran())).toBe(false);
  }, 60_000);

  // As before the fix: a section that is absent is an empty one.
  it('a unified data.json with no confirm section still migrates, with an empty list', () => {
    fs.writeFileSync(at('data.json'), JSON.stringify({ entries: { a: { b: `touch ${ran()}` } }, aliases: { al: 'a.b' } }));
    const read = ok(['get', '-G', 'a.b']);
    expect(read.stdout).toContain('touch');
    expect(read.stderr).toBe('');
    expect(JSON.parse(fs.readFileSync(path.join(globalStore(), '_confirm.json'), 'utf8'))).toEqual({});
    expect(JSON.parse(fs.readFileSync(path.join(globalStore(), '_aliases.json'), 'utf8'))).toEqual({ al: 'a.b' });
    expect(fs.existsSync(at('data.json.backup'))).toBe(true);
  }, 60_000);

  // As before the fix: only the file's own members are sections. What `entries` holds is entries, whatever their names.
  it('a unified data.json whose entries are named confirm, aliases and entries still migrates', () => {
    const entries = { a: { b: `touch ${ran()}` }, confirm: 'a note', aliases: { x: 'another' }, entries: { y: 'a third' } };
    fs.writeFileSync(at('data.json'), unifiedFile({ entries }));
    const read = ok(['get', '-G', 'confirm']);
    expect(read.stdout).toContain('a note');
    expect(read.stderr).toBe('');
    expect(ok(['get', '-G', 'aliases.x']).stdout).toContain('another');
    expect(ok(['get', '-G', 'entries.y']).stdout).toContain('a third');
    expectMigrated(['data.json']);
    const asked = finishes(['run', '-G', 'a.b']);
    expect(asked.status, asked.all).toBe(1);
    expect(asked.stderr).toContain('requires confirmation');
    expect(fs.existsSync(ran())).toBe(false);
  }, 60_000);

  // As before the fix: with no `entries` object the whole file is the entries, and has no sections.
  it('a data.json from before the rename, with entries named confirm and aliases, still migrates: they are entries', () => {
    fs.writeFileSync(at('data.json'), JSON.stringify({ a: { b: `touch ${ran()}` }, confirm: 'a note', aliases: 'another' }));
    fs.writeFileSync(at('confirm.json'), LEGACY_FILES['confirm.json']());
    const read = ok(['get', '-G', 'confirm']);
    expect(read.stdout).toContain('a note');
    expect(read.stderr).not.toContain('legacy store file');
    expect(ok(['get', '-G', 'aliases']).stdout).toContain('another');
    expect(JSON.parse(fs.readFileSync(path.join(globalStore(), '_confirm.json'), 'utf8'))).toEqual({ 'a.b': true });
    const asked = finishes(['run', '-G', 'a.b']);
    expect(asked.status, asked.all).toBe(1);
    expect(asked.stderr).toContain('requires confirmation');
    expect(fs.existsSync(ran())).toBe(false);
  }, 60_000);

  // As before the fix, on both counts.
  it.each([['empty', ''], ['whitespace only', ' \n']])('a confirm.json that is %s still reads as an empty list', (_, text) => {
    legacyStore('confirm.json');
    fs.writeFileSync(at('confirm.json'), text);
    const read = ok(['get', '-G', 'a.b']);
    expect(read.stderr).toBe('');
    expect(JSON.parse(fs.readFileSync(path.join(globalStore(), '_confirm.json'), 'utf8'))).toEqual({});
    expect(fs.existsSync(at('confirm.json.backup'))).toBe(true);
  }, 60_000);

  // As before the fix: the list is migrated as it is, the store reads no list that holds anything but `true`, and so every entry asks.
  it.each([['false', false], ['1', 1], ['"yes"', 'yes']])('a confirm.json that parses, with the value %s, still migrates as it is: the store refuses that list, and the entry asks', (_, value) => {
    legacyStore('confirm.json');
    fs.writeFileSync(at('confirm.json'), JSON.stringify({ 'a.b': value }));
    const read = ok(['get', '-G', 'a.b']);
    expect(read.stderr).not.toContain('legacy store file');
    expect(JSON.parse(fs.readFileSync(path.join(globalStore(), '_confirm.json'), 'utf8'))).toEqual({ 'a.b': value });
    expect(fs.existsSync(at('confirm.json.backup'))).toBe(true);
    const asked = finishes(['run', '-G', 'a.b']);
    expect(asked.status, asked.all).toBe(1);
    expect(asked.stderr).toContain('✗ Entry requires confirmation.');
    expect(asked.stderr).toContain(`${path.join(globalStore(), '_confirm.json')} is not a valid store file — every entry is treated as requiring confirmation to run.`);
    expect(fs.existsSync(ran()), 'the entry did not run unasked').toBe(false);
  }, 60_000);

  // F141: the store was read, with one warning a process. The global store is not available.
  it.each(['data.json', 'confirm.json'] as const)('a truncated %s beside a global store: refused, and nothing is renamed or overwritten', name => {
    ok(['set', '-G', 'g.v', `touch ${ran()}`, '--confirm']);
    const written = legacyStore(name === 'data.json' ? 'entries.json' : 'data.json');
    written[name] = truncate(at(name));

    for (const args of [['get', '-G', 'g.v'], ['set', '-G', 'h.v', '1'], ['run', '-G', 'g.v', '-y'], ['get', '-G', 'a.b']]) {
      const r = finishes(args);
      expect(r.status, `${args.join(' ')}: ${r.all}`).toBe(1);
      expect(r.stderr, args.join(' ')).toContain(`✗ ${besideStore(present())}`);
      expect(r.stderr, args.join(' ')).toEndWith(`${onceRead(name, 'is not valid JSON')}\n`);
    }
    expect(fs.existsSync(ran())).toBe(false);
    expect(fs.existsSync(path.join(globalStore(), 'h.v.json')), 'the refused write wrote nothing').toBe(false);
    expectLegacyUntouched(written);

    const server = mcp([['reverie_get', { key: 'g.v', scope: 'global' }], ['reverie_get', { key: 'h.v', scope: 'global' }], ['reverie_set', { key: 'i.v', value: '1', scope: 'global' }]]);
    expect(server.status, server.stderr).toBe(0);
    expect(server.errors).toEqual([true, true, true]);
    for (const reply of server.replies) expect(reply).toStartWith(besideStore(present()));
    expectLegacyUntouched(written);
  }, 60_000);
});

describe('#305 F129: a symbolic link at a legacy file\'s path', () => {
  it('one to a regular file is followed, as before: the flag it holds is migrated', () => {
    legacyStore('confirm.json');
    fs.writeFileSync(path.join(root, 'flags.json'), LEGACY_FILES['confirm.json']());
    fs.symlinkSync(path.join(root, 'flags.json'), at('confirm.json'));
    const read = ok(['get', '-G', 'a.b']);
    expect(read.stderr).not.toContain('legacy store file');
    expect(JSON.parse(fs.readFileSync(path.join(globalStore(), '_confirm.json'), 'utf8'))).toEqual({ 'a.b': true });
    expect(finishes(['run', '-G', 'a.b']).status).toBe(1);
    expect(fs.existsSync(ran())).toBe(false);
  }, 60_000);

  // It read as no file: the store was migrated with no flag, and the entry ran unasked.
  it('confirm.json as a link that leads to no file: the flagged entry does not run; once its target holds the list, the store migrates', () => {
    const written = legacyStore('confirm.json');
    fs.symlinkSync(path.join(root, 'flags.json'), at('confirm.json'));
    for (const args of [['run', '-G', 'a.b'], ['run', '-G', 'a.b', '-y'], ['run', 'al', '-y'], ['set', '-G', 'x', '1'], ['get', '-G']]) {
      const r = finishes(args);
      expect(r.status, args.join(' ')).toBe(1);
      expect(r.stderr, args.join(' ')).toBe(`✗ ${refusal('confirm.json', NO_TARGET)}\n`);
    }
    expect(fs.existsSync(ran()), 'the flagged entry did not run').toBe(false);
    expectNoStore();
    expect(fs.lstatSync(at('confirm.json')).isSymbolicLink(), 'left in place').toBe(true);
    expect(fs.existsSync(path.join(root, 'flags.json')), 'no target was made').toBe(false);
    expectLegacyUntouched(written, 'confirm.json');

    // The target written, with the flag: the next command migrates, and the entry asks.
    fs.writeFileSync(path.join(root, 'flags.json'), LEGACY_FILES['confirm.json']());
    const read = ok(['get', '-G', 'a.b']);
    expect(read.stdout).toContain('touch');
    expect(read.stderr).toBe('');
    expectMigrated(['entries.json', 'aliases.json', 'confirm.json']);
    const asked = finishes(['run', '-G', 'a.b']);
    expect(asked.status, asked.all).toBe(1);
    expect(asked.stderr).toContain('requires confirmation');
    expect(fs.existsSync(ran())).toBe(false);
  }, 60_000);

  // Each of the four, by the one rule: a store was migrated without the file, and the rest renamed aside.
  it.each(LEGACY)('%s as a link that leads to no file: refused, and nothing is renamed', name => {
    const written = legacyStore(name, false);
    fs.symlinkSync(path.join(root, 'nothing.json'), at(name));
    for (const args of [['get', '-G'], ['set', '-G', 'x', '1'], ['data', 'reset', 'all', '-G', '--force']]) {
      const r = finishes(args);
      expect(r.status, args.join(' ')).toBe(1);
      expect(r.stderr, args.join(' ')).toBe(`✗ ${refusal(name, NO_TARGET)}\n`);
    }
    expectNoStore();
    expect(fs.lstatSync(at(name)).isSymbolicLink(), 'left in place').toBe(true);
    expectLegacyUntouched(written, name);
  }, 60_000);

  it('one that leads to no file, beside a global store: refused, and nothing is renamed', () => {
    ok(['set', '-G', 'g.v', '1']);
    const written = legacyStore('confirm.json');
    fs.symlinkSync(path.join(root, 'nothing.json'), at('confirm.json'));
    for (const args of [['get', '-G', 'g.v'], ['set', '-G', 'h.v', '1']]) {
      const r = finishes(args);
      expect(r.status, `${args.join(' ')}: ${r.all}`).toBe(1);
      expect(r.stderr, args.join(' ')).toContain(`✗ ${besideStore(present())}`);
      expect(r.stderr, args.join(' ')).toEndWith(`${onceRead('confirm.json', NO_TARGET)}\n`);
    }
    expect(fs.lstatSync(at('confirm.json')).isSymbolicLink(), 'left in place').toBe(true);
    expectLegacyUntouched(written, 'confirm.json');
  }, 60_000);
});

describe('#305 F129: a FIFO at config.json', () => {
  it('every command finishes, on the default settings', () => {
    fifo(at('config.json'));
    const read = finishes(['get', 'k.v']);
    expect(read.status, read.all).toBe(0);
    expect(read.stdout).toContain('echo hi');
    expect(read.stderr).toBe(`${configWarning()}\n`);
    expect(ok(['config', 'get', 'theme']).stdout).toContain('default');

    for (const args of [...reads(), ...writes()]) finishes(args);
    // No legacy file is in the way of this reset's backup.
    ok(['set', '-G', 'z.z', '1']);
    ok(['data', 'reset', 'entries', '-G', '--force']);
    expect(fs.lstatSync(at('config.json')).isFIFO(), 'left in place').toBe(true);
  }, 120_000);

  it('config set and config unset refuse, and write nothing', () => {
    fifo(at('config.json'));
    for (const args of [['config', 'set', 'theme', 'dark'], ['config', 'unset', 'theme']]) {
      const r = finishes(args);
      expect(r.status, r.all).toBe(1);
      expect(r.stderr).toContain(`Refusing to read a config file that is not a regular file: ${at('config.json')}`);
    }
    expect(fs.lstatSync(at('config.json')).isFIFO(), 'left in place').toBe(true);
    expect(fs.existsSync(at('config.format'))).toBe(false);
  }, 60_000);

  it('it is treated as a directory there is: the same exit codes, and the same warning but for its reason', () => {
    const commands = [['get', 'k.v'], ['get', '-G', 'a.b'], ['context'], ['info'], ['lint'], ['config'], ['config', 'get', 'theme'], ['config', 'set', 'theme', 'dark'], ['config', 'unset', 'theme']];
    // The reason is the system's for a directory (EISDIR) and the refusal's for a FIFO, in the warning and in a write's own error.
    const lessReason = (stderr: string) => stderr
      .replace(/could not be read \(.*\); using/, 'could not be read (…); using')
      .replace(/^✗ (EISDIR|Refusing to read a config file that is not a regular file).*$/m, '✗ …');
    fs.mkdirSync(at('config.json'));
    const directory = commands.map(args => finishes(args));
    fifo(at('config.json'));
    const pipe = commands.map(args => finishes(args));
    commands.forEach((args, i) => {
      expect(pipe[i].status, args.join(' ')).toBe(directory[i].status);
      expect(pipe[i].stdout, args.join(' ')).toBe(directory[i].stdout);
      expect(pipe[i].stderr, args.join(' ')).toContain(configWarning());
      expect(lessReason(pipe[i].stderr), args.join(' ')).toBe(lessReason(directory[i].stderr));
    });
  }, 120_000);

  it('the MCP server starts, answers, and refuses a config write', () => {
    fifo(at('config.json'));
    const r = mcp([['reverie_context', {}], ['reverie_get', { key: 'k.v' }], ['reverie_config_get', {}], ['reverie_config_set', { key: 'theme', value: 'dark' }]]);
    expect(r.status, r.stderr).toBe(0);
    expect(r.initialized).toBe(true);
    expect(r.replies[0]).toContain('k.v');
    expect(r.replies[1]).toContain('echo hi');
    expect(r.replies[2]).toContain('theme: default');
    expect(r.replies[3]).toContain('Refusing to read a config file that is not a regular file');
    expect(r.stderr).toContain(configWarning());
    expect(fs.lstatSync(at('config.json')).isFIFO(), 'left in place').toBe(true);
  }, 60_000);

  it('a symbolic link there is treated as before: followed to a regular file, no file when it leads nowhere, refused when it leads to a FIFO', () => {
    fs.writeFileSync(path.join(root, 'settings.json'), JSON.stringify({ _format: 2, theme: 'dark' }));
    fs.symlinkSync(path.join(root, 'settings.json'), at('config.json'));
    const followed = ok(['config', 'get', 'theme']);
    expect(followed.stdout).toContain('dark');
    expect(followed.stderr).toBe('');

    fs.rmSync(at('config.json'));
    fs.symlinkSync(path.join(root, 'nothing.json'), at('config.json'));
    const nowhere = ok(['config', 'get', 'theme']);
    expect(nowhere.stdout).toContain('default');
    expect(nowhere.stderr).toBe('');

    fs.rmSync(at('config.json'));
    fifo(path.join(root, 'pipe'));
    fs.symlinkSync(path.join(root, 'pipe'), at('config.json'));
    const refused = finishes(['config', 'get', 'theme']);
    expect(refused.status, refused.all).toBe(0);
    expect(refused.stdout).toContain('default');
    expect(refused.stderr).toBe(`${configWarning()}\n`);
  }, 60_000);
});

describe('#305 F129: each of the five paths, command by command', () => {
  // The commands the item names, each on its own against a FIFO placed before it runs.
  const named = (): string[][] => [
    ['get', 'k.v'], ['context'], ['set', 'p.q', '1'], ['data', 'export', 'all', '-o', path.join(root, 'out.json')], ['data', 'reset', 'all', '--force'], ['info'], ['lint'],
    ['get', '-G'], ['context', '-G'], ['set', '-G', 'z.z', '1'], ['data', 'export', 'all', '-G', '-o', path.join(root, 'out-g.json')], ['data', 'reset', 'all', '-G', '--force'], ['lint', '-G'],
  ];

  it.each(FIVE)('%s', name => {
    for (const args of named()) {
      fs.rmSync(dataDir, { recursive: true, force: true });
      fs.mkdirSync(dataDir);
      // No `data.json` beside a FIFO at `entries.json`: with one, the migration never read `entries.json`.
      if (name !== 'config.json') legacyStore(name, false);
      fifo(at(name));
      finishes(args);
      expect(fs.lstatSync(at(name)).isFIFO(), `${args.join(' ')} left it in place`).toBe(true);
    }
    const server = mcp([['reverie_context', {}]]);
    expect(server.status, server.stderr).toBe(0);
    expect(server.initialized).toBe(true);
    expect(server.replies[0]).toBeDefined();
  }, 120_000);
});

describe('#305 F138: a legacy migration that does not finish leaves the global store unavailable', () => {
  /** What every command that reaches the global store answers, up to the reason. */
  const notMigrated = () => `The global store is not available: the legacy store in ${dataDir} was not migrated, and nothing reads or writes an empty store in its place. What stopped it: `;
  const lock = () => at('store.lock');
  /** The store lock, as a command that is migrating holds it: fresh for the whole test. */
  const holdLock = (): void => {
    fs.writeFileSync(lock(), '');
    const later = new Date(Date.now() + 120_000);
    fs.utimesSync(lock(), later, later);
  };
  /** The same lock, left by a process that died longer ago than a lock stays fresh. */
  const ageLock = (): void => {
    const before = new Date(Date.now() - 60_000);
    fs.utimesSync(lock(), before, before);
  };
  /** The unified file of a store whose first stage is done, as a killed migration leaves it. */
  const unified = (): string => JSON.stringify({ entries: { a: { b: `touch ${ran()}` } }, aliases: { al: 'a.b' }, confirm: { 'a.b': true, 'k.v': true } });
  const refused = (r: ReturnType<typeof rvr>, what: string): void => {
    expect(r.status, `${what}: ${r.all}`).toBe(1);
    expect(r.stderr, what).toStartWith(`✗ ${notMigrated()}`);
  };

  it('the store lock held by another command: nothing runs, nothing is exported, and no store directory is made', () => {
    legacyStore('data.json');
    holdLock();
    const out = path.join(root, 'out-confirm.json');
    for (const args of [['run', '-G', 'a.b'], ['run', '-G', 'a.b', '-y'], ['run', 'al', '-y'], ['set', '-G', 'x', '1'], ['get', '-G'], ['data', 'export', 'confirm', '-G', '-o', out]]) {
      const r = finishes(args);
      refused(r, args.join(' '));
      expect(r.stderr, args.join(' ')).toContain('Unable to acquire lock');
    }
    const json = JSON.parse(finishes(['--json', 'run', '-G', 'a.b']).stdout) as { ok: boolean; error: { code: string } };
    expect(json.ok).toBe(false);
    expect(json.error.code).toBe('IO');
    expect(fs.existsSync(ran()), 'the flagged entry did not run').toBe(false);
    expect(fs.existsSync(out), 'no export was written').toBe(false);
    expectNoStore();

    // Released: the next command migrates the whole store, its flag included.
    fs.rmSync(lock());
    expect(ok(['get', '-G', 'a.b']).stdout).toContain('touch');
    expectMigrated(['data.json']);
    const asked = finishes(['run', '-G', 'a.b']);
    expect(asked.status, asked.all).toBe(1);
    expect(asked.stderr).toContain('requires confirmation');
    expect(fs.existsSync(ran())).toBe(false);
  }, 60_000);

  it('a project entry that only the legacy list flags does not run while that store is not migrated, in any output mode', () => {
    // Written before the legacy store is there: the write would migrate it.
    ok(['set', 'k.v', `touch ${ran()}`]);
    expect(fs.existsSync(globalStore())).toBe(false);
    fs.writeFileSync(at('data.json'), unified());
    holdLock();
    for (const args of [['run', 'k.v'], ['--json', 'run', 'k.v'], ['run', 'k.v', '--json']]) {
      const r = finishes(args);
      expect(r.status, `${args.join(' ')}: ${r.all}`).toBe(1);
      expect(r.all, args.join(' ')).toContain('was not migrated');
    }
    const byEnv = spawnSync('bun', [CLI, 'run', 'k.v'], { cwd: proj, env: { ...env(), RVR_OUTPUT: 'json' }, input: '', timeout: KILL_MS, killSignal: 'SIGKILL' });
    expect(byEnv.status).toBe(1);
    expect((JSON.parse(byEnv.stdout.toString()) as { error: { code: string } }).error.code).toBe('IO');
    const server = mcp([['reverie_run', { key: 'k.v' }], ['reverie_run', { key: 'k.v', scope: 'project' }]]);
    expect(server.status, server.stderr).toBe(0);
    expect(server.errors).toEqual([true, true]);
    expect(fs.existsSync(ran()), 'the flagged entry did not run').toBe(false);
    expectNoStore();

    fs.rmSync(lock());
    const asked = finishes(['run', 'k.v']);
    expect(asked.status, asked.all).toBe(1);
    expect(asked.stderr).toContain('requires confirmation');
    expect(fs.existsSync(ran())).toBe(false);
  }, 60_000);

  it('a migration killed part-way: a write makes no store directory beside the legacy file, and the store migrates whole once the lock is stale', () => {
    // As a kill under 1.3.0 leaves it: the unified file, a half-written store.tmp, and the lock.
    fs.writeFileSync(at('data.json'), unified());
    fs.mkdirSync(at('store.tmp'));
    fs.writeFileSync(path.join(at('store.tmp'), 'a.b.json'), '{"value": "tou');
    holdLock();
    refused(finishes(['set', '-G', 'x', '1']), 'set -G x 1');
    refused(finishes(['get', '-G', 'a.b']), 'get -G a.b');
    expectNoStore();
    expect(fs.readFileSync(at('data.json'), 'utf8')).toBe(unified());

    ageLock();
    expect(ok(['get', '-G', 'a.b']).stdout).toContain('touch');
    expect(JSON.parse(fs.readFileSync(path.join(globalStore(), '_confirm.json'), 'utf8'))).toEqual({ 'a.b': true, 'k.v': true });
    expect(JSON.parse(fs.readFileSync(path.join(globalStore(), '_aliases.json'), 'utf8'))).toEqual({ al: 'a.b' });
    expect(fs.existsSync(at('data.json.backup'))).toBe(true);
    // #305 F147: the migration deletes no directory it finds. That one is left as it is (it was cleared).
    expect(fs.readFileSync(path.join(at('store.tmp'), 'a.b.json'), 'utf8')).toBe('{"value": "tou');
    const asked = finishes(['run', '-G', 'a.b']);
    expect(asked.status, asked.all).toBe(1);
    expect(asked.stderr).toContain('requires confirmation');
    expect(fs.existsSync(ran())).toBe(false);
  }, 60_000);

  it('one MCP session: refused while the lock is held, and the next call after it is released migrates', async () => {
    legacyStore('data.json');
    holdLock();
    const session = await openMcpSession({ cwd: proj, env: env() });
    try {
      for (const [tool, args] of [['reverie_get', { key: 'a.b', scope: 'global' }], ['reverie_run', { key: 'a.b', scope: 'global', force: true }], ['reverie_set', { key: 'x', value: '1', scope: 'global' }]] as [string, Record<string, unknown>][]) {
        const r = await session.call(tool, args);
        expect(r.isError, tool).toBe(true);
        expect(r.content.map(c => c.text).join('\n'), tool).toStartWith(notMigrated());
      }
      expect(fs.existsSync(ran())).toBe(false);
      expectNoStore();

      fs.rmSync(lock());
      const read = await session.call('reverie_get', { key: 'a.b', scope: 'global' });
      expect(read.isError).not.toBe(true);
      expect(read.content[0].text).toContain('touch');
      expectMigrated(['data.json']);
      const run = await session.call('reverie_run', { key: 'a.b', scope: 'global' });
      expect(run.content[0].text).toContain('requires confirmation');
      expect(fs.existsSync(ran())).toBe(false);
    } finally {
      session.close();
    }
  }, 60_000);

  // Root writes a directory whatever its mode.
  it.skipIf(process.getuid?.() === 0)('a data directory that takes no write: the legacy store is not read as an empty one', () => {
    legacyStore('data.json');
    fs.chmodSync(dataDir, 0o500);
    try {
      for (const args of [['run', '-G', 'a.b'], ['run', '-G', 'a.b', '-y'], ['get', '-G']]) {
        const r = finishes(args);
        expect(r.status, `${args.join(' ')}: ${r.all}`).toBe(1);
        // After the standing warning that the directory is not writable.
        expect(r.stderr, args.join(' ')).toContain(`✗ ${notMigrated()}`);
      }
      expect(fs.existsSync(ran()), 'the flagged entry did not run').toBe(false);
    } finally {
      fs.chmodSync(dataDir, 0o700);
    }
    expectNoStore();
  }, 60_000);

  it.skipIf(process.getuid?.() === 0)('with no legacy file, a data directory that takes no write is still an empty global store, as before', () => {
    fs.chmodSync(dataDir, 0o500);
    try {
      const r = finishes(['get', '-G']);
      expect(r.status, r.all).toBe(0);
      expect(r.all).not.toContain('The global store is not available');
    } finally {
      fs.chmodSync(dataDir, 0o700);
    }
  }, 60_000);

  it('the refusal is IO under --json for an import and its preview too, not the import file\'s fault', () => {
    legacyStore('data.json');
    fs.writeFileSync(at('confirm.json'), '{"a.b": ');
    const file = path.join(root, 'imp-all.json');
    fs.writeFileSync(file, JSON.stringify({ entries: { i: { x: '1' } }, aliases: {}, confirm: {} }));
    for (const args of [['data', 'import', 'all', file, '-p', '-G'], ['data', 'import', 'all', file, '-G', '--force'], ['data', 'import', 'all', file, '--merge', '-G', '--force']]) {
      const r = finishes(['--json', ...args]);
      const json = JSON.parse(r.stdout) as { ok: boolean; error: { code: string; message: string } };
      expect(json.ok, args.join(' ')).toBe(false);
      expect(json.error.code, args.join(' ')).toBe('IO');
      expect(json.error.message, args.join(' ')).toBe(refusal('confirm.json', 'is not valid JSON'));
    }
    expectNoStore();
  }, 60_000);

  it('a data.json that cannot be read: the refusal does not offer to move the file that holds the flags away', () => {
    fs.writeFileSync(at('data.json'), unified().slice(0, -2));
    const r = finishes(['run', '-G', 'a.b']);
    expect(r.status, r.all).toBe(1);
    expect(r.stderr).toBe(`✗ ${refusal('data.json', 'is not valid JSON')}\n`);
    expect(r.stderr).not.toContain('move it away');
  }, 60_000);
});
