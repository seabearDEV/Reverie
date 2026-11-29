// The differences ledger PR 6 (#305: L42–L46, merges and lint) makes, against a build before it:
//   bun scripts/scope-differential/diff.mjs --against <main dist> --expect scripts/scope-differential/expect-305-pr6.mjs
//
// The module rebuilds the record of the build before (`b`) into the record
// the change predicts, from the invocation and its world alone; the
// difference is expected only when that is exactly the record of the build
// under test (`a`): the result, every file, both alias and flag lists, every
// audit and telemetry row. A row's responseSize is recomputed from the
// predicted output. Each rule applies where its item applies:
//
//   L42   A name typed to `get` / `run --dry` / `reverie_get` /
//         `reverie_run` (dry) that resolves through an alias named after an
//         entry of a store the scope reads — the world's `legacy-pair` and
//         `case` layouts hold such pairs — gets one ALIAS_OVER_ENTRY warning
//         (first in the CLI envelope's warnings; a `warning:` line over
//         MCP). `context` / `reverie_context` name every such pair in the
//         view its scope reads — not an alias that an earlier map's alias of
//         the same name shadows — first among the CLI's warnings, and over
//         MCP after the header (and the handoff banner, which no world has).
//   L43   A write the build before made that stored a new entry under the
//         name of an alias in either store — a rename onto an alias's name,
//         `set` / `reverie_set` (a batch pair, `-a`) or `edit` whose key is
//         one — is refused (INVALID_INPUT, the aliasName refusal). Found by
//         the files: an entry file the build before created whose key such an
//         alias names (for a rename, after the written store's aliases are
//         re-pointed). The stores are left as the world built them; in a
//         batch, as the pairs that still landed leave them (the epoch two
//         less per refused pair). Where the build before already refused the
//         write with another collision (another case, a parent), the
//         aliasName refusal, checked first, takes its place.
//   read  The L43 check reads both stores' alias maps. So a CLI `-G` value
//         write (`set`, a batch, `copy`, `edit`) in a project whose
//         `_aliases.json` does not parse warns STORE_UNREADABLE about it, as
//         `set -G … -a` and `alias set -G` already did (#279's check reads
//         the other store too).
//
// Nothing here covers L44 (no world is a git work tree), L45 (every import
// is of aliases only) or L46 (no invocation runs lint). Their tests are in
// src/__tests__/merges-lint-ledger.test.ts.
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { layoutNamed, GLOBAL_ENTRIES, PROJECT_ENTRIES } from './lib/worlds.mjs';
import { makeWorld, storeFiles, sidecars } from './lib/exec.mjs';

const parse = s => { try { return JSON.parse(s); } catch { return undefined; } };
const same = (x, y) => JSON.stringify(x) === JSON.stringify(y);
const sortKeys = o => Object.fromEntries(Object.entries(o).sort(([x], [y]) => x.localeCompare(y)));
const clone = o => JSON.parse(JSON.stringify(o));
const own = (m, n) => !!m && !m.$irregular && Object.hasOwn(m, n);
const bytes = s => Buffer.byteLength(s, 'utf8');
const envelopeBytes = env => bytes(`${JSON.stringify(env, null, 2)}\n`);

// ── the invocation and its world ───────────────────────────────────────

/** 'auto' (no -G, scope omitted), 'global' or 'project'. */
function scopeOf(inv) {
  if (inv.surface === 'cli') return inv.argv.includes('-G') ? 'global' : 'auto';
  return inv.args.scope ?? 'auto';
}

function worldMaps(inv) {
  const [project, global] = layoutNamed(inv.world).aliases;
  return { project, global };
}

/** The stores as the world built them: files and sidecars, once per world. */
const initial = new Map();
function initialRecord(world) {
  if (!initial.has(world)) {
    const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'rvr-expect-pr6-'));
    try {
      makeWorld(root, { world });
      initial.set(world, { files: storeFiles(root), sidecars: sidecars(root) });
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  }
  return initial.get(world);
}

// ── L42: aliases in front of an entry ──────────────────────────────────

/** entryNamedBy over a world's keys: the name itself, or a key that differs only by case. */
function entryNamed(name, keys) {
  if (keys.includes(name)) return name;
  const lower = name.toLowerCase();
  return keys.find(k => k.toLowerCase() === lower);
}

/** The maps and stores a name typed in `scope` from `cwd` reads, in lookup order. */
function viewOf(inv, scope) {
  const { project, global } = worldMaps(inv);
  const inProject = inv.cwd === 'proj';
  const P = { store: 'project', map: project, keys: Object.keys(PROJECT_ENTRIES) };
  const G = { store: 'global', map: global, keys: Object.keys(GLOBAL_ENTRIES) };
  if (scope === 'global') return [G];
  if (scope === 'project') return [P];
  return inProject ? [P, G] : [G];
}

/** aliasesOverEntries over the view (an unreadable map holds nothing; an alias an earlier map's alias of the name shadows is not looked up). */
function pairsIn(inv, scope) {
  const view = viewOf(inv, scope);
  const out = [];
  const looked = new Set();
  for (const { store: aliasStore, map } of view) {
    if (map.$irregular) continue;
    for (const alias of Object.keys(map).sort()) {
      if (looked.has(alias)) continue;
      const target = map[alias];
      if (target === alias) continue;
      for (const { store: entryStore, keys } of view) {
        const entry = entryNamed(alias, keys);
        if (entry !== undefined && entry !== target) out.push({ alias, aliasStore, target, entry, entryStore });
      }
    }
    for (const alias of Object.keys(map)) looked.add(alias);
  }
  return out;
}

function pairMessage(p) {
  const entry = p.entry === p.alias ? 'an entry' : `the entry '${p.entry}'`;
  return `'${p.alias}' is a ${p.aliasStore} alias (-> ${p.target}) and also names ${entry} in the ${p.entryStore} store. `
    + `An alias is looked up before an entry, so '${p.alias}' means '${p.target}', and that entry cannot be reached by this name. `
    + 'Remove the alias, or give it another name (`alias rename`).';
}

/** The pair a typed name reads through: the first map of the view holding it, over an entry of the view. */
function pairFor(inv, scope, written) {
  const name = written.replace(/:$/, '');
  const view = viewOf(inv, scope);
  const used = view.find(({ map }) => own(map, name));
  if (!used) return undefined;
  const target = used.map[name];
  if (target === name) return undefined;
  for (const { store: entryStore, keys } of view) {
    const entry = entryNamed(name, keys);
    if (entry !== undefined && entry !== target) return { alias: name, aliasStore: used.store, target, entry, entryStore };
  }
  return undefined;
}


// ── editing the predicted record ───────────────────────────────────────

/** The CLI envelope with its keys in the order the CLI writes them. */
function envelope(env) {
  const out = {};
  for (const k of ['reverie', 'ok', 'command', 'result', 'warnings', 'error']) if (env[k] !== undefined) out[k] = env[k];
  return out;
}

/** Each row of the record, parsed; `f` edits it in place (or returns false to leave the row as it was). */
function editRows(pred, f) {
  for (const part of ['audit', 'telemetry']) {
    pred[part] = pred[part].map((r, i) => {
      const row = parse(r);
      if (!row) return r;
      if (f(row, part, i) === false) return r;
      return JSON.stringify(row);
    });
  }
}

/** MCP text with `lines` inserted before the first `warning:` block (an unreadable-file report). */
function insertBeforeWarnings(text, lines) {
  const all = text.split('\n');
  const at = all.findIndex(l => l.startsWith('warning: '));
  all.splice(at === -1 ? all.length : at, 0, ...lines);
  return all.join('\n');
}

const UNREADABLE_LINE = l => l.startsWith('warning: ') && l.includes('is not a valid store file');

// ── L42: get / run ─────────────────────────────────────────────────────

/** The name `get <n>` / `run --dry <n>` (CLI or MCP) reads, or undefined. */
function readName(inv) {
  if (inv.surface === 'cli') {
    if (inv.argv[0] === 'get' && inv.argv[1] !== undefined && !inv.argv[1].startsWith('-')) return { name: inv.argv[1], run: false };
    if (inv.argv[0] === 'run' && inv.argv[1] === '--dry') return { name: inv.argv[2], run: true };
    return undefined;
  }
  if (inv.tool === 'reverie_get' && typeof inv.args.key === 'string') return { name: inv.args.key, run: false };
  if (inv.tool === 'reverie_run' && inv.args.dry === true) return { name: inv.args.key, run: true };
  return undefined;
}

function l42read(inv, pred) {
  const read = readName(inv);
  if (!read) return null;
  const scope = scopeOf(inv);
  if (scope === 'project' && inv.cwd !== 'proj') return null;
  const p = pairFor(inv, scope, read.name);
  if (!p) return null;
  const message = pairMessage(p);
  if (inv.surface === 'cli') {
    const env = pred.result.stdout;
    if (env?.ok !== true) return undefined;
    pred.result.stdout = envelope({ ...env, warnings: [{ code: 'ALIAS_OVER_ENTRY', message }, ...(env.warnings ?? [])] });
  } else {
    if (pred.result.isError) return undefined;
    pred.result.text = insertBeforeWarnings(pred.result.text, [`warning: ${message}`]);
    // `run` adds a block of its own; `get` puts the line in its one block.
    if (read.run) pred.blocksAdded += 1;
  }
  return 'L42';
}

// ── L42: the bootstrap ─────────────────────────────────────────────────

function l42context(inv, pred) {
  const isContext = inv.surface === 'cli' ? inv.argv[0] === 'context' : inv.tool === 'reverie_context';
  if (!isContext) return null;
  const scope = scopeOf(inv);
  if (scope === 'project' && inv.cwd !== 'proj') return null;
  const pairs = pairsIn(inv, scope);
  if (pairs.length === 0) return null;
  if (pairs.length > 5) return undefined;   // no world holds more
  const messages = pairs.map(pairMessage);
  if (inv.surface === 'cli') {
    const env = pred.result.stdout;
    if (env?.ok !== true) return undefined;
    pred.result.stdout = envelope({ ...env, warnings: [...messages.map(message => ({ code: 'ALIAS_OVER_ENTRY', message })), ...(env.warnings ?? [])] });
  } else {
    if (pred.result.isError) return undefined;
    const lines = pred.result.text.split('\n');
    // After the header and its blank line, the unreadable-file lines and the
    // handoff banner (no world has either).
    lines.splice(2, 0, ...messages.map(m => `warning: ${m}`), '');
    pred.result.text = lines.join('\n');
  }
  return 'L42 context';
}

// ── L43 ────────────────────────────────────────────────────────────────

const STORES = { project: 'proj/.reverie', global: 'data/store' };
const KEYS = { project: Object.keys(PROJECT_ENTRIES), global: Object.keys(GLOBAL_ENTRIES) };

/** The entry key a store file path holds, or undefined for a sidecar or anything else. */
function entryAt(p) {
  for (const [store, dir] of Object.entries(STORES)) {
    if (!p.startsWith(`${dir}/`)) continue;
    const name = p.slice(dir.length + 1);
    if (name.includes('/') || name.startsWith('_') || !name.endsWith('.json')) return undefined;
    return { store, key: name.slice(0, -'.json'.length) };
  }
  return undefined;
}

/** repointAliases over a world's map: every alias of `src` (or under it) on `dest`. */
function repoint(map, src, dest) {
  const out = {};
  for (const [n, t] of Object.entries(map)) {
    if (t === src) out[n] = dest;
    else if (t.startsWith(`${src}.`)) out[n] = dest + t.slice(src.length);
    else out[n] = t;
  }
  return out;
}

/** The maps the L43 check asks, project first: the written store's re-pointed for a rename. */
function hidingMaps(inv, written, rename) {
  const { project, global } = worldMaps(inv);
  const maps = [];
  const add = (store, map) => {
    if (map.$irregular) return;   // reads as empty
    maps.push({ store, map: rename && store === written ? repoint(map, rename.src, rename.dest) : map });
  };
  if (inv.cwd === 'proj') add('project', project);
  add('global', global);
  return maps;
}

function hiding(key, maps) {
  for (const { store, map } of maps) if (own(map, key) && map[key] !== key) return { store, target: map[key] };
  return undefined;
}

const refusal = (key, h) => `Refusing to write '${key}': it is the name of the ${h.store} alias '${key}' (-> ${h.target}), `
  + 'and an alias is looked up before an entry, so the entry would be hidden behind it. Remove that alias first, or pick another key.';

/** The write the invocation makes: { kind, rename? }, or null. */
function writeOf(inv) {
  if (inv.surface === 'cli') {
    const [c0, c1, c2] = inv.argv;
    if (c0 === 'set' && c1?.includes('=')) return { kind: 'batch' };
    if (c0 === 'set' && c2 !== undefined && !c2.startsWith('-')) return { kind: 'set' };
    if (c0 === 'edit') return { kind: 'set' };
    if (c0 === 'rename' && c1 !== '-a') return { kind: 'rename', rename: { src: c1, dest: c2 } };
    return null;
  }
  const { tool, args } = inv;
  if (tool === 'reverie_set' && args.value !== undefined) return { kind: 'set' };
  if (tool === 'reverie_rename' && !args.is_alias) return { kind: 'rename', rename: { src: args.oldKey, dest: args.newKey } };
  return null;
}

/** The store a write in the invocation's scope lands in. */
function writtenStore(inv) {
  const scope = scopeOf(inv);
  if (scope === 'global') return 'global';
  return inv.cwd === 'proj' ? 'project' : undefined;
}

/** The refused result, from the build before's. */
function refusedResult(inv, b, message) {
  if (inv.surface === 'cli') {
    const warnings = (b.result.stdout?.warnings ?? []).filter(w => w.code === 'STORE_UNREADABLE');
    return { exit: 1, signal: null, stdout: envelope({ reverie: '1', ok: false, command: b.result.stdout.command, ...(warnings.length ? { warnings } : {}), error: { code: 'INVALID_INPUT', message } }), stderr: b.result.stderr };
  }
  const unreadable = b.result.text.split('\n').filter(UNREADABLE_LINE);
  return { text: [message, ...unreadable].join('\n'), isError: true };
}

const refuseRow = (inv, message) => (row, part) => {
  row.success = false;
  row.errorCode = 'INVALID_INPUT';
  delete row.after;
  delete row.redundant;
  if (part === 'audit' && inv.surface === 'mcp') row.error = message;
};

function l43(inv, pred, b) {
  const write = writeOf(inv);
  if (!write) return null;
  const init = initialRecord(inv.world);
  if (write.kind === 'batch') return l43batch(inv, pred, b, init);
  // The entry files the build before created.
  const created = Object.keys(pred.files).filter(p => !(p in init.files)).map(entryAt).filter(Boolean);
  if (created.length > 0) {
    const written = created[0].store;
    const maps = hidingMaps(inv, written, write.rename);
    const hit = created.map(c => ({ key: c.key, h: hiding(c.key, maps) })).find(x => x.h);
    if (!hit) return null;
    const message = refusal(hit.key, hit.h);
    pred.result = refusedResult(inv, b, message);
    pred.refused = true;
    pred.files = clone(init.files);
    pred.sidecars = clone(init.sidecars);
    editRows(pred, refuseRow(inv, message));
    return 'L43';
  }
  // Refused already, by another collision on the key: the aliasName refusal comes first now.
  const before = inv.surface === 'cli' ? pred.result.stdout?.error : (pred.result.isError ? { code: 'INVALID_INPUT', message: pred.result.text.split('\n')[0] } : undefined);
  const m = before?.code === 'INVALID_INPUT' ? /^Refusing to write '([^']+)': it (?:differs only by case|is the parent of)/.exec(before.message) : null;
  if (!m) return null;
  const written = writtenStore(inv);
  if (written === undefined || KEYS[written].includes(m[1])) return null;
  const h = hiding(m[1], hidingMaps(inv, written, write.rename));
  if (!h) return null;
  const message = refusal(m[1], h);
  pred.result = refusedResult(inv, b, message);
  editRows(pred, (row, part) => {
    if (row.errorCode !== 'INVALID_INPUT') return false;
    if (part === 'audit' && inv.surface === 'mcp') row.error = message;
  });
  return 'L43';
}

const hashOfText = text => `F ${crypto.createHash('sha1').update(text).digest('hex').slice(0, 16)}`;
const epochFile = n => hashOfText(`${JSON.stringify({ epoch: n })}\n`);
function epochOf(rec) {
  for (let n = 0; n <= 1000; n += 2) if (epochFile(n) === rec) return n;
  return undefined;
}

/**
 * A batch `set`: each pair on its own, refused where its key would be a new
 * entry under an alias's name. The envelope's result is the first pair's,
 * when it landed before any pair failed; its error, the last failure's.
 */
function l43batch(inv, pred, b, init) {
  const written = writtenStore(inv);
  if (written === undefined) return null;
  const maps = hidingMaps(inv, written, undefined);
  const stored = new Set(KEYS[written]);
  const refused = new Map();    // row index -> message: landed before, refused now
  const reworded = new Map();   // row index -> message: refused before by another collision
  let errorSeen = false, resultKey, lastFailure, landed = 0;
  pred.audit.forEach((r, i) => {
    const row = parse(r);
    if (!row || row.tool !== 'reverie_set') return;
    const key = row.key;
    if (row.success === true) {
      const h = stored.has(key) ? undefined : hiding(key, maps);
      if (h) { refused.set(i, refusal(key, h)); errorSeen = true; lastFailure = i; return; }
      stored.add(key);
      landed++;
      if (!errorSeen && resultKey === undefined) resultKey = key;
      return;
    }
    errorSeen = true;
    lastFailure = i;
    if (row.errorCode === 'INVALID_INPUT' && !KEYS[written].includes(key)) {
      const h = hiding(key, maps);
      if (h) reworded.set(i, refusal(key, h));
    }
  });
  if (refused.size === 0 && reworded.size === 0) return null;
  const dir = STORES[written];
  for (const i of refused.keys()) delete pred.files[`${dir}/${parse(pred.audit[i]).key}.json`];
  if (landed === 0) {
    pred.files = clone(init.files);
    pred.sidecars = clone(init.sidecars);
  } else if (refused.size > 0) {
    const ep = `${dir}/_epoch.json`;
    const n = epochOf(pred.files[ep]);
    if (n === undefined) return undefined;
    pred.files[ep] = epochFile(n - 2 * refused.size);
  }
  const env = pred.result.stdout;
  const error = refused.get(lastFailure) ?? reworded.get(lastFailure);
  const message = error ?? env.error?.message;
  if (message === undefined) return undefined;
  pred.result = {
    exit: 1, signal: null,
    stdout: envelope({ reverie: '1', ok: false, command: 'set', ...(resultKey !== undefined ? { result: { key: resultKey } } : {}), ...(env.warnings ? { warnings: env.warnings } : {}), error: { code: 'INVALID_INPUT', message } }),
    stderr: b.result.stderr,
  };
  for (const part of ['audit', 'telemetry']) {
    pred[part] = pred[part].map((r, i) => {
      if (!refused.has(i)) return r;
      const row = parse(r);
      refuseRow(inv, refused.get(i))(row, part);
      return JSON.stringify(row);
    });
  }
  return 'L43 batch';
}

// ── read: the L43 check reads the project's broken alias map ───────────

const PROJECT_MAP_UNREADABLE = '.reverie/_aliases.json is not a valid store file — no aliases are being read. Restore .reverie/_aliases.json '
  + 'from version control or a backup, or remove it: `index.js data reset aliases`, which empties it.';

function read(inv, pred) {
  if (inv.surface !== 'cli' || inv.world !== 'unreadable-project' || inv.cwd !== 'proj' || !inv.argv.includes('-G')) return null;
  const c0 = inv.argv[0];
  const w = writeOf(inv);
  if (!(c0 === 'copy' || (w && (w.kind === 'set' || w.kind === 'batch')))) return null;
  const env = pred.result.stdout;
  if (!env || (env.warnings ?? []).some(x => x.code === 'STORE_UNREADABLE')) return null;
  pred.result.stdout = envelope({ ...env, warnings: [...(env.warnings ?? []), { code: 'STORE_UNREADABLE', message: PROJECT_MAP_UNREADABLE }] });
  return 'read';
}

// ── sizes, and the rule ────────────────────────────────────────────────

/**
 * Every row's responseSize, moved by what the predicted output adds or drops.
 * A size counts the world's real path where the record shows <ROOT>, so it
 * moves by a delta, never recomputed: the CLI row that carries the envelope
 * (a batch's earlier pairs carry 0), and over MCP each row of the call.
 */
function resize(inv, pred, b) {
  if (inv.surface === 'cli') {
    const delta = envelopeBytes(pred.result.stdout) - envelopeBytes(b.result.stdout);
    if (delta === 0) return;
    editRows(pred, row => { if (typeof row.responseSize !== 'number' || row.responseSize === 0) return false; row.responseSize += delta; });
    return;
  }
  if (pred.refused) {
    // The success text the refusal replaces may name the store by its real
    // path (`Set: k (5B) → project (<ROOT>/proj/.reverie)`), which the
    // record shows as <ROOT>: the real path's extra length is read off the
    // build before's own row, and the refusal sized from it. Its blocks: the
    // message, and each unreadable-file warning after it.
    const blocks = t => 1 + t.split('\n').filter(UNREADABLE_LINE).length;
    const roots = t => t.split('<ROOT>').length - 1;
    const sizes = b.audit.map(r => parse(r)?.responseSize).filter(n => typeof n === 'number' && n > 0);
    if (sizes.length === 0) return;
    const extra = sizes[0] - (bytes(b.result.text) - (blocks(b.result.text) - 1));
    const per = roots(b.result.text) > 0 ? extra / roots(b.result.text) : 0;
    const size = bytes(pred.result.text) - (blocks(pred.result.text) - 1) + roots(pred.result.text) * per;
    editRows(pred, row => { if (typeof row.responseSize !== 'number' || row.responseSize === 0) return false; row.responseSize = size; });
    return;
  }
  // The record joins a call's text blocks with newlines; a size counts only the blocks.
  const delta = bytes(pred.result.text) - bytes(b.result.text) - pred.blocksAdded;
  if (delta === 0) return;
  editRows(pred, row => { if (typeof row.responseSize !== 'number' || row.responseSize === 0) return false; row.responseSize += delta; });
}

function rowsSame(expected, actual) {
  if (expected.length !== actual.length) return false;
  return expected.every((er, i) => {
    const e = parse(er), x = parse(actual[i]);
    if (!e || !x) return er === actual[i];
    return same(sortKeys(e), sortKeys(x));
  });
}

/** The predicted record, for a script that shows where a prediction and a record part. */
export function _debug(inv, a, b) {
  const pred = { ...clone(b), blocksAdded: 0 };
  for (const rule of [l42read, l42context, l43, read]) if (rule(inv, pred, b) === undefined) break;
  resize(inv, pred, b);
  return pred;
}

export default function expect305pr6(inv, a, b) {
  const pred = { ...clone(b), blocksAdded: 0 };
  const used = [];
  for (const rule of [l42read, l42context, l43, read]) {
    const name = rule(inv, pred, b);
    if (name === undefined) return null;
    if (name) used.push(name);
  }
  if (used.length === 0) return null;
  resize(inv, pred, b);
  if (!same(pred.result, a.result)) return null;
  if (!same(sortKeys(pred.files), sortKeys(a.files))) return null;
  if (!same(pred.sidecars, a.sidecars)) return null;
  if (!rowsSame(pred.audit, a.audit) || !rowsSame(pred.telemetry, a.telemetry)) return null;
  return used.join(' + ');
}
