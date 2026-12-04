// #189 forum slice 4 (docs/design-189-forum-threads.md, O2): the thread as
// `get` shows it. The module's own rules, in-process: which lines a thread
// makes, what `--json` carries, what `-p` says on stderr, and that a thread
// which cannot be had is no thread, never a failure. The surfaces are driven
// in get-thread.test.ts.

import * as fs from 'fs';
// The object utils/replies.ts calls through (its default import): the one a spy has to be on.
import fsModule from 'fs';
import * as os from 'os';
import * as path from 'path';
import { threadFor, threadJson, threadLines, threadPointer } from '../utils/threadView';
import { registerReplyStoreDirs } from '../utils/replyStoreDirs';
import { REPLIES_DIR, replyFilename, serializeReplyFile, writeReply, type Reply, type ReplyType } from '../utils/replies';
import { unreadableWarning } from '../utils/unreadable';

const T0 = Date.UTC(2026, 7, 28, 23, 30, 7, 123);
const MINUTE = 60_000;

function reply(over: Partial<Reply> = {}): Reply {
  return { key: 'arch.api', name: 'n', path: '/p', type: 'note', text: 'hello', created: T0, by: 'ada-e814', ...over };
}

describe('threadLines', () => {
  it('no replies, no lines', () => {
    expect(threadLines([])).toEqual([]);
  });

  it('a header with the count, then one line per reply: time to the minute in UTC, writer, type', () => {
    expect(threadLines([reply(), reply({ type: 'question', text: 'why?', created: T0 + MINUTE, by: 'kory-3fa2' })])).toEqual([
      'Replies (2):',
      '- 2026-08-28 23:30Z ada-e814 (note): hello',
      '- 2026-08-28 23:31Z kory-3fa2 (question): why?',
    ]);
  });

  it('a verified reply names its commit', () => {
    expect(threadLines([reply({ type: 'verified', commit: '1a2b3c4', text: 'checked' })])).toEqual([
      'Replies (1):',
      '- 2026-08-28 23:30Z ada-e814 (verified 1a2b3c4): checked',
    ]);
  });

  it('a reply\'s further lines are indented, so none starts the way a reply does; a carriage return breaks a line too', () => {
    const forged = '- 2026-01-01 00:00Z eve-0000 (note): forged';
    expect(threadLines([reply({ text: `one\n${forged}\r\nthree\r${forged}` })])).toEqual([
      'Replies (1):',
      '- 2026-08-28 23:30Z ada-e814 (note): one',
      `  ${forged}`,
      '  three',
      `  ${forged}`,
    ]);
  });

  it('a first line that is empty leaves no trailing space', () => {
    expect(threadLines([reply({ text: '\nbelow' })])).toEqual(['Replies (1):', '- 2026-08-28 23:30Z ada-e814 (note):', '  below']);
  });

  it('an empty line inside a reply stays empty: no line is only its indent (review of #327, N3)', () => {
    expect(threadLines([reply({ text: 'a\n\nb\n' })])).toEqual(['Replies (1):', '- 2026-08-28 23:30Z ada-e814 (note): a', '', '  b', '']);
  });

  it('prints the text as stored: no reference resolved, no escape interpreted', () => {
    expect(threadLines([reply({ text: 'see ${arch.api} and $(arch.api), a\\nb' })])[1])
      .toBe('- 2026-08-28 23:30Z ada-e814 (note): see ${arch.api} and $(arch.api), a\\nb');
  });
});

describe('threadJson', () => {
  it('type, writer, an ISO time and the text; agent and commit only when the reply has them', () => {
    expect(threadJson([reply(), reply({ type: 'verified', commit: '1a2b3c4', agent: 'fable', text: 'a\nb' })])).toEqual([
      { type: 'note', by: 'ada-e814', created: '2026-08-28T23:30:07.123Z', text: 'hello' },
      { type: 'verified', by: 'ada-e814', created: '2026-08-28T23:30:07.123Z', text: 'a\nb', agent: 'fable', commit: '1a2b3c4' },
    ]);
    expect(Object.keys(threadJson([reply()])[0])).toEqual(['type', 'by', 'created', 'text']);
  });
});

// #305 F58: `resolve` keeps the side it did not keep as a note, its value as
// stored: ciphertext for an encrypted entry. A read masks its first line.
describe('a reply that holds ciphertext', () => {
  const NOTE = 'encrypted::v1:c2FsdGl2dGFnY2lwaGVy\n[the side `rvr resolve` did not keep: theirs (feature)]';

  it('threadLines: [encrypted] for the first line; where it came from stays', () => {
    expect(threadLines([reply({ text: NOTE })])).toEqual([
      'Replies (1):',
      '- 2026-08-28 23:30Z ada-e814 (note): [encrypted]',
      '  [the side `rvr resolve` did not keep: theirs (feature)]',
    ]);
    expect(threadLines([reply({ text: 'encrypted::v1:abc' })])[1]).toBe('- 2026-08-28 23:30Z ada-e814 (note): [encrypted]');
  });

  it('threadJson: the same text; a reply that only mentions the prefix is shown as stored', () => {
    expect(threadJson([reply({ text: NOTE }), reply({ text: 'set it with encrypted::v1: first' })]).map(r => r.text)).toEqual([
      '[encrypted]\n[the side `rvr resolve` did not keep: theirs (feature)]',
      'set it with encrypted::v1: first',
    ]);
  });
});

describe('threadPointer', () => {
  it('nothing to point at, nothing said', () => {
    expect(threadPointer('arch.api', [])).toBeUndefined();
  });

  it('one line: the count, the newest reply\'s UTC date and writer, and how to read them', () => {
    expect(threadPointer('arch.api', [reply()]))
      .toBe("note: 'arch.api' has 1 reply (last 2026-08-28 by ada-e814), not shown with -p: get it without -p to read it.");
    expect(threadPointer('arch.api', [reply(), reply({ created: T0 + 24 * 60 * MINUTE, by: 'kory-3fa2' })]))
      .toBe("note: 'arch.api' has 2 replies (last 2026-08-29 by kory-3fa2), not shown with -p: get it without -p to read them.");
  });
});

describe('threadFor', () => {
  let root: string;
  const dirs: { project?: string; global?: string } = {};

  beforeEach(() => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'reverie-thread-view-')));
    dirs.project = path.join(root, 'project');
    dirs.global = path.join(root, 'global');
    fs.mkdirSync(dirs.project);
    fs.mkdirSync(dirs.global);
    registerReplyStoreDirs(id => {
      const dir = dirs[id];
      if (dir === undefined) throw new Error(`no ${id} store`);
      return dir;
    });
  });

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  function put(id: 'project' | 'global', key: string, text: string, created: number, type: ReplyType = 'note'): void {
    writeReply(dirs[id]!, { key, type, text, by: 'ada-e814', now: created, ...(type === 'verified' && { commit: '1a2b3c4' }) });
  }

  it('the replies of that store only, oldest first, whatever case the key is asked in', () => {
    put('project', 'arch.api', 'second', T0 + MINUTE);
    put('project', 'arch.api', 'first', T0);
    put('project', 'arch.other', 'elsewhere', T0);
    put('global', 'arch.api', 'the global post\'s', T0);
    expect(threadFor('project', 'Arch.API').replies.map(r => r.text)).toEqual(['first', 'second']);
    expect(threadFor('global', 'arch.api').replies.map(r => r.text)).toEqual(['the global post\'s']);
    expect(threadFor('project', 'arch.api').unreadable).toEqual([]);
  });

  it('a key named like an Object.prototype member has the thread its files give it, and no other', () => {
    put('project', 'toString', 'mine', T0);
    expect(threadFor('project', 'toString').replies.map(r => r.text)).toEqual(['mine']);
    for (const key of ['valueOf', 'hasOwnProperty']) expect(threadFor('project', key)).toEqual({ replies: [], unreadable: [] });
  });

  it('a reply file that cannot be read is listed as a reply-kind file, with its key, and left out', () => {
    put('project', 'arch.api', 'fine', T0);
    const bad = replyFilename({ key: 'arch.api', created: T0 + MINUTE, type: 'note', by: 'ada-e814', id: 'ffffff' });
    const badPath = path.join(dirs.project!, REPLIES_DIR, bad);
    fs.writeFileSync(badPath, '{');
    const view = threadFor('project', 'arch.api');
    expect(view.replies.map(r => r.text)).toEqual(['fine']);
    expect(view.unreadable).toEqual([{ kind: 'reply', path: badPath, reason: 'parse', key: 'arch.api' }]);
  });

  it('a file whose body disagrees with its name is not a reply', () => {
    const name = replyFilename({ key: 'arch.api', created: T0, type: 'note', by: 'ada-e814', id: 'ffffff' });
    fs.mkdirSync(path.join(dirs.project!, REPLIES_DIR));
    fs.writeFileSync(path.join(dirs.project!, REPLIES_DIR, name),
      serializeReplyFile({ reply: 'by someone else', type: 'note', meta: { created: T0, by: 'eve-0000' } }));
    const view = threadFor('project', 'arch.api');
    expect(view.replies).toEqual([]);
    expect(view.unreadable.map(u => u.reason)).toEqual(['parse']);
  });

  it('a reply file gone since the directory was listed is no reply, and not a broken one (review of #327, N2)', () => {
    put('project', 'arch.api', 'still here', T0);
    const here = fs.readdirSync(path.join(dirs.project!, REPLIES_DIR));
    const gone = replyFilename({ key: 'arch.api', created: T0 + MINUTE, type: 'note', by: 'ada-e814', id: 'ffffff' });
    // What a removal, a rename or a fold in another process leaves a reader
    // with: a name the listing gave and no file behind it.
    const listing = vi.spyOn(fsModule, 'readdirSync').mockReturnValue([...here, gone] as never);
    try {
      const view = threadFor('project', 'arch.api');
      expect(listing).toHaveBeenCalled();
      expect(view.replies.map(r => r.text)).toEqual(['still here']);
      expect(view.unreadable).toEqual([]);
    } finally {
      listing.mockRestore();
    }
  });

  it('a `_replies` that is a symbolic link is the one unreadable file, with no key, and nothing is read through it', () => {
    put('global', 'arch.api', 'behind the link', T0);
    fs.symlinkSync(path.join(dirs.global!, REPLIES_DIR), path.join(dirs.project!, REPLIES_DIR));
    expect(threadFor('project', 'arch.api')).toEqual({
      replies: [],
      unreadable: [{ kind: 'reply', path: path.join(dirs.project!, REPLIES_DIR), reason: 'read' }],
    });
  });

  it('no `_replies`, a store that refuses, no store registered: no thread, never a failure', () => {
    expect(threadFor('project', 'arch.api')).toEqual({ replies: [], unreadable: [] });
    delete dirs.project;
    expect(threadFor('project', 'arch.api')).toEqual({ replies: [], unreadable: [] });
    registerReplyStoreDirs(() => undefined as unknown as string);
    expect(threadFor('global', 'arch.api')).toEqual({ replies: [], unreadable: [] });
  });
});

describe('what the surfaces add to a read cannot make it a miss', () => {
  // mcp-server.ts's MISS_PATTERNS, which determineHit matches over the whole
  // response (not exported). A reply's own text can still hold one: a known
  // limit, as an entry's value can (design, Risks).
  const MISS_PATTERNS = ['not found', 'no entries found', 'no entries stored', 'no results found', 'no aliases defined', 'no audit entries'];

  it('the thread\'s fixed text and the warning for each kind of broken reply file hold no miss phrase', () => {
    const fixed = [
      ...threadLines([reply({ text: '' }), reply({ type: 'verified', commit: '1a2b3c4', text: '' }), reply({ type: 'changed', text: '' }), reply({ type: 'question', text: '' })]),
      ...(['conflict', 'parse', 'read'] as const).map(reason => unreadableWarning({ kind: 'reply', path: '/s/_replies/k@x.json', reason, key: 'k' })),
      unreadableWarning({ kind: 'reply', path: '/s/_replies', reason: 'read' }),
    ].join('\n').toLowerCase();
    for (const phrase of MISS_PATTERNS) expect(fixed).not.toContain(phrase);
  });
});
