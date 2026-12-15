// The differences the fix round of #354 (#305 F163) makes, against a build before it:
//   bun scripts/scope-differential/diff.mjs --against <base dist> --expect scripts/scope-differential/expect-305-f163.mjs
//
// F163 itself makes none here: no world holds a list or an alias map that is
// an empty file. The review of #354, 1.2 (owner decision 2026-12-14) does:
// every run asks while an alias map it reads cannot be read, and that now
// includes the global map for a run that reads no other, with `-G` or MCP
// scope "global", or from outside a project. Nothing here runs a command
// (`run` is only ever `--dry`), so the runs make no difference. What does is
// the copy, which asks the same question of the same function (F158): `copy`
// and `reverie_copy` are refused (STORE_UNREADABLE) where a run by the name
// would ask because of an alias map.
//
// One rule for that. It holds a difference only when the base's record shows
// that state: the global `_aliases.json` does not parse, the copy was made
// with a global scope or from outside the project, and the base made it. The
// reply must be the refusal word for word, and nothing may have been
// written: every file that differs is one the base's copy made or changed in
// the global store and the build under test did not. Where the base's copy
// was of a flagged entry it also wrote the flag (F158), so there the global
// list differs too, by exactly the flags the base said it set.
//
// A second form of it, where the base refused too. From outside a project a
// copy with no scope writes nowhere (PROJECT_UNRESOLVED), and the base said
// so. The build under test asks the gate's question first, as it and the
// base do there for a confirmation list that cannot be read, so its refusal
// is the alias map's (STORE_UNREADABLE). The rule holds that only when the
// base's reply is that refusal, the build under test's is the map's word for
// word, and no file, list or map differs.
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

/** The refusal of a copy for an alias map that does not parse, from the warning that names the map. */
const refusal = (source, file, fix) => `Refusing to copy '${source}' while an alias map its name is looked up in cannot be read (a run by that name asks, and the copy would be made with no flag): ${file} is not a valid store file. Nothing was written. ${fix} Then retry.`;

/** One row each, both refused: the base's for no project, the build under test's for the map; otherwise the same row. */
function rowRefusedFirst(rowsA, rowsB, error) {
  if (rowsA.length !== 1 || rowsB.length !== 1) return false;
  const ja = parse(rowsA[0]);
  const jb = parse(rowsB[0]);
  if (!ja || !jb || jb.success !== false || jb.errorCode !== 'PROJECT_UNRESOLVED') return false;
  if (ja.success !== false || ja.errorCode !== 'STORE_UNREADABLE' || ja.refusedReason !== 'store_unreadable' || ja.error !== error) return false;
  if (typeof ja.responseSize !== 'number' || typeof jb.responseSize !== 'number') return false;
  const strip = (r) => { const c = { ...r }; for (const k of ['errorCode', 'responseSize', 'error', 'refusedReason']) delete c[k]; return c; };
  return same(strip(ja), strip(jb));
}

/** The second form: from outside a project with no scope, where the base refused for no project. */
function refusedFirst(inv, a, b, cli) {
  const source = cli ? inv.argv[1] : inv.args?.source;
  if (typeof source !== 'string') return null;
  let warning;
  if (cli) {
    const out = b.result?.stdout;
    if (b.result?.exit !== 1 || out?.ok !== false || out?.error?.code !== 'PROJECT_UNRESOLVED' || out?.warnings?.length !== 1 || out.warnings[0].code !== 'STORE_UNREADABLE') return null;
    warning = out.warnings[0].message;
  } else {
    const text = b.result?.text ?? '';
    const last = text.split('\n').pop();
    if (b.result?.isError !== true || !text.startsWith('Project resolution failed;') || !last.startsWith('warning: ')) return null;
    warning = last.slice('warning: '.length);
  }
  const said = unparsedMap(warning);
  if (!said) return null;
  const [, file, fix] = said;
  const message = refusal(source, file, fix);
  if (cli) {
    const expected = { reverie: '1', ok: false, command: 'copy', warnings: b.result.stdout.warnings, error: { code: 'STORE_UNREADABLE', message } };
    if (a.result.exit !== 1 || a.result.signal !== null || a.result.stderr !== '' || !same(a.result.stdout, expected)) return null;
  } else {
    const block = JSON.stringify({ code: 'STORE_UNREADABLE', attempted: 'write', files: [{ kind: 'aliases', file, reason: 'parse' }] }, null, 2);
    if (!same(a.result, { text: `${message}\n\`\`\`json\n${block}\n\`\`\``, isError: true })) return null;
  }
  if (!rowRefusedFirst(a.audit, b.audit, cli ? undefined : `StoreUnreadableError: ${message}`)) return null;
  if (!rowRefusedFirst(a.telemetry, b.telemetry, undefined)) return null;
  // Neither wrote anything.
  if (!same(a.sidecars, b.sidecars)) return null;
  for (const f of new Set([...Object.keys(a.files), ...Object.keys(b.files)])) if (a.files[f] !== b.files[f]) return null;
  return 'F163, its review: from outside a project a copy with no scope is refused for the global alias map that cannot be read, before it is refused for having no project';
}

export default function expect305f163(inv, a, b) {
  const cli = inv.surface === 'cli' && (inv.argv[0] === 'copy' || inv.argv[0] === 'cp');
  const mcp = inv.surface === 'mcp' && inv.tool === 'reverie_copy';
  if (!cli && !mcp) return null;
  {
    // The state of both forms: a lookup that reads the global map alone, and that map does not parse.
    const scoped = cli ? inv.argv.includes('-G') || inv.argv.includes('--global') : inv.args?.scope === 'global';
    const unparsed = b.sidecars?.['global/_aliases.json'];
    if (!scoped && inv.cwd !== 'proj' && typeof unparsed === 'string' && parse(unparsed) === undefined) {
      const first = refusedFirst(inv, a, b, cli);
      if (first) return first;
    }
  }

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
  // The state: a lookup that reads the global map alone (a global scope, or
  // no project to read one from), and that map does not parse.
  const global = cli ? inv.argv.includes('-G') || inv.argv.includes('--global') : inv.args?.scope === 'global';
  if (!global && inv.cwd === 'proj') return null;
  const map = b.sidecars?.['global/_aliases.json'];
  if (typeof map !== 'string' || parse(map) !== undefined) return null;
  // The flags the base's copy set: the keys its global list holds that the
  // build under test's does not, each the copy or under it, and nothing else
  // of the list changed. The base said so, in its own words.
  const listA = parse(a.sidecars?.['global/_confirm.json'] ?? '{}');
  const listB = parse(b.sidecars?.['global/_confirm.json'] ?? '{}');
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

  // Nothing was written: no map changed, the global list only as above,
  // and each file that differs is the global list where the base flagged
  // the copy, or one the base's copy made in the global store (the copied
  // entries, and what a store's first write lays down) that the build under
  // test did not.
  for (const name of new Set([...Object.keys(a.sidecars ?? {}), ...Object.keys(b.sidecars ?? {})])) {
    if (name !== 'global/_confirm.json' && a.sidecars[name] !== b.sidecars[name]) return null;
  }
  const made = name => name === `${dest}.json` || name.startsWith(`${dest}.`) || ['.gitignore', '_README.md', '_epoch.json'].includes(name);
  for (const f of new Set([...Object.keys(a.files), ...Object.keys(b.files)])) {
    if (a.files[f] === b.files[f]) continue;
    if (f === 'data/store/_confirm.json' && flagged.length > 0 && a.files[f] !== undefined) continue;
    if (a.files[f] !== undefined || !f.startsWith('data/store/') || !made(f.slice('data/store/'.length))) return null;
  }
  return 'F163, its review: a copy that reads the global alias map alone is refused while that map cannot be read, where a run by its name asks';
}
