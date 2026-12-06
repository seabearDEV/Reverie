// #189 forum slice 4 (docs/design-189-forum-threads.md, O2): `get` opens the
// thread, through the built CLI and a running MCP server.
//
// - `rvr get <key>` / `reverie_get`: the post as before, then its replies,
//   oldest first — those of the store that holds the entry.
// - `-p` keeps stdout the bare value and points at the thread on stderr;
//   `--json` adds `result._replies`.
// - A listing, a subtree, a key with no entry: no thread.
// - A reply file that cannot be read is warned about and left out; it never
//   blocks the post.
// - A store without `_replies/` reads as it did.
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
import { replyFilename, serializeReplyFile, type ReplyType } from '../utils/replies';

const CLI = path.resolve('dist/index.js');
const ADA = 'ada@example.com';
const WHO = committerHandle(ADA);
/** 2026-08-28 23:30 UTC: the 29th in Tokyo, still the 28th in Los Angeles. */
const T0 = Date.UTC(2026, 7, 28, 23, 30, 7, 123);
const MINUTE = 60_000;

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

function rvr(args: string[], opts: { cwd?: string; env?: Record<string, string | undefined> } = {}) {
  const r = spawnSync('bun', [CLI, ...args], { cwd: opts.cwd ?? proj, env: env(opts.env), input: '' });
  return { stdout: r.stdout.toString(), stderr: r.stderr.toString(), status: r.status };
}

function ok(args: string[], opts: { cwd?: string; env?: Record<string, string | undefined> } = {}): void {
  const r = rvr(args, opts);
  expect(r.status, `rvr ${args.join(' ')}: ${r.stderr}`).toBe(0);
}

interface Envelope {
  ok: boolean;
  result?: Record<string, unknown>;
  error?: { code: string; message: string };
  warnings?: { code: string; message: string }[];
}

function json(args: string[], opts: { cwd?: string; env?: Record<string, string | undefined> } = {}): Envelope & { status: number | null } {
  const r = rvr(['--json', ...args], opts);
  return { ...(JSON.parse(r.stdout) as Envelope), status: r.status };
}

const text = (r: McpToolResult) => r.content.map(c => c.text).join('\n');
const projectReplies = () => path.join(proj, '.reverie', '_replies');
const globalReplies = () => path.join(dataDir, 'store', '_replies');

/**
 * One reply file, written as the store writes it, at a time the test picks:
 * the lines a thread prints carry the time, so `rvr reply` (which stamps
 * now) cannot give an exact expectation.
 */
function put(dir: string, key: string, replyText: string, created: number, over: { type?: ReplyType; by?: string; commit?: string; id?: string } = {}): string {
  const type = over.type ?? 'note';
  const by = over.by ?? WHO;
  fs.mkdirSync(dir, { recursive: true });
  const name = replyFilename({ key, created, type, by, id: over.id ?? '0a0a0a' });
  fs.writeFileSync(path.join(dir, name),
    serializeReplyFile({ reply: replyText, type, meta: { created, by, agent: 'test-agent', ...(over.commit !== undefined && { commit: over.commit }) } }));
  return name;
}

/** An entry last written 400 days ago, as the store would have left it: its reads carry the age tag `[400d]`. */
function putOldEntry(key: string, value: string): void {
  const then = Date.now() - 400 * 86_400_000 - 3_600_000;
  fs.writeFileSync(path.join(proj, '.reverie', `${key}.json`), JSON.stringify({ value, meta: { created: then, updated: then } }, null, 2));
}

/**
 * A stand-in for the clipboard command, first on PATH, so `--copy` never
 * touches the real one: it keeps what it is given in a file, or fails.
 * Returns the PATH to run with and the file.
 */
function clipboardShim(works: boolean): { PATH: string; copied: string } {
  const dir = path.join(root, works ? 'clip-ok' : 'clip-fails');
  const copied = path.join(dir, 'copied');
  fs.mkdirSync(dir);
  for (const name of ['pbcopy', 'xclip', 'xsel']) {
    fs.writeFileSync(path.join(dir, name), works ? `#!/bin/sh\ncat > '${copied}'\n` : '#!/bin/sh\nexit 3\n', { mode: 0o755 });
  }
  return { PATH: `${dir}${path.delimiter}${process.env.PATH ?? ''}`, copied };
}

async function server(extra: Record<string, string | undefined> = {}): Promise<McpSession> {
  session = await openMcpSession({ cwd: proj, env: env(extra) });
  return session;
}

beforeAll(() => { assertDistHonorsDataDir(); });

beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'reverie-get-thread-')));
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

const THREAD = [
  'Replies (2):',
  `- 2026-08-28 23:30Z ${WHO} (note): first`,
  `- 2026-08-28 23:31Z kory-3fa2 (verified 1a2b3c4): checked`,
  '  against the router',
];

/** Two replies to `key`, written newest first so the order shown is the times', not the directory's. */
function twoReplies(dir: string, key = 'arch.api'): void {
  put(dir, key, 'checked\nagainst the router', T0 + MINUTE, { type: 'verified', by: 'kory-3fa2', commit: '1a2b3c4', id: '0b0b0b' });
  put(dir, key, 'first', T0);
}

describe('rvr get opens the thread', () => {
  it('the post as before, a blank line, then the replies oldest first', () => {
    const before = rvr(['get', 'arch.api']);
    twoReplies(projectReplies());
    const r = rvr(['get', 'arch.api']);
    expect(r.status).toBe(0);
    expect(r.stderr).toBe('');
    expect(r.stdout).toBe(`${before.stdout}\n${THREAD.join('\n')}\n`);
    expect(before.stdout).toBe('arch.api: the api\n');
  });

  it('a reply written by `rvr reply` shows on the next get, after the ones before it', () => {
    put(projectReplies(), 'arch.api', 'first', T0);
    ok(['reply', 'arch.api', 'and now this', '--type', 'question']);
    const lines = rvr(['get', 'arch.api']).stdout.trimEnd().split('\n');
    expect(lines.slice(0, 4)).toEqual(['arch.api: the api', '', 'Replies (2):', `- 2026-08-28 23:30Z ${WHO} (note): first`]);
    expect(lines[4]).toMatch(new RegExp(`^- \\d{4}-\\d{2}-\\d{2} \\d{2}:\\d{2}Z ${WHO} \\(question\\): and now this$`));
    expect(lines).toHaveLength(5);
  });

  it('times are UTC wherever the process runs', () => {
    twoReplies(projectReplies());
    for (const TZ of ['Asia/Tokyo', 'America/Los_Angeles']) {
      expect(rvr(['get', 'arch.api'], { env: { TZ } }).stdout, TZ).toBe(`arch.api: the api\n\n${THREAD.join('\n')}\n`);
      expect(rvr(['get', 'arch.api', '-p'], { env: { TZ } }).stderr, TZ).toContain('(last 2026-08-28 by kory-3fa2)');
      expect((json(['get', 'arch.api'], { env: { TZ } }).result?._replies as { created: string }[]).map(x => x.created), TZ)
        .toEqual(['2026-08-28T23:30:07.123Z', '2026-08-28T23:31:07.123Z']);
    }
  });

  it('-p: stdout is the bare value, byte for byte; stderr points at the thread', () => {
    const before = rvr(['get', 'arch.api', '-p']);
    expect(before).toEqual({ stdout: 'the api\n', stderr: '', status: 0 });
    twoReplies(projectReplies());
    expect(rvr(['get', 'arch.api', '-p'])).toEqual({
      stdout: 'the api\n',
      stderr: "note: 'arch.api' has 2 replies (last 2026-08-28 by kory-3fa2), not shown with -p: get it without -p to read them.\n",
      status: 0,
    });
  });

  it('--json: result._replies beside the value, which stays a string; absent when there is no thread', () => {
    expect(json(['get', 'arch.api'])).toEqual({ reverie: '1', ok: true, command: 'get', result: { 'arch.api': 'the api' }, status: 0 } as unknown);
    twoReplies(projectReplies());
    const r = json(['get', 'arch.api']);
    expect(r.status).toBe(0);
    expect(r.warnings ?? []).toEqual([]);
    expect(r.result).toEqual({
      'arch.api': 'the api',
      _replies: [
        { type: 'note', by: WHO, created: '2026-08-28T23:30:07.123Z', text: 'first', agent: 'test-agent' },
        { type: 'verified', by: 'kory-3fa2', created: '2026-08-28T23:31:07.123Z', text: 'checked\nagainst the router', agent: 'test-agent', commit: '1a2b3c4' },
      ],
    });
    // -s and -p change nothing about the thread in JSON.
    for (const flag of ['-s', '-p']) expect(json(['get', 'arch.api', flag]).result, flag).toEqual(r.result);
  });

  it('--source shows the stored text, then the same thread', () => {
    ok(['set', 'arch.ref', 'see ${arch.api}']);
    put(projectReplies(), 'arch.ref', 'first', T0);
    expect(rvr(['get', 'arch.ref', '-s']).stdout).toBe(`arch.ref: see \${arch.api}\n\nReplies (1):\n- 2026-08-28 23:30Z ${WHO} (note): first\n`);
    expect(rvr(['get', 'arch.ref']).stdout).toBe(`arch.ref: see the api\n\nReplies (1):\n- 2026-08-28 23:30Z ${WHO} (note): first\n`);
  });

  it('reply text is never interpolated: a reference to an entry that exists stays as written, where the post\'s resolves', () => {
    ok(['set', 'arch.ref', 'post: ${arch.api}']);
    const asWritten = 'reply: ${arch.api} $(arch.api) ${arch.missing:-fallback} a\\nb';
    put(projectReplies(), 'arch.ref', asWritten, T0);
    const r = rvr(['get', 'arch.ref']);
    expect(r.stderr).toBe('');
    expect(r.stdout).toBe(`arch.ref: post: the api\n\nReplies (1):\n- 2026-08-28 23:30Z ${WHO} (note): ${asWritten}\n`);
    const j = json(['get', 'arch.ref']);
    expect(j.result?.['arch.ref']).toBe('post: the api');
    expect((j.result?._replies as { text: string }[])[0].text).toBe(asWritten);
    expect(j.warnings ?? []).toEqual([]);
  });

  it('a key both stores hold: the project post\'s thread by default, the global post\'s with -G', () => {
    ok(['set', '-G', 'arch.api', 'the global api']);
    put(projectReplies(), 'arch.api', 'to the project post', T0);
    put(globalReplies(), 'arch.api', 'to the global post', T0);
    put(globalReplies(), 'arch.api', 'and another', T0 + MINUTE, { id: '0b0b0b' });
    const projectThread = `Replies (1):\n- 2026-08-28 23:30Z ${WHO} (note): to the project post\n`;
    const globalThread = `Replies (2):\n- 2026-08-28 23:30Z ${WHO} (note): to the global post\n- 2026-08-28 23:31Z ${WHO} (note): and another\n`;
    expect(rvr(['get', 'arch.api']).stdout).toBe(`arch.api: the api\n\n${projectThread}`);
    expect(rvr(['get', '-G', 'arch.api']).stdout).toBe(`arch.api: the global api\n\n${globalThread}`);
    expect((json(['get', 'arch.api']).result?._replies as unknown[]).length).toBe(1);
    expect((json(['get', '-G', 'arch.api']).result?._replies as unknown[]).length).toBe(2);
    expect(rvr(['get', 'arch.api', '-p']).stderr).toContain('has 1 reply ');
    expect(rvr(['get', '-G', 'arch.api', '-p']).stderr).toContain('has 2 replies ');
  });

  it('an entry only the global store holds shows the global thread, from the project and from outside one', () => {
    ok(['set', '-G', 'g.k', 'global only']);
    put(globalReplies(), 'g.k', 'to the global post', T0);
    // A project thread at the same key has no post there: it is not this entry's.
    put(projectReplies(), 'g.k', 'orphaned in the project', T0);
    const expected = `g.k: global only\n\nReplies (1):\n- 2026-08-28 23:30Z ${WHO} (note): to the global post\n`;
    expect(rvr(['get', 'g.k']).stdout).toBe(expected);
    expect(rvr(['get', 'g.k'], { cwd: home }).stdout).toBe(expected);
  });

  it('an alias opens its entry\'s thread, under the entry\'s key', () => {
    ok(['alias', 'set', 'api', 'arch.api']);
    twoReplies(projectReplies());
    const r = rvr(['get', 'api']);
    expect(r.stdout).toBe(`arch.api (api): the api\n\n${THREAD.join('\n')}\n`);
    expect(Object.keys(json(['get', 'api']).result ?? {})).toEqual(['arch.api', '_replies']);
  });

  it('a filename that spells the key in another case is the same thread', () => {
    put(projectReplies(), 'Arch.API', 'first', T0);
    expect(rvr(['get', 'arch.api']).stdout).toBe(`arch.api: the api\n\nReplies (1):\n- 2026-08-28 23:30Z ${WHO} (note): first\n`);
  });

  it('keys named like Object.prototype members: each has its own thread or none', () => {
    for (const key of ['toString', 'valueOf', 'hasOwnProperty']) ok(['set', key, `value of ${key}`]);
    put(projectReplies(), 'toString', 'mine', T0);
    // The post's own line is not compared: text `get` tags such a key with a
    // native function as its alias (older; #305 Found after freeze).
    const shown = rvr(['get', 'toString']);
    expect(shown.status).toBe(0);
    expect(shown.stdout.endsWith(`: value of toString\n\nReplies (1):\n- 2026-08-28 23:30Z ${WHO} (note): mine\n`)).toBe(true);
    expect(rvr(['get', 'toString', '-p'])).toEqual({
      stdout: 'value of toString\n',
      stderr: `note: 'toString' has 1 reply (last 2026-08-28 by ${WHO}), not shown with -p: get it without -p to read it.\n`,
      status: 0,
    });
    expect(json(['get', 'toString']).result).toEqual({
      toString: 'value of toString',
      _replies: [{ type: 'note', by: WHO, created: '2026-08-28T23:30:07.123Z', text: 'mine', agent: 'test-agent' }],
    });
    for (const key of ['valueOf', 'hasOwnProperty']) {
      expect(rvr(['get', key]).stdout).not.toContain('Replies');
      expect(rvr(['get', key, '-p'])).toEqual({ stdout: `value of ${key}\n`, stderr: '', status: 0 });
      expect(json(['get', key]).result).toEqual({ [key]: `value of ${key}` });
    }
  });

  it('the staleness warning stays with the post: the thread comes after it (review of #327, N4)', () => {
    putOldEntry('arch.old', 'an old one');
    put(projectReplies(), 'arch.old', 'first', T0);
    expect(rvr(['get', 'arch.old']).stdout)
      .toMatch(new RegExp(`^arch\\.old: an old one\\n\\S+ Entry not updated recently \\[400d\\]\\n\\nReplies \\(1\\):\\n- 2026-08-28 23:30Z ${WHO} \\(note\\): first\\n$`));
  });

  it.skipIf(process.platform === 'win32')('--copy: a copy that works prints no thread; one that fails shows the value, and the thread with it (review of #327, S1)', () => {
    const pw = path.join(root, 'pw');
    fs.writeFileSync(pw, 'hunter2\n', { mode: 0o600 });
    ok(['set', 'secret.k', 'the secret', '-e', '--password-file', pw]);
    twoReplies(projectReplies());
    put(projectReplies(), 'secret.k', 'first', T0);

    const works = clipboardShim(true);
    for (const [args, value] of [[['get', 'arch.api', '-c'], 'the api'], [['get', 'arch.api', '-c', '-p'], 'the api'], [['get', 'secret.k', '-d', '--password-file', pw, '-c'], 'the secret']] as const) {
      const r = rvr([...args], { env: { PATH: works.PATH } });
      expect(r.status, args.join(' ')).toBe(0);
      expect(r.stdout, args.join(' ')).toMatch(/^\S+ Copied to clipboard\.\n$/);
      expect(r.stderr, args.join(' ')).toBe('');
      expect(fs.readFileSync(works.copied, 'utf8'), args.join(' ')).toBe(value);
    }

    // The copy fails: the value is printed instead, as before, and where the
    // value is printed its thread follows (-p: the pointer).
    const fails = clipboardShim(false);
    const shown = rvr(['get', 'arch.api', '-c'], { env: { PATH: fails.PATH } });
    expect(shown.stdout).toBe(`arch.api: the api\n\n${THREAD.join('\n')}\n`);
    expect(shown.stderr).toContain('Failed to copy');
    const plain = rvr(['get', 'arch.api', '-c', '-p'], { env: { PATH: fails.PATH } });
    expect(plain.stdout).toBe('the api\n');
    expect(plain.stderr).toContain("note: 'arch.api' has 2 replies ");
  });

  it('an encrypted entry: the thread follows the masked value, and the decrypted one', () => {
    const pw = path.join(root, 'pw');
    fs.writeFileSync(pw, 'hunter2\n', { mode: 0o600 });
    ok(['set', 'secret.k', 'the secret', '-e', '--password-file', pw]);
    put(projectReplies(), 'secret.k', 'first', T0);
    const thread = `\nReplies (1):\n- 2026-08-28 23:30Z ${WHO} (note): first\n`;
    const pointer = "note: 'secret.k' has 1 reply (last 2026-08-28 by " + WHO + '), not shown with -p: get it without -p to read it.\n';
    expect(rvr(['get', 'secret.k']).stdout).toBe(`secret.k: [encrypted]\n${thread}`);
    expect(rvr(['get', 'secret.k', '-d', '--password-file', pw]).stdout).toBe(`secret.k: the secret\n${thread}`);
    expect(rvr(['get', 'secret.k', '-d', '--password-file', pw, '-p'])).toEqual({ stdout: 'the secret\n', stderr: pointer, status: 0 });
    expect(rvr(['get', 'secret.k', '-p'])).toEqual({ stdout: '[encrypted]\n', stderr: pointer, status: 0 });
    expect(json(['get', 'secret.k']).result).toEqual({ 'secret.k': '[encrypted]', _replies: [expect.objectContaining({ text: 'first' })] });
  });

  it('a resolve note for an encrypted side shows [encrypted] and where it came from, in text, JSON and MCP (#305 F58)', async () => {
    const from = '[the side `rvr resolve` did not keep: theirs (feature)]';
    put(projectReplies(), 'arch.api', `encrypted::v1:not-really\n${from}`, T0);
    const line = `- 2026-08-28 23:30Z ${WHO} (note): [encrypted]`;
    expect(rvr(['get', 'arch.api']).stdout).toBe(`arch.api: the api\n\nReplies (1):\n${line}\n  ${from}\n`);
    expect((json(['get', 'arch.api']).result?._replies as { text: string }[])[0].text).toBe(`[encrypted]\n${from}`);
    const s = await server();
    expect(text(await s.call('reverie_get', { key: 'arch.api' }))).toBe(`arch.api: the api\n\nReplies (1):\n${line}\n  ${from}`);
  });
});

describe('what opens no thread', () => {
  beforeEach(() => {
    ok(['set', 'arch.db', 'the db']);
    twoReplies(projectReplies());
  });

  it('a subtree and a listing, with or without values, in text and JSON', () => {
    for (const args of [['get', 'arch'], ['get', 'arch', '-v'], ['get', 'arch', '-t'], ['get'], ['get', '-v'], ['get', '-A', '-v']]) {
      const r = rvr(args);
      expect(r.status, args.join(' ')).toBe(0);
      expect(r.stdout, args.join(' ')).not.toContain('Replies');
      expect(r.stdout, args.join(' ')).not.toContain('first');
      expect(r.stderr, args.join(' ')).toBe('');
      expect(JSON.stringify(json(args).result), args.join(' ')).not.toContain('_replies');
    }
    expect(json(['get', 'arch', '-v']).result).toEqual({ 'arch.api': 'the api', 'arch.db': 'the db' });
  });

  it('replies whose entry is gone: get is NOT_FOUND, as with no replies', () => {
    put(projectReplies(), 'gone.k', 'left behind', T0);
    const r = rvr(['get', 'gone.k']);
    expect(r.status).toBe(1);
    expect(r.stdout + r.stderr).not.toContain('left behind');
    expect(json(['get', 'gone.k']).error?.code).toBe('NOT_FOUND');
  });

  it('handoff notes with no post: get of the handoff key opens the thread alone (slice 6; handoff-thread.test.ts)', () => {
    ok(['reply', 'context.next_session', 'a note for the next session']);
    const r = json(['get', 'context.next_session']);
    expect(r.ok).toBe(true);
    expect(Object.keys(r.result ?? {})).toEqual(['_replies']);
  });
});

describe('a reply file that cannot be read', () => {
  it('is warned about and left out; the post and the other replies show, and the read succeeds', () => {
    put(projectReplies(), 'arch.api', 'fine', T0);
    const bad = path.join(projectReplies(), put(projectReplies(), 'arch.api', 'x', T0 + MINUTE, { id: 'ffffff' }));
    fs.writeFileSync(bad, '{');
    const shown = `Replies (1):\n- 2026-08-28 23:30Z ${WHO} (note): fine\n`;
    const warning = /^warning: \.reverie\/_replies\/arch\.api@20260828T233107123Z-n-\S+-ffffff\.json is not a valid store file — it is left out of the thread of 'arch\.api'\. Restore .* or delete it: a reply is a file of its own that nothing else refers to\.\n/;

    const r = rvr(['get', 'arch.api']);
    expect(r.status).toBe(0);
    expect(r.stdout).toBe(`arch.api: the api\n\n${shown}`);
    expect(r.stderr).toMatch(warning);
    expect(r.stderr.trimEnd().split('\n')).toHaveLength(1);

    const p = rvr(['get', 'arch.api', '-p']);
    expect(p.status).toBe(0);
    expect(p.stdout).toBe('the api\n');
    expect(p.stderr).toMatch(warning);
    expect(p.stderr.trimEnd().split('\n')[1]).toMatch(/^note: 'arch\.api' has 1 reply /);

    const j = json(['get', 'arch.api']);
    expect(j.status).toBe(0);
    expect(j.ok).toBe(true);
    expect((j.result?._replies as { text: string }[]).map(x => x.text)).toEqual(['fine']);
    expect(j.warnings).toEqual([{ code: 'STORE_UNREADABLE', message: expect.stringContaining("it is left out of the thread of 'arch.api'") }]);
  });

  it('when it is the only one: no thread is printed, the warning is', () => {
    const bad = path.join(projectReplies(), put(projectReplies(), 'arch.api', 'x', T0));
    fs.writeFileSync(bad, ['<<<<<<< HEAD', '{}', '=======', '{}', '>>>>>>> theirs', ''].join('\n'));
    const r = rvr(['get', 'arch.api']);
    expect(r.status).toBe(0);
    expect(r.stdout).toBe('arch.api: the api\n');
    expect(r.stderr).toMatch(/^warning: .* has unresolved git conflict markers — it is left out of the thread of 'arch\.api'\. Which side to keep is the user's call: /);
    expect(rvr(['get', 'arch.api', '-p'])).toEqual({ stdout: 'the api\n', stderr: r.stderr, status: 0 });
    const j = json(['get', 'arch.api']);
    expect(j.result).toEqual({ 'arch.api': 'the api' });
    expect(j.warnings?.map(w => w.code)).toEqual(['STORE_UNREADABLE']);
  });

  it('only a get of that entry says so: another entry\'s get, a subtree and a listing do not', () => {
    ok(['set', 'arch.db', 'the db']);
    fs.writeFileSync(path.join(projectReplies(), put(projectReplies(), 'arch.api', 'x', T0)), '{');
    for (const args of [['get', 'arch.db'], ['get', 'arch', '-v'], ['get', '-v']]) {
      expect(rvr(args).stderr, args.join(' ')).toBe('');
      expect(json(args).warnings ?? [], args.join(' ')).toEqual([]);
    }
  });

  it('a `_replies` that is a symbolic link: the post reads, nothing is read through the link, and get says so', () => {
    const elsewhere = path.join(root, 'elsewhere');
    put(elsewhere, 'arch.api', 'behind the link', T0);
    fs.symlinkSync(elsewhere, projectReplies());
    const warning = /^warning: \.reverie\/_replies is not a directory the store can read \(a symbolic link, a file, or a directory without permission\) — no replies are being read\. /;

    const r = rvr(['get', 'arch.api']);
    expect(r.status).toBe(0);
    expect(r.stdout).toBe('arch.api: the api\n');
    expect(r.stderr).toMatch(warning);

    const p = rvr(['get', 'arch.api', '-p']);
    expect(p.status).toBe(0);
    expect(p.stdout).toBe('the api\n');
    expect(p.stderr).toMatch(warning);
    expect(p.stderr).not.toContain('note:');

    const j = json(['get', 'arch.api']);
    expect(j.status).toBe(0);
    expect(j.ok).toBe(true);
    expect(j.result).toEqual({ 'arch.api': 'the api' });
    expect(j.warnings).toEqual([{ code: 'STORE_UNREADABLE', message: expect.stringContaining('no replies are being read') }]);
  });
});

describe('MCP', () => {
  it('reverie_get: the post as before, then the thread; a subtree and a listing show none', async () => {
    ok(['set', 'arch.db', 'the db']);
    const s = await server();
    const before = await s.call('reverie_get', { key: 'arch.api' });
    expect(before.content).toEqual([{ type: 'text', text: 'arch.api: the api' }]);
    twoReplies(projectReplies());
    const r = await s.call('reverie_get', { key: 'arch.api' });
    expect(r.isError).toBeFalsy();
    expect(r.content).toEqual([{ type: 'text', text: `arch.api: the api\n\n${THREAD.join('\n')}` }]);
    // A reply the CLI writes while the server runs shows on the next call.
    ok(['reply', 'arch.api', 'mid-session']);
    expect(text(await s.call('reverie_get', { key: 'arch.api' }))).toMatch(/^arch\.api: the api\n\nReplies \(3\):\n[^]*\(note\): mid-session$/);
    for (const args of [{ key: 'arch' }, { key: 'arch', values: true }, {}, { values: true }, { format: 'tree', values: true }]) {
      const listing = text(await s.call('reverie_get', args));
      expect(listing, JSON.stringify(args)).toContain('db');
      expect(listing, JSON.stringify(args)).not.toContain('Replies');
      expect(listing, JSON.stringify(args)).not.toContain('mid-session');
    }
  });

  it('reverie_get routes by the store that holds the entry: the project\'s thread by default, the global\'s with scope "global"', async () => {
    ok(['set', '-G', 'arch.api', 'the global api']);
    ok(['alias', 'set', 'api', 'arch.api']);
    put(projectReplies(), 'arch.api', 'to the project post', T0);
    put(globalReplies(), 'arch.api', 'to the global post', T0);
    put(globalReplies(), 'arch.api', 'and another', T0 + MINUTE, { id: '0b0b0b' });
    const s = await server();
    const projectText = `arch.api: the api\n\nReplies (1):\n- 2026-08-28 23:30Z ${WHO} (note): to the project post`;
    expect(text(await s.call('reverie_get', { key: 'arch.api' }))).toBe(projectText);
    expect(text(await s.call('reverie_get', { key: 'api' }))).toBe(projectText);
    expect(text(await s.call('reverie_get', { key: 'arch.api', scope: 'project' }))).toBe(projectText);
    expect(text(await s.call('reverie_get', { key: 'arch.api', scope: 'global' })))
      .toBe(`arch.api: the global api\n\nReplies (2):\n- 2026-08-28 23:30Z ${WHO} (note): to the global post\n- 2026-08-28 23:31Z ${WHO} (note): and another`);
  });

  it('an entry only the global store holds shows the global thread, not replies the project holds at that key (review of #327, S2)', async () => {
    ok(['set', '-G', 'g.k', 'global only']);
    put(globalReplies(), 'g.k', 'to the global post', T0);
    put(projectReplies(), 'g.k', 'orphaned in the project', T0);
    const s = await server();
    const expected = `g.k: global only\n\nReplies (1):\n- 2026-08-28 23:30Z ${WHO} (note): to the global post`;
    expect(text(await s.call('reverie_get', { key: 'g.k' }))).toBe(expected);
    expect(text(await s.call('reverie_get', { key: 'g.k', scope: 'global' }))).toBe(expected);
  });

  it('the age tag and the alias-over-entry warning stay with the post: the thread comes after them (review of #327, S3)', async () => {
    putOldEntry('arch.old', 'an old one');
    put(projectReplies(), 'arch.old', 'to the old one', T0);
    // An alias named as an entry is: only a merge or a hand edit leaves one (#300).
    ok(['set', 'k1', 'the target']);
    ok(['set', 'deploy', 'the hidden entry']);
    fs.writeFileSync(path.join(proj, '.reverie', '_aliases.json'), JSON.stringify({ deploy: 'k1' }, null, 2));
    put(projectReplies(), 'k1', 'to the target', T0);
    put(projectReplies(), 'deploy', 'to the hidden entry', T0);
    const s = await server();
    expect(text(await s.call('reverie_get', { key: 'arch.old' })))
      .toBe(`arch.old: an old one [400d]\n\nReplies (1):\n- 2026-08-28 23:30Z ${WHO} (note): to the old one`);
    const lines = text(await s.call('reverie_get', { key: 'deploy' })).split('\n');
    expect(lines[0]).toBe('k1: the target');
    expect(lines[1]).toMatch(/^warning: .*'deploy'/);
    expect(lines.slice(2)).toEqual(['', 'Replies (1):', `- 2026-08-28 23:30Z ${WHO} (note): to the target`]);
  });

  it('reply text is not interpolated, and a note about the post comes before the replies', async () => {
    ok(['set', 'arch.ref', 'post: ${arch.api}']);
    ok(['set', 'arch.bad', 'post: ${arch.missing}']);
    const asWritten = 'reply: ${arch.api} $(arch.api)';
    put(projectReplies(), 'arch.ref', asWritten, T0);
    put(projectReplies(), 'arch.bad', asWritten, T0);
    const s = await server();
    const thread = ['', 'Replies (1):', `- 2026-08-28 23:30Z ${WHO} (note): ${asWritten}`];
    // The post's reference resolves; the same one in the reply stays as written.
    expect(text(await s.call('reverie_get', { key: 'arch.ref' })).split('\n')).toEqual(['arch.ref: post: the api', ...thread]);
    const lines = text(await s.call('reverie_get', { key: 'arch.bad' })).split('\n');
    expect(lines[0]).toBe('arch.bad: post: ${arch.missing}');
    expect(lines[1]).toMatch(/^warning: /);
    expect(lines.slice(2)).toEqual(thread);
  });

  it('a reply file that cannot be read: a warning block of its own, the post and the other replies, and no error', async () => {
    put(projectReplies(), 'arch.api', 'fine', T0);
    const bad = path.join(projectReplies(), put(projectReplies(), 'arch.api', 'x', T0 + MINUTE, { id: 'ffffff' }));
    fs.writeFileSync(bad, '{');
    const s = await server();
    const r = await s.call('reverie_get', { key: 'arch.api' });
    expect(r.isError).toBeFalsy();
    expect(r.content).toEqual([
      { type: 'text', text: `arch.api: the api\n\nReplies (1):\n- 2026-08-28 23:30Z ${WHO} (note): fine` },
      { type: 'text', text: expect.stringMatching(new RegExp(`^warning: ${bad.replace(/[.\\/]/g, '\\$&')} is not a valid store file — it is left out of the thread of 'arch\\.api'\\. `)) },
    ]);
    // Another entry's read says nothing of it.
    ok(['set', 'arch.db', 'the db']);
    expect((await s.call('reverie_get', { key: 'arch.db' })).content).toEqual([{ type: 'text', text: 'arch.db: the db' }]);
  });

  it('a `_replies` that is a symbolic link: the post, a warning, and nothing read through the link', async () => {
    const elsewhere = path.join(root, 'elsewhere');
    put(elsewhere, 'arch.api', 'behind the link', T0);
    fs.symlinkSync(elsewhere, projectReplies());
    const r = await (await server()).call('reverie_get', { key: 'arch.api' });
    expect(r.isError).toBeFalsy();
    expect(r.content).toEqual([
      { type: 'text', text: 'arch.api: the api' },
      { type: 'text', text: expect.stringContaining('is not a directory the store can read') },
    ]);
  });
});
