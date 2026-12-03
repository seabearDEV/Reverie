#!/usr/bin/env bun
/**
 * Writes the generated reference pages from an rvr binary:
 *
 *   docs/reference/commands.md   from `rvr manifest --json` and each command's --help
 *   docs/reference/mcp-tools.md  from the MCP server's initialize and tools/list
 *
 *   bun scripts/docs/generate.mjs [--check] [--rvr <path>]
 *
 * Without --rvr it runs this checkout's build (`bun dist/index.js`), so run
 * `bun run build` first. --check writes nothing and exits 1 when a page differs
 * from what the binary gives, naming the page; CI runs it on every pull request
 * that touches src/.
 *
 * Every run gets a fresh temp directory as its working directory and data
 * directory, so no store, setting or custom instruction of yours shows up in a
 * page. Neither page names a version.
 */
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '../..');
const OUT = path.join(ROOT, 'docs/reference');

const argv = process.argv.slice(2);
const CHECK = argv.includes('--check');
const rvrAt = argv.indexOf('--rvr');
const BIN = rvrAt >= 0 ? [path.resolve(argv[rvrAt + 1])] : [process.execPath, path.join(ROOT, 'dist/index.js')];
if (!fs.existsSync(BIN[BIN.length - 1])) {
  console.error(`No binary at ${BIN[BIN.length - 1]}: run \`bun run build\`, or pass --rvr <path>.`);
  process.exit(2);
}

const TMP = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'rvr-docs-')));
const SCRUB = ['RVR_PROJECT', 'RVR_PROJECT_DIR', 'RVR_NO_PROJECT', 'RVR_SESSION', 'RVR_OUTPUT',
  'RVR_AGENT_NAME', 'RVR_COMMITTER', 'RVR_BOOTSTRAP_MAX_BYTES', 'RVR_BOOTSTRAP_GIST_CHARS',
  'RVR_STDIN_WAIT_MS', 'RVR_TEST', 'RVR_TEST_CHECKOUT', 'CLAUDECODE', 'CLAUDE_CODE_ENTRYPOINT',
  'CLAUDE_CODE_SESSION_ID', 'DEBUG'];
const env = { ...process.env, RVR_DATA_DIR: path.join(TMP, 'data'), NO_COLOR: '1', COLUMNS: '80' };
for (const k of SCRUB) delete env[k];
fs.mkdirSync(env.RVR_DATA_DIR);

function rvr(args) {
  const r = spawnSync(BIN[0], [...BIN.slice(1), ...args], { cwd: TMP, env, encoding: 'utf8', input: '', timeout: 30000 });
  if (r.status !== 0) throw new Error(`rvr ${args.join(' ')} exited ${r.status}: ${r.stderr}`);
  return r.stdout;
}

/** The MCP server's answers to initialize and tools/list. */
function mcp() {
  return new Promise((resolve, reject) => {
    const child = spawn(BIN[0], [...BIN.slice(1), 'mcp-server'], { cwd: TMP, env, stdio: ['pipe', 'pipe', 'pipe'] });
    const answers = {};
    let buf = '';
    const timer = setTimeout(() => { child.kill(); reject(new Error('the MCP server did not answer tools/list in 30 s')); }, 30000);
    child.stdout.on('data', (d) => {
      buf += d;
      let nl;
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line) continue;
        const msg = JSON.parse(line);
        if (msg.id === 1) {
          answers.init = msg.result;
          child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
          child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }) + '\n');
        } else if (msg.id === 2) {
          answers.tools = msg.result.tools;
          clearTimeout(timer);
          child.kill();
          resolve(answers);
        }
      }
    });
    child.on('error', reject);
    child.stdin.write(JSON.stringify({
      jsonrpc: '2.0', id: 1, method: 'initialize',
      params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'docs-generate', version: '0' } },
    }) + '\n');
  });
}

// ── markdown helpers ─────────────────────────────────────────────────────

/** Escapes text for a table cell or a paragraph, leaving `code spans` alone. */
function md(text) {
  return String(text).split(/(`[^`]*`)/).map((part, i) => (i % 2 ? part
    : part.replace(/\\/g, '\\\\').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/\|/g, '\\|').replace(/\*/g, '\\*').replace(/_/g, '\\_'))).join('');
}
function code(text) {
  const s = String(text);
  return s.includes('`') ? `\`\` ${s} \`\`` : `\`${s}\``;
}
/** In a table cell, a pipe inside a code span still ends the cell: escape it,
 *  and a backslash first, so that one already there cannot undo the escape. */
function cellCode(text) {
  return code(String(text)).replace(/\\/g, '\\\\').replace(/\|/g, '\\|');
}
/** A description as a sentence, for the line under a command's usage. */
function sentence(text) {
  const t = String(text).trim();
  return /[.!?]$/.test(t) ? t : `${t}.`;
}
function anchor(heading) {
  return heading.toLowerCase().replace(/[^a-z0-9 _-]/g, '').trim().replace(/ /g, '-');
}

// ── commands.md ──────────────────────────────────────────────────────────

/** The Usage line of a command's --help, named rvr, without the short alias. */
function usage(words, aliases) {
  const help = rvr([...words, '--help']);
  const m = help.match(/^Usage: (.+(?:\n {2,}.+)*)/m);
  if (!m) throw new Error(`no Usage line in rvr ${words.join(' ')} --help`);
  let line = m[1].replace(/\s+/g, ' ').trim();
  line = line.replace(/^\S+/, 'rvr');
  for (const a of aliases ?? []) line = line.replace(`${words[words.length - 1]}|${a}`, words[words.length - 1]);
  return line;
}

function optionsTable(options) {
  const rows = options.filter((o) => o.flags !== '-h, --help');
  if (!rows.length) return '';
  return ['| Option | Description |', '|---|---|',
    ...rows.map((o) => `| ${cellCode(o.flags)} | ${md(o.description)} |`)].join('\n') + '\n';
}

function commandsPage(manifest) {
  const out = [];
  out.push('# Command reference');
  out.push('');
  out.push('<!-- Generated by scripts/docs/generate.mjs from `rvr manifest --json` and each command\'s --help. Do not edit: change the command, then run `bun run build && bun scripts/docs/generate.mjs`. -->');
  out.push('');
  out.push('Every `rvr` command, with its options, as the binary describes itself. `rvr <command> --help` prints the same for one command, and `rvr manifest --json` all of it as JSON.');
  out.push('');
  out.push('**Options every command takes.** `--json` prints one JSON envelope on stdout instead of text (see [JSON output](json-output.md)); `RVR_OUTPUT=json` does the same for every command. `--debug` prints debug output. `-V` / `--version` prints the version. `-h` / `--help` prints a command\'s help.');
  out.push('');
  out.push('**Scope.** Inside a project, a command reads the project store and falls through to the global store for a single key; it writes to the project store. `-G` / `--global` targets the global store. See [Project and global stores](../concepts/stores.md).');
  out.push('');
  out.push('| Command | Short | What it does |');
  out.push('|---|---|---|');
  for (const c of manifest.commands) {
    out.push(`| [${code(c.name)}](#${anchor(c.name)}) | ${(c.aliases ?? []).map(code).join(', ')} | ${md(c.description)} |`);
  }
  out.push('');
  for (const c of manifest.commands) {
    out.push(`## ${c.name}`);
    out.push('');
    out.push('```');
    out.push(usage([c.name], c.aliases));
    out.push('```');
    out.push('');
    out.push(md(sentence(c.description)) + (c.aliases?.length ? ` Short form: ${c.aliases.map(code).join(', ')}.` : ''));
    out.push('');
    const t = optionsTable(c.options ?? []);
    if (t) out.push(t);
    for (const s of c.subcommands ?? []) {
      out.push(`### ${c.name} ${s.name}`);
      out.push('');
      out.push('```');
      out.push(usage([c.name, s.name], s.aliases));
      out.push('```');
      out.push('');
      out.push(md(sentence(s.description)) + (s.aliases?.length ? ` Short form: ${s.aliases.map(code).join(', ')}.` : ''));
      out.push('');
      const st = optionsTable(s.options ?? []);
      if (st) out.push(st);
    }
  }
  return out.join('\n').replace(/\n{3,}/g, '\n\n').trimEnd() + '\n';
}

// ── mcp-tools.md ─────────────────────────────────────────────────────────

function typeOf(schema) {
  if (!schema) return 'any';
  if (schema.enum) return schema.enum.map((v) => JSON.stringify(v)).join(' \\| ');
  if (schema.anyOf) return schema.anyOf.map(typeOf).join(' \\| ');
  if (schema.type === 'array') return `${typeOf(schema.items)}[]`;
  if (Array.isArray(schema.type)) return schema.type.join(' \\| ');
  return schema.type ?? 'any';
}

function toolsPage({ init, tools }, manifest) {
  const map = manifest.mcpToolMap ?? {};
  const out = [];
  out.push('# MCP tools');
  out.push('');
  out.push('<!-- Generated by scripts/docs/generate.mjs from the MCP server\'s initialize and tools/list. Do not edit: change the tool, then run `bun run build && bun scripts/docs/generate.mjs`. -->');
  out.push('');
  out.push(`\`rvr mcp-server\` serves ${tools.length} tools over stdio. Each does what one \`rvr\` command does; the table names it. To connect a client, see [Getting started](../guides/getting-started.md); for when to use MCP rather than the CLI, see [CLI and MCP](../concepts/cli-and-mcp.md).`);
  out.push('');
  out.push('Every tool that touches a store takes an optional `scope`: `"project"` or `"global"`. Omitted, a read uses the project store and falls through to the global one for a single key, and a write goes to the project store when the server found one.');
  out.push('');
  out.push('| Tool | CLI equivalent | What it does |');
  out.push('|---|---|---|');
  for (const t of tools) {
    const cli = map[t.name];
    const first = t.description.split(/(?<=[.!?])\s/)[0];
    out.push(`| [${code(t.name)}](#${anchor(t.name)}) | ${cli ? `[${code(`rvr ${cli}`)}](commands.md#${anchor(cli)})` : ''} | ${md(first)} |`);
  }
  out.push('');
  for (const t of tools) {
    out.push(`## ${t.name}`);
    out.push('');
    out.push(md(t.description));
    out.push('');
    const cli = map[t.name];
    if (cli) { out.push(`CLI: [${code(`rvr ${cli}`)}](commands.md#${anchor(cli)})`); out.push(''); }
    const props = Object.entries(t.inputSchema?.properties ?? {});
    const required = new Set(t.inputSchema?.required ?? []);
    if (props.length) {
      out.push('| Parameter | Type | Required | Description |');
      out.push('|---|---|---|---|');
      for (const [name, s] of props) {
        out.push(`| ${code(name)} | ${typeOf(s)} | ${required.has(name) ? 'yes' : ''} | ${md(s.description ?? '')} |`);
      }
      out.push('');
    } else {
      out.push('No parameters.');
      out.push('');
    }
  }
  if (init?.instructions) {
    out.push('## What the server tells an agent');
    out.push('');
    out.push('The server sends these instructions when a client connects. A store\'s `system.llm.instructions` entry is appended to them under `PROJECT CONTEXT`. `rvr config llm-instructions` prints them, and `--surface cli` prints the version for agents that use the CLI.');
    out.push('');
    out.push('```text');
    out.push(init.instructions.trimEnd());
    out.push('```');
    out.push('');
  }
  return out.join('\n').replace(/\n{3,}/g, '\n\n').trimEnd() + '\n';
}

// ── main ─────────────────────────────────────────────────────────────────

const manifest = JSON.parse(rvr(['manifest', '--json'])).result;
const server = await mcp();
const pages = {
  'commands.md': commandsPage(manifest),
  'mcp-tools.md': toolsPage(server, manifest),
};

let stale = 0;
fs.mkdirSync(OUT, { recursive: true });
for (const [name, text] of Object.entries(pages)) {
  const file = path.join(OUT, name);
  const have = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null;
  if (have === text) continue;
  if (CHECK) {
    stale++;
    console.error(`docs/reference/${name} is out of date: run \`bun run build && bun scripts/docs/generate.mjs\` and commit the result.`);
  } else {
    fs.writeFileSync(file, text);
    console.log(`wrote docs/reference/${name}`);
  }
}
fs.rmSync(TMP, { recursive: true, force: true });
if (CHECK && !stale) console.log('docs/reference is up to date');
process.exit(stale ? 1 : 0);
