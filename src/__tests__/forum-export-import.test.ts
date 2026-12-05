// #186 slice 10 (docs/design-189-forum-threads.md, Lifecycle): export and
// import carry the reply threads, through the built CLI and a running MCP
// server.
//
// - `export entries|all` and reverie_export add a `replies` section, by reply
//   filename, only when an exported key has a thread; `repliesSha256` hashes
//   it apart from `sha256`, so 1.3.0 still imports the file.
// - An import writes each reply the store lacks under its own name (owner
//   decisions 2026-12-02): a merge or replace never deletes a reply its post
//   keeps, a replace takes the threads of the posts it removes, and a reply
//   on a key that will hold no entry is refused with nothing written.
//
// Spawns the built dist (assumes `bun run build` has run) with a private
// HOME, RVR_DATA_DIR and two project directories.

import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { assertDistHonorsDataDir } from './helpers/spawnGuard';
import { openMcpSession, type McpSession, type McpToolResult } from './helpers/mcpSession';
import { computePayloadHash } from '../utils/envelope';
import { committerHandle } from '../utils/committer';
import { replyFilename, serializeReplyFile, type ReplyType } from '../utils/replies';

const CLI = path.resolve('dist/index.js');
const ADA = 'ada@example.com';
const CIPHER = 'encrypted::v1:not-really';   // crypto.ts PREFIX: reads as ciphertext

let root: string;
let home: string;
let dataDir: string;
let src: string;
let dst: string;
let session: McpSession | undefined;

function env(): NodeJS.ProcessEnv {
  const e: Record<string, string | undefined> = {
    ...process.env, HOME: home, RVR_DATA_DIR: dataDir, RVR_COMMITTER: ADA, RVR_AGENT_NAME: 'test-agent', GIT_CONFIG_NOSYSTEM: '1',
  };
  for (const name of ['RVR_NO_PROJECT', 'RVR_PROJECT', 'RVR_PROJECT_DIR', 'RVR_SESSION', 'RVR_OUTPUT', 'XDG_CONFIG_HOME']) delete e[name];
  for (const name of Object.keys(e)) if (name.startsWith('GIT_') && name !== 'GIT_CONFIG_NOSYSTEM') delete e[name];
  return e as NodeJS.ProcessEnv;
}

function rvr(args: string[], cwd = src) {
  const r = spawnSync('bun', [CLI, ...args], { cwd, env: env(), input: '' });
  return { stdout: r.stdout.toString(), stderr: r.stderr.toString(), status: r.status };
}

function ok(args: string[], cwd = src): string {
  const r = rvr(args, cwd);
  expect(r.status, `rvr ${args.join(' ')}: ${r.stderr}${r.stdout}`).toBe(0);
  return r.stdout;
}

interface Envelope {
  ok: boolean;
  error?: { code: string; message: string };
  warnings?: { code?: string; message: string }[];
}

function json(args: string[], cwd = src): Envelope & { status: number | null } {
  const r = rvr(['--json', ...args], cwd);
  return { ...(JSON.parse(r.stdout) as Envelope), status: r.status };
}

const text = (r: McpToolResult) => r.content.map(c => c.text).join('\n');
const repliesOf = (dir: string) => path.join(dir, '.reverie', '_replies');
const globalReplies = () => path.join(dataDir, 'store', '_replies');
const listed = (dir: string): string[] => (fs.existsSync(dir) ? fs.readdirSync(dir).sort() : []);
const threadKeys = (dir: string): string[] => listed(dir).map(n => n.slice(0, n.lastIndexOf('@')));
const exported = (file: string) => JSON.parse(fs.readFileSync(file, 'utf8')) as Record<string, Record<string, unknown>>;
const out = (name: string) => path.join(root, name);

async function server(cwd: string): Promise<McpSession> {
  session = await openMcpSession({ cwd, env: env() });
  return session;
}

beforeAll(() => { assertDistHonorsDataDir(); });

beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'reverie-forum-export-')));
  home = path.join(root, 'home');
  dataDir = path.join(root, 'data');
  src = path.join(root, 'src');
  dst = path.join(root, 'dst');
  for (const d of [home, dataDir, src, dst]) fs.mkdirSync(d);
  for (const d of [src, dst]) ok(['init', '--no-scan', '--no-claude'], d);
  ok(['set', 'arch.api', 'the api']);
  ok(['set', 'arch.db', 'the db']);
  ok(['reply', 'arch.api', 'still true']);
  ok(['reply', 'arch.api', '--type', 'question', 'why?']);
  ok(['reply', 'context.next_session', 'handoff note']);
});

afterEach(() => {
  session?.close();
  session = undefined;
  fs.rmSync(root, { recursive: true, force: true });
});

describe('data export', () => {
  it('adds the threads of the exported entries, each file as the store holds it, hashed apart', () => {
    ok(['data', 'export', 'entries', '-o', out('imp-e.json')]);
    const file = exported(out('imp-e.json'));
    expect(Object.keys(file.replies)).toEqual(listed(repliesOf(src)));
    for (const name of listed(repliesOf(src))) {
      expect(file.replies[name]).toEqual(JSON.parse(fs.readFileSync(path.join(repliesOf(src), name), 'utf8')));
    }
    expect(file.$reverie.sha256).toBe(computePayloadHash({ entries: file.entries }));
    expect(file.$reverie.repliesSha256).toBe(computePayloadHash({ replies: file.replies }));
    ok(['data', 'export', 'all', '-o', out('imp-a.json')]);
    expect(exported(out('imp-a.json')).replies).toEqual(file.replies);
    ok(['data', 'export', 'aliases', '-o', out('imp-al.json')]);
    expect(exported(out('imp-al.json')).replies).toBeUndefined();
  });

  it('writes the file it wrote before when no exported key has a reply', () => {
    ok(['rm', '-f', 'arch.api']);
    ok(['rm', '-f', 'context.next_session']);
    ok(['data', 'export', 'entries', '-o', out('imp-e.json')]);
    const file = exported(out('imp-e.json'));
    expect(Object.keys(file).sort()).toEqual(['$reverie', 'entries']);
    expect(Object.keys(file.$reverie)).not.toContain('repliesSha256');
  });

  it('takes a global post\'s thread from the global store, and a project post\'s from the project', () => {
    ok(['set', '-G', 'glob.k', 'global']);
    ok(['reply', '-G', 'glob.k', 'on the global post']);
    ok(['set', '-G', 'arch.api', 'global twin']);
    ok(['reply', '-G', 'arch.api', 'global twin reply']);
    ok(['data', 'export', 'entries', '-o', out('imp-e.json')]);
    const replies = exported(out('imp-e.json')).replies as Record<string, { reply: string }>;
    const texts = Object.values(replies).map(r => r.reply).sort();
    expect(texts).toEqual(['handoff note', 'on the global post', 'still true', 'why?']);
  });

  it('-G carries the global store\'s handoff notes, never the project\'s', () => {
    ok(['set', '-G', 'g.k', 'global']);
    ok(['reply', '-G', 'g.k', 'global thread']);
    ok(['reply', '-G', 'context.next_session', 'global handoff']);
    ok(['data', 'export', 'entries', '-G', '-o', out('imp-g.json')]);
    const texts = Object.values(exported(out('imp-g.json')).replies as Record<string, { reply: string }>).map(r => r.reply).sort();
    expect(texts).toEqual(['global handoff', 'global thread']);
  });

  it('masks a reply that holds ciphertext unless --include-encrypted', () => {
    ok(['reply', 'arch.db', CIPHER]);
    ok(['data', 'export', 'entries', '-o', out('imp-e.json')]);
    const masked = Object.values(exported(out('imp-e.json')).replies as Record<string, { reply: string }>).map(r => r.reply);
    expect(masked).toContain('[encrypted]');
    expect(masked).not.toContain(CIPHER);
    const r = json(['data', 'import', 'entries', out('imp-e.json'), '-f'], dst);
    expect(r.error?.code).toBe('INVALID_INPUT');
    expect(r.error?.message).toMatch(/--include-encrypted/);
    expect(listed(repliesOf(dst))).toEqual([]);
    ok(['data', 'export', 'entries', '-o', out('imp-x.json'), '--include-encrypted']);
    ok(['data', 'import', 'entries', out('imp-x.json'), '-f'], dst);
    // The store holds the ciphertext; `get` masks it (#305 F58).
    const stored = listed(repliesOf(dst)).map(n => (JSON.parse(fs.readFileSync(path.join(repliesOf(dst), n), 'utf8')) as { reply: string }).reply);
    expect(stored).toContain(CIPHER);
    expect(ok(['get', 'arch.db'], dst)).not.toContain(CIPHER);
  });
});

describe('data import', () => {
  beforeEach(() => {
    ok(['data', 'export', 'entries', '-o', out('imp-e.json')]);
  });

  it('writes the replies under their own names, writer and time kept; a second import adds nothing', () => {
    const first = ok(['data', 'import', 'entries', out('imp-e.json'), '-f', '--merge'], dst);
    expect(first).toContain('Replies imported: 3 replies added');
    expect(listed(repliesOf(dst))).toEqual(listed(repliesOf(src)));
    expect(ok(['get', 'arch.api'], dst)).toMatch(/Replies \(2\):\n- .* \(note\): still true\n- .* \(question\): why\?/);
    expect(ok(['context', '-p'], dst)).toContain('handoff note');
    const again = ok(['data', 'import', 'entries', out('imp-e.json'), '-f', '--merge'], dst);
    expect(again).toContain('Replies imported: 0 replies added, 3 already there');
    expect(rvr(['lint'], dst).status).toBe(0);
  });

  it('replace: the dropped post\'s thread goes, a kept post keeps its own replies and gains the file\'s', () => {
    ok(['set', 'old.k', 'old'], dst);
    ok(['reply', 'old.k', 'goes'], dst);
    ok(['set', 'arch.api', 'mine'], dst);
    ok(['reply', 'arch.api', 'my own reply'], dst);
    const preview = ok(['data', 'import', 'entries', out('imp-e.json'), '--preview'], dst);
    expect(preview).toContain('Replies (replace):\n  [remove] old.k: 1 reply (the entry goes)\n  [add]    arch.api: 2 replies\n  [add]    context.next_session: 1 reply');
    expect(threadKeys(repliesOf(dst))).toEqual(['arch.api', 'old.k']);
    const r = ok(['data', 'import', 'entries', out('imp-e.json'), '-f'], dst);
    expect(r).toContain('1 reply went with the entries the replace removed');
    expect(threadKeys(repliesOf(dst))).toEqual(['arch.api', 'arch.api', 'arch.api', 'context.next_session']);
    expect(rvr(['lint'], dst).status).toBe(0);
  });

  it('replace with no replies section still takes the dropped posts\' threads (no orphan for lint)', () => {
    ok(['set', 'old.k', 'old'], dst);
    ok(['reply', 'old.k', 'goes'], dst);
    fs.writeFileSync(out('imp-bare.json'), JSON.stringify({ arch: { x: 'y' } }));
    ok(['data', 'import', 'entries', out('imp-bare.json'), '-f'], dst);
    expect(listed(repliesOf(dst))).toEqual([]);
    expect(rvr(['lint'], dst).status).toBe(0);
  });

  it('refuses a reply on a key that will hold no entry, and writes nothing', () => {
    const file = exported(out('imp-e.json'));
    delete (file.entries.arch as Record<string, unknown>).api;
    delete file.$reverie.sha256;
    fs.writeFileSync(out('imp-orphan.json'), JSON.stringify(file));
    ok(['set', 'keep.me', 'here'], dst);
    for (const extra of [['--preview'], ['-f'], ['-f', '--merge']]) {
      const r = json(['data', 'import', 'entries', out('imp-orphan.json'), ...extra], dst);
      expect(r.error?.code, extra.join(' ')).toBe('INVALID_INPUT');
      expect(r.error?.message).toMatch(/will hold no entry: "arch.api"/);
    }
    expect(ok(['get', 'keep.me', '-p'], dst)).toBe('here\n');
    expect(listed(repliesOf(dst))).toEqual([]);
    // Refused before the replace's backup (review R3): none was made, none rotated out.
    expect(listed(path.join(dst, '.reverie.backups'))).toEqual([]);
  });

  it('a replace the validators refuse makes no backup and rotates none out, as reverie_import (#305 F28)', () => {
    ok(['config', 'set', 'max_backups', '1']);
    ok(['data', 'import', 'entries', out('imp-e.json'), '-f'], dst);
    const backups = path.join(dst, '.reverie.backups');
    const before = listed(backups);
    expect(before).toHaveLength(1);
    const bad = [
      ['entries', { 'a/b': 'v' }, /invalid entry keys/],
      ['aliases', { al: 1 }, /Alias values must all be strings/],
      ['confirm', { 'arch.api': 'yes' }, /must be the literal true/],
    ] as const;
    for (const [type, body, message] of bad) {
      fs.writeFileSync(out(`bad-${type}.json`), JSON.stringify(body));
      const r = json(['data', 'import', type, out(`bad-${type}.json`), '-f'], dst);
      expect(r.error?.code, type).toBe('INVALID_INPUT');
      expect(r.error?.message, type).toMatch(message);
    }
    expect(listed(backups)).toEqual(before);
  });

  it('a replace the apply would refuse for an entry makes no backup and rotates none out, CLI and reverie_import (#305 S1)', async () => {
    ok(['config', 'set', 'max_backups', '1']);
    ok(['data', 'import', 'entries', out('imp-e.json'), '-f'], dst);
    const backups = path.join(dst, '.reverie.backups');
    const before = listed(backups);
    expect(before).toHaveLength(1);
    ok(['alias', 'set', 'deploy', 'arch.api'], dst);
    const long = `k.${'a'.repeat(228)}`;   // 230 bytes: one over ENTRY_KEY_MAX_BYTES
    const refused = [
      [{ deploy: 'echo hi' }, /it is the name of the project alias 'deploy'/],   // F8
      [{ [long]: 'v' }, /it is 230 bytes in UTF-8, and a key may be at most 229/],   // F12
    ] as const;
    const d = await server(dst);
    for (const [body, message] of refused) {
      fs.writeFileSync(out('bad-s1.json'), JSON.stringify(body));
      const r = json(['data', 'import', 'entries', out('bad-s1.json'), '-f'], dst);
      expect(r.error?.code).toBe('INVALID_INPUT');
      expect(r.error?.message).toMatch(message);
      expect(listed(backups), 'cli').toEqual(before);
      const m = await d.call('reverie_import', { data: body, type: 'entries', merge: false });
      expect(m.isError).toBe(true);
      expect(text(m)).toMatch(message);
      expect(listed(backups), 'mcp').toEqual(before);
    }
    // A long key the store holds at the same value is not written, so not refused.
    fs.copyFileSync(path.join(dst, '.reverie', 'arch.db.json'), path.join(dst, '.reverie', `${long}.json`));
    ok(['data', 'export', 'entries', '-o', out('held.json')], dst);
    ok(['data', 'import', 'entries', out('held.json'), '-f'], dst);
    expect(listed(backups)).not.toEqual(before);
  });

  it('a replace refused for an alias named after an entry makes no backup and rotates none out, CLI and reverie_import (#305 F105)', async () => {
    ok(['config', 'set', 'max_backups', '1']);
    ok(['data', 'import', 'entries', out('imp-e.json'), '-f'], dst);
    const backups = path.join(dst, '.reverie.backups');
    const before = listed(backups);
    expect(before).toHaveLength(1);
    ok(['set', '-G', 'g.e', 'echo g'], dst);
    ok(['alias', 'set', '-G', 'gdeploy', 'g.e'], dst);
    const named = /Refusing to add the alias '(arch\.api|g\.e)': an entry is stored under that key/;
    const refused = [
      ['aliases', { 'arch.api': 'arch.db' }],   // an entry of the store
      ['all', { entries: { n: 'v' }, aliases: { 'g.e': 'n' } }],   // an entry of the other store
      // #279's refusal before F8's, as the apply asks them.
      ['all', { entries: { gdeploy: 'x' }, aliases: { 'g.e': 'gdeploy' } }],
    ] as const;
    const d = await server(dst);
    for (const [type, body] of refused) {
      fs.writeFileSync(out('bad-f105.json'), JSON.stringify(body));
      const r = json(['data', 'import', type, out('bad-f105.json'), '-f'], dst);
      expect(r.error?.code, type).toBe('INVALID_INPUT');
      expect(r.error?.message, type).toMatch(named);
      expect(listed(backups), `cli ${type}`).toEqual(before);
      const m = await d.call('reverie_import', { data: body, type, merge: false });
      expect(m.isError, type).toBe(true);
      expect(text(m), type).toMatch(named);
      expect(listed(backups), `mcp ${type}`).toEqual(before);
    }
  });

  it('a replace refused for a store file that does not parse makes no backup and rotates none out, CLI and reverie_import (#305 F113)', async () => {
    ok(['config', 'set', 'max_backups', '1']);
    ok(['data', 'import', 'entries', out('imp-e.json'), '-f'], dst);
    const backups = path.join(dst, '.reverie.backups');
    const before = listed(backups);
    expect(before).toHaveLength(1);
    fs.writeFileSync(path.join(dst, '.reverie', '_aliases.json'), '{broken');
    fs.writeFileSync(path.join(dst, '.reverie', '_confirm.json'), '{broken');
    const refused = [
      ['aliases', { al: 'arch.api' }, /^Refusing to write the alias map: .*_aliases\.json is not a valid store file/],
      ['confirm', { 'arch.api': true }, /^Refusing to write the confirmation list: .*_confirm\.json is not a valid store file/],
      // Both: one refusal, the alias map first, as the write lists them.
      ['all', { aliases: { al: 'arch.api' }, confirm: { 'arch.api': true } }, /^Refusing to write the alias map: .*\(and 1 more unreadable file\)/],
    ] as const;
    const d = await server(dst);
    for (const [type, body, message] of refused) {
      fs.writeFileSync(out('bad-f113.json'), JSON.stringify(body));
      const r = json(['data', 'import', type, out('bad-f113.json'), '-f'], dst);
      expect(r.error?.code, type).toBe('STORE_UNREADABLE');
      expect(r.error?.message, type).toMatch(message);
      expect(listed(backups), `cli ${type}`).toEqual(before);
      const m = await d.call('reverie_import', { data: body, type, merge: false });
      expect(m.isError, type).toBe(true);
      expect(text(m), type).toMatch(new RegExp(message.source.slice(1)));
      expect(listed(backups), `mcp ${type}`).toEqual(before);
    }
    // A section with nothing in it rewrites neither, and is not refused.
    fs.writeFileSync(out('empty-f113.json'), '{}');
    ok(['data', 'import', 'aliases', out('empty-f113.json'), '-f'], dst);
  });

  it('a replace refused for a key under or over an entry that does not parse makes no backup and rotates none out, CLI and reverie_import (#305 F113)', async () => {
    ok(['config', 'set', 'max_backups', '1']);
    ok(['data', 'import', 'entries', out('imp-e.json'), '-f'], dst);
    const backups = path.join(dst, '.reverie.backups');
    const before = listed(backups);
    expect(before).toHaveLength(1);
    // The write's step 3c: `zz.a` would land beside an unreadable `zz`, and `yy` over an unreadable `yy.b`.
    fs.writeFileSync(path.join(dst, '.reverie', 'zz.json'), '{broken');
    fs.writeFileSync(path.join(dst, '.reverie', 'yy.b.json'), '{broken');
    const refused = [
      [{ zz: { a: 'v' } }, /^Refusing to write 'zz\.a' under entry 'zz', which cannot be read \(the two cannot both exist\): .*zz\.json is not a valid store file/],
      [{ yy: 'v' }, /^Refusing to write 'yy' over entry 'yy\.b', which cannot be read \(the two cannot both exist\): .*yy\.b\.json is not a valid store file/],
    ] as const;
    const d = await server(dst);
    for (const [body, message] of refused) {
      fs.writeFileSync(out('bad-f113c.json'), JSON.stringify(body));
      const r = json(['data', 'import', 'entries', out('bad-f113c.json'), '-f'], dst);
      expect(r.error?.code).toBe('STORE_UNREADABLE');
      expect(r.error?.message).toMatch(message);
      expect(listed(backups), 'cli').toEqual(before);
      const m = await d.call('reverie_import', { data: body, type: 'entries', merge: false });
      expect(m.isError).toBe(true);
      expect(text(m)).toMatch(new RegExp(message.source.slice(1)));
      expect(listed(backups), 'mcp').toEqual(before);
    }
  });

  // A directory or a link in a file's place is refused by the write as a file
  // that does not parse is, and the backup copies it: refused first too.
  it('a replace refused for a store file that is not a regular one makes no backup and rotates none out, and reads as the write\'s refusal, CLI and reverie_import (#305 F113)', async () => {
    ok(['config', 'set', 'max_backups', '1']);
    ok(['data', 'import', 'entries', out('imp-e.json'), '-f'], dst);
    const backups = path.join(dst, '.reverie.backups');
    const before = listed(backups);
    expect(before).toHaveLength(1);
    const inStore = (name: string) => path.join(dst, '.reverie', name);
    fs.writeFileSync(inStore('_aliases.json'), '{broken');
    fs.rmSync(inStore('_confirm.json'), { force: true });
    fs.mkdirSync(inStore('_confirm.json'));
    fs.mkdirSync(inStore('kk.json'));
    fs.symlinkSync(out('imp-e.json'), inStore('zz2.json'));
    fs.writeFileSync(inStore('zz3.json'), '{broken');
    const refused = [
      ['all', { aliases: { al: 'arch.api' }, confirm: { 'arch.api': true } }],   // beside a file that does not parse
      ['confirm', { 'arch.api': true }],   // a directory
      ['entries', { kk: 'v' }],   // a directory at an entry's file
      ['entries', { zz2: { a: 'v' } }],   // under an entry that is a link (step 3c)
      ['entries', { kk: 'v', zz3: { a: 'v' } }],   // both steps: the directory first, as the write asks them
    ] as const;
    const d = await server(dst);
    for (const [type, body] of refused) {
      const what = `${type} ${JSON.stringify(body)}`;
      fs.writeFileSync(out('bad-f113r.json'), JSON.stringify(body));
      // A merge makes no backup and reaches the write: its refusal is the write's own.
      const write = json(['data', 'import', type, out('bad-f113r.json'), '-f', '--merge'], dst).error;
      expect(write?.code, what).toBe('STORE_UNREADABLE');
      expect(json(['data', 'import', type, out('bad-f113r.json'), '-f'], dst).error, what).toEqual(write);
      expect(listed(backups), `cli ${what}`).toEqual(before);
      const m = await d.call('reverie_import', { data: body, type, merge: false });
      expect(m.isError, what).toBe(true);
      expect(text(m), what).toContain(write!.message.split(': ')[0]);
      expect(listed(backups), `mcp ${what}`).toEqual(before);
    }
  });

  it('a merge takes a reply whose post the store already holds', () => {
    const file = exported(out('imp-e.json'));
    delete (file.entries.arch as Record<string, unknown>).api;
    delete file.$reverie.sha256;
    fs.writeFileSync(out('imp-merge.json'), JSON.stringify(file));
    ok(['set', 'arch.api', 'already here'], dst);
    ok(['data', 'import', 'entries', out('imp-merge.json'), '-f', '--merge'], dst);
    expect(threadKeys(repliesOf(dst))).toEqual(['arch.api', 'arch.api', 'context.next_session']);
  });

  it('refuses replies edited since the export, and a section that is not replies', () => {
    const file = exported(out('imp-e.json'));
    const name = Object.keys(file.replies)[0];
    (file.replies[name] as { reply: string }).reply = 'edited';
    fs.writeFileSync(out('imp-edit.json'), JSON.stringify(file));
    expect(rvr(['data', 'import', 'entries', out('imp-edit.json'), '-f'], dst).stderr).toMatch(/repliesSha256 mismatch/);
    fs.writeFileSync(out('imp-bad.json'), JSON.stringify({ entries: { a: 'b' }, replies: { 'a.json': { reply: 'x' } } }));
    const r = json(['data', 'import', 'all', out('imp-bad.json'), '-f'], dst);
    expect(r.error?.code).toBe('INVALID_INPUT');
    expect(r.error?.message).toMatch(/not a reply file.*"a.json"/);
    expect(listed(repliesOf(dst))).toEqual([]);
  });

  it('preview and apply agree on a merge whose empty group lies over a leaf with replies (review R2)', () => {
    ok(['set', 'x', 'xv'], dst);
    const name = Object.keys(exported(out('imp-e.json')).replies).find(n => n.startsWith('arch.api@'))!;
    const reply = exported(out('imp-e.json')).replies[name];
    fs.writeFileSync(out('imp-empty.json'), JSON.stringify({ entries: { x: {}, y: 'yv' }, replies: { [`x${name.slice(name.indexOf('@'))}`]: reply } }));
    expect(ok(['data', 'import', 'all', out('imp-empty.json'), '--merge', '--preview'], dst)).toContain('[add]    x: 1 reply');
    expect(ok(['data', 'import', 'all', out('imp-empty.json'), '--merge', '-f'], dst)).toContain('Replies imported: 1 reply added');
    expect(ok(['get', 'x', '-p'], dst)).toBe('xv\n');
  });

  it('an entry stored under another entry owns its replies in a merge, preview and apply alike', () => {
    ok(['set', 'ns.k', 'top'], dst);
    // A hand edit or a merge leaves ns.k.sub beside ns.k (#267): the tree cannot show it.
    fs.writeFileSync(path.join(dst, '.reverie', 'ns.k.sub.json'), JSON.stringify({ value: 'hidden', meta: { created: 1, updated: 1 } }));
    const name = Object.keys(exported(out('imp-e.json')).replies).find(n => n.startsWith('arch.api@'))!;
    const file = { entries: {}, replies: { [`ns.k.sub${name.slice(name.indexOf('@'))}`]: exported(out('imp-e.json')).replies[name] } };
    fs.writeFileSync(out('imp-hidden.json'), JSON.stringify(file));
    expect(ok(['data', 'import', 'all', out('imp-hidden.json'), '--merge', '--preview'], dst)).toContain('[add]    ns.k.sub: 1 reply');
    expect(ok(['data', 'import', 'all', out('imp-hidden.json'), '--merge', '-f'], dst)).toContain('1 reply added');
    expect(threadKeys(repliesOf(dst))).toEqual(['ns.k.sub']);
  });

  it('a bare entries file holds a namespace named replies, not threads', () => {
    fs.writeFileSync(out('imp-ns.json'), JSON.stringify({ replies: { x: 'y' } }));
    ok(['data', 'import', 'entries', out('imp-ns.json'), '-f', '--merge'], dst);
    expect(ok(['get', 'replies.x', '-p'], dst)).toBe('y\n');
  });

  it('-G writes the replies to the global store', () => {
    ok(['data', 'import', 'entries', out('imp-e.json'), '-f', '--merge', '-G'], dst);
    expect(listed(globalReplies())).toEqual(listed(repliesOf(src)));
    expect(listed(repliesOf(dst))).toEqual([]);
  });
});

// #305 F60 (owner decision 2026-12-04: trust the envelope flag): a value or
// reply that is literally `[encrypted]` imports from a file that says it
// carries the ciphertext; a file that does not say so, or has no envelope,
// is refused as before.
describe('a value or reply that says [encrypted] (#305 F60)', () => {
  const LITERAL = '[encrypted]';

  function exportLiteral(): { withFlag: string; masked: string; bare: string } {
    ok(['set', 'arch.lit', LITERAL]);
    ok(['reply', 'arch.api', LITERAL]);
    ok(['data', 'export', 'entries', '-o', out('lit-x.json'), '--include-encrypted']);
    ok(['data', 'export', 'entries', '-o', out('lit-m.json')]);
    const file = exported(out('lit-x.json'));
    fs.writeFileSync(out('lit-bare.json'), JSON.stringify({ entries: file.entries, replies: file.replies }));
    return { withFlag: out('lit-x.json'), masked: out('lit-m.json'), bare: out('lit-bare.json') };
  }
  const repliedLiteral = (proj: string): boolean => listed(repliesOf(proj))
    .some(n => (JSON.parse(fs.readFileSync(path.join(repliesOf(proj), n), 'utf8')) as { reply: string }).reply === LITERAL);

  it('CLI: preview, merge and a replace with replies take it; a file without the flag, or bare, is refused', () => {
    const files = exportLiteral();
    const masked = json(['data', 'import', 'entries', files.masked, '-f'], dst);
    expect(masked.error?.code).toBe('INVALID_INPUT');
    expect(masked.error?.message).toMatch(/masked encrypted placeholders at keys: "arch.lit"/);
    const bare = json(['data', 'import', 'all', files.bare, '-f'], dst);
    expect(bare.error?.code).toBe('INVALID_INPUT');
    expect(listed(repliesOf(dst))).toEqual([]);

    expect(ok(['data', 'import', 'entries', files.withFlag, '--preview'], dst)).toContain(`  [add]    arch.lit: ${LITERAL}`);
    ok(['data', 'import', 'entries', files.withFlag, '-f', '--merge'], dst);
    expect(ok(['get', 'arch.lit', '-p'], dst)).toBe(`${LITERAL}\n`);
    expect(repliedLiteral(dst)).toBe(true);
    // A replace with a replies section is checked before its backup too.
    ok(['set', 'gone.k', 'v'], dst);
    ok(['data', 'import', 'entries', files.withFlag, '-f'], dst);
    expect(rvr(['get', 'gone.k', '-p'], dst).status).toBe(1);
    expect(ok(['get', 'arch.lit', '-p'], dst)).toBe(`${LITERAL}\n`);
  });

  it('MCP: the same, from the data the export wrote', async () => {
    const files = exportLiteral();
    const s = await server(dst);
    const masked = await s.call('reverie_import', { type: 'entries', data: fs.readFileSync(files.masked, 'utf8') });
    expect(masked.isError).toBe(true);
    const data = fs.readFileSync(files.withFlag, 'utf8');
    expect(text(await s.call('reverie_import', { type: 'entries', data, preview: true }))).toContain(`  [add]    arch.lit: ${LITERAL}`);
    const r = await s.call('reverie_import', { type: 'entries', data });
    expect(r.isError, text(r)).toBeFalsy();
    expect(ok(['get', 'arch.lit', '-p'], dst)).toBe(`${LITERAL}\n`);
    expect(repliedLiteral(dst)).toBe(true);
  });
});

// #305 F88: an import preview shows an encrypted value as `get` and an
// export do, never its ciphertext; the import itself is unchanged.
describe('an import preview shows an encrypted value as [encrypted] (#305 F88)', () => {
  const OTHER = 'encrypted::v1:another-one';
  function stageCipher(): string {
    fs.writeFileSync(out('cipher-a.json'), JSON.stringify({ sec: { k: CIPHER } }));
    ok(['data', 'import', 'entries', out('cipher-a.json'), '-f', '--merge'], dst);
    fs.writeFileSync(out('cipher-b.json'), JSON.stringify({ sec: { k: OTHER, n: CIPHER, plain: 'shown' } }));
    return out('cipher-b.json');
  }

  it('CLI: text and --json, merge and replace', () => {
    const file = stageCipher();
    const merge = ok(['data', 'import', 'entries', file, '--preview', '--merge'], dst);
    expect(merge).toContain([
      '  [modify] sec.k: [encrypted] → [encrypted]',
      '  [add]    sec.n: [encrypted]',
      '  [add]    sec.plain: shown',
    ].join('\n'));
    const replace = ok(['data', 'import', 'entries', file, '--preview'], dst);
    expect(replace).toContain('  [remove] sec.k: [encrypted]\n');
    expect(replace).toContain('  [add]    sec.k: [encrypted]\n');
    for (const preview of [merge, replace]) expect(preview).not.toContain('encrypted::v1:');
    const j = json(['data', 'import', 'entries', file, '--preview', '--merge'], dst);
    expect((j.result as { sections: { entries: unknown } }).sections.entries).toEqual([
      { op: 'modify', key: 'sec.k', from: '[encrypted]', to: '[encrypted]' },
      { op: 'add', key: 'sec.n', to: '[encrypted]' },
      { op: 'add', key: 'sec.plain', to: 'shown' },
    ]);
    expect(JSON.stringify(json(['data', 'import', 'entries', file, '--preview'], dst).result)).not.toContain('encrypted::v1:');
    // The import writes the ciphertext, as before.
    ok(['data', 'import', 'entries', file, '-f', '--merge'], dst);
    ok(['data', 'export', 'entries', '-o', out('cipher-x.json'), '--include-encrypted'], dst);
    expect(fs.readFileSync(out('cipher-x.json'), 'utf8')).toContain(OTHER);
  });

  it('MCP: the preview, merge and replace', async () => {
    const data = fs.readFileSync(stageCipher(), 'utf8');
    const s = await server(dst);
    const merge = text(await s.call('reverie_import', { type: 'entries', data, merge: true, preview: true }));
    expect(merge).toContain('  [modify] sec.k: [encrypted] → [encrypted]\n  [add]    sec.n: [encrypted]\n  [add]    sec.plain: shown');
    const replace = text(await s.call('reverie_import', { type: 'entries', data, merge: false, preview: true }));
    expect(replace).toContain('  [remove] sec.k: [encrypted]\n');
    for (const preview of [merge, replace]) expect(preview).not.toContain('encrypted::v1:');
  });
});

describe('data import --json returns what the text says (#305 F27)', () => {
  const result = (args: string[]) => {
    const r = rvr(['--json', ...args], dst);
    expect(r.status, r.stdout).toBe(0);
    return (JSON.parse(r.stdout) as { result?: unknown }).result;
  };

  it('preview: each section\'s changes, the replies by key, the store and the mode; apply: what it wrote', () => {
    ok(['data', 'export', 'entries', '-o', out('imp-e.json')]);
    ok(['set', 'arch.db', 'an older db'], dst);
    expect(result(['data', 'import', 'entries', out('imp-e.json'), '--preview', '--merge'])).toEqual({
      store: 'project',
      mode: 'merge',
      sections: { entries: [{ op: 'add', key: 'arch.api', to: 'the api' }, { op: 'modify', key: 'arch.db', from: 'an older db', to: 'the db' }] },
      replies: { add: [{ key: 'arch.api', count: 2 }, { key: 'context.next_session', count: 1 }], remove: [], retire: [] },
    });
    expect(result(['data', 'import', 'entries', out('imp-e.json'), '-f', '--merge'])).toEqual({
      store: 'project', mode: 'merge', sections: ['entries'], replies: { added: 3, present: 0, removed: 0, superseded: 0, retired: 0 }, hiddenRemoved: [],
    });

    // A replace: the dropped post goes with its thread, as the text says.
    ok(['set', 'keep.me', 'here'], dst);
    ok(['reply', 'keep.me', 'a note'], dst);
    expect(result(['data', 'import', 'entries', out('imp-e.json'), '--preview'])).toEqual({
      store: 'project',
      mode: 'replace',
      sections: { entries: [{ op: 'remove', key: 'keep.me', from: 'here' }] },
      replies: { add: [], remove: [{ key: 'keep.me', count: 1 }], retire: [] },
    });
    expect(result(['data', 'import', 'entries', out('imp-e.json'), '-f'])).toEqual({
      store: 'project', mode: 'replace', sections: ['entries'], replies: { added: 0, present: 3, removed: 1, superseded: 0, retired: 0 }, hiddenRemoved: [],
    });

    // Aliases and confirm flags, -G: no replies; a flag has no value.
    fs.writeFileSync(out('al.json'), JSON.stringify({ api: 'arch.api' }));
    fs.writeFileSync(out('cf.json'), JSON.stringify({ 'arch.api': true }));
    expect(result(['data', 'import', 'aliases', out('al.json'), '--preview', '-G'])).toEqual({
      store: 'global', mode: 'replace', sections: { aliases: [{ op: 'add', key: 'api', to: 'arch.api' }] },
    });
    expect(result(['data', 'import', 'confirm', out('cf.json'), '--preview', '--merge'])).toEqual({
      store: 'project', mode: 'merge', sections: { confirm: [{ op: 'add', key: 'arch.api' }] },
    });
    expect(result(['data', 'import', 'aliases', out('al.json'), '-f', '--merge'])).toEqual({ store: 'project', mode: 'merge', sections: ['aliases'] });
    // The text is as it was.
    expect(ok(['data', 'import', 'aliases', out('al.json'), '--preview', '--merge'], dst))
      .toBe('Aliases (merge):\n  No changes\nNo changes would be made.\n\nThis is a preview. No data was modified.\n');
  });

  it('a refused import has no result, as before', () => {
    fs.writeFileSync(out('bad.json'), JSON.stringify({ '.bad': 'v' }));
    for (const extra of [['--preview'], ['-f']]) {
      const r = rvr(['--json', 'data', 'import', 'entries', out('bad.json'), ...extra], dst);
      expect(JSON.parse(r.stdout)).toEqual({
        reverie: '1', ok: false, command: 'data import', error: { code: 'INVALID_INPUT', message: 'Import contains invalid entry keys: ".bad"' },
      });
    }
  });
});

// #305 F59 (owner decision 2026-12-04, amending 2026-12-02 for superseded
// replies only): an import never brings back a retired reply, and the
// replies it writes retire the stored ones they supersede, as a write does.
describe('an import and superseded replies (#305 F59)', () => {
  const HK = 'context.next_session';
  const WHO = committerHandle(ADA);
  const KORY = 'kory-3fa2';
  const HOUR = 3_600_000;
  const T = Date.UTC(2026, 11, 3, 9, 0, 0, 0);
  const put = (proj: string, key: string, text: string, hours: number, type: ReplyType, by = WHO): string => {
    const dir = repliesOf(proj);
    fs.mkdirSync(dir, { recursive: true });
    const created = T + hours * HOUR;
    const name = replyFilename({ key, created, type, by, id: '0c0c0c' });
    fs.writeFileSync(path.join(dir, name), serializeReplyFile({ reply: text, type, meta: { created, by, ...(type === 'verified' && { commit: '1a2b3c4' }) } }));
    return name;
  };
  /** `<writer> <type> <text>` of each reply in `proj`, by key then time. */
  const threads = (proj: string): string[] => listed(repliesOf(proj))
    .map(n => ({ n, body: JSON.parse(fs.readFileSync(path.join(repliesOf(proj), n), 'utf8')) as { reply: string; type: string; meta: { by: string } } }))
    .map(({ n, body }) => `${n.slice(0, n.lastIndexOf('@'))}: ${body.meta.by} ${body.type} ${body.reply}`);

  /** The source clone's threads, exported; a destination whose threads differ. */
  function stage(dest: string): string {
    fs.rmSync(repliesOf(src), { recursive: true, force: true });
    put(src, 'arch.api', 'checked earlier', 1, 'verified');        // dest has a newer verification
    put(src, HK, 'new handoff', 3, 'note');                         // newer than dest's from this writer
    put(src, 'arch.db', 'checked again', 3, 'verified');            // newer than dest's, by another writer
    put(src, 'arch.api', 'new remark', 3, 'note');                  // a note on another key retires nothing
    ok(['data', 'export', 'entries', '-o', out('imp-f59.json')]);
    for (const k of ['arch.api', 'arch.db']) ok(['set', k, `${k} in dest`], dest);
    put(dest, 'arch.api', 'checked later', 2, 'verified', KORY);
    put(dest, HK, 'old handoff', 0, 'note');
    put(dest, HK, 'kory handoff', 0, 'note', KORY);
    put(dest, 'arch.db', 'checked once', 0, 'verified', KORY);
    put(dest, 'arch.api', 'old remark', 0, 'note');
    return out('imp-f59.json');
  }

  const after = [
    `arch.api: ${KORY} verified checked later`,
    `arch.api: ${WHO} note new remark`,
    `arch.api: ${WHO} note old remark`,
    `arch.db: ${WHO} verified checked again`,
    `${HK}: ${KORY} note kory handoff`,
    `${HK}: ${WHO} note new handoff`,
  ].sort();

  it('CLI: the preview says what it retires; the import skips the older, retires what the newer supersede', () => {
    const file = stage(dst);
    const before = listed(repliesOf(dst));
    const preview = ok(['data', 'import', 'entries', file, '--preview', '--merge'], dst);
    expect(preview.slice(preview.indexOf('Replies (merge):'))).toBe([
      'Replies (merge):',
      '  [retire] arch.db: 1 reply (an imported one supersedes it)',
      `  [retire] ${HK}: 1 reply (an imported one supersedes it)`,
      '  [add]    arch.api: 1 reply',
      '  [add]    arch.db: 1 reply',
      `  [add]    ${HK}: 1 reply`,
      '',
      'This is a preview. No data was modified.',
      '',
    ].join('\n'));
    expect((json(['data', 'import', 'entries', file, '--preview', '--merge'], dst) as { result?: { replies: unknown } }).result?.replies).toEqual({
      add: [{ key: 'arch.api', count: 1 }, { key: 'arch.db', count: 1 }, { key: HK, count: 1 }],
      remove: [],
      retire: [{ key: 'arch.db', count: 1 }, { key: HK, count: 1 }],
    });
    expect(listed(repliesOf(dst))).toEqual(before);

    expect(ok(['data', 'import', 'entries', file, '-f', '--merge'], dst)).toBe([
      '✓ Entries merged successfully',
      '✓ Replies imported: 3 replies added, 1 superseded by newer ones',
      '✓ Removed 2 older replies that imported ones supersede',
      '',
    ].join('\n'));
    expect(threads(dst).sort()).toEqual(after);
    // A second import adds nothing and retires nothing.
    expect(ok(['data', 'import', 'entries', file, '-f', '--merge'], dst)).toBe([
      '✓ Entries merged successfully',
      '✓ Replies imported: 0 replies added, 3 already there, 1 superseded by newer ones',
      '',
    ].join('\n'));
    expect(threads(dst).sort()).toEqual(after);
  });

  // #305 F59 with F48 (owner decision 2026-12-04): a reply dated more than
  // 5 minutes ahead is imported and supersedes nothing, so a file a clone
  // shipped from 2030 cannot delete the real ones.
  const AHEAD = (Date.UTC(2030, 0, 1) - T) / HOUR;
  function stageAhead(name: string): { dest: string; file: string; stored: string[] } {
    fs.rmSync(repliesOf(src), { recursive: true, force: true });
    put(src, 'arch.api', 'checked in 2030', AHEAD, 'verified', KORY);
    put(src, HK, 'handoff from 2030', AHEAD, 'note');
    ok(['data', 'export', 'entries', '-o', out(`imp-${name}.json`)]);
    const dest = path.join(root, name);
    fs.mkdirSync(dest);
    ok(['init', '--no-scan', '--no-claude'], dest);
    ok(['set', 'arch.api', 'arch.api in dest'], dest);
    put(dest, 'arch.api', 'checked today', 0, 'verified');
    put(dest, HK, 'my real handoff', 0, 'note');
    return { dest, file: out(`imp-${name}.json`), stored: threads(dest) };
  }
  const brought2030 = [`arch.api: ${KORY} verified checked in 2030`, `${HK}: ${WHO} note handoff from 2030`];
  const addedLines = ['  [add]    arch.api: 1 reply', `  [add]    ${HK}: 1 reply`];

  it('CLI: a reply dated in 2030 is imported and retires nothing, merge or replace', () => {
    for (const mode of ['merge', 'replace'] as const) {
      const { dest, file, stored } = stageAhead(`ahead-cli-${mode}`);
      const flags = mode === 'merge' ? ['--merge'] : [];
      const preview = ok(['data', 'import', 'entries', file, '--preview', ...flags], dest);
      expect(preview).not.toContain('[retire]');
      expect(preview).toContain(addedLines.join('\n'));
      expect((json(['data', 'import', 'entries', file, '--preview', ...flags], dest) as { result?: { replies: { retire: unknown } } }).result?.replies.retire).toEqual([]);
      expect(ok(['data', 'import', 'entries', file, '-f', ...flags], dest)).toContain('✓ Replies imported: 2 replies added\n');
      expect(threads(dest).sort()).toEqual([...stored, ...brought2030].sort());
    }
  });

  it('MCP: the same, preview and apply, merge or replace', async () => {
    for (const merge of [true, false]) {
      const { dest, file, stored } = stageAhead(`ahead-mcp-${merge ? 'merge' : 'replace'}`);
      const data = fs.readFileSync(file, 'utf8');
      const s = await server(dest);
      const preview = text(await s.call('reverie_import', { type: 'entries', data, merge, preview: true }));
      expect(preview).not.toContain('[retire]');
      expect(preview).toContain(addedLines.join('\n'));
      const r = await s.call('reverie_import', { type: 'entries', data, merge });
      expect(r.isError, text(r)).toBeFalsy();
      expect(text(r)).toContain('Replies imported: 2 replies added.');
      expect(text(r)).not.toContain('Removed');
      expect(threads(dest).sort()).toEqual([...stored, ...brought2030].sort());
    }
  });

  it('MCP: the same preview lines and the same store', async () => {
    const dst2 = path.join(root, 'dst2');
    fs.mkdirSync(dst2);
    ok(['init', '--no-scan', '--no-claude'], dst2);
    const data = fs.readFileSync(stage(dst2), 'utf8');
    const s = await server(dst2);
    const preview = text(await s.call('reverie_import', { type: 'entries', data, merge: true, preview: true }));
    expect(preview).toContain([
      'Replies (merge):',
      '  [retire] arch.db: 1 reply (an imported one supersedes it)',
      `  [retire] ${HK}: 1 reply (an imported one supersedes it)`,
      '  [add]    arch.api: 1 reply',
    ].join('\n'));
    const r = text(await s.call('reverie_import', { type: 'entries', data, merge: true }));
    expect(r).toBe('Entries merged successfully.\nReplies imported: 3 replies added, 1 superseded by newer ones.\nRemoved 2 older replies that imported ones supersede.');
    expect(threads(dst2).sort()).toEqual(after);
  });
});

describe('reverie_export / reverie_import', () => {
  it('round-trips the threads, refuses an orphan, and previews what it would do', async () => {
    const s = await server(src);
    const e = await s.call('reverie_export', { type: 'all' });
    expect(e.isError).toBeFalsy();
    const file = JSON.parse(e.content[0].text) as Record<string, Record<string, unknown>>;
    expect(Object.keys(file.replies)).toEqual(listed(repliesOf(src)));
    s.close();

    const d = await server(dst);
    const preview = await d.call('reverie_import', { data: file, type: 'all', preview: true });
    expect(text(preview)).toContain('Replies (merge):\n  [add]    arch.api: 2 replies\n  [add]    context.next_session: 1 reply');
    const r = await d.call('reverie_import', { data: file, type: 'all' });
    expect(r.isError).toBeFalsy();
    expect(text(r)).toContain('Replies imported: 3 replies added.');
    expect(listed(repliesOf(dst))).toEqual(listed(repliesOf(src)));
    expect(text(await d.call('reverie_import', { data: file, type: 'all' }))).toContain('0 replies added, 3 already there');

    const orphan = structuredClone(file);
    delete (orphan.entries.arch as Record<string, unknown>).api;
    delete orphan.$reverie.sha256;
    const refused = await d.call('reverie_import', { data: orphan, type: 'entries', merge: false });
    expect(refused.isError).toBe(true);
    expect(text(refused)).toMatch(/will hold no entry: "arch.api"/);
    expect(listed(repliesOf(dst))).toEqual(listed(repliesOf(src)));
    expect(text(await d.call('reverie_get', { key: 'arch.api' }))).toContain('still true');

    // The merges made no backup, and the refused replace none either (#333 R3, as the CLI).
    const backups = path.join(dst, '.reverie.backups');
    expect(listed(backups)).toEqual([]);
    // #305 F26: a replace backs up first, so the threads it takes can be restored.
    const replaced = await d.call('reverie_import', { data: { kept: 'x' }, type: 'entries', merge: false });
    expect(replaced.isError, text(replaced)).toBeFalsy();
    expect(text(replaced)).toContain('2 replies went with the entries the replace removed');
    expect(listed(backups)).toHaveLength(1);
    expect(listed(backups)[0]).toMatch(/^pre-import-/);
    expect(listed(path.join(backups, listed(backups)[0], '.reverie', '_replies'))).toEqual(listed(repliesOf(src)));
  });

  it('scope "global" writes the replies to the global store; bare data typed entries holds a replies namespace', async () => {
    ok(['data', 'export', 'entries', '-o', out('imp-e.json')]);
    const file = exported(out('imp-e.json'));
    const d = await server(dst);
    const r = await d.call('reverie_import', { data: file, type: 'entries', scope: 'global' });
    expect(r.isError, text(r)).toBeFalsy();
    expect(listed(globalReplies())).toEqual(listed(repliesOf(src)));
    expect(listed(repliesOf(dst))).toEqual([]);
    const bare = await d.call('reverie_import', { data: { replies: { x: 'y' } }, type: 'entries' });
    expect(bare.isError, text(bare)).toBeFalsy();
    expect(text(await d.call('reverie_get', { key: 'replies.x' }))).toContain('y');
    expect(listed(repliesOf(dst))).toEqual([]);
  });
});
