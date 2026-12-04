// #226 slice 2, end to end: a miss row names the project the miss happened
// in — the telemetry row's `project` and `projectId` for the call that
// opened the window — on both surfaces. A CLI window opens in one invocation
// and closes in a later one, possibly in another directory, so the row must
// carry the opener's project, not the closer's.
//
// Spawns the built dist/ (assumes `bun run build` has run) with a private
// HOME and RVR_DATA_DIR. CLI miss tracking needs a shared session, so every
// CLI call here passes one RVR_SESSION.

import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { assertDistHonorsDataDir } from './helpers/spawnGuard';
import { openMcpSession } from './helpers/mcpSession';

interface Row { tool?: string; hit?: boolean; scope?: string; resolution?: string; project?: string; projectId?: string; src?: string }

const CLI = path.resolve('dist/index.js');
const SESSION = 'miss-project-226';

let root: string;
let home: string;
let dataDir: string;
let projectA: string;
let projectB: string;
let outside: string;

function env(): NodeJS.ProcessEnv {
  const e: Record<string, string | undefined> = { ...process.env, HOME: home, RVR_DATA_DIR: dataDir, RVR_SESSION: SESSION };
  for (const name of ['RVR_NO_PROJECT', 'RVR_PROJECT', 'RVR_PROJECT_DIR']) delete e[name];
  return e as NodeJS.ProcessEnv;
}

function rvr(cwd: string, ...args: string[]): number | null {
  return spawnSync('bun', [CLI, ...args], { cwd, env: env(), input: '' }).status;
}

function rows(file: string): Row[] {
  const p = path.join(dataDir, file);
  if (!fs.existsSync(p)) return [];
  return fs.readFileSync(p, 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l) as Row);
}

/** The telemetry row of the one read that missed (telemetry rows carry no key). */
function missRead(src: string): Row {
  const found = rows('telemetry.jsonl').filter(r => r.tool === 'reverie_get' && r.hit === false && r.src === src);
  expect(found).toHaveLength(1);
  return found[0];
}

/**
 * The MCP server appends its rows without waiting for them, and closing a
 * session kills the process: wait for the miss row and the miss read's
 * telemetry row while it runs. Waiting after the close lost the race on a
 * loaded CI runner (#320).
 */
async function mcpRowsLanded(): Promise<void> {
  for (let i = 0; i < 100; i++) {
    try {
      const read = rows('telemetry.jsonl').some(r => r.tool === 'reverie_get' && r.hit === false && r.src === 'mcp');
      if (read && rows('miss-paths.jsonl').length > 0) return;
    } catch { /* a line still being written */ }
    await new Promise(resolve => setTimeout(resolve, 50));
  }
}

function makeProject(dir: string, origin?: string): void {
  fs.mkdirSync(path.join(dir, '.reverie'), { recursive: true });
  if (origin !== undefined) {
    fs.mkdirSync(path.join(dir, '.git'));
    fs.writeFileSync(path.join(dir, '.git', 'config'), `[remote "origin"]\n\turl = ${origin}\n`);
  }
}

beforeAll(() => { assertDistHonorsDataDir(); });

beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'reverie-miss-project-')));
  home = path.join(root, 'home');
  dataDir = path.join(root, 'data');
  projectA = path.join(root, 'a');
  projectB = path.join(root, 'b');
  outside = path.join(root, 'outside');
  for (const d of [home, dataDir, outside]) fs.mkdirSync(d);
  // A has an origin, so its projectId differs from its path; B has none.
  makeProject(projectA, 'git@github.com:Owner/RepoA.git');
  makeProject(projectB);
});

afterEach(() => { fs.rmSync(root, { recursive: true, force: true }); });

// #305 F14 (owner decision 2026-12-04): a window is closed only from its own
// project; one in another project, or outside any, leaves it open.
describe('CLI miss rows carry the project (#226)', () => {
  it('a miss in project A, left open by a write-back in project B, closed by one in A from another directory, names A, as the miss read\'s telemetry row does', () => {
    // From a subdirectory: the row names the project store's directory, not the working directory.
    const sub = path.join(projectA, 'sub');
    fs.mkdirSync(sub);
    expect(rvr(sub, 'get', 'arch.missing226')).not.toBe(0);
    expect(rvr(projectB, 'set', 'arch.found226', 'v')).toBe(0);
    expect(rows('miss-paths.jsonl')).toHaveLength(0);
    expect(rvr(projectA, 'set', 'arch.found226', 'v')).toBe(0);

    const miss = rows('miss-paths.jsonl');
    expect(miss).toHaveLength(1);
    expect(miss[0].resolution).toBe('writeback');
    const read = missRead('cli');
    expect(read.project).toBe(projectA);
    expect(read.projectId).toBe('github.com/owner/repoa');
    expect([miss[0].project, miss[0].projectId]).toEqual([read.project, read.projectId]);
  });

  it('a miss in project B, left open by a hit outside any project, closed by a hit in B, names B', () => {
    expect(rvr(outside, 'set', '-G', 'ent.here226', 'v')).toBe(0);
    expect(rvr(projectB, 'get', 'arch.missing226')).not.toBe(0);
    expect(rvr(outside, 'get', 'ent.here226')).toBe(0);
    expect(rows('miss-paths.jsonl')).toHaveLength(0);
    expect(rvr(projectB, 'get', 'ent.here226')).toBe(0);

    const miss = rows('miss-paths.jsonl');
    expect(miss).toHaveLength(1);
    expect(miss[0].resolution).toBe('moved_on');
    // No origin: the identity is the path, as on the telemetry row.
    expect([miss[0].project, miss[0].projectId]).toEqual([projectB, projectB]);
    const read = missRead('cli');
    expect([miss[0].project, miss[0].projectId]).toEqual([read.project, read.projectId]);
  });

  it('a miss outside any project, left open by a write-back inside one, closed by a -G write-back, writes no project fields', () => {
    expect(rvr(outside, 'get', 'arch.missing226')).not.toBe(0);
    expect(rvr(projectA, 'set', 'arch.found226', 'v')).toBe(0);
    expect(rows('miss-paths.jsonl')).toHaveLength(0);
    expect(rvr(outside, 'set', '-G', 'arch.found226', 'v')).toBe(0);

    const miss = rows('miss-paths.jsonl');
    expect(miss).toHaveLength(1);
    expect(miss[0].resolution).toBe('writeback');
    expect('project' in miss[0]).toBe(false);
    expect('projectId' in miss[0]).toBe(false);
    expect(missRead('cli').project).toBeUndefined();
  });

  it('a -G miss inside project A is not A\'s: no project fields, though the telemetry row names A with scope global', () => {
    expect(rvr(projectA, 'get', '-G', 'arch.onlyglobal226')).not.toBe(0);
    expect(rvr(projectA, 'set', '-G', 'arch.onlyglobal226', 'v')).toBe(0);

    const miss = rows('miss-paths.jsonl');
    expect(miss).toHaveLength(1);
    expect(miss[0].resolution).toBe('writeback');
    expect('project' in miss[0]).toBe(false);
    expect('projectId' in miss[0]).toBe(false);
    const read = missRead('cli');
    expect([read.scope, read.project]).toEqual(['global', projectA]);
  });
});

describe('MCP miss rows carry the project (#226)', () => {
  it('a miss in the server\'s project names it, as the miss read\'s telemetry row does', async () => {
    // Started in a subdirectory: the row names the project store's directory, not the working directory.
    const sub = path.join(projectA, 'sub');
    fs.mkdirSync(sub);
    const session = await openMcpSession({ cwd: sub, env: env() });
    try {
      expect((await session.call('reverie_get', { key: 'arch.missing226' })).isError).toBe(true);
      expect((await session.call('reverie_set', { key: 'arch.found226', value: 'v' })).isError).toBeFalsy();
      await mcpRowsLanded();
    } finally {
      session.close();
    }
    await new Promise(resolve => setTimeout(resolve, 100));

    const miss = rows('miss-paths.jsonl');
    expect(miss).toHaveLength(1);
    expect(miss[0].resolution).toBe('writeback');
    const read = missRead('mcp');
    expect(read.project).toBe(projectA);
    expect(read.projectId).toBe('github.com/owner/repoa');
    expect([miss[0].project, miss[0].projectId]).toEqual([read.project, read.projectId]);
  });

  it('a scope:"global" miss inside the server\'s project writes no project fields', async () => {
    const session = await openMcpSession({ cwd: projectA, env: env() });
    try {
      expect((await session.call('reverie_get', { key: 'arch.onlyglobal226', scope: 'global' })).isError).toBe(true);
      expect((await session.call('reverie_set', { key: 'arch.onlyglobal226', value: 'v', scope: 'global' })).isError).toBeFalsy();
      await mcpRowsLanded();
    } finally {
      session.close();
    }
    await new Promise(resolve => setTimeout(resolve, 100));

    const miss = rows('miss-paths.jsonl');
    expect(miss).toHaveLength(1);
    expect(miss[0].resolution).toBe('writeback');
    expect('project' in miss[0]).toBe(false);
    expect('projectId' in miss[0]).toBe(false);
    const read = missRead('mcp');
    expect([read.scope, read.project]).toEqual(['global', projectA]);
  });
});
