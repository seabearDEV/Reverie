// #305 F137: F129's class at the data directory's other paths. A FIFO at
// `audit.jsonl`, `telemetry.jsonl` or `miss-paths.jsonl` hung every command
// that logs a row (its append's open waits for a reader), and one at
// `config.format` hung every command that read a `config.json` written
// before the format marker, and every `config set`. No flag or data is at
// stake: the logs are best-effort, and the record only says which settings
// an older Reverie stored.
//
// Now what is there and is not a regular file is not opened: a log takes no
// row and holds none, and the record lists no keys.
//
// Spawns the built dist (assumes `bun run build` has run) with a private
// HOME and RVR_DATA_DIR. Every spawn has a kill timeout: a command that
// waits on a FIFO fails its test and never hangs the suite.

import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { assertDistHonorsDataDir } from './helpers/spawnGuard';
import { openMcpSession } from './helpers/mcpSession';

const CLI = path.resolve('dist/index.js');
/** A spawn still running after this is killed, and its status is null. */
const KILL_MS = 10_000;
const LOGS = ['audit.jsonl', 'telemetry.jsonl', 'miss-paths.jsonl'] as const;

let root: string;
let proj: string;
let dataDir: string;
const at = (name: string) => path.join(dataDir, name);

function env(): NodeJS.ProcessEnv {
  const e: Record<string, string | undefined> = {
    ...process.env, HOME: path.join(root, 'home'), RVR_DATA_DIR: dataDir, RVR_COMMITTER: 'ada@example.com', RVR_AGENT_NAME: 'test-agent', GIT_CONFIG_NOSYSTEM: '1',
  };
  for (const name of ['RVR_NO_PROJECT', 'RVR_PROJECT', 'RVR_PROJECT_DIR', 'RVR_SESSION', 'RVR_OUTPUT', 'XDG_CONFIG_HOME', 'DEBUG']) delete e[name];
  return e as NodeJS.ProcessEnv;
}

/** Run the CLI; `status` is null when it was still running after KILL_MS. */
function rvr(args: string[]) {
  const r = spawnSync('bun', [CLI, ...args], { cwd: proj, env: env(), input: '', timeout: KILL_MS, killSignal: 'SIGKILL' });
  return { stdout: r.stdout.toString(), stderr: r.stderr.toString(), all: r.stdout.toString() + r.stderr.toString(), status: r.status };
}

/** rvr, which must finish with `status`. */
function finishes(args: string[], status = 0): ReturnType<typeof rvr> {
  const r = rvr(args);
  expect(r.status, `${args.join(' ')} was still running after ${KILL_MS} ms`).not.toBeNull();
  expect(r.status, `${args.join(' ')}: ${r.all}`).toBe(status);
  return r;
}

function fifo(p: string): void {
  fs.rmSync(p, { recursive: true, force: true });
  expect(spawnSync('mkfifo', [p], { timeout: KILL_MS }).status).toBe(0);
}

beforeAll(() => {
  assertDistHonorsDataDir();
});

beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'rvr-f137-')));
  proj = path.join(root, 'proj');
  dataDir = path.join(root, 'data');
  fs.mkdirSync(path.join(proj, '.reverie'), { recursive: true });
  fs.mkdirSync(path.join(root, 'home'));
  fs.mkdirSync(dataDir);
  finishes(['set', 'k', 'v']);
});

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

describe('#305 F137: a FIFO where a log is kept', () => {
  for (const log of LOGS) {
    it(`${log}: every command finishes, a write lands, and the FIFO is left as it is`, async () => {
      fifo(at(log));

      expect(finishes(['get', 'k', '-p']).stdout.trim()).toBe('v');
      finishes(['get', 'missing'], 1);   // a miss is what miss-paths.jsonl logs
      finishes(['set', 'k2', 'v2']);
      expect(finishes(['get', 'k2', '-p']).stdout.trim()).toBe('v2');
      finishes(['set', '-G', 'g', 'gv']);
      finishes(['context']);
      finishes(['find', 'v']);
      finishes(['audit']);
      finishes(['--json', 'audit']);
      finishes(['stats']);
      finishes(['--json', 'stats', '--detailed']);
      finishes(['lint']);
      finishes(['rm', 'k2', '-f']);

      const session = await openMcpSession({ cwd: proj, env: env() });
      try {
        for (const [tool, args] of [['reverie_get', { key: 'k' }], ['reverie_set', { key: 'm', value: 'mv' }], ['reverie_get', { key: 'missing' }], ['reverie_audit', {}], ['reverie_stats', {}], ['reverie_context', {}]] as [string, Record<string, unknown>][]) {
          const r = await Promise.race([
            session.call(tool, args),
            new Promise<null>(resolve => setTimeout(() => resolve(null), KILL_MS)),
          ]);
          expect(r, `${tool} was still running after ${KILL_MS} ms`).not.toBeNull();
        }
      } finally {
        session.close();
      }
      expect(finishes(['get', 'm', '-p']).stdout.trim()).toBe('mv');
      expect(fs.lstatSync(at(log)).isFIFO(), `${log} is still the FIFO`).toBe(true);
    }, 120_000);
  }

  it('the other logs still take their rows beside one that is a FIFO', () => {
    fifo(at('telemetry.jsonl'));
    const before = fs.existsSync(at('audit.jsonl')) ? fs.readFileSync(at('audit.jsonl'), 'utf8').split('\n').filter(Boolean).length : 0;
    finishes(['set', 'k3', 'v3']);
    const rows = fs.readFileSync(at('audit.jsonl'), 'utf8').split('\n').filter(Boolean);
    expect(rows.length).toBe(before + 1);
    expect(rows[rows.length - 1]).toContain('"k3"');
  }, 60_000);

  it('a directory there is read as a log with no row, as a FIFO is', () => {
    for (const log of LOGS) {
      fs.rmSync(at(log), { recursive: true, force: true });
      fs.mkdirSync(at(log));
    }
    finishes(['set', 'k4', 'v4']);
    finishes(['audit']);
    finishes(['stats']);
    expect((JSON.parse(finishes(['--json', 'audit']).stdout) as { ok: boolean }).ok).toBe(true);
  }, 60_000);

  it('a symbolic link to a regular file is followed, as before: the row is appended to its target', () => {
    const target = path.join(root, 'elsewhere-audit.jsonl');
    fs.rmSync(at('audit.jsonl'), { force: true });
    fs.writeFileSync(target, '');
    fs.symlinkSync(target, at('audit.jsonl'));
    finishes(['set', 'k5', 'v5']);
    expect(fs.readFileSync(target, 'utf8')).toContain('"k5"');
    expect(fs.lstatSync(at('audit.jsonl')).isSymbolicLink()).toBe(true);
    expect(finishes(['audit', '--include-test']).stdout).toContain('k5');
  }, 60_000);

  it('a healthy log is unchanged: each command adds its row and `audit` shows it', () => {
    finishes(['set', 'k6', 'v6']);
    expect(fs.readFileSync(at('audit.jsonl'), 'utf8')).toContain('"k6"');
    expect(fs.readFileSync(at('telemetry.jsonl'), 'utf8').split('\n').filter(Boolean).length).toBeGreaterThan(1);
    expect(finishes(['audit', '--include-test']).stdout).toContain('k6');
  }, 60_000);
});

describe('#305 F137: a FIFO at config.format', () => {
  /** A config.json as a Reverie before the format marker wrote it: every setting, no marker. */
  const unmarked = () => fs.writeFileSync(at('config.json'), JSON.stringify({ colors: false, max_backups: 3 }, null, 2));

  it('beside a config.json with no marker: every command finishes, and the file\'s own settings are read', () => {
    unmarked();
    fifo(at('config.format'));
    expect(finishes(['get', 'k', '-p']).stdout.trim()).toBe('v');
    finishes(['set', 'k2', 'v2']);
    finishes(['context']);
    expect((JSON.parse(finishes(['--json', 'config']).stdout) as { result: { colors: boolean; max_backups: number } }).result).toMatchObject({ colors: false, max_backups: 3 });
  }, 60_000);

  it('`config set` and `config unset` finish, and write the record in its place', () => {
    unmarked();
    fifo(at('config.format'));
    finishes(['config', 'set', 'max_backups', '5']);
    expect((JSON.parse(finishes(['--json', 'config']).stdout) as { result: { max_backups: number } }).result.max_backups).toBe(5);
    expect(fs.lstatSync(at('config.format')).isFile(), 'the write put the record there').toBe(true);
    fifo(at('config.format'));
    finishes(['config', 'unset', 'max_backups']);
  }, 60_000);

  it('with no config.json it was never read, and still is not', () => {
    fifo(at('config.format'));
    expect(finishes(['get', 'k', '-p']).stdout.trim()).toBe('v');
    expect(fs.lstatSync(at('config.format')).isFIFO()).toBe(true);
  }, 60_000);
});
