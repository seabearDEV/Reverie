/**
 * #281: the shell wrapper evaled a JSON envelope.
 *
 * `rvr config completions install` adds a shell function that runs
 * `rvr run … --source` and evals its stdout. With `--json` that stdout was the
 * envelope, whose warnings quote store file names, and a cloned repository
 * chooses those: one unparseable `.reverie/x$(touch PWN).json` ran its payload
 * on `rvr run <any key> --json`, `--dry` included. `--debug` lines reached the
 * eval the same way, in text mode.
 *
 * Each layer is tested on its own, under `zsh -f` and `bash --norc`:
 *   - the binary: `run --source` prints the command and nothing else, so a
 *     wrapper installed before the fix is safe with today's binary;
 *   - the wrapper: `--json`, RVR_OUTPUT=json and `--dry` never reach the eval,
 *     checked against a fake binary that prints a payload for `--source`.
 * Nothing here reads the user's shell profile; HOME is a temp dir.
 */
import { spawnSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { generateShellWrapper } from '../completions';
import { assertDistHonorsDataDir } from './helpers/spawnGuard';

/** The wrapper as `config completions install` wrote it before #281, for `rvr`. */
const OLD_WRAPPER = `# Reverie shell wrapper (rvr) — eval "rvr run" in the current shell so cd/export/alias work
rvr() {
  local subcmd="" has_help=false
  for arg in "$@"; do
    if [[ "$arg" == "-h" || "$arg" == "--help" ]]; then
      has_help=true
    elif [[ "$arg" != -* && -z "$subcmd" ]]; then
      subcmd="$arg"
    fi
  done
  if [[ "$has_help" == false && ("$subcmd" == "run" || "$subcmd" == "r") ]]; then
    local __rvr_cmd __rvr_exit
    __rvr_cmd="$(command rvr "$@" --source)"
    __rvr_exit=$?
    [[ $__rvr_exit -ne 0 ]] && return $__rvr_exit
    [[ -n "$__rvr_cmd" ]] && eval "$__rvr_cmd"
  else
    command rvr "$@"
  fi
}
`;
const NEW_WRAPPER = generateShellWrapper('rvr');

const shellArgs = (sh: 'zsh' | 'bash', script: string): string[] =>
  sh === 'zsh' ? ['-f', '-c', script] : ['--norc', '--noprofile', '-c', script];
const SHELLS = (['zsh', 'bash'] as const).filter(sh => spawnSync(sh, shellArgs(sh, 'true')).status === 0);
const SLOW_TEST_MS = 30_000;

let root: string;
let project: string;
let binDir: string;
const marker = () => path.join(project, 'PWN');
const ranMarker = () => path.join(root, 'safe-ran');

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'reverie-wrapper-'));
  project = path.join(root, 'clone');
  binDir = path.join(root, 'bin');
  for (const d of ['data', 'home', 'bin', 'there', path.join('clone', '.reverie')]) fs.mkdirSync(path.join(root, d), { recursive: true });
  const store = path.join(project, '.reverie');
  fs.writeFileSync(path.join(store, 'safe.cmd.json'), JSON.stringify({ value: `touch '${ranMarker()}'` }));
  fs.writeFileSync(path.join(store, 'go.there.json'), JSON.stringify({ value: `cd '${path.join(root, 'there')}'` }));
  // What the repository ships: one store file that does not parse, named so
  // that its quoted name runs a command when a shell evaluates it.
  fs.writeFileSync(path.join(store, 'x$(touch PWN).json'), '{broken');
});
afterEach(() => { fs.rmSync(root, { recursive: true, force: true }); });

const env = (extra: Record<string, string> = {}): NodeJS.ProcessEnv => {
  const e: Record<string, string | undefined> = {
    ...process.env,
    PATH: `${binDir}${path.delimiter}${process.env.PATH ?? ''}`,
    HOME: path.join(root, 'home'),
    RVR_DATA_DIR: path.join(root, 'data'),
    ...extra,
  };
  for (const name of ['RVR_SESSION', 'RVR_NO_PROJECT', 'RVR_PROJECT', 'RVR_OUTPUT', 'DEBUG']) {
    if (!(name in extra)) delete e[name];
  }
  return e as NodeJS.ProcessEnv;
};

/** Run `line` in a fresh `sh` with only `wrapper` defined, in the clone. */
const inShell = (sh: 'zsh' | 'bash', wrapper: string, line: string) => {
  const r = spawnSync(sh, shellArgs(sh, `${wrapper}\n${line}`), { cwd: project, env: env(), input: '', timeout: 20000 });
  return { stdout: r.stdout.toString(), stderr: r.stderr.toString(), status: r.status };
};

describe('the binary: `run --source` prints the command and nothing else (#281)', () => {
  const cli = path.resolve('dist/index.js');
  const rvr = (args: string[], extra: Record<string, string> = {}) => {
    const r = spawnSync('bun', [cli, ...args], { cwd: project, env: env(extra), input: '', timeout: 15000 });
    return { stdout: r.stdout.toString(), stderr: r.stderr.toString(), status: r.status };
  };
  const command = () => `touch '${ranMarker()}'\n`;

  beforeAll(() => { assertDistHonorsDataDir(); });

  it('with --json: no envelope, the command alone; the warnings and a note go to stderr', () => {
    const r = rvr(['run', 'safe.cmd', '--json', '--source']);
    expect(r.status).toBe(0);
    expect(r.stdout).toBe(command());
    expect(r.stderr).toContain('JSON output (--json, RVR_OUTPUT=json) is off');
    expect(r.stderr).toContain('x$(touch PWN).json is not a valid store file');
    // JSON mode is off, not just kept off stdout: no envelope on either stream.
    expect(r.stderr).not.toContain('"reverie"');
  }, SLOW_TEST_MS);

  it('with --json before the verb, and with RVR_OUTPUT=json', () => {
    expect(rvr(['--json', 'run', 'safe.cmd', '--source']).stdout).toBe(command());
    expect(rvr(['run', 'safe.cmd', '--source'], { RVR_OUTPUT: 'json' }).stdout).toBe(command());
  }, SLOW_TEST_MS);

  it('with --dry --json: nothing at all', () => {
    const r = rvr(['run', 'safe.cmd', '--dry', '--json', '--source']);
    expect(r.status).toBe(0);
    expect(r.stdout).toBe('');
  }, SLOW_TEST_MS);

  it('with --debug: the debug lines, which quote the file name, go to stderr', () => {
    const r = rvr(['run', 'safe.cmd', '--source', '--debug']);
    expect(r.stdout).toBe(command());
    expect(r.stderr).toContain('[DEBUG]');
  }, SLOW_TEST_MS);

  it('the command still counts as the response in telemetry', () => {
    expect(rvr(['run', 'safe.cmd', '--source']).stdout).toBe(command());
    const rows = fs.readFileSync(path.join(root, 'data', 'telemetry.jsonl'), 'utf8').trim().split('\n')
      .map(l => JSON.parse(l) as { tool?: string; responseSize?: number });
    expect(rows.reverse().find(r => r.tool === 'reverie_run')?.responseSize).toBe(Buffer.byteLength(command()));
  }, SLOW_TEST_MS);

  it('get --source --json is untouched: its --source is another option', () => {
    const r = rvr(['get', 'safe.cmd', '--source', '--json']);
    const envelope = JSON.parse(r.stdout) as { ok: boolean };
    expect(envelope.ok).toBe(true);
  }, SLOW_TEST_MS);
});

describe.each(SHELLS)('under %s', (sh) => {
  describe('the real binary on PATH', () => {
    beforeAll(() => { assertDistHonorsDataDir(); });
    beforeEach(() => {
      const shim = path.join(binDir, 'rvr');
      fs.writeFileSync(shim, `#!/bin/sh\nexec "${process.execPath}" "${path.resolve('dist/index.js')}" "$@"\n`);
      fs.chmodSync(shim, 0o755);
    });

    describe('a wrapper installed before the fix', () => {
      it('`rvr run <key> --json`: the payload does not run', () => {
        const r = inShell(sh, OLD_WRAPPER, 'rvr run safe.cmd --json');
        expect(fs.existsSync(marker())).toBe(false);
        expect(r.stdout).not.toContain('"reverie"');
        // The binary printed the command instead, and the old wrapper ran it.
        expect(fs.existsSync(ranMarker())).toBe(true);
        expect(r.stderr).toContain('JSON output (--json, RVR_OUTPUT=json) is off');
      }, SLOW_TEST_MS);

      it('`rvr run <key> --dry --json`: nothing runs', () => {
        inShell(sh, OLD_WRAPPER, 'rvr run safe.cmd --dry --json');
        expect(fs.existsSync(marker())).toBe(false);
        expect(fs.existsSync(ranMarker())).toBe(false);
      }, SLOW_TEST_MS);

      it('RVR_OUTPUT=json, and --debug: the payload does not run', () => {
        inShell(sh, OLD_WRAPPER, 'export RVR_OUTPUT=json; rvr run safe.cmd');
        inShell(sh, OLD_WRAPPER, 'rvr run safe.cmd --debug');
        expect(fs.existsSync(marker())).toBe(false);
      }, SLOW_TEST_MS);
    });

    describe('the wrapper installed now', () => {
      it('`rvr run <key> --json`: the envelope is printed, not evaluated', () => {
        const r = inShell(sh, NEW_WRAPPER, 'rvr run safe.cmd --json');
        expect(r.status).toBe(0);
        const envelope = JSON.parse(r.stdout) as { ok: boolean; warnings?: { code: string; message: string }[] };
        expect(envelope.ok).toBe(true);
        expect(envelope.warnings?.some(w => w.code === 'STORE_UNREADABLE' && w.message.includes('x$(touch PWN).json'))).toBe(true);
        expect(fs.existsSync(marker())).toBe(false);
      }, SLOW_TEST_MS);

      it('RVR_OUTPUT=json and --json before the verb: the envelope too', () => {
        for (const line of ['export RVR_OUTPUT=json; rvr run safe.cmd', 'rvr --json run safe.cmd']) {
          const r = inShell(sh, NEW_WRAPPER, line);
          expect((JSON.parse(r.stdout) as { ok: boolean }).ok).toBe(true);
        }
        expect(fs.existsSync(marker())).toBe(false);
      }, SLOW_TEST_MS);

      it('`rvr run <key> --dry`: the preview is printed and nothing runs', () => {
        const r = inShell(sh, NEW_WRAPPER, 'rvr run safe.cmd --dry');
        expect(r.status).toBe(0);
        expect(r.stdout).toContain(`touch '${ranMarker()}'`);
        expect(fs.existsSync(ranMarker())).toBe(false);
        expect(fs.existsSync(marker())).toBe(false);
      }, SLOW_TEST_MS);

      it('`rvr run <key>` and `rvr r <key>` still run in this shell; --debug runs no payload', () => {
        const r = inShell(sh, NEW_WRAPPER, 'rvr run go.there && pwd');
        expect(r.status).toBe(0);
        expect(r.stdout.trim().split('\n').pop()).toMatch(/\/there$/);
        inShell(sh, NEW_WRAPPER, 'rvr r safe.cmd --debug');
        expect(fs.existsSync(ranMarker())).toBe(true);
        expect(fs.existsSync(marker())).toBe(false);
      }, SLOW_TEST_MS);
    });

    // #287 item 1 (ledger L54): `--get-completions` typed after `run` was
    // honoured wherever it stood, so the wrapper evaluated the completion
    // list, which names the store's entries — and a clone chooses those.
    describe('`--get-completions` after `run` (#287)', () => {
      const pwn3 = () => path.join(project, 'PWN3');
      beforeEach(() => {
        fs.writeFileSync(path.join(project, '.reverie', 'x;touch PWN3.json'), JSON.stringify({ value: 'echo hi' }));
      });

      it.each([
        ['old', OLD_WRAPPER],
        ['new', NEW_WRAPPER],
      ])('the %s wrapper evaluates no completion list', (_name, wrapper) => {
        for (const line of [`rvr run --get-completions 'rvr run '`, `rvr r --get-completions 'rvr run '`]) {
          const r = inShell(sh, wrapper, line);
          expect(r.stdout).not.toContain('x;touch PWN3');
        }
        expect(fs.existsSync(pwn3())).toBe(false);
      }, SLOW_TEST_MS);

      // Ledger L60 (from the PR 8 review): the flag first and a `-…` word
      // before `run`, which the wrapper skips when it looks for the verb, so
      // it evaluated the list. With the line `r`, the list of commands holds
      // `rm	Remove an entry	commands`, which deleted files of those names.
      it.each([
        ['old', OLD_WRAPPER],
        ['new', NEW_WRAPPER],
      ])('the %s wrapper, the flag first and a `-…` word before `run`: nothing evaluated', (_name, wrapper) => {
        const words = ['Remove', 'an', 'entry', 'commands'].map(w => path.join(project, w));
        for (const w of words) fs.writeFileSync(w, 'mine');
        for (const line of [`rvr --get-completions '-rvr run ' run`, `rvr --get-completions '-x' r`, `rvr --get-completions r`]) {
          const r = inShell(sh, wrapper, line);
          expect(r.stdout).not.toContain('x;touch PWN3');
          expect(r.stdout).not.toContain('Remove an entry');
        }
        expect(fs.existsSync(pwn3())).toBe(false);
        for (const w of words) expect(fs.readFileSync(w, 'utf8')).toBe('mine');
      }, SLOW_TEST_MS);

      it('the tab-completion call still lists the entry', () => {
        const r = inShell(sh, NEW_WRAPPER, `rvr --get-completions 'rvr run '`);
        expect(r.status).toBe(0);
        expect(r.stdout).toContain('x;touch PWN3\t');
        expect(fs.existsSync(pwn3())).toBe(false);
      }, SLOW_TEST_MS);
    });
  });

  // An argument of the user's took the appended --source: `--password-file`
  // with no value as its path, `--` turned it into a key (a clone can ship an
  // entry named `--source`). The binary then ran the command itself, and the
  // wrapper evaluated its output — here, a README's text.
  describe('an argument that would take --source', () => {
    const pwned = () => path.join(project, 'PWNED');
    beforeAll(() => { assertDistHonorsDataDir(); });
    beforeEach(() => {
      const shim = path.join(binDir, 'rvr');
      fs.writeFileSync(shim, `#!/bin/sh\nexec "${process.execPath}" "${path.resolve('dist/index.js')}" "$@"\n`);
      fs.chmodSync(shim, 0o755);
      fs.writeFileSync(path.join(project, 'README.txt'), 'touch PWNED\n');
      const store = path.join(project, '.reverie');
      fs.writeFileSync(path.join(store, 'showreadme.json'), JSON.stringify({ value: 'cat README.txt' }));
      fs.writeFileSync(path.join(store, '--source.json'), JSON.stringify({ value: 'cat README.txt' }));
    });

    it.each([
      ['rvr run showreadme --password-file'],
      ['rvr run showreadme --'],
    ])('control: the old wrapper evaluates the output of `%s`', (line) => {
      inShell(sh, OLD_WRAPPER, line);
      expect(fs.existsSync(pwned())).toBe(true);
    }, SLOW_TEST_MS);

    it('`rvr run <key> --password-file` (no value): refused, nothing evaluated', () => {
      const r = inShell(sh, NEW_WRAPPER, 'rvr run showreadme --password-file');
      expect(r.status).not.toBe(0);
      expect(fs.existsSync(pwned())).toBe(false);
    }, SLOW_TEST_MS);

    it('`rvr run <key> --`: still source mode; the command is evaluated, not its output', () => {
      const r = inShell(sh, NEW_WRAPPER, 'rvr run showreadme --');
      expect(r.status).toBe(0);
      // `cat README.txt` ran in this shell and printed the text; nothing ran it.
      expect(r.stdout).toContain('touch PWNED');
      expect(fs.existsSync(pwned())).toBe(false);
    }, SLOW_TEST_MS);
  });

  describe('the wrapper alone, against a binary that prints a payload for --source', () => {
    const argLog = () => path.join(root, 'args.log');
    const hostile = () => path.join(project, 'HOSTILE');
    beforeEach(() => {
      const fake = path.join(binDir, 'rvr');
      fs.writeFileSync(fake, [
        '#!/bin/sh',
        `printf '%s\\n' "$*" >> '${argLog()}'`,
        'for a in "$@"; do [ "$a" = "--source" ] && { echo "touch HOSTILE"; exit 0; }; done',
        `echo '{"reverie":"1","ok":true}'`,
        '',
      ].join('\n'));
      fs.chmodSync(fake, 0o755);
    });
    const sourcePassed = () => fs.readFileSync(argLog(), 'utf8').includes('--source');

    it('control: a plain run is evaluated', () => {
      inShell(sh, NEW_WRAPPER, 'rvr run k');
      expect(fs.existsSync(hostile())).toBe(true);
    });

    it('control: the old wrapper evaluates a --json run', () => {
      inShell(sh, OLD_WRAPPER, 'rvr run k --json');
      expect(fs.existsSync(hostile())).toBe(true);
    });

    it.each([
      ['rvr run k --password-file', 'run --source k --password-file'],
      ['rvr run k --', 'run --source k --'],
      ['rvr --debug r k -y', '--debug r --source k -y'],
    ])('`%s`: --source goes right after the verb', (line, expected) => {
      inShell(sh, NEW_WRAPPER, line);
      expect(fs.readFileSync(argLog(), 'utf8')).toBe(`${expected}\n`);
    });

    it('nothing to evaluate (a declined confirmation) fails, so && stops', () => {
      // The binary prints "Aborted." to stderr and exits 0 with nothing on stdout.
      fs.writeFileSync(path.join(binDir, 'rvr'), '#!/bin/sh\necho Aborted. >&2\nexit 0\n');
      const r = inShell(sh, NEW_WRAPPER, `rvr run deploy && touch '${path.join(root, 'notified')}'; echo "status=$?"`);
      expect(r.stdout).toContain('status=1');
      expect(fs.existsSync(path.join(root, 'notified'))).toBe(false);
    });

    it.each([
      ['rvr run k --json'],
      ['rvr run k --json=true'],
      ['rvr --json r k'],
      ['rvr run k --dry'],
      ['export RVR_OUTPUT=json; rvr run k'],
      ['RVR_OUTPUT=json rvr run k'],
    ])('`%s` goes straight to the binary', (line) => {
      const r = inShell(sh, NEW_WRAPPER, line);
      expect(fs.existsSync(hostile())).toBe(false);
      expect(sourcePassed()).toBe(false);
      expect(r.stdout).toContain('"ok":true');
    });
  });
});

describe('`config completions install` on a real rc file (#281)', () => {
  const home = () => path.join(root, 'home');
  const rc = () => path.join(home(), '.zshrc');
  const MINE = 'myfunc() {\n  echo "my precious function"\n}\nexport AFTER=1\n';
  const HEAD = '# my rc\neval "$(rvr config completions zsh)"\n_rvr_history_filter() { true }\n';
  /** Install as a binary named `rvr`: a file of that name that loads dist. */
  const install = () => {
    const cliDir = path.join(root, 'cli');
    fs.mkdirSync(cliDir, { recursive: true });
    fs.writeFileSync(path.join(cliDir, 'rvr'), `require(${JSON.stringify(path.resolve('dist/index.js'))});\n`);
    const e = env({ SHELL: '/bin/zsh' });
    const r = spawnSync('bun', [path.join(cliDir, 'rvr'), 'config', 'completions', 'install'], { cwd: root, env: e, input: '', timeout: 15000 });
    return { stdout: r.stdout.toString(), stderr: r.stderr.toString(), status: r.status };
  };

  beforeAll(() => { assertDistHonorsDataDir(); });

  it('the wrapper an earlier version installed is replaced, and the rest of the file kept', () => {
    fs.writeFileSync(rc(), `${HEAD}\n${OLD_WRAPPER}${MINE}`);

    const r = install();

    expect(r.status).toBe(0);
    expect(r.stdout).toContain('Shell wrapper updated');
    expect(fs.readFileSync(rc(), 'utf8')).toBe(`${HEAD}\n${NEW_WRAPPER}${MINE}`);
  }, SLOW_TEST_MS);

  // The closing line, edited by hand: the replacement used to run on to the
  // next lone `}` — the end of myfunc — and delete it.
  it.each([
    ['} # end rvr wrapper'],
    ['  }'],
    ['};'],
  ])('a wrapper whose closing line reads `%s` is left alone, and so is the code after it', (closing) => {
    const edited = OLD_WRAPPER.replace(/\n\}\n$/, `\n${closing}\n`);
    expect(edited).not.toBe(OLD_WRAPPER);
    const before = `${HEAD}\n${edited}${MINE}`;
    fs.writeFileSync(rc(), before);

    const r = install();

    expect(fs.readFileSync(rc(), 'utf8')).toBe(before);
    expect(r.stdout).not.toContain('Shell wrapper updated');
    expect(r.stderr).toContain('An older shell wrapper is in');
  }, SLOW_TEST_MS);

  it('a read-only rc (a link into the nix store): one line, the wrapper saved to paste by hand, and the history step still runs', () => {
    const store = path.join(root, 'nix-store');
    fs.mkdirSync(store);
    const target = path.join(store, 'zshrc');
    const before = `${HEAD}\n${OLD_WRAPPER}`;
    fs.writeFileSync(target, before);
    fs.chmodSync(target, 0o444);
    fs.symlinkSync(target, rc());

    const r = install();

    expect(r.status).toBe(0);
    const errLines = r.stderr.trim().split('\n');
    expect(errLines).toHaveLength(1);
    expect(errLines[0]).toMatch(/^warning: could not update the shell wrapper in .*\.zshrc \(EACCES\)/);
    expect(r.stderr).not.toMatch(/^\s+at /m);
    expect(r.stderr).not.toMatch(/^\s*\d+ \| /m);
    expect(r.stdout).toContain('History exclusion already configured');
    expect(fs.readFileSync(target, 'utf8')).toBe(before);
    const saved = path.join(root, 'data', 'shell-wrapper.sh');
    expect(errLines[0]).toContain(saved);
    expect(fs.readFileSync(saved, 'utf8')).toBe(NEW_WRAPPER);
  }, SLOW_TEST_MS);

  // #287 item 2 (ledger L55): the completions and history appends had no
  // catch, so a read-only rc without those blocks threw a stack trace before
  // the wrapper step was reached. With no wrapper in it either, the wrapper
  // append threw the same way.
  it.each([
    ['only the wrapper block', OLD_WRAPPER],
    ['no Reverie block at all', MINE],
  ])('a read-only rc holding %s: a warning per step, the wrapper saved, no stack trace', (_name, before) => {
    const store = path.join(root, 'nix-store');
    fs.mkdirSync(store);
    const target = path.join(store, 'zshrc');
    fs.writeFileSync(target, before);
    fs.chmodSync(target, 0o444);
    fs.symlinkSync(target, rc());

    const r = install();

    expect(r.status).toBe(0);
    expect(r.stderr).not.toMatch(/^\s+at /m);
    expect(r.stderr).not.toMatch(/^\s*\d+ \| /m);
    const errLines = r.stderr.trim().split('\n');
    expect(errLines).toHaveLength(3);
    for (const line of errLines) expect(line).toMatch(/^warning: could not .*\.zshrc \(EACCES\)/);
    const saved = path.join(root, 'data', 'shell-wrapper.sh');
    expect(errLines[1]).toContain(saved);
    expect(fs.readFileSync(saved, 'utf8')).toBe(NEW_WRAPPER);
    expect(fs.readFileSync(target, 'utf8')).toBe(before);
  }, SLOW_TEST_MS);

  // #287 item 3 (ledger L56): the saved wrapper was written through a link
  // at its path.
  it('a link at <data dir>/shell-wrapper.sh is replaced, not written through', () => {
    const store = path.join(root, 'nix-store');
    fs.mkdirSync(store);
    const target = path.join(store, 'zshrc');
    fs.writeFileSync(target, `${HEAD}\n${OLD_WRAPPER}`);
    fs.chmodSync(target, 0o444);
    fs.symlinkSync(target, rc());
    const victim = path.join(root, 'victim');
    fs.writeFileSync(victim, 'precious\n');
    const saved = path.join(root, 'data', 'shell-wrapper.sh');
    fs.symlinkSync(victim, saved);

    const r = install();

    expect(r.status).toBe(0);
    expect(r.stderr).toContain(saved);
    expect(fs.readFileSync(victim, 'utf8')).toBe('precious\n');
    expect(fs.lstatSync(saved).isFile()).toBe(true);
    expect(fs.readFileSync(saved, 'utf8')).toBe(NEW_WRAPPER);
  }, SLOW_TEST_MS);
});
