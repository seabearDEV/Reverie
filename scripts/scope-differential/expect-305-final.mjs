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
// Each predicate checks what changed as well as where, word for word.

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
  '  - run `rvr init` here, in a shell, to create a project store',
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

export default function expect305final(inv, a, b, diffs) {
  return f29Cli(inv, a, b, diffs) ?? f29Mcp(inv, a, b, diffs) ?? f17(inv, a, b, diffs)
    ?? f6Cli(inv, a, b, diffs) ?? f6Mcp(inv, a, b, diffs);
}
