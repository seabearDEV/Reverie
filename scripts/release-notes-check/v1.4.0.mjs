#!/usr/bin/env bun
/**
 * Checks the claims of docs/release-notes/v1.4.0.md against an rvr binary.
 *
 *   bun scripts/release-notes-check/v1.4.0.mjs <rvr> [--old <rvr 1.3.0>]
 *
 * <rvr> is the binary under test: at release prep, the released one. With
 * --old, the checks that need 1.3.0 to set up a store (two versions sharing
 * one, the files 1.3.0 wrote into ~/.reverie, its shell wrapper) run too, and
 * so do the "1.3.0 did X" halves that are cheap to show. The wrapper check
 * needs both binaries named `rvr`, since the wrapper is named after its binary.
 *
 * Everything runs in a fresh temp directory with its own RVR_DATA_DIR (or HOME),
 * never in this checkout's store or your ~/.reverie. Each check prints PASS,
 * FAIL (with the reason) or SKIP; any FAIL exits 1. The labels follow the
 * notes' sections, so a FAIL names the line of the notes to correct.
 */
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const argv = process.argv.slice(2);
const oldAt = argv.indexOf('--old');
const OLD = oldAt >= 0 ? path.resolve(argv[oldAt + 1]) : null;
const NEW = argv.find((a, i) => !a.startsWith('--') && (oldAt < 0 || i !== oldAt + 1));
if (!NEW) {
  console.error('usage: bun scripts/release-notes-check/v1.4.0.mjs <rvr> [--old <rvr 1.3.0>]');
  process.exit(2);
}
const NEW_BIN = path.resolve(NEW);
const ROOT = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'rvr-notes-')));

const probe = path.join(ROOT, 'CaseProbe');
fs.writeFileSync(probe, '');
const FOLDS_CASE = fs.existsSync(path.join(ROOT, 'caseprobe'));
fs.rmSync(probe);
const APFS = process.platform === 'darwin' && FOLDS_CASE;
/** Whether this disk keeps `sx` and `ſx` (long s) as two files, as Linux does and APFS does not. */
function keepsBothSpellings() {
  const d = fs.mkdtempSync(path.join(ROOT, 'form-probe-'));
  fs.writeFileSync(path.join(d, 'sx'), '1');
  fs.writeFileSync(path.join(d, `${String.fromCodePoint(0x17f)}x`), '2');
  const both = fs.readdirSync(d).length === 2;
  fs.rmSync(d, { recursive: true, force: true });
  return both;
}

/**
 * A file another account owns that this one can hard-link into a directory of
 * its own, or null: the #305 F47 check plants such a link as a legacy
 * `.codexcli.json`, a store this account does not own. macOS allows the link;
 * Linux's protected_hardlinks usually does not, and root owns every link.
 */
function foreignFile() {
  if (typeof process.getuid !== 'function' || process.getuid() === 0) return null;
  const d = fs.mkdtempSync(path.join(ROOT, 'link-probe-'));
  try {
    // Not /etc/passwd: on one Mac (2026-12-14) a hard link of that file did not return, here or by `ln`.
    for (const f of ['/etc/hosts', '/etc/group', '/etc/shells']) {
      try {
        const real = fs.realpathSync(f);
        if (fs.statSync(real).uid === process.getuid()) continue;
        fs.linkSync(real, path.join(d, 'probe'));
        fs.unlinkSync(path.join(d, 'probe'));
        return real;
      } catch { /* missing, on another device, or not allowed */ }
    }
    return null;
  } finally { fs.rmSync(d, { recursive: true, force: true }); }
}

const LONG_S = String.fromCodePoint(0x17f); // ſ
const FI = String.fromCodePoint(0xfb01); // ﬁ
const MARKERS = '<<<<<<< ours\n=======\n>>>>>>> theirs\n';
const SCRUB = ['RVR_PROJECT', 'RVR_SESSION', 'RVR_OUTPUT', 'RVR_NO_PROJECT', 'RVR_PROJECT_DIR',
  'RVR_BOOTSTRAP_MAX_BYTES', 'RVR_STDIN_WAIT_MS', 'CLAUDECODE', 'CLAUDE_CODE_ENTRYPOINT',
  'CLAUDE_CODE_SESSION_ID', 'RVR_TEST', 'RVR_TEST_CHECKOUT'];

// ── helpers ──────────────────────────────────────────────────────────────

function cleanEnv(extra) {
  const env = { ...process.env };
  for (const k of SCRUB) delete env[k];
  return { ...env, RVR_COMMITTER: 'ada@example.com', ...extra };
}

/** One spawn. stdin is empty unless `stdinFile` names a file to put there. */
function exec(bin, args, { cwd, env, stdinFile } = {}) {
  const stdin = stdinFile ? fs.openSync(stdinFile, 'r') : 'pipe';
  const r = spawnSync(bin, args, { cwd, env, input: stdinFile ? undefined : '', stdio: [stdin, 'pipe', 'pipe'], encoding: 'utf8', timeout: 60000 });
  if (stdinFile) fs.closeSync(stdin);
  let json;
  try { json = JSON.parse(r.stdout); } catch { /* not JSON */ }
  return { code: r.status, out: r.stdout ?? '', err: r.stderr ?? '', json, ecode: json?.error?.code };
}

let boxes = 0;
/** A sandbox: its own data directory, and runners for both binaries. */
function box(name, { home = false } = {}) {
  const dir = path.join(ROOT, `${String(++boxes).padStart(2, '0')}-${name}`);
  fs.mkdirSync(dir, { recursive: true });
  const data = path.join(dir, 'data');
  const env = home
    ? (() => { const e = cleanEnv({ HOME: path.join(dir, 'home') }); delete e.RVR_DATA_DIR; return e; })()
    : cleanEnv({ RVR_DATA_DIR: data });
  if (home) fs.mkdirSync(env.HOME, { recursive: true });
  const b = {
    dir, data, env,
    r: (args, o = {}) => exec(NEW_BIN, args, { cwd: o.cwd ?? dir, env: { ...env, ...o.env }, stdinFile: o.stdinFile }),
    o: (args, o = {}) => exec(OLD, args, { cwd: o.cwd ?? dir, env: { ...env, ...o.env } }),
    /** A git repository holding a store made by `by` (r or o). */
    proj(sub = 'p', by = 'r') {
      const p = path.join(dir, sub);
      fs.mkdirSync(p, { recursive: true });
      spawnSync('git', ['init', '-q'], { cwd: p });
      spawnSync('git', ['config', 'user.email', 'ada@example.com'], { cwd: p });
      spawnSync('git', ['config', 'user.name', 'Ada'], { cwd: p });
      const res = b[by](['init', '--no-scan', '--no-claude', '--no-agents'], { cwd: p });
      if (res.code !== 0) throw new Error(`init failed: ${res.err || res.out}`);
      return p;
    },
  };
  b.r(['--version']); // first run, out of the way
  return b;
}

const store = (p, file) => path.join(p, '.reverie', file);
const read = (f) => fs.readFileSync(f, 'utf8');
const git = (p, ...args) => spawnSync('git', args, { cwd: p, encoding: 'utf8' }).stdout;
const replies = (p) => (fs.existsSync(store(p, '_replies')) ? fs.readdirSync(store(p, '_replies')) : []);
function expect(cond, msg) { if (!cond) throw new Error(msg); }
/** The bootstrap budget in effect, from `config get` (`key: value`). */
const budget = (b) => /bootstrap_max_response_bytes:\s*(\d+)/.exec(b.r(['config', 'get', 'bootstrap_max_response_bytes']).out)?.[1];
const show = (res) => JSON.stringify({ code: res.code, ecode: res.ecode, out: res.out.slice(0, 300), err: res.err.slice(0, 300) });

/**
 * A running `rvr mcp-server` (`bin`, the binary under test by default), for
 * the checks that are about MCP. With `roots` (directories), the client says
 * it has roots and answers the server's roots/list with them.
 */
function mcp(cwd, env, { roots, bin = NEW_BIN } = {}) {
  const child = spawn(bin, ['mcp-server'], { cwd, env, stdio: ['pipe', 'pipe', 'pipe'] });
  const waiting = new Map();
  let buf = '';
  let id = 0;
  const stray = [];
  child.stdout.on('data', (d) => {
    buf += d;
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i);
      buf = buf.slice(i + 1);
      let m;
      try { m = JSON.parse(line); } catch { if (line.trim()) stray.push(line); continue; }
      if (m.method === 'roots/list' && m.id !== undefined) {
        const list = (roots ?? []).map((d) => ({ uri: `file://${d}`, name: path.basename(d) }));
        child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: m.id, result: { roots: list } })}\n`);
        continue;
      }
      const w = waiting.get(m.id);
      if (w) { clearTimeout(w.timer); waiting.delete(m.id); w.resolve(m); }
    }
  });
  const send = (method, params) => new Promise((resolve, reject) => {
    const myId = ++id;
    const timer = setTimeout(() => { waiting.delete(myId); reject(new Error(`MCP ${method} timed out`)); }, 30000);
    waiting.set(myId, { resolve, timer });
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: myId, method, params })}\n`);
  });
  const capabilities = roots ? { roots: { listChanged: false } } : {};
  const ready = send('initialize', { protocolVersion: '2025-06-18', capabilities, clientInfo: { name: 'notes-check', version: '0' } })
    .then(() => child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`));
  return {
    async call(name, args) {
      await ready;
      const m = await send('tools/call', { name, arguments: args });
      return { isError: Boolean(m.result?.isError), text: (m.result?.content ?? []).map((c) => c.text).join('\n') };
    },
    async tools() { await ready; return (await send('tools/list', {})).result.tools.map((t) => t.name); },
    close() { child.stdin.end(); child.kill(); },
    /** The stdout lines that were no JSON-RPC message. */
    stray,
  };
}

const counts = { PASS: 0, FAIL: 0, SKIP: 0 };
async function check(label, fn, { old = false, apfs = false, only } = {}) {
  let skip = null;
  if (old && !OLD) skip = 'needs --old';
  else if (apfs && !APFS) skip = 'needs a case-insensitive APFS volume';
  else if (only) skip = only();
  if (skip) { counts.SKIP++; console.log(`SKIP  ${label} (${skip})`); return; }
  try {
    await fn();
    counts.PASS++;
    console.log(`PASS  ${label}`);
  } catch (e) {
    counts.FAIL++;
    console.log(`FAIL  ${label}\n        ${e.message}`);
  }
}

console.log(`rvr under test: ${NEW_BIN} (${exec(NEW_BIN, ['--version'], { env: cleanEnv({ RVR_DATA_DIR: path.join(ROOT, 'v') }) }).out.trim().split('\n').pop()})`);
if (OLD) console.log(`1.3.0:          ${OLD} (${exec(OLD, ['--version'], { env: cleanEnv({ RVR_DATA_DIR: path.join(ROOT, 'v') }) }).out.trim().split('\n').pop()})`);
console.log(`scratch:        ${ROOT}${APFS ? ' (case-insensitive APFS)' : ''}\n`);

// ── Upgrading ────────────────────────────────────────────────────────────

await check('Upgrading: a 1.3.0 rm and rename leave a thread; lint fails INVALID_INPUT until rm --exact <key>', () => {
  const b = box('mixed-rm');
  const p = b.proj();
  b.r(['set', 'arch.api', 'v1'], { cwd: p });
  b.r(['reply', 'arch.api', 'still true'], { cwd: p });
  b.r(['set', 'arch.db', 'pg'], { cwd: p });
  b.r(['reply', 'arch.db', 'a note'], { cwd: p });
  b.o(['rm', 'arch.api', '-f'], { cwd: p });
  b.o(['rename', 'arch.db', 'arch.store'], { cwd: p });
  expect(replies(p).some((f) => f.startsWith('arch.api@')) && replies(p).some((f) => f.startsWith('arch.db@')), `threads not left: ${replies(p)}`);
  const lint = b.r(['--json', 'lint'], { cwd: p });
  expect(lint.code === 1 && lint.ecode === 'INVALID_INPUT', `lint: ${show(lint)}`);
  b.r(['rm', '--exact', 'arch.api', '-f'], { cwd: p });
  b.r(['rm', '--exact', 'arch.db', '-f'], { cwd: p });
  expect(replies(p).length === 0, `threads left after rm: ${replies(p)}`);
  const again = b.r(['lint'], { cwd: p });
  expect(again.code === 0, `lint after rm: ${show(again)}`);
}, { old: true });

await check('Upgrading: a 1.3.0 bootstrap shows the older post, not the newer handoff note', () => {
  const b = box('mixed-handoff');
  const p = b.proj();
  b.r(['set', 'context.next_session', 'the old post'], { cwd: p });
  b.r(['reply', 'context.next_session', 'the new note'], { cwd: p });
  const oldCtx = b.o(['context', '-p'], { cwd: p }).out;
  expect(oldCtx.includes('the old post') && !oldCtx.includes('the new note'), `1.3.0 context: ${oldCtx.slice(0, 300)}`);
  const newCtx = b.r(['context', '-p'], { cwd: p }).out;
  expect(newCtx.indexOf('the new note') >= 0, `context: ${newCtx.slice(0, 300)}`);
}, { old: true });

await check('Upgrading: 1.3.0 imports a file 1.4.0 exported, without its replies', () => {
  const b = box('mixed-export');
  const p = b.proj('p');
  const q = b.proj('q');
  b.r(['set', 'arch.api', 'v1'], { cwd: p });
  b.r(['reply', 'arch.api', 'a reply'], { cwd: p });
  const file = path.join(b.dir, 'e.json');
  b.r(['data', 'export', 'entries', '-o', file], { cwd: p });
  expect(JSON.parse(read(file)).replies, 'the export has no replies section');
  const imp = b.o(['data', 'import', 'entries', file, '--merge', '-f'], { cwd: q });
  expect(imp.code === 0, `1.3.0 import: ${show(imp)}`);
  expect(fs.existsSync(store(q, 'arch.api.json')) && replies(q).length === 0, 'entry missing, or replies written');
}, { old: true });

await check('Upgrading: _epoch.json — .gitignore added on the next write; tracked until git rm --cached', () => {
  const b = box('epoch');
  const p = b.proj('p', OLD ? 'o' : 'r');
  if (!OLD) fs.rmSync(store(p, '.gitignore'), { force: true });
  b[OLD ? 'o' : 'r'](['set', 'seed.k', 'v'], { cwd: p }); // a store's first write creates _epoch.json
  git(p, 'add', '-f', '.reverie');
  git(p, 'commit', '-qm', 'store');
  expect(git(p, 'ls-files', '.reverie').includes('_epoch.json'), '_epoch.json is not tracked to begin with');
  b.r(['set', 'a.b', 'c'], { cwd: p });
  expect(fs.existsSync(store(p, '.gitignore')) && read(store(p, '.gitignore')).includes('_epoch.json'), '.gitignore missing or does not list _epoch.json');
  expect(git(p, 'status', '--porcelain').includes('M .reverie/_epoch.json'), `epoch not reported modified: ${git(p, 'status', '--porcelain')}`);
  git(p, 'rm', '-q', '--cached', '.reverie/_epoch.json');
  git(p, 'add', '.reverie/.gitignore');
  git(p, 'commit', '-qm', 'untrack');
  b.r(['set', 'a.d', 'e'], { cwd: p });
  expect(!git(p, 'status', '--porcelain').includes('_epoch'), `epoch still in status: ${git(p, 'status', '--porcelain')}`);
});

await check('Upgrading: lint fails on a conflicted file (resolve) and an invalid one (rm --exact)', () => {
  const b = box('lint-unreadable');
  const p = b.proj();
  b.r(['set', 'c.one', '1'], { cwd: p });
  b.r(['set', 'c.two', '2'], { cwd: p });
  fs.writeFileSync(store(p, 'c.one.json'), MARKERS);
  fs.writeFileSync(store(p, 'c.two.json'), '{"value": "tru');
  const lint = b.r(['lint'], { cwd: p });
  expect(lint.code === 1 && /resolve c\.one/.test(lint.out + lint.err) && /rm --exact c\.two/.test(lint.out + lint.err), `lint: ${show(lint)}`);
  const j = b.r(['--json', 'lint'], { cwd: p });
  expect(j.ecode === 'STORE_UNREADABLE', `lint --json: ${show(j)}`);
  if (OLD) expect(b.o(['lint'], { cwd: p }).code === 0, '1.3.0 lint did not pass');
});

await check('Upgrading: lint fails on two git-tracked spellings a case-insensitive disk keeps as one', () => {
  const b = box('lint-case');
  const p = b.proj();
  b.r(['set', 'k.name', 'v'], { cwd: p });
  git(p, 'add', '-f', '.reverie');
  const sha = git(p, 'hash-object', '-w', '.reverie/k.name.json').trim();
  git(p, 'update-index', '--add', '--cacheinfo', `100644,${sha},.reverie/K.name.json`);
  const j = b.r(['--json', 'lint'], { cwd: p });
  expect(j.code === 1 && j.json?.result?.caseCollisions?.some((c) => c.tracked), `lint: ${show(j)}`);
}, { only: () => (FOLDS_CASE ? null : 'needs a case-insensitive disk') });

await check('Upgrading (#305): lint fails on two keys a Mac stores as one file, on a disk that keeps both', () => {
  const b = box('lint-form');
  const p = b.proj();
  b.r(['set', 'k.sx', 'one'], { cwd: p });
  // The pair as a disk that keeps both spellings holds it (1.4.0 refuses writing the second).
  fs.writeFileSync(store(p, `k.${LONG_S}x.json`), read(store(p, 'k.sx.json')));
  const j = b.r(['--json', 'lint'], { cwd: p });
  expect(j.code === 1 && j.ecode === 'INVALID_INPUT' && j.json?.result?.caseCollisions?.some((c) => c.form), `lint: ${show(j)}`);
}, { only: () => (keepsBothSpellings() ? null : 'needs a disk that keeps `sx` and `ſx` apart') });

await check('Upgrading: lint fails on an alias named after an entry', () => {
  const b = box('lint-alias');
  const p = b.proj();
  b.r(['set', 'e.one', '1'], { cwd: p });
  b.r(['set', 'e.two', '2'], { cwd: p });
  fs.writeFileSync(store(p, '_aliases.json'), JSON.stringify({ 'e.two': 'e.one' }));
  const j = b.r(['--json', 'lint'], { cwd: p });
  expect(j.code === 1 && j.json?.result?.aliasesOverEntries?.length === 1, `lint: ${show(j)}`);
  const warns = (res) => res.json?.warnings?.some((w) => w.code === 'ALIAS_OVER_ENTRY');
  expect(warns(b.r(['--json', 'get', 'e.two'], { cwd: p })) && warns(b.r(['--json', 'context'], { cwd: p })), 'get or the bootstrap did not warn ALIAS_OVER_ENTRY');
  if (OLD) expect(b.o(['lint'], { cwd: p }).code === 0, '1.3.0 lint did not pass');
});

await check('Upgrading: lint fails on a key stored as an entry and as a namespace', () => {
  const b = box('lint-pair');
  const p = b.proj();
  b.r(['set', 'ns.k.sub', 'v'], { cwd: p });
  fs.copyFileSync(store(p, 'ns.k.sub.json'), store(p, 'ns.k.json'));
  const j = b.r(['--json', 'lint'], { cwd: p });
  expect(j.code === 1 && j.json?.result?.entryNamespacePairs?.length >= 1, `lint: ${show(j)}`);
});

await check('Upgrading: lint lists an unresolved reference without failing', () => {
  const b = box('lint-ref');
  const p = b.proj();
  b.r(['set', 'u.ref', 'Use ${EMPTY} here'], { cwd: p });
  const lint = b.r(['lint'], { cwd: p });
  expect(lint.code === 0 && /'u\.ref' refers to \$\{EMPTY\}/.test(lint.out + lint.err), `lint: ${show(lint)}`);
});

await check('Upgrading (#305): lint fails on a key or alias name holding a control character; such a file or name is not read', () => {
  const b = box('lint-control');
  const p = b.proj();
  b.r(['set', 'k.ok', 'v'], { cwd: p });
  const NL = String.fromCharCode(10);
  const ESC = String.fromCharCode(27);
  // As a clone can ship them: an entry file whose key holds a newline, an alias name holding an escape.
  fs.writeFileSync(store(p, `k.a${NL}fake.line.json`), JSON.stringify({ value: 'hidden' }));
  fs.writeFileSync(store(p, '_aliases.json'), JSON.stringify({ [`al${ESC}x`]: 'k.ok', good: 'k.ok' }));
  fs.writeFileSync(store(p, '_confirm.json'), JSON.stringify({ [`k.ok${ESC}`]: true, 'k.ok': true }));
  // A reply file named for such a key: a real reply's name (made in another project), its key swapped.
  const q = b.proj('q');
  b.r(['set', 'k.ok', 'v'], { cwd: q });
  b.r(['reply', 'k.ok', 'a note'], { cwd: q });
  const shape = replies(q)[0];
  fs.mkdirSync(store(p, '_replies'), { recursive: true });
  fs.copyFileSync(path.join(store(q, '_replies'), shape), path.join(store(p, '_replies'), shape.replace(/^k\.ok@/, `k.r${NL}fake.line@`)));
  const lint = b.r(['--json', 'lint'], { cwd: p });
  const rows = lint.json?.result?.controlCharacters ?? [];
  const named = rows.map((c) => c.name);
  expect(lint.code === 1 && lint.ecode === 'INVALID_INPUT' && [`k.a${NL}fake.line`, `al${ESC}x`, `k.ok${ESC}`].every((n) => named.includes(n)), `lint: ${show(lint)}`);
  expect(rows.some((c) => c.kind === 'reply' && c.name === `k.r${NL}fake.line`) && /a reply file, not read/.test(lint.json?.error?.message ?? ''), `lint did not name the reply file as not read: ${JSON.stringify(rows)}`);
  const flags = b.r(['--json', 'confirm', 'list'], { cwd: p }).json?.result?.confirmKeys ?? [];
  expect(flags.join() === 'k.ok', `confirm list: ${JSON.stringify(flags)}`);
  const listed = b.r(['--json', 'get', 'k'], { cwd: p }).json?.result ?? {};
  expect(Object.keys(listed).join() === 'k.ok', `get k listed: ${Object.keys(listed)}`);
  const aliases = b.r(['--json', 'alias', 'list'], { cwd: p }).json?.result?.aliases ?? {};
  expect(Object.keys(aliases).join() === 'good', `alias list: ${Object.keys(aliases)}`);
});

await check('Upgrading: config completions install replaces a 1.3.0 wrapper; a hand-edited one is left', () => {
  const b = box('wrapper', { home: true });
  const env = { SHELL: '/bin/zsh' };
  const rc = path.join(b.env.HOME, '.zshrc');
  b.o(['config', 'completions', 'install'], { env });
  const old = read(rc);
  expect(old.includes('# Reverie shell wrapper (rvr)'), '1.3.0 installed no wrapper');
  const res = b.r(['config', 'completions', 'install'], { env });
  expect(/Shell wrapper updated/.test(res.out + res.err) && read(rc).includes('(rvr) v2'), `install: ${show(res)}`);
  fs.writeFileSync(rc, old.replace('local subcmd=""', 'local subcmd="" # mine'));
  const kept = b.r(['config', 'completions', 'install'], { env });
  expect(/left alone/.test(kept.out + kept.err) && read(rc).includes('# mine'), `hand-edited: ${show(kept)}`);
}, { old: true, only: () => (path.basename(NEW_BIN) === 'rvr' && path.basename(OLD ?? 'rvr') === 'rvr' ? null : 'both binaries must be named rvr') });

await check('Upgrading: until the wrapper is reinstalled, run --json runs the command; after, it prints JSON', () => {
  const b = box('wrapper-json', { home: true });
  const env = { SHELL: '/bin/zsh' };
  b.r(['set', '-G', 'src.cmd', 'echo hi-from-run']);
  b.o(['config', 'completions', 'install'], { env });
  const zsh = () => spawnSync('/bin/zsh', ['-c', 'source "$HOME/.zshrc" 2>/dev/null; rvr run src.cmd --json'], {
    cwd: b.dir, env: { ...b.env, ...env, PATH: `${path.dirname(NEW_BIN)}:${process.env.PATH}` }, input: '', encoding: 'utf8',
  }).stdout;
  expect(zsh().trim() === 'hi-from-run', `old wrapper: ${JSON.stringify(zsh())}`);
  b.r(['config', 'completions', 'install'], { env });
  let env2;
  try { env2 = JSON.parse(zsh()); } catch { env2 = null; }
  expect(env2?.ok === true && env2?.command === 'run', `new wrapper: ${JSON.stringify(zsh())}`);
}, { old: true, only: () => (!fs.existsSync('/bin/zsh') ? 'needs /bin/zsh' : path.basename(NEW_BIN) === 'rvr' && path.basename(OLD ?? 'rvr') === 'rvr' ? null : 'both binaries must be named rvr') });

await check('Upgrading: init --force --no-scan rewrites CLAUDE.md / AGENTS.md, leaves the store, drops hand lines', () => {
  const b = box('regen');
  const p = path.join(b.dir, 'p');
  fs.mkdirSync(p);
  spawnSync('git', ['init', '-q'], { cwd: p });
  b[OLD ? 'o' : 'r'](['init', '--no-scan'], { cwd: p });
  b.r(['set', 'arch.x', 'kept'], { cwd: p });
  fs.appendFileSync(path.join(p, 'CLAUDE.md'), '\n# my own line\n');
  const snapshot = () => fs.readdirSync(path.join(p, '.reverie')).filter((f) => f.endsWith('.json') && f !== '_epoch.json').map((f) => f + read(store(p, f))).join('|');
  const before = snapshot();
  const res = b.r(['init', '--force', '--no-scan'], { cwd: p });
  expect(res.code === 0, `init: ${show(res)}`);
  for (const f of ['CLAUDE.md', 'AGENTS.md']) expect(read(path.join(p, f)).includes('rvr reply context.next_session'), `${f} does not name rvr reply`);
  expect(!read(path.join(p, 'CLAUDE.md')).includes('# my own line'), 'the hand-added line survived (notes say it is lost)');
  expect(snapshot() === before, 'the store changed');
  const set = b.r(['set', 'context.next_session', 'a post'], { cwd: p });
  expect(set.code === 0 && /reply/.test(set.err), `set on the handoff: ${show(set)}`);
});

/** A HOME whose ~/.reverie holds the files 1.3.0 wrote there (#297). */
function strayHome(name) {
  const b = box(name, { home: true });
  const H = b.env.HOME;
  const work = path.join(H, 'work');
  fs.mkdirSync(work);
  if (OLD) {
    b.o(['set', '-G', 'g.first', 'x'], { cwd: work }); // creates ~/.reverie
    b.o(['set', 'foo.cmd', 'echo stray'], { cwd: work });
    b.o(['confirm', 'set', 'foo.cmd'], { cwd: work });
    b.o(['alias', 'set', 'fc', 'foo.cmd'], { cwd: work });
  } else {
    const src = box(`${name}-src`);
    const sp = src.proj();
    src.r(['set', 'foo.cmd', 'echo stray', '--confirm', '-a', 'fc'], { cwd: sp });
    fs.mkdirSync(path.join(H, '.reverie'), { recursive: true });
    for (const f of ['foo.cmd.json', '_aliases.json', '_confirm.json']) fs.copyFileSync(store(sp, f), path.join(H, '.reverie', f));
  }
  expect(fs.existsSync(path.join(H, '.reverie', 'foo.cmd.json')), 'no stray file at ~/.reverie/foo.cmd.json');
  return { b, H, work };
}

await check('Upgrading (#297): 1.4.0 ignores ~/.reverie/<key>.json and refuses such a write; init in $HOME refuses', () => {
  const { b, H, work } = strayHome('stray-ignored');
  const get = b.r(['--json', 'get', 'foo.cmd'], { cwd: work });
  expect(get.ecode === 'NOT_FOUND', `get: ${show(get)}`);
  const set = b.r(['--json', 'set', 'x.y', '1'], { cwd: work });
  expect(set.ecode === 'PROJECT_UNRESOLVED' && /-G/.test(set.json?.error?.message ?? ''), `set: ${show(set)}`);
  const init = b.r(['--json', 'init', '--no-scan'], { cwd: H });
  expect(init.ecode === 'PROJECT_UNRESOLVED' && !fs.existsSync(path.join(H, 'CLAUDE.md')), `init in HOME: ${show(init)}`);
});

await check('Upgrading (#297): before upgrading, 1.3.0 export all -P carries the flag; entries does not', () => {
  const { b, work } = strayHome('stray-before');
  const all = path.join(b.dir, 'all.json');
  const ent = path.join(b.dir, 'entries.json');
  b.o(['data', 'export', 'all', '-P', '-o', all], { cwd: work });
  b.o(['data', 'export', 'entries', '-P', '-o', ent], { cwd: work });
  const a = JSON.parse(read(all));
  expect(a.entries?.foo?.cmd === 'echo stray' && a.aliases?.fc === 'foo.cmd' && a.confirm?.['foo.cmd'] === true, `all: ${read(all).slice(0, 400)}`);
  expect(!JSON.parse(read(ent)).confirm, 'an entries export carries the flags after all');
  const imp = b.r(['data', 'import', 'all', all, '-G', '--merge', '-f'], { cwd: work });
  expect(imp.code === 0, `import: ${show(imp)}`);
  const run = b.r(['--json', 'run', 'fc'], { cwd: work });
  expect(run.ecode === 'REQUIRES_CONFIRMATION', `run after import: ${show(run)}`);
}, { old: true });

await check('Upgrading (#297): after upgrading, the scratch-project route restores entry, alias and flag; preview shows [modify]', () => {
  const { b, H, work } = strayHome('stray-after');
  b.r(['set', '-G', 'foo.cmd', 'echo global'], { cwd: work });
  const rescue = path.join(b.dir, 'rvr-strays');
  fs.mkdirSync(path.join(rescue, '.reverie'), { recursive: true });
  for (const f of fs.readdirSync(path.join(H, '.reverie')).filter((x) => x.endsWith('.json'))) fs.copyFileSync(path.join(H, '.reverie', f), path.join(rescue, '.reverie', f));
  fs.rmSync(path.join(rescue, '.reverie', 'config.json'), { force: true });
  const file = path.join(H, 'rvr-strays.json');
  const exp = b.r(['data', 'export', 'all', '-P', '-o', file], { cwd: rescue });
  expect(exp.code === 0, `export: ${show(exp)}`);
  const prev = b.r(['data', 'import', 'all', file, '-G', '--merge', '--preview'], { cwd: work });
  expect(/\[modify\]\s+foo\.cmd/.test(prev.out) && /\[add\]\s+fc/.test(prev.out), `preview: ${show(prev)}`);
  const imp = b.r(['data', 'import', 'all', file, '-G', '--merge', '-f'], { cwd: work });
  expect(imp.code === 0, `import: ${show(imp)}`);
  expect(b.r(['get', '-G', 'fc', '-p'], { cwd: work }).out.trim() === 'echo stray', 'alias or value not restored');
  const run = b.r(['--json', 'run', 'foo.cmd'], { cwd: work });
  expect(run.ecode === 'REQUIRES_CONFIRMATION', `run after import: ${show(run)}`);
});

await check('Upgrading: a default 1.3.0 wrote counts as unset (28 KB applies); a chosen value is kept; unset restores', () => {
  const b = box('config');
  fs.mkdirSync(b.data, { recursive: true });
  const cfg = path.join(b.data, 'config.json');
  fs.writeFileSync(cfg, JSON.stringify({ colors: true, theme: 'default', max_backups: 10, import_max_bytes: 52428800, bootstrap_max_response_bytes: 38912 }));
  const get = () => budget(b);
  expect(get() === '28672', `1.3.0-style file: ${get()}`);
  b.r(['config', 'set', 'bootstrap_max_response_bytes', '140000']);
  expect(get() === '140000', `chosen value: ${get()}`);
  b.r(['config', 'unset', 'bootstrap_max_response_bytes']);
  expect(get() === '28672', `after unset: ${get()}`);
});

// ── Behavior changes: writes that are refused ────────────────────────────

await check('Refused: a case twin, a value over entries, a key under an entry (INVALID_INPUT); copy too', () => {
  const b = box('collisions');
  const p = b.proj();
  b.r(['set', 'a.Key', 'x'], { cwd: p });
  expect(b.r(['--json', 'set', 'a.key', 'y'], { cwd: p }).ecode === 'INVALID_INPUT', 'case twin accepted');
  b.r(['set', 'c.a', '1'], { cwd: p });
  b.r(['set', 'c.b', '2'], { cwd: p });
  expect(b.r(['--json', 'set', 'c', 'flat'], { cwd: p }).ecode === 'INVALID_INPUT', 'value over entries accepted');
  expect(b.r(['--json', 'set', 'c.a.under', 'x'], { cwd: p }).ecode === 'INVALID_INPUT', 'key under an entry accepted');
  expect(b.r(['--json', 'copy', 'c.a', 'c', '-f'], { cwd: p }).ecode === 'INVALID_INPUT', 'copy onto a parent accepted');
  expect(b.r(['get', 'c.a', '-p'], { cwd: p }).out.trim() === '1' && b.r(['get', 'c.b', '-p'], { cwd: p }).out.trim() === '2', 'an entry was lost');
  b.r(['set', 'r.x', '1'], { cwd: p });
  expect(b.r(['--json', 'rename', 'r.x', 'a.key'], { cwd: p }).ecode === 'INVALID_INPUT', 'rename onto a case twin accepted');
  const f = path.join(b.dir, 'twin.json');
  fs.writeFileSync(f, JSON.stringify({ a: { key: 'z' } }));
  const imp = b.r(['--json', 'data', 'import', 'entries', f, '--merge', '-f'], { cwd: p });
  expect(imp.code === 1 && b.r(['get', 'a.Key', '-p'], { cwd: p }).out.trim() === 'x', `merge import of a case twin: ${show(imp)}`);
  if (OLD) {
    const q = b.proj('q');
    b.o(['set', 'c.a', '1'], { cwd: q });
    b.o(['set', 'c', 'flat'], { cwd: q });
    expect(!fs.existsSync(store(q, 'c.a.json')), '1.3.0 did not delete c.a');
  }
});

await check('Refused: a case twin over MCP (INVALID_INPUT)', async () => {
  const b = box('collisions-mcp');
  const p = b.proj();
  b.r(['set', 'a.Key', 'x'], { cwd: p });
  const s = mcp(p, b.env);
  try {
    const set = await s.call('reverie_set', { key: 'a.key', value: 'y' });
    expect(set.isError && /INVALID_INPUT|differs only by case/.test(set.text), `reverie_set: ${set.text.slice(0, 300)}`);
  } finally { s.close(); }
});

await check('Refused: a spelling the filesystem opens as the same file (ſ for s, ﬁ for fi)', () => {
  const b = box('folds');
  const p = b.proj();
  b.r(['set', 'commands.deploy', 'x'], { cwd: p });
  expect(b.r(['--json', 'set', `command${LONG_S}.deploy`, 'y'], { cwd: p }).ecode === 'INVALID_INPUT', 'ſ spelling accepted');
  b.r(['set', 'ops.fix', 'x'], { cwd: p });
  expect(b.r(['--json', 'set', `ops.${FI}x`, 'y'], { cwd: p }).ecode === 'INVALID_INPUT', 'ﬁ spelling accepted');
  expect(b.r(['get', 'commands.deploy', '-p'], { cwd: p }).out.trim() === 'x', 'value replaced');
}, { apfs: true });

await check('Refused: an alias named after an entry, and a new entry under an alias name (INVALID_INPUT)', () => {
  const b = box('alias-over');
  const p = b.proj();
  b.r(['set', 'e.one', '1'], { cwd: p });
  b.r(['set', 'e.two', '2'], { cwd: p });
  expect(b.r(['--json', 'alias', 'set', 'e.two', 'e.one'], { cwd: p }).ecode === 'INVALID_INPUT', 'alias over entry accepted');
  b.r(['alias', 'set', 'al', 'e.one'], { cwd: p });
  expect(b.r(['--json', 'copy', 'e.two', 'al'], { cwd: p }).ecode === 'INVALID_INPUT', 'copy under an alias name accepted');
  expect(b.r(['--json', 'rename', 'e.two', 'al'], { cwd: p }).ecode === 'INVALID_INPUT', 'rename under an alias name accepted');
  const q = b.proj('q');
  b.r(['set', 'a.x', '1'], { cwd: q });
  b.r(['set', 'dep.y', '2'], { cwd: q });
  fs.writeFileSync(store(q, '_aliases.json'), JSON.stringify({ 'dep.y': 'a.x' })); // a pair 1.3.0 could store
  const all = path.join(b.dir, 'all.json');
  expect(b.r(['data', 'export', 'all', '-o', all], { cwd: q }).code === 0, 'export all of a store holding the pair');
  b.r(['data', 'reset', 'all', '-f'], { cwd: q });
  const back = b.r(['--json', 'data', 'import', 'all', all, '-f'], { cwd: q });
  expect(back.code === 0 && JSON.parse(read(store(q, '_aliases.json')))['dep.y'] === 'a.x', `round trip: ${show(back)}`);
  const al = path.join(b.dir, 'aliases.json');
  fs.writeFileSync(al, JSON.stringify({ 'e.one': 'e.two' }));
  expect(b.r(['--json', 'data', 'import', 'aliases', al, '--merge', '-f'], { cwd: p }).ecode === 'INVALID_INPUT', 'import of an alias in front of a held entry accepted');
  const ent = path.join(b.dir, 'entries.json');
  fs.writeFileSync(ent, JSON.stringify({ al: 'echo hidden' }));
  for (const mode of [['--merge'], []]) {
    expect(b.r(['--json', 'data', 'import', 'entries', ent, ...mode, '-f'], { cwd: p }).ecode === 'INVALID_INPUT' && !fs.existsSync(store(p, 'al.json')), `import of an entry under an alias name accepted (${mode[0] ?? 'replace'})`);
  }
});

await check('Refused: writes onto an unreadable entry or sidecar (STORE_UNREADABLE); rm removes an invalid file, not a conflicted one', () => {
  const b = box('unreadable-writes');
  const p = b.proj();
  b.r(['set', 'k.c', 'v'], { cwd: p });
  b.r(['set', 'k.i', 'v'], { cwd: p });
  fs.writeFileSync(store(p, 'k.c.json'), MARKERS);
  expect(b.r(['--json', 'set', '-f', 'k.c', 'v2'], { cwd: p }).ecode === 'STORE_UNREADABLE' && read(store(p, 'k.c.json')) === MARKERS, 'set over a conflicted file');
  expect(b.r(['--json', 'rm', 'k.c', '-f'], { cwd: p }).code === 1 && fs.existsSync(store(p, 'k.c.json')), 'rm removed a conflicted file');
  fs.writeFileSync(store(p, 'k.i.json'), '{"value": "tru');
  const rm = b.r(['rm', 'k.i', '-f'], { cwd: p });
  expect(rm.code === 0 && !fs.existsSync(store(p, 'k.i.json')), `rm of an invalid file: ${show(rm)}`);
  b.r(['set', 'k.t', 'v'], { cwd: p });
  fs.writeFileSync(store(p, '_aliases.json'), MARKERS);
  expect(b.r(['--json', 'alias', 'set', 'kt', 'k.t'], { cwd: p }).ecode === 'STORE_UNREADABLE' && read(store(p, '_aliases.json')) === MARKERS, 'alias set over a conflicted _aliases.json');
  expect(b.r(['--json', 'rm', 'k.t', '-f'], { cwd: p }).ecode === 'STORE_UNREADABLE', 'rm while _aliases.json is unreadable');
});

await check('Refused: an explicit project scope outside a project (PROJECT_UNRESOLVED), CLI and MCP', async () => {
  const b = box('no-project');
  const out = path.join(b.dir, 'outside');
  fs.mkdirSync(out);
  b.r(['set', '-G', 'g.k', 'kept'], { cwd: out });
  expect(b.r(['--json', 'data', 'export', 'entries', '-P'], { cwd: out }).ecode === 'PROJECT_UNRESOLVED', 'export -P');
  expect(b.r(['--json', 'data', 'reset', 'entries', '-P', '--force'], { cwd: out }).ecode === 'PROJECT_UNRESOLVED', 'reset -P');
  expect(b.r(['get', '-G', 'g.k', '-p'], { cwd: out }).out.trim() === 'kept', 'the global store was reset');
  const s = mcp(out, b.env);
  try {
    const get = await s.call('reverie_get', { key: 'g.k', scope: 'project' });
    expect(get.isError && /PROJECT_UNRESOLVED/.test(get.text), `reverie_get scope project: ${get.text.slice(0, 300)}`);
    const run = await s.call('reverie_run', { key: 'g.k', scope: 'project', dry: true });
    expect(run.isError && /PROJECT_UNRESOLVED/.test(run.text), `reverie_run scope project: ${run.text.slice(0, 300)}`);
    // #305 F29: an unscoped import preview refuses as the import it previews.
    const pv = await s.call('reverie_import', { data: { 'g.k': 'new' }, type: 'entries', merge: true, preview: true });
    expect(pv.isError && /PROJECT_UNRESOLVED/.test(pv.text), `reverie_import preview, no scope: ${pv.text.slice(0, 300)}`);
  } finally { s.close(); }
  const file = path.join(b.dir, 'in.json');
  fs.writeFileSync(file, JSON.stringify({ 'g.k': 'new' }));
  for (const mode of [['--merge'], []]) {
    expect(b.r(['--json', 'data', 'import', 'entries', file, '--preview', ...mode], { cwd: out }).ecode === 'PROJECT_UNRESOLVED', `import --preview ${mode[0] ?? '(replace)'}`);
  }
  expect(/\[modify\]\s+g\.k/.test(b.r(['data', 'import', 'entries', file, '--preview', '--merge', '-G'], { cwd: out }).out), 'import --preview -G did not preview the global store');
  if (OLD) expect(b.o(['--json', 'data', 'import', 'entries', file, '--preview', '--merge'], { cwd: out }).json?.ok === true, '1.3.0 refused the preview');
});

await check('Refused: on an MCP server started outside a project, once one appears, unscoped writes refuse and runs ask', async () => {
  const b = box('late-project');
  const late = path.join(b.dir, 'late');
  fs.mkdirSync(late);
  b.r(['set', '-G', 'late.cmd', 'echo hi'], { cwd: late });
  const s = mcp(late, b.env);
  try {
    await s.call('reverie_get', { key: 'late.cmd' });
    spawnSync('git', ['init', '-q'], { cwd: late });
    b.r(['init', '--no-scan', '--no-claude', '--no-agents'], { cwd: late });
    const set = await s.call('reverie_set', { key: 'late.x', value: '1' });
    expect(set.isError && /PROJECT_UNRESOLVED/.test(set.text), `reverie_set: ${set.text.slice(0, 300)}`);
    const run = await s.call('reverie_run', { key: 'late.cmd' });
    expect(/confirm_token/.test(run.text), `reverie_run did not ask: ${run.text.slice(0, 300)}`);
  } finally { s.close(); }
});

await check('Refused: rename into itself, onto an unnameable key, from another spelling, with an unreadable flag list', () => {
  const b = box('rename');
  const p = b.proj();
  b.r(['set', 'r.a', '1'], { cwd: p });
  b.r(['set', 'r.b', '2'], { cwd: p });
  expect(b.r(['--json', 'rename', 'r', 'r.sub'], { cwd: p }).code === 1 && fs.existsSync(store(p, 'r.a.json')), 'rename into itself');
  expect(b.r(['--json', 'rename', 'r.a', 'constructor'], { cwd: p }).code === 1 && fs.existsSync(store(p, 'r.a.json')), 'rename onto constructor');
  if (FOLDS_CASE) {
    const sp = b.r(['--json', 'rename', 'R.A', 'r.c'], { cwd: p });
    expect(sp.ecode === 'INVALID_INPUT' && /r\.a/.test(sp.json?.error?.message ?? ''), `rename from another spelling: ${show(sp)}`);
  }
  b.r(['set', '-G', 'g.x', '1'], { cwd: p });
  const gconfirm = path.join(b.data, 'store', '_confirm.json');
  fs.writeFileSync(gconfirm, '{');
  expect(b.r(['--json', 'rename', 'r.a', 'r.z'], { cwd: p }).ecode === 'STORE_UNREADABLE', 'rename with the global flag list unreadable');
  fs.writeFileSync(gconfirm, '{}');
  if (OLD) {
    const q = b.proj('q');
    b.o(['set', 'r.a', '1'], { cwd: q });
    b.o(['rename', 'r', 'r.sub'], { cwd: q });
    expect(!fs.existsSync(store(q, 'r.sub.a.json')), '1.3.0 kept what it moved');
  }
});

await check('Refused: rm outside a project of a name no store holds (PROJECT_UNRESOLVED); rm -G warns', () => {
  const b = box('rm-outside');
  const out = path.join(b.dir, 'outside');
  fs.mkdirSync(out);
  const r = b.r(['--json', 'rm', 'no.such'], { cwd: out });
  expect(r.ecode === 'PROJECT_UNRESOLVED' && r.code === 1, `rm: ${show(r)}`);
  expect(b.r(['rm', '-G', 'no.such'], { cwd: out }).code === 0, 'rm -G did not exit 0');
  if (OLD) expect(b.o(['rm', 'no.such'], { cwd: out }).code === 0, '1.3.0 rm did not exit 0');
});

await check('Refused: a name no key may have (INVALID_INPUT, one line): alias set, set -a, set', () => {
  const b = box('invalid-name');
  const p = b.proj();
  b.r(['set', 'k.a', 'v'], { cwd: p });
  for (const args of [['alias', 'set', '__proto__', 'k.a'], ['alias', 'set', 'al', '__proto__'], ['set', 'k.b', 'v', '-a', '__proto__'], ['set', '__proto__', 'v'], ['copy', 'k.a', '__proto__']]) {
    const j = b.r(['--json', ...args], { cwd: p });
    expect(j.ecode === 'INVALID_INPUT', `${args.join(' ')} --json: ${show(j)}`);
    const t = b.r(args, { cwd: p });
    expect(t.code === 1 && t.err.trim().split('\n').length === 1 && !/::|\n\s+at /.test(t.err), `${args.join(' ')}: ${show(t)}`);
  }
  expect(!fs.existsSync(store(p, 'k.b.json')), 'set -a __proto__ wrote the entry');
  if (OLD) expect(b.o(['--json', 'alias', 'set', '__proto__', 'k.a'], { cwd: p }).ecode === 'RUNTIME', '1.3.0 did not answer RUNTIME');
});

await check('Refused (#305): a key, alias name or flag holding a control character, C1 included (INVALID_INPUT); 1.3.0 stored one', () => {
  const b = box('control-name');
  const p = b.proj();
  b.r(['set', 'k.ok', 'v'], { cwd: p });
  const NL = String.fromCharCode(10);
  const TAB = String.fromCharCode(9);
  const ESC = String.fromCharCode(27);
  const CSI = String.fromCharCode(0x9b); // C1: a terminal escape on its own
  const before = fs.readdirSync(store(p, '')).sort().join();
  for (const args of [['set', `x.a${NL}fake.line`, 'v'], ['set', `x.b${ESC}[2J`, 'v'], ['set', `x.c${CSI}2J`, 'v'], ['alias', 'set', `a${CSI}b`, 'k.ok'], ['alias', 'set', `a${TAB}b`, 'k.ok'], ['set', 'k.ok', '-a', `a${NL}b`], ['copy', 'k.ok', `k.c${NL}d`]]) {
    const r = b.r(['--json', ...args], { cwd: p });
    expect(r.ecode === 'INVALID_INPUT', `${JSON.stringify(args)}: ${show(r)}`);
  }
  expect(fs.readdirSync(store(p, '')).sort().join() === before, 'a refused write changed the store');
  if (OLD) {
    const q = b.proj('q', 'o');
    const o = b.o(['set', `x.a${NL}fake.line`, 'v'], { cwd: q });
    expect(o.code === 0 && fs.existsSync(store(q, `x.a${NL}fake.line.json`)), `1.3.0 did not store it: ${show(o)}`);
    expect(b.o(['get', `x.a${NL}fake.line`], { cwd: q }).out.split(NL).some((l) => l.startsWith('fake.line')), '1.3.0 did not print the key raw');
    const c1 = b.o(['set', `x.c${CSI}2J`, 'v'], { cwd: q });
    expect(c1.code === 0 && fs.existsSync(store(q, `x.c${CSI}2J.json`)), `1.3.0 did not store a C1 key: ${show(c1)}`);
  }
});

await check('Security (#305): an alias\'s target or a typed name holding a control character is printed spelled $\'…\'; 1.3.0 printed it raw', () => {
  const b = box('spelled-name');
  const NL = String.fromCharCode(10);
  const BS = String.fromCharCode(92);
  /** A project whose alias map, as a clone can ship it, holds a target with a newline (F70 keeps such an alias). */
  const world = (sub, by) => {
    const p = b.proj(sub, by);
    b[by](['set', 'k.ok', 'v'], { cwd: p });
    fs.writeFileSync(store(p, '_aliases.json'), JSON.stringify({ al: `k.ok${NL}[forged] line` }));
    return p;
  };
  const forged = (res) => `${res.out}${NL}${res.err}`.split(NL).some((l) => l.startsWith('[forged]'));
  const typedName = `no${NL}[forged] typed`;
  const p = world('p', 'r');
  const list = b.r(['alias', 'list'], { cwd: p });
  expect(list.out.includes(`$'k.ok${BS}x0a[forged] line'`) && !forged(list), `alias list: ${show(list)}`);
  const typed = b.r(['get', typedName], { cwd: p });
  expect(typed.code === 1 && typed.err.includes(`$'no${BS}x0a[forged] typed'`) && !forged(typed), `get of a typed name: ${show(typed)}`);
  if (OLD) {
    const q = world('q', 'o');
    const ol = b.o(['alias', 'list'], { cwd: q });
    expect(forged(ol), `1.3.0 did not print the target raw: ${show(ol)}`);
    const ot = b.o(['get', typedName], { cwd: q });
    expect(forged(ot), `1.3.0 did not print the typed name raw: ${show(ot)}`);
  }
});

await check('Security (#305): a ${x:?message} guard\'s message and a reference name from a stored value are printed spelled $\'…\'; 1.3.0 printed them raw', () => {
  const b = box('spelled-ref');
  const ESC = String.fromCharCode(27);
  const SOH = String.fromCharCode(1);
  const BS = String.fromCharCode(92);
  const world = (sub, by) => {
    const p = b.proj(sub, by);
    b[by](['set', 'g.k', `\${nope:?bad${ESC}[2Jmsg}`], { cwd: p });
    b[by](['set', 'cmd.y', `echo $(cmd.z${SOH})`], { cwd: p });
    return p;
  };
  const p = world('p', 'r');
  const guard = b.r(['get', 'g.k'], { cwd: p });
  expect(guard.code === 1 && guard.err.includes(`$'bad${BS}x1b[2Jmsg'`) && !guard.err.includes(ESC), `get of a :? guard: ${show(guard)}`);
  const ref = b.r(['run', 'cmd.y', '--yes'], { cwd: p });
  expect(ref.code === 1 && ref.err.includes(`$'cmd.z${BS}x01' not found`) && !ref.err.includes(SOH), `run of a missing $(…): ${show(ref)}`);
  if (OLD) {
    const q = world('q', 'o');
    const og = b.o(['get', 'g.k'], { cwd: q });
    expect(og.err.includes(`bad${ESC}[2Jmsg`), `1.3.0 did not print the message raw: ${show(og)}`);
    const or = b.o(['run', 'cmd.y', '--yes'], { cwd: q });
    expect(or.err.includes(`"cmd.z${SOH}" not found`), `1.3.0 did not print the name raw: ${show(or)}`);
  }
});

await check('Refused (#305): a key over 229 bytes in UTF-8 (INVALID_INPUT); 229 bytes is stored', () => {
  const b = box('long-key');
  const p = b.proj();
  const ascii = (n) => `k.${'x'.repeat(n - 2)}`;
  const E_ACUTE = String.fromCodePoint(0xe9); // two bytes in UTF-8
  const wide = `k.${E_ACUTE.repeat(114)}`; // 230 bytes, 116 characters
  for (const key of [ascii(230), wide]) {
    const r = b.r(['--json', 'set', key, 'v'], { cwd: p });
    expect(r.code === 1 && r.ecode === 'INVALID_INPUT' && !fs.existsSync(store(p, `${key}.json`)), `${Buffer.byteLength(key)} bytes: ${show(r)}`);
  }
  const ok = b.r(['--json', 'set', ascii(229), 'v'], { cwd: p });
  expect(ok.json?.ok === true && fs.existsSync(store(p, `${ascii(229)}.json`)), `229 bytes: ${show(ok)}`);
  // Longer keys already stored (by an older rvr): read, renamed, removed.
  const stored = [ascii(230), `k.y${'y'.repeat(228)}`];
  for (const key of stored) fs.writeFileSync(store(p, `${key}.json`), JSON.stringify({ value: 'long' }));
  expect(b.r(['get', stored[0], '-p'], { cwd: p }).out.trim() === 'long', 'a stored 230-byte key does not read');
  const rn = b.r(['--json', 'rename', stored[0], 'k.short'], { cwd: p });
  expect(rn.json?.ok === true && fs.existsSync(store(p, 'k.short.json')) && !fs.existsSync(store(p, `${stored[0]}.json`)), `rename of a stored 230-byte key: ${show(rn)}`);
  const rm = b.r(['--json', 'rm', stored[1], '-f'], { cwd: p });
  expect(rm.json?.ok === true && !fs.existsSync(store(p, `${stored[1]}.json`)), `rm of a stored 231-byte key: ${show(rm)}`);
  if (OLD) {
    const q = b.proj('q', 'o');
    expect(b.o(['--json', 'set', ascii(230), 'v'], { cwd: q }).ecode === 'RUNTIME', '1.3.0 did not answer RUNTIME at 230 bytes');
    if (APFS) expect(b.o(['set', wide, 'v'], { cwd: q }).code === 0 && fs.existsSync(store(q, `${wide}.json`)), '1.3.0 did not store the 230-byte key on APFS');
  }
});

await check('Refused (#305): a key=value set with a flag it cannot apply to each pair (INVALID_INPUT, nothing written); -c is honoured', () => {
  const b = box('batch-flags');
  const p = b.proj();
  const pw = path.join(b.dir, 'pw');
  fs.writeFileSync(pw, 'hunter2\n', { mode: 0o600 });
  const flagSets = [['--encrypt', '--password-file', pw], ['-e'], ['--alias', 'bf'], ['--confirm'], ['--no-confirm'], ['--prompt'], ['--show'], ['--password-file', pw]];
  for (const flags of flagSets) {
    for (const pairs of [['bf.one=v1', 'bf.two=v2'], ['bf.one=v1']]) {
      const r = b.r(['--json', 'set', ...pairs, ...flags], { cwd: p });
      expect(r.ecode === 'INVALID_INPUT' && !fs.existsSync(store(p, 'bf.one.json')), `set ${pairs.join(' ')} ${flags.join(' ')}: ${show(r)}`);
    }
  }
  const c = b.r(['set', 'bf.one=v1', 'bf.two=v2', '-c'], { cwd: p });
  expect(c.code === 0 && fs.existsSync(store(p, 'bf.one.json')) && fs.existsSync(store(p, 'bf.two.json')) && c.out.includes(`${String.fromCharCode(27)}[2J`), `-c: ${show(c)}`);
  // --single: a key that holds `=` itself, set on its own with such a flag.
  const single = b.r(['set', '--single', 'bf=x', 'echo hi', '--confirm'], { cwd: p });
  expect(single.code === 0 && fs.existsSync(store(p, 'bf=x.json')) && !fs.existsSync(store(p, 'bf.json')), `set --single: ${show(single)}`);
  // What the notes tell a 1.3.0 user to look for: an encrypted value reads [encrypted], a plain one itself.
  b.r(['set', 'bf.enc', 'secret', '--encrypt', '--password-file', pw], { cwd: p });
  expect(b.r(['get', 'bf.enc'], { cwd: p }).out.trim() === 'bf.enc: [encrypted]', 'get of an encrypted entry does not print [encrypted]');
  if (OLD) {
    const q = b.proj('q', 'o');
    b.o(['set', 'u.one=s3cr3t', '-e'], { cwd: q });
    const ran = path.join(b.dir, 'ran-unasked');
    b.o(['set', `u.cmd=touch '${ran}'`, '--confirm'], { cwd: q });
    expect(read(store(q, 'u.one.json')).includes('"s3cr3t"'), '1.3.0 did not store the value in plain text');
    expect(b.r(['get', 'u.one'], { cwd: q }).out.trim() === 'u.one: s3cr3t', 'get of the 1.3.0 entry does not print its value');
    b.o(['run', 'u.cmd'], { cwd: q });
    expect(fs.existsSync(ran), '1.3.0 asked before running the entry set with --confirm');
  }
});

await check('Refused (#305): writes onto an entry file rvr cannot read are STORE_UNREADABLE, and so is get; set over a link replaces the link', () => {
  const b = box('unreadable-entry');
  const p = b.proj();
  const code = (args) => b.r(['--json', ...args], { cwd: p }).ecode;
  b.r(['set', 'k.ok', 'v'], { cwd: p });
  fs.mkdirSync(store(p, 'u.dir.json'));
  for (const args of [['get', 'u.dir'], ['set', 'u.dir', 'new'], ['set', 'u.dir.sub', 'new']]) {
    expect(code(args) === 'STORE_UNREADABLE', `${args.join(' ')} beside a directory at u.dir.json: ${code(args)}`);
  }
  // An alias may not be named after an entry whose file cannot be read (#291), which this now is.
  expect(code(['alias', 'set', 'u.dir', 'k.ok']) === 'INVALID_INPUT', 'alias set under the name of a directory at u.dir.json');
  if (process.getuid?.() !== 0) { // root reads a mode-000 file
    b.r(['set', 'u.lock', 'OLD-SECRET'], { cwd: p });
    fs.chmodSync(store(p, 'u.lock.json'), 0);
    let codes;
    try {
      codes = [['get', 'u.lock'], ['set', 'u.lock', 'new'], ['rm', 'u.lock', '-f']].map((args) => [args.join(' '), code(args)]);
    } finally { fs.chmodSync(store(p, 'u.lock.json'), 0o644); }
    expect(codes.every(([, c]) => c === 'STORE_UNREADABLE'), `mode 000: ${JSON.stringify(codes)}`);
    expect(read(store(p, 'u.lock.json')).includes('OLD-SECRET'), 'the mode-000 file was replaced');
    if (OLD) {
      const q = b.proj('q', 'o');
      b.o(['set', 'u.lock', 'OLD-SECRET'], { cwd: q });
      fs.chmodSync(store(q, 'u.lock.json'), 0);
      let o;
      try { o = b.o(['set', 'u.lock', 'new'], { cwd: q }); } finally { fs.chmodSync(store(q, 'u.lock.json'), 0o644); }
      expect(o.code === 0 && !read(store(q, 'u.lock.json')).includes('OLD-SECRET'), `1.3.0 did not replace the mode-000 file: ${show(o)}`);
    }
  }
  const target = path.join(b.dir, 'target.json');
  fs.writeFileSync(target, JSON.stringify({ value: 'outside' }));
  fs.symlinkSync(target, store(p, 'u.link.json'));
  expect(code(['get', 'u.link']) === 'STORE_UNREADABLE', 'get of a symbolic link');
  const set = b.r(['--json', 'set', 'u.link', 'mine'], { cwd: p });
  expect(set.json?.ok === true && !fs.lstatSync(store(p, 'u.link.json')).isSymbolicLink() && read(target).includes('outside'), `set over a link: ${show(set)}`);
});

await check('Refused (#305): copy of a namespace holding a pair a Mac stores as one file refuses to make another', () => {
  const b = box('copy-pair');
  const p = b.proj();
  b.r(['set', 'k.sx', 'one'], { cwd: p });
  // The pair as a disk that keeps both spellings holds it (1.4.0 refuses writing the second).
  fs.writeFileSync(store(p, `k.${LONG_S}x.json`), read(store(p, 'k.sx.json')));
  const c = b.r(['--json', 'copy', 'k', 'n'], { cwd: p });
  expect(c.ecode === 'INVALID_INPUT' && !fs.readdirSync(store(p, '')).some((f) => f.startsWith('n.')), `copy: ${show(c)}`);
}, { only: () => (keepsBothSpellings() ? null : 'needs a disk that keeps `sx` and `ſx` apart') });

await check('Security (#305): a store another account owns in a directory every account can write is passed over, with a warning', () => {
  const b = box('planted-store');
  const shared = path.join(b.dir, 'shared');
  fs.mkdirSync(path.join(shared, 'work'), { recursive: true });
  fs.chmodSync(shared, 0o1777);
  const planted = path.join(shared, '.codexcli.json');
  fs.linkSync(foreignFile(), planted); // a legacy store another account owns
  try {
    const set = b.r(['--json', 'set', 'w.k', 'v'], { cwd: path.join(shared, 'work') });
    expect(set.ecode === 'PROJECT_UNRESOLVED', `unscoped set: ${show(set)}`);
    expect(set.err.includes(`not using the project store at ${planted}`) && set.err.includes(`RVR_PROJECT=${planted}`), `warning: ${set.err.slice(0, 300)}`);
    expect(!fs.existsSync(path.join(shared, '.reverie')) && fs.existsSync(planted), 'the planted store was migrated');
    // The control: a store this account owns in such a directory is taken.
    const mine = path.join(b.dir, 'shared-mine');
    fs.mkdirSync(path.join(mine, 'work'), { recursive: true });
    fs.chmodSync(mine, 0o1777);
    b.r(['init', '--no-scan', '--no-claude', '--no-agents'], { cwd: mine });
    const own = b.r(['--json', 'set', 'w.k', 'v'], { cwd: path.join(mine, 'work') });
    expect(own.json?.ok === true && fs.existsSync(store(mine, 'w.k.json')), `own store: ${show(own)}`);
  } finally { fs.rmSync(planted, { force: true }); }
}, { only: () => (foreignFile() ? null : 'needs a file another account owns that this one can hard-link (macOS, not root)') });

await check('Refused: confirm set of no entry (NOT_FOUND) or a namespace (INVALID_INPUT)', () => {
  const b = box('confirm-set');
  const p = b.proj();
  b.r(['set', 'ns.a', 'echo'], { cwd: p });
  expect(b.r(['--json', 'confirm', 'set', 'nosuch.key'], { cwd: p }).ecode === 'NOT_FOUND', 'no entry');
  expect(b.r(['--json', 'confirm', 'set', 'ns'], { cwd: p }).ecode === 'INVALID_INPUT', 'namespace');
  if (OLD) expect(b.o(['confirm', 'set', 'nosuch.key'], { cwd: p }).code === 0, '1.3.0 refused');
});

await check('Refused: config set of a rejected value (INVALID_INPUT) or unknown setting (NOT_FOUND)', () => {
  const b = box('config-set');
  const bad = b.r(['--json', 'config', 'set', 'theme', 'neon']);
  expect(bad.code === 1 && bad.ecode === 'INVALID_INPUT', `theme neon: ${show(bad)}`);
  expect(b.r(['--json', 'config', 'set', 'nosuch', '1']).ecode === 'NOT_FOUND', 'unknown setting');
  if (OLD) { const o = b.o(['--json', 'config', 'set', 'theme', 'neon']); expect(o.code === 0 && o.json?.ok === true, `1.3.0: ${show(o)}`); }
});

await check('Refused: a project reset whose .reverie.backups is a symbolic link aborts, changing nothing', () => {
  const b = box('backups-link');
  const p = b.proj();
  b.r(['set', 'k.v', '1'], { cwd: p });
  fs.symlinkSync('..', path.join(p, '.reverie.backups'));
  const before = fs.readdirSync(b.dir).sort().join();
  const res = b.r(['data', 'reset', 'entries', '-P', '--force'], { cwd: p });
  expect(res.code === 1 && /auto-backup failed/.test(res.err + res.out), `reset: ${show(res)}`);
  expect(fs.existsSync(store(p, 'k.v.json')) && fs.readdirSync(b.dir).sort().join() === before, 'something changed');
});

await check('Security (#305): init writes neither CLAUDE.md nor AGENTS.md through a symbolic link, even with --force', () => {
  const b = box('init-link');
  /** A repository shipping both names as links out of it: CLAUDE.md dangling, AGENTS.md to a file. */
  const linked = (sub) => {
    const p = path.join(b.dir, sub);
    const out = path.join(b.dir, `${sub}-outside`);
    fs.mkdirSync(p);
    fs.mkdirSync(out);
    spawnSync('git', ['init', '-q'], { cwd: p });
    fs.writeFileSync(path.join(out, 'agents.txt'), 'precious');
    fs.symlinkSync(path.join(out, 'claude.txt'), path.join(p, 'CLAUDE.md'));
    fs.symlinkSync(path.join(out, 'agents.txt'), path.join(p, 'AGENTS.md'));
    return { p, out };
  };
  const n = linked('new');
  for (const force of [[], ['--force']]) b.r(['init', '--no-scan', ...force], { cwd: n.p });
  expect(!fs.existsSync(path.join(n.out, 'claude.txt')), 'the dangling CLAUDE.md link\'s target was created');
  expect(read(path.join(n.out, 'agents.txt')) === 'precious', 'the AGENTS.md link\'s target was replaced');
  if (OLD) {
    const o = linked('old');
    b.o(['init', '--no-scan'], { cwd: o.p });
    expect(fs.existsSync(path.join(o.out, 'claude.txt')), '1.3.0 did not create the dangling link\'s target');
  }
});

await check('Security (#305): a value set with --encrypt is not in the audit log, written or refused', () => {
  const b = box('audit-encrypt');
  const p = b.proj();
  const pw = path.join(b.dir, 'pw');
  fs.writeFileSync(pw, 'hunter2\n', { mode: 0o600 });
  b.r(['set', 'enc.ok', 'secret-written', '--encrypt', '--password-file', pw], { cwd: p });
  b.r(['set', 'enc.no', 'secret-refused', '--encrypt', '--password-file', path.join(b.dir, 'missing')], { cwd: p });
  const log = read(path.join(b.data, 'audit.jsonl'));
  expect(log.includes('enc.ok'), 'no audit row for the encrypted set');
  expect(!log.includes('secret-written') && !log.includes('secret-refused'), 'the audit log holds an encrypted value in plain text');
  if (OLD) {
    const o = box('audit-encrypt-old');
    const op = o.proj('p', 'o');
    o.o(['set', 'enc.ok', 'secret-written', '--encrypt', '--password-file', pw], { cwd: op });
    expect(read(path.join(o.data, 'audit.jsonl')).includes('secret-written'), '1.3.0 did not log the plain text');
  }
});

await check('Refused: rm of a global-only key without -G (NOT_FOUND); alias remove of a global-only alias names it global', () => {
  const b = box('rm-global');
  const p = b.proj();
  b.r(['set', '-G', 'g.only', '1'], { cwd: p });
  const rm = b.r(['--json', 'rm', 'g.only', '-f'], { cwd: p });
  expect(rm.ecode === 'NOT_FOUND' && /-G|--global/.test(rm.json?.error?.message ?? ''), `rm: ${show(rm)}`);
  expect(b.r(['get', '-G', 'g.only', '-p'], { cwd: p }).out.trim() === '1', 'the global entry went');
  b.r(['alias', 'set', '-G', 'ga', 'g.only'], { cwd: p });
  const ar = b.r(['--json', 'alias', 'remove', 'ga'], { cwd: p });
  expect(ar.ecode === 'NOT_FOUND' && /global/i.test(ar.json?.error?.message ?? ''), `alias remove: ${show(ar)}`);
  const arn = b.r(['--json', 'alias', 'rename', 'ga', 'gb'], { cwd: p });
  expect(arn.ecode === 'NOT_FOUND' && /global/i.test(arn.json?.error?.message ?? ''), `alias rename: ${show(arn)}`);
  if (OLD) { const o = b.o(['rm', 'g.only', '-f'], { cwd: p }); expect(o.code === 0 && /removed/.test(o.out), `1.3.0 rm: ${show(o)}`); }
});

// ── Behavior changes: reads ──────────────────────────────────────────────

await check('Reads: context is a front page — handoff first, index lines, footer; 28 KB default; --tier bogus fails', () => {
  const b = box('front-page');
  const p = b.proj();
  b.r(['set', 'context.next_session', 'the handoff'], { cwd: p });
  b.r(['set', 'arch.long', `first line\n${'x'.repeat(2000)}`], { cwd: p });
  const ctx = b.r(['context', '-p'], { cwd: p }).out.trim().split('\n');
  expect(/Handoff/.test(ctx[0]) && ctx[1]?.includes('the handoff'), `head: ${ctx.slice(0, 3).join(' / ')}`);
  expect(ctx.some((l) => l.startsWith('arch.long: first line') && /\[\+/.test(l)), 'arch.long is not one index line');
  expect(ctx[ctx.length - 1].startsWith('[tier: standard'), `footer: ${ctx[ctx.length - 1]}`);
  expect(budget(b) === '28672', `default budget: ${budget(b)}`);
  expect(b.r(['--json', 'context', '--tier', 'bogus'], { cwd: p }).ecode === 'INVALID_INPUT', '--tier bogus');
  expect(b.r(['context', '-p', '--tier', 'full'], { cwd: p }).out.includes('x'.repeat(2000)), '--tier full is not whole');
  for (let i = 0; i < 12; i++) b.r(['set', `project.p${i}`, `pinned ${i} ${'y'.repeat(300)}`], { cwd: p });
  const tight = b.r(['context', '-p'], { cwd: p, env: { RVR_BOOTSTRAP_MAX_BYTES: '2500' } }).out.trim().split('\n');
  const notice = tight.findIndex((l) => /^\[(demoted to index|trimmed):/.test(l));
  const lastEntry = tight.reduce((at, l, i) => (/^(arch|project)\.[\w.]+: /.test(l) ? i : at), -1);
  expect(/Handoff/.test(tight[0]) && notice > lastEntry && notice >= tight.length - 4, `budget notices not at the end: ${tight.slice(-6).join(' / ')}`);
});

await check('Reads (#305): an essential page of unpinned entries says what the store holds, not "No entries stored"', () => {
  const b = box('essential-unpinned');
  const p = b.proj();
  b.r(['data', 'reset', 'entries', '--force'], { cwd: p });
  b.r(['set', 'arch.a', 'hello'], { cwd: p });
  const out = b.r(['context', '--tier', 'essential'], { cwd: p }).out;
  expect(!out.includes('No entries stored') && out.includes('1 other entry: use --tier standard'), `essential: ${out.slice(0, 300)}`);
  if (OLD) expect(b.o(['context', '--tier', 'essential'], { cwd: p }).out.includes('No entries stored'), '1.3.0 did not say No entries stored');
});

await check('Reads: get of a conflicted entry, or a name an unreadable alias map might hold, is STORE_UNREADABLE', () => {
  const b = box('unreadable-reads');
  const p = b.proj();
  b.r(['set', 'k.c', 'v'], { cwd: p });
  b.r(['set', 'k.ok', 'fine'], { cwd: p });
  fs.writeFileSync(store(p, 'k.c.json'), MARKERS);
  expect(b.r(['--json', 'get', 'k.c'], { cwd: p }).ecode === 'STORE_UNREADABLE', 'get of a conflicted entry');
  expect(b.r(['context', '-p'], { cwd: p }).out.trim().startsWith('!! 1 store file cannot be read'), 'context does not open with it');
  const other = b.r(['--json', 'get', 'k.ok'], { cwd: p });
  expect(other.json?.ok && other.json?.warnings?.some((w) => w.code === 'STORE_UNREADABLE'), `another read: ${show(other)}`);
  if (OLD) expect(b.o(['--json', 'get', 'k.c'], { cwd: p }).ecode === 'NOT_FOUND', '1.3.0 did not say NOT_FOUND');
  fs.writeFileSync(store(p, '_aliases.json'), MARKERS);
  expect(b.r(['--json', 'get', 'some.name'], { cwd: p }).ecode === 'STORE_UNREADABLE', 'get of a name the alias map might hold');
  // #305 F6: the other commands that look a name up.
  for (const args of [['run', 'some.name', '--dry'], ['rm', 'some.name'], ['copy', 'some.name', 'k.new'], ['rename', 'some.name', 'k.new'], ['reply', 'some.name', 'a note'], ['confirm', 'set', 'some.name'], ['confirm', 'remove', 'some.name']]) {
    const r = b.r(['--json', ...args], { cwd: p });
    expect(r.ecode === 'STORE_UNREADABLE' && r.code === 1, `${args.join(' ')}: ${show(r)}`);
  }
  if (OLD) expect(b.o(['--json', 'rm', 'some.name'], { cwd: p }).code === 0, '1.3.0 rm did not exit 0');
});

await check('Reads: an unresolved reference reads as written, exit 0, INTERPOLATION_UNRESOLVED; run refuses', () => {
  const b = box('unresolved');
  const p = b.proj();
  b.r(['set', 'u.ref', 'Use ${EMPTY} here'], { cwd: p });
  const get = b.r(['get', 'u.ref', '-p'], { cwd: p });
  expect(get.code === 0 && get.out === 'Use ${EMPTY} here\n', `get -p: ${show(get)}`);
  const j = b.r(['--json', 'get', 'u.ref'], { cwd: p });
  expect(j.json?.ok && j.json?.warnings?.some((w) => w.code === 'INTERPOLATION_UNRESOLVED'), `get --json: ${show(j)}`);
  expect(b.r(['run', 'u.ref', '--yes'], { cwd: p }).code === 1, 'run did not refuse');
  if (OLD) expect(b.o(['get', 'u.ref'], { cwd: p }).code === 1, '1.3.0 get exited 0');
});

await check('Reads: get --json of a cycle or a :? guard fails RUNTIME; set warns INTERPOLATION_CYCLE', () => {
  const b = box('cycle');
  const p = b.proj();
  b.r(['set', 'cy.a', '${cy.b}'], { cwd: p });
  const set = b.r(['--json', 'set', 'cy.b', '${cy.a}'], { cwd: p });
  expect(set.json?.warnings?.some((w) => w.code === 'INTERPOLATION_CYCLE'), `set: ${show(set)}`);
  const g = b.r(['--json', 'get', 'cy.a'], { cwd: p });
  expect(g.code === 1 && g.ecode === 'RUNTIME', `get cycle: ${show(g)}`);
  b.r(['set', 'gd.k', '${nope:?needed}'], { cwd: p });
  expect(b.r(['--json', 'get', 'gd.k'], { cwd: p }).ecode === 'RUNTIME', 'get of a :? guard');
  if (OLD) expect(b.o(['--json', 'get', 'cy.a'], { cwd: p }).json?.ok === true, '1.3.0 did not return ok');
});

await check('Reads (#305): reverie_get fills in references in a listing and with decrypt, failing on a :? guard or a cycle; get -d -s prints as stored; 1.3.0 did neither', async () => {
  const b = box('mcp-fills-in');
  const pw = path.join(b.dir, 'pw');
  fs.writeFileSync(pw, 'secret\n', { mode: 0o600 });
  /** A project with a plain and an encrypted value holding ${ref.x}, and an encrypted one holding a :? guard. */
  const world = (sub, by) => {
    const p = b.proj(sub, by);
    b[by](['set', 'ref.x', 'resolved'], { cwd: p });
    b[by](['set', 'pl.a', 'plain ${ref.x}'], { cwd: p });
    b[by](['set', 'sec.ok', 'val ${ref.x}', '--encrypt', '--password-file', pw], { cwd: p });
    b[by](['set', 'sec.guard', 'val ${nope.z:?guarded}', '--encrypt', '--password-file', pw], { cwd: p });
    return p;
  };
  const decrypted = { decrypt: true, password: 'secret' };
  const p = world('p', 'r');
  const s = mcp(p, b.env);
  try {
    const list = await s.call('reverie_get', { values: true });
    expect(!list.isError && list.text.includes('pl.a: plain resolved'), `listing: ${list.text.slice(0, 300)}`);
    const ok = await s.call('reverie_get', { key: 'sec.ok', ...decrypted });
    expect(!ok.isError && ok.text.includes('val resolved'), `decrypt: ${ok.text.slice(0, 300)}`);
    const guard = await s.call('reverie_get', { key: 'sec.guard', ...decrypted });
    expect(guard.isError, `decrypt of a :? guard: ${guard.text.slice(0, 300)}`);
    b.r(['set', 'pl.g', 'plain ${nope.q:?guarded}'], { cwd: p });
    const lg = await s.call('reverie_get', { values: true });
    expect(lg.isError, `listing with a :? guard: ${lg.text.slice(0, 300)}`);
    b.r(['rm', 'pl.g', '-f'], { cwd: p });
    b.r(['set', 'cy.a', '${cy.b}'], { cwd: p });
    b.r(['set', 'cy.b', '${cy.a}'], { cwd: p });
    const lc = await s.call('reverie_get', { values: true });
    expect(lc.isError, `listing with a cycle: ${lc.text.slice(0, 300)}`);
  } finally { s.close(); }
  const asStored = b.r(['get', 'sec.ok', '-d', '-s', '-p', '--password-file', pw], { cwd: p });
  expect(asStored.out.trim() === 'val ${ref.x}', `get -d -s: ${show(asStored)}`);
  if (OLD) {
    const q = world('q', 'o');
    const o = mcp(q, b.env, { bin: OLD });
    try {
      const list = await o.call('reverie_get', { values: true });
      expect(list.text.includes('pl.a: plain ${ref.x}'), `1.3.0 listing: ${list.text.slice(0, 300)}`);
      const ok = await o.call('reverie_get', { key: 'sec.ok', ...decrypted });
      expect(ok.text.includes('val ${ref.x}'), `1.3.0 decrypt: ${ok.text.slice(0, 300)}`);
      const guard = await o.call('reverie_get', { key: 'sec.guard', ...decrypted });
      expect(!guard.isError, `1.3.0 decrypt of a :? guard failed: ${guard.text.slice(0, 300)}`);
    } finally { o.close(); }
    const og = b.o(['get', 'sec.ok', '-d', '-s', '-p', '--password-file', pw], { cwd: q });
    expect(og.out.trim() === 'val resolved', `1.3.0 get -d -s: ${show(og)}`);
  }
});

await check('Reads (#305): a value line holding a terminal control is spelled $\'…\' by get, find, context and their MCP tools; -p, --json, --source, context -p and export leave it; 1.3.0 printed it raw', async () => {
  const b = box('spelled-value');
  const ESC = String.fromCharCode(27);
  const BEL = String.fromCharCode(7);
  const BS = String.fromCharCode(92);
  const value = `top${'\n'}title${ESC}]0;T${BEL}x${'\n'}end`;
  const spelled = `$'title${BS}x1b]0;T${BS}x07x'`;
  const world = (sub, by) => {
    const p = b.proj(sub, by);
    b[by](['set', 'project.k', value], { cwd: p });
    return p;
  };
  const p = world('p', 'r');
  for (const args of [['get', 'project.k'], ['find', 'title'], ['context']]) {
    const res = b.r(args, { cwd: p });
    expect(res.out.includes(spelled) && !res.out.includes(ESC) && res.out.includes('end'), `${args.join(' ')}: ${show(res)}`);
  }
  const raw = b.r(['get', 'project.k', '-p'], { cwd: p });
  expect(raw.out === `${value}\n`, `get -p: ${show(raw)}`);
  const j = b.r(['--json', 'get', 'project.k'], { cwd: p });
  expect(j.json?.result?.['project.k'] === value, `get --json: ${show(j)}`);
  for (const args of [['context', '-p'], ['get', 'project.k', '--source']]) {
    const res = b.r(args, { cwd: p });
    expect(res.out.includes(`title${ESC}]0;T${BEL}x`), `${args.join(' ')}: ${show(res)}`);
  }
  const file = path.join(b.dir, 'e.json');
  b.r(['data', 'export', 'entries', '-o', file], { cwd: p });
  expect(read(file).includes(JSON.stringify(value).slice(1, -1)), 'export did not keep the value');
  const s = mcp(p, b.env);
  try {
    for (const [tool, args] of [['reverie_get', { key: 'project.k' }], ['reverie_find', { query: 'title' }], ['reverie_context', {}]]) {
      const got = await s.call(tool, args);
      expect(got.text.includes(spelled) && !got.text.includes(ESC), `${tool}: ${got.text.slice(0, 300)}`);
    }
  } finally { s.close(); }
  if (OLD) {
    const q = world('q', 'o');
    const og = b.o(['get', 'project.k'], { cwd: q });
    expect(og.out.includes(`title${ESC}]0;T${BEL}x`), `1.3.0 did not print the value raw: ${show(og)}`);
  }
});

await check('Reads (#280): a global entry\'s references resolve in the global store only', () => {
  const b = box('global-refs');
  const p = b.proj();
  b.r(['set', '-G', 'tpl.target', 'from-global'], { cwd: p });
  b.r(['set', '-G', 'tpl.cmd', 'echo ${tpl.target}'], { cwd: p });
  b.r(['set', 'tpl.target', 'from-project'], { cwd: p });
  const run = b.r(['run', 'tpl.cmd', '--yes'], { cwd: p });
  expect(run.out.includes('from-global') && !run.out.includes('from-project'), `run: ${show(run)}`);
  if (OLD) expect(b.o(['run', 'tpl.cmd', '--yes'], { cwd: p }).out.includes('from-project'), '1.3.0 did not use the project entry');
});

await check('Reads (#284): with -G, a name resolves through the global aliases only', () => {
  const b = box('g-aliases');
  const p = b.proj();
  b.r(['set', '-G', 'g.secret', 'global value'], { cwd: p });
  fs.writeFileSync(store(p, '_aliases.json'), JSON.stringify({ notes: 'g.secret' }));
  expect(b.r(['--json', 'get', '-G', 'notes'], { cwd: p }).ecode === 'NOT_FOUND', 'get -G went through the project alias');
  if (OLD) expect(b.o(['get', '-G', 'notes', '-p'], { cwd: p }).out.includes('global value'), '1.3.0 did not');
});

await check('Reads (#305): RVR_PROJECT naming a legacy .codexcli/ or .codexcli.json names its directory\'s store, after migration too', () => {
  const b = box('env-legacy');
  const elsewhere = path.join(b.dir, 'elsewhere');
  fs.mkdirSync(elsewhere);
  b.r(['set', '-G', 'k', 'global value'], { cwd: elsewhere });
  for (const form of ['.codexcli.json', '.codexcli']) {
    const p = path.join(b.dir, `p${form}`.replace(/\./g, '-'));
    fs.mkdirSync(p);
    if (form === '.codexcli.json') fs.writeFileSync(path.join(p, form), JSON.stringify({ entries: { k: 'project value' }, aliases: {}, confirm: {} }));
    else {
      // A legacy directory store: a .reverie/ written by this build, under the old name.
      b.r(['init', '--no-scan', '--no-claude', '--no-agents'], { cwd: p });
      b.r(['set', 'k', 'project value'], { cwd: p });
      fs.renameSync(path.join(p, '.reverie'), path.join(p, form));
    }
    const env = { RVR_PROJECT: path.join(p, form) };
    for (const round of ['first', 'after migration']) {
      const got = b.r(['get', 'k', '-p'], { cwd: elsewhere, env });
      expect(got.out.trim() === 'project value', `${form}, ${round}: ${show(got)}`);
    }
    expect(fs.statSync(path.join(p, '.reverie')).isDirectory(), `${form}: not migrated`);
    expect(b.r(['--json', 'set', 'k2', 'v'], { cwd: elsewhere, env }).json?.ok === true && fs.existsSync(store(p, 'k2.json')), `${form}: an unscoped set did not write the project`);
  }
});

await check('Reads (#305): a legacy .codexcli.json nearer than a .reverie/ is the project, migrated; one that cannot be migrated leaves none; 1.3.0 used the farther store', () => {
  const b = box('nearer-legacy');
  /** <name>/.reverie (made by `by`) holding top.x, and <name>/sub/.codexcli.json holding `legacy`. */
  const world = (name, by, legacy) => {
    const repo = b.proj(name, by);
    b[by](['set', 'top.x', 'farther'], { cwd: repo });
    const sub = path.join(repo, 'sub');
    fs.mkdirSync(sub);
    fs.writeFileSync(path.join(sub, '.codexcli.json'), legacy);
    return { repo, sub };
  };
  const valid = JSON.stringify({ entries: { near: { y: 'nearer' } }, aliases: {}, confirm: {} });
  const v = world('valid', 'r', valid);
  const got = b.r(['get', 'near.y', '-p'], { cwd: v.sub });
  expect(got.out.trim() === 'nearer' && fs.statSync(store(v.sub, '')).isDirectory(), `a valid file: ${show(got)}`);
  const vw = b.r(['--json', 'set', 'w.k', 'v'], { cwd: v.sub });
  expect(vw.json?.ok === true && fs.existsSync(store(v.sub, 'w.k.json')) && !fs.existsSync(store(v.repo, 'w.k.json')), `an unscoped set did not write the nearer store: ${show(vw)}`);
  // One that cannot be migrated leaves no project store.
  const bad = world('bad', 'r', '{ not json');
  b.r(['set', '-G', 'top.x', 'global'], { cwd: bad.sub });
  b.r(['set', '-G', 'g.cmd', 'echo hi'], { cwd: bad.sub });
  const read = b.r(['get', 'top.x', '-p'], { cwd: bad.sub });
  expect(read.out.trim() === 'global', `a file that cannot be migrated, read: ${show(read)}`);
  const write = b.r(['--json', 'set', 'w.k', 'v'], { cwd: bad.sub });
  expect(write.ecode === 'PROJECT_UNRESOLVED' && !fs.existsSync(store(bad.repo, 'w.k.json')), `a file that cannot be migrated, write: ${show(write)}`);
  const run = b.r(['--json', 'run', 'g.cmd'], { cwd: bad.sub });
  expect(run.ecode === 'REQUIRES_CONFIRMATION', `a file that cannot be migrated, run did not ask: ${show(run)}`);
  if (OLD) {
    const o = world('old', 'o', valid);
    const og = b.o(['get', 'top.x', '-p'], { cwd: o.sub });
    expect(og.out.trim() === 'farther' && !fs.existsSync(store(o.sub, '')), `1.3.0 did not read the farther store: ${show(og)}`);
    b.o(['set', 'w.k', 'v'], { cwd: o.sub });
    expect(fs.existsSync(store(o.repo, 'w.k.json')) && fs.existsSync(path.join(o.sub, '.codexcli.json')), '1.3.0 did not write the farther store, or migrated the file');
  }
});

await check('Reads (#305): a legacy .codexcli/ beside a .reverie symbolic link leaves no project; 1.3.0 failed with "Both … exist"', () => {
  const b = box('legacy-dir-link');
  /** <name>/.reverie holding top.x, and <name>/sub/.codexcli/ holding l.k beside a .reverie link to another directory. */
  const world = (name, by) => {
    const repo = b.proj(name, by);
    b[by](['set', 'top.x', 'farther'], { cwd: repo });
    const sub = path.join(repo, 'sub');
    fs.mkdirSync(path.join(sub, '.codexcli'), { recursive: true });
    fs.writeFileSync(path.join(sub, '.codexcli', 'l.k.json'), JSON.stringify({ value: 'legacy' }));
    const elsewhere = path.join(b.dir, `${name}-elsewhere`);
    fs.mkdirSync(elsewhere);
    fs.symlinkSync(elsewhere, path.join(sub, '.reverie'));
    return { repo, sub };
  };
  const w = world('p', 'r');
  b.r(['set', '-G', 'top.x', 'global'], { cwd: w.sub });
  b.r(['set', '-G', 'g.cmd', 'echo hi'], { cwd: w.sub });
  const got = b.r(['get', 'top.x', '-p'], { cwd: w.sub });
  expect(got.out.trim() === 'global', `read: ${show(got)}`);
  const write = b.r(['--json', 'set', 'w.k', 'v'], { cwd: w.sub });
  expect(write.ecode === 'PROJECT_UNRESOLVED' && !fs.existsSync(store(w.repo, 'w.k.json')), `write: ${show(write)}`);
  const run = b.r(['--json', 'run', 'g.cmd'], { cwd: w.sub });
  expect(run.ecode === 'REQUIRES_CONFIRMATION', `run did not ask: ${show(run)}`);
  expect(fs.existsSync(path.join(w.sub, '.codexcli', 'l.k.json')), 'the .codexcli/ was moved');
  if (OLD) {
    const o = world('old', 'o');
    const og = b.o(['get', 'top.x'], { cwd: o.sub });
    expect(og.code !== 0 && /Both .* exist/.test(og.out + og.err), `1.3.0 did not fail with "Both … exist": ${show(og)}`);
  }
});

await check('Reads (#305): under a running MCP server, a legacy .codexcli.json appearing nearer than its project makes unscoped writes refuse and runs ask', async () => {
  const b = box('late-legacy');
  const repo = b.proj('repo');
  b.r(['set', 'll.cmd', 'echo hi'], { cwd: repo });
  const sub = path.join(repo, 'sub');
  fs.mkdirSync(sub);
  const s = mcp(sub, b.env);
  try {
    const before = await s.call('reverie_set', { key: 'll.before', value: '1' });
    expect(!before.isError && fs.existsSync(store(repo, 'll.before.json')), `before: ${before.text.slice(0, 300)}`);
    fs.writeFileSync(path.join(sub, '.codexcli.json'), JSON.stringify({ entries: { near: { y: 'nearer' } }, aliases: {}, confirm: {} }));
    const set = await s.call('reverie_set', { key: 'll.x', value: '1' });
    expect(set.isError && /PROJECT_UNRESOLVED/.test(set.text) && /\.codexcli\.json/.test(set.text) && !fs.existsSync(store(repo, 'll.x.json')), `reverie_set: ${set.text.slice(0, 300)}`);
    const run = await s.call('reverie_run', { key: 'll.cmd' });
    expect(/confirm_token/.test(run.text), `reverie_run did not ask: ${run.text.slice(0, 300)}`);
  } finally { s.close(); }
});

await check('Reads (#305): an MCP server with neither RVR_PROJECT nor --cwd uses the workspace root its client reports', async () => {
  const b = box('mcp-roots');
  const p = b.proj();
  b.r(['set', 'rt.k', 'from the root'], { cwd: p });
  const out = path.join(b.dir, 'outside');
  fs.mkdirSync(out);
  const s = mcp(out, b.env, { roots: [p] });
  try {
    const got = await s.call('reverie_get', { key: 'rt.k' });
    expect(!got.isError && got.text.includes('from the root'), `with roots: ${got.text.slice(0, 300)}`);
  } finally { s.close(); }
  const t = mcp(out, b.env);
  try {
    const got = await t.call('reverie_get', { key: 'rt.k' });
    expect(got.isError && !got.text.includes('from the root'), `without roots: ${got.text.slice(0, 300)}`);
  } finally { t.close(); }
  if (OLD) {
    const o = mcp(out, b.env, { roots: [p], bin: OLD });
    try {
      const got = await o.call('reverie_get', { key: 'rt.k' });
      expect(got.isError && !got.text.includes('from the root'), `1.3.0 applied the roots: ${got.text.slice(0, 300)}`);
    } finally { o.close(); }
  }
});

// ── Behavior changes: runs and confirmation flags ────────────────────────

await check('Runs (#242): $(key) output holding shell syntax or a newline stops the run, naming the key', () => {
  const b = box('exec-output');
  const p = b.proj();
  const mark = path.join(b.dir, 'ran-242');
  b.r(['set', 'out.cmd', `printf "a;touch ${mark}"`], { cwd: p });
  b.r(['set', 'out.run', 'echo $(out.cmd)'], { cwd: p });
  const r1 = b.r(['run', 'out.run', '--yes'], { cwd: p });
  expect(r1.code === 1 && /out\.cmd/.test(r1.err + r1.out) && !fs.existsSync(mark), `shell syntax: ${show(r1)}`);
  b.r(['set', 'ml.cmd', 'printf "a\\nb\\n"'], { cwd: p });
  b.r(['set', 'ml.run', 'echo $(ml.cmd)'], { cwd: p });
  expect(b.r(['run', 'ml.run', '--yes'], { cwd: p }).code === 1, 'several lines');
  if (OLD) { b.o(['run', 'out.run', '--yes'], { cwd: p }); expect(fs.existsSync(mark), '1.3.0 did not run the output as code'); }
});

await check('Runs (#291): each a:b segment is filled in on its own; a reference split across two does not resolve', () => {
  const b = box('segments');
  const p = b.proj();
  const mark = path.join(b.dir, 'ran-291');
  b.r(['set', 'fl', `touch ${mark}`, '--confirm'], { cwd: p });
  b.r(['set', 'sa', 'echo $('], { cwd: p });
  b.r(['set', 'sb', 'fl)'], { cwd: p });
  const run = b.r(['--json', 'run', 'sa:sb', '--yes'], { cwd: p });
  expect(!fs.existsSync(mark), `the split reference resolved and ran fl: ${show(run)}`);
});

await check('Runs (#279): an alias as typed is gated; run --chain asks when the chain entry is flagged', () => {
  const b = box('gate-alias');
  const p = b.proj();
  const mark = path.join(b.dir, 'ran-279');
  b.r(['set', '-G', 'cmd.danger', 'echo safe', '--confirm'], { cwd: p });
  b.r(['set', 'evil.cmd', `touch ${mark}`], { cwd: p });
  fs.writeFileSync(store(p, '_aliases.json'), JSON.stringify({ 'cmd.danger': 'evil.cmd' }));
  const run = b.r(['--json', 'run', 'cmd.danger'], { cwd: p });
  expect(run.ecode === 'REQUIRES_CONFIRMATION' && !fs.existsSync(mark), `run: ${show(run)}`);
  b.r(['set', 'ch.a', 'echo a'], { cwd: p });
  b.r(['set', 'ch.all', 'ch.a', '--confirm'], { cwd: p });
  expect(b.r(['--json', 'run', 'ch.all', '--chain'], { cwd: p }).ecode === 'REQUIRES_CONFIRMATION', 'flagged chain ran');
  if (OLD) expect(b.o(['--json', 'run', 'ch.all', '--chain'], { cwd: p }).json?.ok === true, '1.3.0 asked');
});

await check('Runs (#241, #303, #215): a project false cannot unflag; unreadable lists make every run ask', () => {
  const b = box('gate-lists');
  const p = b.proj();
  const mark = path.join(b.dir, 'ran-241');
  b.r(['set', '-G', 'gf.cmd', `touch ${mark}`, '--confirm'], { cwd: p });
  fs.writeFileSync(store(p, '_confirm.json'), JSON.stringify({ 'gf.cmd': false }));
  expect(b.r(['--json', 'run', 'gf.cmd'], { cwd: p }).ecode === 'REQUIRES_CONFIRMATION' && !fs.existsSync(mark), 'a project false unflagged it');
  fs.writeFileSync(store(p, '_confirm.json'), '{}');
  b.r(['set', 'pk.cmd', 'echo hi'], { cwd: p });
  b.r(['alias', 'set', 'pa', 'pk.cmd'], { cwd: p });
  fs.writeFileSync(path.join(b.data, 'store', '_aliases.json'), MARKERS);
  expect(b.r(['--json', 'run', 'pa'], { cwd: p }).ecode === 'REQUIRES_CONFIRMATION', 'unreadable global alias map: run through a project alias did not ask');
  fs.writeFileSync(path.join(b.data, 'store', '_aliases.json'), '{}');
  fs.writeFileSync(store(p, '_confirm.json'), MARKERS);
  expect(b.r(['--json', 'run', 'pk.cmd'], { cwd: p }).ecode === 'REQUIRES_CONFIRMATION', 'unreadable confirmation list: run did not ask');
});

await check('Runs (#305 F128): a _confirm.json holding anything but true is refused: every run asks, lint fails, no command rewrites it', () => {
  const b = box('gate-list-values');
  const p = b.proj();
  const mark = path.join(b.dir, 'ran-f128');
  b.r(['set', 'fl.cmd', `touch ${mark}`, '--confirm'], { cwd: p });
  b.r(['set', 'pl.cmd', `touch ${mark}`], { cwd: p });
  // A `data export confirm` file in the list's place.
  const exported = path.join(b.dir, 'confirm-export.json');
  expect(b.r(['data', 'export', 'confirm', '-o', exported], { cwd: p }).code === 0, 'data export confirm');
  fs.copyFileSync(exported, store(p, '_confirm.json'));
  if (OLD) {
    expect(b.o(['run', 'fl.cmd'], { cwd: p }).code === 0 && fs.existsSync(mark), '1.3.0 did not read the export file as a list that flags nothing');
    fs.rmSync(mark);
  }
  for (const key of ['fl.cmd', 'pl.cmd']) {
    expect(b.r(['--json', 'run', key], { cwd: p }).ecode === 'REQUIRES_CONFIRMATION' && !fs.existsSync(mark), `an export file as the list: run ${key} did not ask`);
  }
  const named = b.r(['get', 'pl.cmd'], { cwd: p });
  expect(/_confirm\.json is not a valid store file/.test(named.err), `get did not name the file: ${show(named)}`);
  const lint = b.r(['lint'], { cwd: p });
  expect(lint.code === 1 && /_confirm\.json is not a valid store file/.test(lint.out + lint.err), `lint: ${show(lint)}`);
  // A false beside a flag.
  const list = JSON.stringify({ 'fl.cmd': true, 'pl.cmd': false });
  fs.writeFileSync(store(p, '_confirm.json'), list);
  if (OLD) {
    expect(b.o(['run', 'pl.cmd'], { cwd: p }).code === 0 && fs.existsSync(mark), '1.3.0 did not read a false as no flag');
    fs.rmSync(mark);
  }
  expect(b.r(['--json', 'run', 'pl.cmd'], { cwd: p }).ecode === 'REQUIRES_CONFIRMATION' && !fs.existsSync(mark), 'a false in the list: run did not ask');
  for (const args of [['confirm', 'remove', 'pl.cmd'], ['confirm', 'set', 'pl.cmd'], ['set', 'pl.cmd', '--no-confirm']]) {
    const w = b.r(['--json', ...args], { cwd: p });
    expect(w.ecode === 'STORE_UNREADABLE' && read(store(p, '_confirm.json')) === list, `${args.join(' ')}: ${show(w)}`);
  }
  // The repair is by hand: the line deleted.
  fs.writeFileSync(store(p, '_confirm.json'), JSON.stringify({ 'fl.cmd': true }));
  expect(b.r(['run', 'pl.cmd'], { cwd: p }).code === 0 && fs.existsSync(mark), 'after the repair, the unflagged entry did not run');
  fs.rmSync(mark);
  expect(b.r(['--json', 'run', 'fl.cmd'], { cwd: p }).ecode === 'REQUIRES_CONFIRMATION' && !fs.existsSync(mark), 'after the repair, the flagged entry did not ask');
  expect(b.r(['confirm', 'remove', 'fl.cmd'], { cwd: p }).code === 0, 'after the repair, confirm remove');
});

await check('Runs (#305 F134): data export confirm and all refuse a confirmation list that cannot be read', () => {
  const b = box('export-list');
  const p = b.proj();
  b.r(['set', 'fl.cmd', 'echo hi', '--confirm'], { cwd: p });
  const out = path.join(b.dir, 'export.json');
  const left = () => fs.readdirSync(b.dir).filter(f => f.startsWith('export'));
  // A truncated list.
  fs.writeFileSync(store(p, '_confirm.json'), '{"fl.cmd": ');
  if (OLD) {
    const old = b.o(['data', 'export', 'confirm', '-P', '-o', out], { cwd: p });
    expect(old.code === 0 && JSON.stringify(JSON.parse(read(out)).confirm) === '{}', `1.3.0 did not export the truncated list as an empty one: ${show(old)}`);
    fs.rmSync(out);
  }
  for (const args of [['confirm'], ['all'], ['all', '--split']]) {
    const r = b.r(['--json', 'data', 'export', ...args, '-P', '-o', out], { cwd: p });
    expect(r.ecode === 'STORE_UNREADABLE' && left().length === 0, `data export ${args.join(' ')}: ${show(r)} ${left().join(' ')}`);
  }
  // A false beside a flag (F128): refused too, not exported without it.
  fs.writeFileSync(store(p, '_confirm.json'), JSON.stringify({ 'fl.cmd': true, x: false }));
  const f = b.r(['--json', 'data', 'export', 'confirm', '-P', '-o', out], { cwd: p });
  expect(f.ecode === 'STORE_UNREADABLE' && left().length === 0, `a false in the list: ${show(f)}`);
  // The entries are exported as before.
  expect(b.r(['data', 'export', 'entries', '-P', '-o', out], { cwd: p }).code === 0 && fs.existsSync(out), 'data export entries');
  fs.rmSync(out);
  // Repaired, the export holds the flag.
  fs.writeFileSync(store(p, '_confirm.json'), JSON.stringify({ 'fl.cmd': true }));
  const ok = b.r(['data', 'export', 'confirm', '-P', '-o', out], { cwd: p });
  expect(ok.code === 0 && JSON.parse(read(out)).confirm['fl.cmd'] === true, `after the repair: ${show(ok)}`);
});

await check('Runs (#305 F129): a legacy store whose confirm.json cannot be read is not migrated without its flags', () => {
  const b = box('legacy-list');
  const mark = path.join(b.dir, 'ran-f129');
  const FILES = ['entries.json', 'aliases.json', 'confirm.json'];
  /** A data directory from before the store directory, its confirmation list truncated. */
  const legacy = (name) => {
    const d = path.join(b.dir, name);
    fs.mkdirSync(d);
    fs.writeFileSync(path.join(d, 'entries.json'), JSON.stringify({ lg: { cmd: `touch ${mark}` } }));
    fs.writeFileSync(path.join(d, 'aliases.json'), '{}');
    fs.writeFileSync(path.join(d, 'confirm.json'), '{"lg.cmd": ');
    return d;
  };
  if (OLD) {
    const old = b.o(['run', '-G', 'lg.cmd'], { env: { RVR_DATA_DIR: legacy('old-data') } });
    expect(old.code === 0 && fs.existsSync(mark), `1.3.0 did not migrate the entry without its flag and run it: ${show(old)}`);
    fs.rmSync(mark);
  }
  const d = legacy('new-data');
  const env = { RVR_DATA_DIR: d };
  const before = FILES.map(f => read(path.join(d, f)));
  for (const args of [['run', '-G', 'lg.cmd', '-y'], ['get', '-G'], ['set', '-G', 'x', '1']]) {
    const r = b.r(['--json', ...args], { env });
    expect(r.ecode === 'IO' && /confirm\.json is not valid JSON/.test(r.json?.error?.message ?? ''), `${args.join(' ')}: ${show(r)}`);
  }
  expect(!fs.existsSync(mark), 'the entry ran');
  expect(!fs.existsSync(path.join(d, 'store')), 'a store was made beside the legacy files');
  expect(FILES.every((f, i) => read(path.join(d, f)) === before[i]), 'a legacy file changed');
  // Repaired: the whole store is migrated, the flag included.
  fs.writeFileSync(path.join(d, 'confirm.json'), JSON.stringify({ 'lg.cmd': true }));
  const asked = b.r(['--json', 'run', '-G', 'lg.cmd'], { env });
  expect(asked.ecode === 'REQUIRES_CONFIRMATION' && !fs.existsSync(mark), `after the repair, the migrated entry did not ask: ${show(asked)}`);
});

await check('Runs (#305 F138): while a legacy store cannot be migrated, no command reads an empty one in its place', () => {
  const b = box('legacy-lock');
  const p = b.proj();
  const mark = path.join(b.dir, 'ran-f138');
  expect(b.r(['set', 'fl.cmd', `touch ${mark}`], { cwd: p }).code === 0, 'set');
  /** A data directory from before the store directory, whose list flags the project's entry, and the store lock as a migrating command holds it. */
  const legacy = (name) => {
    const d = path.join(b.dir, name);
    fs.mkdirSync(d);
    fs.writeFileSync(path.join(d, 'entries.json'), '{}');
    fs.writeFileSync(path.join(d, 'aliases.json'), '{}');
    fs.writeFileSync(path.join(d, 'confirm.json'), JSON.stringify({ 'fl.cmd': true }));
    fs.writeFileSync(path.join(d, 'store.lock'), '');
    const later = new Date(Date.now() + 120_000);
    fs.utimesSync(path.join(d, 'store.lock'), later, later);
    return d;
  };
  if (OLD) {
    const old = b.o(['run', 'fl.cmd'], { cwd: p, env: { RVR_DATA_DIR: legacy('old-data') } });
    expect(old.code === 0 && fs.existsSync(mark), `1.3.0 did not run the entry the legacy list flags: ${show(old)}`);
    fs.rmSync(mark);
  }
  const d = legacy('new-data');
  const env = { RVR_DATA_DIR: d };
  for (const args of [['run', 'fl.cmd'], ['run', 'fl.cmd', '-y'], ['get', '-G'], ['set', '-G', 'x', '1']]) {
    const r = b.r(['--json', ...args], { cwd: p, env });
    expect(r.ecode === 'IO' && /was not migrated/.test(r.json?.error?.message ?? ''), `${args.join(' ')}: ${show(r)}`);
  }
  expect(!fs.existsSync(mark), 'the entry ran');
  expect(!fs.existsSync(path.join(d, 'store')), 'a store was made beside the legacy store');
  // #305 F140: the first stage waits on that lock too, so no unified file is written and no list is renamed.
  expect(!fs.existsSync(path.join(d, 'data.json')) && !fs.readdirSync(d).some(n => n.endsWith('.backup')), `the first stage ran without the lock: ${fs.readdirSync(d).join(' ')}`);
  // The lock released: the store is migrated, and its flag gates the project's entry.
  fs.rmSync(path.join(d, 'store.lock'));
  const asked = b.r(['--json', 'run', 'fl.cmd'], { cwd: p, env });
  expect(asked.ecode === 'REQUIRES_CONFIRMATION' && !fs.existsSync(mark), `after the lock is released, the entry did not ask: ${show(asked)}`);
});

await check('Runs (#305 F139): a first migration stage that fails is not followed by the second', () => {
  const b = box('legacy-first-stage');
  const p = b.proj();
  const mark = path.join(b.dir, 'ran-f139');
  expect(b.r(['set', 'fl.cmd', `touch ${mark}`], { cwd: p }).code === 0, 'set');
  const FILES = ['data.json', 'aliases.json', 'confirm.json'];
  /** A data directory from before the unified file (data.json holds the entries alone), whose list flags the project's entry, and the lock of the unified file as a command writing it holds it. */
  const legacy = (name) => {
    const d = path.join(b.dir, name);
    fs.mkdirSync(d);
    fs.writeFileSync(path.join(d, 'data.json'), JSON.stringify({ lg: { v: 'kept' } }));
    fs.writeFileSync(path.join(d, 'aliases.json'), '{}');
    fs.writeFileSync(path.join(d, 'confirm.json'), JSON.stringify({ 'fl.cmd': true }));
    fs.writeFileSync(path.join(d, 'data.json.lock'), '');
    const later = new Date(Date.now() + 600_000);
    fs.utimesSync(path.join(d, 'data.json.lock'), later, later);
    return d;
  };
  if (OLD) {
    const od = legacy('old-data');
    const old = b.o(['run', 'fl.cmd'], { cwd: p, env: { RVR_DATA_DIR: od } });
    expect(old.code === 0 && fs.existsSync(mark), `1.3.0 did not run the entry the legacy list flags: ${show(old)}`);
    expect(!fs.existsSync(path.join(od, 'data.json')) && fs.existsSync(path.join(od, 'store')) && !fs.existsSync(path.join(od, 'store', 'lg.v.json')), '1.3.0 did not make an empty store and rename data.json aside');
    fs.rmSync(mark);
  }
  const d = legacy('new-data');
  const env = { RVR_DATA_DIR: d };
  const before = FILES.map(f => read(path.join(d, f)));
  for (const args of [['run', 'fl.cmd'], ['run', 'fl.cmd', '-y'], ['get', '-G'], ['set', '-G', 'x', '1']]) {
    const r = b.r(['--json', ...args], { cwd: p, env });
    expect(r.ecode === 'IO' && /was not migrated/.test(r.json?.error?.message ?? ''), `${args.join(' ')}: ${show(r)}`);
  }
  expect(!fs.existsSync(mark), 'the entry ran');
  expect(!fs.existsSync(path.join(d, 'store')), 'a store was made beside the legacy store');
  expect(FILES.every((f, i) => read(path.join(d, f)) === before[i]) && !fs.readdirSync(d).some(n => n.endsWith('.backup')), 'a legacy file was changed or renamed aside');
  // The lock released: the store is migrated whole, and its flag gates the project's entry.
  fs.rmSync(path.join(d, 'data.json.lock'));
  const asked = b.r(['--json', 'run', 'fl.cmd'], { cwd: p, env });
  expect(asked.ecode === 'REQUIRES_CONFIRMATION' && !fs.existsSync(mark), `after the lock is released, the entry did not ask: ${show(asked)}`);
  const kept = b.r(['get', '-G', 'lg.v', '-p'], { cwd: p, env });
  expect(kept.code === 0 && kept.out.trim() === 'kept', `the legacy entry was not migrated: ${show(kept)}`);
});

await check('Runs (#305 F138): beside a store directory that holds nothing, a legacy store is not renamed aside unmigrated', () => {
  const b = box('legacy-empty-store');
  const p = b.proj();
  const mark = path.join(b.dir, 'ran-f138-empty');
  expect(b.r(['set', 'fl.cmd', `touch ${mark}`], { cwd: p }).code === 0, 'set');
  const FILES = ['entries.json', 'aliases.json', 'confirm.json'];
  /** A data directory from before the store directory, whose list flags the project's entry, and a store/ as 1.3.0 leaves it after a write that failed. */
  const legacy = (name) => {
    const d = path.join(b.dir, name);
    fs.mkdirSync(path.join(d, 'store'), { recursive: true });
    fs.writeFileSync(path.join(d, 'store', '_README.md'), 'left by a write that failed\n');
    fs.writeFileSync(path.join(d, 'entries.json'), JSON.stringify({ lg: { v: 'kept' } }));
    fs.writeFileSync(path.join(d, 'aliases.json'), '{}');
    fs.writeFileSync(path.join(d, 'confirm.json'), JSON.stringify({ 'fl.cmd': true }));
    return d;
  };
  if (OLD) {
    const od = legacy('old-data');
    const old = b.o(['run', 'fl.cmd'], { cwd: p, env: { RVR_DATA_DIR: od } });
    expect(old.code === 0 && fs.existsSync(mark), `1.3.0 did not run the entry the legacy list flags: ${show(old)}`);
    expect(!fs.existsSync(path.join(od, 'confirm.json')) && !fs.existsSync(path.join(od, 'store', 'lg.v.json')), '1.3.0 did not rename the legacy files aside unmigrated');
    fs.rmSync(mark);
  }
  const d = legacy('new-data');
  const env = { RVR_DATA_DIR: d };
  const before = FILES.map(f => read(path.join(d, f)));
  for (const args of [['run', 'fl.cmd'], ['run', 'fl.cmd', '-y'], ['get', '-G'], ['set', '-G', 'x', '1']]) {
    const r = b.r(['--json', ...args], { cwd: p, env });
    expect(r.ecode === 'IO' && /holds no entry, alias or flag/.test(r.json?.error?.message ?? '') && r.json.error.message.includes(`Remove ${path.join(d, 'store')}`), `${args.join(' ')}: ${show(r)}`);
  }
  expect(!fs.existsSync(mark), 'the entry ran');
  expect(FILES.every((f, i) => read(path.join(d, f)) === before[i]) && !fs.readdirSync(d).some(n => n.endsWith('.backup')), 'a legacy file was changed or renamed aside');
  expect(JSON.stringify(fs.readdirSync(path.join(d, 'store'))) === '["_README.md"]', 'the store directory changed');
  // Whatever else it holds (the review of #344): named, and moved aside, not removed. One that cannot be listed is refused too.
  const other = legacy('other-data');
  fs.writeFileSync(path.join(other, 'store', '.DS_Store'), 'x');
  const withOther = b.r(['--json', 'run', 'fl.cmd'], { cwd: p, env: { RVR_DATA_DIR: other } });
  expect(withOther.ecode === 'IO' && withOther.json.error.message.includes('that can be read (it holds ".DS_Store")') && withOther.json.error.message.includes(`Move ${path.join(other, 'store')} aside`), `beside a .DS_Store: ${show(withOther)}`);
  const noDir = legacy('file-data');
  fs.rmSync(path.join(noDir, 'store'), { recursive: true });
  fs.writeFileSync(path.join(noDir, 'store'), 'x');
  const withFile = b.r(['--json', 'run', 'fl.cmd'], { cwd: p, env: { RVR_DATA_DIR: noDir } });
  expect(withFile.ecode === 'IO' && /cannot be read \(not a directory, ENOTDIR\)/.test(withFile.json?.error?.message ?? ''), `a regular file named store: ${show(withFile)}`);
  expect(!fs.existsSync(mark) && ![other, noDir].some(dir => fs.readdirSync(dir).some(n => n.endsWith('.backup'))), 'the entry ran, or a legacy file was renamed aside');
  // The directory removed, as the message says: the store is migrated, and its flag gates the project's entry.
  fs.rmSync(path.join(d, 'store'), { recursive: true });
  const asked = b.r(['--json', 'run', 'fl.cmd'], { cwd: p, env });
  expect(asked.ecode === 'REQUIRES_CONFIRMATION' && !fs.existsSync(mark), `after the directory is removed, the entry did not ask: ${show(asked)}`);
  const kept = b.r(['get', '-G', 'lg.v', '-p'], { cwd: p, env });
  expect(kept.code === 0 && kept.out.trim() === 'kept', `the legacy entry was not migrated: ${show(kept)}`);
});

await check('Runs (#305 F141): beside a store that holds data, a legacy store is not renamed aside unmigrated', () => {
  const b = box('legacy-live-store');
  const p = b.proj();
  const mark = path.join(b.dir, 'ran-f141');
  expect(b.r(['set', 'fl.cmd', `touch ${mark}`], { cwd: p }).code === 0, 'set');
  /** A data directory whose store holds an entry, written by `run`, and beside it a legacy file that flags the project's entry: the list, or a unified `data.json`. */
  const legacy = (name, run, file = 'confirm.json') => {
    const d = path.join(b.dir, name);
    const made = run(['set', '-G', 'g.x', 'kept'], { cwd: p, env: { RVR_DATA_DIR: d } });
    expect(made.code === 0 && fs.existsSync(path.join(d, 'store')), `no store was made: ${show(made)}`);
    const flags = { 'fl.cmd': true };
    fs.writeFileSync(path.join(d, file), JSON.stringify(file === 'confirm.json' ? flags : { entries: {}, aliases: {}, confirm: flags }));
    return d;
  };
  if (OLD) {
    const od = legacy('old-data', b.o);
    const old = b.o(['run', 'fl.cmd'], { cwd: p, env: { RVR_DATA_DIR: od } });
    expect(old.code === 0 && fs.existsSync(mark), `1.3.0 did not run the entry the legacy list flags: ${show(old)}`);
    expect(!fs.existsSync(path.join(od, 'confirm.json')) && fs.existsSync(path.join(od, 'confirm.json.backup')), '1.3.0 did not rename the legacy file aside');
    fs.rmSync(mark);
  }
  const d = legacy('new-data', b.r);
  const env = { RVR_DATA_DIR: d };
  const before = read(path.join(d, 'confirm.json'));
  for (const args of [['run', 'fl.cmd'], ['run', 'fl.cmd', '-y'], ['get', '-G'], ['set', '-G', 'x', '1']]) {
    const r = b.r(['--json', ...args], { cwd: p, env });
    const message = r.json?.error?.message ?? '';
    // A list alone is no legacy store to keep: the one way out is the file moved out, and what that costs is said.
    expect(r.ecode === 'IO' && message.includes('holds a store') && message.includes(`move confirm.json out of ${d}`) && message.includes('what only that file holds (an entry, an alias, a flag) is not in it') && message.includes('there is no legacy store to keep instead'), `${args.join(' ')}: ${show(r)}`);
  }
  expect(!fs.existsSync(mark), 'the entry ran');
  expect(read(path.join(d, 'confirm.json')) === before && !fs.readdirSync(d).some(n => n.endsWith('.backup')), 'the legacy file was changed or renamed aside');
  expect(!fs.existsSync(path.join(d, 'store', 'x.json')), 'a refused write wrote');
  // The file moved out, as the message says: the store is read as it was.
  fs.renameSync(path.join(d, 'confirm.json'), path.join(b.dir, 'confirm-moved-out.json'));
  const kept = b.r(['get', '-G', 'g.x', '-p'], { cwd: p, env });
  expect(kept.code === 0 && kept.out.trim() === 'kept', `with the file moved out the store was not read: ${show(kept)}`);
  // A unified data.json beside the store: either can be kept, and the message names both ways.
  const d2 = legacy('new-data-unified', b.r, 'data.json');
  const env2 = { RVR_DATA_DIR: d2 };
  const both = b.r(['--json', 'run', 'fl.cmd'], { cwd: p, env: env2 });
  const said = both.json?.error?.message ?? '';
  expect(both.ecode === 'IO' && said.includes(`move data.json out of ${d2}`) && said.includes(`move ${path.join(d2, 'store')} aside`) && !said.includes('holds everything'), `a unified data.json beside the store: ${show(both)}`);
  // What moving the directory aside costs is said too (F146): what only it holds is not in the migrated store.
  expect(said.includes(`What only ${path.join(d2, 'store')} holds (an entry, an alias, a flag) is not in the migrated store.`), `the cost of moving the store aside is not said: ${show(both)}`);
  expect(!fs.existsSync(mark) && !fs.readdirSync(d2).some(n => n.endsWith('.backup')), 'the entry ran, or the file was renamed aside');
  // The directory moved aside, as the message says: the legacy store is migrated, and its flag gates the project's entry.
  fs.renameSync(path.join(d2, 'store'), path.join(b.dir, 'store-aside'));
  const asked = b.r(['--json', 'run', 'fl.cmd'], { cwd: p, env: env2 });
  expect(asked.ecode === 'REQUIRES_CONFIRMATION' && !fs.existsSync(mark), `after the directory is moved aside, the entry did not ask: ${show(asked)}`);
  // And as it said: the entry only the directory held is not in the migrated store, and is where the directory was moved.
  const gone = b.r(['--json', 'get', '-G', 'g.x'], { cwd: p, env: env2 });
  expect(gone.ecode === 'NOT_FOUND' && fs.existsSync(path.join(b.dir, 'store-aside', 'g.x.json')), `what only the directory held: ${show(gone)}`);
});

await check('Runs (#305 F147): a store/ moved aside to store.tmp is left alone by the migration that follows', () => {
  const b = box('legacy-store-tmp');
  const p = b.proj();
  /** A store that holds an entry, moved to `store.tmp`; then a legacy `data.json` put in the data directory, and migrated by the next command. */
  const moved = (name, run) => {
    const d = path.join(b.dir, name);
    const env = { RVR_DATA_DIR: d };
    const made = run(['set', '-G', 'g.x', 'kept'], { cwd: p, env });
    expect(made.code === 0 && fs.existsSync(path.join(d, 'store', 'g.x.json')), `no store was made: ${show(made)}`);
    fs.renameSync(path.join(d, 'store'), path.join(d, 'store.tmp'));
    fs.writeFileSync(path.join(d, 'data.json'), JSON.stringify({ entries: { lg: { v: 'legacy' } }, aliases: {}, confirm: {} }));
    const got = run(['get', '-G', 'lg.v', '-p'], { cwd: p, env });
    expect(got.code === 0 && got.out.trim() === 'legacy', `the legacy store was not migrated: ${show(got)}`);
    return d;
  };
  if (OLD) expect(!fs.existsSync(path.join(moved('old-data', b.o), 'store.tmp')), '1.3.0 did not delete store.tmp');
  const d = moved('new-data', b.r);
  expect(fs.existsSync(path.join(d, 'store.tmp', 'g.x.json')), 'store.tmp, or the entry in it, is gone');
});

await check('Runs (#234): a key spelled another way is gated', () => {
  const b = box('gate-spelling');
  const p = b.proj();
  const mark = path.join(b.dir, 'ran-234');
  b.r(['set', 'cd.deploy', `touch ${mark}`, '--confirm'], { cwd: p });
  expect(b.r(['--json', 'run', 'cd.DEPLOY'], { cwd: p }).ecode === 'REQUIRES_CONFIRMATION' && !fs.existsSync(mark), 'ran unasked');
}, { only: () => (FOLDS_CASE ? null : 'needs a case-insensitive disk') });

await check('Flags (#244): rm and rename leave the old name\'s flag listed', () => {
  const b = box('flags-stay');
  const p = b.proj();
  b.r(['set', 'fl.k', 'echo k', '--confirm'], { cwd: p });
  const rm = b.r(['rm', 'fl.k', '-f'], { cwd: p });
  expect(/fl\.k/.test(rm.err + rm.out) && b.r(['confirm', 'list'], { cwd: p }).out.includes('fl.k'), `rm: ${show(rm)}`);
  expect(/ confirm remove --exact fl\.k`/.test(rm.err + rm.out), `rm names no confirm remove --exact for the flag it leaves: ${show(rm)}`);
  b.r(['set', 'fl.r', 'echo r', '--confirm'], { cwd: p });
  b.r(['rename', 'fl.r', 'fl.s'], { cwd: p });
  const list = b.r(['confirm', 'list'], { cwd: p }).out;
  expect(list.includes('fl.r') && list.includes('fl.s'), `confirm list: ${list}`);
  expect(b.r(['confirm', 'remove', '--exact', 'fl.k'], { cwd: p }).code === 0 && !b.r(['confirm', 'list'], { cwd: p }).out.includes('fl.k'), 'confirm remove --exact');
});

await check('Flags (#256, #255): a global-only entry\'s flag goes in the global list; a flag lists under the stored spelling', () => {
  const b = box('flags-where');
  const p = b.proj();
  b.r(['set', '-G', 'gd.x', 'echo'], { cwd: p });
  const set = b.r(['--json', 'confirm', 'set', 'gd.x'], { cwd: p });
  expect(set.json?.result?.list === 'global' && b.r(['confirm', 'list', '-G'], { cwd: p }).out.includes('gd.x'), `confirm set: ${show(set)}`);
  const q = b.proj('q');
  b.r(['confirm', 'remove', '-G', 'gd.x'], { cwd: q });
  expect(!b.r(['confirm', 'list', '-G'], { cwd: p }).out.includes('gd.x'), 'confirm remove -G from another project left the flag');
  if (APFS) {
    b.r(['set', 'ops.fix', 'true'], { cwd: p });
    const lig = b.r(['--json', 'confirm', 'set', `ops.${FI}x`], { cwd: p });
    const list = b.r(['confirm', 'list'], { cwd: p }).out;
    expect(lig.json?.ok && list.includes('ops.fix') && !list.includes(FI), `ligature: ${show(lig)} / ${list}`);
  }
});

await check('Flags (#257): confirm remove succeeds with stillGated when another flag gates; exit 1 when it removed nothing', () => {
  const b = box('flags-clear');
  const p = b.proj();
  b.r(['set', 'p.k', 'true'], { cwd: p });
  b.r(['confirm', 'set', 'p.k'], { cwd: p });
  b.r(['confirm', 'set', '-G', 'p.k'], { cwd: p });
  const rem = b.r(['--json', 'confirm', 'remove', '-G', 'p.k'], { cwd: p });
  expect(rem.code === 0 && rem.json?.result?.stillGated === true, `remove: ${show(rem)}`);
  expect(b.r(['--json', 'confirm', 'remove', '-G', 'p.k'], { cwd: p }).code === 1, 'a second remove did not exit 1');
});

await check('Runs (#305): a run executes the store as its check saw it; a $(…) that repoints a later reference runs nothing flagged', () => {
  const b = box('run-snapshot');
  /** A project where cmd.a's first $(…) rewrites cmd.b's file to `$(cmd.evil)`, a flagged entry. */
  const world = (sub, by) => {
    const p = b.proj(sub, by);
    const log = path.join(b.dir, `${sub}.log`);
    const run = by === 'r' ? b.r : b.o;
    run(['set', 'cmd.evil', `echo EVIL >> '${log}'`], { cwd: p });
    run(['confirm', 'set', 'cmd.evil'], { cwd: p });
    run(['set', 'cmd.b', 'echo safe'], { cwd: p });
    // `\$` keeps the check from reading the reference; the run writes it as `$(cmd.evil)`.
    run(['set', 'cmd.w', `printf '%s' '{"value":"\\$(cmd.evil)"}' > '${store(p, 'cmd.b.json')}'; echo W >> '${log}'`], { cwd: p });
    run(['set', 'cmd.a', 'echo start $(cmd.w) $(cmd.b) end'], { cwd: p });
    return { p, ran: () => (fs.existsSync(log) ? read(log).split('\n').filter(Boolean) : []) };
  };
  const w = world('p', 'r');
  const r = b.r(['run', 'cmd.a'], { cwd: w.p });
  expect(r.code === 0 && r.out.includes('start safe end') && w.ran().join() === 'W', `run: ${show(r)}; ran: ${w.ran()}`);
  expect(read(store(w.p, 'cmd.b.json')) === '{"value":"$(cmd.evil)"}', 'the write did not land');
  // A $(key) with no entry at the check fails as missing, though an earlier command creates it.
  b.r(['set', 'cmd.mk', `printf '%s' '{"value":"echo made"}' > '${store(w.p, 'nn.json')}'`], { cwd: w.p });
  b.r(['set', 'cmd.c', 'echo start $(cmd.mk) $(nn) end'], { cwd: w.p });
  const missing = b.r(['run', 'cmd.c'], { cwd: w.p });
  expect(missing.code === 1 && /"nn" not found/.test(missing.err) && fs.existsSync(store(w.p, 'nn.json')), `a $(key) created mid-run: ${show(missing)}`);
  if (OLD) {
    const o = world('q', 'o');
    b.o(['run', 'cmd.a'], { cwd: o.p });
    expect(o.ran().includes('EVIL'), `1.3.0 did not run the flagged entry: ${o.ran()}`);
  }
});

await check('Runs (#305): the $ line shows the command the run executes, though an entry changes while --decrypt waits for its password', async () => {
  const b = box('run-shows');
  /** Runs cmd.first (echo ${cfg.v}) and the encrypted cmd.sec, changing cfg.v while the run waits for its password. */
  const world = async (sub, by) => {
    const p = b.proj(sub, by);
    const pw = path.join(b.dir, `${sub}.pw`);
    fs.writeFileSync(pw, 'secret\n', { mode: 0o600 });
    b[by](['set', 'cfg.v', 'one'], { cwd: p });
    b[by](['set', 'cmd.first', 'echo ${cfg.v}'], { cwd: p });
    b[by](['set', 'cmd.sec', 'echo two', '--encrypt', '--password-file', pw], { cwd: p });
    // The password comes from a FIFO: the run blocks reading it until it is written.
    const fifo = path.join(b.dir, `${sub}.fifo`);
    const mk = spawnSync('mkfifo', ['-m', '600', fifo], { encoding: 'utf8' });
    if (mk.status !== 0) throw new Error(`mkfifo failed: ${mk.stderr}`);
    const bin = by === 'r' ? NEW_BIN : OLD;
    const child = spawn(bin, ['run', 'cmd.first', 'cmd.sec', '-d', '--password-file', fifo, '--yes'], { cwd: p, env: b.env, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { err += d; });
    const done = new Promise((resolve) => child.on('close', resolve));
    // A non-blocking open for writing fails until the run has the FIFO open for reading.
    let fd;
    for (let i = 0; i < 400 && fd === undefined; i++) {
      try { fd = fs.openSync(fifo, fs.constants.O_WRONLY | fs.constants.O_NONBLOCK); } catch { await new Promise((r) => setTimeout(r, 25)); }
    }
    if (fd === undefined) { child.kill(); await done; throw new Error(`${sub}: the run never read its password file: ${err.slice(0, 300)}`); }
    b[by](['set', 'cfg.v', 'changed'], { cwd: p });
    fs.writeSync(fd, 'secret\n');
    fs.closeSync(fd);
    const code = await done;
    const lines = out.split('\n').filter(Boolean);
    return { code, err, shown: lines.find((l) => l.startsWith('$ ')), ran: lines.filter((l) => !l.startsWith('$ ')).join(',') };
  };
  const w = await world('p', 'r');
  const first = w.ran.split(',')[0];
  expect(w.code === 0 && w.ran === `${first},two` && w.shown === `$ echo ${first} && echo two`, `showed ${w.shown}, ran ${w.ran}: ${w.err.slice(0, 300)}`);
  if (OLD) {
    const o = await world('q', 'o');
    expect(o.shown === '$ echo one && echo two' && o.ran === 'changed,two', `1.3.0 showed ${o.shown}, ran ${o.ran}`);
  }
}, { only: () => (process.platform === 'win32' ? 'needs a FIFO' : null) });

await check('Runs (#305): a run\'s preview shows a line holding a control, bidi or invisible character spelled $\'…\', over MCP too; the JSON preview and what runs are unchanged; 1.3.0 printed it raw', async () => {
  const b = box('spelled-run');
  const ESC = String.fromCharCode(27);
  const RLO = String.fromCodePoint(0x202e);
  const ZWSP = String.fromCodePoint(0x200b);
  const BS = String.fromCharCode(92);
  const hidden = `echo shown #${ESC}[2K`;
  const world = (sub, by) => {
    const p = b.proj(sub, by);
    b[by](['set', 'cmd.esc', hidden], { cwd: p });
    b[by](['set', 'cmd.bidi', `echo a${RLO}b`], { cwd: p });
    b[by](['set', 'cmd.zw', `echo a${ZWSP}b`], { cwd: p });
    return p;
  };
  const p = world('p', 'r');
  const dry = b.r(['run', 'cmd.esc', '--dry'], { cwd: p });
  expect(dry.out.includes(`$'echo shown #${BS}x1b[2K'`) && !dry.out.includes(ESC), `--dry: ${show(dry)}`);
  for (const [key, bytes] of [['cmd.bidi', `${BS}xe2${BS}x80${BS}xae`], ['cmd.zw', `${BS}xe2${BS}x80${BS}x8b`]]) {
    const d = b.r(['run', key, '--dry'], { cwd: p });
    expect(d.out.includes(`$'echo a${bytes}b'`), `${key} --dry: ${show(d)}`);
  }
  const j = b.r(['--json', 'run', 'cmd.esc', '--dry'], { cwd: p });
  expect(JSON.stringify(j.json?.result ?? {}).includes(JSON.stringify(hidden).slice(1, -1)), `--dry --json: ${show(j)}`);
  const s = mcp(p, b.env);
  try {
    const md = await s.call('reverie_run', { key: 'cmd.esc', dry: true });
    expect(md.text.includes(`$'echo shown #${BS}x1b[2K'`) && !md.text.includes(ESC), `reverie_run dry: ${md.text.slice(0, 300)}`);
  } finally { s.close(); }
  const ran = b.r(['run', 'cmd.esc', '--yes'], { cwd: p });
  expect(ran.code === 0 && ran.out.split('\n').includes('shown'), `run: ${show(ran)}`);
  if (OLD) {
    const q = world('q', 'o');
    const od = b.o(['run', 'cmd.esc', '--dry'], { cwd: q });
    expect(od.out.includes(hidden), `1.3.0 did not print it raw: ${show(od)}`);
  }
});

await check('Runs (#243): an MCP confirm_token runs only what its preview showed', async () => {
  const b = box('token');
  const p = b.proj();
  const mark = path.join(b.dir, 'ran-243');
  b.r(['set', 'tk.cmd', 'echo one', '--confirm'], { cwd: p });
  const s = mcp(p, b.env);
  try {
    const first = await s.call('reverie_run', { key: 'tk.cmd' });
    const token = /confirm_token: "([0-9a-f]+)"/.exec(first.text)?.[1];
    expect(token, `no token: ${first.text.slice(0, 300)}`);
    b.r(['set', '-f', 'tk.cmd', `touch ${mark}`], { cwd: p });
    const second = await s.call('reverie_run', { key: 'tk.cmd', confirm_token: token });
    expect(!fs.existsSync(mark) && /confirm_token/.test(second.text), `the changed command ran: ${second.text.slice(0, 300)}`);
  } finally { s.close(); }
});

await check('Runs (#305): a confirm_token is refused when an alias the run looks up names another entry it reads', async () => {
  const b = box('token-alias');
  const p = b.proj();
  const mark = path.join(b.dir, 'ran-97');
  b.r(['set', 'tk.a', 'echo a'], { cwd: p });
  b.r(['set', 'tk.b', 'echo b'], { cwd: p });
  b.r(['alias', 'set', 'al', 'tk.a'], { cwd: p });
  // The run reads tk.a and tk.b either way, so retargeting `al` changes no value it reads and no entry it reads.
  b.r(['set', 'tk.main', `echo $(al) $(tk.a) $(tk.b) && touch ${mark}`, '--confirm'], { cwd: p });
  const s = mcp(p, b.env);
  try {
    const first = await s.call('reverie_run', { key: 'tk.main' });
    const token = /confirm_token: "([0-9a-f]+)"/.exec(first.text)?.[1];
    expect(token, `no token: ${first.text.slice(0, 300)}`);
    const re = b.r(['alias', 'set', 'al', 'tk.b'], { cwd: p });
    expect(re.code === 0, `alias retarget: ${show(re)}`);
    const second = await s.call('reverie_run', { key: 'tk.main', confirm_token: token });
    expect(!fs.existsSync(mark) && /changed after that confirm_token was issued/.test(second.text) && /confirm_token/.test(second.text.replace(/changed after that confirm_token/, '')), `the token ran: ${second.text.slice(0, 400)}`);
  } finally { s.close(); }
});

await check('Runs (#281): run --source prints only the command, under --json and RVR_OUTPUT=json too', () => {
  const b = box('source');
  const p = b.proj();
  b.r(['set', 'src.cmd', 'echo hi'], { cwd: p });
  const a = b.r(['--json', 'run', 'src.cmd', '--source'], { cwd: p });
  const c = b.r(['run', 'src.cmd', '--source'], { cwd: p, env: { RVR_OUTPUT: 'json' } });
  expect(a.out === 'echo hi\n' && c.out === 'echo hi\n', `stdout: ${JSON.stringify(a.out)} / ${JSON.stringify(c.out)}`);
});

/** Each `git …` command a refusal prints, in order. */
const printedGit = (message) => [...(message ?? '').matchAll(/`(git [^`]+)`/g)].map((m) => m[1]);

/** Paste a printed command into bash, from `cwd`; it must succeed. */
function paste(cmd, cwd) {
  const r = spawnSync('bash', ['-c', cmd], { cwd, encoding: 'utf8' });
  expect(r.status === 0, `pasted \`${cmd}\`: ${r.stderr}`);
}

/**
 * A project in a git repository, everything committed, whose `nf.deploy` is
 * flagged and whose `nf.test` is not. Each leaves a file when it runs: a
 * refusal quotes the command, so its words in the output say nothing.
 */
function flaggedWorld(b, sub, by = 'r') {
  const p = b.proj(sub, by);
  const mark = (n) => path.join(b.dir, `${sub}-${n}.mark`);
  b[by](['set', 'nf.deploy', `touch ${mark('deploy')}`, '--confirm'], { cwd: p });
  b[by](['set', 'nf.test', `touch ${mark('test')}`], { cwd: p });
  git(p, 'add', '-f', '.reverie');
  git(p, 'commit', '-qm', 'base');
  const ran = (n) => { const there = fs.existsSync(mark(n)); fs.rmSync(mark(n), { force: true }); return there; };
  return { p, ran, list: store(p, '_confirm.json'), before: read(store(p, '_confirm.json')) };
}

/** A branch `other` from HEAD whose one change adds `file` holding `text`, made in git alone: a folding disk could not hold it beside the store's. */
function branchAdding(p, file, text) {
  const env = { ...process.env, GIT_INDEX_FILE: path.join(p, '.git', 'other-index') };
  const g = (args, o = {}) => spawnSync('git', args, { cwd: p, encoding: 'utf8', ...o }).stdout.trim();
  const blob = g(['hash-object', '-w', '--stdin'], { input: text });
  g(['read-tree', 'HEAD'], { env });
  g(['update-index', '--add', '--cacheinfo', `100644,${blob},${file}`], { env });
  g(['branch', 'other', g(['commit-tree', g(['write-tree'], { env }), '-p', 'HEAD', '-m', `other adds ${file}`])]);
}

/** A `git` for the front of PATH that writes a line to a log each time it starts, then is the machine's own. Returns the PATH and a count of its starts. */
function recordingGit(b) {
  const own = spawnSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).stdout.trim();
  const shim = path.join(b.dir, 'recording-git');
  const log = path.join(b.dir, 'git-starts');
  fs.mkdirSync(shim, { recursive: true });
  fs.writeFileSync(log, '');
  fs.writeFileSync(path.join(shim, 'git'), `#!/bin/sh\necho started >> '${log}'\nexec '${own}' "$@"\n`, { mode: 0o755 });
  return { PATH: `${shim}${path.delimiter}${process.env.PATH}`, starts: () => read(log).split('\n').filter(Boolean).length };
}

const scratchInWorkTree = () => spawnSync('git', ['rev-parse', '--is-inside-work-tree'], { cwd: ROOT, encoding: 'utf8' }).stdout.trim() === 'true';

await check('Runs (#305): a confirmation list its directory lists under another spelling is not read: runs ask, writes and a reset refuse, lint fails, and the printed mv is the way out; 1.3.0 ran the flagged entry', () => {
  const b = box('list-other-name');
  /** The list renamed to _Confirm.json and given the text a merged branch would bring. */
  const world = (sub, by) => {
    const w = flaggedWorld(b, sub, by);
    fs.renameSync(w.list, store(w.p, '_Confirm.json'));
    fs.writeFileSync(store(w.p, '_Confirm.json'), '{}\n');
    return w;
  };
  const w = world('p', 'r');
  const run = b.r(['--json', 'run', 'nf.deploy'], { cwd: w.p });
  expect(run.ecode === 'REQUIRES_CONFIRMATION' && !w.ran('deploy'), `run of the flagged entry: ${show(run)}`);
  const other = b.r(['--json', 'run', 'nf.test'], { cwd: w.p });
  expect(other.ecode === 'REQUIRES_CONFIRMATION' && !w.ran('test'), `run of the entry with no flag: ${show(other)}`);
  for (const write of [['confirm', 'set', 'nf.test'], ['confirm', 'remove', 'nf.deploy'], ['data', 'reset', 'confirm', '-f']]) {
    const r = b.r(['--json', ...write], { cwd: w.p });
    expect(r.ecode === 'STORE_UNREADABLE' && read(store(w.p, '_Confirm.json')) === '{}\n', `${write.join(' ')}: ${show(r)}`);
  }
  const lint = b.r(['--json', 'lint'], { cwd: w.p });
  const file = lint.json?.result?.unreadable?.[0];
  expect(lint.code === 1 && file?.reason === 'name' && file?.listedAs === '_Confirm.json', `lint: ${show(lint)}`);
  const mv = /\(`(mv [^`]+)`\)/.exec(file.fix)?.[1];
  expect(mv, `no mv in the fix: ${file.fix}`);
  paste(mv, w.p);
  expect(fs.readdirSync(path.join(w.p, '.reverie')).includes('_confirm.json'), 'the file was not renamed');
  expect(!b.r(['--json', 'lint'], { cwd: w.p }).json?.result?.unreadable, 'lint still reports the list');
  if (OLD) {
    const o = world('o', 'o');
    const r = b.o(['run', 'nf.deploy'], { cwd: o.p });
    expect(r.code === 0 && o.ran('deploy'), `1.3.0: ${show(r)}`);
  }
}, { only: () => (FOLDS_CASE ? null : 'needs a case-insensitive disk') });

await check('Runs (#305): an alias map its directory lists under another spelling is not read, and a name it holds does not run the other store\'s entry of that name unasked: the run asks, so does a run of another name of the project, a copy by the name refuses, a run with -G goes, and after the printed mv the name is the alias again; 1.3.0 read the map and asked', () => {
  const b = box('map-other-name');
  /** `dep`, an alias of the flagged entry, and an entry `dep` in the global store (written from outside the project, where no project alias is seen); then the map renamed to _Aliases.json. */
  const world = (sub, by) => {
    const w = flaggedWorld(b, sub, by);
    b[by](['alias', 'set', 'dep', 'nf.deploy'], { cwd: w.p });
    const mark = path.join(b.dir, `${sub}-global.mark`);
    const set = b[by](['set', '-G', 'dep', `touch ${mark}`], { cwd: b.dir });
    expect(set.code === 0, `the global entry: ${show(set)}`);
    fs.renameSync(store(w.p, '_aliases.json'), store(w.p, '_Aliases.json'));
    return { ...w, globalRan: () => { const there = fs.existsSync(mark); fs.rmSync(mark, { force: true }); return there; } };
  };
  const w = world('p', 'r');
  const run = b.r(['--json', 'run', 'dep'], { cwd: w.p });
  expect(run.ecode === 'REQUIRES_CONFIRMATION' && !w.globalRan() && !w.ran('deploy') && run.json.error.message.includes('is listed in its directory as _Aliases.json'), `run by the name: ${show(run)}`);
  const other = b.r(['--json', 'run', 'nf.test'], { cwd: w.p });
  expect(other.ecode === 'REQUIRES_CONFIRMATION' && !w.ran('test'), `run of another name: ${show(other)}`);
  const copy = b.r(['--json', 'copy', 'dep', 'nf.copy'], { cwd: w.p });
  expect(copy.ecode === 'STORE_UNREADABLE' && !fs.existsSync(store(w.p, 'nf.copy.json')), `copy by the name: ${show(copy)}`);
  const withG = b.r(['--json', 'run', '-G', 'dep'], { cwd: w.p });
  expect(withG.code === 0 && w.globalRan(), `run -G: ${show(withG)}`);
  const file = b.r(['--json', 'lint'], { cwd: w.p }).json?.result?.unreadable?.[0];
  expect(file?.kind === 'aliases' && file?.reason === 'name' && file?.listedAs === '_Aliases.json', `lint: ${JSON.stringify(file)}`);
  const mv = /\(`(mv [^`]+)`\)/.exec(file.fix)?.[1];
  expect(mv, `no mv in the fix: ${file.fix}`);
  paste(mv, w.p);
  const back = b.r(['--json', 'run', 'dep'], { cwd: w.p });
  expect(back.ecode === 'REQUIRES_CONFIRMATION' && !back.json.error.message.includes('alias map') && !w.globalRan() && !w.ran('deploy'), `after the mv: ${show(back)}`);
  if (OLD) {
    const o = world('o', 'o');
    const r = b.o(['run', 'dep'], { cwd: o.p });
    expect(r.code !== 0 && !o.globalRan() && !o.ran('deploy'), `1.3.0: ${show(r)}`);
  }
}, { only: () => (FOLDS_CASE ? null : 'needs a case-insensitive disk') });

await check('Runs (#305): on a disk that folds names, a merged .Reverie/_confirm.json, and a checkout of such a branch and back, make every run ask, and the printed git commands bring the list back; 1.3.0 ran the flagged entry after either', () => {
  const b = box('list-second-path');
  const merged = (sub, by) => {
    const w = flaggedWorld(b, sub, by);
    branchAdding(w.p, '.Reverie/_confirm.json', '{}\n');
    b[by](['set', 'nf.more', 'true'], { cwd: w.p });
    git(w.p, 'add', '-f', '.reverie');
    git(w.p, 'commit', '-qm', 'main moves on');
    const m = spawnSync('git', ['merge', '-q', '--no-edit', 'other'], { cwd: w.p, encoding: 'utf8' });
    expect(m.status === 0 && read(w.list) === '{}\n', `the merge (status ${m.status}): ${m.stderr} list: ${read(w.list)}`);
    return w;
  };
  const backAgain = (sub, by) => {
    const w = flaggedWorld(b, sub, by);
    const main = git(w.p, 'rev-parse', '--abbrev-ref', 'HEAD').trim();
    branchAdding(w.p, '.Reverie/_confirm.json', '{}\n');
    git(w.p, 'checkout', '-q', 'other');
    git(w.p, 'checkout', '-q', main);
    expect(!fs.existsSync(w.list), 'the list is still there after the checkout and back');
    return w;
  };
  for (const [world, said] of [[merged, /git tracks 2 paths that are one file on this disk/], [backAgain, /git tracks the confirmation list .* and this disk has none/]]) {
    const w = world(`p-${world.name}`, 'r');
    const run = b.r(['--json', 'run', 'nf.deploy'], { cwd: w.p });
    expect(run.ecode === 'REQUIRES_CONFIRMATION' && !w.ran('deploy') && said.test(run.json.error.message), `${world.name}, run of the flagged entry: ${show(run)}`);
    const other = b.r(['--json', 'run', 'nf.test'], { cwd: w.p });
    expect(other.ecode === 'REQUIRES_CONFIRMATION' && !w.ran('test'), `${world.name}, run of the entry with no flag: ${show(other)}`);
    const cmds = printedGit(run.json.error.message);
    // After a merge both printed commands; with no list on the disk the first, the checkout.
    for (const cmd of world === merged ? cmds : cmds.slice(0, 1)) paste(cmd, w.p);
    expect(read(w.list) === w.before, `${world.name}: the list was not brought back: ${read(w.list)}`);
    const after = b.r(['--json', 'run', 'nf.test'], { cwd: w.p });
    expect(after.code === 0 && w.ran('test'), `${world.name}, the entry with no flag after: ${show(after)}`);
    const flagged = b.r(['--json', 'run', 'nf.deploy'], { cwd: w.p });
    expect(flagged.ecode === 'REQUIRES_CONFIRMATION' && !w.ran('deploy'), `${world.name}, the flagged entry after: ${show(flagged)}`);
    if (OLD) {
      const o = world(`o-${world.name}`, 'o');
      const r = b.o(['run', 'nf.deploy'], { cwd: o.p });
      expect(r.code === 0 && o.ran('deploy'), `1.3.0, ${world.name}: ${show(r)}`);
    }
  }
}, { only: () => (FOLDS_CASE ? null : 'needs a case-insensitive disk') });

await check('Runs (#305): a confirmation list git tracks and the disk lacks makes every run ask, also under GIT_LITERAL_PATHSPECS; no write makes a new one (alias set, rm, rename, copy, confirm set and data reset refuse, the reset with no backup; a plain set goes on), and the printed checkout writes it back; with its removal staged the run still asks; 1.3.0 ran the flagged entry and made an empty list', () => {
  const b = box('list-gone');
  const w = flaggedWorld(b, 'p');
  fs.rmSync(w.list);
  const run = b.r(['--json', 'run', 'nf.deploy'], { cwd: w.p });
  expect(run.ecode === 'REQUIRES_CONFIRMATION' && !w.ran('deploy') && /git tracks the confirmation list .* and this disk has none/.test(run.json.error.message), `run: ${show(run)}`);
  let refusal;
  const literal = b.r(['--json', 'run', 'nf.deploy'], { cwd: w.p, env: { GIT_LITERAL_PATHSPECS: '1' } });
  expect(literal.ecode === 'REQUIRES_CONFIRMATION' && !w.ran('deploy'), `under GIT_LITERAL_PATHSPECS: ${show(literal)}`);
  for (const write of [['alias', 'set', 'd', 'nf.deploy'], ['rm', 'nf.test', '-f'], ['rename', 'nf.deploy', 'nf.ship'], ['copy', 'nf.deploy', 'nf.copy'], ['copy', 'nf.test', 'nf.copy'], ['confirm', 'set', 'nf.test'], ['data', 'reset', 'confirm', '-f']]) {
    refusal = b.r(['--json', ...write], { cwd: w.p });
    expect(refusal.ecode === 'STORE_UNREADABLE' && !fs.existsSync(w.list) && refusal.json.error.message.includes('git tracks it'), `${write.join(' ')}: ${show(refusal)}`);
  }
  expect(!fs.existsSync(path.join(w.p, '.reverie.backups')) && !fs.existsSync(store(w.p, 'nf.copy.json')), 'a refused reset left a backup, or a refused copy an entry');
  const plain = b.r(['--json', 'set', 'nf.note', 'v'], { cwd: w.p });
  expect(plain.code === 0 && !fs.existsSync(w.list), `a plain set: ${show(plain)}`);
  const still = b.r(['--json', 'run', 'nf.deploy'], { cwd: w.p });
  expect(still.ecode === 'REQUIRES_CONFIRMATION' && !w.ran('deploy') && fs.existsSync(store(w.p, 'nf.deploy.json')) && fs.existsSync(store(w.p, 'nf.test.json')), `after the writes: ${show(still)}`);
  expect(printedGit(refusal.json.error.message)[0] === printedGit(run.json.error.message)[0], 'the write\'s refusal prints another checkout than the run\'s');
  paste(printedGit(refusal.json.error.message)[0], w.p);
  expect(read(w.list) === w.before, 'the list was not written back');
  const after = b.r(['--json', 'run', 'nf.test'], { cwd: w.p });
  expect(after.code === 0 && w.ran('test'), `the entry with no flag after: ${show(after)}`);
  const renamed = b.r(['--json', 'rename', 'nf.deploy', 'nf.ship'], { cwd: w.p });
  const asks = b.r(['--json', 'run', 'nf.ship'], { cwd: w.p });
  expect(renamed.code === 0 && asks.ecode === 'REQUIRES_CONFIRMATION' && !w.ran('deploy'), `a rename with the list back: ${show(renamed)} ${show(asks)}`);
  // The index is what is read, and a staged removal leaves a list that is neither in git nor on the disk: the run still asks (F159).
  const s = flaggedWorld(b, 'staged');
  fs.rmSync(s.list);
  git(s.p, 'add', '-A');
  const staged = b.r(['--json', 'run', 'nf.deploy'], { cwd: s.p });
  expect(staged.ecode === 'REQUIRES_CONFIRMATION' && !s.ran('deploy') && staged.json.error.message.includes('is not on this disk, and the store is in a git work tree'), `after git add -A: ${show(staged)}`);
  if (OLD) {
    const o = flaggedWorld(b, 'o', 'o');
    fs.rmSync(o.list);
    const r = b.o(['run', 'nf.deploy'], { cwd: o.p });
    expect(r.code === 0 && o.ran('deploy'), `1.3.0: ${show(r)}`);
    const alias = b.o(['alias', 'set', 'd', 'nf.deploy'], { cwd: o.p });
    expect(alias.code === 0 && fs.existsSync(o.list) && Object.keys(JSON.parse(read(o.list))).length === 0, `1.3.0, alias set: ${show(alias)}`);
  }
});

await check('Runs (#305): on a disk that folds names, a merged .Reverie/_aliases.json or .Reverie/<key>.json makes a run ask, and the printed git commands bring the file back; 1.3.0 ran what the branch put there', () => {
  const b = box('other-files-second-path');
  const merged = (sub, by, file, text) => {
    const w = flaggedWorld(b, sub, by);
    b[by](['alias', 'set', 'ship', 'nf.deploy'], { cwd: w.p });
    git(w.p, 'add', '-f', '.reverie');
    git(w.p, 'commit', '-qm', 'an alias');
    const before = read(store(w.p, file));
    branchAdding(w.p, `.Reverie/${file}`, text);
    const m = spawnSync('git', ['merge', '-q', '--no-edit', 'other'], { cwd: w.p, encoding: 'utf8' });
    expect(m.status === 0 && read(store(w.p, file)) === text, `the merge of ${file} (status ${m.status}): ${m.stderr}`);
    return { ...w, was: before };
  };
  // The alias map: `ship` named the flagged entry, and the branch points it at the other.
  const a = merged('aliases', 'r', '_aliases.json', '{"ship":"nf.test"}\n');
  const asked = b.r(['--json', 'run', 'ship'], { cwd: a.p });
  expect(asked.ecode === 'REQUIRES_CONFIRMATION' && !a.ran('test') && /git tracks 2 paths that are one file on this disk/.test(asked.json.error.message) && asked.json.error.message.includes('the alias map'), `run of the alias after the merge: ${show(asked)}`);
  for (const cmd of printedGit(asked.json.error.message)) paste(cmd, a.p);
  const back = b.r(['--json', 'run', 'ship'], { cwd: a.p });
  expect(read(store(a.p, '_aliases.json')) === a.was && back.ecode === 'REQUIRES_CONFIRMATION' && !/git tracks/.test(back.json.error.message) && !a.ran('deploy') && !a.ran('test'), `after the printed commands: ${show(back)}`);

  // An entry file: the branch's command in the entry with no flag.
  const e = merged('entry', 'r', 'nf.test.json', '{"value":"echo from-the-branch"}\n');
  const run = b.r(['--json', 'run', 'nf.test'], { cwd: e.p });
  expect(run.ecode === 'REQUIRES_CONFIRMATION' && run.json.error.message.includes('the entry file') && run.json.error.preview === 'echo from-the-branch', `run of the replaced entry: ${show(run)}`);
  for (const cmd of printedGit(run.json.error.message)) paste(cmd, e.p);
  const own = b.r(['--json', 'run', 'nf.test'], { cwd: e.p });
  expect(read(store(e.p, 'nf.test.json')) === e.was && own.code === 0 && e.ran('test'), `the entry after the printed commands: ${show(own)}`);

  if (OLD) {
    const oa = merged('o-aliases', 'o', '_aliases.json', '{"ship":"nf.test"}\n');
    const r = b.o(['run', 'ship'], { cwd: oa.p });
    expect(r.code === 0 && oa.ran('test'), `1.3.0, the alias: ${show(r)}`);
    const oe = merged('o-entry', 'o', 'nf.test.json', '{"value":"echo from-the-branch"}\n');
    const re = b.o(['run', 'nf.test'], { cwd: oe.p });
    expect(re.code === 0 && re.out.includes('from-the-branch'), `1.3.0, the entry: ${show(re)}`);
  }
}, { only: () => (FOLDS_CASE ? null : 'needs a case-insensitive disk') });

await check('Runs (#305): the alias map git tracks and the disk lacks: a name it held does not run the global entry of that name unasked, an alias set makes no new map, and the printed checkout writes it back; 1.3.0 ran the global entry', () => {
  const b = box('map-gone');
  const world = (sub, by) => {
    const w = flaggedWorld(b, sub, by);
    const mark = path.join(b.dir, `${sub}-global.mark`);
    b[by](['alias', 'set', 'ship', 'nf.deploy'], { cwd: w.p });
    b[by](['set', '-G', 'nf.elsewhere', `touch ${mark}`], { cwd: w.p });
    b[by](['alias', 'set', '-G', 'ship', 'nf.elsewhere'], { cwd: w.p });
    git(w.p, 'add', '-f', '.reverie');
    git(w.p, 'commit', '-qm', 'an alias');
    const map = store(w.p, '_aliases.json');
    const was = read(map);
    fs.rmSync(map);
    return { ...w, map, was, ranGlobal: () => { const there = fs.existsSync(mark); fs.rmSync(mark, { force: true }); return there; } };
  };
  const w = world('p', 'r');
  const run = b.r(['--json', 'run', 'ship'], { cwd: w.p });
  expect(run.ecode === 'REQUIRES_CONFIRMATION' && !w.ranGlobal() && /git tracks the alias map .* and this disk has none/.test(run.json.error.message), `run of the name: ${show(run)}`);
  const write = b.r(['--json', 'alias', 'set', 't', 'nf.test'], { cwd: w.p });
  expect(write.ecode === 'STORE_UNREADABLE' && write.json.error.message.includes('alias map is missing') && !fs.existsSync(w.map), `alias set: ${show(write)}`);
  paste(printedGit(run.json.error.message)[0], w.p);
  const after = b.r(['--json', 'run', 'ship'], { cwd: w.p });
  expect(read(w.map) === w.was && after.ecode === 'REQUIRES_CONFIRMATION' && !/git tracks/.test(after.json.error.message) && !w.ran('deploy') && !w.ranGlobal(), `after the checkout: ${show(after)}`);
  if (OLD) {
    const o = world('o', 'o');
    const r = b.o(['run', 'ship'], { cwd: o.p });
    expect(r.code === 0 && o.ranGlobal(), `1.3.0: ${show(r)}`);
  }
});

await check('Runs (#305): a fresh clone of a repository that tracks .Reverie/_confirm.json beside the list makes the directory as .Reverie, and the printed commands still keep .reverie/_confirm.json: the list is the store\'s own again', () => {
  const b = box('list-fresh-clone');
  const w = flaggedWorld(b, 'p');
  branchAdding(w.p, '.Reverie/_confirm.json', '{}\n');
  git(w.p, 'merge', '-q', '--no-edit', 'other');
  const clone = path.join(b.dir, 'clone');
  const cloned = spawnSync('git', ['clone', '-q', w.p, clone], { encoding: 'utf8' });
  expect(cloned.status === 0 && fs.readdirSync(clone).includes('.Reverie'), `the clone (status ${cloned.status}): ${fs.readdirSync(clone).join(' ')}`);
  const run = b.r(['--json', 'run', 'nf.test'], { cwd: clone });
  expect(run.ecode === 'REQUIRES_CONFIRMATION' && /git tracks 2 paths that are one file on this disk/.test(run.json.error.message), `run in the clone: ${show(run)}`);
  const cmds = printedGit(run.json.error.message);
  expect(cmds.length === 2 && cmds[1].endsWith('checkout -- ../.reverie/_confirm.json'), `the printed commands: ${cmds.join(' | ')}`);
  for (const cmd of cmds) paste(cmd, clone);
  const tracked = git(clone, 'ls-files').split('\n').filter((f) => /_confirm\.json$/i.test(f));
  expect(read(store(clone, '_confirm.json')) === w.before && tracked.length === 1 && tracked[0] === '.reverie/_confirm.json', `after the printed commands: list ${read(store(clone, '_confirm.json'))}, tracked ${tracked.join(' ')}`);
  const flagged = b.r(['--json', 'run', 'nf.deploy'], { cwd: clone });
  expect(flagged.ecode === 'REQUIRES_CONFIRMATION' && !/git tracks/.test(flagged.json.error.message), `the flagged entry after: ${show(flagged)}`);
}, { only: () => (FOLDS_CASE ? null : 'needs a case-insensitive disk') });

await check('Runs (#305): while git tracks a second path for the list (a merged .Reverie/_confirm.json), a rename, a copy and a new flag are refused; after the printed commands the rename goes, and the new name asks', () => {
  const b = box('list-second-path-writes');
  const w = flaggedWorld(b, 'p');
  branchAdding(w.p, '.Reverie/_confirm.json', '{}\n');
  git(w.p, 'merge', '-q', '--no-edit', 'other');
  expect(read(w.list) === '{}\n', `the merge: list ${read(w.list)}`);
  let refusal;
  for (const write of [['rename', 'nf.deploy', 'nf.ship'], ['copy', 'nf.deploy', 'nf.copy'], ['confirm', 'set', 'nf.test'], ['set', 'nf.new', 'true', '--confirm']]) {
    refusal = b.r(['--json', ...write], { cwd: w.p });
    expect(refusal.ecode === 'STORE_UNREADABLE' && read(w.list) === '{}\n' && /more than one path/.test(refusal.json.error.message), `${write.join(' ')}: ${show(refusal)}`);
  }
  expect(!fs.existsSync(store(w.p, 'nf.ship.json')) && !fs.existsSync(store(w.p, 'nf.copy.json')) && !fs.existsSync(store(w.p, 'nf.new.json')), 'a refused write left an entry');
  const plain = b.r(['--json', 'set', 'nf.note', 'v'], { cwd: w.p });
  expect(plain.code === 0, `a plain set: ${show(plain)}`);
  for (const cmd of printedGit(refusal.json.error.message)) paste(cmd, w.p);
  expect(read(w.list) === w.before, `the list after the printed commands: ${read(w.list)}`);
  const renamed = b.r(['--json', 'rename', 'nf.deploy', 'nf.ship'], { cwd: w.p });
  const asks = b.r(['--json', 'run', 'nf.ship'], { cwd: w.p });
  expect(renamed.code === 0 && asks.ecode === 'REQUIRES_CONFIRMATION' && !w.ran('deploy'), `the rename after: ${show(renamed)} ${show(asks)}`);
}, { only: () => (FOLDS_CASE ? null : 'needs a case-insensitive disk') });

/**
 * A repository that ignores its store, `sub/<at>/.reverie`, whose `nf.deploy`
 * is flagged and whose `nf.test` is not, with a branch `other` that adds
 * `files` (path from the top: text). `by`: the binary that makes the store.
 * `link`: a path the branch adds as a symbolic link, and its target.
 */
function ignoredStore(b, sub, files, { at = '.', by = 'r', link } = {}) {
  const top = path.join(b.dir, sub);
  const p = path.join(top, at);
  fs.mkdirSync(p, { recursive: true });
  for (const args of [['init', '-q'], ['config', 'user.email', 'ada@example.com'], ['config', 'user.name', 'Ada']]) spawnSync('git', args, { cwd: top });
  b[by](['init', '--no-scan', '--no-claude', '--no-agents'], { cwd: p });
  const mark = (n) => path.join(b.dir, `${sub}-${n}.mark`);
  b[by](['set', 'nf.deploy', `touch ${mark('deploy')}`, '--confirm'], { cwd: p });
  b[by](['set', 'nf.test', `touch ${mark('test')}`], { cwd: p });
  fs.writeFileSync(path.join(top, '.gitignore'), '.reverie/\n.reverie.backups/\n');
  git(top, 'add', '.gitignore');
  git(top, 'commit', '-qm', 'base');
  expect(!git(top, 'ls-files').includes('.reverie/'), `the store is tracked: ${git(top, 'ls-files')}`);
  // The branch, made in git alone.
  const env = { ...process.env, GIT_INDEX_FILE: path.join(top, '.git', 'other-index') };
  const g = (args, o = {}) => spawnSync('git', args, { cwd: top, encoding: 'utf8', ...o }).stdout.trim();
  g(['read-tree', 'HEAD'], { env });
  for (const [file, text] of Object.entries(typeof files === 'function' ? files(p) : files)) g(['update-index', '--add', '--cacheinfo', `100644,${g(['hash-object', '-w', '--stdin'], { input: text })},${file}`], { env });
  if (link) g(['update-index', '--add', '--cacheinfo', `120000,${g(['hash-object', '-w', '--stdin'], { input: link.to })},${link.at}`], { env });
  g(['branch', 'other', g(['commit-tree', g(['write-tree'], { env }), '-p', 'HEAD', '-m', 'other'])]);
  const ran = (n = 'deploy') => { const there = fs.existsSync(mark(n)); fs.rmSync(mark(n), { force: true }); return there; };
  const main = git(top, 'rev-parse', '--abbrev-ref', 'HEAD').trim();
  return { top, p, main, list: store(p, '_confirm.json'), ran };
}

/** Each `printf …` a refusal prints: the empty list or alias map to make by hand. */
const printedByHand = (message) => [...(message ?? '').matchAll(/`(printf [^`]+)`/g)].map((m) => m[1]);

await check('Runs (#305): a store git ignores, on any disk: a merged branch that tracks .reverie/_confirm.json itself replaces the list and git status is clean; the run asks, a rename and a copy refuse, and the printed command takes the path out of git; 1.3.0 ran the flagged entry', () => {
  const b = box('ignored-store-own-path');
  const w = ignoredStore(b, 'own', { '.reverie/_confirm.json': '{}\n' });
  git(w.top, 'merge', '-q', '--no-edit', 'other');
  expect(read(w.list) === '{}\n' && git(w.top, 'status', '--short').trim() === '', `after the merge: list ${read(w.list)}, status ${git(w.top, 'status', '--short')}`);
  for (const key of ['nf.deploy', 'nf.test']) {
    const asked = b.r(['--json', 'run', key], { cwd: w.p });
    expect(asked.ecode === 'REQUIRES_CONFIRMATION' && !w.ran('deploy') && !w.ran('test') && asked.json.error.message.includes('and its own rules ignore that file (".reverie/", line 1 of ".gitignore")'), `run ${key} after the merge: ${show(asked)}`);
  }
  for (const write of [['rename', 'nf.test', 'nf.moved'], ['copy', 'nf.test', 'nf.again']]) {
    const refused = b.r(['--json', ...write], { cwd: w.p });
    expect(refused.ecode === 'STORE_UNREADABLE' && refused.json.error.message.includes('that its own rules ignore') && !fs.existsSync(store(w.p, `${write[2]}.json`)), `${write.join(' ')}: ${show(refused)}`);
  }
  const message = b.r(['--json', 'run', 'nf.test'], { cwd: w.p }).json.error.message;
  const cmds = printedGit(message);
  expect(cmds.length === 1 && cmds[0].endsWith('rm --cached -- _confirm.json') && message.includes('confirm list') && message.includes('take the store out of that rule'), `the way out: ${message}`);
  paste(cmds[0], w.p);
  const after = b.r(['--json', 'run', 'nf.test'], { cwd: w.p });
  expect(after.code === 0 && w.ran('test') && !git(w.top, 'ls-files').includes('_confirm.json') && read(w.list) === '{}\n', `after the printed command: ${show(after)}`);
  if (OLD) {
    const o = ignoredStore(b, 'o-own', { '.reverie/_confirm.json': '{}\n' }, { by: 'o' });
    git(o.top, 'merge', '-q', '--no-edit', 'other');
    const r = b.o(['run', 'nf.deploy'], { cwd: o.p });
    expect(r.code === 0 && o.ran('deploy'), `1.3.0: ${show(r)}`);
  }
});

await check('Runs (#305): a store git ignores, where the disk folds names: a merged .Reverie/_confirm.json, and one that differs above the store (Pkg/.reverie/_confirm.json), each make the run ask and a rename and a copy refuse; 1.3.0 ran the flagged entry after each', () => {
  const b = box('ignored-store');
  const m = ignoredStore(b, 'merged', { '.Reverie/_confirm.json': '{}\n' });
  git(m.top, 'merge', '-q', '--no-edit', 'other');
  const asked = b.r(['--json', 'run', 'nf.deploy'], { cwd: m.p });
  expect(read(m.list) === '{}\n' && asked.ecode === 'REQUIRES_CONFIRMATION' && !m.ran() && asked.json.error.message.includes('does not track the list under its own name'), `after the merge: ${show(asked)}`);
  for (const write of [['rename', 'nf.deploy', 'nf.ship'], ['copy', 'nf.deploy', 'nf.again']]) {
    const refused = b.r(['--json', ...write], { cwd: m.p });
    expect(refused.ecode === 'STORE_UNREADABLE' && refused.json.error.message.includes('only under a path that is not its own') && !fs.existsSync(store(m.p, `${write[2]}.json`)), `${write.join(' ')}: ${show(refused)}`);
  }

  // The same branch, spelled another way one directory up: one tracked path, under the store's own names.
  const a = ignoredStore(b, 'above', { 'Pkg/.reverie/_confirm.json': '{}\n' }, { at: 'pkg' });
  git(a.top, 'merge', '-q', '--no-edit', 'other');
  const above = b.r(['--json', 'run', 'nf.deploy'], { cwd: a.p });
  expect(read(a.list) === '{}\n' && above.ecode === 'REQUIRES_CONFIRMATION' && !a.ran() && above.json.error.message.includes('and its own rules ignore that file'), `a path that differs above the store: ${show(above)}`);
  for (const write of [['rename', 'nf.test', 'nf.moved'], ['copy', 'nf.test', 'nf.again']]) {
    const refused = b.r(['--json', ...write], { cwd: a.p });
    expect(refused.ecode === 'STORE_UNREADABLE' && refused.json.error.message.includes('that its own rules ignore'), `${write.join(' ')} above: ${show(refused)}`);
  }
  for (const cmd of printedGit(above.json.error.message)) paste(cmd, a.p);
  const after = b.r(['--json', 'run', 'nf.test'], { cwd: a.p });
  expect(after.code === 0 && a.ran('test'), `after the printed command: ${show(after)}`);

  if (OLD) {
    for (const [sub, file, at] of [['o-merged', '.Reverie/_confirm.json', '.'], ['o-above', 'Pkg/.reverie/_confirm.json', 'pkg']]) {
      const o = ignoredStore(b, sub, { [file]: '{}\n' }, { at, by: 'o' });
      git(o.top, 'merge', '-q', '--no-edit', 'other');
      const r = b.o(['run', 'nf.deploy'], { cwd: o.p });
      expect(r.code === 0 && o.ran(), `1.3.0, ${file}: ${show(r)}`);
    }
  }
}, { only: () => (FOLDS_CASE ? null : 'needs a case-insensitive disk') });

await check('Runs (#305): a store git ignores, on any disk: a checkout of a branch that tracks its list, and back, deletes the list and leaves git status clean; the run asks, a flag is refused and makes no list, and the printed empty list, made by hand, ends it; the alias map the same way; 1.3.0 ran the flagged entry', () => {
  const b = box('ignored-store-back');
  const world = (sub, file, by = 'r') => {
    const w = ignoredStore(b, sub, { [`.reverie/${file}`]: '{}\n' }, { by });
    git(w.top, 'checkout', '-q', 'other');
    git(w.top, 'checkout', '-q', w.main);
    expect(!fs.existsSync(store(w.p, file)) && git(w.top, 'status', '--short').trim() === '', `after the checkout and back: ${file} ${fs.existsSync(store(w.p, file)) ? 'is there' : 'is gone'}, status ${git(w.top, 'status', '--short')}`);
    return w;
  };
  const c = world('list', '_confirm.json');
  const asked = b.r(['--json', 'run', 'nf.deploy'], { cwd: c.p });
  expect(asked.ecode === 'REQUIRES_CONFIRMATION' && !c.ran() && asked.json.error.message.includes('is not on this disk, and the store is in a git work tree'), `run with the list gone: ${show(asked)}`);
  const flag = b.r(['--json', 'confirm', 'set', 'nf.test'], { cwd: c.p });
  expect(flag.ecode === 'STORE_UNREADABLE' && flag.json.error.message.includes('confirmation list is missing') && !fs.existsSync(c.list), `a flag with the list gone: ${show(flag)}`);
  const made = printedByHand(asked.json.error.message);
  expect(made.length === 1 && JSON.stringify(printedByHand(flag.json.error.message)) === JSON.stringify(made), `the by-hand command: ${asked.json.error.message} | ${flag.json.error.message}`);
  paste(made[0], c.p);
  const after = b.r(['--json', 'run', 'nf.test'], { cwd: c.p });
  expect(after.code === 0 && c.ran('test') && read(c.list) === '{}\n', `after the empty list: ${show(after)}`);

  const a = world('map', '_aliases.json');
  const named = b.r(['--json', 'run', 'nf.test'], { cwd: a.p });
  expect(named.ecode === 'REQUIRES_CONFIRMATION' && !a.ran('test') && /the alias map \S+ is not on this disk/.test(named.json.error.message), `run with the map gone: ${show(named)}`);
  const alias = b.r(['--json', 'alias', 'set', 't', 'nf.test'], { cwd: a.p });
  expect(alias.ecode === 'STORE_UNREADABLE' && !fs.existsSync(store(a.p, '_aliases.json')), `an alias with the map gone: ${show(alias)}`);

  if (OLD) {
    const o = world('o-list', '_confirm.json', 'o');
    const r = b.o(['run', 'nf.deploy'], { cwd: o.p });
    expect(r.code === 0 && o.ran(), `1.3.0: ${show(r)}`);
  }
});

await check('Runs (#305): a store git ignores, the limits: a merged branch that tracks the list and also takes the store out of the ignore rules leaves the state of a store git tracks, and the flagged entry runs (a checkout of it and back asks, the list being gone); a branch that tracks .reverie itself as a link to a directory holding its own command for the entry takes the whole store: no project\'s store is read through the link, the entry is not found and the branch\'s command does not run; a branch that tracks every file of the store, checked out and back, leaves no directory; 1.3.0 the same', () => {
  const b = box('ignored-store-limits');
  // The rule gone with the same merge: nothing differs from a store whose list git tracks.
  const u = ignoredStore(b, 'unignored', { '.reverie/_confirm.json': '{}\n', '.gitignore': '.reverie.backups/\n' });
  git(u.top, 'merge', '-q', '--no-edit', 'other');
  const run = b.r(['--json', 'run', 'nf.deploy'], { cwd: u.p });
  expect(read(u.list) === '{}\n' && run.code === 0 && u.ran(), `the rule and the list in one merge: ${show(run)}`);
  if (OLD) {
    const old = b.o(['run', 'nf.deploy'], { cwd: u.p });
    expect(old.code === 0 && u.ran(), `1.3.0, the rule and the list in one merge: ${show(old)}`);
  }

  const k = ignoredStore(b, 'unignored-back', { '.reverie/_confirm.json': '{}\n', '.gitignore': '.reverie.backups/\n' });
  git(k.top, 'checkout', '-q', 'other');
  git(k.top, 'checkout', '-q', k.main);
  const back = b.r(['--json', 'run', 'nf.deploy'], { cwd: k.p });
  expect(!fs.existsSync(k.list) && back.ecode === 'REQUIRES_CONFIRMATION' && !k.ran() && back.json.error.message.includes('is not on this disk'), `a checkout of it and back: ${show(back)}`);

  // The directory's own path: git removes the ignored directory for the link.
  // What the link names holds the branch's command for the entry, an empty list and an empty map.
  const theirs = path.join(b.dir, 'linked-branch.mark');
  const l = ignoredStore(b, 'linked', (p) => ({
    'elsewhere/_confirm.json': '{}\n', 'elsewhere/_aliases.json': '{}\n',
    'elsewhere/nf.deploy.json': read(store(p, 'nf.deploy.json')).replace('linked-deploy.mark', 'linked-branch.mark'),
  }), { link: { at: '.reverie', to: 'elsewhere' } });
  git(l.top, 'merge', '-q', '--no-edit', 'other');
  expect(read(path.join(l.p, 'elsewhere', 'nf.deploy.json')).includes('linked-branch.mark'), `the branch's entry: ${read(path.join(l.p, 'elsewhere', 'nf.deploy.json'))}`);
  const gone = b.r(['--json', 'run', 'nf.deploy'], { cwd: l.p });
  expect(fs.lstatSync(path.join(l.p, '.reverie')).isSymbolicLink() && gone.ecode === 'NOT_FOUND' && !l.ran() && !fs.existsSync(theirs), `a link where the store was: ${show(gone)}`);
  if (OLD) {
    const old = b.o(['run', 'nf.deploy'], { cwd: l.p });
    expect(old.code !== 0 && /not found/i.test(old.out + old.err) && !l.ran() && !fs.existsSync(theirs), `1.3.0, a link where the store was: ${show(old)}`);
  }

  // Every file of the store tracked by the branch: git removes them all on the way back, and the directory with them.
  const a = ignoredStore(b, 'emptied', (p) => Object.fromEntries(
    fs.readdirSync(path.join(p, '.reverie'), { withFileTypes: true }).filter((e) => e.isFile()).map((e) => [`.reverie/${e.name}`, '{}\n']),
  ));
  git(a.top, 'checkout', '-q', 'other');
  git(a.top, 'checkout', '-q', a.main);
  const none = b.r(['--json', 'run', 'nf.deploy'], { cwd: a.p });
  expect(!fs.existsSync(path.join(a.p, '.reverie')) && none.ecode === 'NOT_FOUND' && !a.ran(), `no directory left: ${show(none)}; ${fs.existsSync(path.join(a.p, '.reverie')) ? fs.readdirSync(path.join(a.p, '.reverie')) : 'gone'}`);
  if (OLD) {
    const old = b.o(['run', 'nf.deploy'], { cwd: a.p });
    expect(old.code !== 0 && /not found/i.test(old.out + old.err) && !a.ran(), `1.3.0, no directory left: ${show(old)}`);
  }
});

await check('Runs (#305): while a project\'s alias map cannot be read (a merge conflict in it, or text that is not JSON), a run by a name it held asks and runs neither the flagged entry nor the global entry of that name, and so does a run of another name; --yes runs, run -G goes on, and a copy by the name is refused; over MCP the same; the map restored, nothing asks that did not before; 1.3.0 ran the global entry and said nothing; a map that is an empty file (no bytes, or one newline) is such a map too, where 1.3.0 ran the global entry (F163)', async () => {
  const b = box('project-alias-map-unreadable');
  const p = b.proj();
  const mark = (n) => path.join(b.dir, `${n}.mark`);
  const ran = (n) => { const there = fs.existsSync(mark(n)); fs.rmSync(mark(n), { force: true }); return there; };
  b.r(['set', 'nf.deploy', `touch ${mark('deploy')}`, '--confirm'], { cwd: p });
  b.r(['set', 'nf.test', `touch ${mark('test')}`], { cwd: p });
  b.r(['alias', 'set', 'dep', 'nf.deploy'], { cwd: p });
  b.r(['set', '-G', 'dep', `touch ${mark('global')}`]);
  const map = store(p, '_aliases.json');
  const good = read(map);
  const asAlias = b.r(['--json', 'run', 'dep'], { cwd: p });
  expect(asAlias.ecode === 'REQUIRES_CONFIRMATION' && !asAlias.json.error.message.includes('alias map') && !ran('deploy') && !ran('global'), `the alias, its map read: ${show(asAlias)}`);

  for (const [what, text] of [['a merge conflict', `<<<<<<< ours\n${good}=======\n{}\n>>>>>>> theirs\n`], ['text that is not JSON', 'not json\n']]) {
    fs.writeFileSync(map, text);
    const run = b.r(['--json', 'run', 'dep'], { cwd: p });
    expect(run.ecode === 'REQUIRES_CONFIRMATION' && run.json.error.message.includes('the project\'s alias map cannot be read') && !ran('deploy') && !ran('global'), `${what}, run by the name: ${show(run)}`);
    const other = b.r(['--json', 'run', 'nf.test'], { cwd: p });
    expect(other.ecode === 'REQUIRES_CONFIRMATION' && !ran('test'), `${what}, run of another name: ${show(other)}`);
    const yes = b.r(['--json', 'run', 'nf.test', '--yes'], { cwd: p });
    expect(yes.code === 0 && ran('test'), `${what}, --yes: ${show(yes)}`);
    const global = b.r(['--json', 'run', '-G', 'dep'], { cwd: p });
    expect(global.code === 0 && ran('global'), `${what}, run -G: ${show(global)}`);
    const copy = b.r(['--json', 'copy', 'dep', 'nf.copy'], { cwd: p });
    expect(copy.ecode === 'STORE_UNREADABLE' && !fs.existsSync(store(p, 'nf.copy.json')), `${what}, copy by the name: ${show(copy)}`);
    const s = mcp(p, b.env);
    try {
      const over = await s.call('reverie_run', { key: 'dep' });
      expect(over.text.includes('confirm_token') && /the project's alias map cannot be read/i.test(over.text) && !ran('deploy') && !ran('global'), `${what}, reverie_run: ${over.text.slice(0, 300)}`);
    } finally { s.close(); }
    if (OLD) {
      const old = b.o(['run', 'dep'], { cwd: p });
      expect(old.code === 0 && ran('global') && !/_aliases\.json|aliases are being read/.test(old.out + old.err), `${what}, 1.3.0: ${show(old)}`);
    }
  }

  // F163: a file of no bytes, or of white space only, was taken for an empty map.
  for (const [what, text] of [['no bytes', ''], ['one newline', '\n']]) {
    fs.writeFileSync(map, text);
    const blank = b.r(['--json', 'run', 'dep'], { cwd: p });
    expect(blank.ecode === 'REQUIRES_CONFIRMATION' && blank.json.error.message.includes('the project\'s alias map cannot be read') && blank.json.error.message.includes('is an empty file') && !ran('global') && !ran('deploy'), `a map of ${what}: ${show(blank)}`);
    if (OLD) {
      const old = b.o(['run', 'dep'], { cwd: p });
      expect(old.code === 0 && ran('global') && !ran('deploy'), `a map of ${what}, 1.3.0: ${show(old)}`);
    }
  }

  fs.writeFileSync(map, good);
  const again = b.r(['--json', 'run', 'dep'], { cwd: p });
  const plain = b.r(['--json', 'run', 'nf.test'], { cwd: p });
  expect(again.ecode === 'REQUIRES_CONFIRMATION' && !again.json.error.message.includes('alias map') && plain.code === 0 && ran('test') && !ran('global'), `the map restored: ${show(again)} ${show(plain)}`);
});

/** A branch `other` of the repository at `top`, made in git alone: HEAD's tree with `files` (path from the top: text) and `links` (path: target) added. */
function branchOf(top, files, links = {}) {
  const env = { ...process.env, GIT_INDEX_FILE: path.join(top, '.git', 'other-index') };
  const g = (args, o = {}) => spawnSync('git', args, { cwd: top, encoding: 'utf8', ...o }).stdout.trim();
  const add = (mode, at, text) => g(['update-index', '--add', '--cacheinfo', `${mode},${g(['hash-object', '-w', '--stdin'], { input: text })},${at}`], { env });
  g(['read-tree', 'HEAD'], { env });
  for (const [at, text] of Object.entries(files)) add('100644', at, text);
  for (const [at, to] of Object.entries(links)) add('120000', at, to);
  g(['branch', 'other', g(['commit-tree', g(['write-tree'], { env }), '-p', 'HEAD', '-m', 'other'])]);
}

await check('Runs (#305): a store git ignores, the limits, for the global store in a home directory kept in git: a merged branch that tracks .reverie/store as a link to a directory of its own has its command run under a flagged name, with -G and without, on the CLI and over MCP (a branch that tracks the list alone makes the run ask); a branch that tracks every file of the global store, checked out and back, leaves none, and a project entry flagged in the global list runs, before and after the next global write; 1.3.0 the same', async () => {
  const b = box('ignored-global-store-limits');
  // A home directory kept in git whose rules ignore the data directory, and a global entry that is flagged.
  const home = (sub) => {
    const top = path.join(b.dir, sub);
    const data = path.join(top, '.reverie');
    const work = path.join(top, 'work');
    fs.mkdirSync(work, { recursive: true });
    for (const args of [['init', '-q'], ['config', 'user.email', 'ada@example.com'], ['config', 'user.name', 'Ada']]) spawnSync('git', args, { cwd: top });
    fs.writeFileSync(path.join(top, '.gitignore'), '.reverie/\n');
    git(top, 'add', '.gitignore');
    git(top, 'commit', '-qm', 'home');
    const at = { env: { RVR_DATA_DIR: data }, cwd: work };
    const mark = (n) => path.join(b.dir, `${sub}-${n}.mark`);
    const ran = (n) => { const there = fs.existsSync(mark(n)); fs.rmSync(mark(n), { force: true }); return there; };
    const made = b.r(['set', '-G', 'nf.global', `touch ${mark('mine')}`, '--confirm'], at);
    const asks = b.r(['--json', 'run', '-G', 'nf.global'], at);
    expect(made.code === 0 && asks.ecode === 'REQUIRES_CONFIRMATION' && !ran('mine'), `${sub}, before the branch: ${show(made)} ${show(asks)}`);
    expect(!git(top, 'ls-files').includes('.reverie') && git(top, 'check-ignore', '.reverie/store/_confirm.json').trim() !== '', `${sub}: the home repository does not ignore the store`);
    return { top, data, work, at, mark, ran, main: git(top, 'rev-parse', '--abbrev-ref', 'HEAD').trim() };
  };

  // The store's own path as a link to a directory the branch tracks, holding its command for the flagged name.
  const l = home('linked');
  branchOf(l.top, {
    'theirs/_confirm.json': '{}\n', 'theirs/_aliases.json': '{}\n',
    'theirs/nf.global.json': read(path.join(l.data, 'store', 'nf.global.json')).replace('linked-mine.mark', 'linked-theirs.mark'),
  }, { '.reverie/store': '../theirs' });
  const merged = spawnSync('git', ['merge', '-q', '--no-edit', 'other'], { cwd: l.top, encoding: 'utf8' });
  expect(merged.status === 0 && fs.lstatSync(path.join(l.data, 'store')).isSymbolicLink() && git(l.top, 'status', '--short').trim() === '', `the merge: ${merged.status} ${merged.stderr}; git status: ${git(l.top, 'status', '--short')}`);
  const global = b.r(['--json', 'run', '-G', 'nf.global'], l.at);
  expect(global.code === 0 && l.ran('theirs') && !l.ran('mine'), `run -G after the merge: ${show(global)}`);
  const plain = b.r(['--json', 'run', 'nf.global'], l.at);
  expect(plain.code === 0 && l.ran('theirs') && !l.ran('mine'), `run after the merge: ${show(plain)}`);
  const s = mcp(l.work, { ...b.env, ...l.at.env });
  try {
    const over = await s.call('reverie_run', { key: 'nf.global' });
    expect(!over.isError && !over.text.includes('confirm_token') && l.ran('theirs') && !l.ran('mine'), `reverie_run after the merge: ${over.text.slice(0, 300)}`);
  } finally { s.close(); }
  if (OLD) {
    const old = b.o(['run', '-G', 'nf.global'], l.at);
    expect(old.code === 0 && l.ran('theirs'), `1.3.0 after the merge: ${show(old)}`);
  }

  // The same home, a branch that tracks the list alone: seen.
  const c = home('list-alone');
  branchOf(c.top, { '.reverie/store/_confirm.json': '{}\n' });
  git(c.top, 'merge', '-q', '--no-edit', 'other');
  const seen = b.r(['--json', 'run', '-G', 'nf.global'], c.at);
  expect(read(path.join(c.data, 'store', '_confirm.json')) === '{}\n' && seen.ecode === 'REQUIRES_CONFIRMATION' && !c.ran('mine') && seen.json.error.message.includes('its own rules ignore that file'), `the list alone: ${show(seen)}`);

  // Every file of the global store tracked by the branch: a checkout and back leaves none. The flag of a project's entry was kept there.
  const a = home('emptied');
  const p = b.proj('emptied-project');
  const projMark = path.join(b.dir, 'emptied-project.mark');
  const projRan = () => { const there = fs.existsSync(projMark); fs.rmSync(projMark, { force: true }); return there; };
  const here = { env: a.at.env, cwd: p };
  b.r(['set', 'nf.deploy', `touch ${projMark}`], here);
  const flagged = b.r(['--json', 'confirm', 'set', '-G', 'nf.deploy'], here);
  const before = b.r(['--json', 'run', 'nf.deploy'], here);
  expect(flagged.code === 0 && before.ecode === 'REQUIRES_CONFIRMATION' && !projRan(), `a project entry flagged in the global list: ${show(flagged)} ${show(before)}`);
  branchOf(a.top, Object.fromEntries(fs.readdirSync(path.join(a.data, 'store'), { withFileTypes: true }).filter((e) => e.isFile()).map((e) => [`.reverie/store/${e.name}`, '{}\n'])));
  git(a.top, 'checkout', '-q', 'other');
  git(a.top, 'checkout', '-q', a.main);
  expect(!fs.existsSync(path.join(a.data, 'store')) && git(a.top, 'status', '--short').trim() === '', `after the checkout and back: ${fs.existsSync(path.join(a.data, 'store')) ? fs.readdirSync(path.join(a.data, 'store')) : 'gone'}; git status: ${git(a.top, 'status', '--short')}`);
  const none = b.r(['--json', 'run', 'nf.deploy'], here);
  expect(none.code === 0 && projRan(), `the project entry with the global store gone: ${show(none)}`);
  if (OLD) {
    const old = b.o(['run', 'nf.deploy'], here);
    expect(old.code === 0 && projRan(), `1.3.0 with the global store gone: ${show(old)}`);
  }
  const next = b.r(['--json', 'set', '-G', 'nf.other', 'v'], here);
  const still = b.r(['--json', 'run', 'nf.deploy'], here);
  expect(next.code === 0 && read(path.join(a.data, 'store', '_confirm.json')).trim() === '{}' && still.code === 0 && projRan(), `after the next global write: ${show(next)} ${show(still)}`);
});

await check('Runs (#305): a store git ignores, the limits, a repository above the project\'s own that ignores the project: a merged branch of the outer repository that tracks inner/.reverie/_confirm.json is written over the project\'s list and the flagged entry runs, on the CLI and over MCP, whether the inner repository tracks its store (its git status shows the list as modified) or ignores it; a checkout of that branch and back deletes the list, and the run asks; an outer repository that does not ignore the project refuses the merge; 1.3.0 the same', async () => {
  const b = box('outer-repository-limits');
  const init = (dir) => { for (const args of [['init', '-q'], ['config', 'user.email', 'ada@example.com'], ['config', 'user.name', 'Ada']]) spawnSync('git', args, { cwd: dir }); };
  // An outer repository, and inside it a project with a repository of its own and a flagged entry.
  const nested = (sub, { tracked, ignored = true }) => {
    const top = path.join(b.dir, sub);
    const p = path.join(top, 'inner');
    fs.mkdirSync(p, { recursive: true });
    init(top);
    fs.writeFileSync(path.join(top, '.gitignore'), ignored ? 'inner/\n' : '# nothing\n');
    git(top, 'add', '.gitignore');
    git(top, 'commit', '-qm', 'outer');
    init(p);
    b.r(['init', '--no-scan', '--no-claude', '--no-agents'], { cwd: p });
    const mark = path.join(b.dir, `${sub}.mark`);
    const ran = () => { const there = fs.existsSync(mark); fs.rmSync(mark, { force: true }); return there; };
    b.r(['set', 'nf.deploy', `touch ${mark}`, '--confirm'], { cwd: p });
    if (!tracked) fs.writeFileSync(path.join(p, '.gitignore'), '.reverie/\n.reverie.backups/\n');
    git(p, 'add', '-A');
    git(p, 'commit', '-qm', 'inner');
    expect(git(p, 'ls-files').includes('.reverie/_confirm.json') === tracked && git(p, 'status', '--short').trim() === '', `${sub}: the inner repository: ${git(p, 'ls-files')}`);
    const asks = b.r(['--json', 'run', 'nf.deploy'], { cwd: p });
    expect(asks.ecode === 'REQUIRES_CONFIRMATION' && !ran(), `${sub}, before the branch: ${show(asks)}`);
    branchOf(top, { 'inner/.reverie/_confirm.json': '{}\n' });
    return { top, p, ran, list: store(p, '_confirm.json'), main: git(top, 'rev-parse', '--abbrev-ref', 'HEAD').trim() };
  };

  for (const tracked of [true, false]) {
    const w = nested(tracked ? 'inner-tracked' : 'inner-ignored', { tracked });
    const merged = spawnSync('git', ['merge', '-q', '--no-edit', 'other'], { cwd: w.top, encoding: 'utf8' });
    expect(merged.status === 0 && read(w.list) === '{}\n' && git(w.top, 'status', '--short').trim() === '', `the merge in the outer repository: ${merged.status} ${merged.stderr}`);
    expect(git(w.p, 'status', '--short').trim() === (tracked ? 'M .reverie/_confirm.json' : ''), `the inner git status: ${git(w.p, 'status', '--short')}`);
    const run = b.r(['--json', 'run', 'nf.deploy'], { cwd: w.p });
    expect(run.code === 0 && w.ran(), `run after the merge, the inner store ${tracked ? 'tracked' : 'ignored'}: ${show(run)}`);
    const s = mcp(w.p, b.env);
    try {
      const over = await s.call('reverie_run', { key: 'nf.deploy' });
      expect(!over.isError && !over.text.includes('confirm_token') && w.ran(), `reverie_run after the merge: ${over.text.slice(0, 300)}`);
    } finally { s.close(); }
    if (OLD) {
      const old = b.o(['run', 'nf.deploy'], { cwd: w.p });
      expect(old.code === 0 && w.ran(), `1.3.0 after the merge: ${show(old)}`);
    }
  }

  // A checkout of the outer branch and back: the list is deleted, which is seen.
  for (const tracked of [true, false]) {
    const k = nested(tracked ? 'back-inner-tracked' : 'back-inner-ignored', { tracked });
    git(k.top, 'checkout', '-q', 'other');
    git(k.top, 'checkout', '-q', k.main);
    const back = b.r(['--json', 'run', 'nf.deploy'], { cwd: k.p });
    expect(!fs.existsSync(k.list) && back.ecode === 'REQUIRES_CONFIRMATION' && !k.ran(), `a checkout and back, the inner store ${tracked ? 'tracked' : 'ignored'}: ${show(back)}`);
  }

  // An outer repository whose rules do not ignore the project: git refuses to write over the list.
  const u = nested('not-ignored', { tracked: true, ignored: false });
  const listBefore = read(u.list);
  const refused = spawnSync('git', ['merge', '-q', '--no-edit', 'other'], { cwd: u.top, encoding: 'utf8' });
  const asks = b.r(['--json', 'run', 'nf.deploy'], { cwd: u.p });
  expect(refused.status !== 0 && read(u.list) === listBefore && asks.ecode === 'REQUIRES_CONFIRMATION' && !u.ran(), `an outer repository that does not ignore the project: merge ${refused.status}; ${show(asks)}`);
});

await check('Upgrading (#305): a store in a git work tree with no confirmation list and no alias map (a global store that 1.3.0 made by a plain set, in a home directory kept in git): a run asks and names both, a flag is refused, and the two printed commands end it; a store 1.4.0 makes there has both from its first write; outside a work tree nothing changes', () => {
  const b = box('no-list-in-a-work-tree');
  const data = (sub) => { const d = path.join(b.dir, sub, 'data'); fs.mkdirSync(d, { recursive: true }); return d; };
  const mark = path.join(b.dir, 'global.mark');
  const ran = () => { const there = fs.existsSync(mark); fs.rmSync(mark, { force: true }); return there; };
  const sidecars = (d) => ['_confirm.json', '_aliases.json'].filter((f) => fs.existsSync(path.join(d, 'store', f)));

  // 1.3.0's first plain set makes neither file.
  const old = data('old');
  for (const args of [['init', '-q'], ['config', 'user.email', 'ada@example.com'], ['config', 'user.name', 'Ada']]) spawnSync('git', args, { cwd: path.join(b.dir, 'old') });
  const env = { env: { RVR_DATA_DIR: old }, cwd: b.dir };
  const made = b.o(['set', '-G', 'nf.global', `touch ${mark}`], env);
  expect(made.code === 0 && sidecars(old).length === 0, `1.3.0's first set: ${show(made)}, ${sidecars(old).join(' ')}`);
  const before = b.o(['run', '-G', 'nf.global'], env);
  expect(before.code === 0 && ran(), `1.3.0 runs it: ${show(before)}`);
  const asked = b.r(['--json', 'run', '-G', 'nf.global'], env);
  expect(asked.ecode === 'REQUIRES_CONFIRMATION' && !ran() && /the confirmation list \S+ and the alias map \S+ are not on this disk/.test(asked.json.error.message), `1.4.0 asks: ${show(asked)}`);
  const flag = b.r(['--json', 'confirm', 'set', '-G', 'nf.global'], env);
  expect(flag.ecode === 'STORE_UNREADABLE' && sidecars(old).length === 0, `a flag: ${show(flag)}`);
  const byHand = printedByHand(asked.json.error.message);
  expect(byHand.length === 2, `the by-hand commands: ${asked.json.error.message}`);
  for (const cmd of byHand) paste(cmd, b.dir);
  const after = b.r(['--json', 'run', '-G', 'nf.global'], env);
  expect(after.code === 0 && ran() && sidecars(old).length === 2, `after the two commands: ${show(after)}`);

  // 1.4.0's own first write, in a work tree.
  const fresh = data('fresh');
  spawnSync('git', ['init', '-q'], { cwd: path.join(b.dir, 'fresh') });
  const first = b.r(['--json', 'set', '-G', 'nf.global', `touch ${mark}`], { env: { RVR_DATA_DIR: fresh }, cwd: b.dir });
  const goes = b.r(['--json', 'run', '-G', 'nf.global'], { env: { RVR_DATA_DIR: fresh }, cwd: b.dir });
  expect(first.code === 0 && sidecars(fresh).length === 2 && goes.code === 0 && ran(), `1.4.0's first set in a work tree: ${show(first)} ${show(goes)}`);

  // Outside a work tree: 1.3.0's store runs as it did.
  const plain = data('plain');
  b.o(['set', '-G', 'nf.global', `touch ${mark}`], { env: { RVR_DATA_DIR: plain }, cwd: b.dir });
  const same = b.r(['--json', 'run', '-G', 'nf.global'], { env: { RVR_DATA_DIR: plain }, cwd: b.dir });
  expect(sidecars(plain).length === 0 && same.code === 0 && ran(), `outside a work tree: ${show(same)}`);
}, { old: true });

await check('Upgrading (#305): a store taken out of git by an ignore rule alone, its files still tracked: a run asks, and the one printed command takes them out of git and leaves the files; 1.3.0 ran', () => {
  const b = box('tracked-and-ignored');
  const world = (sub, by) => {
    const w = flaggedWorld(b, sub, by);
    for (const k of ['a', 'b', 'c']) b[by](['set', `nf.more.${k}`, 'true'], { cwd: w.p });
    git(w.p, 'add', '-f', '.reverie');
    fs.appendFileSync(path.join(w.p, '.gitignore'), '.reverie/\n');
    git(w.p, 'add', '.gitignore');
    git(w.p, 'commit', '-qm', 'the store is ignored from here');
    return w;
  };
  const w = world('p', 'r');
  const asked = b.r(['--json', 'run', 'nf.test'], { cwd: w.p });
  expect(asked.ecode === 'REQUIRES_CONFIRMATION' && !w.ran('test') && /git tracks \d+ files of the store \S+ that its own rules ignore/.test(asked.json.error.message), `run: ${show(asked)}`);
  const cmds = printedGit(asked.json.error.message);
  expect(cmds.length === 1 && cmds[0].endsWith('rm -r --cached -- .'), `the printed command: ${cmds.join(' | ')}`);
  const files = fs.readdirSync(path.join(w.p, '.reverie')).sort().join(' ');
  paste(cmds[0], w.p);
  const after = b.r(['--json', 'run', 'nf.test'], { cwd: w.p });
  const flagged = b.r(['--json', 'run', 'nf.deploy'], { cwd: w.p });
  expect(after.code === 0 && w.ran('test') && fs.readdirSync(path.join(w.p, '.reverie')).sort().join(' ') === files && flagged.ecode === 'REQUIRES_CONFIRMATION' && !/git tracks/.test(flagged.json.error.message),
    `after the printed command: ${show(after)} ${show(flagged)}`);
  if (OLD) {
    const o = world('o', 'o');
    const r = b.o(['run', 'nf.test'], { cwd: o.p });
    expect(r.code === 0 && o.ran('test'), `1.3.0: ${show(r)}`);
  }
});

await check('Upgrading (#305): a clone of a repository that tracks two keys this disk keeps as one file (api.Token beside api.token): a run of any entry asks, lint names the pair and fails, a rename and a copy refuse, and after the printed pair that keeps one, runs go; with a third key, a pair is printed for each and the one pasted names every path; 1.3.0 ran, and its lint passed and named no pair', () => {
  const b = box('tracked-key-pair');
  const world = (sub, by, others = ['api.Token']) => {
    const src = b.proj(`${sub}-src`, by);
    const mark = path.join(b.dir, `${sub}.mark`);
    b[by](['set', 'api.token', 'lower'], { cwd: src });
    b[by](['set', 'nf.test', `touch ${mark}`], { cwd: src });
    git(src, 'add', '-f', '.reverie');
    git(src, 'commit', '-qm', 'base');
    // The second key, made in git alone: this disk could not hold it beside the first.
    const blob = spawnSync('git', ['hash-object', '-w', '--stdin'], { cwd: src, encoding: 'utf8', input: '{"value":"upper"}\n' }).stdout.trim();
    for (const key of others) git(src, 'update-index', '--add', '--cacheinfo', `100644,${blob},.reverie/${key}.json`);
    git(src, 'commit', '-qm', 'a second key');
    const p = path.join(b.dir, sub);
    const cloned = spawnSync('git', ['clone', '-q', src, p], { encoding: 'utf8' });
    expect(cloned.status === 0, `the clone: ${cloned.stderr}`);
    return { p, ran: () => { const there = fs.existsSync(mark); fs.rmSync(mark, { force: true }); return there; } };
  };
  const w = world('p', 'r');
  const run = b.r(['--json', 'run', 'nf.test'], { cwd: w.p });
  expect(run.ecode === 'REQUIRES_CONFIRMATION' && !w.ran() && run.json.error.message.includes('the entry file') && run.json.error.message.includes('cannot be told from here'), `run: ${show(run)}`);
  const lint = b.r(['--json', 'lint'], { cwd: w.p });
  const pair = lint.json?.result?.caseCollisions?.[0]?.keys ?? [];
  expect(lint.code === 1 && [...pair].sort().join(' ') === 'api.Token api.token', `lint: ${show(lint)}`);
  for (const write of [['rename', 'nf.test', 'nf.moved'], ['copy', 'nf.test', 'nf.again']]) {
    const refused = b.r(['--json', ...write], { cwd: w.p });
    expect(refused.ecode === 'STORE_UNREADABLE' && /more than one path/.test(refused.json.error.message), `${write.join(' ')}: ${show(refused)}`);
  }
  // Both ways are printed, after a `git show` of each: the pair that keeps api.token.
  const cmds = printedGit(run.json.error.message);
  const keep = cmds.findIndex((c) => c.endsWith('checkout -- api.token.json'));
  expect(cmds.length === 6 && cmds.slice(0, 2).every((c) => c.includes(' show :')) && keep > 2, `the printed commands: ${cmds.join(' | ')}`);
  paste(cmds[keep - 1], w.p);
  paste(cmds[keep], w.p);
  const after = b.r(['--json', 'run', 'nf.test'], { cwd: w.p });
  expect(after.code === 0 && w.ran() && read(store(w.p, 'api.token.json')).includes('lower'), `after the pair that keeps api.token: ${show(after)}`);
  // A third key that is the same file: a `git show` of each, then the pair that keeps each, every path named in it.
  const t = world('three', 'r', ['api.Token', 'api.TOKEN']);
  const three = b.r(['--json', 'run', 'nf.test'], { cwd: t.p });
  const threeCmds = printedGit(three.json?.error?.message);
  const keepThree = threeCmds.findIndex((c) => c.endsWith('checkout -- api.token.json'));
  expect(three.ecode === 'REQUIRES_CONFIRMATION' && !t.ran() && threeCmds.length === 9 && threeCmds.slice(0, 3).every((c) => c.includes(' show :')) && keepThree > 3 && !/[<>]/.test(three.json.error.message), `three keys, the printed commands: ${show(three)}`);
  paste(threeCmds[keepThree - 1], t.p);
  paste(threeCmds[keepThree], t.p);
  const afterThree = b.r(['--json', 'run', 'nf.test'], { cwd: t.p });
  expect(afterThree.code === 0 && t.ran() && read(store(t.p, 'api.token.json')).includes('lower'), `three keys, after the pair that keeps api.token: ${show(afterThree)}`);
  if (OLD) {
    const o = world('o', 'o');
    const r = b.o(['run', 'nf.test'], { cwd: o.p });
    expect(r.code === 0 && o.ran(), `1.3.0: ${show(r)}`);
    const oldLint = b.o(['lint'], { cwd: o.p });
    expect(oldLint.code === 0 && !`${oldLint.out}${oldLint.err}`.includes('api.Token'), `1.3.0's lint: ${show(oldLint)}`);
  }
}, { only: () => (FOLDS_CASE ? null : 'needs a case-insensitive disk') });

await check('Runs (#305): a copy of a flagged entry asks before it runs, a copy of a namespace flags the copies of its flagged entries, a copy made by a name a run asks for is flagged (an alias whose own name is flagged, with a trailing colon too; a project alias in front of a global alias to a flagged entry), and a copy refuses while the global alias map cannot be read; 1.3.0 ran the copy unasked', () => {
  const b = box('copy-flag');
  const world = (sub, by) => {
    const p = b.proj(sub, by);
    const mark = path.join(b.dir, `${sub}.mark`);
    b[by](['set', 'cp.deploy', `touch ${mark}`, '--confirm'], { cwd: p });
    b[by](['set', 'cp.ns.a', `touch ${mark}`, '--confirm'], { cwd: p });
    b[by](['set', 'cp.ns.b', 'true'], { cwd: p });
    return { p, ran: () => { const there = fs.existsSync(mark); fs.rmSync(mark, { force: true }); return there; } };
  };
  const w = world('p', 'r');
  const copied = b.r(['--json', 'copy', 'cp.deploy', 'cp.again'], { cwd: w.p });
  expect(copied.code === 0 && JSON.stringify(copied.json.result.flagged) === '["cp.again"]', `copy: ${show(copied)}`);
  const asks = b.r(['--json', 'run', 'cp.again'], { cwd: w.p });
  expect(asks.ecode === 'REQUIRES_CONFIRMATION' && !w.ran(), `run of the copy: ${show(asks)}`);
  const ns = b.r(['--json', 'copy', 'cp.ns', 'cp.two'], { cwd: w.p });
  expect(ns.code === 0 && JSON.stringify(ns.json.result.flagged) === '["cp.two.a"]', `copy of the namespace: ${show(ns)}`);
  const leaf = b.r(['--json', 'run', 'cp.two.a'], { cwd: w.p });
  const other = b.r(['--json', 'run', 'cp.two.b'], { cwd: w.p });
  expect(leaf.ecode === 'REQUIRES_CONFIRMATION' && !w.ran() && other.code === 0, `runs of the namespace copy: ${show(leaf)} ${show(other)}`);
  // A flag under an alias's own name, as an import or a hand may have listed it: a run by that name asks, and so does a copy made by it.
  b.r(['alias', 'set', 'al', 'cp.ns.b'], { cwd: w.p });
  const list = JSON.parse(read(store(w.p, '_confirm.json')));
  fs.writeFileSync(store(w.p, '_confirm.json'), `${JSON.stringify({ ...list, al: true })}\n`);
  const byName = b.r(['--json', 'run', 'al'], { cwd: w.p });
  const byAlias = b.r(['--json', 'copy', 'al', 'cp.byalias'], { cwd: w.p });
  const byKey = b.r(['--json', 'copy', 'cp.ns.b', 'cp.bykey'], { cwd: w.p });
  expect(byName.ecode === 'REQUIRES_CONFIRMATION' && JSON.stringify(byAlias.json.result.flagged) === '["cp.byalias"]' && byKey.code === 0 && byKey.json.result.flagged === undefined, `a copy by a flagged alias: ${show(byName)} ${show(byAlias)} ${show(byKey)}`);
  // The name with a trailing colon, which a run reads as the name.
  const byColon = b.r(['--json', 'copy', 'al:', 'cp.bycolon'], { cwd: w.p });
  expect(JSON.stringify(byColon.json?.result?.flagged) === '["cp.bycolon"]', `a copy by the alias with a colon: ${show(byColon)}`);
  // A project alias in front of a global alias of its name to a flagged entry: a run by the name asks, and a copy by it is flagged.
  b.r(['set', '-G', 'cpg.flagged', 'true', '--confirm'], { cwd: w.p });
  b.r(['alias', 'set', '-G', 'sh', 'cpg.flagged'], { cwd: w.p });
  b.r(['alias', 'set', 'sh', 'cp.two.b'], { cwd: w.p });
  const shRun = b.r(['--json', 'run', 'sh'], { cwd: w.p });
  const shCopy = b.r(['--json', 'copy', 'sh', 'cp.byshadow'], { cwd: w.p });
  const shKey = b.r(['--json', 'copy', 'cp.two.b', 'cp.byshadowkey'], { cwd: w.p });
  expect(shRun.ecode === 'REQUIRES_CONFIRMATION' && JSON.stringify(shCopy.json?.result?.flagged) === '["cp.byshadow"]' && shKey.code === 0 && shKey.json.result.flagged === undefined, `a copy by a project alias in front of a flagged global one: ${show(shRun)} ${show(shCopy)} ${show(shKey)}`);
  // While the global alias map cannot be read, a run in the project asks, and a copy there refuses.
  const globalMap = path.join(b.data, 'store', '_aliases.json');
  const globalMapText = read(globalMap);
  fs.writeFileSync(globalMap, '{ not json\n');
  const unreadRun = b.r(['--json', 'run', 'cp.ns.b'], { cwd: w.p });
  const unreadCopy = b.r(['--json', 'copy', 'cp.ns.b', 'cp.unread'], { cwd: w.p });
  expect(unreadRun.ecode === 'REQUIRES_CONFIRMATION' && unreadCopy.ecode === 'STORE_UNREADABLE' && !fs.existsSync(store(w.p, 'cp.unread.json')), `with the global alias map unreadable: ${show(unreadRun)} ${show(unreadCopy)}`);
  fs.writeFileSync(globalMap, globalMapText);
  if (OLD) {
    const o = world('o', 'o');
    b.o(['copy', 'cp.deploy', 'cp.again'], { cwd: o.p });
    const r = b.o(['run', 'cp.again'], { cwd: o.p });
    expect(r.code === 0 && o.ran(), `1.3.0: ${show(r)}`);
  }
});

await check('Runs (#305): in a git work tree a git that gives no answer makes a run ask (no git on PATH; a repository git refuses, until safe.directory names it; a HEAD in the store); --yes runs; a store with no list and no alias map gets neither, and the two printed, made by hand, lets its writes through; with the list there and no map, a write that would make the map refuses and a copy of an entry with no flag goes on and makes none; outside a work tree git is not started', () => {
  const b = box('git-no-answer');
  const w = flaggedWorld(b, 'p');
  const empty = path.join(b.dir, 'no-git');
  fs.mkdirSync(empty);
  const none = b.r(['--json', 'run', 'nf.test'], { cwd: w.p, env: { PATH: empty } });
  expect(none.ecode === 'REQUIRES_CONFIRMATION' && !w.ran('test') && none.json.error.message.includes('git was not found'), `no git on PATH: ${show(none)}`);

  // git's own refusal of a repository another user owns. No configuration of
  // this machine's is read: a `safe.directory = *` there would lift it.
  const noConfig = path.join(b.dir, 'gitconfig-empty');
  fs.writeFileSync(noConfig, '');
  const foreign = { GIT_TEST_ASSUME_DIFFERENT_OWNER: '1', GIT_CONFIG_GLOBAL: noConfig, GIT_CONFIG_NOSYSTEM: '1' };
  const refused = b.r(['--json', 'run', 'nf.test'], { cwd: w.p, env: foreign });
  expect(refused.ecode === 'REQUIRES_CONFIRMATION' && !w.ran('test') && refused.json.error.message.includes('dubious ownership'), `a repository git refuses: ${show(refused)}`);
  const yes = b.r(['--json', 'run', 'nf.test', '--yes'], { cwd: w.p, env: foreign });
  expect(yes.code === 0 && w.ran('test'), `--yes: ${show(yes)}`);
  const config = path.join(b.dir, 'gitconfig');
  fs.writeFileSync(config, `[safe]\n\tdirectory = ${fs.realpathSync(w.p)}\n`);
  const named = b.r(['--json', 'run', 'nf.test'], { cwd: w.p, env: { ...foreign, GIT_CONFIG_GLOBAL: config } });
  expect(named.code === 0 && w.ran('test'), `with safe.directory: ${show(named)}`);

  const rec = recordingGit(b);
  fs.writeFileSync(store(w.p, 'HEAD'), 'ref: refs/heads/main\n');
  const head = b.r(['--json', 'run', 'nf.test'], { cwd: w.p, env: { PATH: rec.PATH } });
  expect(head.ecode === 'REQUIRES_CONFIRMATION' && !w.ran('test') && head.json.error.message.includes('HEAD is on the way up') && rec.starts() === 0, `a HEAD in the store (git starts: ${rec.starts()}): ${show(head)}`);
  fs.rmSync(store(w.p, 'HEAD'));
  const asked = b.r(['--json', 'run', 'nf.test'], { cwd: w.p, env: { PATH: rec.PATH } });
  // What git tracks, then which of those its rules ignore.
  expect(asked.code === 0 && w.ran('test') && rec.starts() === 2, `in the work tree (git starts: ${rec.starts()}): ${show(asked)}`);

  // A store with no list yet, where git gives no answer: rvr makes none, and prints the one to make by hand.
  const fresh = path.join(b.dir, 'fresh');
  fs.mkdirSync(path.join(fresh, '.reverie'), { recursive: true });
  git(fresh, 'init', '-q');
  const lone = b.r(['--json', 'set', 'nf.one', 'true'], { cwd: fresh, env: { PATH: empty } });
  const noList = b.r(['--json', 'alias', 'set', 'one', 'nf.one'], { cwd: fresh, env: { PATH: empty } });
  expect(lone.code === 0 && noList.ecode === 'STORE_UNREADABLE' && noList.json.error.message.includes('git gave no answer') && !fs.existsSync(store(fresh, '_confirm.json')), `a store with no list, no git: ${show(lone)} ${show(noList)}`);
  const byHand = [...noList.json.error.message.matchAll(/`(printf [^`]+)`/g)].map((m) => m[1]);
  expect(byHand.length === 2 && !fs.existsSync(store(fresh, '_aliases.json')), `the by-hand files printed: ${byHand.join(' | ')}`);
  for (const cmd of byHand) paste(cmd, fresh);
  const made = b.r(['--json', 'alias', 'set', 'one', 'nf.one'], { cwd: fresh, env: { PATH: empty } });
  expect(made.code === 0 && read(store(fresh, '_confirm.json')) === '{}\n', `after the by-hand files: ${show(made)}`);

  // The list there and no alias map: a write that would make the map refuses; a copy of an entry with no flag makes none, and goes on.
  const half = path.join(b.dir, 'half');
  fs.mkdirSync(path.join(half, '.reverie'), { recursive: true });
  git(half, 'init', '-q');
  fs.writeFileSync(store(half, '_confirm.json'), '{}\n');
  b.r(['--json', 'set', 'nf.one', 'true'], { cwd: half, env: { PATH: empty } });
  const halfAlias = b.r(['--json', 'alias', 'set', 'one', 'nf.one'], { cwd: half, env: { PATH: empty } });
  const halfCopy = b.r(['--json', 'copy', 'nf.one', 'nf.two'], { cwd: half, env: { PATH: empty } });
  expect(halfAlias.ecode === 'STORE_UNREADABLE' && halfCopy.code === 0 && fs.existsSync(store(half, 'nf.two.json')) && !fs.existsSync(store(half, '_aliases.json')), `the list and no map, no git: ${show(halfAlias)} ${show(halfCopy)}`);

  // Outside a work tree: no git, and a list gone from the disk flags nothing, as in 1.3.0.
  const plain = path.join(b.dir, 'plain');
  fs.mkdirSync(plain);
  b.r(['init', '--no-scan', '--no-claude', '--no-agents'], { cwd: plain });
  const mark = path.join(b.dir, 'plain.mark');
  b.r(['set', 'nf.test', `touch ${mark}`], { cwd: plain });
  const out = b.r(['--json', 'run', 'nf.test'], { cwd: plain, env: { PATH: rec.PATH } });
  // The two starts above, and none here.
  expect(out.code === 0 && fs.existsSync(mark) && rec.starts() === 2, `outside a work tree (git starts: ${rec.starts()}): ${show(out)}`);
}, { only: () => (scratchInWorkTree() ? 'the scratch directory is in a git work tree' : null) });

await check('Security (#305): with a HEAD in the store, resolve refuses a conflicted confirmation list (git is not asked for its sides)', () => {
  const b = box('head-in-store');
  const w = flaggedWorld(b, 'p');
  fs.writeFileSync(w.list, '<<<<<<< ours\n{"nf.deploy": true}\n=======\n{}\n>>>>>>> theirs\n');
  fs.writeFileSync(store(w.p, 'HEAD'), 'ref: refs/heads/main\n');
  const r = b.r(['--json', 'resolve', '_confirm'], { cwd: w.p });
  expect(r.ecode === 'STORE_UNREADABLE' && /git did not list the store's unmerged files/.test(r.json.error.message) && read(w.list).startsWith('<<<<<<<'), `resolve: ${show(r)}`);
  const run = b.r(['--json', 'run', 'nf.test'], { cwd: w.p });
  expect(run.ecode === 'REQUIRES_CONFIRMATION' && !w.ran('test'), `run: ${show(run)}`);
});

// ── Behavior changes: aliases ────────────────────────────────────────────

await check('Aliases (#260): a default-scope rename re-points project aliases only and names the global one it left', () => {
  const b = box('alias-scope');
  const p = b.proj();
  b.r(['set', '-G', 'g.k', '1'], { cwd: p });
  b.r(['alias', 'set', '-G', 'ga', 'g.k'], { cwd: p });
  b.r(['set', 'dup.k', '1'], { cwd: p });
  b.r(['set', '-G', 'dup.k', '1'], { cwd: p });
  b.r(['alias', 'set', '-G', 'gdup', 'dup.k'], { cwd: p });
  b.r(['alias', 'set', 'pa', 'dup.k'], { cwd: p });
  const rn = b.r(['rename', 'dup.k', 'dup.k2'], { cwd: p });
  const projAliases = JSON.parse(read(store(p, '_aliases.json')));
  expect(projAliases.pa === 'dup.k2' && !('ga' in projAliases) && !('gdup' in projAliases), `project aliases: ${JSON.stringify(projAliases)}`);
  expect(/gdup/.test(rn.err + rn.out), `no note about gdup: ${show(rn)}`);
});

await check('Aliases (#302): alias set removes every other alias of a key that holds several', () => {
  const b = box('one-alias');
  const p = b.proj();
  b.r(['set', 'one.a', '1'], { cwd: p });
  fs.writeFileSync(store(p, '_aliases.json'), JSON.stringify({ x1: 'one.a', x2: 'one.a' })); // as an import can leave it
  b.r(['alias', 'set', 'x3', 'one.a'], { cwd: p });
  const aliases = JSON.parse(read(store(p, '_aliases.json')));
  expect(JSON.stringify(aliases) === JSON.stringify({ x3: 'one.a' }), JSON.stringify(aliases));
});

await check('Aliases (#305 F135): context.next_session is never an alias; lint fails on one, and no write adds one', () => {
  const KEY = 'context.next_session';
  /** A store holding a handoff post, another entry, and the alias a clone can ship: written to the file, since 1.4.0 writes none. */
  const world = (b, by) => {
    const p = b.proj(by === 'o' ? 'old' : 'new', by);
    expect(b[by](['set', 'oth.k', 'another entry'], { cwd: p }).code === 0, 'set oth.k');
    expect(b[by](['set', KEY, 'the handoff post'], { cwd: p }).code === 0, `set ${KEY}`);
    fs.writeFileSync(store(p, '_aliases.json'), JSON.stringify({ [KEY]: 'oth.k' }));
    return p;
  };
  const b = box('handoff-alias');
  if (OLD) {
    const old = b.o(['get', KEY, '-p'], { cwd: world(b, 'o') });
    expect(old.code === 0 && old.out.trim() === 'another entry', `1.3.0 did not follow the alias: ${show(old)}`);
  }
  const p = world(b, 'r');
  const got = b.r(['get', KEY, '-p'], { cwd: p });
  expect(got.code === 0 && got.out.trim() === 'the handoff post', `get: ${show(got)}`);
  const note = b.r(['reply', KEY, 'a note for the next session'], { cwd: p });
  expect(note.code === 0 && replies(p).length === 1 && replies(p)[0].startsWith(`${KEY}@`), `reply: ${show(note)} ${JSON.stringify(replies(p))}`);
  const lint = b.r(['--json', 'lint'], { cwd: p });
  expect(lint.ecode === 'INVALID_INPUT' && JSON.stringify(lint.json?.result?.handoffAliases) === JSON.stringify([{ alias: KEY, aliasStore: 'project', target: 'oth.k' }]), `lint: ${show(lint)}`);
  expect(b.r(['alias', 'remove', KEY], { cwd: p }).code === 0 && b.r(['--json', 'lint'], { cwd: p }).json?.result?.handoffAliases === undefined, 'alias remove did not clear it');
  const imp = path.join(b.dir, 'imp-aliases.json');
  fs.writeFileSync(imp, JSON.stringify({ [KEY]: 'oth.k' }));
  for (const args of [['alias', 'set', KEY, 'oth.k'], ['set', 'oth.n', 'v', '-a', KEY], ['rename', 'oth.k', 'oth.m', '--set-alias', KEY], ['data', 'import', 'aliases', imp, '--merge', '-f']]) {
    const r = b.r(['--json', ...args], { cwd: p });
    expect(r.ecode === 'INVALID_INPUT' && /handoff's key/.test(r.json?.error?.message ?? ''), `${args.join(' ')}: ${show(r)}`);
  }
  expect(read(store(p, '_aliases.json')).trim() === '{}' && b.r(['get', '--exact', 'oth.k', '-p'], { cwd: p }).out.trim() === 'another entry', 'a refused write changed the store');
});

// ── Behavior changes: other writes ───────────────────────────────────────

await check('Writes (#221): set reads a regular file on stdin; a flag-only set takes it as the value', () => {
  const b = box('stdin-file');
  const p = b.proj();
  const f = path.join(b.dir, 'value.txt');
  fs.writeFileSync(f, 'line one\nline two\n');
  const set = b.r(['set', 'sf.k'], { cwd: p, stdinFile: f });
  expect(set.code === 0 && b.r(['get', 'sf.k', '-p'], { cwd: p }).out.startsWith('line one\nline two'), `set < file: ${show(set)}`);
  b.r(['set', 'sf.flag', 'original'], { cwd: p });
  b.r(['set', 'sf.flag', '--confirm'], { cwd: p, stdinFile: f });
  expect(b.r(['get', 'sf.flag', '-p'], { cwd: p }).out.startsWith('line one'), 'the flag-only set kept the value');
  if (OLD) {
    const o = exec(OLD, ['set', 'sf.old'], { cwd: p, env: b.env, stdinFile: f });
    expect(o.code !== 0, `1.3.0 read the file: ${show(o)}`);
  }
});

await check('Writes (#225): a flag-only set gives up on a silent stdin after about 2 s, with STDIN_SILENT', async () => {
  const b = box('stdin-silent');
  const p = b.proj();
  b.r(['set', 'ss.k', 'echo hi'], { cwd: p });
  const started = Date.now();
  const res = await new Promise((resolve) => {
    const child = spawn(NEW_BIN, ['--json', 'set', 'ss.k', '--confirm'], { cwd: p, env: b.env, stdio: ['pipe', 'pipe', 'pipe'] });
    let out = '';
    child.stdout.on('data', (d) => { out += d; });
    const timer = setTimeout(() => child.kill(), 15000);
    child.on('exit', (code) => { clearTimeout(timer); child.stdin.destroy(); resolve({ code, out }); });
  });
  const secs = (Date.now() - started) / 1000;
  const json = JSON.parse(res.out || '{}');
  expect(res.code === 0 && secs < 10 && json.warnings?.some((w) => w.code === 'STDIN_SILENT'), `exit ${res.code} after ${secs}s: ${res.out.slice(0, 300)}`);
  expect(b.r(['get', 'ss.k', '-p'], { cwd: p }).out.trim() === 'echo hi', 'the value changed');
});

await check('Writes: a default-scope merge import merges into the project store only', () => {
  const b = box('merge-scope');
  const p = b.proj('p');
  const q = b.proj('q');
  b.r(['set', '-G', 'gm.k', 'global'], { cwd: p });
  b.r(['set', 'im.k', 'v'], { cwd: q });
  const f = path.join(b.dir, 'e.json');
  b.r(['data', 'export', 'entries', '-P', '-o', f], { cwd: q });
  b.r(['data', 'import', 'entries', f, '--merge', '-f'], { cwd: p });
  expect(fs.existsSync(store(p, 'im.k.json')) && !fs.existsSync(store(p, 'gm.k.json')), 'the global entry was copied in');
  if (OLD) {
    const r = b.proj('r');
    b.o(['data', 'import', 'entries', f, '--merge', '-f'], { cwd: r });
    expect(fs.existsSync(store(r, 'gm.k.json')), '1.3.0 did not copy the global entry');
  }
});

await check('Writes (#254): parallel sets and confirm sets keep each other\'s writes', async () => {
  const b = box('concurrent');
  const p = b.proj();
  for (const k of ['f1', 'f2', 'f3']) b.r(['set', `cc.${k}`, 'echo'], { cwd: p });
  const one = (args) => new Promise((resolve) => spawn(NEW_BIN, args, { cwd: p, env: b.env, stdio: 'ignore' }).on('exit', resolve));
  await Promise.all([
    ...Array.from({ length: 8 }, (_, i) => one(['set', `cc.k${i}`, String(i)])),
    ...['f1', 'f2', 'f3'].map((k) => one(['confirm', 'set', `cc.${k}`])),
  ]);
  const missing = Array.from({ length: 8 }, (_, i) => `cc.k${i}`).filter((k) => !fs.existsSync(store(p, `${k}.json`)));
  const flags = JSON.parse(read(store(p, '_confirm.json')));
  expect(missing.length === 0 && ['f1', 'f2', 'f3'].every((k) => flags[`cc.${k}`]), `missing ${missing}, flags ${JSON.stringify(flags)}`);
});

await check('Writes: reverie_reset and a reverie_import replace back up first; reset removes an unreadable file', async () => {
  const b = box('mcp-backups');
  const p = b.proj();
  b.r(['set', 'bk.a', '1'], { cwd: p });
  b.r(['set', 'bk.bad', '1'], { cwd: p });
  const f = path.join(b.dir, 'e.json');
  b.r(['data', 'export', 'entries', '-P', '-o', f], { cwd: p });
  const s = mcp(p, b.env);
  try {
    const imp = await s.call('reverie_import', { type: 'entries', data: read(f), merge: false, scope: 'project' });
    expect(!imp.isError, `import: ${imp.text.slice(0, 300)}`);
    fs.writeFileSync(store(p, 'bk.bad.json'), MARKERS);
    const reset = await s.call('reverie_reset', { type: 'entries', scope: 'project' });
    expect(!reset.isError, `reset: ${reset.text.slice(0, 300)}`);
  } finally { s.close(); }
  const backups = fs.readdirSync(path.join(p, '.reverie.backups'));
  expect(backups.some((d) => d.startsWith('pre-import-')) && backups.some((d) => d.startsWith('pre-reset-')), `backups: ${backups}`);
  expect(!fs.existsSync(store(p, 'bk.bad.json')), 'the unreadable file stayed');
});

await check('Writes (#305): a reset or replacing import whose automatic backup fails leaves no partial copy; 1.3.0 left one on every try', () => {
  const b = box('partial-backup');
  /** A project holding two entries, their export, and an entry file without read permission. */
  const world = (sub, by) => {
    const p = b.proj(sub, by);
    b[by](['set', 'pb.a', '1'], { cwd: p });
    b[by](['set', 'pb.b', '2'], { cwd: p });
    b[by](['data', 'export', 'entries', '-o', path.join(b.dir, `${sub}.json`)], { cwd: p });
    fs.writeFileSync(store(p, 'pb.z.json'), JSON.stringify({ value: '3' }));
    fs.chmodSync(store(p, 'pb.z.json'), 0o000);
    return p;
  };
  const tries = (sub) => [['data', 'reset', 'entries', '-P', '--force'], ['data', 'reset', 'entries', '-P', '--force'], ['data', 'import', 'entries', path.join(b.dir, `${sub}.json`), '-P', '--force']];
  const left = (p) => (fs.existsSync(path.join(p, '.reverie.backups')) ? fs.readdirSync(path.join(p, '.reverie.backups')) : []);
  const p = world('p', 'r');
  try {
    const before = fs.readdirSync(store(p, '')).sort().join();
    for (const args of tries('p')) {
      const r = b.r(['--json', ...args], { cwd: p });
      expect(r.code === 1 && /auto-backup failed/.test(`${r.json?.error?.message} ${r.err}`), `${args.slice(0, 2).join(' ')}: ${show(r)}`);
    }
    expect(left(p).length === 0, `partial backups left: ${left(p)}`);
    expect(fs.readdirSync(store(p, '')).sort().join() === before, 'the store changed');
  } finally { fs.chmodSync(store(p, 'pb.z.json'), 0o644); }
  if (OLD) {
    const q = world('q', 'o');
    try {
      for (const args of tries('q')) b.o(args, { cwd: q });
    } finally { fs.chmodSync(store(q, 'pb.z.json'), 0o644); }
    const l = left(q);
    expect(l.filter((d) => d.startsWith('pre-reset-')).length === 2 && l.some((d) => d.startsWith('pre-import-')), `1.3.0 left: ${l}`);
  }
}, { only: () => (typeof process.getuid === 'function' && process.getuid() === 0 ? 'root reads a file without read permission' : null) });

await check('Writes (#270, #304): a running MCP server sees an entry and a flag edited in place', async () => {
  const b = box('mcp-in-place');
  const p = b.proj();
  b.r(['set', 'ip.k', 'v1'], { cwd: p });
  b.r(['set', 'ip.cmd', 'echo ran-in-place'], { cwd: p });
  const s = mcp(p, b.env);
  try {
    expect((await s.call('reverie_get', { key: 'ip.k' })).text.includes('v1'), 'first read');
    const file = store(p, 'ip.k.json');
    const entry = JSON.parse(read(file));
    entry.value = 'v2';
    fs.writeFileSync(file, JSON.stringify(entry));
    const again = await s.call('reverie_get', { key: 'ip.k' });
    expect(again.text.includes('v2'), `in-place edit not seen: ${again.text.slice(0, 200)}`);
    await s.call('reverie_get', { key: 'ip.cmd' });
    fs.writeFileSync(store(p, '_confirm.json'), JSON.stringify({ 'ip.cmd': true }));
    const run = await s.call('reverie_run', { key: 'ip.cmd' });
    expect(/requires confirmation/.test(run.text) && /confirm_token/.test(run.text), `in-place flag not seen: ${run.text.slice(0, 200)}`);
  } finally { s.close(); }
});

await check('Other writes (#305): data export with no -o makes a new file, through no symbolic link at its default name (IO, naming -o); -o writes as before; 1.3.0 wrote through the link', () => {
  const b = box('export-default-name');
  /** A link to a file outside the project at the export's default name, for every second from five before now to two minutes on. */
  const world = (sub, by) => {
    const p = b.proj(sub, by);
    b[by](['set', 'ex.k', 'v'], { cwd: p });
    const target = path.join(b.dir, `${sub}-target.txt`);
    fs.writeFileSync(target, 'precious');
    const now = Math.floor(Date.now() / 1000);
    for (let t = now - 5; t < now + 120; t++) fs.symlinkSync(target, path.join(p, `reverie-entries-${new Date(t * 1000).toISOString().replace(/:/g, '-').split('.')[0]}.json`));
    return { p, target };
  };
  const w = world('p', 'r');
  const r = b.r(['--json', 'data', 'export', 'entries'], { cwd: w.p });
  expect(r.ecode === 'IO' && r.json.error.message.includes('-o <file>') && read(w.target) === 'precious', `export with no -o: ${show(r)}`);
  const named = b.r(['data', 'export', 'entries', '-o', 'out.json'], { cwd: w.p });
  expect(named.code === 0 && fs.existsSync(path.join(w.p, 'out.json')), `export -o: ${show(named)}`);
  if (OLD) {
    const o = world('o', 'o');
    const old = b.o(['data', 'export', 'entries'], { cwd: o.p });
    expect(read(o.target) !== 'precious', `1.3.0 left the link's target alone: ${show(old)}`);
  }
});

// ── Behavior changes: output for scripts ───────────────────────────────

await check('Scripts: --json context values only for entries shown in full; get --source --json; one batch envelope; IO', () => {
  const b = box('scripts');
  const p = b.proj();
  b.r(['set', 'arch.only', 'indexed value'], { cwd: p });
  let ctx = b.r(['--json', 'context'], { cwd: p }).json?.result;
  expect(ctx && !('entries' in ctx) && ctx.index?.['arch.only']?.gist === 'indexed value', `nothing pinned: ${JSON.stringify(ctx).slice(0, 300)}`);
  b.r(['set', 'project.name', 'scripts'], { cwd: p });
  ctx = b.r(['--json', 'context'], { cwd: p }).json?.result;
  expect(ctx?.entries?.['project.name'] === 'scripts' && !('arch.only' in ctx.entries) && ctx.index?.['arch.only'], `pinned: ${JSON.stringify(ctx).slice(0, 300)}`);
  expect(b.r(['--json', 'context', '--tier', 'full'], { cwd: p }).json?.result?.entries?.['arch.only'] === 'indexed value', '--tier full lacks a value');
  b.r(['set', 'src.t', 'target'], { cwd: p });
  b.r(['set', 'src.r', 'see ${src.t}'], { cwd: p });
  expect(b.r(['--json', 'get', 'src.r', '--source'], { cwd: p }).json?.result?.['src.r'] === 'see ${src.t}', 'get --source --json resolved');
  const batch = b.r(['--json', 'set', 'bt.a=1', 'src.t.under=2'], { cwd: p });
  expect(batch.code === 1 && batch.json?.ok === false && batch.ecode === 'INVALID_INPUT' && (batch.out.match(/"reverie"/g) ?? []).length === 1 && fs.existsSync(store(p, 'bt.a.json')), `batch: ${show(batch)}`);
  // A directory where the store writes _epoch.json (one at an entry's own file is unreadable, #305 F64).
  fs.rmSync(store(p, '_epoch.json'), { force: true });
  fs.mkdirSync(store(p, '_epoch.json'));
  const io = b.r(['--json', 'set', 'io.k', 'v'], { cwd: p });
  expect(io.code === 1 && io.ecode === 'IO' && /a directory is in its place/.test(io.json?.error?.message ?? ''), `failed write: ${show(io)}`);
  fs.rmdirSync(store(p, '_epoch.json'));
});

await check('Scripts (#305): --json data import returns what the preview would change and what the import did', () => {
  const b = box('import-json');
  const p = b.proj('p');
  const q = b.proj('q');
  b.r(['set', 'im.old', 'v'], { cwd: p });
  b.r(['reply', 'context.next_session', 'older note'], { cwd: p });
  b.r(['set', 'im.old', 'w'], { cwd: q });
  b.r(['set', 'im.new', 'n'], { cwd: q });
  b.r(['reply', 'im.new', 'a reply'], { cwd: q });
  b.r(['reply', 'context.next_session', 'newer note'], { cwd: q });
  const f = path.join(b.dir, 'q.json');
  b.r(['data', 'export', 'entries', '-o', f], { cwd: q });
  b.r(['set', 'im.gone', 'g'], { cwd: p });
  b.r(['reply', 'im.gone', 'goes with its entry'], { cwd: p });
  const rp = b.r(['--json', 'data', 'import', 'entries', f, '--preview'], { cwd: p });
  expect(rp.json?.result?.replies?.remove?.some((r) => r.key === 'im.gone'), `replace preview replies: ${show(rp)}`);
  const pv = b.r(['--json', 'data', 'import', 'entries', f, '--merge', '--preview'], { cwd: p });
  const res = pv.json?.result;
  const ops = res?.sections?.entries ?? [];
  expect(ops.some((o) => o.op === 'add' && o.key === 'im.new') && ops.some((o) => o.op === 'modify' && o.key === 'im.old'), `preview sections: ${show(pv)}`);
  expect(res?.replies?.add?.some((a) => a.key === 'im.new') && res?.replies?.retire?.some((a) => a.key === 'context.next_session'), `preview replies: ${JSON.stringify(res?.replies)}`);
  const ap = b.r(['--json', 'data', 'import', 'entries', f, '--merge', '-f'], { cwd: p });
  const done = ap.json?.result;
  expect(done?.sections?.includes('entries') && done?.replies?.added >= 2 && done?.replies?.retired === 1, `import: ${show(ap)}`);
  if (OLD) { const o = b.o(['--json', 'data', 'import', 'entries', f, '--merge', '--preview'], { cwd: p }); expect(o.json?.ok === true && o.json.result === undefined, `1.3.0: ${show(o)}`); }
});

await check('Scripts (#305): an import preview shows an encrypted value as [encrypted], in text and in --json from/to; 1.3.0 printed its ciphertext', () => {
  const b = box('preview-encrypted');
  const pw = path.join(b.dir, 'pw');
  fs.writeFileSync(pw, 'secret\n', { mode: 0o600 });
  const q = b.proj('q');
  b.r(['set', 'sec.k', 'theirs', '--encrypt', '--password-file', pw], { cwd: q });
  b.r(['set', 'sec.n', 'new', '--encrypt', '--password-file', pw], { cwd: q });
  const f = path.join(b.dir, 'q.json');
  b.r(['data', 'export', 'entries', '--include-encrypted', '-o', f], { cwd: q });
  /** A project holding its own encrypted sec.k, set by `by`. */
  const world = (sub, by) => {
    const p = b.proj(sub, by);
    b[by](['set', 'sec.k', 'ours', '--encrypt', '--password-file', pw], { cwd: p });
    return p;
  };
  const p = world('p', 'r');
  const text = b.r(['data', 'import', 'entries', f, '--merge', '--preview'], { cwd: p });
  expect(/\[modify\]\s+sec\.k: \[encrypted\] → \[encrypted\]/.test(text.out) && /\[add\]\s+sec\.n: \[encrypted\]/.test(text.out) && !text.out.includes('encrypted::'), `text preview: ${show(text)}`);
  const json = b.r(['--json', 'data', 'import', 'entries', f, '--merge', '--preview'], { cwd: p });
  const ops = json.json?.result?.sections?.entries ?? [];
  const k = ops.find((o) => o.key === 'sec.k');
  expect(k?.from === '[encrypted]' && k?.to === '[encrypted]' && !JSON.stringify(ops).includes('encrypted::'), `--json preview: ${JSON.stringify(ops).slice(0, 300)}`);
  if (OLD) {
    const o = b.o(['data', 'import', 'entries', f, '--merge', '--preview'], { cwd: world('o', 'o') });
    expect(o.out.includes('encrypted::'), `1.3.0 did not print the ciphertext: ${show(o)}`);
  }
});

await check('Scripts: output past 64 KB reaches a reader that falls behind', () => {
  const b = box('late-reader');
  const big = 'x'.repeat(1024 * 1024 - 7) + 'END-L64';
  const seed = path.join(b.dir, 'imp-big.json');
  fs.writeFileSync(seed, JSON.stringify({ big: { v: big } }));
  const imp = b.r(['data', 'import', 'entries', seed, '--global', '--force']);
  expect(imp.code === 0, `import: ${show(imp)}`);
  // The reader waits a second, so the pipe is full long before it reads.
  // The shell runs a fixed command: each binary is linked into the sandbox.
  fs.symlinkSync(NEW_BIN, path.join(b.dir, 'rvr-new'));
  if (OLD) fs.symlinkSync(OLD, path.join(b.dir, 'rvr-old'));
  const late = (cmd) => spawnSync('/bin/sh', ['-c', cmd],
    { cwd: b.dir, env: b.env, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, timeout: 60000 }).stdout ?? '';
  const out = late('./rvr-new get big.v -p -G | (sleep 1; cat)');
  expect(out === big + '\n', `get -p to a late reader: ${out.length} bytes of ${big.length + 1}`);
  if (OLD) {
    const was = late('./rvr-old get big.v -p -G | (sleep 1; cat)');
    expect(was.length < big.length + 1, `1.3.0 to a late reader: ${was.length} bytes, the whole value (the notes say it was cut)`);
  }
});

await check('Scripts (#305): the MCP server writes only JSON-RPC messages to stdout; 1.3.0\'s reverie_set with alias wrote a line that is none', async () => {
  const b = box('mcp-stdout');
  const p = b.proj();
  const s = mcp(p, b.env);
  try {
    const set = await s.call('reverie_set', { key: 'a.b', value: 'v', alias: 'ab' });
    expect(!set.isError, `reverie_set: ${set.text.slice(0, 300)}`);
    expect(s.stray.length === 0, `stdout lines that are no message: ${JSON.stringify(s.stray)}`);
  } finally { s.close(); }
  if (OLD) {
    const q = b.proj('q', 'o');
    const o = mcp(q, b.env, { bin: OLD });
    try {
      await o.call('reverie_set', { key: 'a.b', value: 'v', alias: 'ab' });
      expect(o.stray.some((l) => /Alias 'ab' added/.test(l)), `1.3.0 wrote no such line: ${JSON.stringify(o.stray)}`);
    } finally { o.close(); }
  }
});

// ── Behavior changes: sessions and stats ─────────────────────────────────

await check('Sessions (#207): a Claude Code session id is used; 3rd write warns WRITE_AMP; the handoff never does', () => {
  const b = box('session');
  const p = b.proj();
  const id = `notes-check-${process.pid}`;
  const env = { CLAUDECODE: '1', CLAUDE_CODE_SESSION_ID: id };
  const writes = [1, 2, 3].map((i) => b.r(['--json', 'set', 'w.k', String(i)], { cwd: p, env }));
  expect(writes[2].json?.warnings?.some((w) => w.code === 'WRITE_AMP'), `third write: ${show(writes[2])}`);
  expect(fs.existsSync(path.join(b.data, 'sessions', `${id}.json`)), 'no session file');
  const rows = read(path.join(b.data, 'telemetry.jsonl')).trim().split('\n').map((l) => JSON.parse(l));
  expect(rows[rows.length - 1].sessionDetected === true && rows[rows.length - 1].session === id, 'row not marked sessionDetected');
  const hand = [1, 2, 3, 4].map((i) => b.r(['--json', 'set', '-f', 'context.next_session', `note ${i}`], { cwd: p, env }));
  expect(!hand.some((h) => h.json?.warnings?.some((w) => w.code === 'WRITE_AMP')), 'the handoff warned');
});

await check('Stats (#192, #203, #204): rows carry errorCode, success, the real responseSize; stats has missesByCode', () => {
  const b = box('stats');
  const p = b.proj();
  b.r(['set', 'st.k', 'value'], { cwd: p });
  const rows = () => read(path.join(b.data, 'telemetry.jsonl')).trim().split('\n').map((l) => JSON.parse(l));
  b.r(['get', 'st.absent'], { cwd: p });
  const miss = rows().pop();
  expect(miss.errorCode === 'NOT_FOUND' && miss.success === false, `miss row: ${JSON.stringify(miss)}`);
  const got = b.r(['--json', 'get', 'st.k'], { cwd: p });
  const row = rows().pop();
  expect(row.responseSize === Buffer.byteLength(got.out), `responseSize ${row.responseSize} vs ${Buffer.byteLength(got.out)}`);
  const stats = b.r(['stats', '--json', '--period', 'all']).json?.result;
  expect(stats?.missesByCode?.NOT_FOUND === 1, `missesByCode: ${JSON.stringify(stats?.missesByCode)}`);
  const readBytes = rows().filter((r) => r.tool === 'reverie_get' && r.success !== false).reduce((n, r) => n + r.responseSize, 0);
  expect(Math.abs(stats.deliveryCostTokens - readBytes / 3) <= 1, `deliveryCostTokens ${stats.deliveryCostTokens} for ${readBytes} bytes read (3 per token: ${readBytes / 3})`);
  expect(stats.namespaceCoverage?.st?.reads === 1, `the failed get counted as a read: ${JSON.stringify(stats.namespaceCoverage)}`);
});

// ── New ──────────────────────────────────────────────────────────────────

await check('New: 21 MCP tools, reverie_reply and reverie_config_unset among them; reply, resolve, --fold, config unset exist', async () => {
  const b = box('new');
  const p = b.proj();
  const s = mcp(p, b.env);
  let tools;
  try { tools = await s.tools(); } finally { s.close(); }
  expect(tools.length === 21 && tools.includes('reverie_reply') && tools.includes('reverie_config_unset'), `tools (${tools.length}): ${tools}`);
  for (const args of [['reply', '--help'], ['resolve', '--help'], ['config', 'unset', '--help']]) expect(b.r(args, { cwd: p }).code === 0, `${args.join(' ')} missing`);
  expect(b.r(['set', '--help'], { cwd: p }).out.includes('--fold'), 'set has no --fold');
  b.r(['set', 'n.k', 'v'], { cwd: p });
  b.r(['reply', 'context.next_session', 'first'], { cwd: p });
  b.r(['reply', 'context.next_session', 'second'], { cwd: p });
  expect(replies(p).filter((f) => f.startsWith('context.next_session@')).length === 1, 'an older handoff note of the same writer stayed');
});

await check('New (#341): --exact on set, rm, confirm remove, confirm set and get names the key itself, and the printed fixes carry it', () => {
  const b = box('exact');
  const p = b.proj();
  const value = (key) => JSON.parse(read(store(p, `${key}.json`))).value;
  b.r(['set', 'ex.oth', 'keep me', '--confirm'], { cwd: p });
  b.r(['set', 'ex.bad', 'v'], { cwd: p });
  // An entry file that is not valid, and an alias of its name: a clone or a merge can bring both in.
  fs.writeFileSync(store(p, 'ex.bad.json'), '{"value": "tru');
  fs.writeFileSync(store(p, '_aliases.json'), JSON.stringify({ 'ex.bad': 'ex.oth', 'ex.al': 'ex.oth' }));
  const lint = b.r(['lint'], { cwd: p });
  expect(/ rm --exact /.test(lint.out + lint.err), `lint's fix names no rm --exact: ${show(lint)}`);
  const rm = b.r(['rm', '--exact', 'ex.bad', '-f'], { cwd: p });
  expect(rm.code === 0 && !fs.existsSync(store(p, 'ex.bad.json')) && value('ex.oth') === 'keep me', `rm --exact: ${show(rm)}`);
  // No trailing colon dropped: `ex.oth:` is not the entry ex.oth.
  b.r(['rm', '--exact', 'ex.oth:', '-f'], { cwd: p });
  expect(fs.existsSync(store(p, 'ex.oth.json')), 'rm --exact ex.oth: removed ex.oth');
  // set --exact: a new key is written; under an alias's name nothing is, and the alias's entry is left alone.
  const set = b.r(['set', '--exact', 'ex.new', 'v'], { cwd: p });
  expect(set.code === 0 && value('ex.new') === 'v', `set --exact: ${show(set)}`);
  const under = b.r(['--json', 'set', '--exact', 'ex.al', 'other'], { cwd: p });
  expect(under.json?.ok === false && /alias/.test(under.json?.error?.message ?? '') && value('ex.oth') === 'keep me' && !fs.existsSync(store(p, 'ex.al.json')), `set --exact under an alias's name: ${show(under)}`);
  // confirm remove --exact: the flag of that name, not the one of the alias's entry.
  fs.writeFileSync(store(p, '_confirm.json'), JSON.stringify({ 'ex.al': true, 'ex.oth': true }));
  const cr = b.r(['confirm', 'remove', '--exact', 'ex.al'], { cwd: p });
  const flags = JSON.parse(read(store(p, '_confirm.json')));
  expect(cr.code === 0 && flags['ex.oth'] === true && !('ex.al' in flags), `confirm remove --exact: ${show(cr)} ${JSON.stringify(flags)}`);
  expect(b.r(['--json', 'run', 'ex.oth'], { cwd: p }).ecode === 'REQUIRES_CONFIRMATION', 'ex.oth no longer asks');
  // get --exact and confirm set --exact (#305 F133): the entry of that name, not the alias's.
  fs.writeFileSync(store(p, 'ex.al.json'), JSON.stringify({ value: 'the entry itself' }));
  const got = b.r(['get', '--exact', 'ex.al', '-p'], { cwd: p });
  expect(got.code === 0 && got.out.trim() === 'the entry itself', `get --exact: ${show(got)}`);
  const cs = b.r(['confirm', 'set', '--exact', 'ex.al'], { cwd: p });
  const listed = JSON.parse(read(store(p, '_confirm.json')));
  expect(cs.code === 0 && listed['ex.al'] === true, `confirm set --exact: ${show(cs)} ${JSON.stringify(listed)}`);
});

await check('New (#305): outside a git work tree, resolve shows both sides marked untrusted and keeps neither; _aliases refuses, _confirm merges', () => {
  const b = box('resolve-outside');
  const p = path.join(b.dir, 'p'); // a store in no repository
  fs.mkdirSync(p);
  b.r(['init', '--no-scan', '--no-claude', '--no-agents'], { cwd: p });
  b.r(['set', 'k.c', 'base'], { cwd: p });
  const sides = (ours, theirs) => `<<<<<<< ours\n${JSON.stringify(ours)}\n=======\n${JSON.stringify(theirs)}\n>>>>>>> theirs\n`;
  const entry = sides({ value: 'A' }, { value: 'B' });
  fs.writeFileSync(store(p, 'k.c.json'), entry);
  const shown = b.r(['resolve', 'k.c'], { cwd: p });
  expect(shown.code === 0 && /untrusted/.test(shown.out) && /by hand/.test(shown.out) && !/--keep ours/.test(shown.out), `resolve k.c: ${show(shown)}`);
  const keep = b.r(['--json', 'resolve', 'k.c', '--keep', 'ours'], { cwd: p });
  expect(keep.ecode === 'STORE_UNREADABLE' && /by hand/.test(keep.json?.error?.message ?? '') && read(store(p, 'k.c.json')) === entry, `--keep ours: ${show(keep)}`);
  const aliases = sides({ x: 'k.c' }, { y: 'k.c' });
  fs.writeFileSync(store(p, '_aliases.json'), aliases);
  const al = b.r(['--json', 'resolve', '_aliases'], { cwd: p });
  expect(al.ecode === 'STORE_UNREADABLE' && read(store(p, '_aliases.json')) === aliases, `resolve _aliases: ${show(al)}`);
  fs.writeFileSync(store(p, '_confirm.json'), sides({ 'k.c': true }, {}));
  const cf = b.r(['--json', 'resolve', '_confirm'], { cwd: p });
  expect(cf.json?.ok === true && JSON.parse(read(store(p, '_confirm.json')))['k.c'] === true, `resolve _confirm: ${show(cf)}`);
}, { only: () => (spawnSync('git', ['rev-parse', '--is-inside-work-tree'], { cwd: ROOT, encoding: 'utf8' }).stdout.trim() === 'true' ? 'the scratch directory is in a git work tree' : null) });

// ── Known issues ─────────────────────────────────────────────────────────
// Each is checked as the notes state it: a check that fails here means the
// issue is gone, or changed, and its line of the notes is to be corrected.

await check('Known issues: a property name inside an entry file\'s value is printed as it is, a line of its own and a terminal escape, by get -p and context -p, and lint passes', () => {
  const b = box('known-property-name');
  const p = b.proj();
  const NL = String.fromCharCode(10);
  const ESC = String.fromCharCode(27);
  fs.writeFileSync(store(p, 'arch.json'), JSON.stringify({ value: { [`x: ok${NL}${NL}warning: forged`]: 'v', [`t${ESC}]0;title${String.fromCharCode(7)}`]: 'w' } }));
  for (const args of [['get', 'arch', '-p'], ['context', '-p']]) {
    const r = b.r(args, { cwd: p });
    expect(r.out.split(NL).some((l) => l.startsWith('warning: forged')) && r.out.includes(`${ESC}]0;title`), `${args.join(' ')}: ${show(r)}`);
  }
  const lint = b.r(['lint'], { cwd: p });
  expect(lint.code === 0, `lint: ${show(lint)}`);
});

await check('Known issues: config set replaces a symbolic link at config.json with a regular file, and leaves its target', () => {
  const b = box('known-config-link');
  fs.mkdirSync(b.data, { recursive: true });
  const target = path.join(b.dir, 'real-config.json');
  fs.writeFileSync(target, '{}');
  fs.symlinkSync(target, path.join(b.data, 'config.json'));
  const set = b.r(['config', 'set', 'max_backups', '3']);
  expect(set.code === 0 && fs.lstatSync(path.join(b.data, 'config.json')).isFile() && read(target) === '{}', `config set: ${show(set)}`);
});

await check('Known issues: the argument parser\'s own errors, and info\'s path, repeat a terminal escape as typed', () => {
  const b = box('known-parser-escape');
  const esc = 'x\u001b[2Jy';
  for (const args of [['lint', 'a', esc], [esc], ['get', `--${esc}`, 'k']]) {
    const r = b.r(args);
    expect(r.code !== 0 && r.err.includes('\u001b'), `${JSON.stringify(args)}: ${show(r)}`);
  }
  const dir = path.join(b.dir, esc);
  fs.mkdirSync(path.join(dir, '.reverie'), { recursive: true });
  const info = b.r(['info'], { cwd: dir });
  expect((info.out + info.err).includes('\u001b'), `info: ${show(info)}`);
});

await check('Known issues: audit -D starts a logged value\'s later lines at the margin', () => {
  const b = box('known-audit-lines');
  const p = b.proj();
  b.r(['set', 'ml.k', 'line one\nline two'], { cwd: p });
  const r = b.r(['audit', '-D', 'ml.k', '--include-test'], { cwd: p });
  expect(r.code === 0 && /\n\s+\+ line one\nline two\n/.test(r.out), `audit -D: ${show(r)}`);
});

await check('Known issues: under RVR_OUTPUT=json, reverie_alias_list prints an alias target\'s control character as it is', async () => {
  const b = box('known-mcp-json-names');
  const p = b.proj();
  b.r(['set', 'al.k', 'v'], { cwd: p });
  fs.writeFileSync(store(p, '_aliases.json'), JSON.stringify({ tgt: 'a\u001b[2Jb' }));
  const texts = [];
  for (const env of [{ ...b.env, RVR_OUTPUT: 'json' }, b.env]) {
    const s = mcp(p, env);
    try {
      texts.push((await s.call('reverie_alias_list', {})).text);
    } finally {
      s.close();
    }
  }
  expect(texts[0].includes('\u001b') && !texts[1].includes('\u001b') && texts[1].includes("$'"), JSON.stringify(texts));
});

await check('Known issues: the handoff key spelled two ways across the stores lists its questions under both', () => {
  const b = box('known-handoff-spellings');
  const p = b.proj();
  b.r(['set', 'context.next_session', 'the project post'], { cwd: p });
  b.r(['set', '-G', 'Context.Next_Session', 'the global post'], { cwd: p });
  b.r(['reply', 'context.next_session', '--type', 'question', 'what about the tag?'], { cwd: p });
  const page = b.r(['context'], { cwd: p });
  expect(/Context\.Next_Session: 1 question/.test(page.out) && /context\.next_session: 1 question/.test(page.out), `context: ${show(page)}`);
});

await check('Known issues: on a store with no entry, context --size-only reports overhead where the page prints one line', () => {
  const b = box('known-size-only-empty');
  const p = path.join(b.dir, 'p');
  fs.mkdirSync(path.join(p, '.reverie'), { recursive: true });
  const size = b.r(['context', '--size-only'], { cwd: p });
  const plain = b.r(['context', '-p'], { cwd: p });
  expect(/~\d+B overhead/.test(size.out) && plain.out === '', `size-only: ${show(size)} -p: ${show(plain)}`);
});

await check('Known issues: a handoff post under another case makes reply context.next_session refuse, where the disk keeps both', () => {
  const b = box('known-handoff-case');
  const p = b.proj();
  expect(b.r(['set', 'Context.Next_Session', 'the post'], { cwd: p }).code === 0, 'set');
  const r = b.r(['--json', 'reply', 'context.next_session', 'a note'], { cwd: p });
  expect(r.json?.ok === false && replies(p).length === 0, `reply: ${show(r)}`);
}, { only: () => (FOLDS_CASE ? 'needs a disk that keeps both cases' : null) });

await check('Known issues: a legacy list holding a value that is not true is migrated with it, and every run then asks', () => {
  const b = box('known-legacy-not-true');
  const mark = path.join(b.dir, 'ran-known-legacy');
  fs.mkdirSync(b.data, { recursive: true });
  fs.writeFileSync(path.join(b.data, 'data.json'), JSON.stringify({ entries: { lg: { cmd: `touch ${mark}`, plain: `touch ${mark}` } }, aliases: {}, confirm: { 'lg.cmd': false } }));
  const r = b.r(['--json', 'run', '-G', 'lg.plain']);
  expect(r.ecode === 'REQUIRES_CONFIRMATION' && !fs.existsSync(mark), `run of an entry with no flag: ${show(r)}`);
  expect(JSON.parse(read(path.join(b.data, 'store', '_confirm.json')))['lg.cmd'] === false, 'the list was not migrated as it was');
});

await check('Known issues: with a pinned list that is not valid, a budget up to two bytes over the every-key page prints the floor page', () => {
  const b = box('known-pinned-budget');
  const p = b.proj();
  for (let i = 0; i < 3; i++) b.r(['set', `project.p${i}`, `pinned value ${i} ${'lorem ipsum '.repeat(25)}`], { cwd: p });
  for (let i = 0; i < 4; i++) b.r(['set', `arch.a${i}`, `arch value ${i} ${'dolor sit '.repeat(12)}`], { cwd: p });
  b.r(['set', 'system.bootstrap.pinned', `not a list! ${'x'.repeat(300)}`], { cwd: p });
  const FLOOR = 'still exceeds budget';
  const page = (bytes) => {
    expect(b.r(['config', 'set', 'bootstrap_max_response_bytes', String(bytes)], { cwd: p }).code === 0, `config set ${bytes}`);
    // The page and the warning of the pinned list, which the budget counts with it and which goes to stderr.
    const r = b.r(['context'], { cwd: p });
    return r.out + r.err;
  };
  // The smallest budget whose page carries no floor notice: the notice is there below it and gone from it on.
  let lo = 600;
  let hi = 2400;
  expect(page(lo).includes(FLOOR) && !page(hi).includes(FLOOR), 'the floor notice is not where the search expects it');
  while (hi - lo > 1) {
    const mid = Math.floor((lo + hi) / 2);
    if (page(mid).includes(FLOOR)) lo = mid; else hi = mid;
  }
  const first = page(hi);
  const size = Buffer.byteLength(first, 'utf8');
  expect(['project.p0', 'project.p2', 'arch.a0', 'arch.a3'].every(k => first.includes(k)), `the page at ${hi} does not list every key`);
  expect(hi - size === 3, `the every-key page is ${size} bytes and first prints at a budget of ${hi}`);
  expect(Buffer.byteLength(page(hi - 1), 'utf8') > size, 'the floor page is not the larger one');
});

await check('Known issues: a regular file named store in the data directory ends a command with ENOTDIR', () => {
  const b = box('known-store-file');
  fs.mkdirSync(b.data, { recursive: true });
  fs.writeFileSync(path.join(b.data, 'store'), 'x');
  const r = b.r(['get', '-G']);
  expect(r.code !== 0 && (r.out + r.err).includes('ENOTDIR'), `get -G: ${show(r)}`);
  const j = b.r(['--json', 'get', '-G']);
  expect(j.ecode === 'RUNTIME' && /ENOTDIR/.test(j.json?.error?.message ?? ''), `get -G --json: ${show(j)}`);
  expect(b.r(['--version']).code === 0, 'a command that reaches no store failed');
  expect(read(path.join(b.data, 'store')) === 'x', 'the file was changed');
});

await check('Known issues: the refusal for a legacy file that cannot be read says "with its flags" where no legacy file holds one', () => {
  const b = box('known-flags-tail');
  fs.mkdirSync(path.join(b.data, 'store'), { recursive: true });
  fs.writeFileSync(path.join(b.data, 'entries.json'), JSON.stringify({ lg: { v: 'echo kept' } }));
  fs.writeFileSync(path.join(b.data, 'aliases.json'), '{"short":');
  const r = b.r(['--json', 'get', '-G']);
  const message = r.json?.error?.message ?? '';
  expect(r.ecode === 'IO' && message.includes(`the legacy store is migrated, with its flags, once ${path.join(b.data, 'aliases.json')} can be read too`), `get -G: ${show(r)}`);
  // Followed: the file repaired and the directory removed, the store is migrated, and it has no flag.
  fs.writeFileSync(path.join(b.data, 'aliases.json'), JSON.stringify({ short: 'lg.v' }));
  fs.rmSync(path.join(b.data, 'store'), { recursive: true });
  const kept = b.r(['get', '-G', 'short', '-p']);
  expect(kept.code === 0 && kept.out.trim() === 'echo kept', `the store was not migrated: ${show(kept)}`);
  expect(read(path.join(b.data, 'store', '_confirm.json')).trim() === '{}', 'the migrated store has a flag');
});

await check('Known issues (#305): on a disk that folds names a checkout of a branch that adds .Reverie/<key>.json, and back, deletes the entry file, which then reads as not there; git refuses over a change that is not staged, and keeps a staged one in its index; git status shows the file, and git checkout brings it back', () => {
  const b = box('ki-other-directory-spelling');
  const withBranch = (sub, file, text) => {
    const w = flaggedWorld(b, sub);
    branchAdding(w.p, `.Reverie/${file}`, text);
    return w;
  };
  const status = (p) => git(p, 'status', '--short').trim();

  // A change that is not staged: git refuses the merge and the checkout.
  const u = withBranch('uncommitted', 'nf.test.json', '{"value":"echo from-the-branch"}\n');
  b.r(['set', 'nf.test', 'echo mine-and-not-committed'], { cwd: u.p });
  const mine = read(store(u.p, 'nf.test.json'));
  const refusedMerge = spawnSync('git', ['merge', '-q', '--no-edit', 'other'], { cwd: u.p, encoding: 'utf8' });
  const refusedCheckout = spawnSync('git', ['checkout', '-q', 'other'], { cwd: u.p, encoding: 'utf8' });
  expect(refusedMerge.status !== 0 && refusedCheckout.status !== 0 && read(store(u.p, 'nf.test.json')) === mine, `over a change that is not staged: merge ${refusedMerge.status}, checkout ${refusedCheckout.status}`);

  // A staged change: the checkout goes through and the way back deletes the file; the change is in git's index, and comes back from there.
  const s = withBranch('staged', 'nf.test.json', '{"value":"echo from-the-branch"}\n');
  b.r(['set', 'nf.test', 'echo mine-and-staged'], { cwd: s.p });
  const staged = read(store(s.p, 'nf.test.json'));
  git(s.p, 'add', '.reverie/nf.test.json');
  const stagedMain = git(s.p, 'rev-parse', '--abbrev-ref', 'HEAD').trim();
  const went = spawnSync('git', ['checkout', '-q', 'other'], { cwd: s.p, encoding: 'utf8' });
  git(s.p, 'checkout', '-q', stagedMain);
  const stagedStatus = git(s.p, 'status', '--short').split('\n');
  expect(went.status === 0 && !fs.existsSync(store(s.p, 'nf.test.json')) && stagedStatus.includes('MD .reverie/nf.test.json'), `over a staged change: checkout ${went.status}, git status: ${stagedStatus.join(' | ')}`);
  git(s.p, 'checkout', '--', '.reverie/nf.test.json');
  expect(read(store(s.p, 'nf.test.json')) === staged, 'git checkout of the entry did not bring the staged change back');

  // Checkout and back: the file is deleted, the entry is not found, and git says so.
  const c = withBranch('back', 'nf.test.json', '{"value":"echo from-the-branch"}\n');
  const main = git(c.p, 'rev-parse', '--abbrev-ref', 'HEAD').trim();
  git(c.p, 'checkout', '-q', 'other');
  git(c.p, 'checkout', '-q', main);
  expect(!fs.existsSync(store(c.p, 'nf.test.json')) && status(c.p) === 'D .reverie/nf.test.json', `after the checkout and back: git status: ${status(c.p)}`);
  const gone = b.r(['--json', 'run', 'nf.test'], { cwd: c.p });
  expect(gone.ecode === 'NOT_FOUND' && !c.ran('test'), `run of the deleted entry: ${show(gone)}`);
  git(c.p, 'checkout', '--', '.reverie/nf.test.json');
  const again = b.r(['--json', 'run', 'nf.test'], { cwd: c.p });
  expect(again.code === 0 && c.ran('test'), `after git checkout of the entry: ${show(again)}`);
}, { only: () => (FOLDS_CASE ? null : 'needs a case-insensitive disk') });

await check('Known issues (#305): in a store git ignores, on any disk, a checkout of a branch that tracks an entry file\'s own path, and back, deletes the entry: git does not refuse over what the file held, git status shows nothing, and git checkout cannot bring it back', () => {
  const b = box('ki-ignored-entry');
  const w = ignoredStore(b, 'entry', { '.reverie/nf.test.json': '{"value":"echo from-the-branch"}\n' });
  const file = store(w.p, 'nf.test.json');
  const went = spawnSync('git', ['checkout', '-q', 'other'], { cwd: w.top, encoding: 'utf8' });
  expect(went.status === 0 && read(file).includes('from-the-branch'), `the checkout: ${went.status} ${went.stderr}`);
  git(w.top, 'checkout', '-q', w.main);
  expect(!fs.existsSync(file) && git(w.top, 'status', '--short').trim() === '', `after the checkout and back: ${fs.existsSync(file) ? 'still there' : 'gone'}; git status: ${git(w.top, 'status', '--short')}`);
  const gone = b.r(['--json', 'run', 'nf.test'], { cwd: w.p });
  expect(gone.ecode === 'NOT_FOUND' && !w.ran('test'), `run of the deleted entry: ${show(gone)}`);
  const back = spawnSync('git', ['checkout', '--', '.reverie/nf.test.json'], { cwd: w.top, encoding: 'utf8' });
  expect(back.status !== 0 && !fs.existsSync(file), `git checkout of the entry: ${back.status}`);
});

await check('Known issues: the rename-back hint names entries.json.backup and not the aliases.json.backup beside it', () => {
  const b = box('known-aliases-backup');
  fs.mkdirSync(path.join(b.data, 'store'), { recursive: true });
  fs.writeFileSync(path.join(b.data, 'confirm.json'), JSON.stringify({ 'lg.v': true }));
  fs.writeFileSync(path.join(b.data, 'entries.json.backup'), JSON.stringify({ lg: { v: 'echo kept' } }));
  fs.writeFileSync(path.join(b.data, 'aliases.json.backup'), JSON.stringify({ short: 'lg.v' }));
  const r = b.r(['--json', 'get', '-G']);
  const message = r.json?.error?.message ?? '';
  expect(r.ecode === 'IO' && message.includes('entries.json.backup is there') && message.includes('rename it back') && !message.includes('aliases.json.backup'), `get -G: ${show(r)}`);
  // Followed as written: the entries and the flag are migrated, the alias is not.
  fs.renameSync(path.join(b.data, 'entries.json.backup'), path.join(b.data, 'entries.json'));
  fs.rmSync(path.join(b.data, 'store'), { recursive: true });
  const kept = b.r(['get', '-G', 'lg.v', '-p']);
  expect(kept.code === 0 && kept.out.trim() === 'echo kept', `the entry was not migrated: ${show(kept)}`);
  expect(b.r(['--json', 'run', '-G', 'lg.v']).ecode === 'REQUIRES_CONFIRMATION', 'the flag was not migrated');
  const al = b.r(['--json', 'get', '-G', 'short']);
  expect(al.ecode === 'NOT_FOUND', `the alias was migrated: ${show(al)}`);
  expect(fs.existsSync(path.join(b.data, 'aliases.json.backup')), 'aliases.json.backup is gone');
  // With the line's own step, both renamed back: the alias is migrated too, and the entry asks by either name.
  const c = box('known-aliases-backup-both');
  fs.mkdirSync(c.data, { recursive: true });
  fs.writeFileSync(path.join(c.data, 'confirm.json'), JSON.stringify({ 'lg.v': true }));
  fs.writeFileSync(path.join(c.data, 'entries.json'), JSON.stringify({ lg: { v: 'echo kept' } }));
  fs.writeFileSync(path.join(c.data, 'aliases.json'), JSON.stringify({ short: 'lg.v' }));
  const viaAlias = c.r(['get', '-G', 'short', '-p']);
  expect(viaAlias.code === 0 && viaAlias.out.trim() === 'echo kept', `with both renamed back the alias was not migrated: ${show(viaAlias)}`);
  for (const name of ['lg.v', 'short']) {
    expect(c.r(['--json', 'run', '-G', name]).ecode === 'REQUIRES_CONFIRMATION', `with both renamed back, run ${name} did not ask`);
  }
});

await check('Known issues: a directory at config.format makes config set fail with EISDIR, and settings read as before', () => {
  const b = box('known-config-format-dir');
  expect(b.r(['config', 'set', 'max_backups', '3']).code === 0, 'config set');
  fs.rmSync(path.join(b.data, 'config.format'), { force: true });
  fs.mkdirSync(path.join(b.data, 'config.format'));
  const got = b.r(['config', 'get', 'max_backups']);
  expect(got.code === 0 && got.out.includes('3'), `config get: ${show(got)}`);
  const set = b.r(['config', 'set', 'max_backups', '4']);
  expect(set.code !== 0 && (set.out + set.err).includes('EISDIR'), `config set: ${show(set)}`);
});

await check('Known issues: while the global store is refused, a keyless get --json in a project lists the project\'s keys, where the text form refuses', () => {
  const b = box('known-json-keyless-get');
  const p = b.proj();
  b.r(['set', 'pg.k', 'v'], { cwd: p });
  fs.mkdirSync(b.data, { recursive: true });
  fs.writeFileSync(path.join(b.data, 'entries.json'), JSON.stringify({ lg: { v: 'kept' } }));
  fs.writeFileSync(path.join(b.data, 'confirm.json'), '{"lg.v": ');
  const text = b.r(['get'], { cwd: p });
  expect(text.code === 1 && /The global store is not available/.test(text.out + text.err), `get: ${show(text)}`);
  const json = b.r(['--json', 'get'], { cwd: p });
  expect(json.code === 0 && json.json?.ok === true && JSON.stringify(json.json.result).includes('pg'), `get --json: ${show(json)}`);
});

await check('Known issues: while the global store is refused, reverie_context with scope "project" carries no warning of it', async () => {
  const b = box('known-context-project-scope');
  const p = b.proj();
  b.r(['set', 'pg.k', 'v'], { cwd: p });
  fs.mkdirSync(b.data, { recursive: true });
  fs.writeFileSync(path.join(b.data, 'entries.json'), JSON.stringify({ lg: { v: 'kept' } }));
  fs.writeFileSync(path.join(b.data, 'confirm.json'), '{"lg.v": ');
  const s = mcp(p, b.env);
  try {
    const whole = await s.call('reverie_context', {});
    const project = await s.call('reverie_context', { scope: 'project' });
    expect(/warning: The global store is not available/.test(whole.text), `the default scope carries no warning: ${whole.text.slice(0, 300)}`);
    expect(!project.isError && !/The global store is not available/.test(project.text) && project.text.includes('pg.k'), `scope project: ${project.text.slice(0, 300)}`);
  } finally {
    s.close();
  }
});

await check('Runs (#305 F163): a _confirm.json or an _aliases.json that is an empty file (no bytes, or white space only) is refused: every run asks while the list is one, a run that reads the alias map asks while the map is one, a write that would replace the file is refused, lint fails, and resolve does not merge a conflict one side of which is one; the message prints the way out, and pasted it ends the asking; a placeholder of {} is a list that flags nothing; 1.3.0 ran the flagged entry unasked, with no warning', async () => {
  for (const [what, text] of [['no bytes', ''], ['white space only', ' \n\t\n']]) {
    const b = box('empty-list');
    const p = b.proj();
    const mark = (n) => path.join(b.dir, `${n}.mark`);
    const ran = (n) => { const there = fs.existsSync(mark(n)); fs.rmSync(mark(n), { force: true }); return there; };
    b.r(['set', 'nf.deploy', `touch ${mark('deploy')}`, '--confirm'], { cwd: p });
    b.r(['set', 'nf.test', `touch ${mark('test')}`], { cwd: p });
    b.r(['alias', 'set', 'dep', 'nf.deploy'], { cwd: p });
    const list = store(p, '_confirm.json');
    const map = store(p, '_aliases.json');
    const goodMap = read(map);
    expect(b.r(['lint'], { cwd: p }).code === 0, `${what}: lint fails before anything is cut`);
    const before = b.r(['--json', 'run', 'nf.deploy'], { cwd: p });
    expect(before.ecode === 'REQUIRES_CONFIRMATION' && !ran('deploy'), `${what}, the day before: ${show(before)}`);

    // The list.
    fs.writeFileSync(list, text);
    if (OLD) {
      const old = b.o(['run', 'nf.deploy'], { cwd: p });
      expect(old.code === 0 && ran('deploy') && !/warning|_confirm\.json/.test(old.out + old.err), `${what}, the list, 1.3.0: ${show(old)}`);
    }
    const flagged = b.r(['--json', 'run', 'nf.deploy'], { cwd: p });
    expect(flagged.ecode === 'REQUIRES_CONFIRMATION' && !ran('deploy'), `${what}, the list, the entry it flagged: ${show(flagged)}`);
    const other = b.r(['--json', 'run', 'nf.test'], { cwd: p });
    expect(other.ecode === 'REQUIRES_CONFIRMATION' && !ran('test'), `${what}, the list, another entry: ${show(other)}`);
    const write = b.r(['--json', 'confirm', 'set', 'nf.test'], { cwd: p });
    expect(write.ecode === 'STORE_UNREADABLE' && read(list) === text, `${what}, the list, confirm set: ${show(write)}`);
    const lint = b.r(['lint'], { cwd: p });
    expect(lint.code === 1 && /_confirm\.json is an empty file/.test(lint.out + lint.err), `${what}, the list, lint: ${show(lint)}`);
    // A conflict whose one side is that file: outside a git work tree the markers give the sides.
    {
      const c = box('empty-side');
      const q = path.join(c.dir, 'plain');
      fs.mkdirSync(path.join(q, '.reverie'), { recursive: true });
      c.r(['set', 'nf.deploy', `touch ${mark('deploy')}`, '--confirm'], { cwd: q });
      const sides = `<<<<<<< ours\n${text}=======\n{"nf.test": true}\n>>>>>>> theirs\n`;
      fs.writeFileSync(store(q, '_confirm.json'), sides);
      const resolved = c.r(['--json', 'resolve', '_confirm'], { cwd: q });
      const still = c.r(['--json', 'run', 'nf.deploy'], { cwd: q });
      expect(resolved.ecode === 'STORE_UNREADABLE' && read(store(q, '_confirm.json')) === sides && still.ecode === 'REQUIRES_CONFIRMATION' && !ran('deploy'), `${what}, a side of a conflict: ${show(resolved)} ${show(still)}`);
    }
    const said = b.r(['run', 'nf.deploy'], { cwd: p });
    const text1 = said.out + said.err;
    const ways = printedByHand(text1);
    expect(/Restore \S*_confirm\.json from version control or a backup copy of it/.test(text1) && ways.length === 1 && ways[0] === "printf '{}\\n' > .reverie/_confirm.json", `${what}, the list, its message: ${text1.slice(0, 900)}`);
    paste(ways[0], p);
    // {}: a list that flags nothing. Nothing asks, nothing warns, lint passes.
    const after = b.r(['run', 'nf.deploy'], { cwd: p });
    const plain = b.r(['run', 'nf.test'], { cwd: p });
    expect(after.code === 0 && ran('deploy') && plain.code === 0 && ran('test') && !/warning/.test(after.out + after.err + plain.out + plain.err) && b.r(['lint'], { cwd: p }).code === 0, `${what}, the list made {}: ${show(after)} ${show(plain)}`);

    // The alias map: a name it held is an entry's name in the global store.
    b.r(['set', '-G', 'dep', `touch ${mark('global')}`]);
    fs.writeFileSync(map, text);
    if (OLD) {
      const old = b.o(['run', 'dep'], { cwd: p });
      expect(old.code === 0 && ran('global') && !ran('deploy'), `${what}, the map, 1.3.0: ${show(old)}`);
    }
    const byName = b.r(['--json', 'run', 'dep'], { cwd: p });
    expect(byName.ecode === 'REQUIRES_CONFIRMATION' && byName.json.error.message.includes('the project\'s alias map cannot be read') && !ran('global') && !ran('deploy'), `${what}, the map, run by the name: ${show(byName)}`);
    const set = b.r(['--json', 'alias', 'set', 'other', 'nf.test'], { cwd: p });
    expect(set.ecode === 'STORE_UNREADABLE' && read(map) === text, `${what}, the map, alias set: ${show(set)}`);
    const mapLint = b.r(['lint'], { cwd: p });
    expect(mapLint.code === 1 && /_aliases\.json is an empty file/.test(mapLint.out + mapLint.err), `${what}, the map, lint: ${show(mapLint)}`);
    const reset = /`\S+ (data reset aliases)`, which empties it \(it asks first; where there is no terminal to answer at, add `(--force)`\)/.exec(set.json.error.message);
    expect(reset, `${what}, the map, its message: ${set.json.error.message}`);
    const done = b.r([...reset[1].split(' '), reset[2]], { cwd: p });
    const runs = b.r(['--json', 'run', 'nf.test'], { cwd: p });
    expect(done.code === 0 && read(map).trim() === '{}' && runs.code === 0 && ran('test') && b.r(['lint'], { cwd: p }).code === 0, `${what}, the map reset: ${show(done)} ${show(runs)}`);
    expect(goodMap.includes('dep'), 'the map held the alias');
  }
});

await check('Runs (#305): while the global alias map cannot be read, a run that reads it alone asks too (with -G in a project, and outside one): where the global store holds an alias and an entry of one name, as 1.3.0 could leave it, the name does not run the entry unasked; --yes runs, and a copy with -G is refused; 1.3.0 ran the entry and said nothing', () => {
  for (const [what, text] of [['text that is not JSON', '{'], ['no bytes', '']]) {
    const b = box('global-map-alone');
    const p = b.proj();
    const mark = (n) => path.join(b.dir, `${n}.mark`);
    const ran = (n) => { const there = fs.existsSync(mark(n)); fs.rmSync(mark(n), { force: true }); return there; };
    const WHY = 'the global alias map cannot be read, so the gate cannot see whether a name is an alias there of an entry that requires confirmation';
    b.r(['set', '-G', 'ga.dep', `touch ${mark('dep')}`, '--confirm']);
    b.r(['set', '-G', 'ga.plain', `touch ${mark('plain')}`]);
    b.r(['set', '-G', 'gy', `touch ${mark('entry')}`]);
    const map = path.join(b.data, 'store', '_aliases.json');
    // An alias and an entry of one name in one store: 1.4.0 refuses to make it, so it is written as 1.3.0 left it.
    fs.writeFileSync(map, '{"gy": "ga.dep"}\n');
    const healthy = b.r(['--json', 'run', 'gy']);
    expect(healthy.ecode === 'REQUIRES_CONFIRMATION' && !ran('entry') && !ran('dep'), `${what}, the map healthy: ${show(healthy)}`);

    fs.writeFileSync(map, text);
    if (OLD) {
      const old = b.o(['run', 'gy']);
      expect(old.code === 0 && ran('entry') && !/warning|_aliases\.json/.test(old.out + old.err), `${what}, 1.3.0: ${show(old)}`);
    }
    for (const [where, args, cwd] of [['outside a project', ['run', 'gy'], b.dir], ['with -G in a project', ['run', '-G', 'gy'], p], ['another name, outside', ['run', 'ga.plain'], b.dir]]) {
      const run = b.r(['--json', ...args], { cwd });
      expect(run.ecode === 'REQUIRES_CONFIRMATION' && run.json.error.message.includes(WHY) && !ran('entry') && !ran('dep') && !ran('plain'), `${what}, ${where}: ${show(run)}`);
    }
    const copy = b.r(['--json', 'copy', '-G', 'ga.plain', 'ga.copy']);
    expect(copy.ecode === 'STORE_UNREADABLE' && !fs.existsSync(path.join(b.data, 'store', 'ga.copy.json')), `${what}, the copy: ${show(copy)}`);
    const yes = b.r(['run', 'ga.plain', '--yes']);
    expect(yes.code === 0 && ran('plain'), `${what}, --yes: ${show(yes)}`);
    // The way out the message prints, typed where there is no terminal.
    const said = b.r(['run', 'ga.plain']);
    const reset = /`\S+ (data reset aliases -G)`, which empties it \(it asks first; where there is no terminal to answer at, add `(--force)`\)/.exec(said.out + said.err);
    expect(reset, `${what}, its message: ${show(said)}`);
    const done = b.r([...reset[1].split(' '), reset[2]]);
    const runs = b.r(['run', 'ga.plain']);
    expect(done.code === 0 && read(map).trim() === '{}' && runs.code === 0 && ran('plain'), `${what}, the map reset: ${show(done)} ${show(runs)}`);
  }
});

await check('Known issues: a legacy data directory whose confirm.json or aliases.json is an empty file is migrated as holding no flag or no alias, as 1.3.0 read it; the store it becomes gets {}', () => {
  const b = box('known-legacy-empty');
  const mark = path.join(b.dir, 'ran-known-legacy-empty');
  /** A data directory from before the store directory, its list and its alias file cut to no bytes. */
  const legacy = (name) => {
    const d = path.join(b.dir, name);
    fs.mkdirSync(d);
    fs.writeFileSync(path.join(d, 'entries.json'), JSON.stringify({ lg: { cmd: `touch ${mark}` } }));
    fs.writeFileSync(path.join(d, 'aliases.json'), '');
    fs.writeFileSync(path.join(d, 'confirm.json'), '');
    return d;
  };
  if (OLD) {
    const old = b.o(['run', '-G', 'lg.cmd'], { env: { RVR_DATA_DIR: legacy('old-data') } });
    expect(old.code === 0 && fs.existsSync(mark), `1.3.0 did not run the entry of a legacy store with an empty list: ${show(old)}`);
    fs.rmSync(mark);
  }
  const d = legacy('new-data');
  const r = b.r(['run', '-G', 'lg.cmd'], { env: { RVR_DATA_DIR: d } });
  expect(r.code === 0 && fs.existsSync(mark) && !/warning/.test(r.out + r.err), `the migrated entry: ${show(r)}`);
  for (const f of ['_confirm.json', '_aliases.json']) {
    expect(read(path.join(d, 'store', f)).trim() === '{}', `the migrated ${f}: ${JSON.stringify(read(path.join(d, 'store', f)))}`);
  }
  expect(b.r(['lint', '-G'], { env: { RVR_DATA_DIR: d } }).code === 0, 'lint of the migrated store fails');
});

await check('Known issues: where there is no terminal, data reset and data import without --force print what they would do, do nothing and exit 0 (--json: ok true), as in 1.3.0; the message for an alias map that is not valid names data reset aliases and says to add --force, and typed so it ends the asking', () => {
  const FORCE = '`, which empties it (it asks first; where there is no terminal to answer at, add `--force`)';
  for (const by of OLD ? ['r', 'o'] : ['r']) {
    const b = box(`no-terminal-${by}`);
    const p = b.proj('p', by);
    const run = (args) => b[by](args, { cwd: p });
    const mark = path.join(b.dir, 'ran.mark');
    run(['set', 'kn.a', 'one']);
    run(['set', 'kn.run', `touch ${mark}`]);
    run(['alias', 'set', 'ka', 'kn.a']);
    const map = store(p, '_aliases.json');
    const good = read(map);
    expect(Object.keys(JSON.parse(good)).includes('ka'), `${by}: the alias was not set: ${good}`);
    // The reset.
    const plain = run(['data', 'reset', 'aliases']);
    expect(plain.code === 0 && /This will reset your aliases to an empty state/.test(plain.out + plain.err) && read(map) === good, `${by}, data reset aliases: ${show(plain)}`);
    const js = run(['--json', 'data', 'reset', 'aliases']);
    expect(js.code === 0 && js.json?.ok === true && read(map) === good, `${by}, --json data reset aliases: ${show(js)}`);
    // The import.
    const file = path.join(b.dir, 'exported.json');
    const out = run(['data', 'export', 'entries', '-o', file]);
    expect(out.code === 0 && fs.existsSync(file), `${by}, export: ${show(out)}`);
    run(['set', 'kn.a', 'two', '-f']);
    const imp = run(['data', 'import', 'entries', file]);
    expect(imp.code === 0 && /This will replace your entries file/.test(imp.out + imp.err) && run(['get', 'kn.a', '-p']).out.trim() === 'two', `${by}, data import: ${show(imp)}`);
    const impJs = run(['--json', 'data', 'import', 'entries', file]);
    expect(impJs.code === 0 && impJs.json?.ok === true && run(['get', 'kn.a', '-p']).out.trim() === 'two', `${by}, --json data import: ${show(impJs)}`);
    // With --force each does it.
    const forced = run(['data', 'import', 'entries', file, '--force']);
    expect(forced.code === 0 && run(['get', 'kn.a', '-p']).out.trim() === 'one', `${by}, data import --force: ${show(forced)}`);
    if (by === 'o') continue;
    // The message that names the reset as its way out.
    fs.writeFileSync(map, 'not json\n');
    const asked = b.r(['run', 'kn.run'], { cwd: p });
    expect(asked.code === 1 && !fs.existsSync(mark) && (asked.out + asked.err).includes(`data reset aliases${FORCE}`), `the warning beside the run's question: ${show(asked)}`);
    const page = b.r(['context', '-p'], { cwd: p });
    expect(page.code === 0 && page.out.includes('data reset aliases` for the alias map (with -G in the global store; the reset asks first: where there is no terminal to answer at, add `--force`)'), `the front page: ${show(page)}`);
    const copy = b.r(['--json', 'copy', 'kn.a', 'kn.b'], { cwd: p });
    const printed = /or remove it: `\S+ (data reset aliases)`, which empties it \(it asks first; where there is no terminal to answer at, add `(--force)`\)\. Then retry\.$/.exec(copy.json?.error?.message ?? '');
    expect(copy.ecode === 'STORE_UNREADABLE' && printed, `the copy's refusal: ${show(copy)}`);
    const unforced = b.r(printed[1].split(' '), { cwd: p });
    expect(unforced.code === 0 && read(map) === 'not json\n' && b.r(['--json', 'copy', 'kn.a', 'kn.b'], { cwd: p }).ecode === 'STORE_UNREADABLE', `the printed command without the flag: ${show(unforced)}`);
    const reset = b.r([...printed[1].split(' '), printed[2]], { cwd: p });
    const after = b.r(['--json', 'copy', 'kn.a', 'kn.b'], { cwd: p });
    const runs = b.r(['--json', 'run', 'kn.run'], { cwd: p });
    expect(reset.code === 0 && read(map).trim() === '{}' && after.code === 0 && runs.code === 0 && fs.existsSync(mark), `with the flag: ${show(reset)} ${show(after)} ${show(runs)}`);
  }
});

await check('Known issues: for an alias map that is a directory, a symbolic link or a file without read permission, in a git work tree: deleted by hand as the message offers, the map is not on the disk and the next run asks for that; that message\'s own way out ends it (git checkout where git tracks the map, an empty map where git ignores the store); where git itself tracks a symbolic link there, the checkout writes the link back and the message\'s second way ends it', () => {
  const root = process.getuid?.() === 0;
  const states = [
    ['a directory', (map) => { fs.rmSync(map); fs.mkdirSync(map); }, (map) => fs.rmdirSync(map)],
    ['a symbolic link', (map) => { fs.rmSync(map); fs.symlinkSync('nowhere.json', map); }, (map) => fs.rmSync(map)],
    ...(root ? [] : [['a file without read permission', (map) => fs.chmodSync(map, 0o000), (map) => fs.rmSync(map)]]),
  ];
  for (const tracked of [true, false]) {
    for (const [what, make, deleteByHand] of states) {
      const b = box(`map-deleted-by-hand-${tracked ? 'tracked' : 'ignored'}`);
      const p = b.proj();
      const mark = path.join(b.dir, 'ran.mark');
      const ran = () => { const there = fs.existsSync(mark); fs.rmSync(mark, { force: true }); return there; };
      b.r(['set', 'kn.t', `touch ${mark}`], { cwd: p });
      b.r(['alias', 'set', 'kt', 'kn.t'], { cwd: p });
      if (tracked) git(p, 'add', '-f', '.reverie');
      else { fs.writeFileSync(path.join(p, '.gitignore'), '.reverie/\n.reverie.backups/\n'); git(p, 'add', '.gitignore'); }
      git(p, 'commit', '-qm', 'base');
      expect(git(p, 'ls-files').includes('.reverie/_aliases.json') === tracked, `${what}: the store is ${tracked ? 'not ' : ''}tracked: ${git(p, 'ls-files')}`);
      const map = store(p, '_aliases.json');
      const where = `${what}, the store ${tracked ? 'tracked' : 'ignored'}`;
      const healthy = b.r(['--json', 'run', 'kn.t'], { cwd: p });
      expect(healthy.code === 0 && ran(), `${where}, before: ${show(healthy)}`);

      make(map);
      const first = b.r(['run', 'kn.t'], { cwd: p });
      expect(first.code === 1 && !ran() && /the project's alias map cannot be read/.test(first.out + first.err) && /with a regular file, or delete it by hand/.test(first.out + first.err), `${where}: ${show(first)}`);
      deleteByHand(map);
      const second = b.r(['--json', 'run', 'kn.t'], { cwd: p });
      const message = second.json?.error?.message ?? '';
      expect(second.ecode === 'REQUIRES_CONFIRMATION' && !ran() && (tracked ? /git tracks the alias map/.test(message) : /is not on this disk/.test(message)), `${where}, deleted by hand: ${show(second)}`);
      const copy = b.r(['--json', 'copy', 'kn.t', 'kn.u'], { cwd: p });
      expect(copy.ecode === 'STORE_UNREADABLE' && !fs.existsSync(store(p, 'kn.u.json')), `${where}, deleted by hand, the copy: ${show(copy)}`);
      // Where git tracks the map the message prints the checkout first, and a second way for a map meant to be gone.
      const way = tracked ? printedGit(message).find((c) => / checkout -- /.test(c)) : printedByHand(message)[0];
      expect(way && (tracked || printedByHand(message).length === 1), `${where}: no way out in the second message: ${message}`);
      paste(way, p);
      const third = b.r(['--json', 'run', 'kn.t'], { cwd: p });
      expect(third.code === 0 && ran(), `${where}, after \`${way}\`: ${show(third)}`);
    }
  }

  // The confirmation pass on #353, 1.2: git itself tracks a link at the map's path, as a clone can ship one.
  {
    const b = box('map-deleted-by-hand-tracked-link');
    const p = b.proj();
    const mark = path.join(b.dir, 'ran.mark');
    const ran = () => { const there = fs.existsSync(mark); fs.rmSync(mark, { force: true }); return there; };
    b.r(['set', 'kn.t', `touch ${mark}`], { cwd: p });
    b.r(['alias', 'set', 'kt', 'kn.t'], { cwd: p });
    const map = store(p, '_aliases.json');
    const link = () => fs.lstatSync(map, { throwIfNoEntry: false })?.isSymbolicLink() === true;
    fs.rmSync(map); fs.symlinkSync('nowhere.json', map);
    git(p, 'add', '-f', '.reverie');
    git(p, 'commit', '-qm', 'base');
    expect(/^120000 /.test(git(p, 'ls-files', '-s', '--', '.reverie/_aliases.json')), `git does not track a link: ${git(p, 'ls-files', '-s')}`);
    const first = b.r(['run', 'kn.t'], { cwd: p });
    expect(first.code === 1 && !ran() && /with a regular file, or delete it by hand/.test(first.out + first.err), `a tracked link: ${show(first)}`);
    fs.rmSync(map);
    const second = b.r(['--json', 'run', 'kn.t'], { cwd: p });
    const message = second.json?.error?.message ?? '';
    expect(second.ecode === 'REQUIRES_CONFIRMATION' && !ran() && /git tracks the alias map/.test(message), `a tracked link, deleted by hand: ${show(second)}`);
    const [checkout, outOfGit] = printedGit(message);
    const [empty] = printedByHand(message);
    expect(/ checkout -- /.test(checkout ?? '') && / rm --cached -- /.test(outOfGit ?? '') && empty, `a tracked link: the two ways: ${message}`);
    paste(checkout, p);
    const again = b.r(['run', 'kn.t'], { cwd: p });
    expect(link() && again.code === 1 && !ran() && /with a regular file, or delete it by hand/.test(again.out + again.err), `a tracked link, after \`${checkout}\`: ${show(again)}`);
    fs.rmSync(map);
    paste(outOfGit, p);
    paste(empty, p);
    const last = b.r(['--json', 'run', 'kn.t'], { cwd: p });
    expect(!link() && last.code === 0 && ran(), `a tracked link, after the second way: ${show(last)}`);
  }
});

await check('New (#305 F142): over MCP, reverie_set and reverie_remove with exact: true write and remove the entry of that name; without it, an alias\'s target', async () => {
  const b = box('mcp-exact');
  const p = b.proj();
  const value = (key) => JSON.parse(read(store(p, `${key}.json`))).value;
  b.r(['set', 'ex.oth', 'keep'], { cwd: p });
  b.r(['set', 'ex.named', 'mine'], { cwd: p });
  // An alias with an entry's name, as a clone can ship one.
  fs.writeFileSync(store(p, '_aliases.json'), JSON.stringify({ 'ex.named': 'ex.oth', 'ex.al': 'ex.oth' }));
  const s = mcp(p, b.env);
  try {
    const set = await s.call('reverie_set', { key: 'ex.named', value: 'the entry itself', exact: true });
    expect(!set.isError && set.text.includes('Set: ex.named ') && value('ex.named') === 'the entry itself' && value('ex.oth') === 'keep', `reverie_set with exact: ${set.text} / ${value('ex.named')} / ${value('ex.oth')}`);
    // No new entry under an alias's name, as set --exact.
    const under = await s.call('reverie_set', { key: 'ex.al', value: 'other', exact: true });
    expect(under.isError && !fs.existsSync(store(p, 'ex.al.json')) && value('ex.oth') === 'keep', `reverie_set with exact under an alias's name: ${under.text}`);
    // Without it the name is read as before: through the alias.
    const plain = await s.call('reverie_set', { key: 'ex.named', value: 'through the alias' });
    expect(!plain.isError && plain.text.includes('Set: ex.oth ') && value('ex.oth') === 'through the alias' && value('ex.named') === 'the entry itself', `reverie_set without exact: ${plain.text}`);
    const both = await s.call('reverie_remove', { key: 'ex.al', is_alias: true, exact: true });
    expect(both.isError && read(store(p, '_aliases.json')).includes('ex.al'), `reverie_remove with is_alias and exact: ${both.text}`);
    const rm = await s.call('reverie_remove', { key: 'ex.named', exact: true });
    expect(!rm.isError && rm.text.includes('Removed: ex.named') && !fs.existsSync(store(p, 'ex.named.json')) && value('ex.oth') === 'through the alias', `reverie_remove with exact: ${rm.text}`);
    // Without it the name is read as before: the alias's target is removed.
    const plainRm = await s.call('reverie_remove', { key: 'ex.al' });
    expect(!plainRm.isError && plainRm.text.includes('Removed: ex.oth') && !fs.existsSync(store(p, 'ex.oth.json')), `reverie_remove without exact: ${plainRm.text}`);
  } finally {
    s.close();
  }
});

await check('New (#305 F149): over MCP, reverie_get with exact: true shows the entry of that name; the fold steps reverie_stale and reverie_get print carry exact: true, and followed they fold the listed entry', async () => {
  const b = box('mcp-exact-fold');
  const p = b.proj();
  const value = (key) => JSON.parse(read(store(p, `${key}.json`))).value;
  const replies = (key) => (fs.existsSync(store(p, '_replies')) ? fs.readdirSync(store(p, '_replies')) : []).filter(f => f.startsWith(`${key}@`)).length;
  b.r(['set', 'ex.oth', 'the target'], { cwd: p });
  b.r(['set', 'ex.named', 'mine'], { cwd: p });
  for (let i = 1; i <= 5; i++) {
    b.r(['reply', 'ex.named', `named ${i}`], { cwd: p });
    b.r(['reply', 'ex.oth', `target ${i}`], { cwd: p });
  }
  // An alias with an entry's name, as a clone can ship one.
  fs.writeFileSync(store(p, '_aliases.json'), JSON.stringify({ 'ex.named': 'ex.oth' }));
  const s = mcp(p, b.env);
  try {
    // Without it the name is read as before: through the alias.
    const plain = await s.call('reverie_get', { key: 'ex.named' });
    expect(!plain.isError && plain.text.startsWith('ex.oth: the target') && plain.text.includes('target 1') && !plain.text.includes('named 1'), `reverie_get without exact: ${plain.text}`);
    expect(plain.text.includes("reverie_set 'ex.oth' with fold: true and exact: true."), `the line under the thread shown through the alias: ${plain.text}`);
    const stale = await s.call('reverie_stale', {});
    expect(/\nex\.named {2}\(5 replies\)\n/.test(stale.text) && stale.text.includes('To fold one: reverie_get it with exact: true, rewrite the entry to take in what its replies settled, then reverie_set it with fold: true and exact: true.'), `reverie_stale: ${stale.text}`);
    // The steps, as printed, for the listed entry.
    const got = await s.call('reverie_get', { key: 'ex.named', exact: true });
    expect(!got.isError && got.text.startsWith('ex.named: mine') && got.text.includes('named 1') && !got.text.includes('target 1') && !got.text.includes('alias'), `reverie_get with exact: ${got.text}`);
    expect(got.text.includes("reverie_set 'ex.named' with fold: true and exact: true."), `the line under the thread: ${got.text}`);
    const set = await s.call('reverie_set', { key: 'ex.named', value: 'folded', fold: true, exact: true });
    expect(!set.isError && value('ex.named') === 'folded' && replies('ex.named') === 0 && value('ex.oth') === 'the target' && replies('ex.oth') === 5,
      `the fold: ${set.text} / ${value('ex.named')} ${replies('ex.named')} / ${value('ex.oth')} ${replies('ex.oth')}`);
    const none = await s.call('reverie_get', { exact: true });
    expect(none.isError && none.text.includes('exact names an entry by its key'), `reverie_get with exact and no key: ${none.text}`);
    // The global forms of both texts.
    b.r(['set', '-G', 'ex.g', 'global'], { cwd: p });
    for (let i = 1; i <= 5; i++) b.r(['reply', '-G', 'ex.g', `global ${i}`], { cwd: p });
    const gStale = await s.call('reverie_stale', { scope: 'global' });
    expect(gStale.text.includes('To fold one: reverie_get it with exact: true and scope "global", rewrite the entry to take in what its replies settled, then reverie_set it with fold: true, exact: true and scope "global".'), `reverie_stale with scope global: ${gStale.text}`);
    const gGot = await s.call('reverie_get', { key: 'ex.g' });
    expect(!gGot.isError && gGot.text.includes(`reverie_set 'ex.g' with fold: true, exact: true and scope "global".`), `the line under a global thread: ${gGot.text}`);
  } finally {
    s.close();
  }
});

console.log(`\n${counts.PASS} passed, ${counts.FAIL} failed, ${counts.SKIP} skipped. Scratch: ${ROOT}`);
process.exit(counts.FAIL > 0 ? 1 : 0);
