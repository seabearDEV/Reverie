import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { loadData, handleError, getValue, getValueWithStore, getValueForWrite, setValue, setValueWithMeta, removeValue, Scope } from '../storage';
import { flattenObject, setNestedValue } from '../utils/objectPath';
import { KeyCollisionError, assertKeysWritable, pairsProblem, renameDestinationProblem, hiddenKeysUnder, storedSpellingOf, quotedName, shownCommand, spelledName, jsonName } from '../utils/keyCollision';
import { renameKey, RenameRefusal, renameNotes, type RenameResult } from '../rename';
import { isValidEntryKey } from '../utils/directoryStore';
import { hasProjectStore, updateStore, loadMeta, loadMetaMerged, getStalenessTag } from '../store';
import { copyFlaggedLine, gatedCopySources } from '../copy';
import { CodexValue } from '../types';
import { displayTree } from '../formatting';
import { color } from '../formatting';
import { indentValue } from '../utils/wordWrap';
import { execSync, spawnSync } from 'child_process';
import { ensureDataDirectoryExists } from '../utils/paths';
import { buildKeyToAliasMap, setAlias, loadAliases, renameAliasAnswer, nameView, resolveNameNow, unreadableAliasMapsFor, assertAliasMapsReadable, unreadableGlobalAliasesFor, unreadableGlobalAliasesReason, globalAliasesLeftByRemoval, removalNotes, assertNoAliasHidesNow, aliasOverEntryFor } from '../alias';
import { chainMemberContext, typedContext } from '../utils/nameResolver';
import { hasConfirm, setConfirm, removeConfirm, flagsListedUnder, flagsGating } from '../confirm';
import { resolveScopeForWrite, unusedProjectReason } from '../projectResolution';
import { confirmListInGitReasons } from '../utils/trackedList';
import { debug } from '../utils/debug';
import { StoreUnreadableError, assertSidecarsWritable, assertSubtreeReadable, confirmListUnreadable, ownAliasMapUnread, listUnreadableFiles, invalidEntryFile, displayPath, unreadableAliasSetRefusal, unreadableWarning, StoreFileChangedError, keyCommand, confirmRemoveCommand, confirmRemoveAnyCommand, confirmSetCommand, type UnreadableFile } from '../utils/unreadable';
import { GetOptions } from '../types';
import { printSuccess, printWarning, printError, displayEntries, displayKeys, displayAliases, askConfirmation, askPassword } from './helpers';
import { copyToClipboard } from '../utils/clipboard';
import { isEncrypted, encryptValue, decryptValue } from '../utils/crypto';
import { runPreview, interpolateExec, interpolateObject, collectRunReferences, walkUnchecked, interpolateForRead, unresolvedWarning, unresolvedOverflowNote, UNRESOLVED_WARNING_CODE, CYCLE_WARNING_CODE, cycleWarning, StrictInterpolationError, type UnresolvedOnRead, type EntryStore } from '../utils/interpolate';
import { getBinaryName } from '../utils/binaryName';
import { GLOBAL_STORE_REFUSED, storeProblemWarnings } from './context';
import { isJsonMode, setResult, failJson, addWarning, recordErrorCode, type ErrorCode } from '../utils/output';
import { markValueStored } from '../utils/writeAmp';
import { writeSourceCommand } from '../utils/sourceOutput';
import { assertAliasNameFreeNow, aliasOverEntryMessage, ALIAS_OVER_ENTRY } from '../utils/aliasNames';
import { repliesPhrase, replyLeftNote, type CascadeOutcome } from '../utils/replies';
import { foldDueNote, foldLeftNote, foldRefusal, foldedLine, threadFoldDue } from '../compaction';
import { threadFor, threadJson, threadLines, threadPointer } from '../utils/threadView';
import { handoffPostWarning, handoffStoreOf, isHandoffKey, orphanedRepliesUnder, removeOrphanedThreads, repliesGoingWithRemoval } from '../reply';
import { HANDOFF_KEY } from '../utils/handoff';

function toScope(global?: boolean  ): Scope | undefined {
  return global ? 'global' : undefined;
}

/** How many unresolved-reference warnings one command prints before it summarizes. */
const UNRESOLVED_WARNINGS_CAP = 10;

/**
 * #202: say that these entries were returned as written because a `\${name}`
 * in them does not resolve. warnings[] in JSON mode; stderr otherwise, so
 * stdout stays exactly the value for a caller capturing it.
 */
function warnUnresolved(found: [string, UnresolvedOnRead][]): void {
  const emit = (message: string): void => {
    if (isJsonMode()) addWarning(message, UNRESOLVED_WARNING_CODE);
    else console.error(`warning: ${message}`);
  };
  for (const [key, unresolved] of found.slice(0, UNRESOLVED_WARNINGS_CAP)) emit(unresolvedWarning(key, unresolved));
  const rest = found.length - UNRESOLVED_WARNINGS_CAP;
  if (rest > 0) emit(`${unresolvedOverflowNote(rest)}; \`${getBinaryName()} lint\` lists them.`);
}

/**
 * #305 L42 (#300): a name read through an alias that stands in front of an
 * entry — a merge or a hand edit left the pair, and the entry cannot be
 * reached by its name. warnings[] in JSON mode; stderr otherwise, so stdout
 * stays the value (or, for `run --source`, the command).
 */
function warnAliasOverEntry(written: string, scope: Scope | undefined): void {
  const pair = aliasOverEntryFor(written, scope);
  if (!pair) return;
  const message = aliasOverEntryMessage(pair);
  if (isJsonMode()) addWarning(message, ALIAS_OVER_ENTRY);
  else console.error(`warning: ${message}`);
}

/**
 * #202: after a `set`, say which of the values just stored hold a reference
 * that does not resolve — `set` used to accept one without a word, and the
 * first sign was a failed read later. The write stands; this says what a
 * reader will get. Safe pass: nothing is executed.
 *
 * Takes every pair a command stored, so a batch `set a=… b=…` is checked
 * once, after its last pair: checked pair by pair, a reference to a key the
 * same command defines next was reported as unresolved.
 *
 * Called by the command, not by setEntry, and only with values that may be
 * shown: the warning quotes the reference, so a value typed at the masked
 * prompt or about to be encrypted must never be passed in.
 *
 * `from`: the store the values went to — where a read resolves them (#280).
 * 'project' for the default scope: outside a project that reads the global
 * store, as the write did.
 */
export function warnUnresolvedReferences(stored: [string, string][], from: EntryStore = 'project'): void {
  const found: [string, UnresolvedOnRead][] = [];
  const cycles: string[] = [];
  for (const [key, value] of stored) {
    try {
      const read = interpolateForRead(value, from);
      if (read.unresolved) found.push([key, read.unresolved]);
    } catch (err) {
      // #305 L26: a value that completes a cycle was stored without a word,
      // and every entry in the cycle then failed every read. A `:?` guard
      // fails the read on purpose, and a fault here must not fail a write
      // that succeeded: neither is reported.
      if (err instanceof StrictInterpolationError && err.cycle) cycles.push(cycleWarning(key, err, from));
    }
  }
  warnUnresolved(found);
  for (const message of cycles) {
    if (isJsonMode()) addWarning(message, CYCLE_WARNING_CODE);
    else console.error(`warning: ${message}`);
  }
}

interface RunOptions { yes?: boolean, dry?: boolean, decrypt?: boolean, source?: boolean, capture?: boolean, chain?: boolean, global?: boolean, passwordFile?: string }

export async function runCommand(keys: string[], options: RunOptions): Promise<void> {
  return runKeys(keys, options, []);
}

/**
 * `gateAlso`: names the confirmation gate checks besides the keys run — the
 * chain entry that listed them, as typed and as its alias resolves (#279).
 * `aliasesUnread`: for a chain's members, what the chain's own lookup found
 * (unreadableGlobalAliasesFor).
 */
async function runKeys(keys: string[], options: RunOptions, gateAlso: string[], aliasesUnread?: UnreadableFile): Promise<void> {
  debug('runCommand called', { keys, options });
  const scope = toScope(options.global);
  // What the names typed here mean (utils/nameResolver): -G or the default.
  const named = typedContext(scope);
  try {
    // #303 item 1: decided where the first name is looked up, and carried to
    // a chain's members — a global chain's are global names, its own was not.
    const globalAliasesUnread = aliasesUnread ?? unreadableGlobalAliasesFor(named);
    // --chain: resolve the first key's value as a space-separated list of key references
    if (options.chain) {
      if (keys.length !== 1) {
        printError('--chain requires exactly one key argument.', 'INVALID_INPUT');
        process.exitCode = 1;
        return;
      }
      const chainKey = keys[0];
      const chain = resolveNameNow(named, chainKey);
      const chainFound = getValueWithStore(chain.key, scope);
      const chainValue = chainFound?.value;
      if (chainValue === undefined) {
        assertAliasMapsReadable(scope);   // #305 F6: the name may be an alias there
        printError(`Entry ${quotedName(chainKey)} not found.`, 'NOT_FOUND');
        process.exitCode = 1;
        return;
      }
      if (typeof chainValue !== 'string') {
        printError(`Entry '${chainKey}' is not a string value.`, 'INVALID_INPUT');
        process.exitCode = 1;
        return;
      }
      // #305 L42: the chain's own name, as typed.
      warnAliasOverEntry(chainKey, scope);
      // Split on whitespace to get key references, then run them as if passed as CLI args
      const chainKeys = chainValue.trim().split(/\s+/);
      if (chainKeys.length === 0 || (chainKeys.length === 1 && chainKeys[0] === '')) {
        printError(`Entry '${chainKey}' is empty.`, 'INVALID_INPUT');
        process.exitCode = 1;
        return;
      }
      debug('chain resolved', { chainKey, chainKeys });
      // Recurse without --chain to run the resolved keys normally. #280: the
      // keys a chain entry lists are references in it, so they resolve in its
      // store — a global chain runs global entries only. #279: the chain
      // entry's own flag gates the run, under the name typed as well.
      const members = chainMemberContext(named, chainFound?.store);
      return runKeys(chainKeys, { ...options, chain: false, global: members.kind === 'typed' && members.scope === 'global' },
        [...gateAlso, ...chain.gateNames], globalAliasesUnread);
    }

    // SECURITY: raw (pre-interpolation) segments are retained so the actual
    // execution can resolve `$(key)` exec refs separately from the safe display
    // value. The preview (below) is built with the non-exec interpolation pass
    // and drives all preview/dry/confirm output; exec refs only run at the
    // execution moment via interpolateExec.
    //
    // #280: each segment is kept with the store its value came from, and is
    // interpolated — shown, gated and run — on its own, in that store.
    // Interpolating the joined text resolved every segment in one store.
    const rawCommands: { value: string; from: EntryStore }[][] = [];
    const resolvedKeys: string[] = [];
    // #279: the gate checks each key under the name typed as well as the
    // key its alias resolves to.
    const gateNames: string[] = [...gateAlso];

    for (const keyGroup of keys) {
      // Split on : for composition (e.g. "cd:reverie" → "cd /path")
      const segments = keyGroup.replace(/:$/, '').split(':');
      const rawSegments: { value: string; from: EntryStore }[] = [];

      for (const segment of segments) {
        const segmentNamed = resolveNameNow(named, segment);
        const resolvedKey = segmentNamed.key;
        resolvedKeys.push(resolvedKey);
        gateNames.push(...segmentNamed.gateNames);
        const found = getValueWithStore(resolvedKey, scope);
        const from: EntryStore = found?.store ?? 'project';
        let value = found?.value;
        // #305 L42: a name typed here — also when the alias's target is
        // missing. A chain's members, read from its entry, are not
        // (runCommand passes no gate names; the chain's recursion passes the
        // chain's), as over MCP.
        if (gateAlso.length === 0) warnAliasOverEntry(segment, scope);

        if (value === undefined) {
          // #305 F6: the name may be an alias in a map that cannot be read.
          // A chain's members are looked up here too, with their own scope.
          assertAliasMapsReadable(scope);
          printError(`Entry ${quotedName(segment)} not found.`, 'NOT_FOUND');
          process.exitCode = 1;
          return;
        }

        if (typeof value !== 'string') {
          printError(`Entry '${segment}' is not a string command (got ${typeof value}).`, 'INVALID_INPUT');
          process.exitCode = 1;
          return;
        }

        if (isEncrypted(value)) {
          if (!options.decrypt) {
            printError(`Entry '${segment}' is encrypted. Use --decrypt to decrypt and run.`, 'ENCRYPTED_NO_PASSWORD');
            process.exitCode = 1;
            return;
          }
          let password: string;
          try {
            password = await askPassword('Password: ', { passwordFile: options.passwordFile });
          } catch (err) {
            printError(err instanceof Error ? err.message : String(err));
            return;
          }
          try {
            value = decryptValue(value, password);
          } catch {
            printError('Decryption failed. Wrong password or corrupted data.', 'DECRYPT_FAILED');
            process.exitCode = 1;
            return;
          }
        }

        // Retain the raw value for exec-time resolution; the displayed/preview
        // value uses the SAFE (non-exec) interpolation pass, below.
        rawSegments.push({ value, from });
      }

      rawCommands.push(rawSegments);
    }

    // #158: the confirm gate must cover every key run touches, not just the
    // top-level segments. A hostile non-gated entry that references a
    // confirm-gated command via ${key} or $(key) would otherwise execute it
    // with no prompt. Enumerate the transitive key set (no execution) and
    // gate on any of them carrying confirm metadata — each segment in its
    // own store (#280), in the order exec runs them, with one exec cache for
    // the run as exec has (#289).
    const trace = collectRunReferences(rawCommands.flat(), true);

    // #305 F97: the preview reads the walk's record, which the run executes
    // from: what is shown is what runs. It was read live, segment by
    // segment, before the walk (and before a later segment's --decrypt
    // prompt), so an interpolation error in a segment now comes after the
    // other segments' lookups.
    let value: string;
    try {
      const preview = runPreview(trace);
      value = rawCommands.map(group => group.map(seg => preview(seg.value, seg.from)).join(' ')).join(' && ');
    } catch (err) {
      // #215: a `${key}` that names an unreadable entry. The outer catch
      // reports it as STORE_UNREADABLE and marks the file as shown;
      // printError here would call it RUNTIME and name the file twice.
      if (err instanceof StoreUnreadableError) throw err;
      printError(err instanceof Error ? err.message : String(err));
      process.exitCode = 1;
      return;
    }
    const confirmKeys = new Set<string>([...gateNames, ...trace.keys]);
    // #289: fail closed when the walk stopped past a command exec would run:
    // what follows was not checked. The reason goes in the refusal.
    const unchecked = walkUnchecked(trace) ? trace.incomplete : undefined;
    // #294 review: fail closed too while the resolver finds a project this
    // process has no store for (next to a legacy .codexcli.json that cannot
    // be migrated): its confirmation list was never read.
    const unusedProject = nameView().unusedProject;
    // #305 F103: why the walk stopped can quote a stored value (a `:?`
    // guard's text): in text, spelled as the command is.
    const uncheckedShown = unchecked === undefined ? undefined : indentValue(shownCommand(unchecked));
    // #215: fail closed. An unreadable confirmation list loads as empty, so
    // while one is unreadable every entry is gated. hasConfirm runs first —
    // it does the scan the second check reads.
    const asksForMore = [...confirmKeys].some(k => hasConfirm(k)) || unchecked !== undefined || confirmListUnreadable() || unusedProject !== undefined;
    // The third fix round of #353: a run that asks for the project's own
    // alias map alone (F160) is asked of git as it was before F160. So is
    // one that asks for the global map alone, having read no other (the
    // review of #354): ownAliasMapUnread says which.
    const ownMapOnly = !asksForMore && ownAliasMapUnread(globalAliasesUnread);
    const asksAlready = asksForMore || globalAliasesUnread !== undefined;
    // #305 F155, F156: and when git tracks more of a store's confirmation
    // list than the store reads: a second path this disk opens the list's
    // file for, or the list while the disk has none. Asked of git last, and
    // only for a run that would otherwise go unasked, or asks for one of
    // those two alias maps alone: one git command.
    const listInGit = (asksAlready && !ownMapOnly) || options.yes || options.dry ? [] : confirmListInGitReasons();
    const refusalWith = (why: string | undefined): string => {
      const reasons = [
        ...(why === undefined ? [] : [`not every reference it reaches could be checked for a confirmation flag (${why})`]),
        ...(unusedProject === undefined ? [] : [unusedProjectReason(unusedProject)]),
        // What git shows goes before an alias map's reason: beside one it is
        // there only with F160's, and its way out is the one to take first.
        ...listInGit,
        ...(globalAliasesUnread === undefined ? [] : [unreadableGlobalAliasesReason(globalAliasesUnread)]),
      ];
      return reasons.length === 0
        ? 'Entry requires confirmation.'
        : `Entry requires confirmation: ${reasons.join('; ')}.`;
    };
    const refusal = refusalWith(unchecked);
    const anyKeyNeedsConfirm = asksAlready || listInGit.length > 0;

    // SECURITY: produce the real shell command ONLY when actually executing —
    // this is the single place `$(key)` exec refs run. Callers invoke it past
    // the dry/confirm gate; on interpolation error it reports and returns
    // undefined so the caller aborts without executing.
    const buildExecCommand = (): string | undefined => {
      try {
        // One exec cache for the whole run: an entry's command runs once,
        // as it did when the joined text was interpolated in one pass.
        // #305 F61: every reference as the gate's walk read it.
        const execCache = new Map<string, string>();
        return rawCommands
          .map(group => group.map(seg => interpolateExec(seg.value, trace, seg.from, execCache)).join(' '))
          .join(' && ');
      } catch (err) {
        if (err instanceof StoreUnreadableError) throw err; // #215, as above
        printError(err instanceof Error ? err.message : String(err));
        process.exitCode = 1;
        return undefined;
      }
    };

    // JSON mode (#117 WS1): produce a structured result instead of streaming
    // the child's stdio. --source (the shell-eval wrapper path) is exempt — it
    // is an internal integration, not an agent surface.
    if (isJsonMode() && !options.source) {
      const needsConfirmJson = anyKeyNeedsConfirm;
      if (options.dry) {
        setResult({ keys: resolvedKeys, command: value });
        return;
      }
      // Replaces the MCP two-step confirm-token flow: a stateless refusal the
      // host gates on, then re-runs with --yes (see design doc). The resolved
      // command rides in error.preview.
      if (needsConfirmJson && !options.yes) {
        setResult({ keys: resolvedKeys, command: value });
        failJson('REQUIRES_CONFIRMATION', `${refusal} Re-run with --yes to execute.`, value);
        return;
      }
      const execValue = buildExecCommand();
      if (execValue === undefined) return;
      const proc = spawnSync(execValue, { encoding: 'utf-8', shell: process.env.SHELL ?? '/bin/sh' });
      // A spawn failure (bad $SHELL, ENOENT, EACCES) leaves status AND signal
      // null. Without this guard exitCode would resolve to 0 and the command
      // would report ok:true having run nothing.
      if (proc.error) {
        setResult({ keys: resolvedKeys, command: value, stdout: proc.stdout ?? '', stderr: proc.stderr ?? '' });
        failJson('COMMAND_FAILED', `Failed to spawn command: ${proc.error.message}`, value);
        process.exitCode = 1;
        return;
      }
      const exitCode = proc.status ?? (proc.signal ? 1 : 0);
      setResult({ keys: resolvedKeys, command: value, exitCode, stdout: proc.stdout ?? '', stderr: proc.stderr ?? '' });
      if (exitCode !== 0) {
        failJson('COMMAND_FAILED', `Command exited with code ${exitCode}.`, value);
      }
      process.exitCode = exitCode;
      return;
    }

    if (options.source) {
      // #305 F103: a line holding a control character spelled, `$'…'`.
      process.stderr.write(color.gray('$ ') + color.white(shownCommand(value)) + '\n');
    } else {
      // #305 F54: the command's further lines indented (indentValue).
      // #305 F103: and a line holding a control character spelled, `$'…'`.
      console.log(color.gray('$ ') + color.white(indentValue(shownCommand(value))));
    }

    if (options.dry) {
      return;
    }

    // Only prompt if any resolved key has confirm metadata set (and --yes not passed)
    const needsConfirm = anyKeyNeedsConfirm;
    if (needsConfirm && !options.yes) {
      if (process.stdin.isTTY) {
        if (uncheckedShown !== undefined) console.error(`warning: not every reference this command reaches could be checked for a confirmation flag (${uncheckedShown}).`);
        if (unusedProject !== undefined) console.error(`warning: ${unusedProjectReason(unusedProject)}.`);
        // What git shows first, as in refusalWith above. The third fix round
        // of #353 left this branch as it was, the map's reason first (its
        // confirmation pass, 2.1; owner's yes to a fourth round, 2026-12-14).
        for (const why of listInGit) console.error(`warning: ${why}.`);
        if (globalAliasesUnread !== undefined) console.error(`warning: ${unreadableGlobalAliasesReason(globalAliasesUnread)}.`);
        const answer = await askConfirmation('Run this? [y/N] ', options.source ? process.stderr : undefined);
        if (answer.toLowerCase() !== 'y') {
          if (options.source) {
            process.stderr.write('Aborted.\n');
          } else {
            console.log('Aborted.');
          }
          return;
        }
      } else {
        // Fail closed: with no TTY there is no one to answer the prompt. Earlier
        // this branch was skipped entirely, so a confirm-gated entry ran
        // unconfirmed on the non-interactive (agent/CI/piped) surface the
        // tripwire is meant to protect. Refuse and tell the caller how to opt in.
        printError(
          `${refusalWith(uncheckedShown)} Re-run with --yes to execute non-interactively.`,
          'REQUIRES_CONFIRMATION',
        );
        process.exitCode = 1;
        return;
      }
    }

    // Past the dry/confirm gate — now resolve `$(key)` exec refs for real.
    // --source emits the resolved command for the parent shell to eval, so it
    // too must use Reverie-resolved exec refs (not leave `$(key)` for the shell
    // to reinterpret as its own command substitution).
    const execValue = buildExecCommand();
    if (execValue === undefined) return;

    if (options.source) {
      writeSourceCommand(execValue + '\n');   // the one stdout write (#281)
    } else if (options.capture) {
      try {
        const stdout = execSync(execValue, { encoding: 'utf-8', shell: process.env.SHELL ?? '/bin/sh' });
        process.stdout.write(stdout);
      } catch (err: unknown) {
        recordErrorCode('COMMAND_FAILED'); // the code the JSON branch reports (#203)
        process.exitCode = (err && typeof err === 'object' && 'status' in err ? Number(err.status) : 1) || 1;
        if (err && typeof err === 'object' && 'stderr' in err && (err as { stderr?: string }).stderr) {
          process.stderr.write(String((err as { stderr?: string }).stderr));
        }
      }
    } else {
      try {
        execSync(execValue, { stdio: 'inherit', shell: process.env.SHELL ?? '/bin/sh' });
      } catch (err: unknown) {
        recordErrorCode('COMMAND_FAILED');
        process.exitCode = (err && typeof err === 'object' && 'status' in err ? Number(err.status) : 1) || 1;
      }
    }
  } catch (error) {
    handleError('Failed to run command:', error);
  }
}

async function promptAndEncrypt(value: string, passwordFile?: string): Promise<string | null> {
  let password: string;
  try {
    password = await askPassword('Password: ', { passwordFile });
  } catch (err) {
    printError(err instanceof Error ? err.message : String(err));
    return null;
  }
  // Non-interactive sources (env var, --password-file) read the same value
  // twice and would always match — no confirm step needed. Skip it when a
  // non-interactive source is active so users don't see a redundant prompt.
  if (passwordFile || process.env.RVR_PASSWORD) {
    return encryptValue(value, password);
  }
  const confirmPw = await askPassword('Confirm password: ');
  const passwordBuf = Buffer.from(password);
  const confirmBuf = Buffer.from(confirmPw);
  if (passwordBuf.length !== confirmBuf.length || !crypto.timingSafeEqual(passwordBuf, confirmBuf)) {
    printError('Passwords do not match.', 'INVALID_INPUT');
    process.exitCode = 1;
    return null;
  }
  return encryptValue(value, password);
}

/**
 * What still gates `key` after a command cleared a flag from it, as a
 * message and the code a refusal carries, or null when nothing does.
 * Clearing takes the flag listed under the name given, in the list of the
 * store it is given for — nothing else, or it would take the flag of another
 * entry. So the key can still be gated, and reporting it cleared would be
 * false. `removed` says whether the named flag was there to remove.
 *
 * Every list still holding a flag is named, so one message is enough to
 * clear them all (#257). A list that cannot be read loads as empty and shows
 * no flag, while `run` treats every entry as gated until it is repaired: the
 * key may still be gated, and that is said instead of "no flag".
 */
export function stillGatedNote(key: string, removed: boolean): { message: string; code: ErrorCode } | null {
  const held = flagsGating(key);
  const unreadable = (['project', 'global'] as const).filter(s => listUnreadableFiles(s).some(f => f.kind === 'confirm'));
  if (held.length === 0 && unreadable.length === 0) return null;
  const bin = getBinaryName();
  const said: string[] = [];
  if (held.length > 0) {
    const where = held.map(h => `'${h.key}' in the ${h.scope} list`).join(' and ');
    // #341 (#305 F126): named with --exact. Read through the aliases, a flag's
    // name that is also an alias of another entry cleared that entry's flag.
    const fix = held.map(h => `\`${confirmRemoveCommand(h.scope === 'global' ? ' -G' : '', h.key)}\``).join(', ');
    const lead = removed
      ? `The flag listed as ${quotedName(key)} was removed, but ${quotedName(key)} still requires confirmation`
      : `${quotedName(key)} still requires confirmation`;
    said.push(`${lead}: it is flagged as ${where}. A flag is removed only under the name and in the list it is in: ${fix}.`);
  }
  if (unreadable.length > 0) {
    const lists = unreadable.map(s => `the ${s} store's confirmation list`).join(' and ');
    if (held.length > 0) {
      said.push(`And ${lists} cannot be read, so it may hold a flag for ${quotedName(key)} as well.`);
    } else {
      // #305 F83: `key` may be an alias's target holding a control character.
      const lead = removed
        ? `The flag listed as ${quotedName(key)} was removed, but ${quotedName(key)} may still require confirmation`
        : `${quotedName(key)} may still require confirmation`;
      said.push(`${lead}: ${lists} cannot be read, and until it is repaired \`${bin} run\` treats every entry as requiring confirmation. `
        + `Repair it, then check \`${bin} confirm list\`.`);
    }
  }
  return { message: said.join(' '), code: held.length > 0 ? 'INVALID_INPUT' : 'STORE_UNREADABLE' };
}

/**
 * The keys stored in the scope a lookup of `scope` covers. Each store is read
 * on its own: the default view (loadData with no scope) replaces a whole
 * top-level namespace of the global store with the project's, which hides
 * global keys that a lookup by key still finds.
 */
function storedKeys(scope?: Scope): string[] {
  if (scope === 'project' || scope === 'global') return Object.keys(flattenObject(loadData(scope)));
  const keys = new Set(Object.keys(flattenObject(loadData('global'))));
  if (hasProjectStore()) for (const k of Object.keys(flattenObject(loadData('project')))) keys.add(k);
  return [...keys];
}

/**
 * Why a confirmation flag cannot be set on `key` (or, with `setting` false,
 * cleared from it), or null when it can.
 *
 * A flag gates `run`, and `run` takes an entry that holds a command. Two
 * requests used to report "now requires confirmation" and gate nothing, and
 * are refused:
 *
 *   - a key that names no entry (a typo): `confirm set` did not look;
 *   - a namespace: the lookup found the subtree, and `run` never takes one.
 *
 * Another spelling of an entry is accepted. The gate matches a flag by name,
 * case aside, and by the file the name opens (confirm.ts), so a flag listed
 * as `commands.Deploy` does gate the entry stored as `commands.deploy`.
 * Refusing it would leave unflagged what the user asked to flag.
 *
 * Clearing is looser about one thing: a namespace is accepted, so a flag
 * that an older version put on one can be taken off again.
 *
 * `unreadableIsEntry`: an entry whose file cannot be read (#215) is still an
 * entry, and a flag can be set on it or cleared from it: `confirm set` and
 * the flag-only `set` write the list, not the entry (#234, #257). Without it
 * the read throws, as it does for a write to the entry itself.
 */
export function confirmTargetProblem(
  key: string,
  scope?: Scope,
  setting = true,
  unreadableIsEntry = false,
): { message: string; code: 'NOT_FOUND' | 'INVALID_INPUT' } | null {
  let value: CodexValue | undefined;
  try {
    value = getValue(key, scope);
  } catch (err) {
    if (unreadableIsEntry && err instanceof StoreUnreadableError) return null;
    throw err;
  }
  if (value !== undefined && typeof value !== 'string') {
    return !setting ? null : {
      code: 'INVALID_INPUT',
      message: `'${key}' is a namespace, not an entry. A confirmation flag goes on an entry that holds a command: set it on the entries under '${key}'.`,
    };
  }
  // An entry reads under this key: stored under it, or under a spelling the
  // filesystem folds onto it.
  if (value !== undefined) return null;
  // Nothing reads. On a filesystem that folds nothing, another case of a
  // stored key lands here, and it names an entry all the same.
  const lower = key.toLowerCase();
  if (storedKeys(scope).some(k => k.toLowerCase() === lower)) return null;
  return { code: 'NOT_FOUND', message: `Entry ${quotedName(key)} not found. Cannot update confirm on a non-existent entry.` };
}

/** What `confirm set` and the flag-only `set --confirm` report, in JSON. */
export interface ConfirmSetResult {
  /** The name the flag is listed under: the entry's stored spelling (#255). */
  key: string;
  confirm: true;
  /** The key as given, when the flag is listed under another spelling. */
  typed?: string;
  /** Every name the flag is listed under, when the two stores spell the entry differently (#255). */
  listedAs?: string[];
  /**
   * The list, when it is not the one asked for: 'global' when the project's
   * was asked for and the entry is the global store's (#256); 'project' when
   * the global store cannot be written and the flag stayed in the project's.
   */
  list?: 'global' | 'project';
}

/**
 * Flag the entry `key` names: `confirm set` and the flag-only `set <key>
 * --confirm`, one rule for both (#257). `scope` is the list asked for: -G,
 * or the project's by default.
 *
 * The key is looked up in both stores whatever list is asked for: a flag
 * gates by name wherever the entry lives, so `-G` on a project entry is a
 * request that can be met. An entry whose file cannot be read is still an
 * entry (#234). Which list the flag goes in, and under which spelling, is
 * setConfirm's to decide (#255, #256), and the success line says so when it
 * is not the list asked for or the name typed.
 *
 * Returns the line to print, a warning when the flag applies more narrowly
 * than it should (the global store could not be written), and the
 * envelope's result; or undefined after printing the refusal.
 */
export function flagEntry(key: string, scope?: Scope): { message: string; warning?: string; result: ConfirmSetResult } | undefined {
  const problem = confirmTargetProblem(key, undefined, true, true);
  // #305 F6: the entry is looked up in both stores, but the name was typed
  // with `scope`: it may be an alias in a map of that lookup that cannot be read.
  if (problem?.code === 'NOT_FOUND') assertAliasMapsReadable(scope);
  if (problem) {
    printError(problem.message, problem.code);
    return undefined;
  }
  let set: ReturnType<typeof setConfirm>;
  try {
    set = setConfirm(key, scope);
  } catch (err) {
    // A store the filesystem would not write (a read-only directory or file,
    // a full disk): one line, not a stack trace. Nothing was written. An
    // unreadable list and a held lock say so themselves.
    const code = !!err && typeof err === 'object' && 'code' in err ? err.code : undefined;
    if (typeof code !== 'string' || !/^E[A-Z0-9]+$/.test(code)) throw err;
    printError(`No flag was set on '${key}': the store cannot be written (${err instanceof Error ? err.message : String(err)}).`, 'IO');
    return undefined;
  }
  if (set === false) {
    printError(`Entry ${quotedName(key)} not found. Cannot update confirm on a non-existent entry.`, 'NOT_FOUND');
    return undefined;
  }
  const named = set.key === key ? `Entry '${key}'` : `Entry '${set.key}' (as typed: '${key}')`;
  // Not the list asked for: the global one though -G was not given (the
  // entry is stored only there, or this project holds only another spelling
  // of it, or it was when the flag was written — see setConfirm), or the
  // project's because the global store cannot be written.
  const toGlobal = set.scope === 'global' && scope !== 'global';
  const where = set.moved === 'globalOnly'
    ? ' It is stored only in the global store, so its flag is in the global list and applies in every project.'
    : set.moved === 'opensGlobal'
      ? ' Here it opens the global store\'s entry (this project\'s is spelled another way), so its flag is in the global list and applies in every project.'
      : toGlobal ? ' Its flag is in the global list.' : '';
  const listedAs = [set.key, ...(set.also ?? [])];
  const alsoListed = listedAs.length > 1
    ? ` It is listed as ${listedAs.map(k => `'${k}'`).join(' and ')}: the project and the global store spell it differently, and each name gates where the other opens nothing.`
    : '';
  // The global list could not be used, so the flag stayed in the project's.
  const why = set.moved === 'globalUnreadable'
    ? `The global store's confirmation list cannot be read${set.detail ? ` (${set.detail})` : ''}`
    : set.moved === 'globalUnwritable'
      ? `The global store cannot be written${set.detail ? ` (${set.detail})` : ''}`
      : undefined;
  const warning = why === undefined ? undefined
    : `${why}, so the flag is in this project's list: it applies only in this project, and a global rename run from another project will not carry it. `
      + `Once ${set.moved === 'globalUnreadable' ? 'that file is repaired' : 'the global store can be written'}, \`${confirmSetCommand(' -G', set.key)}\` lists it there.`;
  return {
    message: `${named} now requires confirmation to run.${where}${alsoListed}`,
    ...(warning ? { warning } : {}),
    result: {
      key: set.key, confirm: true,
      ...(set.key !== key ? { typed: key } : {}),
      ...(listedAs.length > 1 ? { listedAs } : {}),
      ...(toGlobal ? { list: 'global' as const } : why !== undefined ? { list: 'project' as const } : {}),
    },
  };
}

/**
 * #259: the value was stored, and by the time the flag is written the entry
 * is gone — moved or removed by another process in between. setConfirm
 * writes no flag for a key that names nothing; say so.
 */
function flagNotSet(key: string): void {
  printError(`Entry '${key}' was moved or removed before its confirmation flag was set: no flag was set.`, 'NOT_FOUND');
  process.exitCode = 1;
}

/**
 * After a plain `set` at a terminal: ask whether the entry should require
 * confirmation. A second write, after the value is stored — the answer comes
 * after the value is written. `--confirm` and `--no-confirm` are written with
 * the value instead (#268).
 */
async function promptForConfirm(key: string, scope?: Scope  ): Promise<void> {
  if (!process.stdin.isTTY) return;
  // #215: with the confirmation list unreadable the answer could not be
  // saved — the value is already written, so do not ask.
  let confirmUnreadable = false;
  try {
    confirmUnreadable = listUnreadableFiles(resolveScopeForWrite(scope)).some(f => f.kind === 'confirm');
  } catch { /* unresolvable scope: nothing was scanned, nothing to skip for */ }
  if (confirmUnreadable) return;
  const answer = await askConfirmation('Require confirmation to run? [y/N] ');
  if (answer.toLowerCase() === 'y' && setConfirm(key, scope) === false) flagNotSet(key);
}

/**
 * #305 L28: the refusal of `alias` as a name for `key` because it names an
 * entry (#279), when `confirm` is true — that command sets the flag anyway
 * and refuses only the alias (owner decision 2026-11-28). Otherwise the
 * refusal is thrown, and the whole command is refused, as before.
 */
function aliasNameRefusal(alias: string, key: string, confirm: boolean | undefined): KeyCollisionError | undefined {
  try {
    assertAliasNameFreeNow(alias, [key]);
    return undefined;
  } catch (err) {
    if (confirm === true && err instanceof KeyCollisionError) return err;
    throw err;
  }
}

/**
 * #305 L28: report an alias refused alone, after the rest of the command
 * was written — INVALID_INPUT, exit 1, the refusal and then what was done.
 * The envelope's result says what was written. `shown`: what was done is
 * already on the screen (the flag's success line, which JSON mode does not
 * print), so text mode does not say it twice.
 */
function refuseAliasOnly(refusal: KeyCollisionError, done: string, result: object, shown = false): void {
  if (isJsonMode()) setResult(result);
  printError(isJsonMode() || !shown ? `${refusal.message} ${done}` : `${refusal.message} Only the alias was refused.`, refusal.code);
  process.exitCode = 1;
}

export async function setEntry(key: string, value: string | undefined, force = false, encrypt = false, alias?: string, confirm?: boolean, global?: boolean, passwordFile?: string, fold?: boolean): Promise<{ key: string; alias?: string; confirm?: boolean; typed?: string; list?: 'global' | 'project'; stillGated?: true; folded?: number } | undefined> {
  debug('setEntry called', { key, force, encrypt, alias, confirm, global, fold });
  const scope = toScope(global);
  try {
    ensureDataDirectoryExists();

    // #305 F7 / F68: a key, or an alias name, no key may have is refused as
    // the input it is, before anything is read or written: one line,
    // INVALID_INPUT. It reached the store's check, and handleError printed
    // "Failed to set entry:: Invalid …" as RUNTIME.
    const invalid = !isValidEntryKey(key) ? `Invalid store key: ${jsonName(key)}`
      : alias && !isValidEntryKey(alias) ? `Invalid alias name: ${jsonName(alias)}`
      : undefined;
    if (invalid !== undefined) {
      printError(invalid, 'INVALID_INPUT');
      process.exitCode = 1;
      return;
    }

    // #227 (O7): a fold rewrites the post with what its replies said, so it
    // needs the value. Refused before anything is written.
    if (fold && value === undefined) {
      printError('--fold rewrites the entry: give the value that takes in its replies.', 'INVALID_INPUT');
      process.exitCode = 1;
      return;
    }

    // Confirm-only or alias-only update: no value provided
    if (value === undefined) {
      // Handle --confirm / --no-confirm on an existing entry (no value needed)
      if (confirm !== undefined) {
        // #257: looked up as `confirm set` looks it up — in both stores,
        // whatever -G says (-G picks the list, not where the entry is), an
        // unreadable entry included: the list is written, not the entry.
        const problem = confirmTargetProblem(key, undefined, confirm, true);
        if (problem?.code === 'NOT_FOUND') assertAliasMapsReadable(scope);   // #305 F6, as flagEntry
        if (problem) {
          printError(problem.message, problem.code);
          process.exitCode = 1;
          return;
        }
        // #215: the alias map, checked before the first write. The
        // confirmation list the flag lands in is checked by the write itself;
        // a --no-confirm must see the list it is asked to clear.
        const sidecars: ('aliases' | 'confirm')[] = confirm ? [] : ['confirm'];
        if (alias) sidecars.push('aliases');
        if (sidecars.length > 0) assertSidecarsWritable(() => resolveScopeForWrite(scope), sidecars);
        // An alias that cannot be stored was refused above, before the flag
        // changes — so is one named after an entry (#279; checked again by
        // the write). #305 L28 (owner decision 2026-11-28): with --confirm, an
        // alias named after an entry is refused alone, and the flag the
        // command asked for is still set.
        const aliasRefused = alias ? aliasNameRefusal(alias, key, confirm) : undefined;
        if (confirm) {
          const flagged = flagEntry(key, scope);
          if (!flagged) {
            process.exitCode = 1;
            return;
          }
          printSuccess(flagged.message);
          if (flagged.warning) printWarning(flagged.warning);
          let refused = aliasRefused;
          if (alias && !refused) {
            try {
              setAlias(alias, key, scope);
            } catch (err) {
              // Named after an entry written since the look above: refused alone too.
              if (!(err instanceof KeyCollisionError)) throw err;
              refused = err;
            }
          }
          if (refused) {
            refuseAliasOnly(refused, `Only the alias was refused: ${flagged.message}`, flagged.result, true);
            return flagged.result;
          }
          return { ...flagged.result, ...(alias ? { alias } : {}) };
        }
        // --no-confirm. Nothing to clear under this name while another flag
        // still gates the key: refused, and nothing written — the alias
        // neither (#257).
        if (!flagsListedUnder(key, scope).includes(key)) {
          const note = stillGatedNote(key, false);
          if (note) {
            printError(note.message, note.code);
            process.exitCode = 1;
            return;
          }
        }
        // The flag and the alias in one write, so the alias is not left set
        // by a command that then fails.
        const removed = alias
          ? setValueWithMeta(key, undefined, scope, { alias, confirm: false }).flagRemoved
          : removeConfirm(key, scope);
        const note = stillGatedNote(key, removed);
        if (note && !removed && !alias) {
          // Cleared by another process since the look above, and still gated.
          printError(note.message, note.code);
          process.exitCode = 1;
          return;
        }
        if (!note) printSuccess(`Entry '${key}' no longer requires confirmation to run.`);
        else if (removed) printSuccess(`The flag listed as '${key}' was removed.`);
        if (alias) console.log(`Alias '${alias}' added successfully.`);
        // It wrote — the flag cleared, or the alias set — so it succeeded,
        // and says what still gates the key (#257).
        if (note) printWarning(note.message);
        return { key, confirm, ...(alias ? { alias } : {}), ...(note ? { stillGated: true as const } : {}) };
      }
      if (!alias) {
        printError('Missing value. Provide a value or use --alias (-a) to update an alias.', 'INPUT_REQUIRED');
        process.exitCode = 1;
        return;
      }
      const existing = getValue(key, scope);
      if (existing === undefined) {
        assertAliasMapsReadable(scope);   // #305 F6: the name may be an alias there
        printError(`Entry ${quotedName(key)} not found. Cannot set alias on a non-existent entry.`, 'NOT_FOUND');
        process.exitCode = 1;
        return;
      }
      setAlias(alias, key, scope);
      return { key, alias };
    }

    const existing = getValueForWrite(key, scope);
    // #227: not the handoff key, nor a key whose thread another entry shares.
    // Before the overwrite prompt, so nothing is asked that would be refused.
    if (fold) {
      const refused = foldRefusal(key, scope);
      if (refused) {
        printError(refused.message, refused.code);
        process.exitCode = 1;
        return;
      }
    }
    if (existing !== undefined && !force && process.stdin.isTTY) {
      const displayVal = typeof existing === 'object'
        ? JSON.stringify(existing)
        : isEncrypted(String(existing)) ? '[encrypted]' : String(existing);
      console.log(`Key '${key}' already exists with value: ${displayVal}`);
      const answer = await askConfirmation('Overwrite? [y/N] ');
      if (answer.toLowerCase() !== 'y') {
        console.log('Aborted.');
        return;
      }
    }

    let storedValue = value;
    if (encrypt) {
      const encrypted = await promptAndEncrypt(value, passwordFile);
      if (encrypted === null) return;
      storedValue = encrypted;
    }

    // #215: this command writes up to three files — the value, the alias map
    // and the confirmation list. Check the sidecars it will touch before the
    // value lands, so a refusal leaves nothing half-written.
    const sidecars: ('aliases' | 'confirm')[] = [];
    if (alias) sidecars.push('aliases');
    if (confirm !== undefined) sidecars.push('confirm');
    if (sidecars.length > 0) assertSidecarsWritable(() => resolveScopeForWrite(scope), sidecars);
    // #305 L28: with --confirm, an alias named after an entry is refused
    // alone; the value and its flag are still written, in one write.
    const aliasRefused = alias && confirm === true ? aliasNameRefusal(alias, key, true) : undefined;
    const aliasWritten = aliasRefused ? undefined : alias;

    // #305 L15: no entry under this name while an alias map the lookup read
    // cannot be read: the name may be an alias there, and the value would
    // land under the alias's name. After the write's own refusals — a
    // project that cannot be resolved, a sidecar it cannot write — so those
    // stay the answer they were.
    if (existing === undefined) {
      const maps = unreadableAliasMapsFor(scope);
      if (maps.length > 0) {
        resolveScopeForWrite(scope);
        throw unreadableAliasSetRefusal(key, maps);
      }
    }

    let flagRemoved = false;
    let folded: CascadeOutcome | undefined;
    if (sidecars.length === 0 && !fold) {
      setValue(key, storedValue, scope);
    } else {
      // #268: the value, its alias and its flag in one store write — all of
      // it, or nothing. Written separately, a lock timeout or a crash between
      // them left the command stored and ungated. #227: a fold is decided in
      // the same write, and its replies go after it.
      const written = setValueWithMeta(key, storedValue, scope, { ...(aliasWritten ? { alias: aliasWritten } : {}), confirm, fold });
      flagRemoved = written.flagRemoved;
      folded = written.folded;
    }
    console.log(`Entry '${key}' set successfully.`);
    markValueStored();
    // What the fold did, said on every path that follows, the alias refusal's included.
    const foldResult = folded ? { folded: folded.done } : {};
    if (folded) {
      console.log(foldedLine(key, folded));
      for (const left of folded.left) printWarning(foldLeftNote(left));
    }
    if (isHandoffKey(key)) {
      // #215 step 2 (O3): the post is written; stderr, as a write's warnings are.
      const note = handoffPostWarning(`\`${getBinaryName()} reply ${HANDOFF_KEY}${global ? ' -G' : ''} <text>\``);
      if (isJsonMode()) addWarning(note, 'HANDOFF_POST');
      else console.error(`warning: ${note}`);
    }
    if (aliasWritten) console.log(`Alias '${aliasWritten}' added successfully.`);
    if (aliasRefused) {
      // A result: the value was stored, and the caller's checks of a stored
      // value (an unresolved reference, #202) still run.
      refuseAliasOnly(aliasRefused, `Only the alias was refused: the value was stored, and '${key}' now requires confirmation to run.`, { key, confirm: true, ...foldResult });
      return { key, confirm: true, ...foldResult };
    }

    if (confirm === false) {
      // The value is stored either way; say so if the key is still gated,
      // in the result too, as the flag-only form does (#257).
      const note = stillGatedNote(key, flagRemoved);
      if (note) printWarning(note.message);
      return { key, ...(alias ? { alias } : {}), confirm: false, ...(note ? { stillGated: true as const } : {}), ...foldResult };
    }
    if (confirm === undefined) await promptForConfirm(key, scope);
    return { key, ...(alias ? { alias } : {}), ...foldResult };
  } catch (error) {
    handleError('Failed to set entry:', error);
    return undefined;
  }
}

/**
 * #280: `from` is the store the entries were read from — their references
 * resolve there. A listing reads one store (the project's, or the global one
 * with -G or outside a project), and a subtree comes from one store.
 */
function displayFlatEntries(flat: Record<string, string>, aliasMap: Record<string, string>, options: GetOptions, from: EntryStore): void {
  // Keys-only mode: no key specified and --values not set
  if (!options.values) {
    if (options.plain) {
      for (const k of Object.keys(flat)) {
        console.log(spelledName(k));
      }
      return;
    }
    displayKeys(Object.keys(flat), aliasMap);
    return;
  }

  const unresolved: [string, UnresolvedOnRead][] = [];
  let entries: Record<string, CodexValue>;
  try {
    entries = options.source
      ? flat
      : interpolateObject(flat, (k, u) => { unresolved.push([k, u]); }, from);
  } catch (err) {
    // A `:?` or a cycle in one entry of the listing (or a fault): the
    // one-line error a get of that entry gives. This used to escape as a
    // stack trace.
    printError(err instanceof Error ? err.message : String(err));
    process.exitCode = 1;
    return;
  }
  warnUnresolved(unresolved);

  if (options.plain) {
    for (const [k, v] of Object.entries(entries)) {
      const strVal = typeof v === 'string' ? v : JSON.stringify(v);
      console.log(`${spelledName(k)}: ${isEncrypted(strVal) ? '[encrypted]' : strVal}`);
    }
    return;
  }

  displayEntries(entries as Record<string, string>, aliasMap, !!options.source);
}

function jsonFlatEntries(data: Record<string, string> | Record<string, CodexValue>, source: boolean | undefined, from: EntryStore, strict = false): Record<string, string> {
  const flat = flattenObject(data);
  const result: Record<string, string> = {};
  const unresolved: [string, UnresolvedOnRead][] = [];
  for (const [k, v] of Object.entries(flat)) {
    if (isEncrypted(v)) {
      result[k] = '[encrypted]';
    } else if (source) {
      // --source: the stored text. JSON mode ignored the flag and resolved
      // the value anyway, so `get -s --json` warned where `get -s` did not.
      result[k] = v;
    } else {
      try {
        const read = interpolateForRead(v, from);
        result[k] = read.value;
        if (read.unresolved) unresolved.push([k, read.unresolved]);
      } catch (err) {
        // #305 L27 (owner decision 2026-11-28): with -v a `:?` or a cycle
        // fails the listing, as plain `get -v` does. Without -v the plain
        // listing reads no value, and this keeps the raw value, as always.
        if (strict && err instanceof StrictInterpolationError) throw err;
        result[k] = v;
      }
    }
  }
  warnUnresolved(unresolved);
  return result;
}

function displayScopedEntries(scope: 'project' | 'global', aliasMap: Record<string, string>, options: GetOptions): void {
  const label = scope === 'project' ? 'Project' : 'Global';
  const data = loadData(scope);

  if (Object.keys(data).length === 0) {
    if (!options.plain) {
      console.log(color.bold(`${label}:`));
      console.log(color.gray('  No entries'));
      console.log('');
    }
    return;
  }

  if (!options.plain) {
    console.log(color.bold(`${label}:`));
  }

  if (options.tree) {
    displayTree(data, aliasMap, '', '', !!options.plain, undefined, !!options.source, !options.values, options.depth, scope);
  } else {
    displayFlatEntries(flattenObject(data, '', options.depth), aliasMap, options, scope);
  }
  console.log('');
}

function displayAllEntries(data: Record<string, CodexValue>, aliasMap: Record<string, string>, options: GetOptions, from: EntryStore): void {
  if (Object.keys(data).length === 0) {
    if (options.plain) return;
    console.log(color.gray(`No entries found. Add one with "${getBinaryName()} set <key> <value>"`));
    console.log('');
    return;
  }

  if (options.tree) {
    displayTree(data, aliasMap, '', '', !!options.plain, undefined, !!options.source, !options.values, options.depth, from);
    return;
  }

  displayFlatEntries(flattenObject(data, '', options.depth), aliasMap, options, from);
}

function displaySubtree(key: string, value: Record<string, CodexValue>, aliasMap: Record<string, string>, options: GetOptions, from: EntryStore): void {
  if (options.tree) {
    displayTree({ [key]: value }, aliasMap, '', '', !!options.plain, undefined, !!options.source, !options.values, options.depth, from);
    return;
  }

  const flat = flattenObject({ [key]: value }, '', options.depth);

  if (Object.keys(flat).length === 0) {
    console.log(`No entries found under '${key}'.`);
    return;
  }

  displayFlatEntries(flat, aliasMap, options, from);
}

/**
 * #189 slice 4: the thread of the one entry a `get` read, after its post
 * (threadView.ts). `text` prints the replies under it; `plain` (-p) leaves
 * stdout the bare value and points at the thread on stderr; `json` returns
 * what joins the result as `_replies`. A reply file that cannot be read is
 * warned about in every mode and never fails the read.
 */
function showThread(key: string, store: EntryStore, mode: 'text' | 'plain' | 'json', scope: Scope | undefined): { _replies?: ReturnType<typeof threadJson>; _foldDue?: true } {
  const thread = threadFor(store, key);
  warnUnreadableReplies(thread.unreadable, mode);
  if (thread.replies.length === 0) return {};
  // #227: a thread due for a fold says so under it, with the command; JSON
  // says `_foldDue: true` beside `_replies` (no key starts with `_`).
  const due = threadFoldDue(key, thread.replies, scope);
  if (mode === 'json') return { _replies: threadJson(thread.replies), ...(due && { _foldDue: true as const }) };
  if (mode === 'plain') {
    const pointer = threadPointer(key, thread.replies);
    if (pointer !== undefined) console.error(pointer);
    if (due) console.error(`note: ${foldDueNote(key, store, 'cli')}`);
    return {};
  }
  console.log('');
  for (const line of threadLines(thread.replies)) console.log(line);
  if (due) console.log(foldDueNote(key, store, 'cli'));
  return {};
}

function warnUnreadableReplies(files: readonly UnreadableFile[], mode: 'text' | 'plain' | 'json'): void {
  for (const file of files) {
    const message = unreadableWarning(file);
    if (mode === 'json') addWarning(message, 'STORE_UNREADABLE');
    else console.error(`warning: ${message}`);
  }
}

/**
 * The store whose thread a `get` of `key` opens: the store that holds the
 * entry, as the read found it — but for the handoff key, the one store its
 * notes are written to in this scope (#215 step 2, handoffStoreOf), which
 * the banner reads too.
 */
function threadStoreOf(key: string, found: EntryStore, scope: Scope | undefined): EntryStore {
  return isHandoffKey(key) ? handoffStoreOf(scope) : found;
}

/**
 * #215 step 2 (owner decision 2026-12-01): handoff notes with no post. Text
 * prints the thread alone; `--json` gives `_replies` and no value; `-p` and
 * `--copy`, which want the post's value, stay NOT_FOUND and point at the
 * notes. Returns whether it answered; false when there are no notes, and the
 * caller says NOT_FOUND as before.
 */
function showPostlessHandoff(scope: Scope | undefined, mode: 'text' | 'plain' | 'copy' | 'json'): boolean {
  const thread = threadFor(handoffStoreOf(scope), HANDOFF_KEY);
  warnUnreadableReplies(thread.unreadable, mode === 'json' ? 'json' : 'text');
  if (thread.replies.length === 0) return false;
  if (mode === 'json') {
    setResult({ _replies: threadJson(thread.replies) });
    return true;
  }
  if (mode === 'plain' || mode === 'copy') {
    printError(`Entry '${HANDOFF_KEY}' not found: the handoff has no post, only notes.`, 'NOT_FOUND');
    process.exitCode = 1;
    const pointer = mode === 'plain' ? threadPointer(HANDOFF_KEY, thread.replies) : undefined;
    if (pointer !== undefined) console.error(pointer);
    return true;
  }
  for (const line of threadLines(thread.replies)) console.log(line);
  return true;
}

/**
 * #305 F24: `key` as the store `store` lists it, after a read found the entry
 * there: on a disk that folds names `ARCH.API` opens `arch.api.json`, and
 * the answer is labelled, tagged and keyed `arch.api`, as a listing shows
 * it. Asked of the store's last scan in this process.
 */
function storedName(key: string, store: 'project' | 'global'): string {
  return storedSpellingOf(store, key) ?? key;
}

export async function getEntry(key?: string, options: GetOptions = {}): Promise<void> {
  debug('getEntry called', { key, options });

  // Resolve listing scope: --global → global, --all → both, default → project if exists else global
  const hasProject = hasProjectStore();
  const listingScope: Scope | undefined = options.global ? 'global' : (hasProject && !options.all) ? 'project' : undefined;
  // For single-key lookups, use auto fallthrough (project → global)
  const lookupScope = toScope(options.global);
  // #280: the store a listing reads, where its entries' references resolve.
  // listingScope is undefined only outside a project: the global store.
  const listingStore: EntryStore = listingScope === 'project' ? 'project' : 'global';

  // --json output mode (no alias map needed). The value goes inside the WS1
  // envelope's `result` (decision D3 — the bare-value shape was a documented
  // break). The instrumentation wrapper emits the single envelope. JSON mode
  // is global state set by the preAction hook from --json/RVR_OUTPUT.
  if (isJsonMode()) {
    const strict = options.values === true;
    if (!key) {
      try {
        if (options.all && hasProject) {
          setResult({ project: jsonFlatEntries(loadData('project'), options.source, 'project', strict), global: jsonFlatEntries(loadData('global'), options.source, 'global', strict) });
        } else if (options.aliases) {
          setResult({ aliases: loadAliases(listingScope) });
        } else {
          setResult(jsonFlatEntries(loadData(listingScope), options.source, listingStore, strict));
        }
        // A project's keys are whole without the global store; that it is refused is said, as the front page says it.
        if (listingScope === 'project') for (const p of storeProblemWarnings('project')) if (p.code === GLOBAL_STORE_REFUSED) addWarning(p.message, p.code);
      } catch (err) {
        if (!(err instanceof StrictInterpolationError)) throw err;
        printError(err.message);
      }
      return;
    }

    const found = getValueWithStore(key, lookupScope);
    const val = found?.value;
    // #305 L42: said also when the alias's target is missing, while the entry it hides is there.
    // Not with --exact (#341): the name was read as the key, and no alias stood in front of it.
    if (!options.exact) warnAliasOverEntry(options.typedName ?? key, lookupScope);
    if (found === undefined || val === undefined) {
      // #305 L13: the name may be an alias in a map that cannot be read.
      const maps = unreadableAliasMapsFor(lookupScope);
      if (maps.length > 0) throw new StoreUnreadableError(maps, 'read');
      if (isHandoffKey(key) && showPostlessHandoff(lookupScope, 'json')) return;
      failJson('NOT_FOUND', `Entry '${key}' not found`);
      return;
    }
    if (typeof val === 'object' && val !== null) {
      try {
        setResult(jsonFlatEntries(flattenObject({ [key]: val }), options.source, found.store, strict));
      } catch (err) {
        if (!(err instanceof StrictInterpolationError)) throw err;
        printError(err.message);
      }
    } else {
      const strVal = String(val);
      let displayVal: string;
      if (isEncrypted(strVal)) {
        displayVal = '[encrypted]';
      } else if (options.source) {
        displayVal = strVal; // --source: the stored text, as in text mode
      } else {
        // #305 L27: a `:?` or a cycle fails the read, as plain `get` does —
        // it came back as the raw value, `ok: true`. `--source` is the way
        // to the stored text.
        try {
          const read = interpolateForRead(strVal, found.store);
          displayVal = read.value;
          if (read.unresolved) warnUnresolved([[key, read.unresolved]]);
        } catch (err) {
          printError(err instanceof Error ? err.message : String(err));
          return;
        }
      }
      // #305 F24: under the key as the store lists it. Loaded here: the
      // name's resolution may not have scanned the store that held it.
      loadData(found.store);
      setResult({ [storedName(key, found.store)]: displayVal, ...showThread(key, threadStoreOf(key, found.store, lookupScope), 'json', lookupScope) });
    }
    return;
  }

  // #305 L41: with -G, the global aliases only — a project alias is no name
  // of a global entry there (#284).
  const aliasMap = buildKeyToAliasMap(loadAliases(lookupScope));

  if (!key) {
    // -a → aliases only
    if (options.aliases) {
      const aliases = loadAliases(listingScope);
      displayAliases(aliases, { plain: options.plain });
      return;
    }

    // --all: show both scopes with section headers
    if (options.all && hasProject) {
      displayScopedEntries('project', aliasMap, options);
      displayScopedEntries('global', aliasMap, options);
      return;
    }

    const data = loadData(listingScope);
    displayAllEntries(data, aliasMap, options, listingStore);
    return;
  }

  const found = getValueWithStore(key, lookupScope);
  const value = found?.value;
  // #305 L42, as above.
  if (!options.exact) warnAliasOverEntry(options.typedName ?? key, lookupScope);

  if (found === undefined || value === undefined) {
    // #305 L13, as above.
    const maps = unreadableAliasMapsFor(lookupScope);
    if (maps.length > 0) throw new StoreUnreadableError(maps, 'read');
    if (isHandoffKey(key) && showPostlessHandoff(lookupScope, options.plain ? 'plain' : options.copy ? 'copy' : 'text')) return;
    // #305 F83: a name, typed or an alias's target, holding a control character is spelled `$'…'`.
    printError(`Entry ${quotedName(key)} not found.`, 'NOT_FOUND');
    process.exitCode = 1;
    return;
  }

  if (typeof value === 'object' && value !== null) {
    if (options.copy) {
      printWarning('--copy only works with a single value, not a subtree.');
    }
    displaySubtree(key, value, aliasMap, options, found.store);
    return;
  }

  const strValue = String(value);

  if (isEncrypted(strValue) && options.decrypt) {
    let password: string;
    try {
      password = await askPassword('Password: ', { passwordFile: options.passwordFile });
    } catch (err) {
      printError(err instanceof Error ? err.message : String(err));
      return;
    }
    let decrypted: string;
    try {
      decrypted = decryptValue(strValue, password);
    } catch {
      printError('Decryption failed. Wrong password or corrupted data.', 'DECRYPT_FAILED');
      process.exitCode = 1;
      return;
    }
    // #305 F90: --source shows the decrypted text as stored, uninterpolated,
    // as it does for a value that is not encrypted.
    let decryptedDisplay = decrypted;
    if (!options.source) {
      try {
        // #202: an unresolved reference is returned as written, with a warning.
        const read = interpolateForRead(decrypted, found.store);
        decryptedDisplay = read.value;
        if (read.unresolved) warnUnresolved([[key, read.unresolved]]);
      } catch (err) {
        printError(err instanceof Error ? err.message : String(err));
        process.exitCode = 1;
        return;
      }
    }
    if (options.copy) {
      try {
        copyToClipboard(decryptedDisplay);
        printSuccess('Copied to clipboard.');
        return;
      } catch (err) {
        printError(`Failed to copy: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    if (options.plain) {
      console.log(decryptedDisplay);
    } else {
      displayEntries({ [storedName(key, found.store)]: decryptedDisplay }, aliasMap, !!options.source);
    }
    showThread(key, threadStoreOf(key, found.store, lookupScope), options.plain ? 'plain' : 'text', lookupScope);
    return;
  }

  // Interpolate unless encrypted or --source
  let displayValue = strValue;
  if (!isEncrypted(strValue) && !options.source) {
    try {
      // #202: an unresolved reference is returned as written, with a warning —
      // the same answer `get --json` and a subtree listing give. This used to
      // fail with exit 1, so an entry documenting a tool with \${VAR} syntax
      // could not be read at all. Only a `:?` or a cycle still fails here.
      const read = interpolateForRead(strValue, found.store);
      displayValue = read.value;
      if (read.unresolved) warnUnresolved([[key, read.unresolved]]);
    } catch (err) {
      printError(err instanceof Error ? err.message : String(err));
      process.exitCode = 1;
      return;
    }
  }

  if (options.copy) {
    const copyValue = isEncrypted(strValue) ? '[encrypted]' : displayValue;
    try {
      copyToClipboard(copyValue);
      printSuccess('Copied to clipboard.');
      return;
    } catch (err) {
      printError(`Failed to copy: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  if (options.plain) {
    console.log(isEncrypted(strValue) ? '[encrypted]' : displayValue);
    showThread(key, threadStoreOf(key, found.store, lookupScope), 'plain', lookupScope);
    return;
  }

  // #305 F24: the label, its alias and its staleness under the key as the
  // store lists it: on a disk that folds names `ARCH.API` reads `arch.api`.
  const shown = storedName(key, found.store);
  displayEntries({ [shown]: displayValue }, aliasMap, !!options.source);

  // Staleness warning for CLI users
  const meta = options.global ? loadMeta('global') : loadMetaMerged();
  const staleTag = getStalenessTag(shown, meta);
  if (staleTag) {
    printWarning(`Entry not updated recently${staleTag}`);
  }

  showThread(key, threadStoreOf(key, found.store, lookupScope), 'text', lookupScope);
}

export async function editEntry(key: string, options: { decrypt?: boolean, global?: boolean, passwordFile?: string } = {}): Promise<void> {
  debug('editEntry called', { key, options });
  const scope = toScope(options.global);
  try {
    const editor = process.env.VISUAL ?? process.env.EDITOR;
    if (!editor) {
      printError('No editor configured. Set $EDITOR or $VISUAL environment variable.', 'INVALID_INPUT');
      process.exitCode = 1;
      return;
    }

    let value = getValue(key, scope);

    if (value === undefined) {
      assertAliasMapsReadable(scope);   // #305 F6: the name may be an alias there
      printError(`Entry ${quotedName(key)} not found.`, 'NOT_FOUND');
      process.exitCode = 1;
      return;
    }

    if (typeof value !== 'string') {
      printError(`Entry '${key}' is a subtree, not a single value. Cannot edit.`, 'INVALID_INPUT');
      process.exitCode = 1;
      return;
    }
    // #305 L43: refused before the editor opens, not after the text is typed.
    assertNoAliasHidesNow([key], resolveScopeForWrite(scope));

    let password: string | undefined;
    if (isEncrypted(value)) {
      if (!options.decrypt) {
        printError(`Entry '${key}' is encrypted. Use --decrypt to edit.`, 'ENCRYPTED_NO_PASSWORD');
        process.exitCode = 1;
        return;
      }
      try {
        password = await askPassword('Password: ', { passwordFile: options.passwordFile });
      } catch (err) {
        printError(err instanceof Error ? err.message : String(err));
        return;
      }
      try {
        value = decryptValue(value, password);
      } catch {
        printError('Decryption failed. Wrong password or corrupted data.', 'DECRYPT_FAILED');
        process.exitCode = 1;
        return;
      }
    }

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'reverie-edit-'));
    const tmpFile = path.join(tmpDir, 'value.tmp');
    fs.writeFileSync(tmpFile, value, { encoding: 'utf8', mode: 0o600 });

    try {
      const isWindows = process.platform === 'win32';
      const shell = isWindows ? 'cmd' : (process.env.SHELL ?? '/bin/sh');
      const shellArgs = isWindows
        ? ['/c', `${editor} "%RVR_TMPFILE%"`]
        : ['-c', `${editor} "$RVR_TMPFILE"`];
      const result = spawnSync(shell, shellArgs, {
        stdio: 'inherit',
        env: { ...process.env, RVR_TMPFILE: tmpFile },
      });
      if (result.error) throw result.error;
      if (result.status !== 0 && result.status !== null) {
        throw new Error(`Editor exited with code ${result.status}`);
      }
      const newValue = fs.readFileSync(tmpFile, 'utf8');

      if (newValue === value) {
        console.log('No changes made.');
        return;
      }

      let storedValue = newValue;
      if (password) {
        storedValue = encryptValue(newValue, password);
      }

      setValue(key, storedValue, scope);
      printSuccess(`Entry '${key}' updated successfully.`);
      markValueStored();
    } finally {
      try { fs.unlinkSync(tmpFile); } catch { /* ignore cleanup errors */ }
      try { fs.rmdirSync(tmpDir); } catch { /* ignore cleanup errors */ }
    }
  } catch (error) {
    handleError('Failed to edit entry:', error);
  }
}

export async function removeEntry(key: string, force = false, global?: boolean): Promise<{ key: string; removed: true; hidden?: string[]; replies?: number; orphaned?: true } | undefined> {
  debug('removeEntry called', { key, force, global });
  const scope = toScope(global);

  // #215: an entry under this key that cannot be read is invisible to the
  // removal — it would stay on disk while the cascade below drops its alias
  // and its confirmation flag. Checked before the lookup: a key whose only
  // children are unreadable looks absent, and "not found" is the wrong answer.
  assertSubtreeReadable(() => resolveScopeForWrite(scope), key, 'remove');

  // #305 L17 (owner decision 2026-11-28): an entry file that is simply not
  // valid (truncated, emptied) is removed. The read below refuses it, as it
  // refuses a conflict, which stays refused: which side to keep is the user's.
  const invalid = invalidEntryFile(() => resolveScopeForWrite(scope), key);
  if (!invalid) {
    const existing = getValue(key, scope);
    // #189 (owner decision 2026-11-30): replies whose entry is gone from the
    // store a removal writes — a merge, a cascade that failed — are removed
    // by `rm` of their key, though the other store may hold an entry there.
    if (orphanedRepliesUnder(key, scope) > 0) return removeOrphaned(key, force, scope, existing !== undefined);
    if (existing === undefined) {
      // #305 F17: outside a project there is no store to remove it from: the
      // refusal every other default-scope write gives, not "not found".
      resolveScopeForWrite(scope);
      // #305 F6: then the name may be an alias in a map that cannot be read.
      assertAliasMapsReadable(scope);
      printWarning(`Entry ${quotedName(key)} not found.`);
      return;
    }
  }

  // #305 L22: the entries stored under this one go with it, and the tree
  // cannot show them (#267): say so before and after.
  // An invalid file goes alone (#305 L17), so nothing under it goes with it.
  const hidden = invalid ? [] : hiddenUnder(scope, key);
  const withHidden = hidden.length === 0 ? ''
    : `, with the ${hidden.length === 1 ? 'entry' : `${hidden.length} entries`} hidden under it: ${hidden.map(k => `'${k}'`).join(', ')}`;

  if (!force && process.stdin.isTTY) {
    // #189: the thread goes with its entry; the prompt says so.
    const replyCount = repliesGoingWithRemoval(invalid?.key ?? key, scope, invalid !== undefined);
    const andReplies = replyCount > 0 ? ` and ${repliesPhrase(replyCount)}` : '';
    const answer = await askConfirmation(`Remove '${key}'${withHidden}${andReplies}? [y/N] `);
    if (answer.toLowerCase() !== 'y') {
      console.log('Aborted.');
      return;
    }
  }

  // #215: removal cascades to the alias map and the confirmation list. If
  // either cannot be read the cascade cannot see what points at this key, so
  // refuse before the entry is gone rather than leave them dangling.
  assertSidecarsWritable(() => resolveScopeForWrite(scope), ['aliases', 'confirm']);

  let removed: boolean;
  let replies: CascadeOutcome | undefined;
  try {
    removed = removeValue(invalid?.key ?? key, scope, { invalidFile: invalid !== undefined, onReplies: o => { replies = o; } });
  } catch (err) {
    // #305 L17: the invalid file was repaired while the prompt waited.
    if (!(err instanceof StoreFileChangedError)) throw err;
    printError(err.message);
    return;
  }
  if (!removed) {
    // The lookup above falls through from the project store to the global
    // one; the removal deliberately does not (#99). So a key that exists
    // only in the global store was found, not removed, and reported as
    // "removed successfully". Say what happened, and skip the cascade.
    // With --global both looked in the global store, and only another
    // process's removal in between gets here (#267: it said "pass --global").
    printError(global
      ? `Entry ${quotedName(key)} not found in the global store.`
      : `Entry ${quotedName(key)} not found in the project store. It exists in the global store: pass --global to remove it there.`, 'NOT_FOUND');
    process.exitCode = 1;
    return;
  }

  // The aliases pointing at this key or under it went with it, in the same
  // store write (#268).

  // #244: the confirmation flags stay. A flag gates by name and the global
  // list is read in every project, so a flag listed under this key may be
  // what gates another project's entry of the same name — which this removal
  // cannot see. As with rename (#234), only `confirm remove` clears a flag.
  // #189: the thread went with it, after the store write.
  const goneReplies = replies?.done ?? 0;
  const withReplies = goneReplies > 0 ? `, and ${goneReplies === 1 ? 'its reply' : `its ${repliesPhrase(goneReplies)}`}` : '';
  printSuccess(invalid
    ? `Entry '${key}' removed successfully (${displayPath(invalid.path)} was not a valid store file)${withHidden}${withReplies}.`
    : `Entry '${key}' removed successfully${withHidden}${withReplies}.`);
  for (const left of replies?.left ?? []) printWarning(replyLeftNote(left));
  const kept = flagsListedUnder(key, scope);
  if (kept.length > 0) {
    // #305 F126: the command, with the name and --exact. Named without the
    // key, it was completed with it, and read through an alias made since
    // (`alias set k oth` is accepted once `k` is gone) it cleared the flag
    // of the alias's entry, which then ran unasked.
    const g = scope === 'global' ? ' -G' : '';
    const clear = kept.length === 1 ? confirmRemoveCommand(g, kept[0]) : confirmRemoveAnyCommand(g);
    printWarning(`The confirmation flag${kept.length === 1 ? '' : 's'} listed under ${kept.map(k => `'${k}'`).join(', ')} stay${kept.length === 1 ? 's' : ''}: a flag gates its name in every project. `
      + `Clear ${kept.length === 1 ? 'it' : 'each'} with \`${clear}\` once nothing uses it.`);
  }
  // #305 L32: a global alias of what was removed from the project is left; say so.
  const removeGlobalAlias = (alias: string) => `\`${keyCommand(`${getBinaryName()} alias remove -G`, alias)}\``;
  for (const note of removalNotes(globalAliasesLeftByRemoval(key, scope), 'auto', removeGlobalAlias)) printWarning(note);
  return { key, removed: true, ...(hidden.length > 0 && { hidden }), ...(goneReplies > 0 && { replies: goneReplies }) };
}

/**
 * #189: `rm <key>` where no entry has the key but replies to it (or under
 * it) are left in the store a removal writes — an orphaned thread. They go,
 * after the same prompt; `orphaned: true` in the result says no entry did.
 */
async function removeOrphaned(key: string, force: boolean, scope: Scope | undefined, elsewhere: boolean): Promise<{ key: string; removed: true; replies: number; orphaned: true } | undefined> {
  if (!force && process.stdin.isTTY) {
    const count = orphanedRepliesUnder(key, scope);
    const where = elsewhere ? ' in the project store' : '';
    const answer = await askConfirmation(`No entry '${key}'${where}, but ${repliesPhrase(count)} to it ${count === 1 ? 'is' : 'are'} left there. Remove ${count === 1 ? 'it' : 'them'}? [y/N] `);
    if (answer.toLowerCase() !== 'y') {
      console.log('Aborted.');
      return;
    }
  }
  const outcome = removeOrphanedThreads(key, scope);
  if (outcome.done > 0) for (const left of outcome.left) printWarning(replyLeftNote(left));
  if (outcome.done === 0) {
    // An entry was written since, and owns the thread now; or nothing could go.
    if (outcome.left.length === 0) printWarning(`Entry ${quotedName(key)} not found.`);
    else printError(`No reply to '${key}' could be removed: ${outcome.left.map(l => `${displayPath(l.path)} (${l.reason})`).join(', ')}.`, 'IO');
    return;
  }
  printSuccess(`Removed ${repliesPhrase(outcome.done)} to '${key}', whose entry is gone.`);
  // The lookup found an entry in the other store, which this removal does not write.
  if (elsewhere) printWarning(`'${key}' is still an entry in the global store: pass --global to remove it there.`);
  return { key, removed: true, replies: outcome.done, orphaned: true };
}

/**
 * #305 L22: the keys stored under `key` that the tree cannot show (#267), in
 * the store a removal in `scope` writes, under the spelling it lists `key`
 * by (L23). From the scan the command already made; none when the store
 * cannot be resolved (the removal reports that).
 */
function hiddenUnder(scope: Scope | undefined, key: string): string[] {
  let id: 'project' | 'global';
  try {
    id = resolveScopeForWrite(scope);
  } catch {
    return [];
  }
  return hiddenKeysUnder(id, storedSpellingOf(id, key) ?? key);
}

/** `asked`: the gate's names for the name the source was typed as (the resolver's gateNames), for the copy's flag (#305 F158). */
export async function copyEntry(sourceKey: string, destKey: string, force = false, global?: boolean, asked: readonly string[] = [sourceKey]): Promise<{ source: string; dest: string; flagged?: string[] } | undefined> {
  debug('copyEntry called', { sourceKey, destKey, force, global });
  const scope = toScope(global);
  // #305 F68's class: a destination no key may have is refused as the input
  // it is, as rename refuses one, before anything is read. It reached the
  // store's check: "Failed to copy entry:: Invalid …", RUNTIME.
  if (!isValidEntryKey(destKey)) {
    printError(`Cannot copy ${quotedName(sourceKey)} to ${quotedName(destKey)}: that is not a valid key.`, 'INVALID_INPUT');
    process.exitCode = 1;
    return undefined;
  }
  try {
    const value = getValue(sourceKey, scope);
    if (value === undefined) {
      assertAliasMapsReadable(scope);   // #305 F6: the name may be an alias there
      printError(`Entry ${quotedName(sourceKey)} not found.`, 'NOT_FOUND');
      process.exitCode = 1;
      return;
    }

    const existing = getValueForWrite(destKey, scope);
    if (existing !== undefined && !force && process.stdin.isTTY) {
      const displayVal = typeof existing === 'object'
        ? JSON.stringify(existing)
        : isEncrypted(String(existing)) ? '[encrypted]' : String(existing);
      console.log(`Key '${destKey}' already exists with value: ${displayVal}`);
      const answer = await askConfirmation('Overwrite? [y/N] ');
      if (answer.toLowerCase() !== 'y') {
        console.log('Aborted.');
        return;
      }
    }

    // #305 F158: the copy of a gated entry is gated. Asked before anything is written.
    const sources = typeof value === 'string' ? [sourceKey] : Object.keys(flattenObject({ [sourceKey]: value }));
    const { gated, by: flaggedBy } = gatedCopySources(sourceKey, sources, asked, unreadableGlobalAliasesFor(typedContext(scope)));
    let flagged: string[] = [];
    if (typeof value === 'string') {
      if (gated.has(sourceKey)) {
        // The value and its flag in one store write (#268).
        setValueWithMeta(destKey, value, scope, { confirm: true });
        flagged = [destKey];
      } else {
        setValue(destKey, value, scope);
      }
    } else {
      // Batch: load once, set all leaves, save once (instead of O(L) file writes).
      // Apply the project-resolution guard here too — this path bypasses
      // storage.ts setValue, so the guard would otherwise be skipped (#99).
      const effectiveScope = resolveScopeForWrite(scope);
      // This path does not go through setValue, so it validates the
      // destination itself: setNestedValue drops an unsafe segment silently,
      // and the copy would report success having written nothing.
      if (!isValidEntryKey(destKey)) throw new Error(`Invalid store key: ${jsonName(destKey)}`);
      const leaves = Object.entries(flattenObject({ [sourceKey]: value }))
        .map(([flatKey, flatVal]): [string, string] => [destKey + flatKey.slice(sourceKey.length), String(flatVal)]);
      flagged = [...gated].map(from => destKey + from.slice(sourceKey.length)).sort();
      // #305 F37: a source holding a pair (stored by an older build, on a
      // disk that keeps both) would make a new one: refused, as import is.
      const pairs = pairsProblem(leaves.map(([leafKey]) => leafKey), `Cannot copy '${sourceKey}' to '${destKey}': the copy contains`);
      if (pairs !== undefined) {
        printError(pairs, 'INVALID_INPUT');
        process.exitCode = 1;
        return undefined;
      }
      // #305 L43: no leaf lands under an alias's name, in either store.
      assertNoAliasHidesNow(leaves.map(([leafKey]) => leafKey), effectiveScope);
      // #254: under the store lock, against the store as it stands there.
      // #305 F158: with the flags of the gated leaves, in the same write.
      updateStore((current) => {
        // #216 / #224: every destination leaf is checked against the store
        // as it stands, before the first is set. A refusal saves nothing.
        assertKeysWritable(current.entries, leaves.map(([leafKey]) => leafKey));
        for (const [leafKey, leafValue] of leaves) setNestedValue(current.entries, leafKey, leafValue);
        const confirm = { ...current.confirm };
        for (const key of flagged) confirm[key] = true;
        return { ...current, _meta: { ...(current._meta ?? {}), [destKey]: Date.now() }, confirm };
      }, effectiveScope);
    }

    printSuccess(`Entry '${sourceKey}' copied to '${destKey}'.`);
    if (flagged.length > 0) console.log(copyFlaggedLine(flaggedBy, destKey, flagged));
    return { source: sourceKey, dest: destKey, ...(flagged.length > 0 ? { flagged } : {}) };
  } catch (error) {
    handleError('Failed to copy entry:', error);
    return undefined;
  }
}

export function renameEntry(oldKey: string, newKey: string, aliasMode = false, newAlias?: string, global?: boolean): { from: string; to: string; kind: string; alias?: string; replies?: number } | undefined {
  debug('renameEntry called', { oldKey, newKey, aliasMode, newAlias, global });
  const scope = toScope(global);

  if (aliasMode) {
    // #305 L31: decided from the list the rename writes.
    const refusal = renameAliasAnswer(oldKey, newKey, scope, '-G');
    if (refusal !== undefined) {
      printError(refusal.message, refusal.code, refusal.alias);
      process.exitCode = 1;
      return;
    }
    printSuccess(`Alias '${oldKey}' renamed to '${newKey}'.`);
    return { from: oldKey, to: newKey, kind: 'alias' };
  }

  // Entry key rename
  // #215: an unreadable entry under the old key would be left behind while
  // its alias and its confirmation flag move to the new name.
  assertSubtreeReadable(() => resolveScopeForWrite(scope), oldKey, 'rename');
  const value = getValue(oldKey, scope);
  if (value === undefined) {
    assertAliasMapsReadable(scope);   // #305 F6: the name may be an alias there
    printError(`Entry ${quotedName(oldKey)} not found.`, 'NOT_FOUND');
    process.exitCode = 1;
    return;
  }

  // #224: a destination that would be removed with the source, or that
  // cannot be stored at all, used to report success with the entries gone.
  const destinationProblem = renameDestinationProblem(oldKey, newKey, isValidEntryKey);
  if (destinationProblem) {
    printError(destinationProblem, 'INVALID_INPUT');
    process.exitCode = 1;
    return;
  }

  const existing = getValueForWrite(newKey, scope);
  if (existing !== undefined) {
    printError(`Entry '${newKey}' already exists. Remove it first or choose a different key.`, 'INVALID_INPUT');
    process.exitCode = 1;
    return;
  }

  // #259: the move, the alias re-point and the flags in one transaction,
  // decided from the stores as they stand under their locks. The checks
  // above give the usual answers; renameKey asks again there, and refuses
  // another spelling of the source (#247) and an unreadable list (#245).
  let renamed: RenameResult;
  try {
    renamed = renameKey(oldKey, newKey, scope, newAlias);
  } catch (error) {
    if (error instanceof RenameRefusal) {
      printError(error.message, error.code);
      process.exitCode = 1;
      return;
    }
    handleError('Failed to rename entry:', error);
    return;
  }

  // As setAlias reports it; the alias went in with the rename.
  if (newAlias) console.log(`Alias '${newAlias}' added successfully.`);

  // #189: the threads moved with their entries.
  const movedReplies = renamed.replies?.done ?? 0;
  printSuccess(`Entry '${oldKey}' renamed to '${newKey}'${movedReplies > 0 ? `, with ${repliesPhrase(movedReplies)}` : ''}.`);
  // #260: a global alias of what moved was left alone, or an alias hides the new key; say so.
  for (const note of renameNotes(renamed)) printWarning(note);
  for (const left of renamed.replies?.left ?? []) printWarning(replyLeftNote(left));
  return { from: oldKey, to: newKey, kind: 'entry', ...(newAlias ? { alias: newAlias } : {}), ...(movedReplies > 0 ? { replies: movedReplies } : {}) };
}
