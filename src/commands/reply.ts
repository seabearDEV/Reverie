/**
 * `rvr reply <key> [text...]` (#189, forum slice 3): one reply to an entry's
 * thread. The decisions are reply.ts's, shared with `reverie_reply`; this is
 * the CLI's wording.
 */
import { replyTo, ReplyRefusal, type ReplyOutcome } from '../reply';
import { resolveTypedName } from '../alias';
import { printError, printSuccess } from './helpers';
import { handleError } from '../storage';
import { isJsonMode, addWarning } from '../utils/output';
import { markValueStored } from '../utils/writeAmp';
import { debug } from '../utils/debug';

export interface ReplyOptions {
  type?: string | undefined;
  commit?: string | undefined;
  global?: boolean | undefined;
}

/** The typed name as an entry key: through the aliases, as `set` resolves it (-G: the global map only, #284). */
export function replyKey(name: string, global: boolean | undefined): string {
  return resolveTypedName(name, global ? 'global' : undefined).key;
}

export function replyEntry(key: string, text: string, options: ReplyOptions = {}): ReplyOutcome | undefined {
  debug('replyEntry called', { key, options });
  const scope = options.global ? 'global' as const : undefined;
  let outcome: ReplyOutcome;
  try {
    outcome = replyTo({ key, text, type: options.type, commit: options.commit }, scope);
  } catch (err) {
    if (err instanceof ReplyRefusal) {
      printError(err.message, err.code);
      process.exitCode = 1;
      return undefined;
    }
    // A project that cannot be resolved, an unusable `_replies`, a write the
    // filesystem refused: one line each, through the usual rendering.
    handleError('Failed to write reply:', err);
    return undefined;
  }
  // Counted by the write-amp guard as a write to the entry (#189).
  markValueStored();
  if (outcome.warning !== undefined) {
    // stderr, as every warning a write gives, so `> /dev/null` does not hide it.
    if (isJsonMode()) addWarning(outcome.warning, 'COMMITTER_UNKNOWN');
    else console.error(`warning: ${outcome.warning}`);
  }
  printSuccess(`Reply added to '${outcome.key}' in the ${outcome.store} store (${outcome.type}, by ${outcome.by}).`);
  return outcome;
}
