import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import { getConfigFilePath, ensureDataDirectoryExists } from './utils/paths';
import { atomicWriteFileSync } from './utils/atomicWrite';
import { withFileLock, STORE_LOCK_WAIT_MS } from './utils/fileLock';
import { debug } from './utils/debug';
import { getBinaryName } from './utils/binaryName';
import { DEFAULT_BOOTSTRAP_GIST_CHARS } from './utils/contextBudget';
import { printableName, quotedName } from './utils/keyCollision';

// Define the type for configuration
interface Config {
  colors: boolean;
  theme: string;
  max_backups: number;
  import_max_bytes: number;
  bootstrap_max_response_bytes: number;
  bootstrap_gist_chars: number;
  /** #189: who replies are from when neither RVR_COMMITTER nor git's user.email names anyone. Empty: not set. */
  committer: string;
}

const VALID_THEMES = ['default', 'dark', 'light'] as const;
export const VALID_CONFIG_KEYS = ['colors', 'theme', 'max_backups', 'import_max_bytes', 'bootstrap_max_response_bytes', 'bootstrap_gist_chars', 'committer'] as const;

/** Longest identity `committer` takes: an email address is at most 254. */
const COMMITTER_MAX_CHARS = 254;

// 50 MB — a generous ceiling for any realistic Reverie store. Real stores
// are KB-scale; this catches pathological inputs (misplaced heap dump,
// adversarial payload) before they OOM the process.
const DEFAULT_IMPORT_MAX_BYTES = 50 * 1024 * 1024;

// 28 KB — reverie_context payload cap before demotion/shedding kicks in
// (#100, #212). Sized to the delivery channel, not the model: Claude Code's
// Bash tool inlines at most 30,000 characters of output (bashOutputMaxChars
// default) and saves anything larger to a file the model sees as a 2 KB
// preview — a bootstrap over that limit is persisted, not read. Bytes ≥
// chars, so 28 KB stays under the limit with headroom for the overhead
// estimate's slack. Token cost depends on content density: ~2.35 chars per
// token measured on an identifier-heavy store, ~4 on prose, so 28 KB ≈
// 7–12k tokens. The MCP persistence threshold is bracketed (19–50 KB), not
// measured; lower again if it lands under this. tier:"full" bypasses the
// cap; users opted in.
export const DEFAULT_BOOTSTRAP_MAX_RESPONSE_BYTES = 28 * 1024;

// Index-line gist length (#188): characters of an entry's first line shown
// on the bootstrap front page before the "… [+N]" marker. The default lives
// in contextBudget.ts next to the gist function; re-exported for config
// consumers.
export { DEFAULT_BOOTSTRAP_GIST_CHARS };

// Default configuration
const defaultConfig: Config = {
  colors: true,
  theme: 'default',
  max_backups: 10,
  import_max_bytes: DEFAULT_IMPORT_MAX_BYTES,
  bootstrap_max_response_bytes: DEFAULT_BOOTSTRAP_MAX_RESPONSE_BYTES,
  bootstrap_gist_chars: DEFAULT_BOOTSTRAP_GIST_CHARS,
  committer: '',
};

// config.json holds only the settings the user changed (#213); every other
// setting is its current default, so a changed default reaches every install.
// CONFIG_FORMAT_KEY marks a file written that way; every write carries it. It
// is not a setting: loadConfig() never returns it. Whether this install has
// migrated is recorded beside the file (MIGRATION_RECORD_FILE, below).
export const CONFIG_FORMAT_KEY = '_format';
const SPARSE_FORMAT = 2;

// Every default a version before #213 wrote to config.json. Until #213 first
// run wrote the whole default config and every `config set` wrote the whole
// object back, so a file without the marker cannot tell a value the user
// chose from a default that was current when it was written. A read drops a
// stored value listed here in memory, unless the migration record (below)
// lists its key, and the next write persists that. The list is closed: from #213
// on every write carries the marker and stores no default, so a later
// default change needs no entry. Literals, so that change cannot alter it.
export const SHIPPED_DEFAULTS: Readonly<Record<string, readonly unknown[]>> = {
  colors: [true],
  theme: ['default'],
  max_backups: [10],
  import_max_bytes: [50 * 1024 * 1024],
  bootstrap_max_response_bytes: [50 * 1024, 38 * 1024, 28 * 1024],
  bootstrap_gist_chars: [160],
  // Written only by the initial codexCLI commit (90394ed); 0.1.0 lists the
  // SQLite backend as removed. Not a setting any more, so dropping it is free.
  backend: ['json'],
};

type RawConfig = Record<string, unknown>;

/** config.json parses, but not to an object. (Invalid JSON throws SyntaxError.) */
class MalformedConfigError extends Error {}

function isUnparseable(err: unknown): boolean {
  return err instanceof SyntaxError || err instanceof MalformedConfigError;
}

function describeUnparseable(err: unknown): string {
  return err instanceof MalformedConfigError ? 'does not hold a JSON object' : 'is not valid JSON';
}

/**
 * config.json does not parse. A write would replace every setting it holds,
 * so set and unset refuse (#213) and leave the file as it is.
 */
class ConfigUnreadableError extends Error {
  constructor(configPath: string, cause: unknown) {
    super(`${configPath} ${describeUnparseable(cause)}, so nothing was written. Fix or remove the file, then retry.`, { cause });
    this.name = 'ConfigUnreadableError';
  }
}

function isEnoent(err: unknown): boolean {
  return !!err && typeof err === 'object' && 'code' in err && err.code === 'ENOENT';
}

/** The file's mtime, or null when it does not exist. */
function configMtime(configPath: string): number | null {
  try {
    return fs.statSync(configPath).mtimeMs;
  } catch (err) {
    if (isEnoent(err)) return null;
    throw err;
  }
}

interface StoredConfig { raw: RawConfig; text: string }

/**
 * config.json as stored, or null when there is none. Throws when it does not hold a JSON object.
 *
 * #305 F129: and when it is a FIFO, a socket or a device. A FIFO's read waits
 * for a writer, so every command hung on one here. It is refused as a
 * directory's read fails: the caller reports it and uses the defaults, and a
 * write refuses. A directory still fails at its read, and a symbolic link is
 * still followed (one to nothing is no file): the data directory is the
 * user's own.
 */
function readStoredConfig(configPath: string): StoredConfig | null {
  let text: string;
  try {
    const st = fs.statSync(configPath);
    if (!st.isFile() && !st.isDirectory()) throw new Error(`Refusing to read a config file that is not a regular file: ${configPath}`);
    text = fs.readFileSync(configPath, 'utf8');
  } catch (err) {
    if (isEnoent(err)) return null;
    throw err;
  }
  const parsed: unknown = JSON.parse(text);
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new MalformedConfigError(`${configPath} does not hold a JSON object`);
  }
  return { raw: parsed as RawConfig, text };
}

/** No marker: written before #213, or rewritten since by a version before it. */
function isLegacyFile(raw: RawConfig): boolean {
  const format = raw[CONFIG_FORMAT_KEY];
  return typeof format !== 'number' || format < SPARSE_FORMAT;
}

/**
 * Drop every stored value a shipped version wrote as its default, except for
 * the keys in `keep`: those this install's last write stored. Returns how
 * many it dropped.
 */
function dropShippedDefaults(raw: RawConfig, keep: ReadonlySet<string>): number {
  let dropped = 0;
  for (const [key, values] of Object.entries(SHIPPED_DEFAULTS)) {
    if (Object.hasOwn(raw, key) && values.includes(raw[key]) && !keep.has(key)) {
      delete raw[key];
      dropped++;
    }
  }
  return dropped;
}

// The migration record (#213): a file beside config.json that versions before
// #213 never touch. They rewrite config.json whole, every default included,
// and drop keys they do not know, the marker with them. The record lists the
// keys this install's last write stored, which are the settings the user set.
// A config.json without the marker is then read against it: a value equal to
// an old default is kept for a key in the list — the user's choice, rewritten
// by an older Reverie still running (an MCP server started before the
// upgrade, say) — and counts as unset for any other key, as in a file that
// was never migrated. Values that match no old default are always kept.
// Every write updates the record before config.json, so a crash between the
// two errs toward keeping a value.
export const MIGRATION_RECORD_FILE = 'config.format';

interface MigrationRecord { stored: ReadonlySet<string>; olderRewriteSeen?: string }

const NOTHING: ReadonlySet<string> = new Set();

function migrationRecordPath(configPath: string): string {
  return path.join(path.dirname(configPath), MIGRATION_RECORD_FILE);
}

/**
 * The record, or null when this install has not migrated. A record that does
 * not parse lists no keys, and neither does one that is not a regular file
 * (#305 F137): a FIFO's read waits for a writer, so a command that read the
 * record hung on one. A directory there has always read so.
 */
function readMigrationRecord(configPath: string): MigrationRecord | null {
  let text: string;
  try {
    const file = migrationRecordPath(configPath);
    if (!fs.statSync(file).isFile()) return { stored: NOTHING };
    text = fs.readFileSync(file, 'utf8');
  } catch (err) {
    if (isEnoent(err)) return null;
    return { stored: NOTHING };
  }
  try {
    const parsed = JSON.parse(text) as { stored?: unknown; olderRewriteSeen?: unknown } | null;
    const stored = Array.isArray(parsed?.stored) ? parsed.stored.filter((k): k is string => typeof k === 'string') : [];
    const record: MigrationRecord = { stored: new Set(stored) };
    if (typeof parsed?.olderRewriteSeen === 'string') record.olderRewriteSeen = parsed.olderRewriteSeen;
    return record;
  } catch {
    return { stored: NOTHING };
  }
}

function writeMigrationRecord(configPath: string, record: MigrationRecord): void {
  // A directory in its place reads as a record that lists no key: left so, it stops no setting from being saved.
  if (fs.statSync(migrationRecordPath(configPath), { throwIfNoEntry: false })?.isDirectory()) return;
  const out: Record<string, unknown> = { format: SPARSE_FORMAT, stored: [...record.stored].sort() };
  if (record.olderRewriteSeen !== undefined) out.olderRewriteSeen = record.olderRewriteSeen;
  atomicWriteFileSync(migrationRecordPath(configPath), JSON.stringify(out, null, 2));
}

// Rewrites this process has noted, so a note is printed once per process even
// where the record cannot be written (a read-only data directory).
const notedRewrites = new Set<string>();

/**
 * An older Reverie rewrote config.json after this install migrated: say so
 * once per rewrite. The rewrite is remembered in the record, under the config
 * lock so the stored-key list a write puts there is never overwritten with a
 * stale one. Best effort: a busy lock or a read-only directory costs only a
 * repeat of the note in a later process.
 */
function noteOlderRewrite(configPath: string, text: string, record: MigrationRecord): void {
  const seen = crypto.createHash('sha256').update(text).digest('hex').slice(0, 16);
  if (record.olderRewriteSeen === seen || notedRewrites.has(`${configPath}:${seen}`)) return;
  notedRewrites.add(`${configPath}:${seen}`);
  console.error(`Note: ${configPath} was rewritten by an older Reverie. Settings you changed keep their values; any other setting at an old default follows the current one. \`${getBinaryName()} config unset <key>\` returns a setting to its default.`);
  try {
    withFileLock(configPath, () => {
      const current = readMigrationRecord(configPath);
      if (current !== null) writeMigrationRecord(configPath, { ...current, olderRewriteSeen: seen });
    });
  } catch (err) {
    debug(`migration record not updated: ${String(err)}`);
  }
}

/** Effective settings: each stored value that is valid, the default for the rest. */
function resolveConfig(raw: RawConfig): Config {
  const positiveInt = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v) && v > 0;
  return {
    colors: typeof raw.colors === 'boolean' ? raw.colors : defaultConfig.colors,
    theme: typeof raw.theme === 'string' ? raw.theme : defaultConfig.theme,
    max_backups: typeof raw.max_backups === 'number' ? raw.max_backups : defaultConfig.max_backups,
    import_max_bytes: typeof raw.import_max_bytes === 'number' && raw.import_max_bytes > 0
      ? raw.import_max_bytes
      : defaultConfig.import_max_bytes,
    bootstrap_max_response_bytes: typeof raw.bootstrap_max_response_bytes === 'number' && raw.bootstrap_max_response_bytes > 0
      ? raw.bootstrap_max_response_bytes
      : defaultConfig.bootstrap_max_response_bytes,
    bootstrap_gist_chars: positiveInt(raw.bootstrap_gist_chars) ? raw.bootstrap_gist_chars : defaultConfig.bootstrap_gist_chars,
    committer: typeof raw.committer === 'string' ? raw.committer : defaultConfig.committer,
  };
}

/** What config.json stores for these settings: the format marker and each setting that differs from its default. */
function toSparse(config: Config): RawConfig {
  const out: RawConfig = { [CONFIG_FORMAT_KEY]: SPARSE_FORMAT };
  for (const key of VALID_CONFIG_KEYS) {
    if (config[key] !== defaultConfig[key]) out[key] = config[key];
  }
  return out;
}

// Mtime-based cache for config
let configCache: Config | null = null;
let configCacheMtime: number | null = null;
// The last read warning printed, so a broken file is reported once per
// process, not on each of the several reads a command makes.
let lastReadWarning: string | null = null;

export function clearConfigCache(): void {
  configCache = null;
  configCacheMtime = null;
  lastReadWarning = null;
}

/**
 * The file a write goes to: what `config.json` links to, when it is a link
 * (one kept with other dotfiles). The rename replaced the link and left its
 * target as it was, and reads follow the link.
 */
function configWriteTarget(configPath: string): string {
  try {
    if (!fs.lstatSync(configPath).isSymbolicLink()) return configPath;
  } catch {
    return configPath; // no file there yet
  }
  try {
    return fs.realpathSync(configPath);
  } catch {
    return path.resolve(path.dirname(configPath), fs.readlinkSync(configPath)); // its target is not there yet
  }
}

/** Write the sparse form of `config`. Call under the config lock. */
function writeConfigFile(configPath: string, config: Config): void {
  atomicWriteFileSync(configWriteTarget(configPath), JSON.stringify(toSparse(config), null, 2));
  configCache = { ...config };
  configCacheMtime = fs.statSync(configPath).mtimeMs;
}

/**
 * Load configuration: the effective value of every setting. A read never
 * writes config.json (#213) — a legacy file's shipped defaults are dropped in
 * memory, and the next write persists that.
 */
export function loadConfig(): Config {
  let configPath = 'config.json';
  try {
    configPath = getConfigFilePath();

    // Fast path: check cache via mtime before hitting the filesystem
    if (configCache !== null && configCacheMtime !== null) {
      try {
        if (fs.statSync(configPath).mtimeMs === configCacheMtime) {
          // Defensive shallow copy: callers may mutate the returned object.
          // Returning the cached object directly would let those mutations
          // leak into the cache and contaminate other in-process readers
          // until the next mtime-triggered re-read. Same hazard PR #58 fixed
          // for sidecar caches in directoryStore.ts.
          return { ...configCache };
        }
      } catch {
        // File was removed; invalidate cache and fall through
        configCache = null;
        configCacheMtime = null;
      }
    }

    let currentMtime = configMtime(configPath);
    if (currentMtime === null) {
      // First run. Create the data directory, as the first-run save did: the
      // audit and telemetry logs need it, and creating it moves a legacy
      // ~/.codexcli into place, config.json with it. But write no config.json
      // (#213) — a stored default would stop a later default change reaching
      // this install. Every setting is its default.
      try {
        ensureDataDirectoryExists();
      } catch (err) {
        debug(`data directory not created: ${String(err)}`);
      }
      currentMtime = configMtime(configPath);
      if (currentMtime === null) return { ...defaultConfig };
    }
    const stored = readStoredConfig(configPath);
    if (stored === null) return { ...defaultConfig };

    const raw = stored.raw;
    if (isLegacyFile(raw)) {
      const record = readMigrationRecord(configPath);
      if (record !== null) noteOlderRewrite(configPath, stored.text, record);
      dropShippedDefaults(raw, record?.stored ?? NOTHING);
    }

    const result = resolveConfig(raw);
    configCache = result;
    configCacheMtime = currentMtime;

    // Defensive shallow copy on the freshly-built result for the same
    // reason as the cached path above.
    return { ...result };
  } catch (error) {
    // One line, once: every command reads the config, and the defaults serve.
    const why = isUnparseable(error) ? describeUnparseable(error) : `could not be read (${error instanceof Error ? error.message : String(error)})`;
    const warning = `Warning: ${configPath} ${why}; using the default settings.`;
    if (warning !== lastReadWarning) {
      lastReadWarning = warning;
      console.error(warning);
    }
    return { ...defaultConfig };
  }
}

/**
 * Change settings as one transaction under the config lock: read the file
 * as it stands, apply `change` to the effective settings, write the sparse
 * result. A concurrent `config set` of another key is never lost, and an
 * earlier loadConfig() snapshot is never written back. A file without the
 * marker is cleaned in the same write, as a read cleans it, and the record's
 * key list is updated before config.json. Nothing is written when nothing
 * changes, and no file is created to hold nothing. A file that does not
 * parse is refused, not replaced.
 */
function updateConfig(change: (config: Config) => void): void {
  ensureDataDirectoryExists();
  const configPath = getConfigFilePath();
  withFileLock(configPath, () => {
    let stored: StoredConfig | null;
    try {
      stored = readStoredConfig(configPath);
    } catch (err) {
      if (isUnparseable(err)) throw new ConfigUnreadableError(configPath, err);
      throw err;
    }
    const record = readMigrationRecord(configPath);
    const raw = stored?.raw ?? {};
    const before = JSON.stringify(raw);
    if (isLegacyFile(raw)) dropShippedDefaults(raw, record?.stored ?? NOTHING);
    const config = resolveConfig(raw);
    change(config);
    const sparse = toSparse(config);
    const keys = storedKeys(sparse);
    const configChanged = stored === null ? keys.size > 0 : JSON.stringify(sparse) !== before;
    // Record first (N2): a crash before config.json leaves the old file read
    // against the new key list, which keeps its values for those keys.
    if ((stored !== null || configChanged) && (record === null || !sameKeys(record.stored, keys))) {
      writeMigrationRecord(configPath, { stored: keys });
    }
    if (configChanged) writeConfigFile(configPath, config);
  }, STORE_LOCK_WAIT_MS);
}

/** The settings a sparse config.json stores. */
function storedKeys(sparse: RawConfig): ReadonlySet<string> {
  return new Set(Object.keys(sparse).filter(k => k !== CONFIG_FORMAT_KEY));
}

function sameKeys(a: ReadonlySet<string>, b: ReadonlySet<string>): boolean {
  return a.size === b.size && [...a].every(k => b.has(k));
}

// Save configuration: the sparse form of `config`, under the config lock.
// Failures propagate — a write that did not happen must not report success.
export function saveConfig(config: Config): void {
  ensureDataDirectoryExists();
  const configPath = getConfigFilePath();
  withFileLock(configPath, () => {
    writeMigrationRecord(configPath, { stored: storedKeys(toSparse(config)) });
    writeConfigFile(configPath, config);
  }, STORE_LOCK_WAIT_MS);
}

function isConfigKey(key: string): key is keyof Config {
  return (VALID_CONFIG_KEYS as readonly string[]).includes(key);
}

/** A refused change: nothing was written. `code` is the envelope error code. */
export type ConfigChangeResult = { ok: true } | { ok: false; code: 'INVALID_INPUT' | 'NOT_FOUND'; message: string };

// #305 F131: a refusal names the key or the value it was given spelled `$'…'`
// when it holds a control character (printableName, quotedName), as `find`
// names its term: printed raw, it reached the terminal.
const unknownKey = (key: string): ConfigChangeResult =>
  ({ ok: false, code: 'NOT_FOUND', message: `Unknown configuration key: ${printableName(key)}` });
const invalid = (message: string): ConfigChangeResult => ({ ok: false, code: 'INVALID_INPUT', message });

// Get a specific configuration setting (its effective value)
export function getConfigSetting(key: string): string | boolean | number | null {
  const config = loadConfig();
  if (isConfigKey(key)) {
    return config[key];
  }
  console.error(`Unknown configuration key: ${printableName(key)}`);
  return null;
}

/**
 * Set a configuration setting. A value equal to the default is not stored
 * (#213): the setting follows the default, as after `config unset`. A
 * rejected key or value writes nothing and says why (#273); the caller
 * reports it. Write failures throw.
 */
export function setConfigSetting(key: string, value: string | boolean): ConfigChangeResult {
  let next: Partial<Config>;
  if (key === 'colors') {
    next = { colors: typeof value === 'boolean' ? value : String(value).toLowerCase() === 'true' || value === '1' };
  } else if (key === 'theme') {
    const val = String(value);
    if (!(VALID_THEMES as readonly string[]).includes(val)) {
      return invalid(`Invalid theme: ${quotedName(val)}. Must be one of: ${VALID_THEMES.join(', ')}`);
    }
    next = { theme: val };
  } else if (key === 'max_backups') {
    const num = Number(value);
    if (!Number.isInteger(num) || num < 0) {
      return invalid(`Invalid max_backups: ${quotedName(String(value))}. Must be a non-negative integer (0 to disable rotation).`);
    }
    next = { max_backups: num };
  } else if (key === 'import_max_bytes') {
    const num = Number(value);
    if (!Number.isInteger(num) || num <= 0) {
      return invalid(`Invalid import_max_bytes: ${quotedName(String(value))}. Must be a positive integer (bytes).`);
    }
    next = { import_max_bytes: num };
  } else if (key === 'bootstrap_max_response_bytes') {
    const num = Number(value);
    if (!Number.isInteger(num) || num <= 0) {
      return invalid(`Invalid bootstrap_max_response_bytes: ${quotedName(String(value))}. Must be a positive integer (bytes).`);
    }
    next = { bootstrap_max_response_bytes: num };
  } else if (key === 'bootstrap_gist_chars') {
    const num = Number(value);
    if (!Number.isInteger(num) || num <= 0) {
      return invalid(`Invalid bootstrap_gist_chars: ${quotedName(String(value))}. Must be a positive integer (characters).`);
    }
    next = { bootstrap_gist_chars: num };
  } else if (key === 'committer') {
    // An identity, as RVR_COMMITTER takes one: replies carry only its
    // handle (utils/committer.ts). This file is never committed.
    const val = String(value).trim();
    if (!val || val.length > COMMITTER_MAX_CHARS) {
      return invalid(`Invalid committer: ${quotedName(String(value))}. Give an email address or a name, 1 to ${COMMITTER_MAX_CHARS} characters (\`${getBinaryName()} config unset committer\` clears it).`);
    }
    next = { committer: val };
  } else {
    return unknownKey(key);
  }
  updateConfig((config) => { Object.assign(config, next); });
  return { ok: true };
}

/**
 * Return a setting to its default by removing it from config.json (#213):
 * it then follows the default, including later changes to it. An unknown
 * key writes nothing. Write failures throw.
 */
export function unsetConfigSetting(key: string): ConfigChangeResult {
  if (!isConfigKey(key)) return unknownKey(key);
  updateConfig((config) => { Object.assign(config, { [key]: defaultConfig[key] }); });
  return { ok: true };
}
