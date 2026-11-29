// The differences ledger PR 5 (#305: L28–L41, alias commands) makes, against a build before it:
//   bun scripts/scope-differential/diff.mjs --against <main dist> --expect scripts/scope-differential/expect-305-pr5.mjs
//
// The module rebuilds the record of the build before (`b`) into the record
// the change predicts, one rule at a time, from the invocation and its world
// alone; the difference is expected only when that is exactly the record of
// the build under test (`a`): the result, every file, both alias and flag
// lists, every audit and telemetry row. A row's responseSize is recomputed
// from the predicted output, never taken from `a`. Each rule applies where
// its item applies, and nowhere else:
//
//   L29   An alias removal or rename (`alias remove|rename`, `remove -a`,
//         `rename -a`, `reverie_alias_remove`, `reverie_remove` /
//         `reverie_rename` with `is_alias`) of a name every object inherits
//         (`toString`, `hasOwnProperty`, `valueOf` where the map read does
//         not hold it): the build before reported success and rewrote the
//         list unchanged — creating the store's scaffolding, which these
//         worlds start without; the build under test answers NOT_FOUND
//         "Alias '<name>' not found." and writes nothing. Outside the
//         project, `reverie_remove` with `is_alias` and no scope asks the
//         global map first: the build before found the name there and went
//         on to the PROJECT_UNRESOLVED refusal; the build under test answers
//         "not found", as it does for any other name that is no alias.
//   L31   A default-scope alias rename, in the project, of an alias only
//         the global map holds: "Alias 'al.new' already exists."
//         (INVALID_INPUT) becomes the #260 refusal — NOT_FOUND, naming the
//         alias as global and pointing at -G / scope: "global" — with L39's
//         structured part.
//   L39   The same case for an alias removal, which already gave that
//         refusal: the CLI envelope's error gains `alias: { name, scope:
//         "global", target }`; over MCP a JSON block follows the message.
//   L32   `remove` / `reverie_remove` (scope omitted or "project") of a
//         project entry: one note per global alias left pointing at the
//         removed key or under it — a warning on the CLI, a `note:` line
//         over MCP — worded by removalNotes.
//   L33   `reverie_rename` with scope "project": the notes a default-scope
//         rename gives (#260) for the global aliases of the source, worded
//         "a rename with scope: \"project\"".
//   L34   `alias set al.new <n>`, `set <n> -a al.new` (no value), `rename
//         --set-alias al.new`, `reverie_alias_set`, `reverie_set` /
//         `reverie_rename` with `alias`: every other alias of the new
//         alias's target leaves the list the command wrote, not only the
//         last one listed.
//   L30   A CLI command's audit row whose key — the name as resolved — is
//         itself an alias name: the before-value (and the after-value a
//         confirm or a rename derives from it; a copy's, from its source) is
//         that entry's value, not the value of the entry its alias names.
//
// Nothing here covers L28, L35–L38, L40 or L41: no invocation reaches them
// (no `--confirm -a`, no chain, every import preview is refused for the
// import file's `k.gx` alias, no alias to a namespace, `get` only in JSON).
// Their tests are in src/__tests__/alias-commands-ledger.test.ts.
import { layoutNamed, GLOBAL_ENTRIES, PROJECT_ENTRIES } from './lib/worlds.mjs';

const STORES = { project: 'proj/.reverie', global: 'data/store' };
const SCAFFOLD = ['.gitignore', '_README.md', '_epoch.json'];

const parse = s => { try { return JSON.parse(s); } catch { return undefined; } };
const same = (x, y) => JSON.stringify(x) === JSON.stringify(y);
const sortKeys = o => Object.fromEntries(Object.entries(o).sort(([x], [y]) => x.localeCompare(y)));
const clone = o => JSON.parse(JSON.stringify(o));
const own = (m, n) => !!m && !m.$irregular && Object.hasOwn(m, n);
const inherited = n => !Object.hasOwn({}, n) && n in {};
const bytes = s => Buffer.byteLength(s, 'utf8');
const envelopeBytes = env => bytes(`${JSON.stringify(env, null, 2)}\n`);

// ── the invocation ─────────────────────────────────────────────────────

/** 'auto' (no -G, scope omitted), 'global' or 'project'. */
function scopeOf(inv) {
  if (inv.surface === 'cli') return inv.argv.includes('-G') ? 'global' : 'auto';
  return inv.args.scope ?? 'auto';
}

/** The store the command writes: undefined where it refuses (a project scope outside the project). */
function writtenStore(inv) {
  const scope = scopeOf(inv);
  if (scope === 'global') return 'global';
  return inv.cwd === 'proj' ? 'project' : undefined;
}

function worldMaps(inv) {
  const [project, global] = layoutNamed(inv.world).aliases;
  return { project, global };
}

/** An alias removal or rename by name: { kind, name }, or null. */
function aliasByName(inv) {
  if (inv.surface === 'cli') {
    const [c0, c1, c2] = inv.argv;
    if (c0 === 'alias' && (c1 === 'remove' || c1 === 'rename')) return { kind: c1, name: c2 };
    if ((c0 === 'remove' || c0 === 'rename') && c1 === '-a') return { kind: c0, name: c2 };
    return null;
  }
  const { tool, args } = inv;
  if (tool === 'reverie_alias_remove') return { kind: 'remove', name: args.alias };
  if (tool === 'reverie_remove' && args.is_alias) return { kind: 'remove', name: args.key };
  if (tool === 'reverie_rename' && args.is_alias) return { kind: 'rename', name: args.oldKey };
  return null;
}

const how = inv => (inv.surface === 'cli' ? '-G' : 'scope: "global"');

// ── the world's entries ────────────────────────────────────────────────

/** What the global store holds at `key`: an entry, a namespace, or nothing (storedKindAt). */
function globalKind(key) {
  if (Object.hasOwn(GLOBAL_ENTRIES, key)) return 'entry';
  return Object.keys(GLOBAL_ENTRIES).some(k => k.startsWith(`${key}.`)) ? 'namespace' : undefined;
}

/** The value a read of entry `key` in `scope` gives from `cwd`, or undefined when it is no leaf. */
function leafValue(key, scope, cwd) {
  if (scope !== 'global' && cwd === 'proj' && Object.hasOwn(PROJECT_ENTRIES, key)) return PROJECT_ENTRIES[key];
  return Object.hasOwn(GLOBAL_ENTRIES, key) ? GLOBAL_ENTRIES[key] : undefined;
}

/** The aliases of `map` that point at `key` or at a key under it, in map order. */
function pointingAt(map, key) {
  return Object.entries(map).filter(([, t]) => t === key || t.startsWith(`${key}.`));
}

// ── editing the predicted record ───────────────────────────────────────

/** Each row of the record, parsed; `f` edits it in place. */
function editRows(pred, f) {
  for (const part of ['audit', 'telemetry']) {
    pred[part] = pred[part].map(r => {
      const row = parse(r);
      if (!row) return r;
      f(row, part);
      return JSON.stringify(row);
    });
  }
}

/** The CLI envelope `env` with `warnings` holding `notes` before any STORE_UNREADABLE warning, keys in the envelope's order. */
function withWarnings(env, notes) {
  const warnings = [...(env.warnings ?? [])];
  const at = warnings.findIndex(w => w.code === 'STORE_UNREADABLE');
  warnings.splice(at === -1 ? warnings.length : at, 0, ...notes.map(message => ({ code: 'WARNING', message })));
  const out = {};
  for (const k of ['reverie', 'ok', 'command', 'result']) if (k in env) out[k] = env[k];
  out.warnings = warnings;
  if ('error' in env) out.error = env.error;
  return out;
}

/** MCP text with `lines` inserted before the first `warning:` block (the unreadable-file report). */
function insertBeforeWarnings(text, lines) {
  const all = text.split('\n');
  const at = all.findIndex(l => l.startsWith('warning: '));
  all.splice(at === -1 ? all.length : at, 0, ...lines);
  return all.join('\n');
}

/** The refusal's structured part, as MCP gives it after the message (#305 L39). */
const aliasBlock = alias => ['```json', ...JSON.stringify({ code: 'NOT_FOUND', alias }, null, 2).split('\n'), '```'];

// ── L29 ────────────────────────────────────────────────────────────────

/** L29 outside the project: `reverie_remove` with `is_alias`, scope omitted — refused for the project before, "not found" now. */
function l29Unresolved(inv, pred, cmd) {
  if (inv.surface !== 'mcp' || inv.tool !== 'reverie_remove' || scopeOf(inv) !== 'auto' || inv.cwd !== 'out') return null;
  if (own(worldMaps(inv).global, cmd.name)) return null;
  if (!pred.result.isError || !pred.result.text.startsWith('Project resolution failed;')) return null;
  const message = `Alias '${cmd.name}' not found.`;
  pred.result = { text: message, isError: true };
  // The refusal printed the world's real path, which the record shows as
  // <ROOT>: its size cannot be moved by a delta. The new answer is one block.
  pred.responseSize = bytes(message);
  editRows(pred, (row, part) => {
    if (row.errorCode !== 'PROJECT_UNRESOLVED') return;
    row.errorCode = 'NOT_FOUND';
    delete row.refusedReason;
    if (part === 'audit') row.error = message;
  });
  return 'L29';
}

function l29(inv, pred, a) {
  const cmd = aliasByName(inv);
  if (!cmd || !inherited(cmd.name)) return null;
  const store = writtenStore(inv);
  if (store === undefined) return l29Unresolved(inv, pred, cmd);
  const map = worldMaps(inv)[store];
  if (map.$irregular || own(map, cmd.name)) return null;
  const message = `Alias '${cmd.name}' not found.`;
  if (inv.surface === 'cli') {
    const env = pred.result.stdout;
    if (pred.result.exit !== 0 || env?.ok !== true) return null;
    pred.result = {
      ...pred.result,
      exit: 1,
      stdout: { reverie: env.reverie, ok: false, command: env.command, ...(env.warnings ? { warnings: env.warnings } : {}), error: { code: 'NOT_FOUND', message } },
    };
  } else {
    if (pred.result.isError) return null;
    const warnings = pred.result.text.split('\n').filter(l => l.startsWith('warning: '));
    pred.result = { text: [message, ...warnings].join('\n'), isError: true };
  }
  // The build before's no-op write: the store's scaffolding, and the list rewritten as it was.
  const dir = STORES[store];
  for (const f of SCAFFOLD) delete pred.files[`${dir}/${f}`];
  const listFile = `${dir}/_aliases.json`;
  if (pred.files[listFile] !== a.files[listFile] && pred.sidecars[`${store}/_aliases.json`] === a.sidecars[`${store}/_aliases.json`]) {
    pred.files[listFile] = a.files[listFile];
  }
  editRows(pred, (row, part) => {
    row.success = false;
    row.errorCode = 'NOT_FOUND';
    delete row.after;
    delete row.redundant;
    if (part === 'audit' && inv.surface === 'mcp') row.error = message;
  });
  return 'L29';
}

// ── L31 / L39 ──────────────────────────────────────────────────────────

function l31l39(inv, pred) {
  const cmd = aliasByName(inv);
  if (!cmd || scopeOf(inv) !== 'auto' || inv.cwd !== 'proj') return null;
  const { project, global } = worldMaps(inv);
  if (project.$irregular || global.$irregular || own(project, cmd.name) || !own(global, cmd.name)) return null;
  const target = global[cmd.name];
  const alias = { name: cmd.name, scope: 'global', target };
  const verb = cmd.kind === 'remove' ? ['removed', 'remove'] : ['renamed', 'rename'];
  const message = `Alias '${cmd.name}' is a global alias (-> ${target}), not one of this project's, so nothing was ${verb[0]}. To ${verb[1]} it, pass ${how(inv)}.`;
  const before = cmd.kind === 'remove' ? message : `Alias 'al.new' already exists.`;
  const beforeCode = cmd.kind === 'remove' ? 'NOT_FOUND' : 'INVALID_INPUT';
  if (inv.surface === 'cli') {
    const env = pred.result.stdout;
    if (env?.error?.code !== beforeCode || env.error.message !== before) return null;
    pred.result = { ...pred.result, stdout: { ...env, error: { code: 'NOT_FOUND', message, alias } } };
  } else {
    const lines = pred.result.text.split('\n');
    if (!pred.result.isError || lines[0] !== before) return null;
    pred.result = { text: [message, ...aliasBlock(alias), ...lines.slice(1)].join('\n'), isError: true };
    pred.blocksAdded += 1;
  }
  editRows(pred, (row, part) => {
    if (row.errorCode !== beforeCode) return;
    row.errorCode = 'NOT_FOUND';
    if (part === 'audit' && inv.surface === 'mcp') row.error = message;
  });
  return cmd.kind === 'remove' ? 'L39' : 'L31 + L39';
}

// ── L32 ────────────────────────────────────────────────────────────────

/** removalNotes, over the world's maps, for a removal of `key` from the project store. */
function removalNotesFor(inv, key) {
  const { project, global } = worldMaps(inv);
  if (global.$irregular || project.$irregular) return [];
  const projectAfter = Object.fromEntries(Object.entries(project).filter(([, t]) => t !== key && !t.startsWith(`${key}.`)));
  const asked = scopeOf(inv) === 'project' ? 'a removal with scope: "project"' : 'a removal without a scope';
  // The alias command that removes it (the CLI names itself index.js here).
  const remove = alias => (inv.surface === 'cli' ? `\`index.js alias remove -G ${alias}\`` : `reverie_alias_remove with alias "${alias}" and scope: "global"`);
  return pointingAt(global, key).map(([alias, target]) => {
    const only = `${asked} removes only this project's aliases`;
    const remedy = `To remove it too: ${remove(alias)}.`;
    const head = `The global alias '${alias}' still points at '${target}'`;
    if (own(projectAfter, alias)) return `${head}. In this project the project's alias '${alias}' (-> ${projectAfter[alias]}) is read instead; ${only}. ${remedy}`;
    const reaches = globalKind(target);
    if (reaches !== undefined) return `${head}, and in this project it now reaches the global ${reaches} '${target}': ${only}. ${remedy}`;
    return `${head}: ${only} (in another project '${target}' may be that project's own entry). ${remedy}`;
  });
}

function l32(inv, pred) {
  if (inv.cwd !== 'proj') return null;
  let key;
  if (inv.surface === 'cli') {
    if (inv.argv[0] !== 'remove' || inv.argv.includes('-a') || inv.argv.includes('-G')) return null;
    const env = pred.result.stdout;
    if (env?.ok !== true || typeof env.result?.key !== 'string') return null;
    key = env.result.key;
  } else {
    if (inv.tool !== 'reverie_remove' || inv.args.is_alias || inv.args.scope === 'global') return null;
    const m = /^Removed: (\S+)$/.exec(pred.result.text.split('\n')[0]);
    if (pred.result.isError || !m) return null;
    key = m[1];
  }
  const notes = removalNotesFor(inv, key);
  if (notes.length === 0) return null;
  if (inv.surface === 'cli') pred.result = { ...pred.result, stdout: withWarnings(pred.result.stdout, notes) };
  else pred.result = { ...pred.result, text: insertBeforeWarnings(pred.result.text, notes.map(n => `note: ${n}`)) };
  return 'L32';
}

// ── L33 ────────────────────────────────────────────────────────────────

/** The project's aliases after a rename of `src` to `dest` with `alias` (repointAliases, then withAlias). */
function projectAliasesAfterRename(project, src, dest, alias) {
  const updates = [];
  for (const [n, t] of Object.entries(project)) {
    if (t === src) updates.push([n, dest]);
    else if (t.startsWith(`${src}.`)) updates.push([n, dest + t.slice(src.length)]);
  }
  let out = { ...project };
  if (updates.length > 0) {
    const newTargets = new Set(updates.map(([, t]) => t));
    for (const [n, t] of Object.entries(out)) if (newTargets.has(t)) delete out[n];
    for (const [n, t] of updates) out[n] = t;
  }
  if (alias !== undefined) {
    out = Object.fromEntries(Object.entries(out).filter(([n, t]) => t !== dest || n === alias));
    out[alias] = dest;
  }
  return out;
}

function l33(inv, pred) {
  if (inv.surface !== 'mcp' || inv.tool !== 'reverie_rename' || inv.args.is_alias || inv.args.scope !== 'project' || inv.cwd !== 'proj') return null;
  const lines = pred.result.text.split('\n');
  const m = /^Renamed: (\S+) -> (\S+)$/.exec(lines[0]);
  if (pred.result.isError || !m) return null;
  const [, src, dest] = m;
  const { project, global } = worldMaps(inv);
  if (global.$irregular || project.$irregular) return null;
  const left = pointingAt(global, src);
  if (left.length === 0) return null;
  const after = projectAliasesAfterRename(project, src, dest, inv.args.alias);
  const asked = 'a rename with scope: "project"';
  const notes = left.map(([alias, target]) => {
    const head = `The global alias '${alias}' still points at '${target}'`;
    if (own(after, alias)) return `${head}. In this project the project's alias '${alias}' (-> ${after[alias]}) is read instead; ${asked} re-points only this project's aliases.`;
    const reaches = globalKind(target);
    if (reaches !== undefined) return `${head}, and in this project it now reaches the global ${reaches} '${target}': ${asked} re-points only this project's aliases.`;
    return `${head}: ${asked} re-points only this project's aliases (in another project '${target}' may be that project's own entry).`;
  });
  pred.result = { ...pred.result, text: [lines[0], ...notes.map(n => `note: ${n}`), ...lines.slice(1)].join('\n') };
  return 'L33';
}

// ── L34 ────────────────────────────────────────────────────────────────

/** Whether the invocation sets the alias `al.new` on an entry. */
function setsAlias(inv) {
  if (inv.surface === 'cli') {
    const [c0, c1, c2] = inv.argv;
    if (c0 === 'alias' && c1 === 'set' && c2 === 'al.new') return true;
    if (c0 === 'set' && inv.argv[2] === '-a' && inv.argv[3] === 'al.new') return true;   // `set <n> -a al.new`: no value
    if (c0 === 'rename' && inv.argv.includes('--set-alias')) return true;
    return false;
  }
  const { tool, args } = inv;
  if (tool === 'reverie_alias_set') return args.alias === 'al.new';
  return (tool === 'reverie_set' || tool === 'reverie_rename') && args.alias === 'al.new' && !args.is_alias;
}

function l34(inv, pred, a) {
  if (!setsAlias(inv)) return null;
  const store = writtenStore(inv);
  if (store === undefined) return null;
  const side = `${store}/_aliases.json`;
  const map = parse(pred.sidecars[side]);
  if (!map || typeof map !== 'object' || !Object.hasOwn(map, 'al.new')) return null;
  const target = map['al.new'];
  const others = Object.keys(map).filter(n => n !== 'al.new' && map[n] === target);
  if (others.length === 0) return null;
  for (const n of others) delete map[n];
  pred.sidecars[side] = JSON.stringify(map);
  const file = `${STORES[store]}/_aliases.json`;
  if (pred.sidecars[side] !== a.sidecars[side]) return null;
  pred.files[file] = a.files[file];
  return 'L34';
}

// ── L30 ────────────────────────────────────────────────────────────────

const L30_TOOLS = new Set(['reverie_set', 'reverie_rename', 'reverie_remove', 'reverie_confirm_set', 'reverie_confirm_remove', 'reverie_copy']);

function l30(inv, pred) {
  // `remove -a` / `rename -a` name an alias, not a resolved key.
  if (inv.surface !== 'cli' || inv.argv[1] === '-a') return null;
  let changed = false;
  let bad = false;
  // A batch `set` may write one key twice (two names, one target): the
  // later pair's before-value is what the earlier pair wrote.
  const written = new Map();
  pred.audit = pred.audit.map(r => {
    const row = parse(r);
    if (!row || !L30_TOOLS.has(row.tool) || typeof row.key !== 'string' || !('before' in row) && row.tool !== 'reverie_copy') return r;
    const scope = row.scope === 'global' ? 'global' : 'auto';
    if (row.tool === 'reverie_copy') {
      if (!('after' in row)) return r;
      const want = leafValue(row.params?.source, scope, inv.cwd);
      if (want === undefined) { if (row.after !== undefined) bad = true; return r; }
      if (row.after === want) return r;
      row.after = want;
    } else {
      const want = written.has(row.key) ? written.get(row.key) : leafValue(row.key, scope, inv.cwd);
      if (row.tool === 'reverie_set' && typeof row.after === 'string') written.set(row.key, row.after);
      if (want === undefined || row.before === want) return r;
      const derived = row.tool === 'reverie_rename' || row.tool === 'reverie_confirm_set' || row.tool === 'reverie_confirm_remove';
      if (derived && 'after' in row) {
        if (row.after !== row.before) bad = true;
        row.after = want;
      }
      row.before = want;
    }
    changed = true;
    return JSON.stringify(row);
  });
  if (bad) return undefined;
  return changed ? 'L30' : null;
}

// ── sizes, and the rule ────────────────────────────────────────────────

/** Every row's responseSize, recomputed from the predicted output where the output changed. */
function resize(inv, pred, b) {
  if (inv.surface === 'cli') {
    const before = envelopeBytes(b.result.stdout);
    const after = envelopeBytes(pred.result.stdout);
    if (before === after) return;
    editRows(pred, row => { if (row.responseSize === before) row.responseSize = after; });
  } else if (pred.responseSize !== undefined) {
    editRows(pred, row => { if (typeof row.responseSize === 'number' && row.responseSize !== 0) row.responseSize = pred.responseSize; });
  } else {
    const delta = bytes(pred.result.text) - bytes(b.result.text) - pred.blocksAdded;
    if (delta === 0) return;
    editRows(pred, row => { if (typeof row.responseSize === 'number' && row.responseSize !== 0) row.responseSize += delta; });
  }
}

function rowsSame(expected, actual) {
  if (expected.length !== actual.length) return false;
  return expected.every((er, i) => {
    const e = parse(er), x = parse(actual[i]);
    if (!e || !x) return er === actual[i];
    return same(sortKeys(e), sortKeys(x));
  });
}

export default function expect305pr5(inv, a, b) {
  const pred = { ...clone(b), blocksAdded: 0, responseSize: undefined };
  const used = [];
  for (const rule of [l29, l31l39, l32, l33, l34, l30]) {
    const name = rule(inv, pred, a);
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
