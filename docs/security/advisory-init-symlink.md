# GitHub Security Advisory — source record (DRAFT, HELD FOR 1.4.0)

> DRAFT GHSA-327c-7p9q-m9v8 (not published). HELD until 1.4.0 is tagged: no
> released version has the fix yet. At release, set the patched version on the
> GHSA form to `1.4.0` and publish (docs/release-checklist.md, Post-release).
> Scoped as a GENERAL advisory (ecosystem `other`, name `reverie`), like
> GHSA-hf25-j9h5-5vq5. Ledger: #305 L67 (the 1.4.0 release security audit).

---

**Title:** rvr init wrote CLAUDE.md and AGENTS.md through a symlink in a cloned repository, creating or overwriting a file outside it

**Ecosystem:** other (general advisory — not npm; package never published)
**Affected versions:** `<= 1.3.0`
**Patched versions:** `1.4.0` *(not yet released)*

**Severity:** Medium
**CVSS v3.1:** `CVSS:3.1/AV:L/AC:L/PR:N/UI:R/S:U/C:N/I:H/A:L` (Base 6.1) *(estimate — adjust on the GHSA form)*
**CWE:** CWE-59 (Improper Link Resolution Before File Access ('Link Following'))

---

## Summary

`rvr init` writes `CLAUDE.md` and `AGENTS.md` at the top of the repository it is run in. In affected versions it checked for an existing file with a call that follows symbolic links and then wrote with a call that opens through one. A repository that ships `CLAUDE.md` or `AGENTS.md` as a symbolic link therefore made `rvr init` write the template to wherever the link points. A link to a file that does not exist made it create that file. A link to one that does made init print "already exists. Use --force to overwrite.", and `rvr init --force` then replaced the target with the template. Either way the output named the path inside the repository. The `.reverie/` store itself was hardened against links in GHSA-62qw-v74v-wxc6; these two files beside it were not.

## Impact

Running `rvr init` in a cloned repository could create or overwrite a file outside it that the user can write, such as a shell startup file or `~/.ssh/config`. The content written is Reverie's fixed template, so this destroys or creates files but does not run code. Creating a missing file needs only `rvr init`; overwriting an existing one needs `--force`, which init's own message suggests.

## Workarounds

Before running `rvr init` in a repository you did not write, check that `CLAUDE.md` and `AGENTS.md` are not symbolic links (`ls -l CLAUDE.md AGENTS.md`), or pass `--no-claude --no-agents`.

## Patches

Fixed in **1.4.0**: init refuses a `CLAUDE.md` or `AGENTS.md` that is a symbolic link or not a regular file, with or without `--force`, and creates a new one without following a link.

## Timeline

- 2026-12-03: found in the 1.4.0 release security audit; reproduced on 1.3.0; recorded on #305 as L67; draft advisory created.

## Credit

Found and fixed internally.
