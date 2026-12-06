// #119 (WS3): on-disk per-session state bridging the MCP server's
// session-scoped guardrails to the per-invocation CLI. When a shared session
// id is in effect — RVR_SESSION, or a harness session detected from the env
// (#207, see session.ts) — every CLI invocation with the same id
// reads/updates one state file: the write-amp window (#101) and miss-path
// tracking work across processes exactly as they do across calls inside one
// MCP server process. Without one there is nothing to bridge: write-amp falls back to
// the in-memory per-process guard (which a one-shot CLI process never
// trips — today's behavior) and miss-path tracking is skipped (a window
// that dies with the process would log pure noise).

import * as fs from 'fs';
import path from 'path';
import { getDataDirectory } from './paths';
import { getSessionId, isSharedSession } from './session';
import { atomicWriteFileSync } from './atomicWrite';
import { withFileLock } from './fileLock';
import { recordWrite, pruneAndRecord, hasLiveWrite, isWriteAmpExempt, writeAmpSlot, WriteAmpResult } from './writeAmp';
import { MissWindowTracker, MissPath, OpenMissWindow } from './telemetry';
import { debug } from './debug';

/** Session files untouched for this long are pruned opportunistically. */
const SESSION_TTL_MS = 24 * 60 * 60 * 1000;

export interface SessionStateFile {
  v: 1;
  updatedAt: number;
  /** slot (store + key, see writeAmpSlot) → in-window write timestamps (ms epoch), write-amp guard state. */
  writes: Record<string, number[]>;
  /** Open miss windows carried across invocations. */
  missWindows: OpenMissWindow[];
}

function emptyState(now: number): SessionStateFile {
  return { v: 1, updatedAt: now, writes: Object.create(null) as Record<string, number[]>, missWindows: [] };
}

function sessionsDir(): string {
  return path.join(getDataDirectory(), 'sessions');
}

function sessionFilePath(id: string): string {
  return path.join(sessionsDir(), `${id}.json`);
}

/**
 * Per-element validation: a structurally-valid file with corrupt leaves
 * (e.g. `writes: {"k": [null, "x"]}`) must not silently feed garbage into
 * the window math — `NaN > cutoff` is false, which would suppress the
 * write-amp warning without any visible failure.
 */
function sanitizeWrites(raw: unknown): Record<string, number[]> {
  const out = Object.create(null) as Record<string, number[]>;
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
      if (!Array.isArray(v)) continue;
      out[k] = v.filter((ts): ts is number => typeof ts === 'number' && Number.isFinite(ts));
    }
  }
  return out;
}

const isFiniteNumber = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
const absentOr = (v: unknown, ok: (v: unknown) => boolean): boolean => v === undefined || ok(v);
const isString = (v: unknown): v is string => typeof v === 'string';

/**
 * #305 F15: the saved miss windows get the same check as `writes`. A window
 * with a missing or wrong-typed field is dropped whole: a `null` made the
 * tracker's restore throw, which the locked update swallowed, so the file
 * was never saved again and the session's miss tracking stopped until the
 * 24h prune; a `project: null` or `ts: "x"` reached the miss-path rows.
 */
function sanitizeMissWindows(raw: unknown): OpenMissWindow[] {
  if (!Array.isArray(raw)) return [];
  const out: OpenMissWindow[] = [];
  for (const w of raw as unknown[]) {
    if (!w || typeof w !== 'object' || Array.isArray(w)) continue;
    const o = w as Record<string, unknown>;
    if (!isFiniteNumber(o.ts) || !isString(o.session) || !isString(o.namespace) || !isString(o.key)) continue;
    if (!isFiniteNumber(o.toolCalls) || !isFiniteNumber(o.explorationBytes)) continue;
    if (!absentOr(o.agent, isString) || !absentOr(o.agentDetected, v => typeof v === 'boolean')) continue;
    if (!absentOr(o.project, isString) || !absentOr(o.projectId, isString)) continue;
    out.push({
      ts: o.ts, session: o.session, namespace: o.namespace, key: o.key,
      toolCalls: o.toolCalls, explorationBytes: o.explorationBytes,
      ...(o.agent !== undefined && { agent: o.agent as string }),
      ...(o.agentDetected !== undefined && { agentDetected: o.agentDetected as boolean }),
      ...(o.project !== undefined && { project: o.project as string }),
      ...(o.projectId !== undefined && { projectId: o.projectId as string }),
    });
  }
  return out;
}

/** Load the session state, treating missing/corrupt files as empty (#119). */
export function loadSessionState(id: string, now = Date.now()): SessionStateFile {
  try {
    const raw = fs.readFileSync(sessionFilePath(id), 'utf8');
    const parsed = JSON.parse(raw) as Partial<SessionStateFile>;
    if (typeof parsed !== 'object' || parsed?.v !== 1) return emptyState(now);
    return {
      v: 1,
      updatedAt: typeof parsed.updatedAt === 'number' ? parsed.updatedAt : now,
      writes: sanitizeWrites(parsed.writes),
      missWindows: sanitizeMissWindows(parsed.missWindows),
    };
  } catch (err) {
    debug(`session state load failed for ${id}, starting empty: ${String(err)}`);
    return emptyState(now);
  }
}

function saveSessionState(id: string, state: SessionStateFile, now: number): void {
  fs.mkdirSync(sessionsDir(), { recursive: true, mode: 0o700 });
  state.updatedAt = now;
  atomicWriteFileSync(sessionFilePath(id), JSON.stringify(state));
}

/**
 * Read-modify-write the shared session file under its lock — two CLI
 * invocations sharing RVR_SESSION can run concurrently. Guardrail state is
 * best-effort: any failure is swallowed (a set must never crash because its
 * session bookkeeping did).
 */
function updateSessionState<T>(
  id: string,
  now: number,
  fn: (state: SessionStateFile) => T,
): T | undefined {
  try {
    fs.mkdirSync(sessionsDir(), { recursive: true, mode: 0o700 });
    // First touch of this session: sweep expired files. Miss-path tracking
    // writes a state file on a session's first read, so with detected
    // harness sessions (#207) a session that never calls `set` leaves one
    // too — the sweep cannot wait for recordCliWrite to trigger it.
    if (!fs.existsSync(sessionFilePath(id))) pruneStaleSessions(now);
    return withFileLock(sessionFilePath(id), () => {
      const state = loadSessionState(id, now);
      const out = fn(state);
      saveSessionState(id, state, now);
      return out;
    });
  } catch (err) {
    debug(`session state update failed for ${id}: ${String(err)}`);
    return undefined;
  }
}

/**
 * TTL prune: delete session files whose mtime is older than 24h. Called
 * opportunistically — on a session's first touch and on every `set` the
 * write-amp guard counts (an exempt write returns before the sweep); the dir
 * holds one small file per active agent session, so a readdir sweep is cheap.
 */
export function pruneStaleSessions(now = Date.now()): void {
  try {
    for (const name of fs.readdirSync(sessionsDir())) {
      if (!name.endsWith('.json')) continue;
      const p = path.join(sessionsDir(), name);
      try {
        if (now - fs.statSync(p).mtimeMs <= SESSION_TTL_MS) continue;
        // Delete under the session's own lock, re-checking staleness inside
        // it: an unlocked unlink can race a concurrent updateSessionState
        // holder, whose tmp+rename save would silently resurrect the file
        // (and drop the state it was writing).
        withFileLock(p, () => {
          try {
            if (now - fs.statSync(p).mtimeMs > SESSION_TTL_MS) fs.unlinkSync(p);
          } catch { /* already gone */ }
        });
      } catch { /* lock contention or concurrent prune — skip this file */ }
    }
  } catch { /* dir missing — nothing to prune */ }
}

/**
 * Write-amp guard for CLI `set` (#119). Shared session → disk-backed window;
 * otherwise the in-memory per-process guard (never trips for a one-shot CLI
 * process, preserving pre-#119 behavior). An exempt key (the handoff) is
 * checked here as well as in recordWrite: the shared-session path goes
 * straight to pruneAndRecord, which is key-agnostic. Returning early also
 * skips this function's own locked update of the state file; the invocation
 * still updates the file once, for miss-path tracking.
 *
 * `store` is where the write landed (writeAmpStore): the same key in another
 * store is another entry, with its own count.
 */
export function recordCliWrite(key: string, now = Date.now(), store = ''): WriteAmpResult | null {
  if (isWriteAmpExempt(key)) return null;
  if (!isSharedSession()) {
    return recordWrite(getSessionId(), key, now, store);
  }
  const slot = writeAmpSlot(key, store);
  pruneStaleSessions(now);
  const result = updateSessionState(getSessionId(), now, (state) => {
    // Evict slots with no write left in the window, as the in-memory guard
    // does. Otherwise the file keeps every entry the session ever set, and
    // each later invocation parses and rewrites all of them — which also keeps
    // the mtime fresh, so the 24h prune never reaches a long-lived session id.
    for (const k of Object.keys(state.writes)) {
      if (!hasLiveWrite(state.writes[k], now)) delete state.writes[k];
    }
    const { timestamps, result: amp } = pruneAndRecord(state.writes[slot] ?? [], now);
    state.writes[slot] = timestamps;
    return amp;
  });
  return result ?? null;
}

/**
 * Miss-path tracking for CLI reads (#119). Rehydrates the tracker from the
 * session file, feeds it this call, persists the surviving windows, and
 * returns any closed paths for the caller to append to miss-paths.jsonl.
 * No-op without a shared session (explicit or detected).
 */
export function trackCliMissPath(call: {
  tool: string;
  namespace: string;
  key: string;
  op: string;
  hit: boolean | undefined;
  responseSize: number;
  agent?: string | undefined;
  agentDetected?: boolean | undefined;
  project?: string | undefined;
  projectId?: string | undefined;
}, now = Date.now()): MissPath[] {
  if (!isSharedSession()) return [];
  const closed = updateSessionState(getSessionId(), now, (state) => {
    const tracker = new MissWindowTracker();
    tracker.restoreOpenWindows(state.missWindows);
    const paths = tracker.onToolCall({ session: getSessionId(), ...call }, now);
    state.missWindows = tracker.exportOpenWindows();
    return paths;
  });
  return closed ?? [];
}
