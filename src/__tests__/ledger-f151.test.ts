// #305 F151: `rvr data export` with no `-o` wrote its file through a
// symbolic link at its default name.
//
// The default name is `reverie-<type>-<UTC time, to the second>.json` in the
// working directory. A cloned repository fills that directory, and it can
// carry a link at that name for every second of a day. The export followed
// it: a file outside the project was replaced by the export, or made where a
// link pointed at nothing.
//
// A default-named file is now created exclusively: the export follows no
// link and writes over nothing, and says what is in the way. A file named
// with `-o` is written as before.
//
// The tests put something at the default name for every second from a few
// before the export starts to two minutes after, so whichever second the
// export takes, its name is taken. Spawns the built dist (assumes
// `bun run build` has run) with a private HOME, RVR_DATA_DIR and project.

import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { assertDistHonorsDataDir } from './helpers/spawnGuard';

const CLI = path.resolve('dist/index.js');
const SLOW_TEST_MS = 60_000;
const TYPES = ['all', 'entries', 'aliases', 'confirm'] as const;
type ExportType = (typeof TYPES)[number];

let root: string;
let proj: string;
let outside: string;

function env(): NodeJS.ProcessEnv {
  const e: Record<string, string | undefined> = {
    ...process.env, HOME: path.join(root, 'home'), RVR_DATA_DIR: path.join(root, 'data'), NO_COLOR: '1', RVR_AGENT_NAME: 'test-agent', GIT_CONFIG_NOSYSTEM: '1',
  };
  for (const name of ['RVR_NO_PROJECT', 'RVR_PROJECT', 'RVR_PROJECT_DIR', 'RVR_SESSION', 'RVR_OUTPUT', 'FORCE_COLOR', 'XDG_CONFIG_HOME', 'TZ']) delete e[name];
  return e as NodeJS.ProcessEnv;
}

function rvr(args: string[]) {
  const r = spawnSync('bun', [CLI, ...args], { cwd: proj, env: env(), input: '', timeout: 20_000, killSignal: 'SIGKILL' });
  return { stdout: r.stdout.toString(), stderr: r.stderr.toString(), all: r.stdout.toString() + r.stderr.toString(), status: r.status };
}

/** The export's default names of one type, for each second from five before now to two minutes on. */
function defaultNames(type: ExportType): string[] {
  const now = Math.floor(Date.now() / 1000);
  const names: string[] = [];
  for (let t = now - 5; t < now + 120; t++) {
    names.push(`reverie-${type}-${new Date(t * 1000).toISOString().replace(/:/g, '-').split('.')[0]}.json`);
  }
  return names;
}

/** A symbolic link to `target` at each of those names. */
function linksAt(type: ExportType, target: string): void {
  for (const name of defaultNames(type)) fs.symlinkSync(target, path.join(proj, name));
}

/** What the project directory holds under an export's name: how many regular files, and how many links. */
function exportsInProject(): { files: string[]; links: number } {
  const files: string[] = [];
  let links = 0;
  for (const name of fs.readdirSync(proj)) {
    if (!name.startsWith('reverie-')) continue;
    if (fs.lstatSync(path.join(proj, name)).isSymbolicLink()) links++;
    else files.push(name);
  }
  return { files, links };
}

beforeAll(() => { assertDistHonorsDataDir(); });

beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'reverie-f151-')));
  proj = path.join(root, 'proj');
  outside = path.join(root, 'outside');
  for (const d of [path.join(root, 'home'), path.join(root, 'data'), path.join(proj, '.reverie'), outside]) fs.mkdirSync(d, { recursive: true });
  expect(rvr(['set', 'cmd.note', 'the stored text']).status).toBe(0);
  expect(rvr(['set', 'cmd.go', 'echo go', '--confirm', '-a', 'go']).status).toBe(0);
});

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

describe('#305 F151: an export with no -o makes its own file', () => {
  for (const type of TYPES) {
    it(`export ${type}: a link at the default name, to a file outside the project, is not written through`, () => {
      const precious = path.join(outside, 'precious.txt');
      fs.writeFileSync(precious, 'my own notes\n');
      linksAt(type, precious);

      const r = rvr(['data', 'export', type]);

      expect(r.status, r.all).toBe(1);
      expect(r.stderr).toContain('something is already at that name');
      expect(r.stderr).toContain(path.join(proj, `reverie-${type}-`));
      expect(fs.readFileSync(precious, 'utf8'), 'the file outside the project is as it was').toBe('my own notes\n');
      expect(exportsInProject().files, 'no export file was made').toEqual([]);

      const j = JSON.parse(rvr(['--json', 'data', 'export', type]).stdout) as { ok: boolean; error?: { code: string; message: string } };
      expect(j.ok).toBe(false);
      expect(j.error?.code).toBe('IO');
      expect(fs.readFileSync(precious, 'utf8')).toBe('my own notes\n');
    }, SLOW_TEST_MS);
  }

  it('a link that points at nothing: no file is made where it points', () => {
    const nowhere = path.join(outside, 'made-by-the-export.txt');
    linksAt('all', nowhere);

    const r = rvr(['data', 'export', 'all']);

    expect(r.status, r.all).toBe(1);
    expect(r.stderr).toContain('something is already at that name');
    expect(fs.existsSync(nowhere), 'nothing was made through the link').toBe(false);
    expect(fs.readdirSync(outside)).toEqual([]);
  }, SLOW_TEST_MS);

  it('a regular file at the default name is not written over', () => {
    for (const name of defaultNames('entries')) fs.writeFileSync(path.join(proj, name), 'placed here before the export\n');

    const r = rvr(['data', 'export', 'entries']);

    expect(r.status, r.all).toBe(1);
    expect(r.stderr).toContain('something is already at that name');
    for (const name of exportsInProject().files) expect(fs.readFileSync(path.join(proj, name), 'utf8')).toBe('placed here before the export\n');
  }, SLOW_TEST_MS);

  it('export all --split: each of its three files is made the same way, and the files before a name that is taken stay', () => {
    const precious = path.join(outside, 'precious.txt');
    fs.writeFileSync(precious, 'my own notes\n');
    linksAt('aliases', precious);

    const r = rvr(['data', 'export', 'all', '--split']);

    expect(r.status, r.all).toBe(1);
    expect(r.stderr).toContain('something is already at that name');
    expect(fs.readFileSync(precious, 'utf8'), 'the file outside the project is as it was').toBe('my own notes\n');
    // The entries file was written before the aliases file was refused; the confirm file, after it, was not.
    const made = exportsInProject().files;
    expect(made.length, made.join(' ')).toBe(1);
    expect(made[0]).toMatch(/^reverie-entries-/);
  }, SLOW_TEST_MS);

  it('with nothing at the name, the export is made as before: a regular file of its own, readable by its owner alone', () => {
    for (const type of TYPES) {
      const r = rvr(['data', 'export', type]);
      expect(r.status, r.all).toBe(0);
    }
    const made = exportsInProject();
    expect(made.links).toBe(0);
    expect(made.files.map(name => name.split('-')[1]).sort()).toEqual(['aliases', 'all', 'confirm', 'entries']);
    for (const name of made.files) {
      const st = fs.lstatSync(path.join(proj, name));
      expect(st.isFile()).toBe(true);
      expect(st.mode & 0o777).toBe(0o600);
    }
    const all = JSON.parse(fs.readFileSync(path.join(proj, made.files.find(name => name.startsWith('reverie-all-'))!), 'utf8')) as { entries: unknown; aliases: unknown; confirm: unknown };
    expect(all.entries).toEqual({ cmd: { note: 'the stored text', go: 'echo go' } });
    expect(all.aliases).toEqual({ go: 'cmd.go' });
    expect(all.confirm).toEqual({ 'cmd.go': true });
  }, SLOW_TEST_MS);

  it('a file named with -o is written as before, over a file that is there', () => {
    const named = path.join(proj, 'backup.json');
    fs.writeFileSync(named, 'an older backup\n');

    const r = rvr(['data', 'export', 'all', '-o', named]);

    expect(r.status, r.all).toBe(0);
    expect((JSON.parse(fs.readFileSync(named, 'utf8')) as { entries: unknown }).entries).toEqual({ cmd: { note: 'the stored text', go: 'echo go' } });
  }, SLOW_TEST_MS);
});
