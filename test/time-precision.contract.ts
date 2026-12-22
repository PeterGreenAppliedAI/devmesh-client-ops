import assert from 'node:assert/strict';

type Rule = 'none' | 'quarter_hour' | 'half_hour' | 'whole_hour';

export function contract(impl: {
  formatTimeHours(minutes: number, rule: Rule): string;
  timeAmount(minutes: number, rule: Rule, rate: number | null): number | null;
}): void {
  const max = Number.MAX_SAFE_INTEGER;
  assert.equal(impl.formatTimeHours(max, 'none'), '150119987579016.52');
  assert.equal(impl.timeAmount(60, 'none', 1e307), 1e307);
  assert.equal(impl.formatTimeHours(max - 2, 'none'), '150119987579016.48');
  assert.equal(impl.timeAmount(60, 'none', Number.MAX_VALUE), Number.MAX_VALUE);
  assert.equal(impl.timeAmount(30, 'none', 0.29), 0.15);
  assert.equal(impl.timeAmount(1, 'none', 120), 2);
  assert.equal(impl.timeAmount(max, 'none', null), null);
  assert.equal(impl.timeAmount(max, 'none', 0), 0);
  assert.throws(() => impl.formatTimeHours(max + 1, 'none'));
  assert.throws(() => impl.timeAmount(max + 1, 'none', null));
  assert.throws(() => impl.timeAmount(60, 'none', 0.001));

  let seed = 745;
  function next(): number {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed;
  }
  const rules: Rule[] = ['none', 'quarter_hour', 'half_hour', 'whole_hour'];
  const steps = [1n, 15n, 30n, 60n];
  for (let i = 0; i < 120; i++) {
    const j = i % 4;
    const rule = rules[j];
    const step = steps[j];
    const minutes = i % 8 < 4 ? max - next() % 4096 : 1 + next() % 120;
    const count = (2n * BigInt(minutes) + step) / (2n * step);
    const billed = (count || 1n) * step;
    const remainder = Number(billed % 60n);
    const fraction = String(Math.round(remainder * 100 / 60)).padStart(2, '0');
    const fixed = String(billed / 60n) + '.' + fraction;
    assert.equal(impl.formatTimeHours(minutes, rule), j === 0 ? fixed : fixed.replace(/0+$/, '').replace(/[.]$/, ''));

    const large = i % 8 >= 4;
    const units = 1 + next() % (large ? 8 : 50000);
    const rate = large ? Number(String(units) + 'e307') : units / 100;
    const cents = BigInt(units) * (large ? 10n ** 309n : 1n);
    const product = billed * cents;
    const total = product / 60n + (product % 60n >= 30n ? 1n : 0n);
    const dollars = String(total / 100n) + '.' + String(total % 100n).padStart(2, '0');
    assert.equal(impl.timeAmount(minutes, rule, rate), Number(dollars));
  }
}
