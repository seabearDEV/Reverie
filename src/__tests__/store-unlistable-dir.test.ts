/**
 * A store directory that cannot be listed never reads as an empty store
 * (#305 PR 3 review).
 *
 * scanAndSync recorded the directory's mtime as the fast skip's mark before
 * it listed the directory. When the listing failed (the directory lost its
 * read bit), the next scan found the mark matching and skipped over caches
 * that were never filled: the store read as empty, its entries and aliases
 * gone, with nothing reported. A long-lived MCP server that rescans its
 * stores at every call (rescanStores) then lost a global alias to a flagged
 * command, and the gate with it. The mark is now recorded only once a scan
 * completes, so every read fails until the directory can be listed again.
 */
import fs from 'fs';
import os from 'os';
import path from 'path';
import { createDirectoryStore } from '../utils/directoryStore';

const isRoot = process.getuid?.() === 0;
let dir: string;

beforeEach(() => {
  dir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'rvr-unlistable-')), 'store');
  fs.mkdirSync(dir);
});

afterEach(() => {
  fs.chmodSync(dir, 0o755);
  fs.rmSync(path.dirname(dir), { recursive: true, force: true });
});

const open = () => createDirectoryStore(() => dir, () => { fs.mkdirSync(dir, { recursive: true }); });

describe.skipIf(isRoot)('a store directory that cannot be listed', () => {
  it('fails every read after a cleared cache, never answering an empty store', () => {
    const store = open();
    store.save({ entries: { g: { flag: 'echo flag' } }, aliases: { dup: 'g.flag' }, confirm: {} });
    expect(store.load().aliases).toEqual({ dup: 'g.flag' });

    fs.chmodSync(dir, 0o300);   // listable no more; its mtime does not move
    store.clear();
    expect(() => store.load()).toThrow();
    // The second read must not take the fast skip over the empty caches.
    expect(() => store.load()).toThrow();

    fs.chmodSync(dir, 0o755);
    expect(store.load().aliases).toEqual({ dup: 'g.flag' });
  });

  // #305 F4: a scan that passed the fast skip (a file recorded as unparseable
  // changed) and then threw part-way, its entries pruned, kept the mark of the
  // scan before it. The next read took the fast skip and found no entries, and
  // went on finding none once the directory could be read again.
  it('a scan that throws after the fast skip leaves no mark: no empty read, then or after', () => {
    const store = open();
    store.save({ entries: { g: { flag: 'echo flag' } }, aliases: { dup: 'g.flag' }, confirm: {} });
    const bad = path.join(dir, 'bad.json');
    fs.writeFileSync(bad, '{ not json');
    expect(store.load().entries).toEqual({ g: { flag: 'echo flag' } });   // bad.json recorded

    // Rewritten in place: its mtime moves, the directory's does not.
    const later = new Date(Date.now() + 10_000);
    fs.utimesSync(bad, later, later);
    fs.chmodSync(dir, 0o600);   // its names can be listed, its files not reached
    expect(() => store.load()).toThrow();
    expect(() => store.load()).toThrow();

    fs.chmodSync(dir, 0o755);
    expect(store.load().entries).toEqual({ g: { flag: 'echo flag' } });
    expect(store.load().aliases).toEqual({ dup: 'g.flag' });
  });

  it('a store first opened while it cannot be listed fails its reads too', () => {
    open().save({ entries: { k: 'v' }, aliases: { a: 'k' }, confirm: {} });
    fs.chmodSync(dir, 0o300);
    const store = open();
    expect(() => store.load()).toThrow();
    expect(() => store.load()).toThrow();
  });
});
