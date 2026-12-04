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
  return f29Cli(inv, a, b, diffs) ?? f29Mcp(inv, a, b, diffs);
}
