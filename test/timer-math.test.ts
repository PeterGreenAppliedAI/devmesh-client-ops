import { it } from "node:test";
import assert from "node:assert/strict";
import { ValidationError } from "../src/model.ts";
import {
  MINUTE_MILLISECONDS,
  REVIEW_THRESHOLD_MILLISECONDS,
  activeMilliseconds,
  stopDetails,
  stopMinutes,
} from "../src/timer-math.ts";

/** One pause pair, keeping the literals readonly tuples the module accepts. */
const pause = (from: number, to: number | null): readonly [number, number | null] => [from, to];

const start = Date.parse("2026-12-18T09:00:00.000Z");
const minute = MINUTE_MILLISECONDS;
/** The instant `m` whole minutes after the fixed 09:00 start. */
const at = (m: number) => start + m * minute;
/** The instant `m` whole minutes plus `ms` milliseconds after the start. */
const after = (m: number, ms: number) => start + m * minute + ms;

const twelveHours = REVIEW_THRESHOLD_MILLISECONDS;

it("subtracts the pause intersecting a 09:00 to 09:45 session (D1)", () => {
  const pauses = [pause(at(10), at(25))];
  assert.equal(activeMilliseconds(start, at(45), pauses), 1_800_000);
  assert.equal(stopMinutes(start, at(45), at(45), pauses), 30);
  assert.deepEqual(stopDetails(start, at(45), at(45), pauses), { minutes: 30, needsReview: false });
});

it("clips a pause to a corrected end while keeping the whole history valid (D2)", () => {
  const pauses = [pause(at(10), at(25))];
  assert.equal(stopMinutes(start, at(20), at(45), pauses), 10);
  assert.equal(stopMinutes(start, at(35), at(45), pauses), 20);
  // a pause beginning after the corrected end contributes zero
  assert.equal(activeMilliseconds(start, at(5), pauses), 5 * minute);
  assert.equal(stopMinutes(start, at(5), at(45), pauses), 5);
});

it("refuses an end before the start or after now, and saves at least one minute (D3)", () => {
  assert.throws(() => stopMinutes(start, at(-1), at(45), []), ValidationError);
  assert.throws(() => stopMinutes(start, at(46), at(45), []), ValidationError);
  assert.throws(() => activeMilliseconds(start, at(-1), []), ValidationError);
  assert.equal(stopMinutes(start, at(0), at(45), []), 1);
  assert.equal(stopMinutes(start, after(0, 20_000), at(45), []), 1);
  // zero elapsed and a fractional minute both save one minute
  assert.equal(stopMinutes(start, start, at(45), []), 1);
  assert.equal(stopMinutes(start, after(1, 59_999), at(45), []), 1);
  assert.equal(stopMinutes(start, at(2), at(45), []), 2);
});

it("treats the open pause as running through the chosen end", () => {
  assert.equal(activeMilliseconds(start, at(45), [pause(at(10), null)]), 10 * minute);
  assert.equal(stopMinutes(start, at(45), at(45), [pause(at(10), null)]), 10);
  assert.equal(activeMilliseconds(start, at(10), [pause(at(10), null)]), 10 * minute);
  // only an open final interval is accepted
  assert.throws(() => activeMilliseconds(start, at(45), [pause(at(10), null), pause(at(30), at(40))]), ValidationError);
});

it("subtracts touching and adjacent intervals without double counting", () => {
  const touching = [pause(at(10), at(20)), pause(at(20), at(30))];
  assert.equal(activeMilliseconds(start, at(45), touching), 25 * minute);
  assert.equal(stopMinutes(start, at(45), at(45), touching), 25);
  const before = JSON.stringify(touching);
  activeMilliseconds(start, at(45), touching);
  assert.equal(JSON.stringify(touching), before);
});

it("refuses a final open pause that starts inside the preceding closed pause (D1)", () => {
  assert.throws(
    () => activeMilliseconds(start, at(45), [pause(at(10), at(25)), pause(at(15), null)]),
    (error: unknown) =>
      error instanceof ValidationError &&
      error.message === "pauses must be chronological, nonoverlapping intervals",
    "an overlapping open pause is refused before any subtraction",
  );
});

it("accepts a final open pause that starts exactly where the closed pause ends (D2)", () => {
  const pauses = [pause(at(10), at(25)), pause(at(25), null)];
  assert.equal(activeMilliseconds(start, at(45), pauses), 600_000);
});

it("never mutates or reorders the pause history it is handed", () => {
  const open: readonly (readonly [number, number | null])[] = [
    [at(10), at(25)],
    [at(30), null],
  ];
  const before = JSON.stringify(open);
  assert.equal(activeMilliseconds(start, at(45), open), 15 * minute);
  assert.equal(stopMinutes(start, at(45), at(45), open), 15);
  assert.equal(JSON.stringify(open), before);
});

it("flags a stop only once active time passes twelve hours", () => {
  assert.equal(stopDetails(start, start + twelveHours, start + twelveHours, []).needsReview, false);
  assert.equal(stopMinutes(start, start + twelveHours, start + twelveHours, []), 720);
  const justOver = start + twelveHours + 1;
  assert.equal(stopDetails(start, justOver, justOver, []).needsReview, true);
  // the flag is read from the milliseconds, so one millisecond past twelve hours
  // still floors to 720 saved minutes and yet needs review
  assert.equal(stopMinutes(start, justOver, justOver, []), 720);
  const pauses = [pause(at(10), at(25))];
  assert.equal(stopDetails(start, at(45), at(45), pauses).needsReview, false);
});

it("lets a pause pull a long session back under the review threshold", () => {
  const pauses = [pause(at(10), at(60))];
  const active = activeMilliseconds(start, at(45), pauses);
  assert.equal(active, 10 * minute);
  assert.equal(stopDetails(start, at(45), at(45), pauses).needsReview, false);
  const end = start + twelveHours + 10 * minute;
  assert.equal(activeMilliseconds(start, end, pauses), start + twelveHours + 10 * minute - start - 50 * minute);
  assert.equal(stopDetails(start, end, end, pauses).needsReview, false);
  assert.equal(stopDetails(start, end, end, []).needsReview, true);
});

it("refuses nonfinite timestamps and malformed histories", () => {
  assert.throws(() => activeMilliseconds(Number.NaN, at(45), []), ValidationError);
  assert.throws(() => activeMilliseconds(start, Number.POSITIVE_INFINITY, []), ValidationError);
  assert.throws(() => stopMinutes(start, at(45), Number.NaN, []), ValidationError);
  assert.throws(() => activeMilliseconds(start, at(45), [pause(Number.NaN, at(20))]), ValidationError);
  assert.throws(() => activeMilliseconds(start, at(45), [pause(at(10), Number.POSITIVE_INFINITY)]), ValidationError);
  const triple = [[at(10), at(20), at(30)]] as unknown as readonly (readonly [number, number | null])[];
  assert.throws(() => activeMilliseconds(start, at(45), triple), ValidationError);
  assert.throws(() => activeMilliseconds(start, at(45), "none" as never), ValidationError);
});

it("refuses reversed, zero-length, overlapping, out-of-order and losing pauses", () => {
  assert.throws(() => activeMilliseconds(start, at(45), [pause(at(8), at(5))]), ValidationError);
  assert.throws(() => activeMilliseconds(start, at(45), [pause(at(10), at(10))]), ValidationError);
  assert.throws(() => activeMilliseconds(start, at(45), [pause(at(20), at(30)), pause(at(10), at(15))]), ValidationError);
  assert.throws(() => activeMilliseconds(start, at(45), [pause(at(5), at(12)), pause(at(9), at(15))]), ValidationError);
  assert.throws(() => activeMilliseconds(start, at(45), [pause(at(-1), at(5))]), ValidationError);
  assert.throws(() => activeMilliseconds(start, at(45), [pause(at(20), null), pause(at(30), null)]), ValidationError);
  // the whole history is validated even when the chosen end precedes a later pause
  assert.throws(() => activeMilliseconds(start, at(5), [pause(at(25), at(20))]), ValidationError);
  assert.throws(() => activeMilliseconds(start, at(5), [pause(at(25), null), pause(at(30), null)]), ValidationError);
});
