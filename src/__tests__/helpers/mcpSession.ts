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
 * server's `roots/list` with these directories.
 */
export async function openMcpSession(opts: { cwd: string; env: NodeJS.ProcessEnv; preload?: string; roots?: string[] }): Promise<McpSession> {
  const args = [...(opts.preload !== undefined ? ['--preload', opts.preload] : []), path.resolve('dist/mcp-server.js')];
  const proc = spawn('bun', args, { cwd: opts.cwd, env: opts.env, stdio: ['pipe', 'pipe', 'pipe'] });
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
  };
}
