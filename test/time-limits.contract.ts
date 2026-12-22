import assert from 'node:assert/strict';

type Limits = { lowest_hourly_rate?: number, highest_hourly_rate?: number };

export function contract(impl: {
  rateBounds(limits: Limits): { low: number, high: number };
  requireEntryRate(value: number | null | undefined, limits: Limits, previous?: number | null): void;
  requireEntryMinutes(value: number, previous?: number): void;
}): void {
  const bounds = (low: number, high: number) => ({ lowest_hourly_rate: low, highest_hourly_rate: high });
  const band = bounds(50, 150);
  const dollars = (n: number) => '$' + n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const bad = (run: () => void, message?: string) =>
    assert.throws(run, message ? { name: 'ValidationError', message } : { name: 'ValidationError' });
  function rate(n: number, limits: Limits, ok: boolean, old?: number): void {
    const run = () => impl.requireEntryRate(n, limits, old);
    const low = limits.lowest_hourly_rate ?? 0;
    const high = limits.highest_hourly_rate ?? 10000;
    const tail = low > 0 ? ', or $0.00 for unpaid work.' : '.';
    if (ok) run();
    else bad(run, 'Enter an hourly rate from ' + dollars(low) + ' to ' + dollars(high) + tail);
  }
  function minutes(n: number, ok: boolean, old?: number): void {
    const run = () => impl.requireEntryMinutes(n, old);
    if (ok) run();
    else bad(run, 'Enter 1 to 1440 whole minutes (24 hours maximum).');
  }
  assert.deepEqual(impl.rateBounds({}), { low: 0, high: 10000 });
  assert.deepEqual(impl.rateBounds(band), { low: 50, high: 150 });
  for (const n of [0, 50, 150]) rate(n, band, true);
  for (const n of [49.99, 150.01]) rate(n, band, false);
  rate(0.01, { highest_hourly_rate: 0 }, false);
  rate(10000, {}, true);
  rate(10000.01, {}, false);
  rate(1e307, {}, false);
  rate(40, band, true, 40);
  rate(41, band, false, 40);
  impl.requireEntryRate(null, band);
  impl.requireEntryRate(undefined, band);
  bad(() => impl.rateBounds(bounds(151, 150)), 'Lowest hourly rate cannot exceed Highest hourly rate.');
  for (const n of [-1, 0.001, 10000.01, Infinity, NaN]) {
    bad(() => impl.rateBounds({ lowest_hourly_rate: n }));
    bad(() => impl.rateBounds({ highest_hourly_rate: n }));
  }
  for (const n of [-1, 1.234, NaN, Infinity]) bad(() => impl.requireEntryRate(n, {}));
  minutes(1440, true);
  minutes(1441, false);
  minutes(Number.MAX_SAFE_INTEGER, false);
  minutes(1500, true, 1500);
  minutes(1499, false, 1500);
  for (const n of [0, -1, 2.5, Infinity]) minutes(n, false);
  let seed = 1159;
  const next = () => (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0);
  for (let i = 0; i < 48; i++) {
    const a = 1 + next() % 999998;
    const b = i % 5 === 0 ? a : a + 1 + next() % (1000000 - a);
    const limits: Limits = i % 4 === 0 ? { lowest_hourly_rate: a / 100 }
      : i % 4 === 1 ? { highest_hourly_rate: b / 100 } : bounds(a / 100, b / 100);
    const low = i % 4 === 1 ? 0 : a;
    const high = i % 4 === 0 ? 1000000 : b;
    assert.deepEqual(impl.rateBounds(limits), { low: low / 100, high: high / 100 });
    const cents = [0, a - 1, a, b, b + 1, next() % 1100000][i % 6];
    rate(cents / 100, limits, cents === 0 || (cents >= low && cents <= high));
    rate((high + 1) / 100, limits, true, (high + 1) / 100);
    bad(() => impl.rateBounds(bounds((a + 1) / 100, a / 100)));
    const m = 1 + next() % 3000;
    minutes(m, m <= 1440, m + 1);
    minutes(m, true, m);
  }
}
