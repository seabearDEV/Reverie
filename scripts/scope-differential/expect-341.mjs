// The differences #341 (`--exact`) and #305's F126-F128 make, against a build
// before them:
//   bun scripts/scope-differential/diff.mjs --against <base dist> --expect scripts/scope-differential/expect-341.mjs
//
// A hint that names `rm`, `set` or `confirm remove` for a key now prints it
// with `--exact`, so that the command acts on that key whatever alias has its
// name. Four places reach these worlds:
//   README   the _README.md a store is born with names `set --exact` and
//            `rm --exact <key>`, and says what the flag does. Every store a
//            world's command creates gets the new text, so that file differs
//            by exactly the base's text against this one's.
//   flag     `confirm remove`'s refusal, where a flag under another name or
//            in the other list still gates the key, names
//            `confirm remove [-G] --exact <key>` (F126).
//   kept     `rm`'s warning of the one flag it leaves named `confirm remove`
//            with no key; it names `confirm remove [-G] --exact <key>`, the
//            key the warning quotes, with -G where the removal had it (F126).
//   context  the fix `reverie_context` states once for its unreadable files
//            names `rm --exact <key>` for an entry (F127).
// In `flag`, `kept` and `context` the text gains those words once, and the
// rows change only by responseSize, by their bytes.
//
// F128 (a confirmation list holding anything but `true` is unreadable) makes
// no difference here: no world holds such a list. The gate fuzzer checks it.
//
// Nor do the later items of the same pull request: with them in, the run
// reports the same differences and nothing unexpected. Each changes output
// only where a world would have to export a list it cannot read (F134), print
// a hint that names `get` or `confirm set` (F133), trim a front page that
// carries a merge or pinned-list warning (F130), hold a control character in
// a value or a name (F131), or keep a legacy file or a FIFO in its data
// directory (F129, F136). Their own tests and the release-notes check hold
// those.
//
// Nothing else may differ: no other output, store file, alias, flag, audit or
// telemetry row. The module rebuilds the base's record (`b`) into the one the
// change predicts, and expects the difference only when that is the record
// of the build under test (`a`).

import path from 'node:path';
import { compareRecords } from './lib/exec.mjs';

/** The README's two texts, as lib/exec.mjs hashes a file. */
const README_NOW = 'F 941f0cf04ec8c1d3';
const README_BASE = 'F 1110db5deeff994e';

const EXACT = ' --exact';
/** `<bin> confirm remove[ -G] <key>` in backticks, as the refusal names it: the flag goes before the key. */
const FLAG_COMMAND = /(`[^` ]+ confirm remove(?: -G)?)( (?!--exact )[^`]+`)/g;
/** The stated fix's `<bin> rm <key>` for an entry. */
const RM_ANY = /(`[^` ]+ rm)( <key>` for an entry)/g;
/** `rm`'s warning of one flag left: the name it quotes, and the command it named without one. A key a shell would need quoted is not matched. */
const KEPT = /(The confirmation flag listed under '([A-Za-z0-9._-]+)' stays: a flag gates its name in every project\. Clear it with `[^` ]+ confirm remove)(` once nothing uses it\.)/g;

const clone = o => JSON.parse(JSON.stringify(o));

/**
 * `pred` with the one match of `re` in its result rewritten by `to`, and its
 * rows larger by the bytes that adds; false when there is not exactly one.
 */
function rewrite(pred, re, to) {
  const text = JSON.stringify(pred.result);
  if ((text.match(re) ?? []).length !== 1) return false;
  const next = text.replace(re, to);
  pred.result = JSON.parse(next);
  const delta = Buffer.byteLength(next) - Buffer.byteLength(text);
  const resize = row => {
    const o = JSON.parse(row);
    return typeof o.responseSize === 'number' ? JSON.stringify({ ...o, responseSize: o.responseSize + delta }) : row;
  };
  pred.audit = pred.audit.map(resize);
  pred.telemetry = pred.telemetry.map(resize);
  return true;
}

export default function expect341(inv, a, b) {
  const pred = clone(b);
  const rules = [];

  for (const [file, hash] of Object.entries(pred.files)) {
    if (path.basename(file) !== '_README.md' || hash !== README_BASE || a.files[file] !== README_NOW) continue;
    pred.files[file] = README_NOW;
    if (!rules.includes('README')) rules.push('README');
  }

  if (inv.surface === 'cli' && inv.argv[0] === 'confirm' && inv.argv[1] === 'remove' && rewrite(pred, FLAG_COMMAND, `$1${EXACT}$2`)) rules.push('flag');
  if (inv.surface === 'cli' && inv.argv[0] === 'remove') {
    const g = inv.argv.includes('-G') || inv.argv.includes('--global') ? ' -G' : '';
    if (rewrite(pred, KEPT, `$1${g}${EXACT} $2$3`)) rules.push('kept');
  }
  if (inv.surface === 'mcp' && inv.tool === 'reverie_context' && rewrite(pred, RM_ANY, `$1${EXACT}$2`)) rules.push('context');

  return rules.length > 0 && compareRecords(a, pred).length === 0 ? `#341: ${rules.join(', ')}` : null;
}
