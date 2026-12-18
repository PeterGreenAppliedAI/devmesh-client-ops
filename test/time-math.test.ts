import { it } from "node:test";
import assert from "node:assert/strict";
import { ValidationError } from "../src/model.ts";
import {
  ROUNDING_RULES,
  formatTimeHours,
  timeAmount,
  timeHours,
  type RoundingRule,
} from "../src/time-math.ts";

it("lists the four rounding rules in form order", () => {
  assert.deepEqual(ROUNDING_RULES, ["none", "quarter_hour", "half_hour", "whole_hour"]);
});

it("rounds worked minutes to the nearest step, ties upward and at least one step", () => {
  // D1
  assert.equal(timeHours(50, "quarter_hour"), 0.75);
  assert.equal(timeHours(50, "half_hour"), 1);
  assert.equal(timeHours(50, "whole_hour"), 1);
  assert.equal(timeHours(50, "none"), 50 / 60);
  // D2
  assert.equal(timeHours(5, "quarter_hour"), 0.25);
  assert.equal(timeHours(5, "whole_hour"), 1);
  assert.equal(timeHours(45, "half_hour"), 1);
  assert.equal(timeHours(90, "whole_hour"), 2);
  // nearest multiple, with the lower multiple kept below the tie and advanced at it
  assert.equal(timeHours(22, "quarter_hour"), 0.25);
  assert.equal(timeHours(23, "quarter_hour"), 0.5);
  assert.equal(timeHours(30, "quarter_hour"), 0.5);
  assert.equal(timeHours(15, "half_hour"), 0.5);
  assert.equal(timeHours(44, "half_hour"), 0.5);
  assert.equal(timeHours(30, "whole_hour"), 1);
  assert.equal(timeHours(89, "whole_hour"), 1);
  assert.equal(timeHours(90, "whole_hour"), 2);
  // exact multiples are unchanged
  assert.equal(timeHours(15, "quarter_hour"), 0.25);
  assert.equal(timeHours(60, "quarter_hour"), 1);
  assert.equal(timeHours(120, "whole_hour"), 2);
  // the minimum is one step
  assert.equal(timeHours(1, "quarter_hour"), 0.25);
  assert.equal(timeHours(1, "half_hour"), 0.5);
  assert.equal(timeHours(1, "whole_hour"), 1);
});

it("formats none with two decimal places and stepped hours without redundant zeros", () => {
  // D1 display example
  assert.equal(formatTimeHours(50, "none"), "0.83");
  // fixed trailing zeros for none
  assert.equal(formatTimeHours(30, "none"), "0.50");
  assert.equal(formatTimeHours(60, "none"), "1.00");
  assert.equal(formatTimeHours(1, "none"), "0.02");
  // compact stepped displays, with no unit suffix
  assert.equal(formatTimeHours(50, "quarter_hour"), "0.75");
  assert.equal(formatTimeHours(50, "half_hour"), "1");
  assert.equal(formatTimeHours(50, "whole_hour"), "1");
  assert.equal(formatTimeHours(15, "quarter_hour"), "0.25");
  assert.equal(formatTimeHours(30, "quarter_hour"), "0.5");
  assert.equal(formatTimeHours(75, "quarter_hour"), "1.25");
  assert.equal(formatTimeHours(90, "whole_hour"), "2");
});

it("prices billed minutes from integer cents and returns null for an unset rate", () => {
  // D3
  assert.equal(timeAmount(50, "quarter_hour", 100), 75);
  assert.equal(timeAmount(1, "none", 120), 2);
  // unset and zero rates
  assert.equal(timeAmount(50, "quarter_hour", null), null);
  assert.equal(timeAmount(50, "quarter_hour", 0), 0);
  assert.equal(timeAmount(1, "whole_hour", 0), 0);
  // valid decimal rates keep their exact cents instead of a binary error
  assert.equal(timeAmount(30, "none", 0.29), 0.15);
  assert.equal(timeAmount(60, "none", 0.29), 0.29);
  assert.equal(timeAmount(30, "none", 0.01), 0.01);
  // half-cent ties round upward
  assert.equal(timeAmount(30, "quarter_hour", 0.01), 0.01);
  assert.equal(timeAmount(90, "none", 0.01), 0.02);
  assert.equal(timeAmount(150, "none", 0.01), 0.03);
  // exact thirds price from the quotient, never from the formatted hours
  assert.equal(timeAmount(20, "none", 100), 33.33);
  // a token charge below half a cent is still zero rather than a negative or null
  assert.equal(timeAmount(10, "none", 0.01), 0);
});

it("keeps exact BigInt arithmetic across a safe-integer minute count", () => {
  const minutes = Number.MAX_SAFE_INTEGER;
  const total = BigInt(minutes);
  const step = 60n;
  const rounded = ((total + step / 2n) / step) * step;
  assert.equal(timeHours(minutes, "whole_hour"), Number(rounded) / 60);
  assert.equal(timeHours(minutes, "none"), Number(total) / 60);
  const expectedCents = (total * 10000n + 30n) / 60n;
  assert.equal(timeAmount(minutes, "none", 100), Number(expectedCents) / 100);
});

it("refuses invalid minutes, rules and rates with ValidationError", () => {
  const badMinutes = [
    0,
    -1,
    1.5,
    NaN,
    Infinity,
    -Infinity,
    Number.MAX_SAFE_INTEGER + 1,
    Number.MAX_SAFE_INTEGER + 2,
  ];
  for (const minutes of badMinutes) {
    assert.throws(() => timeHours(minutes, "none"), ValidationError);
    assert.throws(() => formatTimeHours(minutes, "none"), ValidationError);
    assert.throws(() => timeAmount(minutes, "none", 100), ValidationError);
  }
  assert.throws(() => timeHours(30, "day" as RoundingRule), ValidationError);
  assert.throws(() => formatTimeHours(30, "day" as RoundingRule), ValidationError);
  // invalid minutes and rules are refused even when the rate is null
  assert.throws(() => timeAmount(0, "none", null), ValidationError);
  assert.throws(() => timeAmount(-5, "none", null), ValidationError);
  assert.throws(() => timeAmount(30, "day" as RoundingRule, null), ValidationError);
  for (const rate of [-1, 3.456, 0.001, NaN, Infinity, -Infinity]) {
    assert.throws(() => timeAmount(30, "none", rate), ValidationError);
  }
  assert.throws(() => timeAmount(30, "none", "100" as unknown as number), ValidationError);
  assert.throws(() => timeAmount(30, "none", undefined as unknown as number), ValidationError);
});
