// #305 F86: a long-lived process saw `chmod` repair an entry file (F64) but
// not `_aliases.json` or `_confirm.json`. chmod leaves the mtime, and both
// shortcuts keyed on it — the scan's directory-mtime skip, which asked
// whether a recorded sidecar's mtime had moved, and refreshSidecar's own —
// kept the sidecar recorded as unreadable. A sidecar recorded as one the
// store cannot read is now read again on every scan, as an entry is.
//
// One store instance, never cleared: what a long-lived process holds. The
// MCP row runs the built server (assumes `bun run build` has run).

import fs from 'fs';
import os from 'os';
import path from 'path';
import { createDirectoryStore } from '../utils/directoryStore';
import { assertDistHonorsDataDir } from './helpers/spawnGuard';
import { openMcpSession, type McpSession } from './helpers/mcpSession';

/** root reads a file without read permission: nothing to repair. */
const isRoot = process.getuid?.() === 0;
const SLOW_TEST_MS = 60_000;

let root: string;
let session: McpSession | undefined;
beforeEach(() => { root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'reverie-sidecar-chmod-'))); });
afterEach(() => {
  session?.close();
  session = undefined;
  for (const f of ['_aliases.json', '_confirm.json']) {
    for (const dir of [path.join(root, 'store'), path.join(root, 'proj', '.reverie')]) {
      try { fs.chmodSync(path.join(dir, f), 0o600); } catch { /* not there */ }
    }
  }
  fs.rmSync(root, { recursive: true, force: true });
});

describe('a sidecar chmod repairs (#305 F86)', () => {
  const makeStore = (dir: string) => createDirectoryStore(() => dir, () => { fs.mkdirSync(dir, { recursive: true, mode: 0o700 }); });

  it.skipIf(isRoot).each(['_aliases.json', '_confirm.json'])('%s: read again by the same instance once chmod repairs it', (file) => {
    const dir = path.join(root, 'store');
    makeStore(dir).save({ entries: { cmd: { deploy: 'echo hi' } }, aliases: { d: 'cmd.deploy' }, confirm: { 'cmd.deploy': true } });
    const target = path.join(dir, file);
    const mtime = fs.statSync(target).mtimeMs;

    // The process starts while the file cannot be read.
    fs.chmodSync(target, 0o000);
    const store = makeStore(dir);
    store.load();
    expect(store.unreadable().map(f => [path.basename(f.path), f.reason])).toEqual([[file, 'read']]);

    fs.chmodSync(target, 0o600);
    expect(fs.statSync(target).mtimeMs).toBe(mtime);
    const data = store.load();
    expect(store.unreadable()).toEqual([]);
    expect(data.aliases).toEqual({ d: 'cmd.deploy' });
    expect(data.confirm).toEqual({ 'cmd.deploy': true });
  });

  it.skipIf(isRoot)('over MCP: an alias reads again once chmod repairs _aliases.json', async () => {
    assertDistHonorsDataDir();
    const home = path.join(root, 'home');
    const proj = path.join(root, 'proj');
    const storeDir = path.join(proj, '.reverie');
    for (const d of [home, path.join(root, 'data'), storeDir]) fs.mkdirSync(d, { recursive: true });
    fs.writeFileSync(path.join(storeDir, 'cmd.deploy.json'), JSON.stringify({ value: 'echo hi' }));
    fs.writeFileSync(path.join(storeDir, '_aliases.json'), JSON.stringify({ d: 'cmd.deploy' }));
    const env: Record<string, string | undefined> = { ...process.env, HOME: home, RVR_DATA_DIR: path.join(root, 'data') };
    for (const name of ['RVR_NO_PROJECT', 'RVR_PROJECT', 'RVR_PROJECT_DIR', 'RVR_SESSION', 'RVR_OUTPUT']) delete env[name];
    // The server starts while the alias map cannot be read.
    fs.chmodSync(path.join(storeDir, '_aliases.json'), 0o000);
    session = await openMcpSession({ cwd: proj, env: env as NodeJS.ProcessEnv });

    const broken = await session.call('reverie_get', { key: 'd' });
    expect(broken.isError).toBe(true);
    expect(broken.content.map(c => c.text).join('\n')).toContain('STORE_UNREADABLE');
    fs.chmodSync(path.join(storeDir, '_aliases.json'), 0o600);
    const repaired = await session.call('reverie_get', { key: 'd' });
    expect(repaired.isError).toBeFalsy();
    expect(repaired.content[0].text).toMatch(/^cmd\.deploy: echo hi/);
  }, SLOW_TEST_MS);
});
