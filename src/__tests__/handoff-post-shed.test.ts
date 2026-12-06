// #305 F76: a handoff post stored under another case (`context.NEXT_SESSION`,
// which the front page reads as the post since F56) was not kept from the
// budget's shed step when the banner did not show it (a newer note leads,
// and the post has no timestamp or is older than 7 days): the page dropped
// it with the rest of context.*. The exact `context.next_session` is never
// shed; the post is the same entry under either spelling.
import { describe, it, expect } from 'vitest';
import { composeContext, MCP_HINTS, type ComposeOptions } from '../commands/context';

const opts = (over: Partial<ComposeOptions> = {}): ComposeOptions => ({
  tier: 'standard', meta: {}, aliases: {}, budgetBytes: 1_000_000, gistChars: 160, hints: MCP_HINTS, ...over,
});

describe('a post the banner does not show stays on the page under any spelling (#305 F76)', () => {
  for (const postKey of ['context.next_session', 'context.NEXT_SESSION']) {
    it(postKey, () => {
      const flat: Record<string, string> = { [postKey]: 'the post', 'project.a': 'alpha' };
      for (let i = 0; i < 60; i++) {
        flat[`context.c${String(i).padStart(2, '0')}`] = 'c'.repeat(300);
        flat[`files.f${String(i).padStart(2, '0')}`] = 'f'.repeat(300);
      }
      const notes = [{ text: 'a newer note', created: Date.now(), by: 'ada' }];
      const p = composeContext(flat, opts({ handoffNotes: notes, budgetBytes: 900 }));
      expect(p.handoff?.showsPost).toBe(false);
      expect(p.shed.map(s => s.label)).toContain('context.*');
      expect(Object.hasOwn(p.full, postKey) || Object.hasOwn(p.index, postKey)).toBe(true);
    });
  }
});
