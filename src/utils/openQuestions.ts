/**
 * Open questions on the front page (#226, forum slice 8; design
 * docs/design-189-forum-threads.md, #226). Pure: the caller loads the miss
 * log and the threads and says what answers a key.
 *
 * Two kinds, and nothing else:
 * - A committed `question` reply: a thread whose newest replies are questions
 *   (ThreadSummary.openQuestions), on every clone. Its line is read from
 *   filenames alone; no reply file is opened (owner decision 2026-12-02).
 * - A local miss: the same key or `find` query missed in two sessions within
 *   14 days on this machine (O6), marked as local.
 *
 * Owner decisions 2026-12-02: age retires both kinds after 14 days; a miss
 * row counts on the front page of the store it was missed in (its project,
 * or none); a missed text is taken as a key whether `get` or `find` missed
 * it, since a row does not say which.
 */
import type { MissPath } from './telemetry';
import { foldReplyKey, type ThreadSummary } from './replies';

/** How long a question stays open without an answer. */
export const QUESTION_WINDOW_DAYS = 14;
const QUESTION_WINDOW_MS = QUESTION_WINDOW_DAYS * 86_400_000;
/** Sessions that must have missed a text for it to be a question. */
export const QUESTION_MIN_SESSIONS = 2;
/** Questions the front page lists; the header counts the rest. */
export const OPEN_QUESTIONS_MAX = 5;
/** A missed text is cut to this many characters on its line. */
const MISS_TEXT_MAX_CHARS = 60;

export type OpenQuestion =
  | { from: 'reply'; key: string; count: number; last: number; by: string }
  | { from: 'miss'; key: string; sessions: number; last: number };

/** The store a front page reads, as a miss row names it (#226 slice 2). */
export interface MissView {
  /** The project directory, or undefined for a front page of the global store alone. */
  project: string | undefined;
  projectId?: string | undefined;
}

/**
 * Whether a miss row was missed in the store `view` reads: a row of the same
 * project (same projectId, or same directory) on a project front page; a row
 * with no project on a global one. Rows written before slice 2 name no
 * project, so they count as global.
 */
export function rowInView(row: Pick<MissPath, 'project' | 'projectId'>, view: MissView): boolean {
  if (view.project === undefined) return row.project === undefined && row.projectId === undefined;
  if (row.project === view.project) return true;
  return row.projectId !== undefined && view.projectId !== undefined && row.projectId === view.projectId;
}

/**
 * The questions from the miss log: per key (folded as replies fold one),
 * the rows of the last 14 days in `view`, after the newest writeback of that
 * key; a key missed in two sessions or more is a question unless `answered`
 * says the store has it now. Namespace-wide rows (an empty key) are left out,
 * and so is a row that is not one: not an object, or a time that is not a
 * finite number. A row dated after `now` waits until it is not (review of
 * #332, R1): it would never age out, and a time past the Date range cannot
 * be printed.
 */
export function missQuestions(
  rows: readonly MissPath[],
  view: MissView,
  answered: (key: string) => boolean,
  now: number,
): OpenQuestion[] {
  const since = now - QUESTION_WINDOW_MS;
  const byKey = new Map<string, MissPath[]>();
  for (const raw of rows as readonly unknown[]) {
    if (raw === null || typeof raw !== 'object') continue;
    const row = raw as MissPath;
    if (typeof row.key !== 'string' || row.key === '' || !Number.isFinite(row.ts)) continue;
    if (!rowInView(row, view)) continue;
    const k = foldReplyKey(row.key);
    const list = byKey.get(k);
    if (list) list.push(row);
    else byKey.set(k, [row]);
  }
  const out: OpenQuestion[] = [];
  for (const list of byKey.values()) {
    // A writeback answers the misses before it, its own included. One dated
    // after now waits until it is not, as a miss does: it would answer every
    // later miss of the key for good (confirmation pass of #332, b).
    let writtenBack = -Infinity;
    for (const r of list) {
      if (r.resolution !== 'writeback') continue;
      const at = Number.isFinite(r.resolvedAt) ? r.resolvedAt : r.ts;
      if (at <= now) writtenBack = Math.max(writtenBack, at);
    }
    const open = list.filter(r => r.ts >= since && r.ts <= now && r.ts > writtenBack && r.resolution !== 'writeback');
    const sessions = new Set(open.map(r => r.session));
    if (sessions.size < QUESTION_MIN_SESSIONS) continue;
    const newest = open.reduce((a, b) => (b.ts > a.ts ? b : a));
    if (answered(newest.key)) continue;
    out.push({ from: 'miss', key: newest.key, sessions: sessions.size, last: newest.ts });
  }
  return out;
}

/** The committed questions among `threads`: open, and asked within the last 14 days. */
export function replyQuestions(threads: Iterable<readonly [string, ThreadSummary]>, now: number): OpenQuestion[] {
  const since = now - QUESTION_WINDOW_MS;
  const out: OpenQuestion[] = [];
  for (const [key, t] of threads) {
    // openQuestions counts the thread's newest replies while they are
    // questions, so the newest reply is the newest open question.
    if (t.openQuestions > 0 && t.last.created >= since) {
      out.push({ from: 'reply', key, count: t.openQuestions, last: t.last.created, by: t.last.by });
    }
  }
  return out;
}

/**
 * Every open question in front-page order: committed questions first, newest
 * first; then local misses, most sessions first, then newest.
 */
export function orderQuestions(questions: readonly OpenQuestion[]): OpenQuestion[] {
  const rank = (q: OpenQuestion): number => (q.from === 'reply' ? 0 : 1);
  const weight = (q: OpenQuestion): number => (q.from === 'miss' ? q.sessions : 0);
  return [...questions].sort((a, b) =>
    rank(a) - rank(b) || weight(b) - weight(a) || b.last - a.last || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
}

const utcDate = (ms: number): string => new Date(ms).toISOString().slice(0, 10);

/**
 * A missed text as its line names it: cut to 60 characters, and quoted (JSON)
 * unless it reads as a plain key, so a query with spaces or control
 * characters stays one line and reads as what was typed.
 */
export function missTextLabel(text: string): string {
  const chars = [...text];
  const cut = chars.length > MISS_TEXT_MAX_CHARS ? `${chars.slice(0, MISS_TEXT_MAX_CHARS).join('')}…` : text;
  return /^[\p{L}\p{N}_.-]+$/u.test(text) ? cut : JSON.stringify(cut);
}

/** One question's line, indented under the section header. */
export function formatQuestionLine(q: OpenQuestion): string {
  return q.from === 'reply'
    ? `  ${q.key}: ${q.count} question${q.count === 1 ? '' : 's'}, last ${utcDate(q.last)} by ${q.by}`
    : `  ${missTextLabel(q.key)}: missed in ${q.sessions} sessions, last ${utcDate(q.last)} (local)`;
}

/**
 * The section listed: a header, then at most `max` lines (five on the front
 * page; every question at `full`, review of #332, R3). Empty when there is
 * no question.
 */
export function questionSectionLines(questions: readonly OpenQuestion[], max: number = OPEN_QUESTIONS_MAX): string[] {
  if (questions.length === 0) return [];
  const shown = questions.slice(0, max);
  const header = shown.length < questions.length ? `Open questions (${shown.length} of ${questions.length}):` : 'Open questions:';
  return [header, ...shown.map(formatQuestionLine)];
}

/** The section collapsed to one line, when the budget is short (#226). `fullHint`: `use --tier full` / `pass tier:"full"`. */
export function collapsedQuestionLine(count: number, fullHint: string): string {
  return `Open questions: ${count}, unlisted to fit the size budget (${fullHint} to list them)`;
}

/** Bytes the section adds to the front page: a blank line, then its lines. 0 when it has none. */
export function questionSectionBytes(lines: readonly string[]): number {
  if (lines.length === 0) return 0;
  return lines.reduce((n, l) => n + Buffer.byteLength(`${l}\n`, 'utf8'), 1);
}
