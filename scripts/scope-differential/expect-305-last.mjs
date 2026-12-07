// The differences #305's last PR before 1.4.0 (F116-F125) makes, against a
// build before it:
//   bun scripts/scope-differential/diff.mjs --against <main dist> --expect scripts/scope-differential/expect-305-last.mjs
//
// Two are F122's (owner decision 2026-12-06): no way out of a confirmation
// list the store cannot read empties it.
//   README   the _README.md a store is born with no longer names `data reset
//            confirm`. Every store a world's command creates gets the new
//            text, so that file differs by exactly main's text against this
//            one's.
//   context  the fix `reverie_context` states once for its unreadable files
//            (the worlds with an unreadable alias map) names `data reset
//            aliases` for the alias map, and no longer `confirm` for the
//            list. Its rows change only by responseSize, by that many bytes.
// One is F126's:
//   confirm  `confirm remove` of a key still flagged elsewhere, in a world
//            whose alias map cannot be read, says to repair that map and run
//            it again where main named a `confirm remove`, which reads its
//            name through that map. It removes nothing, as before. Its rows
//            change only by responseSize, by the message's change in bytes
//            (a path under <ROOT> is longer there than in the record).
// Nothing else may differ: no other output, store file, alias, flag, audit or
// telemetry row. The module rebuilds main's record (`b`) into the one the
// change predicts, and expects the difference only when that is the record
// of the build under test (`a`).

import path from 'node:path';
import { compareRecords } from './lib/exec.mjs';

/** The README's two texts, as lib/exec.mjs hashes a file. */
const README_NOW = 'F 1110db5deeff994e';
const README_MAIN = 'F 0b889e6398054378';

const MAIN_FIX = ' data reset aliases` or `confirm` for the alias map or the confirmation list (with -G in the global store)';
const NOW_FIX = ' data reset aliases` for the alias map (with -G in the global store)';

const clone = o => JSON.parse(JSON.stringify(o));

export default function expect305last(inv, a, b) {
  const pred = clone(b);
  const rules = [];

  for (const [file, hash] of Object.entries(pred.files)) {
    if (path.basename(file) !== '_README.md' || hash !== README_MAIN || a.files[file] !== README_NOW) continue;
    pred.files[file] = README_NOW;
    if (!rules.includes('README')) rules.push('README');
  }

  if (inv.surface === 'mcp' && inv.tool === 'reverie_context') {
    const text = JSON.stringify(pred.result);
    const times = text.split(MAIN_FIX).length - 1;
    if (times === 1) {
      pred.result = JSON.parse(text.replace(MAIN_FIX, NOW_FIX));
      const delta = Buffer.byteLength(NOW_FIX) - Buffer.byteLength(MAIN_FIX);
      const resize = row => {
        const o = JSON.parse(row);
        return typeof o.responseSize === 'number' ? JSON.stringify({ ...o, responseSize: o.responseSize + delta }) : row;
      };
      pred.audit = pred.audit.map(resize);
      pred.telemetry = pred.telemetry.map(resize);
      rules.push('context');
    }
  }

  if (inv.surface === 'cli' && /^confirm remove\b/.test(pred.result?.stdout?.command ?? '')) {
    const { error, warnings } = pred.result.stdout;
    const map = /^(\S+\/_aliases\.json) is not a valid store file/.exec(warnings?.[0]?.message ?? '')?.[1];
    const named = /( A flag is removed only under the name and in the list it is in): `index\.js confirm remove(?: -G)? \S+`\.$/;
    if (map !== undefined && warnings.length === 1 && named.test(error?.message ?? '')) {
      const before = Buffer.byteLength(error.message);
      error.message = error.message.replace(named, (_, lead) => `${lead}. But \`confirm remove\` reads its name through the aliases, and ${map} cannot be read: first repair it, then run this again.`);
      const delta = Buffer.byteLength(error.message) - before;
      const size = rows => JSON.parse(rows[0] ?? '{}').responseSize;
      const grew = size(a.audit) - size(pred.audit);
      if (map.startsWith('<ROOT>') ? grew <= delta : grew !== delta) return null;
      const resize = row => { const o = JSON.parse(row); return JSON.stringify({ ...o, responseSize: o.responseSize + grew }); };
      pred.audit = pred.audit.map(resize);
      pred.telemetry = pred.telemetry.map(resize);
      rules.push('confirm');
    }
  }

  if (rules.length === 0 || compareRecords(a, pred).length > 0) return null;
  return `${rules.includes('confirm') ? 'F126' : 'F122'}: ${rules.join(', ')}`;
}
