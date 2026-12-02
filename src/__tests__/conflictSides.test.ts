// #215 step 3 (`rvr resolve`): the two sides of a conflicted store file,
// rebuilt from git's markers, and the name-by-name merge of two alias maps.
// Pure functions: no store, no git. The conflict texts are what git 2.x
// wrote (copied from real merges), in each `merge.conflictStyle`: merge,
// diff3 and zdiff3.
import { splitConflict } from '../utils/conflictSides';
import { aliasClashes, mergeAliases } from '../resolve';
import { unmergedNamed } from '../utils/gitIndex';

/** Two edits of one entry: one hunk per changed line group, `{` and `}` shared. */
const MERGE = [
  '{',
  '<<<<<<< HEAD',
  '  "value": "main value",',
  '  "meta": {',
  '    "created": 1796232322149,',
  '    "updated": 1796232322528',
  '=======',
  '  "value": "feature value line",',
  '  "meta": {',
  '    "created": 1796232322149,',
  '    "updated": 1796232322352',
  '>>>>>>> feat',
  '  }',
  '}',
].join('\n');

const OURS = '{\n  "value": "main value",\n  "meta": {\n    "created": 1796232322149,\n    "updated": 1796232322528\n  }\n}';
const THEIRS = '{\n  "value": "feature value line",\n  "meta": {\n    "created": 1796232322149,\n    "updated": 1796232322352\n  }\n}';

/** diff3: two hunks, each with the merge base between `|||||||` and `=======`. */
const DIFF3 = [
  '{',
  '<<<<<<< HEAD',
  '  "value": "main d3",',
  '||||||| 9e06be2',
  '  "value": "base d3",',
  '=======',
  '  "value": "feat d3",',
  '>>>>>>> feat',
  '  "meta": {',
  '    "created": 1796233311458,',
  '<<<<<<< HEAD',
  '    "updated": 1796233311816',
  '||||||| 9e06be2',
  '    "updated": 1796233311458',
  '=======',
  '    "updated": 1796233311656',
  '>>>>>>> feat',
  '  }',
  '}',
].join('\n');

describe('splitConflict', () => {
  it('rebuilds each side from the shared lines and its own hunk, with the labels', () => {
    expect(splitConflict(MERGE)).toEqual({ ours: OURS, theirs: THEIRS, oursLabel: 'HEAD', theirsLabel: 'feat' });
  });

  it('leaves the merge base of a diff3 hunk out of both sides, across several hunks', () => {
    const s = splitConflict(DIFF3);
    expect(s?.ours).toBe('{\n  "value": "main d3",\n  "meta": {\n    "created": 1796233311458,\n    "updated": 1796233311816\n  }\n}');
    expect(s?.theirs).toBe('{\n  "value": "feat d3",\n  "meta": {\n    "created": 1796233311458,\n    "updated": 1796233311656\n  }\n}');
    expect(s?.oursLabel).toBe('HEAD');
    expect(s?.theirsLabel).toBe('feat');
    expect(s?.ours).not.toContain('base d3');
  });

  it('gives the merge base when every hunk has one, and none under the default style', () => {
    expect(splitConflict(DIFF3)?.base).toBe('{\n  "value": "base d3",\n  "meta": {\n    "created": 1796233311458,\n    "updated": 1796233311458\n  }\n}');
    expect(splitConflict(MERGE)?.base).toBeUndefined();
  });

  it('zdiff3: the shared lines moved out of the hunk, the base kept in it', () => {
    const ZDIFF3 = '{\n<<<<<<< HEAD\n  "y": "j"\n||||||| 53cc926\n  "x": "k",\n  "y": "j"\n=======\n  "x": "k",\n  "y": "j",\n  "z": "m"\n>>>>>>> feat\n}\n';
    expect(splitConflict(ZDIFF3)).toEqual({
      ours: '{\n  "y": "j"\n}\n',
      theirs: '{\n  "x": "k",\n  "y": "j",\n  "z": "m"\n}\n',
      base: '{\n  "x": "k",\n  "y": "j"\n}\n',
      oursLabel: 'HEAD',
      theirsLabel: 'feat',
    });
  });

  it('keeps CRLF line endings on both sides, and reads markers ending in CRLF', () => {
    const crlf = MERGE.replace(/\n/g, '\r\n');
    const s = splitConflict(crlf);
    expect(s?.ours).toBe(OURS.replace(/\n/g, '\r\n'));
    expect(s?.theirs).toBe(THEIRS.replace(/\n/g, '\r\n'));
  });

  it('an add/add conflict of a whole file, with a trailing newline', () => {
    const s = splitConflict('<<<<<<< HEAD\n{"value":"a"}\n=======\n{"value":"b"}\n>>>>>>> other\n');
    expect(s).toEqual({ ours: '{"value":"a"}\n', theirs: '{"value":"b"}\n', oursLabel: 'HEAD', theirsLabel: 'other' });
  });

  it('markers with no label give no label', () => {
    expect(splitConflict('<<<<<<<\na\n=======\nb\n>>>>>>>\n')).toEqual({ ours: 'a\n', theirs: 'b\n' });
  });

  it('gives nothing for markers out of order, nested, unterminated, or no hunk at all', () => {
    expect(splitConflict('{"value":"x"}')).toBeUndefined();
    expect(splitConflict('<<<<<<< a\nx\n=======\ny\n')).toBeUndefined();                       // unterminated
    expect(splitConflict('<<<<<<< a\n<<<<<<< b\nx\n=======\ny\n>>>>>>> c\n')).toBeUndefined();  // nested
    expect(splitConflict('x\n=======\ny\n')).toBeUndefined();                                  // a split outside a hunk
    expect(splitConflict('<<<<<<< a\nx\n>>>>>>> b\n')).toBeUndefined();                       // no split
    expect(splitConflict('>>>>>>> b\n')).toBeUndefined();
    expect(splitConflict('<<<<<<< a\nx\n=======\ny\n||||||| base\nz\n>>>>>>> b\n')).toBeUndefined(); // base after the split
  });

  it('a line that only starts like a marker is content: 8 marks, or text after =======', () => {
    const s = splitConflict('<<<<<<< a\n======== not a split\n=======\n>>>>>>>> not a close\n>>>>>>> b\n');
    expect(s).toEqual({ ours: '======== not a split\n', theirs: '>>>>>>>> not a close\n', oursLabel: 'a', theirsLabel: 'b' });
    expect(splitConflict('<<<<<<< a\nx\n======= y\n>>>>>>> b\n')).toBeUndefined();
  });
});

describe('alias maps, name by name', () => {
  it('a real merge: one side replaced the alias of an entry (one alias per entry), the other added one elsewhere', () => {
    const ours = { ma: 'arch.store' };
    const theirs = { fa: 'k2', st: 'arch.store' };
    expect(aliasClashes(ours, theirs)).toEqual([{ kind: 'target', target: 'arch.store', ours: ['ma'], theirs: ['st'] }]);
    expect(mergeAliases(ours, theirs)).toEqual({ ma: 'arch.store', fa: 'k2' });
    expect(mergeAliases(theirs, ours)).toEqual({ fa: 'k2', st: 'arch.store' });
  });

  it('one name pointed at two entries is a clash of the name (and of the target that loses it)', () => {
    const ours = { a: 'x', b: 'y' };
    const theirs = { a: 'y' };
    expect(aliasClashes(ours, theirs)).toEqual([
      { kind: 'name', name: 'a', ours: 'x', theirs: 'y' },
      { kind: 'target', target: 'y', ours: ['b'], theirs: ['a'] },
    ]);
    expect(mergeAliases(ours, theirs)).toEqual({ a: 'x', b: 'y' });
    expect(mergeAliases(theirs, ours)).toEqual({ a: 'y' });
  });

  it('with no clash the merge is the union, whichever side is kept', () => {
    const ours = { a: 'x', same: 's' };
    const theirs = { b: 'y', same: 's' };
    expect(aliasClashes(ours, theirs)).toEqual([]);
    expect(mergeAliases(ours, theirs)).toEqual({ a: 'x', b: 'y', same: 's' });
    expect(mergeAliases(theirs, ours)).toEqual({ a: 'x', b: 'y', same: 's' });
  });

  it('a target both sides name alike is no clash, even with two names', () => {
    expect(aliasClashes({ p: 't', q: 't' }, { q: 't', p: 't' })).toEqual([]);
  });

  it('with the base, an alias one side removed (its entry went) stays removed while the other side adds one', () => {
    const base = { x: 'k', y: 'j' };
    const ours = { y: 'j' };
    const theirs = { x: 'k', y: 'j', z: 'm' };
    expect(aliasClashes(ours, theirs, base)).toEqual([]);
    expect(mergeAliases(ours, theirs, base)).toEqual({ y: 'j', z: 'm' });
    expect(mergeAliases(theirs, ours, base)).toEqual({ y: 'j', z: 'm' });
    // Without it, the union brings `x` back: nothing says which side changed.
    expect(mergeAliases(ours, theirs)).toEqual({ y: 'j', x: 'k', z: 'm' });
  });

  it('with the base, the side that replaced an alias wins over the side that left it: no clash', () => {
    const base = { st: 'arch.store' };
    expect(aliasClashes({ ma: 'arch.store' }, { fa: 'k2', st: 'arch.store' }, base)).toEqual([]);
    expect(mergeAliases({ ma: 'arch.store' }, { fa: 'k2', st: 'arch.store' }, base)).toEqual({ ma: 'arch.store', fa: 'k2' });
    expect(mergeAliases({ fa: 'k2', st: 'arch.store' }, { ma: 'arch.store' }, base)).toEqual({ fa: 'k2', ma: 'arch.store' });
  });

  it('with the base, one side changing a name the other removed is a clash; the kept side decides, removal included', () => {
    const base = { n: 'x' };
    expect(aliasClashes({ n: 'y' }, {}, base)).toEqual([{ kind: 'name', name: 'n', ours: 'y', theirs: undefined }]);
    expect(mergeAliases({ n: 'y' }, {}, base)).toEqual({ n: 'y' });
    expect(mergeAliases({}, { n: 'y' }, base)).toEqual({});
  });

  it('with the base, two sides each giving an entry a new name is a clash', () => {
    expect(aliasClashes({ a: 't' }, { b: 't' }, {})).toEqual([{ kind: 'target', target: 't', ours: ['a'], theirs: ['b'] }]);
    expect(mergeAliases({ a: 't' }, { b: 't' }, {})).toEqual({ a: 't' });
  });

  it('an entry the sides named differently keeps the kept side\'s name, even one the other side removed', () => {
    // Legacy data with two names for one entry: ours dropped `b`, theirs dropped both and named it `c`.
    const base = { a: 't', b: 't' };
    expect(aliasClashes({ a: 't' }, { c: 't' }, base)).toEqual([{ kind: 'target', target: 't', ours: ['a'], theirs: ['c'] }]);
    expect(mergeAliases({ a: 't' }, { c: 't' }, base)).toEqual({ a: 't' });
    expect(mergeAliases({ c: 't' }, { a: 't' }, base)).toEqual({ c: 't' });
  });

  it('names an object inherits are names like any other', () => {
    expect(aliasClashes({ toString: 'a' }, { toString: 'b' })).toEqual([
      { kind: 'name', name: 'toString', ours: 'a', theirs: 'b' },
    ]);
    expect(mergeAliases({}, { constructor: 'k' })).toEqual({ constructor: 'k' });
    const proto = JSON.parse('{"__proto__": "k"}') as Record<string, string>;
    const merged = mergeAliases({ a: 'x' }, proto);
    expect(Object.keys(merged).sort()).toEqual(['__proto__', 'a']);
    expect(Object.getPrototypeOf(merged)).toBe(Object.prototype);
  });
});

describe('unmergedNamed (review R5)', () => {
  const s = { 1: 'a', 2: 'b' };
  it('the exact name wins over one that differs by case, wherever git lists it', () => {
    expect(unmergedNamed(new Map([['Foo.json', { 2: 'x' }], ['foo.json', s]]), 'foo.json')).toEqual(['foo.json', s]);
  });
  it('else the only name that differs by case alone; none when two do, or none at all', () => {
    expect(unmergedNamed(new Map([['Foo.json', s]]), 'foo.json')).toEqual(['Foo.json', s]);
    expect(unmergedNamed(new Map([['Foo.json', s], ['FOO.json', s]]), 'foo.json')).toBeUndefined();
    expect(unmergedNamed(new Map(), 'foo.json')).toBeUndefined();
    expect(unmergedNamed(undefined, 'foo.json')).toBeUndefined();
  });
});
