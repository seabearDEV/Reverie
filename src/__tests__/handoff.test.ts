import { describe, it, expect } from 'vitest';
import {
  HANDOFF_EARLIER_MAX,
  HANDOFF_KEY,
  HANDOFF_STALE_DAYS,
  buildHandoffBanner,
  formatHandoffAge,
} from '../utils/handoff';
import { handoffPostKey } from '../commands/context';

describe('formatHandoffAge', () => {
  it('returns "just now" for sub-minute ages', () => {
    expect(formatHandoffAge(0)).toBe('just now');
    expect(formatHandoffAge(59_999)).toBe('just now');
  });

  it('formats minutes under an hour', () => {
    expect(formatHandoffAge(60_000)).toBe('1m ago');
    expect(formatHandoffAge(30 * 60_000)).toBe('30m ago');
    expect(formatHandoffAge(59 * 60_000)).toBe('59m ago');
  });

  it('formats hours under a day', () => {
    expect(formatHandoffAge(60 * 60_000)).toBe('1h ago');
    expect(formatHandoffAge(3 * 60 * 60_000)).toBe('3h ago');
    expect(formatHandoffAge(23 * 60 * 60_000)).toBe('23h ago');
  });

  it('formats days beyond that', () => {
    expect(formatHandoffAge(24 * 60 * 60_000)).toBe('1d ago');
    expect(formatHandoffAge(7 * 24 * 60 * 60_000)).toBe('7d ago');
    expect(formatHandoffAge(42 * 24 * 60 * 60_000)).toBe('42d ago');
  });
});

describe('buildHandoffBanner', () => {
  const now = Date.UTC(2026, 3, 23, 12, 0, 0);

  it('returns undefined when the handoff key is absent', () => {
    const result = buildHandoffBanner({ 'project.name': 'foo' }, {}, now);
    expect(result).toBeUndefined();
  });

  it('renders a single-line handoff with age', () => {
    const threeHoursAgo = now - 3 * 60 * 60_000;
    const result = buildHandoffBanner(
      { [HANDOFF_KEY]: 'Picked up from the #91 design; ready to code.' },
      { [HANDOFF_KEY]: threeHoursAgo },
      now,
    );
    expect(result).toBeDefined();
    expect(result!.lines[0]).toBe('→ Handoff from previous session (3h ago):');
    expect(result!.lines[1]).toBe('  Picked up from the #91 design; ready to code.');
    expect(result!.isStale).toBe(false);
    expect(result!.ageDays).toBe(0);
  });

  it('indents each line of a multi-line handoff', () => {
    const fifteenMinAgo = now - 15 * 60_000;
    const value = 'Line 1\nLine 2\nLine 3';
    const result = buildHandoffBanner(
      { [HANDOFF_KEY]: value },
      { [HANDOFF_KEY]: fifteenMinAgo },
      now,
    );
    expect(result!.lines).toEqual([
      '→ Handoff from previous session (15m ago):',
      '  Line 1',
      '  Line 2',
      '  Line 3',
    ]);
  });

  it('marks handoff stale at the 7-day threshold', () => {
    const sevenDaysAgo = now - HANDOFF_STALE_DAYS * 24 * 60 * 60_000;
    const result = buildHandoffBanner(
      { [HANDOFF_KEY]: 'old note' },
      { [HANDOFF_KEY]: sevenDaysAgo },
      now,
    );
    expect(result!.isStale).toBe(true);
    expect(result!.ageDays).toBe(7);
    expect(result!.lines[0]).toBe('→ Handoff from previous session (7d ago) [likely stale — 7d]:');
  });

  it('does not mark stale at 6 days', () => {
    const sixDaysAgo = now - 6 * 24 * 60 * 60_000;
    const result = buildHandoffBanner(
      { [HANDOFF_KEY]: 'recent-ish' },
      { [HANDOFF_KEY]: sixDaysAgo },
      now,
    );
    expect(result!.isStale).toBe(false);
    expect(result!.lines[0]).toBe('→ Handoff from previous session (6d ago):');
  });

  it('labels untracked handoffs but does not mark them stale', () => {
    // No meta timestamp → we genuinely don't know the age.
    const result = buildHandoffBanner(
      { [HANDOFF_KEY]: 'hand-edited note' },
      {},
      now,
    );
    expect(result!.isStale).toBe(false);
    expect(result!.ageDays).toBeUndefined();
    expect(result!.lines[0]).toBe('→ Handoff from previous session (untracked):');
  });
});

// #215 step 2 (forum slice 6, O3): a handoff is a `note` reply on the key.
// The banner leads with the newest of the post and the notes; the others
// from the last 7 days follow as one line each, newest first.
describe('buildHandoffBanner with handoff notes', () => {
  const now = Date.UTC(2026, 11, 1, 12, 0, 0);
  const HOUR = 60 * 60_000;
  const DAY = 24 * HOUR;
  const HINT = 'rvr get context.next_session';
  const note = (text: string, ago: number, by = 'ada-e814') => ({ text, created: now - ago, by });

  it('undefined with neither a post nor a note', () => {
    expect(buildHandoffBanner({}, {}, now, { notes: [] })).toBeUndefined();
  });

  it('a post with no notes renders exactly as before, and says no writer', () => {
    const withOpts = buildHandoffBanner({ [HANDOFF_KEY]: 'a\nb' }, { [HANDOFF_KEY]: now - 3 * HOUR }, now, { notes: [], getHint: HINT });
    const without = buildHandoffBanner({ [HANDOFF_KEY]: 'a\nb' }, { [HANDOFF_KEY]: now - 3 * HOUR }, now);
    expect(withOpts).toEqual(without);
    expect(withOpts!.lines).toEqual(['→ Handoff from previous session (3h ago):', '  a', '  b']);
    expect(withOpts!.by).toBeUndefined();
    expect(withOpts!.value).toBe('a\nb');
    expect(withOpts!.earlier).toEqual([]);
  });

  it('notes and no post: the newest note leads, its writer in the header; the rest follow, newest first', () => {
    const b = buildHandoffBanner({ 'project.name': 'x' }, {}, now, {
      notes: [note('oldest', 3 * DAY, 'kory-3fa2'), note('newest\nsecond line', 5 * 60_000), note('middle', DAY + HOUR, 'bo-0001')],
      getHint: HINT,
    });
    expect(b!.lines).toEqual([
      '→ Handoff from previous session (5m ago, by ada-e814):',
      '  newest',
      '  second line',
      `  Earlier, last 7 days (${HINT}):`,
      '  - 1d ago by bo-0001: middle',
      '  - 3d ago by kory-3fa2: oldest',
    ]);
    expect(b!.value).toBe('newest\nsecond line');
    expect(b!.by).toBe('ada-e814');
    expect(b!.ageDays).toBe(0);
    expect(b!.earlier).toEqual([
      { from: 'note', created: now - DAY - HOUR, by: 'bo-0001', gist: 'middle' },
      { from: 'note', created: now - 3 * DAY, by: 'kory-3fa2', gist: 'oldest' },
    ]);
  });

  it('a newer note leads over the post, which becomes an earlier line', () => {
    const b = buildHandoffBanner({ [HANDOFF_KEY]: 'the post' }, { [HANDOFF_KEY]: now - 2 * DAY }, now, {
      notes: [note('the note', HOUR)], getHint: HINT,
    });
    expect(b!.lines).toEqual([
      '→ Handoff from previous session (1h ago, by ada-e814):',
      '  the note',
      `  Earlier, last 7 days (${HINT}):`,
      '  - 2d ago, the post: the post',
    ]);
    expect(b!.earlier).toEqual([{ from: 'post', created: now - 2 * DAY, gist: 'the post' }]);
  });

  it('a newer post leads over the notes, which become earlier lines', () => {
    const b = buildHandoffBanner({ [HANDOFF_KEY]: 'the post' }, { [HANDOFF_KEY]: now - HOUR }, now, {
      notes: [note('the note', 2 * HOUR)], getHint: HINT,
    });
    expect(b!.lines).toEqual([
      '→ Handoff from previous session (1h ago):',
      '  the post',
      `  Earlier, last 7 days (${HINT}):`,
      '  - 2h ago by ada-e814: the note',
    ]);
    expect(b!.by).toBeUndefined();
    expect(b!.value).toBe('the post');
  });

  it('a note wins a tie with the post', () => {
    const b = buildHandoffBanner({ [HANDOFF_KEY]: 'the post' }, { [HANDOFF_KEY]: now - HOUR }, now, { notes: [note('the note', HOUR)] });
    expect(b!.value).toBe('the note');
    expect(b!.earlier.map(e => e.from)).toEqual(['post']);
  });

  it('a note `resolve` kept aside leads only when nothing else can; else it is an earlier line at its own date (#305 F111)', () => {
    const aside = { ...note('the side not kept', HOUR), keptAside: true as const };
    const b = buildHandoffBanner({ [HANDOFF_KEY]: 'the post' }, { [HANDOFF_KEY]: now - 2 * HOUR }, now, {
      notes: [aside, note('a note', 3 * HOUR, 'bo-0001')], getHint: HINT,
    });
    expect(b!.lines).toEqual([
      '→ Handoff from previous session (2h ago):',
      '  the post',
      `  Earlier, last 7 days (${HINT}):`,
      '  - 1h ago by ada-e814: the side not kept',
      '  - 3h ago by bo-0001: a note',
    ]);
    // An older note of a person leads over it, and so does a post with no timestamp.
    expect(buildHandoffBanner({}, {}, now, { notes: [aside, note('older note', 2 * HOUR)] })!.value).toBe('older note');
    expect(buildHandoffBanner({ [HANDOFF_KEY]: 'hand-edited' }, {}, now, { notes: [aside] })!.value).toBe('hand-edited');
    // Alone, it leads, as F48's note dated in the future does.
    const alone = buildHandoffBanner({}, {}, now, { notes: [aside] });
    expect(alone!.value).toBe('the side not kept');
    expect(alone!.by).toBe('ada-e814');
  });

  it('a post with no timestamp loses to any note and, having no age, is not listed', () => {
    const b = buildHandoffBanner({ [HANDOFF_KEY]: 'hand-edited' }, {}, now, { notes: [note('old note', 5 * DAY)], getHint: HINT });
    expect(b!.value).toBe('old note');
    expect(b!.lines).toEqual(['→ Handoff from previous session (5d ago, by ada-e814):', '  old note']);
  });

  it('only the last 7 days are listed: 6 days yes, 7 no; the post the same', () => {
    const b = buildHandoffBanner({ [HANDOFF_KEY]: 'old post' }, { [HANDOFF_KEY]: now - 7 * DAY }, now, {
      notes: [note('lead', 0), note('six', 6 * DAY + 23 * HOUR, 'bo-0001'), note('seven', 7 * DAY, 'cy-0002')],
    });
    expect(b!.earlier.map(e => e.gist)).toEqual(['six']);
  });

  it('a stale leading note is marked as a stale post is', () => {
    const b = buildHandoffBanner({}, {}, now, { notes: [note('ancient', 9 * DAY)] });
    expect(b!.isStale).toBe(true);
    expect(b!.ageDays).toBe(9);
    expect(b!.lines[0]).toBe('→ Handoff from previous session (9d ago, by ada-e814) [likely stale — 9d]:');
  });

  it('a note breaks lines at a carriage return, as a thread does; the post keeps splitting at newlines only', () => {
    const b = buildHandoffBanner({}, {}, now, { notes: [note('one\r\ntwo\rthree', 0)] });
    expect(b!.lines.slice(1)).toEqual(['  one', '  two', '  three']);
    const p = buildHandoffBanner({ [HANDOFF_KEY]: 'one\rtwo' }, { [HANDOFF_KEY]: now }, now);
    expect(p!.lines.slice(1)).toEqual(['  one\rtwo']);
  });

  it('an earlier line is the caller\'s gist of the text, with carriage returns made newlines first', () => {
    const seen: string[] = [];
    const b = buildHandoffBanner({}, {}, now, {
      notes: [note('lead', 0), note('first\r\nsecond', HOUR)],
      gist: t => { seen.push(t); return `<${t.split('\n')[0]}>`; },
    });
    expect(seen).toEqual(['first\nsecond']);
    expect(b!.lines.at(-1)).toBe('  - 1h ago by ada-e814: <first>');
    // No hint given: the line names the window only.
    expect(b!.lines.at(-2)).toBe('  Earlier, last 7 days:');
  });

  it(`lists at most ${HANDOFF_EARLIER_MAX} earlier handoffs, then counts the rest (owner decision 2026-12-01)`, () => {
    const others = Array.from({ length: HANDOFF_EARLIER_MAX + 2 }, (_, i) => note(`other ${i + 1}`, (i + 1) * HOUR, `w${i + 1}-0000`));
    const b = buildHandoffBanner({}, {}, now, { notes: [note('lead', 0), ...others], getHint: HINT });
    expect(b!.earlier.map(e => e.gist)).toEqual(['other 1', 'other 2', 'other 3', 'other 4', 'other 5']);
    expect(b!.earlierMore).toBe(2);
    expect(b!.lines.slice(-2)).toEqual(['  - 5h ago by w5-0000: other 5', '  … and 2 more']);
    const exact = buildHandoffBanner({}, {}, now, { notes: [note('lead', 0), ...others.slice(0, HANDOFF_EARLIER_MAX)] });
    expect(exact!.earlierMore).toBe(0);
    expect(exact!.lines.at(-1)).toBe('  - 5h ago by w5-0000: other 5');
  });

  it('showsPost: the post leads or is an earlier line; otherwise it stays an entry line (#188: nothing hidden)', () => {
    const at = (postAgo: number | undefined, notes: ReturnType<typeof note>[]) => buildHandoffBanner(
      { [HANDOFF_KEY]: 'the post' }, postAgo === undefined ? {} : { [HANDOFF_KEY]: now - postAgo }, now, { notes })!.showsPost;
    expect(at(HOUR, [])).toBe(true);                                  // the post alone
    expect(at(undefined, [])).toBe(true);                             // untracked, alone: it leads
    expect(at(HOUR, [note('older', 2 * HOUR)])).toBe(true);           // the post leads
    expect(at(2 * DAY, [note('newer', 0)])).toBe(true);               // an earlier line
    expect(at(8 * DAY, [note('newer', 0)])).toBe(false);              // lost, and older than 7 days
    expect(at(undefined, [note('newer', 3 * DAY)])).toBe(false);      // lost, with no timestamp
    const crowd = Array.from({ length: HANDOFF_EARLIER_MAX }, (_, i) => note(`n${i}`, (i + 1) * HOUR, `w${i}-0000`));
    expect(at(DAY, [note('lead', 0), ...crowd])).toBe(false);         // past the cap
    expect(buildHandoffBanner({}, {}, now, { notes: [note('n', 0)] })!.showsPost).toBe(false);
  });

  describe('one dated more than 5 minutes after now leads only when every one is (#305 F48)', () => {
    const Y2030 = Date.UTC(2030, 0, 1, 12, 0, 0);

    it('a note a clone shipped from 2030 is an earlier line, dated in the future; the newest real one leads', () => {
      const b = buildHandoffBanner({ [HANDOFF_KEY]: 'the post' }, { [HANDOFF_KEY]: now - 2 * DAY }, now, {
        notes: [{ text: 'from 2030', created: Y2030, by: 'kory-3fa2' }, note('the real note', HOUR)], getHint: HINT,
      });
      expect(b!.lines).toEqual([
        '→ Handoff from previous session (1h ago, by ada-e814):',
        '  the real note',
        `  Earlier, last 7 days (${HINT}):`,
        '  - 2d ago, the post: the post',
        '  - dated in the future by kory-3fa2: from 2030',
      ]);
      expect(b!.value).toBe('the real note');
      expect(b!.future).toBeUndefined();
      expect(b!.earlier).toEqual([
        { from: 'post', created: now - 2 * DAY, gist: 'the post' },
        { from: 'note', created: Y2030, by: 'kory-3fa2', gist: 'from 2030', future: true },
      ]);
    });

    it('a post dated in 2030 does not lead either, and the banner still shows it', () => {
      const b = buildHandoffBanner({ [HANDOFF_KEY]: 'the post' }, { [HANDOFF_KEY]: Y2030 }, now, {
        notes: [note('a note', 3 * DAY)], getHint: HINT,
      });
      expect(b!.lines).toEqual([
        '→ Handoff from previous session (3d ago, by ada-e814):',
        '  a note',
        `  Earlier, last 7 days (${HINT}):`,
        '  - dated in the future, the post: the post',
      ]);
      expect(b!.showsPost).toBe(true);
    });

    it('up to 5 minutes ahead is clock skew: it leads as just now; a millisecond more does not', () => {
      const skew = 5 * 60_000;
      expect(buildHandoffBanner({}, {}, now, { notes: [note('old', HOUR), { text: 'skewed', created: now + skew, by: 'kory-3fa2' }] })!.value)
        .toBe('skewed');
      expect(buildHandoffBanner({}, {}, now, { notes: [note('old', HOUR), { text: 'ahead', created: now + skew + 1, by: 'kory-3fa2' }] })!.value)
        .toBe('old');
    });

    it('when every handoff is dated in the future, the nearest leads, dated in the future and with no age', () => {
      const b = buildHandoffBanner({ [HANDOFF_KEY]: 'the post' }, { [HANDOFF_KEY]: Y2030 + HOUR }, now, {
        notes: [{ text: 'from 2031', created: Y2030 + 400 * DAY, by: 'ada-e814' }, { text: 'from 2030', created: Y2030, by: 'kory-3fa2' }], getHint: HINT,
      });
      expect(b!.lines).toEqual([
        '→ Handoff from previous session (dated in the future, by kory-3fa2):',
        '  from 2030',
        `  Earlier, last 7 days (${HINT}):`,
        '  - dated in the future, the post: the post',
        '  - dated in the future by ada-e814: from 2031',
      ]);
      expect(b!.value).toBe('from 2030');
      expect(b!.by).toBe('kory-3fa2');
      expect(b!.future).toBe(true);
      expect(b!.ageDays).toBeUndefined();
      expect(b!.isStale).toBe(false);
      expect(b!.showsPost).toBe(true);
      // A post alone, dated ahead, leads as it did, dated in the future; a note wins a tie.
      const post = buildHandoffBanner({ [HANDOFF_KEY]: 'the post' }, { [HANDOFF_KEY]: Y2030 }, now)!;
      expect(post.lines).toEqual(['→ Handoff from previous session (dated in the future):', '  the post']);
      expect([post.value, post.by, post.future]).toEqual(['the post', undefined, true]);
      expect(buildHandoffBanner({ [HANDOFF_KEY]: 'the post' }, { [HANDOFF_KEY]: Y2030 }, now, {
        notes: [{ text: 'tied', created: Y2030, by: 'kory-3fa2' }],
      })!.value).toBe('tied');
      // Any handoff dated now beats it.
      expect(buildHandoffBanner({ [HANDOFF_KEY]: 'the post' }, { [HANDOFF_KEY]: Y2030 }, now, { notes: [note('now', 0)] })!.lines[0])
        .toBe('→ Handoff from previous session (just now, by ada-e814):');
    });
  });

  it('show: the leading text as the banner shows it, in its lines and value; an earlier line is the gist of the stored text (#305 F58)', () => {
    const seen: string[] = [];
    const b = buildHandoffBanner({}, {}, now, {
      notes: [note('secret\nwhere from', 0), note('older', HOUR)],
      show: t => t.replace('secret', '[masked]'),
      gist: t => { seen.push(t); return t; },
    });
    expect(b!.lines.slice(0, 3)).toEqual(['→ Handoff from previous session (just now, by ada-e814):', '  [masked]', '  where from']);
    expect(b!.value).toBe('[masked]\nwhere from');
    expect(seen).toEqual(['older']);
  });

  it('notes in any order; equal times keep the order given', () => {
    const t = now - HOUR;
    const b = buildHandoffBanner({}, {}, now, { notes: [{ text: 'a', created: t, by: 'x-0001' }, { text: 'b', created: t, by: 'y-0002' }] });
    expect(b!.value).toBe('b');
  });
});

// #305 F56: a post stored under another case of the key (`set
// CONTEXT.NEXT_SESSION`) is the handoff post: its thread is the handoff
// thread already (replies fold case), so the banner reads it too.
describe('the handoff post under another spelling (#305 F56)', () => {
  const now = Date.UTC(2026, 11, 1, 12, 0, 0);
  const UPPER = HANDOFF_KEY.toUpperCase();

  it('handoffPostKey: the exact key first, else the one key that folds to it, else none', () => {
    expect(handoffPostKey({ [HANDOFF_KEY]: 'a', [UPPER]: 'b' })).toBe(HANDOFF_KEY);
    expect(handoffPostKey({ 'arch.a': 'x', [UPPER]: 'b' })).toBe(UPPER);
    expect(handoffPostKey({ 'arch.a': 'x' })).toBe(HANDOFF_KEY);
    // Two spellings and neither exact: no post is the handoff post; both stay entry lines.
    expect(handoffPostKey({ [UPPER]: 'b', 'Context.Next_Session': 'c' })).toBe(HANDOFF_KEY);
    expect(handoffPostKey({ toString: 'x' })).toBe(HANDOFF_KEY);
  });

  it('buildHandoffBanner reads the post and its time under the key it is given', () => {
    const b = buildHandoffBanner({ [UPPER]: 'the upper post' }, { [UPPER]: now - 60 * 60_000 }, now, { postKey: UPPER });
    expect(b?.lines).toEqual(['→ Handoff from previous session (1h ago):', '  the upper post']);
    expect(b?.showsPost).toBe(true);
    expect(buildHandoffBanner({ [UPPER]: 'the upper post' }, {}, now)).toBeUndefined();
  });
});
