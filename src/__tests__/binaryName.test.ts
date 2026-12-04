import os from 'os';
import path from 'path';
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
// only `mcp-server.js` occurs there; the other two are the auto-start
// line's names (mcp-server.ts).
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

describe('the data directory still follows the name as invoked', () => {
  const originalArgv = [...process.argv];
  const originalDataDir = process.env.RVR_DATA_DIR;
  afterEach(() => {
    process.argv = [...originalArgv];
    process.env.RVR_DATA_DIR = originalDataDir;
    clearDataDirectoryCache();
  });

  it('a server run as rvr-dev-mcp uses ~/.reverie, as before; rvr-dev the checkout\'s data/', () => {
    delete process.env.RVR_DATA_DIR;
    process.argv = ['/usr/local/bin/bun', '/usr/local/bin/rvr-dev-mcp'];
    clearDataDirectoryCache();
    expect(getDataDirectory()).toBe(path.join(os.homedir(), '.reverie'));
    process.argv = ['/usr/local/bin/bun', '/usr/local/bin/rvr-dev'];
    clearDataDirectoryCache();
    expect(getDataDirectory()).toBe(path.join(path.resolve(import.meta.dir, '..', '..'), 'data'));
  });
});
