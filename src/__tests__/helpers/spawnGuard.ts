import { spawnSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';

/** The repository's built CLI, whatever the working directory (#305 F31). */
const DIST = path.resolve(import.meta.dir, '..', '..', '..', 'dist', 'index.js');

/**
 * Fail-closed guard for suites that spawn the built dist/index.js: verify the
 * build actually honors RVR_DATA_DIR before any test writes run. The override
 * is fail-open — a dist that doesn't recognize the env var (e.g. a stale build
 * across an env-var rename) falls back silently to the real ~/.reverie store,
 * which is how the 2026-05-06 rebrand test run leaked 70 entries into the
 * global store (see context.testDataLeaks).
 */
export function assertDistHonorsDataDir(dist: string = DIST): void {
  const probeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'reverie-spawn-guard-'));
  try {
    // #305 F31: by absolute path, from the repository, so the working
    // directory a suite runs in cannot make it fail; and a failure says what
    // the child did — it once failed in 60 ms with no cause kept.
    const r = spawnSync(process.execPath, [dist, 'info'], {
      cwd: path.dirname(path.dirname(dist)),
      env: { ...process.env, RVR_DATA_DIR: probeDir, RVR_NO_PROJECT: '1' },
      stdio: ['pipe', 'pipe', 'pipe'],
      timeout: 10000,
      encoding: 'utf8',
    });
    const out = r.stdout ?? '';
    if (r.status !== 0 || r.error) {
      throw new Error(
        `the dist guard's \`${process.execPath} ${dist} info\` failed: status ${r.status}, signal ${r.signal}, error ${r.error ? `${(r.error as NodeJS.ErrnoException).code ?? ''} ${r.error.message}` : 'none'}\n` +
          `stderr:\n${r.stderr ?? ''}\nstdout:\n${out}`,
      );
    }
    if (!out.includes(probeDir)) {
      throw new Error(
        'dist/index.js ignored RVR_DATA_DIR — spawned test writes would land in the ' +
          'real global store. Stale build? Run `bun run build`.\n`info` reported:\n' +
          out,
      );
    }
  } finally {
    fs.rmSync(probeDir, { recursive: true, force: true });
  }
}
