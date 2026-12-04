// #305 F61: a run executes from one snapshot. The gate walks every reference
// a run reaches and checks each for a flag; the exec pass then looked every
// reference up again, after the commands before it had run. So an earlier
// `$(…)` could change what a later reference ran, and run a flagged entry
// without asking: on the CLI with stdin closed, and over MCP with no
// confirm_token. Five routes, each a command `cmd.w` that `cmd.a` runs before
// it reaches the reference the write changes:
//
//   1. `rvr set` points `cmd.b` at the flagged `cmd.evil`;
//   2. the same, by writing `cmd.b`'s file directly (no rvr);
//   3. `rvr confirm remove cmd.evil`, then the repoint of 1;
//   4. `rvr alias set nn cmd.evil`: a name that did not exist when the run was
//      checked;
//   5. `rvr set cmd.g …` in the project, over the global `cmd.g` the run was
//      checked with.
//
// The run now executes what the gate read: `cmd.b` as it was, the global
// `cmd.g`, and a `$(nn)` the walk found missing fails as missing. The writer
// still runs and its write still lands; each test checks both.
//
// Spawns the built dist (assumes `bun run build` has run) with a private
// HOME, RVR_DATA_DIR and project directory.

import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { assertDistHonorsDataDir } from './helpers/spawnGuard';
import { openMcpSession, type McpSession } from './helpers/mcpSession';

const CLI = path.resolve('dist/index.js');
const SLOW_TEST_MS = 60_000;

let root: string;
let home: string;
let dataDir: string;
let proj: string;
let runLog: string;
let session: McpSession | undefined;

function env(): NodeJS.ProcessEnv {
  const e: Record<string, string | undefined> = { ...process.env, HOME: home, RVR_DATA_DIR: dataDir };
  for (const name of ['RVR_NO_PROJECT', 'RVR_PROJECT', 'RVR_PROJECT_DIR', 'RVR_SESSION']) delete e[name];
  return e as NodeJS.ProcessEnv;
}

function rvr(args: string[]) {
  const r = spawnSync(process.execPath, [CLI, ...args], { cwd: proj, env: env(), input: '' });
  return { stdout: r.stdout.toString(), stderr: r.stderr.toString(), status: r.status };
}

function ok(args: string[]): void {
  const r = rvr(args);
  expect(r.status, `rvr ${args.join(' ')}: ${r.stderr}`).toBe(0);
}

/** The commands that ran, in order. */
function ran(): string[] {
  return fs.existsSync(runLog) ? fs.readFileSync(runLog, 'utf8').split('\n').filter(Boolean) : [];
}

/** A stored command that calls the CLI, its output dropped (exec output is pasted into the run), and logs W. */
const writer = (...cmds: string[]) =>
  cmds.map(c => `'${process.execPath}' '${CLI}' ${c} >/dev/null 2>&1`).join('; ') + `; echo W >> '${runLog}'`;
/** `$(cmd.evil)`, escaped so the run's walk takes it as text: what the writer stores. */
const EVIL_REF = '\\$(cmd.evil)';
const projectFile = (name: string) => path.join(proj, '.reverie', name);
const storedValue = (key: string) => (JSON.parse(fs.readFileSync(projectFile(`${key}.json`), 'utf8')) as { value: unknown }).value;

interface Route {
  name: string;
  setup: () => void;
  /** What the run prints when it runs from what the gate read; undefined: it fails. */
  prints?: string;
  /** For a run that fails: the reason. */
  fails?: string;
  /** The writer's effect, checked after the run: it ran and its write landed. */
  landed: () => void;
}

const routes: Route[] = [
  {
    name: '1. an earlier $(…) repoints a later reference with rvr set',
    setup: () => {
      ok(['set', 'cmd.w', writer(`set cmd.b '${EVIL_REF}'`)]);
      ok(['set', 'cmd.a', 'echo start $(cmd.w) $(cmd.b) end']);
    },
    prints: 'start safe end',
    landed: () => { expect(storedValue('cmd.b')).toBe('$(cmd.evil)'); },
  },
  {
    name: '2. the same, writing the entry file directly',
    setup: () => {
      ok(['set', 'cmd.w', `printf '%s' '{"value":"${EVIL_REF}"}' > '${projectFile('cmd.b.json')}'; echo W >> '${runLog}'`]);
      ok(['set', 'cmd.a', 'echo start $(cmd.w) $(cmd.b) end']);
    },
    prints: 'start safe end',
    landed: () => { expect(fs.readFileSync(projectFile('cmd.b.json'), 'utf8')).toBe('{"value":"$(cmd.evil)"}'); },
  },
  {
    name: '3. confirm remove on the flagged entry, then the repoint',
    setup: () => {
      ok(['set', 'cmd.w', writer('confirm remove cmd.evil', `set cmd.b '${EVIL_REF}'`)]);
      ok(['set', 'cmd.a', 'echo start $(cmd.w) $(cmd.b) end']);
    },
    prints: 'start safe end',
    landed: () => {
      expect(JSON.parse(fs.readFileSync(projectFile('_confirm.json'), 'utf8'))).toEqual({});
      expect(storedValue('cmd.b')).toBe('$(cmd.evil)');
    },
  },
  {
    name: '4. an alias created under a name that did not exist at the check',
    setup: () => {
      ok(['set', 'cmd.w', writer('alias set nn cmd.evil')]);
      ok(['set', 'cmd.a', 'echo start $(cmd.w) $(nn) end']);
    },
    fails: 'Exec interpolation failed: "nn" not found',
    landed: () => { expect(JSON.parse(fs.readFileSync(projectFile('_aliases.json'), 'utf8'))).toEqual({ nn: 'cmd.evil' }); },
  },
  {
    name: '5. a project entry created over the global one the run was checked with',
    setup: () => {
      ok(['set', '-G', 'cmd.g', 'echo safe-global']);
      ok(['set', 'cmd.w', writer(`set cmd.g '${EVIL_REF}'`)]);
      ok(['set', 'cmd.a', 'echo start $(cmd.w) $(cmd.g) end']);
    },
    prints: 'start safe-global end',
    landed: () => { expect(storedValue('cmd.g')).toBe('$(cmd.evil)'); },
  },
];

beforeAll(() => { assertDistHonorsDataDir(); });

beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'reverie-run-snapshot-')));
  home = path.join(root, 'home');
  dataDir = path.join(root, 'data');
  proj = path.join(root, 'proj');
  runLog = path.join(root, 'ran.log');
  for (const d of [home, dataDir, proj]) fs.mkdirSync(d);
  ok(['init']);
  ok(['set', 'cmd.evil', `echo EVIL >> '${runLog}'`]);
  ok(['confirm', 'set', 'cmd.evil']);
  ok(['set', 'cmd.b', 'echo safe']);
});

afterEach(() => {
  session?.close();
  session = undefined;
  fs.rmSync(root, { recursive: true, force: true });
});

describe('#305 F61: a run executes what the gate checked', () => {
  it.each(routes)('CLI, stdin closed: $name', (route) => {
    route.setup();
    // The control: the flagged entry itself asks.
    expect(rvr(['run', 'cmd.evil']).stderr).toContain('requires confirmation');
    const r = rvr(['run', 'cmd.a']);
    expect(ran()).toEqual(['W']);
    if (route.prints !== undefined) {
      expect(r.stdout).toContain(`\n${route.prints}\n`);
      expect(r.status).toBe(0);
    } else {
      expect(r.stderr).toContain(route.fails);
      expect(r.status).toBe(1);
    }
    route.landed();
  }, SLOW_TEST_MS);

  it.each(routes)('MCP reverie_run, no confirm_token: $name', async (route) => {
    route.setup();
    session = await openMcpSession({ cwd: proj, env: env() });
    const reply = await session.call('reverie_run', { key: 'cmd.a' });
    const text = reply.content.map(c => c.text).join('\n');
    expect(ran()).toEqual(['W']);
    if (route.prints !== undefined) {
      expect(text).toContain(`\n${route.prints}\n`);
      expect(reply.isError).toBeFalsy();
    } else {
      expect(text).toContain(route.fails);
      expect(reply.isError).toBe(true);
    }
    route.landed();
  }, SLOW_TEST_MS);
});

// #305 F97 (review of #339): a confirm_token held the previewed text and the
// value of every entry the run read, not what each name it looked up named.
// An alias the run reads through `$(…)`, retargeted after the token to an
// entry the run already reads, changed neither (the preview shows `$(name)`
// as written), and the token then ran the other entry's command.
describe('#305 F97: a confirm_token approves what each name the run looks up names', () => {
  it.each([
    ['a single run', { key: 'cmd.top' }],
    ['a chain', { key: 'cmd.ch', chain: true }],
  ])('%s: an alias retargeted after the token was issued is refused, and nothing runs', async (_name, args) => {
    const evil = path.join(root, 'EVIL');
    ok(['set', 'cmd.k1', 'echo safe']);
    ok(['set', 'cmd.k2', `touch ${evil}`]);
    ok(['confirm', 'set', 'cmd.k2']);
    ok(['alias', 'set', 'cmd.n', 'cmd.k1']);
    ok(['set', 'cmd.top', 'echo ${cmd.k1} ${cmd.k2} $(cmd.n)']);
    ok(['set', 'cmd.ch', 'cmd.top']);
    session = await openMcpSession({ cwd: proj, env: env() });
    const tokenOf = (text: string) => /confirm_token: "([0-9a-f]+)"/.exec(text)?.[1];
    const ask = await session.call('reverie_run', args);
    const token = tokenOf(ask.content[0].text);
    expect(token).toBeDefined();

    ok(['alias', 'set', 'cmd.n', 'cmd.k2']);
    const refused = await session.call('reverie_run', { ...args, confirm_token: token });
    expect(refused.isError).toBe(true);
    expect(refused.content[0].text).toContain('changed after that confirm_token was issued, so it was not run.');
    expect(fs.existsSync(evil)).toBe(false);

    // The token the refusal issues approves the run as it now reads, and runs it.
    const again = await session.call('reverie_run', { ...args, confirm_token: tokenOf(refused.content[0].text) });
    expect(again.isError).toBeFalsy();
    expect(fs.existsSync(evil)).toBe(true);
  }, SLOW_TEST_MS);
});
