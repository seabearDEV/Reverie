import type { Mock } from 'bun:test';
import { lintEntries } from '../commands/lint';
import { getEntriesFlat } from '../storage';
import { configureOutput, buildEnvelope } from '../utils/output';
import { findProjectFile } from '../store';
import fs from 'fs';
import * as realStorage from '../storage';
import * as realStore from '../store';
import * as realAlias from '../alias';
import * as realTrackedKeys from '../utils/trackedKeys';
import * as realFormatting from '../formatting';
import * as realFs from 'fs';

// #305 F96: the modules this file mocks, as they are before it does, to put
// back after it: a `bun test` run without --isolate takes the next file in
// this process, which would read these mocks (lint-seed-quality's
// interpolation read a mocked fs). bun:test runs vi.mock in source order,
// so these copies are of the real exports.
const realModules: Record<string, Record<string, unknown>> = {
  '../storage': { ...realStorage },
  '../store': { ...realStore },
  '../alias': { ...realAlias },
  '../utils/trackedKeys': { ...realTrackedKeys },
  '../formatting': { ...realFormatting },
  fs: { ...realFs },
};
afterAll(() => {
  for (const [id, exports] of Object.entries(realModules)) vi.mock(id, () => exports);
});

vi.mock('../storage', () => ({
  getEntriesFlat: vi.fn(() => ({})),
  // #280: every entry here is in one store, and no value holds a reference.
  entryStoreOf: vi.fn(() => () => 'project'),
  getValueWithStore: vi.fn(() => { throw new Error('getValueWithStore is not mocked in this suite'); }),
}));

vi.mock('../store', () => ({
  // #256: setConfirm's read of both stores; not used here. A throw, so a
  // call can never fall through to the real store.
  inspectBothStores: vi.fn(() => { throw new Error('inspectBothStores is not mocked in this suite'); }),
  findProjectFile: vi.fn(() => null),
  hasProjectStore: vi.fn(() => false),
  clearProjectFileCache: vi.fn(),
}));

// #305 L42/L44: no alias in front of an entry, and no git, in this suite.
vi.mock('../alias', () => ({
  aliasesOverEntriesIn: vi.fn(() => []),
  loadAliases: vi.fn(() => ({})),
}));

vi.mock('../utils/trackedKeys', () => ({
  projectTrackedPairs: vi.fn(() => []),
  TRACKED_PAIR_FIX: 'Git tracks both files.',
}));

vi.mock('../formatting', () => ({
  color: {
    green: (s: string) => `[green]${s}[/green]`,
    gray: (s: string) => `[gray]${s}[/gray]`,
    yellow: (s: string) => `[yellow]${s}[/yellow]`,
    bold: (s: string) => `[bold]${s}[/bold]`,
    red: (s: string) => `[red]${s}[/red]`,
    cyan: (s: string) => `[cyan]${s}[/cyan]`,
  },
}));

vi.mock('fs', () => ({
  default: { readFileSync: vi.fn(), existsSync: vi.fn(() => false), statSync: vi.fn(() => ({ isFile: () => true })) },
  readFileSync: vi.fn(),
  statSync: vi.fn(() => ({ isFile: () => true })),
  existsSync: vi.fn(() => false),
}));

const mockGetEntriesFlat = getEntriesFlat as Mock<typeof getEntriesFlat>;
const mockFindProjectFile = findProjectFile as Mock<typeof findProjectFile>;
const mockReadFileSync = fs.readFileSync as Mock<typeof fs.readFileSync>;

beforeEach(() => {
  vi.clearAllMocks();
  vi.spyOn(console, 'log').mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('lintEntries', () => {
  it('reports no issues when all entries use recommended namespaces', () => {
    mockGetEntriesFlat.mockReturnValue({
      'project.name': 'test',
      'commands.build': 'npm run build',
      'arch.storage': 'unified store',
    });

    lintEntries();

    expect(console.log).toHaveBeenCalledWith(expect.stringContaining('No schema issues'));
  });

  it('flags entries outside recommended namespaces', () => {
    mockGetEntriesFlat.mockReturnValue({
      'project.name': 'test',
      'custom.key': 'value',
      'random.stuff': 'data',
    });

    lintEntries();

    expect(console.log).toHaveBeenCalledWith(expect.stringContaining('2 entries outside'));
    expect(console.log).toHaveBeenCalledWith(expect.stringContaining('custom'));
    expect(console.log).toHaveBeenCalledWith(expect.stringContaining('random'));
  });

  // #305 F34: the note pointed at custom namespaces in a legacy
  // .codexcli.json, a file no store has after migration.
  it('the namespace note says what is true of a .reverie/ store', () => {
    mockGetEntriesFlat.mockReturnValue({ 'custom.key': 'value' });
    lintEntries();
    const out = (console.log as Mock<typeof console.log>).mock.calls.map(c => String(c[0])).join('\n');
    expect(out).toContain('.reverie/ stores have no custom namespaces; these are warnings only.');
    expect(out).not.toContain('.codexcli.json');
  });

  // #305 F33: --seed-quality said "See conventions.seedDensity for the
  // principle", an entry of Reverie's own store that no other store has.
  it('--seed-quality states the principle instead of pointing at an entry', () => {
    mockGetEntriesFlat.mockReturnValue({ 'arch.overview': 'This is the architecture.' });
    lintEntries({ seedQuality: true });
    const out = (console.log as Mock<typeof console.log>).mock.calls.map(c => String(c[0])).join('\n');
    // #305 F109: and one warning is counted as one.
    expect(out).toContain('1 seed-quality warning (consider rewriting):');
    expect(out).not.toContain('warnings (consider');
    expect(out).toContain('[gray]\nAn entry should carry what a model could not infer: paths, identifiers, decisions.[/gray]');
    expect(out).toContain('[gray]Warnings are soft — some entries are necessarily low-amplification and that\'s fine.[/gray]');
    expect(out).not.toContain('seedDensity');
  });

  // #305 F109: more than one, the plural.
  it('--seed-quality counts two warnings in the plural', () => {
    mockGetEntriesFlat.mockReturnValue({ 'arch.overview': 'This is the architecture.', 'arch.notes': 'This is the architecture.' });
    lintEntries({ seedQuality: true });
    const out = (console.log as Mock<typeof console.log>).mock.calls.map(c => String(c[0])).join('\n');
    expect(out).toContain('2 seed-quality warnings (consider rewriting):');
  });

  // #305 F71: "1 entries outside", "(1 entries)".
  it('one entry outside, one in a namespace: singular counts', () => {
    mockGetEntriesFlat.mockReturnValue({ 'custom.key': 'value', 'other.a': 'x', 'other.b': 'y' });
    lintEntries();
    const out = (console.log as Mock<typeof console.log>).mock.calls.map(c => String(c[0])).join('\n');
    expect(out).toContain('3 entries outside recommended namespaces');
    expect(out).toContain('[yellow]custom[/yellow] (1 entry)');
    expect(out).toContain('[yellow]other[/yellow] (2 entries)');
    expect(out).not.toContain('1 entries');
  });

  it('groups issues by namespace', () => {
    mockGetEntriesFlat.mockReturnValue({
      'bad.one': 'a',
      'bad.two': 'b',
      'other.thing': 'c',
    });

    lintEntries();

    // 3 total issues, grouped under "bad" and "other"
    expect(console.log).toHaveBeenCalledWith(expect.stringContaining('3 entries'));
  });

  it('outputs JSON when --json is set', () => {
    mockGetEntriesFlat.mockReturnValue({
      'project.name': 'test',
      'custom.key': 'value',
    });

    configureOutput({ json: true, command: 'lint' });
    lintEntries({});

    const parsed = buildEnvelope().result as { issues: { key: string; namespace: string }[]; allowed: string[] };
    expect(parsed.issues).toHaveLength(1);
    expect(parsed.issues[0].namespace).toBe('custom');
    expect(parsed.allowed).toContain('project');
    expect(parsed.allowed).toContain('commands');
  });

  it('outputs empty issues array in JSON when all valid', () => {
    mockGetEntriesFlat.mockReturnValue({ 'project.name': 'test' });

    configureOutput({ json: true, command: 'lint' });
    lintEntries({});

    const parsed = buildEnvelope().result as { issues: unknown[] };
    expect(parsed.issues).toHaveLength(0);
  });

  it('allows system namespace', () => {
    mockGetEntriesFlat.mockReturnValue({
      'system.llm.instructions': 'custom prompt',
    });

    lintEntries();

    expect(console.log).toHaveBeenCalledWith(expect.stringContaining('No schema issues'));
  });

  it('supports custom namespaces from _schema in project file', () => {
    mockFindProjectFile.mockReturnValue('/project/.codexcli.json');
    mockReadFileSync.mockReturnValue(JSON.stringify({
      entries: {},
      aliases: {},
      confirm: {},
      _schema: { namespaces: ['custom', 'myapp'] },
    }));
    mockGetEntriesFlat.mockReturnValue({
      'custom.key': 'value',
      'myapp.setting': 'data',
      'unknown.ns': 'flagged',
    });

    lintEntries();

    // Only "unknown" should be flagged — custom and myapp are allowed
    expect(console.log).toHaveBeenCalledWith(expect.stringContaining('1 entry outside'));
    expect(console.log).toHaveBeenCalledWith(expect.stringContaining('unknown'));
  });

  it('falls back to defaults when _schema has no namespaces', () => {
    mockFindProjectFile.mockReturnValue('/project/.codexcli.json');
    mockReadFileSync.mockReturnValue(JSON.stringify({
      entries: {},
      aliases: {},
      confirm: {},
      _schema: {},
    }));
    mockGetEntriesFlat.mockReturnValue({ 'custom.key': 'value' });

    lintEntries();

    expect(console.log).toHaveBeenCalledWith(expect.stringContaining('1 entry outside'));
  });

  it('falls back to defaults when project file parse fails', () => {
    mockFindProjectFile.mockReturnValue('/project/.codexcli.json');
    mockReadFileSync.mockImplementation(() => { throw new Error('read error'); });
    mockGetEntriesFlat.mockReturnValue({ 'custom.key': 'value' });

    lintEntries();

    // Should still work with default namespaces
    expect(console.log).toHaveBeenCalledWith(expect.stringContaining('1 entry outside'));
  });

  it('respects --global flag', () => {
    mockGetEntriesFlat.mockReturnValue({});

    lintEntries({ global: true });

    expect(mockGetEntriesFlat).toHaveBeenCalledWith('global');
  });
});

describe('lintEntries — keys that cannot both be stored (#216)', () => {
  afterEach(() => { process.exitCode = 0; });

  it('flags a pair that differs only by case and fails the command', () => {
    mockGetEntriesFlat.mockReturnValue({ 'arch.authFlow': 'alice', 'arch.authflow': 'bob', 'arch.api': 'x' });
    lintEntries();
    const out = (console.log as Mock<typeof console.log>).mock.calls.map(c => String(c[0])).join('\n');
    expect(out).toContain('1 pair of keys cannot both be stored');
    expect(out).toContain("'arch.authFlow' and 'arch.authflow'");
    expect(out).toContain('Rename or remove one key of each pair.');
    expect(process.exitCode).toBe(1);
  });

  it('JSON: the pair is in the payload and the envelope fails with INVALID_INPUT', () => {
    mockGetEntriesFlat.mockReturnValue({ 'arch.authFlow': 'alice', 'arch.authflow': 'bob' });
    configureOutput({ json: true, command: 'lint' });
    lintEntries({ json: true });
    const env = buildEnvelope();
    expect(env.ok).toBe(false);
    expect(env.error?.code).toBe('INVALID_INPUT');
    expect((env.result as { caseCollisions: { keys: string[] }[] }).caseCollisions).toEqual([{ keys: ['arch.authFlow', 'arch.authflow'] }]);
    configureOutput({ json: false, command: 'lint' });
  });

  // #305 F73: a disk that keeps both (Linux) stores keys a disk that folds
  // names (APFS) reads as one, by Unicode form or by a letter such as a long
  // s. Import refused such a pair; lint reported only case pairs.
  describe('a pair a disk that folds names reads as one, case aside (#305 F73)', () => {
    const LONG_S = String.fromCodePoint(0x17f);
    const NFC = `caf${String.fromCodePoint(0xe9)}`;

    it('is reported as a pair that cannot both be stored, and fails the command', () => {
      mockGetEntriesFlat.mockReturnValue({ 'k.sx': 'one', [`k.${LONG_S}x`]: 'two', [`n.${NFC}`]: 'nfc', [`n.${NFC.normalize('NFD')}`]: 'nfd', 'arch.api': 'x' });
      lintEntries();
      const out = (console.log as Mock<typeof console.log>).mock.calls.map(c => String(c[0])).join('\n');
      expect(out).toContain('2 pairs of keys cannot both be stored');
      expect(out).toContain(`'k.sx' and 'k.${LONG_S}x'`);
      expect(out).toContain(`On a disk that folds names (APFS) each pair is one file. Rename or remove one key of each pair.`);
      expect(process.exitCode).toBe(1);
    });

    it('beside a case pair: both listed, one fix that names both disks', () => {
      mockGetEntriesFlat.mockReturnValue({ 'arch.authFlow': 'alice', 'arch.authflow': 'bob', 'k.sx': 'one', [`k.${LONG_S}x`]: 'two' });
      lintEntries();
      const out = (console.log as Mock<typeof console.log>).mock.calls.map(c => String(c[0])).join('\n');
      expect(out).toContain('2 pairs of keys cannot both be stored');
      expect(out).toContain("'arch.authFlow' and 'arch.authflow'");
      expect(out).toContain(`'k.sx' and 'k.${LONG_S}x'`);
      expect(out).toContain('(default macOS, Windows)');
      expect(out).toContain('(APFS)');
      expect(out).toContain('Rename or remove one key of each pair.');
      expect(process.exitCode).toBe(1);
    });

    it('JSON: in caseCollisions, marked form, and the envelope fails with INVALID_INPUT', () => {
      mockGetEntriesFlat.mockReturnValue({ 'k.sx': 'one', [`k.${LONG_S}x`]: 'two' });
      configureOutput({ json: true, command: 'lint' });
      lintEntries({ json: true });
      const env = buildEnvelope();
      expect(env.ok).toBe(false);
      expect(env.error?.code).toBe('INVALID_INPUT');
      expect(env.error?.message).toContain(`'k.sx' and 'k.${LONG_S}x'`);
      expect((env.result as { caseCollisions: unknown[] }).caseCollisions).toEqual([{ keys: ['k.sx', `k.${LONG_S}x`], form: true }]);
      configureOutput({ json: false, command: 'lint' });
    });
  });

  it('a store with no such pair is unaffected', () => {
    mockGetEntriesFlat.mockReturnValue({ 'arch.api': 'x', 'arch.api2': 'y', 'archive.old': 'z' });
    process.exitCode = 0;
    lintEntries();
    const out = (console.log as Mock<typeof console.log>).mock.calls.map(c => String(c[0])).join('\n');
    expect(out).not.toContain('cannot both be stored');
    expect(process.exitCode).toBe(0);
  });
});
