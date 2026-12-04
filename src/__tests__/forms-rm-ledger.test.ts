/**
 * #305 L61 and L62, the two ledger items added after the freeze (rule 5).
 *
 * L61: on a disk that keeps both Unicode forms of a name (Linux ext4), a key
 * written in NFC and the same key in NFD were stored as two entries; a
 * checkout on a disk that folds the forms (APFS, HFS+) keeps one of the two
 * files. A write in the other form is refused there now, and an import file
 * holding both forms is refused on every disk. Where the disk folds the
 * forms the write opens the stored file, and it stays an overwrite of that
 * entry, as before (#246's foldTwin).
 *
 * L62: `rm` checked for an unreadable entry under the key before its prompt,
 * outside the store's lock. A file a merge made unreadable while the prompt
 * waited stayed on disk while the aliases pointing at it were dropped in the
 * removal's write. The removal now asks again under the lock, as rename does.
 * The CLI and MCP both remove through removeValue, which is tested here.
 */
import fs from 'fs';
import path from 'path';
import { flattenObject } from '../utils/objectPath';
import { removeValue, setValue, setValueWithMeta, validateImportEntries } from '../storage';
import * as keyCollision from '../utils/keyCollision';
import { KeyCollisionError } from '../utils/keyCollision';
import { StoreUnreadableError } from '../utils/unreadable';
import { copyEntry } from '../commands/entries';
import { takeErrorCode } from '../utils/output';
import { useTempGlobalStore, onDisk, otherProcess, seed } from './helpers/interleave';

const tmp = useTempGlobalStore();

// Built from code points: the two spellings must differ as strings.
const NFC = `caf${String.fromCodePoint(0xe9)}`;
const NFD = NFC.normalize('NFD');

/** Does the disk under the temp store keep both forms as two files? Linux ext4 does; APFS and HFS+ fold them. */
function keepsBothForms(): boolean {
  const dir = fs.mkdtempSync(path.join(tmp.root, 'forms-'));
  fs.writeFileSync(path.join(dir, NFC), '');
  return !fs.existsSync(path.join(dir, NFD));
}

/** The entry files in the store whose name folds to `k.café`. */
function cafeFiles(): string[] {
  return fs.readdirSync(tmp.storeDir).filter(f => f.normalize('NFC') === `k.${NFC}.json`);
}

function collisionOf(fn: () => unknown): KeyCollisionError {
  try {
    fn();
  } catch (err) {
    if (err instanceof KeyCollisionError) return err;
    throw err;
  }
  throw new Error('expected a KeyCollisionError');
}

describe('#305 L61: one key in two Unicode forms is one entry', () => {
  it('the two spellings differ as strings', () => {
    expect(NFC).not.toBe(NFD);
    expect(NFD.normalize('NFC')).toBe(NFC);
  });

  it('set of the other form (the single-file write): refused where the disk keeps both, an overwrite where it folds them', () => {
    expect(NFC).not.toBe(NFD);
    seed({ entries: { k: { [NFC]: 'one' } } });
    if (keepsBothForms()) {
      const err = collisionOf(() => setValue(`k.${NFD}`, 'two', 'global'));
      expect(err.collision.kind).toBe('form');
      expect(err.collision.existing).toEqual([`k.${NFC}`]);
      expect(err.message).toContain('only by Unicode normalization');
      expect(cafeFiles()).toEqual([`k.${NFC}.json`]);
      expect(flattenObject(onDisk().entries)).toEqual({ [`k.${NFC}`]: 'one' });
    } else {
      setValue(`k.${NFD}`, 'two', 'global');
      expect(cafeFiles()).toHaveLength(1);
      expect(Object.values(flattenObject(onDisk().entries))).toEqual(['two']);
    }
  });

  it('set with a flag (the whole-store write): refused where the disk keeps both forms', () => {
    expect(NFC).not.toBe(NFD);
    seed({ entries: { k: { [NFC]: 'one' } } });
    if (!keepsBothForms()) return;   // folded: the overwrite above
    const err = collisionOf(() => setValueWithMeta(`k.${NFD}`, 'two', 'global', { confirm: true }));
    expect(err.collision.kind).toBe('form');
    expect(cafeFiles()).toEqual([`k.${NFC}.json`]);
    const d = onDisk();
    expect(flattenObject(d.entries)).toEqual({ [`k.${NFC}`]: 'one' });
    expect(d.confirm).toEqual({});
  });

  it('a key stored in both forms already stays writable under either spelling', () => {
    if (!keepsBothForms()) return;   // a folding disk cannot hold the pair
    seed({ entries: { k: { [NFC]: 'one', [NFD]: 'two' } } });
    setValue(`k.${NFD}`, 'three', 'global');
    expect(flattenObject(onDisk().entries)).toEqual({ [`k.${NFC}`]: 'one', [`k.${NFD}`]: 'three' });
  });

  it('a case twin is still the name check\'s (#216), not this one', () => {
    seed({ entries: { k: { [NFC]: 'one' } } });
    const err = collisionOf(() => setValue(`K.${NFC}`, 'two', 'global'));
    expect(err.collision.kind).toBe('case');
  });

  it('an import file holding both forms is refused, on every disk', () => {
    expect(NFC).not.toBe(NFD);
    const [first, second] = [`k.${NFC}`, `k.${NFD}`].sort();
    expect(() => validateImportEntries({ k: { [NFC]: 'one', [NFD]: 'two' } }))
      .toThrow(`Import contains keys that a disk that folds names (APFS) reads as one, by Unicode normalization or letters such as a long s, and cannot both be stored: '${first}' and '${second}'.`);
  });

  it('an import file: form twins with case aside are refused; a case pair alone keeps its own message', () => {
    const upperNFD = NFC.toUpperCase().normalize('NFD');
    expect(upperNFD.toLowerCase()).not.toBe(NFC);
    expect(() => validateImportEntries({ [NFC]: 'one', [upperNFD]: 'two', cafe: 'three' }))
      .toThrow('reads as one');
    expect(() => validateImportEntries({ [NFC]: 'one', [NFC.toUpperCase()]: 'two' }))
      .toThrow('differ only by case');
  });
});

describe('#305 L63: a spelling APFS folds onto a stored key is refused on every disk', () => {
  // U+017F (long s) folds onto s on APFS, and U+FB01 (the fi ligature) onto
  // fi; a disk that keeps both (Linux ext4) used to store a second entry.
  const LONG_S = String.fromCodePoint(0x17f);
  const FI = String.fromCodePoint(0xfb01);

  /** Does the disk open `stored`'s entry file for `asked`? */
  function opens(asked: string, stored: string): boolean {
    const a = path.join(tmp.storeDir, `${asked}.json`);
    const s = path.join(tmp.storeDir, `${stored}.json`);
    return fs.existsSync(a) && fs.existsSync(s) && fs.statSync(a).ino === fs.statSync(s).ino;
  }

  it.each([
    ['long s', 'k.sx', `k.${LONG_S}x`],
    ['fi ligature', 'k.file', `k.${FI}le`],
  ])('set under a %s spelling (the single-file write)', (_name, stored, asked) => {
    seed({ entries: { k: { [stored.slice(2)]: 'one' } } });
    const folds = opens(asked, stored);
    const err = collisionOf(() => setValue(asked, 'two', 'global'));
    expect(err.collision.kind).toBe(folds ? 'fold' : 'form');
    expect(err.collision.existing).toEqual([stored]);
    expect(flattenObject(onDisk().entries)).toEqual({ [stored]: 'one' });
  });

  it('set with a flag (the whole-store write)', () => {
    seed({ entries: { k: { sx: 'one' } } });
    const folds = opens(`k.${LONG_S}x`, 'k.sx');
    const err = collisionOf(() => setValueWithMeta(`k.${LONG_S}x`, 'two', 'global', { confirm: true }));
    expect(err.collision.kind).toBe(folds ? 'fold' : 'form');
    const d = onDisk();
    expect(flattenObject(d.entries)).toEqual({ 'k.sx': 'one' });
    expect(d.confirm).toEqual({});
  });

  it('an import file holding both spellings is refused, on every disk', () => {
    expect(() => validateImportEntries({ k: { sx: 'one', [`${LONG_S}x`]: 'two' } })).toThrow('cannot both be stored');
  });
});

describe('#305 L61 (review F1): a twin in the other form whose file cannot be read', () => {
  const CONFLICT = '<<<<<<< HEAD\n{"value":"a"}\n=======\n{"value":"b"}\n>>>>>>> other\n';

  it('a flagged set of the other form writes nothing beside the conflicted file', () => {
    expect(NFC).not.toBe(NFD);
    seed({ entries: { k: { [NFC]: 'one' } } });
    fs.writeFileSync(path.join(tmp.storeDir, `k.${NFC}.json`), CONFLICT);
    // Refused where the disk keeps both forms ('form') and where it folds them
    // (the path opens the conflicted file, which the store will not replace).
    // #305 F40: refused for that reason, not another.
    if (keepsBothForms()) {
      expect(collisionOf(() => setValueWithMeta(`k.${NFD}`, 'two', 'global', { confirm: true })).collision.kind).toBe('form');
    } else {
      expect(() => setValueWithMeta(`k.${NFD}`, 'two', 'global', { confirm: true })).toThrow(StoreUnreadableError);
    }
    expect(cafeFiles()).toEqual([`k.${NFC}.json`]);
    expect(fs.readFileSync(path.join(tmp.storeDir, `k.${NFC}.json`), 'utf8')).toBe(CONFLICT);
    expect(onDisk().confirm).toEqual({});
  });
});

describe('#305 L61, L63 (#336 review F3): the refusal tells the two keys apart', () => {
  const BACKSLASH = String.fromCharCode(92);
  const message = (key: string, stored: string) => new KeyCollisionError({ kind: 'form', key, existing: [stored] }).message;

  it('another Unicode form: names both forms, and spells the stored key as bash and zsh read it', () => {
    const m = message(`k.${NFD}`, `k.${NFC}`);
    expect(m).toContain('only by Unicode normalization (NFD; the stored key is NFC)');
    expect(m).toContain(`$'k.caf${BACKSLASH}xc3${BACKSLASH}xa9'`);
  });

  it('case and form at once: says so, not the long-s wording', () => {
    const m = message(`K.${NFD}`, `k.${NFC}`);
    expect(m).toContain('only by case and Unicode normalization (NFD; the stored key is NFC)');
    expect(m).not.toContain('long s');
  });

  it('a long s: the letters wording, and the ASCII stored key quoted as it is', () => {
    const m = message(`k.${String.fromCodePoint(0x17f)}x`, 'k.sx');
    expect(m).toContain('a long s for s');
    expect(m).toContain("existing key 'k.sx'");
    expect(m).not.toContain(`$'`);
  });

  // #305 F38: a pair that differs in such letters and also by case, or by
  // Unicode form, got the letters wording alone. Each difference is named.
  describe('letters and another difference: names each (#305 F38)', () => {
    const LONG_S = String.fromCodePoint(0x17f);
    const LETTERS = 'in letters such a disk reads as the same (a long s for s, a ligature for its letters)';
    it.each([
      ['case', 'K.sx', `k.${LONG_S}x`, `only by case and ${LETTERS}`],
      ['case, a ligature', `k.${String.fromCodePoint(0xfb01)}x`, 'K.FIX', `only by case and ${LETTERS}`],
      ['case, a capital sharp s', `K.${String.fromCodePoint(0x1e9e)}`, 'k.ss', `only by case and ${LETTERS}`],
      ['case, a sharp s', `k.${String.fromCodePoint(0xdf)}`, 'k.SS', `only by case and ${LETTERS}`],
      ['form', `k.${NFD}${LONG_S}`, `k.${NFC}s`, `only by Unicode normalization (NFD; the stored key is NFC) and ${LETTERS}`],
      ['case and form', `K.${NFD}${LONG_S}`, `k.${NFC}s`, `only by case, by Unicode normalization (NFD; the stored key is NFC) and ${LETTERS}`],
    ])('%s', (_name, key, stored, how) => {
      expect(message(key, stored)).toContain(`it differs from the existing key '${stored}' ${how}, and on a disk that folds names (APFS)`);
    });

    it('the three wordings before are unchanged', () => {
      const tail = ', and on a disk that folds names (APFS)';
      expect(message(`k.${NFD}`, `k.${NFC}`)).toContain(`'k.${NFC}' only by Unicode normalization (NFD; the stored key is NFC)${tail}`);
      expect(message(`K.${NFD}`, `k.${NFC}`)).toContain(`'k.${NFC}' only by case and Unicode normalization (NFD; the stored key is NFC)${tail}`);
      expect(message(`k.${LONG_S}x`, 'k.sx')).toContain(`'k.sx' only ${LETTERS}${tail}`);
    });
  });
});

describe('#305 L62: rm decides about unreadable entries under the key under its lock', () => {
  /** What a merge leaves in an entry file while `rm`'s prompt waits. */
  const CONFLICT = '<<<<<<< HEAD\n{"value":"y"}\n=======\n{"value":"z"}\n>>>>>>> other\n';

  it('an entry under the key that turned unreadable after the command\'s check: refused, nothing written', () => {
    seed({ entries: { ns: { a: 'x', b: 'y' }, other: 'o' }, aliases: { na: 'ns.a', nb: 'ns.b', no: 'other' } });
    const file = path.join(tmp.storeDir, 'ns.b.json');
    fs.writeFileSync(file, CONFLICT);
    let err: unknown;
    try {
      removeValue('ns', 'global');
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(StoreUnreadableError);
    expect((err as Error).message).toContain("Refusing to remove 'ns' while entry 'ns.b' under it cannot be read");
    const d = onDisk();
    expect(flattenObject(d.entries)).toEqual({ 'ns.a': 'x', other: 'o' });
    expect(d.aliases).toEqual({ na: 'ns.a', nb: 'ns.b', no: 'other' });
    expect(fs.readFileSync(file, 'utf8')).toBe(CONFLICT);
  });

  it('an unreadable entry beside the key, not under it (nsx.b beside ns): the removal goes ahead', () => {
    seed({ entries: { ns: { a: 'x' }, nsx: { b: 'y' } }, aliases: { na: 'ns.a', nb: 'nsx.b' } });
    fs.writeFileSync(path.join(tmp.storeDir, 'nsx.b.json'), CONFLICT);
    expect(removeValue('ns', 'global')).toBe(true);
    const d = onDisk();
    expect(flattenObject(d.entries)).toEqual({});
    expect(d.aliases).toEqual({ nb: 'nsx.b' });
  });
});

describe('#305 F40 (#336 review F2): one fold index per write', () => {
  it('a write of N new keys into a store of M folds about M + 2N keys, not N × M', () => {
    const stored = Object.fromEntries(Array.from({ length: 201 }, (_, i) => [`old.k${i}`, 'v']));
    seed({ entries: stored as never });
    const added = Object.fromEntries(Array.from({ length: 100 }, (_, i) => [`new.k${i}`, 'v']));
    const spy = vi.spyOn(keyCollision, 'foldForDisk');
    try {
      otherProcess().save({ entries: { ...stored, ...added } as never, aliases: {}, confirm: {} });
      // An index per key would be about 20,000 calls.
      expect(spy.mock.calls.length).toBeGreaterThan(0);
      expect(spy.mock.calls.length).toBeLessThanOrEqual(201 + 3 * 100);
    } finally {
      spy.mockRestore();
    }
    expect(Object.keys(flattenObject(onDisk().entries))).toHaveLength(301);
  });
});

// #305 F37: copying a namespace that holds a pair (stored by an older build
// on a disk that keeps both) made a new pair under the destination. The
// leaves are checked among themselves first, as an import file is: refused,
// nothing written. Each row needs a disk that keeps the pair: case and
// letters on a case-sensitive one, the Unicode form on one that does not
// normalize names (ext4).
describe('#305 F37: a copy makes no new pair', () => {
  const LONG_S = String.fromCodePoint(0x17f);

  function keepsBoth(a: string, b: string): boolean {
    const dir = fs.mkdtempSync(path.join(tmp.root, 'pair-'));
    fs.writeFileSync(path.join(dir, a), '');
    return !fs.existsSync(path.join(dir, b));
  }

  it.each([
    ['case', 'Sx', 'sx', 'keys that differ only by case and cannot both be stored'],
    ['a long s', 'sx', `${LONG_S}x`, 'keys that a disk that folds names (APFS) reads as one, by Unicode normalization or letters such as a long s, and cannot both be stored'],
    ['Unicode form', NFC, NFD, 'keys that a disk that folds names (APFS) reads as one, by Unicode normalization or letters such as a long s, and cannot both be stored'],
  ])('a namespace holding a pair by %s: refused, INVALID_INPUT, nothing written', async (_name, a, b, said) => {
    if (!keepsBoth(`k.${a}.json`, `k.${b}.json`)) return;
    seed({ entries: { k: { [a]: 'one', [b]: 'two' } } });
    const before = flattenObject(onDisk().entries);
    const errors: string[] = [];
    vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => { errors.push(args.map(String).join(' ')); });
    takeErrorCode();
    const r = await copyEntry('k', 'n', true, true);
    vi.restoreAllMocks();
    expect(r).toBeUndefined();
    expect(process.exitCode).toBe(1);
    process.exitCode = 0;
    expect(takeErrorCode()).toBe('INVALID_INPUT');
    const [first, second] = [`n.${a}`, `n.${b}`].sort();
    expect(errors.join('\n')).toContain(`Cannot copy 'k' to 'n': the copy contains ${said}: '${first}' and '${second}'.`);
    expect(flattenObject(onDisk().entries)).toEqual(before);
    expect(fs.readdirSync(tmp.storeDir).filter(f => f.startsWith('n.'))).toEqual([]);
  });
});
