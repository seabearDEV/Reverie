// #305 F71 (siblings found fixing it): a count of one read "1 entries" in
// `rvr stale`, `rvr audit`, MCP `reverie_stale` and init's scaffold line.
// Each now says "1 entry"; other counts are unchanged.
//
// Spawns the built dist (assumes `bun run build` has run) with a private
// HOME, RVR_DATA_DIR and project.

import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { assertDistHonorsDataDir } from './helpers/spawnGuard';
import { openMcpSession, type McpSession } from './helpers/mcpSession';

const CLI = path.resolve('dist/index.js');

let root: string;
let home: string;
let dataDir: string;
let proj: string;
let session: McpSession | undefined;

function env(): NodeJS.ProcessEnv {
  const e: Record<string, string | undefined> = { ...process.env, HOME: home, RVR_DATA_DIR: dataDir, NO_COLOR: '1', GIT_CONFIG_NOSYSTEM: '1' };
  for (const name of ['RVR_NO_PROJECT', 'RVR_PROJECT', 'RVR_PROJECT_DIR', 'RVR_SESSION', 'RVR_OUTPUT', 'DEBUG']) delete e[name];
  for (const name of Object.keys(e)) if (name.startsWith('GIT_') && name !== 'GIT_CONFIG_NOSYSTEM') delete e[name];
  return e as NodeJS.ProcessEnv;
}

function rvr(args: string[]) {
  const r = spawnSync('bun', [CLI, ...args], { cwd: proj, env: env(), input: '' });
  return { stdout: r.stdout.toString(), stderr: r.stderr.toString(), status: r.status };
}

beforeAll(() => { assertDistHonorsDataDir(); });

beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'reverie-singular-')));
  home = path.join(root, 'home');
  dataDir = path.join(root, 'data');
  proj = path.join(root, 'proj');
  for (const d of [home, dataDir, proj]) fs.mkdirSync(d);
});

afterEach(() => {
  session?.close();
  session = undefined;
  fs.rmSync(root, { recursive: true, force: true });
});

describe('a count of one is "1 entry" (#305 F71)', () => {
  it('stale and audit on the CLI, reverie_stale over MCP', async () => {
    expect(rvr(['init', '--no-scan', '--no-claude', '--no-agents']).status).toBe(0);
    expect(rvr(['set', 'a.b', 'v']).status).toBe(0);
    const stale = rvr(['stale', '0']).stdout;
    expect(stale).toContain('1 entry not updated in 0+ days:');
    expect(stale).not.toContain('1 entries');
    const audit = rvr(['audit', 'a.b', '--include-test']).stdout;
    expect(audit).toContain('Audit Log — last 30d, 1 entry');
    expect(audit).not.toContain('1 entries');
    session = await openMcpSession({ cwd: proj, env: env() });
    const mcp = (await session.call('reverie_stale', { days: 0 })).content.map(c => c.text).join('\n');
    expect(mcp).toContain('1 entry not updated in 0+ days:');
    expect(rvr(['set', 'a.c', 'v']).status).toBe(0);
    expect(rvr(['stale', '0']).stdout).toContain('2 entries not updated in 0+ days:');
  });

  it("a store-wide op's audit row, CLI and MCP (#305 F78)", async () => {
    expect(rvr(['init', '--no-scan', '--no-claude', '--no-agents']).status).toBe(0);
    expect(rvr(['set', 'a.b', 'v']).status).toBe(0);
    fs.writeFileSync(path.join(root, 'one.json'), JSON.stringify({ a: { b: 'v' } }));
    expect(rvr(['data', 'import', 'entries', path.join(root, 'one.json'), '-f']).status).toBe(0);
    const row = (JSON.parse(rvr(['--json', 'audit', '--include-test']).stdout) as { result: { tool: string; before?: string; after?: string }[] })
      .result.find(r => r.tool === 'reverie_import');
    expect(row).toMatchObject({ before: '1 entry', after: '1 entry' });
    const audit = rvr(['audit', '--include-test']).stdout;
    expect(audit).toContain('- 1 entry\n');
    expect(audit).not.toContain('1 entries');
    session = await openMcpSession({ cwd: proj, env: env() });
    expect((await session.call('reverie_import', { type: 'entries', data: { a: { b: 'v' }, c: 'w' }, merge: false })).isError).toBeFalsy();
    const mcp = (await session.call('reverie_audit', { writes_only: true, src: 'mcp', include_test: true })).content.map(c => c.text).join('\n');
    expect(mcp).toContain('  - 1 entry\n  + 2 entries');
    expect(mcp).not.toContain('1 entries');
  });

  it("init's scaffold line", () => {
    expect(rvr(['init', '--no-claude', '--no-agents']).status).toBe(0);
    fs.writeFileSync(path.join(proj, 'package.json'), JSON.stringify({ name: 'x' }));
    // Every seed is taken but the one removed: the scaffold adds exactly one.
    expect(rvr(['init', '--no-claude', '--no-agents']).status).toBe(0);
    expect(rvr(['rm', 'conventions.modules']).status).toBe(0);
    const out = rvr(['init', '--no-claude', '--no-agents']).stdout;
    expect(out).toContain('+ conventions.modules');
    expect(out).toContain('Scaffolded 1 entry.');
  });
});
