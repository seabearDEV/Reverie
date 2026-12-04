// #305 F1: no workflow pinned Bun, so CI and the release binaries took the
// latest release while local development ran another. One file, .bun-version,
// now names the exact Bun; every setup-bun step reads it, and it may not fall
// below the floor sea-build.js enforces for a release binary (#305 L64).

import * as fs from 'fs';
import * as path from 'path';

const ROOT = path.resolve(__dirname, '..', '..');
const WORKFLOWS = path.join(ROOT, '.github', 'workflows');

describe('the Bun every workflow installs (#305 F1)', () => {
  it('.bun-version names one exact release, at or above the release floor', () => {
    const file = path.join(ROOT, '.bun-version');
    expect(fs.existsSync(file)).toBe(true);
    const pinned = fs.readFileSync(file, 'utf8').trim();
    expect(pinned).toMatch(/^\d+\.\d+\.\d+$/);

    const seaBuild = fs.readFileSync(path.join(ROOT, 'scripts', 'sea-build.js'), 'utf8');
    const floor = /const MIN_BUN = \[(\d+), (\d+), (\d+)\];/.exec(seaBuild);
    expect(floor).not.toBeNull();
    const diff = [1, 2, 3].map(i => Number(pinned.split('.')[i - 1]) - Number(floor![i])).find(d => d !== 0) ?? 0;
    expect(diff).toBeGreaterThanOrEqual(0);
  });

  it('every setup-bun step reads .bun-version and names no version of its own', () => {
    const steps: string[] = [];
    for (const name of fs.readdirSync(WORKFLOWS).filter(n => /\.ya?ml$/.test(n))) {
      const lines = fs.readFileSync(path.join(WORKFLOWS, name), 'utf8').split('\n');
      lines.forEach((line, i) => {
        const m = /^(\s*)- uses: oven-sh\/setup-bun@/.exec(line);
        if (!m) return;
        // The step runs until the next line at its own indent or less.
        const indent = m[1]!.length;
        const body: string[] = [];
        for (let j = i + 1; j < lines.length; j++) {
          const next = lines[j]!;
          if (next.trim() !== '' && next.search(/\S/) <= indent) break;
          body.push(next.trim());
        }
        steps.push(`${name}:${i + 1}`);
        expect({ step: `${name}:${i + 1}`, body: body.filter(Boolean) })
          .toEqual({ step: `${name}:${i + 1}`, body: ['with:', 'bun-version-file: .bun-version'] });
      });
    }
    expect(steps.length).toBeGreaterThan(0);
  });
});
