// Preloaded into a spawned CLI (`bun --preload`): one legacy file of the
// data directory changes on disk between the migration's first look at it
// and a later read, as another program writing it does. The change is real;
// only its moment is set here, since no test can land a write inside those
// few milliseconds from outside (#305, the review of F138's fix).
//
// LEGACY_CHANGE_FILE: the file's name in RVR_DATA_DIR.
// LEGACY_CHANGE_AT:
// - `look`: before the look's own read of it, after its stat
//   (utils/legacyStore, unreadableLegacyFile);
// - `migration`: before the first stage's read of it (store.ts);
// - `store-look`: before the read of a list in the store directory, while
//   that directory is looked at beside a legacy file (utils/legacyStore,
//   heldAt). The file is then one in it: `store/_confirm.json`.
// - `lock-wait`: when the command first finds the store's lock held, at its
//   stat of that lock (utils/fileLock, acquireLock). The file is then the
//   lock, `store.lock`, and after the change the lock is released: what the
//   command that held it does when its migration ends (#305 F141).
// LEGACY_CHANGE:
// - `cut`: cut-off JSON from then on;
// - `cut-once`: cut-off JSON for that one read, the file whole again after;
// - `null`, `array`: JSON that is no object;
// - `migrated`: what another command's first stage does. The unified
//   `data.json` is written, and `entries.json`, `aliases.json` and
//   `confirm.json` are renamed aside.
// - `migrated-under-lock`: the same, done as a command does it: only once
//   it holds the store's lock (`store.lock`, made with O_EXCL), which it
//   releases after. While the lock is held by the command under test it
//   does nothing, where a command would wait (#305 F140).
// - `target-gone`: the file is a symbolic link, and its target is removed.
// - `second-stage-ends`: what another command's second stage does last. The
//   unified `data.json` is renamed aside, the store directory in place.
// - `store-in-place`: what another command's second stage does first. The
//   store directory is put in place by one rename, the unified `data.json`
//   still beside it. The directory is the test's own, made by a migration:
//   `store-made`, beside the data directory.
// - `migrated-whole`: what a second command does that finds this one's lock
//   stale. The lock is removed, and a real command (this build, no preload)
//   migrates the legacy store whole before this one goes on.
// - `aliases-rewritten`: `aliases.json`, which the first stage reads before
//   the lists that follow it, is rewritten in place at the same length.
// - `aliases-replaced`: `aliases.json` is replaced by another file of the
//   same length and the same time of writing, as a restore or an editor's
//   save with the times kept does: only which file it is tells.
// - `store-file-in-place`, `store-link-in-place`: something that is no
//   directory comes to be at the store directory's path: a regular file, a
//   symbolic link that leads nowhere.
// - `renamed-aside` (at `lock-wait` only): the unified `data.json` is renamed
//   aside and the lock stays held, by another command.
import { spawnSync } from 'child_process';
import fs from 'fs';
import path from 'path';

const dataDir = process.env.RVR_DATA_DIR ?? '';
const target = path.join(dataDir, process.env.LEGACY_CHANGE_FILE ?? '');
const at = process.env.LEGACY_CHANGE_AT === 'look' ? /unreadableLegacyFile/
  : process.env.LEGACY_CHANGE_AT === 'store-look' ? /heldAt/
    : /readJsonFileOr|migrateToUnifiedFile/;
const change = process.env.LEGACY_CHANGE ?? '';
// Only ever a test's own directory: `<tmp>/rvr-f138r-XXXXXX/data`, or `rvr-f138-`, `rvr-f140-`, `rvr-f141-`.
if (!/^rvr-f(138r?|140|141)-/.test(path.basename(path.dirname(dataDir)))) {
  throw new Error(`legacyFileChanges: not a test's data directory: ${dataDir}`);
}

type Read = (file: fs.PathOrFileDescriptor, ...rest: unknown[]) => string | Buffer;
const read = fs.readFileSync.bind(fs) as Read;
const CUT = '{"a.b": tr';
let fired = false;

function object(name: string): Record<string, unknown> {
  try {
    return JSON.parse(read(path.join(dataDir, name), 'utf8') as string) as Record<string, unknown>;
  } catch {
    return {};
  }
}

/** What a command's first stage does: the unified file written, then the files it came from renamed aside. */
function firstStage(): void {
  const separate = fs.existsSync(path.join(dataDir, 'entries.json'));
  const unified = { entries: object(separate ? 'entries.json' : 'data.json'), aliases: object('aliases.json'), confirm: object('confirm.json') };
  fs.writeFileSync(path.join(dataDir, 'data.json'), JSON.stringify(unified));
  for (const name of ['entries.json', 'aliases.json', 'confirm.json']) {
    if (fs.existsSync(path.join(dataDir, name))) fs.renameSync(path.join(dataDir, name), path.join(dataDir, `${name}.backup`));
  }
}

(fs as unknown as { readFileSync: Read }).readFileSync = (file, ...rest) => {
  if (fired || file !== target || !at.test(new Error().stack ?? '')) return read(file, ...rest);
  fired = true;
  if (change === 'cut') fs.writeFileSync(target, CUT);
  else if (change === 'null') fs.writeFileSync(target, 'null');
  else if (change === 'array') fs.writeFileSync(target, '[]');
  else if (change === 'cut-once') {
    const whole = read(target);
    fs.writeFileSync(target, CUT);
    try {
      return read(file, ...rest);
    } finally {
      fs.writeFileSync(target, whole);
    }
  } else if (change === 'migrated') {
    firstStage();
  } else if (change === 'migrated-under-lock') {
    const lock = path.join(dataDir, 'store.lock');
    let held = false;
    try {
      fs.closeSync(fs.openSync(lock, 'wx'));
      held = true;
    } catch { /* the command under test holds it */ }
    if (held) {
      try {
        firstStage();
      } finally {
        fs.rmSync(lock);
      }
    }
  } else if (change === 'target-gone') {
    fs.rmSync(fs.realpathSync(target));
  } else if (change === 'second-stage-ends') {
    fs.renameSync(path.join(dataDir, 'data.json'), path.join(dataDir, 'data.json.backup'));
  } else if (change === 'store-in-place') {
    fs.renameSync(path.join(path.dirname(dataDir), 'store-made'), path.join(dataDir, 'store'));
  } else if (change === 'migrated-whole') {
    fs.rmSync(path.join(dataDir, 'store.lock'));
    const env = { ...process.env };
    for (const name of ['LEGACY_CHANGE_FILE', 'LEGACY_CHANGE_AT', 'LEGACY_CHANGE']) delete env[name];
    const other = spawnSync(process.execPath, [process.argv[1], 'get', '-G'], { env, input: '', timeout: 8000, killSignal: 'SIGKILL' });
    if (other.status !== 0) throw new Error(`legacyFileChanges: the second command did not migrate: ${other.stderr.toString()}`);
  } else if (change === 'aliases-rewritten') {
    const list = path.join(dataDir, 'aliases.json');
    fs.writeFileSync(list, (read(list, 'utf8') as string).replace('a.b', 'a.c'));
  } else if (change === 'aliases-replaced') {
    const list = path.join(dataDir, 'aliases.json');
    const was = fs.statSync(list);
    const other = `${list}.other`;
    fs.writeFileSync(other, (read(list, 'utf8') as string).replace('a.b', 'a.c'));
    fs.utimesSync(other, was.atime, was.mtime);
    fs.renameSync(other, list);
  } else if (change === 'store-file-in-place') {
    fs.writeFileSync(path.join(dataDir, 'store'), 'not a directory\n');
  } else if (change === 'store-link-in-place') {
    fs.symlinkSync(path.join(dataDir, 'nowhere'), path.join(dataDir, 'store'));
  } else {
    throw new Error(`legacyFileChanges: unknown LEGACY_CHANGE ${change}`);
  }
  return read(file, ...rest);
};

if (process.env.LEGACY_CHANGE_AT === 'lock-wait') {
  type Stat = (file: fs.PathLike, ...rest: unknown[]) => fs.Stats;
  const stat = fs.statSync.bind(fs) as Stat;
  (fs as unknown as { statSync: Stat }).statSync = (file, ...rest) => {
    if (!fired && file === target && /acquireLock/.test(new Error().stack ?? '')) {
      fired = true;
      if (change !== 'second-stage-ends' && change !== 'renamed-aside') throw new Error(`legacyFileChanges: unknown LEGACY_CHANGE ${change} at lock-wait`);
      fs.renameSync(path.join(dataDir, 'data.json'), path.join(dataDir, 'data.json.backup'));
      if (change === 'second-stage-ends') fs.rmSync(target);
    }
    return stat(file, ...rest);
  };
}
