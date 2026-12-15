// #305 F160: a project alias map that cannot be read, under its own name,
// let a name it held run the other store's entry of that name.
//
// A project flags `cmd.deploy` and reaches it by the alias `d`; the global
// store holds an entry `d` with no flag. With `.reverie/_aliases.json`
// holding text that is not JSON, or the markers of a merge conflict, no
// alias is read: `d` is looked up as an entry, and the global one ran, with a
// warning and no question, under a name that asked the day before. 1.3.0 did
// the same and printed nothing.
//
// Every run that reads the project's alias map now asks while that map
// cannot be read (owner decision 2026-12-14), as a run in a project does
// while the global map cannot be (#303 item 1), and as every run does while
// the list cannot be. A copy by such a name is refused, as it is wherever a
// run by its name asks for an alias map (F158). A run with -G reads no
// project alias and goes on.
//
// The rows spawn the built CLI and MCP server (`bun run build` first); each
// has a private HOME, RVR_DATA_DIR and project.

import { spawnSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { assertDistHonorsDataDir } from './helpers/spawnGuard';
import { openMcpSession, type McpSession } from './helpers/mcpSession';

const CLI = path.resolve('dist/index.js');
const SLOW_TEST_MS = 60_000;
const NOT_JSON = 'not json\n';
const CONFLICT = '<<<<<<< ours\n{"d":"cmd.deploy"}\n=======\n{}\n>>>>>>> theirs\n';
const WHY = "the project's alias map cannot be read, so the gate cannot see whether a name is an alias there of an entry that requires confirmation";

let root: string;
let proj: string;
let session: McpSession | undefined;

function env(): NodeJS.ProcessEnv {
  const e: Record<string, string | undefined> = {
    ...process.env, HOME: path.join(root, 'home'), RVR_DATA_DIR: path.join(root, 'data'), NO_COLOR: '1', RVR_AGENT_NAME: 'test-agent', GIT_CONFIG_NOSYSTEM: '1',
  };
  for (const name of ['RVR_NO_PROJECT', 'RVR_PROJECT', 'RVR_PROJECT_DIR', 'RVR_SESSION', 'RVR_OUTPUT', 'FORCE_COLOR', 'XDG_CONFIG_HOME', 'GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE']) delete e[name];
  return e as NodeJS.ProcessEnv;
}

function rvr(args: string[], cwd: string = proj) {
  const r = spawnSync('bun', [CLI, ...args], { cwd, env: env(), input: '', timeout: 20_000, killSignal: 'SIGKILL' });
  return { stdout: r.stdout.toString(), all: r.stdout.toString() + r.stderr.toString(), status: r.status };
}

function ok(args: string[], cwd?: string): void {
  const r = rvr(args, cwd);
  expect(r.status, `${args.join(' ')}: ${r.all}`).toBe(0);
}

interface Envelope {
  ok: boolean;
  result?: Record<string, unknown>;
  error?: { code: string; message: string };
}

function json(args: string[], cwd?: string): Envelope {
  return JSON.parse(rvr(['--json', ...args], cwd).stdout) as Envelope;
}

const aliasMap = () => path.join(proj, '.reverie', '_aliases.json');
/** Did the command of that entry run? Each leaves a file, which this takes away. */
function ran(which: 'deployed' | 'tested' | 'global'): boolean {
  const mark = path.join(proj, `${which}.mark`);
  const there = fs.existsSync(mark);
  fs.rmSync(mark, { force: true });
  return there;
}

beforeAll(() => { assertDistHonorsDataDir(); });
/**
 * A project whose `cmd.deploy` is flagged and reached by the alias `d`, and
 * whose `cmd.test` is not flagged; a global entry `d`, not flagged.
 */
beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'reverie-f160-')));
  proj = path.join(root, 'proj');
  for (const d of [path.join(root, 'home'), path.join(root, 'data'), path.join(proj, '.reverie')]) fs.mkdirSync(d, { recursive: true });
  ok(['set', 'cmd.deploy', 'touch deployed.mark', '--confirm']);
  ok(['set', 'cmd.test', 'touch tested.mark']);
  ok(['alias', 'set', 'd', 'cmd.deploy']);
  ok(['set', '-G', 'd', 'touch global.mark'], root);
});
afterEach(() => {
  session?.close();
  session = undefined;
  fs.rmSync(root, { recursive: true, force: true });
});

describe('F160: a project alias map that cannot be read, under its own name', () => {
  it.each([['text that is not JSON', NOT_JSON], ['the markers of a merge conflict', CONFLICT]])('holding %s: a run by a name it held asks and runs neither entry, and so does a run of another name; --yes runs, and -G goes on; the map restored, the name is the alias again', (_what, text) => {
    const asAlias = json(['run', 'd']);
    expect(asAlias.error?.code).toBe('REQUIRES_CONFIRMATION');
    expect(asAlias.error?.message).not.toContain('alias map');
    const good = fs.readFileSync(aliasMap(), 'utf8');
    fs.writeFileSync(aliasMap(), text);

    const run = json(['run', 'd']);
    expect(run.error?.code).toBe('REQUIRES_CONFIRMATION');
    expect(run.error?.message).toContain(WHY);
    expect(run.error?.message).toContain('_aliases.json');
    expect(ran('global')).toBe(false);
    expect(ran('deployed')).toBe(false);
    // Any name typed may be an alias there.
    const other = json(['run', 'cmd.test']);
    expect(other.error?.code).toBe('REQUIRES_CONFIRMATION');
    expect(other.error?.message).toContain(WHY);
    expect(ran('tested')).toBe(false);
    // Asked for, the run goes.
    ok(['run', 'cmd.test', '--yes']);
    expect(ran('tested')).toBe(true);
    // -G reads no project alias.
    ok(['run', '-G', 'd']);
    expect(ran('global')).toBe(true);

    fs.writeFileSync(aliasMap(), good);
    const again = json(['run', 'd']);
    expect(again.error?.code).toBe('REQUIRES_CONFIRMATION');
    expect(again.error?.message).not.toContain('alias map');
    expect(ran('global')).toBe(false);
    expect(ran('deployed')).toBe(false);
    ok(['run', 'cmd.test']);
    expect(ran('tested')).toBe(true);
  }, SLOW_TEST_MS);

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)('with no read permission: the same question', () => {
    fs.chmodSync(aliasMap(), 0o000);
    try {
      const run = json(['run', 'd']);
      expect(run.error?.code).toBe('REQUIRES_CONFIRMATION');
      expect(run.error?.message).toContain(WHY);
      expect(ran('global')).toBe(false);
    } finally {
      fs.chmodSync(aliasMap(), 0o600);
    }
  }, SLOW_TEST_MS);

  it('a copy by a name it held is refused and makes nothing', () => {
    fs.writeFileSync(aliasMap(), NOT_JSON);
    const before = fs.readdirSync(path.join(proj, '.reverie')).sort();
    const copy = json(['copy', 'd', 'c.x']);
    expect(copy.error?.code).toBe('STORE_UNREADABLE');
    expect(copy.error?.message).toContain("Refusing to copy 'd' while an alias map its name is looked up in cannot be read");
    expect(fs.readdirSync(path.join(proj, '.reverie')).sort()).toEqual(before);
    expect(fs.existsSync(path.join(root, 'data', 'store', 'c.x.json'))).toBe(false);
  }, SLOW_TEST_MS);

  // The review of #353 (1): the one way out the refusal prints, `data reset
  // aliases`, asks before it resets, and where there is no terminal to answer
  // at it resets nothing and exits 0: the retried copy was refused again, and
  // nothing printed named `--force`. The message now does (owner decision
  // 2026-12-14); the reset itself is as it was (a Known issue of 1.4.0).
  it('the way out the refusal and the warning print, typed as printed where there is no terminal, ends it', () => {
    fs.writeFileSync(aliasMap(), NOT_JSON);
    const copy = json(['copy', 'cmd.test', 'c.x']);
    expect(copy.error?.code).toBe('STORE_UNREADABLE');
    const printed = /or remove it: `\S+ (data reset aliases)`, which empties it \(it asks first; where there is no terminal to answer at, add `(--force)`\)\. Then retry\.$/.exec(copy.error?.message ?? '');
    expect(printed, copy.error?.message).not.toBeNull();
    const [, command, flag] = printed!;
    // The warning beside a run's question names the same.
    expect(rvr(['run', 'cmd.test']).all).toContain(`${command}\`, which empties it (it asks first; where there is no terminal to answer at, add \`${flag}\`)`);
    expect(ran('tested')).toBe(false);
    // Without the flag, and with no terminal, nothing is reset.
    rvr(command.split(' '));
    expect(fs.readFileSync(aliasMap(), 'utf8')).toBe(NOT_JSON);
    expect(json(['copy', 'cmd.test', 'c.x']).error?.code).toBe('STORE_UNREADABLE');
    // As printed for that caller.
    ok([...command.split(' '), flag]);
    expect(json(['copy', 'cmd.test', 'c.x']).ok).toBe(true);
    ok(['run', 'cmd.test']);
    expect(ran('tested')).toBe(true);
  }, SLOW_TEST_MS);

  // The second fix round of #353 (owner's yes, 2026-12-14). One sentence
  // states the fix once for several files: on the front page, and as the last
  // line of a text warning for two or more files. The first round left the
  // reset named there without the words (the round's confirmation pass, 1.1).
  // `rm --exact`, named beside it, asks nothing: the sentence says "the reset".
  it('where the fix is stated once for several files, on the front page and under a warning for two, the reset is named with the same words', async () => {
    fs.writeFileSync(aliasMap(), NOT_JSON);
    const words = 'data reset aliases` for the alias map (with -G in the global store; the reset asks first: where there is no terminal to answer at, add `--force`)';
    const page = rvr(['context', '-p']);
    expect(page.status).toBe(0);
    expect(page.all).toContain(words);
    session = await openMcpSession({ cwd: proj, env: env() });
    const r = await session.call('reverie_context', {});
    expect(r.content.map(c => c.text).join('\n')).toContain(words);

    // A second file that is not valid: the run's warning lists both, then the sentence.
    fs.writeFileSync(path.join(proj, '.reverie', 'junk.x.json'), '{"value": "cut');
    const asked = rvr(['run', 'cmd.test']);
    expect(asked.status).toBe(1);
    expect(ran('tested')).toBe(false);
    expect(asked.all).toContain('2 store files cannot be read');
    expect(asked.all).toContain(words);
    // What that sentence says of `rm --exact`, with no terminal: it removes the entry file at once.
    const out = rvr(['--json', 'data', 'reset', 'aliases', '--force']);
    expect(out.status).toBe(0);
    const removed = rvr(['rm', '--exact', 'junk.x']);
    expect(removed.status).toBe(0);
    expect(fs.existsSync(path.join(proj, '.reverie', 'junk.x.json'))).toBe(false);
  }, SLOW_TEST_MS);

  it('over MCP: reverie_run by the name asks and runs neither entry, with scope "global" it goes on, and reverie_copy by the name is refused', async () => {
    fs.writeFileSync(aliasMap(), CONFLICT);
    session = await openMcpSession({ cwd: proj, env: env() });
    const call = async (tool: string, args: Record<string, unknown>) => {
      const r = await session!.call(tool, args);
      return { isError: r.isError, text: r.content.map(c => c.text).join('\n') };
    };
    const run = await call('reverie_run', { key: 'd' });
    expect(run.text).toContain('confirm_token');
    expect(run.text).toContain("The project's alias map cannot be read");
    expect(ran('global')).toBe(false);
    expect(ran('deployed')).toBe(false);
    const other = await call('reverie_run', { key: 'cmd.test' });
    expect(other.text).toContain('confirm_token');
    expect(ran('tested')).toBe(false);
    const global = await call('reverie_run', { key: 'd', scope: 'global' });
    expect(global.text).not.toContain('confirm_token');
    expect(ran('global')).toBe(true);
    const copy = await call('reverie_copy', { source: 'd', dest: 'c.x' });
    expect(copy.isError).toBe(true);
    expect(copy.text).toContain("Refusing to copy 'd' while an alias map its name is looked up in cannot be read");
    expect(fs.existsSync(path.join(proj, '.reverie', 'c.x.json'))).toBe(false);
  }, SLOW_TEST_MS);

  it('over MCP, a server that had read the map: once it holds text that is not JSON, a run by the name still asks and runs neither entry', async () => {
    session = await openMcpSession({ cwd: proj, env: env() });
    const text = async (tool: string, args: Record<string, unknown>) => (await session!.call(tool, args)).content.map(c => c.text).join('\n');
    const first = await text('reverie_run', { key: 'd' });
    expect(first).toContain('confirm_token');
    expect(first).not.toContain('alias map');

    fs.writeFileSync(aliasMap(), NOT_JSON);
    const second = await text('reverie_run', { key: 'd' });
    expect(second).toContain('confirm_token');
    expect(second).toContain("The project's alias map cannot be read");
    expect(ran('global')).toBe(false);
    expect(ran('deployed')).toBe(false);
  }, SLOW_TEST_MS);

  it('outside the project nothing changes: the global entry of that name runs unasked', () => {
    fs.writeFileSync(aliasMap(), NOT_JSON);
    const r = spawnSync('bun', [CLI, '--json', 'run', 'd'], { cwd: root, env: env(), input: '', timeout: 20_000, killSignal: 'SIGKILL' });
    expect((JSON.parse(r.stdout.toString()) as Envelope).ok).toBe(true);
    expect(fs.existsSync(path.join(root, 'global.mark'))).toBe(true);
  }, SLOW_TEST_MS);
});
