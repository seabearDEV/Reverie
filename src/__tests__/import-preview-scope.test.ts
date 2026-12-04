// #305 F29: an unscoped import preview outside any project diffed the file
// against the global store, while the apply it previews refuses there
// (PROJECT_UNRESOLVED): the preview showed changes no import would make.
// Both previews now resolve the written store as the apply does, before
// anything that relabels an error as the file's fault. `-G` is unchanged.
//
// Spawns the built dist (assumes `bun run build` has run) with a private
// HOME, RVR_DATA_DIR and a working directory in no project.

import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { assertDistHonorsDataDir } from './helpers/spawnGuard';
import { openMcpSession, type McpSession, type McpToolResult } from './helpers/mcpSession';

const CLI = path.resolve('dist/index.js');

let root: string;
let home: string;
let dataDir: string;
let cwd: string;
let file: string;
let session: McpSession | undefined;

function env(): NodeJS.ProcessEnv {
  const e: Record<string, string | undefined> = { ...process.env, HOME: home, RVR_DATA_DIR: dataDir, GIT_CONFIG_NOSYSTEM: '1' };
  for (const name of ['RVR_NO_PROJECT', 'RVR_PROJECT', 'RVR_PROJECT_DIR', 'RVR_SESSION', 'RVR_OUTPUT', 'DEBUG']) delete e[name];
  for (const name of Object.keys(e)) if (name.startsWith('GIT_') && name !== 'GIT_CONFIG_NOSYSTEM') delete e[name];
  return e as NodeJS.ProcessEnv;
}

function rvr(args: string[]) {
  const r = spawnSync('bun', [CLI, ...args], { cwd, env: env(), input: '' });
  return { stdout: r.stdout.toString(), stderr: r.stderr.toString(), status: r.status };
}

function json(args: string[]): { ok: boolean; code: string | undefined; result: unknown; status: number | null } {
  const r = rvr(['--json', ...args]);
  const envelope = JSON.parse(r.stdout) as { ok: boolean; result?: unknown; error?: { code: string } };
  return { ok: envelope.ok, code: envelope.error?.code, result: envelope.result, status: r.status };
}

/** The global store's files, byte for byte. */
function globalStore(): Record<string, string> {
  const dir = path.join(dataDir, 'store');
  const out: Record<string, string> = {};
  if (fs.existsSync(dir)) for (const n of fs.readdirSync(dir).sort()) {
    const p = path.join(dir, n);
    if (fs.statSync(p).isFile()) out[n] = fs.readFileSync(p).toString('base64');
  }
  return out;
}

function mcpCode(r: McpToolResult): string | undefined {
  const block = r.content[1]?.text;
  if (!block) return undefined;
  return (JSON.parse(block.replace(/^```json\n/, '').replace(/\n```$/, '')) as { code?: string }).code;
}

const DATA = { entries: { 'ent.a': 'from the file', 'ent.new': 'added' } };

beforeAll(() => { assertDistHonorsDataDir(); });

beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'reverie-import-preview-scope-')));
  home = path.join(root, 'home');
  dataDir = path.join(root, 'data');
  cwd = path.join(root, 'cwd');
  for (const d of [home, dataDir, cwd]) fs.mkdirSync(d);
  expect(rvr(['set', '-G', 'ent.a', 'global value']).status).toBe(0);
  file = path.join(root, 'in.json');
  // The CLI's `data import entries` reads a file without an export envelope as the entries map itself.
  fs.writeFileSync(file, JSON.stringify(DATA.entries));
});

afterEach(() => {
  session?.close();
  session = undefined;
  fs.rmSync(root, { recursive: true, force: true });
});

describe('an unscoped import preview outside any project refuses as its apply does (#305 F29)', () => {
  it('CLI: replace and merge previews answer PROJECT_UNRESOLVED; -G still previews the global store', () => {
    const before = globalStore();
    for (const extra of [[], ['--merge']]) {
      expect({ extra, ...json(['data', 'import', 'entries', file, '--preview', ...extra]) })
        .toMatchObject({ extra, ok: false, code: 'PROJECT_UNRESOLVED', status: 1 });
    }
    // The apply it previews refuses the same way.
    expect(json(['data', 'import', 'entries', file, '--force'])).toMatchObject({ ok: false, code: 'PROJECT_UNRESOLVED' });
    const g = rvr(['data', 'import', 'entries', file, '--preview', '-G']);
    expect(g.status).toBe(0);
    expect(g.stdout).toMatch(/\[add\]\s+ent\.new: added/);
    expect(globalStore()).toEqual(before);
  });

  it('MCP: reverie_import preview with no scope answers PROJECT_UNRESOLVED; scope global still previews', async () => {
    const before = globalStore();
    session = await openMcpSession({ cwd, env: env() });
    for (const merge of [true, false]) {
      const r = await session.call('reverie_import', { data: DATA.entries, type: 'entries', merge, preview: true });
      expect({ merge, isError: r.isError, code: mcpCode(r) }).toEqual({ merge, isError: true, code: 'PROJECT_UNRESOLVED' });
    }
    const g = await session.call('reverie_import', { data: DATA.entries, type: 'entries', preview: true, scope: 'global' });
    expect(g.isError).toBeFalsy();
    expect(g.content[0]!.text).toMatch(/\[add\]\s+ent\.new: added/);
    expect(globalStore()).toEqual(before);
  });
});
