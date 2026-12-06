// #305 F24: `get ARCH.API`, with the store holding `arch.api`, answered under
// the spelling typed. On a disk that folds names the read opens
// `arch.api.json`, and the answer was labelled `ARCH.API`, keyed `ARCH.API` in
// the JSON result, without the entry's alias tag, and tagged `[untracked]`:
// the alias map and the entry's metadata are keyed `arch.api`. Now the label,
// the JSON key and both tags use the key as the store lists it, as a listing
// does; MCP reverie_get too.
//
// Only where the filesystem folds case (default macOS and Windows volumes):
// on a case-sensitive one `ARCH.API` opens nothing, and get says not found.
// Through the built CLI and MCP server (assumes `bun run build` has run).

import { spawnSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { assertDistHonorsDataDir } from './helpers/spawnGuard';
import { openMcpSession, type McpSession } from './helpers/mcpSession';

const CLI = path.resolve('dist/index.js');
const SLOW_TEST_MS = 60_000;

let root: string;
let home: string;
let dataDir: string;
let proj: string;
let session: McpSession | undefined;

function env(): NodeJS.ProcessEnv {
  const e: Record<string, string | undefined> = { ...process.env, HOME: home, RVR_DATA_DIR: dataDir, NO_COLOR: '1' };
  for (const name of ['RVR_NO_PROJECT', 'RVR_PROJECT', 'RVR_PROJECT_DIR', 'RVR_SESSION', 'RVR_OUTPUT', 'FORCE_COLOR']) delete e[name];
  return e as NodeJS.ProcessEnv;
}
function rvr(args: string[]) {
  const r = spawnSync('bun', [CLI, ...args], { cwd: proj, env: env(), input: '' });
  return { stdout: r.stdout.toString(), stderr: r.stderr.toString(), status: r.status };
}

/** Does the filesystem under the test's directory fold case? */
function foldsCase(): boolean {
  const probe = path.join(root, 'CaseProbe');
  fs.writeFileSync(probe, '');
  return fs.existsSync(path.join(root, 'caseprobe'));
}

beforeAll(() => { assertDistHonorsDataDir(); });
beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'reverie-get-spelling-')));
  home = path.join(root, 'home');
  dataDir = path.join(root, 'data');
  proj = path.join(root, 'proj');
  for (const d of [home, dataDir, path.join(proj, '.reverie')]) fs.mkdirSync(d, { recursive: true });
  expect(rvr(['set', 'arch.api', 'the api']).status).toBe(0);
  expect(rvr(['alias', 'set', 'api', 'arch.api']).status).toBe(0);
});
afterEach(() => {
  session?.close();
  session = undefined;
  fs.rmSync(root, { recursive: true, force: true });
});

describe('get under another spelling of a stored key (#305 F24)', () => {
  it('the CLI labels it, tags its alias, and keys the JSON result by the stored key, with no staleness tag', () => {
    if (!foldsCase()) return;
    const text = rvr(['get', 'ARCH.API']);
    expect(text.status).toBe(0);
    expect(text.stdout).toBe('arch.api (api): the api\n');
    expect(text.stdout + text.stderr).not.toContain('not updated recently');
    expect(text.stdout).toBe(rvr(['get', 'arch.api']).stdout);

    const json = JSON.parse(rvr(['get', 'ARCH.API', '--json']).stdout) as { ok: boolean; result: Record<string, unknown> };
    expect(json.ok).toBe(true);
    expect(json.result).toEqual({ 'arch.api': 'the api' });

    // -p prints the value alone, as before.
    expect(rvr(['get', 'ARCH.API', '-p']).stdout).toBe('the api\n');
  }, SLOW_TEST_MS);

  it('the global store, with -G', () => {
    if (!foldsCase()) return;
    expect(rvr(['set', '-G', 'deps.tool', 'v']).status).toBe(0);
    expect(rvr(['get', '-G', 'DEPS.TOOL']).stdout).toBe('deps.tool: v\n');
    expect((JSON.parse(rvr(['get', '-G', 'DEPS.TOOL', '--json']).stdout) as { result: unknown }).result).toEqual({ 'deps.tool': 'v' });
  }, SLOW_TEST_MS);

  it('MCP reverie_get labels it by the stored key, with no staleness tag', async () => {
    if (!foldsCase()) return;
    session = await openMcpSession({ cwd: proj, env: env() });
    const r = await session.call('reverie_get', { key: 'ARCH.API' });
    expect(r.isError).toBeFalsy();
    expect(r.content[0].text).toBe('arch.api: the api');
  }, SLOW_TEST_MS);
});
