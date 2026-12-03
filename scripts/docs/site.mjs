#!/usr/bin/env node
/**
 * The pages of the docs site, reverie.seabear.dev (#322), and the step that
 * stages them for Jekyll:
 *
 *   node scripts/docs/site.mjs <dir>
 *
 * copies the published part of docs/ into <dir>, which must not exist yet.
 * .github/workflows/pages.yml builds the site from it. Only what PUBLISHED
 * names is published: design notes, investigations, datasets, the release
 * checklist and the security advisory drafts stay in the repository alone.
 * scripts/docs/check.mjs fails a published page that links to anything else.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/** Paths under docs/: a file, or a directory with everything in it. */
export const PUBLISHED = [
  '_config.yml',
  'index.md',
  'concepts',
  'guides',
  'reference',
  'release-notes',
  'schema-guide.md',
  'token-savings.md',
  'ROADMAP.md',
];

/** Whether a path under docs/ (such as `guides/teams.md`) is published. */
export function isPublished(rel) {
  return PUBLISHED.some((p) => rel === p || rel.startsWith(`${p}/`));
}

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const out = process.argv[2];
  if (!out) { console.error('usage: node scripts/docs/site.mjs <dir>'); process.exit(2); }
  if (fs.existsSync(out)) { console.error(`${out} exists: give a new directory.`); process.exit(2); }
  fs.mkdirSync(out, { recursive: true });
  for (const p of PUBLISHED) fs.cpSync(path.join(ROOT, 'docs', p), path.join(out, p), { recursive: true });
  console.log(`staged ${PUBLISHED.length} paths of docs/ in ${out}`);
}
