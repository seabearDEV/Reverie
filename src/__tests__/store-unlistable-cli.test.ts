// #305 F5: on a store directory that cannot be listed, `get`, `run`, `set`,
// `rm`, `copy`, `rename` and `confirm set` look the name up before their
// instrumented call, and `info` has none, so the EACCES went uncaught: a stack
// trace on stderr and, in JSON mode, no envelope. Each now answers one
// envelope, with the code the instrumented call gives such a throw (RUNTIME),
// as `alias list`, `context`, `find` and `lint` already did.
//
// Spawns the built dist (assumes `bun run build` has run) with a private
// HOME, RVR_DATA_DIR and project.

import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { assertDistHonorsDataDir } from './helpers/spawnGuard';

const CLI = path.resolve('dist/index.js');
const isRoot = process.getuid?.() === 0;

let root: string;
let home: string;
let dataDir: string;
let proj: string;

function env(): NodeJS.ProcessEnv {
  const e: Record<string, string | undefined> = { ...process.env, HOME: home, RVR_DATA_DIR: dataDir, GIT_CONFIG_NOSYSTEM: '1' };
  for (const name of ['RVR_NO_PROJECT', 'RVR_PROJECT', 'RVR_PROJECT_DIR', 'RVR_SESSION', 'RVR_OUTPUT', 'XDG_CONFIG_HOME']) delete e[name];
  for (const name of Object.keys(e)) if (name.startsWith('GIT_') && name !== 'GIT_CONFIG_NOSYSTEM') delete e[name];
  return e as NodeJS.ProcessEnv;
}

function rvr(args: string[]) {
  const r = spawnSync('bun', [CLI, ...args], { cwd: proj, env: env(), input: '' });
  return { stdout: r.stdout.toString(), stderr: r.stderr.toString(), status: r.status };
}

const storeDir = () => path.join(proj, '.reverie');

beforeAll(() => {
  assertDistHonorsDataDir();
});

beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'reverie-unlistable-cli-')));
  home = path.join(root, 'home');
  dataDir = path.join(root, 'data');
  proj = path.join(root, 'proj');
  for (const d of [home, dataDir, proj]) fs.mkdirSync(d);
  expect(rvr(['init', '--no-scan', '--no-claude', '--no-agents']).status).toBe(0);
  expect(rvr(['set', 'cmd.a', 'echo a']).status).toBe(0);
});

afterEach(() => {
  if (fs.existsSync(storeDir())) fs.chmodSync(storeDir(), 0o755);
  fs.rmSync(root, { recursive: true, force: true });
});

describe.skipIf(isRoot)('a project store that cannot be listed (#305 F5)', () => {
  it.each([
    [['get', 'cmd.a']],
    [['run', 'cmd.a', '--dry']],
    [['set', 'k', 'v']],
    [['rm', 'cmd.a']],
    [['copy', 'cmd.a', 'x']],
    [['rename', 'cmd.a', 'y']],
    [['confirm', 'set', 'cmd.a']],
    [['info']],
  ])('--json %j: one envelope, RUNTIME, exit 1, nothing on stderr', (args) => {
    fs.chmodSync(storeDir(), 0o300);
    const r = rvr(['--json', ...args]);
    expect(r.stderr).toBe('');
    expect(r.status).toBe(1);
    const env = JSON.parse(r.stdout) as { ok: boolean; command: string; error?: { code: string; message: string } };
    expect(env.ok).toBe(false);
    expect(env.error?.code).toBe('RUNTIME');
    expect(env.error?.message).toContain('EACCES');
  }, 30_000);
});
