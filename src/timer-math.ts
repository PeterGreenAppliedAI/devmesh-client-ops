/**
 * Pure stopwatch arithmetic: the active milliseconds of a session through a
 * chosen end, the saved whole minutes a stop records, and the review flag a
 * stop past twelve active hours raises.
 *
 * The module is pure. It reads no clock, snapshot, store or rendered page: the
 * caller supplies epoch milliseconds and the complete pause history, and every
 * figure is derived from that history without sorting or mutating it.
 */
import { ValidationError, timerFieldDiagnostic } from "./model.ts";

/** One pause as `[pauseStart, resumeOrNull]`; a null resume marks the open pause. */
export type TimerPause = readonly [pauseStart: number, resumeOrNull: number | null];

/** A readonly pause history in the order it was recorded. */
export type TimerPauses = readonly TimerPause[];

/** Milliseconds in one minute. */
export const MINUTE_MILLISECONDS = 60_000;

/** Twelve active hours: the threshold a stop must exceed to need review. */
export const REVIEW_THRESHOLD_MILLISECONDS = 43_200_000;

/** The saved minutes a stop records and whether its active time needs review. */
export interface StopDetails {
  readonly minutes: number;
  readonly needsReview: boolean;
}

/** Require one finite epoch-millisecond instant. */
function requireInstant(value: unknown, what: string): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new ValidationError(`${what} must be a finite number of epoch milliseconds`);
  }
  return value;
}

/**
 * Validate the complete pause history against the session start. Pause starts
 * are validated as finite instants that fall at or after the start, each closed
 * interval must end strictly after it begins, the intervals must appear in
 * chronological, nonoverlapping order (touching endpoints are allowed) and only
 * a final interval may be open. The whole history is checked, including pauses
 * that begin after the chosen end, and nothing is sorted or changed.
 */
function requirePauses(start: number, pauses: TimerPauses): TimerPauses {
  if (!Array.isArray(pauses)) {
    throw new ValidationError("pauses must be an array of pause intervals");
  }
  let previousEnd: number | null = null;
  let openSeen = false;
  for (let index = 0; index < pauses.length; index++) {
    const entry: unknown = pauses[index];
    if (!Array.isArray(entry) || entry.length !== 2) {
      throw new ValidationError("each pause must be a [pauseStart, resumeOrNull] pair");
    }
    const pauseStart = requireInstant(entry[0], "pause start");
    const resume = entry[1];
    if (openSeen) {
      throw new ValidationError("the open pause must be the final interval");
    }
    if (pauseStart < start) {
      throw new ValidationError("a pause cannot begin before the session start");
    }
    // The overlap check precedes the open-pause branch so a final open
    // interval is checked against the previous closed one exactly like a
    // closed interval.
    if (previousEnd !== null && pauseStart < previousEnd) {
      throw new ValidationError("pauses must be chronological, nonoverlapping intervals");
    }
    if (resume === null) {
      openSeen = true;
      previousEnd = null;
      continue;
    }
    const resumeAt = requireInstant(resume, "pause resume");
    if (resumeAt <= pauseStart) {
      throw new ValidationError("a pause must resume strictly after it begins");
    }
    previousEnd = resumeAt;
  }
  return pauses;
}

/**
 * The shared complete-history validation for a timer record or a stopped
 * timer entry's retained evidence. The start is validated as a finite instant
 * before the same pause rules the arithmetic applies are enforced.
 */
export function requireTimerPauses(start: number, pauses: TimerPauses): TimerPauses {
  const sessionStart = requireInstant(start, "start");
  return requirePauses(sessionStart, pauses);
}

/**
 * The active milliseconds between `start` and `end` over the complete pause
 * history. Only the pause time intersecting the session through the chosen end
 * is subtracted, so a pause beginning after a corrected end contributes zero
 * and an open pause contributes through the end alone. Both endpoints are
 * finite instants and `end` may equal `start`, which leaves zero active time.
 */
export function activeMilliseconds(start: number, end: number, pauses: TimerPauses): number {
  const sessionStart = requireInstant(start, "start");
  const sessionEnd = requireInstant(end, "end");
  if (sessionEnd < sessionStart) {
    throw new ValidationError(
      "end must not precede start",
      timerFieldDiagnostic("endTime", "running_end_before_start"),
    );
  }
  const history = requirePauses(sessionStart, pauses);
  let paused = 0;
  for (const [pauseStart, resumeOrNull] of history) {
    const pausedUntil = resumeOrNull ?? sessionEnd;
    const contribution = Math.max(
      0,
      Math.min(sessionEnd, pausedUntil) - Math.max(sessionStart, pauseStart),
    );
    paused += contribution;
  }
  return sessionEnd - sessionStart - paused;
}

/**
 * The saved minutes and review flag for one stop. `now` bounds the chosen end:
 * a stop is accepted at or before the current instant and refused after it.
 * The twelve-hour review flag is read from the active milliseconds before any
 * minute conversion, and a save always records at least one whole minute.
 */
export function stopDetails(
  start: number,
  end: number,
  now: number,
  pauses: TimerPauses,
): StopDetails {
  const sessionStart = requireInstant(start, "start");
  const sessionEnd = requireInstant(end, "end");
  const current = requireInstant(now, "now");
  if (sessionEnd > current) {
    throw new ValidationError(
      "end must not be after now",
      timerFieldDiagnostic("endTime", "running_end_after_now"),
    );
  }
  const active = activeMilliseconds(sessionStart, sessionEnd, pauses);
  const minutes = Math.max(1, Math.floor(active / MINUTE_MILLISECONDS));
  return { minutes, needsReview: active > REVIEW_THRESHOLD_MILLISECONDS };
}

/** The whole billable minutes a stop saves, always at least one. */
export function stopMinutes(
  start: number,
  end: number,
  now: number,
  pauses: TimerPauses,
): number {
  return stopDetails(start, end, now, pauses).minutes;
}
