import assert from 'node:assert/strict';

type Rule = 'none' | 'quarter_hour' | 'half_hour' | 'whole_hour';
type Impl = {
  timeHours(minutes: number, rule: Rule): number;
  timeAmount(minutes: number, rule: Rule, rate: number | null): number | null;
};

export function contract(impl: Impl): void {
  const rules: Rule[] = ['none', 'quarter_hour', 'half_hour', 'whole_hour'];
  const steps = [0, 15, 30, 60];
  for (const [m, r, h] of [[50, 1, 0.75], [50, 2, 1], [50, 3, 1], [5, 1, 0.25], [5, 3, 1], [45, 2, 1], [90, 3, 2], [50, 0, 50 / 60]]) {
    assert.equal(impl.timeHours(m, rules[r]), h);
  }
  assert.equal(impl.timeAmount(50, 'quarter_hour', 100), 75);
  assert.equal(impl.timeAmount(1, 'none', 120), 2);
  assert.equal(impl.timeAmount(30, 'none', 0.01), 0.01);
  assert.equal(impl.timeAmount(50, 'quarter_hour', null), null);
  assert.equal(impl.timeAmount(50, 'quarter_hour', 0), 0);
  for (const m of [0, -1, 1.5, NaN, Infinity]) assert.throws(() => impl.timeHours(m, 'none'));
  assert.throws(() => impl.timeHours(30, 'day' as Rule));
  for (const rate of [-1, 3.456, NaN, Infinity]) assert.throws(() => impl.timeAmount(30, 'none', rate));
  let seed = 661;
  function next(): number { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return seed; }
  for (let i = 0; i < 200; i++) {
    const j = i % 4;
    const m = 1 + next() % 3000;
    const cents = next() % 50001;
    const step = steps[j];
    const lower = step === 0 ? m : m - m % step;
    const billed = step === 0 ? m : Math.max(step, lower + (2 * (m - lower) >= step ? step : 0));
    assert.equal(impl.timeHours(m, rules[j]), billed / 60);
    assert.equal(impl.timeAmount(m, rules[j], cents / 100), Math.floor((billed * cents + 30) / 60) / 100);
  }
}
