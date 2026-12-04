import {
  partitionByTier,
  resolvePinnedNamespaces,
  isContextTier,
  DEFAULT_PINNED_NAMESPACES,
  PINNED_CONFIG_KEY,
  ESSENTIAL_PREFIXES,
  composeContext,
  contextLines,
  MCP_HINTS,
  type ComposeOptions,
} from '../commands/context';
import { getStalenessTag } from '../store';

const flat: Record<string, string> = {
  'project.name': 'test',
  'project.stack': 'Node.js',
  'commands.build': 'npm run build',
  'conventions.tests': 'Vitest',
  'arch.storage': 'Unified data.json',
  'arch.mcp': 'MCP SDK',
  'files.entry': 'src/index.ts',
  'context.ci': 'GitHub Actions',
  'deps.express': 'Express',
};

describe('partitionByTier (#188)', () => {
  const pinned = resolvePinnedNamespaces(flat).prefixes;

  it('full tier puts everything in full', () => {
    const r = partitionByTier(flat, 'full', pinned);
    expect(r.full).toEqual(flat);
    expect(r.rest).toEqual({});
  });

  it('essential tier renders the pinned namespaces only', () => {
    const r = partitionByTier(flat, 'essential', pinned);
    expect(Object.keys(r.full).sort()).toEqual(['commands.build', 'conventions.tests', 'project.name', 'project.stack']);
    expect(r.rest).toEqual({});
  });

  it('standard tier indexes everything else, arch.* included', () => {
    const r = partitionByTier(flat, 'standard', pinned);
    expect(Object.keys(r.full).length).toBe(4);
    expect(Object.keys(r.rest).sort()).toEqual(['arch.mcp', 'arch.storage', 'context.ci', 'deps.express', 'files.entry']);
  });

  it('handles empty input', () => {
    expect(partitionByTier({}, 'full', pinned)).toEqual({ full: {}, rest: {} });
    expect(partitionByTier({}, 'essential', pinned)).toEqual({ full: {}, rest: {} });
    expect(partitionByTier({}, 'standard', pinned)).toEqual({ full: {}, rest: {} });
  });
});

describe('resolvePinnedNamespaces (#188)', () => {
  it('defaults to project/commands/conventions', () => {
    const r = resolvePinnedNamespaces({});
    expect(r.namespaces).toEqual([...DEFAULT_PINNED_NAMESPACES]);
    expect(r.prefixes).toEqual([...ESSENTIAL_PREFIXES]);
    expect(r.prefixes).toEqual(['project.', 'commands.', 'conventions.']);
    expect(r.warning).toBeUndefined();
  });

  it('reads a comma-separated override from system.bootstrap.pinned', () => {
    const r = resolvePinnedNamespaces({ [PINNED_CONFIG_KEY]: 'conventions, commands., context' });
    expect(r.namespaces).toEqual(['conventions', 'commands', 'context']);
    expect(r.prefixes).toEqual(['conventions.', 'commands.', 'context.']);
    expect(r.warning).toBeUndefined();
  });

  it('dedupes repeated names', () => {
    const r = resolvePinnedNamespaces({ [PINNED_CONFIG_KEY]: 'context,context' });
    expect(r.namespaces).toEqual(['context']);
  });

  it('falls back to the default set with a warning on an unusable value', () => {
    const empty = resolvePinnedNamespaces({ [PINNED_CONFIG_KEY]: ' , ' });
    expect(empty.namespaces).toEqual([...DEFAULT_PINNED_NAMESPACES]);
    expect(empty.warning).toContain(PINNED_CONFIG_KEY);
    const bad = resolvePinnedNamespaces({ [PINNED_CONFIG_KEY]: 'a b/c' });
    expect(bad.namespaces).toEqual([...DEFAULT_PINNED_NAMESPACES]);
    expect(bad.warning).toBeDefined();
  });
});

describe('isContextTier', () => {
  it('accepts the three tiers and rejects anything else', () => {
    expect(isContextTier('essential')).toBe(true);
    expect(isContextTier('standard')).toBe(true);
    expect(isContextTier('full')).toBe(true);
    expect(isContextTier('bogus')).toBe(false);
    expect(isContextTier('')).toBe(false);
  });
});

// #305 F20: a key may be named like an Object.prototype member
// (context.prototypeKeys). The front page tested membership with `in`, so
// `toString` printed as the native function and essential listed it.
describe('keys named like prototype members on the front page (#305 F20)', () => {
  const flat = { 'project.name': 'p', toString: 'ts value', valueOf: 'vo value', 'arch.a': 'x'.repeat(300) };
  const opts = (over: Partial<ComposeOptions> = {}): ComposeOptions => ({
    tier: 'standard', meta: {}, aliases: {}, budgetBytes: 1_000_000, gistChars: 160, hints: MCP_HINTS, ...over,
  });
  const linesOf = (p: ReturnType<typeof composeContext>) => contextLines(p, {}).map(l => `${l.key}: ${l.text}`);

  it('standard: their values, indexed', () => {
    const p = composeContext(flat, opts());
    expect(linesOf(p)).toEqual(['project.name: p', 'toString: ts value', 'valueOf: vo value', `arch.a: ${'x'.repeat(160)}… [+140B]`]);
    expect(linesOf(p).join('\n')).not.toContain('native code');
  });

  it('essential: the pinned entries alone', () => {
    const p = composeContext(flat, opts({ tier: 'essential' }));
    expect(p.order).toEqual(['project.name']);
    expect(linesOf(p)).toEqual(['project.name: p']);
  });

  it('a budget that sheds does not throw; they are sized as their own values', () => {
    // No shed rule names them (they have no namespace), so they stay, cut as every index line is.
    const p = composeContext(flat, opts({ budgetBytes: 10 }));
    expect(p.shed.map(s => s.label)).toEqual(['arch.*']);
    expect(p.order).toEqual(['project.name', 'toString', 'valueOf']);
    expect(linesOf(p).join('\n')).not.toContain('native code');
  });

  it('an untracked one is tagged [untracked]', () => {
    expect(getStalenessTag('toString', {})).toBe(' [untracked]');
    expect(getStalenessTag('valueOf', { 'project.name': Date.now() })).toBe(' [untracked]');
  });
});

// #305 F54: a text page (MCP, the CLI without -p) prints a value's further
// lines indented two spaces, and a carriage return as a line break; it is
// sized as printed. -p and --json print values as stored, and are sized so.
describe('a text page sizes a value\'s further lines as printed (#305 F54)', () => {
  const page = { 'project.a': `one\n${'two '.repeat(50)}\r${'three '.repeat(50)}`, 'project.b': 'b' };
  const opts = (budgetBytes: number, textPage: boolean): ComposeOptions => ({
    tier: 'standard', meta: {}, aliases: {}, budgetBytes, gistChars: 160, hints: MCP_HINTS, textPage,
  });
  const demoted = (budget: number, textPage: boolean) => composeContext(page, opts(budget, textPage)).demoted.length > 0;
  /** The smallest budget the page fits without a demotion. */
  const fits = (textPage: boolean): number => {
    let lo = 1, hi = 100_000;
    while (lo < hi) {
      const mid = Math.floor((lo + hi) / 2);
      if (demoted(mid, textPage)) lo = mid + 1; else hi = mid;
    }
    return hi;
  };

  it('two further lines cost the text page four bytes more; the exact page is sized as before', () => {
    const exact = fits(false);
    expect(fits(true)).toBe(exact + 4);
    expect(demoted(exact, true)).toBe(true);
    expect(demoted(exact, false)).toBe(false);
  });

  it('the payload keeps the value as stored (JSON result.entries)', () => {
    const p = composeContext(page, opts(100_000, true));
    expect(p.full['project.a']).toBe(page['project.a']);
  });
});
