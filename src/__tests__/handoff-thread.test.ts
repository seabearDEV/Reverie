// #215 step 2, forum slice 6 (docs/design-189-forum-threads.md, O3): the
// handoff is a thread of `note` replies on context.next_session, through the
// built CLI and a running MCP server.
//
// - A writer's new note removes their older notes in that store, never
//   another writer's, never for `unknown`, and only a note does.
// - Handoff notes go to, and are read from, the store a `set` in that scope
//   writes (owner decision 2026-12-01): a global post does not draw a
//   project's notes into the global store.
// - The banner leads with the newest of the post and the notes; the others
//   from the last 7 days follow as one line each (owner decision 2026-12-01).
// - `get` of the handoff key with notes and no post opens the thread alone;
//   `-p` and `--copy` stay NOT_FOUND (owner decision 2026-12-01).
// - `set` on the key still writes the post, and warns.
// - Handoff notes stay exempt from the write-amp guard.
//
// Spawns the built dist (assumes `bun run build` has run) with a private
// HOME, RVR_DATA_DIR and project directory. Kept to a few dozen spawns
// (F18): the in-process cases are in handoff.test.ts and replies.test.ts.

import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { assertDistHonorsDataDir } from './helpers/spawnGuard';
import { openMcpSession, type McpSession, type McpToolResult } from './helpers/mcpSession';
import { committerHandle } from '../utils/committer';
import { parseReplyFilename, replyFilename, serializeReplyFile, type ReplyType } from '../utils/replies';

const CLI = path.resolve('dist/index.js');
/** What the CLI calls itself when run as `bun dist/index.js` (getBinaryName). */
const BIN = path.basename(CLI);
const HK = 'context.next_session';
const ADA = 'ada@example.com';
const WHO = committerHandle(ADA);
const KORY = 'kory-3fa2';
/** 2026-08-28 23:30 UTC. */
const T0 = Date.UTC(2026, 7, 28, 23, 30, 7, 123);
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

let root: string;
let home: string;
let dataDir: string;
let proj: string;
let session: McpSession | undefined;

function env(extra: Record<string, string | undefined> = {}): NodeJS.ProcessEnv {
  const e: Record<string, string | undefined> = {
    ...process.env, HOME: home, RVR_DATA_DIR: dataDir, RVR_COMMITTER: ADA, RVR_AGENT_NAME: 'test-agent', GIT_CONFIG_NOSYSTEM: '1',
  };
  for (const name of ['RVR_NO_PROJECT', 'RVR_PROJECT', 'RVR_PROJECT_DIR', 'RVR_SESSION', 'RVR_OUTPUT', 'XDG_CONFIG_HOME', 'TZ']) delete e[name];
  for (const name of Object.keys(e)) if (name.startsWith('GIT_') && name !== 'GIT_CONFIG_NOSYSTEM') delete e[name];
  for (const [k, v] of Object.entries(extra)) {
    if (v === undefined) delete e[k];
    else e[k] = v;
  }
  return e as NodeJS.ProcessEnv;
}

function rvr(args: string[], opts: { env?: Record<string, string | undefined> } = {}) {
  const r = spawnSync('bun', [CLI, ...args], { cwd: proj, env: env(opts.env), input: '' });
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

function json(args: string[], opts: { env?: Record<string, string | undefined> } = {}): Envelope & { status: number | null } {
  const r = rvr(['--json', ...args], opts);
  return { ...(JSON.parse(r.stdout) as Envelope), status: r.status };
}

const text = (r: McpToolResult) => r.content.map(c => c.text).join('\n');
const projectReplies = () => path.join(proj, '.reverie', '_replies');
const globalReplies = () => path.join(dataDir, 'store', '_replies');

/** One reply file, written as the store writes it, at a time the test picks. */
function put(dir: string, key: string, replyText: string, created: number, over: { type?: ReplyType; by?: string; id?: string } = {}): string {
  const type = over.type ?? 'note';
  const by = over.by ?? WHO;
  fs.mkdirSync(dir, { recursive: true });
  const name = replyFilename({ key, created, type, by, id: over.id ?? '0a0a0a' });
  fs.writeFileSync(path.join(dir, name), serializeReplyFile({ reply: replyText, type, meta: { created, by, agent: 'test-agent' } }));
  return name;
}

/** The replies in `dir`, as `<who>:<type>:<text>`, oldest first. */
function thread(dir: string, key = HK): string[] {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir)
    .map(n => ({ n, p: parseReplyFilename(n) }))
    .filter(x => x.p !== undefined && x.p.key.toLowerCase() === key.toLowerCase())
    .sort((a, b) => a.p!.created - b.p!.created || (a.n < b.n ? -1 : 1))
    .map(x => `${x.p!.by}:${x.p!.type}:${(JSON.parse(fs.readFileSync(path.join(dir, x.n), 'utf8')) as { reply: string }).reply}`);
}

/** The handoff post, last written at `ms`, as the store would have left it. */
function putPost(value: string, ms: number): void {
  fs.writeFileSync(path.join(proj, '.reverie', `${HK}.json`), JSON.stringify({ value, meta: { created: ms, updated: ms } }, null, 2));
}

async function server(extra: Record<string, string | undefined> = {}): Promise<McpSession> {
  session = await openMcpSession({ cwd: proj, env: env(extra) });
  return session;
}

beforeAll(() => { assertDistHonorsDataDir(); });

beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'reverie-handoff-thread-')));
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

describe('a handoff note retires the writer\'s older ones (O3)', () => {
  it("removes the writer's older notes in that store and keeps another writer's; says how many", () => {
    put(projectReplies(), HK, 'ada, two days ago', Date.now() - 2 * DAY, { id: '000001' });
    put(projectReplies(), HK, 'ada, yesterday', Date.now() - DAY, { id: '000002' });
    put(projectReplies(), HK, 'kory, an hour ago', Date.now() - HOUR, { by: KORY });

    const r = json(['reply', HK, 'ada, now']);
    expect(r.ok).toBe(true);
    expect(r.result).toMatchObject({ key: HK, type: 'note', by: WHO, store: 'project', retired: 2 });
    expect(r.result).not.toHaveProperty('retiredLeft');
    expect(thread(projectReplies())).toEqual([`${KORY}:note:kory, an hour ago`, `${WHO}:note:ada, now`]);

    const t = rvr(['reply', HK, 'ada, again']);
    expect(t.status).toBe(0);
    expect(t.stdout).toContain(`Reply added to '${HK}' in the project store (note, by ${WHO}). Removed 1 older handoff note by ${WHO}.`);
    expect(thread(projectReplies())).toEqual([`${KORY}:note:kory, an hour ago`, `${WHO}:note:ada, again`]);
  });

  it('only a note retires, and only on the handoff thread; the first note says nothing of removing', () => {
    put(projectReplies(), HK, 'ada, earlier', Date.now() - HOUR);
    ok(['reply', HK, 'a question?', '--type', 'question']);
    expect(thread(projectReplies())).toEqual([`${WHO}:note:ada, earlier`, `${WHO}:question:a question?`]);
    // Nor does a newer question lead the banner: only notes are handoffs.
    expect(rvr(['context', '--plain']).stdout.split('\n').slice(0, 2)).toEqual([`→ Handoff from previous session (1h ago, by ${WHO}):`, '  ada, earlier']);

    put(projectReplies(), 'arch.api', 'old reply', Date.now() - HOUR);
    const r = json(['reply', 'arch.api', 'new reply']);
    expect(r.result).not.toHaveProperty('retired');
    expect(thread(projectReplies(), 'arch.api')).toHaveLength(2);

    fs.rmSync(projectReplies(), { recursive: true });
    const first = rvr(['reply', HK, 'the first note']);
    expect(first.stdout).not.toContain('Removed');
  });

  it('a writer who cannot be told (unknown) retires nothing', () => {
    put(projectReplies(), HK, 'unknown, earlier', Date.now() - HOUR, { by: 'unknown' });
    const r = json(['reply', HK, 'unknown, now'], { env: { RVR_COMMITTER: undefined } });
    expect(r.result).toMatchObject({ by: 'unknown' });
    expect(r.result).not.toHaveProperty('retired');
    expect(r.warnings?.map(w => w.code)).toEqual(['COMMITTER_UNKNOWN']);
    expect(thread(projectReplies())).toEqual(['unknown:note:unknown, earlier', 'unknown:note:unknown, now']);
  });
});

describe('the handoff store (owner decision 2026-12-01)', () => {
  it('in a project a note goes to the project store, even when only the global store has a post; -G writes the global one', () => {
    ok(['set', HK, 'a global post', '-G']);
    expect(json(['reply', HK, 'project note']).result).toMatchObject({ store: 'project' });
    expect(thread(projectReplies())).toEqual([`${WHO}:note:project note`]);
    expect(thread(globalReplies())).toEqual([]);

    expect(json(['reply', HK, 'global note', '-G']).result).toMatchObject({ store: 'global' });
    expect(thread(globalReplies())).toEqual([`${WHO}:note:global note`]);
    // The project's note was not the global writer's to retire.
    expect(thread(projectReplies())).toEqual([`${WHO}:note:project note`]);
  });

  it('the banner reads that store only: a global note shows with -G, not in the project', () => {
    put(globalReplies(), HK, 'a global note', Date.now() - HOUR);
    expect(rvr(['context', '--plain']).stdout).not.toContain('Handoff');
    const g = rvr(['context', '--plain', '-G']).stdout.split('\n');
    expect(g.slice(0, 2)).toEqual([`→ Handoff from previous session (1h ago, by ${WHO}):`, '  a global note']);
  });

  it('get in a project: a global post with the project\'s notes; -G: the global post alone', () => {
    ok(['set', HK, 'a global post', '-G']);
    put(projectReplies(), HK, 'a project note', T0);
    const r = rvr(['get', HK]);
    expect(r.status).toBe(0);
    expect(r.stdout).toBe(`${HK}: a global post\n\nReplies (1):\n- 2026-08-28 23:30Z ${WHO} (note): a project note\n`);
    expect(rvr(['get', HK, '-G']).stdout).toBe(`${HK}: a global post\n`);
  });
});

describe('the banner leads with the newest of the post and the notes', () => {
  it('a newer note leads; the post and the other notes of the last 7 days follow as one line each, newest first', () => {
    const now = Date.now();
    putPost('the post\nwith a second line', now - 2 * DAY - HOUR);
    put(projectReplies(), HK, 'kory\'s note', now - DAY - HOUR, { by: KORY });
    put(projectReplies(), HK, 'too old to list', now - 8 * DAY, { by: 'bo-0001' });
    put(projectReplies(), HK, 'ada\'s note\nline two', now - 5 * MINUTE);

    const lines = rvr(['context', '--plain']).stdout.split('\n');
    expect(lines.slice(0, 7)).toEqual([
      `→ Handoff from previous session (5m ago, by ${WHO}):`,
      '  ada\'s note',
      '  line two',
      `  Earlier, last 7 days (${BIN} get ${HK}):`,
      `  - 1d ago by ${KORY}: kory's note`,
      '  - 2d ago, the post: the post… [+19B]',
      '',
    ]);
    expect(lines.some(l => l.startsWith(`${HK}:`))).toBe(false);

    const handoff = json(['context']).result?.handoff;
    expect(handoff).toEqual({
      value: 'ada\'s note\nline two',
      ageDays: 0,
      stale: false,
      by: WHO,
      earlier: [
        { from: 'note', created: new Date(now - DAY - HOUR).toISOString(), by: KORY, gist: 'kory\'s note' },
        { from: 'post', created: new Date(now - 2 * DAY - HOUR).toISOString(), gist: 'the post… [+19B]' },
      ],
    });
  });

  it('a newer post leads and keeps its old JSON shape apart from `earlier`; with no notes the banner is as it was', () => {
    putPost('the post', Date.now() - MINUTE);
    const before = rvr(['context', '--plain']).stdout;
    const beforeJson = json(['context']).result?.handoff;
    expect(beforeJson).toEqual({ value: 'the post', ageDays: 0, stale: false });

    put(projectReplies(), HK, 'an older note', Date.now() - HOUR);
    const lines = rvr(['context', '--plain']).stdout.split('\n');
    expect(lines.slice(0, 4)).toEqual([
      '→ Handoff from previous session (1m ago):',
      '  the post',
      `  Earlier, last 7 days (${BIN} get ${HK}):`,
      `  - 1h ago by ${WHO}: an older note`,
    ]);
    expect(before.split('\n').slice(0, 3)).toEqual(['→ Handoff from previous session (1m ago):', '  the post', '']);
    const after = json(['context']).result?.handoff as Record<string, unknown>;
    expect(Object.keys(after)).toEqual(['value', 'ageDays', 'stale', 'earlier']);
  });

  it('notes with no post make a banner of their own, which the size report counts', () => {
    const sizeBefore = json(['context', '--size-only']).result?.overheadBytes as number;
    put(projectReplies(), HK, 'x'.repeat(500), Date.now() - HOUR);
    const r = rvr(['context', '--plain']);
    expect(r.stdout.split('\n')[0]).toBe(`→ Handoff from previous session (1h ago, by ${WHO}):`);
    const sizeAfter = json(['context', '--size-only']).result?.overheadBytes as number;
    expect(sizeAfter - sizeBefore).toBeGreaterThan(500);
  });
});

describe('get of the handoff key with notes and no post (owner decision 2026-12-01)', () => {
  it('text: the thread alone; --json: _replies only; -p and --copy: NOT_FOUND, -p pointing at the notes', () => {
    const none = rvr(['get', HK]);
    expect(none.status).toBe(1);
    expect(none.stderr).toContain(`Entry '${HK}' not found.`);

    put(projectReplies(), HK, 'hello', T0);
    const r = rvr(['get', HK]);
    expect(r.status).toBe(0);
    expect(r.stderr).toBe('');
    expect(r.stdout).toBe(`Replies (1):\n- 2026-08-28 23:30Z ${WHO} (note): hello\n`);

    const j = json(['get', HK]);
    expect(j.ok).toBe(true);
    expect(j.result).toEqual({ _replies: [{ type: 'note', by: WHO, created: new Date(T0).toISOString(), text: 'hello', agent: 'test-agent' }] });

    const p = rvr(['get', HK, '-p']);
    expect(p.status).toBe(1);
    expect(p.stdout).toBe('');
    expect(p.stderr).toContain(`Entry '${HK}' not found: the handoff has no post, only notes.`);
    expect(p.stderr).toContain(`note: '${HK}' has 1 reply (last 2026-08-28 by ${WHO}), not shown with -p`);

    const c = rvr(['get', HK, '--copy']);
    expect(c.status).toBe(1);
    expect(c.stderr).toContain('the handoff has no post, only notes.');
    expect(c.stderr).not.toContain('note:');
  });
});

describe('set on the handoff key writes the post and warns (O3)', () => {
  it('stderr in text, warnings[] HANDOFF_POST in JSON, -G named; stdout and other keys as before', () => {
    const r = rvr(['set', HK, 'a post']);
    expect(r.status).toBe(0);
    expect(r.stdout).toBe(`Entry '${HK}' set successfully.\n`);
    expect(r.stderr).toBe(`warning: '${HK}' takes handoff notes now: \`${BIN} reply ${HK} <text>\` adds one, a file of its own that never conflicts in git, `
      + 'and the banner leads with the newest of the post and the notes. The post was written.\n');
    expect(rvr(['get', HK, '-p']).stdout).toBe('a post\n');

    const j = json(['set', HK, 'another post']);
    expect(j.warnings?.map(w => w.code)).toEqual(['HANDOFF_POST']);
    expect(rvr(['set', HK, 'global', '-G']).stderr).toContain(`\`${BIN} reply ${HK} -G <text>\``);
    expect(rvr(['set', 'arch.other', 'v']).stderr).toBe('');
  });
});

describe('handoff notes stay exempt from the write-amp guard', () => {
  it('three notes in one session warn nothing; three replies to another key do', () => {
    const s = { RVR_SESSION: 'handoff-thread-amp' };
    for (let i = 0; i < 3; i++) expect(json(['reply', HK, `note ${i}`], { env: s }).warnings ?? []).toEqual([]);
    const codes = [0, 1, 2].map(i => (json(['reply', 'arch.api', `reply ${i}`], { env: s }).warnings ?? []).map(w => w.code));
    expect(codes).toEqual([[], [], ['WRITE_AMP']]);
  });
});

describe('over MCP', () => {
  it('reverie_reply writes the project store under a global-only post and retires the older note; three warn nothing', async () => {
    ok(['set', HK, 'a global post', '-G']);
    put(projectReplies(), HK, 'ada, earlier', Date.now() - HOUR);
    const s = await server();
    const first = text(await s.call('reverie_reply', { key: HK, text: 'mcp note 1' }));
    expect(first).toMatch(new RegExp(`^Replied: ${HK.replace('.', '\\.')} \\(note, 10B, by ${WHO}\\) → project \\(`));
    expect(first).toContain(`Removed 1 older handoff note by ${WHO}.`);
    for (const n of [2, 3]) expect(text(await s.call('reverie_reply', { key: HK, text: `mcp note ${n}` }))).not.toContain('warning');
    expect(thread(projectReplies())).toEqual([`${WHO}:note:mcp note 3`]);
    expect(thread(globalReplies())).toEqual([]);
  });

  it('reverie_context leads with the note; reverie_get opens notes with no post, then a global post with the project\'s notes; reverie_set warns', async () => {
    put(projectReplies(), HK, 'kory\'s note', Date.now() - DAY - HOUR, { by: KORY });
    put(projectReplies(), HK, 'ada\'s note', Date.now() - 5 * MINUTE, { id: '0b0b0b' });
    const s = await server();
    const ctx = text(await s.call('reverie_context', {})).split('\n');
    expect(ctx.slice(2, 6)).toEqual([
      `→ Handoff from previous session (5m ago, by ${WHO}):`,
      '  ada\'s note',
      `  Earlier, last 7 days (reverie_get ${HK}):`,
      `  - 1d ago by ${KORY}: kory's note`,
    ]);

    const replies = /Replies \(2\):\n- \S+ \S+ kory-3fa2 \(note\): kory's note\n- \S+ \S+ \S+ \(note\): ada's note$/;
    const got = text(await s.call('reverie_get', { key: HK }));
    expect(got).toMatch(new RegExp(`^${replies.source}`));

    ok(['set', HK, 'a global post', '-G']);
    expect(text(await s.call('reverie_get', { key: HK }))).toMatch(new RegExp(`^context\\.next_session: a global post\\n\\n${replies.source}`));
    expect(text(await s.call('reverie_get', { key: HK, scope: 'global' }))).toBe(`${HK}: a global post`);

    const set = text(await s.call('reverie_set', { key: HK, value: 'a post' }));
    expect(set).toContain(`warning: '${HK}' takes handoff notes now: reverie_reply on ${HK} adds one`);
    expect(text(await s.call('reverie_get', { key: HK }))).toMatch(/^context\.next_session: a post\n\nReplies \(2\):/);
  });
});
