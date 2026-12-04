import crypto from 'crypto';
import { jsonName } from './keyCollision';

export type EnvelopeType = 'entries' | 'aliases' | 'confirm' | 'all';

export interface EnvelopeMeta {
  version: string;
  type: EnvelopeType;
  scope: 'project' | 'global';
  exportedAt: string;
  includesEncrypted: boolean;
  sha256: string;
  /**
   * #186 slice 10: the hash of the `replies` section, when the file has one.
   * Kept apart from `sha256`, which covers the sections 1.3.0 knows: 1.3.0
   * hashes only those, so a reply section inside `sha256` made it refuse a
   * 1.4.0 export as modified. With its own hash, 1.3.0 imports the entries
   * and leaves the replies out (owner decision 2026-12-02).
   */
  repliesSha256?: string;
}

const ENVELOPE_KEY = '$reverie';
const LEGACY_ENVELOPE_KEY = '$codexcli';

const SECTIONS_FOR_TYPE: Record<EnvelopeType, readonly string[]> = {
  entries: ['entries'],
  aliases: ['aliases'],
  confirm: ['confirm'],
  all: ['entries', 'aliases', 'confirm'],
};

/** The section reply threads ride in, with the entries (#186 slice 10). */
const REPLIES_SECTION = 'replies';

/** The types whose file may carry a `replies` section: the ones that carry entries. */
function carriesReplies(type: EnvelopeType): boolean {
  return type === 'entries' || type === 'all';
}

/**
 * Canonical JSON stringification for hashing. Keys sorted recursively so
 * the hash is stable across pretty-print settings and insertion-order
 * variations. Matches the hash at export and import regardless of how the
 * file was formatted on disk.
 */
export function canonicalStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalStringify).join(',')}]`;
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).sort();
  return `{${keys.map(k => JSON.stringify(k) + ':' + canonicalStringify(obj[k])).join(',')}}`;
}

export function computePayloadHash(payload: Record<string, unknown>): string {
  return crypto.createHash('sha256').update(canonicalStringify(payload)).digest('hex');
}

interface WrapParams {
  type: EnvelopeType;
  scope: 'project' | 'global';
  includesEncrypted: boolean;
  payload: Record<string, unknown>;
  /** #186 slice 10: the reply files, by filename; only when there are some. Hashed apart from `payload`. */
  replies?: Record<string, unknown> | undefined;
  version: string;
}

/**
 * Wrap a payload (one or more section objects) with the integrity envelope.
 * Returns an object suitable for JSON.stringify — writers control the indent.
 */
export function wrapExport(params: WrapParams): Record<string, unknown> {
  const meta: EnvelopeMeta = {
    version: params.version,
    type: params.type,
    scope: params.scope,
    exportedAt: new Date().toISOString(),
    includesEncrypted: params.includesEncrypted,
    sha256: computePayloadHash(params.payload),
  };
  if (params.replies === undefined) return { [ENVELOPE_KEY]: meta, ...params.payload };
  meta.repliesSha256 = computePayloadHash({ [REPLIES_SECTION]: params.replies });
  return { [ENVELOPE_KEY]: meta, ...params.payload, [REPLIES_SECTION]: params.replies };
}

export interface UnwrapResult {
  envelope: EnvelopeMeta | null;
  payload: Record<string, unknown>;
  warnings: string[];
}

/**
 * Detect envelope vs. bare shape, verify integrity, extract payload.
 *
 * - If `$reverie` (canonical) or `$codexcli` (legacy, pre-v1.0.0-beta.1) is
 *   present, validate the envelope, verify sha256, build the payload from
 *   the sections named by `envelope.type`, and collect any warnings (e.g.
 *   future version).
 * - If neither key is present, treat the whole object as the bare payload —
 *   the caller's existing section-detection logic takes over.
 *
 * Throws on shape errors or sha256 mismatch. The caller surfaces warnings.
 */
export function tryUnwrapImport(obj: Record<string, unknown>, currentVersion: string): UnwrapResult {
  const raw = obj[ENVELOPE_KEY] ?? obj[LEGACY_ENVELOPE_KEY];
  const usedKey = obj[ENVELOPE_KEY] !== undefined ? ENVELOPE_KEY : LEGACY_ENVELOPE_KEY;
  if (raw === undefined) {
    return { envelope: null, payload: obj, warnings: [] };
  }

  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error(`Malformed ${usedKey} envelope: expected object.`);
  }
  const env = raw as Record<string, unknown>;

  const type = env.type;
  if (type !== 'entries' && type !== 'aliases' && type !== 'confirm' && type !== 'all') {
    throw new Error(`Malformed ${usedKey} envelope: type must be entries/aliases/confirm/all (got ${jsonName(type)}).`);
  }
  const version = env.version;
  if (typeof version !== 'string') {
    throw new Error(`Malformed ${usedKey} envelope: version must be a string.`);
  }
  const scope = env.scope;
  if (scope !== 'project' && scope !== 'global') {
    throw new Error(`Malformed ${usedKey} envelope: scope must be project or global (got ${jsonName(scope)}).`);
  }
  const exportedAt = typeof env.exportedAt === 'string' ? env.exportedAt : '';
  const includesEncrypted = env.includesEncrypted === true;
  const sha256 = typeof env.sha256 === 'string' ? env.sha256 : '';

  const payload: Record<string, unknown> = {};
  const sectionKeys = SECTIONS_FOR_TYPE[type];
  for (const key of sectionKeys) {
    const section = obj[key];
    if (section === undefined) continue;
    if (section === null || typeof section !== 'object' || Array.isArray(section)) {
      throw new Error(`Malformed envelope payload: '${key}' must be an object.`);
    }
    payload[key] = section;
  }

  if (sha256) {
    const actual = computePayloadHash(payload);
    if (actual !== sha256) {
      throw new Error(
        `Envelope sha256 mismatch — the file has been modified since export. ` +
        `Expected ${sha256}, got ${actual}.`
      );
    }
  }

  // #186 slice 10: the replies, hashed on their own (EnvelopeMeta.repliesSha256).
  let repliesSha256: string | undefined;
  if (carriesReplies(type) && obj[REPLIES_SECTION] !== undefined) {
    const section = obj[REPLIES_SECTION];
    if (section === null || typeof section !== 'object' || Array.isArray(section)) {
      throw new Error(`Malformed envelope payload: '${REPLIES_SECTION}' must be an object.`);
    }
    repliesSha256 = typeof env.repliesSha256 === 'string' ? env.repliesSha256 : '';
    if (repliesSha256) {
      const actual = computePayloadHash({ [REPLIES_SECTION]: section });
      if (actual !== repliesSha256) {
        throw new Error(
          `Envelope repliesSha256 mismatch — the replies have been modified since export. ` +
          `Expected ${repliesSha256}, got ${actual}.`
        );
      }
    }
    payload[REPLIES_SECTION] = section;
  } else if (carriesReplies(type) && typeof env.repliesSha256 === 'string' && env.repliesSha256) {
    // The export had replies and the file has none: they were taken out,
    // which `sha256` (over the other sections) cannot see (review R1).
    throw new Error(
      `Envelope lists repliesSha256 but the file has no '${REPLIES_SECTION}' section — the replies have been removed since export.`
    );
  }

  const warnings: string[] = [];
  if (compareVersions(version, currentVersion) > 0) {
    warnings.push(
      `Import was produced by a newer Reverie version (${version}, this build is ${currentVersion}). Proceeding, but some fields may not be recognized.`
    );
  }

  const envelope: EnvelopeMeta = { version, type, scope, exportedAt, includesEncrypted, sha256 };
  if (repliesSha256) envelope.repliesSha256 = repliesSha256;
  return { envelope, payload, warnings };
}

/**
 * Compare semver-ish x.y.z strings. Returns 1 if a > b, -1 if a < b, 0 if
 * equal. Tolerates prerelease suffixes by treating them as lower than a
 * release of the same x.y.z (`1.12.2-beta.0` < `1.12.2`). Non-numeric
 * segments fall back to string compare. Good enough for the future-version
 * warning — we don't need strict semver semantics here.
 */
function compareVersions(a: string, b: string): number {
  const [aRelease, aPre] = a.split('-', 2);
  const [bRelease, bPre] = b.split('-', 2);
  const ap = aRelease.split('.');
  const bp = bRelease.split('.');
  const len = Math.max(ap.length, bp.length);
  for (let i = 0; i < len; i++) {
    const an = Number(ap[i] ?? '0');
    const bn = Number(bp[i] ?? '0');
    if (!Number.isNaN(an) && !Number.isNaN(bn)) {
      if (an !== bn) return an > bn ? 1 : -1;
    } else {
      const as = ap[i] ?? '';
      const bs = bp[i] ?? '';
      if (as !== bs) return as > bs ? 1 : -1;
    }
  }
  if (aPre === bPre) return 0;
  if (aPre === undefined) return 1;
  if (bPre === undefined) return -1;
  return aPre > bPre ? 1 : -1;
}
