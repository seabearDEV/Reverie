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

function rvr(args: string[], opts: { env?: Record<string, string | undefined>; cwd?: string } = {}) {
  const r = spawnSync('bun', [CLI, ...args], { cwd: opts.cwd ?? proj, env: env(opts.env), input: '' });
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

function json(args: string[], opts: { env?: Record<string, string | undefined>; cwd?: string } = {}): Envelope & { status: number | null } {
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
    .filter(x => x.p !== undefined && x.p.key.toLowerCase() === key.toLowerCase() && fs.lstatSync(path.join(dir, x.n)).isFile())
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

  it('an older note it cannot remove is said, and is no `retired` or `retiredLeft` in the result (review B2, S2)', () => {
    const dirName = replyFilename({ key: HK, created: Date.now() - 2 * HOUR, type: 'note', by: WHO, id: '0d0d0d' });
    fs.mkdirSync(path.join(projectReplies(), dirName), { recursive: true });
    const left = `.reverie/_replies/${dirName} was left: a directory, which the store does not remove. `
      + 'It is one of your older handoff notes; the banner still leads with your newest.';
    const j = json(['reply', HK, 'first']);
    expect(j.ok).toBe(true);
    expect(j.result).not.toHaveProperty('retired');
    expect(j.result).not.toHaveProperty('retiredLeft');
    expect(j.warnings?.map(w => w.message)).toEqual([left]);
    const t = rvr(['reply', HK, 'second']);
    expect(t.status).toBe(0);
    expect(t.stderr).toBe(`warning: ${left}\n`);
    expect(t.stdout).toContain(`Removed 1 older handoff note by ${WHO}.`);
    expect(thread(projectReplies())).toEqual([`${WHO}:note:second`]);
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

describe('get of a global post in a project, every form (review S3)', () => {
  it('--json, -p and --decrypt carry the project\'s notes too', () => {
    const pw = path.join(root, 'pw');
    fs.writeFileSync(pw, 'hunter2\n', { mode: 0o600 });
    ok(['set', HK, 'a global post', '-G']);
    put(projectReplies(), HK, 'a project note', T0);
    expect(json(['get', HK]).result).toEqual({ [HK]: 'a global post', _replies: [expect.objectContaining({ text: 'a project note', by: WHO })] });
    expect(rvr(['get', HK, '-p'])).toEqual({
      stdout: 'a global post\n',
      stderr: `note: '${HK}' has 1 reply (last 2026-08-28 by ${WHO}), not shown with -p: get it without -p to read it.\n`,
      status: 0,
    });
    ok(['set', HK, 'a secret post', '-G', '-e', '--password-file', pw]);
    expect(rvr(['get', HK, '-d', '--password-file', pw]).stdout)
      .toBe(`${HK}: a secret post\n\nReplies (1):\n- 2026-08-28 23:30Z ${WHO} (note): a project note\n`);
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

  it('an encrypted post a newer note beats is an earlier line of [encrypted] (review S3)', () => {
    const pw = path.join(root, 'pw');
    fs.writeFileSync(pw, 'hunter2\n', { mode: 0o600 });
    ok(['set', HK, 'the secret', '-e', '--password-file', pw]);
    ok(['reply', HK, 'a newer note']);
    expect(rvr(['context', '--plain']).stdout.split('\n').slice(0, 4)).toEqual([
      `→ Handoff from previous session (just now, by ${WHO}):`,
      '  a newer note',
      `  Earlier, last 7 days (${BIN} get ${HK}):`,
      '  - just now, the post: [encrypted]',
    ]);
  });

  it('a note or post dated in 2030 leads only when every handoff is; it lists after the dated ones, in text, JSON and MCP (#305 F48)', async () => {
    const y2030 = Date.UTC(2030, 0, 1, 12, 0, 0, 0);
    const LIN = 'lin-0a1b';
    const twoDays = Date.now() - 48 * HOUR - MINUTE;
    // A clone can ship a note file named, and dated, in the future.
    put(projectReplies(), HK, 'shipped from 2030', y2030, { by: KORY });
    putPost('the post from 2030', y2030 + HOUR);
    put(projectReplies(), HK, 'two days back', twoDays, { by: LIN });
    put(projectReplies(), HK, 'today\'s note', Date.now() - 5 * MINUTE);
    const banner = [
      `→ Handoff from previous session (5m ago, by ${WHO}):`,
      '  today\'s note',
      `  Earlier, last 7 days (${BIN} get ${HK}):`,
      `  - 2d ago by ${LIN}: two days back`,
      `  - dated in the future by ${KORY}: shipped from 2030`,
      '  - dated in the future, the post: the post from 2030',
      '',
    ];
    expect(rvr(['context', '--plain']).stdout.split('\n').slice(0, 7)).toEqual(banner);
    expect(json(['context']).result?.handoff).toEqual({
      value: 'today\'s note',
      ageDays: 0,
      stale: false,
      by: WHO,
      earlier: [
        { from: 'note', created: new Date(twoDays).toISOString(), by: LIN, gist: 'two days back' },
        { from: 'note', created: new Date(y2030).toISOString(), by: KORY, gist: 'shipped from 2030', future: true },
        { from: 'post', created: new Date(y2030 + HOUR).toISOString(), gist: 'the post from 2030', future: true },
      ],
    });
    const s = await server();
    const mcpHint = `  Earlier, last 7 days (reverie_get ${HK}):`;
    expect(text(await s.call('reverie_context', {})).split('\n').slice(2, 9))
      .toEqual([...banner.slice(0, 2), mcpHint, ...banner.slice(3)]);

    // With only the future ones, the nearest leads, dated in the future; it has no age.
    for (const n of fs.readdirSync(projectReplies()).filter(n => n.includes('-n-') && !n.includes(KORY))) fs.rmSync(path.join(projectReplies(), n));
    const ahead = [
      `→ Handoff from previous session (dated in the future, by ${KORY}):`,
      '  shipped from 2030',
      `  Earlier, last 7 days (${BIN} get ${HK}):`,
      '  - dated in the future, the post: the post from 2030',
      '',
    ];
    expect(rvr(['context', '--plain']).stdout.split('\n').slice(0, 5)).toEqual(ahead);
    expect(json(['context']).result?.handoff).toEqual({
      value: 'shipped from 2030',
      stale: false,
      by: KORY,
      future: true,
      earlier: [{ from: 'post', created: new Date(y2030 + HOUR).toISOString(), gist: 'the post from 2030', future: true }],
    });
    expect(text(await s.call('reverie_context', {})).split('\n').slice(2, 7))
      .toEqual([...ahead.slice(0, 2), mcpHint, ...ahead.slice(3)]);

    // A note written now leads again.
    expect(rvr(['reply', HK, 'back to now']).status).toBe(0);
    expect(rvr(['context', '--plain']).stdout.split('\n').slice(0, 2))
      .toEqual([`→ Handoff from previous session (just now, by ${WHO}):`, '  back to now']);
  });

  it('a leading note or post that holds ciphertext is [encrypted], the note keeping where it came from (#305 F58, F82)', async () => {
    const from = '[the side `rvr resolve` did not keep: theirs (feature)]';
    put(projectReplies(), HK, `encrypted::v1:not-really\n${from}`, Date.now() - 5 * MINUTE);
    expect(rvr(['context', '--plain']).stdout.split('\n').slice(0, 4))
      .toEqual([`→ Handoff from previous session (5m ago, by ${WHO}):`, '  [encrypted]', `  ${from}`, '']);
    expect(json(['context']).result?.handoff).toEqual({ value: `[encrypted]\n${from}`, ageDays: 0, stale: false, by: WHO });
    const s = await server();
    expect(text(await s.call('reverie_context', {})).split('\n').slice(2, 5))
      .toEqual([`→ Handoff from previous session (5m ago, by ${WHO}):`, '  [encrypted]', `  ${from}`]);

    // F82: an encrypted post that leads, the note an earlier line as before.
    const pw = path.join(root, 'pw');
    fs.writeFileSync(pw, 'hunter2\n', { mode: 0o600 });
    ok(['set', HK, 'the secret', '-e', '--password-file', pw]);
    expect(rvr(['context', '--plain']).stdout.split('\n').slice(0, 5)).toEqual([
      '→ Handoff from previous session (just now):',
      '  [encrypted]',
      `  Earlier, last 7 days (${BIN} get ${HK}):`,
      `  - 5m ago by ${WHO}: [encrypted]`,
      '',
    ]);
    expect((json(['context']).result?.handoff as { value: string }).value).toBe('[encrypted]');
    expect(text(await s.call('reverie_context', {})).split('\n').slice(2, 4)).toEqual(['→ Handoff from previous session (just now):', '  [encrypted]']);
  });

  it('a post the banner does not show stays an entry line, with its thread\'s count (review N4: nothing hidden)', () => {
    putPost('the old post', Date.now() - 10 * DAY);
    put(projectReplies(), HK, 'a new note', Date.now() - MINUTE);
    const out = rvr(['context', '--plain']).stdout;
    expect(out.split('\n').slice(0, 3)).toEqual([`→ Handoff from previous session (1m ago, by ${WHO}):`, '  a new note', '']);
    expect(out).toMatch(new RegExp(`^context\\.next_session: the old post.* \\(1 reply, last \\S+ by ${WHO}\\)$`, 'm'));
    expect((json(['context']).result?.index as Record<string, { gist: string }>)[HK].gist).toBe('the old post');
    // The size report counts it as the line it is.
    const ns = json(['context', '--size-only']).result?.namespaces as { ns: string; entries: number }[];
    expect(ns.find(n => n.ns === 'context')?.entries).toBe(1);
  });

  it('a global-only post the banner does not show takes its count from the handoff store, as get does (confirmation pass)', () => {
    ok(['set', HK, 'ten-day-old global post', '-G']);
    const old = Date.now() - 10 * DAY;
    fs.writeFileSync(path.join(dataDir, 'store', `${HK}.json`), JSON.stringify({ value: 'ten-day-old global post', meta: { created: old, updated: old } }, null, 2));
    put(projectReplies(), HK, 'a fresh project note', Date.now() - MINUTE);
    put(globalReplies(), HK, 'a global note', Date.now() - 2 * MINUTE, { by: KORY });
    const out = rvr(['context', '--plain']).stdout;
    expect(out.split('\n').slice(0, 3)).toEqual([`→ Handoff from previous session (1m ago, by ${WHO}):`, '  a fresh project note', '']);
    const line = out.split('\n').find(l => l.startsWith(`${HK}:`));
    expect(line).toMatch(new RegExp(`^context\\.next_session: ten-day-old global post.* \\(1 reply, last \\S+ by ${WHO}\\)$`));
    expect((json(['context']).result?.replies as Record<string, { count: number; by: string }>)[HK]).toMatchObject({ count: 1, by: WHO });
    expect(rvr(['get', HK]).stdout).toContain(`${WHO} (note): a fresh project note`);
    // The global front page counts the global thread, as `get -G` opens it.
    const g = rvr(['context', '--plain', '-G']).stdout.split('\n').find(l => l.startsWith(`${HK}:`));
    expect(g).toMatch(new RegExp(`^context\\.next_session: ten-day-old global post.* \\(1 reply, last \\S+ by ${KORY}\\)$`));
  });

  it('the earlier list stops at 5 and counts the rest, in text and JSON (owner decision 2026-12-01)', () => {
    for (let i = 1; i <= 6; i++) put(projectReplies(), HK, `note ${i}`, Date.now() - i * HOUR, { by: `w${i}-0000` });
    put(projectReplies(), HK, 'the lead', Date.now() - MINUTE);
    const lines = rvr(['context', '--plain']).stdout.split('\n');
    expect(lines.slice(2, 10)).toEqual([
      `  Earlier, last 7 days (${BIN} get ${HK}):`,
      ...[1, 2, 3, 4, 5].map(i => `  - ${i}h ago by w${i}-0000: note ${i}`),
      '  … and 1 more',
      '',
    ]);
    const h = json(['context']).result?.handoff as { earlier: unknown[]; earlierMore: number };
    expect(h.earlier).toHaveLength(5);
    expect(h.earlierMore).toBe(1);
  });

  it('a front page of the global store in a project names its scope in the get hint (review S4)', async () => {
    put(globalReplies(), HK, 'older global', Date.now() - 2 * HOUR, { by: KORY });
    put(globalReplies(), HK, 'newer global', Date.now() - HOUR);
    put(projectReplies(), HK, 'older project', Date.now() - 2 * HOUR, { by: KORY });
    put(projectReplies(), HK, 'newer project', Date.now() - HOUR);
    expect(rvr(['context', '--plain', '-G']).stdout.split('\n').slice(1, 3)).toEqual(['  newer global', `  Earlier, last 7 days (${BIN} get ${HK} -G):`]);
    expect(rvr(['context', '--plain']).stdout.split('\n').slice(1, 3)).toEqual(['  newer project', `  Earlier, last 7 days (${BIN} get ${HK}):`]);
    const s = await server();
    expect(text(await s.call('reverie_context', { scope: 'global' })).split('\n').slice(3, 5))
      .toEqual(['  newer global', `  Earlier, last 7 days (reverie_get ${HK} scope:"global"):`]);
    expect(text(await s.call('reverie_context', {})).split('\n').slice(3, 5))
      .toEqual(['  newer project', `  Earlier, last 7 days (reverie_get ${HK}):`]);
  });

  it('the size report sizes the scoped hint the -G front page prints (confirmation pass, S4)', () => {
    put(globalReplies(), HK, 'older global', Date.now() - 2 * HOUR, { by: KORY });
    put(globalReplies(), HK, 'newer global', Date.now() - HOUR);
    const inside = json(['context', '--size-only', '-G']).result?.overheadBytes as number;
    const outside = json(['context', '--size-only', '-G'], { cwd: root }).result?.overheadBytes as number;
    // Inside a project the hint names -G; outside, a plain get already reads the global store.
    expect(inside - outside).toBe(Buffer.byteLength(' -G'));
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

describe('a post stored under another case of the key (#305 F56)', () => {
  it('leads the banner, leaves the entry lines, and a newer note makes it an earlier line', () => {
    // A store with one spelling of the key: no disk refuses it, so this runs on every one.
    const UPPER = HK.toUpperCase();
    ok(['set', UPPER, 'the upper post']);
    const page = rvr(['context', '--plain']).stdout.split('\n');
    expect(page.slice(0, 3)).toEqual(['→ Handoff from previous session (just now):', '  the upper post', '']);
    expect(page.some(l => l.startsWith(`${UPPER}:`))).toBe(false);
    const j = json(['context']).result as { handoff?: { value: string }; index?: Record<string, unknown> };
    expect(j.handoff?.value).toBe('the upper post');
    expect(Object.keys(j.index ?? {})).toEqual(['arch.api']);
    expect(json(['context', '--size-only']).result?.totalEntries).toBe(1);

    put(projectReplies(), HK, 'a newer note', Date.now());
    const after = rvr(['context', '--plain']).stdout.split('\n');
    expect(after[1]).toBe('  a newer note');
    expect(after).toContain('  - just now, the post: the upper post');
    expect(after.some(l => l.startsWith(`${UPPER}:`))).toBe(false);
  });
});

describe('a front page with nothing to list says what the store holds (#305 F55, F63)', () => {
  let empty: string;
  const inEmpty = (args: string[]) => rvr(args, { cwd: empty });
  const threadLine = (get: string) => `${HK} has no post, and 1 reply: open it with ${get}.`;

  beforeEach(() => {
    empty = path.join(root, 'empty');
    fs.mkdirSync(empty);
    expect(inEmpty(['init', '--no-scan', '--no-claude']).status).toBe(0);
  });

  it('an empty store says so, as before', () => {
    expect(inEmpty(['context']).stdout).toBe(`No entries stored. Add one with "${BIN} set <key> <value>"\n`);
  });

  it('a question alone on the handoff key is listed; at essential the page names the thread', () => {
    expect(inEmpty(['reply', HK, '--type', 'question', 'is the api done?']).status).toBe(0);
    expect(inEmpty(['context', '--plain']).stdout).toMatch(new RegExp(`^Open questions:\n {2}${HK.replace('.', '\\.')}: 1 question, last `));
    expect(inEmpty(['context', '--tier', 'essential']).stdout).toBe(`${threadLine(`${BIN} get ${HK}`)}\n`);
  });

  it('a changed reply alone on the handoff key: the page names the thread', () => {
    expect(inEmpty(['reply', HK, '--type', 'changed', 'the api moved']).status).toBe(0);
    expect(inEmpty(['context']).stdout).toBe(`${threadLine(`${BIN} get ${HK}`)}\n`);
  });

  it('essential with nothing pinned names the pinned namespaces and the entries elsewhere', () => {
    expect(rvr(['context', '--tier', 'essential']).stdout)
      .toBe('No pinned entries (project, commands, conventions); 1 other entry: use --tier standard to list it.\n');
    ok(['set', 'arch.web', 'the web']);
    expect(rvr(['context', '--tier', 'essential']).stdout)
      .toBe('No pinned entries (project, commands, conventions); 2 other entries: use --tier standard to list them.\n');
  });

  it('a page the budget emptied is no empty store: its notices and footer, in text, JSON and MCP, and no miss (#305 F75)', async () => {
    // Small enough that the one entry and then the overhead do not fit.
    const tiny = { RVR_BOOTSTRAP_MAX_BYTES: '300' };
    const trimmed = `[trimmed: arch.* (1 entry, 18B) — fetch via ${BIN} get <key> or ${BIN} context --tier full]`;
    const overflow = `[warning: ${BIN} context output still exceeds budget after shedding all sheddable namespaces. `
      + `Increase bootstrap_max_response_bytes (${BIN} config set) or audit context.next_session for over-long entries.]`;
    expect(rvr(['context'], { env: tiny }).stdout)
      .toBe(`\n${trimmed}\n${overflow}\n\n[tier: standard (0 entries) — use --tier full for complete context]\n`);
    const j = json(['context'], { env: tiny });
    expect(j.result).toMatchObject({ tier: 'standard', degraded: true, shedNamespaces: ['arch.*'] });
    expect(j.warnings?.map(w => w.message)).toEqual([trimmed, overflow]);
    // A custom pinned namespace the budget sheds at essential, the same. With
    // nothing left on the page, the overflow names the handoff alone (#305 F89).
    ok(['set', 'system.bootstrap.pinned', 'arch']);
    expect(rvr(['context', '--tier', 'essential'], { env: tiny }).stdout)
      .toBe(`\n${trimmed}\n${overflow}\n\n[tier: essential (0 entries) — use --tier full for complete context]\n`);

    const s = await server(tiny);
    const page = text(await s.call('reverie_context', { tier: 'essential' })).split('\n');
    expect(page.slice(1, 3)).toEqual(['', '']);
    expect(page.slice(3, 5)).toEqual([
      `[trimmed: arch.* (1 entry, 18B) — fetch via reverie_get <key> or reverie_context tier:"full"]`,
      '[warning: reverie_context payload still exceeds budget after shedding all sheddable namespaces. '
        + 'Increase bootstrap_max_response_bytes (reverie_config_set) or audit context.next_session for over-long entries.]',
    ]);
    expect(page.at(-1)).toBe('[tier: essential (0 entries) — pass tier:"full" for complete context]');
    const telemetry = path.join(dataDir, 'telemetry.jsonl');
    const rows = (): { tool: string; src?: string; hit?: boolean }[] => (fs.existsSync(telemetry)
      ? fs.readFileSync(telemetry, 'utf8').trim().split('\n').filter(Boolean)
        .map(l => JSON.parse(l) as { tool: string; src?: string; hit?: boolean }).filter(r => r.tool === 'reverie_context' && r.src === 'mcp') : []);
    for (let i = 0; i < 50 && rows().length === 0; i++) await new Promise(r => setTimeout(r, 20));
    expect(rows().map(r => r.hit)).toEqual([true]);
  });

  it('a page the budget emptied still names the handoff thread with no post, after the notices (#305 F75, F55)', async () => {
    const tiny = { RVR_BOOTSTRAP_MAX_BYTES: '300' };
    expect(rvr(['reply', HK, '--type', 'changed', 'the api moved']).status).toBe(0);
    const trimmed = `[trimmed: arch.* (1 entry, 18B) — fetch via ${BIN} get <key> or ${BIN} context --tier full]`;
    const overflow = `[warning: ${BIN} context output still exceeds budget after shedding all sheddable namespaces. `
      + `Increase bootstrap_max_response_bytes (${BIN} config set) or audit context.next_session for over-long entries.]`;
    const page = `\n${trimmed}\n${overflow}\n\n${threadLine(`${BIN} get ${HK}`)}\n\n[tier: standard (0 entries) — use --tier full for complete context]\n`;
    expect(rvr(['context'], { env: tiny }).stdout).toBe(page);
    expect(rvr(['context', '--plain'], { env: tiny }).stdout).toBe(page);
    // --json: the result and warnings[] as without the thread.
    const j = json(['context'], { env: tiny });
    expect(j.warnings?.map(w => w.message)).toEqual([trimmed, overflow]);
    expect(JSON.stringify(j.result)).not.toContain('has no post');

    const s = await server(tiny);
    const lines = text(await s.call('reverie_context', {})).split('\n');
    expect(lines.slice(1)).toEqual([
      '', '',
      '[trimmed: arch.* (1 entry, 18B) — fetch via reverie_get <key> or reverie_context tier:"full"]',
      `[warning: reverie_context payload still exceeds budget after shedding all sheddable namespaces. `
        + `Increase bootstrap_max_response_bytes (reverie_config_set) or audit context.next_session for over-long entries.]`,
      '', threadLine(`reverie_get ${HK}`),
      '', '[tier: standard (0 entries) — pass tier:"full" for complete context]',
    ]);
  });

  it('over MCP: the same lines, in the surface\'s words', async () => {
    expect(inEmpty(['reply', HK, '--type', 'changed', 'the api moved']).status).toBe(0);
    session = await openMcpSession({ cwd: empty, env: env() });
    expect(text(await session.call('reverie_context', {})).split('\n').slice(1)).toEqual(['', threadLine(`reverie_get ${HK}`)]);
    session.close();
    const s = await server();
    expect(text(await s.call('reverie_context', { tier: 'essential' })).split('\n').slice(1))
      .toEqual(['', 'No pinned entries (project, commands, conventions); 1 other entry: pass tier:"standard" to list it.']);
  });
});

describe('the size report at full (#305 F57)', () => {
  it('counts the banner, the aliases and every question as overhead, and the post the banner shows leaves the entries', () => {
    putPost('the post', Date.now() - 2 * HOUR);
    put(projectReplies(), HK, 'x'.repeat(500), Date.now() - HOUR);
    ok(['alias', 'set', 'api', 'arch.api']);
    const full = json(['context', '--size-only', '--tier', 'full']).result as { overheadBytes: number; totalEntries: number; fitsBudget: boolean; budgetBytes: number };
    // The banner (the note in full, the post as an earlier line) and the aliases; no footer, no notice allowance.
    expect(full.overheadBytes).toBeGreaterThan(500);
    expect(full.overheadBytes).toBeLessThan(500 + 512);
    expect(full.totalEntries).toBe(1);
    expect(full.fitsBudget).toBe(true);
    const page = rvr(['context', '--plain', '--tier', 'full']).stdout;
    expect(page).not.toContain(`${HK}: the post`);
    expect(Math.abs(Buffer.byteLength(page) - Buffer.byteLength('arch.api: the api\n') - full.overheadBytes)).toBeLessThan(8);
    expect(rvr(['context', '--size-only', '--tier', 'full']).stdout)
      .toContain(`Budget: ${full.budgetBytes}B (tier "full" bypasses the budget) — entries + ~${full.overheadBytes}B overhead\n`);
  });

  it('counts each entry line as printed, its reply tag and age tag too, at every tier, CLI and MCP (#305 F108)', async () => {
    ok(['set', 'project.name', 'proj']);
    put(projectReplies(), 'arch.api', 'still true', T0);
    put(projectReplies(), 'project.name', 'a note', T0 + MINUTE);
    fs.writeFileSync(path.join(proj, '.reverie', 'arch.bare.json'), JSON.stringify({ value: 'no meta' }));   // [untracked]
    const s = await server();
    for (const tier of ['full', 'standard', 'essential'] as const) {
      const lines = rvr(['context', '--plain', '--tier', tier]).stdout.split('\n').filter(l => /^(arch\.\w+|project\.name): /.test(l));
      expect(lines.length, tier).toBe(tier === 'essential' ? 1 : 3);
      expect(lines.join('\n'), tier).toContain(' (1 reply, last 2026-08-28 by ');
      const printed = lines.reduce((n, l) => n + Buffer.byteLength(`${l}\n`), 0);
      expect(json(['context', '--size-only', '--tier', tier]).result?.totalBytes, tier).toBe(printed);
      const report = text(await s.call('reverie_context', { sizeOnly: true, tier }));
      expect(report, tier).toMatch(new RegExp(`\\n  total +\\d+ entr(y|ies) +${printed}B\\n`));
    }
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

describe('handoff notes that cannot be read, with no post (review S3, N1)', () => {
  it('are warned about with or without a readable note, on both surfaces', async () => {
    const bad = put(projectReplies(), HK, 'x', T0 + MINUTE, { id: 'ffffff' });
    fs.writeFileSync(path.join(projectReplies(), bad), '{');
    // The CLI names the file from the project; the MCP server, whose working directory may differ, by its whole path.
    const warning = /^warning: (?:\S*\/)?\.reverie\/_replies\/context\.next_session@\S+-ffffff\.json is not a valid store file/;
    const only = rvr(['get', HK]);
    expect(only.status).toBe(1);
    expect(only.stderr).toMatch(warning);
    expect(only.stderr).toContain(`Entry '${HK}' not found.`);
    const s = await server();
    const r = await s.call('reverie_get', { key: HK });
    expect(r.isError).toBe(true);
    expect(r.content.map(c => c.text)[0]).toBe(`Key '${HK}' not found.`);
    expect(r.content.map(c => c.text)[1]).toMatch(warning);

    put(projectReplies(), HK, 'hello', T0);
    const both = rvr(['get', HK]);
    expect(both.status).toBe(0);
    expect(both.stdout).toBe(`Replies (1):\n- 2026-08-28 23:30Z ${WHO} (note): hello\n`);
    expect(both.stderr).toMatch(warning);
    const r2 = await s.call('reverie_get', { key: HK });
    expect(r2.isError).toBeFalsy();
    expect(r2.content.map(c => c.text)[1]).toMatch(warning);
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

describe('the reply command\'s own description (review S1)', () => {
  it('says which replies load at bootstrap, in the manifest agents read', () => {
    const manifest = JSON.stringify(json(['manifest']).result);
    expect(manifest).toContain('Only handoff notes (context.next_session) load at bootstrap');
    expect(manifest).not.toContain('never in the bootstrap');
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
    const dirName = replyFilename({ key: HK, created: Date.now() - 2 * HOUR, type: 'note', by: WHO, id: '0d0d0d' });
    fs.mkdirSync(path.join(projectReplies(), dirName));
    const s = await server();
    const first = text(await s.call('reverie_reply', { key: HK, text: 'mcp note 1' }));
    expect(first).toContain(`/.reverie/_replies/${dirName} was left: a directory, which the store does not remove.`);
    fs.rmdirSync(path.join(projectReplies(), dirName));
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
