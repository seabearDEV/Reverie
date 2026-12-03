// #189 slice 3, review of #320: what a removal's reply cascade decides from
// the store as it stands under the lock, called in-process so the state at
// the lock can be set up exactly (the commands refuse most of it earlier,
// outside the lock, which a concurrent merge can slip past).
//
// - An entry file the scan under the lock cannot read, under the key being
//   removed, refuses the removal (#305 L62): nothing is written, and every
//   thread stays.
// - `rm` of an invalid file (#305 L17) deletes that file, and its thread goes.
// - Handoff notes have no post by design (slice 6): a removal of the
//   namespace they sit in leaves them; a removal of the handoff entry itself
//   takes them.
import fs from 'fs';
import path from 'path';
import { removeValue } from '../storage';
import { StoreUnreadableError } from '../utils/unreadable';
import { REPLIES_DIR, writeReply } from '../utils/replies';
import { useTempGlobalStore, seed } from './helpers/interleave';

const tmp = useTempGlobalStore();

afterEach(() => {
  process.exitCode = 0;
});

function reply(key: string): void {
  writeReply(tmp.storeDir, { key, type: 'note', text: `on ${key}`, by: 'ada-e814' });
}

/** The keys the reply files in the global store name, sorted. */
function threads(): string[] {
  const dir = path.join(tmp.storeDir, REPLIES_DIR);
  return fs.existsSync(dir) ? fs.readdirSync(dir).map(n => n.slice(0, n.lastIndexOf('@'))).sort() : [];
}

const CONFLICT = '<<<<<<< ours\n{"value":"a"}\n=======\n{"value":"b"}\n>>>>>>> theirs\n';

describe('a removal keeps the thread of a post it leaves on disk', () => {
  it('an unreadable entry under the removed namespace refuses the removal under the lock (#305 L62); every thread stays', () => {
    seed({ entries: { ns: { x: 'x', y: 'y' }, other: 'o' } });
    reply('ns.x');
    reply('ns.y');
    reply('other');
    // A merge wrote markers into ns.y after the command checked the subtree.
    fs.writeFileSync(path.join(tmp.storeDir, 'ns.y.json'), CONFLICT);
    let outcome: { done: number } | undefined;
    expect(() => removeValue('ns', 'global', { onReplies: o => { outcome = o; } })).toThrow(StoreUnreadableError);
    expect(fs.readFileSync(path.join(tmp.storeDir, 'ns.y.json'), 'utf8')).toBe(CONFLICT);
    expect(fs.existsSync(path.join(tmp.storeDir, 'ns.x.json'))).toBe(true);
    expect(threads()).toEqual(['ns.x', 'ns.y', 'other']);
    expect(outcome).toBeUndefined();
  });

  it('rm of an invalid file takes its own thread: that file is the one deleted', () => {
    seed({ entries: { bad: 'b', other: 'o' } });
    reply('bad');
    reply('other');
    fs.writeFileSync(path.join(tmp.storeDir, 'bad.json'), '{"value": ');
    expect(removeValue('bad', 'global', { invalidFile: true })).toBe(true);
    expect(fs.existsSync(path.join(tmp.storeDir, 'bad.json'))).toBe(false);
    expect(threads()).toEqual(['other']);
  });
});

describe('handoff notes with no post', () => {
  it('stay when the namespace they sit in is removed', () => {
    seed({ entries: { context: { initialized: 'yes', other: 'o' } } });
    reply('context.next_session');
    reply('context.other');
    expect(removeValue('context', 'global')).toBe(true);
    expect(threads()).toEqual(['context.next_session']);
  });

  it('go with the handoff entry when there is one', () => {
    seed({ entries: { context: { next_session: 'post', other: 'o' } } });
    reply('context.next_session');
    expect(removeValue('context', 'global')).toBe(true);
    expect(threads()).toEqual([]);
  });

  it('go with an invalid handoff file that rm deletes (#320 confirmation pass)', () => {
    seed({ entries: { context: { next_session: 'post', other: 'o' } } });
    reply('context.next_session');
    fs.writeFileSync(path.join(tmp.storeDir, 'context.next_session.json'), '{"value": ');
    expect(removeValue('context.next_session', 'global', { invalidFile: true })).toBe(true);
    expect(threads()).toEqual([]);
  });

  it('go with a handoff entry spelled in another case (#320 confirmation pass)', () => {
    seed({ entries: { Context: { Next_Session: 'post' }, other: 'o' } });
    reply('context.next_session');
    expect(removeValue('Context.Next_Session', 'global')).toBe(true);
    expect(threads()).toEqual([]);
  });
});
