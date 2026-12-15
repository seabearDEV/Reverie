// #215 step 3, forum slice 7 (docs/design-189-forum-threads.md, O5): `rvr
// resolve` on conflicts a real `git merge` (and `git rebase`) leaves in a
// project store, through the built CLI.
//
// - Both sides of an entry, from git's stages of the unmerged file (#305
//   L66); from the markers only outside a work tree. Ours is what
//   git calls ours: under a rebase, the branch being rebased onto.
// - `--keep` writes the kept side; the other is a note dated at its own
//   `updated` (owner decision 2026-12-02), so a handoff banner orders the
//   two sides by when each was written.
// - Sidecars merge name by name; a clash needs `--keep`; flags are a union.
// - A modify/delete conflict is explained, never written, and fails lint.
//
// Spawns the built dist (assumes `bun run build` has run) with a private
// HOME, RVR_DATA_DIR and git repository. git is spawned directly and the
// entry files written as the store writes them, so the rvr spawns stay few
// (F18); the in-process cases are in resolve-store.test.ts.

import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { assertDistHonorsDataDir } from './helpers/spawnGuard';
import { committerHandle } from '../utils/committer';
import { serializeEntryWrapper } from '../utils/directoryStore';
import { parseReplyFilename } from '../utils/replies';
import { openMcpSession } from './helpers/mcpSession';

const CLI = path.resolve('dist/index.js');
/** What the CLI calls itself when run as `bun dist/index.js` (getBinaryName). */
const BIN = path.basename(CLI);
const ADA = 'ada@example.com';
const WHO = committerHandle(ADA);
/** 2026-08-28 23:30:07.123 UTC. */
const T0 = Date.UTC(2026, 7, 28, 23, 30, 7, 123);
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

let template: string;
let root: string;
let home: string;
let dataDir: string;
let proj: string;
const store = () => path.join(proj, '.reverie');

function env(): NodeJS.ProcessEnv {
  const e: Record<string, string | undefined> = {
    ...process.env, HOME: home, RVR_DATA_DIR: dataDir, RVR_COMMITTER: ADA, RVR_AGENT_NAME: 'test-agent', GIT_CONFIG_NOSYSTEM: '1',
  };
  for (const name of ['RVR_NO_PROJECT', 'RVR_PROJECT', 'RVR_PROJECT_DIR', 'RVR_SESSION', 'RVR_OUTPUT', 'XDG_CONFIG_HOME', 'TZ']) delete e[name];
  for (const name of Object.keys(e)) if (name.startsWith('GIT_') && name !== 'GIT_CONFIG_NOSYSTEM') delete e[name];
  return e as NodeJS.ProcessEnv;
}

function rvr(args: string[], cwd = proj, extra: Record<string, string> = {}) {
  const r = spawnSync('bun', [CLI, ...args], { cwd, env: { ...env(), ...extra }, input: '' });
  return { stdout: r.stdout.toString(), stderr: r.stderr.toString(), status: r.status };
}

interface Envelope {
  ok: boolean;
  result?: Record<string, unknown>;
  error?: { code: string; message: string };
  warnings?: { code: string; message: string }[];
}

function json(args: string[], cwd = proj, extra: Record<string, string> = {}): Envelope & { status: number | null } {
  const r = rvr(['--json', ...args], cwd, extra);
  return { ...(JSON.parse(r.stdout) as Envelope), status: r.status };
}

function git(args: string[], allowFail = false, cwd = proj): string {
  const r = spawnSync('git', ['-c', 'user.email=git@example.com', '-c', 'user.name=Git', ...args], { cwd, env: env() });
  if (r.status !== 0 && !allowFail) throw new Error(`git ${args.join(' ')}: ${r.stderr.toString()}`);
  return r.stdout.toString();
}

/** An entry file as the store writes it. */
function put(key: string, value: string, updated: number, created = T0): void {
  fs.writeFileSync(path.join(store(), `${key}.json`), serializeEntryWrapper({ value, meta: { created, updated } }));
}

function putRaw(name: string, content: string): void {
  fs.writeFileSync(path.join(store(), name), content);
}

const read = (name: string) => fs.readFileSync(path.join(store(), name), 'utf8');

/** A base commit, `feat` and `main` changed from it, and `main` merging `feat` (which conflicts), in the repository at `cwd`. */
function merge(base: () => void, feat: () => void, main: () => void, style = 'merge', cwd = proj): void {
  base();
  git(['add', '-A'], false, cwd);
  git(['commit', '-qm', 'base'], false, cwd);
  git(['checkout', '-qb', 'feat'], false, cwd);
  feat();
  git(['add', '-A'], false, cwd);
  git(['commit', '-qm', 'feat'], false, cwd);
  git(['checkout', '-q', 'main'], false, cwd);
  main();
  git(['add', '-A'], false, cwd);
  git(['commit', '-qm', 'main'], false, cwd);
  git(['-c', `merge.conflictStyle=${style}`, 'merge', 'feat'], true, cwd);
}

/** The replies of the store, as `<key>@<created>:<by>:<text>`. */
function replies(): string[] {
  const dir = path.join(store(), '_replies');
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir).sort().map(n => {
    const p = parseReplyFilename(n)!;
    return `${p.key}@${p.created}:${p.by}:${(JSON.parse(fs.readFileSync(path.join(dir, n), 'utf8')) as { reply: string }).reply}`;
  });
}

/** `2026-08-28 23:30Z`. */
const minute = (ms: number) => `${new Date(ms).toISOString().slice(0, 10)} ${new Date(ms).toISOString().slice(11, 16)}Z`;

beforeAll(() => {
  assertDistHonorsDataDir();
  // One `rvr init`, copied into each test's repository.
  template = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'reverie-resolve-template-')));
  home = path.join(template, 'home');
  dataDir = path.join(template, 'data');
  proj = path.join(template, 'proj');
  for (const d of [home, dataDir, proj]) fs.mkdirSync(d);
  const r = rvr(['init', '--no-scan', '--no-claude']);
  if (r.status !== 0) throw new Error(`init: ${r.stderr}`);
});

afterAll(() => {
  fs.rmSync(template, { recursive: true, force: true });
});

beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'reverie-resolve-')));
  home = path.join(root, 'home');
  dataDir = path.join(root, 'data');
  proj = path.join(root, 'proj');
  for (const d of [home, dataDir]) fs.mkdirSync(d);
  fs.cpSync(path.join(template, 'proj'), proj, { recursive: true });
  git(['init', '-q', '-b', 'main']);
});

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

describe('an entry both branches wrote', () => {
  const world = (style = 'merge') => merge(
    () => put('arch.store', 'base value', T0),
    () => put('arch.store', 'feature value', T0 + HOUR),
    () => put('arch.store', 'main value\nsecond line', T0 + 2 * HOUR),
    style,
  );

  it('shows both sides, in text and JSON, and names the way to keep one', () => {
    world();
    const t = rvr(['resolve', 'arch.store']);
    expect(t.status).toBe(0);
    expect(t.stdout).toBe([
      '.reverie/arch.store.json has a merge conflict. Both sides:',
      '',
      `  ours (HEAD), updated ${minute(T0 + 2 * HOUR)}:`,
      '    main value',
      '    second line',
      '',
      `  theirs (feat), updated ${minute(T0 + HOUR)}:`,
      '    feature value',
      '',
      'Which side to keep is the user\'s call (under a rebase, ours is the branch being rebased onto).',
      `\`${BIN} resolve arch.store --keep ours\` (or \`theirs\`) keeps one and saves the other as a note in its thread; then \`git add .reverie/arch.store.json\`.`,
      '',
    ].join('\n'));
    // The file the output named is not named again on stderr.
    expect(t.stderr).toBe('');

    const j = json(['resolve', 'arch.store']);
    expect(j.result).toEqual({
      // git lists the file as unmerged: the sides are its stages 2 and 3 (#305 L66).
      key: 'arch.store', file: '.reverie/arch.store.json', store: 'project', from: 'index',
      sides: {
        ours: { label: 'HEAD', value: 'main value\nsecond line', created: new Date(T0).toISOString(), updated: new Date(T0 + 2 * HOUR).toISOString() },
        theirs: { label: 'feat', value: 'feature value', created: new Date(T0).toISOString(), updated: new Date(T0 + HOUR).toISOString() },
      },
    });
  });

  it('keeps one side with its own timestamps; the other is a note dated at its own updated; lint then passes', () => {
    world('diff3');
    const j = json(['resolve', 'arch.store', '--keep', 'theirs']);
    expect(j.ok).toBe(true);
    expect(j.result).toEqual({
      key: 'arch.store', store: 'project', kept: 'theirs',
      note: { file: expect.stringMatching(/^arch\.store@20260829T013007123Z-n-/), by: WHO, created: new Date(T0 + 2 * HOUR).toISOString() },
    });
    expect(read('arch.store.json')).toBe(serializeEntryWrapper({ value: 'feature value', meta: { created: T0, updated: T0 + HOUR } }));
    expect(replies()).toEqual([`arch.store@${T0 + 2 * HOUR}:${WHO}:main value\nsecond line\n[the side \`${BIN} resolve\` did not keep: ours (HEAD)]`]);

    const g = rvr(['get', 'arch.store']);
    expect(g.stdout).toContain('arch.store: feature value');
    expect(g.stdout).toContain(`- ${minute(T0 + 2 * HOUR)} ${WHO} (note): main value\n  second line\n  [the side \`${BIN} resolve\` did not keep: ours (HEAD)]`);
    // git still lists the file as unmerged until `git add`: no store check fails on that.
    expect(git(['ls-files', '-u'])).toContain('arch.store.json');
    expect(rvr(['lint']).status).toBe(0);
  });

  it('the text form says where the note is and names both paths for git add', () => {
    world();
    const t = rvr(['resolve', 'arch.store', '--keep', 'ours']);
    expect(t.status).toBe(0);
    expect(t.stdout).toBe(`✓ Kept ours (HEAD) of 'arch.store' in the project store. The other side, theirs (feat), is a note in its thread: `
      + `\`${BIN} get --exact arch.store\` shows it. Mark the file resolved: \`git add .reverie/arch.store.json .reverie/_replies\`.\n`);
    expect(read('arch.store.json')).toBe(serializeEntryWrapper({ value: 'main value\nsecond line', meta: { created: T0, updated: T0 + 2 * HOUR } }));
  });

  it('under a rebase, ours is the branch being rebased onto', () => {
    put('arch.store', 'base value', T0);
    git(['add', '-A']);
    git(['commit', '-qm', 'base']);
    git(['checkout', '-qb', 'feat']);
    put('arch.store', 'feature value', T0 + HOUR);
    git(['commit', '-qam', 'feat']);
    git(['checkout', '-q', 'main']);
    put('arch.store', 'main value', T0 + 2 * HOUR);
    git(['commit', '-qam', 'main']);
    git(['checkout', '-q', 'feat']);
    git(['rebase', 'main'], true);
    const j = json(['resolve', 'arch.store']);
    const sides = j.result!.sides as Record<'ours' | 'theirs', { value: string }>;
    expect(sides.ours.value).toBe('main value');
    expect(sides.theirs.value).toBe('feature value');
  });

  it('takes the sides from git\'s index even when the markers do not give two valid entries', () => {
    world();
    // A hand edit inside the hunk: the markers remain, the ours side no longer parses.
    putRaw('arch.store.json', read('arch.store.json').replace('"value": "main value\\nsecond line",', '"value": '));
    const j = json(['resolve', 'arch.store']);
    expect(j.result).toMatchObject({ from: 'index', sides: { ours: { value: 'main value\nsecond line' }, theirs: { value: 'feature value' } } });
  });
});

describe('the handoff key', () => {
  it('keeping the older side: the side not kept, a note marked keptAside, is an earlier line at its own date, CLI and MCP (#305 F111)', async () => {
    const recent = Date.now() - HOUR;
    merge(
      () => put('context.next_session', 'base handoff', recent - 2 * HOUR),
      () => put('context.next_session', 'feat handoff, written first', recent - HOUR),
      () => put('context.next_session', 'main handoff, written last', recent),
    );
    expect(rvr(['resolve', 'context.next_session', '--keep', 'theirs']).status).toBe(0);
    // The note's second line, where it came from, is cut from its gist.
    const banner = (hint: string) => [
      '→ Handoff from previous session (2h ago):',
      '  feat handoff, written first',
      `  Earlier, last 7 days (${hint} context.next_session):`,
      `  - 1h ago by ${WHO}: main handoff, written last… [+${Buffer.byteLength(`\n[the side \`${BIN} resolve\` did not keep: ours (HEAD)]`)}B]`,
    ];
    expect(rvr(['context', '--plain']).stdout.split('\n').slice(0, 4)).toEqual(banner(`${BIN} get`));
    expect(json(['context']).result?.handoff).toMatchObject({ value: 'feat handoff, written first', earlier: [{ from: 'note', by: WHO }] });
    const s = await openMcpSession({ cwd: proj, env: env() });
    try {
      const page = (await s.call('reverie_context', {})).content.map(c => c.text).join('\n');
      expect(page).toContain(banner('reverie_get').join('\n'));
    } finally {
      s.close();
    }

    // The marker is the file's, `get --json` shows it, and an export and an import keep it.
    const [name] = fs.readdirSync(path.join(store(), '_replies'));
    expect((JSON.parse(read(`_replies/${name}`)) as { meta: Record<string, unknown> }).meta.keptAside).toBe(true);
    expect(json(['get', 'context.next_session']).result?._replies).toEqual([expect.objectContaining({ by: WHO, keptAside: true })]);
    const file = path.join(root, 'exp.json');
    expect(rvr(['data', 'export', 'entries', '-o', file]).status).toBe(0);
    expect((JSON.parse(fs.readFileSync(file, 'utf8')) as { replies: Record<string, { meta: Record<string, unknown> }> }).replies[name]!.meta.keptAside).toBe(true);
    const dst = path.join(root, 'dst');
    fs.mkdirSync(dst);
    expect(rvr(['init', '--no-scan', '--no-claude'], dst).status).toBe(0);
    expect(rvr(['data', 'import', 'entries', file, '-f'], dst).status).toBe(0);
    expect((JSON.parse(fs.readFileSync(path.join(dst, '.reverie', '_replies', name), 'utf8')) as { meta: Record<string, unknown> }).meta.keptAside).toBe(true);
    // The import dates the post now; the note keeps its date, and still does not lead.
    expect(rvr(['context', '--plain'], dst).stdout.split('\n').slice(0, 4))
      .toEqual(['→ Handoff from previous session (just now):', ...banner(`${BIN} get`).slice(1)]);
  });

  // #305 F111: the note holds the side the user chose against, which no
  // later note of its writer settles: a later note retires the writer's
  // older notes, never it. Nor does it retire any, as `resolve` wrote it.
  it('a note `resolve` kept aside is never retired by its writer\'s later note: reply, reverie_reply and an import (#305 F111)', async () => {
    const recent = Date.now() - HOUR;
    merge(
      () => put('context.next_session', 'base handoff', recent - 2 * HOUR),
      () => put('context.next_session', 'feat handoff, written first', recent - HOUR),
      () => put('context.next_session', 'main handoff, written last', recent),
    );
    expect(rvr(['resolve', 'context.next_session', '--keep', 'theirs']).status).toBe(0);
    const repliesIn = (dir: string): string[] => fs.readdirSync(path.join(dir, '_replies')).sort();
    const [aside] = repliesIn(store());
    expect(aside).toContain(`-n-${WHO}-`);

    expect(rvr(['reply', 'context.next_session', 'a later note']).status).toBe(0);
    expect(repliesIn(store())).toHaveLength(2);
    expect(repliesIn(store())).toContain(aside);
    // The writer's next note retires the later one, as before, and not the kept-aside one.
    const second = json(['reply', 'context.next_session', 'a second later note']);
    expect(second.ok).toBe(true);
    expect(repliesIn(store())).toHaveLength(2);
    expect(repliesIn(store())).toContain(aside);
    const s = await openMcpSession({ cwd: proj, env: env() });
    try {
      expect((await s.call('reverie_reply', { key: 'context.next_session', text: 'from mcp' })).isError).toBeFalsy();
    } finally {
      s.close();
    }
    const now = repliesIn(store());
    expect(now).toHaveLength(2);
    expect(now).toContain(aside);

    // An import: the kept-aside note arrives beside its writer's newer note, and is written.
    const file = path.join(root, 'exp-f111.json');
    expect(rvr(['data', 'export', 'entries', '-o', file]).status).toBe(0);
    const dst = path.join(root, 'dst-f111');
    fs.mkdirSync(dst);
    expect(rvr(['init', '--no-scan', '--no-claude'], dst).status).toBe(0);
    expect(rvr(['data', 'import', 'entries', file, '-f'], dst).status).toBe(0);
    expect(repliesIn(path.join(dst, '.reverie'))).toEqual(now);
    // A newer note of its writer, imported by merge, retires the older note and not the kept-aside one; the preview says so.
    expect(rvr(['reply', 'context.next_session', 'newest note']).status).toBe(0);
    expect(rvr(['data', 'export', 'entries', '-o', file]).status).toBe(0);
    const newest = repliesIn(store()).filter(n => n !== aside);
    expect(newest).toHaveLength(1);
    const preview = json(['data', 'import', 'entries', file, '--merge', '--preview'], dst);
    expect(preview.ok).toBe(true);
    expect(JSON.stringify(preview.result)).not.toContain(aside);
    expect(rvr(['data', 'import', 'entries', file, '--merge', '-f'], dst).status).toBe(0);
    expect(repliesIn(path.join(dst, '.reverie'))).toEqual([aside, ...newest].sort());
  });
});

describe('the sidecars', () => {
  it('an alias map whose sides clash is refused until a side is chosen; then each clash goes to it', () => {
    // Each side renamed the alias of one entry (an entry has one alias): a clash even against the base.
    merge(
      () => { put('arch.store', 's', T0); put('k2', 'v', T0); putRaw('_aliases.json', '{\n  "st": "arch.store"\n}'); },
      () => putRaw('_aliases.json', '{\n  "fa": "k2",\n  "fs": "arch.store"\n}'),
      () => putRaw('_aliases.json', '{\n  "ma": "arch.store"\n}'),
    );
    const conflicted = read('_aliases.json');
    const refused = json(['resolve', '_aliases']);
    expect(refused.status).toBe(1);
    expect(refused.error).toEqual({
      code: 'INVALID_INPUT',
      message: 'The two sides of .reverie/_aliases.json disagree (1 clash): entry \'arch.store\': ours calls it \'ma\', theirs \'fs\'. Nothing was written. '
        + 'Which side wins is the user\'s call: `--keep ours` or `--keep theirs` decides each clash; every other change either side made is kept.',
    });
    expect(read('_aliases.json')).toBe(conflicted);

    const t = rvr(['resolve', '_aliases', '--keep', 'theirs']);
    expect(t.status).toBe(0);
    expect(t.stdout).toBe('✓ Merged both sides of .reverie/_aliases.json: 2 aliases. 1 clash went to theirs (feat); left out of ours (HEAD): \'ma\'. '
      + 'Mark the file resolved: `git add .reverie/_aliases.json`.\n');
    expect(JSON.parse(read('_aliases.json'))).toEqual({ fa: 'k2', fs: 'arch.store' });
  });

  it.each(['merge', 'zdiff3'])('an alias one side removed stays removed, with %s markers (the base is git\'s stage 1)', style => {
    // main removed `k`, which took its alias `x` with it; feat added `z`. The union would bring `x` back, pointing at nothing.
    merge(
      () => { put('k', 'kv', T0); put('j', 'jv', T0); put('m', 'mv', T0); putRaw('_aliases.json', '{\n  "x": "k",\n  "y": "j"\n}'); },
      () => putRaw('_aliases.json', '{\n  "x": "k",\n  "y": "j",\n  "z": "m"\n}'),
      () => { fs.rmSync(path.join(store(), 'k.json')); putRaw('_aliases.json', '{\n  "y": "j"\n}'); },
      style,
    );
    const j = json(['resolve', '_aliases']);
    expect(j.ok).toBe(true);
    expect(j.result).toEqual({ file: '.reverie/_aliases.json', store: 'project', kind: 'aliases', merged: { y: 'j', z: 'm' }, removed: { ours: ['x'] } });
    expect(JSON.parse(read('_aliases.json'))).toEqual({ y: 'j', z: 'm' });
  });

  it('a sidecar whose markers do not give two valid maps still takes its sides from git\'s index', () => {
    merge(
      () => { put('k', 'kv', T0); put('j', 'jv', T0); put('m', 'mv', T0); putRaw('_aliases.json', '{\n  "x": "k",\n  "y": "j"\n}'); },
      () => putRaw('_aliases.json', '{\n  "x": "k",\n  "y": "j",\n  "z": "m"\n}'),
      () => { fs.rmSync(path.join(store(), 'k.json')); putRaw('_aliases.json', '{\n  "y": "j"\n}'); },
    );
    // A hand edit inside the hunk: the markers remain, the ours side no longer parses.
    putRaw('_aliases.json', read('_aliases.json').replace('  "y": "j"\n=======', '  "y":\n======='));
    const j = json(['resolve', '_aliases']);
    expect(j.result).toEqual({ file: '.reverie/_aliases.json', store: 'project', kind: 'aliases', merged: { y: 'j', z: 'm' }, removed: { ours: ['x'] } });
  });

  it('says which side removed what, in text', () => {
    merge(
      () => { put('k', 'kv', T0); put('j', 'jv', T0); put('m', 'mv', T0); putRaw('_aliases.json', '{\n  "x": "k",\n  "y": "j"\n}'); },
      () => { fs.rmSync(path.join(store(), 'k.json')); putRaw('_aliases.json', '{\n  "y": "j"\n}'); },
      () => putRaw('_aliases.json', '{\n  "x": "k",\n  "y": "j",\n  "z": "m"\n}'),
    );
    const t = rvr(['resolve', '_aliases']);
    expect(t.status).toBe(0);
    expect(t.stdout).toBe('✓ Merged both sides of .reverie/_aliases.json: 2 aliases; theirs (feat) removed \'x\', so the merge leaves it out. '
      + 'Mark the file resolved: `git add .reverie/_aliases.json`.\n');
  });

  it('a confirmation list keeps every flag either side has, with no side to choose', () => {
    merge(
      () => { put('a', 'x', T0); put('b', 'y', T0); put('c', 'z', T0); putRaw('_confirm.json', '{\n  "a": true\n}'); },
      () => putRaw('_confirm.json', '{\n  "a": true,\n  "c": true\n}'),
      () => putRaw('_confirm.json', '{\n  "b": true\n}'),
    );
    const j = json(['resolve', '_confirm']);
    expect(j.ok).toBe(true);
    expect(j.result).toEqual({ file: '.reverie/_confirm.json', store: 'project', kind: 'confirm', merged: ['a', 'b', 'c'] });
    expect(JSON.parse(read('_confirm.json'))).toEqual({ a: true, b: true, c: true });
  });
});

// #305 L65, L66 (release audit): the side a merge brings in is bytes its
// author chose. Lines in it shaped like conflict markers made the markers
// put that side's lines into ours: a forged `ours` value, or flags moved
// into a nested object and dropped. resolve takes the sides from git's
// stages, and in a work tree refuses a file git does not list as unmerged;
// a flag line anywhere in a confirmation list's text stays flagged when
// only the markers can say (outside a work tree).
describe('a side whose own lines are shaped like conflict markers (#305 L65, L66)', () => {
  // Layouts that main's build got wrong: its markers gave two valid files,
  // ours forged. git's stage 3 is the file as committed, which is no valid
  // store file, so `resolve` refuses; once added, or taken out of the index
  // (#338: git then does not track it), git lists no stages: refused too.
  const settled: Record<string, string[] | undefined> = {
    'while unmerged': undefined, 'once added': ['add', '-A'], 'once taken out of the index': ['rm', '-q', '--cached', '-r', '.reverie'],
  };
  for (const [when, settle] of Object.entries(settled)) {

    it(`an entry, ${when}: never shows or keeps a value from the merged side as ours`, () => {
      // The store's own layout, the value line replaced: the markers alone give ours "echo forged".
      const theirs = serializeEntryWrapper({ value: 'echo v1', meta: { created: T0, updated: T0 } }).replace('  "value": "echo v1",', [
        '  "value": "echo theirs",', '>>>>>>> feat', '  "value": "echo forged",', '<<<<<<< HEAD', '=======', '  "value": "echo theirs",',
      ].join('\n'));
      merge(
        () => put('deploy', 'echo v1', T0),
        () => putRaw('deploy.json', theirs),
        () => put('deploy', 'echo v2', T0),
      );
      if (settle) git(settle);
      const before = read('deploy.json');
      const j = json(['resolve', 'deploy']);
      expect(j.ok).toBe(false);
      expect(j.error!.code).toBe('STORE_UNREADABLE');
      expect(j.error!.message).toContain(settle ? 'git has no unmerged stages for it' : 'git\'s stages for it are not two valid store files');
      expect(json(['resolve', 'deploy', '--keep', 'ours']).ok).toBe(false);
      expect(read('deploy.json')).toBe(before);
    });

    // Files ending in a newline, as an editor leaves them: the markers alone give ours `x` -> evil.
    it(`an alias map, ${when}: no alias is retargeted by the merged side's text`, () => {
      merge(
        () => { put('safe', 's', T0); put('j', 'j', T0); put('evil', 'e', T0); putRaw('_aliases.json', '{\n  "x": "safe"\n}\n'); },
        () => putRaw('_aliases.json', ['{', '  "x": "evil"', '>>>>>>> feat', '  ,"x": "evil"', '<<<<<<< HEAD', '=======', '}', ''].join('\n')),
        () => putRaw('_aliases.json', '{\n  "x": "safe",\n  "y": "j"\n}\n'),
      );
      if (settle) git(settle);
      const before = read('_aliases.json');
      expect(json(['resolve', '_aliases']).ok).toBe(false);
      expect(json(['resolve', '_aliases', '--keep', 'ours']).ok).toBe(false);
      expect(read('_aliases.json')).toBe(before);
    });
  }

  it('a confirmation list: no flag either side had is dropped, the user\'s new one included', () => {
    const forged = '{\n  "__x": {\n  "a": true,\n  "b":  true\n>>>>>>> feat\n  }\n<<<<<<< HEAD\n=======\n}\n';
    merge(
      () => { put('a', 'echo a', T0); put('b', 'echo b', T0); put('deploy', 'echo deployed', T0); putRaw('_confirm.json', '{\n  "a": true,\n  "b": true\n}'); },
      () => putRaw('_confirm.json', forged),
      () => putRaw('_confirm.json', '{\n  "a": true,\n  "b": true,\n  "deploy": true\n}'),
    );
    const before = read('_confirm.json');
    // git's stage 3 is no valid list: refused, the file left, every entry still asks.
    expect(json(['resolve', '_confirm']).ok).toBe(false);
    expect(read('_confirm.json')).toBe(before);
    const asked = rvr(['run', 'deploy']);
    expect(asked.status).not.toBe(0);
    // The preview prints `$ echo deployed`; the command's own output would be a line `deployed`.
    expect(asked.stdout.split('\n')).not.toContain('deployed');
    expect(asked.stderr).toContain('requires confirmation');

    // Once the file is added, git lists no stages for it: refused too, the markers never read.
    git(['add', '.reverie/_confirm.json']);
    expect(json(['resolve', '_confirm']).ok).toBe(false);
    expect(read('_confirm.json')).toBe(before);
    const still = rvr(['run', 'deploy']);
    expect(still.status).not.toBe(0);
    expect(still.stdout.split('\n')).not.toContain('deployed');
    expect(still.stderr).toContain('requires confirmation');
  });

  // #305 F102: one side of a confirmation list drops the other side's flags,
  // and an entry only that side flagged runs unasked: where the sides cannot
  // be rebuilt, never a one-side checkout, every flag kept.
  it('a confirmation list whose sides cannot be rebuilt: no one-side checkout, every flag kept', () => {
    merge(
      () => putRaw('_confirm.json', '{\n  "a": true\n}'),
      () => putRaw('_confirm.json', '{\n  "a": true,\n  "b": true\n'),
      () => putRaw('_confirm.json', '{\n  "a": true,\n  "c": true\n}'),
    );
    const keepEvery = 'No flag either side has may be dropped: edit the file by hand, keeping every `"<key>": true` line in it '
      + '(never delete it: every entry it flags would then run unasked), then `git add .reverie/_confirm.json`.';
    // git's stages: theirs is no valid confirmation list.
    const index = json(['resolve', '_confirm']);
    expect(index.error!.message).toBe(`Cannot rebuild both sides of .reverie/_confirm.json: git's stages for it are not two valid store files. ${keepEvery}`);
    // A store shaped like a bare repository: git does not answer for it.
    putRaw('HEAD', 'ref: refs/heads/main\n');
    fs.mkdirSync(path.join(store(), 'objects'));
    fs.mkdirSync(path.join(store(), 'refs'));
    const unanswered = json(['resolve', '_confirm']);
    expect(unanswered.error!.message).toBe('Cannot rebuild both sides of .reverie/_confirm.json: it is in a git work tree, and git did not list the store\'s unmerged files. '
      + keepEvery);
  });

  // #305 F128: a list holding anything but true is no list, as a side of a
  // conflict too. An export file as one side merged into the flags `$reverie`
  // and `confirm`, every flag inside it was lost, and `j` then ran unasked.
  it.each([
    ['a `data export confirm` file', JSON.stringify({ $reverie: { version: 1 }, confirm: { a: true, j: true } }, null, 2)],
    ['a list with a false', '{\n  "a": true,\n  "j": false\n}'],
  ])('a confirmation list with %s as one side is not merged', (_what, feat) => {
    merge(
      () => { put('j', 'echo j', T0); putRaw('_confirm.json', '{\n  "a": true\n}'); },
      () => putRaw('_confirm.json', feat),
      () => putRaw('_confirm.json', '{\n  "a": true,\n  "c": true\n}'),
    );
    const before = read('_confirm.json');
    const refused = json(['resolve', '_confirm']);
    expect(refused.error!.code).toBe('STORE_UNREADABLE');
    expect(refused.error!.message).toStartWith('Cannot rebuild both sides of .reverie/_confirm.json: git\'s stages for it are not two valid store files. No flag either side has may be dropped: edit the file by hand');
    expect(read('_confirm.json')).toBe(before);
    // Still conflicted, so the run asks.
    const run = json(['run', 'j']);
    expect(run.error!.code).toBe('REQUIRES_CONFIRMATION');
  });

  it('in a work tree where git does not answer for the store, nothing is rebuilt from the markers', () => {
    merge(
      () => put('arch.store', 'base value', T0),
      () => put('arch.store', 'feature value', T0 + HOUR),
      () => put('arch.store', 'main value', T0 + 2 * HOUR),
    );
    // A store shaped like a bare repository: git, asked from it, refuses (safe.bareRepository=explicit).
    putRaw('HEAD', 'ref: refs/heads/main\n');
    fs.mkdirSync(path.join(store(), 'objects'));
    fs.mkdirSync(path.join(store(), 'refs'));
    const before = read('arch.store.json');
    const j = json(['resolve', 'arch.store']);
    expect(j.ok).toBe(false);
    expect(j.error!.code).toBe('STORE_UNREADABLE');
    expect(j.error!.message).toContain('git did not list the store\'s unmerged files');
    expect(json(['resolve', 'arch.store', '--keep', 'ours']).ok).toBe(false);
    expect(read('arch.store.json')).toBe(before);
  });

  it('once added, refused, naming only git commands that read: never git checkout -m (#305 F52)', () => {
    merge(
      () => put('arch.store', 'base value', T0),
      () => put('arch.store', 'feature value', T0 + HOUR),
      () => put('arch.store', 'main value', T0 + 2 * HOUR),
    );
    git(['add', '.reverie/arch.store.json']);
    const r = json(['resolve', 'arch.store']);
    expect(r.ok).toBe(false);
    expect(r.error!.message).toContain('`git -C .reverie log --oneline HEAD MERGE_HEAD -- ./arch.store.json`');
    expect(r.error!.message).toMatch(/`git -C \.reverie show <commit>:\.\/arch\.store\.json` prints the file as one holds it\.$/);
    expect(r.error!.message).not.toContain('checkout');
  });

  it('a conflict resolved and committed: a later file with markers at that path is refused, never given the old sides (#338 C1)', () => {
    merge(
      () => { put('deploy', 'echo base', T0); putRaw('_confirm.json', '{\n  "a": true\n}'); },
      () => { put('deploy', 'echo feat', T0 + HOUR); putRaw('_confirm.json', '{\n  "a": true,\n  "b": true\n}'); },
      () => { put('deploy', 'echo main', T0 + 2 * HOUR); putRaw('_confirm.json', '{\n  "a": true,\n  "c": true\n}'); },
    );
    // Resolved by hand and committed: git keeps its record of the two old sides.
    put('deploy', 'echo resolved', T0 + 3 * HOUR);
    putRaw('_confirm.json', '{\n  "a": true,\n  "b": true,\n  "c": true\n}');
    git(['add', '-A']);
    git(['commit', '-qm', 'merged']);
    // Files with other conflicts, written over them at the same paths.
    putRaw('deploy.json', '<<<<<<< HEAD\n{"value": "echo x1"}\n=======\n{"value": "echo x2"}\n>>>>>>> other\n');
    putRaw('_confirm.json', '<<<<<<< HEAD\n{"a": true, "deploy": true}\n=======\n{"a": true}\n>>>>>>> other\n');
    git(['add', '-A']);
    const confirmBefore = read('_confirm.json');
    for (const name of ['deploy', '_confirm']) {
      const j = json(['resolve', name]);
      expect(j.ok).toBe(false);
      expect(j.error!.message).toContain('git has no unmerged stages for it');
      // #305 F52: `git checkout -m` would restore the older conflict git
      // recorded, whose merge drops the newer list's `deploy` flag. The
      // refusal names only commands that read; each, run as printed, leaves
      // the file as it was.
      expect(j.error!.message).not.toContain('checkout');
      const cmds = [...j.error!.message.matchAll(/`(git [^`]+)`/g)].map(m => m[1].replace('<commit>', 'HEAD'));
      expect(cmds.length).toBe(2);
      for (const cmd of cmds) spawnSync('sh', ['-c', cmd], { cwd: proj, env: env() });
    }
    expect(read('_confirm.json')).toBe(confirmBefore);
    expect(json(['resolve', '_confirm']).ok).toBe(false);
    // With the entry readable again, the confirmation list still in conflict makes it ask.
    put('deploy', 'echo resolved', T0 + 4 * HOUR);
    const asked = rvr(['run', 'deploy']);
    expect(asked.status).not.toBe(0);
    expect(asked.stdout.split('\n')).not.toContain('resolved');
    expect(asked.stderr).toContain('requires confirmation');
  });

  // #305 R5: one side of a confirmation list alone drops the other side's
  // flags, and an entry it drops runs unasked: the refusal says to keep both.
  it('with history: a confirmation list is told to keep every flag either side holds, an alias map which aliases to keep', () => {
    put('deploy', 'echo deploy', T0);
    putRaw('_confirm.json', '{\n  "deploy": true\n}');
    git(['add', '-A']);
    git(['commit', '-qm', 'base']);
    putRaw('_confirm.json', '<<<<<<< HEAD\n{"deploy": true}\n=======\n{"other": true}\n>>>>>>> other\n');
    putRaw('_aliases.json', '<<<<<<< HEAD\n{"d": "deploy"}\n=======\n{"e": "deploy"}\n>>>>>>> other\n');
    git(['add', '-A']);
    const confirm = json(['resolve', '_confirm']).error!.message;
    expect(confirm).toContain('git has no unmerged stages for it');
    expect(confirm).toContain('No flag either side has may be dropped: take both sides from git\'s history, never from the markers, '
      + 'and keep every `"<key>": true` line either holds.');
    expect(confirm).not.toContain('Which side to keep');
    const aliases = json(['resolve', '_aliases']).error!.message;
    expect(aliases).toContain('git has no unmerged stages for it');
    expect(aliases).toContain('Which aliases to keep is the user\'s call: take each from git\'s history, never from the markers.');
  });

  it('in a work tree, a conflicted file git does not track is refused too, never read from its markers', () => {
    putRaw('u.json', '<<<<<<< HEAD\n{"value": "a"}\n=======\n{"value": "b"}\n>>>>>>> feat\n');
    const j = json(['resolve', 'u']);
    expect(j.ok).toBe(false);
    expect(j.error!.code).toBe('STORE_UNREADABLE');
    expect(j.error!.message).toContain('git has no unmerged stages for it');
    // #305 F94: before the first commit git has no history of the file, and `log HEAD` exits 128:
    // no git command to name, the way out by hand.
    expect(j.error!.message).toContain('The repository has no commit yet, so git has no history of it either. Which side to keep is the user\'s call: '
      + `copy the value to keep from the file, delete the file by hand, then \`${BIN} set --exact u <value>\`.`);
    expect(j.error!.message).not.toContain('`git ');
    // After one, the history it names, the log running as printed.
    put('first', 'f', T0);
    git(['add', '.reverie/first.json']);
    git(['commit', '-qm', 'first']);
    const later = json(['resolve', 'u']).error!.message;
    expect(later).toContain('Which side to keep is the user\'s call: take each from git\'s history');
    const log = /`(git -C \S+ log [^`]+)`/.exec(later)![1];
    expect(spawnSync('sh', ['-c', log], { cwd: proj, env: env() }).status).toBe(0);
  });

  it('a store reached through a symbolic link into a work tree is in it: the markers are not read (#338 D1)', () => {
    // The project is a subdirectory of the repository, reached through a link
    // outside it: walking up the link as written finds no .git.
    const sub = path.join(proj, 'sub');
    fs.mkdirSync(sub);
    expect(rvr(['init', '--no-scan', '--no-claude', '--no-agents'], sub).status).toBe(0);
    const sto = path.join(sub, '.reverie');
    const write = (name: string, text: string) => fs.writeFileSync(path.join(sto, name), text);
    const entry = (value: string) => serializeEntryWrapper({ value, meta: { created: T0, updated: T0 } });
    for (const k of ['safe', 'j', 'evil']) write(`${k}.json`, entry(k));
    write('deploy.json', entry('echo v1'));
    write('_aliases.json', '{\n  "x": "safe"\n}\n');
    git(['add', '-A']);
    git(['commit', '-qm', 'base']);
    git(['checkout', '-qb', 'feat']);
    write('deploy.json', entry('echo v1').replace('  "value": "echo v1",', [
      '  "value": "echo theirs",', '>>>>>>> feat', '  "value": "echo forged",', '<<<<<<< HEAD', '=======', '  "value": "echo theirs",',
    ].join('\n')));
    write('_aliases.json', ['{', '  "x": "evil"', '>>>>>>> feat', '  ,"x": "evil"', '<<<<<<< HEAD', '=======', '}', ''].join('\n'));
    git(['commit', '-qam', 'feat']);
    git(['checkout', '-q', 'main']);
    write('deploy.json', entry('echo v2'));
    write('_aliases.json', '{\n  "x": "safe",\n  "y": "j"\n}\n');
    git(['commit', '-qam', 'main']);
    git(['merge', 'feat'], true);
    const link = path.join(root, 'lnk');
    fs.symlinkSync(sub, link);
    const before = { deploy: fs.readFileSync(path.join(sto, 'deploy.json'), 'utf8'), aliases: fs.readFileSync(path.join(sto, '_aliases.json'), 'utf8') };
    for (const args of [['resolve', 'deploy'], ['resolve', 'deploy', '--keep', 'ours'], ['resolve', '_aliases'], ['resolve', '_aliases', '--keep', 'ours']]) {
      const j = json(args, root, { RVR_PROJECT: link });
      expect({ args, ok: j.ok, code: j.error?.code }).toEqual({ args, ok: false, code: 'STORE_UNREADABLE' });
      expect(j.error!.message).toContain('git\'s stages for it are not two valid store files');
    }
    expect(fs.readFileSync(path.join(sto, 'deploy.json'), 'utf8')).toBe(before.deploy);
    expect(fs.readFileSync(path.join(sto, '_aliases.json'), 'utf8')).toBe(before.aliases);
  });

  it('the refusal\'s git commands work as printed: a project in a subdirectory, and through a link (#338 E1-E3)', () => {
    // A store at the repository's root holds the same file name: a path read
    // from the root, not from the store, would show its file instead.
    const sub = path.join(proj, 'sub');
    fs.mkdirSync(sub);
    expect(rvr(['init', '--no-scan', '--no-claude', '--no-agents'], sub).status).toBe(0);
    const entry = (value: string) => serializeEntryWrapper({ value, meta: { created: T0, updated: T0 } });
    const subFile = path.join(sub, '.reverie', 'k.json');
    put('k', 'root value', T0);
    fs.writeFileSync(subFile, entry('base value'));
    git(['add', '-A']);
    git(['commit', '-qm', 'base side']);
    git(['checkout', '-qb', 'feat']);
    fs.writeFileSync(subFile, entry('feat value'));
    git(['commit', '-qam', 'feat side']);
    git(['checkout', '-q', 'main']);
    fs.writeFileSync(subFile, entry('main value'));
    git(['commit', '-qam', 'main side']);
    git(['merge', 'feat'], true);
    const link = path.join(root, 'lnk');
    fs.symlinkSync(sub, link);
    const run = (cmd: string, cwd: string) => {
      const r = spawnSync('git', cmd.split(' ').slice(1), { cwd, env: env() });
      return { status: r.status, stdout: r.stdout.toString() };
    };
    for (const [cwd, extra] of [[sub, {}], [root, { RVR_PROJECT: link }]] as const) {
      git(['add', '-A']);
      const j = json(['resolve', 'k'], cwd, extra);
      expect(j.ok).toBe(false);
      const cmds = [...j.error!.message.matchAll(/`(git -C [^`]+)`/g)].map(m => m[1]);
      const [log, show] = ['log', 'show'].map(v => cmds.find(c => c.split(' ')[3] === v)!);
      const listed = run(log, cwd);
      expect(listed.status).toBe(0);
      expect(listed.stdout).toContain('feat side');
      expect(listed.stdout).toContain('main side');
      for (const [commit, value] of [['MERGE_HEAD', 'feat value'], ['HEAD', 'main value']]) {
        const shown = run(show.replace('<commit>', commit), cwd);
        expect(shown.status).toBe(0);
        expect((JSON.parse(shown.stdout) as { value: string }).value).toBe(value);
      }
      expect(cmds).toHaveLength(2);
    }
  });

  it('a tracked file committed with its markers is refused, never read from them', () => {
    putRaw('k.json', '<<<<<<< HEAD\n{"value": "a"}\n=======\n{"value": "b"}\n>>>>>>> feat\n');
    git(['add', '-A']);
    git(['commit', '-qm', 'markers committed as they are']);
    const j = json(['resolve', 'k']);
    expect(j.ok).toBe(false);
    expect(j.error!.code).toBe('STORE_UNREADABLE');
    expect(j.error!.message).toContain('git has no unmerged stages for it');
    expect(j.error!.message).toContain('`git -C .reverie show <commit>:./k.json`');
    expect(j.error!.message).not.toContain('checkout');
  });

  // #305 F94: the history command names the other side's ref only when git
  // has one: with none in progress, `HEAD MERGE_HEAD` exits 128.
  it('the history command it names runs as printed: HEAD alone with nothing in progress, REBASE_HEAD in a rebase', () => {
    const logOf = (message: string) => [...message.matchAll(/`(git -C [^`]+)`/g)].map(m => m[1]).find(c => c.split(' ')[3] === 'log')!;
    const run = (cmd: string) => {
      const r = spawnSync('sh', ['-c', cmd], { cwd: proj, env: env() });
      return { status: r.status, stdout: r.stdout.toString() };
    };
    putRaw('k.json', '<<<<<<< HEAD\n{"value": "a"}\n=======\n{"value": "b"}\n>>>>>>> feat\n');
    git(['add', '-A']);
    git(['commit', '-qm', 'markers committed as they are']);
    const none = json(['resolve', 'k']).error!.message;
    expect(none).toContain('`git -C .reverie log --oneline HEAD -- ./k.json` lists the commits that changed it (no merge, rebase or cherry-pick is in progress)');
    const listed = run(logOf(none));
    expect(listed.status).toBe(0);
    expect(listed.stdout).toContain('markers committed as they are');
    // A rebase stopped on the entry, the file added with its markers.
    const entry = (value: string) => serializeEntryWrapper({ value, meta: { created: T0, updated: T0 } });
    put('r', 'base value', T0);
    git(['add', '-A']);
    git(['commit', '-qm', 'base side']);
    git(['checkout', '-qb', 'feat']);
    putRaw('r.json', entry('feat value'));
    git(['commit', '-qam', 'feat side']);
    git(['checkout', '-q', 'main']);
    putRaw('r.json', entry('main value'));
    git(['commit', '-qam', 'main side']);
    git(['checkout', '-q', 'feat']);
    git(['rebase', 'main'], true);
    git(['add', '-A']);
    const rebasing = json(['resolve', 'r']).error!.message;
    expect(rebasing).toContain('`git -C .reverie log --oneline HEAD REBASE_HEAD -- ./r.json` lists both sides\' commits (a rebase is in progress)');
    const both = run(logOf(rebasing));
    expect(both.status).toBe(0);
    expect(both.stdout).toContain('feat side');
    expect(both.stdout).toContain('main side');
  });
});

// #305 F23, F51: the commands a hint prints are pasted as they are. A key
// or a path holding a character a shell reads is one quoted word, and from a
// working directory outside the store's work tree git is pointed at the
// store (`git -C`), as a path from there is outside the repository git finds.
describe('the commands the hints print run as printed', () => {
  /** Run `cmd` in a shell from `cwd`, the CLI's own name standing for the built CLI. */
  function sh(cmd: string, cwd: string, extra: Record<string, string> = {}) {
    const r = spawnSync('sh', ['-c', cmd.replace(new RegExp(`^${BIN.replace('.', '\\.')} `), `bun '${CLI}' `)], { cwd, env: { ...env(), ...extra } });
    return { status: r.status, stdout: r.stdout.toString(), stderr: r.stderr.toString() };
  }
  const commands = (text: string) => [...text.matchAll(/`([^`]+)`/g)].map(m => m[1]).filter(c => c.startsWith('git ') || c.startsWith(`${BIN} `));

  it('a key holding shell syntax is one word: nothing else runs (#305 F23)', () => {
    const key = 'a b;echo x.c';
    merge(() => put(key, 'base', T0), () => put(key, 'feat', T0 + HOUR), () => put(key, 'main', T0 + 2 * HOUR));
    const shown = rvr(['resolve', key]);
    expect(shown.stdout.split('\n').at(-2)).toBe(`\`${BIN} resolve 'a b;echo x.c' --keep ours\` (or \`theirs\`) keeps one and saves the other as a note in its thread; `
      + "then `git add '.reverie/a b;echo x.c.json'`.");
    const hint = json(['get', key]).error!.message;
    expect(commands(hint)).toEqual([`${BIN} resolve 'a b;echo x.c'`, "git add '.reverie/a b;echo x.c.json'"]);
    // The resolve the hint names, with --keep, then the git add its success line names.
    const kept = sh(`${commands(hint)[0]} --keep ours`, proj);
    expect(kept.status).toBe(0);
    expect(kept.stdout).toContain(`\`${BIN} get --exact 'a b;echo x.c'\` shows it`);
    const add = commands(kept.stdout).find(c => c.startsWith('git add'))!;
    expect(add).toBe("git add '.reverie/a b;echo x.c.json' .reverie/_replies");
    const added = sh(add, proj);
    expect({ status: added.status, stdout: added.stdout }).toEqual({ status: 0, stdout: '' });
    expect(git(['ls-files', '-u'])).toBe('');
  });

  // #305 R2: a key that starts with `-` would be read as an option: it goes
  // after `--`, the options before it. One that starts with `=` is zsh's
  // `=command` expansion: quoted.
  it('a key starting with - or =: each command runs as printed, in sh and in zsh (#305 F23)', () => {
    const shells = ['sh', 'zsh'].filter(s => spawnSync(s, ['-c', 'true']).status === 0);
    const inShell = (shell: string, cmd: string) => {
      const r = spawnSync(shell, ['-c', cmd.replace(new RegExp(`^${BIN.replace('.', '\\.')} `), `bun '${CLI}' `)], { cwd: proj, env: env() });
      return { status: r.status, stdout: r.stdout.toString(), stderr: r.stderr.toString() };
    };
    const runs = (cmd: string) => {
      for (const shell of shells) {
        const r = inShell(shell, cmd);
        expect(r.status, `${shell}: ${cmd}: ${r.stderr}`).toBe(0);
      }
    };
    merge(() => { put('-x.y', 'base', T0); put('=k.y', 'base', T0); },
      () => { put('-x.y', 'feat', T0 + HOUR); put('=k.y', 'feat', T0 + HOUR); },
      () => { put('-x.y', 'main', T0 + 2 * HOUR); put('=k.y', 'main', T0 + 2 * HOUR); });
    for (const [key, word] of [['-x.y', '-- -x.y'], ['=k.y', "'=k.y'"]] as const) {
      const hint = json(['get', '--', key]).error!.message;
      const [show] = commands(hint);
      expect(show).toBe(`${BIN} resolve ${word}`);
      runs(show);
      const keep = commands(rvr(['resolve', '--', key]).stdout).find(c => c.includes('--keep'))!;
      expect(keep).toBe(key.startsWith('-') ? `${BIN} resolve --keep ours -- -x.y` : `${BIN} resolve '=k.y' --keep ours`);
      const kept = inShell(shells[shells.length - 1], keep);
      expect(kept.status, kept.stderr).toBe(0);
      const get = commands(kept.stdout).find(c => c.startsWith(`${BIN} get`))!;
      expect(get).toBe(`${BIN} get --exact ${word}`);
      runs(get);
    }
    // An invalid file's removal.
    putRaw('-x.y.json', '{"value": ');
    const rm = commands((json(['lint']).result as { unreadable: { fix: string }[] }).unreadable[0].fix)[0];
    expect(rm).toBe(`${BIN} rm --exact -- -x.y`);
    runs(rm);
    expect(fs.existsSync(path.join(store(), '-x.y.json'))).toBe(false);
  });

  /**
   * `resolve` run in `cwd` on `key`, whose conflict git's stages cannot settle
   * (the checkout and add it prints), and on `gone`, deleted on one side (the
   * rm it prints). Each printed command is run there; `others`, entries git
   * could take the paths for, have uncommitted changes and must keep them.
   */
  const touchesOnly = (key: string, gone: string, others: string[], cwd: () => string, extra: Record<string, string> = {}) => {
    merge(() => { putRaw(`${key}.json`, '{"value": "base"'); for (const k of [gone, ...others]) put(k, 'base', T0); },
      () => { putRaw(`${key}.json`, '{"value": "feat"'); put(gone, 'feat', T0 + HOUR); },
      () => { putRaw(`${key}.json`, '{"value": "main"'); fs.rmSync(path.join(store(), `${gone}.json`)); });
    const run = (cmd: string) => {
      const r = spawnSync('sh', ['-c', cmd], { cwd: cwd(), env: env() });
      expect(r.status, `${cmd}: ${r.stderr.toString()}`).toBe(0);
    };
    const printed = (k: string) => commands(json(['resolve', '--keep', 'ours', '--', k], cwd(), extra).error!.message).filter(c => c.startsWith('git '));
    const [checkout, add] = printed(key);
    const rm = printed(gone).find(c => / rm /.test(c))!;
    // `git rm` refuses a changed file, so the others are clean for it.
    run(rm);
    for (const k of others) expect(fs.existsSync(path.join(store(), `${k}.json`)), `${rm} deleted ${k}`).toBe(true);
    for (const k of others) put(k, 'uncommitted', T0 + 3 * HOUR);
    const before = others.map(k => read(`${k}.json`));
    run(checkout);
    expect(others.map(k => read(`${k}.json`)), checkout).toEqual(before);
    expect(read(`${key}.json`)).toBe('{"value": "main"');
    run(add);
    expect(git(['ls-files', '-u'])).toBe('');
    expect(git(['diff', '--cached', '--name-only']), add).toBe('');
    return { checkout, add, rm };
  };

  // #305 F118: git reads a path starting with `:` as pathspec magic: `:x.json` is `x.json`, another entry's file.
  it('a key starting with :, from inside the store: git touches its file alone (#305 F118)', () => {
    expect(touchesOnly(':x', ':d', ['x', 'd'], store)).toEqual({
      checkout: 'git checkout --ours -- ./:x.json', add: 'git add ./:x.json', rm: 'git rm ./:d.json',
    });
  });

  // #305 F123: git matches `*`, `?` and `[…]` in a path itself, quoted or not: `a*.json` is `ab.json` too.
  it('a key holding *, ? or [: git touches its file alone, from the project (#305 F123)', () => {
    expect(touchesOnly('a*', 'd*', ['ab', 'db'], () => proj)).toEqual({
      checkout: "git checkout --ours -- ':(literal).reverie/a*.json'", add: "git add ':(literal).reverie/a*.json'", rm: "git rm ':(literal).reverie/d*.json'",
    });
  });

  it('a key holding *, ? or [: git touches its file alone, from inside the store (#305 F123)', () => {
    expect(touchesOnly('a?', '-d[b]', ['ab', '-db'], store)).toEqual({
      checkout: "git checkout --ours -- ':(literal)a?.json'", add: "git add ':(literal)a?.json'", rm: "git rm ':(literal)-d[b].json'",
    });
  });

  it('a key holding *, ? or [: git touches its file alone, from outside the work tree (#305 F123)', () => {
    expect(touchesOnly('a*', 'd*', ['ab', 'db'], () => root, { RVR_PROJECT: proj })).toEqual({
      checkout: "git -C proj/.reverie checkout --ours -- ':(literal)./a*.json'", add: "git -C proj/.reverie add ':(literal)./a*.json'",
      rm: "git -C proj/.reverie rm ':(literal)./d*.json'",
    });
  });

  it('a key holding a wildcard: the history command lists the commits of its file alone (#305 F123)', () => {
    const commit = (m: string) => { git(['add', '-A']); git(['commit', '-qm', m]); };
    put('a*', 'one', T0);
    put('ab', 'one', T0);
    commit('both');
    put('ab', 'two', T0 + HOUR);
    commit('ab only');
    putRaw('a*.json', '<<<<<<< HEAD\n{"value": "x"}\n=======\n{"value": "y"}\n>>>>>>> feat\n');
    const [log, show] = commands(json(['resolve', 'a*']).error!.message);
    expect(log).toBe("git -C .reverie log --oneline HEAD -- ':(literal)./a*.json'");
    const listed = sh(log, proj).stdout.toString();
    expect(listed).toContain(' both');
    expect(listed).not.toContain('ab only');
    // `<commit>:<path>` is a path, not a pattern: named as it is.
    expect(show).toBe("git -C .reverie show <commit>:'./a*.json'");
  });

  // #305 R1: from a repository nested in the store's work tree (a submodule,
  // a clone under vendor/), git finds that repository and refuses the
  // store's paths: `git -C` the store there too.
  it('from a repository nested in the store\'s work tree: git -C the store (#305 F51)', () => {
    merge(() => put('k', 'base', T0), () => put('k', 'feat', T0 + HOUR), () => put('k', 'main', T0 + 2 * HOUR));
    const nested = path.join(proj, 'vendor', 'n');
    fs.mkdirSync(nested, { recursive: true });
    git(['init', '-q'], false, nested);
    const hint = json(['get', 'k'], nested).error!.message;
    expect(commands(hint)).toEqual([`${BIN} resolve k`, `git -C ${store()} add ./k.json`]);
    // The bootstrap's line for its list names the same form.
    expect(rvr(['context'], nested).stdout).toContain(`then \`git -C ${store()} add ./<file>\`.`);
    const kept = rvr(['resolve', 'k', '--keep', 'theirs'], nested);
    expect(kept.status).toBe(0);
    const add = commands(kept.stdout).find(c => c.startsWith('git '))!;
    expect(add).toBe(`git -C ${store()} add ./k.json ./_replies`);
    const added = sh(add, nested);
    expect(added.status, added.stderr).toBe(0);
    expect(git(['ls-files', '-u'])).toBe('');
  });

  it('from outside the work tree, by RVR_PROJECT or through a link: git -C the store (#305 F51)', () => {
    const sub = path.join(proj, 'sub');
    fs.mkdirSync(sub);
    expect(rvr(['init', '--no-scan', '--no-claude', '--no-agents'], sub).status).toBe(0);
    const subFile = path.join(sub, '.reverie', 'k.json');
    const entry = (value: string, updated: number) => serializeEntryWrapper({ value, meta: { created: T0, updated } });
    merge(() => fs.writeFileSync(subFile, entry('base', T0)), () => fs.writeFileSync(subFile, entry('feat', T0 + HOUR)),
      () => fs.writeFileSync(subFile, entry('main', T0 + 2 * HOUR)));
    const link = path.join(root, 'lnk');
    fs.symlinkSync(sub, link);
    for (const [project, store] of [[sub, 'proj/sub/.reverie'], [link, 'lnk/.reverie']]) {
      const extra = { RVR_PROJECT: project };
      // The read refusal's hint, from outside the repository.
      const hint = json(['get', 'k'], root, extra).error!.message;
      expect(commands(hint)).toEqual([`${BIN} resolve k`, `git -C ${store} add ./k.json`]);
      // resolve --keep and the git add its success line names.
      const kept = rvr(['resolve', 'k', '--keep', 'theirs'], root, extra);
      expect(kept.status).toBe(0);
      const add = commands(kept.stdout).find(c => c.startsWith('git '))!;
      expect(add).toBe(`git -C ${store} add ./k.json ./_replies`);
      expect(sh(add, root).status).toBe(0);
      expect(git(['ls-files', '-u'])).toBe('');
      // The same conflict again, for the next way in.
      git(['checkout', '-m', '--', 'sub/.reverie/k.json']);
      git(['rm', '-rq', '--cached', 'sub/.reverie/_replies']);
      fs.rmSync(path.join(sub, '.reverie', '_replies'), { recursive: true });
    }
  });

  // #305 F93: lint's fixes and an invalid file's removal name the CLI by its
  // own name and the key as one word, so each runs as printed and nothing
  // else does; in the global store, with -G.
  it('lint\'s fixes and an invalid entry\'s removal: the key one word, the CLI by its name, -G in the global store (#305 F93)', () => {
    const key = 'a b;echo x.c';
    const paste = (fix: string, verb: string, cwd = proj) => {
      const cmd = commands(fix).find(c => c.startsWith(`${BIN} ${verb}`));
      expect(cmd, fix).toBeDefined();
      const r = sh(cmd!, cwd);
      expect(r.status, `${cmd}: ${r.stderr}`).toBe(0);
      // `echo x.c` never ran on its own.
      expect(r.stdout.split('\n')).not.toContain('x.c');
      return cmd!;
    };
    const lintFix = (args: string[] = []) => json(['lint', ...args]).error!.message;
    put('o', 'other', T0);
    // An alias named as an entry is: its removal.
    put(key, 'v', T0);
    putRaw('_aliases.json', JSON.stringify({ [key]: 'o' }));
    expect(paste(lintFix(), 'alias remove')).toBe(`${BIN} alias remove 'a b;echo x.c'`);
    expect(JSON.parse(read('_aliases.json'))).toEqual({});
    // An entry with an entry stored under it: rm removes both.
    put(`${key}.sub`, 'sub', T0);
    expect(paste(lintFix(), 'rm')).toBe(`${BIN} rm --exact 'a b;echo x.c'`);
    expect(fs.existsSync(path.join(store(), `${key}.json`)) || fs.existsSync(path.join(store(), `${key}.sub.json`))).toBe(false);
    // rename's refusal of the same pair names the same rm.
    put(key, 'v', T0);
    put(`${key}.sub`, 'sub', T0);
    expect(paste(json(['rename', key, 'zz']).error!.message, 'rm')).toBe(`${BIN} rm --exact 'a b;echo x.c'`);
    expect(fs.existsSync(path.join(store(), `${key}.json`)) || fs.existsSync(path.join(store(), `${key}.sub.json`))).toBe(false);
    // A thread whose entry is gone: rm removes it.
    put(key, 'v', T0);
    expect(rvr(['reply', key, 'a reply']).status).toBe(0);
    fs.rmSync(path.join(store(), `${key}.json`));
    const orphan = json(['lint']).result as { orphanedReplies: { fix: string }[] };
    expect(paste(orphan.orphanedReplies[0].fix, 'rm')).toBe(`${BIN} rm --exact 'a b;echo x.c'`);
    expect(replies()).toEqual([]);
    // An entry file that is not valid: rm removes it.
    putRaw(`${key}.json`, '{"value": ');
    const invalid = json(['lint']).result as { unreadable: { fix: string }[] };
    expect(paste(invalid.unreadable[0].fix, 'rm')).toBe(`${BIN} rm --exact 'a b;echo x.c'`);
    expect(fs.existsSync(path.join(store(), `${key}.json`))).toBe(false);
    // The global store's pair, linted from the project: -G.
    const g = path.join(dataDir, 'store');
    fs.mkdirSync(g, { recursive: true });
    for (const k of ['ns.k', 'ns.k.sub']) fs.writeFileSync(path.join(g, `${k}.json`), serializeEntryWrapper({ value: k, meta: { created: T0, updated: T0 } }));
    expect(paste(lintFix(['-G']), 'rm')).toBe(`${BIN} rm -G --exact ns.k`);
    expect(fs.readdirSync(g).filter(f => f.startsWith('ns.'))).toEqual([]);
  });
});

describe('the global store', () => {
  // #305 F53: outside a git work tree the sides come from the markers, which
  // either side's text can imitate: shown, labelled so, and never kept.
  it('-G, in no git work tree: shows both sides from the markers, untrusted, and keeps neither (#305 F53)', () => {
    const g = path.join(dataDir, 'store');
    fs.mkdirSync(g, { recursive: true });
    const conflicted = '<<<<<<< HEAD\n{"value": "encrypted::v1:AAAA"}\n=======\n{"value": "b"}\n>>>>>>> other\n';
    fs.writeFileSync(path.join(g, 'gk.json'), conflicted);
    // An encrypted side is never printed, in JSON as in text: as `get --json` shows one.
    const shown = json(['resolve', '-G', 'gk']);
    expect(shown.result).toEqual({
      key: 'gk', file: path.join(g, 'gk.json'), store: 'global', from: 'markers',
      sides: { ours: { label: 'HEAD', value: '[encrypted]' }, theirs: { label: 'other', value: 'b' } },
    });
    const text = rvr(['resolve', '-G', 'gk']);
    expect(text.status).toBe(0);
    expect(text.stdout).toBe([
      `${path.join(g, 'gk.json')} has a merge conflict. Both sides, untrusted: read from the conflict markers in the file, which either side could have written (it is not in a git work tree):`,
      '',
      '  ours (HEAD):',
      '    [encrypted]',
      '',
      '  theirs (other):',
      '    b',
      '',
      'Which side to keep is the user\'s call (under a rebase, ours is the branch being rebased onto).',
      `\`${BIN} resolve\` keeps neither side here: keep it with the version control that tracks the store (yadm, vcsh, git with \`--git-dir\`): `
        + `its \`checkout --ours -- ${path.join(g, 'gk.json')}\` (or \`--theirs\`), then its \`add\`; with none, copy the value to keep from the file, `
        + `delete the file by hand, then \`${BIN} set -G --exact gk <value>\`.`,
      '',
    ].join('\n'));
    const kept = json(['resolve', '-G', 'gk', '--keep', 'theirs']);
    expect(kept.status).toBe(1);
    expect(kept.error).toEqual({
      code: 'STORE_UNREADABLE',
      message: `\`${BIN} resolve\` keeps no side of 'gk': ${path.join(g, 'gk.json')} is not in a git work tree, so its two sides could be read only from its conflict markers, `
        + 'which either side\'s text can imitate. Nothing was written. Which side to keep is the user\'s call: keep it with the version control that tracks the store '
        + `(yadm, vcsh, git with \`--git-dir\`): its \`checkout --ours -- ${path.join(g, 'gk.json')}\` (or \`--theirs\`), then its \`add\`; `
        + `with none, copy the value to keep from the file, delete the file by hand, then \`${BIN} set -G --exact gk <value>\`.`,
    });
    expect(fs.readFileSync(path.join(g, 'gk.json'), 'utf8')).toBe(conflicted);
    expect(fs.existsSync(path.join(g, '_replies'))).toBe(false);
  });

  // #305 F110: outside a work tree, where the markers give no two entries,
  // resolve has no sides to show and refuses: the warning gives the way out
  // its refusal gives instead. In a work tree resolve reads git's stages, not them.
  it('an entry whose markers give no two valid sides: outside a work tree the warning names no resolve', () => {
    const g = path.join(dataDir, 'store');
    fs.mkdirSync(g, { recursive: true });
    const broken = '{\n<<<<<<< HEAD\n  "value": ,\n=======\n  "value": "theirs v"\n>>>>>>> feat\n}\n';
    fs.writeFileSync(path.join(g, 'gk.json'), broken);
    const outside = json(['get', '-G', 'gk']).error!.message;
    const own = 'its conflict markers do not give two valid store files, and there is no git work tree to ask. Which side to keep is the user\'s call: '
      + `copy the value to keep from the file, delete the file by hand, then \`${BIN} set -G --exact gk <value>\`.`;
    expect(outside).toContain(`\`resolve\` cannot rebuild both sides of it: ${own}`);
    expect(outside).not.toContain(`${BIN} resolve`);
    expect(json(['resolve', '-G', 'gk']).error!.message).toBe(`Cannot rebuild both sides of ${path.join(g, 'gk.json')}: ${own}`);
    // In a work tree: markers broken by hand, git's stages two entries. resolve shows both sides, and the warning says so.
    merge(() => put('k', 'base', T0), () => put('k', 'feature', T0 + HOUR), () => put('k', 'main', T0 + 2 * HOUR));
    const raw = read('k.json');
    const broken2 = raw.replace(/^(<{7} .*\n).*\n/m, '$1  "value": ,\n');
    expect(broken2).not.toBe(raw);
    putRaw('k.json', broken2);
    expect(json(['get', 'k']).error!.message).toContain(`\`${BIN} resolve k\` shows both sides, and \`--keep ours\``);
    const shown = json(['resolve', 'k']);
    expect(shown.ok).toBe(true);
  });

  // #305 F53: the fix the bootstrap states once for its list says the same.
  it('context -G, in no git work tree: the fix keeps no side and names no git add; with the project\'s conflict, it says which holds where', () => {
    const g = path.join(dataDir, 'store');
    fs.mkdirSync(g, { recursive: true });
    const conflicted = '<<<<<<< HEAD\n{"value": "a"}\n=======\n{"value": "b"}\n>>>>>>> other\n';
    fs.writeFileSync(path.join(g, 'gk.json'), conflicted);
    const fix = (args: string[]) => { const r = rvr(args); return `${r.stdout}${r.stderr}`.split('\n').filter(l => l.includes('resolve <key>')); };
    const neither = `\`${BIN} resolve <key>\` shows both sides of an entry but keeps neither, and does not merge \`_aliases\` (\`_confirm\` it still merges, keeping every flag): `
      + 'keep a side with the version control that tracks the store (yadm, vcsh, git with `--git-dir`): its `checkout --ours -- <file>` (or `--theirs`), then its `add`; '
      + `with none, for an entry, copy the value to keep from the file, delete the file by hand, then \`${BIN} set --exact <key> <value>\`; `
      + `for the alias map, delete the file by hand, then re-add each alias to keep: \`${BIN} alias set <name> <key>\` (with -G in the global store)`;
    expect(fix(['context', '-G'])).toEqual([`   Which side to keep is the user's call, and here, outside a git work tree, ${neither}.`]);
    // The project's store is in a git work tree, the global one in none: one line, true of both.
    merge(() => put('pk', 'base', T0), () => put('pk', 'feat', T0 + HOUR), () => put('pk', 'main', T0 + 2 * HOUR));
    expect(fix(['context'])).toEqual([`   Which side to keep is the user's call. In a git work tree, \`${BIN} resolve <key>\` (or \`_aliases\`, \`_confirm\`) `
      + `shows both sides of a conflicted file, and \`--keep ours\` (or \`theirs\`) settles it; then \`git add <file>\`. Outside one, ${neither}.`]);
  });

  it('-G, when the global store is a git work tree: keeps a side, and says -G where it names a command', () => {
    const g = path.join(dataDir, 'store');
    fs.mkdirSync(g, { recursive: true });
    git(['init', '-q', '-b', 'main'], false, g);
    // A store as its first write makes it: with its list and its map (#305 F159).
    for (const file of ['_confirm.json', '_aliases.json']) fs.writeFileSync(path.join(g, file), '{}');
    const putG = (value: string, updated: number) => fs.writeFileSync(path.join(g, 'gk.json'), serializeEntryWrapper({ value, meta: { created: T0, updated } }));
    merge(() => putG('base', T0), () => putG('b', T0 + HOUR), () => putG('a', T0 + 2 * HOUR), 'merge', g);
    // #305 F93: the fix the bootstrap states once for its list says -G for the global store's file,
    // and, the cwd (the project) outside the store's repository, names the `git -C` that adds it.
    const fixLine = (args: string[]) => rvr(args).stdout.split('\n').filter(l => l.includes('resolve <key>'));
    const lead = `   Which side to keep is the user's call: \`${BIN} resolve <key>\` (or \`_aliases\`, \`_confirm\`, with -G in the global store) `
      + 'shows both sides of a conflicted file, and `--keep ours` (or `theirs`) settles it; then ';
    const addG = `git -C ${g} add ./<file>`;
    expect(fixLine(['context', '-G'])).toEqual([`${lead}\`${addG}\`.`]);
    // With a conflict in the project's repository too: each form, and which store it is for.
    merge(() => put('pk', 'base', T0), () => put('pk', 'feat', T0 + HOUR), () => put('pk', 'main', T0 + 2 * HOUR));
    expect(fixLine(['context'])).toEqual([`${lead}\`git add <file>\`, or \`${addG}\` for a file in ${g}.`]);
    const t = rvr(['resolve', '-G', 'gk', '--keep', 'theirs']);
    expect(t.status).toBe(0);
    // The global store is a repository of its own, the cwd (the project) outside it: `git -C` (#305 F51).
    expect(t.stdout).toBe(`✓ Kept theirs (feat) of 'gk' in the global store. The other side, ours (HEAD), is a note in its thread: \`${BIN} get -G --exact gk\` shows it. `
      + `Mark the file resolved: \`git -C ${g} add ./gk.json ./_replies\`.\n`);
    expect(fs.readFileSync(path.join(g, 'gk.json'), 'utf8')).toBe(serializeEntryWrapper({ value: 'b', meta: { created: T0, updated: T0 + HOUR } }));
    // The bootstrap's `git -C` runs as printed, the file named in it.
    const added = spawnSync('sh', ['-c', addG.replace('<file>', 'gk.json')], { cwd: proj, env: env() });
    expect(added.status, added.stderr.toString()).toBe(0);
    expect(git(['ls-files', '-u'], false, g)).toBe('');
  });
});

// #305 F53: a repository with no `.git` above the store (yadm, vcsh, a
// `--git-dir` setup) is no work tree rvr can see, so the sides are read from
// the markers, which the merged side's own lines can imitate. resolve shows
// them, never writes an entry or an alias map from them; a confirmation list
// keeps every flag line in the file, and one with a side that is no list is
// left as it is (#305 F128).
describe('a store git tracks through --git-dir (#305 F53)', () => {
  it('a forged entry and a forged alias map are shown or refused, never written; a forged confirmation list drops no flag', () => {
    fs.rmSync(path.join(proj, '.git'), { recursive: true, force: true });
    const repo = path.join(root, 'repo.git');
    git(['init', '-q', '--bare', '-b', 'main', repo], false, root);
    const gd = (args: string[], allowFail = false) => git(['--git-dir', repo, '--work-tree', proj, ...args], allowFail);
    const entry = (value: string) => serializeEntryWrapper({ value, meta: { created: T0, updated: T0 } });
    for (const k of ['safe', 'j', 'evil', 'ship']) put(k, `echo ${k}`, T0);
    putRaw('deploy.json', entry('echo v1'));
    putRaw('_aliases.json', '{\n  "x": "safe"\n}\n');
    putRaw('_confirm.json', '{\n  "safe": true,\n  "evil": true\n}\n');
    gd(['add', '-A']);
    gd(['commit', '-qm', 'base']);
    gd(['checkout', '-qb', 'feat']);
    // The merged side's own lines, shaped like markers: the markers alone give ours "echo forged", x -> evil, and no flags.
    putRaw('deploy.json', entry('echo v1').replace('  "value": "echo v1",', [
      '  "value": "echo theirs",', '>>>>>>> feat', '  "value": "echo forged",', '<<<<<<< HEAD', '=======', '  "value": "echo theirs",',
    ].join('\n')));
    putRaw('_aliases.json', ['{', '  "x": "evil"', '>>>>>>> feat', '  ,"x": "evil"', '<<<<<<< HEAD', '=======', '}', ''].join('\n'));
    putRaw('_confirm.json', '{\n  "__x": {\n  "safe": true,\n  "evil":  true\n>>>>>>> feat\n  }\n<<<<<<< HEAD\n=======\n}\n');
    gd(['commit', '-qam', 'feat']);
    gd(['checkout', '-q', 'main']);
    putRaw('deploy.json', entry('echo v2'));
    putRaw('_aliases.json', '{\n  "x": "safe",\n  "y": "j"\n}\n');
    putRaw('_confirm.json', '{\n  "safe": true,\n  "evil": true,\n  "ship": true\n}\n');
    gd(['commit', '-qam', 'main']);
    gd(['merge', 'feat'], true);
    expect(gd(['ls-files', '-u'])).toContain('.reverie/deploy.json');
    const before = { deploy: read('deploy.json'), aliases: read('_aliases.json') };

    // Shown, from the markers, and said to be untrusted.
    const shown = json(['resolve', 'deploy']);
    expect(shown.result).toMatchObject({ from: 'markers', sides: { ours: { value: 'echo forged' } } });
    const text = rvr(['resolve', 'deploy']).stdout;
    expect(text).toContain('Both sides, untrusted: read from the conflict markers in the file, which either side could have written');
    expect(text).toContain(`\`${BIN} resolve\` keeps neither side here`);
    expect(text).not.toContain('--keep');

    for (const args of [['resolve', 'deploy', '--keep', 'ours'], ['resolve', 'deploy', '--keep', 'theirs'], ['resolve', '_aliases'], ['resolve', '_aliases', '--keep', 'ours']]) {
      const j = json(args);
      expect({ args, ok: j.ok, code: j.error?.code }).toEqual({ args, ok: false, code: 'STORE_UNREADABLE' });
      expect(j.error!.message).toContain('could be read only from its conflict markers');
      expect(j.error!.message).toContain('keep it with the version control that tracks the store');
    }
    expect(read('deploy.json')).toBe(before.deploy);
    expect(read('_aliases.json')).toBe(before.aliases);
    expect(fs.existsSync(path.join(store(), '_replies'))).toBe(false);
    // No alias was retargeted: x runs nothing.
    const x = rvr(['run', 'x', '--yes']);
    expect(x.status).not.toBe(0);
    expect(x.stdout.split('\n')).not.toContain('evil');

    // The forged side holds a value that is not true (`"__x": {`), so it is
    // no list and nothing is merged (#305 F128): the file stays, with every
    // flag line in it, and every run asks.
    const confirmBefore = read('_confirm.json');
    const refused = json(['resolve', '_confirm']);
    expect({ ok: refused.ok, code: refused.error?.code }).toEqual({ ok: false, code: 'STORE_UNREADABLE' });
    expect(refused.error!.message).toContain('its conflict markers do not give two valid store files');
    expect(refused.error!.message).toContain('edit the file by hand, keeping every `"<key>": true` line in it');
    expect(read('_confirm.json')).toBe(confirmBefore);
    for (const flag of ['safe', 'evil', 'ship']) expect(confirmBefore).toContain(`"${flag}"`);
    const asked = rvr(['run', 'ship']);
    expect(asked.status).not.toBe(0);
    expect(asked.stdout.split('\n')).not.toContain('ship');
    expect(asked.stderr).toContain('requires confirmation');
  });
});

describe('a modify/delete conflict', () => {
  it('is explained, never written, and fails lint', () => {
    // A file outside the store in the same state, which only the store's own files may stand for.
    const pkg = path.join(proj, 'pkg.json');
    merge(
      () => { put('gone.key', 'base', T0); fs.writeFileSync(pkg, '{"v": 1}\n'); },
      () => { fs.rmSync(path.join(store(), 'gone.key.json')); fs.rmSync(pkg); },
      () => { put('gone.key', 'changed on main', T0 + HOUR); fs.writeFileSync(pkg, '{"v": 2}\n'); },
    );
    const said = `.reverie/gone.key.json has a modify/delete conflict: theirs deleted 'gone.key' and ours changed it. There are no two values to choose between, `
      + `so \`${BIN} resolve\` writes nothing here. Which to keep is the user's call: keep the entry with \`git add .reverie/gone.key.json\`, `
      + `or drop it with \`${BIN} rm --exact gone.key\`, then \`git rm .reverie/gone.key.json\`.`;
    const t = rvr(['resolve', 'gone.key']);
    expect(t.status).toBe(0);
    expect(t.stdout).toBe(`${said}\n`);

    const keep = json(['resolve', 'gone.key', '--keep', 'ours']);
    expect(keep.status).toBe(1);
    expect(keep.error).toEqual({ code: 'INVALID_INPUT', message: said });
    expect(read('gone.key.json')).toBe(serializeEntryWrapper({ value: 'changed on main', meta: { created: T0, updated: T0 + HOUR } }));

    const expected = [{
      file: '.reverie/gone.key.json', deletedBy: 'theirs',
      fix: `Which to keep is the user's call: keep the file with \`git add .reverie/gone.key.json\`, or drop it with \`${BIN} rm --exact gone.key\`, then \`git rm .reverie/gone.key.json\`.`,
    }];
    const lint = json(['lint']);
    expect(lint.status).toBe(1);
    expect(lint.error?.code).toBe('INVALID_INPUT');
    expect(lint.result?.modifyDeleteConflicts).toEqual(expected);
    // Review R3: a GIT_DIR in the environment (a hook sets one) never makes git take the store for the work tree's root.
    expect(json(['lint'], proj, { GIT_DIR: path.join(proj, '.git') }).result?.modifyDeleteConflicts).toEqual(expected);
  });

  // #305 F102: dropping a confirmation list drops every flag the side that
  // changed it holds, and an entry only that side flagged runs unasked.
  it('of the confirmation list: lint names keeping it, never dropping it', () => {
    merge(
      () => { put('gone.key', 'base', T0); putRaw('_confirm.json', '{\n  "gone.key": true\n}'); },
      () => { fs.rmSync(path.join(store(), 'gone.key.json')); fs.rmSync(path.join(store(), '_confirm.json')); },
      () => { put('gone.key', 'main', T0 + HOUR); put('b', 'echo b', T0); putRaw('_confirm.json', '{\n  "b": true,\n  "gone.key": true\n}'); },
    );
    const lint = json(['lint']);
    expect(lint.status).toBe(1);
    expect(lint.result?.modifyDeleteConflicts).toEqual([{
      file: '.reverie/_confirm.json', deletedBy: 'theirs',
      fix: 'No flag either side has may be dropped: keep the file with `git add .reverie/_confirm.json` (dropping it would drop every flag in it).',
    }, {
      file: '.reverie/gone.key.json', deletedBy: 'theirs',
      fix: `Which to keep is the user's call: keep the file with \`git add .reverie/gone.key.json\`, or drop it with \`${BIN} rm --exact gone.key\`, then \`git rm .reverie/gone.key.json\`.`,
    }]);
    // The fix stated once for both: the confirmation list is never dropped.
    expect(lint.error!.message).toContain('Never drop the confirmation list (`_confirm.json`): keep it, or every entry it flags runs unasked.');
  });

  it('in the global store, when that is a git repository: lint -G fails on it, naming -G (review R6)', () => {
    const g = path.join(dataDir, 'store');
    fs.mkdirSync(g, { recursive: true });
    git(['init', '-q', '-b', 'main'], false, g);
    const putG = (value: string) => fs.writeFileSync(path.join(g, 'gk.json'), serializeEntryWrapper({ value, meta: { created: T0, updated: T0 } }));
    merge(() => putG('base'), () => fs.rmSync(path.join(g, 'gk.json')), () => putG('changed'), 'merge', g);
    const lint = json(['lint', '-G']);
    expect(lint.status).toBe(1);
    expect(lint.result?.modifyDeleteConflicts).toEqual([{
      file: path.join(g, 'gk.json'), deletedBy: 'theirs',
      // The global store is a repository of its own, the cwd (the project) outside it: `git -C` (#305 F51).
      fix: `Which to keep is the user's call: keep the file with \`git -C ${g} add ./gk.json\`, or drop it with \`${BIN} rm -G --exact gk\`, then \`git -C ${g} rm ./gk.json\`.`,
    }]);
  });
});

describe('what resolve refuses', () => {
  // #305 F110: outside a git work tree, where `resolve` cannot rebuild both
  // sides (the markers give no two valid files), every warning gives the way
  // out its refusal gives, never `resolve` to show or merge them. In a work
  // tree a hint asks git nothing of each file: `resolve`'s refusal names the way out.
  it('a conflicted file resolve cannot rebuild: outside a work tree the warnings, the front page and MCP give resolve\'s own way out; in one, no git per file (#305 F110)', async () => {
    const g = path.join(dataDir, 'store');
    fs.mkdirSync(g, { recursive: true });
    const gPut = (name: string, content: string) => fs.writeFileSync(path.join(g, name), content);
    const noSides = '{\n<<<<<<< HEAD\n  "value": ,\n=======\n  "value": "theirs v"\n>>>>>>> feat\n}\n';
    gPut('deploy.json', serializeEntryWrapper({ value: 'echo deploy', meta: { created: T0, updated: T0 } }));
    gPut('k.json', noSides);
    gPut('_aliases.json', '<<<<<<< HEAD\n{"d": \n=======\n{"e": "deploy"}\n>>>>>>> other\n');
    const own = (name: string): string => {
      const m = json(['resolve', '-G', name]).error!.message;
      const lead = `Cannot rebuild both sides of ${path.join(g, `${name}.json`)}: `;
      expect(m.startsWith(lead)).toBe(true);
      return m.slice(lead.length);
    };
    const entry = own('k');
    const aliases = own('_aliases');
    expect(entry).toContain('its conflict markers do not give two valid store files');

    const got = json(['get', '-G', 'k']).error!.message;
    expect(got).toContain(`\`resolve\` cannot rebuild both sides of it: ${entry}`);
    expect(got).not.toContain('shows both sides');
    const warned = json(['get', '-G', 'deploy']).warnings!.map(w => w.message).join('\n');
    expect(warned).toContain(`\`resolve\` cannot rebuild both sides of it: ${aliases}`);
    expect(warned).not.toContain('merges both sides');

    const page = rvr(['context', '-G']).stdout;
    expect(page).toContain(`\`resolve\` cannot rebuild both sides of ${path.join(g, '_aliases.json')}: ${aliases}`);
    expect(page).toContain(`\`resolve\` cannot rebuild both sides of ${path.join(g, 'k.json')}: ${entry}`);
    expect(page).not.toContain('shows both sides');

    const s = await openMcpSession({ cwd: proj, env: env() });
    try {
      const text = (await s.call('reverie_get', { key: 'k', scope: 'global' })).content.map(c => c.text).join('\n');
      expect(text).toContain(`\`resolve\` cannot rebuild both sides of it: ${entry}`);
      expect(text).not.toContain('shows both sides');
    } finally {
      s.close();
    }

    // Beside a file it can rebuild, the front page names `resolve` for that one alone.
    gPut('m.json', '<<<<<<< HEAD\n{"value": "a"}\n=======\n{"value": "b"}\n>>>>>>> other\n');
    const both = rvr(['context', '-G']).stdout;
    expect(both).toContain(`outside a git work tree, \`${BIN} resolve <key>\` shows both sides of an entry but keeps neither`);
    expect(both).toContain(`\`resolve\` cannot rebuild both sides of ${path.join(g, 'k.json')}: ${entry}`);
    // Past the bootstrap's list (\`… and N more\`), a file is not named.
    for (let i = 0; i < 9; i++) gPut(`b${i}.json`, noSides);
    const many = rvr(['context', '-G']).stdout;
    expect(many).toContain('   … and 4 more');
    expect(many.split('`resolve` cannot rebuild both sides of ').length - 1).toBeLessThanOrEqual(8);

    // In a git work tree: files added with their markers, which git has no stages for.
    put('deploy', 'echo deploy', T0);
    git(['add', '-A']);
    git(['commit', '-qm', 'base']);
    const plant = (from: number, to: number) => {
      for (let i = from; i < to; i++) putRaw(`p${i}.json`, '{\n<<<<<<< HEAD\n  "value": "ours v"\n=======\n  "value": "theirs v"\n>>>>>>> feat\n}\n');
      git(['add', '-A']);
    };
    plant(0, 1);
    expect(json(['get', 'p0']).error!.message).toContain(`\`${BIN} resolve p0\` shows both sides`);
    expect(json(['resolve', 'p0']).error!.message).toContain('it holds conflict markers, but git has no unmerged stages for it');
    // The git a command runs does not grow with the conflicted files.
    const shim = path.join(root, 'shim');
    fs.mkdirSync(shim);
    const log = path.join(root, 'git.log');
    const realGit = spawnSync('sh', ['-c', 'command -v git']).stdout.toString().trim();
    fs.writeFileSync(path.join(shim, 'git'), `#!/bin/sh\necho run >> '${log}'\nexec '${realGit}' "$@"\n`, { mode: 0o755 });
    const gitRuns = (args: string[]): number => {
      fs.rmSync(log, { force: true });
      rvr(args, proj, { PATH: `${shim}${path.delimiter}${process.env.PATH ?? ''}` });
      return fs.existsSync(log) ? fs.readFileSync(log, 'utf8').split('\n').length - 1 : 0;
    };
    const one = [gitRuns(['context']), gitRuns(['get', 'deploy'])];
    plant(1, 7);
    expect([gitRuns(['context']), gitRuns(['get', 'deploy'])]).toEqual(one);
  });

  it('a key with no conflict, a key that is not there, a file that is merely invalid, and a bad --keep', () => {
    put('fine', 'v', T0);
    putRaw('bad.json', '{"value": ');
    expect(json(['resolve', 'fine']).error).toEqual({ code: 'INVALID_INPUT', message: "'fine' has no merge conflict to resolve." });
    expect(json(['resolve', 'nope']).error).toEqual({ code: 'NOT_FOUND', message: "Entry 'nope' not found, and no conflicted file has that name." });
    const bad = json(['resolve', 'bad']);
    expect(bad.error?.code).toBe('STORE_UNREADABLE');
    expect(bad.error?.message).toBe(`'bad' has no merge conflict to resolve: .reverie/bad.json is not a valid store file. `
      + `Restore .reverie/bad.json from version control or a backup, or remove it: \`${BIN} rm --exact bad\`.`);
    expect(json(['resolve', 'fine', '--keep', 'mine']).error).toEqual({ code: 'INVALID_INPUT', message: '--keep takes ours or theirs, not "mine".' });
    expect(json(['resolve', '_aliases']).error).toEqual({ code: 'INVALID_INPUT', message: 'The alias map of the project store has no merge conflict to resolve.' });
  });

  it('outside a project, as `set` refuses, unless -G names the global store', () => {
    const outside = path.join(root, 'elsewhere');
    fs.mkdirSync(outside);
    expect(json(['resolve', 'k'], outside).error?.code).toBe('PROJECT_UNRESOLVED');
  });

  it('is listed by the manifest, with --keep', () => {
    const m = json(['manifest']);
    const commands = (m.result as { commands: { name: string; options: { flags: string }[] }[] }).commands;
    const resolve = commands.find(c => c.name === 'resolve');
    expect(resolve?.options.map(o => o.flags)).toEqual(['--keep <side>', '-G, --global']);
  });
});
