// #305 L68 (release audit): every git command the CLI starts is given
// gitSafety.ts's options, so a repository's own config cannot make git start
// a program: core.fsmonitor off, no bare repository found on the way up, and
// no lazy fetch (GIT_NO_LAZY_FETCH, and GIT_ALLOW_PROTOCOL for git before
// 2.44). A logging `git` first on PATH records each call the built CLI makes,
// then runs the real git: the bootstrap (trackedKeys.ts), lint and resolve
// (gitIndex.ts), and a reply (committer.ts).
//
// Spawns the built dist (assumes `bun run build` has run) with a private
// HOME, RVR_DATA_DIR and git repository.

import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { assertDistHonorsDataDir } from './helpers/spawnGuard';
import { serializeEntryWrapper } from '../utils/directoryStore';

const CLI = path.resolve('dist/index.js');
const T0 = Date.UTC(2026, 7, 28, 23, 30, 7, 123);

let root: string;
let home: string;
let dataDir: string;
let proj: string;
let shimDir: string;
let log: string;
const store = () => path.join(proj, '.reverie');

function env(): NodeJS.ProcessEnv {
  const e: Record<string, string | undefined> = { ...process.env, HOME: home, RVR_DATA_DIR: dataDir, RVR_AGENT_NAME: 'test-agent', GIT_CONFIG_NOSYSTEM: '1' };
  for (const name of ['RVR_NO_PROJECT', 'RVR_PROJECT', 'RVR_PROJECT_DIR', 'RVR_SESSION', 'RVR_OUTPUT', 'RVR_COMMITTER', 'XDG_CONFIG_HOME']) delete e[name];
  for (const name of Object.keys(e)) if (name.startsWith('GIT_') && name !== 'GIT_CONFIG_NOSYSTEM') delete e[name];
  return e as NodeJS.ProcessEnv;
}

/** The CLI, with the logging git first on PATH. */
function rvr(args: string[]) {
  const r = spawnSync('bun', [CLI, ...args], { cwd: proj, env: { ...env(), PATH: `${shimDir}${path.delimiter}${process.env.PATH ?? ''}` }, input: '' });
  return { stdout: r.stdout.toString(), stderr: r.stderr.toString(), status: r.status };
}

/** The real git, for the setup. */
function git(args: string[], allowFail = false): string {
  const r = spawnSync('git', ['-c', 'user.email=git@example.com', '-c', 'user.name=Git', ...args], { cwd: proj, env: env() });
  if (r.status !== 0 && !allowFail) throw new Error(`git ${args.join(' ')}: ${r.stderr.toString()}`);
  return r.stdout.toString();
}

function put(key: string, value: string, updated: number): void {
  fs.writeFileSync(path.join(store(), `${key}.json`), serializeEntryWrapper({ value, meta: { created: T0, updated } }));
}

interface Call {
  args: string[];
  noLazyFetch: string;
  allowProtocol: string;
}

/** The git calls logged since the last `calls()`. */
function calls(): Call[] {
  if (!fs.existsSync(log)) return [];
  const lines = fs.readFileSync(log, 'utf8').split('\n').filter(Boolean);
  fs.rmSync(log);
  return lines.map(l => JSON.parse(l) as Call);
}

/** The subcommand of a logged call: the first argument after the `-C <dir>` and `-c <setting>` pairs. */
function subcommand(c: Call): string {
  let i = 0;
  while (i < c.args.length && (c.args[i] === '-C' || c.args[i] === '-c')) i += 2;
  return c.args[i] ?? '';
}

function expectSafe(cs: Call[]): void {
  for (const c of cs) {
    const settings = c.args.flatMap((a, i) => (c.args[i - 1] === '-c' ? [a] : []));
    expect({ sub: subcommand(c), settings, noLazyFetch: c.noLazyFetch, allowProtocol: c.allowProtocol }).toEqual({
      sub: subcommand(c),
      settings: expect.arrayContaining(['core.fsmonitor=false', 'safe.bareRepository=explicit']),
      noLazyFetch: '1',
      allowProtocol: 'none',
    });
  }
}

beforeAll(() => {
  assertDistHonorsDataDir();
});

beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'reverie-git-safety-')));
  home = path.join(root, 'home');
  dataDir = path.join(root, 'data');
  proj = path.join(root, 'proj');
  shimDir = path.join(root, 'shim');
  log = path.join(root, 'git-calls.jsonl');
  for (const d of [home, dataDir, proj, shimDir]) fs.mkdirSync(d);
  const realGit = spawnSync('sh', ['-c', 'command -v git'], { env: env() }).stdout.toString().trim();
  // One JSON line per call: its arguments and the two variables. bun, not
  // sh, writes the line, so every argument survives as it was.
  const logger = path.join(shimDir, 'log-call.js');
  fs.writeFileSync(logger, `require('fs').appendFileSync(${JSON.stringify(log)}, JSON.stringify({ args: process.argv.slice(2), `
    + `noLazyFetch: process.env.GIT_NO_LAZY_FETCH ?? 'unset', allowProtocol: process.env.GIT_ALLOW_PROTOCOL ?? 'unset' }) + '\\n');\n`);
  fs.writeFileSync(path.join(shimDir, 'git'),
    `#!/bin/sh\n${JSON.stringify(process.execPath)} ${JSON.stringify(logger)} "$@"\nexec ${JSON.stringify(realGit)} "$@"\n`, { mode: 0o755 });
  git(['init', '-q', '-b', 'main']);
  const r = rvr(['init', '--no-scan', '--no-claude', '--no-agents']);
  if (r.status !== 0) throw new Error(`init: ${r.stderr}`);
  calls();
});

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

describe('every git command the CLI starts is given the safety options (#305 L68)', () => {
  it('the bootstrap and lint: ls-files', () => {
    put('arch.store', 'v', T0);
    git(['add', '-A']);
    git(['commit', '-qm', 'base']);
    expect(rvr(['context']).status).toBe(0);
    const boot = calls();
    expect(boot.map(subcommand)).toContain('ls-files');
    expectSafe(boot);
    expect(rvr(['lint']).status).toBe(0);
    const lint = calls();
    expect(lint.map(subcommand)).toContain('ls-files');
    expectSafe(lint);
  });

  it('resolve: ls-files -u and cat-file blob', () => {
    put('arch.store', 'base value', T0);
    git(['add', '-A']);
    git(['commit', '-qm', 'base']);
    git(['checkout', '-qb', 'feat']);
    put('arch.store', 'feature value', T0 + 1);
    git(['commit', '-qam', 'feat']);
    git(['checkout', '-q', 'main']);
    put('arch.store', 'main value', T0 + 2);
    git(['commit', '-qam', 'main']);
    git(['merge', 'feat'], true);
    calls();
    const r = rvr(['resolve', 'arch.store']);
    expect(r.status).toBe(0);
    const cs = calls();
    expect(cs.map(subcommand)).toEqual(expect.arrayContaining(['ls-files', 'cat-file']));
    expectSafe(cs);
  });

  it('a reply: config --get user.email', () => {
    put('arch.store', 'v', T0);
    const r = rvr(['reply', 'arch.store', 'a note']);
    expect(r.status).toBe(0);
    const cs = calls();
    expect(cs.map(subcommand)).toContain('config');
    expectSafe(cs);
  });
});
