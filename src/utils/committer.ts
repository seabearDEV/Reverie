/**
 * Who a reply is from (#189, design docs/design-189-forum-threads.md, O1).
 *
 * A reply's identity is the committer, not the agent: the agent name says
 * which harness wrote, so two people on Claude Code report the same one. The
 * store is committed and shared, so a raw email would be published with it.
 * A reply carries a handle instead: a short name taken from the identity,
 * then 4 hex of the identity's hash, `kory-3fa2`. The hash keeps two people
 * with the same short name apart; 16 bits of it say nothing about the address.
 *
 * Resolved at write time only, in this order: RVR_COMMITTER, git's
 * `user.email` for the store's repository, the configured value (the caller
 * passes it), then `unknown` with a warning. `unknown` carries no hash, so no
 * real identity produces it, and a writer whose identity is unknown is never
 * treated as the same writer as anyone (the handoff's note retirement, #215).
 */
import { spawnSync } from 'child_process';
import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { GIT_SAFE_CONFIG, gitSafeEnv, headOnTheWayUp } from './gitSafety';

/** The handle of a writer whose identity could not be resolved. */
export const UNKNOWN_COMMITTER = 'unknown';

/** Longest short name kept before the hash: a handle is part of every reply filename. */
const HANDLE_NAME_MAX = 16;

/** A handle as it appears in a reply filename: `<name>-<4 hex>`, or `unknown`. */
export const COMMITTER_HANDLE_RE = new RegExp(`^(?:[a-z0-9]{1,${HANDLE_NAME_MAX}}-[0-9a-f]{4}|${UNKNOWN_COMMITTER})$`);

/** Short name for an identity with no letters or digits in its local part. */
const FALLBACK_NAME = 'user';

/**
 * The handle for an identity: an email, or any other string RVR_COMMITTER
 * or the configuration names.
 *
 * - The identity is put in Unicode NFC, trimmed and lower-cased (an
 *   address's case carries no meaning), and that string is what is hashed:
 *   SHA-256, first 4 hex.
 * - The short name is the part before the last `@` (all of it when there is
 *   none), kept to `[a-z0-9]` — dots, plus signs and other letters dropped —
 *   and cut at 16 characters. A GitHub noreply address, `12345+name@users.
 *   noreply.github.com`, gives `name`. Nothing left gives `user`.
 */
export function committerHandle(identity: string): string {
  const normalized = identity.normalize('NFC').trim().toLowerCase();
  const hash = crypto.createHash('sha256').update(normalized, 'utf8').digest('hex').slice(0, 4);
  const at = normalized.lastIndexOf('@');
  let local = at === -1 ? normalized : normalized.slice(0, at);
  const domain = at === -1 ? '' : normalized.slice(at + 1);
  if (domain === 'users.noreply.github.com') local = local.replace(/^\d+\+/, '');
  const name = local.replace(/[^a-z0-9]/g, '').slice(0, HANDLE_NAME_MAX) || FALLBACK_NAME;
  return `${name}-${hash}`;
}

export type CommitterSource = 'env' | 'git' | 'config' | 'unknown';

export interface Committer {
  handle: string;
  source: CommitterSource;
  /** Set when the identity is unknown: for the caller to show. */
  warning?: string;
}

export interface ResolveCommitterOptions {
  /** The store the reply goes to: git is asked about the repository holding it. */
  dir?: string | undefined;
  /** Where RVR_COMMITTER is read. git always runs in the process's own environment. */
  env?: NodeJS.ProcessEnv;
  /** The configured identity, if any. */
  configured?: string | undefined;
  /** Reads git's user.email for `dir`. Injected by tests; the default starts git. */
  readGitEmail?: (dir: string) => string | undefined;
}

export const UNKNOWN_COMMITTER_WARNING = 'Could not tell who is writing: set RVR_COMMITTER, git\'s user.email for this repository, '
  + 'or the committer setting (`config set committer <email or name>`). The reply is attributed to "unknown".';

/** The committer for a write: the first source that names one, else `unknown` with a warning. */
export function resolveCommitter(opts: ResolveCommitterOptions = {}): Committer {
  const env = opts.env ?? process.env;
  const fromEnv = env.RVR_COMMITTER?.trim();
  if (fromEnv) return { handle: committerHandle(fromEnv), source: 'env' };
  if (opts.dir !== undefined) {
    const fromGit = (opts.readGitEmail ?? gitUserEmail)(opts.dir)?.trim();
    if (fromGit) return { handle: committerHandle(fromGit), source: 'git' };
  }
  const configured = opts.configured?.trim();
  if (configured) return { handle: committerHandle(configured), source: 'config' };
  return { handle: UNKNOWN_COMMITTER, source: 'unknown', warning: UNKNOWN_COMMITTER_WARNING };
}

// ── git ────────────────────────────────────────────────────────────────
// The posture of trackedKeys.ts (#305 L44), whose helpers are copied here
// rather than exported from there: ask the filesystem for a work tree before
// starting git, start git from the home directory, point it at the store
// with -C, no shell, a timeout, and gitSafety.ts's options (#305 L68).

/** How long a write waits on git before going on without it. */
const GIT_TIMEOUT_MS = 2000;

/** Set once git could not be started or did not answer in time: this process asks it no more. */
let gitUnavailable = false;

/** For tests: forget that git was unavailable. */
export function resetGitAvailability(): void {
  gitUnavailable = false;
}

/**
 * Whether `dir` is inside a git work tree as far as the filesystem says (a
 * `.git` in it or above it, or GIT_DIR set). A store outside a repository
 * never starts git, so a machine whose `git` is only an installer stub is
 * not prompted by it. Walked up as written and with symbolic links resolved,
 * so a store reached through a link into a repository is in it (#305 F50).
 * Copied from trackedKeys.ts.
 */
function inGitWorkTree(dir: string): boolean {
  if (process.env.GIT_DIR) return true;
  let real: string | undefined;
  try { real = fs.realpathSync(dir); } catch { /* not there: as written only */ }
  return hasGitAbove(path.resolve(dir)) || (real !== undefined && hasGitAbove(real));
}

function hasGitAbove(start: string): boolean {
  for (let d = start; ; d = path.dirname(d)) {
    if (fs.existsSync(path.join(d, '.git'))) return true;
    if (path.dirname(d) === d) return false;
  }
}

/** Where git is started from: home, or the root of the store's filesystem. Copied from trackedKeys.ts. */
function spawnDir(dir: string): string {
  const home = os.homedir();
  if (home && fs.existsSync(home)) return home;
  return path.parse(path.resolve(dir)).root;
}

/**
 * git's `user.email` as seen from `dir`: the repository's own setting, else
 * the user's or the system's. Undefined outside a work tree, when it is not
 * set (git exits 1), or when git cannot be started or does not answer. Not
 * asked with a `HEAD` on the way up from the store (#305 F153): a git that
 * does not know `safe.bareRepository` would read another config's.
 */
export function gitUserEmail(dir: string): string | undefined {
  if (gitUnavailable || !inGitWorkTree(dir) || headOnTheWayUp(dir)) return undefined;
  let r: ReturnType<typeof spawnSync>;
  try {
    r = spawnSync('git', ['-C', path.resolve(dir), ...GIT_SAFE_CONFIG, 'config', '--get', 'user.email'], {
      cwd: spawnDir(dir),
      // Bun gives a child the environment the process started with unless
      // one is passed; pass the current one, as the RVR_* reads above see
      // it, with gitSafety.ts's (#305 L68).
      env: gitSafeEnv(process.env),
      timeout: GIT_TIMEOUT_MS,
      stdio: ['ignore', 'pipe', 'ignore'],
      windowsHide: true,
    });
  } catch {
    gitUnavailable = true;
    return undefined;
  }
  if (r.error) {
    gitUnavailable = true;
    return undefined;
  }
  if (r.status !== 0 || !r.stdout) return undefined;   // 1: not set
  return r.stdout.toString('utf8').trim() || undefined;
}
