// #305 F46 (release audit): a value set with `--encrypt` (CLI) or
// `encrypt: true` (MCP) was written to the audit log as given, before
// encryption, in the row's `after` and `params.value`, and `reverie_audit`
// printed it, with no password, from any project. A refused encrypted set
// logged it too. The row now holds `[encrypted]`, decided by the request's
// encrypt flag, not by whether the write succeeded; and an encrypted set is
// never tagged redundant (both sides read `[encrypted]`).
//
// Spawns the built dist (assumes `bun run build` has run) with a private
// HOME, RVR_DATA_DIR and project.

import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { assertDistHonorsDataDir } from './helpers/spawnGuard';
import { openMcpSession, type McpSession, type McpToolResult } from './helpers/mcpSession';

const CLI = path.resolve('dist/index.js');
const SECRETS = ['cli-secret-one', 'cli-secret-two', 'mcp-secret-one', 'mcp-secret-two'];

let root: string;
let home: string;
let dataDir: string;
let proj: string;
let session: McpSession | undefined;

function env(): NodeJS.ProcessEnv {
  const e: Record<string, string | undefined> = { ...process.env, HOME: home, RVR_DATA_DIR: dataDir, RVR_AGENT_NAME: 'test-agent', GIT_CONFIG_NOSYSTEM: '1' };
  for (const name of ['RVR_NO_PROJECT', 'RVR_PROJECT', 'RVR_PROJECT_DIR', 'RVR_SESSION', 'RVR_OUTPUT', 'XDG_CONFIG_HOME']) delete e[name];
  for (const name of Object.keys(e)) if (name.startsWith('GIT_') && name !== 'GIT_CONFIG_NOSYSTEM') delete e[name];
  return e as NodeJS.ProcessEnv;
}

function rvr(args: string[]) {
  const r = spawnSync('bun', [CLI, ...args], { cwd: proj, env: env(), input: '' });
  return { stdout: r.stdout.toString(), stderr: r.stderr.toString(), status: r.status };
}

const auditFile = () => path.join(dataDir, 'audit.jsonl');
const rows = (): { tool: string; key?: string; after?: string; params?: Record<string, unknown>; redundant?: boolean }[] =>
  fs.existsSync(auditFile()) ? fs.readFileSync(auditFile(), 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l) as never) : [];
const text = (r: McpToolResult) => r.content.map(c => c.text).join('\n');

/** The MCP server appends its rows without waiting: wait, with the session open, until `n` set rows are there. */
async function setRows(n: number): Promise<void> {
  for (let i = 0; i < 100 && rows().filter(r => r.tool === 'reverie_set').length < n; i++) await new Promise(res => setTimeout(res, 50));
  expect(rows().filter(r => r.tool === 'reverie_set').length).toBeGreaterThanOrEqual(n);
}

beforeAll(() => {
  assertDistHonorsDataDir();
});

beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'reverie-audit-encrypted-')));
  home = path.join(root, 'home');
  dataDir = path.join(root, 'data');
  proj = path.join(root, 'proj');
  for (const d of [home, dataDir, proj]) fs.mkdirSync(d);
  fs.writeFileSync(path.join(root, 'pw'), 'hunter2\n', { mode: 0o600 }); // --password-file refuses a world-readable file
  expect(rvr(['init', '--no-scan', '--no-claude', '--no-agents']).status).toBe(0);
});

afterEach(() => {
  session?.close();
  session = undefined;
  fs.rmSync(root, { recursive: true, force: true });
});

describe('an encrypted value never reaches the audit log (#305 F46)', () => {
  it('CLI and MCP, written or refused: no row holds the value, and reverie_audit prints none', async () => {
    expect(rvr(['set', 'cli.one', SECRETS[0]!, '--encrypt', '--password-file', path.join(root, 'pw')]).status).toBe(0);
    expect(rvr(['set', 'cli.two', SECRETS[1]!, '--encrypt', '--password-file', path.join(root, 'no-such-file')]).status).not.toBe(0);
    session = await openMcpSession({ cwd: proj, env: env() });
    expect((await session.call('reverie_set', { key: 'mcp.one', value: SECRETS[2]!, encrypt: true, password: 'hunter2' })).isError).toBeFalsy();
    expect((await session.call('reverie_set', { key: 'mcp.two', value: SECRETS[3]!, encrypt: true })).isError).toBe(true);
    await setRows(4);
    const shown = text(await session.call('reverie_audit', { limit: 50, include_test: true, detailed: true }));
    expect(shown).toContain('mcp.one');
    const raw = fs.readFileSync(auditFile(), 'utf8');
    for (const secret of SECRETS) {
      expect({ secret, inLog: raw.includes(secret), inAudit: shown.includes(secret) }).toEqual({ secret, inLog: false, inAudit: false });
    }
    for (const key of ['cli.one', 'mcp.one']) {
      const row = rows().find(r => r.tool === 'reverie_set' && r.key === key)!;
      expect({ key, after: row.after, value: row.params?.value, encrypt: row.params?.encrypt }).toEqual({ key, after: '[encrypted]', value: '[encrypted]', encrypt: true });
    }
  });

  // #305 F98: reverie_get with decrypt reads the decrypted text, so a `:?`
  // guard in it fails the call with the guard's message, and the server
  // recorded the failed call's text as the row's `error`.
  it('a decrypting read that fails keeps the decrypted text out of the log, CLI and MCP', async () => {
    const guard = 'GUARD-TEXT-FROM-THE-SECRET';
    expect(rvr(['set', 'enc.k', `run \${NOPE:?${guard}}`, '--encrypt', '--password-file', path.join(root, 'pw')]).status).toBe(0);
    const cli = rvr(['get', 'enc.k', '-d', '--password-file', path.join(root, 'pw')]);
    expect(cli.status).toBe(1);
    expect(cli.stderr).toContain(guard);
    session = await openMcpSession({ cwd: proj, env: env() });
    const got = await session.call('reverie_get', { key: 'enc.k', decrypt: true, password: 'hunter2' });
    expect(got.isError).toBe(true);
    expect(text(got)).toContain(guard);   // the response is unchanged: the caller decrypted it
    const wrong = await session.call('reverie_get', { key: 'enc.k', decrypt: true, password: 'wrong' });
    expect(text(wrong)).toContain('Decryption failed');
    interface Row { src?: string; tool: string; error?: string; params?: Record<string, unknown> }
    const gets = (src: string) => (rows() as Row[]).filter(r => r.tool === 'reverie_get' && r.src === src);
    for (let i = 0; i < 100 && gets('mcp').length < 2; i++) await new Promise(res => setTimeout(res, 50));
    expect(gets('mcp').map(r => r.error)).toEqual(['[encrypted]', '[encrypted]']);
    expect(gets('mcp').map(r => r.params?.password)).toEqual(['[redacted]', '[redacted]']);
    // The CLI's row has no message: `get -d` prints its failure, it does not throw it.
    expect(gets('cli').map(r => r.error)).toEqual([undefined]);
    expect(fs.readFileSync(auditFile(), 'utf8')).not.toContain(guard);
  });

  it('setting an encrypted entry again is not tagged redundant', () => {
    for (let i = 0; i < 2; i++) expect(rvr(['set', 'cli.one', SECRETS[0]!, '--encrypt', '--password-file', path.join(root, 'pw')]).status).toBe(0);
    const sets = rows().filter(r => r.tool === 'reverie_set' && r.key === 'cli.one');
    expect(sets).toHaveLength(2);
    expect(sets.map(r => r.redundant)).toEqual([undefined, undefined]);
  });
});
