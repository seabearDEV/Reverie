# GitHub Security Advisory — source record (DRAFT, HELD FOR 1.4.0)

> DRAFT GHSA-f296-7cvp-2hpq (not published). HELD until
> 1.4.0 is tagged: no released version has the fix yet. At release, set the
> patched version on the GHSA form to `1.4.0` and publish
> (docs/release-checklist.md, Post-release). Scoped as a GENERAL advisory
> (ecosystem `other`, name `reverie`), like GHSA-hf25-j9h5-5vq5. Ledger: #305
> F62 (found scoping the final 1.4.0 PR).

---

**Title:** `rvr set key=value` ignored `--encrypt` and `--confirm`: values meant to be encrypted were stored in plain text, and commands meant to be gated were not

**Ecosystem:** other (general advisory — not npm; package never published)
**Affected versions:** `<= 1.3.0`
**Patched versions:** `1.4.0` *(not yet released)*

**Severity:** Low
**CVSS v3.1:** `CVSS:3.1/AV:L/AC:L/PR:L/UI:R/S:U/C:L/I:L/A:N` (Base 3.9, as the draft computed it)
**CWE:** CWE-312 (Cleartext Storage of Sensitive Information)

---

## Summary

`rvr set` takes either `<key> <value>` or one or more `key=value` pairs. In affected versions, any `set` whose first argument held `=` was written as a batch, and the batch passed only `--force` and `-G` on: every other flag was dropped without a warning and the command exited 0. `rvr set api.token=s3cr3t --encrypt` (one pair is enough) stored the value in plain text in the entry's file. `rvr set deploy.prod='…' --confirm` stored the command without a confirmation flag, so `rvr run deploy.prod` (and MCP `reverie_run`) ran it without asking. `-a` made no alias; `--no-confirm` left a flag in place. The MCP tools were not affected.

## Impact

A value the user asked to encrypt sat in plain text in the store, which is a directory of files commonly committed to git (`.reverie/`), so it may have been pushed and may be in the repository's history. A command the user asked to gate ran without a confirmation step, from the CLI or from an agent over MCP.

## Workarounds

On affected versions, set an entry with `--encrypt` or `--confirm` only in the `rvr set <key> <value>` form.

## Remediation

After upgrading, look for entries that were set in the `key=value` form with `--encrypt`: `rvr get <key>` shows such a value in plain text where an encrypted one shows a password prompt. Treat any such value as exposed (rotate it, and remove it from git history if it was committed), then set it again with `rvr set <key> <value> --encrypt`. Check `rvr confirm list` for every command you meant to gate.

## Patches

Fixed in **1.4.0**: a `key=value` set given `--encrypt`, `--alias`, `--confirm`, `--no-confirm`, `--prompt`, `--show` or `--password-file` is refused before any pair is written (`INVALID_INPUT`), naming the flag and the `set <key> <value>` form that takes it.

## Timeline

- 2026-12-04: found scoping the final 1.4.0 PR; reproduced on the 1.4.0 branch and in 1.3.0's source; recorded on #305 as F62; the owner asked for an advisory and fixed it in the final PR.

## Credit

Found and fixed internally.
