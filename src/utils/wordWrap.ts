import { shellSpelling } from './keyCollision';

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
 * return to the start of the line and print over it. A line that holds a
 * terminal control is spelled `$'…'` (shownValueLine, #305 F115). Output
 * that gives the value exactly (--json, -p, --source) does not use this.
 */
export function indentValue(value: string, indent = ''): string {
  const [first, ...rest] = value.split(VALUE_LINE_BREAK);
  return [shownValueLine(first), ...rest.map(line => (line === '' ? '' : `${indent}  ${shownValueLine(line)}`))].join('\n');
}

/**
 * #305 F115: does `line` hold a terminal control, a C0 control other than
 * the tab (a newline or a carriage return breaks the line before this is
 * asked), DEL, or a C1 control? A format character (Cf) is not one here.
 */
function holdsTerminalControl(line: string): boolean {
  for (let i = 0; i < line.length; i++) {
    const c = line.charCodeAt(i);
    if ((c < 0x20 && c !== 0x09 && c !== 0x0a && c !== 0x0d) || (c >= 0x7f && c <= 0x9f)) return true;
  }
  return false;
}

/**
 * #305 F115: one line of a stored value as a text surface prints it. One
 * that holds a terminal control is spelled as bash and zsh read it, `$'…'`
 * (shellSpelling): printed raw, a cloned store's value cleared the screen,
 * retitled the window or wrote the clipboard (OSC 52). Any other as it is,
 * a tab and a format character (Cf) included. Output that gives the value
 * exactly (--json, -p, --source, export) does not use this.
 */
export function shownValueLine(line: string): string {
  return holdsTerminalControl(line) ? shellSpelling(line) ?? line : line;
}

/** #305 F115: shownValueLine on each line of `text`, its line breaks as they are. */
export function shownValueLines(text: string): string {
  return text.split(/(\r\n|\r|\n)/).map((part, i) => (i % 2 === 0 ? shownValueLine(part) : part)).join('');
}

/**
 * #305 F131: shownValueLines for a log row, which prints the text in one
 * piece: a carriage return on its own breaks the line as a newline does, as
 * `get` shows it. Printed as it was, it returned the cursor, and what the
 * value held after it overprinted the row with one of its own. A CRLF stays
 * as it is.
 */
export function shownLogValue(text: string): string {
  return shownValueLines(text).replace(/\r(?!\n)/g, '\n');
}

/** `text` with its lines after the first set in by `pad`, as a log row prints a value: at the margin one could pass for a row of its own. */
export function underFirstLine(text: string, pad: string): string {
  return text.replace(/\n(?=[^\r\n])/g, `\n${pad}`);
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
