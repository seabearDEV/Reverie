// The differences the fix for #305 F160 makes, against a build before it:
//   bun scripts/scope-differential/diff.mjs --against <base dist> --expect scripts/scope-differential/expect-305-f160.mjs
//
// F160 (owner decision 2026-12-14): every run that reads a project's alias
// map asks while that map cannot be read. Nothing here runs a command (`run`
// is only ever `--dry`), so the runs make no difference. What does is the
// copy, which asks the same question of the same function (F158): `copy` and
// `reverie_copy` are refused (STORE_UNREADABLE) where a run by the name
// would ask because of an alias map, and that now includes the project's
// own map.
//
// One rule for that. It holds a difference only when the base's record shows
// that state: the project's `_aliases.json` does not parse, the copy was
// made from `proj` and not with a global scope, and the base made it. The
// reply must be the refusal word for word, and nothing may have been
// written: every file that differs is one the base's copy made or changed
// in the project store and the build under test did not. Where the base's
// copy was of a flagged entry it also wrote the flag (F158), so there the
// project's list differs too, by exactly the flags the base said it set.
//
// The review of #353 added a second difference, in words alone. That
// refusal's one printed way out for a map that is not valid is `data reset
// aliases`, which asks before it resets and does nothing where there is no
// terminal to answer at. A message that names it now says so (owner decision
// 2026-12-14). The second rule holds a difference only when taking those
// words out of the build under test's record leaves the base's record: the
// same reply, files, lists and maps, and the same rows but for a response
// that is no smaller. Every message of the build under test that names the
// reset must carry the words, and the first rule reads its record with them
// taken out. Two sentences name it. One is the hint for one file ("which
// empties it"): beside a warning, in a refusal, in a row's error. The other
// states the fix once for several files ("for the alias map (with -G in the
// global store"): on the front page, and under a text warning for two or
// more files. The first fix round left the second out; the second round
// (owner's yes, 2026-12-14) put it in. Not a message, and not changed: the
// `_README.md` a new store is given names the reset without the words.
//
// Nothing else may differ: no other output, store file, alias, flag, audit
// or telemetry row.

const parse = s => { try { return JSON.parse(s); } catch { return undefined; } };
const same = (x, y) => JSON.stringify(x) === JSON.stringify(y);
const sorted = o => Object.fromEntries(Object.keys(o).sort().map(k => [k, o[k]]));

/** The line a copy adds to its reply (src/copy.ts, copyFlaggedLine), word for word. */
function flaggedLine(source, dest, flagged) {
  if (flagged.length === 1 && flagged[0] === dest) return `'${dest}' requires confirmation to run, as '${source}' does.`;
  const named = flagged.slice(0, 3).map(k => `'${k}'`).join(', ') + (flagged.length > 3 ? `, and ${flagged.length - 3} more` : '');
  return `${flagged.length === 1 ? 'One copied entry requires' : `${flagged.length} copied entries require`} confirmation to run, as ${flagged.length === 1 ? 'its source does' : 'their sources do'}: ${named}.`;
}

/** The hint for an alias map that is not valid, as the base prints its end, and what the review of #353 put after it. */
const NO_TERMINAL = 'where there is no terminal to answer at, add `--force`';
/** Each sentence that names the reset: what the base prints up to the words, how the base goes on, how the build under test does. */
const PLACES = [
  ['`, which empties it', '', ` (it asks first; ${NO_TERMINAL})`],
  [' data reset aliases` for the alias map (with -G in the global store', ')', `; the reset asks first: ${NO_TERMINAL})`],
];
const count = (text, part) => text.split(part).length - 1;
/** The record with those words taken out; undefined where a sentence in it does not carry them, or none is there. */
function withoutForce(a) {
  let text = JSON.stringify(a);
  let places = 0;
  for (const [lead, base, under] of PLACES) {
    const here = count(text, lead);
    if (here !== count(text, lead + under)) return undefined;
    places += here;
    text = text.split(lead + under).join(lead + base);
  }
  return places === 0 ? undefined : JSON.parse(text);
}

/** The rows of both builds, one for one, the same but for a response that is no smaller in the build under test. */
function rowsButSize(rowsA, rowsB) {
  if (rowsA.length !== rowsB.length) return false;
  return rowsA.every((row, i) => {
    const ja = parse(row);
    const jb = parse(rowsB[i]);
    if (!ja || !jb) return row === rowsB[i];
    if (typeof ja.responseSize !== typeof jb.responseSize || ja.responseSize < jb.responseSize) return false;
    return same({ ...ja, responseSize: 0 }, { ...jb, responseSize: 0 });
  });
}

/** The second rule: the build under test's record, the words taken out, is the base's. */
function hintOnly(a, b) {
  if (!same(a.result, b.result) || !same(a.sidecars, b.sidecars)) return null;
  for (const f of new Set([...Object.keys(a.files), ...Object.keys(b.files)])) if (a.files[f] !== b.files[f]) return null;
  if (!rowsButSize(a.audit, b.audit) || !rowsButSize(a.telemetry, b.telemetry)) return null;
  return 'F160, its review: the hint that names `data reset aliases` says to add --force where there is no terminal';
}

/** A warning for a map that does not parse, taken apart: the file, and the fix it names. */
const unparsedMap = warning => /^(.+) is not a valid store file — no aliases are being read\. (Restore .+)$/s.exec(warning ?? '');

/**
 * One row each; the build under test's refused (STORE_UNREADABLE), with
 * `error` (undefined: none); the base's a success; otherwise the same row,
 * but for the response's size. The size is not predicted: the refusal names
 * the map's file, a row counts the bytes of this machine's path to it, and
 * the record holds `<ROOT>` in that path's place.
 */
function rowRefused(rowsA, rowsB, error) {
  if (rowsA.length !== 1 || rowsB.length !== 1) return false;
  const ja = parse(rowsA[0]);
  const jb = parse(rowsB[0]);
  if (!ja || !jb || jb.success !== true || jb.errorCode !== undefined) return false;
  if (ja.success !== false || ja.errorCode !== 'STORE_UNREADABLE' || ja.refusedReason !== 'store_unreadable' || ja.error !== error) return false;
  if (typeof ja.responseSize !== 'number' || ja.responseSize <= jb.responseSize) return false;
  const strip = (r) => { const c = { ...r }; for (const k of ['success', 'errorCode', 'responseSize', 'error', 'refusedReason', 'after']) delete c[k]; return c; };
  return same(strip(ja), strip(jb));
}

export default function expect305f160(inv, under, b) {
  // Nothing differs here but where the build under test names the reset.
  const a = withoutForce(under);
  if (!a) return null;
  return copyRefused(inv, a, b) ?? hintOnly(a, b);
}

/** The first rule, read from the build under test's record with the review's words taken out. */
function copyRefused(inv, a, b) {
  const cli = inv.surface === 'cli' && (inv.argv[0] === 'copy' || inv.argv[0] === 'cp');
  const mcp = inv.surface === 'mcp' && inv.tool === 'reverie_copy';
  if (!cli && !mcp) return null;

  // What was copied, as the base reports it.
  let source;
  let dest;
  if (cli) {
    const result = b.result?.stdout?.result;
    if (b.result?.stdout?.ok !== true || typeof result?.source !== 'string' || typeof result?.dest !== 'string') return null;
    ({ source, dest } = result);
  } else {
    // The first line says what was copied; a warning, where there is one, follows it.
    const said = /^Copied: (\S+) -> (\S+)$/.exec((b.result?.text ?? '').split('\n')[0]);
    if (b.result?.isError !== false || !said) return null;
    [, source, dest] = said;
  }
  // The state: from the project, a lookup that reads the project's map, and that map does not parse.
  const global = cli ? inv.argv.includes('-G') || inv.argv.includes('--global') : inv.args?.scope === 'global';
  if (global || inv.cwd !== 'proj') return null;
  const map = b.sidecars?.['project/_aliases.json'];
  if (typeof map !== 'string' || parse(map) !== undefined) return null;
  // The flags the base's copy set: the keys its project list holds that the
  // build under test's does not, each the copy or under it, and nothing else
  // of the list changed. The base said so, in its own words.
  const listA = parse(a.sidecars?.['project/_confirm.json'] ?? '{}');
  const listB = parse(b.sidecars?.['project/_confirm.json'] ?? '{}');
  if (listA === undefined || listB === undefined) return null;
  const flagged = Object.keys(listB).filter(k => !Object.hasOwn(listA, k)).sort();
  if (flagged.some(k => listB[k] !== true || (k !== dest && !k.startsWith(`${dest}.`)))) return null;
  if (!same(sorted(listA), sorted(Object.fromEntries(Object.entries(listB).filter(([k]) => !flagged.includes(k)))))) return null;
  const rest = cli ? [] : b.result.text.split('\n').slice(1);
  if (cli) {
    if (!same(b.result.stdout.result.flagged ?? [], flagged)) return null;
  } else if (flagged.length > 0) {
    if (rest.shift() !== flaggedLine(source, dest, flagged)) return null;
  }
  // The base warned of that map, once, and of nothing else.
  const warnings = cli
    ? (b.result.stdout.warnings ?? []).map(w => (w.code === 'STORE_UNREADABLE' ? w.message : undefined))
    : rest.map(line => (line.startsWith('warning: ') ? line.slice('warning: '.length) : undefined));
  const said = warnings.length === 1 ? unparsedMap(warnings[0]) : null;
  if (!said) return null;
  const [, file, fix] = said;
  const message = `Refusing to copy '${source}' while an alias map its name is looked up in cannot be read (a run by that name asks, and the copy would be made with no flag): ${file} is not a valid store file. Nothing was written. ${fix} Then retry.`;

  if (cli) {
    const expected = { reverie: '1', ok: false, command: 'copy', warnings: b.result.stdout.warnings, error: { code: 'STORE_UNREADABLE', message } };
    if (a.result.exit !== 1 || a.result.signal !== null || a.result.stderr !== '' || !same(a.result.stdout, expected)) return null;
  } else {
    const block = JSON.stringify({ code: 'STORE_UNREADABLE', attempted: 'write', files: [{ kind: 'aliases', file, reason: 'parse' }] }, null, 2);
    const text = `${message}\n\`\`\`json\n${block}\n\`\`\``;
    if (!same(a.result, { text, isError: true })) return null;
  }
  if (!rowRefused(a.audit, b.audit, cli ? undefined : `StoreUnreadableError: ${message}`)) return null;
  if (!rowRefused(a.telemetry, b.telemetry, undefined)) return null;

  // Nothing was written: no map changed, the project's list only as above,
  // and each file that differs is the project's list where the base flagged
  // the copy, or one the base's copy made in the project store (the copied
  // entries, and what a store's first write lays down) that the build under
  // test did not.
  for (const name of new Set([...Object.keys(a.sidecars ?? {}), ...Object.keys(b.sidecars ?? {})])) {
    if (name !== 'project/_confirm.json' && a.sidecars[name] !== b.sidecars[name]) return null;
  }
  const made = name => name === `${dest}.json` || name.startsWith(`${dest}.`) || ['.gitignore', '_README.md', '_epoch.json'].includes(name);
  for (const f of new Set([...Object.keys(a.files), ...Object.keys(b.files)])) {
    if (a.files[f] === b.files[f]) continue;
    if (f === 'proj/.reverie/_confirm.json' && flagged.length > 0 && a.files[f] !== undefined) continue;
    if (a.files[f] !== undefined || !f.startsWith('proj/.reverie/') || !made(f.slice('proj/.reverie/'.length))) return null;
  }
  return 'F160: a copy is refused while the project\'s alias map cannot be read, where a run by its name asks';
}
