import assert from 'node:assert/strict';

type Pauses = readonly (readonly [number, number | null])[];
type Impl = {
  activeMilliseconds(start: number, end: number, pauses: Pauses): number;
  stopMinutes(start: number, end: number, now: number, pauses: Pauses): number;
};

export function contract(impl: Impl): void {
  const s = Date.parse('2026-12-18T09:00:00.000Z');
  const minute = 60000;
  const at = (m: number) => s + m * minute;
  const p: Pauses = [[at(10), at(25)]];
  assert.equal(impl.activeMilliseconds(s, at(45), p), 1800000);
  assert.equal(impl.stopMinutes(s, at(45), at(45), p), 30);
  assert.equal(impl.stopMinutes(s, at(20), at(45), p), 10);
  assert.equal(impl.stopMinutes(s, at(35), at(45), p), 20);
  assert.equal(impl.stopMinutes(s, s + 20000, at(45), []), 1);
  assert.equal(impl.stopMinutes(s, s, at(45), []), 1);
  assert.equal(impl.activeMilliseconds(s, at(45), [[at(10), null]]), 600000);
  assert.throws(() => impl.stopMinutes(s, at(-1), at(45), []));
  assert.throws(() => impl.stopMinutes(s, at(46), at(45), []));
  assert.throws(() => impl.activeMilliseconds(s, at(45), [[at(8), at(5)]]));
  assert.throws(() => impl.activeMilliseconds(s, at(45), [[at(5), at(12)], [at(9), at(15)]]));
  let seed = 661;
  function next(): number { seed = (Math.imul(seed, 1103515245) + 12345) >>> 0; return seed; }
  for (let i = 0; i < 160; i++) {
    const base = s + next() % 1000000;
    const a = 1 + next() % 12;
    const b = a + 1 + next() % 15;
    const c = b + 1 + next() % 12;
    const d = c + 1 + next() % 15;
    const open = i % 3 === 0;
    const end = next() % (d + 15);
    const pauses: Pauses = [[base + a * minute, base + b * minute], [base + c * minute, open ? null : base + d * minute]];
    const before = JSON.stringify(pauses);
    let active = 0;
    for (let t = 0; t < end; t++) {
      if ((t >= a && t < b) || (t >= c && (open || t < d))) continue;
      active++;
    }
    const finish = base + end * minute;
    assert.equal(impl.activeMilliseconds(base, finish, pauses), active * minute);
    assert.equal(impl.stopMinutes(base, finish, base + (d + 15) * minute, pauses), Math.max(1, active));
    assert.equal(JSON.stringify(pauses), before);
  }
}
