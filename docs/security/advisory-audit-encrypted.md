# GitHub Security Advisory — source record (DRAFT, HELD FOR 1.4.0)

> DRAFT GHSA-mq2x-2mh2-2jw9 (not published). HELD until 1.4.0 is tagged: no
> released version has the fix yet. At release, set the patched version on the
> GHSA form to `1.4.0` and publish (docs/release-checklist.md, Post-release).
> Scoped as a GENERAL advisory (ecosystem `other`, name `reverie`), like
> GHSA-hf25-j9h5-5vq5. Ledger: #305 F46 (the 1.4.0 release security audit).

---

**Title:** A value set with encryption was written to the audit log in plain text, and the MCP audit tool printed it

**Ecosystem:** other (general advisory — not npm; package never published)
**Affected versions:** `<= 1.3.0`
**Patched versions:** `1.4.0` *(not yet released)*

**Severity:** Low
**CVSS v3.1:** `CVSS:3.1/AV:L/AC:L/PR:L/UI:N/S:U/C:L/I:N/A:N` (Base 3.3) *(estimate — adjust on the GHSA form)*
**CWE:** CWE-312 (Cleartext Storage of Sensitive Information)

---

## Summary

`rvr set <key> <value> --encrypt` (CLI) and `reverie_set` with `encrypt: true` (MCP) store the value encrypted with the user's password. In affected versions the audit log, `audit.jsonl` in Reverie's data directory, recorded the value as it was given, before encryption: up to its first 500 characters, in the row's `after` and `params.value`. A refused encrypted set (no password given over MCP, a password file that does not exist) logged it too. The MCP tool `reverie_audit`, which takes no password, printed those rows to any MCP client of that user, from any project.

## Impact

The plain text of every value set with encryption sat in a file that is never rotated and that Reverie's own backups leave out, but that operating-system backups and sync tools may copy. Any MCP client the user ran could print it with `reverie_audit`, so it may also be in agent transcripts. The file is created readable by its owner only (mode 0600); another local account cannot read it.

## Workarounds

Do not use `--encrypt` / `encrypt: true` on affected versions for a value that must stay secret.

## Remediation

After upgrading, treat every value set with encryption on an affected version as exposed: rotate it. Then clear the audit log, which removes every row, with `rvr data reset audit` (MCP: `reverie_reset` with `type: "audit"`). Reverie cannot tell an old CLI row of an encrypted set from a plain one, so it does not rewrite the log itself.

## Patches

Fixed in **1.4.0**: a set that asks for encryption is logged with its value as `[encrypted]`, on the CLI and MCP, whether the write succeeds or is refused.

## Timeline

- 2026-12-03: found in the 1.4.0 release security audit; reproduced on 1.3.0; recorded on #305 as F46; draft advisory created.
- 2026-12-04: the owner put every Found-after-freeze item in the final 1.4.0 PR; fixed there.

## Credit

Found and fixed internally.
