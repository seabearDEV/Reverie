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
  // eslint-disable-next-line no-control-regex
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
