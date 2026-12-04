export function interpretEscapes(str: string): string {
  return str.replace(/\\([nt\\])/g, (_, ch: string) => {
    switch (ch) {
      case 'n': return '\n';
      case 't': return '\t';
      default: return ch;
    }
  });
}

/** Where a stored value's lines break on a text surface: a carriage return alone too, as in a thread (threadView.ts). */
export const VALUE_LINE_BREAK = /\r\n|\r|\n/;

/**
 * #305 F54: a stored value as a text surface prints it after a label of its
 * own (`key: `, `$ `, `[add] key: `) on a line starting at `indent`: each
 * further line of the value indented two spaces past that (an empty one
 * stays empty), so no text in a value starts a line the way the surface's
 * own lines do — a reply, a `warning:`, a confirm_token, a diff row. A
 * carriage return breaks a line as a newline does: at a terminal it would
 * return to the start of the line and print over it. Output that gives the
 * value exactly (--json, -p, --source) does not use this.
 */
export function indentValue(value: string, indent = ''): string {
  const [first, ...rest] = value.split(VALUE_LINE_BREAK);
  return [first, ...rest.map(line => (line === '' ? '' : `${indent}  ${line}`))].join('\n');
}

// Matching the ESC control character is the whole point here (ANSI SGR codes).
// eslint-disable-next-line no-control-regex
const ANSI_REGEX = /\x1b\[[0-9;]*m/g;

export function stripAnsi(str: string): string {
  return str.replace(ANSI_REGEX, '');
}

export function visibleLength(str: string): number {
  return stripAnsi(str).length;
}

/**
 * Slice a string to `maxVisible` visible characters, preserving ANSI
 * escape sequences intact. Returns [head, tail].
 */
function sliceVisible(str: string, maxVisible: number): [string, string] {
  let visible = 0;
  let i = 0;
  while (i < str.length && visible < maxVisible) {
    // Skip ANSI escape sequences without counting them
    if (str[i] === '\x1b' && str[i + 1] === '[') {
      const end = str.indexOf('m', i);
      if (end !== -1) {
        i = end + 1;
        continue;
      }
    }
    visible++;
    i++;
  }
  // Include any trailing ANSI codes that sit right at the split point
  while (i < str.length && str[i] === '\x1b' && str[i + 1] === '[') {
    const end = str.indexOf('m', i);
    if (end !== -1) {
      i = end + 1;
    } else {
      break;
    }
  }
  return [str.slice(0, i), str.slice(i)];
}

/**
 * Hard-break a single word that is wider than `width` visible characters.
 * Pushes complete lines into `lines` and returns the leftover fragment.
 */
function breakLongWord(word: string, width: number, lines: string[]): string {
  let remaining = word;
  while (visibleLength(remaining) > width) {
    const [head, tail] = sliceVisible(remaining, width);
    lines.push(head);
    remaining = tail;
  }
  return remaining;
}

export function wordWrap(text: string, width: number): string[] {
  if (width <= 0) return [text];
  if (visibleLength(text) <= width) return [text];

  const lines: string[] = [];
  const words = text.split(' ');
  let current = '';

  for (const word of words) {
    const wordVis = visibleLength(word);
    if (current === '') {
      if (wordVis > width) {
        current = breakLongWord(word, width, lines);
      } else {
        current = word;
      }
    } else if (visibleLength(current) + 1 + wordVis > width) {
      lines.push(current);
      if (wordVis > width) {
        current = breakLongWord(word, width, lines);
      } else {
        current = word;
      }
    } else {
      current += ' ' + word;
    }
  }

  if (current !== '') {
    lines.push(current);
  }

  return lines;
}
