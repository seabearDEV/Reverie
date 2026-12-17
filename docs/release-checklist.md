# Release Checklist

Manual steps for cutting a new Reverie release. Follow these in order.

## Pre-tag verification

Before tagging, run the full quality bar (Bun-only runtime — there is no `check` script, run the three steps):

```bash
bun run build && bun run lint && bun run test
```

All of the following must be true:

- [ ] `tsc` produces no errors (`bun run build`)
- [ ] `eslint src/` produces no errors (`bun run lint`)
- [ ] Full test suite passes (`bun run test`)
- [ ] `git status` is clean (no uncommitted work)
- [ ] You're on `main` and synced with `origin/main`
- [ ] All issues in the milestone are CLOSED via merged PRs
- [ ] Minor release: the security audit has run (`/security-audit`) and every confirmed finding is fixed or explicitly accepted. It is an advisory gate, not a hard block — see [security/release-process.md](security/release-process.md), Leg B

```bash
VERSION=X.Y.Z   # the version being released — package.json is not bumped yet
gh api repos/seabearDEV/reverie/milestones --jq '.[] | "\(.open_issues) open  \(.title)"' | grep " v$VERSION"
# expect exactly one line, reading "0 open"
```

Milestone titles carry the theme (`v1.4.0 — Forum`), and `gh issue list --milestone` matches the whole title: given a bare `v1.4.0` it prints nothing and exits 0, which reads as a pass. In the command above, no line means no milestone matched the version, and two lines mean a second milestone shares it — settle that before tagging. To see what is open: `gh issue list --milestone "<full title>" --state open`.

## CHANGELOG header

The `[Unreleased]` block at the top of `CHANGELOG.md` becomes the new release section, and a fresh empty `[Unreleased]` block goes above it.

```diff
- ## [Unreleased]
+ ## [Unreleased]
+
+ ## [<NEW_VERSION>] - <YYYY-MM-DD>
```

Verify the section has at most one `### Added`, `### Changed`, `### Deprecated`, `### Removed`, `### Fixed`, `### Security` subsection (per Keep a Changelog). If the section accumulated duplicates from multiple PRs, merge them before tagging.

## Release notes

A minor release, and any release that changes what a command does, has notes in `docs/release-notes/v<VERSION>.md`. They lead with **Upgrading** (what to do before or after installing) and **Behavior changes** (what answers differently); the CHANGELOG stays the full record. Known bugs left for the next release, if any, go under a **Known issues** heading.

Every claim in those two sections has a check in `scripts/release-notes-check/v<VERSION>.mjs`, which runs a binary in throwaway directories and prints PASS, FAIL or SKIP for each. Before tagging, while the installed `rvr` is still the previous release, run it against a build of the release commit:

```bash
bun scripts/sea-build.js rvr-macos-arm64   # as release.yml builds it, signed (rvr-linux-x64 on Linux)
mkdir -p /tmp/rvr-next && cp dist/rvr-macos-arm64 /tmp/rvr-next/rvr   # named rvr: the wrapper checks need it
bun scripts/release-notes-check/v$VERSION.mjs /tmp/rvr-next/rvr --old "$(command -v rvr)"
```

Expect `0 failed`. A FAIL means the notes or the binary is wrong: correct one of them before tagging.

No one disk runs every check: some need a disk that keeps two spellings of a name apart, others one that folds them. On a Mac's own volume v1.4.0's check skips three. Run it once more with its scratch directories on a case-sensitive image, where those three run and thirteen others skip (twelve need a disk that folds names, one a file of another account that this one can hard-link):

```bash
hdiutil create -size 3g -fs "Case-sensitive APFS" -volname rvrcs /tmp/rvrcs.dmg
hdiutil attach /tmp/rvrcs.dmg -mountpoint /tmp/rvrcs -nobrowse && mkdir /tmp/rvrcs/tmp
TMPDIR=/tmp/rvrcs/tmp bun scripts/release-notes-check/v$VERSION.mjs /tmp/rvr-next/rvr --old "$(command -v rvr)"
hdiutil detach /tmp/rvrcs
```

Every SKIP of one run must be a PASS of the other. After CI publishes, the check runs again against the released binary (see the per-release smoke below).

## Docs

The user docs (`README.md`, `docs/index.md`, `docs/concepts`, `docs/guides`, `docs/reference`) describe the release, and the Docs workflow checks them on every pull request. Before tagging, check them against the same build:

```bash
bun scripts/docs/generate.mjs --check --rvr /tmp/rvr-next/rvr
bun scripts/docs/check.mjs --rvr /tmp/rvr-next/rvr
```

Expect `docs/reference is up to date` and `all good`. A page that describes something new or changed in this release is updated in the release's own pull requests; read the release notes against `docs/concepts` and `docs/guides` once here, since the check verifies names and sessions, not every sentence.

## Version bump

```bash
# Edit package.json: "version": "X.Y.Z" → "X.Y+1.0" (or appropriate)
# bun.lock records no root version, so a version-only bump needs no `bun install`.
git add package.json CHANGELOG.md
git commit -m "chore: release vX.Y.Z"
git push origin main
```

## Tag and release

The release alias (`commands.release` in Reverie) handles this:

```bash
git push origin main && \
  VERSION=`bun -p "require('./package.json').version"` && \
  git tag "v$VERSION" && \
  git push origin "v$VERSION" && \
  echo "🚀 Released v$VERSION"
```

CI will pick up the tag and build/publish artifacts.

**Notes on the release.** The workflow publishes GitHub's generated list of merged PRs as the release body. For a release with a notes file, put the notes above that list once the release exists:

```bash
gh release view "v$VERSION" --json body --jq .body > /tmp/generated-notes.md
{ cat "docs/release-notes/v$VERSION.md"; echo; cat /tmp/generated-notes.md; } | gh release edit "v$VERSION" --notes-file -
```

**Release integrity** ([security/release-process.md](security/release-process.md), Leg C). A release tag that already exists locally is a stop signal: check `git tag -l "v$VERSION"` is empty before tagging. After pushing, confirm `git rev-parse "v$VERSION"` equals the intended `main` commit and that the workflow run built that SHA.

## Post-tag manual smoke

After CI publishes, do these manual checks against the released binary — the published artifact, not a local build. `--version` alone proves little about a compiled binary; exercise real behaviour: the blocks below write to a store, run the exec-on-read regression and call the MCP server. The exact commands beyond that depend on what's in the release — fill in the per-release section below.

Run everything that writes in a scratch project, not in this repo: the smoke entries would land in the committed store, and outside any project an unscoped write is refused (#99).

### Generic smoke (every release)

```bash
cd "$(mktemp -d)" && rvr init   # the scratch project
rvr --version          # prints the new version
rvr info               # data path, config path, completions status
rvr set smoke.test "hello"
rvr get smoke.test     # → smoke.test: hello
rvr get smoke.test -p  # plain output, no ANSI codes
rvr find smoke         # finds the entry
rvr remove smoke.test -f
rvr context            # shows project context summary
```

### Exec-on-read regression (every release)

[security/release-process.md](security/release-process.md), Leg C step 3: a read must never execute, and `run --yes` must. In the same scratch project — single quotes, because `$(key)` is Reverie's syntax, not the shell's:

```bash
rvr set smoke.exec 'touch /tmp/rvr-smoke-marker'
rvr set smoke.read 'read $(smoke.exec)'
rvr get smoke.read -p        # → read $(smoke.exec), printed as stored
ls /tmp/rvr-smoke-marker     # → No such file or directory: the read did not execute
rvr set smoke.run 'echo ran $(smoke.exec)'
rvr run smoke.run --yes      # → ran
ls /tmp/rvr-smoke-marker     # → the file is there: run --yes executed
rm /tmp/rvr-smoke-marker
```

### MCP server smoke

```bash
# The released binary's MCP server answers a bare tools/list with one JSON line naming the reverie_* tools
echo '{"jsonrpc":"2.0","id":1,"method":"tools/list"}' | rvr mcp-server
```

### Homebrew tap (stable releases)

The Release workflow's **Update Homebrew Tap** job bumps `Formula/rvr.rb` in `seabearDEV/homebrew-reverie`. It needs the `HOMEBREW_TAP_TOKEN` repo secret (a PAT with `contents:write` on the tap) to be valid.

- [ ] The workflow's "Update Homebrew Tap" job succeeded, and `brew update && brew upgrade rvr` installs the new version.
- **If it failed with `Bad credentials`**, the token expired. Rotate it (`gh secret set HOMEBREW_TAP_TOKEN --repo seabearDEV/Reverie`) and re-run just that job: `gh run rerun <run-id> --failed`. Manual fallback (you need push access to the tap): regenerate `Formula/rvr.rb` from the `release.yml` template with the new `version` and the release assets' `.digest` SHA256s (`gh api repos/seabearDEV/reverie/releases/tags/vX.Y.Z --jq '.assets[]|{name,digest}'`), then push.

### Per-release breaking changes

For releases with breaking changes, exercise each one explicitly to confirm
the deprecation/error fires.

#### v1.11.0

- [ ] `rvr get foo --raw` errors with "unknown option" (the deprecated `--raw` was removed)
- [ ] `rvr get foo -p` works (the new `-p` short for `--plain`)
- [ ] `rvr context -p` works (same)
- [ ] `rvr stats -d` errors with "unknown option" (moved to `-D`)
- [ ] `rvr stats -D` works (the new short for `--detailed`)
- [ ] `rvr stats -j` works (newly-added consistency short for `--json`)
- [ ] `RVR_DATA_DIR=./relative rvr info` errors with "must be an absolute path"
- [ ] `RVR_DATA_DIR=/tmp/rvr-test rvr info` shows `(RVR_DATA_DIR)` annotation on the Data line
- [ ] `rvr get -a` and `rvr rename -a foo bar` and `rvr remove -a foo` still work (legacy back-compat) but don't appear in `rvr get --help`

#### v1.14.0

- [ ] `cd /tmp && RVR_NO_PROJECT=1 rvr set foo bar` refuses with `PROJECT_UNRESOLVED`-shaped error including resolver-chain diagnostic and recovery actions (#99)
- [ ] `RVR_BOOTSTRAP_MAX_BYTES=500 rvr context -p` (in a populated repo) prepends a `[trimmed: …]` notice naming `files.*` / `arch.*` / `context.*` with byte counts; if even after shedding it's still over budget, prepends a second `[warning: rvr context output still exceeds budget …]` notice naming the namespaces still on the page, then `context.next_session` (#100, #305); neither names an MCP tool (#305)
- [ ] `RVR_BOOTSTRAP_MAX_BYTES=500 rvr context -p --tier full` (in the same repo) bypasses the shed entirely — no trimmed notice, full payload renders (#100)
- [ ] `rvr config set bootstrap_max_response_bytes 102400` accepts the value; `rvr config get bootstrap_max_response_bytes` returns it; an invalid value (negative, non-integer) is rejected with a clear error
- [ ] (manual via MCP client) Three `reverie_set` calls to the same key within 30 minutes — third response includes a `warning:` line naming the count and time-since-first-write (#101)

#### v1.1.0

- [ ] `rvr --json get <existing-key>` nests the value under `result` (D3 break — was a bare value/object before 1.1.0); `rvr get <key> --json` still works via the local flag
- [ ] `rvr --json get missing.key` → envelope with `ok:false`, `error.code:"NOT_FOUND"`, and exit code 1
- [ ] `RVR_OUTPUT=json rvr set k v -G` emits a single envelope on stdout (session-wide JSON mode)
- [ ] `rvr --json manifest` → `result.mcpToolMap` has 20 tools (19 before #213 added `reverie_config_unset`) and `result.envelope.version` is `"1"`
- [ ] `rvr config llm-instructions --surface cli` contains no "PREFER MCP TOOLS" and names `rvr` commands
- [ ] `rvr init` (in a temp dir) writes both `CLAUDE.md` and `AGENTS.md`; `rvr init --no-agents` skips `AGENTS.md`
- [ ] `rvr --json run <confirm-entry>` (no `--yes`) → `ok:false`, `error.code:"REQUIRES_CONFIRMATION"`, command in `error.preview`

#### v1.4.0

A script runs the steps that need no person, the generic smoke and the exec-on-read regression above among them:

```bash
bun scripts/smoke/v1.4.0.mjs "$(command -v rvr)"   # expect: 0 failed
```

Each step has its own HOME and data directory; run it from a checkout of the release, whose store it copies for the front-page steps. Run it before tagging too, against the build of the release commit. What is left is for a person:

- [ ] The docs site (#322): the Docs site workflow ran after the Release workflow and kept the artifact `reverie-docs-site-v1.4.0` (if it did not run, `gh workflow run docs-site.yml -f tag=v1.4.0`). Then, in the seabear.dev repository, `npm run deploy:reverie -- v1.4.0`, and https://reverie.seabear.dev shows the release's pages. The first deploy needs that repository's one-time setup. `bun scripts/docs/check.mjs --rvr "$(command -v rvr)"` against the released binary prints `all good`
- [ ] The release notes (#321): `bun scripts/release-notes-check/v1.4.0.mjs "$(command -v rvr)"` against the released binary prints `0 failed`. Its seven checks that need 1.3.0 skip here; they ran before tagging, with `--old`, against the same commit. `gh release view v1.4.0` shows the notes above the generated list
- [ ] In a project of your own, `rvr context` reads well: the handoff first, then the entries in the store's order, the pinned namespaces (`project.*`, `commands.*`, `conventions.*`) in full and one line for each other entry. Over the size budget, a pinned namespace is one line an entry too, and a line near the end says so
- [ ] In a Claude Code session with `RVR_SESSION` unset, after one `rvr set`, `ls ~/.reverie/sessions` shows a file named for the session (#207). The script sets the variables Claude Code sets; this shows that it still sets them
- [ ] In an app that uses the MCP server (Claude Desktop), `reverie_context` returns the same front page, and `reverie_reply` on an entry adds a reply that `rvr get` shows

## Rollback (if a release goes wrong)

Tagged releases are immutable on GitHub, but you can ship a follow-up patch:

```bash
git checkout -b hotfix/vX.Y.Z+1
# fix the issue
bun run build && bun run lint && bun run test
# bump version to X.Y.Z+1 in package.json + CHANGELOG
git commit -m "chore: release vX.Y.Z+1"
git push origin hotfix/...
gh pr create
# merge, then run the tag-and-release sequence above
```

For a truly broken release, mark it as a draft on GitHub Releases and post
an advisory in the next minor version's CHANGELOG.

## Post-release

- [ ] Update `project.<version>` Reverie entry (or create the next one) with status
- [ ] Close the milestone
- [ ] Open issues for any deferred items mentioned in the release notes
- [ ] Publish the draft security advisories held for this release: `grep -l "HELD FOR" docs/security/advisory-*.md`. On each GHSA form set the patched version to the tag just pushed, then publish; mark the source record PUBLISHED. For 1.4.0: GHSA-9653-mh42-mfjj (#234, `advisory-confirm-gate-spelling.md`), GHSA-vj74-g5wx-8hvv (#242, `advisory-exec-output.md`), GHSA-qrch-7p2g-xv8q (#241, `advisory-project-confirm-false.md`), GHSA-3g67-gwmx-3xp5 (#279, `advisory-alias-over-flag.md`), GHSA-cpx3-5chf-vwcw (#280, `advisory-reference-scope.md`), GHSA-g233-7583-cf8g (#281, `advisory-wrapper-eval.md`), GHSA-j27x-crw5-35fq (#282, `advisory-symlinked-backups.md`), GHSA-ww8w-4986-74pj (#284, `advisory-global-scope-alias.md`), GHSA-pmp8-xv6h-2mr9 (#289, `advisory-collect-fail-open.md`), GHSA-327c-7p9q-m9v8 (#305 L67, `advisory-init-symlink.md`), GHSA-mq2x-2mh2-2jw9 (#305 F46, `advisory-audit-encrypted.md`), GHSA-vqh5-pc2v-h8jr (#305 F47, `advisory-project-walk.md`) and GHSA-f296-7cvp-2hpq (#305 F62, `advisory-batch-set-flags.md`). The F46 and F47 drafts' Patches sections still say "Not yet fixed", and the F62 draft's Remediation says an encrypted value shows a password prompt: take each from its record first
