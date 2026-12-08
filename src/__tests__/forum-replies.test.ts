// #189 forum slice 3 (docs/design-189-forum-threads.md): the reply verb, the
// cascades that carry a thread with its post, and lint's orphan check,
// through the built CLI and a running MCP server.
//
// - `rvr reply` / `reverie_reply`: one append-only reply file per call, in
//   the store that holds the post; the writer is RVR_COMMITTER, then git's
//   user.email, then the `committer` setting, then `unknown` with a warning.
// - `rm` takes the thread, `rename` moves it, `data reset entries` empties
//   `_replies/`, `copy` takes none.
// - An orphaned thread (replies whose entry is gone) fails lint, and `rm` of
//   its key removes it (owner decisions 2026-11-30).
//
// Spawns the built dist (assumes `bun run build` has run) with a private
// HOME, RVR_DATA_DIR and project directory.

import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { assertDistHonorsDataDir } from './helpers/spawnGuard';
import { openMcpSession, type McpSession, type McpToolResult } from './helpers/mcpSession';
import { committerHandle } from '../utils/committer';
import { REPLY_KEY_MAX_BYTES } from '../utils/replies';

const CLI = path.resolve('dist/index.js');
const ADA = 'ada@example.com';

let root: string;
let home: string;
let dataDir: string;
let proj: string;
let session: McpSession | undefined;

function env(extra: Record<string, string | undefined> = {}): NodeJS.ProcessEnv {
  const e: Record<string, string | undefined> = {
    ...process.env, HOME: home, RVR_DATA_DIR: dataDir, RVR_COMMITTER: ADA, RVR_AGENT_NAME: 'test-agent', GIT_CONFIG_NOSYSTEM: '1',
  };
  for (const name of ['RVR_NO_PROJECT', 'RVR_PROJECT', 'RVR_PROJECT_DIR', 'RVR_SESSION', 'RVR_OUTPUT', 'XDG_CONFIG_HOME']) delete e[name];
  for (const name of Object.keys(e)) if (name.startsWith('GIT_') && name !== 'GIT_CONFIG_NOSYSTEM') delete e[name];
  for (const [k, v] of Object.entries(extra)) {
    if (v === undefined) delete e[k];
    else e[k] = v;
  }
  return e as NodeJS.ProcessEnv;
}

function rvr(args: string[], opts: { cwd?: string; env?: Record<string, string | undefined>; input?: string } = {}) {
  const r = spawnSync('bun', [CLI, ...args], { cwd: opts.cwd ?? proj, env: env(opts.env), input: opts.input ?? '' });
  return { stdout: r.stdout.toString(), stderr: r.stderr.toString(), status: r.status };
}

function ok(args: string[], opts: { env?: Record<string, string | undefined> } = {}): void {
  const r = rvr(args, opts);
  expect(r.status, `rvr ${args.join(' ')}: ${r.stderr}`).toBe(0);
}

interface Envelope {
  ok: boolean;
  result?: Record<string, unknown>;
  error?: { code: string; message: string };
  warnings?: { code: string; message: string }[];
}

function json(args: string[], opts: { env?: Record<string, string | undefined>; input?: string } = {}): Envelope & { status: number | null } {
  const r = rvr(['--json', ...args], opts);
  return { ...(JSON.parse(r.stdout) as Envelope), status: r.status };
}

const text = (r: McpToolResult) => r.content.map(c => c.text).join('\n');
const projectReplies = () => path.join(proj, '.reverie', '_replies');
const globalReplies = () => path.join(dataDir, 'store', '_replies');
const listed = (dir: string): string[] => (fs.existsSync(dir) ? fs.readdirSync(dir).sort() : []);
/** The keys the files in a `_replies/` name, sorted. */
const threadKeys = (dir: string): string[] => listed(dir).map(n => n.slice(0, n.lastIndexOf('@')));

async function server(extra: Record<string, string | undefined> = {}): Promise<McpSession> {
  session = await openMcpSession({ cwd: proj, env: env(extra) });
  return session;
}

beforeAll(() => { assertDistHonorsDataDir(); });

beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'reverie-forum-replies-')));
  home = path.join(root, 'home');
  dataDir = path.join(root, 'data');
  proj = path.join(root, 'proj');
  for (const d of [home, dataDir, proj]) fs.mkdirSync(d);
  ok(['init', '--no-scan', '--no-claude']);
  ok(['set', 'arch.api', 'the api']);
});

afterEach(() => {
  session?.close();
  session = undefined;
  fs.rmSync(root, { recursive: true, force: true });
});

describe('rvr reply', () => {
  it('writes one file in the store that holds the post, and says what it wrote', () => {
    const r = json(['reply', 'arch.api', 'still', 'true']);
    expect(r.status).toBe(0);
    const files = listed(projectReplies());
    expect(files).toHaveLength(1);
    expect(r.result).toEqual({ key: 'arch.api', type: 'note', by: committerHandle(ADA), store: 'project', file: files[0] });
    expect(files[0]).toMatch(new RegExp(`^arch\\.api@\\d{8}T\\d{9}Z-n-${committerHandle(ADA)}-[0-9a-f]{6}\\.json$`));
    const body = JSON.parse(fs.readFileSync(path.join(projectReplies(), files[0]), 'utf8')) as { reply: string; type: string; meta: Record<string, unknown> };
    expect(body.reply).toBe('still true');
    expect(body.type).toBe('note');
    expect(body.meta.by).toBe(committerHandle(ADA));
    expect(body.meta.agent).toBe('test-agent');
    // A reply changes no entry: the post, and the address, are untouched.
    expect(rvr(['get', 'arch.api', '-p']).stdout.trim()).toBe('the api');
    expect(fs.readFileSync(path.join(projectReplies(), files[0]), 'utf8')).not.toContain(ADA);
  });

  it('a verified reply carries its commit; each type gets its letter', () => {
    expect(json(['reply', 'arch.api', '--type', 'verified', '--commit', 'abc1234', 'checked']).status).toBe(0);
    expect(json(['reply', 'arch.api', '--type', 'changed', 'now says x']).status).toBe(0);
    expect(json(['reply', 'arch.api', '--type', 'question', 'why?']).status).toBe(0);
    const files = listed(projectReplies());
    expect(files.map(n => n.split('-')[1].slice(-1)).sort()).toEqual(['c', 'q', 'v']);
    const verified = files.find(n => /Z-v-/.test(n))!;
    expect((JSON.parse(fs.readFileSync(path.join(projectReplies(), verified), 'utf8')) as { meta: { commit: string } }).meta.commit).toBe('abc1234');
  });

  it('the text can come from stdin', () => {
    expect(json(['reply', 'arch.api'], { input: 'piped text\n' }).status).toBe(0);
    const [file] = listed(projectReplies());
    expect((JSON.parse(fs.readFileSync(path.join(projectReplies(), file), 'utf8')) as { reply: string }).reply).toBe('piped text');
  });

  it('refuses, writing nothing: no such entry, a namespace, a bad type, a verified reply without a commit, a commit on a note, no text', () => {
    ok(['set', 'arch.web', 'w']);
    const cases: [string[], string][] = [
      [['reply', 'nope', 'x'], 'NOT_FOUND'],
      [['reply', 'arch', 'x'], 'INVALID_INPUT'],
      [['reply', 'arch.api', '--type', 'praise', 'x'], 'INVALID_INPUT'],
      [['reply', 'arch.api', '--type', 'verified', 'x'], 'INVALID_INPUT'],
      [['reply', 'arch.api', '--type', 'verified', '--commit', 'XYZ', 'x'], 'INVALID_INPUT'],
      [['reply', 'arch.api', '--commit', 'abc1234', 'x'], 'INVALID_INPUT'],
      [['reply', 'arch.api', '   '], 'INVALID_INPUT'],
    ];
    for (const [args, code] of cases) {
      const r = json(args);
      expect(r.status, args.join(' ')).toBe(1);
      expect(r.error?.code, args.join(' ')).toBe(code);
    }
    expect(fs.existsSync(projectReplies())).toBe(false);
  });

  it('who wrote: RVR_COMMITTER, then git\'s user.email, then the committer setting, then unknown with a warning', () => {
    const by = (extra: Record<string, string | undefined>) => {
      const r = json(['reply', 'arch.api', 'x'], { env: extra });
      expect(r.status).toBe(0);
      return r;
    };
    expect(by({}).result?.by).toBe(committerHandle(ADA));

    const unknown = by({ RVR_COMMITTER: undefined });
    expect(unknown.result?.by).toBe('unknown');
    expect(unknown.warnings?.map(w => w.code)).toContain('COMMITTER_UNKNOWN');
    // Said once, in warnings[]; the result is what was written.
    expect(unknown.result).not.toHaveProperty('warning');
    expect(rvr(['reply', 'arch.api', 'x'], { env: { RVR_COMMITTER: undefined } }).stderr).toContain('config set committer');

    expect(json(['config', 'set', 'committer', 'Bob@Example.com']).status).toBe(0);
    expect(by({ RVR_COMMITTER: undefined }).result?.by).toBe(committerHandle('bob@example.com'));
    expect(json(['config', 'set', 'committer', '  ']).error?.code).toBe('INVALID_INPUT');

    // git's answer is the store's repository's, ahead of the setting.
    const git = (args: string[]) => spawnSync('git', args, { cwd: proj, env: env() });
    if (git(['init', '-q']).status === 0) {
      expect(git(['config', 'user.email', 'cy@example.com']).status).toBe(0);
      expect(by({ RVR_COMMITTER: undefined }).result?.by).toBe(committerHandle('cy@example.com'));
    }
  });

  it('an alias names its entry; a global-only entry takes its reply in the global store; -G does not reach a project entry', () => {
    ok(['alias', 'set', 'api', 'arch.api']);
    expect(json(['reply', 'api', 'via alias']).result?.key).toBe('arch.api');

    ok(['set', '-G', 'g.only', 'global']);
    const g = json(['reply', 'g.only', 'x']);
    expect(g.result?.store).toBe('global');
    expect(threadKeys(globalReplies())).toEqual(['g.only']);

    expect(json(['reply', '-G', 'arch.api', 'x']).error?.code).toBe('NOT_FOUND');
    expect(threadKeys(projectReplies())).toEqual(['arch.api']);
  });

  it('a project alias does not take a reply into the global store (owner decision 2026-11-30); -G with the key does', () => {
    ok(['set', '-G', 'secrets.k', 'global']);
    // As a cloned repository's alias map could hold it.
    fs.writeFileSync(path.join(proj, '.reverie', '_aliases.json'), JSON.stringify({ api2: 'secrets.k' }));
    const r = json(['reply', 'api2', 'x']);
    expect(r.error?.code).toBe('INVALID_INPUT');
    expect(r.error?.message).toContain("this project's alias for 'secrets.k'");
    expect(fs.existsSync(globalReplies())).toBe(false);
    // The user's own global alias, and the key itself, still reach the global post.
    ok(['alias', 'set', '-G', 'mine', 'secrets.k']);
    expect(json(['reply', 'mine', 'x']).result?.store).toBe('global');
    expect(json(['reply', '-G', 'secrets.k', 'y']).result?.store).toBe('global');
    expect(threadKeys(globalReplies())).toEqual(['secrets.k', 'secrets.k']);
  });

  it('a handoff note to a global store whose directory cannot be made fails IO', () => {
    if (process.getuid?.() === 0) return;   // root ignores the directory's mode
    fs.rmSync(path.join(dataDir, 'store'), { recursive: true, force: true });
    fs.chmodSync(dataDir, 0o500);
    let r: ReturnType<typeof json>;
    try {
      r = json(['reply', '-G', 'context.next_session', 'note']);
    } finally {
      fs.chmodSync(dataDir, 0o700);
    }
    expect(r.status).toBe(1);
    expect(r.error?.code).toBe('IO');
  });

  it('a handoff note to a global store never written makes the store directory', () => {
    fs.rmSync(path.join(dataDir, 'store'), { recursive: true, force: true });
    const r = json(['reply', '-G', 'context.next_session', 'note']);
    expect(r.status, JSON.stringify(r.error)).toBe(0);
    expect(r.result?.store).toBe('global');
    expect(threadKeys(globalReplies())).toEqual(['context.next_session']);
  });

  it('the handoff key takes a reply with no entry, and lint does not count it as orphaned', () => {
    expect(json(['reply', 'context.next_session', 'handoff note']).status).toBe(0);
    expect(threadKeys(projectReplies())).toEqual(['context.next_session']);
    expect(json(['lint']).result?.orphanedReplies).toBeUndefined();
  });

  it('a key too long to take replies is refused', () => {
    const key = `context.${'k'.repeat(REPLY_KEY_MAX_BYTES - 7)}`;
    ok(['set', key, 'long']);
    const r = json(['reply', key, 'x']);
    expect(r.error?.code).toBe('INVALID_INPUT');
    expect(r.error?.message).toContain('too long to take replies');
    expect(fs.existsSync(projectReplies())).toBe(false);
  });

  it('a `_replies` that is a symbolic link is refused STORE_UNREADABLE, and nothing is written through it', () => {
    const elsewhere = path.join(root, 'elsewhere');
    fs.mkdirSync(elsewhere);
    fs.symlinkSync(elsewhere, projectReplies());
    const r = json(['reply', 'arch.api', 'x']);
    expect(r.error?.code).toBe('STORE_UNREADABLE');
    expect(fs.readdirSync(elsewhere)).toEqual([]);
    const lint = json(['lint']);
    expect(lint.error?.code).toBe('STORE_UNREADABLE');
    expect((lint.result?.unreadable as { kind: string; key?: string }[])[0]).toMatchObject({ kind: 'reply', reason: 'read' });
  });

  it('two stored keys that differ only by Unicode form would share a thread: refused (where the disk keeps both)', () => {
    const nfc = 'arch.caf' + String.fromCodePoint(0xe9);
    const nfd = 'arch.caf' + 'e' + String.fromCodePoint(0x301);
    ok(['set', nfc, 'one']);
    const stored = fs.readFileSync(path.join(proj, '.reverie', `${nfc}.json`));
    fs.writeFileSync(path.join(proj, '.reverie', `${nfd}.json`), stored);
    // A disk that folds Unicode forms (APFS, HFS+) keeps one file: nothing to refuse there.
    if (fs.readdirSync(path.join(proj, '.reverie')).filter(n => n.startsWith('arch.caf')).length < 2) return;
    const r = json(['reply', nfc, 'x']);
    expect(r.error?.code).toBe('INVALID_INPUT');
    expect(r.error?.message).toContain('share one thread');
  });

  it('audit: the row records the reply, never the post', () => {
    ok(['reply', 'arch.api', 'the reply text']);
    const rows = fs.readFileSync(path.join(dataDir, 'audit.jsonl'), 'utf8').trim().split('\n').map(l => JSON.parse(l) as Record<string, unknown>);
    const row = rows.find(r => r.tool === 'reverie_reply')!;
    expect(row).toMatchObject({ op: 'write', key: 'arch.api', success: true, after: 'the reply text' });
    expect(row.before).toBeUndefined();
  });

  it('write-amp: a reply counts as a write to its entry', () => {
    const shared = { RVR_SESSION: 'forum-amp' };
    ok(['set', 'arch.x', 'v1'], { env: shared });
    expect(json(['reply', 'arch.x', 'one'], { env: shared }).warnings ?? []).toEqual([]);
    const third = json(['reply', 'arch.x', 'two'], { env: shared });
    expect(third.warnings?.find(w => w.code === 'WRITE_AMP')).toBeDefined();
  });
});

describe('the thread follows its post', () => {
  beforeEach(() => {
    ok(['set', 'ns.a.x', 'x']);
    ok(['set', 'ns.a.y', 'y']);
    ok(['set', 'ns.ab', 'sibling']);
    for (const k of ['arch.api', 'ns.a.x', 'ns.a.y', 'ns.ab']) ok(['reply', k, `on ${k}`]);
  });

  it('rm takes the thread of the key and of every key under it, and says so', () => {
    const r = json(['rm', '-f', 'ns.a']);
    expect(r.status).toBe(0);
    expect(r.result).toMatchObject({ key: 'ns.a', removed: true, replies: 2 });
    // `ns.ab` is not under `ns.a`.
    expect(threadKeys(projectReplies())).toEqual(['arch.api', 'ns.ab']);
    expect(rvr(['rm', '-f', 'ns.ab']).stdout).toContain('and its reply');
  });

  it('rename moves the threads with the entries, each name kept past its @', () => {
    const before = listed(projectReplies()).filter(n => n.startsWith('ns.a.'));
    const r = json(['rename', 'ns.a', 'web.a']);
    expect(r.status).toBe(0);
    expect(r.result).toMatchObject({ from: 'ns.a', to: 'web.a', replies: 2 });
    const after = listed(projectReplies());
    for (const n of before) {
      expect(after).toContain(`web.a.${n.slice('ns.a.'.length)}`);
      expect(after).not.toContain(n);
    }
    expect(threadKeys(projectReplies())).toEqual(['arch.api', 'ns.ab', 'web.a.x', 'web.a.y']);
  });

  it('rename refuses a new key too long to take replies, and writes nothing', () => {
    const long = `context.${'k'.repeat(REPLY_KEY_MAX_BYTES)}`;
    const files = listed(projectReplies());
    const r = json(['rename', 'arch.api', long]);
    expect(r.error?.code).toBe('INVALID_INPUT');
    expect(r.error?.message).toContain('too long to take replies');
    expect(listed(projectReplies())).toEqual(files);
    expect(rvr(['get', 'arch.api', '-p']).stdout.trim()).toBe('the api');
  });

  it('a default-scope rename of a global entry copies it: the global thread stays with the global post', () => {
    ok(['set', '-G', 'g.k', 'global']);
    ok(['reply', 'g.k', 'on global']);
    // A project thread of that name, orphaned: not the global post's, and not the copy's.
    const [g] = listed(globalReplies());
    fs.copyFileSync(path.join(globalReplies(), g), path.join(projectReplies(), g));
    expect(json(['rename', 'g.k', 'p.k']).status).toBe(0);
    expect(threadKeys(globalReplies())).toEqual(['g.k']);
    expect(threadKeys(projectReplies())).toContain('g.k');
    expect(threadKeys(projectReplies())).not.toContain('p.k');
  });

  it('copy takes no replies', () => {
    expect(json(['copy', 'arch.api', 'arch.copy']).status).toBe(0);
    expect(threadKeys(projectReplies())).not.toContain('arch.copy');
  });

  it('data reset entries takes every reply; data reset aliases takes none', () => {
    expect(json(['data', 'reset', 'aliases', '-P', '-f']).status).toBe(0);
    expect(listed(projectReplies())).toHaveLength(4);
    const r = rvr(['data', 'reset', 'entries', '-P', '-f']);
    expect(r.status).toBe(0);
    expect(r.stdout).toContain('with 4 replies');
    expect(listed(projectReplies())).toEqual([]);
  });

  it('rm of an invalid entry file takes its own thread only (#305 L17)', () => {
    // A thread under the key, as a merge could leave it: not the invalid file's.
    const [own] = listed(projectReplies()).filter(n => n.startsWith('ns.ab@'));
    fs.copyFileSync(path.join(projectReplies(), own), path.join(projectReplies(), `ns.ab.sub${own.slice(own.lastIndexOf('@'))}`));
    fs.writeFileSync(path.join(proj, '.reverie', 'ns.ab.json'), '{"value": ');
    expect(json(['rm', '-f', 'ns.ab']).status).toBe(0);
    expect(threadKeys(projectReplies())).toEqual(['arch.api', 'ns.a.x', 'ns.a.y', 'ns.ab.sub']);
  });

  it('a cascade that fails leaves the files, warns, and still removes the entry; lint then reports the thread', () => {
    if (process.getuid?.() === 0) return;   // root ignores the directory's mode
    fs.chmodSync(projectReplies(), 0o500);
    try {
      const r = rvr(['rm', '-f', 'ns.ab']);
      expect(r.status).toBe(0);
      expect(r.stdout).toContain('was left');
      expect(rvr(['get', 'ns.ab']).status).not.toBe(0);
    } finally {
      fs.chmodSync(projectReplies(), 0o700);
    }
    expect(threadKeys(projectReplies())).toContain('ns.ab');
    expect(json(['lint']).result?.orphanedReplies).toEqual([expect.objectContaining({ key: 'ns.ab', count: 1 })]);
  });
});

describe('orphaned threads', () => {
  beforeEach(() => {
    ok(['set', 'gone.k', 'v']);
    ok(['reply', 'gone.k', 'one']);
    ok(['reply', 'gone.k', 'two']);
    // A merge that removed the post on one side: by hand, past every check.
    fs.unlinkSync(path.join(proj, '.reverie', 'gone.k.json'));
  });

  it('lint fails INVALID_INPUT and lists them, with the way out', () => {
    const r = json(['lint']);
    expect(r.status).toBe(1);
    expect(r.error?.code).toBe('INVALID_INPUT');
    expect(r.result?.orphanedReplies).toEqual([{ key: 'gone.k', count: 2, fix: expect.stringContaining('rm --exact gone.k') }]);
    const t = rvr(['lint']);
    expect(t.status).toBe(1);
    expect(t.stdout).toContain("'gone.k' (2 replies)");
  });

  it('rm of the key removes them; then it is not found', () => {
    const r = json(['rm', '-f', 'gone.k']);
    expect(r.status).toBe(0);
    expect(r.result).toEqual({ key: 'gone.k', removed: true, replies: 2, orphaned: true });
    expect(listed(projectReplies())).toEqual([]);
    expect(rvr(['rm', '-f', 'gone.k']).stdout).toContain("Entry 'gone.k' not found.");
    expect(json(['lint']).status).toBe(0);
  });

  it('rm that can remove none of them fails IO, and leaves them', () => {
    if (process.getuid?.() === 0) return;   // root ignores the directory's mode
    fs.chmodSync(projectReplies(), 0o500);
    let r: ReturnType<typeof json>;
    try {
      r = json(['rm', '-f', 'gone.k']);
    } finally {
      fs.chmodSync(projectReplies(), 0o700);
    }
    expect(r.status).toBe(1);
    expect(r.error?.code).toBe('IO');
    expect(listed(projectReplies())).toHaveLength(2);
  });

  it('a project orphan whose key the global store holds: rm removes the orphans and leaves the global entry', () => {
    ok(['set', '-G', 'g.k', 'global']);
    ok(['set', 'g.k', 'project']);
    ok(['reply', 'g.k', 'on the project post']);
    fs.unlinkSync(path.join(proj, '.reverie', 'g.k.json'));
    expect(json(['lint']).result?.orphanedReplies).toEqual(expect.arrayContaining([
      expect.objectContaining({ key: 'g.k', fix: expect.stringContaining('rm --exact g.k') }),
    ]));
    const r = json(['rm', '-f', 'g.k']);
    expect(r.result).toEqual({ key: 'g.k', removed: true, replies: 1, orphaned: true });
    expect((r.warnings ?? []).map(w => w.message).join('\n')).toContain("'g.k' is still an entry in the global store");
    expect(threadKeys(projectReplies())).toEqual(['gone.k', 'gone.k']);
    expect(rvr(['get', '-G', 'g.k', '-p']).stdout.trim()).toBe('global');
  });

  it('rm of a namespace with a live entry and an orphaned thread under it removes both, as an entry removal', () => {
    ok(['set', 'ns.x', 'x']);
    ok(['reply', 'ns.x', 'on x']);
    const [own] = listed(projectReplies()).filter(n => n.startsWith('ns.x@'));
    fs.copyFileSync(path.join(projectReplies(), own), path.join(projectReplies(), `ns.gone${own.slice(own.lastIndexOf('@'))}`));
    const r = json(['rm', '-f', 'ns']);
    expect(r.result).toEqual({ key: 'ns', removed: true, replies: 2 });
    expect(rvr(['get', 'ns.x']).status).not.toBe(0);
    expect(threadKeys(projectReplies())).toEqual(['gone.k', 'gone.k']);
  });

  it('a global orphan: lint -G names `rm -G`, which removes it', () => {
    ok(['set', '-G', 'gg.k', 'v']);
    ok(['reply', '-G', 'gg.k', 'x']);
    fs.unlinkSync(path.join(dataDir, 'store', 'gg.k.json'));
    const lint = json(['lint', '-G']);
    expect(lint.result?.orphanedReplies).toEqual([expect.objectContaining({ key: 'gg.k', fix: expect.stringContaining('rm -G --exact gg.k') })]);
    expect(json(['rm', '-G', '-f', 'gg.k']).result).toEqual({ key: 'gg.k', removed: true, replies: 1, orphaned: true });
    expect(listed(globalReplies())).toEqual([]);
  });

  it('a thread whose entry file does not parse is not orphaned: the post is there', () => {
    fs.writeFileSync(path.join(proj, '.reverie', 'gone.k.json'), '<<<<<<< ours\n{}\n=======\n{}\n>>>>>>> theirs\n');
    const r = json(['lint']);
    expect(r.error?.code).toBe('STORE_UNREADABLE');
    expect(r.result?.orphanedReplies).toBeUndefined();
  });
});

describe('handoff notes with no post', () => {
  it('stay when the namespace they sit in is removed; rm of the handoff key takes them', () => {
    ok(['set', 'context.other', 'o']);
    ok(['reply', 'context.next_session', 'note']);
    expect(json(['rm', '-f', 'context']).status).toBe(0);
    expect(threadKeys(projectReplies())).toEqual(['context.next_session']);
    // Nothing under `context` now, and the handoff thread is no orphan of it.
    expect(rvr(['rm', '-f', 'context']).stdout).toContain("Entry 'context' not found.");
    expect(json(['rm', '-f', 'context.next_session']).result).toEqual({ key: 'context.next_session', removed: true, replies: 1, orphaned: true });
    expect(listed(projectReplies())).toEqual([]);
  });
});

describe('an unreadable reply file', () => {
  it('fails lint as a reply; a get of its entry warns (slice 4) and no other command does', () => {
    ok(['reply', 'arch.api', 'fine']);
    const [good] = listed(projectReplies());
    const bad = good.replace(/-[0-9a-f]{6}\.json$/, '-ffffff.json');
    fs.writeFileSync(path.join(projectReplies(), bad), '{');
    const r = json(['lint']);
    expect(r.error?.code).toBe('STORE_UNREADABLE');
    expect(r.result?.unreadable).toEqual([expect.objectContaining({ kind: 'reply', key: 'arch.api', reason: 'parse' })]);
    // It never blocks the post.
    const get = json(['get', 'arch.api']);
    expect(get.status).toBe(0);
    expect(get.result?.['arch.api']).toBe('the api');
    expect(get.warnings?.map(w => w.code)).toEqual(['STORE_UNREADABLE']);
    for (const args of [['context'], ['find', 'api'], ['get'], ['stale']]) expect(json(args).warnings ?? [], args.join(' ')).toEqual([]);
  });
});

describe('MCP', () => {
  it('reverie_reply writes, without echoing the text; refusals are errors', async () => {
    const s = await server();
    const r = await s.call('reverie_reply', { key: 'arch.api', text: 'from mcp', type: 'question' });
    expect(r.isError).toBeFalsy();
    expect(text(r)).toContain(`Replied: arch.api (question, 8B, by ${committerHandle(ADA)}) → project`);
    expect(text(r)).not.toContain('from mcp');
    expect(listed(projectReplies())).toHaveLength(1);
    const missing = await s.call('reverie_reply', { key: 'nope', text: 'x' });
    expect(missing.isError).toBe(true);
    expect(text(missing)).toContain("Entry 'nope' not found");
    const noCommit = await s.call('reverie_reply', { key: 'arch.api', text: 'x', type: 'verified' });
    expect(noCommit.isError).toBe(true);
  });

  it('the audit row records the reply as its after-value; the write-amp guard counts a reply', async () => {
    const s = await server();
    await s.call('reverie_set', { key: 'm.x', value: 'v' });
    const second = await s.call('reverie_reply', { key: 'm.x', text: 'first reply' });
    expect(text(second)).not.toContain('warning');
    const third = await s.call('reverie_reply', { key: 'm.x', text: 'second reply' });
    expect(text(third)).toContain('warning: this key has been written 3 times');
    // The server appends its rows without waiting: give it a moment.
    const auditPath = path.join(dataDir, 'audit.jsonl');
    let row: Record<string, unknown> | undefined;
    for (let i = 0; i < 50 && row === undefined; i++) {
      if (fs.existsSync(auditPath)) {
        row = fs.readFileSync(auditPath, 'utf8').trim().split('\n').map(l => JSON.parse(l) as Record<string, unknown>)
          .find(r => r.src === 'mcp' && r.tool === 'reverie_reply' && r.after === 'first reply');
      }
      if (row === undefined) await new Promise(res => setTimeout(res, 50));
    }
    expect(row).toMatchObject({ op: 'write', key: 'm.x', success: true });
    expect(row?.before).toBeUndefined();
  });

  it('remove, rename and reset carry the thread; remove clears an orphaned one', async () => {
    ok(['set', 'm.a', 'a']);
    ok(['set', 'm.b', 'b']);
    for (const k of ['m.a', 'm.b', 'arch.api']) ok(['reply', k, `on ${k}`]);
    const s = await server();

    const renamed = await s.call('reverie_rename', { oldKey: 'm.a', newKey: 'n.a' });
    expect(text(renamed)).toContain('Also moved: 1 reply');
    expect(threadKeys(projectReplies())).toEqual(['arch.api', 'm.b', 'n.a']);

    const removed = await s.call('reverie_remove', { key: 'm.b' });
    expect(text(removed)).toContain('Also removed: 1 reply');
    expect(threadKeys(projectReplies())).toEqual(['arch.api', 'n.a']);

    // A project orphan whose key the global store holds: its replies go, the global entry stays.
    ok(['set', '-G', 'n.a', 'global']);
    fs.unlinkSync(path.join(proj, '.reverie', 'n.a.json'));
    const orphan = await s.call('reverie_remove', { key: 'n.a' });
    expect(orphan.isError).toBeFalsy();
    expect(text(orphan)).toContain('Removed: 1 reply to n.a, whose entry is gone');
    expect(text(orphan)).toContain("'n.a' is still an entry in the global store");
    expect(rvr(['get', '-G', 'n.a', '-p']).stdout.trim()).toBe('global');
    expect(threadKeys(projectReplies())).toEqual(['arch.api']);

    const reset = await s.call('reverie_reset', { type: 'entries', scope: 'project' });
    expect(text(reset)).toContain('Also removed: 1 reply');
    expect(listed(projectReplies())).toEqual([]);
  });
});

// Slice 5: reply counts on the front page, through the built CLI and a
// running server. The composer and the store routing are pinned in-process
// by front-page-replies.test.ts.
describe('the front page', () => {
  const tag = (n: number): RegExp => new RegExp(` \\(${n} repl${n === 1 ? 'y' : 'ies'}, last \\d{4}-\\d{2}-\\d{2} by ${committerHandle(ADA)}\\)$`);
  const lineOf = (out: string, key: string): string | undefined => out.split('\n').find(l => l.startsWith(`${key}: `));

  it('rvr context tags a pinned and an index line; JSON carries result.replies; each store keeps its threads', () => {
    ok(['set', 'project.status', 'shipping']);
    ok(['set', '-G', 'arch.api', 'global twin']);
    ok(['reply', 'project.status', 'noted']);
    ok(['reply', 'arch.api', 'checked']);
    ok(['reply', 'arch.api', '--type', 'question', 'why?']);
    ok(['reply', '-G', 'arch.api', 'on the global twin']);

    const plain = rvr(['context', '--plain']).stdout;
    expect(lineOf(plain, 'project.status')).toMatch(new RegExp(`^project\\.status: shipping${tag(1).source}`));
    expect(lineOf(plain, 'arch.api')).toMatch(new RegExp(`^arch\\.api: the api${tag(2).source}`));
    // The default render, the one agents read (colour is off when piped).
    expect(lineOf(rvr(['context']).stdout, 'arch.api')).toMatch(new RegExp(`^arch\\.api: the api${tag(2).source}`));

    const r = json(['context']);
    expect((r.result?.entries as Record<string, unknown>)['project.status']).toBe('shipping');
    const replies = r.result?.replies as Record<string, { count: number; last: string; by: string }>;
    expect(Object.keys(replies).sort()).toEqual(['arch.api', 'project.status']);
    expect(replies['arch.api']).toMatchObject({ count: 2, by: committerHandle(ADA) });
    expect(Number.isNaN(Date.parse(replies['arch.api'].last))).toBe(false);

    expect(lineOf(rvr(['context', '-G', '--plain']).stdout, 'arch.api')).toMatch(new RegExp(`^arch\\.api: global twin${tag(1).source}`));
  });

  it('reverie_context routes by its scope: the project store by default, the global store with scope "global" (review of #326, S1)', async () => {
    ok(['set', '-G', 'arch.api', 'global twin']);
    ok(['reply', 'arch.api', 'p1']);
    ok(['reply', 'arch.api', 'p2']);
    ok(['reply', '-G', 'arch.api', 'g1']);
    const s = await server();
    expect(lineOf(text(await s.call('reverie_context', {})), 'arch.api')).toMatch(new RegExp(`^arch\\.api: the api${tag(2).source}`));
    expect(lineOf(text(await s.call('reverie_context', { scope: 'global' })), 'arch.api')).toMatch(new RegExp(`^arch\\.api: global twin${tag(1).source}`));
  });

  it('reverie_context shows a reply another process wrote since the last call', async () => {
    const s = await server();
    expect(lineOf(text(await s.call('reverie_context', {})), 'arch.api')).toBe('arch.api: the api');
    ok(['reply', 'arch.api', 'from the CLI']);
    expect(lineOf(text(await s.call('reverie_context', {})), 'arch.api')).toMatch(new RegExp(`^arch\\.api: the api${tag(1).source}`));
  });
});
