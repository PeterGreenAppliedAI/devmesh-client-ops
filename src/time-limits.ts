/**
 * The shared hourly-rate and worked-minute limits a newly entered value may be
 * recorded under.
 *
 * The module is pure: it reads no clock, snapshot, store or page, and it leaves
 * the historical numeric domain untouched. Records, parsers and time arithmetic
 * keep the wider domain `src/model.ts` accepts; this module only decides
 * whether a new value is permitted, so the write validators and the future
 * editor preview share one definition of the permitted numeric intervals. Its
 * only dependency is the shared cents validator and the shared
 * `ValidationError` of the dependency-free `src/model.ts` leaf.
 */
import { requireRateCents, ValidationError } from "./model.ts";

/** The two optional numeric settings that bound a newly entered rate. */
export interface RateLimits {
  /** The lowest hourly rate a new entry may name; absent means 0. */
  readonly lowest_hourly_rate?: number;
  /** The highest hourly rate a new entry may name; absent means `MAX_HOURLY_RATE`. */
  readonly highest_hourly_rate?: number;
}

/** The absolute ceiling for a newly entered hourly rate, in dollars. */
export const MAX_HOURLY_RATE = 10000;

/** The absolute ceiling for a newly entered worked duration, in minutes. */
export const MAX_WORKED_MINUTES = 1440;

/** One inclusive numeric interval a new value may fall in. */
export interface LimitInterval {
  readonly low: number;
  readonly high: number;
}

/** The settings control or entry control a limit failure belongs to. */
export type LimitField = "rate" | "minutes" | "lowest_hourly_rate" | "highest_hourly_rate";

/** A limit refusal: the shared `ValidationError` carrying its field association. */
export interface LimitError extends ValidationError {
  readonly field: LimitField;
}

/** The two rate settings a workspace supplies, and the control each names. */
type RateSettingField = "lowest_hourly_rate" | "highest_hourly_rate";

const RATE_SETTING_LABELS: Readonly<Record<RateSettingField, string>> = {
  lowest_hourly_rate: "Lowest hourly rate",
  highest_hourly_rate: "Highest hourly rate",
};

/** The absolute ceiling read as integer cents, so the bound comparison is exact. */
const MAX_RATE_CENTS = BigInt(MAX_HOURLY_RATE) * 100n;

/** The one duration refusal: the same message for every invalid shape or range. */
const MINUTE_RANGE_MESSAGE = `Enter 1 to ${MAX_WORKED_MINUTES} whole minutes (24 hours maximum).`;

/**
 * One limit refusal: the shared `ValidationError`, its name unchanged, with a
 * machine-readable `field` association so a form adapter can attach the plain
 * message to `hourlyRate`, `rate`, `minutes` or the failed settings control
 * without parsing the English. The message stays plain so a caller can append
 * timer-specific recovery guidance itself.
 */
function limitError(field: LimitField, message: string): LimitError {
  const error = new ValidationError(message) as ValidationError & { field?: LimitField };
  error.field = field;
  return error as LimitError;
}

/** A dollar amount with US thousands separators and exactly two decimal places. */
function dollars(amount: number): string {
  const value = amount === 0 ? 0 : amount;
  return value.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

/** The instruction one malformed or excessive rate setting reports. */
function rateSettingMessage(field: RateSettingField): string {
  return `${RATE_SETTING_LABELS[field]}: Enter a dollar amount from $${dollars(0)} to $${dollars(MAX_HOURLY_RATE)} with at most two decimal places.`;
}

/** The out-of-range rate refusal for the actual effective endpoints. */
function rateRangeMessage(low: number, high: number): string {
  const tail = low > 0 ? ", or $0.00 for unpaid work." : ".";
  return `Enter an hourly rate from $${dollars(low)} to $${dollars(high)}${tail}`;
}

/** True when one inclusive interval holds the value. */
function within(interval: LimitInterval, value: number): boolean {
  return value >= interval.low && value <= interval.high;
}

/** True when any interval of the union holds the value, in the supplied order. */
function covers(intervals: readonly LimitInterval[], value: number): boolean {
  return intervals.some((interval) => within(interval, value));
}

/** One supplied bound read through the shared cents validator and the ceiling. */
function requireRateSetting(field: RateSettingField, value: number): number {
  let cents: bigint;
  try {
    cents = requireRateCents(value);
  } catch {
    throw limitError(field, rateSettingMessage(field));
  }
  if (cents > MAX_RATE_CENTS) throw limitError(field, rateSettingMessage(field));
  return value;
}

/**
 * The effective endpoints for newly entered rates: a missing bound defaults to
 * 0 or `MAX_HOURLY_RATE`, an explicit zero stays zero, each supplied bound is
 * validated through `requireRateCents` and the absolute ceiling, equal endpoints
 * are valid and a reversed pair is refused.
 */
export function rateBounds(limits: RateLimits): { low: number; high: number } {
  const low =
    limits.lowest_hourly_rate === undefined
      ? 0
      : requireRateSetting("lowest_hourly_rate", limits.lowest_hourly_rate);
  const high =
    limits.highest_hourly_rate === undefined
      ? MAX_HOURLY_RATE
      : requireRateSetting("highest_hourly_rate", limits.highest_hourly_rate);
  if (low > high) {
    throw limitError("lowest_hourly_rate", "Lowest hourly rate cannot exceed Highest hourly rate.");
  }
  return { low, high };
}

/**
 * A previously stored rate, or `undefined` when the value cannot have been
 * stored: only a shape-valid number earns an unchanged-value exception.
 */
function storedRate(previous: number | null | undefined): number | undefined {
  if (typeof previous !== "number") return undefined;
  try {
    requireRateCents(previous);
  } catch {
    return undefined;
  }
  return previous;
}

/** A previously stored duration, or `undefined` when it has no valid shape. */
function storedMinutes(previous: number | undefined): number | undefined {
  return typeof previous === "number" && Number.isSafeInteger(previous) && previous > 0
    ? previous
    : undefined;
}

/**
 * The permitted rate intervals for validated bounds: the unchanged singleton of
 * a shape-valid previous value first, then the paid zero singleton and then the
 * inclusive paid range. The caller checks the unchanged singletons before the
 * ordinary range, so the order is the decision order too.
 */
function rateIntervalsFor(
  bounds: { low: number; high: number },
  previous?: number | null,
): readonly LimitInterval[] {
  const intervals: LimitInterval[] = [];
  const unchanged = storedRate(previous);
  if (unchanged !== undefined) intervals.push({ low: unchanged, high: unchanged });
  intervals.push({ low: 0, high: 0 }, { low: bounds.low, high: bounds.high });
  return intervals;
}

/**
 * The inclusive numeric intervals a newly entered rate may fall in: the
 * unchanged singleton of a shape-valid previous value supplied for this edit,
 * the permitted singleton zero and the paid range the settings select. A
 * malformed previous value adds nothing, so it cannot qualify for the exception
 * and does not invalidate the candidate.
 */
export function rateIntervals(limits: RateLimits, previous?: number | null): readonly LimitInterval[] {
  return rateIntervalsFor(rateBounds(limits), previous);
}

/**
 * The inclusive numeric intervals a newly entered duration may fall in: 1
 * through `MAX_WORKED_MINUTES`, plus the unchanged singleton of a shape-valid
 * previous value supplied for this edit.
 */
export function minuteIntervals(previous?: number): readonly LimitInterval[] {
  const intervals: LimitInterval[] = [];
  const unchanged = storedMinutes(previous);
  if (unchanged !== undefined) intervals.push({ low: unchanged, high: unchanged });
  intervals.push({ low: 1, high: MAX_WORKED_MINUTES });
  return intervals;
}

/**
 * Decide whether a newly entered rate may be recorded. The settings are
 * validated before any candidate shortcut, `null` and `undefined` are permitted
 * so callers keep their distinct meanings, a numeric candidate goes through the
 * shared `requireRateCents` validation first — its own shape reason is
 * preserved with the `rate` field — and only then does the candidate qualify
 * for the unchanged-value exception or the permitted range. Zero is accepted
 * independently of the configured minimum.
 */
export function requireEntryRate(
  value: number | null | undefined,
  limits: RateLimits,
  previous?: number | null,
): void {
  const bounds = rateBounds(limits);
  if (value === null || value === undefined) return;
  try {
    requireRateCents(value);
  } catch (cause) {
    const reason = cause instanceof ValidationError ? cause.message : "rate must be a finite number or null";
    throw limitError("rate", reason);
  }
  if (covers(rateIntervalsFor(bounds, previous), value)) return;
  throw limitError("rate", rateRangeMessage(bounds.low, bounds.high));
}

/**
 * Decide whether a newly entered duration may be recorded. The value must be a
 * positive safe whole number and must fall in the permitted intervals — the
 * unchanged singleton of a shape-valid previous value first, then 1 through
 * `MAX_WORKED_MINUTES` — and every invalid shape or range reports the one
 * duration refusal.
 */
export function requireEntryMinutes(value: number, previous?: number): void {
  const intervals = minuteIntervals(previous);
  if (typeof value === "number" && Number.isSafeInteger(value) && value > 0 && covers(intervals, value)) return;
  throw limitError("minutes", MINUTE_RANGE_MESSAGE);
}
