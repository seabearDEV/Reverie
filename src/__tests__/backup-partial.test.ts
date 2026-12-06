// #305 F87: `data reset` (and a replacing import) in a store holding a file
// without read permission aborted at its automatic backup (EACCES) and left
// `<label>-<ts>/` behind with part of the store copied — one more on every
// retry, which rotation then kept as backups. The partial copy is removed;
// the command still aborts, says why, and changes nothing.
//
// Through the built CLI and MCP server (assumes `bun run build` has run).

import { spawnSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { assertDistHonorsDataDir } from './helpers/spawnGuard';
import { openMcpSession, type McpSession } from './helpers/mcpSession';

const CLI = path.resolve('dist/index.js');
const SLOW_TEST_MS = 60_000;
/** root reads a file without read permission: the copy does not fail. */
const isRoot = process.getuid?.() === 0;

let root: string;
let home: string;
let dataDir: string;
let proj: string;
let session: McpSession | undefined;
const locked: string[] = [];

function env(): NodeJS.ProcessEnv {
  const e: Record<string, string | undefined> = { ...process.env, HOME: home, RVR_DATA_DIR: dataDir, NO_COLOR: '1' };
  for (const name of ['RVR_NO_PROJECT', 'RVR_PROJECT', 'RVR_PROJECT_DIR', 'RVR_SESSION', 'RVR_OUTPUT']) delete e[name];
  return e as NodeJS.ProcessEnv;
}
function rvr(args: string[]) {
  const r = spawnSync('bun', [CLI, ...args], { cwd: proj, env: env(), input: '' });
  return { stdout: r.stdout.toString(), stderr: r.stderr.toString(), status: r.status };
}
function lock(file: string): void {
  fs.chmodSync(file, 0o000);
  locked.push(file);
}
/** What is in a backups directory, and in each backup. */
function backups(dir: string): string[] {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir).sort();
}
const projectStore = () => path.join(proj, '.reverie');
const globalStore = () => path.join(dataDir, 'store');
const listing = (dir: string) => fs.readdirSync(dir).sort();

beforeAll(() => { assertDistHonorsDataDir(); });
beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'reverie-backup-partial-')));
  home = path.join(root, 'home');
  dataDir = path.join(root, 'data');
  proj = path.join(root, 'proj');
  for (const d of [home, dataDir, projectStore()]) fs.mkdirSync(d, { recursive: true });
  for (const k of ['a.one', 'b.two', 'z.last']) {
    expect(rvr(['set', k, 'v']).status).toBe(0);
    expect(rvr(['set', '-G', k, 'v']).status).toBe(0);
  }
});
afterEach(() => {
  session?.close();
  session = undefined;
  for (const f of locked.splice(0)) {
    try { fs.chmodSync(f, 0o600); } catch { /* gone */ }
  }
  fs.rmSync(root, { recursive: true, force: true });
});

describe('an automatic backup that fails part-way leaves nothing (#305 F87)', () => {
  it.skipIf(isRoot)('data reset, project store: aborts, leaves no partial backup and changes nothing', () => {
    lock(path.join(projectStore(), 'b.two.json'));
    const before = listing(projectStore());
    for (const args of [['data', 'reset', 'entries', '--force'], ['data', 'reset', 'entries', '--force', '--json']]) {
      const r = rvr(args);
      expect(r.status, args.join(' ')).toBe(1);
      expect(r.stdout + r.stderr, args.join(' ')).toContain('Aborting: auto-backup failed (EACCES');
      expect(r.stdout + r.stderr, args.join(' ')).toContain('b.two.json');
    }
    expect(backups(path.join(proj, '.reverie.backups'))).toEqual([]);
    expect(listing(projectStore())).toEqual(before);
  }, SLOW_TEST_MS);

  it.skipIf(isRoot)('data reset -G and a replacing import -G, global store: no partial backup', () => {
    lock(path.join(globalStore(), 'b.two.json'));
    const imp = path.join(root, 'imp.json');
    fs.writeFileSync(imp, JSON.stringify({ fresh: 'x' }));
    const before = listing(globalStore());
    expect(rvr(['data', 'reset', 'entries', '-G', '--force']).status).toBe(1);
    expect(rvr(['data', 'import', 'entries', imp, '-G', '--force']).status).toBe(1);
    expect(backups(path.join(dataDir, '.backups'))).toEqual([]);
    expect(listing(globalStore())).toEqual(before);
  }, SLOW_TEST_MS);

  it.skipIf(isRoot)('reverie_reset over MCP: no partial backup', async () => {
    lock(path.join(projectStore(), 'b.two.json'));
    session = await openMcpSession({ cwd: proj, env: env() });
    const r = await session.call('reverie_reset', { type: 'entries' });
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toContain('Aborting: auto-backup failed (EACCES');
    expect(backups(path.join(proj, '.reverie.backups'))).toEqual([]);
  }, SLOW_TEST_MS);

  it('a backup that succeeds is kept, as before', () => {
    expect(rvr(['data', 'reset', 'entries', '--force']).status).toBe(0);
    const made = backups(path.join(proj, '.reverie.backups'));
    expect(made).toHaveLength(1);
    expect(made[0]).toMatch(/^pre-reset-/);
    expect(listing(path.join(proj, '.reverie.backups', made[0], '.reverie'))).toContain('b.two.json');
  }, SLOW_TEST_MS);
});
