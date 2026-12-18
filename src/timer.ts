/**
 * The running stopwatch record and its pure transitions.
 *
 * One stopwatch session is persisted in schema 7 as a strict record: its
 * resolved placement, kind, optional single-line note, canonical UTC start,
 * the accumulated milliseconds of its closed pauses, an optional canonical
 * pause instant and the chronological pause intervals it recorded. No ticking
 * counter is ever stored: the elapsed time is derived from those timestamps and
 * the pause history with the shared `src/timer-math.ts` arithmetic.
 *
 * The module is pure. It reads no clock, snapshot, store or page: the caller
 * supplies the instant it validated inside the store's serialized commit, and
 * every transition returns a fresh record. Storage, placement resolution,
 * kind/note validation and persistence stay in `src/store.ts`.
 */
import { ValidationError } from "./model.ts";
import {
  activeMilliseconds,
  MINUTE_MILLISECONDS,
  requireTimerPauses,
  type TimerPauses,
} from "./timer-math.ts";

/** The kinds of work a stopwatch records, matching the time-entry kinds. */
export type TimerKind = "meeting" | "build" | "prep" | "research" | "admin";
export const TIMER_KINDS: readonly TimerKind[] = [
  "meeting",
  "build",
  "prep",
  "research",
  "admin",
];

/** The kind a start uses when none is supplied. */
export const DEFAULT_TIMER_KIND: TimerKind = "research";

/** One persisted pause pair in canonical UTC timestamps, with a null open resume. */
export type TimerPauseRecord = readonly [pauseStart: string, resumeOrNull: string | null];

/** The persisted record of one running (or paused) stopwatch session. */
export interface RunningTimer {
  /** The resolved client of the session. */
  readonly clientId: string;
  /** The resolved engagement of the session. */
  readonly engagementId: string;
  /** The resolved project, present only when the placement named one. */
  readonly projectId?: string;
  /** The canonical UTC instant the session started. */
  readonly startedAt: string;
  /** The kind of work the session records. */
  readonly kind: TimerKind;
  /** The trimmed single-line note, empty when no note was supplied. */
  readonly note: string;
  /** The summed milliseconds of every closed pause interval. */
  readonly pausedMs: number;
  /** The canonical UTC instant the open pause began, only while paused. */
  readonly pausedAt?: string;
  /** The chronological pause history: closed pairs and at most one final open pair. */
  readonly pauses: readonly TimerPauseRecord[];
}

/** A detached read of one running timer at an explicit instant. */
export interface RunningTimerView {
  readonly clientId: string;
  readonly engagementId: string;
  readonly projectId?: string;
  readonly startedAt: string;
  readonly kind: TimerKind;
  readonly note: string;
  readonly paused: boolean;
  readonly elapsedMs: number;
  /** The whole elapsed active minutes, floored from the elapsed milliseconds. */
  readonly elapsedMinutes: number;
}

const TIMER_RECORD_KEYS = [
  "clientId",
  "engagementId",
  "projectId",
  "startedAt",
  "kind",
  "note",
  "pausedMs",
  "pausedAt",
  "pauses",
] as const;

const CANONICAL_UTC = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

/** Require one canonical UTC timestamp string that round-trips exactly. */
export function requireTimerTimestamp(value: unknown, what: string): string {
  if (typeof value !== "string" || !CANONICAL_UTC.test(value)) {
    throw new ValidationError(`${what} must be a canonical UTC timestamp`);
  }
  const date = new Date(value);
  if (Number.isNaN(date.getTime()) || date.toISOString() !== value) {
    throw new ValidationError(`${what} must be a canonical UTC timestamp`);
  }
  return value;
}

/** Require a nonblank placement id string, kept exactly as supplied. */
function requirePlacementId(value: unknown, what: string): string {
  if (typeof value !== "string") {
    throw new ValidationError(`${what} must be a string`);
  }
  if (value.trim() === "") {
    throw new ValidationError(`${what} must be nonblank`);
  }
  return value;
}

/** Require the stored note to be trimmed single-line text; blank is allowed. */
function requireNote(value: unknown, what: string): string {
  if (typeof value !== "string") {
    throw new ValidationError(`${what} must be a string`);
  }
  if (/[\r\n\u2028\u2029]/.test(value)) {
    throw new ValidationError(`${what} must be single-line text`);
  }
  if (value !== value.trim()) {
    throw new ValidationError(`${what} must be trimmed`);
  }
  return value;
}

/** Require a nonnegative whole number of paused milliseconds. */
function requirePausedMs(value: unknown, what: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    throw new ValidationError(`${what} must be a nonnegative whole number of milliseconds`);
  }
  return value;
}

/** Require one timer kind token. */
function requireKind(value: unknown, what: string): TimerKind {
  if (typeof value !== "string" || !TIMER_KINDS.includes(value as TimerKind)) {
    throw new ValidationError(`${what} must be one of ${TIMER_KINDS.join(", ")}`);
  }
  return value as TimerKind;
}

/** Convert one pause pair into the epoch-millisecond arithmetic form. */
function pauseInMilliseconds(pause: TimerPauseRecord): readonly [number, number | null] {
  return [
    new Date(pause[0]).getTime(),
    pause[1] === null ? null : new Date(pause[1]).getTime(),
  ] as const;
}

/** Convert a complete stored pause history into the arithmetic form. */
function pausesInMilliseconds(pauses: readonly TimerPauseRecord[]): TimerPauses {
  return pauses.map(pauseInMilliseconds);
}

/**
 * Validate one persisted timer record and return it detached, in a consistent
 * property order. The record is strict: its keys are exact, its placement ids
 * nonblank, its timestamps canonical UTC, its note trimmed single-line text,
 * its pause history chronological and nonoverlapping through the shared
 * complete-history validation, `pausedAt` present exactly when the final
 * interval is open, and `pausedMs` exactly the summed milliseconds of every
 * closed pause. Nothing is sorted, repaired or clamped.
 */
export function parseRunningTimer(value: unknown, what = "runningTimer"): RunningTimer {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new ValidationError(`${what} must be an object`);
  }
  const record = value as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    if (!(TIMER_RECORD_KEYS as readonly string[]).includes(key)) {
      throw new ValidationError(`${what} has unsupported field ${JSON.stringify(key)}`);
    }
  }
  const clientId = requirePlacementId(record.clientId, `${what}.clientId`);
  const engagementId = requirePlacementId(record.engagementId, `${what}.engagementId`);
  const projectId =
    record.projectId === undefined
      ? undefined
      : requirePlacementId(record.projectId, `${what}.projectId`);
  const startedAt = requireTimerTimestamp(record.startedAt, `${what}.startedAt`);
  const kind = requireKind(record.kind, `${what}.kind`);
  const note = requireNote(record.note, `${what}.note`);
  const pausedMs = requirePausedMs(record.pausedMs, `${what}.pausedMs`);
  const pausedAt =
    record.pausedAt === undefined
      ? undefined
      : requireTimerTimestamp(record.pausedAt, `${what}.pausedAt`);
  if (!Array.isArray(record.pauses)) {
    throw new ValidationError(`${what}.pauses must be an array of pause intervals`);
  }
  const rawPauses = record.pauses as readonly unknown[];
  const pauses: TimerPauseRecord[] = [];
  let closedMs = 0;
  let openAt: string | null = null;
  for (let index = 0; index < rawPauses.length; index++) {
    const entry: unknown = rawPauses[index];
    if (!Array.isArray(entry) || entry.length !== 2) {
      throw new ValidationError(
        `${what}.pauses[${index}] must be a [pauseStart, resumeOrNull] pair`,
      );
    }
    const pauseStart = requireTimerTimestamp(entry[0], `${what}.pauses[${index}][0]`);
    const resumeOrNull =
      entry[1] === null ? null : requireTimerTimestamp(entry[1], `${what}.pauses[${index}][1]`);
    if (resumeOrNull === null) openAt = pauseStart;
    else closedMs += new Date(resumeOrNull).getTime() - new Date(pauseStart).getTime();
    pauses.push([pauseStart, resumeOrNull] as const);
  }
  // The shared complete-history validation enforces the chronology, the
  // nonoverlap, the open-final rule and the start bound in one place.
  requireTimerPauses(new Date(startedAt).getTime(), pausesInMilliseconds(pauses));
  if ((openAt === null) !== (pausedAt === undefined)) {
    throw new ValidationError(
      `${what}.pausedAt must be present exactly while the final pause interval is open`,
    );
  }
  if (pausedAt !== undefined && pausedAt !== openAt) {
    throw new ValidationError(`${what}.pausedAt must equal the final open pause start`);
  }
  if (pausedMs !== closedMs) {
    throw new ValidationError(`${what}.pausedMs must equal the sum of its closed pauses`);
  }
  return {
    clientId,
    engagementId,
    ...(projectId === undefined ? {} : { projectId }),
    startedAt,
    kind,
    note,
    pausedMs,
    ...(pausedAt === undefined ? {} : { pausedAt }),
    pauses,
  };
}

/**
 * Start a new session at the supplied instant: the placement is already
 * resolved and validated by the caller, the kind must be a timer kind and the
 * note trimmed single-line text (blank when none was supplied). The returned
 * record is validated by the same parser the loader uses.
 */
export function startTimerRecord(
  placement: { readonly clientId: string; readonly engagementId: string; readonly projectId?: string },
  kind: TimerKind,
  note: string,
  startedAt: string,
): RunningTimer {
  return parseRunningTimer({
    clientId: placement.clientId,
    engagementId: placement.engagementId,
    ...(placement.projectId === undefined ? {} : { projectId: placement.projectId }),
    startedAt,
    kind,
    note,
    pausedMs: 0,
    pauses: [],
  });
}

/** True when the timer currently holds an open pause interval. */
export function timerIsPaused(timer: RunningTimer): boolean {
  return timer.pausedAt !== undefined;
}

/**
 * Open a pause interval at `now`. A timer that is already paused is refused:
 * a pause is a transition from running alone, and its interval is appended
 * chronologically.
 */
export function pauseTimerRecord(timer: RunningTimer, now: string): RunningTimer {
  const current = parseRunningTimer(timer);
  const at = requireTimerTimestamp(now, "now");
  if (timerIsPaused(current)) {
    throw new ValidationError("The running timer is already paused");
  }
  if (at < current.startedAt) {
    throw new ValidationError("A pause cannot begin before the session start");
  }
  return parseRunningTimer({
    ...current,
    pausedAt: at,
    pauses: [...current.pauses, [at, null] as const],
  });
}

/**
 * Close the open pause interval at `now`, adding its whole milliseconds to the
 * accumulated closed total. A timer that is not paused, or an instant at or
 * before the open pause, is refused.
 */
export function resumeTimerRecord(timer: RunningTimer, now: string): RunningTimer {
  const current = parseRunningTimer(timer);
  const at = requireTimerTimestamp(now, "now");
  if (!timerIsPaused(current)) {
    throw new ValidationError("The running timer is not paused");
  }
  const pausedAt = current.pausedAt as string;
  if (at <= pausedAt) {
    throw new ValidationError("A pause must resume strictly after it begins");
  }
  const closed = [...current.pauses];
  closed[closed.length - 1] = [pausedAt, at] as const;
  return parseRunningTimer({
    ...current,
    pausedMs: current.pausedMs + (new Date(at).getTime() - new Date(pausedAt).getTime()),
    pauses: closed,
    pausedAt: undefined,
  });
}

/**
 * The elapsed active milliseconds a timer has accumulated by `now`: the
 * session's active time over its complete history, so a paused session counts
 * only up to its open pause start and a clock before the session start leaves
 * zero. The value is derived, never stored.
 */
export function timerElapsedMilliseconds(timer: RunningTimer, now: Date): number {
  const current = parseRunningTimer(timer);
  const start = new Date(current.startedAt).getTime();
  const end = now instanceof Date ? now.getTime() : Number.NaN;
  if (Number.isNaN(end)) {
    throw new ValidationError("now must be a valid instant");
  }
  return activeMilliseconds(start, end < start ? start : end, pausesInMilliseconds(current.pauses));
}

/**
 * Build the detached read of the running timer at an explicit instant: the
 * canonical session fields, the paused state, the elapsed milliseconds and the
 * floored whole elapsed minutes. It reads no clock and writes nothing.
 */
export function projectRunningTimer(timer: RunningTimer, now: Date): RunningTimerView {
  const current = parseRunningTimer(timer);
  const elapsedMs = timerElapsedMilliseconds(current, now);
  return {
    clientId: current.clientId,
    engagementId: current.engagementId,
    ...(current.projectId === undefined ? {} : { projectId: current.projectId }),
    startedAt: current.startedAt,
    kind: current.kind,
    note: current.note,
    paused: timerIsPaused(current),
    elapsedMs,
    elapsedMinutes: Math.floor(elapsedMs / MINUTE_MILLISECONDS),
  };
}

/** The stored pause history of a timer in the epoch-millisecond arithmetic form. */
export function timerPausesInMilliseconds(timer: RunningTimer): TimerPauses {
  return pausesInMilliseconds(parseRunningTimer(timer).pauses);
}
