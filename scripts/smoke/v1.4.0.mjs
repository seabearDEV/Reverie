#!/usr/bin/env bun
/**
 * The smoke steps of docs/release-checklist.md that need no person, run
 * against an rvr binary: the generic ones and v1.4.0's.
 *
 *   bun scripts/smoke/v1.4.0.mjs <rvr> [--store <dir>]
 *
 * <rvr> is the binary as published. --store names a .reverie/ directory to
 * copy for the front-page steps, which want a store with many entries
 * (default: this checkout's). Each step runs in a fresh directory with its own
 * HOME and RVR_DATA_DIR, never in this checkout's store or your ~/.reverie.
 * Any FAIL exits 1.
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const argv = process.argv.slice(2);
const at = argv.indexOf('--store');
const STORE = path.resolve(at >= 0 ? argv[at + 1] : path.join(import.meta.dirname, '..', '..', '.reverie'));
const arg = argv.find((a, i) => !a.startsWith('--') && (at < 0 || i !== at + 1));
if (!arg) { console.error('usage: bun scripts/smoke/v1.4.0.mjs <rvr> [--store <dir>]'); process.exit(2); }
const BIN = path.resolve(arg);
const ROOT = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'rvr-smoke-')));
const tally = { pass: 0, fail: 0 };
fs.writeFileSync(path.join(ROOT, 'Probe'), '');
/** Whether this disk keeps `Probe` and `probe` as one file, as a Mac's own volume does. */
const FOLDS = fs.existsSync(path.join(ROOT, 'probe'));
let n = 0;

/** A world: its own HOME, data directory and project. */
function world({ git = false, init = true } = {}) {
  const root = path.join(ROOT, `w${++n}`);
  const w = { root, home: path.join(root, 'home'), data: path.join(root, 'data'), proj: path.join(root, 'proj') };
  for (const d of [w.home, w.data, w.proj]) fs.mkdirSync(d, { recursive: true });
  w.env = { PATH: process.env.PATH, HOME: w.home, RVR_DATA_DIR: w.data, RVR_COMMITTER: 'ada@example.com', RVR_AGENT_NAME: 'smoke', NO_COLOR: '1', TERM: 'dumb', TMPDIR: os.tmpdir(), GIT_CONFIG_GLOBAL: '/dev/null', GIT_AUTHOR_NAME: 'a', GIT_AUTHOR_EMAIL: 'a@example.com', GIT_COMMITTER_NAME: 'a', GIT_COMMITTER_EMAIL: 'a@example.com' };
  const spawn = (cmd, args, o = {}) => {
    const r = spawnSync(cmd, args, { cwd: o.cwd ?? w.proj, env: { ...w.env, ...o.env }, input: o.input ?? '', encoding: 'utf8', timeout: 60_000, maxBuffer: 1 << 26 });
    return { out: r.stdout, err: r.stderr, all: r.stdout + r.stderr, code: r.status };
  };
  w.rvr = (args, o) => spawn(BIN, args, o);
  w.ok = (args, o) => { const r = w.rvr(args, o); if (r.code !== 0) throw new Error(`exit ${r.code}: rvr ${args.join(' ')}\n${r.all}`); return r; };
  w.json = (args, o) => { const r = w.rvr(['--json', ...args], o); return { ...JSON.parse(r.out), exit: r.code }; };
  w.git = (...args) => spawn('git', args);
  w.sh = (line) => spawn('bash', ['-c', line], { env: { RVR: BIN } });
  w.mcp = (name, args, o) => {
    const r = w.rvr(['mcp-server'], { ...o, input: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }) + '\n' });
    return JSON.parse(r.out.trim().split('\n').pop()).result.content.map(c => c.text).join('\n');
  };
  w.file = (...p) => path.join(w.proj, '.reverie', ...p);
  w.rows = (f) => fs.readFileSync(path.join(w.data, f), 'utf8').trim().split('\n').map(l => JSON.parse(l));
  w.replies = () => (fs.existsSync(w.file('_replies')) ? fs.readdirSync(w.file('_replies')).filter(f => f.endsWith('.json')) : []);
  if (git) w.git('init', '-q', '-b', 'main');
  if (init) w.ok(['init', '--no-scan']);
  return w;
}

const has = (text, ...parts) => { for (const p of parts) if (!(p instanceof RegExp ? p.test(text) : text.includes(p))) throw new Error(`no ${p} in:\n${text.slice(0, 900)}`); };
const hasNot = (text, ...parts) => { for (const p of parts) if (p instanceof RegExp ? p.test(text) : text.includes(p)) throw new Error(`unexpected ${p} in:\n${text.slice(0, 900)}`); };
const eq = (a, b, what = '') => { if (JSON.stringify(a) !== JSON.stringify(b)) throw new Error(`${what}: ${JSON.stringify(a)}, not ${JSON.stringify(b)}`); };
const refused = (r, code) => { eq([r.ok, r.error?.code], [false, code], 'refusal'); if (r.exit === 0) throw new Error('exit 0'); };
const exits = (r, code, ...parts) => { eq(r.code, code, `exit of\n${r.all.slice(0, 600)}\n`); has(r.all, ...parts); };
function step(name, fn) {
  try { fn(); tally.pass++; console.log(`PASS  ${name}`); }
  catch (e) { tally.fail++; console.log(`FAIL  ${name}\n      ${String(e.message).split('\n').join('\n      ')}`); }
}
const populated = () => { const w = world({ init: false }); fs.cpSync(STORE, path.join(w.proj, '.reverie'), { recursive: true }); return w; };

step('generic: set, get, find, context, info, remove', () => {
  const w = world();
  has(w.ok(['--version']).out, /^\d+\.\d+\.\d+/);
  has(w.ok(['info']).out, w.data);
  w.ok(['set', 'smoke.test', 'hello']);
  has(w.ok(['get', 'smoke.test']).out, 'smoke.test: hello');
  eq(w.ok(['get', 'smoke.test', '-p']).out, 'hello\n');
  has(w.ok(['find', 'smoke']).out, 'smoke.test');
  has(w.ok(['context']).out, 'smoke.test');
  w.ok(['remove', 'smoke.test', '-f']);
  eq(w.rvr(['get', 'smoke.test']).code, 1);
});
step('generic: a read never executes, run --yes does', () => {
  const w = world(); const mark = path.join(w.root, 'mark');
  w.ok(['set', 'smoke.exec', `touch ${mark}`]);
  w.ok(['set', 'smoke.read', 'read $(smoke.exec)']);
  eq(w.ok(['get', 'smoke.read', '-p']).out, 'read $(smoke.exec)\n');
  w.mcp('reverie_get', { key: 'smoke.read' });
  eq(fs.existsSync(mark), false, 'ran on a read');
  w.ok(['set', 'smoke.run', 'echo ran $(smoke.exec)']);
  has(w.ok(['run', 'smoke.run', '--yes']).out, 'ran');
  eq(fs.existsSync(mark), true, 'run');
});
step('generic: the MCP server lists its tools', () => {
  const w = world();
  const r = JSON.parse(w.rvr(['mcp-server'], { input: '{"jsonrpc":"2.0","id":1,"method":"tools/list"}\n' }).out.trim());
  has(r.result.tools.map(t => t.name).join(' '), 'reverie_context', 'reverie_get', 'reverie_set', 'reverie_run', 'reverie_reply', 'reverie_config_unset');
});

step('front page: handoff first, one line an entry, footer; get and --tier full print all (#188)', () => {
  const w = populated(); const page = w.ok(['context', '-p']).out;
  const last = page.trim().split('\n').pop();
  has(last, /^\[tier: standard \(\d+ entries: \d+ in full, \d+ indexed\)/, 'open an entry with', '--tier full');
  has(page, /… \[\+[\d.]+ ?[KM]?B\]/);
  const handoff = w.ok(['get', 'context.next_session', '-p']).out.trim().slice(0, 40);
  if (!page.slice(0, 1200).includes(handoff)) throw new Error(`the handoff is not at the top:\n${page.slice(0, 300)}`);
  const full = w.ok(['context', '-p', '--tier', 'full']).out;
  hasNot(full, '[tier: standard');
  if (full.length <= page.length) throw new Error('--tier full is not longer');
});
step('front page over MCP is the same page (#188)', () => {
  const w = populated(); const page = w.mcp('reverie_context', {});
  has(page, '[project:', 'reverie_get', '[tier: standard', /… \[\+[\d.]+ ?[KM]?B\]/);
  hasNot(w.mcp('reverie_context', { tier: 'full' }), '[tier: standard');
});
step('front page: what goes first as the budget shrinks (#188, #211)', () => {
  const w = populated(); const keys = Object.keys(JSON.parse(w.ok(['--json', 'get']).out).result ?? {}).length;
  if (keys < 2) throw new Error('the store has too few entries for this step');
  const seen = [];
  for (let b = 60_000; b >= 400; b = Math.floor(b * 0.8)) {
    const page = w.ok(['context', '-p'], { env: { RVR_BOOTSTRAP_MAX_BYTES: String(b) } }).out;
    const over = /still exceeds budget/.test(page); const size = Buffer.byteLength(page);
    if (size > b + 1 && !over) throw new Error(`${size} bytes at a budget of ${b}, with no warning`);
    const stage = over ? 'over' : /\[trimmed:/.test(page) ? 'trimmed' : /keys only/.test(page) ? 'keys' : /gists cut to 40/.test(page) ? '40' : /gists cut to 80/.test(page) ? '80' : /\[demoted to index:/.test(page) ? 'demoted' : 'whole';
    if (seen.at(-1) !== stage) seen.push(stage);
  }
  const order = ['whole', 'demoted', '80', '40', 'keys', 'trimmed', 'over'];
  eq(seen, order.filter(s => seen.includes(s)), 'order of the stages');
  for (const s of ['demoted', 'trimmed', 'over']) if (!seen.includes(s)) throw new Error(`never ${s}: ${seen.join(', ')}`);
});
step('context: --tier bogus, and the handoff in --json (#205)', () => {
  const w = world(); w.ok(['set', '-f', 'context.next_session', 'the handoff']);
  exits(w.rvr(['context', '--tier', 'bogus']), 1, "Invalid tier 'bogus'");
  refused(w.json(['context', '--tier', 'bogus']), 'INVALID_INPUT');
  eq(w.json(['context', '--tier', 'full']).result.handoff.value, 'the handoff');
});

step('config holds only what was set, also after an older writer (#212, #213)', () => {
  const w = world(); const cfg = path.join(w.data, 'config.json'); const K = 'bootstrap_max_response_bytes';
  const old = '{"colors":true,"theme":"default","max_backups":10,"import_max_bytes":52428800,"bootstrap_max_response_bytes":38912}';
  has(w.ok(['config', 'get', K]).out, '28672'); eq(fs.existsSync(cfg), false, 'config.json');
  fs.writeFileSync(cfg, old);
  has(w.ok(['config', 'get', K]).out, '28672'); eq(fs.readFileSync(cfg, 'utf8'), old);
  w.ok(['config', 'set', K, '38912']);
  eq(JSON.parse(fs.readFileSync(cfg, 'utf8')), { _format: 2, [K]: 38912 });
  has(fs.readFileSync(path.join(w.data, 'config.format'), 'utf8'), K);
  has(w.ok(['config', 'get', K]).out, '38912');
  fs.writeFileSync(cfg, old);
  const r = w.ok(['config', 'get', K]); has(r.out, '38912'); has(r.err, 'rewritten by an older Reverie');
  hasNot(w.ok(['config', 'get', K]).err, 'rewritten');
  w.ok(['config', 'unset', K]); fs.writeFileSync(cfg, old);
  has(w.ok(['config', 'get', K]).out, '28672');
  fs.writeFileSync(cfg, '{"theme":"dark",}');
  refused(w.json(['config', 'set', 'theme', 'light']), 'IO'); eq(fs.readFileSync(cfg, 'utf8'), '{"theme":"dark",}');
  has(w.ok(['config', 'get']).err, 'is not valid JSON');
});
step('config set refuses, unset removes, the log has the value before (#213, #273)', () => {
  const w = world();
  refused(w.json(['config', 'set', 'theme', 'neon']), 'INVALID_INPUT');
  refused(w.json(['config', 'set', 'max_backups', '-1']), 'INVALID_INPUT');
  refused(w.json(['config', 'set', 'nosuch', '1']), 'NOT_FOUND');
  w.ok(['config', 'set', 'theme', 'dark']); w.ok(['config', 'set', 'theme', 'light']);
  eq(w.rows('audit.jsonl').at(-1).before, 'dark');
  w.ok(['config', 'unset', 'theme']); has(w.ok(['config', 'get', 'theme']).out, 'default');
  refused(w.json(['config', 'unset', 'bogus']), 'NOT_FOUND');
  has(JSON.stringify(w.json(['manifest'])), 'unset');
  w.ok(['config', 'set', 'theme', 'dark']);
  eq(w.mcp('reverie_config_unset', { key: 'theme' }), 'Config unset: theme = default (default)');
});
step('a session is detected in Claude Code; the handoff key is never a WRITE_AMP (#207, #220)', () => {
  const w = world(); const env = { CLAUDECODE: '1', CLAUDE_CODE_SESSION_ID: 'smoke-session-1' };
  delete w.env.RVR_AGENT_NAME;
  const codes = r => (r.warnings ?? []).map(x => x.code);
  const s = [1, 2, 3].map(i => w.json(['set', '-f', 'smoke.amp', `v${i}`], { env }));
  if (!codes(s[2]).includes('WRITE_AMP')) throw new Error(`third write: ${JSON.stringify(s[2])}`);
  has(fs.readdirSync(path.join(w.data, 'sessions')).join(' '), 'smoke-session-1.json');
  eq(w.rows('telemetry.jsonl').at(-1).sessionDetected, true);
  for (let i = 0; i < 4; i++) eq(codes(w.json(['set', '-f', 'context.next_session', `n${i}`], { env })).includes('WRITE_AMP'), false);
  w.ok(['set', '-f', 'smoke.x', 'v'], { env: { ...env, RVR_SESSION: 'x' } });
  const row = w.rows('telemetry.jsonl').at(-1); eq([row.session, row.sessionDetected ?? false], ['x', false]);
});
step('rows record what happened (#192, #203, #206)', () => {
  const w = world(); const tel = () => w.rows('telemetry.jsonl').at(-1);
  w.ok(['set', 'smoke.row', 'hello']);
  const r = w.ok(['--json', 'get', 'smoke.row']); eq(tel().responseSize, Buffer.byteLength(r.out), 'responseSize');
  eq(w.rvr(['get', 'smoke.absent']).code, 1); eq([tel().errorCode, w.rows('audit.jsonl').at(-1).errorCode], ['NOT_FOUND', 'NOT_FOUND']);
  w.ok(['config', 'set', 'bootstrap_gist_chars', '160']); eq(tel().ns, '*');
  w.rvr(['find', '--regex', '[']); eq(tel().errorCode, 'INVALID_INPUT'); w.json(['find', '--regex', '[']); eq(tel().errorCode, 'INVALID_INPUT');
  w.ok(['set', 'smoke.ok', 'true']); w.ok(['--json', 'run', 'smoke.ok']); eq([tel().success, tel().errorCode ?? null], [true, null]);
});
step('_epoch.json stays out of git (#187)', () => {
  const w = world({ git: true, init: false }); w.ok(['init']);
  has(fs.readFileSync(w.file('.gitignore'), 'utf8'), '_epoch.json');
  w.ok(['set', 'smoke.e', 'x']); w.git('add', '-A');
  eq(fs.existsSync(w.file('_epoch.json')), true, 'the file'); hasNot(w.git('status', '--porcelain').out, '_epoch.json');
});
step('an unresolved reference is read as written, with a warning (#202)', () => {
  const w = world();
  has(w.ok(['set', 'smoke.ref', 'Use ${EMPTY} here']).all, 'EMPTY');
  has(w.ok(['get', 'smoke.ref']).all, 'Use ${EMPTY} here', 'warning:');
  eq(w.ok(['get', '-p', 'smoke.ref']).out, 'Use ${EMPTY} here\n');
  const j = w.json(['get', 'smoke.ref']); eq([j.ok, j.warnings.map(x => x.code).includes('INTERPOLATION_UNRESOLVED')], [true, true]);
  has(w.ok(['lint']).all, 'smoke.ref');
});
step('a value from a heredoc, a here-string, a file; a silent stdin gives up (#221, #225)', () => {
  const w = world(); fs.writeFileSync(path.join(w.proj, 'f.txt'), 'from a file\n');
  has(w.sh(`"$RVR" set smoke.multi <<'EOF'\nline one\nline two\nEOF`).out, 'set successfully');
  has(w.sh('"$RVR" set smoke.str <<< "text"').out, 'set successfully');
  has(w.sh('"$RVR" set smoke.file < f.txt').out, 'set successfully');
  eq(['multi', 'str', 'file'].map(k => w.ok(['get', `smoke.${k}`, '-p']).out.trim()), ['line one\nline two', 'text', 'from a file']);
  w.ok(['set', 'smoke.cmd', 'echo hi']);
  has(w.sh('sleep 4 | "$RVR" set smoke.cmd --confirm').all, 'No value arrived on stdin within 2000ms');
  eq(w.ok(['get', 'smoke.cmd', '-p']).out, 'echo hi\n');
  const r = w.sh('"$RVR" run smoke.cmd < /dev/null'); if (r.code === 0 || /^hi$/m.test(r.out)) throw new Error(`ran unasked: ${r.all}`);
});
step('a store file that cannot be read is named, never "not found" (#222)', () => {
  const w = world(); w.ok(['set', 'smoke.conflict', 'one']);
  const f = w.file('smoke.conflict.json'); const marks = '<<<<<<< ours\n=======\n>>>>>>> theirs\n'; fs.writeFileSync(f, marks);
  exits(w.rvr(['get', 'smoke.conflict']), 1, 'smoke.conflict.json'); refused(w.json(['get', 'smoke.conflict']), 'STORE_UNREADABLE');
  eq(w.rvr(['set', '-f', 'smoke.conflict', 'two']).code, 1); eq(fs.readFileSync(f, 'utf8'), marks);
  has(w.ok(['context', '-p']).out, '!! 1 store file cannot be read'); eq(w.rvr(['lint']).code, 1);
  w.ok(['set', 'smoke.other', 'ok']); fs.rmSync(f); w.ok(['lint']);
});
step('a key that collides with a stored one is refused (#216, #224)', () => {
  const w = world(); w.ok(['set', 'smoke.col.a', 'one']); w.ok(['set', 'smoke.col.b', 'two']);
  exits(w.rvr(['set', 'smoke.col', 'flat']), 1, "'smoke.col.a', 'smoke.col.b'");
  exits(w.rvr(['set', 'smoke.col.a.under', 'x']), 1, "'smoke.col.a' holds a value");
  exits(w.rvr(['set', 'smoke.col.A', 'other']), 1, 'differs only by case');
  refused(w.json(['copy', 'smoke.col.a', 'smoke.col', '-f']), 'INVALID_INPUT');
  has(w.ok(['get', 'smoke.col', '-v']).out, 'one', 'two');
});
step('a flag follows its entry through a case and a rename (#244, #245, #247, #259)', () => {
  const w = world(); const ran = path.join(w.proj, 'ran-gate');
  w.ok(['set', 'smoke.gate.deploy', 'touch ran-gate', '--confirm']);
  for (const key of ['smoke.gate.deploy', 'smoke.gate.DEPLOY']) { const r = w.json(['run', key]); eq(r.ok, false, key); }
  exits(w.rvr(['confirm', 'set', 'smoke.gate']), 1, 'is a namespace, not an entry');
  exits(w.rvr(['confirm', 'set', 'smoke.gate.nosuch']), 1, 'not found');
  w.ok(['rename', 'smoke.gate', 'smoke.moved']);
  has(w.ok(['confirm', 'list']).out, 'smoke.moved.deploy', 'smoke.gate.deploy');
  refused(w.json(['run', 'smoke.moved.deploy']), 'REQUIRES_CONFIRMATION');
  has(w.ok(['confirm', 'remove', 'smoke.gate.deploy']).out, 'Confirmation removed');
  has(w.ok(['rm', 'smoke.moved', '-f']).all, 'smoke.moved.deploy'); has(w.ok(['confirm', 'list']).out, 'smoke.moved.deploy');
  eq(fs.existsSync(ran), false, 'ran');
  w.ok(['set', 'smoke.rn.deploy', 'true', '--confirm']);
  if (FOLDS) {
    const r = w.json(['rename', 'smoke.rn.DEPLOY', 'smoke.rn.ship']); refused(r, 'INVALID_INPUT'); has(r.error.message, "did you mean 'smoke.rn.deploy'?");
    eq(fs.existsSync(w.file('smoke.rn.ship.json')), false, 'moved');
  }
  w.ok(['set', '-G', 'smoke.g', 'x']);
  const list = path.join(w.data, 'store', '_confirm.json'); fs.writeFileSync(list, '{');
  exits(w.rvr(['rename', 'smoke.rn.deploy', 'smoke.rn.ship']), 1, "global store's confirmation list cannot be read");
  fs.writeFileSync(list, '{}'); w.ok(['rename', 'smoke.rn.deploy', 'smoke.rn.ship']);
  refused(w.json(['run', 'smoke.rn.ship']), 'REQUIRES_CONFIRMATION');
});
step('confirm set lists a flag in the store that holds the entry (#255, #256, #257, #268)', () => {
  const w = world(); w.ok(['set', '-G', 'smoke.gdeploy', 'touch ran-g']);
  has(w.ok(['confirm', 'set', 'smoke.gdeploy']).all, 'stored only in the global store'); has(w.ok(['confirm', 'list', '-G']).out, 'smoke.gdeploy');
  w.ok(['rename', '-G', 'smoke.gdeploy', 'smoke.gship']); refused(w.json(['run', 'smoke.gship']), 'REQUIRES_CONFIRMATION');
  eq(fs.existsSync(path.join(w.proj, 'ran-g')), false, 'ran');
  w.ok(['set', 'smoke.fix', 'true']); w.ok(['confirm', 'set', 'smoke.fix']); w.ok(['confirm', 'set', '-G', 'smoke.fix']);
  if (FOLDS) exits(w.rvr(['confirm', 'remove', 'SMOKE.FIX']), 1, 'project', 'global');
  const r = w.json(['confirm', 'remove', '-G', 'smoke.fix']); eq([r.ok, r.result.stillGated], [true, true]);
});
step('replies: written, shown, counted, moved and removed with the entry (#189)', () => {
  const w = world(); w.ok(['set', 'smoke.api', 'one']);
  has(w.ok(['reply', 'smoke.api', 'still true']).out, "Reply added to 'smoke.api' in the project store (note, by ada-b5fc)");
  has(w.replies().join(), /^smoke\.api@.*-n-ada-b5fc-[0-9a-f]{6}\.json$/);
  has(w.ok(['get', 'smoke.api']).out, 'Replies (1):', 'still true');
  eq(w.ok(['get', 'smoke.api', '-p']).out, 'one\n'); has(w.ok(['context', '-p']).out, '(1 reply, last ');
  w.mcp('reverie_reply', { key: 'smoke.api', text: 'from mcp' }); eq(w.replies().length, 2, 'after reverie_reply');
  w.ok(['rename', 'smoke.api', 'smoke.api2']); eq(w.replies().every(f => f.startsWith('smoke.api2@')), true, 'renamed');
  w.ok(['rm', 'smoke.api2', '-f']); eq(w.replies(), [], 'removed');
});
step('the handoff keeps one note and the page opens with it (#215)', () => {
  const w = world(); w.ok(['reply', 'context.next_session', 'first']);
  has(w.ok(['reply', 'context.next_session', 'second']).all, '1 older handoff note');
  eq(w.replies().length, 1); has(w.ok(['context', '-p']).out.slice(0, 700), 'second', 'ada');
  has(w.ok(['set', 'context.next_session', 'post']).all, 'handoff note');
});
step('resolve shows both sides of a conflict and keeps one (#215)', () => {
  const w = world({ git: true }); const commit = m => { w.git('add', '-A'); w.git('commit', '-qm', m); };
  w.ok(['set', 'smoke.c', 'base']); commit('base'); w.git('switch', '-qc', 'other');
  w.ok(['set', '-f', 'smoke.c', 'theirs']); commit('theirs'); w.git('switch', '-q', 'main');
  w.ok(['set', '-f', 'smoke.c', 'ours']); commit('ours'); eq(w.git('merge', 'other').code, 1, 'merge');
  refused(w.json(['get', 'smoke.c']), 'STORE_UNREADABLE'); has(w.ok(['resolve', 'smoke.c']).out, 'ours', 'theirs');
  w.ok(['resolve', 'smoke.c', '--keep', 'theirs']); has(w.ok(['get', 'smoke.c']).out, 'smoke.c: theirs', 'ours');
  w.git('add', '.reverie'); w.ok(['lint']);
});
step('an open question is listed until it is answered (#226)', () => {
  const w = world(); w.ok(['set', 'smoke.q', 'x']); w.ok(['reply', 'smoke.q', '--type', 'question', 'why?']);
  has(w.ok(['context', '-p']).out, 'Open questions:', /smoke\.q: 1 question, last .* by ada-b5fc/);
  eq(w.json(['context']).result.questions !== undefined, true, 'result.questions');
  w.ok(['reply', 'smoke.q', 'because']); hasNot(w.ok(['context', '-p']).out, 'Open questions:');
});
step('five replies are due for a fold, and --fold folds them (#227)', () => {
  const w = world(); w.ok(['set', 'smoke.f', 'x']); for (let i = 1; i <= 5; i++) w.ok(['reply', 'smoke.f', `r${i}`]);
  has(w.ok(['context', '-p']).out, ', fold due'); has(w.ok(['stale']).out, '1 thread due for a fold', 'smoke.f'); has(w.ok(['get', 'smoke.f']).out, '--fold');
  has(w.ok(['set', 'smoke.f', 'new truth', '--fold']).out, "Folded 5 replies into 'smoke.f'."); eq(w.replies(), []);
});
step('export and import carry the replies; one that would orphan them is refused (#186)', () => {
  const w = world(); const v = world(); const f = path.join(w.root, 'e.json'); const g = path.join(w.root, 'g.json');
  w.ok(['set', 'smoke.api', 'one']); w.ok(['reply', 'smoke.api', 'a reply']); w.ok(['data', 'export', 'entries', '-o', f, '--pretty']);
  const e = JSON.parse(fs.readFileSync(f, 'utf8')); if (!e.replies || !e.$reverie.repliesSha256) throw new Error('no replies in the export');
  has(v.ok(['data', 'import', 'entries', f, '--preview']).out, 'Replies (replace):', '[add]');
  has(v.ok(['data', 'import', 'entries', f, '-f']).all, 'Replies imported: 1 repl'); has(v.ok(['get', 'smoke.api']).out, 'a reply');
  has(v.ok(['data', 'import', 'entries', f, '-f', '--merge']).all, '0 replies added, 1 already there');
  delete e.entries.smoke; delete e.entries['smoke.api']; delete e.$reverie.sha256; fs.writeFileSync(g, JSON.stringify(e));
  const before = fs.readdirSync(v.file()).sort(); const r = v.json(['data', 'import', 'entries', g, '-f']);
  refused(r, 'INVALID_INPUT'); has(r.error.message, 'smoke.api'); eq(fs.readdirSync(v.file()).sort(), before, 'files');
});
step('--exact reaches an entry behind an alias, on the CLI and over MCP (#341, #305)', () => {
  const w = world(); w.ok(['set', 'smoke.ex', 'one']); w.ok(['set', 'smoke.other', 'two']);
  fs.writeFileSync(w.file('_aliases.json'), '{"smoke.ex":"smoke.other"}');
  exits(w.rvr(['lint']), 1, '1 alias stands in front of an entry');
  const r = w.ok(['get', 'smoke.ex', '-p']); eq(r.out, 'two\n'); if (!r.err) throw new Error('no warning');
  eq(w.ok(['get', '--exact', 'smoke.ex', '-p']).out, 'one\n'); w.ok(['set', '-f', '--exact', 'smoke.ex', 'three']);
  eq([w.ok(['get', '--exact', 'smoke.ex', '-p']).out, w.ok(['get', 'smoke.other', '-p']).out], ['three\n', 'two\n']);
  has(w.mcp('reverie_get', { key: 'smoke.ex' }), 'smoke.other: two', 'alias'); has(w.mcp('reverie_get', { key: 'smoke.ex', exact: true }), 'smoke.ex: three');
  w.ok(['rm', '--exact', 'smoke.ex', '-f']); eq(w.ok(['get', 'smoke.other', '-p']).out, 'two\n');
});
step('a legacy file beside store/ stops the global store, and is left as it is (#305)', () => {
  const w = world(); const f = path.join(w.data, 'confirm.json'); w.ok(['set', '-G', 'smoke.g', 'kept']); fs.writeFileSync(f, '{"smoke.g":true}');
  exits(w.rvr(['get', '-G', 'smoke.g']), 1, 'The global store is not available', 'confirm.json');
  refused(w.json(['set', '-G', 'smoke.h', 'x']), 'IO'); exits(w.rvr(['set', 'smoke.p', 'x']), 1, 'The global store is not available');
  eq(fs.readFileSync(f, 'utf8'), '{"smoke.g":true}'); hasNot(fs.readdirSync(w.data).join(' '), '.backup');
  fs.rmSync(f); eq(w.ok(['get', '-G', 'smoke.g', '-p']).out, 'kept\n');
});
step('a legacy store is migrated with its flags (#305)', () => {
  const w = world(); for (const f of fs.readdirSync(w.data)) fs.rmSync(path.join(w.data, f), { recursive: true });
  fs.writeFileSync(path.join(w.data, 'entries.json'), '{"smoke":{"leg":"touch ran-leg"}}'); fs.writeFileSync(path.join(w.data, 'confirm.json'), '{"smoke.leg":true}');
  refused(w.json(['run', '-G', 'smoke.leg']), 'REQUIRES_CONFIRMATION'); eq(fs.existsSync(path.join(w.proj, 'ran-leg')), false, 'ran');
  has(w.ok(['confirm', 'list', '-G']).out, 'smoke.leg');
  const files = fs.readdirSync(w.data); eq(['store', 'entries.json', 'confirm.json'].map(f => files.includes(f)), [true, false, false], files.join(' ')); has(files.join(' '), '.backup');
});

fs.rmSync(ROOT, { recursive: true, force: true });
console.log(`\n${tally.pass} passed, ${tally.fail} failed`);
process.exit(tally.fail ? 1 : 0);
