// #305 F131, F115's class: `rvr audit`, `reverie_audit` and `rvr resolve`
// printed a value's or a reply's terminal controls raw, so a cloned store's
// value reached the terminal once it was logged (replaced, removed) or came
// in as a side of a merge. A line of it that holds a terminal control (C0
// but the tab, DEL, C1) is now spelled `$'…'`, as F115 spells a value's line
// and F117 a reply's, and a name holding a control character is spelled as
// F83 spells one. `--json`, and `audit --follow --json`'s rows, stay exact.
//
// With them, the same class on the surfaces beside them: `stats`, the
// refusals that repeat a name they were given, and a setting's value.
// A section of this file per fix.
//
// Spawns the built dist (assumes `bun run build` has run) with a private
// HOME, RVR_DATA_DIR and project directory. Every control character is
// built from its code point.

import { spawn, spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { assertDistHonorsDataDir } from './helpers/spawnGuard';
import { openMcpSession, type McpSession } from './helpers/mcpSession';
import { serializeEntryWrapper } from '../utils/directoryStore';

const CLI = path.resolve('dist/index.js');
const SLOW_TEST_MS = 60_000;

const c = (n: number) => String.fromCharCode(n);
const ESC = c(27);
const BEL = c(7);
const CSI = c(0x9b);
const DEL = c(127);
const BS = c(92);
const ELLIPSIS = String.fromCodePoint(0x2026);
const ARROW = String.fromCodePoint(0x2192);

/** A value: a plain line, then one that retitles the window (OSC 0) and holds a C1 CSI and DEL. */
const VALUE = `first\nsecond ${ESC}]0;title${BEL}${CSI}2J${DEL}`;
const VALUE_LINE2 = `$'second ${BS}x1b]0;title${BS}x07${BS}xc2${BS}x9b2J${BS}x7f'`;
/** A logged value's further lines, under its first: `rvr audit`, and reverie_audit. */
const UNDER = `\n${' '.repeat(16)}`;
const MCP_UNDER = '\n    ';
/** A reply's text, the same way. */
const REPLY = `note one\nreply ${ESC}[2J${BEL}${CSI}${DEL}`;
const REPLY_LINE2 = `$'reply ${BS}x1b[2J${BS}x07${BS}xc2${BS}x9b${BS}x7f'`;
/** A name, as a caller types one or a file holds one. */
const NAME = `n${ESC}[2J${CSI}${DEL}${BEL}`;
/** NAME as bash and zsh read it (shellSpelling). */
const NAME_SH = `$'n${BS}x1b[2J${BS}xc2${BS}x9b${BS}x7f${BS}x07'`;

let root: string;
let home: string;
let dataDir: string;
let proj: string;
let session: McpSession | undefined;
let jsonModeSession: McpSession | undefined;
const store = () => path.join(proj, '.reverie');

function env(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const e: Record<string, string | undefined> = {
    ...process.env, HOME: home, RVR_DATA_DIR: dataDir, NO_COLOR: '1', RVR_COMMITTER: 'ada@example.com', RVR_AGENT_NAME: 'test-agent', GIT_CONFIG_NOSYSTEM: '1',
  };
  for (const name of ['RVR_NO_PROJECT', 'RVR_PROJECT', 'RVR_PROJECT_DIR', 'RVR_SESSION', 'RVR_OUTPUT', 'FORCE_COLOR', 'XDG_CONFIG_HOME', 'TZ', 'COLUMNS']) delete e[name];
  for (const name of Object.keys(e)) if (name.startsWith('GIT_') && name !== 'GIT_CONFIG_NOSYSTEM') delete e[name];
  return { ...e, ...extra } as NodeJS.ProcessEnv;
}

function rvr(args: string[], cwd = proj, extra: Record<string, string> = {}) {
  const r = spawnSync('bun', [CLI, ...args], { cwd, env: env(extra), input: '', timeout: 20_000, killSignal: 'SIGKILL' });
  return { stdout: r.stdout.toString(), stderr: r.stderr.toString(), all: r.stdout.toString() + r.stderr.toString(), status: r.status };
}

function ok(args: string[], cwd = proj, extra: Record<string, string> = {}): ReturnType<typeof rvr> {
  const r = rvr(args, cwd, extra);
  expect(r.status, `${args.join(' ')}: ${r.all}`).toBe(0);
  return r;
}

interface Envelope {
  ok: boolean;
  result?: unknown;
  error?: { code: string; message: string };
}

function json(args: string[], cwd = proj): Envelope {
  return JSON.parse(rvr(['--json', ...args], cwd).stdout) as Envelope;
}

async function mcp(tool: string, args: Record<string, unknown> = {}): Promise<string> {
  session ??= await openMcpSession({ cwd: proj, env: env() });
  return (await session.call(tool, args)).content.map(t => t.text).join('\n');
}

/**
 * The same from a server started as `rvr mcp-server` with RVR_OUTPUT=json:
 * the process is in JSON mode, where printableName leaves a name as it is.
 * A tool's text is text in every mode.
 */
async function mcpInJsonMode(tool: string, args: Record<string, unknown> = {}): Promise<string> {
  jsonModeSession ??= await openMcpSession({ cwd: proj, env: env({ RVR_OUTPUT: 'json' }), entry: 'cli' });
  return (await jsonModeSession.call(tool, args)).content.map(t => t.text).join('\n');
}

/**
 * The first control a text surface may not print, if `out` holds one: C0 but
 * the tab and the newline, DEL, C1. Named by code point, for the failure.
 */
function controlIn(out: string): string | undefined {
  for (const ch of out) {
    const n = ch.charCodeAt(0);
    if ((n < 0x20 && n !== 9 && n !== 10) || (n >= 0x7f && n <= 0x9f)) return `U+${n.toString(16).padStart(4, '0')}`;
  }
  return undefined;
}

/** `out` prints no control, and did print each of `shows`: a surface that printed nothing proves nothing. */
function clean(out: string, shows: string[], what: string): void {
  expect(controlIn(out), `${what}: ${JSON.stringify(out)}`).toBeUndefined();
  for (const s of shows) expect(out, what).toContain(s);
}

beforeAll(() => { assertDistHonorsDataDir(); });

beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'reverie-ledger-f131-')));
  home = path.join(root, 'home');
  dataDir = path.join(root, 'data');
  proj = path.join(root, 'proj');
  for (const d of [home, dataDir, proj]) fs.mkdirSync(d);
  ok(['init', '--no-scan', '--no-claude', '--no-agents']);
});

afterEach(() => {
  session?.close();
  session = undefined;
  jsonModeSession?.close();
  jsonModeSession = undefined;
  fs.rmSync(root, { recursive: true, force: true });
});

// The harness sets RVR_TEST, so every row is tagged a test row: the queries
// below ask for those (`--include-test`), or they would list nothing.

describe('#305 F131: the audit log prints no terminal control', () => {
  const K_NAME_SH = `$'k.n${BS}x1b[2J${BS}xc2${BS}x9b${BS}x7f${BS}x07'`;
  /** A row as an older build logged one: an error, an agent, a project and an alias target that hold controls. */
  const OLD_ROW = () => ({
    ts: Date.now(), session: 's-old', src: 'mcp', tool: 'reverie_get', op: 'read', key: 'old.row', success: false,
    error: `boom ${ESC}[2J${DEL}\nsecond ${CSI}0m`, agent: NAME, project: `/tmp/dir/p${ESC}[2Jq`, aliasResolved: `k.${NAME}`, test: true,
  });

  beforeEach(() => {
    ok(['set', 'k.v', VALUE]);
    // A value replaced: the row's `before` is the value as it was stored.
    ok(['set', 'k.v', 'plain']);
    ok(['reply', 'k.v', REPLY]);
    // A name a caller typed, and an alias target a clone shipped.
    expect(rvr(['get', NAME]).status).toBe(1);
    fs.writeFileSync(path.join(store(), '_aliases.json'), JSON.stringify({ bad: `k.${NAME}` }));
    expect(rvr(['get', 'bad']).status).toBe(1);
    fs.appendFileSync(path.join(dataDir, 'audit.jsonl'), `${JSON.stringify(OLD_ROW())}\n`);
  });

  it('CLI: a value, a reply, a key, an error and the names of a row are spelled', () => {
    const shows = [
      `- first${UNDER}${VALUE_LINE2}\n`,
      '+ plain\n',
      `+ note one${UNDER}${REPLY_LINE2}\n`,
      `reverie_get  ${NAME_SH}  cli  FAIL`,
      `error: $'boom ${BS}x1b[2J${BS}x7f'${UNDER}$'second ${BS}xc2${BS}x9b0m'\n`,
      `mcp/${NAME_SH}  FAIL`,
      `$'p${BS}x1b[2Jq'\n`,
    ];
    clean(ok(['audit', '--include-test']).all, shows, 'audit');
    clean(ok(['audit', '--include-test', '-D']).all, [...shows, `alias${ARROW}${K_NAME_SH}`], 'audit -D');
    clean(ok(['audit', 'k.v', '--include-test', '--writes']).all, [`- first${UNDER}${VALUE_LINE2}\n`, `+ note one${UNDER}${REPLY_LINE2}\n`], 'audit k.v --writes');
    // The period it was given, in the heading.
    clean(ok(['audit', '--include-test', '--period', NAME]).all, [`last ${NAME_SH}, `], 'audit --period');
  }, SLOW_TEST_MS);

  it('CLI: a cut value is spelled, its ellipsis after the quotes', () => {
    ok(['set', 'k.long', `${ESC}[2J${'x'.repeat(100)}`]);
    ok(['rm', '-f', 'k.long']);
    // 80 columns when stdout is no terminal: 64 characters of a value, the last the ellipsis.
    clean(ok(['audit', 'k.long', '--include-test']).all, [`- $'${BS}x1b[2J${'x'.repeat(59)}'${ELLIPSIS}\n`], 'audit k.long');
  }, SLOW_TEST_MS);

  // #342's review: no fixture held a carriage return, and the log printed one raw.
  it('a carriage return on its own breaks the line, in audit, --follow and reverie_audit: what follows it overprints no row', async () => {
    const CR = c(13);
    const FORGED = `x${CR}       12:00  reverie_set  deploy  cli  OK`;
    ok(['set', 'k.cr', FORGED]);
    ok(['set', 'k.cr', 'plain']);
    const lines = (under: string) => `x${under}       12:00  reverie_set  deploy  cli  OK\n`;
    clean(ok(['audit', 'k.cr', '--include-test']).all, [`- ${lines(UNDER)}`, `+ ${lines(UNDER)}`], 'audit, a lone CR');
    // The newest row is the last, and its last line ends the text.
    clean(await mcp('reverie_audit', { include_test: true, key: 'k.cr' }), [`  - ${lines(MCP_UNDER)}`, `  + ${lines(MCP_UNDER).trimEnd()}`], 'reverie_audit, a lone CR');
    const text = await follow(['audit', '--follow', '--include-test'], () => { ok(['set', 'f.cr', FORGED]); }, 'deploy  cli  OK');
    clean(text, ['reverie_set  f.cr  cli  OK', `+ ${lines(UNDER)}`], 'audit --follow, a lone CR');
    // The row as logged, for a script.
    const rows = json(['audit', 'k.cr', '--include-test']).result as { before?: string; after?: string }[];
    expect(rows.some(r => r.after === FORGED)).toBe(true);
  }, SLOW_TEST_MS);

  // The review of #342's fix round: no row's `error` held one.
  it('a carriage return on its own in a logged error breaks the line too, in audit and --follow', async () => {
    const CR = c(13);
    const row = (key: string) => ({ ts: Date.now(), session: 's-cr', src: 'cli', tool: 'reverie_get', op: 'read', key, success: false, error: `boom${CR}       12:00  reverie_set  deploy  cli  OK`, test: true });
    fs.appendFileSync(path.join(dataDir, 'audit.jsonl'), `${JSON.stringify(row('e.cr'))}\n`);
    const shown = `boom${UNDER}       12:00  reverie_set  deploy  cli  OK\n`;
    const listed = ok(['audit', 'e.cr', '--include-test']).all;
    expect(listed).not.toContain(CR);
    expect(listed).toContain(shown);
    const text = await follow(['audit', '--follow', '--include-test'], () => { fs.appendFileSync(path.join(dataDir, 'audit.jsonl'), `${JSON.stringify(row('f.cre'))}\n`); }, 'deploy  cli  OK');
    expect(text).not.toContain(CR);
    expect(text).toContain(shown);
  }, SLOW_TEST_MS);

  it('a CRLF in a logged value prints as it is', () => {
    ok(['set', 'k.crlf', `a${c(13)}\nb`]);
    expect(ok(['audit', 'k.crlf', '--include-test']).all).toContain(`+ a${c(13)}${UNDER}b\n`);
  }, SLOW_TEST_MS);

  it('CLI: --json gives the rows as logged', () => {
    const rows = json(['audit', '--include-test', '-n', '500']).result as { tool: string; key?: string; before?: string; after?: string; error?: string; agent?: string; aliasResolved?: string }[];
    expect(rows.find(r => r.tool === 'reverie_set' && r.after === 'plain')?.before).toBe(VALUE);
    expect(rows.find(r => r.tool === 'reverie_reply')?.after).toBe(REPLY);
    expect(rows.some(r => r.key === NAME)).toBe(true);
    expect(rows.find(r => r.key === 'old.row')).toMatchObject({ error: OLD_ROW().error, agent: NAME, aliasResolved: `k.${NAME}` });
  }, SLOW_TEST_MS);

  /**
   * `audit --follow` with `args`, until it has printed `until` (or 10 s pass).
   * `write` runs once the watch has had time to arm (fs.watchFile polls every
   * 250 ms), and again while nothing of it shows: on a loaded machine the
   * watch arms later than that, and a row written before it is not streamed.
   */
  async function follow(args: string[], write: () => void, until: string): Promise<string> {
    const proc = spawn('bun', [CLI, ...args], { cwd: proj, env: env() });
    let out = '';
    proc.stdout.on('data', (d: Buffer) => { out += d.toString(); });
    try {
      const deadline = Date.now() + 10_000;
      while (!out.includes(until) && Date.now() < deadline) {
        await new Promise(r => setTimeout(r, 700));
        write();
        const shown = Date.now() + 1500;
        while (!out.includes(until) && Date.now() < shown) await new Promise(r => setTimeout(r, 100));
      }
    } finally {
      proc.kill('SIGINT');
    }
    return out;
  }

  it('audit --follow: the text is spelled; --json streams each row as logged', async () => {
    const text = await follow(['audit', '--follow', '--include-test'], () => { ok(['set', 'f.text', VALUE]); }, VALUE_LINE2);
    clean(text, ['reverie_set  f.text  cli  OK', `+ first${UNDER}${VALUE_LINE2}\n`], 'audit --follow');
    const rows = await follow(['--json', 'audit', '--follow', '--include-test'], () => { ok(['set', 'f.json', VALUE]); }, '"f.json"');
    const line = rows.split('\n').find(l => l.includes('"f.json"'));
    expect(line, rows).toBeDefined();
    expect((JSON.parse(line!) as { after: string }).after).toBe(VALUE);
  }, SLOW_TEST_MS);

  it('MCP: reverie_audit spells them too', async () => {
    const shows = [
      `  - first${MCP_UNDER}${VALUE_LINE2}\n`,
      `  + note one${MCP_UNDER}${REPLY_LINE2}\n`,
      `  ${NAME_SH}  [auto]  FAIL`,
      `  error: $'boom ${BS}x1b[2J${BS}x7f'${MCP_UNDER}$'second ${BS}xc2${BS}x9b0m'\n`,
      `  project=$'/tmp/dir/p${BS}x1b[2Jq'  agent=${NAME_SH}\n`,
    ];
    clean(await mcp('reverie_audit', { include_test: true }), shows, 'reverie_audit');
    clean(await mcp('reverie_audit', { include_test: true, detailed: true }), [...shows, `alias->${K_NAME_SH}`], 'reverie_audit, detailed');
    clean(await mcp('reverie_audit', { include_test: true, key: 'k.v', writes_only: true }), [`  - first${MCP_UNDER}${VALUE_LINE2}\n`], 'reverie_audit, a key');
    clean(await mcpInJsonMode('reverie_audit', { include_test: true, detailed: true }), [...shows, `alias->${K_NAME_SH}`], 'reverie_audit, a server in JSON mode');
  }, SLOW_TEST_MS);
});

describe('#305 F131: resolve prints no terminal control', () => {
  /** 2026-08-28 23:30:07.123 UTC. */
  const T0 = Date.UTC(2026, 7, 28, 23, 30, 7, 123);
  const entry = (value: string, updated: number) => `${serializeEntryWrapper({ value, meta: { created: T0, updated } }).trimEnd()}\n`;
  const put = (key: string, value: string, updated: number) => { fs.writeFileSync(path.join(store(), `${key}.json`), entry(value, updated)); };
  const aliases = (map: Record<string, string>) => { fs.writeFileSync(path.join(store(), '_aliases.json'), `${JSON.stringify(map, null, 2)}\n`); };
  const git = (args: string[], allowFail = false): void => {
    const r = spawnSync('git', ['-c', 'user.email=git@example.com', '-c', 'user.name=Git', ...args], { cwd: proj, env: env() });
    if (r.status !== 0 && !allowFail) throw new Error(`git ${args.join(' ')}: ${r.stderr.toString()}`);
  };

  /** `main` merging `feat`, each having changed what `base` wrote: git leaves the conflicts. */
  function merge(base: () => void, feat: () => void, main: () => void): void {
    git(['init', '-q', '-b', 'main']);
    base();
    git(['add', '-A']);
    git(['commit', '-qm', 'base']);
    git(['checkout', '-qb', 'feat']);
    feat();
    git(['add', '-A']);
    git(['commit', '-qm', 'feat']);
    git(['checkout', '-q', 'main']);
    main();
    git(['add', '-A']);
    git(['commit', '-qm', 'main']);
    git(['merge', 'feat'], true);
  }

  const entryWorld = () => merge(
    () => put('arch.store', 'base value', T0),
    () => put('arch.store', `theirs ${VALUE}`, T0 + 1000),
    () => put('arch.store', `ours ${VALUE}`, T0 + 2000),
  );

  it('both sides of an entry are shown spelled; --json gives each value exactly', () => {
    entryWorld();
    const shown = ok(['resolve', 'arch.store']);
    clean(shown.all, [`  ours (HEAD), updated 2026-08-28 23:30Z:\n    ours first\n    ${VALUE_LINE2}\n`, `    theirs first\n    ${VALUE_LINE2}\n`], 'resolve arch.store');
    const sides = (json(['resolve', 'arch.store']).result as { sides: Record<'ours' | 'theirs', { value: string }> }).sides;
    expect(sides.ours.value).toBe(`ours ${VALUE}`);
    expect(sides.theirs.value).toBe(`theirs ${VALUE}`);
  }, SLOW_TEST_MS);

  it('--keep: the side not kept is a note that get shows spelled, get --json exactly, and the log spells the kept side', () => {
    entryWorld();
    clean(ok(['resolve', 'arch.store', '--keep', 'ours']).all, ["Kept ours (HEAD) of 'arch.store'"], 'resolve --keep');
    clean(ok(['get', 'arch.store']).all, [`arch.store:\n  ours first\n  ${VALUE_LINE2}\n`, `(note): theirs first\n  ${VALUE_LINE2}\n  [the side`], 'get, after resolve');
    const got = json(['get', 'arch.store']).result as { 'arch.store': string; _replies: { text: string }[] };
    expect(got['arch.store']).toBe(`ours ${VALUE}`);
    expect(got._replies[0].text.startsWith(`theirs ${VALUE}\n[the side `)).toBe(true);
    clean(ok(['audit', 'arch.store', '--include-test']).all, [`+ ours first${UNDER}${VALUE_LINE2}\n`], 'audit, after resolve');
  }, SLOW_TEST_MS);

  it('outside a git work tree a side\'s label is the file\'s text: spelled, and in --json as it is', () => {
    fs.writeFileSync(path.join(store(), 'm.k.json'), `<<<<<<< ${NAME}\n${entry(`ours ${VALUE}`, T0)}=======\n${entry(`theirs ${VALUE}`, T0 + 1000)}>>>>>>> ${NAME}\n`);
    clean(ok(['resolve', 'm.k']).all, [`  ours (${NAME_SH}), updated 2026-08-28 23:30Z:\n    ours first\n    ${VALUE_LINE2}\n`, `  theirs (${NAME_SH}), updated`], 'resolve m.k');
    const sides = (json(['resolve', 'm.k']).result as { sides: Record<'ours' | 'theirs', { label: string; value: string }> }).sides;
    expect(sides.ours).toMatchObject({ label: NAME, value: `ours ${VALUE}` });
    expect(sides.theirs).toMatchObject({ label: NAME, value: `theirs ${VALUE}` });
  }, SLOW_TEST_MS);

  it('an alias map: a clash and the merge name a side\'s aliases and targets spelled; --json as they are', () => {
    merge(
      () => aliases({ a1: 'x.one' }),
      () => aliases({ a1: `x.${NAME}`, [`t${NAME}`]: 'x.two' }),
      () => aliases({ a1: `y.${NAME}`, [`o${NAME}`]: 'x.two' }),
    );
    const spelled = (lead: string) => `$'${lead}${NAME_SH.slice(2)}`;
    const refused = rvr(['resolve', '_aliases']);
    expect(refused.status).toBe(1);
    clean(refused.all, [
      `alias 'a1': ours points at ${spelled('y.')}, theirs points at ${spelled('x.')}`,
      `entry 'x.two': ours calls it ${spelled('o')}, theirs ${spelled('t')}`,
    ], 'resolve _aliases');
    expect(json(['resolve', '_aliases']).error?.message).toContain(`alias 'a1': ours points at 'y.${NAME}', theirs points at 'x.${NAME}'; entry 'x.two': ours calls it 'o${NAME}', theirs 't${NAME}'`);
    clean(ok(['resolve', '_aliases', '--keep', 'theirs']).all, [`left out of ours (HEAD): 'a1', ${spelled('o')}.`], 'resolve _aliases --keep');
  }, SLOW_TEST_MS);
});

describe('#305 F131: stats prints no terminal control', () => {
  it('a namespace, an agent and a project named with a control are spelled; --json names them as logged', async () => {
    // A key a caller typed (`rm -f` of one that is not there succeeds), and an agent its environment named.
    ok(['rm', '-f', NAME]);
    ok(['set', 'k.v', 'v'], proj, { RVR_AGENT_NAME: NAME });
    // A project directory, as a row logged it.
    fs.appendFileSync(path.join(dataDir, 'telemetry.jsonl'), `${JSON.stringify({
      ts: Date.now(), session: 's-old', src: 'cli', tool: 'reverie_get', op: 'read', ns: 'k', project: `/tmp/dir/p${ESC}[2Jq`, test: true,
    })}\n`);
    const shows = [`  ${NAME_SH}   0 reads`, `  ${NAME_SH} 1 calls`, `  $'dir/p${BS}x1b[2Jq'`];
    clean(ok(['stats', '-D', '--include-test']).all, shows, 'stats -D');
    clean(await mcp('reverie_stats', { detailed: true, include_test: true }), shows, 'reverie_stats');
    clean(await mcpInJsonMode('reverie_stats', { detailed: true, include_test: true }), shows, 'reverie_stats, a server in JSON mode');
    const stats = json(['stats', '--include-test']).result as { namespaceCoverage: Record<string, unknown>; agentBreakdown: Record<string, unknown> };
    expect(Object.keys(stats.namespaceCoverage)).toContain(NAME);
    expect(Object.keys(stats.agentBreakdown)).toContain(NAME);
  }, SLOW_TEST_MS);
});

describe('#305 F131: a refusal that repeats a name it was given prints no terminal control', () => {
  const refusals: [string, string[], string][] = [
    ['config set, a key', ['config', 'set', NAME, 'x'], `Setting ${NAME_SH} does not exist`],
    ['config get, a key', ['config', 'get', NAME], `Setting ${NAME_SH} does not exist`],
    ['config unset, a key', ['config', 'unset', NAME], `Setting ${NAME_SH} does not exist`],
    ['config set, a value', ['config', 'set', 'theme', NAME], `Invalid theme: ${NAME_SH}. Must be one of`],
    ['config set, a number', ['config', 'set', 'max_backups', NAME], `Invalid max_backups: ${NAME_SH}. Must be`],
    ['context --tier', ['context', '--tier', NAME], `Invalid tier ${NAME_SH}. Expected one of`],
    ['data export, a type', ['data', 'export', NAME], `Invalid type: ${NAME_SH}. Must be`],
    ['data import, a type', ['data', 'import', NAME, 'x.json'], `Invalid type: ${NAME_SH}. Must be`],
    ['data reset, a type', ['data', 'reset', NAME], `Invalid type: ${NAME_SH}. Must be`],
  ];

  it.each(refusals)('%s', (_name, args, says) => {
    const r = rvr(args);
    expect(r.status, args.join(' ')).toBe(1);
    clean(r.all, [says], args.join(' '));
  }, SLOW_TEST_MS);

  it('a plain name is quoted as before; --json names the one given as it is', () => {
    expect(rvr(['config', 'set', 'nope', 'x']).stderr).toContain("Setting 'nope' does not exist");
    expect(rvr(['config', 'set', 'theme', 'nope']).stderr).toContain("Invalid theme: 'nope'. Must be one of");
    expect(rvr(['context', '--tier', 'nope']).stderr).toContain("Invalid tier 'nope'. Expected one of");
    expect(rvr(['data', 'export', 'nope']).stderr).toContain('Invalid type: nope. Must be');
    expect(json(['config', 'set', NAME, 'x']).error?.message).toBe(`Setting '${NAME}' does not exist`);
    expect(json(['context', '--tier', NAME]).error?.message).toContain(`Invalid tier '${NAME}'.`);
  }, SLOW_TEST_MS);

  it('MCP: the config tools spell a key that is no setting, and a value', async () => {
    for (const [tool, args, says] of [
      ['reverie_config_get', { key: NAME }, `Unknown config key: ${NAME_SH}`],
      ['reverie_config_set', { key: NAME, value: 'x' }, `Unknown config key: ${NAME_SH}. Valid keys:`],
      ['reverie_config_unset', { key: NAME }, `Unknown config key: ${NAME_SH}. Valid keys:`],
      ['reverie_config_set', { key: 'theme', value: NAME }, `Invalid theme: ${NAME_SH}. Must be one of`],
    ] as const) {
      clean(await mcp(tool, args), [says], tool);
    }
  }, SLOW_TEST_MS);
});

describe('#305 F131: a refusal that quotes a name as JSON escapes DEL and C1', () => {
  /** NAME as jsonName quotes it: what JSON escapes, and C1 and DEL. */
  const NAME_JSON = `"n${BS}u001b[2J${BS}u009b${BS}u007f${BS}u0007"`;
  const refusals: [string, string[], string][] = [
    ['set, a key', ['set', NAME, 'v'], `Invalid store key: ${NAME_JSON}`],
    ['alias set, a name', ['alias', 'set', NAME, 'k.v'], `Invalid alias name: ${NAME_JSON}`],
    ['resolve, a name', ['resolve', NAME], `Invalid key: ${NAME_JSON}.`],
    ['resolve --keep', ['resolve', 'k.v', '--keep', NAME], `--keep takes ours or theirs, not ${NAME_JSON}.`],
  ];

  it.each(refusals)('%s', (_name, args, says) => {
    const r = rvr(args);
    expect(r.status, args.join(' ')).toBe(1);
    clean(r.all, [says], args.join(' '));
  }, SLOW_TEST_MS);

  it('a key an import file holds is quoted escaped, C1 and DEL too: data import and reverie_import', async () => {
    const file = path.join(root, 'keys.json');
    fs.writeFileSync(file, JSON.stringify({ [NAME]: 'v' }));
    const r = rvr(['data', 'import', 'entries', file, '--merge', '--force']);
    expect(r.status).toBe(1);
    clean(r.all, [`Import contains invalid entry keys: ${NAME_JSON}`], 'data import entries');
    const al = path.join(root, 'aliases.json');
    fs.writeFileSync(al, JSON.stringify({ [NAME]: 'k.v', fine: NAME }));
    const a = rvr(['data', 'import', 'aliases', al, '--merge', '--force']);
    expect(a.status).toBe(1);
    clean(a.all, [`invalid alias names: ${NAME_JSON}; invalid alias targets: ${NAME_JSON}`], 'data import aliases');
    clean(await mcp('reverie_import', { data: JSON.stringify({ [NAME]: 'v' }), type: 'entries', merge: true }), [`Import contains invalid entry keys: ${NAME_JSON}`], 'reverie_import');
  }, SLOW_TEST_MS);
});

describe('#305 F131: a setting\'s value prints no terminal control', () => {
  const WHO = `a${ESC}[2J${CSI}${DEL}b`;
  const WHO_SH = `$'a${BS}x1b[2J${BS}xc2${BS}x9b${BS}x7fb'`;

  it('config set, get and unset spell the committer; --json gives it as it is; MCP too', async () => {
    clean(ok(['config', 'set', 'committer', WHO]).all, [`to ${WHO_SH}\n`, `committer set to ${WHO_SH}\n`], 'config set committer');
    clean(ok(['config', 'get', 'committer']).all, [`committer: ${WHO_SH}\n`], 'config get committer');
    clean(ok(['config', 'get']).all, [`: ${WHO_SH}\n`], 'config get');
    expect(json(['config', 'get', 'committer']).result).toEqual({ committer: WHO });
    clean(await mcp('reverie_config_get', { key: 'committer' }), [`committer: ${WHO_SH}`], 'reverie_config_get, a key');
    clean(await mcp('reverie_config_get', {}), [`committer: ${WHO_SH}`], 'reverie_config_get');
    clean(await mcpInJsonMode('reverie_config_get', { key: 'committer' }), [`committer: ${WHO_SH}`], 'reverie_config_get, a server in JSON mode');
    clean(await mcp('reverie_config_set', { key: 'committer', value: WHO }), [`Config set: committer = ${WHO_SH}`], 'reverie_config_set');
    clean(ok(['config', 'unset', 'committer']).all, [`(was ${WHO_SH})\n`], 'config unset committer');
  }, SLOW_TEST_MS);
});
