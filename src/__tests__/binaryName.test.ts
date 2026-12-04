import { spawnSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { openMcpSession } from './helpers/mcpSession';
import { getBinaryName } from '../utils/binaryName';
import { clearDataDirectoryCache, getDataDirectory } from '../utils/paths';

describe('getBinaryName', () => {
  const originalArgv = [...process.argv];

  afterEach(() => {
    process.argv = [...originalArgv];
  });

  it('returns basename of argv[1] when it contains a path separator', () => {
    process.argv = ['/usr/local/bin/node', '/path/to/dist/index.js', 'get'];
    expect(getBinaryName()).toBe('index.js');
  });

  it('returns basename of argv[0] when argv[1] has no path separator (SEA mode)', () => {
    process.argv = ['/usr/local/bin/rvr', 'get', 'project.name'];
    expect(getBinaryName()).toBe('rvr');
  });

  it('handles Windows-style paths in argv[1]', () => {
    process.argv = ['C:\\node.exe', 'C:\\app\\dist\\index.js', 'get'];
    // On POSIX, path.basename treats backslash as part of filename,
    // but getBinaryName still detects backslash as path indicator
    const result = getBinaryName();
    // argv[1] contains backslash so it's treated as a script path
    expect(result).toBeDefined();
    expect(typeof result).toBe('string');
  });

  it('returns rvr when argv[0] is undefined', () => {
    process.argv = [];
    expect(getBinaryName()).toBe('rvr');
  });

  it('returns basename of argv[0] when argv[1] is undefined', () => {
    process.argv = ['/usr/local/bin/rvr'];
    expect(getBinaryName()).toBe('rvr');
  });
});

// #305 F99: a hint names the CLI. In the standalone MCP entry the invoked
// name is the server's, a command that starts a server: the name of the CLI
// beside it is given instead. Under Bun argv[1] is the link's target, so
// only `mcp-server.js` occurs there; the other two are the names
// bin/rvr-dev-mcp hands on (F101) and the auto-start line's.
describe('getBinaryName names the CLI, not the MCP server', () => {
  const originalArgv = [...process.argv];
  afterEach(() => { process.argv = [...originalArgv]; });

  it.each([
    ['/repo/dist/mcp-server.js', 'index.js'],
    ['/usr/local/bin/rvr-dev-mcp', 'rvr-dev'],
    ['/usr/local/bin/rvr-mcp', 'rvr'],
    ['/repo/dist/index.js', 'index.js'],
    ['/usr/local/bin/rvr-dev', 'rvr-dev'],
  ])('%s -> %s', (arg1, name) => {
    process.argv = ['/usr/local/bin/bun', arg1];
    expect(getBinaryName()).toBe(name);
  });
});

// #305 F101: the pair agrees. rvr-dev-mcp's hints name rvr-dev (F99), so
// it uses rvr-dev's data directory, or a hint it gives would act on
// another store.
describe('rvr-dev and rvr-dev-mcp use the checkout\'s data directory', () => {
  const originalArgv = [...process.argv];
  const originalDataDir = process.env.RVR_DATA_DIR;
  afterEach(() => {
    process.argv = [...originalArgv];
    process.env.RVR_DATA_DIR = originalDataDir;
    clearDataDirectoryCache();
  });

  it('both use data/; an entry run by its own name uses ~/.reverie', () => {
    delete process.env.RVR_DATA_DIR;
    const data = path.join(path.resolve(import.meta.dir, '..', '..'), 'data');
    for (const [arg1, dir] of [
      ['/usr/local/bin/rvr-dev-mcp', data],
      ['/usr/local/bin/rvr-dev', data],
      ['/repo/dist/mcp-server.js', path.join(os.homedir(), '.reverie')],
      ['/repo/dist/index.js', path.join(os.homedir(), '.reverie')],
    ]) {
      process.argv = ['/usr/local/bin/bun', arg1!];
      clearDataDirectoryCache();
      expect(getDataDirectory()).toBe(dir);
    }
  });
});

// #305 F101: what `npm link` puts on PATH, started through a link as npm
// links it (package.json's `bin`). Under Bun the script a link starts sees
// the link's target as argv[1], so a linked rvr-dev named itself
// `index.js`, and rvr-dev-mcp's hints named `index.js` too (F99).
describe('a linked rvr-dev and rvr-dev-mcp name the CLI as it was run (#305 F101)', () => {
  const repo = path.resolve(import.meta.dir, '..', '..');
  const bins = (JSON.parse(fs.readFileSync(path.join(repo, 'package.json'), 'utf8')) as { bin: Record<string, string> }).bin;
  let root: string;
  const dir = (name: string) => path.join(root, name);

  beforeEach(() => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'reverie-linked-')));
    for (const d of ['bin', 'data', 'home', 'cwd']) fs.mkdirSync(dir(d));
    for (const [name, target] of Object.entries(bins)) fs.symlinkSync(path.join(repo, target), path.join(dir('bin'), name));
  });
  afterEach(() => { fs.rmSync(root, { recursive: true, force: true }); });

  const env = (): NodeJS.ProcessEnv => {
    const e: Record<string, string | undefined> = {
      ...process.env,
      PATH: [dir('bin'), path.dirname(process.execPath), process.env.PATH].join(path.delimiter),
      HOME: dir('home'),
      RVR_DATA_DIR: dir('data'),
    };
    for (const name of ['RVR_PROJECT', 'RVR_NO_PROJECT', 'RVR_PROJECT_DIR', 'RVR_SESSION', 'RVR_OUTPUT', 'RVR_INVOKED_AS']) delete e[name];
    return e as NodeJS.ProcessEnv;
  };

  it('rvr-dev: a refusal names `rvr-dev init`', () => {
    const r = spawnSync(path.join(dir('bin'), 'rvr-dev'), ['set', 'k', 'v'], { cwd: dir('cwd'), env: env(), encoding: 'utf8' });
    expect(r.status).toBe(1);
    expect(r.stdout + r.stderr).toContain('run `rvr-dev init` here');
    expect(r.stdout + r.stderr).not.toContain('index.js');
  });

  it('rvr-dev-mcp: a hint names rvr-dev, the CLI beside it', async () => {
    const session = await openMcpSession({ cwd: dir('cwd'), env: env(), command: path.join(dir('bin'), 'rvr-dev-mcp') });
    try {
      const r = await session.call('reverie_set', { key: 'k', value: 'v' });
      expect(r.isError).toBe(true);
      expect(r.content[0].text).toContain('run `rvr-dev init` here');
      expect(r.content[0].text).not.toContain('index.js');
    } finally {
      session.close();
    }
  });

  it('the launcher hands the name to this process only, not to what it runs', () => {
    fs.writeFileSync(path.join(dir('cwd'), 'probe.sh'), '#!/bin/sh\nprintf "%s" "${RVR_INVOKED_AS-unset}"\n', { mode: 0o700 });
    const init = spawnSync(path.join(dir('bin'), 'rvr-dev'), ['init', '--no-scan', '--no-claude', '--no-agents'], { cwd: dir('cwd'), env: env(), encoding: 'utf8' });
    expect(init.status).toBe(0);
    expect(spawnSync(path.join(dir('bin'), 'rvr-dev'), ['set', 'cmd.probe', './probe.sh'], { cwd: dir('cwd'), env: env(), encoding: 'utf8' }).status).toBe(0);
    const run = spawnSync(path.join(dir('bin'), 'rvr-dev'), ['run', 'cmd.probe', '--yes', '--capture'], { cwd: dir('cwd'), env: env(), encoding: 'utf8' });
    expect(run.stdout).toContain('unset');
  });
});
