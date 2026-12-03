#!/usr/bin/env bun
/**
 * Checks the user docs (README.md and docs/{index,concepts,guides,reference})
 * against an rvr binary and this checkout's source:
 *
 *   bun scripts/docs/check.mjs [--rvr <path>]
 *
 * Without --rvr it runs this checkout's build (`dist/index.js`, through a
 * script named rvr), so run `bun run build` first. At release prep, pass the
 * released binary. Each failure names the page and line; any failure exits 1.
 *
 * - Links: every relative link resolves to a file, and every #anchor to a
 *   heading of that file (GitHub's slugs). A page of the docs site links only
 *   to pages of the site (scripts/docs/site.mjs lists them) or to URLs.
 * - Names: every `rvr <command> [<subcommand>]` in code names a command the
 *   binary has, and every option after it is one of that command's; every
 *   reverie_* tool exists; every RVR_* variable is one the source reads.
 * - Lists: the error and warning codes in reference/json-output.md, the
 *   variables in reference/environment.md and the settings in
 *   reference/config.md are exactly the ones the binary and the source have,
 *   with the defaults the binary reports.
 * - Sessions: a ```console block after a `<!-- docs-check: run -->` line runs
 *   in a fresh project (my-app, a git repository with a package.json, writer
 *   ada@example.com; `run in a store` adds an empty store to it): each command
 *   line (`$ rvr`, `$ git`, `$ cd`, `$ ls`, `$ cat` or `$ mkdir`: `rvr run`
 *   prints other `$ ` lines itself) must exit 0, or the status of an
 *   `[exit N]` line ending its output, and print the lines under it.
 *   Dates, times and the sandbox path (shown as ~) are compared loosely, a
 *   line holding only `…` stands for any number of lines, and a line that
 *   starts with `# ` is a comment.
 */
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isPublished } from './site.mjs';

const ROOT = path.resolve(import.meta.dirname, '../..');
const argv = process.argv.slice(2);
const rvrAt = argv.indexOf('--rvr');

const TMP = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'rvr-docs-check-')));
const BIN_DIR = path.join(TMP, 'bin');
fs.mkdirSync(BIN_DIR);
if (rvrAt >= 0) {
  fs.copyFileSync(path.resolve(argv[rvrAt + 1]), path.join(BIN_DIR, 'rvr'));
  fs.chmodSync(path.join(BIN_DIR, 'rvr'), 0o755);
} else {
  const dist = path.join(ROOT, 'dist/index.js');
  if (!fs.existsSync(dist)) { console.error('No dist/index.js: run `bun run build`, or pass --rvr <path>.'); process.exit(2); }
  // A script named rvr that loads the build, so the build calls itself rvr
  // (it takes its name from the script it runs as; a link resolves to index.js).
  fs.writeFileSync(path.join(BIN_DIR, 'rvr'), `#!/usr/bin/env bun\nawait import(${JSON.stringify(dist)});\n`, { mode: 0o755 });
}

const SCRUB = ['RVR_PROJECT', 'RVR_PROJECT_DIR', 'RVR_NO_PROJECT', 'RVR_SESSION', 'RVR_OUTPUT',
  'RVR_AGENT_NAME', 'RVR_COMMITTER', 'RVR_BOOTSTRAP_MAX_BYTES', 'RVR_BOOTSTRAP_GIST_CHARS',
  'RVR_STDIN_WAIT_MS', 'RVR_TEST', 'RVR_TEST_CHECKOUT', 'RVR_PASSWORD', 'CLAUDECODE',
  'CLAUDE_CODE_ENTRYPOINT', 'CLAUDE_CODE_SESSION_ID', 'DEBUG', 'GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE'];
function baseEnv(extra = {}) {
  const env = { ...process.env, PATH: `${BIN_DIR}${path.delimiter}${path.dirname(process.execPath)}${path.delimiter}${process.env.PATH}` };
  for (const k of SCRUB) delete env[k];
  return { ...env, ...extra };
}
function rvr(args) {
  const data = fs.mkdtempSync(path.join(TMP, 'data-'));
  const r = spawnSync('rvr', args, { cwd: TMP, env: baseEnv({ RVR_DATA_DIR: data }), encoding: 'utf8', input: '', timeout: 30000 });
  if (r.status !== 0) throw new Error(`rvr ${args.join(' ')} exited ${r.status}: ${r.stderr}`);
  return r.stdout;
}

let failures = 0;
function fail(where, msg) { failures++; console.log(`FAIL ${where}: ${msg}`); }

// ── what the binary and the source say ───────────────────────────────────

const manifest = JSON.parse(rvr(['manifest', '--json'])).result;
const settings = JSON.parse(rvr(['config', 'get', '--json'])).result;
const tools = await new Promise((resolve, reject) => {
  const child = spawn('rvr', ['mcp-server'], { cwd: TMP, env: baseEnv({ RVR_DATA_DIR: fs.mkdtempSync(path.join(TMP, 'data-')) }) });
  let buf = '';
  const timer = setTimeout(() => { child.kill(); reject(new Error('no tools/list answer')); }, 30000);
  child.stdout.on('data', (d) => {
    buf += d;
    for (let nl; (nl = buf.indexOf('\n')) >= 0;) {
      const line = buf.slice(0, nl); buf = buf.slice(nl + 1);
      if (!line.trim()) continue;
      const msg = JSON.parse(line);
      if (msg.id === 1) {
        child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
        child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }) + '\n');
      } else if (msg.id === 2) { clearTimeout(timer); child.kill(); resolve(msg.result.tools.map((t) => t.name)); }
    }
  });
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'docs-check', version: '0' } } }) + '\n');
});

function srcFiles(dir = path.join(ROOT, 'src')) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((d) => {
    const p = path.join(dir, d.name);
    if (d.isDirectory()) return d.name === '__tests__' ? [] : srcFiles(p);
    return d.name.endsWith('.ts') ? [p] : [];
  });
}
const SRC = srcFiles().map((f) => fs.readFileSync(f, 'utf8')).join('\n');
const srcEnv = new Set(SRC.match(/\bRVR_[A-Z0-9_]*[A-Z0-9]\b/g));

/** Warning codes: literals and constants passed to addWarning / printWarning / warn, or put in a { code } object. */
function srcWarnings() {
  const consts = new Map([...SRC.matchAll(/\bconst ([A-Z][A-Z0-9_]+) = '([A-Z][A-Z0-9_]+)'/g)].map((m) => [m[1], m[2]]));
  const codes = new Set(['WARNING']);
  const CODE = /^[A-Z][A-Z0-9_]+[A-Z0-9]$/;
  const take = (arg) => {
    const a = arg.trim();
    const lit = a.match(/^'([A-Z][A-Z0-9_]+)'$/);
    if (lit && CODE.test(lit[1])) codes.add(lit[1]);
    else if (consts.has(a)) codes.add(consts.get(a));
  };
  for (const m of SRC.matchAll(/\b(?:addWarning|printWarning|warn)\(/g)) {
    let depth = 1, i = m.index + m[0].length, start = i;
    const args = [];
    for (; i < SRC.length && depth > 0; i++) {
      const c = SRC[i];
      if (c === '(' || c === '[' || c === '{') depth++;
      else if (c === ')' || c === ']' || c === '}') depth--;
      else if (c === "'" || c === '"' || c === '`') { const q = c; for (i++; i < SRC.length && SRC[i] !== q; i++) if (SRC[i] === '\\') i++; }
      else if (c === ',' && depth === 1) { args.push(SRC.slice(start, i)); start = i + 1; }
    }
    args.push(SRC.slice(start, i - 1));
    if (args.length >= 2) take(args[1]);
  }
  // A { code } object can be an error too: there, only codes that are not error codes.
  const errors = new Set(manifest.envelope.errorCodes);
  const direct = new Set(codes);
  for (const m of SRC.matchAll(/\bcode: ([A-Z][A-Z0-9_]+|'[A-Z][A-Z0-9_]+')/g)) take(m[1]);
  for (const c of codes) if (errors.has(c) && !direct.has(c)) codes.delete(c);
  return codes;
}

// ── pages ────────────────────────────────────────────────────────────────

const pages = ['README.md', 'docs/index.md',
  ...['concepts', 'guides', 'reference'].flatMap((d) => fs.readdirSync(path.join(ROOT, 'docs', d)).filter((f) => f.endsWith('.md')).sort().map((f) => `docs/${d}/${f}`))];
const linkOnly = ['docs/schema-guide.md', 'docs/token-savings.md', 'docs/ROADMAP.md',
  ...fs.readdirSync(path.join(ROOT, 'docs/release-notes')).filter((f) => f.endsWith('.md')).map((f) => `docs/release-notes/${f}`)];
for (const rel of pages.filter((p) => p.startsWith('docs/'))) if (!isPublished(rel.slice(5))) fail(rel, 'not on the docs site: add it to PUBLISHED in scripts/docs/site.mjs');
for (const p of pages) if (!fs.existsSync(path.join(ROOT, p))) fail(p, 'page missing');

/** Splits a page into prose lines (code spans kept) and fenced blocks. */
function parse(rel) {
  const lines = fs.readFileSync(path.join(ROOT, rel), 'utf8').split('\n');
  const prose = [], blocks = [];
  let fence = null;
  lines.forEach((line, i) => {
    const f = line.match(/^(\s*)(`{3,}|~{3,})(\S*)/);
    if (fence) {
      if (f && f[2][0] === fence.mark[0] && f[2].length >= fence.mark.length && !f[3]) { blocks.push(fence); fence = null; }
      else fence.lines.push({ text: line, n: i + 1 });
    } else if (f) {
      const mark = [lines[i - 1], lines[i - 2]].map((l) => /^<!-- docs-check: run( in a store)? -->$/.exec((l ?? '').trim())).find(Boolean);
      fence = { mark: f[2], lang: f[3], lines: [], n: i + 1, marker: Boolean(mark), inStore: Boolean(mark?.[1]) };
    } else prose.push({ text: line, n: i + 1 });
  });
  return { prose, blocks };
}

function slug(heading) {
  return heading.trim().toLowerCase()
    .replace(/<[^>]+>/g, '')
    .replace(/[^\p{L}\p{N} _-]/gu, '')
    .replace(/ /g, '-');
}
const anchorCache = new Map();
function anchors(rel) {
  if (anchorCache.has(rel)) return anchorCache.get(rel);
  const seen = new Map(), set = new Set();
  for (const { text } of parse(rel).prose) {
    const h = text.match(/^#{1,6}\s+(.*?)\s*#*\s*$/);
    if (!h) continue;
    const base = slug(h[1].replace(/\[([^\]]*)\]\([^)]*\)/g, '$1'));
    const k = seen.get(base) ?? 0;
    seen.set(base, k + 1);
    set.add(k ? `${base}-${k}` : base);
  }
  anchorCache.set(rel, set);
  return set;
}

function checkLinks(rel) {
  for (const { text, n } of parse(rel).prose) {
    const stripped = text.replace(/`[^`]*`/g, '');
    for (const m of stripped.matchAll(/\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g)) {
      const target = m[1];
      if (/^(https?:|mailto:)/.test(target)) continue;
      const [file, hash] = target.split('#');
      const dest = file ? path.normalize(path.join(path.dirname(rel), file)) : rel;
      if (!fs.existsSync(path.join(ROOT, dest))) { fail(`${rel}:${n}`, `link to ${target}: no file ${dest}`); continue; }
      // A page on the site links to another page on it, or to a URL.
      if (rel.startsWith('docs/') && !(dest.startsWith('docs/') && isPublished(dest.slice(5)))) {
        fail(`${rel}:${n}`, `link to ${target}: ${dest} is not on the docs site (scripts/docs/site.mjs); link to it on GitHub`);
      }
      if (hash && dest.endsWith('.md') && !anchors(dest).has(hash)) fail(`${rel}:${n}`, `link to ${target}: no heading #${hash} in ${dest}`);
    }
  }
}

// commands and options
const GLOBAL_OPTS = new Set(['--json', '--debug', '-V', '--version', '-h', '--help']);
const commands = new Map();
function optSet(options) {
  const s = new Map();
  for (const o of options ?? []) {
    const takes = /[<[]/.test(o.flags);
    for (const f of o.flags.split(/[ ,]+/)) if (f.startsWith('-')) s.set(f, takes);
    const neg = o.flags.match(/--no-([a-z-]+)/);
    if (neg) s.set(`--${neg[1]}`, false);
  }
  return s;
}
for (const c of manifest.commands) {
  const entry = { opts: optSet(c.options), subs: new Map() };
  for (const s of c.subcommands ?? []) {
    const sub = { opts: optSet(s.options), subs: new Map() };
    for (const n of [s.name, ...(s.aliases ?? [])]) entry.subs.set(n, sub);
  }
  for (const n of [c.name, ...(c.aliases ?? [])]) commands.set(n, entry);
}
commands.set('search', commands.get('find'));

function tokens(s) {
  const out = [];
  for (const m of s.matchAll(/"(?:[^"\\]|\\.)*"|'[^']*'|\S+/g)) out.push(m[0]);
  return out;
}
const STOP = new Set(['|', '||', '&&', ';', '>', '<', '2>', '2>&1', '&', ')', '#', '<<', '<<<']);
function checkCommandLine(where, line) {
  for (const m of line.matchAll(/(?:^|[\s($`"'])rvr\s+([^`]*)/g)) {
    const ts = [];
    for (const t of tokens(m[1])) { if (STOP.has(t) || t.startsWith('#') || /^\d?>/.test(t)) break; ts.push(t.replace(/[)`"']+$/, '')); }
    let i = 0;
    while (i < ts.length && GLOBAL_OPTS.has(ts[i])) i++;
    const name = ts[i];
    if (!name || name.startsWith('<') || name.startsWith('[') || name === '…' || name === '...' || /^[A-Z]/.test(name)) continue;
    let cmd = commands.get(name);
    if (!cmd) { fail(where, `\`rvr ${name}\`: no such command`); continue; }
    let label = name;
    i++;
    if (cmd.subs.size && ts[i] && !/^[-<[]/.test(ts[i])) {
      const sub = cmd.subs.get(ts[i]);
      if (sub) { label += ` ${ts[i]}`; cmd = sub; i++; }
      else if (name !== 'help') { fail(where, `\`rvr ${name} ${ts[i]}\`: no such subcommand`); continue; }
    }
    for (; i < ts.length; i++) {
      const t = ts[i];
      if (!t.startsWith('-') || t === '-' || t === '--' || /^-\d/.test(t)) continue;
      const flag = t.split('=')[0];
      if (GLOBAL_OPTS.has(flag)) continue;
      if (cmd.opts.has(flag)) { if (cmd.opts.get(flag) && !t.includes('=')) i++; continue; }
      if (/^-[A-Za-z]{2,}$/.test(flag) && [...flag.slice(1)].every((c) => cmd.opts.has(`-${c}`))) continue;
      fail(where, `\`rvr ${label}\` has no option ${flag}`);
    }
  }
}

const toolSet = new Set(tools);
const docEnv = new Set();
const HARNESS = new Set(['CLAUDECODE', 'CLAUDE_CODE_ENTRYPOINT', 'CLAUDE_CODE_SESSION_ID', 'CURSOR_TRACE_ID', 'GEMINI_CLI']);
function checkNames(rel) {
  const { prose, blocks } = parse(rel);
  const codeLines = [];
  for (const { text, n } of prose) for (const m of text.matchAll(/`([^`]+)`/g)) codeLines.push({ text: m[1], n });
  for (const b of blocks) {
    if (!['', 'bash', 'sh', 'shell', 'console', 'zsh'].includes(b.lang)) continue;
    for (const l of b.lines) {
      if (b.lang === 'console' && !PROMPT.test(l.text)) continue;
      if (/^\s*#/.test(l.text)) continue;
      codeLines.push({ text: l.text.replace(/^\$ /, '').replace(/\s#\s.*$/, ''), n: l.n });
    }
  }
  for (const { text, n } of codeLines) {
    const where = `${rel}:${n}`;
    checkCommandLine(where, text);
    for (const m of text.matchAll(/\breverie_[a-z_]+\b(?!\*)/g)) if (!toolSet.has(m[0])) fail(where, `no MCP tool ${m[0]}`);
    for (const m of text.matchAll(/\bRVR_[A-Z0-9_]*[A-Z0-9]\b/g)) {
      docEnv.add(m[0]);
      if (!srcEnv.has(m[0])) fail(where, `${m[0]}: the source reads no such variable`);
    }
  }
}

/** First-column code spans of the table rows under a heading. */
function tableNames(rel, heading) {
  const lines = fs.readFileSync(path.join(ROOT, rel), 'utf8').split('\n');
  const at = lines.findIndex((l) => l.replace(/^#+\s*/, '') === heading);
  if (at < 0) { fail(rel, `no heading "${heading}"`); return new Map(); }
  const rows = new Map();
  for (let i = at + 1; i < lines.length && !/^#{1,2} /.test(lines[i]); i++) {
    const cells = lines[i].match(/^\|(.*)\|\s*$/)?.[1].split(/(?<!\\)\|/);
    if (!cells || /^-+$/.test(cells[0].trim()) || /^\s*-{3}/.test(cells[0])) continue;
    for (const m of cells[0].matchAll(/`([^`]+)`/g)) rows.set(m[1], cells.map((c) => c.trim()));
  }
  return rows;
}
function sameSet(where, have, want, what) {
  for (const x of want) if (!have.has(x)) fail(where, `${what} ${x} has no row`);
  for (const x of have) if (!want.has(x)) fail(where, `${what} ${x} does not exist`);
}

// ── sessions ─────────────────────────────────────────────────────────────

function normalize(text, root) {
  return text.split(root).join('~')
    .replace(/\d{4}-\d{2}-\d{2}(?:[ T]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?Z?)?/g, 'DATE')
    .split('\n').map((l) => l.replace(/\s+$/, '')).join('\n').replace(/\n+$/, '');
}
function matches(expected, actual) {
  const e = expected.split('\n'), a = actual.split('\n');
  const go = (i, j) => {
    if (i === e.length) return j === a.length;
    if (e[i].trim() === '…') { for (let k = j; k <= a.length; k++) if (go(i + 1, k)) return true; return false; }
    return j < a.length && e[i] === a[j] && go(i + 1, j + 1);
  };
  return go(0, 0);
}
/** A command line of a session. `rvr run` prints `$ <command>` itself, so a line is
 *  a command only when its first word is one a session uses. */
const PROMPT = /^\$ (?:rvr|git|cd|ls|cat|mkdir)(?:\s|$)/;
function runSession(rel, block) {
  const root = fs.mkdtempSync(path.join(TMP, 'session-'));
  const proj = path.join(root, 'my-app');
  fs.mkdirSync(proj);
  fs.mkdirSync(path.join(root, 'home'));
  const env = baseEnv({ RVR_DATA_DIR: path.join(root, 'data'), RVR_COMMITTER: 'ada@example.com', HOME: path.join(root, 'home'), GIT_CONFIG_NOSYSTEM: '1', COLUMNS: '80' });
  const sh = (cmd) => spawnSync('sh', ['-c', `${cmd} 2>&1`], { cwd: proj, env, encoding: 'utf8', input: '', timeout: 60000 });
  sh('git init -q && git config user.email ada@example.com && git config user.name Ada');
  fs.writeFileSync(path.join(proj, 'package.json'), '{\n  "name": "my-app",\n  "scripts": { "build": "tsc", "test": "vitest run" }\n}\n');
  sh('rvr config get > /dev/null'); // past the first-run welcome
  if (block.inStore) sh('rvr init --no-scan --no-claude --no-agents > /dev/null');
  const steps = [];
  for (const l of block.lines) {
    if (l.text.startsWith('# ')) continue;
    if (PROMPT.test(l.text)) steps.push({ cmd: l.text.slice(2), n: l.n, out: [] });
    else if (steps.length) steps[steps.length - 1].out.push(l.text);
  }
  for (const s of steps) {
    const r = sh(s.cmd);
    const where = `${rel}:${s.n}`;
    const lines = [...s.out];
    while (lines.length && !lines[lines.length - 1].trim()) lines.pop();
    const exit = lines.length && /^\[exit (\d+)\]$/.exec(lines[lines.length - 1].trim());
    if (exit) lines.pop();
    const status = exit ? Number(exit[1]) : 0;
    if (r.status !== status) { fail(where, `\`${s.cmd}\` exited ${r.status}, not ${status}:\n${r.stdout}`); return; }
    const want = normalize(lines.join('\n'), root), got = normalize(r.stdout, root);
    if (want && !matches(want, got)) fail(where, `\`${s.cmd}\` printed:\n${got}\n--- the page shows:\n${want}`);
  }
}

// ── run ──────────────────────────────────────────────────────────────────

for (const rel of [...pages, ...linkOnly]) if (fs.existsSync(path.join(ROOT, rel))) checkLinks(rel);
for (const rel of pages) if (fs.existsSync(path.join(ROOT, rel))) checkNames(rel);

const JSON_PAGE = 'docs/reference/json-output.md';
sameSet(JSON_PAGE, new Set(tableNames(JSON_PAGE, 'Error codes').keys()), new Set(manifest.envelope.errorCodes), 'error code');
sameSet(JSON_PAGE, new Set(tableNames(JSON_PAGE, 'Warning codes').keys()), srcWarnings(), 'warning code');

const ENV_PAGE = 'docs/reference/environment.md';
const envRows = new Set(fs.readFileSync(path.join(ROOT, ENV_PAGE), 'utf8').split('\n')
  .filter((l) => l.startsWith('| `')).flatMap((l) => [...l.split('|')[1].matchAll(/`([A-Z_]+)`/g)].map((m) => m[1])));
for (const v of srcEnv) if (!envRows.has(v)) fail(ENV_PAGE, `${v} (read by the source) has no row`);
for (const v of envRows) if (v.startsWith('RVR_') && !srcEnv.has(v)) fail(ENV_PAGE, `${v} is not read by the source`);

const CONFIG_PAGE = 'docs/reference/config.md';
const configRows = tableNames(CONFIG_PAGE, 'Settings');
sameSet(CONFIG_PAGE, new Set(configRows.keys()), new Set(Object.keys(settings)), 'setting');
for (const [k, cells] of configRows) {
  if (!(k in settings)) continue;
  const def = settings[k];
  const cell = cells[cells.length - 1];
  const ok = def === '' ? /^none\b/.test(cell) : cell.includes(`\`${def}\``);
  if (!ok) fail(CONFIG_PAGE, `${k}: the default is ${JSON.stringify(def)}, the page says ${cell}`);
}

let sessions = 0;
for (const rel of pages) {
  if (!fs.existsSync(path.join(ROOT, rel))) continue;
  for (const b of parse(rel).blocks) if (b.marker) { sessions++; runSession(rel, b); }
}

fs.rmSync(TMP, { recursive: true, force: true });
console.log(`${pages.length} pages, ${sessions} sessions run: ${failures ? `${failures} failure${failures === 1 ? '' : 's'}` : 'all good'}`);
process.exit(failures ? 1 : 0);
