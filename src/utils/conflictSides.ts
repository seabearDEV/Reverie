/**
 * The two sides of a store file git left with conflict markers (#215 step 3,
 * `rvr resolve`). Pure: no I/O, no store imports.
 *
 * Store files are pretty-printed JSON in which every string is one line (a
 * newline in a value is escaped), so a marker line can only be git's: a line
 * that is exactly `=======`, or starts with `<<<<<<< `, `||||||| ` or
 * `>>>>>>> `, never comes from a value. Each side is the lines outside every
 * hunk plus that side's lines inside each hunk; a `|||||||` section (the
 * merge base, under `merge.conflictStyle` diff3 or zdiff3) belongs to
 * neither side, and is the base this returns when every hunk has one.
 */

export interface ConflictSides {
  ours: string;
  theirs: string;
  /** The merge base, when every hunk carries a `|||||||` section (diff3, zdiff3). */
  base?: string;
  /** What follows `<<<<<<<` on the first hunk (`HEAD`, a commit), if anything. */
  oursLabel?: string;
  /** What follows `>>>>>>>` on the first hunk (a branch, a commit), if anything. */
  theirsLabel?: string;
}

type Marker = 'open' | 'base' | 'split' | 'close';

/** Which marker `line` (its line ending removed) is, with the label after it. */
function markerOf(line: string): { marker: Marker; label?: string } | undefined {
  const m = /^(<{7}|\|{7}|={7}|>{7})(?: (.*))?$/.exec(line);
  if (!m) return undefined;
  const lead = m[1].charAt(0);
  const marker: Marker = lead === '<' ? 'open' : lead === '|' ? 'base' : lead === '=' ? 'split' : 'close';
  // `=======` takes no label: a line with text after it is not a marker.
  if (marker === 'split' && m[2] !== undefined) return undefined;
  const label = m[2]?.trim();
  return label ? { marker, label } : { marker };
}

/**
 * Both sides of `raw`, or undefined when it holds no complete hunk, or
 * markers out of order (nested, unterminated, a `=======` outside a hunk).
 * The caller decides whether each side is a valid store file.
 */
export function splitConflict(raw: string): ConflictSides | undefined {
  // Keep each line's ending, so each side is the file's bytes on that side.
  const lines = raw.split(/(?<=\n)/);
  let state: 'common' | 'ours' | 'base' | 'theirs' = 'common';
  let ours = '';
  let theirs = '';
  let base = '';
  let hunks = 0;
  let baseHunks = 0;
  let oursLabel: string | undefined;
  let theirsLabel: string | undefined;
  for (const line of lines) {
    const m = markerOf(line.replace(/\r?\n$/, ''));
    if (m === undefined) {
      if (state === 'common' || state === 'ours') ours += line;
      if (state === 'common' || state === 'theirs') theirs += line;
      if (state === 'common' || state === 'base') base += line;
      continue;
    }
    switch (m.marker) {
      case 'open':
        if (state !== 'common') return undefined;
        if (hunks === 0) oursLabel = m.label;
        state = 'ours';
        break;
      case 'base':
        if (state !== 'ours') return undefined;
        baseHunks++;
        state = 'base';
        break;
      case 'split':
        if (state !== 'ours' && state !== 'base') return undefined;
        state = 'theirs';
        break;
      case 'close':
        if (state !== 'theirs') return undefined;
        if (hunks === 0) theirsLabel = m.label;
        hunks++;
        state = 'common';
        break;
    }
  }
  if (state !== 'common' || hunks === 0) return undefined;
  const sides: ConflictSides = { ours, theirs };
  if (baseHunks === hunks) sides.base = base;
  if (oursLabel !== undefined) sides.oursLabel = oursLabel;
  if (theirsLabel !== undefined) sides.theirsLabel = theirsLabel;
  return sides;
}
