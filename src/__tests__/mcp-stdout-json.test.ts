// #305 F104: the MCP server's stdout is the JSON-RPC stream. A tool call
// that reached a console line shared with the CLI wrote a line there that
// is not JSON: `reverie_set` with `alias` printed "Alias 'x' added
// successfully." (alias.ts), and with DEBUG=true every debug() line went
// there too. Every stdout line of a session is now a JSON-RPC message; the
// console lines go to stderr.
//
// Both entries, as a client starts them: dist/mcp-server.js and
// `rvr mcp-server` (dist/index.js). Assumes `bun run build` has run.

import { spawn } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { assertDistHonorsDataDir } from './helpers/spawnGuard';

const SLOW_TEST_MS = 60_000;

let root: string;
beforeAll(() => { assertDistHonorsDataDir(); });
beforeEach(() => { root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'reverie-mcp-stdout-'))); });
afterEach(() => { fs.rmSync(root, { recursive: true, force: true }); });

interface Session { stdout: string; stderr: string; replies: Map<number, { result?: { isError?: boolean } }> }

/** One session: initialize, then each call in turn, then end the input and wait for the exit. */
async function session(entry: string[], calls: [string, Record<string, unknown>][]): Promise<Session> {
  const home = path.join(root, 'home');
  const proj = path.join(root, 'proj');
  for (const d of [home, path.join(root, 'data'), path.join(proj, '.reverie')]) fs.mkdirSync(d, { recursive: true });
  const env: Record<string, string | undefined> = { ...process.env, HOME: home, RVR_DATA_DIR: path.join(root, 'data'), DEBUG: 'true', NO_COLOR: '1' };
  for (const name of ['RVR_NO_PROJECT', 'RVR_PROJECT', 'RVR_PROJECT_DIR', 'RVR_SESSION', 'RVR_OUTPUT', 'FORCE_COLOR']) delete env[name];
  const proc = spawn('bun', entry, { cwd: proj, env: env as NodeJS.ProcessEnv, stdio: ['pipe', 'pipe', 'pipe'] });
  const out: Session = { stdout: '', stderr: '', replies: new Map() };
  const waiting = new Map<number, () => void>();
  proc.stderr.on('data', (c: Buffer) => { out.stderr += c.toString(); });
  proc.stdout.on('data', (c: Buffer) => {
    out.stdout += c.toString();
    for (const line of out.stdout.split('\n')) {
      try {
        const msg = JSON.parse(line) as { id?: number; result?: { isError?: boolean } };
        if (typeof msg.id === 'number' && !out.replies.has(msg.id)) { out.replies.set(msg.id, msg); waiting.get(msg.id)?.(); }
      } catch { /* not a message (yet) */ }
    }
  });
  const exited = new Promise<void>(resolve => { proc.on('exit', () => { resolve(); }); });
  let id = 0;
  const request = (method: string, params: unknown) => new Promise<void>((resolve, reject) => {
    const n = ++id;
    const timer = setTimeout(() => { reject(new Error(`${method} timed out`)); }, 20_000);
    waiting.set(n, () => { clearTimeout(timer); resolve(); });
    proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: n, method, params }) + '\n');
  });
  await request('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'test', version: '1.0' } });
  proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
  for (const [tool, args] of calls) await request('tools/call', { name: tool, arguments: args });
  proc.stdin.end();
  await exited;
  return out;
}

describe("the MCP server's stdout holds JSON-RPC only (#305 F104)", () => {
  it.each([
    ['dist/mcp-server.js', ['dist/mcp-server.js']],
    ['rvr mcp-server', ['dist/index.js', 'mcp-server']],
  ])('%s: every stdout line is JSON, with an alias set and DEBUG=true', async (_name, entry) => {
    const s = await session(entry.map(e => (e.startsWith('dist/') ? path.resolve(e) : e)), [
      ['reverie_set', { key: 'k.a', value: 'v', alias: 'ka' }],
      ['reverie_get', { key: 'ka' }],
      ['reverie_alias_list', {}],
    ]);
    // The calls ran, and succeeded.
    expect([...s.replies.keys()].sort()).toEqual([1, 2, 3, 4]);
    for (const n of [2, 3, 4]) expect(s.replies.get(n)?.result?.isError, `call ${n}`).toBeFalsy();
    const lines = s.stdout.split('\n').filter(l => l !== '');
    const notJson = lines.filter(l => { try { JSON.parse(l); return false; } catch { return true; } });
    expect(notJson).toEqual([]);
    // What used to land in stdout is on stderr.
    expect(s.stderr).toContain("Alias 'ka' added successfully.");
    expect(s.stderr).toContain('[DEBUG]');
  }, SLOW_TEST_MS);
});
