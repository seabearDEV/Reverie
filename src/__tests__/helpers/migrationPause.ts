// Preloaded into a spawned CLI (`bun --preload`): the command stops at one
// step of the second stage of the legacy migration (utils/directoryStore,
// migrateFileToDirectory) and goes on when the test says so. A test can then
// put a second command's steps between two of the first's (#305 F148). The
// order is set by files each side waits for, never by a clock.
//
// MIGRATION_PAUSE_AT:
// - `before-swap`: the working directory complete, before it is renamed to
//   the store directory's path;
// - `write:N`: after the Nth file is in place in the working directory.
// MIGRATION_PAUSE_MARK: a file that is there once the step is reached. It
//   holds the working directory's path.
// MIGRATION_PAUSE_UNTIL: the command goes on once this file is there.
// MIGRATION_PAUSE_STORE: the store directory's path, where it is not the
//   global store's (`store` in RVR_DATA_DIR): a project's `.reverie`.
//
// The working directory is found by what is done with it, not by its name:
// a directory this command makes directly in the store's own directory
// (other than the store, and the data directory's `sessions`), into which
// files are renamed, and which is renamed to the store's path.
import fs from 'fs';
import path from 'path';

const at = process.env.MIGRATION_PAUSE_AT ?? '';
const mark = process.env.MIGRATION_PAUSE_MARK ?? '';
const until = process.env.MIGRATION_PAUSE_UNTIL ?? '';
const storePath = path.resolve(process.env.MIGRATION_PAUSE_STORE ?? path.join(process.env.RVR_DATA_DIR ?? '', 'store'));
const beside = path.dirname(storePath);
// Longer than the test waits for a step: a test that gives up says so first.
const WAIT_MS = 30_000;
// Only ever in a test's own directory: `<tmp>/rvr-f141-XXXXXX/…`.
if (!/^rvr-f141-/.test(path.basename(path.dirname(beside)))) {
  throw new Error(`migrationPause: not in a test's directory: ${storePath}`);
}
if (!/^(before-swap|write:[1-9]\d*)$/.test(at) || mark === '' || until === '') {
  throw new Error(`migrationPause: MIGRATION_PAUSE_AT (${at}), MIGRATION_PAUSE_MARK and MIGRATION_PAUSE_UNTIL are all needed`);
}

type Mkdtemp = (prefix: string, ...rest: unknown[]) => string;
type Mkdir = (dir: fs.PathLike, ...rest: unknown[]) => string | undefined;
type Rename = (from: fs.PathLike, to: fs.PathLike) => void;
const mkdtemp = fs.mkdtempSync.bind(fs) as Mkdtemp;
const mkdir = fs.mkdirSync.bind(fs) as Mkdir;
const rename = fs.renameSync.bind(fs) as Rename;

/** The directories this command made directly beside the store's path. */
const made = new Set<string>();
let writes = 0;
let fired = false;

function note(dir: fs.PathLike): void {
  const full = path.resolve(String(dir));
  if (path.dirname(full) === beside && full !== storePath && path.basename(full) !== 'sessions') made.add(full);
}

function reached(step: string, working: string): void {
  if (fired || step !== at) return;
  fired = true;
  // The mark appears whole: written beside itself, then renamed.
  fs.writeFileSync(`${mark}.part`, working);
  rename(`${mark}.part`, mark);
  const sleeper = new Int32Array(new SharedArrayBuffer(4));
  const end = Date.now() + WAIT_MS;
  while (!fs.existsSync(until)) {
    if (Date.now() > end) throw new Error(`migrationPause: stopped at ${at}, and nothing let the command go on in ${WAIT_MS} ms`);
    Atomics.wait(sleeper, 0, 0, 10);
  }
}

(fs as unknown as { mkdtempSync: Mkdtemp }).mkdtempSync = (prefix, ...rest) => {
  const dir = mkdtemp(prefix, ...rest);
  note(dir);
  return dir;
};

(fs as unknown as { mkdirSync: Mkdir }).mkdirSync = (dir, ...rest) => {
  const first = mkdir(dir, ...rest);
  note(dir);
  return first;
};

(fs as unknown as { renameSync: Rename }).renameSync = (from, to) => {
  const source = path.resolve(String(from));
  const dest = path.resolve(String(to));
  if (dest === storePath && made.has(source)) {
    reached('before-swap', source);
    rename(from, to);
    return;
  }
  if (made.has(path.dirname(dest))) {
    rename(from, to);
    writes++;
    reached(`write:${writes}`, path.dirname(dest));
    return;
  }
  rename(from, to);
};
