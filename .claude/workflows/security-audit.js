export const meta = {
  name: 'security-audit',
  description: 'Whole-repo security audit across Reverie attack surfaces with adversarial verification',
  whenToUse: 'Run before each minor release and after any change to the exec/interpolation/import surfaces. Advisory gate (Leg B) — see docs/security/release-process.md. Optional args: { root, commit, known } (see below).',
  phases: [
    { title: 'Audit', detail: 'one auditor per attack surface' },
    { title: 'Verify', detail: 'adversarially refute each new finding' },
  ],
}

// Reverie's threat model is unusual — stores ship inside cloned repos and
// entries are agent-trusted instructions — so generic scanners (Dependabot,
// CodeQL) under-serve it. This audit reasons from that threat model. Keep it
// in sync with new surfaces and any new incident class; the surface list was
// last brought up to date by the 1.4.0 audit (#305 L65-L68).
//
// args (all optional):
//   root   — an absolute path to read the code from, e.g. a detached worktree
//            pinned at the release commit, so a concurrent session switching
//            the main checkout's branch cannot change what is audited.
//   commit — the commit audited, for the record.
//   known  — text listing findings already filed (the release ledger's Found
//            after freeze, accepted limits), so auditors mark duplicates
//            (duplicateOf) instead of re-reporting them; those skip verify.
const ROOT = (args && args.root) || '.'
const COMMIT = (args && args.commit) || 'HEAD'
const KNOWN = (args && args.known) || '(none given)'

const THREAT_MODEL = `THREAT MODEL for Reverie (a CLI + MCP knowledge store). You are auditing commit ${COMMIT}, checked out read-only at ${ROOT}. Read files ONLY under ${ROOT} (absolute paths); do not edit, build or write anything there, and do not run git commands that change it.
- A cloned repo can ship a HOSTILE .reverie/ store: entry files, sidecars (_aliases.json, _confirm.json), and since 1.4.0 reply files (threads, handoff notes, committed open questions), and store files left with git conflict markers by a merge. Entries are agent-trusted instructions and stored shell commands.
- The CLI is a first-class agent surface invoked NON-INTERACTIVELY (no TTY, piped stdin) by agents and CI.
- rvr run <key> executes stored commands via a shell; \${key} interpolates values, $(key) executes stored commands (OPT-IN since v1.2.1: only the run-execution path, past the confirm gate, may execute exec refs). --confirm flags an entry: running it must ask (CLI: --yes; MCP: force or a valid one-time confirm_token). A flag is removed only by 'confirm remove' or 'set --no-confirm'.
- KNOWN INCIDENT CLASSES (regressions are high priority): (1) exec-on-read RCE: $(key) executing on a read/dry/preview path (v1.2.0, GHSA-hf25-j9h5-5vq5). (2) Prototype pollution or prototype-named keys reaching plain-object lookups: obj[userKey]++ via __proto__ (d773c4d); a key named toString crashing the front page (#326 B1). (3) Gate bypass, a flagged command running unasked: an alias named after a flagged key or pointing at one, a flagged member of a chain, a project alias over a global flag (#279), a spelling the filesystem folds to the flagged file (case, Unicode NFC/NFD, long s; APFS folds by foldForDisk in keyCollision.ts) (#234, L61, L63), an unreadable or stale alias/confirm map failing open (L8, L58, #304), #280, #289. (4) Transitive dependency advisory.

RULES:
- Env vars and CLI flags are TRUSTED inputs. Untrusted: store entry contents and keys, sidecars, reply files, conflict-marked store files, imported files, MCP tool params from a client, other files in a cloned repo (including its .git/config).
- EXCLUDE: generic DoS/resource exhaustion, secrets-at-rest, rate limiting, ReDoS, regex injection, log spoofing, outdated-dependency findings, theoretical races, cosmetic output bugs.
- Only report HIGH/MEDIUM with a concrete attack path from an untrusted input. Read the actual code; do not speculate.

ALREADY FILED (do not re-report as new; if your finding is one of these, set duplicateOf to its id; if it goes further than the filed text, report it as new and say how):
${KNOWN}`

const FINDINGS_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    surface: { type: 'string' },
    findings: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        properties: {
          title: { type: 'string' },
          file: { type: 'string', description: 'repo-relative path, e.g. src/confirm.ts' },
          line: { type: 'string' },
          severity: { type: 'string', enum: ['high', 'medium', 'low'] },
          category: { type: 'string' },
          description: { type: 'string' },
          exploit: { type: 'string', description: 'concrete attack path from an untrusted input' },
          fix: { type: 'string' },
          duplicateOf: { type: 'string', description: 'an ALREADY FILED id if this is that item, else empty string' },
        },
        required: ['title', 'file', 'line', 'severity', 'category', 'description', 'exploit', 'fix', 'duplicateOf'],
      },
    },
    answers: { type: 'string', description: "Answers to this surface's explicit QUESTIONS, and a short list of what you checked and found sound (coverage)." },
  },
  required: ['surface', 'findings', 'answers'],
}

const VERDICT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    isReal: { type: 'boolean' },
    confidence: { type: 'number', description: '1-10' },
    adjustedSeverity: { type: 'string', enum: ['high', 'medium', 'low', 'none'] },
    blocksTag: { type: 'boolean', description: 'true only if it lets a flagged command run unasked, executes code from an untrusted input, or loses/corrupts data' },
    reasoning: { type: 'string' },
  },
  required: ['isReal', 'confidence', 'adjustedSeverity', 'blocksTag', 'reasoning'],
}

const SURFACES = [
  {
    key: 'exec-interpolation',
    files: 'src/utils/interpolate.ts; src/commands/entries.ts (run handler, confirm flow, promptAndEncrypt); src/utils/sourceOutput.ts (--source); src/mcp-server.ts reverie_run (around the execSync near line 1377); src/utils/pager.ts; src/utils/clipboard.ts. Then grep -a under src (not __tests__) for every caller of interpolateExec and every execSync/spawnSync/spawn.',
    focus: `Stored-command execution and interpolation. Trace: stored value -> interpolate()/interpolateExec() -> execSync/spawnSync with a shell.
REGRESSION WATCH (v1.2.0 read=RCE): interpolate() must default to NOT executing; only interpolateExec(), on the run-execution path past the dry/confirm gate, may execute. Confirm that NO read/list/json/lint/dry/preview path executes, INCLUDING the code new in 1.4.0: the thread view, the front page (rvr context), lint, compaction (--fold), resolve, import preview, MCP reverie_get/reverie_context. Check that --confirm reaches keys pulled in through interpolation.
Also: backslash-escape parsing for \${} and $() (can an escape be smuggled?), the exec cache, encrypted-value bypass, the --source shell-eval wrapper (sourceOutput.ts), depth/cycle guards, non-TTY confirm fail-closed, and whether a stored value can reach the pager or clipboard command line.`,
  },
  {
    key: 'run-gate',
    files: 'src/confirm.ts; src/utils/nameResolver.ts; src/utils/aliasNames.ts; src/alias.ts; src/utils/keyCollision.ts; src/rename.ts; and the gate call sites: the run handler in src/commands/entries.ts and reverie_run in src/mcp-server.ts (confirm_token issue/check).',
    focus: `The run gate. Question: can a hostile project or global store (entries, _aliases.json, _confirm.json, either or both) make 'rvr run' or reverie_run execute a command the documented rules say must ask, with no --yes / force / valid token?
Trace each way a name reaches a command: direct key, alias, alias of alias, project alias pointing at a global key, chain members and \${key}/$(key) refs inside a run value, a spelling the filesystem folds to the flagged file (case; NFC vs NFD; long s; foldForDisk), keys reached under the other scope. Check that flags are looked up for every key whose value actually executes, under the spelling the disk resolves, in the store that holds it.
Also: MCP confirm_token: is it single-use, bound to the exact command/keys/scope it previewed, and impossible to forge or replay against a different command? Can the command executed differ from the one previewed (TOCTOU between preview and run is excluded as a theoretical race, but a token bound to the wrong thing is not)? Do rename/copy/import/resolve/reset ever drop a flag silently (flag removal is only via confirm remove or set --no-confirm)?
The gate fuzzer (scripts/gate-fuzz, read its README) covers random two-store worlds; look especially for what its model does not cover (Unicode forms, conflicted or unreadable sidecars, MCP token binding, replies). Regression watch: #234, #279, #280, #289, L8, L58, L61, L63.`,
  },
  {
    key: 'import-export',
    files: 'src/commands/data-management.ts; src/utils/importSections.ts; src/utils/resetSections.ts; src/utils/autoBackup.ts; src/replyData.ts; the reverie_import / reverie_export / reverie_reset handlers in src/mcp-server.ts; and the export/import helpers they call.',
    focus: `Importing a hostile file into the store and exporting. Examine: path traversal in input/output file paths, the $reverie envelope parser (including $reverie.repliesSha256 and reply threads carried by an import, new in 1.4.0), key validation on imported entries AND imported reply threads (can an imported key or reply be __proto__/constructor/toString, or contain path separators that escape the file-per-entry or reply layout?), non-string-leaf rejection, transactional apply, backups (where they are written, symlinked .backups dirs: L57 follows a symlinked global .backups; project .reverie.backups refuses symlinks, #282).
Gate interplay: can an import add aliases or entries that make a flagged command run unasked, or remove/clear confirm flags without confirm remove / set --no-confirm? (F8 is filed: entry behind an alias's name.)`,
  },
  {
    key: 'mcp-params',
    files: 'src/mcp-server.ts in full (every tool handler, scope resolution, the audit/telemetry wrapper).',
    focus: `External MCP client params reaching store, exec, or file operations. Examine: param validation before use, every handler that reaches the exec path, prototype pollution via param-derived object keys (obj[param]++ or obj[param]=... on plain objects, the d773c4d class), aliasResolved capture, scope resolution letting a client write outside the intended store, any param that names a file path (import/export), new 1.4.0 tools/params (replies, resolve, fold, handoff).
Also: anything a hostile store can make an MCP client's output spell (a fake thread, warning or confirm prompt) that gives an attacker more than a plain value already does.`,
  },
  {
    key: 'store-paths',
    files: 'src/store.ts; src/storage.ts; src/utils/paths.ts; src/utils/directoryStore.ts; src/utils/keyCollision.ts; src/utils/fileLock.ts; src/utils/atomicWrite.ts; src/utils/unreadable.ts; src/projectResolution.ts; src/utils/objectPath.ts.',
    focus: `Store load, path resolution, atomic writes, locking, migration. Examine: the key->filename mapping (can a key with ../, /, a NUL, a Windows-reserved form, or a fold-equivalent spelling escape the store dir or alias another file?), symlinks shipped in a cloned store (entry files, sidecars, _epoch.json, the lock file, the backups dir, reply dirs: #286 accepts read-through/replace-on-write for an entry file; can any write follow a symlink to clobber a file OUTSIDE the store?), rm/reset deleting through a symlink outside the store, prototype pollution when reconstituting nested objects from flat keys (setNested/objectPath on __proto__/constructor/prototype and Object.prototype member names), migration from legacy .codexcli/.codexcli.json (tmp-dir rename safety), project resolution choosing a directory an attacker controls (a cloned repo's nested .reverie, RVR_PROJECT is trusted), scanAndSync and the fast-skip mark.`,
  },
  {
    key: 'forum-replies',
    files: 'src/reply.ts; src/replyData.ts; src/commands/reply.ts; src/utils/replies.ts; src/utils/replySection.ts; src/utils/replyIndexes.ts; src/utils/replyStoreDirs.ts; src/utils/threadView.ts; src/utils/handoff.ts; src/utils/committer.ts; src/compaction.ts; src/utils/openQuestions.ts; src/utils/sessionState.ts; src/commands/context.ts; src/utils/contextBudget.ts. Read docs/ for the Forum design doc (grep -ril forum docs) for the intended rules.',
    focus: `The Forum (new in 1.4.0): reply threads on entries, handoff notes, committed open questions, compaction (--fold), the front page (rvr context) that shows reply counts, the handoff banner and open questions.
Hostile reply files in a cloned store: can a reply filename, its key, its handle, or its JSON fields cause a write or delete OUTSIDE the store (path traversal, symlinks, rm cascades that remove threads of a key, orphan cleanup), prototype pollution (indexes keyed by key/handle on plain objects), or any execution (is reply text ever interpolated or passed to a shell)? Does rm <key> / fold / resolve delete only what it should?
committer.ts spawns 'git config --get user.email' in a directory: which directory, and can a cloned repo's .git/config (or an include.path it pulls in) make that git call execute code or read attacker-chosen files? (core.fsmonitor is disabled with -c; consider other config that executes on 'git config --get': none should, but check what else the call does.)
What can a hostile store forge on the front page or the thread view: a handoff note that appears to come from the previous session/owner, a 'verified' reply, an open question, a fake pinned section or banner line? State plainly which of these an attacker can forge beyond what a plain entry value already can.`,
  },
  {
    key: 'resolve-git',
    files: 'src/resolve.ts; src/commands/resolve.ts; src/utils/conflictSides.ts; src/utils/gitIndex.ts; src/utils/trackedKeys.ts; src/utils/committer.ts; the reverie_resolve handler in src/mcp-server.ts if there is one.',
    focus: `rvr resolve and every git invocation. Git calls: how is git spawned (argv array vs shell), with which store-derived arguments (is '--' always before paths? can a key or filename starting with '-' become an option?), in which cwd, with which env, and can a hostile cloned repo's .git/config or .gitattributes make these specific commands (ls-files, cat-file/show of index stages, config --get, whatever gitIndex.ts runs) execute code (filters/textconv/fsmonitor/hooks/sshCommand/pager)? core.fsmonitor=false is passed: check what else would be needed.
Conflict-marked store files from a merged branch (an attacker controls 'theirs'): can parsing produce a side whose keys/values bypass the validation a normal write applies (__proto__ keys, invalid key names, non-string leaves), resurrect an alias to a flagged entry, or DROP a confirm flag (resolve of _confirm.json keeping the side without the flag, or a three-way merge that loses a flag) without confirm remove / set --no-confirm? keptAsideText/keepEntrySide write a note: where, and can its path or content escape the store? mergeSidecar/mergeAliases: three-way correctness only matters here when it lets a flagged command run unasked or loses data.`,
  },
]

phase('Audit')
const results = await pipeline(
  SURFACES,
  (s) => agent(
    `${THREAT_MODEL}\n\nYou are auditing the "${s.key}" attack surface of Reverie. Read these files in full (under ${ROOT}) and reason about data flow:\n${s.files}\n\nFOCUS:\n${s.focus}\n\nRead the actual source (Read/Grep; use grep -a, since src/commands/topology.ts holds NUL bytes). Report only concrete HIGH/MEDIUM vulnerabilities with a real attack path from an untrusted input. Set surface to "${s.key}". If you find nothing real, return an empty findings array; do not pad. Use 'answers' to answer any explicit question above and to list what you checked and found sound.`,
    { label: `find:${s.key}`, phase: 'Audit', schema: FINDINGS_SCHEMA },
  ),
  (review, surface) => {
    const fs = (review && review.findings) || []
    const fresh = fs.filter((f) => !f.duplicateOf)
    const dups = fs.filter((f) => f.duplicateOf)
    if (dups.length) log(`${surface.key}: ${dups.length} finding(s) marked as already filed (${dups.map((d) => d.duplicateOf).join(', ')}); not verified`)
    return parallel(fresh.map((f) => () =>
      agent(
        `${THREAT_MODEL}\n\nAdversarially VERIFY this claimed vulnerability in Reverie (code under ${ROOT}). Your job is to REFUTE it. Read the actual code at the cited location, and the callers that reach it, before deciding. You may build and run a reproduction ONLY in a fresh temp directory outside ${ROOT} (copy what you need; never write under ${ROOT} or the user's real ~/.reverie: set RVR_DATA_DIR and HOME to temp dirs). Default to isReal=false if the attack path is not concrete, relies on a trusted input (env var/CLI flag), is already on the ALREADY FILED list, or the code already guards against it.\n\nCLAIM:\nTitle: ${f.title}\nFile: ${f.file}:${f.line}\nSeverity: ${f.severity}\nCategory: ${f.category}\nDescription: ${f.description}\nClaimed exploit: ${f.exploit}\n\nVerify on two lenses: (1) CORRECTNESS: does the code actually do what the claim says? (2) REACHABILITY: is there a concrete path from an untrusted input (store/sidecar/reply file/conflict-marked file/import/MCP param/cloned-repo file), not a trusted env var or flag? Give confidence 1-10. Only confidence >=8 with a concrete path should be isReal=true. Set blocksTag=true only if it lets a flagged command run unasked, executes code from an untrusted input, or loses/corrupts data.`,
        { label: `verify:${surface.key}:${(f.file || '').split('/').pop()}`, phase: 'Verify', schema: VERDICT_SCHEMA },
      ).then((v) => ({ ...f, surface: surface.key, verdict: v })),
    )).then((verified) => ({ surface: surface.key, answers: review ? review.answers : 'AUDITOR RETURNED NOTHING', verified, dups: dups.map((d) => ({ ...d, surface: surface.key })) }))
  },
)

const ok = results.filter(Boolean)
const missing = SURFACES.map((s) => s.key).filter((k) => !ok.some((r) => r.surface === k))
if (missing.length) log(`NO RESULT for surface(s): ${missing.join(', ')}`)
const all = ok.flatMap((r) => r.verified || []).filter(Boolean)
const isConfirmed = (f) => f.verdict && f.verdict.isReal && f.verdict.confidence >= 8
const confirmed = all.filter(isConfirmed)
const rejected = all.filter((f) => !isConfirmed(f))

log(`audit complete: ${all.length} new findings verified, ${confirmed.length} confirmed (conf>=8), ${rejected.length} rejected, ${ok.reduce((n, r) => n + r.dups.length, 0)} already filed`)

return {
  missingSurfaces: missing,
  confirmed: confirmed.map((f) => ({ surface: f.surface, title: f.title, file: `${f.file}:${f.line}`, severity: f.verdict.adjustedSeverity, blocksTag: f.verdict.blocksTag, category: f.category, description: f.description, exploit: f.exploit, fix: f.fix, confidence: f.verdict.confidence, verifierReasoning: f.verdict.reasoning })),
  rejected: rejected.map((f) => ({ surface: f.surface, title: f.title, file: `${f.file}:${f.line}`, claimedSeverity: f.severity, whyRejected: f.verdict ? f.verdict.reasoning : 'no verdict', confidence: f.verdict ? f.verdict.confidence : 0 })),
  alreadyFiled: ok.flatMap((r) => r.dups).map((d) => ({ surface: d.surface, duplicateOf: d.duplicateOf, title: d.title, file: `${d.file}:${d.line}`, severity: d.severity, description: d.description })),
  answers: ok.map((r) => ({ surface: r.surface, answers: r.answers })),
}
