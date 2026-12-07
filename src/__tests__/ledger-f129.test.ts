// #305 F129: a FIFO in the data directory at `config.json`, or at a legacy
// `data.json`, `entries.json`, `aliases.json` or `confirm.json`, hangs no
// command, and a legacy file that is not a regular file is not read as an
// absent one: the migration refuses, so no store is migrated without its
// confirmation flags.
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
  const answers = new Map<number, { result?: { content?: { text: string }[] } }>();
  for (const line of r.stdout.toString().split('\n')) {
    try {
      const msg = JSON.parse(line) as { id?: number; result?: { content?: { text: string }[] } };
      if (typeof msg.id === 'number') answers.set(msg.id, msg);
    } catch { /* not a message */ }
  }
  return {
    status: r.status,
    stderr: r.stderr.toString(),
    initialized: answers.has(1),
    replies: calls.map((_, i) => answers.get(i + 2)?.result?.content?.map(c => c.text).join('\n')),
  };
}

function fifo(p: string): void {
  fs.rmSync(p, { recursive: true, force: true });
  expect(spawnSync('mkfifo', [p]).status).toBe(0);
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
 * name. With `entries.json` there, `data.json` is not read, and is not
 * written; without it, `data.json` holds the entries, unless `dataJson` is
 * false.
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

/** Nothing was migrated and nothing renamed aside: each legacy file as written, and no `.backup` beside any. */
function expectLegacyUntouched(written: Record<string, string>): void {
  for (const [n, bytes] of Object.entries(written)) expect(fs.readFileSync(at(n), 'utf8'), n).toBe(bytes);
  expect(fs.readdirSync(dataDir).filter(n => n.endsWith('.backup'))).toEqual([]);
}

const refusal = (name: string) => `Refusing to read a legacy store file that is not a regular file: ${at(name)}`;
const backupRefusal = (name: string) => `Refusing to back up a legacy store file that is not a regular file: ${at(name)}`;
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
  it.each(LEGACY)('%s: every command finishes, and the migration refuses', name => {
    const written = legacyStore(name);
    fifo(at(name));

    const read = finishes(['get', '-G', 'a.b']);
    expect(read.status, read.all).toBe(1);
    // Said once, with the way out: never "remove it" for the confirmation list.
    expect(read.stderr.split('\n').filter(l => l.includes('Refusing'))).toEqual([
      `[Reverie] Warning: ${refusal(name)}. No legacy file was migrated or renamed aside. ${name === 'confirm.json'
        ? 'Put a regular file that holds every confirmation flag in its place: migrated without them, every flagged entry would run unasked.'
        : 'Move it away, or put a regular file in its place.'}`,
    ]);
    // The project's own entry is read as ever.
    const own = finishes(['get', 'k.v']);
    expect(own.status, own.all).toBe(0);
    expect(own.stdout).toContain('echo hi');
    expect(own.stderr).toContain(refusal(name));

    for (const args of reads()) finishes(args);
    expect(fs.existsSync(globalStore()), 'a read made no store').toBe(false);
    expectLegacyUntouched(written);

    // The backup a reset takes first cannot copy it, so the reset aborts.
    const reset = finishes(['data', 'reset', 'entries', '-G', '--force']);
    expect(reset.status, reset.all).toBe(1);
    expect(reset.stderr).toContain(`auto-backup failed (${backupRefusal(name)}). No changes were made.`);
    expect(fs.readdirSync(at('.backups')), 'no partial backup').toEqual([]);

    for (const args of writes()) finishes(args);
    expect(fs.lstatSync(at(name)).isFIFO(), 'left in place').toBe(true);
    expectLegacyUntouched(written);
    // A write made a store; nothing of the legacy one is in it.
    expect(finishes(['get', '-G', 'a.b']).status).toBe(1);
  }, 120_000);

  it('confirm.json: the flagged entry is not migrated without its flag, and does not run', () => {
    legacyStore('confirm.json');
    fifo(at('confirm.json'));
    for (const args of [['run', '-G', 'a.b'], ['run', '-G', 'a.b', '-y'], ['run', 'al', '-y'], ['set', '-G', 'z.z', '1'], ['run', '-G', 'a.b', '-y']]) {
      expect(finishes(args).stderr, args.join(' ')).toContain(`${refusal('confirm.json')}. No legacy file was migrated or renamed aside. Put a regular file that holds every confirmation flag in its place`);
    }
    expect(fs.existsSync(ran())).toBe(false);
  }, 60_000);

  it.each(LEGACY)('%s: the MCP server starts, and answers', name => {
    const written = legacyStore(name);
    fifo(at(name));
    const r = mcp([['reverie_context', {}], ['reverie_get', { key: 'k.v' }], ['reverie_get', { key: 'a.b', scope: 'global' }], ['reverie_run', { key: 'a.b', scope: 'global', force: true }]]);
    expect(r.status, r.stderr).toBe(0);
    expect(r.initialized).toBe(true);
    expect(r.replies[0]).toContain('k.v');
    expect(r.replies[1]).toContain('echo hi');
    expect(r.replies[2]).toBeDefined();
    expect(r.replies[3]).toBeDefined();
    expect(r.stderr).toContain(refusal(name));
    expect(fs.existsSync(ran())).toBe(false);
    expect(fs.existsSync(globalStore())).toBe(false);
    expectLegacyUntouched(written);
  }, 60_000);
});

describe('#305 F129: a FIFO at a legacy file\'s path, beside a global store', () => {
  it.each(LEGACY)('%s: every command finishes; the store is read, and nothing is renamed aside', name => {
    ok(['set', '-G', 'g.v', `touch ${ran()}`, '--confirm']);
    const written = legacyStore(name);
    fifo(at(name));

    const read = finishes(['get', '-G', 'g.v']);
    expect(read.status, read.all).toBe(0);
    expect(read.stdout).toContain('g.v');
    expect(read.stderr).toContain(refusal(name));
    // The store's own flag still gates the run.
    expect(finishes(['run', '-G', 'g.v']).status).toBe(1);
    expect(fs.existsSync(ran())).toBe(false);

    for (const args of reads()) finishes(args);
    const reset = finishes(['data', 'reset', 'entries', '-G', '--force']);
    expect(reset.status, reset.all).toBe(1);
    expect(reset.stderr).toContain(backupRefusal(name));
    expect(ok(['get', '-G', 'g.v']).stdout, 'the reset removed nothing').toContain('g.v');

    for (const args of writes()) finishes(args);
    const server = mcp([['reverie_context', { scope: 'global' }], ['reverie_get', { key: 'g.v', scope: 'global' }], ['reverie_reset', { type: 'entries', scope: 'global' }], ['reverie_get', { key: 'g.v', scope: 'global' }]]);
    expect(server.status, server.stderr).toBe(0);
    expect(server.replies[1]).toContain('g.v');
    expect(server.replies[2]).toContain(`auto-backup failed (${backupRefusal(name)}). No changes were made.`);
    expect(server.replies[3]).toBe(server.replies[1]);
    expect(fs.lstatSync(at(name)).isFIFO(), 'left in place').toBe(true);
    expectLegacyUntouched(written);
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
    expect(read.stderr).toContain(refusal('confirm.json'));
    for (const args of [['run', '-G', 'a.b'], ['run', '-G', 'a.b', '-y'], ['context', '-G'], ['info'], ['lint', '-G'], ['data', 'reset', 'entries', '-G', '--force']]) finishes(args);
    expect(fs.existsSync(ran())).toBe(false);
    expect(fs.existsSync(globalStore())).toBe(false);
    expect(still(fs.lstatSync(at('confirm.json'))), 'left in place').toBe(true);
    expectLegacyUntouched(written);
  }, 60_000);
});

describe('#305 F129: a symbolic link at a legacy file\'s path is treated as before', () => {
  it('one to a regular file is followed: the flag it holds is migrated', () => {
    legacyStore('confirm.json');
    fs.writeFileSync(path.join(root, 'flags.json'), LEGACY_FILES['confirm.json']());
    fs.symlinkSync(path.join(root, 'flags.json'), at('confirm.json'));
    const read = ok(['get', '-G', 'a.b']);
    expect(read.stderr).not.toContain('Refusing');
    expect(JSON.parse(fs.readFileSync(path.join(globalStore(), '_confirm.json'), 'utf8'))).toEqual({ 'a.b': true });
    expect(finishes(['run', '-G', 'a.b']).status).toBe(1);
    expect(fs.existsSync(ran())).toBe(false);
  }, 60_000);

  it('one to nothing still reads as no file', () => {
    legacyStore('confirm.json');
    fs.symlinkSync(path.join(root, 'nothing.json'), at('confirm.json'));
    const read = ok(['get', '-G', 'a.b']);
    expect(read.stderr).not.toContain('Refusing');
    expect(fs.lstatSync(at('confirm.json')).isSymbolicLink(), 'left in place').toBe(true);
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
