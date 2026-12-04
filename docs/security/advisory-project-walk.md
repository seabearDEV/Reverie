# GitHub Security Advisory — source record (DRAFT, HELD FOR 1.4.0)

> DRAFT GHSA-vqh5-pc2v-h8jr (not published). HELD until 1.4.0 is tagged: no
> released version has the fix yet. At release, set the patched version on the
> GHSA form to `1.4.0`, replace the draft's Patches section ("Not yet fixed")
> with the one below, and publish (docs/release-checklist.md, Post-release).
> Scoped as a GENERAL advisory (ecosystem `other`, name `reverie`), like
> GHSA-hf25-j9h5-5vq5. Ledger: #305 F47 (the 1.4.0 release security audit).

---

**Title:** A .reverie directory another local account creates in a shared parent directory was used as the project store

**Ecosystem:** other (general advisory — not npm; package never published)
**Affected versions:** `<= 1.3.0`
**Patched versions:** `1.4.0` *(not yet released)*

**Severity:** Low
**CVSS v3.1:** `CVSS:3.1/AV:L/AC:H/PR:L/UI:R/S:U/C:L/I:L/A:N` (Base 3.3, as the draft computed it)
**CWE:** CWE-427 (Uncontrolled Search Path Element)

---

## Summary

Reverie finds a project's store by walking up from the working directory to the first `.reverie` directory. In affected versions the walk had no ceiling and did not check who owns the directory it found, so it could climb past the user's home to a shared parent. A `.reverie` that another local account creates in a directory every user can write to (the root of the system drive on Windows, or `/tmp` and similar on other systems) became the project store for any `rvr` run below it with no nearer store. The legacy `.codexcli.json` path is found the same way, and its contents are migrated into a store beside it.

## Impact

On a machine shared with another local account, that account can supply the entries an agent bootstraps from (`rvr context`) and the commands `rvr run` executes, including commands under names that shadow the user's own global ones, and it receives entries the user writes without a scope. A command the user flagged in their global store still asks before it runs. Needs a second local account and a working directory with no nearer store.

## Workarounds

Set `RVR_PROJECT` to the intended project, or `RVR_NO_PROJECT`, when working under a shared directory; check `rvr info` for the project store in use.

## Patches

Fixed in **1.4.0**: the walk checks each store it finds (`.reverie/`, or a legacy `.codexcli/` or `.codexcli.json`) before taking or migrating it, and passes over one at a filesystem root (`/.reverie`, `C:\.reverie`) and, on POSIX, one that another account owns in a directory every account can write. A store the user owns, or one in a directory that is not world-writable, is taken as before. A store passed over stops the walk with no project: reads use the global store, writes without a scope refuse with `PROJECT_UNRESOLVED`, and a warning names the store and says that `RVR_PROJECT` naming it uses it anyway. `rvr init` at a filesystem root refuses before creating anything, unless `RVR_PROJECT` names it. On Windows, which has no file owner to compare, the root rule is the whole check.

## Timeline

- 2026-12-03: found in the 1.4.0 release security audit; the same on 1.3.0; recorded on #305 as F47; draft advisory created.
- 2026-12-04: the owner chose the fix (the root rule, and the owner rule relaxed to "owned by me, or its directory is not world-writable"; a store passed over means no project); fixed in the final 1.4.0 PR.

## Credit

Found internally.
