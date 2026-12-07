// The last items of #305's ledger before v1.4.0 (F116-F125), through the
// built CLI and MCP server: what a hint, a warning or a thread prints, run
// as printed where it is a command.
//
// Spawns the built dist (assumes `bun run build` has run) with a private
// HOME and RVR_DATA_DIR, each spawn with a timeout: an item that hangs (F124)
// fails here and never hangs the suite.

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
function rvr(args: string[], cwd = proj, extra: Record<string, string> = {}) {
  const r = spawnSync('bun', [CLI, ...args], { cwd, env: { ...env(), ...extra }, input: '', timeout: 10_000, killSignal: 'SIGKILL' });
  return { stdout: r.stdout.toString(), stderr: r.stderr.toString(), all: r.stdout.toString() + r.stderr.toString(), status: r.status };
}

/** rvr, which must succeed. */
function ok(args: string[], cwd = proj): ReturnType<typeof rvr> {
  const r = rvr(args, cwd);
  expect(r.status, `${args.join(' ')}: ${r.all}`).toBe(0);
  return r;
}

/** Run a printed command in a shell, the CLI's own name standing for the built CLI. */
function sh(cmd: string, shell = 'sh') {
  const r = spawnSync(shell, ['-c', cmd.replace(new RegExp(`^${BIN.replace('.', '\\.')} `), `bun '${CLI}' `)], { cwd: proj, env: env(), input: '', timeout: 10_000 });
  return { status: r.status, all: r.stdout.toString() + r.stderr.toString() };
}

/** A tool's text blocks, from one server per test. */
async function mcp(tool: string, args: Record<string, unknown> = {}): Promise<string[]> {
  session ??= await openMcpSession({ cwd: proj, env: env() });
  return (await session.call(tool, args)).content.map(t => t.text);
}

/** The commands `text` names in backticks. */
const commands = (text: string) => [...text.matchAll(/`([^`]+)`/g)].map(m => m[1]).filter(c => c.startsWith(`${BIN} `));

beforeAll(() => { assertDistHonorsDataDir(); });

beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'reverie-ledger-last-')));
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

describe('#305 F119: a command that names a key or an alias runs as printed', () => {
  it('confirm remove, of a flag held in the other list', () => {
    ok(['set', '--', '-c.x', 'echo hi']);
    ok(['confirm', 'set', '--', '-c.x']);
    const [fix] = commands(rvr(['confirm', 'remove', '-G', '--', '-c.x']).all);
    expect(fix).toBe(`${BIN} confirm remove -- -c.x`);
    expect(sh(fix).status, fix).toBe(0);
    ok(['set', 'a b.c', 'echo hi']);
    ok(['confirm', 'set', 'a b.c']);
    expect(commands(rvr(['confirm', 'remove', '-G', 'a b.c']).all)[0]).toBe(`${BIN} confirm remove 'a b.c'`);
  });

  it('confirm remove -G, of a flag held in the global list', () => {
    ok(['set', '-G', '--', '-g.x', 'echo hi']);
    ok(['confirm', 'set', '-G', '--', '-g.x']);
    ok(['set', '--', '-g.x', 'echo hi']);
    const [fix] = commands(rvr(['confirm', 'remove', '--', '-g.x']).all);
    expect(fix).toBe(`${BIN} confirm remove -G -- -g.x`);
    expect(sh(fix).status, fix).toBe(0);
  });

  it('confirm set -G, once the global list is repaired', () => {
    ok(['set', '-G', '--', '-g.x', 'echo hi']);
    const list = path.join(globalStore(), '_confirm.json');
    fs.writeFileSync(list, '{"x": ');
    const [fix] = commands(rvr(['confirm', 'set', '--', '-g.x']).all).filter(c => c.includes('confirm set'));
    expect(fix).toBe(`${BIN} confirm set -G -- -g.x`);
    fs.writeFileSync(list, '{}');
    expect(sh(fix).status, fix).toBe(0);
  });

  it('alias remove -G, of a global alias left by a removal', () => {
    ok(['set', 'pk', 'v']);
    ok(['set', '-G', 'pk', 'v']);
    ok(['alias', 'set', '-G', '--', '-a', 'pk']);
    const said = commands(rvr(['rm', '-f', 'pk']).all).filter(c => c.includes('alias remove'));
    expect(said).toEqual([`${BIN} alias remove -G -- -a`]);
    expect(sh(said[0]).status, said[0]).toBe(0);
  });
});

describe('#305 F119: names -h and --help', () => {
  it.each(['-h', '--help'])('alias remove -G -- %s removes that alias', name => {
    ok(['set', '-G', 'g.k', 'v']);
    fs.writeFileSync(path.join(globalStore(), '_aliases.json'), JSON.stringify({ [name]: 'g.k' }));
    const r = sh(`${BIN} alias remove -G -- ${name}`);
    expect(r.all).not.toContain('Usage:');
    expect(JSON.parse(fs.readFileSync(path.join(globalStore(), '_aliases.json'), 'utf8'))).toEqual({});
  });

  it('before --, they still ask for help', () => {
    for (const args of [['alias', 'remove', '-h'], ['alias', 'remove', '--help']]) expect(ok(args).stdout).toContain('Usage:');
  });
});

describe('#305 F126: the fix for a flag under another spelling never clears another entry\'s flag', () => {
  const flags = (dir: string) => JSON.parse(fs.readFileSync(path.join(dir, '_confirm.json'), 'utf8')) as Record<string, true>;
  const gated = (args: string[]) => {
    const r = rvr(['run', ...args]);
    expect(r.status, r.all).not.toBe(0);
    expect(r.all).toContain('requires confirmation');
  };

  it.each([
    ['project', [] as string[], ['confirm', 'remove', 'dep']],
    ['project', [], ['set', 'dep', '--no-confirm']],
    ['global', ['-G'], ['confirm', 'remove', '-G', 'dep']],
  ])('%s list, an alias with the flag\'s name: %j %j', (which, g, clear) => {
    const dir = which === 'global' ? globalStore() : store();
    ok(['set', ...g, 'dep', 'echo dep']);
    ok(['set', ...g, 'oth', 'echo oth']);
    // As a clone can ship them: the flag spelled in another case, and an alias of that name.
    fs.writeFileSync(path.join(dir, '_confirm.json'), JSON.stringify({ Dep: true, oth: true }));
    fs.writeFileSync(path.join(dir, '_aliases.json'), JSON.stringify({ Dep: 'oth' }));

    const first = rvr(clear);
    const named = commands(first.all);
    expect(named.some(c => c.includes('confirm remove')), first.all).toBe(false);
    expect(named.some(c => c.includes('alias remove')), first.all).toBe(true);
    // Every command it names, run as printed: the other entry still asks.
    for (const c of named.filter(n => !n.includes('<'))) sh(c);
    expect(flags(dir)).toEqual({ Dep: true, oth: true });
    gated([...g, 'oth']);

    // Then again, as it says: the flag's own name, and the same for what that names.
    for (const c of commands(rvr(clear).all)) sh(c);
    expect(flags(dir)).toEqual({ oth: true });
    gated([...g, 'oth']);
  });

  // The merge of an alias map brings in the alias with the flag's name.
  const git = (dir: string, ...args: string[]) => spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { cwd: dir, env: env() });
  it.each([
    ['project', [] as string[], ['confirm', 'remove', 'dep']],
    ['project', [], ['--json', 'confirm', 'remove', 'dep']],
    ['project', [], ['--json', 'set', 'dep', '--no-confirm']],
    ['global', ['-G'], ['--json', 'confirm', 'remove', '-G', 'dep']],
  ])('%s alias map in conflict: no command is named before it is repaired: %j %j', (which, g, clear) => {
    const dir = which === 'global' ? globalStore() : store();
    ok(['set', ...g, 'dep', 'echo dep']);
    ok(['set', ...g, 'oth', 'echo oth']);
    fs.writeFileSync(path.join(dir, '_confirm.json'), JSON.stringify({ Dep: true, oth: true }));
    const map = (lines: string[]) => { fs.writeFileSync(path.join(dir, '_aliases.json'), `{\n${lines.map(l => `  ${l}`).join(',\n')}\n}\n`); };
    git(dir, 'init', '-q', '-b', 'main');
    map(['"zz": "dep"']);
    git(dir, 'add', '-A');
    git(dir, 'commit', '-qm', 'base');
    git(dir, 'checkout', '-qb', 'theirs');
    map(['"Dep": "oth"', '"zz": "dep"']);
    git(dir, 'commit', '-qam', 'theirs');
    git(dir, 'checkout', '-q', 'main');
    map(['"mine": "dep"', '"zz": "dep"']);
    git(dir, 'commit', '-qam', 'ours');
    expect(git(dir, 'merge', 'theirs').status).toBe(1);

    const first = rvr(clear);
    expect(first.all).toContain('then run this again');
    expect(commands(first.all).some(c => c.includes('confirm remove')), first.all).toBe(false);
    // Every command named, in the order printed, until none is: only the flag on `dep` goes.
    for (let i = 0; i < 4; i++) for (const c of commands(rvr(clear).all).filter(n => !n.includes('<'))) sh(c);
    expect(flags(dir)).toEqual({ oth: true });
    gated([...g, 'oth']);
  }, 30_000);

  it('a global flag is not held back by a project alias map, which -G does not read', () => {
    ok(['set', '-G', 'dep', 'echo dep']);
    fs.writeFileSync(path.join(globalStore(), '_confirm.json'), JSON.stringify({ Dep: true }));
    fs.writeFileSync(path.join(store(), '_aliases.json'), '{broken');
    expect(commands(rvr(['confirm', 'remove', '-G', 'dep']).all)).toContain(`${BIN} confirm remove -G Dep`);
  });

  it('a flag whose name ends in a colon is named so that it, and no other, is removed', () => {
    ok(['set', 'dep', 'echo dep']);
    fs.writeFileSync(path.join(store(), 'dep:.json'), '{"value": "echo colon"}');
    fs.writeFileSync(path.join(store(), '_confirm.json'), JSON.stringify({ 'Dep:': true, dep: true }));
    const named = commands(rvr(['confirm', 'remove', 'dep::']).all);
    expect(named).toHaveLength(1);
    sh(named[0]);
    expect(flags(store())).toEqual({ dep: true });
  });

  it('a project flag whose name is an alias in both maps names both', () => {
    ok(['set', 'dep', 'echo dep']);
    ok(['set', 'oth', 'echo oth']);
    fs.mkdirSync(globalStore(), { recursive: true });
    fs.writeFileSync(path.join(store(), '_confirm.json'), JSON.stringify({ Dep: true, oth: true }));
    for (const dir of [store(), globalStore()]) fs.writeFileSync(path.join(dir, '_aliases.json'), JSON.stringify({ Dep: 'oth' }));
    const named = commands(rvr(['confirm', 'remove', 'dep']).all).filter(n => !n.includes('<'));
    for (const c of named) sh(c);
    for (const c of commands(rvr(['confirm', 'remove', 'dep']).all)) sh(c);
    expect(flags(store())).toEqual({ oth: true });
  });
});

describe('#305 F120: find prints no terminal control from its search term', () => {
  it('a hit and a miss spell the term; a plain one is quoted as before', () => {
    const term = 'p\x1b[2Jq';
    ok(['set', 'other', 'v']);
    expect(ok(['find', term]).stdout).toBe("No matches found for $'p\\x1b[2Jq'.\n");
    ok(['set', 'f.x', term]);
    const hit = ok(['find', term]).stdout;
    expect(hit).toStartWith("Found 1 match for $'p\\x1b[2Jq':\n");
    expect(hit).not.toContain('\x1b');
    expect(ok(['find', 'p']).stdout).toStartWith("Found 1 match for 'p':\n");
    expect(ok(['find', 'nope']).stdout).toBe("No matches found for 'nope'.\n");
  });
});

describe('#305 F120: so does reverie_find', () => {
  it('a miss spells the term; a plain one is quoted as before', async () => {
    ok(['set', 'k.v', 'v']);
    expect(await mcp('reverie_find', { query: 'zz\x1b[2J' })).toEqual(["No results found for $'zz\\x1b[2J'."]);
    expect(await mcp('reverie_find', { query: 'zz' })).toEqual(["No results found for 'zz'."]);
  });
});

describe('#305 F122: the way out of a broken confirmation list is no export file', () => {
  it('the fix says so, for a list that is not valid and one that is not a file', () => {
    ok(['set', 'k.v', 'echo v', '--confirm']);
    const list = path.join(store(), '_confirm.json');
    fs.writeFileSync(list, '{broken');
    expect(rvr(['get', 'k.v']).all).toContain('not a `data export` file');
    fs.rmSync(list);
    fs.mkdirSync(list);
    expect(rvr(['get', 'k.v']).all).toContain('not a `data export` file');
  });
});

describe('#305 F124: a legacy store file', () => {
  it('lint reads no .codexcli.json that is not a regular file', () => {
    const old = path.join(root, 'old');
    fs.mkdirSync(old);
    expect(spawnSync('mkfifo', [path.join(old, '.codexcli.json')]).status).toBe(0);
    expect(rvr(['lint'], old).status).not.toBeNull();
  });
});

describe('#305 F124: a FIFO in a store file\'s place hangs no command', () => {
  const fifo = (p: string) => {
    fs.rmSync(p, { force: true });
    expect(spawnSync('mkfifo', [p]).status).toBe(0);
  };
  /** Every command finishes; one that writes the sidecar or needs its backup may refuse. */
  const finishes = (list: string[][], cwd = proj) => {
    for (const args of list) expect(rvr(args, cwd).status, args.join(' ')).not.toBeNull();
  };
  const file = () => {
    const p = path.join(root, 'in.json');
    fs.writeFileSync(p, '{"i.x": "1"}');
    return p;
  };

  it.each(['_confirm.json', '_aliases.json'])('%s, in the project and in the global store', name => {
    ok(['set', 'k.v', 'echo hi']);
    ok(['set', '-G', 'g.v', 'echo hi']);
    for (const [dir, g] of [[store(), []], [globalStore(), ['-G']]] as const) {
      fifo(path.join(dir, name));
      const key = g.length > 0 ? 'g.v' : 'k.v';
      const read = rvr(['get', ...g, key]);
      expect(read.status, read.all).toBe(0);
      expect(read.stdout).toContain('echo hi');
      expect(read.stderr).toContain(`${name} is not a regular file the store can read`);
      finishes([['context', ...g], ['find', ...g, 'hi'], ['lint', ...g], ['run', ...g, key], ['confirm', 'list', ...g], ['alias', 'list', ...g], ['set', ...g, 'z.z', '1'],
        ['confirm', 'set', ...g, key], ['data', 'export', 'entries', ...g], ['data', 'import', 'entries', file(), '--merge', '--force', ...g], ['data', 'import', 'entries', file(), '--force', ...g],
        ['data', 'reset', 'entries', '--force', ...g], ['resolve', ...g, name.replace('.json', '')]]);
      expect(fs.lstatSync(path.join(dir, name)).isFIFO(), 'left in place').toBe(true);
      fs.rmSync(path.join(dir, name));
    }
  });

  it('an unreadable confirmation list still gates every run', () => {
    ok(['set', 'k.v', `touch ${path.join(root, 'ran')}`]);
    fifo(path.join(store(), '_confirm.json'));
    expect(rvr(['run', 'k.v']).status).toBe(1);
    expect(fs.existsSync(path.join(root, 'ran'))).toBe(false);
  });

  it('an entry file', () => {
    ok(['set', 'k.v', 'v']);
    fifo(path.join(store(), 'z.z.json'));
    finishes([['get', 'k.v'], ['get', 'z.z'], ['get'], ['context'], ['lint'], ['set', 'z.z', '1'], ['rm', '-f', 'z.z'], ['data', 'import', 'entries', file(), '--force'], ['data', 'reset', 'entries', '--force']]);
  });
});

describe('#305 F117: reply and note text prints no terminal control on a text surface', () => {
  const OSC = '\x1b]0;title\x07';
  const raw = `first\nsecond ${OSC}\u009b2J\x7f`;
  const spelled = "$'second \\x1b]0;title\\x07\\xc2\\x9b2J\\x7f'";
  // C0 but the tab and the newline, DEL, C1.
  const CONTROL = /[\x00-\x08\x0b-\x1f\x7f-\x9f]/;

  beforeEach(() => {
    ok(['set', 'k.v', 'post']);
    ok(['reply', 'k.v', raw]);
    // Two writers: the second note leads, the first is an earlier line.
    ok(['reply', 'context.next_session', `older ${OSC}`]);
    expect(rvr(['reply', 'context.next_session', raw], proj, { RVR_COMMITTER: 'bob@example.com' }).status).toBe(0);
  });

  it('CLI: the thread under a value, the handoff thread, and the front page at each tier', () => {
    for (const args of [['get', 'k.v'], ['get', 'context.next_session'], ['context'], ['context', '--tier', 'essential'], ['context', '--tier', 'full']]) {
      const out = ok(args).all;
      expect(CONTROL.exec(out)?.[0], `${args.join(' ')}: ${JSON.stringify(out)}`).toBeUndefined();
    }
    expect(ok(['get', 'k.v']).stdout).toContain(`: first\n  ${spelled}\n`);
    const page = ok(['context']).stdout;
    expect(page).toContain(`:\n  first\n  ${spelled}\n`);
    expect(page).toContain(": $'older \\x1b]0;title\\x07'\n");
  });

  it('MCP: reverie_get and reverie_context', async () => {
    for (const [tool, args] of [['reverie_get', { key: 'k.v' }], ['reverie_get', { key: 'context.next_session' }], ['reverie_context', {}]] as const) {
      const out = (await mcp(tool, args)).join('\n');
      expect(CONTROL.exec(out)?.[0], `${tool}: ${JSON.stringify(out)}`).toBeUndefined();
      expect(out).toContain(spelled);
    }
  });

  it('exact output keeps the text: get --json, context --json and context -p', () => {
    const got = JSON.parse(ok(['get', 'k.v', '--json']).stdout) as { result: { _replies: { text: string }[] } };
    expect(got.result._replies[0].text).toBe(raw);
    expect(ok(['context', '--json']).stdout).toContain(JSON.stringify(raw).slice(1, -1));
    expect(ok(['context', '-p']).stdout).toContain(`second ${OSC}`);
  });

  it('the budget counts a spelled note as the page prints it', () => {
    ok(['reply', 'context.next_session', '\x01'.repeat(400)]);
    for (let i = 0; i < 12; i++) ok(['set', `z.k${i}`, 'x'.repeat(100)]);
    const budget = Buffer.byteLength(ok(['context']).stdout, 'utf8') - 600;
    ok(['config', 'set', 'bootstrap_max_response_bytes', String(budget)]);
    const page = ok(['context']).stdout;
    expect(page).toContain(`$'${'\\x01'.repeat(400)}'`);
    expect(Buffer.byteLength(page, 'utf8')).toBeLessThanOrEqual(budget);
  });
});

describe('#305 F125: the files past the front page\'s cap are one warning', () => {
  const broken = (n: number) => {
    for (let i = 0; i < n; i++) fs.writeFileSync(path.join(store(), `u.k${String(i).padStart(2, '0')}.json`), '<<<<<<< HEAD\n{"value": "a"}\n=======\n{"value": "b"}\n>>>>>>> feat\n');
  };
  /** The warning as the CLI prints it after the page, its paths made absolute as MCP names them. */
  const block = (text: string) => text.slice(text.indexOf('warning: ')).trimEnd();

  it('MCP: each is named once, with the fix stated once, as the CLI prints them', async () => {
    ok(['set', 'k.v', 'v']);
    broken(12);
    const blocks = await mcp('reverie_context');
    expect(blocks).toHaveLength(2);
    const [page, rest] = blocks;
    for (let i = 0; i < 12; i++) expect((i < 8 ? page : rest).split(`u.k${String(i).padStart(2, '0')}.json`).length - 1, `u.k${i}`).toBeGreaterThanOrEqual(1);
    expect(rest).toStartWith('warning: 4 store files cannot be read:\n');
    expect(rest.split('Which side to keep').length - 1).toBe(1);
    expect(rest.replaceAll(`${proj}/`, '').split('\n').slice(0, 5)).toEqual(block(ok(['context']).stderr).split('\n').slice(0, 5));
  });

  it('MCP: one file past the cap is one line; none at the cap', async () => {
    ok(['set', 'k.v', 'v']);
    broken(9);
    const nine = await mcp('reverie_context');
    expect(nine).toHaveLength(2);
    expect(nine[1]).toContain('u.k08.json has unresolved git conflict markers');
    expect(nine[1]).not.toContain('\n');
    fs.rmSync(path.join(store(), 'u.k08.json'));
    expect(await mcp('reverie_context')).toHaveLength(1);
  });

  it('another tool still names each file in a block of its own', async () => {
    ok(['set', 'k.v', 'v']);
    broken(3);
    expect((await mcp('reverie_get', { key: 'k.v' })).filter(t => t.startsWith('warning: '))).toHaveLength(3);
  });
});

describe('#305 F116: set --single takes a key that holds =', () => {
  const value = (key: string) => {
    const p = path.join(store(), `${key}.json`);
    return fs.existsSync(p) ? (JSON.parse(fs.readFileSync(p, 'utf8')) as { value: string }).value : undefined;
  };
  /** An entry as an import, MCP or a clone stores one. */
  const put = (key: string, text: string) => {
    fs.writeFileSync(path.join(store(), `${key}.json`), JSON.stringify({ value: text, meta: { created: 1, updated: 1 } }));
  };

  it('writes that entry and no other, with the flags a pair refuses', () => {
    ok(['set', 'a', 'kept']);
    ok(['set', '--single', 'a=b', 'two', 'words']);
    ok(['set', '--single', '=k', 'v']);
    ok(['set', '--single', '--confirm', 'c=d', 'echo hi']);
    expect([value('a'), value('a=b'), value('=k'), value('c=d')]).toEqual(['kept', 'two words', 'v', 'echo hi']);
    expect(rvr(['run', 'c=d']).status).toBe(1);
    ok(['set', '--single', 'plain', 'v']);
    expect(value('plain')).toBe('v');
  });

  it('without it, pairs are pairs as before', () => {
    ok(['set', 'a=1', 'b=x=y']);
    expect([value('a'), value('b'), value('a=1')]).toEqual(['1', 'x=y', undefined]);
    expect(rvr(['set', '=k', 'v']).all).toContain("Invalid batch pair '=k'. Key cannot be empty.");
    expect(rvr(['set', 'a=1', '--fold']).all).toContain('--fold takes one entry');
  });

  it('a hint for several files, threads or folds names --single when one of the keys holds =', () => {
    const marks = '<<<<<<< HEAD\n{"value": "a"}\n=======\n{"value": "b"}\n>>>>>>> feat\n';
    ok(['set', 'a', 'KEEP']);
    for (const k of ['c.d', 'e.f']) fs.writeFileSync(path.join(store(), `${k}.json`), marks);
    expect(rvr(['context']).all).toContain(`\`${BIN} set <key> <value>\``);
    fs.writeFileSync(path.join(store(), 'a=b.json'), marks);
    expect(rvr(['context']).all).toContain(`\`${BIN} set --single <key> <value>\``);
    expect(rvr(['context']).all).not.toContain(`${BIN} set <key>`);
    for (const k of ['c.d', 'e.f', 'a=b']) fs.rmSync(path.join(store(), `${k}.json`));

    // Two threads due for a fold, then the same two with no entry.
    for (const k of ['a=b', 'm.n']) {
      ok(['set', '--single', k, 'v']);
      for (let i = 0; i < 5; i++) ok(['reply', k, `note ${i}`]);
    }
    expect(ok(['stale']).stdout).toContain(`\`${BIN} set --single <key> <value> --fold\``);
    for (const k of ['a=b', 'm.n']) fs.rmSync(path.join(store(), `${k}.json`));
    expect(rvr(['lint']).all).toContain(`\`${BIN} set --single <key> <value>\``);
    expect(ok(['get', 'a', '-p']).stdout.trim()).toBe('KEEP');
  });

  it('a flag refused for a pair says how to set a key that holds = itself', () => {
    for (const flag of ['--fold', '--encrypt', '--confirm', '--no-confirm']) {
      const r = rvr(['set', 'a=b', 'v', flag]);
      expect(r.status, flag).toBe(1);
      expect(r.all, flag).toContain('--single');
    }
  });

  it('the fold note and the fix for a file with no way back name a set that runs as printed', () => {
    ok(['set', 'a', 'kept']);
    for (const key of ['a=b', '=k', '-a=b']) {
      put(key, 'post');
      for (let i = 0; i < 5; i++) ok(['reply', '--', key, `r${i}`]);
      const [fold] = commands(ok(['get', '--', key]).all).filter(c => c.includes('--fold'));
      expect(fold).toContain(' --single');
      for (const shell of ['sh', 'zsh'].filter(s => spawnSync(s, ['-c', 'true']).status === 0)) {
        const r = sh(fold.replace('<value>', "'folded in'").replace(' set ', ' set -f '), shell);
        expect(r.status, `${shell}: ${fold}: ${r.all}`).toBe(0);
        expect(value(key)).toBe('folded in');
        put(key, 'post');
      }
      // Outside a git work tree, markers that give no two valid sides.
      fs.writeFileSync(path.join(store(), `${key}.json`), '<<<<<<< HEAD\n{"value": \n=======\n{"value": \n>>>>>>> feat\n');
      const [set] = commands(rvr(['get', '--', key]).all).filter(c => c.includes(' set '));
      fs.rmSync(path.join(store(), `${key}.json`));
      expect(sh(set.replace('<value>', 'kept')).status, set).toBe(0);
      expect(value(key)).toBe('kept');
    }
    expect(value('a')).toBe('kept');
    // Any other key is named as before.
    put('k.v', 'post');
    for (let i = 0; i < 5; i++) ok(['reply', 'k.v', `r${i}`]);
    expect(commands(ok(['get', 'k.v']).all)).toEqual([`${BIN} set k.v <value> --fold`]);
  });
});

describe('#305 F121: a front page that fits is left whole', () => {
  const bytes = (text: string) => Buffer.byteLength(text, 'utf8');
  const context = (max: number, args: string[] = []) => rvr(['context', ...args], proj, { RVR_BOOTSTRAP_MAX_BYTES: String(max) });
  const sizeFits = (max: number, args: string[] = []) => (JSON.parse(rvr(['context', '--size-only', '--json', ...args], proj, { RVR_BOOTSTRAP_MAX_BYTES: String(max) }).stdout) as { result: { fitsBudget: boolean; totalBytes: number; overheadBytes: number } }).result;

  beforeEach(() => {
    for (let i = 0; i < 6; i++) ok(['set', `arch.k${i}`, `value ${i} ${'x'.repeat(40)}`]);
    ok(['set', 'project.p', 'pinned']);
    ok(['set', 'context.next_session', 'the handoff']);
    ok(['alias', 'set', 'k0', 'arch.k0']);
  });

  it.each([[[]], [['--plain']], [['--tier', 'essential']]])('CLI %j: whole at its own size, trimmed a byte under it, and --size-only says the same', args => {
    const whole = context(1_000_000, args).stdout;
    const n = bytes(whole);
    expect(context(n, args).stdout).toBe(whole);
    const under = context(n - 1, args);
    expect(under.stdout).not.toBe(whole);
    const tier = args.filter(a => a !== '--plain');
    const at = sizeFits(n, tier);
    expect(at.fitsBudget).toBe(true);
    expect(at.totalBytes + at.overheadBytes).toBe(n);
    expect(sizeFits(n - 1, tier).fitsBudget).toBe(false);
  });

  it('a page it does trim still fits, its notices included', () => {
    const file = path.join(root, 'many.json');
    fs.writeFileSync(file, JSON.stringify(Object.fromEntries(Array.from({ length: 60 }, (_, i) => [`files.f${i}`, `file ${i} ${'y'.repeat(60)}`]))));
    ok(['data', 'import', 'entries', file, '--merge', '-f']);
    const n = bytes(context(1_000_000).stdout);
    for (const under of [1, 40, 200, 700, 1500]) {
      const page = context(n - under).stdout;
      expect(bytes(page), String(under)).toBeLessThanOrEqual(n - under);
      expect(page).toMatch(/gists cut to|keys only|\[trimmed:/);
    }
  });

  it('a warning the page always prints counts: what a merge left', () => {
    // An alias in front of an entry, as a merge leaves one.
    fs.writeFileSync(path.join(store(), '_aliases.json'), JSON.stringify({ k0: 'arch.k0', 'arch.k1': 'arch.k2' }));
    const whole = context(1_000_000).stdout;
    expect(whole).toContain('warning: ');
    expect(context(bytes(whole)).stdout).toBe(whole);
    expect(context(bytes(whole) - 1).stdout).not.toBe(whole);
    expect(sizeFits(bytes(whole)).fitsBudget).toBe(true);
    expect(sizeFits(bytes(whole) - 1).fitsBudget).toBe(false);
  });

  it.each([['only a handoff', [] as string[]], ['a handoff and a question', ['q']]])('a page with no entry on it is counted as printed: %s', (_, q) => {
    for (const k of [...Array.from({ length: 6 }, (_v, i) => `arch.k${i}`), 'project.p']) ok(['rm', k, '-f']);
    if (q.length > 0) ok(['reply', 'context.next_session', '--type', 'question', 'why?']);
    const whole = context(1_000_000).stdout;
    expect(whole).not.toContain('Aliases:');
    expect(context(bytes(whole)).stdout).toBe(whole);
    expect(sizeFits(bytes(whole)).fitsBudget).toBe(true);
  });

  it('--size-only says no fit for every budget at which files it cannot read cost the page something', () => {
    for (let i = 0; i < 4; i++) fs.writeFileSync(path.join(store(), `u.k${i}.json`), '<<<<<<< HEAD\n{"value": "a"}\n=======\n{"value": "b"}\n>>>>>>> feat\n');
    const whole = context(1_000_000).stdout;
    for (let max = bytes(whole) - 900; max <= bytes(whole) + 60; max += 60) {
      expect(sizeFits(max).fitsBudget, String(max)).toBe(context(max).stdout === whole);
    }
  }, 60_000);

  it('MCP: sizeOnly counts the header line when it says whether a page is trimmed', async () => {
    // Merge warnings are in the whole page's size and not in the trim's, so only the trim's count answers here.
    const many = Object.fromEntries(Array.from({ length: 8 }, (_, i) => [`arch.k${i % 6}${i > 5 ? 'x' : ''}`, 'project.p']));
    fs.writeFileSync(path.join(store(), '_aliases.json'), JSON.stringify(many));
    const [whole] = await mcp('reverie_context');
    session!.close();
    const said = new Set<boolean>();
    for (let max = bytes(whole) - 2400; max <= bytes(whole); max += 40) {
      session = await openMcpSession({ cwd: proj, env: { ...env(), RVR_BOOTSTRAP_MAX_BYTES: String(max) } });
      const kept = (await mcp('reverie_context'))[0] === whole;
      expect((await mcp('reverie_context', { sizeOnly: true }))[0].includes('overhead fit'), String(max)).toBe(kept);
      said.add(kept);
      session.close();
    }
    session = undefined;
    expect(said.size).toBe(2);
  }, 60_000);

  it('MCP: whole at its own size, and sizeOnly agrees', async () => {
    const [whole] = await mcp('reverie_context');
    session!.close();
    for (const [max, fits] of [[bytes(whole), true], [bytes(whole) - 1, false]] as const) {
      session = await openMcpSession({ cwd: proj, env: { ...env(), RVR_BOOTSTRAP_MAX_BYTES: String(max) } });
      expect((await mcp('reverie_context'))[0] === whole, String(max)).toBe(fits);
      expect((await mcp('reverie_context', { sizeOnly: true }))[0].includes('overhead fit')).toBe(fits);
      session.close();
    }
    session = undefined;
  });
});
