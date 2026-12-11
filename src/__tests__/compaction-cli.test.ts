// #227 forum slice 9 (docs/design-189-forum-threads.md, #227 — compaction),
// through the built CLI and a running MCP server:
//
// - `set <key> <value> --fold` / reverie_set `fold: true` write the post and
//   delete its replies in the store written; refused, writing nothing, for
//   the handoff key, a batch, and a fold with no value.
// - A new `verified` reply retires the older ones on its thread.
// - `context` tags a thread due for a fold; `stale` lists the threads due.
//
// Spawns the built dist (assumes `bun run build` has run) with a private
// HOME, RVR_DATA_DIR and project directory. Few spawns per test (#305 F18).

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
  const e: Record<string, string | undefined> = {
    ...process.env, HOME: home, RVR_DATA_DIR: dataDir, RVR_COMMITTER: 'ada@example.com', RVR_AGENT_NAME: 'test-agent', GIT_CONFIG_NOSYSTEM: '1',
  };
  for (const name of ['RVR_NO_PROJECT', 'RVR_PROJECT', 'RVR_PROJECT_DIR', 'RVR_SESSION', 'RVR_OUTPUT', 'XDG_CONFIG_HOME']) delete e[name];
  for (const name of Object.keys(e)) if (name.startsWith('GIT_') && name !== 'GIT_CONFIG_NOSYSTEM') delete e[name];
  return e as NodeJS.ProcessEnv;
}

function rvr(args: string[], input = '', cwd = proj) {
  const r = spawnSync('bun', [CLI, ...args], { cwd, env: env(), input });
  return { stdout: r.stdout.toString(), stderr: r.stderr.toString(), status: r.status };
}

interface Envelope {
  ok: boolean;
  result?: Record<string, unknown>;
  error?: { code: string; message: string };
}

function json(args: string[], cwd = proj): Envelope & { status: number | null } {
  const r = rvr(['--json', ...args], '', cwd);
  return { ...(JSON.parse(r.stdout) as Envelope), status: r.status };
}

const text = (r: McpToolResult) => r.content.map(c => c.text).join('\n');
const repliesDir = () => path.join(proj, '.reverie', '_replies');
const listed = (): string[] => (fs.existsSync(repliesDir()) ? fs.readdirSync(repliesDir()).sort() : []);
const threadKeys = (): string[] => listed().map(n => n.slice(0, n.lastIndexOf('@')));

/** Reply files written straight through the store layer, so a test spends no spawn per reply. */
let clock = Date.UTC(2026, 10, 1);
async function replies(key: string, types: ('note' | 'changed' | 'verified')[]): Promise<void> {
  const { writeReply } = await import('../utils/replies');
  for (const type of types) {
    writeReply(path.join(proj, '.reverie'), { key, type, text: `${type} ${clock}`, by: 'ada-e814', now: clock++, ...(type === 'verified' ? { commit: 'abc1234' } : {}) });
  }
}

/** Replies on a post in the global store. */
async function globalReplies(key: string, n: number): Promise<void> {
  const { writeReply } = await import('../utils/replies');
  for (let i = 0; i < n; i++) writeReply(path.join(dataDir, 'store'), { key, type: 'note', text: `g ${clock}`, by: 'ada-e814', now: clock++ });
}

beforeAll(() => { assertDistHonorsDataDir(); });

beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'reverie-compaction-')));
  home = path.join(root, 'home');
  dataDir = path.join(root, 'data');
  proj = path.join(root, 'proj');
  for (const d of [home, dataDir, proj]) fs.mkdirSync(d);
  expect(rvr(['init', '--no-scan', '--no-claude']).status).toBe(0);
  expect(rvr(['set', 'arch.api=the api', 'project.status=v1', 'arch.other=o']).status).toBe(0);
});

afterEach(() => {
  session?.close();
  session = undefined;
  fs.rmSync(root, { recursive: true, force: true });
});

describe('rvr set --fold', () => {
  it('writes the post, then deletes its replies, and says how many', async () => {
    await replies('arch.api', ['note', 'changed', 'note']);
    await replies('arch.other', ['note']);
    const r = rvr(['set', 'arch.api', 'the api, v2', '--fold']);
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toContain("Entry 'arch.api' set successfully.\nFolded 3 replies into 'arch.api'.");
    expect(threadKeys()).toEqual(['arch.other']);
    const again = json(['set', 'arch.api', 'the api, v3', '--fold']);
    expect(again.status).toBe(0);
    expect(again.result).toEqual({ key: 'arch.api', folded: 0 });
    expect(rvr(['get', 'arch.api', '-p']).stdout.trim()).toBe('the api, v3');
  });

  it('an alias refused alone (#305 L28) still folds, and the result says so', async () => {
    await replies('arch.api', ['note', 'note']);
    // An alias named after an entry is refused alone with --confirm; the value and the flag are written.
    const r = json(['set', 'arch.api', 'v2', '--confirm', '-a', 'arch.other', '--fold']);
    expect(r.status).toBe(1);
    expect(r.error?.code).toBe('INVALID_INPUT');
    expect(r.result).toEqual({ key: 'arch.api', confirm: true, folded: 2 });
    expect(listed()).toEqual([]);
  });

  it('a reply it cannot remove stays, named in a warning; the post stands (review of #331, R3)', async () => {
    if (process.getuid?.() === 0) return;   // root removes it anyway
    await replies('arch.api', ['note', 'note']);
    fs.chmodSync(repliesDir(), 0o555);
    try {
      const r = rvr(['set', 'arch.api', 'v2', '--fold']);
      expect(r.status, r.stderr).toBe(0);
      expect(r.stdout).toContain("Folded 0 of 2 replies into 'arch.api'.");
      expect(r.stdout).toMatch(/⚠ \S+_replies\/arch\.api@\S+ was left: EACCES\. The post was written; this reply is still in its thread\./);
      const s = await (session = await openMcpSession({ cwd: proj, env: env() }));
      const mcp = text(await s.call('reverie_set', { key: 'arch.api', value: 'v3', fold: true }));
      expect(mcp).toContain("Folded 0 of 2 replies into 'arch.api'.");
      expect(mcp).toMatch(/warning: \S+ was left: EACCES\. The post was written; this reply is still in its thread\./);
    } finally {
      fs.chmodSync(repliesDir(), 0o755);
    }
    expect(listed()).toHaveLength(2);
    expect(rvr(['get', 'arch.api', '-p']).stdout.trim()).toBe('v3');
  });

  it('refuses, writing nothing: the handoff key, a batch, a fold with no value', async () => {
    await replies('arch.api', ['note']);
    expect(rvr(['reply', 'context.next_session', 'where things stand']).status).toBe(0);
    const before = listed();
    for (const [args, says] of [
      [['set', 'context.next_session', 'post', '--fold'], 'takes no fold'],
      [['set', 'arch.api=x', 'arch.other=y', '--fold'], '--fold takes one entry'],
      [['set', 'arch.api', '-a', 'api', '--fold'], 'give the value'],
    ] as const) {
      const r = json([...args]);
      expect(r.status, args.join(' ')).toBe(1);
      expect(r.error?.code).toBe('INVALID_INPUT');
      expect(r.error?.message).toContain(says);
    }
    expect(listed()).toEqual(before);
    expect(fs.existsSync(path.join(proj, '.reverie', 'context.next_session.json'))).toBe(false);
    expect(rvr(['get', 'arch.api', '-p']).stdout.trim()).toBe('the api');
    expect(json(['get', 'api', '-p']).error?.code).toBe('NOT_FOUND');
  });
});

describe('a global-only entry with replies, folded from inside a project', () => {
  it('is refused in the default scope, writing nothing, and folds with -G', async () => {
    expect(rvr(['set', '-G', 'tools.git', 'global value']).status).toBe(0);
    const { writeReply } = await import('../utils/replies');
    writeReply(path.join(dataDir, 'store'), { key: 'tools.git', type: 'note', text: 'n', by: 'ada-e814' });
    const refused = json(['set', 'tools.git', 'project value', '--fold']);
    expect(refused.status).toBe(1);
    expect(refused.error?.code).toBe('INVALID_INPUT');
    expect(refused.error?.message).toContain('only in the global store, with its thread (1 reply)');
    expect(fs.existsSync(path.join(proj, '.reverie', 'tools.git.json'))).toBe(false);
    const folded = json(['set', '-G', 'tools.git', 'global value, folded', '--fold']);
    expect(folded.result).toEqual({ key: 'tools.git', folded: 1 });
    expect(fs.readdirSync(path.join(dataDir, 'store', '_replies'))).toEqual([]);
  });
});

describe('a thread in the global store names the global scope (review of #331, R2)', () => {
  it('inside a project: get says -G, stale marks it beside a project thread, MCP refuses a project-scope fold', async () => {
    expect(rvr(['set', '-G', 'tools.git', 'global value']).status).toBe(0);
    await globalReplies('tools.git', 5);
    await replies('arch.api', ['note', 'note', 'note', 'note', 'note']);
    expect(rvr(['get', 'tools.git']).stdout).toMatch(/ set -G --exact tools\.git <value> --fold`\.\n$/);
    const stale = rvr(['stale', '100']).stdout;
    expect(stale).toMatch(/tools\.git\s+5 replies \[global\]\n/);
    expect(stale).toMatch(/arch\.api\s+5 replies\n/);
    expect(stale).toContain('For one marked [global], add -G to both.');
    const due = json(['stale', '100']).result?.due as { key: string; store: string }[];
    expect(due.map(d => [d.key, d.store]).sort()).toEqual([['arch.api', 'project'], ['tools.git', 'global']]);

    const s = await (session = await openMcpSession({ cwd: proj, env: env() }));
    expect(text(await s.call('reverie_get', { key: 'tools.git' }))).toMatch(/reverie_set 'tools\.git' with fold: true, exact: true and scope "global"\.$/);
    const mcpStale = text(await s.call('reverie_stale', { days: 100 }));
    expect(mcpStale).toContain('tools.git  (5 replies) [global]');
    expect(mcpStale).toContain('For one marked [global], use scope "global" on both calls.');
    // Refused in the default scope and in the project scope named (owner, review R4): neither folds the global thread.
    for (const scope of [undefined, 'project'] as const) {
      const refused = await s.call('reverie_set', { key: 'tools.git', value: 'project value', fold: true, ...(scope && { scope }) });
      expect(refused.isError, String(scope)).toBe(true);
      expect(text(refused)).toContain('only in the global store, with its thread (5 replies)');
    }
    expect(fs.existsSync(path.join(proj, '.reverie', 'tools.git.json'))).toBe(false);
    // Without fold, the project scope named still writes a project entry over the global one.
    expect(text(await s.call('reverie_set', { key: 'tools.git', value: 'project value', scope: 'project' }))).toMatch(/^Set: tools\.git \(\d+B\) → project /);
    expect(fs.existsSync(path.join(proj, '.reverie', 'tools.git.json'))).toBe(true);
  });

  it('outside a project: the command get and stale print is the one that folds', async () => {
    const outside = path.join(root, 'outside');
    fs.mkdirSync(outside);
    expect(rvr(['set', '-G', 'tools.git', 'global value']).status).toBe(0);
    await globalReplies('tools.git', 5);
    expect(rvr(['get', 'tools.git'], '', outside).stdout).toMatch(/ set -G --exact tools\.git <value> --fold`\.\n$/);
    expect(rvr(['stale', '100'], '', outside).stdout).toMatch(/ get -G --exact <key>`.* set -G --exact <key> <value> --fold`\.\n/);

    const s = await (session = await openMcpSession({ cwd: outside, env: env() }));
    expect(text(await s.call('reverie_get', { key: 'tools.git' }))).toMatch(/reverie_set 'tools\.git' with fold: true, exact: true and scope "global"\.$/);
    expect(text(await s.call('reverie_stale', { days: 100 }))).toContain('reverie_set it with fold: true, exact: true and scope "global".');
    expect(text(await s.call('reverie_set', { key: 'tools.git', value: 'folded', fold: true, exact: true, scope: 'global' }))).toContain("Folded 5 replies into 'tools.git'.");
    expect(fs.readdirSync(path.join(dataDir, 'store', '_replies'))).toEqual([]);
  });
});

describe('a verified reply retires the older ones', () => {
  it('in text and in JSON', async () => {
    await replies('arch.api', ['verified', 'note']);
    const r = rvr(['reply', 'arch.api', '--type', 'verified', '--commit', 'def5678', 'still true']);
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toContain('Removed 1 older verified reply.');
    const second = json(['reply', 'arch.api', '--type', 'verified', '--commit', '0123abc', 'again']);
    expect(second.result?.retired).toBe(1);
    const files = listed();
    expect(files.filter(n => /Z-v-/.test(n))).toHaveLength(1);
    expect(files.filter(n => /Z-n-/.test(n))).toHaveLength(1);
  });
});

describe('due for a fold', () => {
  it('context tags the thread; stale lists it even when no entry is stale', async () => {
    await replies('project.status', ['changed']);
    await replies('arch.api', ['note', 'note', 'note', 'note', 'note']);
    await replies('arch.other', ['changed']);
    const page = rvr(['context']).stdout;
    expect(page).toMatch(/project\.status: v1 \(1 reply, last \S+ by ada-e814, fold due\)/);
    expect(page).toMatch(/arch\.api: the api \(5 replies, last \S+ by ada-e814, fold due\)/);
    expect(page).toMatch(/arch\.other: o \(1 reply, last \S+ by ada-e814\)\n/);
    // get says so under the thread: text, -p (stderr), JSON.
    expect(rvr(['get', 'arch.api']).stdout).toMatch(/\(note\): note \d+\nDue for a fold: rewrite the entry .* set --exact arch\.api <value> --fold`\.\n$/);
    const plain = rvr(['get', 'project.status', '-p']);
    expect(plain.stdout).toBe('v1\n');
    expect(plain.stderr).toContain("note: Due for a fold: rewrite the entry to take in what these replies settled, then `");
    expect(json(['get', 'project.status']).result).toMatchObject({ 'project.status': 'v1', _foldDue: true });
    expect(json(['get', 'arch.other']).result).not.toHaveProperty('_foldDue');
    expect(rvr(['get', 'arch.other']).stdout).not.toContain('Due for a fold');
    const replies2 = json(['context']).result?.replies as Record<string, { due?: boolean }>;
    expect(replies2['project.status'].due).toBe(true);
    expect(replies2['arch.other']).not.toHaveProperty('due');

    const stale = rvr(['stale', '100']).stdout;
    expect(stale).toContain('No entries older than 100 days.');
    expect(stale).toContain('2 threads due for a fold:');
    expect(stale).toMatch(/arch\.api\s+5 replies\n/);
    expect(stale).toMatch(/project\.status\s+1 reply, 1 changed\n/);
    expect(stale).toContain('<key> <value> --fold');
    const due = json(['stale', '100']).result?.due as Record<string, unknown>[];
    expect(due.map(d => d.key).sort()).toEqual(['arch.api', 'project.status']);
    expect(due.find(d => d.key === 'arch.api')).toMatchObject({ store: 'project', replies: 5, changed: 0, by: 'ada-e814' });

    // Folded: the tag and the listing are gone.
    expect(rvr(['set', 'arch.api', 'the api, with the notes', '--fold']).status).toBe(0);
    expect((json(['stale', '100']).result?.due as { key: string }[]).map(d => d.key)).toEqual(['project.status']);
  });

  it('a store with no thread due lists none, in text or JSON', () => {
    expect(rvr(['stale', '100']).stdout).not.toContain('due for a fold');
    expect(json(['stale', '100']).result).toEqual({ thresholdDays: 100, stale: [] });
  });
});

describe('MCP', () => {
  it('reverie_set fold: true, its refusal, reverie_stale, and a verified reply retiring', async () => {
    await replies('arch.api', ['note', 'note', 'note', 'note', 'verified']);
    await replies('project.status', ['changed']);
    const s = await (session = await openMcpSession({ cwd: proj, env: env() }));

    const stale = text(await s.call('reverie_stale', { days: 100 }));
    expect(stale).toContain('No entries older than 100 days.\n\n2 threads due for a fold:\narch.api  (5 replies)\nproject.status  (1 reply, 1 changed)');
    expect(stale).toContain('reverie_set it with fold: true and exact: true.');

    expect(text(await s.call('reverie_get', { key: 'arch.api' }))).toMatch(/\nDue for a fold: rewrite the entry to take in what these replies settled, then reverie_set 'arch\.api' with fold: true and exact: true\.$/);
    expect(text(await s.call('reverie_get', { key: 'arch.other' }))).not.toContain('Due for a fold');

    const retired = text(await s.call('reverie_reply', { key: 'arch.api', text: 'ok', type: 'verified', commit: 'def5678' }));
    expect(retired).toContain('Removed 1 older verified reply.');

    const refused = await s.call('reverie_set', { key: 'context.next_session', value: 'x', fold: true });
    expect(refused.isError).toBe(true);
    expect(text(refused)).toContain('takes no fold');

    const set = text(await s.call('reverie_set', { key: 'arch.api', value: 'the api, folded', fold: true }));
    expect(set).toContain("Folded 5 replies into 'arch.api'.");
    expect(threadKeys()).toEqual(['project.status']);
    expect(text(await s.call('reverie_get', { key: 'arch.api' }))).toContain('the api, folded');
  });
});
