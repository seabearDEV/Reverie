// #226 forum slice 8 (docs/design-189-forum-threads.md, #226): open questions
// on the front page, through the built CLI and a running MCP server.
//
// - The section sits after the aliases and before the footer, on both
//   surfaces; `-G` / scope "global" lists the misses of the global store.
// - A store with no entry but a question shows the question.
// - Over MCP the section does not make the bootstrap read as a miss.
//
// Spawns the built dist (assumes `bun run build` has run) with a private
// HOME, RVR_DATA_DIR and project directory. Few spawns per test (#305 F18).

import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { assertDistHonorsDataDir } from './helpers/spawnGuard';
import { openMcpSession, type McpSession, type McpToolResult } from './helpers/mcpSession';

const CLI = path.resolve('dist/index.js');

let root: string;
let home: string;
let dataDir: string;
let proj: string;
let session: McpSession | undefined;

function env(): NodeJS.ProcessEnv {
  const e: Record<string, string | undefined> = {
    ...process.env, HOME: home, RVR_DATA_DIR: dataDir, RVR_COMMITTER: 'ada@example.com', RVR_AGENT_NAME: 'test-agent', GIT_CONFIG_NOSYSTEM: '1',
  };
  for (const name of ['RVR_NO_PROJECT', 'RVR_PROJECT', 'RVR_PROJECT_DIR', 'RVR_SESSION', 'RVR_OUTPUT', 'XDG_CONFIG_HOME', 'RVR_BOOTSTRAP_MAX_BYTES']) delete e[name];
  for (const name of Object.keys(e)) if (name.startsWith('GIT_') && name !== 'GIT_CONFIG_NOSYSTEM') delete e[name];
  return e as NodeJS.ProcessEnv;
}

function rvr(args: string[], cwd = proj) {
  const r = spawnSync('bun', [CLI, ...args], { cwd, env: env(), input: '' });
  return { stdout: r.stdout.toString(), stderr: r.stderr.toString(), status: r.status };
}

const text = (r: McpToolResult) => r.content.map(c => c.text).join('\n');

/** Two sessions' misses of `key`, a minute and two before `at`, in `project` (none: the global store). */
function missed(at: number, key: string, project?: string): string {
  return ['s1', 's2'].map((session, i) => JSON.stringify({
    ts: at - (i + 1) * 60_000, session, namespace: key.split('.')[0], key, toolCalls: 0, explorationBytes: 0,
    resolution: 'moved_on', resolvedAt: at, ...(project !== undefined && { project }),
  })).join('\n') + '\n';
}

// Dates as the lines print them, fixed per test so a run across UTC midnight
// expects what it seeded (review of #332, R8): the misses at noon UTC the day
// before, the question on the day its reply file names.
let missDay: string;
let replyDay: string;

beforeAll(() => { assertDistHonorsDataDir(); });

beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'reverie-questions-')));
  home = path.join(root, 'home');
  dataDir = path.join(root, 'data');
  proj = path.join(root, 'proj');
  for (const d of [home, dataDir, proj]) fs.mkdirSync(d);
  expect(rvr(['init', '--no-scan', '--no-claude']).status).toBe(0);
  expect(rvr(['set', 'arch.api=the api', 'project.status=v1']).status).toBe(0);
  expect(rvr(['alias', 'set', 'api', 'arch.api']).status).toBe(0);
  expect(rvr(['reply', 'arch.api', '--type', 'question', 'still v2?']).status).toBe(0);
  // One clock for every row: the two project misses tie on time, so the key orders them.
  const day = 86_400_000;
  const noonBefore = Math.floor(Date.now() / day) * day - day / 2;
  missDay = new Date(noonBefore).toISOString().slice(0, 10);
  fs.writeFileSync(path.join(dataDir, 'miss-paths.jsonl'),
    missed(noonBefore, 'arch.gone', proj) + missed(noonBefore, 'caddy reload', proj) + missed(noonBefore, 'global.thing'));
  const [reply] = fs.readdirSync(path.join(proj, '.reverie', '_replies'));
  const stamp = reply.slice(reply.lastIndexOf('@') + 1);
  replyDay = `${stamp.slice(0, 4)}-${stamp.slice(4, 6)}-${stamp.slice(6, 8)}`;
});

afterEach(() => {
  session?.close();
  session = undefined;
  fs.rmSync(root, { recursive: true, force: true });
});

describe('rvr context', () => {
  it('lists the questions after the aliases, before the footer; JSON beside the entries', () => {
    const r = rvr(['context', '--plain']);
    expect(r.status, r.stderr).toBe(0);
    const lines = r.stdout.split('\n');
    const at = lines.indexOf('Open questions:');
    expect(lines.slice(at - 3, at + 5)).toEqual([
      'Aliases:',
      '  api -> arch.api',
      '',
      'Open questions:',
      `  arch.api: 1 question, last ${replyDay} by ada-b5fc`,
      `  arch.gone: missed in 2 sessions, last ${missDay} (local)`,
      `  "caddy reload": missed in 2 sessions, last ${missDay} (local)`,
      '',
    ]);
    expect(lines[at + 5]).toStartWith('[tier: standard');

    const json = JSON.parse(rvr(['context', '--json']).stdout) as { result: { questions: { count: number; shown: { key: string }[] }; entries: Record<string, string> } };
    expect(json.result.questions.count).toBe(3);
    expect(json.result.questions.shown.map(q => q.key)).toEqual(['arch.api', 'arch.gone', 'caddy reload']);
    expect(json.result.entries['project.status']).toBe('v1');
  });

  it('-G: the misses of the global store, on a page with no entry; essential: none', () => {
    const g = rvr(['context', '-G', '--plain']);
    expect(g.status, g.stderr).toBe(0);
    expect(g.stdout).not.toContain('No entries stored');
    expect(g.stdout).toStartWith(`Open questions:\n  global.thing: missed in 2 sessions, last ${missDay} (local)\n\n[tier: standard`);
    expect(rvr(['context', '--tier', 'essential', '--plain']).stdout).not.toContain('Open questions');
  });

  it('a question on the handoff thread with no post is listed, and --size-only counts it (#305 F55)', () => {
    expect(rvr(['reply', 'context.next_session', '--type', 'question', 'where are we?']).status).toBe(0);
    const r = rvr(['context', '--plain']);
    expect(r.stdout).toMatch(/\nOpen questions:\n {2}context\.next_session: 1 question, last \d{4}-\d\d-\d\d by ada-b5fc\n {2}arch\.api: 1 question/);
    const size = JSON.parse(rvr(['--json', 'context', '--size-only']).stdout) as { result: { questions?: number } };
    expect(size.result.questions).toBe(4);
  });

  it('a budget too short for the list collapses it to one line', () => {
    const page = (max: number) => spawnSync('bun', [CLI, 'context', '--plain'], { cwd: proj, env: { ...env(), RVR_BOOTSTRAP_MAX_BYTES: String(max) }, input: '' }).stdout.toString();
    const whole = page(100_000);
    expect(page(Buffer.byteLength(whole))).toBe(whole);
    const out = page(Buffer.byteLength(whole) - 1);
    expect(out).toContain('\nOpen questions: 3, unlisted to fit the size budget (use --tier full to list them)\n');
    expect(out).not.toContain('missed in 2 sessions');
    // #305 F121: the page fits with the list collapsed, so nothing else gives way.
    expect(out).toBe(whole.replace(/\nOpen questions:\n(?: {2}.*\n)+/, '\nOpen questions: 3, unlisted to fit the size budget (use --tier full to list them)\n'));
  });
});

describe('MCP reverie_context', () => {
  it('lists them as the CLI does, -G\'s counterpart included, and the call is still a hit', async () => {
    const s = await (session = await openMcpSession({ cwd: proj, env: { ...env(), RVR_PROJECT: path.join(proj, '.reverie') } }));
    const page = text(await s.call('reverie_context'));
    expect(page).toContain(`\n\nOpen questions:\n  arch.api: 1 question, last ${replyDay} by ada-b5fc\n  arch.gone: missed in 2 sessions, last ${missDay} (local)\n`);
    expect(page.indexOf('Open questions:')).toBeGreaterThan(page.indexOf('Aliases:'));
    expect(page.indexOf('Open questions:')).toBeLessThan(page.indexOf('[tier: standard'));
    expect(text(await s.call('reverie_context', { scope: 'global' }))).toContain(`Open questions:\n  global.thing: missed in 2 sessions`);
    expect(text(await s.call('reverie_context', { tier: 'essential' }))).not.toContain('Open questions');

    // The telemetry row of the bootstrap: a hit, so it opens no miss window.
    const telemetry = path.join(dataDir, 'telemetry.jsonl');
    const rows = (): { tool: string; hit?: boolean }[] => (fs.existsSync(telemetry)
      ? fs.readFileSync(telemetry, 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l) as { tool: string; hit?: boolean }) : []);
    for (let i = 0; i < 50 && rows().filter(r => r.tool === 'reverie_context').length < 3; i++) await new Promise(r => setTimeout(r, 20));
    const contextRows = rows().filter(r => r.tool === 'reverie_context');
    expect(contextRows).toHaveLength(3);
    expect(contextRows.every(r => r.hit === true)).toBe(true);
  });
});
