#!/usr/bin/env bun

/**
 * Build a single-file executable for the current (or specified) target via
 * `bun build --compile`. Replaces the prior Node SEA + esbuild + postject
 * pipeline introduced in v1.0.0-beta.2 (per project.bunMigrationScope).
 *
 * Usage: bun scripts/sea-build.js [output-name] [--target <bun-target>]
 *   output-name  defaults to rvr-{platform-name}-{arch} (e.g. rvr-macos-arm64)
 *   --target     bun build --compile target (e.g. bun-darwin-x64). Defaults
 *                to inferring from output-name, then current platform.
 *
 * The legacy --node-binary flag is accepted for CI back-compat but ignored;
 * the target is now derived from output-name (rvr-macos-x64 → bun-darwin-x64).
 */

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

const ROOT = path.resolve(import.meta.dirname, '..');
const DIST = path.join(ROOT, 'dist');

const platform = os.platform(); // darwin | linux | win32
const arch = os.arch();         // arm64 | x64

// Map our naming convention to bun's target naming.
const PLATFORM_TO_BUN = { darwin: 'darwin', linux: 'linux', win32: 'windows' };
const NAME_TO_BUN     = { macos: 'darwin', win: 'windows', linux: 'linux' };

// Parse args.
let outputName = null;
let target = null;
const args = process.argv.slice(2);
for (let i = 0; i < args.length; i++) {
  if (args[i] === '--target') {
    target = args[++i];
    if (!target) { console.error('Error: --target requires an argument'); process.exit(1); }
  } else if (args[i] === '--node-binary') {
    console.warn('Warning: --node-binary is ignored under bun build. Target is inferred from output-name.');
    i++; // consume the path argument
  } else if (!outputName) {
    outputName = args[i];
  }
}

const platformName = platform === 'darwin' ? 'macos' : platform === 'win32' ? 'win' : platform;
outputName = outputName || `rvr-${platformName}-${arch}`;
if (platform === 'win32' && !outputName.endsWith('.exe')) outputName += '.exe';

// Infer bun target from output-name if not explicitly set: rvr-{name}-{arch} → bun-{bunPlatform}-{arch}.
if (!target) {
  const m = outputName.match(/^rvr-([a-z]+)-(arm64|x64)(?:\.exe)?$/);
  if (m && NAME_TO_BUN[m[1]]) {
    target = `bun-${NAME_TO_BUN[m[1]]}-${m[2]}`;
  } else {
    target = `bun-${PLATFORM_TO_BUN[platform]}-${arch}`;
  }
}

const BINARY = path.join(DIST, outputName);

// Run bun. Try PATH first (works in CI where setup-bun is wired up, and on
// local shells with bun on PATH). Fall back to ~/.bun/bin/bun for installer-
// only setups (~/.bun not yet exported into PATH). Don't use `which` — its
// output on Windows Git Bash is POSIX-style and can't be spawned.
function runBun(args) {
  try {
    return execFileSync('bun', args, { stdio: 'inherit', cwd: ROOT });
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
    const fallback = path.join(os.homedir(), '.bun/bin/bun');
    if (fs.existsSync(fallback)) {
      return execFileSync(fallback, args, { stdio: 'inherit', cwd: ROOT });
    }
    console.error('Error: bun not found on PATH or at ~/.bun/bin/bun. Install via https://bun.sh.');
    process.exit(1);
  }
}

// The binary carries the runtime of the bun that compiles it. Before 1.4.3,
// once anything had read process.stdout, Bun's console.log dropped what a
// full pipe refused: a reader that fell behind got the first 64 KiB of
// `rvr get -p` or `rvr context`, and exit 0 (#305 L64; fixed upstream by
// oven-sh/bun#43868). So an older bun does not build a release binary.
const MIN_BUN = [1, 4, 3];
function bunVersion() {
  for (const bin of ['bun', path.join(os.homedir(), '.bun/bin/bun')]) {
    try {
      return execFileSync(bin, ['--version'], { cwd: ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    } catch (err) {
      if (err.code !== 'ENOENT') return ''; // it ran and failed: no version, refused below
    }
  }
  return null; // runBun reports a missing bun
}
// Below the floor is refused, and so is a pre-release of the floor itself
// (a 1.4.3 canary can predate the fix) and a version that does not parse.
function belowFloor(version) {
  const m = /^(\d+)\.(\d+)\.(\d+)(-[^+]*)?(\+.*)?$/.exec(version);
  if (!m) return true;
  const diff = MIN_BUN.map((n, i) => Number(m[i + 1]) - n).find(d => d !== 0) ?? 0;
  return diff < 0 || (diff === 0 && m[4] !== undefined);
}
const bunAt = bunVersion();
if (bunAt !== null && belowFloor(bunAt)) {
  console.error(`Error: bun ${bunAt || '(no version)'} is older than ${MIN_BUN.join('.')}, which a release binary needs (#305 L64). Upgrade bun: bun upgrade.`);
  process.exit(1);
}
// A target that names a bun version (bun-darwin-x64-v1.3.14) embeds that runtime.
const targetBun = /-v(\d+\.\d+\.\d+)$/.exec(target)?.[1];
if (targetBun !== undefined && belowFloor(targetBun)) {
  console.error(`Error: --target ${target} embeds bun ${targetBun}, older than ${MIN_BUN.join('.')}, which a release binary needs (#305 L64).`);
  process.exit(1);
}

fs.mkdirSync(DIST, { recursive: true });

console.log(`\n=== bun build --compile (target: ${target}) ===`);
runBun([
  'build',
  path.join(ROOT, 'src/index.ts'),
  '--compile',
  `--target=${target}`,
  `--outfile=${BINARY}`,
]);

// Codesign on macOS. --force re-signs even if bun already produced a signed
// binary (it does for cross-compiled darwin-x64). codesign isn't available on
// non-darwin hosts.
if (platform === 'darwin' && target.includes('darwin')) {
  console.log(`\n=== codesign --force --sign - ${outputName} ===`);
  execFileSync('codesign', ['--force', '--sign', '-', BINARY], { stdio: 'inherit', cwd: ROOT });
}

console.log(`\nDone! Binary: ${BINARY}`);
