// The differences the release audit's fix PR (#305: F151 to F158) makes,
// against a build before it:
//   bun scripts/scope-differential/diff.mjs --against <main dist> --expect scripts/scope-differential/expect-305-audit.mjs
//
// One rule, F158 (owner decision 2026-12-14: fix now): a copy carries the
// confirmation flag of what it copies. `copy` and `reverie_copy` of an entry
// the run gate asks for flag the copy, in the list of the store the copy
// lands in, and say so:
//   - the CLI's --json result gains `flagged`, the copied keys that were
//     flagged, sorted;
//   - `reverie_copy`'s text gains one line that names them;
//   - that store's `_confirm.json` gains those keys and nothing else;
//   - the rows change only by responseSize, by the bytes the reply gained.
// The rule holds a difference only when every key it names is the copy of a
// key that one of the two lists flags, as the base's record shows them.
//
// The rest of the PR makes no difference here. No world is in a git work
// tree, holds a sidecar under another spelling, or exports through a link
// (F151 to F157): their own tests and the release-notes check hold those.
//
// Nothing else may differ: no other output, store file, alias, flag, audit
// or telemetry row. The module rebuilds the base's record (`b`) into the one
// the change predicts, and expects the difference only when that is the
// record of the build under test (`a`).

import crypto from 'node:crypto';
import { compareRecords } from './lib/exec.mjs';

const clone = o => JSON.parse(JSON.stringify(o));
const parse = s => { try { return JSON.parse(s); } catch { return undefined; } };

/** The store's own bytes for a confirmation list, hashed as lib/exec.mjs hashes a file. */
function listHash(list) {
  const sorted = Object.fromEntries(Object.keys(list).sort().map(k => [k, true]));
  return `F ${crypto.createHash('sha1').update(JSON.stringify(sorted, null, 2)).digest('hex').slice(0, 16)}`;
}

/** The line a copy adds to its reply (src/copy.ts, copyFlaggedLine), word for word. */
function flaggedLine(source, dest, flagged) {
  if (flagged.length === 1 && flagged[0] === dest) return `'${dest}' requires confirmation to run, as '${source}' does.`;
  const named = flagged.slice(0, 3).map(k => `'${k}'`).join(', ') + (flagged.length > 3 ? `, and ${flagged.length - 3} more` : '');
  return `${flagged.length === 1 ? 'One copied entry requires' : `${flagged.length} copied entries require`} confirmation to run, as ${flagged.length === 1 ? 'its source does' : 'their sources do'}: ${named}.`;
}

/** Every row larger by `delta` bytes of reply. */
function resized(rows, delta) {
  return rows.map((row) => {
    const o = JSON.parse(row);
    return typeof o.responseSize === 'number' ? JSON.stringify({ ...o, responseSize: o.responseSize + delta }) : row;
  });
}

export default function expect305audit(inv, a, b) {
  const cli = inv.surface === 'cli' && (inv.argv[0] === 'copy' || inv.argv[0] === 'cp');
  const mcp = inv.surface === 'mcp' && inv.tool === 'reverie_copy';
  if (!cli && !mcp) return null;

  // What was copied, as the base reports it, and where it landed.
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
  const global = cli ? inv.argv.includes('-G') || inv.argv.includes('--global') : inv.args?.scope === 'global';
  const written = global ? 'global' : 'project';
  const sidecar = `${written}/_confirm.json`;

  // The keys the build under test flagged: the written list's new ones.
  const before = parse(b.sidecars?.[sidecar] ?? '{}');
  const after = parse(a.sidecars?.[sidecar] ?? '{}');
  if (before === undefined || after === undefined) return null;
  const flagged = Object.keys(after).filter(k => !Object.hasOwn(before, k)).sort();
  if (flagged.length === 0 || flagged.some(k => after[k] !== true)) return null;
  // Each is the copy of a key one of the two lists flags.
  const lists = ['project/_confirm.json', 'global/_confirm.json'].map(name => parse(b.sidecars?.[name] ?? '{}') ?? {});
  const gates = new Set(lists.flatMap(list => Object.keys(list).filter(k => list[k] === true).map(k => k.toLowerCase())));
  for (const key of flagged) {
    if (key !== dest && !key.startsWith(`${dest}.`)) return null;
    if (!gates.has((source + key.slice(dest.length)).toLowerCase())) return null;
  }

  const pred = clone(b);
  let delta;
  if (cli) {
    const was = Buffer.byteLength(JSON.stringify(pred.result.stdout, null, 2));
    pred.result.stdout.result = { ...pred.result.stdout.result, flagged };
    delta = Buffer.byteLength(JSON.stringify(pred.result.stdout, null, 2)) - was;
  } else {
    const line = `\n${flaggedLine(source, dest, flagged)}`;
    const [first, ...rest] = pred.result.text.split('\n');
    pred.result.text = [first + line, ...rest].join('\n');
    delta = Buffer.byteLength(line);
  }
  pred.audit = resized(pred.audit, delta);
  pred.telemetry = resized(pred.telemetry, delta);
  // The list's file: the one whose hash moved, which must be the written store's list with those keys added.
  const moved = Object.keys(a.files).filter(f => f.endsWith('/_confirm.json') && a.files[f] !== b.files[f]);
  if (moved.length !== 1) return null;
  pred.files[moved[0]] = listHash({ ...before, ...Object.fromEntries(flagged.map(k => [k, true])) });

  return compareRecords(a, pred).length === 0 ? 'F158: the copy of a gated entry is flagged' : null;
}
