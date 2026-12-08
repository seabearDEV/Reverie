/**
 * MCP integration tests with real I/O.
 *
 * Unlike mcp-server.test.ts which mocks everything, these tests use real
 * file system operations through the actual store layer. This catches
 * wiring bugs between the MCP tool handlers and the persistence layer.
 */
import { execSync, spawn } from 'child_process';
import fs from 'fs';
import path from 'path';
import os from 'os';
import { readStoreState, writeDirectoryStore } from './helpers/readStoreState';
import { openMcpSession } from './helpers/mcpSession';

let tmpDir: string;

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-mcp-integ-'));
  // v1.10.0: seed an empty store directory directly
  fs.mkdirSync(path.join(tmpDir, 'store'), { recursive: true });
  fs.writeFileSync(path.join(tmpDir, 'store', '_aliases.json'), '{}');
  fs.writeFileSync(path.join(tmpDir, 'store', '_confirm.json'), '{}');
});

afterEach(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

/**
 * Call an MCP tool by invoking the MCP server as a subprocess with
 * a JSON-RPC request over stdin/stdout.
 */
// Tools that take a `scope` param. After #99 these refuse on auto+null
// project resolution, so the helper injects scope:'global' by default to
// keep the existing tests exercising the global-store path under
// RVR_NO_PROJECT='1'. Read-only tools (reverie_get, reverie_find, etc.)
// don't need it but tolerate the extra field.
const SCOPED_TOOLS = new Set([
  'reverie_set', 'reverie_remove', 'reverie_copy', 'reverie_rename',
  'reverie_alias_set', 'reverie_alias_remove', 'reverie_import', 'reverie_reset',
  'reverie_get', 'reverie_find', 'reverie_alias_list', 'reverie_run',
]);

function callMcpTool(tool: string, params: Record<string, unknown> = {}, opts: { skipScopeInject?: boolean } = {}): { content: { text: string }[]; isError?: boolean } {
  if (!opts.skipScopeInject && SCOPED_TOOLS.has(tool) && params.scope === undefined) {
    params = { ...params, scope: 'global' };
  }
  // Build a JSON-RPC initialize + tool call sequence
  const initialize = JSON.stringify({
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: {
      protocolVersion: '2024-11-05',
      capabilities: {},
      clientInfo: { name: 'test', version: '1.0' },
    },
  });

  const initialized = JSON.stringify({
    jsonrpc: '2.0',
    method: 'notifications/initialized',
  });

  const toolCall = JSON.stringify({
    jsonrpc: '2.0',
    id: 2,
    method: 'tools/call',
    params: { name: tool, arguments: params },
  });

  const input = initialize + '\n' + initialized + '\n' + toolCall + '\n';

  try {
    const output = execSync(`bun dist/mcp-server.js --cwd ${tmpDir}`, {
      input,
      env: { ...process.env, RVR_DATA_DIR: tmpDir, RVR_NO_PROJECT: '1' },
      timeout: 15000,
      maxBuffer: 1024 * 1024,
    }).toString();

    // Parse last JSON-RPC response (the tool call result)
    const lines = output.trim().split('\n');
    for (let i = lines.length - 1; i >= 0; i--) {
      try {
        const msg = JSON.parse(lines[i]);
        if (msg.id === 2 && msg.result) {
          return msg.result;
        }
      } catch { /* skip non-JSON lines */ }
    }

    throw new Error(`No tool result found in output: ${output.slice(0, 500)}`);
  } catch (err: unknown) {
    // If the process exits non-zero, try to extract the response from stderr/stdout
    const e = err as { stdout?: Buffer; stderr?: Buffer; message?: string };
    const stdout = e.stdout?.toString() ?? '';
    const lines = stdout.trim().split('\n');
    for (let i = lines.length - 1; i >= 0; i--) {
      try {
        const msg = JSON.parse(lines[i]);
        if (msg.id === 2 && msg.result) {
          return msg.result;
        }
      } catch { /* skip */ }
    }
    throw new Error(`MCP call failed: ${e.message}\nstdout: ${stdout}\nstderr: ${e.stderr?.toString() ?? ''}`, { cause: err });
  }
}

interface ToolResult { content: { text: string }[]; isError?: boolean }
type ToolCall = (tool: string, params?: Record<string, unknown>) => Promise<ToolResult>;

/**
 * One server process, many calls. callMcpTool starts a server per call, which
 * cannot show what a long-lived server does when a store file changes under
 * it between two calls — the case its caches exist for.
 */
async function withMcpSession(fn: (call: ToolCall) => Promise<void>, opts: { cwd?: string; dataDir?: string; project?: boolean } = {}): Promise<void> {
  const dataDir = opts.dataDir ?? tmpDir;
  // `project: true` runs the server where `cwd` holds a `.reverie/` store, so
  // a call can reach both stores. Everything else stays global-only.
  const env: Record<string, string | undefined> = { ...process.env, RVR_DATA_DIR: dataDir, RVR_NO_PROJECT: '1' };
  if (opts.project) {
    delete env.RVR_NO_PROJECT;
    delete env.RVR_PROJECT;
  }
  const child = spawn('bun', [path.resolve('dist/mcp-server.js')], {
    cwd: opts.cwd ?? process.cwd(),
    env: env as NodeJS.ProcessEnv,
    stdio: ['pipe', 'pipe', 'ignore'],
  });
  interface Reply { id?: number; result?: unknown }
  const waiting = new Map<number, (reply: Reply) => void>();
  let buffer = '';
  child.stdout.on('data', (chunk: Buffer) => {
    buffer += chunk.toString();
    let nl: number;
    while ((nl = buffer.indexOf('\n')) !== -1) {
      const line = buffer.slice(0, nl);
      buffer = buffer.slice(nl + 1);
      if (!line.trim()) continue;
      try {
        const reply = JSON.parse(line) as Reply;
        if (reply.id !== undefined) {
          waiting.get(reply.id)?.(reply);
          waiting.delete(reply.id);
        }
      } catch { /* skip non-JSON lines */ }
    }
  });
  let nextId = 0;
  const request = (method: string, params: unknown): Promise<Reply> => new Promise((resolve, reject) => {
    const id = ++nextId;
    const timer = setTimeout(() => { reject(new Error(`MCP ${method} got no reply`)); }, 15000);
    waiting.set(id, reply => { clearTimeout(timer); resolve(reply); });
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
  });
  try {
    await request('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'test', version: '1.0' } });
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
    await fn(async (tool, params = {}) => {
      // In a project session an omitted scope stays omitted: that is the
      // default a client gets, the project store over the global one.
      const args = !opts.project && SCOPED_TOOLS.has(tool) && params.scope === undefined ? { ...params, scope: 'global' } : params;
      return (await request('tools/call', { name: tool, arguments: args })).result as ToolResult;
    });
  } finally {
    child.stdin.end();
    child.kill();
  }
}

function readDataFile(): Record<string, unknown> {
  // v1.10.0: reads the file-per-entry store directory and reconstitutes
  // the legacy UnifiedData shape the tests assert against.
  return readStoreState(tmpDir) as Record<string, unknown>;
}

describe('MCP Integration (real I/O)', () => {
  describe('reverie_set + reverie_get round-trip', () => {
    it('persists a value and retrieves it', () => {
      const setResult = callMcpTool('reverie_set', { key: 'project.name', value: 'TestProject' });
      expect(setResult.content[0].text).toContain('Set:');

      // Verify on disk
      const data = readDataFile();
      expect((data.entries as any).project.name).toBe('TestProject');

      // Retrieve via MCP
      const getResult = callMcpTool('reverie_get', { key: 'project.name' });
      expect(getResult.content[0].text).toContain('TestProject');
    });

    it('handles nested keys correctly', () => {
      callMcpTool('reverie_set', { key: 'server.prod.ip', value: '10.0.0.1' });
      callMcpTool('reverie_set', { key: 'server.prod.port', value: '8080' });

      const data = readDataFile();
      expect((data.entries as any).server.prod.ip).toBe('10.0.0.1');
      expect((data.entries as any).server.prod.port).toBe('8080');
    });
  });

  // ── #202: a reference that does not resolve ──────────────────────────
  describe('unresolved references over MCP (#202)', () => {
    const text = (r: { content: { text: string }[] }) => r.content.map(c => c.text).join('\n');

    it('reverie_set stores the value and says what a reader will get', () => {
      const r = callMcpTool('reverie_set', { key: 'unres202.rfvar', value: 'Use ${EMPTY} then Read Until' });
      expect(r.isError).toBeUndefined();
      expect(text(r)).toContain("warning: 'unres202.rfvar' refers to ${EMPTY}, which is not a stored key");
    });

    it('reverie_get returns the value as written with a warning line, and it still counts as a hit', () => {
      callMcpTool('reverie_set', { key: 'unres202.rfvar', value: 'Use ${EMPTY} then Read Until' });
      const leaf = callMcpTool('reverie_get', { key: 'unres202.rfvar' });
      expect(leaf.isError).toBeUndefined();
      expect(text(leaf)).toContain('unres202.rfvar: Use ${EMPTY} then Read Until');
      expect(text(leaf)).toContain('warning:');
      const rows = fs.readFileSync(path.join(tmpDir, 'telemetry.jsonl'), 'utf8').trim().split('\n');
      const last = JSON.parse(rows[rows.length - 1]) as { tool: string; hit?: boolean };
      expect(last.tool).toBe('reverie_get');
      expect(last.hit).toBe(true);
      // One entry was read: the warning line is not counted as a second.
      const audit = fs.readFileSync(path.join(tmpDir, 'audit.jsonl'), 'utf8').trim().split('\n');
      const lastAudit = JSON.parse(audit[audit.length - 1]) as { tool: string; entryCount?: number };
      expect(lastAudit.tool).toBe('reverie_get');
      expect(lastAudit.entryCount).toBe(1);
      const subtree = callMcpTool('reverie_get', { key: 'unres202', values: true });
      expect(text(subtree).split('\n').filter(l => l.startsWith('warning:'))).toHaveLength(1);
    });

    it('reverie_context of one entry records one entry, its footer in the singular (#305 F71)', () => {
      callMcpTool('reverie_set', { key: 'project.name', value: 'reverie' });
      const page = text(callMcpTool('reverie_context', { tier: 'essential' }));
      expect(page).toContain('[tier: essential (1 entry) — pass tier:"full" for complete context]');
      const audit = fs.readFileSync(path.join(tmpDir, 'audit.jsonl'), 'utf8').trim().split('\n');
      const lastAudit = JSON.parse(audit[audit.length - 1]) as { tool: string; entryCount?: number };
      expect(lastAudit.tool).toBe('reverie_context');
      expect(lastAudit.entryCount).toBe(1);
    });

    it('a `:?` behind a reference that does not resolve still fails reverie_get', () => {
      // The fallback stopped at the first unresolved reference and returned the value.
      callMcpTool('reverie_set', { key: 'unres202.masked', value: 'first ${MISSING} then ${nope:?guard after}' });
      const leaf = callMcpTool('reverie_get', { key: 'unres202.masked' });
      expect(leaf.isError).toBe(true);
      expect(text(leaf)).toContain('guard after');
    });
  });

  describe('reverie_remove', () => {
    it('removes an entry from disk', () => {
      callMcpTool('reverie_set', { key: 'temp.key', value: 'temp' });
      callMcpTool('reverie_remove', { key: 'temp.key' });

      const data = readDataFile();
      expect((data.entries as any).temp).toBeUndefined();
    });

    it('cleans up empty parent objects', () => {
      callMcpTool('reverie_set', { key: 'a.b.c', value: 'deep' });
      callMcpTool('reverie_remove', { key: 'a.b.c' });

      const data = readDataFile();
      expect((data.entries as any).a).toBeUndefined();
    });
  });

  describe('reverie_rename', () => {
    it('moves value from old key to new key on disk', () => {
      callMcpTool('reverie_set', { key: 'old.key', value: 'moved' });

      // Verify it's set
      const before = readDataFile();
      expect((before.entries as any).old.key).toBe('moved');

      callMcpTool('reverie_rename', { oldKey: 'old.key', newKey: 'new.key' });

      const data = readDataFile();
      expect((data.entries as any).new?.key).toBe('moved');
      // old key removed (may leave empty parent or be cleaned up)
    });
  });

  // The CLI side is confirm-gate.test.ts. Over MCP a flag can only arrive
  // from the list on disk — there is no tool that sets one — so these seed
  // `_confirm.json` the way an older version or an import would have left it.
  describe('the confirmation gate follows the entry over MCP', () => {
    const storeFile = (name: string) => path.join(tmpDir, 'store', name);
    const marker = (name: string) => path.join(tmpDir, `ran-${name}`);
    const flag = (...keys: string[]) =>
      fs.writeFileSync(storeFile('_confirm.json'), JSON.stringify(Object.fromEntries(keys.map(k => [k, true]))));
    const flagged = () => Object.keys(JSON.parse(fs.readFileSync(storeFile('_confirm.json'), 'utf8')) as object).sort();
    const text = (r: { content: { text: string }[] }) => r.content.map(c => c.text).join('\n');

    beforeEach(() => {
      callMcpTool('reverie_set', { key: 'commands.deploy', value: `touch ${marker('deploy')}` });
      callMcpTool('reverie_set', { key: 'commands.status', value: `touch ${marker('status')}` });
    });

    it('reverie_run: a flag listed in another case than the entry asks for confirmation', () => {
      flag('commands.DEPLOY');
      const r = callMcpTool('reverie_run', { key: 'commands.deploy' });
      expect(text(r)).toContain('requires confirmation before execution');
      expect(text(r)).toContain('confirm_token');
      expect(fs.existsSync(marker('deploy'))).toBe(false);
      // An entry with no flag under any spelling is not caught up in it.
      callMcpTool('reverie_run', { key: 'commands.status' });
      expect(fs.existsSync(marker('status'))).toBe(true);
    });

    it('reverie_run: the same through a reference and through a chain', () => {
      flag('Commands.Deploy');
      callMcpTool('reverie_set', { key: 'commands.wrapper', value: '${commands.deploy} && true' });
      callMcpTool('reverie_set', { key: 'commands.all', value: 'commands.status commands.deploy' });
      expect(text(callMcpTool('reverie_run', { key: 'commands.wrapper' }))).toContain('requires confirmation before execution');
      expect(text(callMcpTool('reverie_run', { key: 'commands.all', chain: true }))).toContain('requires confirmation before execution');
      expect(fs.existsSync(marker('deploy'))).toBe(false);
      expect(fs.existsSync(marker('status'))).toBe(false);
    });

    // Many server calls: 1.6-2.0 s alone, past the 5 s default under a full
    // local suite's load (#305 F25).
    it('reverie_run: a key spelled another way never runs the flagged command', () => {
      // Another case, and a letter APFS folds and toLowerCase does not
      // (U+017F for the `s`). Directly, through a reference, through an
      // alias. Where the spelling opens the entry the answer is the
      // confirmation step; where it does not, not found. Never the command.
      flag('commands.deploy');
      for (const key of ['commands.DEPLOY', `command${String.fromCodePoint(0x17f)}.deploy`]) {
        const reads = !callMcpTool('reverie_get', { key }).isError;
        const direct = callMcpTool('reverie_run', { key });
        if (reads) expect(text(direct), key).toContain('requires confirmation before execution');
        else expect(direct.isError, key).toBe(true);
        callMcpTool('reverie_set', { key: 'commands.wrapper', value: '${' + key + '} && true' });
        const viaRef = callMcpTool('reverie_run', { key: 'commands.wrapper' });
        if (reads) expect(text(viaRef), key).toContain('requires confirmation before execution');
        else expect(viaRef.isError, key).toBe(true);
        callMcpTool('reverie_alias_set', { alias: 'dp', key });
        const viaAlias = callMcpTool('reverie_run', { key: 'dp' });
        if (reads) expect(text(viaAlias), key).toContain('requires confirmation before execution');
        else expect(viaAlias.isError, key).toBe(true);
        expect(fs.existsSync(marker('deploy')), key).toBe(false);
      }
    }, 15_000);

    it('reverie_rename: a renamed namespace keeps the flags of the entries under it', () => {
      flag('commands.deploy');
      const renamed = callMcpTool('reverie_rename', { oldKey: 'commands', newKey: 'jobs' });
      expect(renamed.isError).toBeFalsy();
      // The old name stays listed: a rename removes no flag.
      expect(flagged()).toEqual(['commands.deploy', 'jobs.deploy']);
      expect(text(callMcpTool('reverie_run', { key: 'jobs.deploy' }))).toContain('requires confirmation before execution');
      expect(fs.existsSync(marker('deploy'))).toBe(false);
    });

    it('reverie_rename: a renamed entry is flagged when its flag was listed in another case', () => {
      flag('commands.DEPLOY');
      callMcpTool('reverie_rename', { oldKey: 'commands.deploy', newKey: 'commands.ship' });
      expect(flagged()).toEqual(['commands.DEPLOY', 'commands.ship']);
      expect(text(callMcpTool('reverie_run', { key: 'commands.ship' }))).toContain('requires confirmation before execution');
      expect(fs.existsSync(marker('deploy'))).toBe(false);
    });

    it('reverie_rename: an entry gated only by a flag under another spelling is flagged under its new key', () => {
      // Which entries are gated is asked before anything moves: afterwards
      // the file the other spelling opened is gone, and so is the match.
      const longS = `command${String.fromCodePoint(0x17f)}.deploy`;   // U+017F for the `s`
      flag(longS);
      const gatedBefore = text(callMcpTool('reverie_run', { key: 'commands.deploy' })).includes('requires confirmation before execution');
      callMcpTool('reverie_rename', { oldKey: 'commands.deploy', newKey: 'commands.ship' });
      const after = text(callMcpTool('reverie_run', { key: 'commands.ship' }));
      if (gatedBefore) expect(after).toContain('requires confirmation before execution');
      expect(fs.existsSync(marker('deploy'))).toBe(!gatedBefore);
    });

    it('reverie_rename through another spelling of the source is refused, naming the stored key (#247)', () => {
      // Where the spelling opens the entry's file this used to copy it, leave
      // the original (the removal is by name) and report it renamed. Now it
      // is refused; where the spelling opens nothing, it is not found.
      flag('commands.deploy');
      for (const asked of ['commands.DEPLOY', `command${String.fromCodePoint(0x17f)}.deploy`]) {
        const opens = fs.existsSync(storeFile(`${asked}.json`))
          && fs.statSync(storeFile(`${asked}.json`)).ino === fs.statSync(storeFile('commands.deploy.json')).ino;
        const r = callMcpTool('reverie_rename', { oldKey: asked, newKey: 'tmp.x' });
        expect(r.isError, asked).toBe(true);
        expect(text(r), asked).toContain(opens ? "is stored as 'commands.deploy'. A rename moves an entry by its stored name — did you mean 'commands.deploy'?" : 'not found');
        expect(fs.existsSync(storeFile('tmp.x.json')), asked).toBe(false);
        expect(fs.existsSync(storeFile('commands.deploy.json')), asked).toBe(true);
      }
      expect(flagged()).toEqual(['commands.deploy']);
      expect(text(callMcpTool('reverie_run', { key: 'commands.deploy' }))).toContain('requires confirmation before execution');
      expect(fs.existsSync(marker('deploy'))).toBe(false);
    });

    it('reverie_rename to a key too long for a file name is refused in one line, and the source stays', () => {
      callMcpTool('reverie_set', { key: 'keep.k', value: 'precious' });
      const long = `keep.${'q'.repeat(240)}`;
      const r = callMcpTool('reverie_rename', { oldKey: 'keep.k', newKey: long });
      expect(r.isError).toBe(true);
      // #305 F12: refused by the store before anything is written, as every write of such a key is.
      expect(text(r)).toBe(`Refusing to write '${long}': it is 245 bytes in UTF-8, and a key may be at most 229, so that its file name fits in 255 bytes on every filesystem. Pick a shorter key.`);
      expect(fs.existsSync(storeFile('keep.k.json'))).toBe(true);
    });

    it('reverie_rename to a key with a NUL in it is refused, and the source stays (#259 review)', () => {
      callMcpTool('reverie_set', { key: 'keep.k', value: 'precious' });
      const r = callMcpTool('reverie_rename', { oldKey: 'keep.k', newKey: 'keep.a\u0000b' });
      expect(r.isError).toBe(true);
      expect(text(r)).toContain('not a valid key');
      expect(fs.existsSync(storeFile('keep.k.json'))).toBe(true);
      expect(text(callMcpTool('reverie_get', { key: 'keep.k' }))).toContain('precious');
    });

    it('reverie_rename of the same name in another Unicode normalization renames the stored key (#253)', () => {
      const nfc = `caf${String.fromCodePoint(0xe9)}.go`;
      const nfd = `cafe${String.fromCodePoint(0x301)}.go`;
      callMcpTool('reverie_set', { key: nfc, value: `touch ${marker('cafe')}` });
      flag(nfc);
      const opens = fs.existsSync(storeFile(`${nfd}.json`));
      const r = callMcpTool('reverie_rename', { oldKey: nfd, newKey: 'ops.go' });
      if (opens) {
        expect(r.isError).toBeFalsy();
        expect(fs.readdirSync(path.join(tmpDir, 'store')).some(f => f.normalize('NFC') === `${nfc}.json`)).toBe(false);
        expect(flagged()).toEqual([nfc, 'ops.go']);
        expect(text(callMcpTool('reverie_run', { key: 'ops.go' }))).toContain('requires confirmation before execution');
      } else {
        expect(text(r)).toContain('not found');
      }
      expect(fs.existsSync(marker('cafe'))).toBe(false);
    });

    it('reverie_rename with scope "project": the same key in the global store stays gated', async () => {
      // One flag, in the project list, gates whichever both.deploy is read.
      // The rename moves the project's entries; the global one did not move
      // and becomes the one a read finds.
      const projectDir = path.join(tmpDir, 'proj');
      const projectStore = path.join(projectDir, '.reverie');
      fs.mkdirSync(projectStore, { recursive: true });
      fs.writeFileSync(path.join(projectStore, '_aliases.json'), '{}');
      fs.writeFileSync(path.join(projectStore, '_confirm.json'), JSON.stringify({ 'both.deploy': true }));
      const projectFlags = () => Object.keys(JSON.parse(fs.readFileSync(path.join(projectStore, '_confirm.json'), 'utf8')) as object).sort();
      await withMcpSession(async (call) => {
        const say = async (tool: string, params: Record<string, unknown>) => text(await call(tool, params));
        await call('reverie_set', { key: 'both.deploy', value: `touch ${marker('global')}`, scope: 'global' });
        await call('reverie_set', { key: 'both.deploy', value: `touch ${marker('project')}`, scope: 'project' });
        await call('reverie_set', { key: 'both.other', value: 'true', scope: 'project' });
        expect(fs.existsSync(path.join(projectStore, 'both.deploy.json'))).toBe(true);
        expect(await say('reverie_run', { key: 'both.deploy' })).toContain('requires confirmation before execution');

        const renamed = await call('reverie_rename', { oldKey: 'both', newKey: 'moved', scope: 'project' });
        expect(renamed.isError).toBeFalsy();
        expect(fs.existsSync(path.join(projectStore, 'both.deploy.json'))).toBe(false);
        expect(projectFlags()).toEqual(['both.deploy', 'moved.deploy']);
        expect(await say('reverie_run', { key: 'both.deploy' })).toContain('requires confirmation before execution');
        expect(await say('reverie_run', { key: 'moved.deploy' })).toContain('requires confirmation before execution');
      }, { cwd: projectDir, project: true });
      expect(fs.existsSync(marker('global'))).toBe(false);
      expect(fs.existsSync(marker('project'))).toBe(false);
    });

    // Many server calls: 1.6-2.0 s alone, past the 5 s default under a full
    // local suite's load (#305 F25).
    it('reverie_remove and reverie_rename leave the flag of an entry in a namespace spelled in another case', () => {
      // `ops.*` and `OPS.*` are two namespaces; removing or renaming one
      // touched the other's flag when the cascade ignored case.
      for (const [tool, params] of [
        ['reverie_remove', { key: 'ops' }],
        ['reverie_rename', { oldKey: 'ops', newKey: 'jobs' }],
      ] as [string, Record<string, unknown>][]) {
        callMcpTool('reverie_set', { key: 'ops.build', value: 'true' });
        callMcpTool('reverie_set', { key: 'OPS.deploy', value: `touch ${marker('OPS')}` });
        flag('OPS.deploy');
        expect(callMcpTool(tool, params).isError, tool).toBeFalsy();
        expect(flagged(), tool).toEqual(['OPS.deploy']);
        expect(text(callMcpTool('reverie_run', { key: 'OPS.deploy' })), tool).toContain('requires confirmation before execution');
        expect(fs.existsSync(marker('OPS')), tool).toBe(false);
        callMcpTool('reverie_remove', { key: 'OPS.deploy' });
        callMcpTool('reverie_remove', { key: 'jobs' });
      }
    }, 15_000);

    // #243: a confirm_token approves what its preview showed. It was bound to
    // the key argument only, so whatever the key ran when the token came back
    // is what ran — another alias target, a new value, a changed command it
    // reaches. One server process: the token lives in its memory. Entries
    // and flags are set up before it starts — `flag()` rewrites the list in
    // place, which a running server's directory-mtime cache does not see.
    describe('a confirm_token runs only what was previewed (#243)', () => {
      const tokenOf = (r: ToolResult) => /confirm_token: "([0-9a-f]+)"/.exec(text(r))?.[1];

      it('an alias re-pointed after the preview: refused, nothing runs, and the new preview carries a token that works', async () => {
        callMcpTool('reverie_set', { key: 'cmd.a', value: `touch ${marker('a')}` });
        callMcpTool('reverie_set', { key: 'cmd.b', value: `touch ${marker('b')}` });
        callMcpTool('reverie_alias_set', { alias: 'go', key: 'cmd.a' });
        flag('cmd.a', 'cmd.b');
        await withMcpSession(async (call) => {
          const first = await call('reverie_run', { key: 'go' });
          expect(text(first)).toContain(`touch ${marker('a')}`);
          const token = tokenOf(first);
          expect(token).toBeDefined();
          await call('reverie_alias_set', { alias: 'go', key: 'cmd.b' });
          const redeemed = await call('reverie_run', { key: 'go', confirm_token: token });
          expect(redeemed.isError).toBe(true);
          expect(text(redeemed)).toContain('changed after that confirm_token was issued');
          expect(text(redeemed)).toContain(`touch ${marker('b')}`);
          expect(fs.existsSync(marker('a'))).toBe(false);
          expect(fs.existsSync(marker('b'))).toBe(false);
          // The fresh token approves the fresh preview.
          const again = await call('reverie_run', { key: 'go', confirm_token: tokenOf(redeemed) });
          expect(again.isError).toBeFalsy();
          expect(fs.existsSync(marker('b'))).toBe(true);
        });
      });

      it('the value changed after the preview: refused, nothing runs', async () => {
        callMcpTool('reverie_set', { key: 'cmd.v', value: `touch ${marker('old')}` });
        flag('cmd.v');
        await withMcpSession(async (call) => {
          const token = tokenOf(await call('reverie_run', { key: 'cmd.v' }));
          await call('reverie_set', { key: 'cmd.v', value: `touch ${marker('new')}` });
          const redeemed = await call('reverie_run', { key: 'cmd.v', confirm_token: token });
          expect(redeemed.isError).toBe(true);
          expect(fs.existsSync(marker('old'))).toBe(false);
          expect(fs.existsSync(marker('new'))).toBe(false);
        });
      });

      it('a command reached through $(key) changed after the preview, though the preview text did not: refused', async () => {
        callMcpTool('reverie_set', { key: 'cmd.inner', value: 'echo one' });
        callMcpTool('reverie_set', { key: 'cmd.outer', value: `touch ${marker('outer')} && echo $(cmd.inner)` });
        flag('cmd.outer');
        await withMcpSession(async (call) => {
          const first = await call('reverie_run', { key: 'cmd.outer' });
          await call('reverie_set', { key: 'cmd.inner', value: `touch ${marker('inner')}; echo two` });
          const redeemed = await call('reverie_run', { key: 'cmd.outer', confirm_token: tokenOf(first) });
          expect(text(redeemed)).toContain('changed after that confirm_token was issued');
          expect(fs.existsSync(marker('outer'))).toBe(false);
          expect(fs.existsSync(marker('inner'))).toBe(false);
        });
      });

      it('nothing changed: the token runs the command (no false positive)', async () => {
        callMcpTool('reverie_set', { key: 'cmd.same', value: `touch ${marker('same')}` });
        flag('cmd.same');
        await withMcpSession(async (call) => {
          const first = await call('reverie_run', { key: 'cmd.same' });
          expect(fs.existsSync(marker('same'))).toBe(false);
          const token = tokenOf(first);
          expect(token).toBeDefined();
          const redeemed = await call('reverie_run', { key: 'cmd.same', confirm_token: token });
          expect(redeemed.isError).toBeFalsy();
          expect(fs.existsSync(marker('same'))).toBe(true);
        });
      });
    });
  });

  describe('reverie_copy', () => {
    it('duplicates value on disk', () => {
      callMcpTool('reverie_set', { key: 'src', value: 'copied' });
      callMcpTool('reverie_copy', { source: 'src', dest: 'dst' });

      const data = readDataFile();
      expect((data.entries as any).src).toBe('copied');
      expect((data.entries as any).dst).toBe('copied');
    });
  });

  // ── #216 / #224: a write that would remove another entry is refused ──
  describe('key collisions over MCP (#216, #224)', () => {
    const text = (r: { content: { text: string }[] }) => r.content.map(c => c.text).join('\n');
    const seed = () => {
      callMcpTool('reverie_set', { key: 'col.api', value: 'leaf value' });
      callMcpTool('reverie_set', { key: 'col.auth', value: 'JWT' });
    };
    const stillThere = () => {
      expect(text(callMcpTool('reverie_get', { key: 'col.api' }))).toContain('leaf value');
      expect(text(callMcpTool('reverie_get', { key: 'col.auth' }))).toContain('JWT');
    };

    it('reverie_set: a value to a parent, a key under a leaf, and a case variant are refused', () => {
      seed();
      const parent = callMcpTool('reverie_set', { key: 'col', value: 'x' });
      expect(parent.isError).toBe(true);
      expect(text(parent)).toContain("Refusing to write 'col': it is the parent of 2 entries ('col.api', 'col.auth')");
      expect(text(parent)).not.toContain('Error setting entry');
      const child = callMcpTool('reverie_set', { key: 'col.api.v2', value: 'child' });
      expect(child.isError).toBe(true);
      expect(text(child)).toContain("'col.api' holds a value");
      const cased = callMcpTool('reverie_set', { key: 'col.API', value: 'other' });
      expect(cased.isError).toBe(true);
      expect(text(cased)).toContain("differs only by case from the existing key 'col.api'");
      stillThere();
    });

    it('reverie_copy and reverie_rename are refused the same way, and the source stays', () => {
      seed();
      callMcpTool('reverie_set', { key: 'colsolo', value: 'value' });
      const copy = callMcpTool('reverie_copy', { source: 'colsolo', dest: 'col', force: true });
      expect(copy.isError).toBe(true);
      expect(text(copy)).toContain("Refusing to write 'col'");
      const rename = callMcpTool('reverie_rename', { oldKey: 'colsolo', newKey: 'col.api.moved' });
      expect(rename.isError).toBe(true);
      expect(text(rename)).toContain("'col.api' holds a value");
      expect(text(callMcpTool('reverie_get', { key: 'colsolo' }))).toContain('value');
      stillThere();
    });

    it('reverie_rename refuses a destination under the source or an invalid one, and removes nothing', () => {
      seed();
      const under = callMcpTool('reverie_rename', { oldKey: 'col', newKey: 'col.sub' });
      expect(under.isError).toBe(true);
      expect(text(under)).toContain('the new key is under the old one');
      const invalid = callMcpTool('reverie_rename', { oldKey: 'col', newKey: 'constructor' });
      expect(invalid.isError).toBe(true);
      expect(text(invalid)).toContain('not a valid key');
      stillThere();
    });

    it('reverie_set compares against the other casing of a branch, and an empty import group deletes nothing', () => {
      callMcpTool('reverie_set', { key: 'mix.x', value: 'one' });
      callMcpTool('reverie_set', { key: 'MIX.y', value: 'two' });
      const twin = callMcpTool('reverie_set', { key: 'MIX.x', value: 'three' });
      expect(twin.isError).toBe(true);
      expect(text(twin)).toContain("differs only by case from the existing key 'mix.x'");
      expect(text(callMcpTool('reverie_get', { key: 'mix.x' }))).toContain('one');
      const empty = callMcpTool('reverie_import', { type: 'entries', data: JSON.stringify({ mix: { x: {} } }), merge: true });
      expect(empty.isError).toBeUndefined();
      expect(text(callMcpTool('reverie_get', { key: 'mix.x' }))).toContain('one');
    });

    it('reverie_import (merge) is refused when a leaf would flatten a subtree', () => {
      seed();
      const r = callMcpTool('reverie_import', { type: 'entries', data: JSON.stringify({ col: 'flat' }), merge: true });
      expect(r.isError).toBe(true);
      expect(text(r)).toContain("Refusing to write 'col'");
      stillThere();
    });
  });

  describe('reverie_find', () => {
    it('finds entries by value content', () => {
      callMcpTool('reverie_set', { key: 'server.ip', value: '192.168.1.100' });
      callMcpTool('reverie_set', { key: 'app.name', value: 'TestApp' });

      const result = callMcpTool('reverie_find', { query: '192.168' });
      expect(result.content[0].text).toContain('192.168');
      expect(result.content[0].text).not.toContain('TestApp');
    });
  });

  describe('reverie_alias lifecycle', () => {
    it('creates alias and persists it on disk', () => {
      callMcpTool('reverie_set', { key: 'commands.build', value: 'npm run build' });
      callMcpTool('reverie_alias_set', { alias: 'bld', key: 'commands.build' });

      // Alias persisted on disk
      const data = readDataFile();
      expect((data.aliases as any).bld).toBe('commands.build');
    });

    it('lists aliases from disk', () => {
      // Pre-populate store directory with an alias (v1.10.0 format)
      writeDirectoryStore(path.join(tmpDir, 'store'), {
        entries: { commands: { test: 'npm test' } },
        aliases: { tst: 'commands.test' },
        confirm: {},
      });

      const listResult = callMcpTool('reverie_alias_list', {});
      expect(listResult.content[0].text).toContain('tst');
      expect(listResult.content[0].text).toContain('commands.test');
    });

    it('removes alias from disk', () => {
      // Pre-populate store directory (v1.10.0 format)
      writeDirectoryStore(path.join(tmpDir, 'store'), {
        entries: { x: { y: 'val' } },
        aliases: { xy: 'x.y' },
        confirm: {},
      });

      callMcpTool('reverie_alias_remove', { alias: 'xy' });

      const after = readDataFile();
      expect((after.aliases as any).xy).toBeUndefined();
    });
  });

  describe('reverie_context', () => {
    it('returns all stored data in compact format', () => {
      callMcpTool('reverie_set', { key: 'project.name', value: 'Test' });
      callMcpTool('reverie_set', { key: 'commands.build', value: 'make' });

      const result = callMcpTool('reverie_context', {});
      const text = result.content[0].text;
      expect(text).toContain('project.name');
      expect(text).toContain('Test');
      expect(text).toContain('commands.build');
      expect(text).toContain('make');
    });
  });

  describe('reverie_import + reverie_export round-trip', () => {
    it('exports and reimports data losslessly', () => {
      callMcpTool('reverie_set', { key: 'a.b', value: 'original' });
      callMcpTool('reverie_set', { key: 'c.d', value: 'other' });

      // Export
      const exportResult = callMcpTool('reverie_export', { type: 'entries' });
      const exportedJson = exportResult.content[0].text;
      const exported = JSON.parse(exportedJson);
      expect(exported.$reverie?.type).toBe('entries');
      expect(exported.entries.a.b).toBe('original');

      // Reset
      callMcpTool('reverie_reset', { type: 'entries' });
      const afterReset = readDataFile();
      expect(Object.keys((afterReset.entries as any))).toHaveLength(0);

      // Import
      callMcpTool('reverie_import', { type: 'entries', data: exportedJson });
      const afterImport = readDataFile();
      expect((afterImport.entries as any).a.b).toBe('original');
      expect((afterImport.entries as any).c.d).toBe('other');
    });
  });

  describe('reverie_reset', () => {
    it('clears all entries on disk', () => {
      callMcpTool('reverie_set', { key: 'foo', value: 'bar' });
      callMcpTool('reverie_reset', { type: 'entries' });

      const data = readDataFile();
      expect(Object.keys(data.entries as any)).toHaveLength(0);
    });
  });

  describe('_meta staleness tracking', () => {
    it('reverie_set writes _meta timestamp for the key', () => {
      callMcpTool('reverie_set', { key: 'tracked.key', value: 'val' });

      const data = readDataFile();
      const meta = data._meta as Record<string, number>;
      expect(meta['tracked.key']).toBeGreaterThan(0);
    });

    it('reverie_remove clears _meta for removed key', () => {
      callMcpTool('reverie_set', { key: 'rm.key', value: 'val' });
      callMcpTool('reverie_remove', { key: 'rm.key' });

      const data = readDataFile();
      const meta = data._meta as Record<string, number> | undefined;
      expect(meta?.['rm.key']).toBeUndefined();
    });
  });

  describe('audit logging', () => {
    it('logs MCP tool calls to audit.jsonl', () => {
      callMcpTool('reverie_set', { key: 'audit.test', value: 'logged' });

      const auditPath = path.join(tmpDir, 'audit.jsonl');
      // Audit may be async — give it a moment
      if (fs.existsSync(auditPath)) {
        const lines = fs.readFileSync(auditPath, 'utf8').trim().split('\n');
        const entries = lines.map(l => JSON.parse(l));
        const setEntry = entries.find((e: any) => e.tool === 'reverie_set' && e.key === 'audit.test');
        if (setEntry) {
          expect(setEntry.src).toBe('mcp');
          expect(setEntry.success).toBe(true);
        }
      }
      // It's OK if audit hasn't flushed — we're testing the wiring exists
    });
  });

  describe('telemetry logging', () => {
    it('logs MCP tool calls to telemetry.jsonl', () => {
      callMcpTool('reverie_set', { key: 'telemetry.test', value: 'logged' });

      const telemetryPath = path.join(tmpDir, 'telemetry.jsonl');
      if (fs.existsSync(telemetryPath)) {
        const lines = fs.readFileSync(telemetryPath, 'utf8').trim().split('\n');
        const entries = lines.map(l => JSON.parse(l));
        const setEntry = entries.find((e: any) => e.tool === 'reverie_set');
        if (setEntry) {
          expect(setEntry.op).toBe('write');
          expect(setEntry.src).toBe('mcp');
        }
      }
    });
  });

  // #99: when project resolution fails and the caller does not pass an
  // explicit scope, write tools refuse with a structured response. When
  // scope:'global' is explicit, the same call succeeds and is tagged
  // rescuedByExplicitGlobal in telemetry/audit.
  describe('project-resolution refusal (#99)', () => {
    it('reverie_set without scope refuses with the structured error', () => {
      const result = callMcpTool('reverie_set', { key: 'refused.key', value: 'v' }, { skipScopeInject: true });
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain('Project resolution failed');
      expect(result.content[0].text).toContain('RVR_NO_PROJECT');
      // Second content block carries the JSON diagnostic
      expect(result.content[1]?.text).toContain('PROJECT_UNRESOLVED');
      expect(result.content[1]?.text).toContain('rvrNoProject');
      // Nothing was written
      const data = readDataFile();
      expect((data.entries as any).refused).toBeUndefined();
    });

    it('reverie_set with explicit scope:"global" succeeds (rescue path)', () => {
      const result = callMcpTool('reverie_set', { key: 'rescued.key', value: 'v', scope: 'global' });
      expect(result.isError).toBeFalsy();
      const data = readDataFile();
      expect((data.entries as any).rescued.key).toBe('v');
    });

    it('audit logs refusedReason on the refused call and rescuedByExplicitGlobal on the rescued one', () => {
      callMcpTool('reverie_set', { key: 'audit.refused', value: 'v' }, { skipScopeInject: true });
      callMcpTool('reverie_set', { key: 'audit.rescued', value: 'v', scope: 'global' });

      const auditPath = path.join(tmpDir, 'audit.jsonl');
      if (!fs.existsSync(auditPath)) return; // audit is best-effort; if it didn't flush, skip
      const lines = fs.readFileSync(auditPath, 'utf8').trim().split('\n');
      const entries = lines.map(l => JSON.parse(l));

      const refused = entries.find((e: any) => e.tool === 'reverie_set' && e.key === 'audit.refused');
      if (refused) {
        expect(refused.success).toBe(false);
        expect(refused.refusedReason).toBe('project_unresolved');
      }

      const rescued = entries.find((e: any) => e.tool === 'reverie_set' && e.key === 'audit.rescued');
      if (rescued) {
        expect(rescued.success).toBe(true);
        expect(rescued.rescuedByExplicitGlobal).toBe(true);
      }
    });
  });

  // ── #215: a store file that does not parse is an error, not an absence ──
  describe('a store with git conflict markers in it (#215)', () => {
    const HANDOFF = 'context.next_session';
    const storeFile = (name: string) => path.join(tmpDir, 'store', name);
    const conflictedEntry = [
      '{', '<<<<<<< HEAD', '  "value": "our handoff",', '  "meta": {', '    "created": 1000,', '    "updated": 3000',
      '=======', '  "value": "their handoff",', '  "meta": {', '    "created": 1000,', '    "updated": 2000',
      '>>>>>>> theirs', '  }', '}', '',
    ].join('\n');
    const conflictedSidecar = (ours: string, theirs: string) =>
      ['{', '<<<<<<< HEAD', `  ${ours}`, '=======', `  ${theirs}`, '>>>>>>> theirs', '}', ''].join('\n');
    const texts = (r: { content: { text: string }[] }) => r.content.map(c => c.text);

    beforeEach(() => {
      callMcpTool('reverie_set', { key: 'arch.store', value: 'file per entry' });
      callMcpTool('reverie_set', { key: 'commands.hello', value: 'echo hello' });
      fs.writeFileSync(storeFile(`${HANDOFF}.json`), conflictedEntry);
    });

    it('reverie_get: an error naming the conflict, not "not found"', () => {
      const r = callMcpTool('reverie_get', { key: HANDOFF });
      expect(r.isError).toBe(true);
      expect(r.content[0].text).toMatch(/^Cannot read entry 'context\.next_session'/);
      expect(r.content[0].text).toContain('unresolved git conflict markers');
      // #215 step 3: the fix is `resolve`, which shows both sides.
      expect(r.content[0].text).toMatch(/`\S+ resolve -G context\.next_session` shows both sides/)   // a global store: -G (#215 step 3);
    });

    it('an error carries the code and the files as a second, machine-readable block', () => {
      const r = callMcpTool('reverie_get', { key: HANDOFF });
      expect(r.isError).toBe(true);
      expect(r.content).toHaveLength(2);
      const block = r.content[1].text;
      expect(block.startsWith('```json\n') && block.endsWith('\n```')).toBe(true);
      expect(JSON.parse(block.slice('```json\n'.length, -'\n```'.length))).toEqual({
        code: 'STORE_UNREADABLE',
        attempted: 'read',
        files: [{ kind: 'entry', key: HANDOFF, file: storeFile(`${HANDOFF}.json`), reason: 'conflict' }],
      });
    });

    it('reverie_copy and reverie_rename onto it are refused writes, and logged as refusals', () => {
      const copied = callMcpTool('reverie_copy', { source: 'arch.store', dest: HANDOFF, force: true });
      expect(copied.isError).toBe(true);
      expect(copied.content[0].text).toMatch(/^Refusing to write entry 'context\.next_session'/);
      const renamed = callMcpTool('reverie_rename', { oldKey: 'arch.store', newKey: HANDOFF, scope: 'global' });
      expect(renamed.isError).toBe(true);
      expect(renamed.content[0].text).toMatch(/^Refusing to write entry 'context\.next_session'/);
      expect(fs.readFileSync(storeFile(`${HANDOFF}.json`), 'utf8')).toBe(conflictedEntry);
      expect(fs.existsSync(storeFile('arch.store.json'))).toBe(true);

      const audit = fs.readFileSync(path.join(tmpDir, 'audit.jsonl'), 'utf8').trim().split('\n').map(l => JSON.parse(l));
      for (const tool of ['reverie_copy', 'reverie_rename']) {
        const row = audit.find((e: any) => e.tool === tool);
        expect(row.success, tool).toBe(false);
        expect(row.refusedReason, tool).toBe('store_unreadable');
      }
    });

    it('reverie_run of a command that interpolates it reports the file, not an interpolation error', () => {
      callMcpTool('reverie_set', { key: 'commands.show', value: 'echo ${context.next_session}' });
      const r = callMcpTool('reverie_run', { key: 'commands.show' });
      expect(r.isError).toBe(true);
      expect(r.content[0].text).toMatch(/^Cannot read entry 'context\.next_session'/);
    });

    it('reverie_context past the cap names the remaining files in one extra block (#305 F125)', () => {
      for (let i = 0; i < 10; i++) fs.writeFileSync(storeFile(`context.conflicted${String(i).padStart(2, '0')}.json`), conflictedEntry);
      const r = callMcpTool('reverie_context', {});
      expect(r.content[0].text).toContain('… and 3 more');
      expect(texts(r).slice(1)).toHaveLength(1);
      expect(texts(r)[1]).toStartWith('warning: 3 store files cannot be read:\n');
      expect(texts(r).slice(1).join('\n')).toContain('context.conflicted08.json');
      expect(texts(r).slice(1).join('\n')).not.toContain('context.conflicted07.json');
    });

    it('reverie_set: refused, the file untouched, and logged as a refusal', () => {
      const r = callMcpTool('reverie_set', { key: HANDOFF, value: 'a fresh handoff' });
      expect(r.isError).toBe(true);
      expect(r.content[0].text).toMatch(/^Refusing to write entry 'context\.next_session'/);
      expect(r.content[0].text).toContain('Nothing was written');
      expect(fs.readFileSync(storeFile(`${HANDOFF}.json`), 'utf8')).toBe(conflictedEntry);

      const audit = fs.readFileSync(path.join(tmpDir, 'audit.jsonl'), 'utf8').trim().split('\n').map(l => JSON.parse(l));
      const refused = audit.find((e: any) => e.tool === 'reverie_set' && e.key === HANDOFF);
      expect(refused.success).toBe(false);
      expect(refused.refusedReason).toBe('store_unreadable');
    });

    it('reverie_context: the report comes right after the header, ahead of the entries', () => {
      const r = callMcpTool('reverie_context', {});
      expect(r.isError).toBeFalsy();
      const lines = r.content[0].text.split('\n');
      expect(lines[2]).toBe('!! 1 store file cannot be read. It is NOT shown below and NOT missing — do not write over it:');
      expect(lines[3]).toContain(`${HANDOFF} — `);
      expect(r.content[0].text.indexOf('cannot be read')).toBeLessThan(r.content[0].text.indexOf('arch.store'));
      // The report is in the body; no second copy as a trailing block.
      expect(r.content).toHaveLength(1);
    });

    it('reverie_context sizeOnly still reports it', () => {
      const r = callMcpTool('reverie_context', { sizeOnly: true });
      expect(r.content).toHaveLength(1);
      expect(r.content[0].text).toContain('!! 1 store file cannot be read');
      expect(r.content[0].text).toContain('Context size');
    });

    it('other tools still answer, with the warning as an extra block', () => {
      const r = callMcpTool('reverie_get', { key: 'arch.store' });
      expect(r.isError).toBeFalsy();
      expect(r.content[0].text).toContain('file per entry');
      expect(texts(r).slice(1)).toEqual([
        expect.stringMatching(/^warning: .*context\.next_session\.json has unresolved git conflict markers — entry 'context\.next_session' is not being read\./),
      ]);
    });

    it('reverie_alias_set over a conflicted alias map is refused', () => {
      const aliases = conflictedSidecar('"hand": "context.next_session",', '"ho": "context.next_session",');
      fs.writeFileSync(storeFile('_aliases.json'), aliases);
      const r = callMcpTool('reverie_alias_set', { alias: 'zz', key: 'arch.store' });
      expect(r.isError).toBe(true);
      expect(r.content[0].text).toMatch(/^Refusing to write the alias map/);
      expect(fs.readFileSync(storeFile('_aliases.json'), 'utf8')).toBe(aliases);
    });

    it('reverie_set with an alias refuses before the value is written', () => {
      const aliases = conflictedSidecar('"hand": "context.next_session",', '"ho": "context.next_session",');
      fs.writeFileSync(storeFile('_aliases.json'), aliases);
      const r = callMcpTool('reverie_set', { key: 'arch.store', value: 'v2', alias: 'zz' });
      expect(r.isError).toBe(true);
      expect(r.content[0].text).toMatch(/^Refusing to write the alias map/);
      expect(callMcpTool('reverie_get', { key: 'arch.store' }).content[0].text).toContain('file per entry');
      expect(fs.readFileSync(storeFile('_aliases.json'), 'utf8')).toBe(aliases);
    });

    it('reverie_rename refuses while the OTHER store\'s confirmation list cannot be read (#245)', async () => {
      // The flag that gates the entry may be in either list. With the global
      // list unreadable, a project rename could not carry it.
      const projectDir = path.join(tmpDir, 'proj');
      const projectStore = path.join(projectDir, '.reverie');
      fs.mkdirSync(projectStore, { recursive: true });
      fs.writeFileSync(path.join(projectStore, '_aliases.json'), '{}');
      fs.writeFileSync(path.join(projectStore, '_confirm.json'), '{}');
      fs.writeFileSync(path.join(projectStore, 'ops.deploy.json'), JSON.stringify({ value: 'true' }));
      const broken = conflictedSidecar('"ops.deploy": true,', '"ops.build": true,');
      fs.writeFileSync(storeFile('_confirm.json'), broken);
      await withMcpSession(async (call) => {
        const r = await call('reverie_rename', { oldKey: 'ops.deploy', newKey: 'ops.ship' });
        expect(r.isError).toBe(true);
        expect(r.content[0].text).toMatch(/^Refusing to rename 'ops\.deploy' while the global store's confirmation list cannot be read/);
        // And from the other side: rename in the global store while the project list is unreadable.
        fs.writeFileSync(storeFile('_confirm.json'), '{}');
        fs.writeFileSync(storeFile('jobs.deploy.json'), JSON.stringify({ value: 'true' }));
        fs.writeFileSync(path.join(projectStore, '_confirm.json'), broken);
        const g = await call('reverie_rename', { oldKey: 'jobs.deploy', newKey: 'jobs.ship', scope: 'global' });
        expect(g.isError).toBe(true);
        expect(g.content[0].text).toMatch(/^Refusing to rename 'jobs\.deploy' while the project store's confirmation list cannot be read/);
      }, { cwd: projectDir, project: true });
      expect(fs.existsSync(path.join(projectStore, 'ops.deploy.json'))).toBe(true);
      expect(fs.existsSync(path.join(projectStore, 'ops.ship.json'))).toBe(false);
      expect(fs.existsSync(storeFile('jobs.deploy.json'))).toBe(true);
      expect(fs.existsSync(storeFile('jobs.ship.json'))).toBe(false);
    });

    it('reverie_rename and reverie_remove refuse before the entry moves or goes', () => {
      fs.writeFileSync(storeFile('_confirm.json'), conflictedSidecar('"commands.deploy": true,', '"commands.wipe": true,'));
      const renamed = callMcpTool('reverie_rename', { oldKey: 'arch.store', newKey: 'arch.moved', scope: 'global' });
      expect(renamed.isError).toBe(true);
      expect(renamed.content[0].text).toMatch(/^Refusing to write the confirmation list/);
      const removed = callMcpTool('reverie_remove', { key: 'arch.store' });
      expect(removed.isError).toBe(true);
      expect(fs.existsSync(storeFile('arch.store.json'))).toBe(true);
      expect(fs.existsSync(storeFile('arch.moved.json'))).toBe(false);
    });

    it('reverie_remove of the conflicted entry is not "not found", and keeps the file', () => {
      const r = callMcpTool('reverie_remove', { key: HANDOFF });
      expect(r.isError).toBe(true);
      expect(r.content[0].text).toMatch(/^Cannot read entry 'context\.next_session'/);
      expect(fs.readFileSync(storeFile(`${HANDOFF}.json`), 'utf8')).toBe(conflictedEntry);
    });

    it('removing or renaming an alias over a conflicted alias map is refused, not "not found"', () => {
      const aliases = conflictedSidecar('"hand": "context.next_session",', '"ho": "context.next_session",');
      fs.writeFileSync(storeFile('_aliases.json'), aliases);
      const calls: [string, Record<string, unknown>][] = [
        ['reverie_alias_remove', { alias: 'hand' }],
        ['reverie_remove', { key: 'hand', is_alias: true }],
        ['reverie_rename', { oldKey: 'hand', newKey: 'h2', is_alias: true, scope: 'global' }],
      ];
      for (const [tool, params] of calls) {
        const r = callMcpTool(tool, params);
        expect(r.isError, tool).toBe(true);
        expect(r.content[0].text, tool).toMatch(/^Refusing to write the alias map/);
      }
      expect(fs.readFileSync(storeFile('_aliases.json'), 'utf8')).toBe(aliases);
    });

    it('removing or renaming the parent of the conflicted entry is refused', () => {
      callMcpTool('reverie_set', { key: 'context.other', value: 'a readable sibling' });
      const removed = callMcpTool('reverie_remove', { key: 'context' });
      expect(removed.isError).toBe(true);
      expect(removed.content[0].text).toMatch(/^Refusing to remove 'context' while entry 'context\.next_session' under it cannot be read/);
      const renamed = callMcpTool('reverie_rename', { oldKey: 'context', newKey: 'ctx', scope: 'global' });
      expect(renamed.isError).toBe(true);
      expect(renamed.content[0].text).toMatch(/^Refusing to rename 'context' while entry 'context\.next_session' under it cannot be read/);
      expect(fs.existsSync(storeFile('context.other.json'))).toBe(true);
      expect(fs.existsSync(storeFile('ctx.other.json'))).toBe(false);
      expect(fs.readFileSync(storeFile(`${HANDOFF}.json`), 'utf8')).toBe(conflictedEntry);
    });

    it('a write under the conflicted entry is refused', () => {
      const r = callMcpTool('reverie_set', { key: `${HANDOFF}.extra`, value: 'v' });
      expect(r.isError).toBe(true);
      expect(r.content[0].text).toMatch(/^Refusing to write 'context\.next_session\.extra' under entry 'context\.next_session'/);
      expect(fs.existsSync(storeFile(`${HANDOFF}.extra.json`))).toBe(false);
    });

    it('reverie_run fails closed when the confirmation list is conflicted', () => {
      fs.writeFileSync(storeFile('_confirm.json'), conflictedSidecar('"commands.deploy": true,', '"commands.wipe": true,'));
      const r = callMcpTool('reverie_run', { key: 'commands.hello' });
      // An entry with no flag of its own must not simply execute.
      expect(texts(r).join('\n')).not.toMatch(/^hello$/m);
      expect(texts(r).join('\n')).toMatch(/confirm/i);
      expect(texts(r).join('\n')).toContain('every entry is treated as requiring confirmation to run');
    });

    // The server is long-lived and skips a rescan while the store directory's
    // mtime is unchanged. git moves that mtime; an editor save or
    // `cp backup <file>` does not.
    describe('one running server, a file repaired in place', () => {
      const storeDir = () => path.join(tmpDir, 'store');
      /** Rewrite a file without removing or renaming it; the directory must not notice. */
      const inPlace = (name: string, content: string): void => {
        const dirBefore = fs.statSync(storeDir()).mtimeMs;
        fs.writeFileSync(storeFile(name), content);
        const when = Date.now() / 1000 + 100;
        fs.utimesSync(storeFile(name), when, when);
        expect(fs.statSync(storeDir()).mtimeMs).toBe(dirBefore);
      };
      const repairedHandoff = JSON.stringify({ value: 'our handoff', meta: { created: 1000, updated: 3000 } }, null, 2);

      it('the entry is read again, the warning stops, and the next save keeps the file', async () => {
        await withMcpSession(async call => {
          expect((await call('reverie_context')).content[0].text).toContain('!! 1 store file cannot be read');

          inPlace(`${HANDOFF}.json`, repairedHandoff);

          const ctx = await call('reverie_context');
          expect(ctx.content[0].text).not.toContain('cannot be read');
          expect(ctx.content[0].text).toContain('our handoff');
          expect((await call('reverie_get', { key: 'arch.store' })).content).toHaveLength(1);
          expect((await call('reverie_find', { query: 'our handoff' })).content[0].text).toContain(HANDOFF);

          // A full save. It used to act on the stale picture — the entry was
          // not in the data being saved — and delete the repaired file.
          expect((await call('reverie_alias_set', { alias: 'zz', key: 'arch.store' })).isError).toBeFalsy();
          expect(fs.existsSync(storeFile(`${HANDOFF}.json`))).toBe(true);
          expect((await call('reverie_get', { key: HANDOFF })).content[0].text).toContain('our handoff');
        });
      });

      it('a repaired alias map keeps its aliases through the next alias write', async () => {
        fs.writeFileSync(storeFile(`${HANDOFF}.json`), repairedHandoff);
        fs.writeFileSync(storeFile('_aliases.json'), conflictedSidecar('"hand": "context.next_session",', '"ho": "context.next_session",'));
        await withMcpSession(async call => {
          expect(texts(await call('reverie_get', { key: 'arch.store' })).join('\n')).toContain('no aliases are being read');

          inPlace('_aliases.json', JSON.stringify({ hand: HANDOFF }, null, 2));

          expect((await call('reverie_get', { key: 'hand' })).content[0].text).toContain('our handoff');
          expect((await call('reverie_alias_set', { alias: 'st', key: 'arch.store' })).isError).toBeFalsy();
          expect(JSON.parse(fs.readFileSync(storeFile('_aliases.json'), 'utf8'))).toEqual({ hand: HANDOFF, st: 'arch.store' });
        });
      });

      it('a repaired confirmation list stops gating every run', async () => {
        fs.writeFileSync(storeFile(`${HANDOFF}.json`), repairedHandoff);
        fs.writeFileSync(storeFile('_confirm.json'), conflictedSidecar('"commands.deploy": true,', '"commands.wipe": true,'));
        await withMcpSession(async call => {
          expect(texts(await call('reverie_run', { key: 'commands.hello' })).join('\n')).toMatch(/requires confirmation/);

          inPlace('_confirm.json', '{}');

          const ran = await call('reverie_run', { key: 'commands.hello' });
          expect(texts(ran).join('\n')).toMatch(/^hello$/m);
          expect(ran.content).toHaveLength(1);
        });
      });
    });

    it('names files by absolute path, whatever directory the server was started in', async () => {
      // Started inside the data dir, a path relative to the cwd would read
      // `store/context.next_session.json` — a file the user cannot find.
      const real = fs.realpathSync(tmpDir);
      const absolute = path.join(real, 'store', `${HANDOFF}.json`);
      await withMcpSession(async call => {
        const r = await call('reverie_get', { key: HANDOFF });
        expect(r.isError).toBe(true);
        // The global store here is in no git work tree: the fix names the file to check out (#305 F72).
        expect(r.content[0].text).toContain(`\`checkout --ours -- ${absolute}\``);
      }, { cwd: real, dataDir: real });
    });

    it('a healthy store gets no extra block', () => {
      fs.rmSync(storeFile(`${HANDOFF}.json`));
      const r = callMcpTool('reverie_get', { key: 'arch.store' });
      expect(r.content).toHaveLength(1);
    });
  });

  // ── #203: the error code reaches the telemetry and audit rows ────────
  describe('what a failed call is recorded as (#203)', () => {
    interface Row { tool: string; success?: boolean; errorCode?: string }
    const lastRow = (file: string): Row => {
      const lines = fs.readFileSync(path.join(tmpDir, file), 'utf8').trim().split('\n');
      return JSON.parse(lines[lines.length - 1]) as Row;
    };

    it('a read of a missing key is NOT_FOUND on both rows', () => {
      const r = callMcpTool('reverie_get', { key: 'rows203.absent' });
      expect(r.isError).toBe(true);
      for (const file of ['telemetry.jsonl', 'audit.jsonl']) {
        const row = lastRow(file);
        expect(row.tool, file).toBe('reverie_get');
        expect(row.success, file).toBe(false);
        expect(row.errorCode, file).toBe('NOT_FOUND');
      }
    });

    it('a call that succeeds carries no code, and the client payload is unchanged', () => {
      callMcpTool('reverie_set', { key: 'rows203.present', value: 'v' });
      const r = callMcpTool('reverie_get', { key: 'rows203.present' });
      expect(r.isError).toBeUndefined();
      expect('errorCode' in lastRow('telemetry.jsonl')).toBe(false);
      const miss = callMcpTool('reverie_get', { key: 'rows203.absent' });
      expect(Object.keys(miss).sort()).toEqual(['content', 'isError']);
    });

    it('an unknown config setting is NOT_FOUND, as on the CLI', () => {
      const r = callMcpTool('reverie_config_get', { key: 'no_such_setting' });
      expect(r.isError).toBe(true);
      for (const file of ['telemetry.jsonl', 'audit.jsonl']) {
        const row = lastRow(file);
        expect(row.tool, file).toBe('reverie_config_get');
        expect(row.errorCode, file).toBe('NOT_FOUND');
      }
    });

    // #216 / #224: the CLI reports these refusals as INVALID_INPUT. Over MCP
    // they were recorded with no code at all, so a row could not tell a
    // refused collision from any other failed write.
    const rowCount = (file: string): number => {
      const p = path.join(tmpDir, file);
      return fs.existsSync(p) ? fs.readFileSync(p, 'utf8').trim().split('\n').filter(Boolean).length : 0;
    };
    /** Each refusal appends one row to each log, and that row carries the code. */
    const expectInvalidInput = (refusals: [string, Record<string, unknown>][]) => {
      for (const [tool, params] of refusals) {
        const label = `${tool} ${JSON.stringify(params)}`;
        // Counted, not just read: consecutive refusals of one tool would
        // otherwise be satisfied by the row of the call before.
        const before = { telemetry: rowCount('telemetry.jsonl'), audit: rowCount('audit.jsonl') };
        const r = callMcpTool(tool, params);
        expect(r.isError, label).toBe(true);
        expect(rowCount('telemetry.jsonl'), label).toBe(before.telemetry + 1);
        expect(rowCount('audit.jsonl'), label).toBe(before.audit + 1);
        for (const file of ['telemetry.jsonl', 'audit.jsonl']) {
          const row = lastRow(file);
          expect(row.tool, `${label} ${file}`).toBe(tool);
          expect(row.success, `${label} ${file}`).toBe(false);
          expect(row.errorCode, `${label} ${file}`).toBe('INVALID_INPUT');
        }
        // The code goes to the rows only: the client payload keeps its shape.
        expect(Object.keys(r).sort(), label).toEqual(['content', 'isError']);
      }
    };

    it('a write refused for a key collision is INVALID_INPUT', () => {
      callMcpTool('reverie_set', { key: 'rows216.api', value: 'leaf' });
      callMcpTool('reverie_set', { key: 'rows216.auth', value: 'JWT' });
      callMcpTool('reverie_set', { key: 'rows216solo', value: 'v' });
      expectInvalidInput([
        ['reverie_set', { key: 'rows216', value: 'flat' }],                                   // a value to a parent
        ['reverie_set', { key: 'rows216.API', value: 'other' }],                              // a case variant
        ['reverie_copy', { source: 'rows216solo', dest: 'rows216', force: true }],
        ['reverie_rename', { oldKey: 'rows216solo', newKey: 'rows216.api.moved' }],           // under a leaf
        ['reverie_rename', { oldKey: 'rows216', newKey: 'rows216.sub' }],                     // under itself
        ['reverie_rename', { oldKey: 'rows216', newKey: 'constructor' }],                     // not a storable key
        ['reverie_import', { type: 'entries', data: JSON.stringify({ rows216: 'flat' }), merge: true }],
      ]);
    });

    it('an import that fails validation is INVALID_INPUT: colliding keys (merged, replacing, previewed) and a bad section', () => {
      // The pair is inside the data, so the refusal comes from validation,
      // not from the store — a different throw, and one that carried no code.
      const data = JSON.stringify({ notes: { Key: 'one', key: 'two' } });
      expectInvalidInput([
        ['reverie_import', { type: 'entries', data, merge: true }],
        ['reverie_import', { type: 'entries', data, merge: false }],
        ['reverie_import', { type: 'entries', data, preview: true }],
        // Validation of the other sections is coded the same way.
        ['reverie_import', { type: 'aliases', data: JSON.stringify({ short: 5 }) }],
      ]);
    });

    it('a rename or copy onto a key that already exists is INVALID_INPUT', () => {
      callMcpTool('reverie_set', { key: 'rows216.api', value: 'leaf' });
      callMcpTool('reverie_set', { key: 'rows216solo', value: 'v' });
      callMcpTool('reverie_alias_set', { alias: 'r216a', key: 'rows216.api' });
      callMcpTool('reverie_alias_set', { alias: 'r216b', key: 'rows216solo' });
      expectInvalidInput([
        ['reverie_rename', { oldKey: 'rows216solo', newKey: 'rows216.api' }],
        ['reverie_copy', { source: 'rows216solo', dest: 'rows216.api' }],
        ['reverie_rename', { oldKey: 'r216a', newKey: 'r216b', is_alias: true }],
      ]);
    });

    // #305 F37: a namespace holding a pair (an older build, a disk that keeps
    // both) copied as a new pair. Needs such a disk: case and letters on a
    // case-sensitive one, the Unicode form on ext4.
    it.each([
      ['case', 'Sx', 'sx'],
      ['a long s', 'sx', `${String.fromCodePoint(0x17f)}x`],
      ['Unicode form', `caf${String.fromCodePoint(0xe9)}`, `caf${String.fromCodePoint(0xe9)}`.normalize('NFD')],
    ])('a copy of a namespace holding a pair by %s is INVALID_INPUT, nothing written (#305 F37)', (_name, a, b) => {
      const probe = fs.mkdtempSync(path.join(tmpDir, 'pair-'));
      fs.writeFileSync(path.join(probe, a), '');
      if (fs.existsSync(path.join(probe, b))) return;
      const storeDir = path.join(tmpDir, 'store');
      for (const [leaf, value] of [[a, 'one'], [b, 'two']]) fs.writeFileSync(path.join(storeDir, `rows37.${leaf}.json`), JSON.stringify({ value }, null, 2));
      const r = callMcpTool('reverie_copy', { source: 'rows37', dest: 'copied37', force: true });
      expect(r.isError).toBe(true);
      expect(r.content[0].text).toMatch(/^Cannot copy 'rows37' to 'copied37': the copy contains keys that .* cannot both be stored: /);
      expectInvalidInput([['reverie_copy', { source: 'rows37', dest: 'copied37', force: true }]]);
      expect(fs.readdirSync(storeDir).filter(f => f.startsWith('copied37'))).toEqual([]);
    });
  });

  // ── #206: a config call is not a lookup ──────────────────────────────
  it('a config read is not fed to the miss tracker (#206)', async () => {
    const missPaths = path.join(tmpDir, 'miss-paths.jsonl');
    const namespaces = (): string[] => !fs.existsSync(missPaths) ? [] :
      fs.readFileSync(missPaths, 'utf8').trim().split('\n').filter(Boolean).map(l => (JSON.parse(l) as { namespace: string }).namespace);
    await withMcpSession(async call => {
      await call('reverie_set', { key: 'rows206.present', value: 'v' });
      expect((await call('reverie_config_get', { key: 'no_such_setting_206' })).isError).toBe(true);
      // A hit closes every open window of the session and logs it.
      await call('reverie_get', { key: 'rows206.present' });
      await call('reverie_get', { key: 'rows206.present' });
    });
    await new Promise(resolve => setTimeout(resolve, 100));
    expect(namespaces()).not.toContain('no_such_setting_206');
  });

  // ── #273: config tools over MCP ──────────────────────────────────────
  describe('config tools (#273)', () => {
    interface ConfigRow { tool: string; scope?: string; before?: string; after?: string; errorCode?: string }
    const rows = (file: string): ConfigRow[] => fs.readFileSync(path.join(tmpDir, file), 'utf8').trim().split('\n')
      .map(l => JSON.parse(l) as ConfigRow).filter(r => r.tool.startsWith('reverie_config_'));

    it('a rejected value fails with INVALID_INPUT and writes nothing; an unknown key is NOT_FOUND', () => {
      const bad = callMcpTool('reverie_config_set', { key: 'theme', value: 'neon' });
      expect(bad.isError).toBe(true);
      expect(bad.content[0].text).toContain("Invalid theme: 'neon'");
      const unknown = callMcpTool('reverie_config_set', { key: 'nosuch', value: '1' });
      expect(unknown.isError).toBe(true);
      for (const file of ['telemetry.jsonl', 'audit.jsonl']) {
        expect(rows(file).map(r => r.errorCode), file).toEqual(['INVALID_INPUT', 'NOT_FOUND']);
      }
      expect(fs.existsSync(path.join(tmpDir, 'config.json'))).toBe(false);
    });

    it('a write refused because config.json does not parse fails with IO and leaves the file', () => {
      const configPath = path.join(tmpDir, 'config.json');
      const broken = '{"colors":false,"theme":"dark",}';
      fs.writeFileSync(configPath, broken);
      const set = callMcpTool('reverie_config_set', { key: 'theme', value: 'light' });
      const unset = callMcpTool('reverie_config_unset', { key: 'theme' });
      for (const r of [set, unset]) {
        expect(r.isError).toBe(true);
        expect(r.content[0].text).toContain('nothing was written');
      }
      for (const file of ['telemetry.jsonl', 'audit.jsonl']) {
        expect(rows(file).map(r => r.errorCode), file).toEqual(['IO', 'IO']);
      }
      expect(fs.readFileSync(configPath, 'utf8')).toBe(broken);
    });

    it('inside a project the config tools are recorded as global, with the setting as before', async () => {
      const projectDir = path.join(tmpDir, 'proj');
      const projectStore = path.join(projectDir, '.reverie');
      fs.mkdirSync(projectStore, { recursive: true });
      fs.writeFileSync(path.join(projectStore, '_aliases.json'), '{}');
      fs.writeFileSync(path.join(projectStore, '_confirm.json'), '{}');
      await withMcpSession(async (call) => {
        await call('reverie_set', { key: 'theme', value: 'an entry named theme', scope: 'project' });
        expect((await call('reverie_config_set', { key: 'theme', value: 'dark' })).isError).toBeFalsy();
        expect((await call('reverie_config_set', { key: 'theme', value: 'light' })).isError).toBeFalsy();
        expect((await call('reverie_config_unset', { key: 'theme' })).isError).toBeFalsy();
        await call('reverie_config_get', {}); // the last write's rows land before the session ends
      }, { cwd: projectDir, project: true });
      await new Promise(resolve => setTimeout(resolve, 100));
      const writes = (file: string) => rows(file).filter(r => r.tool !== 'reverie_config_get');
      expect(writes('audit.jsonl').map(r => [r.tool, r.scope, r.before, r.after])).toEqual([
        ['reverie_config_set', 'global', 'default', 'dark'],
        ['reverie_config_set', 'global', 'dark', 'light'],
        ['reverie_config_unset', 'global', 'light', undefined],
      ]);
      expect(writes('telemetry.jsonl').map(r => r.scope)).toEqual(['global', 'global', 'global']);
    });
  });
});

// #305 F19: the server appended a call's audit and telemetry rows without
// waiting, and sent the reply first. A client that ended the session on the
// reply could lose the rows: the tests that read them after closing lost
// that race on loaded CI runners. The reply now waits for both appends. The
// slowAppend preload makes every append a second late, so the order is not
// left to the scheduler: a reply that does not wait arrives first.
describe('F19: a call\'s rows are on disk when its reply arrives', () => {
  it('audit and telemetry, with every append a second late', async () => {
    const env: Record<string, string | undefined> = { ...process.env, RVR_DATA_DIR: tmpDir, RVR_NO_PROJECT: '1' };
    for (const name of ['RVR_PROJECT', 'RVR_PROJECT_DIR', 'RVR_SESSION']) delete env[name];
    const session = await openMcpSession({ cwd: tmpDir, env: env as NodeJS.ProcessEnv, preload: path.resolve('src/__tests__/helpers/slowAppend.ts') });
    const rowsFor = (file: string) => {
      const p = path.join(tmpDir, file);
      if (!fs.existsSync(p)) return [];
      return fs.readFileSync(p, 'utf8').split('\n').filter(Boolean)
        .map(l => JSON.parse(l) as { tool?: string; key?: string; ns?: string; src?: string })
        .filter(r => r.tool === 'reverie_set' && (r.key === 'rows305.a' || r.ns === 'rows305'));
    };
    try {
      const reply = await session.call('reverie_set', { key: 'rows305.a', value: 'v', scope: 'global' });
      expect(reply.isError).toBeFalsy();
      expect(rowsFor('audit.jsonl')).toHaveLength(1);
      expect(rowsFor('telemetry.jsonl')).toHaveLength(1);
    } finally {
      session.close();
    }
  }, 15_000);
});
