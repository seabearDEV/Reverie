#!/usr/bin/env node
/**
 * The pages of the docs site, reverie.seabear.dev (#322), the step that
 * stages them for Jekyll, and the check of what Jekyll built:
 *
 *   node scripts/docs/site.mjs <dir>            stage the published pages
 *   node scripts/docs/site.mjs --verify <site>  check the built site
 *
 * Staging copies the published part of docs/ into <dir>, which must not exist
 * yet. .github/workflows/docs-site.yml builds the site from it. Only what
 * PUBLISHED names is published: design notes, investigations, datasets, the
 * release checklist and the security advisory drafts stay in the repository
 * alone. scripts/docs/check.mjs fails a published page that links to
 * anything else.
 *
 * The site is served under seabear.dev's Content-Security-Policy, which
 * allows no script, no inline style and nothing from another origin. Verify
 * fails a built site that needs any of them, that links to a page or #anchor
 * it does not have, whose stylesheet names a file it does not have, that has a
 * page missing from the contents (docs/_data/contents.yml), that shows a
 * diagram's source or a mangled option name, or that still holds Markdown.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/** Paths under docs/: a file, or a directory with everything in it. */
export const PUBLISHED = [
  '_config.yml',
  '_data',
  '_layouts',
  'assets',
  'index.md',
  'concepts',
  'guides',
  'reference',
  'release-notes',
  'schema-guide.md',
  'token-savings.md',
  'ROADMAP.md',
];

/** The site's own origin: absolute links to it are internal. */
export const ORIGIN = 'https://reverie.seabear.dev';

/** Whether a path under docs/ (such as `guides/teams.md`) is published. */
export function isPublished(rel) {
  return PUBLISHED.some((p) => rel === p || rel.startsWith(`${p}/`));
}

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

function stage(out) {
  if (fs.existsSync(out)) { console.error(`${out} exists: give a new directory.`); process.exit(2); }
  fs.mkdirSync(out, { recursive: true });
  for (const p of PUBLISHED) fs.cpSync(path.join(ROOT, 'docs', p), path.join(out, p), { recursive: true });
  // The version the pages are for, which the footer names: the layout cannot read package.json.
  const { version } = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  fs.writeFileSync(path.join(out, '_data/build.json'), `${JSON.stringify({ version })}\n`);
  console.log(`staged ${PUBLISHED.length} paths of docs/ in ${out}`);
}

function files(dir, base = dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((d) => {
    const full = path.join(dir, d.name);
    return d.isDirectory() ? files(full, base) : [path.relative(base, full).split(path.sep).join('/')];
  });
}

/** Problems in a built site, as `file: problem` lines; empty when it passes. */
export function verify(site) {
  const problems = [];
  const all = files(site);
  const has = new Set(all);
  const html = all.filter((f) => f.endsWith('.html'));
  const ids = new Map(html.map((f) => [f, new Set([...fs.readFileSync(path.join(site, f), 'utf8').matchAll(/\sid="([^"]+)"/g)].map((m) => m[1]))]));

  if (!has.has('index.html')) problems.push('index.html: missing');
  for (const f of all.filter((f) => f.endsWith('.md'))) problems.push(`${f}: Markdown in the built site`);

  /** Whether a URL (absolute or `//host/…`) is on the site itself. */
  const own = (url) => {
    try { return new URL(url, `${ORIGIN}/`).origin === ORIGIN; } catch { return false; }
  };
  /** The file a link inside `from` names, or null when the site has none. */
  const target = (from, link) => {
    let p = link;
    if (/^([a-z][a-z0-9+.-]*:|\/\/)/i.test(link)) {
      if (!own(link)) return null;
      p = new URL(link).pathname;
    }
    p = decodeURI(p.split(/[?#]/)[0]);
    const rel = p === '' ? from : p.startsWith('/') ? p.slice(1) : path.posix.normalize(path.posix.join(path.posix.dirname(from), p));
    for (const c of [rel, `${rel}.html`, `${rel.replace(/\/?$/, '/')}index.html`.replace(/^\//, '')]) if (has.has(c)) return c;
    return null;
  };
  const offOrigin = (url) => /^([a-z][a-z0-9+.-]*:|\/\/)/i.test(url) && !own(url);

  for (const f of html) {
    const text = fs.readFileSync(path.join(site, f), 'utf8');
    for (const [re, what] of [
      [/<script\b/i, 'a script'],
      [/<style\b/i, 'a style element'],
      [/<[^>]+\sstyle\s*=/i, 'a style attribute'],
      [/<(iframe|object|embed|form)\b/i, 'an embed or form'],
      [/\son[a-z]+\s*=/i, 'an event handler attribute'],
      [/\blanguage-mermaid\b/, 'a Mermaid diagram, which needs a script: draw it as text'],
      [/(^|[\s(>])–[a-z]/m, 'an option that lost a hyphen (–json for --json)'],
    ]) if (re.test(text)) problems.push(`${f}: ${what}`);
    if (f !== 'index.html' && !/<a\b[^>]*\saria-current="page"/.test(text)) problems.push(`${f}: not in the contents (docs/_data/contents.yml)`);
    for (const [, url] of text.matchAll(/\ssrc="([^"]*)"/g)) if (offOrigin(url)) problems.push(`${f}: loads ${url}`);
    for (const [tag] of text.matchAll(/<link\b[^>]*>/g)) {
      const href = tag.match(/\shref="([^"]*)"/)?.[1] ?? '';
      if (offOrigin(href)) problems.push(`${f}: links in ${href}`);
      else if (/rel="stylesheet"/.test(tag) && !target(f, href)) problems.push(`${f}: no stylesheet at ${href}`);
    }
    for (const [, href] of text.matchAll(/<a\b[^>]*\shref="([^"]*)"/g)) {
      if (/^([a-z][a-z0-9+.-]*:|\/\/)/i.test(href) && !own(href)) continue;
      const t = target(f, href);
      const frag = href.includes('#') ? decodeURIComponent(href.slice(href.indexOf('#') + 1)) : '';
      if (!t) problems.push(`${f}: broken link ${href}`);
      else if (frag && !ids.get(t)?.has(frag)) problems.push(`${f}: no #${frag} in ${t}`);
    }
  }
  for (const f of all.filter((f) => f.endsWith('.css'))) {
    for (const [, url] of fs.readFileSync(path.join(site, f), 'utf8').matchAll(/url\(\s*['"]?([^'")]+)/g)) {
      if (offOrigin(url)) problems.push(`${f}: loads ${url}`);
      else if (!target(f, url)) problems.push(`${f}: no file at ${url}`);
    }
  }
  return problems;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [a, b] = process.argv.slice(2);
  if (a === '--verify' && b) {
    const problems = verify(b);
    for (const p of problems) console.error(`✗ ${p}`);
    const pages = files(b).filter((f) => f.endsWith('.html')).length;
    if (problems.length) { console.error(`${problems.length} problems in ${pages} pages`); process.exit(1); }
    console.log(`${pages} pages: no script, inline style or other origin; every link resolves`);
  } else if (a && !a.startsWith('-') && !b) {
    stage(a);
  } else {
    console.error('usage: node scripts/docs/site.mjs <dir> | --verify <site>');
    process.exit(2);
  }
}
