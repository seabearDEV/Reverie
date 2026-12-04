// #305 L64 (was F22): under Bun before 1.4.3, once anything had read
// process.stdout, fd 1 was non-blocking and the native console.log dropped
// what a full pipe refused: a reader that fell behind got the first 65,536
// bytes and exit 0. Bun 1.4.3 fixed it (oven-sh/bun#43868), and sea-build.js
// refuses an older bun. These run the built dist/index.js (CI builds first)
// with stdout on a pipe whose reader waits before reading, so the pipe fills;
// the output to a file is the oracle. On an older bun the first four fail.

import { execSync } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { assertDistHonorsDataDir } from './helpers/spawnGuard';

describe('output to a pipe whose reader falls behind (#305 L64)', () => {
  const testDir = path.join(os.tmpdir(), 'reverie-l64-' + Math.random().toString(36).slice(2));
  // Bun's child_process does not pass runtime process.env mutations to
  // children when `env` is omitted, so the environment is always explicit.
  const env = { ...process.env, RVR_DATA_DIR: testDir, RVR_NO_PROJECT: '1' };
  const sh = (cmd: string): Buffer =>
    execSync(cmd, { env, stdio: ['pipe', 'pipe', 'pipe'], maxBuffer: 64 * 1024 * 1024, shell: '/bin/sh' });
  const toFile = (args: string): Buffer => {
    const file = path.join(testDir, 'out.txt');
    sh(`bun dist/index.js ${args} > "${file}"`);
    return fs.readFileSync(file);
  };
  const lateReader = (args: string): Buffer => sh(`bun dist/index.js ${args} | (sleep 1; cat)`);

  // 1 MiB: far past any pipe or socket buffer, on macOS or Linux.
  const BIG = 'x'.repeat(1024 * 1024 - 7) + 'END-L64';

  beforeAll(() => {
    assertDistHonorsDataDir();
    fs.mkdirSync(testDir, { recursive: true });
    const many: Record<string, string> = {};
    for (let i = 0; i < 300; i++) many[`k${String(i).padStart(3, '0')}`] = `m${i} ${'y'.repeat(1000)}`;
    // Imported, not set: Linux caps one argument at 128 KiB.
    const seed = path.join(testDir, 'imp-l64.json');
    fs.writeFileSync(seed, JSON.stringify({ big: { value: BIG }, many }));
    sh(`bun dist/index.js data import entries "${seed}" --global --force`);
  }, 30_000); // two spawns, under the full suite's load
  afterAll(() => { fs.rmSync(testDir, { recursive: true, force: true }); });

  it('get -p: the whole value, as `get -p | rvr set` would store it', () => {
    const out = lateReader('get big.value -p');
    expect(out.length).toBe(BIG.length + 1);
    expect(out.equals(Buffer.from(BIG + '\n'))).toBe(true);
  }, 30_000);

  it('get without -p: the same bytes as to a file', () => {
    const expected = toFile('get big.value');
    expect(expected.length).toBeGreaterThan(BIG.length);
    expect(lateReader('get big.value').equals(expected)).toBe(true);
  }, 30_000);

  it('a namespace listing, one line at a time: the same bytes as to a file', () => {
    const expected = toFile('get many -v');
    expect(expected.includes('many.k299: m299')).toBe(true);
    expect(lateReader('get many -v').equals(expected)).toBe(true);
  }, 30_000);

  it('the bootstrap (context --tier full): the same bytes as to a file', () => {
    const expected = toFile('context --tier full');
    expect(expected.includes('many.k299: ') && expected.includes('END-L64')).toBe(true);
    expect(lateReader('context --tier full').equals(expected)).toBe(true);
  }, 30_000);

  // Guards: these held on every bun.

  it('--json: the whole envelope', () => {
    const expected = toFile('--json get big.value');
    expect(lateReader('--json get big.value').equals(expected)).toBe(true);
  }, 30_000);

  it('the telemetry row counts the bytes printed, once', () => {
    lateReader('get big.value -p');
    const rows = fs.readFileSync(path.join(testDir, 'telemetry.jsonl'), 'utf8').trim().split('\n')
      .map(l => JSON.parse(l) as { tool: string; ns?: string; responseSize?: number });
    const last = rows.filter(r => r.tool === 'reverie_get' && r.ns === 'big').pop();
    expect(last?.responseSize).toBe(BIG.length + 1);
  }, 30_000);

  // console.log output to a reader that has gone: Bun's console writer drops
  // the EPIPE, so the run still ends quietly with exit 0, as on 1.3.0. Only
  // console output: a --json envelope past the pipe buffer is a stream write,
  // which on Bun 1.4.x fails with an unhandled EPIPE (#305 F45).
  it.each([
    ['get big.value -p', 'head -c 10'],
    ['context --tier full', 'head -1'],
    ['get many -v', 'head -c 70000'],
    ['get many -v', '(sleep 0.5; head -c 100)'],
  ])('a reader that closes early (%s | %s): exit 0 and nothing on stderr', (args, reader) => {
    const status = path.join(testDir, 'status.txt');
    const err = path.join(testDir, 'err.txt');
    sh(`(bun dist/index.js ${args} 2>"${err}"; echo $? > "${status}") | ${reader} > /dev/null`);
    expect(fs.readFileSync(err, 'utf8')).toBe('');
    expect(fs.readFileSync(status, 'utf8').trim()).toBe('0');
  }, 30_000);
});
