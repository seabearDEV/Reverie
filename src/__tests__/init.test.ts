/**
 * Integration tests for the enhanced `rvr init` command.
 */
import { execFileSync } from 'child_process';
import fs from 'fs';
import path from 'path';
import os from 'os';
import { readDirectoryStore } from './helpers/readStoreState';
import { assertDistHonorsDataDir } from './helpers/spawnGuard';

let tmpDir: string;
let dataDir: string;

beforeAll(() => {
  assertDistHonorsDataDir();
});

// v1.10.0: `rvr init` creates a `.reverie/` directory, not a `.codexcli.json`
// file. These helpers read the new layout and reconstitute the legacy shape.
const readProjectData = (dir: string) =>
  readDirectoryStore(path.join(dir, '.reverie'));

const projectStorePath = (dir: string) => path.join(dir, '.reverie');

// Resolve the CLI path relative to the project root (two levels up from __tests__)
const cliPath = path.resolve(import.meta.dirname, '..', '..', 'dist', 'index.js');
const tokenizeCliArgs = (args: string): string[] =>
  args.match(/(?:[^\s"]+|"[^"]*")+/g)?.map((token) => token.replace(/^"|"$/g, '')) ?? [];

const run = (args: string, cwd?: string) => {
  return execFileSync('bun', [cliPath, ...tokenizeCliArgs(args)], {
    cwd: cwd ?? tmpDir,
    // Bun's execFileSync does not pass runtime process.env mutations (like
    // _setup.ts's RVR_DATA_DIR) to the child when `env` is omitted — without
    // an explicit env, telemetry/audit rows land in the real ~/.reverie (#130).
    env: { ...process.env, RVR_DATA_DIR: dataDir },
    timeout: 10000,
  }).toString();
};

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-init-'));
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-init-data-'));
  // Seed a minimal package.json so scaffold has something to detect
  fs.writeFileSync(path.join(tmpDir, 'package.json'), JSON.stringify({
    name: 'init-test',
    description: 'Test project',
    scripts: { build: 'tsc', test: 'vitest' },
    dependencies: { express: '^4' },
    devDependencies: { vitest: '^2', typescript: '^5' },
  }));
  fs.writeFileSync(path.join(tmpDir, 'tsconfig.json'), JSON.stringify({
    compilerOptions: { strict: true },
  }));
  fs.mkdirSync(path.join(tmpDir, 'src/__tests__'), { recursive: true });
  fs.writeFileSync(path.join(tmpDir, 'src/index.ts'), '');
});

afterEach(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
  fs.rmSync(dataDir, { recursive: true, force: true });
});

describe('rvr init — full flow', () => {
  it('creates .codexcli/ with scanned entries', () => {
    const output = run('init');
    expect(output).toContain('Created:');

    const data = readProjectData(tmpDir);
    expect((data.entries as any).project.name).toBe('init-test');
    expect((data.entries as any).project.stack).toContain('Node.js');
    expect((data.entries as any).commands.build).toBe('npm run build');
    expect((data.entries as any).files.entry).toContain('src/index.ts');
    expect((data.entries as any).conventions.types).toContain('strict');
  });

  it('creates CLAUDE.md', () => {
    run('init');
    const claudeMd = fs.readFileSync(path.join(tmpDir, 'CLAUDE.md'), 'utf8');
    expect(claudeMd).toContain('## Bootstrap');
    expect(claudeMd).toContain('reverie_context');
    expect(claudeMd).toContain('reverie_set');
  });

  it('seeds conventions.persistence', () => {
    run('init');
    const data = readProjectData(tmpDir);
    const persistence = (data.entries as any).conventions.persistence;
    expect(persistence).toContain('.reverie');
    expect(persistence).toContain('CLAUDE.md');
    expect(persistence).toContain('MEMORY.md');
  });

  it('detects deps from package.json', () => {
    run('init');
    const data = readProjectData(tmpDir);
    expect((data.entries as any).deps.express).toContain('Express');
    expect((data.entries as any).deps.vitest).toContain('Vitest');
  });
});

describe('rvr init — idempotency', () => {
  it('running twice produces no duplicates', () => {
    run('init');
    const output2 = run('init');
    // Second run: .codexcli/ exists, entries exist, CLAUDE.md exists
    expect(output2).toContain('already exists');
  });

  it('second run does not modify existing entries', () => {
    run('init');
    const first = readProjectData(tmpDir);

    run('init');
    const second = readProjectData(tmpDir);

    // Compare entries (ignoring _meta timestamps)
    delete first._meta;
    delete second._meta;
    expect(second).toEqual(first);
  });
});

describe('rvr init — flags', () => {
  it('--no-scan skips codebase analysis', () => {
    run('init --no-scan');
    const data = readProjectData(tmpDir);
    // Entries should be empty (no scan)
    expect(data.entries).toEqual({});
  });

  it('--no-claude skips CLAUDE.md generation', () => {
    run('init --no-claude');
    expect(fs.existsSync(projectStorePath(tmpDir))).toBe(true);
    expect(fs.existsSync(path.join(tmpDir, 'CLAUDE.md'))).toBe(false);
  });

  it('--force overwrites existing CLAUDE.md', () => {
    fs.writeFileSync(path.join(tmpDir, 'CLAUDE.md'), 'custom content');
    run('init --force');
    const claudeMd = fs.readFileSync(path.join(tmpDir, 'CLAUDE.md'), 'utf8');
    expect(claudeMd).toContain('## Bootstrap');
    expect(claudeMd).not.toContain('custom content');
  });

  it('--remove deletes .codexcli/', () => {
    run('init'); // create it first
    expect(fs.existsSync(projectStorePath(tmpDir))).toBe(true);

    run('init --remove');
    expect(fs.existsSync(projectStorePath(tmpDir))).toBe(false);
  });

  it('--scaffold still works (backward compat)', () => {
    run('init --scaffold');
    const data = readProjectData(tmpDir);
    expect((data.entries as any).project.name).toBe('init-test');
  });

  it('--dry-run previews without writing', () => {
    const output = run('init --dry-run');
    expect(output).toContain('Would scaffold');
    // Files should NOT be created
    expect(fs.existsSync(projectStorePath(tmpDir))).toBe(false);
    expect(fs.existsSync(path.join(tmpDir, 'CLAUDE.md'))).toBe(false);
  });
});

// #305 F32: --dry-run printed "✓ Created: …/.reverie" and wrote nothing.
// F49: it said "Would create CLAUDE.md:" for a file that exists, which init
// leaves alone, and for a link, which init never writes. It says what init
// would do with each file now, and still prints the template (the getting
// started guide sends users to --dry-run for it).
describe('rvr init --dry-run says what init would do (#305 F32, F49)', () => {
  const claudeLine = '## Reverie store';
  const agentsLine = '# Reverie — agent guide';
  const snapshot = () => fs.readdirSync(tmpDir).sort().map(name => {
    const p = path.join(tmpDir, name);
    const st = fs.lstatSync(p);
    return st.isSymbolicLink() ? `${name} -> ${fs.readlinkSync(p)}` : st.isFile() ? `${name}: ${fs.readFileSync(p, 'utf8')}` : `${name}/`;
  });

  it('a fresh directory: "Would create" for the store and both files, no "Created"', () => {
    const before = snapshot();
    const output = run('init --dry-run --no-scan');
    expect(output).toMatch(/^Would create: .*\.reverie$/m);
    expect(output).not.toContain('Created');
    expect(output).toContain('Would create CLAUDE.md:');
    expect(output).toContain('Would create AGENTS.md:');
    expect(output).toContain(claudeLine);
    expect(output).toContain(agentsLine);
    expect(snapshot()).toEqual(before);
  });

  it('an existing store: no line about creating it', () => {
    run('init --no-scan --no-claude --no-agents');
    const output = run('init --dry-run --no-scan --no-claude --no-agents');
    expect(output).not.toContain('Would create');
    expect(output).not.toContain('Created');
  });

  it('CLAUDE.md a regular file, AGENTS.md a link: init leaves the one and never writes the other', () => {
    fs.writeFileSync(path.join(tmpDir, 'CLAUDE.md'), 'mine\n');
    fs.writeFileSync(path.join(tmpDir, 'notes.md'), 'linked\n');
    fs.symlinkSync('notes.md', path.join(tmpDir, 'AGENTS.md'));
    const before = snapshot();
    const output = run('init --dry-run --no-scan');
    expect(output).not.toContain('Would create CLAUDE.md');
    expect(output).not.toContain('Would create AGENTS.md');
    expect(output).toContain('CLAUDE.md exists; init leaves it (--force replaces it). Template:');
    expect(output).toContain('AGENTS.md is a symbolic link: init does not write it, even with --force.');
    expect(output).toContain(claudeLine);
    expect(output).toContain(agentsLine);
    expect(snapshot()).toEqual(before);
  });

  it('with --force: "Would replace" a regular file; a link is still never written', () => {
    fs.writeFileSync(path.join(tmpDir, 'CLAUDE.md'), 'mine\n');
    fs.writeFileSync(path.join(tmpDir, 'notes.md'), 'linked\n');
    fs.symlinkSync('notes.md', path.join(tmpDir, 'AGENTS.md'));
    const before = snapshot();
    const output = run('init --dry-run --no-scan --force');
    expect(output).toContain('Would replace CLAUDE.md:');
    expect(output).not.toContain('Would create AGENTS.md');
    expect(output).toContain('AGENTS.md is a symbolic link: init does not write it, even with --force.');
    expect(output).toContain(claudeLine);
    expect(output).toContain(agentsLine);
    expect(snapshot()).toEqual(before);
  });
});

describe('rvr init — empty directory', () => {
  it('creates .codexcli/ and CLAUDE.md even with no project files', () => {
    const emptyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-init-empty-'));
    try {
      run('init', emptyDir);
      expect(fs.existsSync(projectStorePath(emptyDir))).toBe(true);
      expect(fs.existsSync(path.join(emptyDir, 'CLAUDE.md'))).toBe(true);
    } finally {
      fs.rmSync(emptyDir, { recursive: true, force: true });
    }
  });
});
