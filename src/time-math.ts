/**
 * Time arithmetic for logged work: shared validation, billed-minute rounding
 * and the entry amount an hourly rate earns on those billed hours.
 *
 * The module is pure. It reads no clock, snapshot, store or rendered page, and
 * every amount is derived from billed whole minutes and integer cents rather
 * than from a formatted display string.
 */
import { ValidationError } from "./model.ts";

/** The rounding a worked minute count takes before hours or money derive from it. */
export type RoundingRule = "none" | "quarter_hour" | "half_hour" | "whole_hour";

/** Every rounding rule the workspace accepts, in the order the forms offer them. */
export const ROUNDING_RULES: readonly RoundingRule[] = [
  "none",
  "quarter_hour",
  "half_hour",
  "whole_hour",
];

/**
 * The minute step each rule advances to. `none` is zero because it bills the
 * worked minutes themselves.
 */
const ROUNDING_STEPS: Readonly<Record<RoundingRule, number>> = {
  none: 0,
  quarter_hour: 15,
  half_hour: 30,
  whole_hour: 60,
};

/** Require a positive safe whole number of worked minutes. */
function requireWorkedMinutes(minutes: unknown): number {
  if (typeof minutes !== "number" || !Number.isSafeInteger(minutes) || minutes <= 0) {
    throw new ValidationError("minutes must be a positive whole number");
  }
  return minutes;
}

/** Require one of the four supported rounding rules. */
function requireRoundingRule(rule: unknown): RoundingRule {
  if (typeof rule !== "string" || !(ROUNDING_RULES as readonly string[]).includes(rule)) {
    throw new ValidationError(`rule must be one of ${ROUNDING_RULES.join(", ")}`);
  }
  return rule as RoundingRule;
}

/**
 * The billed whole minutes for a worked count under one rule. `none` keeps the
 * exact minutes; a stepped rule advances to the nearest multiple of its 15, 30
 * or 60 minute step, rounds a tie upward and never bills less than one step.
 * The intermediate arithmetic is BigInt, so the product stays exact even where
 * a final step would push the rounded count past Number.MAX_SAFE_INTEGER.
 */
function billedMinutes(minutes: unknown, rule: unknown): bigint {
  const worked = requireWorkedMinutes(minutes);
  const checked = requireRoundingRule(rule);
  const step = ROUNDING_STEPS[checked];
  const total = BigInt(worked);
  if (step === 0) return total;
  const stepSize = BigInt(step);
  const remainder = total % stepSize;
  const lower = total - remainder;
  const nearest = 2n * remainder >= stepSize ? lower + stepSize : lower;
  return nearest < stepSize ? stepSize : nearest;
}

/** Billed hours for worked minutes under one rounding rule. */
export function timeHours(minutes: number, rule: RoundingRule): number {
  return Number(billedMinutes(minutes, rule)) / 60;
}

/**
 * The display text for billed hours. `none` always shows two decimal places
 * (`0.83`, `1.00`), while a stepped rule shows the shortest decimal for a whole
 * number of quarters (`0.75`, `1`, `1.25`). No unit suffix is added.
 */
export function formatTimeHours(minutes: number, rule: RoundingRule): string {
  const billed = billedMinutes(minutes, rule);
  if (rule === "none") return (Number(billed) / 60).toFixed(2);
  const whole = billed / 60n;
  const remainder = billed % 60n;
  if (remainder === 0n) return whole.toString();
  if (remainder === 15n) return `${whole}.25`;
  if (remainder === 30n) return `${whole}.5`;
  return `${whole}.75`;
}

/**
 * The integer cents a rate spells, read from the number's own decimal text
 * rather than from binary multiplication, so `0.29` is 29 cents and not a
 * sub-cent rate. A rate is nonnegative, finite and carries at most two decimal
 * places; exponent notation is expanded before the cents are counted.
 */
function requireRateCents(rate: unknown): bigint {
  if (typeof rate !== "number" || !Number.isFinite(rate)) {
    throw new ValidationError("rate must be a finite number or null");
  }
  if (rate < 0) {
    throw new ValidationError("rate must not be negative");
  }
  const match = /^(\d+)(?:\.(\d+))?(?:e([+-]?\d+))?$/i.exec(String(rate));
  if (match === null) {
    throw new ValidationError("rate must be a nonnegative number with at most two decimal places");
  }
  const fraction = match[2] ?? "";
  const exponent = match[3] === undefined ? 0 : Number(match[3]);
  const digits = BigInt(match[1] + fraction);
  const scale = fraction.length - exponent;
  if (scale <= 2) return digits * 10n ** BigInt(2 - scale);
  const divisor = 10n ** BigInt(scale - 2);
  if (digits % divisor !== 0n) {
    throw new ValidationError("rate must have at most two decimal places");
  }
  return digits / divisor;
}

/**
 * The dollar amount for worked minutes under one rounding rule and an hourly
 * rate, or null when no rate is set. The minutes and rule are validated before
 * the unset rate returns null, so an unset rate suppresses only the money. The
 * line is priced from the billed minutes and integer rate cents and rounded
 * half up to the cent as (billedMinutes * rateCents + 30) / 60.
 */
export function timeAmount(
  minutes: number,
  rule: RoundingRule,
  rate: number | null,
): number | null {
  const billed = billedMinutes(minutes, rule);
  if (rate === null) return null;
  const cents = requireRateCents(rate);
  const lineCents = (billed * cents + 30n) / 60n;
  return Number(lineCents) / 100;
}
