// The differences #305's last PR before 1.4.0 (F116-F125) makes, against a
// build before it:
//   bun scripts/scope-differential/diff.mjs --against <main dist> --expect scripts/scope-differential/expect-305-last.mjs
//
// Both are F122's (owner decision 2026-12-06): no way out of a confirmation
// list the store cannot read empties it.
//   README   the _README.md a store is born with no longer names `data reset
//            confirm`. Every store a world's command creates gets the new
//            text, so that file differs by exactly main's text against this
//            one's.
//   context  the fix `reverie_context` states once for its unreadable files
//            (the worlds with an unreadable alias map) names `data reset
//            aliases` for the alias map, and no longer `confirm` for the
//            list. Its rows change only by responseSize, by that many bytes.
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

  return rules.length > 0 && compareRecords(a, pred).length === 0 ? `F122: ${rules.join(', ')}` : null;
}
