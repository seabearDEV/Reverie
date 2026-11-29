// #305 L44 (#301): the pairing of git-tracked keys that are one file on
// this disk. Pure, so it runs everywhere: CI's Linux disk does not fold
// names, and the end-to-end case (merges-lint-ledger.test.ts) needs one that does.

import { trackedCollidingPairs } from '../utils/trackedKeys';

/** A disk that folds names by case: each key opens the listed key equal to it case aside. */
const foldsCase = (onDisk: Set<string>) => (key: string): string | undefined =>
  [...onDisk].find(k => k.toLowerCase() === key.toLowerCase());

describe('trackedCollidingPairs', () => {
  it('two tracked spellings, one file: a pair', () => {
    const onDisk = new Set(['foo.x', 'other']);
    expect(trackedCollidingPairs(['Foo.x', 'foo.x', 'other'], onDisk, foldsCase(onDisk))).toEqual([['Foo.x', 'foo.x']]);
  });

  it('neither tracked spelling is the one listed: still a pair', () => {
    const onDisk = new Set(['FOO.x']);
    expect(trackedCollidingPairs(['Foo.x', 'foo.x'], onDisk, foldsCase(onDisk))).toEqual([['Foo.x', 'foo.x']]);
  });

  it('three spellings of one file: every pair of them', () => {
    const onDisk = new Set(['a']);
    // A fold no case comparison sees (fullwidth Ａ), as the filesystem answers it.
    expect(trackedCollidingPairs(['A', 'a', 'Ａ'], onDisk, k => (k === 'Ａ' ? 'a' : foldsCase(onDisk)(k)))).toEqual([['A', 'a'], ['A', 'Ａ'], ['a', 'Ａ']]);
  });

  it('one tracked spelling whose file now holds another: no pair', () => {
    const onDisk = new Set(['foo.x']);
    expect(trackedCollidingPairs(['Foo.x'], onDisk, foldsCase(onDisk))).toEqual([]);
  });

  it('a disk that keeps both files (case-sensitive): no pair here; the store scan sees both', () => {
    const onDisk = new Set(['Foo.x', 'foo.x']);
    expect(trackedCollidingPairs(['Foo.x', 'foo.x'], onDisk, () => undefined)).toEqual([]);
  });

  it('a tracked key with no file on disk: no pair', () => {
    expect(trackedCollidingPairs(['gone', 'Gone'], new Set(), () => undefined)).toEqual([]);
  });

  it('a key listed twice is one key', () => {
    const onDisk = new Set(['k']);
    expect(trackedCollidingPairs(['k', 'k'], onDisk, foldsCase(onDisk))).toEqual([]);
  });
});
