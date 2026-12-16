#!/usr/bin/env bun

import { Command, Option } from 'commander';
import * as commands from './commands';
import { removeAlias, resolveTypedName, loadAliases, setAlias, aliasSetRefusal, renameAliasAnswer, globalAliasLeft, globalAliasRemovalMessage, assertAliasMapsReadable } from './alias';
import { removeConfirm, loadConfirmKeys } from './confirm';
import { handleError } from './storage';
import { color } from './formatting';
import { printableName, quotedName, spelledName, withoutControls } from './utils/keyCollision';
import { showHelp, showExamples } from './formatting';
import { askPassword, askConfirmation, printError, printWarning } from './commands/helpers';
import { version } from '../package.json';
import { getCompletions, generateBashScript, generateZshScript, installCompletions } from './completions';
import { withPager } from './utils/pager';
import { getDataDirectory } from './utils/paths';
import { getBinaryName } from './utils/binaryName';
import fs from 'fs';
import { DEFAULT_LLM_INSTRUCTIONS, CLI_LLM_INSTRUCTIONS, getEffectiveInstructions } from './llm-instructions';
import { withCliInstrumentation, thrownErrorCode } from './utils/instrumentation';
import { LegacyMigrationRefusal } from './utils/legacyStore';
import { readStdin, readStdinWithin, stdinFirstByteWaitMs } from './utils/stdin';
import { configureOutput, resolveJsonMode, isJsonMode, emitEnvelope, alreadyEmitted, setResult, recordErrorCode, addWarning, failJson } from './utils/output';
import { enterSourceOutput } from './utils/sourceOutput';

// #305 F45: a reader that closes early (`rvr --json get <big> | head -c 1`)
// fails a stream write to stdout with EPIPE, which Bun 1.4 raised as an
// unhandled error: a stack trace on stderr and exit 1. Nothing more can
// reach a reader that has gone, so the run ends quietly, with the exit code
// the command had. Any other error on stdout is still thrown.
process.stdout.on('error', (err: NodeJS.ErrnoException) => {
  if (err.code === 'EPIPE') process.exit(process.exitCode ?? 0);
  throw err;
});

// Early-exit handler for shell tab-completion (must run before Commander parses args).
// Only as the first argument, where the completion scripts put it, and never with
// --source (#287): honoured anywhere, `rvr run --get-completions …` printed the
// completion list to the run wrapper, which evaluated it, and that list names the
// store's entries. The wrapper adds --source to everything it evaluates, and
// skips a leading `-…` word when it looks for `run`, so `rvr --get-completions
// '-x' run` reached it with the flag first (L60).
if (process.argv[2] === '--get-completions' && !process.argv.includes('--source')) {
  const compLine = process.argv[3] || '';
  const compPoint = parseInt(process.argv[4] || '0', 10) || compLine.length;
  getCompletions(compLine, compPoint).forEach(r =>
    console.log(`${r.value}\t${r.description}\t${r.group}`)
  );
  process.exit(0);
}

// Initialize the CLI
const reverie = new Command();
reverie.name(getBinaryName());
reverie.version(version);
// The parser's own errors repeat a typed argument: a terminal control in it
// is written out, not sent to the terminal. Set before the commands, which
// take it over when they are made.
reverie.configureOutput({ outputError: (text, write) => write(withoutControls(text)) });
reverie.description('Bicameral memory for AI-assisted development — persistent project context across sessions');

reverie.helpCommand(false);

// Add global debug option
reverie.option('--debug', 'Enable debug mode')
  .hook('preAction', (thisCommand) => {
    if (thisCommand.opts().debug) {
      process.env.DEBUG = 'true';
    }
  });

// Global structured-output flag (#117 WS1). `rvr --json <cmd>` or the
// session-wide RVR_OUTPUT=json env var make every command emit one versioned
// envelope on stdout. Read commands also keep their local `-j, --json` for
// `rvr get foo -j` ergonomics; optsWithGlobals() merges both sources.
reverie.option('--json', 'Emit a structured JSON envelope on stdout (or set RVR_OUTPUT=json)');

// Configure the output layer before every action runs. actionCommand is the
// leaf command; we build a space-joined name (e.g. "alias set") for the
// envelope's `command` field, and resolve JSON mode from the merged flag + env.
reverie.hook('preAction', (_thisCommand, actionCommand) => {
  const names: string[] = [];
  for (let c: typeof actionCommand | null = actionCommand; c?.parent; c = c.parent) {
    names.unshift(c.name());
  }
  const opts = actionCommand.optsWithGlobals();
  const json = resolveJsonMode(opts.json as boolean | undefined);
  // #281: `run --source` writes the command for the shell wrapper, which
  // evals all of stdout. JSON mode put the envelope there instead, quoting
  // store file names, and the wrapper ran it. So --source never emits an
  // envelope, and nothing but the command reaches stdout — from here on,
  // everything else goes to stderr. (`get` has a --source of its own.)
  const sourceRun = actionCommand.name() === 'run' && opts.source === true;
  if (sourceRun) {
    enterSourceOutput();
    if (json) {
      process.stderr.write(`warning: --source prints the command for the shell wrapper to run, so JSON output (--json, RVR_OUTPUT=json) is off. To get JSON through the wrapper, update it: ${getBinaryName()} config completions install\n`);
    }
  }
  // The MCP server's answers are text whatever RVR_OUTPUT says: in JSON mode
  // the names in them were left unspelled, for an envelope that never comes.
  const server = names[0] === 'mcp-server';
  configureOutput({ json: json && !sourceRun && !server, command: names.join(' ') });
});

/**
 * #284: the entry a name typed on the command line means. With -G it
 * resolves through the global alias map only, as `run -G` does: the default
 * view layers the project's aliases over the global ones, and a cloned
 * repository's `_aliases.json` could make `set -G`, `rm -G`, `rename -G` or
 * `confirm remove -G` act on another global entry than the one named. In the
 * default scope a project alias still applies, as a lookup by key does; a
 * write there lands in the project store, or (rename) copies a global entry
 * into it, so it cannot reach a global entry through one.
 *
 * #341: with `--exact` the name is the key itself: no alias is looked up and
 * no trailing colon dropped. The hints print it for `set`, `rm`, `confirm
 * remove`, `confirm set` and `get`, whose printed key must stay the entry the
 * hint was about.
 */
function resolveTyped(name: string, scope: 'global' | undefined, exact = false): string {
  return resolveTypedName(name, scope, exact).key;
}

/** `--exact`, as `--help` describes it on each command that takes it (#341). */
const EXACT_HELP = 'The name is the key itself: no alias is looked up, no trailing colon dropped';

// Set command
reverie
  .command('set <key> [value...]')
  .alias('s')
  .description('Set an entry, or batch set with key=val pairs')
  .option('-f, --force', 'Skip confirmation prompt')
  .option('-e, --encrypt', 'Encrypt the value with a password')
  .option('-a, --alias <name>', 'Create an alias for this key')
  .option('-p, --prompt', 'Read value interactively (avoids shell expansion of $, !, etc.)')
  .option('-s, --show', 'Show input when using --prompt (default is masked)')
  .option('-c, --clear', 'Clear terminal and scrollback after setting (removes sensitive input from history)')
  .option('--confirm', 'Require confirmation before running this entry')
  .option('--no-confirm', 'Remove confirmation requirement from this entry')
  .option('--password-file <path>', 'Read encryption password from the first line of a file (chmod 600)')
  .option('--fold', "Delete the entry's replies: the new value takes them in")
  .option('--single', 'Set one entry: the first argument is the whole key, even one holding =')
  .option('--exact', EXACT_HELP)
  .option('-G, --global', 'Target global data store')
  .action(async (key: string, valueArray: string[], options: { force?: boolean, encrypt?: boolean, alias?: string, prompt?: boolean, show?: boolean, clear?: boolean, confirm?: boolean, global?: boolean, passwordFile?: string, fold?: boolean, single?: boolean, exact?: boolean }) => {
    const scope = options.global ? 'global' as const : undefined;
    // Batch mode: `set a=1 b=2 c=3`. With --single the key may hold `=`
    // (#305 F116, owner decision 2026-12-06): one MCP, an import or a clone stored.
    if (key.includes('=') && !options.single) {
      // #227: a fold rewrites one post with what its thread said; a batch
      // names several. Refused before any pair is written.
      if (options.fold) {
        printError('--fold takes one entry: set it on its own, `set <key> <value> --fold`, with `--single` when its key holds `=`.', 'INVALID_INPUT');
        process.exitCode = 1;
        return;
      }
      // #305 F62: the pairs are written with --force and -G alone, so any
      // other flag was dropped without a word: --encrypt stored plain text,
      // --confirm left the entry ungated. Refused before any pair is written,
      // as --fold is; one `key=value` pair takes this path too.
      const dropped: [boolean, string, string][] = [
        [Boolean(options.encrypt), '--encrypt', 'set <key> <value> --encrypt'],
        [options.alias !== undefined, '--alias', 'set <key> <value> --alias <name>'],
        [options.confirm === true, '--confirm', 'set <key> <value> --confirm'],
        [options.confirm === false, '--no-confirm', 'set <key> --no-confirm'],
        [Boolean(options.prompt), '--prompt', 'set <key> --prompt'],
        [Boolean(options.show), '--show', 'set <key> --prompt --show'],
        [options.passwordFile !== undefined, '--password-file', 'set <key> <value> --encrypt --password-file <path>'],
      ];
      const refused = dropped.find(([given]) => given);
      if (refused) {
        printError(`${refused[1]} takes one entry, not key=value pairs: set it on its own, \`${refused[2]}\`, with \`--single\` when its key holds \`=\`.`, 'INVALID_INPUT');
        process.exitCode = 1;
        return;
      }
      const pairs = [key, ...valueArray];
      // #202: the unresolved-reference check runs once, over every pair
      // stored, after the last one — a pair may refer to a later pair. It
      // runs inside the last pair's instrumented call so that in JSON mode
      // its warnings are in the batch's one envelope.
      const stored: [string, string][] = [];
      for (let i = 0; i < pairs.length; i++) {
        const pair = pairs[i];
        const eqIdx = pair.indexOf('=');
        if (eqIdx === -1) {
          commands.warnUnresolvedReferences(stored, scope ?? 'project');
          printError(`Invalid batch pair '${pair}'. Expected key=value format.`);
          process.exitCode = 1;
          return;
        }
        const k = pair.slice(0, eqIdx);
        const v = pair.slice(eqIdx + 1);
        if (!k) {
          commands.warnUnresolvedReferences(stored, scope ?? 'project');
          printError(`Invalid batch pair '${pair}'. Key cannot be empty.`);
          process.exitCode = 1;
          return;
        }
        const rk = resolveTyped(k, scope, options.exact);
        // JSON mode: one envelope for the batch, written by the last pair, so
        // a pair refused after the first still shows in `ok` and `error`. A
        // malformed pair returns above and leaves it to the finalize step.
        const deferEnvelope = i < pairs.length - 1;
        await withCliInstrumentation(
          { tool: 'reverie_set', key: rk, rawKey: k, keyResolved: true, scope, writeValue: v, params: { key: rk, value: v }, deferEnvelope },
          async () => {
            const result = await commands.setEntry(rk, v, options.force, undefined, undefined, undefined, options.global);
            if (result) stored.push([rk, v]);
            if (!deferEnvelope) commands.warnUnresolvedReferences(stored, scope ?? 'project');
            return result;
          }
        );
      }
      if (options.clear) {
        process.stdout.write('\x1b[2J\x1b[3J\x1b[H');
      }
      return;
    }

    let value: string | undefined;
    // The value again, when it may be shown: undefined for one typed at the
    // masked prompt. The reference check below quotes what it finds, so a
    // masked value must not reach it — kept in a variable of its own so that
    // no path leads there, rather than behind a flag.
    let shownValue: string | undefined;
    let stdinGaveUp: string | undefined;
    if (options.prompt) {
      if (!process.stdin.isTTY) {
        printError('--prompt requires an interactive terminal.');
        process.exitCode = 1;
        return;
      }
      if (options.show) {
        value = shownValue = await askConfirmation('Value: ');
      } else {
        value = await askPassword('Value: ');
        const confirm = await askPassword('Confirm: ');
        if (value !== confirm) {
          printError('Values do not match.');
          process.exitCode = 1;
          return;
        }
      }
    } else if (valueArray.length === 0) {
      // Read from stdin when it is not a terminal: a pipe, or a file
      // (`< file`, here-string, heredoc — see readStdin for why that differs).
      if (!process.stdin.isTTY) {
        // A metadata-only call (-a / --confirm / --no-confirm) can do without
        // a value, so it does not wait forever for one: if stdin is open and
        // nothing arrives within the window, apply the flag alone (#225). A
        // call that needs a value keeps waiting for it.
        const metadataOnly = Boolean(options.alias) || options.confirm !== undefined;
        const stdinBytes = metadataOnly ? await readStdinWithin(stdinFirstByteWaitMs()) : await readStdin();
        if (stdinBytes === null) {
          // Worded as what happens next, not as done: the update can still be
          // refused below (no such entry, an unreadable sidecar). Reported
          // inside the instrumented call, so the telemetry row counts it.
          const bin = getBinaryName();
          stdinGaveUp = `No value arrived on stdin within ${stdinFirstByteWaitMs()}ms, so no value is set: continuing with the alias or confirm flag alone. `
            + `To set a value too, pass it as an argument or pipe it; \`${bin} alias set\` and \`${bin} confirm set\` never read stdin.`;
        }
        const stdinValue = (stdinBytes ?? Buffer.alloc(0)).toString('utf8').trimEnd();
        if (stdinValue.length > 0) {
          value = shownValue = stdinValue;
        } else if (!options.alias && options.confirm === undefined) {
          printError('No input received from stdin.');
          process.exitCode = 1;
          return;
        }
        // value stays undefined — intentional for alias-only or confirm-only updates.
        // Non-empty stdin wins over that, for a file as for a pipe: `set k -a x`
        // inside a `while read … done < file` loop takes the rest of the file
        // as k's value. `alias set` / `confirm set` never read stdin.
      } else if (!options.alias && options.confirm === undefined) {
        // Allow no value when -a or --confirm/--no-confirm is provided (metadata-only update)
        printError('Missing value. Provide a value or use --prompt (-p) to enter it interactively.');
        process.exitCode = 1;
        return;
      }
    } else {
      value = shownValue = valueArray.join(' ');
    }
    const resolvedKey = resolveTyped(key, scope, options.exact);
    await withCliInstrumentation(
      { tool: 'reverie_set', key: resolvedKey, rawKey: key, keyResolved: true, scope, writeValue: value, params: { key: resolvedKey, value: value ?? '', ...(options.fold && { fold: true }), ...(options.encrypt && { encrypt: true }) } },
      async () => {
        // #225: stderr, like every other warning, so that `> /dev/null` does
        // not hide the one sign a value was dropped; coded in JSON mode.
        if (stdinGaveUp !== undefined) {
          if (isJsonMode()) addWarning(stdinGaveUp, 'STDIN_SILENT');
          else console.error(`warning: ${stdinGaveUp}`);
        }
        const result = await commands.setEntry(resolvedKey, value, options.force, options.encrypt, options.alias, options.confirm, options.global, options.passwordFile, options.fold);
        // #202: warn about a reference in the value that does not resolve.
        // Not for a value that is encrypted, nor for one typed at the masked
        // prompt (shownValue is undefined then): both are secrets, and the
        // warning would print part of one.
        if (result && shownValue !== undefined && !options.encrypt) {
          commands.warnUnresolvedReferences([[resolvedKey, shownValue]], scope ?? 'project');
        }
        return result;
      }
    );
    if (options.clear) {
      process.stdout.write('\x1b[2J\x1b[3J\x1b[H');
    }
  });

// Get command
reverie
  .command('get [key]')
  .alias('g')
  .description('List keys or retrieve entries (-v for values)')
  .option('-t, --tree', 'Display data in a hierarchical tree structure')
  .option('-p, --plain', 'Output plain text without colors (for scripting)')
  .option('-s, --source', 'Show stored value before interpolation')
  .option('-d, --decrypt', 'Decrypt an encrypted value (prompts for password)')
  .option('--password-file <path>', 'Read decryption password from the first line of a file (chmod 600)')
  .option('-c, --copy', 'Copy value to clipboard')
  .addOption(new Option('-a, --aliases', 'Show aliases only — use `alias list` instead').hideHelp())
  .option('-v, --values', 'Include values in output')
  .option('-k, --depth <n>', 'Limit key depth (e.g. -k 1 for top-level only)', parseInt)
  .option('-j, --json', 'Output as JSON (for scripting)')
  .option('-G, --global', 'Target global data store')
  .option('-A, --all', 'Show entries from all scopes (project + global)')
  .option('--exact', EXACT_HELP)
  .action(async (key: string | undefined, options: { tree?: boolean, plain?: boolean, source?: boolean, decrypt?: boolean, copy?: boolean, aliases?: boolean, values?: boolean, depth?: number, json?: boolean, global?: boolean, all?: boolean, passwordFile?: string, exact?: boolean }) => {
    // #341: --exact says how a name is read, and a listing has none.
    if (options.exact && !key) {
      printError('--exact names an entry by its key: give the key.', 'INVALID_INPUT');
      process.exitCode = 1;
      return;
    }
    if (options.aliases) console.error(color.yellow('Deprecation: use `alias list` instead of `get -a`.'));
    const scope = options.global ? 'global' as const : undefined;
    const resolvedKey = key ? resolveTyped(key, scope, options.exact) : undefined;
    await withCliInstrumentation(
      { tool: 'reverie_get', key: resolvedKey, rawKey: key, scope, params: { key: key ?? '' } },
      () => withPager(() => commands.getEntry(resolvedKey ?? key, { ...options, typedName: key }))
    );
  });

// Run command
reverie
  .command('run <keys...>')
  .alias('r')
  .description('Execute stored command(s) (use : to compose, multiple keys &&-chain)')
  .option('-y, --yes', 'Skip confirmation prompt')
  .option('--dry', 'Print the command without executing')
  .option('-d, --decrypt', 'Decrypt an encrypted command before running')
  .option('--password-file <path>', 'Read decryption password from the first line of a file (chmod 600)')
  .option('-c, --capture', 'Capture output for piping (instead of inheriting stdio)')
  .option('--source', 'Output command to stdout for shell eval (used by shell wrapper)')
  .option('--chain', 'Treat stored value as space-separated key references to resolve and chain')
  .option('-G, --global', 'Target global data store')
  .action(async (keys: string[], options: { yes?: boolean, dry?: boolean, decrypt?: boolean, capture?: boolean, source?: boolean, chain?: boolean, global?: boolean, passwordFile?: string }) => {
    const scope = options.global ? 'global' as const : undefined;
    const resolvedKey = keys[0] ? resolveTypedName(keys[0], scope).key : undefined;
    await withCliInstrumentation(
      { tool: 'reverie_run', key: resolvedKey, rawKey: keys[0], scope, params: { keys } },
      () => commands.runCommand(keys, options)
    );
  });

// Copy command
reverie
  .command('copy <source> <dest>')
  .alias('cp')
  .description('Copy an entry to a new key')
  .option('-f, --force', 'Skip confirmation prompt')
  .option('-G, --global', 'Target global data store')
  .action(async (source: string, dest: string, options: { force?: boolean, global?: boolean }) => {
    const scope = options.global ? 'global' as const : undefined;
    // The lookup's gate names go with its key: what a run by that name asks for (#305 F158).
    const asked = resolveTypedName(source, scope);
    const resolvedSource = asked.key;
    await withCliInstrumentation(
      { tool: 'reverie_copy', key: dest, rawKey: source, scope, copySourceKey: resolvedSource, params: { source: resolvedSource, dest } },
      () => commands.copyEntry(resolvedSource, dest, options.force, options.global, asked.gateNames)
    );
  });

// Find command
reverie
  .command('find <term>')
  .alias('f')
  .description('Find entries by key or value')
  .option('-e, --entries', 'Search only in data entries')
  .option('-a, --aliases', 'Search only in aliases')
  .option('-t, --tree', 'Display results in a hierarchical tree structure')
  .option('-j, --json', 'Output as JSON (for scripting)')
  .option('-x, --regex', 'Treat search term as a regular expression')
  .option('-k, --keys', 'Search keys only (skip value matching)')
  .option('-v, --values', 'Search values only (skip key matching)')
  .option('-G, --global', 'Target global data store')
  .action(async (term: string, options: { entries?: boolean, aliases?: boolean, tree?: boolean, json?: boolean, regex?: boolean, keys?: boolean, values?: boolean, global?: boolean }) => {
    const scope = options.global ? 'global' as const : undefined;
    await withPager(async () => {
      await withCliInstrumentation(
        { tool: 'reverie_find', key: term, scope, params: { query: term } },
        () => commands.searchEntries(term, options)
      );
    });
  });

// Edit command
reverie
  .command('edit <key>')
  .alias('e')
  .description('Open an entry in $EDITOR for editing')
  .option('-d, --decrypt', 'Decrypt an encrypted value before editing')
  .option('--password-file <path>', 'Read decryption password from the first line of a file (chmod 600)')
  .option('-G, --global', 'Target global data store')
  .action(async (key: string, options: { decrypt?: boolean, global?: boolean, passwordFile?: string }) => {
    const scope = options.global ? 'global' as const : undefined;
    const resolvedKey = resolveTyped(key, scope);
    await withCliInstrumentation(
      { tool: 'reverie_set', key: resolvedKey, rawKey: key, keyResolved: true, scope, params: { key: resolvedKey } },
      () => commands.editEntry(resolvedKey, options)
    );
  });

// Rename command
reverie
  .command('rename <old> <new>')
  .alias('rn')
  .description('Rename an entry key or alias')
  .addOption(new Option('-a, --alias', 'Rename an alias instead of an entry key — use `alias rename` instead').hideHelp())
  .option('--set-alias <name>', 'Set an alias on the renamed key')
  .option('-G, --global', 'Target global data store')
  .action(async (oldName: string, newName: string, options: { alias?: boolean, setAlias?: string, global?: boolean }) => {
    if (options.alias) console.error(color.yellow('Deprecation: use `alias rename <old> <new>` instead of `rename -a`.'));
    const scope = options.global ? 'global' as const : undefined;
    const resolvedOld = options.alias ? oldName : resolveTyped(oldName, scope);
    await withCliInstrumentation(
      { tool: 'reverie_rename', key: resolvedOld, rawKey: oldName, keyResolved: !options.alias, scope, params: { oldKey: resolvedOld, newKey: newName } },
      () => options.alias
        ? commands.renameEntry(oldName, newName, true, undefined, options.global)
        : commands.renameEntry(resolvedOld, newName, false, options.setAlias, options.global)
    );
  });

// Remove command
reverie
  .command('remove <key>')
  .alias('rm')
  .description('Remove an entry')
  .addOption(new Option('-a, --alias', 'Remove the alias only (keep the entry) — use `alias remove` instead').hideHelp())
  .option('-f, --force', 'Skip confirmation prompt')
  .option('--exact', EXACT_HELP)
  .option('-G, --global', 'Target global data store')
  .action(async (key: string, options: { alias?: boolean, force?: boolean, global?: boolean, exact?: boolean }) => {
    // #341: --exact names an entry's key, -a an alias: one command cannot mean
    // both, and dropping either flag without a word would remove the other thing.
    if (options.alias && options.exact) {
      printError('--exact names an entry by its key, and -a removes an alias: use one. `alias remove <name>` takes an alias by its exact name.', 'INVALID_INPUT');
      process.exitCode = 1;
      return;
    }
    if (options.alias) console.error(color.yellow('Deprecation: use `alias remove <name>` instead of `remove -a`.'));
    const tool = options.alias ? 'reverie_alias_remove' : 'reverie_remove';
    const scope = options.global ? 'global' as const : undefined;
    const resolvedKey = options.alias ? key : resolveTyped(key, scope, options.exact);
    await withCliInstrumentation(
      { tool, key: resolvedKey, rawKey: key, keyResolved: !options.alias, scope, params: { key: resolvedKey } },
      async () => {
        if (options.alias) {
          const removed = removeAlias(key, scope);
          // #260: the default scope removes the project's alias only.
          const global = globalAliasLeft(key, scope);
          if (!removed) {
            printError(global === undefined ? `Alias ${quotedName(key)} not found.` : globalAliasRemovalMessage(key, global, false, '-G'), 'NOT_FOUND',
              global === undefined ? undefined : { name: key, scope: 'global', target: global });
            return undefined;
          }
          console.log(`Alias '${key}' removed successfully.`);
          if (global !== undefined) printWarning(globalAliasRemovalMessage(key, global, true, '-G'));
          return { alias: key, removed: true };
        }
        return await commands.removeEntry(resolvedKey, options.force, options.global);
      }
    );
  });

// Reply command (#189, forum slice 3)
reverie
  .command('reply <key> [text...]')
  .description('Reply to an entry: an append-only note in its thread. Only handoff notes (context.next_session) load at bootstrap')
  .option('--type <type>', 'note, verified, changed or question', 'note')
  .option('--commit <sha>', 'The commit a verified reply checked')
  .option('-G, --global', 'Reply to an entry in the global store')
  .action(async (key: string, textArray: string[], options: { type?: string, commit?: string, global?: boolean }) => {
    let text = textArray.join(' ');
    if (textArray.length === 0) {
      // As `set`: the text from stdin when it is not a terminal.
      if (process.stdin.isTTY) {
        printError('Missing reply text. Pass it as arguments or pipe it in.', 'INVALID_INPUT');
        process.exitCode = 1;
        return;
      }
      text = (await readStdin()).toString('utf8').trimEnd();
    }
    const scope = options.global ? 'global' as const : undefined;
    const typed = commands.replyKey(key, options.global);
    await withCliInstrumentation(
      { tool: 'reverie_reply', key: typed.key, rawKey: key, keyResolved: true, scope, writeValue: text, params: { key: typed.key, type: options.type, ...(options.commit !== undefined && { commit: options.commit }) } },
      () => commands.replyEntry(typed, text, options)
    );
  });

// Resolve command (#215 step 3, forum slice 7): CLI only, no MCP tool
reverie
  .command('resolve <key>')
  .description('Settle a merge conflict in a store file: show both sides of an entry, keep one (the other becomes a note in its thread), or merge _aliases / _confirm')
  .option('--keep <side>', 'ours or theirs: the side to keep, or the side that wins each alias clash')
  .option('-G, --global', 'Resolve a file in the global store')
  .action(async (key: string, options: { keep?: string, global?: boolean }) => {
    const scope = options.global ? 'global' as const : undefined;
    // Showing both sides writes nothing; keeping one, or merging a sidecar, writes.
    const writes = options.keep !== undefined || key.startsWith('_');
    await withCliInstrumentation(
      { tool: writes ? 'reverie_resolve' : 'reverie_resolve_show', key, rawKey: key, keyResolved: true, scope, params: { key, ...(options.keep !== undefined && { keep: options.keep }) } },
      () => commands.resolveConflict(key, options)
    );
  });

// ── Alias subcommand group ────────────────────────────────────────────

const aliasCommand = reverie
  .command('alias')
  .description('Manage key aliases');

aliasCommand
  .command('set <name> <path>')
  .description('Create an alias for a key')
  .option('-G, --global', 'Target global data store')
  .action(async (name: string, targetPath: string, options: { global?: boolean }) => {
    const scope = options.global ? 'global' as const : undefined;
    await withCliInstrumentation(
      { tool: 'reverie_alias_set', key: name, scope, params: { alias: name, path: targetPath } },
      () => {
        // #305 F7: a name or target no key may have, in one line, as `alias
        // rename` refuses one (#314). setAlias's throw was a stack trace.
        const refusal = aliasSetRefusal(name, targetPath);
        if (refusal !== undefined) {
          printError(refusal.message, refusal.code);
          return undefined;
        }
        setAlias(name, targetPath, scope);
        return { alias: name, target: targetPath };
      }
    );
  });

aliasCommand
  .command('remove <name>')
  .description('Remove an alias')
  .option('-G, --global', 'Target global data store')
  .action(async (name: string, options: { global?: boolean }) => {
    const scope = options.global ? 'global' as const : undefined;
    await withCliInstrumentation(
      { tool: 'reverie_alias_remove', key: name, scope, params: { alias: name } },
      () => {
        const removed = removeAlias(name, scope);
        // #260: the default scope removes the project's alias only.
        const global = globalAliasLeft(name, scope);
        if (!removed) {
          printError(global === undefined ? `Alias ${quotedName(name)} not found.` : globalAliasRemovalMessage(name, global, false, '-G'), 'NOT_FOUND',
            global === undefined ? undefined : { name, scope: 'global', target: global });
          return undefined;
        }
        console.log(`Alias '${name}' removed.`);
        if (global !== undefined) printWarning(globalAliasRemovalMessage(name, global, true, '-G'));
        return { alias: name, removed: true };
      }
    );
  });

aliasCommand
  .command('list')
  .description('List all aliases')
  .option('-G, --global', 'Target global data store')
  .option('-A, --all', 'Show aliases from all scopes')
  .action(async (options: { global?: boolean, all?: boolean }) => {
    const scope = options.global ? 'global' as const : undefined;
    await withCliInstrumentation(
      { tool: 'reverie_alias_list', scope, params: {} },
      () => {
        const aliases = loadAliases(scope);
        if (isJsonMode()) {
          setResult({ aliases });
          return;
        }
        if (Object.keys(aliases).length === 0) {
          console.log('No aliases defined.');
        } else {
          for (const [name, target] of Object.entries(aliases)) {
            // #305 F83: a target holding a control character, spelled `$'…'`.
            console.log(`${color.green(name)} ${color.gray('->')} ${color.yellow(printableName(target))}`);
          }
        }
      }
    );
  });

aliasCommand
  .command('rename <old> <new>')
  .description('Rename an alias')
  .option('-G, --global', 'Target global data store')
  .action(async (oldName: string, newName: string, options: { global?: boolean }) => {
    const scope = options.global ? 'global' as const : undefined;
    await withCliInstrumentation(
      { tool: 'reverie_alias_set', key: oldName, scope, params: { old: oldName, new: newName } },
      () => {
        // #305 L31: decided from the list the rename writes.
        const refusal = renameAliasAnswer(oldName, newName, scope, '-G');
        if (refusal === undefined) {
          console.log(`Alias '${oldName}' renamed to '${newName}'.`);
          return { from: oldName, to: newName };
        }
        printError(refusal.message, refusal.code, refusal.alias);
        return undefined;
      }
    );
  });

// ── Confirm subcommand group ─────────────────────────────────────────

const confirmCommand = reverie
  .command('confirm')
  .description('Manage run confirmation requirements');

confirmCommand
  .command('set <key>')
  .description('Require confirmation before running this key')
  .option('--exact', EXACT_HELP)
  .option('-G, --global', 'Target global data store')
  .action(async (key: string, options: { global?: boolean, exact?: boolean }) => {
    const scope = options.global ? 'global' as const : undefined;
    const resolvedKey = resolveTyped(key, scope, options.exact);
    await withCliInstrumentation(
      { tool: 'reverie_confirm_set', key: resolvedKey, rawKey: key, keyResolved: true, scope, params: { key: resolvedKey } },
      () => {
        // The key has to name an entry, in either store; the flag goes in the
        // list -G selects, unless the entry is stored only in the global
        // store (#256), and under the entry's stored spelling (#255). The
        // same function serves `set <key> --confirm` (#257).
        const flagged = commands.flagEntry(resolvedKey, scope);
        if (!flagged) return undefined;
        console.log(flagged.message);
        if (flagged.warning) printWarning(flagged.warning);
        return flagged.result;
      }
    );
  });

confirmCommand
  .command('remove <key>')
  .description('Remove confirmation requirement')
  .option('--exact', EXACT_HELP)
  .option('-G, --global', 'Target global data store')
  .action(async (key: string, options: { global?: boolean, exact?: boolean }) => {
    const scope = options.global ? 'global' as const : undefined;
    const resolvedKey = resolveTyped(key, scope, options.exact);
    await withCliInstrumentation(
      { tool: 'reverie_confirm_remove', key: resolvedKey, rawKey: key, keyResolved: true, scope, params: { key: resolvedKey } },
      () => {
        const removed = removeConfirm(resolvedKey, scope);
        // Removal is exact, so the key can still be gated: by a flag under
        // another spelling, in the other store's list, or by a list that
        // cannot be read. This used to print "removed" whatever had happened.
        const note = commands.stillGatedNote(resolvedKey, removed);
        if (note && !removed) {
          // Nothing was removed, and the key is (or may be) gated: refused.
          printError(note.message, note.code);
          return undefined;
        }
        if (!removed) {
          // #305 F6: a name that reads as nothing may be an alias in a map
          // that cannot be read, and its target's flag is then still listed:
          // not "no flag". A name that reads as an entry is that entry (L13).
          try {
            if (commands.confirmTargetProblem(resolvedKey, scope, false, true)?.code === 'NOT_FOUND') assertAliasMapsReadable(scope);
          } catch (err) {
            handleError('Failed to remove confirmation:', err);
            return undefined;
          }
        }
        // #305 F83: an alias's target holding a control character, spelled `$'…'`.
        console.log(removed
          ? `Confirmation removed from ${quotedName(resolvedKey)}.`
          : `${quotedName(resolvedKey)} did not require confirmation: no flag is listed for it.`);
        // The flag was removed: the command did what it was asked (#257), and
        // says what still gates the key.
        if (note) printWarning(note.message);
        return { key: resolvedKey, confirm: false, ...(note ? { stillGated: true as const } : {}) };
      }
    );
  });

confirmCommand
  .command('list')
  .description('List keys requiring confirmation')
  .option('-G, --global', 'Target global data store')
  .action(async (options: { global?: boolean }) => {
    const scope = options.global ? 'global' as const : undefined;
    await withCliInstrumentation(
      { tool: 'reverie_confirm_list', scope, params: {} },
      () => {
        const keys = loadConfirmKeys(scope);
        if (isJsonMode()) {
          setResult({ confirmKeys: Object.keys(keys) });
          return;
        }
        if (Object.keys(keys).length === 0) {
          console.log('No keys require confirmation.');
        } else {
          for (const key of Object.keys(keys)) {
            console.log(`  ${color.yellow(key)}`);
          }
        }
      }
    );
  });

// ── Context command ──────────────────────────────────────────────────

reverie
  .command('context')
  .description('Show a compact summary of stored project knowledge')
  .option('-t, --tier <tier>', 'Context tier: essential, standard, full', 'standard')
  .option('-G, --global', 'Target global data store')
  .option('-p, --plain', 'Output plain text without colors')
  .option('-j, --json', 'Output as JSON')
  .option('--size-only', 'Report per-namespace entry/byte counts and the budget instead of content')
  .action(async (options: { tier?: string, global?: boolean, plain?: boolean, json?: boolean, sizeOnly?: boolean }) => {
    const scope = options.global ? 'global' as const : undefined;
    await withPager(() => withCliInstrumentation(
      { tool: 'reverie_context', scope, params: { tier: options.tier, sizeOnly: options.sizeOnly } },
      () => commands.showContext(options)
    ));
  });

// ── Info command (top-level) ─────────────────────────────────────────

reverie
  .command('info')
  .description('Show version, stats, and storage paths')
  .action(() => {
    commands.showInfo();
  });

// ── Manifest command (top-level) — agent discovery (#117 WS2) ────────

reverie
  .command('manifest')
  .description('Output the command/flag tree + MCP↔CLI map (the tools/list analog; use --json)')
  .action(() => {
    commands.showManifest(reverie);
  });

// ── Search (hidden alias for find) ───────────────────────────────────

async function handleSearch(term: string, options: { entries?: boolean, aliases?: boolean, tree?: boolean, json?: boolean, regex?: boolean, keys?: boolean, values?: boolean, global?: boolean }): Promise<void> {
  const scope = options.global ? 'global' as const : undefined;
  await withCliInstrumentation(
    { tool: 'reverie_find', key: term, scope, params: { query: term } },
    () => commands.searchEntries(term, options)
  );
}

reverie
  .command('search <term>', { hidden: true })
  .description('Find entries by key or value (alias for find)')
  .option('-e, --entries', 'Search only in data entries')
  .option('-a, --aliases', 'Search only in aliases')
  .option('-t, --tree', 'Display results in a hierarchical tree structure')
  .option('-j, --json', 'Output as JSON (for scripting)')
  .option('-x, --regex', 'Treat search term as a regular expression')
  .option('-k, --keys', 'Search keys only (skip value matching)')
  .option('-v, --values', 'Search values only (skip key matching)')
  .option('-G, --global', 'Target global data store')
  .action(async (term: string, options: { entries?: boolean, aliases?: boolean, tree?: boolean, json?: boolean, regex?: boolean, keys?: boolean, values?: boolean, global?: boolean }) => {
    await withPager(() => handleSearch(term, options));
  });

// Stale entries command
reverie
  .command('stale [days]')
  .description('Show entries not updated in N days (default: 30)')
  .option('-j, --json', 'Output as JSON')
  .option('-G, --global', 'Target global data store')
  .action(async (days: string | undefined, options: { json?: boolean, global?: boolean }) => {
    const scope = options.global ? 'global' as const : undefined;
    await withCliInstrumentation(
      { tool: 'reverie_stale', scope, params: { days: days ?? '30' } },
      async () => {
        const { loadMeta, loadMetaMerged } = await import('./store');
        const { getEntriesFlat } = await import('./storage');
        const threshold = parseInt(days ?? '30', 10);
        if (isNaN(threshold) || threshold < 0) {
          if (isJsonMode()) {
            printError('days must be a non-negative integer.', 'INVALID_INPUT');
          } else {
            recordErrorCode('INVALID_INPUT');
            console.error(color.red('Error: days must be a non-negative integer.'));
            process.exitCode = 1;
          }
          return;
        }
        const meta = scope ? loadMeta(scope) : loadMetaMerged();
        const flat = getEntriesFlat(scope);
        const cutoff = Date.now() - threshold * 86400000;
        const stale: { key: string; age: number; lastUpdated: number | undefined }[] = [];
        for (const key of Object.keys(flat)) {
          const ts = meta[key];
          if (ts === undefined || ts < cutoff) {
            stale.push({ key, age: ts ? Math.floor((Date.now() - ts) / 86400000) : -1, lastUpdated: ts });
          }
        }
        // #227: the threads due for a fold, whatever their posts' age.
        const { dueThreads, dueHeading, dueSummary, dueStoreMark, dueFoldHint } = await import('./compaction');
        const due = dueThreads(scope, flat);
        if (isJsonMode()) {
          setResult({
            thresholdDays: threshold,
            stale,
            ...(due.length > 0 && {
              due: due.map(d => ({ key: d.key, store: d.store, replies: d.replies, changed: d.changed, last: new Date(d.last.created).toISOString(), by: d.last.by })),
            }),
          });
          return;
        }
        if (stale.length === 0) {
          console.log(color.green(`No entries older than ${threshold} days.`));
        } else {
          // Sort: untracked first (most suspect), then oldest-first
          stale.sort((a, b) => (a.lastUpdated ?? 0) - (b.lastUpdated ?? 0));
          console.log(color.bold(`\n${stale.length} ${stale.length === 1 ? 'entry' : 'entries'} not updated in ${threshold}+ days:\n`));
          for (const { key, age } of stale) {
            const ageStr = age < 0 ? 'untracked' : `${age}d ago`;
            const ageColor = age < 0 ? color.gray : age > 90 ? color.red : color.yellow;
            console.log(`  ${color.white(spelledName(key).padEnd(40))} ${ageColor(ageStr)}`);
          }
          console.log('');
        }
        if (due.length > 0) {
          console.log(color.bold(`${stale.length === 0 ? '\n' : ''}${dueHeading(due.length)}\n`));
          for (const d of due) console.log(`  ${color.white(spelledName(d.key).padEnd(40))} ${color.yellow(dueSummary(d))}${dueStoreMark(d, due)}`);
          console.log(`\n  ${dueFoldHint(due, 'cli')}\n`);
        }
      }
    );
  });

// Lint command
reverie
  .command('lint')
  .description('Check entries against the recommended namespace schema')
  .option('-j, --json', 'Output as JSON')
  .option('--seed-quality', 'Flag entries with low activation-per-byte (soft warnings)')
  .option('-G, --global', 'Target global data store')
  .action(async (options: { json?: boolean, global?: boolean, seedQuality?: boolean }) => {
    await withCliInstrumentation(
      { tool: 'reverie_lint', scope: options.global ? 'global' : undefined, params: {} },
      () => commands.lintEntries(options)
    );
  });

// Topology command
reverie
  .command('topology')
  .description('Co-occurrence analysis on the audit log — which entries get read together')
  .option('-p, --period <period>', 'Time period: 7d, 30d, 90d, all', '30d')
  .option('-n, --limit <n>', 'Max pairs to show (default: 20)', parseInt)
  .option('-m, --min-sessions <n>', 'Only show pairs co-occurring in at least N sessions (default: 1)', parseInt)
  .option('--dot', 'Emit graphviz DOT for visualization (pipe to `dot -Tsvg`)')
  .option('-j, --json', 'Output as JSON')
  .action(async (options: { period?: string, limit?: number, minSessions?: number, dot?: boolean, json?: boolean }) => {
    await withCliInstrumentation(
      { tool: 'reverie_topology', params: { period: options.period } },
      () => commands.showTopology(options)
    );
  });

// Configuration commands
const configCommand = reverie
  .command('config')
  .description('Manage configuration settings')
  .action(async () => {
    await withPager(() => { commands.handleConfig(); });
  });

configCommand
  .command('set <key> <value>')
  .description('Set a configuration value')
  .action(async (key: string, value: string) => {
    await withCliInstrumentation(
      { tool: 'reverie_config_set', key, scope: 'global', writeValue: value, params: { key, value } },
      () => commands.configSet(key, value)
    );
  });

configCommand
  .command('get [key]')
  .description('Get configuration values')
  .action(async (key?: string) => {
    await withCliInstrumentation(
      { tool: 'reverie_config_get', key, scope: 'global', params: { key } },
      () => commands.handleConfig(key)
    );
  });

configCommand
  .command('unset <key>')
  .description('Return a configuration value to its default')
  .action(async (key: string) => {
    await withCliInstrumentation(
      { tool: 'reverie_config_unset', key, scope: 'global', params: { key } },
      () => commands.configUnset(key)
    );
  });

// Config subcommands: info, examples, completions
configCommand
  .command('info')
  .description('Show version, stats, and storage info')
  .action(() => {
    commands.showInfo();
  });

configCommand
  .command('examples')
  .description('Show usage examples')
  .action(() => {
    if (isJsonMode()) {
      setResult({ hint: `Usage examples are human-formatted. Run \`${getBinaryName()} manifest --json\` for the machine-readable command surface, or \`${getBinaryName()} config llm-instructions --surface cli --json\` for agent guidance.` });
      return;
    }
    void withPager(() => showExamples());
  });

configCommand
  .command('llm-instructions')
  .description('Show the LLM instructions sent to AI agents (MCP handshake or CLI workflow)')
  .option('--default', 'Show only the built-in defaults (exclude custom additions)')
  .addOption(new Option('--surface <surface>', 'Which surface to show').choices(['mcp', 'cli']).default('mcp'))
  .action(async (options: { default?: boolean, surface?: 'mcp' | 'cli' }) => {
    const surface = options.surface ?? 'mcp';
    const base = surface === 'cli' ? CLI_LLM_INSTRUCTIONS : DEFAULT_LLM_INSTRUCTIONS;
    const text = options.default ? base : getEffectiveInstructions(surface);
    if (isJsonMode()) {
      setResult({ surface, instructions: text });
      return;
    }
    await withPager(() => { process.stdout.write(text + '\n'); });
  });

const completionsCommand = configCommand
  .command('completions')
  .description('Generate shell completion scripts')
  .helpCommand(false);

completionsCommand
  .command('bash')
  .description('Output Bash completion script')
  .action(() => {
    if (isJsonMode()) { setResult({ shell: 'bash', script: generateBashScript() }); return; }
    process.stdout.write(generateBashScript());
  });

completionsCommand
  .command('zsh')
  .description('Output Zsh completion script')
  .action(() => {
    if (isJsonMode()) { setResult({ shell: 'zsh', script: generateZshScript() }); return; }
    process.stdout.write(generateZshScript());
  });

completionsCommand
  .command('install')
  .description('Auto-detect shell and install completions')
  .action(() => {
    if (isJsonMode()) {
      // Interactive setup that writes shell rc files and prints progress; not a
      // machine surface. Refuse rather than pollute the envelope's stdout.
      printError('completions install is interactive; run it without --json.', 'INVALID_INPUT');
      return;
    }
    installCompletions();
  });

// Data management command group
const dataCommand = reverie
  .command('data')
  .description('Manage stored data (export, import, reset)');

dataCommand
  .command('export <type>')
  .description('Export data or aliases to a file')
  .option('-o, --output <file>', 'Output file path')
  .option('--pretty', 'Pretty-print the output')
  .option('--include-encrypted', 'Emit real ciphertext for encrypted values instead of the [encrypted] placeholder. Produces a file suitable for backup/restore; the output contains sensitive material.')
  .option('--split', 'For `export all`: write per-section files (entries/aliases/confirm) instead of a single wrapped file. Default is one file that `import all` can consume directly.')
  .option('-G, --global', 'Export from global data store only')
  .option('-P, --project', 'Export from project data store only')
  .action(async (type: string, options: { format?: string, output?: string, pretty?: boolean, includeEncrypted?: boolean, split?: boolean, global?: boolean, project?: boolean }) => {
    const scope = options.global ? 'global' as const : options.project ? 'project' as const : undefined;
    await withCliInstrumentation(
      { tool: 'reverie_export', scope, params: { type } },
      () => withPager(() => commands.exportData(type, options))
    );
  });

dataCommand
  .command('import <type> <file>')
  .description('Import data or aliases from a file')
  .option('-m, --merge', 'Merge with existing data instead of replacing')
  .option('-f, --force', 'Skip confirmation prompt')
  .option('-p, --preview', 'Preview changes without modifying data')
  .option('-G, --global', 'Import into global data store')
  .option('-P, --project', 'Import into project data store')
  .action(async (type: string, file: string, options: { format?: string, merge?: boolean, force?: boolean, preview?: boolean, global?: boolean, project?: boolean }) => {
    const scope = options.global ? 'global' as const : options.project ? 'project' as const : undefined;
    await withCliInstrumentation(
      { tool: 'reverie_import', scope, params: { type, file } },
      () => commands.importData(type, file, options)
    );
  });

dataCommand
  .command('reset <type>')
  .description('Reset data or aliases to empty state')
  .option('-f, --force', 'Skip confirmation prompt')
  .option('-G, --global', 'Reset global data store only')
  .option('-P, --project', 'Reset project data store only')
  .action(async (type: string, options: { force?: boolean, global?: boolean, project?: boolean }) => {
    const scope = options.global ? 'global' as const : options.project ? 'project' as const : undefined;
    await withCliInstrumentation(
      { tool: 'reverie_reset', scope, params: { type } },
      () => commands.resetData(type, options)
    );
  });

dataCommand
  .command('projectfile', { hidden: true })
  .description('Create or remove a project-scoped .reverie/ directory')
  .option('--remove', 'Remove the project file')
  .action((options: { remove?: boolean }) => {
    console.error(color.yellow('Deprecation: use `init` instead of `data projectfile`.'));
    commands.handleProjectFile(options);
  });

// Init command: create/remove project-scoped data file
reverie
  .command('init')
  .description('Initialize project with .reverie/ directory, codebase scan, and CLAUDE.md')
  .option('--remove', 'Remove the project file')
  .option('--scaffold', 'Auto-populate from project files (kept for backward compat)')
  .option('--no-scan', 'Skip codebase analysis')
  .option('--no-claude', 'Skip CLAUDE.md generation')
  .option('--no-agents', 'Skip AGENTS.md generation')
  .option('--force', 'Overwrite existing CLAUDE.md / AGENTS.md')
  .option('--dry-run', 'Preview without writing')
  .action(async (options: { remove?: boolean; scaffold?: boolean; scan?: boolean; claude?: boolean; agents?: boolean; force?: boolean; dryRun?: boolean }) => {
    if (options.scaffold) console.error(color.yellow('Deprecation: --scaffold is now a no-op. Scanning is the default. Use --no-scan to skip.'));
    await withCliInstrumentation(
      { tool: 'reverie_init', scope: 'project', params: {} },
      () => commands.handleProjectFile(options)
    );
  });

// Stats command: telemetry and usage trends
reverie
  .command('stats')
  .description('View usage telemetry and effectiveness trends')
  .option('-p, --period <period>', 'Time period: 7d, 30d, 90d, all', '30d')
  .option('-D, --detailed', 'Include namespace activity, project breakdown, and top tools')
  .option('-j, --json', 'Output raw JSON')
  .option('--include-test', 'Include RVR_TEST-tagged rows (excluded by default)')
  .action(async (options: { period: string; detailed?: boolean; json?: boolean; includeTest?: boolean }) => {
    await withCliInstrumentation(
      { tool: 'reverie_stats', params: { period: options.period, detailed: options.detailed, includeTest: options.includeTest } },
      async () => {
        const { computeStats } = await import('./utils/telemetry');
        const { parsePeriodDays } = await import('./utils');
        const stats = computeStats(parsePeriodDays(options.period), Boolean(options.includeTest));

        if (isJsonMode()) {
          setResult(stats);
          return;
        }

        if (stats.totalCalls === 0) {
          console.log(color.gray('No telemetry data yet. Usage is tracked automatically via CLI and MCP.'));
          return;
        }

        const { formatStatsReport } = await import('./commands/statsReport');
        const lines = formatStatsReport(stats, {
          detailed: Boolean(options.detailed),
          palette: {
            header: color.bold,
            value: color.white,
            dim: color.gray,
            good: color.green,
            warn: color.yellow,
            bad: color.red,
          },
        });
        console.log('');
        for (const line of lines) console.log(line);
        console.log('');
      },
    );
  });

// Audit log command
reverie
  .command('audit [key]')
  .description('View the audit log of data mutations')
  .option('-p, --period <period>', 'Time period: 7d, 30d, 90d, all', '30d')
  .option('-w, --writes', 'Show only write operations')
  .option('--mcp', 'Show only MCP operations')
  .option('--cli', 'Show only CLI operations')
  .option('--project <path>', 'Filter by project directory path')
  .option('--hits', 'Show only reads that returned data')
  .option('--misses', 'Show only reads that found nothing')
  .option('--redundant', 'Show only writes where value didn\'t change')
  .option('-D, --detailed', 'Show per-entry metrics (duration, sizes, hit/miss)')
  .option('-j, --json', 'Output as JSON')
  .option('-n, --limit <n>', 'Max entries to show (default: 50)', parseInt)
  .option('-f, --follow', 'Follow the audit log in real time (with --json: stream NDJSON rows)')
  .option('--include-test', 'Include RVR_TEST-tagged rows (excluded by default)')
  .option('--include-self-ref', 'Include stats/audit self-instrumentation rows (excluded by default)')
  .option('--exclude-session <id>', 'Hide rows from the given session id (watcher self-exclusion)')
  .action(async (key: string | undefined, options: { period: string; writes?: boolean; mcp?: boolean; cli?: boolean; project?: string; hits?: boolean; misses?: boolean; redundant?: boolean; detailed?: boolean; json?: boolean; limit?: number; follow?: boolean; includeTest?: boolean; includeSelfRef?: boolean; excludeSession?: string }) => {
    if (options.follow) {
      // #135 watch mode. In JSON mode this streams raw NDJSON rows (one
      // AuditEntry per line, no envelope) — the single-envelope contract
      // (#117 WS1) applies to single-shot commands, not unbounded streams.
      // The wrapper can't enclose an unbounded stream (its logging finally
      // would never run), but the invocation must still reach the record
      // (#134) — log it fire-and-forget at stream start. success:true means
      // "stream started"; the exit (SIGINT) has no outcome to record.
      const { logToolCall } = await import('./utils/telemetry');
      const { logAudit } = await import('./utils/audit');
      void logToolCall('reverie_audit', key, 'cli', undefined, { selfRef: true });
      void logAudit({ src: 'cli', tool: 'reverie_audit', op: 'meta', key, success: true, selfRef: true });
      const { followAuditLog } = await import('./commands/audit');
      await followAuditLog(key, options);
    } else {
      const { showAuditLog } = await import('./commands/audit');
      // Instrumented with selfRef:true (#134). --follow above logs its own
      // row at stream start instead: it streams until SIGINT, so the
      // wrapper's logging finally would never run and stdout would stay
      // monkey-patched for the process lifetime.
      await withCliInstrumentation(
        { tool: 'reverie_audit', key, params: { period: options.period, writes: options.writes, limit: options.limit, includeTest: options.includeTest } },
        () => withPager(() => showAuditLog(key, options)),
      );
    }
  });

// MCP server subcommand: allows binary/Homebrew installs to run the MCP server
reverie
  .command('mcp-server')
  .description('Start the MCP (Model Context Protocol) server over stdio')
  .option('--cwd <dir>', 'Set working directory (enables project-scoped data detection)')
  .option('--agent <name>', 'Agent identity for audit logging')
  .action(async (options: { cwd?: string; agent?: string }) => {
    if (options.agent) {
      process.env.RVR_AGENT_NAME = options.agent;
    }
    const projectDir = process.env.RVR_PROJECT_DIR ?? options.cwd;
    if (projectDir) {
      process.chdir(projectDir);
    }
    const { startMcpServer } = await import('./mcp-server');
    await startMcpServer();
  });

// First-run: welcome message + optional completions install
async function handleFirstRun(): Promise<void> {
  if (fs.existsSync(getDataDirectory())) return;

  // Skip the banner for `mcp-server` — its stdout is JSON-RPC framing,
  // and a chatty stderr write is fine (clients log it but don't parse it).
  // And the install prompt for `run --source`: the shell wrapper evals its
  // stdout (#281).
  const isMcpServer = process.argv.includes('mcp-server');
  const isSource = process.argv.includes('--source');
  const bin = getBinaryName();
  process.stderr.write(`\nWelcome to Reverie! Run \`${bin} config examples\` to see usage patterns.\n`);

  if (isMcpServer || isSource || !process.stdin.isTTY) {
    process.stderr.write('\n');
    return;
  }

  const shell = process.env.SHELL ?? '';
  if (!shell.endsWith('/zsh') && !shell.endsWith('/bash')) {
    console.log();
    return;
  }

  console.log();
  const answer = await askConfirmation('Install shell completions and wrapper? [Y/n] ');
  if (answer.toLowerCase() !== 'n') {
    installCompletions();
  } else {
    console.log(`Skipped. Run \`${bin} config completions install\` later to set up.`);
  }
  console.log();
}

void (async () => {
  await handleFirstRun();

  // Show rich help for: rvr, rvr --help, rvr -h, rvr help (with optional --debug)
  const userArgs = process.argv.slice(2).filter(a => a !== '--debug');
  const isRootHelp = userArgs.length === 0 ||
    (userArgs.length === 1 && ['--help', '-h', 'help'].includes(userArgs[0]));

  if (isRootHelp) {
    if (process.argv.includes('--debug')) process.env.DEBUG = 'true';
    void withPager(() => showHelp());
  } else {
    // Fix nested subcommand --help routing (Commander v13 can't route --help
    // for nested subcommands when required positional args are missing)
    // #305 F119: after `--` a word is a name, so an alias named `-h` can be removed.
    const dashes = userArgs.indexOf('--');
    const optionArgs = dashes === -1 ? userArgs : userArgs.slice(0, dashes);
    if (optionArgs.includes('--help') || optionArgs.includes('-h')) {
      const helpFreeArgs = optionArgs.filter(a => a !== '--help' && a !== '-h');
      if (helpFreeArgs.length >= 2) {
        const parentCmd = reverie.commands.find(c => c.name() === helpFreeArgs[0]);
        if (parentCmd) {
          const subCmd = parentCmd.commands.find(c => c.name() === helpFreeArgs[1]);
          if (subCmd) {
            subCmd.help();
          }
        }
      }
    }
    // parseAsync (not parse) so async actions complete before the finalize
    // below — the instrumented wrapper emits the envelope for data commands;
    // this fallback covers the few non-instrumented commands (info, manifest,
    // etc.) so JSON mode always produces exactly one envelope.
    try {
      await reverie.parseAsync(process.argv);
    } catch (err) {
      // #305 F5: a throw before the instrumented call was reached (a name
      // looked up on a store that cannot be listed), or in a command that
      // has none (info). JSON mode still answers one envelope, with the code
      // the wrapper gives such a throw. Text mode keeps the stack trace.
      //
      // #305 F129: but not for a global store that cannot be opened. Every
      // command that reaches the store meets that refusal, most of them
      // here (a typed name is looked up among the global aliases first), and
      // its message is what the user has to act on: one line, as the wrapper
      // prints it.
      if (err instanceof LegacyMigrationRefusal && !alreadyEmitted()) printError(err.message, 'IO');
      else if (!isJsonMode() || alreadyEmitted()) throw err;
      else failJson(thrownErrorCode(err), err instanceof Error ? err.message : String(err));
    }
    if (isJsonMode() && !alreadyEmitted()) {
      emitEnvelope();
    }
  }
})();
