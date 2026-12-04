import { spawn } from 'child_process';
import path from 'path';
import { pathToFileURL } from 'url';

export interface McpToolResult {
  content: { type: string; text: string }[];
  isError?: boolean;
}

export interface McpSession {
  /** Call a tool and wait for its result. */
  call(tool: string, args?: Record<string, unknown>): Promise<McpToolResult>;
  close(): void;
  /** What the server has written to stderr so far. */
  stderr(): string;
  /** Send a tool call and do not wait for its reply. */
  send(tool: string, args?: Record<string, unknown>): void;
  /** End the client's input only, as a client that quits does. */
  endInput(): void;
  /** Stop reading the server's output: its next write fails (EPIPE). */
  closeOutput(): void;
  /** Send the server a signal. */
  signal(sig: NodeJS.Signals): void;
  /** The server's exit. */
  exited: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
}

interface RpcMessage {
  id?: number;
  method?: string;
  result?: unknown;
  error?: unknown;
}

/**
 * One `dist/mcp-server.js` process, spoken to over stdio one request at a
 * time: what a client does. A confirm_token lives in the server's memory, so
 * the two steps of a gated `reverie_run` have to be calls to one process.
 * `env` is passed whole (Bun does not hand runtime env changes to a child
 * spawned without one). `preload` is a module Bun runs in the server first.
 * With `roots`, the client advertises the roots capability and answers the
 * server's `roots/list` with these directories, unless `answerRoots` is
 * false. `entry: 'cli'` starts the server as `rvr mcp-server` does
 * (dist/index.js), not dist/mcp-server.js. `command` starts that file
 * itself instead (a link to it, as npm links one), with no arguments.
 */
export async function openMcpSession(opts: { cwd: string; env: NodeJS.ProcessEnv; preload?: string; roots?: string[]; answerRoots?: boolean; entry?: 'cli'; command?: string }): Promise<McpSession> {
  const entry = opts.entry === 'cli' ? [path.resolve('dist/index.js'), 'mcp-server'] : [path.resolve('dist/mcp-server.js')];
  const args = [...(opts.preload !== undefined ? ['--preload', opts.preload] : []), ...entry];
  const proc = opts.command !== undefined
    ? spawn(opts.command, [], { cwd: opts.cwd, env: opts.env, stdio: ['pipe', 'pipe', 'pipe'] })
    : spawn('bun', args, { cwd: opts.cwd, env: opts.env, stdio: ['pipe', 'pipe', 'pipe'] });
  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(resolve => {
    proc.on('exit', (code, signal) => { resolve({ code, signal }); });
  });
  let stderr = '';
  proc.stderr.on('data', (chunk: Buffer) => { stderr += chunk.toString(); });
  const waiting = new Map<number, (msg: RpcMessage) => void>();
  let buffered = '';
  proc.stdout.on('data', (chunk: Buffer) => {
    buffered += chunk.toString();
    for (let nl = buffered.indexOf('\n'); nl !== -1; nl = buffered.indexOf('\n')) {
      const line = buffered.slice(0, nl);
      buffered = buffered.slice(nl + 1);
      let msg: RpcMessage;
      try { msg = JSON.parse(line) as RpcMessage; } catch { continue; }
      if (msg.method !== undefined && msg.id !== undefined) {
        // A request from the server.
        if (msg.method === 'roots/list' && opts.answerRoots === false) continue;
        const reply = msg.method === 'roots/list' && opts.roots !== undefined
          ? { result: { roots: opts.roots.map(dir => ({ uri: pathToFileURL(dir).href })) } }
          : { error: { code: -32601, message: 'Method not found' } };
        proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, ...reply }) + '\n');
        continue;
      }
      if (typeof msg.id === 'number') {
        waiting.get(msg.id)?.(msg);
        waiting.delete(msg.id);
      }
    }
  });
  let nextId = 1;
  const request = (method: string, params: unknown): Promise<RpcMessage> => new Promise((resolve, reject) => {
    const id = nextId++;
    const timer = setTimeout(() => { reject(new Error(`MCP ${method} timed out`)); }, 20_000);
    waiting.set(id, msg => { clearTimeout(timer); resolve(msg); });
    proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
  });
  const capabilities = opts.roots !== undefined ? { roots: { listChanged: false } } : {};
  await request('initialize', { protocolVersion: '2024-11-05', capabilities, clientInfo: { name: 'test', version: '1.0' } });
  proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
  return {
    async call(tool, args = {}) {
      const msg = await request('tools/call', { name: tool, arguments: args });
      if (msg.error !== undefined) throw new Error(`MCP ${tool} failed: ${JSON.stringify(msg.error)}`);
      return msg.result as McpToolResult;
    },
    close() {
      proc.stdin.end();
      proc.kill();
    },
    stderr: () => stderr,
    send(tool, args = {}) {
      proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: nextId++, method: 'tools/call', params: { name: tool, arguments: args } }) + '\n');
    },
    endInput() { proc.stdin.end(); },
    closeOutput() { proc.stdout.destroy(); },
    signal(sig) { proc.kill(sig); },
    exited,
  };
}
