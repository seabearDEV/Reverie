// #305: a key named after a property every plain object inherits
// (`toString`, `valueOf`, …) read through a map built as a plain object.
//
// F21: `get toString`, the `get` listing, `get --tree` and MCP reverie_get's
// tree tagged the entry with an alias, `(function toString() { [native
// code] })`: the key-to-alias map was read with `map[key]`. It is read by
// own property now; a key no alias names carries no tag.
//
// Spawns the built dist (assumes `bun run build` has run) with a private
// HOME, RVR_DATA_DIR and project.

import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { assertDistHonorsDataDir } from './helpers/spawnGuard';
import { openMcpSession, type McpSession, type McpToolResult } from './helpers/mcpSession';

const CLI = path.resolve('dist/index.js');

let root: string;
let home: string;
let dataDir: string;
let proj: string;
let session: McpSession | undefined;

function env(): NodeJS.ProcessEnv {
  const e: Record<string, string | undefined> = { ...process.env, HOME: home, RVR_DATA_DIR: dataDir, RVR_AGENT_NAME: 'test-agent', GIT_CONFIG_NOSYSTEM: '1', NO_COLOR: '1' };
  for (const name of ['RVR_NO_PROJECT', 'RVR_PROJECT', 'RVR_PROJECT_DIR', 'RVR_SESSION', 'RVR_OUTPUT', 'XDG_CONFIG_HOME']) delete e[name];
  for (const name of Object.keys(e)) if (name.startsWith('GIT_') && name !== 'GIT_CONFIG_NOSYSTEM') delete e[name];
  return e as NodeJS.ProcessEnv;
}

function rvr(args: string[]) {
  const r = spawnSync('bun', [CLI, ...args], { cwd: proj, env: env(), input: '' });
  return { stdout: r.stdout.toString(), stderr: r.stderr.toString(), status: r.status };
}

const text = (r: McpToolResult) => r.content.map(c => c.text).join('\n');

beforeAll(() => {
  assertDistHonorsDataDir();
});

beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'reverie-prototype-keys-')));
  home = path.join(root, 'home');
  dataDir = path.join(root, 'data');
  proj = path.join(root, 'proj');
  for (const d of [home, dataDir, proj]) fs.mkdirSync(d);
  expect(rvr(['init', '--no-scan', '--no-claude', '--no-agents']).status).toBe(0);
});

afterEach(() => {
  session?.close();
  session = undefined;
  fs.rmSync(root, { recursive: true, force: true });
});

describe('#305 F21: a prototype-named key carries no alias tag', () => {
  it('CLI get, the get listing and get --tree; MCP reverie_get tree', async () => {
    for (const key of ['toString', 'valueOf']) expect(rvr(['set', key, `v-${key}`]).status).toBe(0);

    const one = rvr(['get', 'toString']);
    expect(one.status).toBe(0);
    expect(one.stdout.trim()).toBe('toString: v-toString');

    for (const args of [['get'], ['get', '--tree'], ['get', '--values']]) {
      const r = rvr(args);
      expect({ args, status: r.status }).toEqual({ args, status: 0 });
      expect({ args, out: r.stdout }).toEqual({ args, out: expect.stringContaining('toString') });
      expect({ args, nativeCode: r.stdout.includes('native code') }).toEqual({ args, nativeCode: false });
    }

    session = await openMcpSession({ cwd: proj, env: env() });
    for (const args of [{ format: 'tree' }, { format: 'tree', values: true }]) {
      const shown = text(await session.call('reverie_get', args));
      expect({ args, shown }).toEqual({ args, shown: expect.stringContaining('toString') });
      expect({ args, nativeCode: shown.includes('native code') }).toEqual({ args, nativeCode: false });
    }
  });

  it('an alias that does name such a key still tags it', () => {
    expect(rvr(['set', 'toString', 'v', '-a', 'ts']).status).toBe(0);
    expect(rvr(['get', 'toString']).stdout.trim()).toBe('toString (ts): v');
  });
});
