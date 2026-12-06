// The differences the final 1.4.0 PR (#305: the release audit's Found items)
// makes, against a build before it:
//   bun scripts/scope-differential/diff.mjs --against <main dist> --expect scripts/scope-differential/expect-305-final.mjs
//
// One module for the whole PR (the job takes one new or changed module). Each
// rule names its item; every difference must be one of them, exactly:
//   F29  an unscoped import preview from a directory in no project (`data
//        import … --preview`, `reverie_import` with `preview: true` and no
//        scope) refuses as its apply does, PROJECT_UNRESOLVED with the
//        resolver's diagnostic, instead of diffing the file against the
//        global store. The rows change only by that refusal.
//   F17  `rm` of a name no store holds, from a directory in no project, in
//        the default scope, refuses as every write does (PROJECT_UNRESOLVED,
//        exit 1) instead of warning "not found" and exiting 0.
//   F6   (and F81, its reply and confirm remove) in a world whose alias map
//        cannot be read, a command that looks a name up and finds nothing
//        answers as get does (STORE_UNREADABLE, naming the map) instead of
//        NOT_FOUND, or ok with "not found" / "no flag is listed".
//   F24  on a disk that folds names (a local macOS run; Linux CI never sees
//        it), `get` and `reverie_get` of a key typed in another case answer
//        under the stored key: the --json result key, and MCP's label and
//        staleness tag, which was `[untracked]` when looked up under the
//        typed spelling. The rows change only by MCP's responseSize.
//   F93  the bootstrap's fix for one unreadable file says "Restore it",
//        not "Restore each" (reverie_context in the unreadable worlds; the
//        CLI's context runs with --json there). Its rows change only by
//        responseSize, by the text's change in bytes.
//   F93, F99  hints name the CLI as it was run: the resolver's refusal
//        says `index.js init` (the differential's CLI) where main said
//        `rvr init`, and over MCP every hint that named the server
//        (`mcp-server.js`) names the CLI. Main's record is rewritten so, its
//        rows' responseSize moved by the bytes that changes, and the other
//        rules judge what still differs.
//   F53  the _README.md a store is born with says `--keep` holds in a git
//        work tree only, and names the way out elsewhere. Every store a
//        world's command creates gets the new text, so that file differs by
//        exactly main's text against this one's, and the other rules judge
//        whatever else differs.
//   F28, F105, F113  a replace import (`data import … --force` without
//        `--merge`, `reverie_import` with `merge: false`) refused for its
//        file refuses before it writes its `pre-import` backup, where main
//        wrote the backup and then refused (the worlds' alias imports are
//        built to collide, #279). So `proj/.reverie.backups`, which main
//        left, is absent from the refused replace's record, and the other
//        rules judge whatever else differs. A replace that lands still
//        writes the backup, so a missing one there stays unexpected.
// Each predicate checks what changed as well as where, word for word.

import path from 'node:path';
import { compareRecords } from './lib/exec.mjs';

const parse = s => { try { return JSON.parse(s); } catch { return undefined; } };
const same = (x, y) => JSON.stringify(x) === JSON.stringify(y);

/** The resolver's refusal for an unscoped write from `<ROOT>/out`, which is in no project. */
const UNRESOLVED_OUT = [
  'Project resolution failed; refusing to write under scope:auto.',
  '',
  'Resolver tried (in order):',
  '  1. RVR_NO_PROJECT env: not set',
  '  2. RVR_PROJECT env: not set',
  '  3. Programmatic root override: not set',
  '  4. Walk up from <ROOT>/out: reached filesystem root without finding .reverie/ or .codexcli.json',
  '',
  'Choose one to proceed:',
  '  - run `index.js init` here, in a shell, to create a project store',
  '  - retry with explicit scope:"global" (MCP) or -G / --global (CLI) for an',
  '    intentional global-store write',
].join('\n');

const UNRESOLVED_OUT_BLOCK = JSON.stringify({
  code: 'PROJECT_UNRESOLVED',
  requested: 'auto',
  diagnostic: { rvrNoProject: false, rvrProjectFailed: false, startedFrom: '<ROOT>/out', walkReachedRoot: true, walkStoppedAtGlobalDir: false },
}, null, 2);

/**
 * Rows the same but for the refusal: errorCode → PROJECT_UNRESOLVED, the
 * response size, the error text (when given) and, over MCP, refusedReason.
 */
function rowsMoveTo(rowsA, rowsB, { error, refusedReason }) {
  if (rowsA.length !== 1 || rowsB.length !== 1) return false;
  const ja = parse(rowsA[0]), jb = parse(rowsB[0]);
  if (!ja || !jb || ja.success !== false || jb.success !== false) return false;
  if (ja.errorCode !== 'PROJECT_UNRESOLVED' || jb.errorCode === 'PROJECT_UNRESOLVED') return false;
  if (('error' in ja) !== (error !== undefined) || ('error' in ja && ja.error !== error)) return false;
  if (ja.refusedReason !== refusedReason) return false;
  const strip = r => { const c = { ...r }; for (const k of ['errorCode', 'responseSize', 'error', 'refusedReason']) delete c[k]; return c; };
  return same(strip(ja), strip(jb));
}

/**
 * One row each; the build under test's refused with `code` (and `refusedReason`),
 * its error one of `errors` (undefined: none); the other build's row as
 * `before` says; otherwise the same but for the response size.
 */
function rowsRefused(rowsA, rowsB, { code, errors, refusedReason, before }) {
  if (rowsA.length !== 1 || rowsB.length !== 1) return false;
  const ja = parse(rowsA[0]), jb = parse(rowsB[0]);
  if (!ja || !jb || ja.success !== false || ja.errorCode !== code) return false;
  if (!errors.includes(ja.error) || ja.refusedReason !== refusedReason || !before(jb)) return false;
  const strip = r => { const c = { ...r }; for (const k of ['success', 'errorCode', 'responseSize', 'error', 'refusedReason']) delete c[k]; return c; };
  return same(strip(ja), strip(jb));
}

const scoped = argv => argv.some(x => x === '-G' || x === '-P' || x === '--global' || x === '--project');

/** The "not found" warning `rm` gave for a name no store holds. */
const rmNotFound = (key, w) => w.code === 'WARNING' && w.message === `Entry '${key}' not found.`;

/** The key `rm` looked up (the typed name through the aliases): the other build's audit row's. */
const rowKey = rows => (rows.length === 1 ? parse(rows[0])?.key : undefined);

/** F17: `rm <name>` from `out`, default scope. */
function f17(inv, a, b, diffs) {
  if (inv.surface !== 'cli' || inv.cwd !== 'out' || inv.argv[0] !== 'remove' || scoped(inv.argv)) return null;
  if (diffs.some(x => x.part === 'files' || x.part === 'sidecars')) return null;
  const ra = a.result, rb = b.result, key = rowKey(b.audit);
  if (key === undefined || rb.exit !== 0 || rb.stdout?.ok !== true || !(rb.stdout.warnings ?? []).some(w => rmNotFound(key, w))) return null;
  const warnings = rb.stdout.warnings.filter(w => !rmNotFound(key, w));
  const expected = {
    reverie: '1', ok: false, command: 'remove',
    ...(warnings.length > 0 && { warnings }),
    error: { code: 'PROJECT_UNRESOLVED', message: UNRESOLVED_OUT },
  };
  if (ra.exit !== 1 || ra.stderr !== '' || !same(ra.stdout, expected)) return null;
  const was = r => r.success === true && r.errorCode === undefined;
  if (!rowsRefused(a.audit, b.audit, { code: 'PROJECT_UNRESOLVED', errors: [`ProjectResolutionError: ${UNRESOLVED_OUT}`], refusedReason: 'project_unresolved', before: was })) return null;
  if (!rowsRefused(a.telemetry, b.telemetry, { code: 'PROJECT_UNRESOLVED', errors: [undefined], refusedReason: 'project_unresolved', before: was })) return null;
  return 'F17: cli rm outside a project is PROJECT_UNRESOLVED';
}

/**
 * The refusal F6 gives for an alias map the other build only warned about:
 * "<file> is not a valid store file — no aliases are being read. <rest>"
 * becomes "Cannot read the alias map: <file> is not a valid store file. It
 * exists; this is not "not found". <rest>". Undefined for any other warning.
 */
function mapRefusal(warning) {
  const m = /^(.+) is not a valid store file \u2014 no aliases are being read\. (Restore .+)$/s.exec(warning);
  if (!m) return undefined;
  return { file: m[1], message: `Cannot read the alias map: ${m[1]} is not a valid store file. It exists; this is not "not found". ${m[2]}` };
}

const F6_CLI = new Set(['run', 'remove', 'copy', 'rename', 'edit', 'set', 'confirm', 'reply']);
const F6_MCP = new Set(['reverie_run', 'reverie_remove', 'reverie_copy', 'reverie_rename', 'reverie_reply']);
const notFoundBefore = r => (r.success === true && r.errorCode === undefined) || (r.success === false && r.errorCode === 'NOT_FOUND');

/** F6 / F81 on the CLI, in a world whose alias map cannot be read. */
function f6Cli(inv, a, b, diffs) {
  if (inv.surface !== 'cli' || !inv.world.startsWith('unreadable-') || !F6_CLI.has(inv.argv[0])) return null;
  if (diffs.some(x => x.part === 'files' || x.part === 'sidecars')) return null;
  const ra = a.result, rb = b.result;
  if (typeof rb.stdout !== 'object' || rb.stderr !== '') return null;
  const wasNotFound = rb.exit === 1 && rb.stdout.ok === false && rb.stdout.error?.code === 'NOT_FOUND';
  // Only rm (a "not found" warning) and confirm remove ("no flag is listed") answered ok.
  const wasOk = rb.exit === 0 && rb.stdout.ok === true
    && (inv.argv[0] === 'remove' || (inv.argv[0] === 'confirm' && inv.argv[1] === 'remove'));
  if (!wasNotFound && !wasOk) return null;
  const all = rb.stdout.warnings ?? [];
  const maps = all.filter(w => w.code === 'STORE_UNREADABLE');
  if (maps.length !== 1) return null;
  const refusal = mapRefusal(maps[0].message);
  if (!refusal) return null;
  // What the other build said instead: rm's "not found" warning, or nothing more.
  if (all.some(w => w !== maps[0] && !(inv.argv[0] === 'remove' && rmNotFound(rowKey(b.audit), w)))) return null;
  const expected = { reverie: '1', ok: false, command: rb.stdout.command, warnings: maps, error: { code: 'STORE_UNREADABLE', message: refusal.message } };
  if (ra.exit !== 1 || ra.stderr !== '' || !same(ra.stdout, expected)) return null;
  if (!rowsRefused(a.audit, b.audit, { code: 'STORE_UNREADABLE', errors: [undefined, `StoreUnreadableError: ${refusal.message}`], before: notFoundBefore })) return null;
  if (!rowsRefused(a.telemetry, b.telemetry, { code: 'STORE_UNREADABLE', errors: [undefined], before: notFoundBefore })) return null;
  return 'F6: cli lookup of a name an unreadable alias map may hold is STORE_UNREADABLE';
}

/** F6 / F81 over MCP, in a world whose alias map cannot be read. */
function f6Mcp(inv, a, b, diffs) {
  if (inv.surface !== 'mcp' || !inv.world.startsWith('unreadable-') || !F6_MCP.has(inv.tool)) return null;
  if (diffs.some(x => x.part === 'files' || x.part === 'sidecars')) return null;
  if (a.result.isError !== true || b.result.isError !== true) return null;
  const [first, ...rest] = b.result.text.split('\n');
  if (!/^(Key|Entry) '[^']*' not found\./.test(first) || rest.length !== 1 || !rest[0].startsWith('warning: ')) return null;
  const refusal = mapRefusal(rest[0].slice('warning: '.length));
  if (!refusal) return null;
  const block = JSON.stringify({ code: 'STORE_UNREADABLE', attempted: 'read', files: [{ kind: 'aliases', file: refusal.file, reason: 'parse' }] }, null, 2);
  if (a.result.text !== `${refusal.message}\n\`\`\`json\n${block}\n\`\`\``) return null;
  const was = r => r.success === false && r.errorCode === 'NOT_FOUND';
  if (!rowsRefused(a.audit, b.audit, { code: 'STORE_UNREADABLE', errors: [`StoreUnreadableError: ${refusal.message}`], before: was })) return null;
  if (!rowsRefused(a.telemetry, b.telemetry, { code: 'STORE_UNREADABLE', errors: [undefined], before: was })) return null;
  return 'F6: mcp lookup of a name an unreadable alias map may hold is STORE_UNREADABLE';
}

/** F29 on the CLI: `data import <type> <file> --preview` from `out`, no -G/-P. */
function f29Cli(inv, a, b, diffs) {
  if (inv.surface !== 'cli' || inv.cwd !== 'out') return null;
  const [d, i, , , ...rest] = inv.argv;
  if (d !== 'data' || i !== 'import' || !rest.includes('--preview')) return null;
  if (rest.some(x => x === '-G' || x === '-P' || x === '--global' || x === '--project')) return null;
  if (diffs.some(x => x.part === 'files' || x.part === 'sidecars')) return null;
  const ra = a.result, rb = b.result;
  if (ra.exit !== 1 || ra.stderr !== '' || typeof ra.stdout !== 'object') return null;
  // A warning the build before gave (an unreadable alias map) is given the same.
  const warnings = rb.stdout?.warnings;
  const expected = {
    reverie: '1', ok: false, command: 'data import',
    ...(warnings !== undefined && { warnings }),
    error: { code: 'PROJECT_UNRESOLVED', message: `Error importing data: ${UNRESOLVED_OUT}` },
  };
  if (!same(ra.stdout, expected)) return null;
  if (rb.stdout?.error?.code === 'PROJECT_UNRESOLVED') return null;
  if (!rowsMoveTo(a.audit, b.audit, {})) return null;
  if (!rowsMoveTo(a.telemetry, b.telemetry, {})) return null;
  return 'F29: cli unscoped import preview outside a project is PROJECT_UNRESOLVED';
}

/** F29 over MCP: `reverie_import` with `preview: true` and no scope, from `out`. */
function f29Mcp(inv, a, b, diffs) {
  if (inv.surface !== 'mcp' || inv.tool !== 'reverie_import' || inv.cwd !== 'out') return null;
  if (inv.args.preview !== true || inv.args.scope !== undefined) return null;
  if (diffs.some(x => x.part === 'files' || x.part === 'sidecars')) return null;
  if (a.result.isError !== true || b.result.isError !== true) return null;
  // The warning lines the build before gave after its refusal are given the same.
  const warnings = b.result.text.split('\n').slice(1);
  if (warnings.some(l => !l.startsWith('warning: '))) return null;
  if (a.result.text !== [`${UNRESOLVED_OUT}\n\`\`\`json\n${UNRESOLVED_OUT_BLOCK}\n\`\`\``, ...warnings].join('\n')) return null;
  if (!rowsMoveTo(a.audit, b.audit, { error: `ProjectResolutionError: ${UNRESOLVED_OUT}`, refusedReason: 'project_unresolved' })) return null;
  if (!rowsMoveTo(a.telemetry, b.telemetry, { refusedReason: 'project_unresolved' })) return null;
  return 'F29: reverie_import unscoped preview outside a project is PROJECT_UNRESOLVED';
}

/**
 * F53: the README's two texts, as lib/exec.mjs hashes a file (sha1 of its
 * bytes, 16 hex). `a` is this build's, `b` main's.
 */
const README_NOW = 'F 0b889e6398054378';
const README_MAIN = 'F ea08664cef1cec23';

/** The differences left once a store's _README.md changing exactly from main's text to this one's is set aside. */
function besideReadme(diffs) {
  let readme = false;
  const rest = [];
  for (const d of diffs) {
    if (d.part !== 'files') { rest.push(d); continue; }
    const others = d.files.filter(f => !(path.basename(f.path) === '_README.md' && f.a === README_NOW && f.b === README_MAIN));
    if (others.length < d.files.length) readme = true;
    if (others.length > 0) rest.push({ ...d, files: others });
  }
  return { readme, rest };
}

/** Another spelling of `typed` that a folding disk opens as the same entry: case aside, and not the same string. */
const otherCase = (stored, typed) => typeof stored === 'string' && stored !== typed && stored.toLowerCase() === typed.toLowerCase();

/** F24: `get <other spelling>` on the CLI, --json. */
function f24Cli(inv, a, b, diffs) {
  if (inv.surface !== 'cli' || inv.world !== 'case' || inv.argv[0] !== 'get') return null;
  if (diffs.some(x => x.part !== 'result')) return null;
  const typed = inv.argv[1], ra = a.result, rb = b.result;
  if (ra.exit !== 0 || rb.exit !== 0 || ra.stderr !== rb.stderr || typeof ra.stdout !== 'object' || typeof rb.stdout !== 'object') return null;
  const ka = Object.keys(ra.stdout.result ?? {}), kb = Object.keys(rb.stdout.result ?? {});
  if (ka.length !== 1 || kb.length !== 1 || kb[0] !== typed || !otherCase(ka[0], typed)) return null;
  const expected = { ...rb.stdout, result: { [ka[0]]: rb.stdout.result[typed] } };
  if (!same(ra.stdout, expected)) return null;
  return 'F24: cli get of another spelling answers under the stored key';
}

/** F24: `reverie_get` of another spelling. */
function f24Mcp(inv, a, b, diffs) {
  if (inv.surface !== 'mcp' || inv.world !== 'case' || inv.tool !== 'reverie_get') return null;
  if (diffs.some(x => !['result', 'audit', 'telemetry'].includes(x.part))) return null;
  const typed = inv.args.key, ta = a.result.text, tb = b.result.text;
  if (a.result.isError !== false || b.result.isError !== false || !tb.startsWith(`${typed}: `) || !tb.endsWith(' [untracked]')) return null;
  const m = /^([^:]+): /.exec(ta);
  if (!m || !otherCase(m[1], typed)) return null;
  const tag = / \[\d+d\]$/.exec(ta);
  const body = tb.slice(typed.length, -' [untracked]'.length);
  if (ta !== `${m[1]}${body}${tag ? tag[0] : ''}`) return null;
  const size = (rows, n) => rows.map(r => { const o = parse(r); if (!o || o.responseSize === undefined) return r; return JSON.stringify({ ...o, responseSize: n }); });
  const n = Buffer.byteLength(ta);
  if (!same(a.audit, size(b.audit, n)) || !same(a.telemetry, size(b.telemetry, n))) return null;
  return 'F24: reverie_get of another spelling answers under the stored key';
}

/** Rows that differ only by responseSize, moved by `delta` bytes. */
function rowsResized(rowsA, rowsB, delta) {
  if (rowsA.length !== rowsB.length) return false;
  return rowsA.every((r, i) => {
    const x = parse(r), y = parse(rowsB[i]);
    if (!x || !y) return r === rowsB[i];
    if (y.responseSize === undefined) return same(x, y);
    return same(x, { ...y, responseSize: y.responseSize + delta });
  });
}

/** F93: "Restore each" for one file is "Restore it", in reverie_context's bootstrap text. */
function f93Restore(inv, a, b, diffs) {
  if (inv.surface !== 'mcp' || inv.tool !== 'reverie_context' || !inv.world.startsWith('unreadable-')) return null;
  if (diffs.some(x => !['result', 'audit', 'telemetry'].includes(x.part))) return null;
  const ta = a.result.text, tb = b.result.text;
  if (a.result.isError !== b.result.isError || tb.split('Restore each from').length !== 2) return null;
  if (ta !== tb.replace('Restore each from', 'Restore it from')) return null;
  const delta = Buffer.byteLength(ta) - Buffer.byteLength(tb);
  if (!rowsResized(a.audit, b.audit, delta) || !rowsResized(a.telemetry, b.telemetry, delta)) return null;
  return 'F93: the bootstrap says "Restore it" for one unreadable file';
}

function rules(inv, a, b, diffs) {
  return f29Cli(inv, a, b, diffs) ?? f29Mcp(inv, a, b, diffs) ?? f17(inv, a, b, diffs)
    ?? f6Cli(inv, a, b, diffs) ?? f6Mcp(inv, a, b, diffs) ?? f24Cli(inv, a, b, diffs) ?? f24Mcp(inv, a, b, diffs) ?? f93Restore(inv, a, b, diffs);
}

/** F93, F99: main's text with the CLI's name where it named `rvr init`, or (over MCP) the server. */
const RENAMES = [['`rvr init`', '`index.js init`']];
const MCP_RENAMES = [...RENAMES, ['mcp-server.js', 'index.js']];
function renamed(text, renames) {
  let out = text, delta = 0;
  for (const [from, to] of renames) {
    const n = out.split(from).length - 1;
    if (n > 0) { out = out.split(from).join(to); delta += n * (Buffer.byteLength(to) - Buffer.byteLength(from)); }
  }
  return { out, delta };
}
function deepRenamed(v, renames) {
  if (typeof v === 'string') return renamed(v, renames).out;
  if (Array.isArray(v)) return v.map(x => deepRenamed(x, renames));
  if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, deepRenamed(x, renames)]));
  return v;
}
/** Main's record as this build names the CLI, and the bytes that moved its responses. */
function asNamedNow(inv, b) {
  const renames = inv.surface === 'mcp' ? MCP_RENAMES : RENAMES;
  const shown = inv.surface === 'mcp' ? (b.result?.text ?? '') : JSON.stringify(b.result?.stdout ?? '');
  const { delta } = renamed(shown, renames);
  const rows = list => list.map(r => {
    const o = parse(r);
    if (!o) return r;
    const n = deepRenamed(o, renames);
    // The row that carried the response moves by its bytes; one that carried
    // none (a batch's earlier pairs, at 0) stays.
    if (typeof n.responseSize === 'number' && n.responseSize > 0) n.responseSize += delta;
    return JSON.stringify(n);
  });
  return { ...b, result: deepRenamed(b.result, renames), audit: rows(b.audit), telemetry: rows(b.telemetry) };
}

/** F28, F105, F113: a replace import, not a preview, on either surface. */
function replaceImport(inv) {
  if (inv.surface === 'cli') {
    const [d, i, , , ...rest] = inv.argv;
    return d === 'data' && i === 'import' && !rest.includes('--merge') && !rest.includes('--preview');
  }
  return inv.surface === 'mcp' && inv.tool === 'reverie_import' && inv.args.merge === false && inv.args.preview !== true;
}
const BACKUPS = 'proj/.reverie.backups';

/** The differences left once a refused replace's missing backup (main made one, as a directory) is set aside. */
function besideBackup(inv, a, diffs) {
  const refused = inv.surface === 'cli' ? a.result.exit !== 0 : a.result.isError === true;
  if (!replaceImport(inv) || !refused) return { backup: false, rest: diffs };
  let backup = false;
  const rest = [];
  for (const d of diffs) {
    if (d.part !== 'files') { rest.push(d); continue; }
    const others = d.files.filter(f => !(f.path === BACKUPS && f.a === null && f.b === 'not a file'));
    if (others.length < d.files.length) backup = true;
    if (others.length > 0) rest.push({ ...d, files: others });
  }
  return { backup, rest };
}

export default function expect305final(inv, a, b, diffs) {
  const named = asNamedNow(inv, b);
  const left = compareRecords(a, named);
  const renamedOnly = left.length === 0 && diffs.length > 0;
  if (renamedOnly) return 'F93/F99: a hint names the CLI as it was run';
  const { readme, rest: unreadme } = besideReadme(left);
  const { backup, rest } = besideBackup(inv, a, unreadme);
  if (rest.length === 0) {
    if (backup) return 'F28/F105/F113: a refused replace import makes no backup first';
    return readme ? "F53: a new store's _README.md names --keep for a git work tree only" : null;
  }
  return rules(inv, a, named, rest);
}
