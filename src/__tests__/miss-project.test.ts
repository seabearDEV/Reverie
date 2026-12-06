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
import { openMcpSession, type McpSession } from './helpers/mcpSession';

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

// #305 F92: the server wrote its open miss windows only on beforeExit, which
// runs when it runs out of work (the end of its input). Ended by a signal,
// or by a reply it could not write (the client stopped reading: the CLI's
// EPIPE handler exits), it lost them; a window a call closed was appended
// after the reply; and the roots request's timers held it up to 2 s after
// its input ended (60 s, a client that never answers).
describe('F92: the MCP server at its end', () => {
  const missRows = () => rows('miss-paths.jsonl');
  const slowAppend = path.resolve('src/__tests__/helpers/slowAppend.ts');

  async function withMiss(opts: { entry?: 'cli' } = {}): Promise<McpSession> {
    const session = await openMcpSession({ cwd: outside, env: env(), ...opts });
    expect((await session.call('reverie_get', { key: 'arch.missing92' })).isError).toBe(true);
    return session;
  }

  for (const sig of ['SIGTERM', 'SIGINT'] as const) {
    it(`ended by ${sig}: the open window is written, and the server still ends by the signal`, async () => {
      const session = await withMiss();
      try {
        session.signal(sig);
        expect(await session.exited).toEqual({ code: null, signal: sig });
      } finally {
        session.close();
      }
      expect(missRows().map(r => [r.key, r.resolution])).toEqual([['arch.missing92', 'timeout']]);
    }, 15_000);
  }

  it('ended because a reply could not be written (rvr mcp-server): the open window is written', async () => {
    const session = await withMiss({ entry: 'cli' });
    try {
      session.closeOutput();
      session.send('reverie_get', { key: 'files.missing92' });
      await session.exited;
    } finally {
      session.close();
    }
    expect(missRows().map(r => r.key)).toContain('arch.missing92');
  }, 15_000);

  it('at the end of its input, as before', async () => {
    const session = await withMiss();
    try {
      session.endInput();
      expect(await session.exited).toEqual({ code: 0, signal: null });
    } finally {
      session.close();
    }
    expect(missRows().map(r => [r.key, r.resolution])).toEqual([['arch.missing92', 'timeout']]);
  }, 15_000);

  it('a window a call closes is on disk when that call\'s reply arrives, with its append two seconds late', async () => {
    const session = await openMcpSession({ cwd: outside, env: env(), preload: slowAppend });
    try {
      expect((await session.call('reverie_get', { key: 'arch.missing92' })).isError).toBe(true);
      expect((await session.call('reverie_set', { key: 'arch.missing92', value: 'v', scope: 'global' })).isError).toBeFalsy();
      expect(missRows().map(r => [r.key, r.resolution])).toEqual([['arch.missing92', 'writeback']]);
    } finally {
      session.close();
    }
  }, 15_000);

  it('a client that answers roots: the server ends with its input, not 2 s later', async () => {
    const session = await openMcpSession({ cwd: outside, env: env(), roots: [outside] });
    try {
      await session.call('reverie_get', { key: 'ent.any92' });
      const t0 = Date.now();
      session.endInput();
      await session.exited;
      expect(Date.now() - t0).toBeLessThan(1000);
    } finally {
      session.close();
    }
  }, 15_000);

  it('a client that advertises roots and never answers: the first call waits 2 s at most, and the server ends with its input', async () => {
    const session = await openMcpSession({ cwd: outside, env: env(), roots: [outside], answerRoots: false });
    try {
      const t0 = Date.now();
      await session.call('reverie_get', { key: 'ent.any92' });
      expect(Date.now() - t0).toBeLessThan(4000);
      const t1 = Date.now();
      session.endInput();
      await session.exited;
      expect(Date.now() - t1).toBeLessThan(1000);
    } finally {
      session.close();
    }
  }, 20_000);

  // The review of #339: with no call made, the roots request's 2 s held the
  // server after its input ended. The request now ends with the input.
  for (const entry of [undefined, 'cli'] as const) {
    it(`a client that advertises roots, never answers, and ends its input (${entry === 'cli' ? 'rvr mcp-server' : 'the standalone entry'}): the server ends with it`, async () => {
      const session = await openMcpSession({ cwd: outside, env: env(), roots: [outside], answerRoots: false, ...(entry ? { entry } : {}) });
      try {
        const t0 = Date.now();
        session.endInput();
        expect(await session.exited).toEqual({ code: 0, signal: null });
        expect(Date.now() - t0).toBeLessThan(1000);
      } finally {
        session.close();
      }
    }, 15_000);
  }

  // Only the roots request ends with the input: a call in flight then still
  // gets its reply, and the window it opened is written.
  it('the same client, a call in flight when its input ends: the call is answered and its window written', async () => {
    const session = await openMcpSession({ cwd: outside, env: env(), roots: [outside], answerRoots: false, preload: slowAppend });
    try {
      const reply = session.call('reverie_get', { key: 'arch.missing92' });
      session.endInput();
      expect((await reply).isError).toBe(true);
      expect(await session.exited).toEqual({ code: 0, signal: null });
    } finally {
      session.close();
    }
    expect(missRows().map(r => [r.key, r.resolution])).toEqual([['arch.missing92', 'timeout']]);
  }, 15_000);
});

// #305 F99: the standalone entry (dist/mcp-server.js, rvr-dev-mcp) had no
// EPIPE handler: a client that stopped reading killed it with an uncaught
// EPIPE, a stack trace on stderr and exit 1. And its hints named the server
// as the CLI (`mcp-server.js init`).
describe('F99: the standalone MCP entry', () => {
  it('ends quietly, exit 0, when a reply cannot be written, and writes its open window', async () => {
    const session = await openMcpSession({ cwd: outside, env: env() });
    try {
      expect((await session.call('reverie_get', { key: 'arch.missing99' })).isError).toBe(true);
      session.closeOutput();
      session.send('reverie_get', { key: 'files.missing99' });
      expect(await session.exited).toEqual({ code: 0, signal: null });
    } finally {
      session.close();
    }
    expect(session.stderr()).not.toContain('EPIPE');
    expect(rows('miss-paths.jsonl').map(r => (r as { key?: string }).key)).toContain('arch.missing99');
  }, 15_000);

  it('a hint names the CLI beside it, not the server', async () => {
    const session = await openMcpSession({ cwd: outside, env: env() });
    try {
      const r = await session.call('reverie_set', { key: 'f99.k', value: 'v' });
      expect(r.isError).toBe(true);
      expect(r.content[0].text).toContain('run `index.js init` here, in a shell, to create a project store');
      expect(r.content[0].text).not.toContain('mcp-server.js');
    } finally {
      session.close();
    }
  }, 15_000);
});
