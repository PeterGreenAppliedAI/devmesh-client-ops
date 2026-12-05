import assert from 'node:assert/strict';

type Formatter = { activityAge(at: string, now: Date): string };

export function contract(impl: Formatter): void {
  const noon = Date.parse('2026-12-04T12:00:00.000Z');
  function example(reference: number, offset: number, expected: string): void {
    const clock = new Date(reference);
    const at = new Date(reference + offset).toISOString();
    assert.equal(impl.activityAge(at, clock), expected, `${at} against ${new Date(reference).toISOString()}`);
    assert.equal(clock.getTime(), reference);
  }
  const cases: [number, string][] = [
    [0, 'just now'], [-59999, 'just now'], [59999, 'just now'],
    [-60000, '1 min ago'], [-3599999, '59 min ago'], [-3600000, '1 hr ago'],
    [-86399999, '23 hr ago'], [-86400000, '1 day ago'], [-172800000, '2 days ago'],
    [120000, 'in 2 min'], [3600000, 'in 1 hr'], [86400000, 'in 1 day'], [172800000, 'in 2 days']
  ];
  for (const [offset, label] of cases) example(noon, offset, label);
  let seed = 133;
  function next(): number {
    seed = (Math.imul(1664525, seed) + 1013904223) >>> 0;
    return seed;
  }
  for (let i = 0; i < 180; i++) {
    const reference = Date.UTC(2020 + next() % 16, next() % 12, 1 + next() % 28) + next() % 86400000;
    const band = i % 3;
    const unit = [60000, 3600000, 86400000][band];
    const count = 1 + next() % [59, 23, 1200][band];
    const elapsed = count * unit + next() % unit;
    const word = ['min', 'hr', count === 1 ? 'day' : 'days'][band];
    const phrase = `${count} ${word}`;
    const future = i % 2 === 0;
    example(reference, future ? elapsed : -elapsed, future ? `in ${phrase}` : `${phrase} ago`);
  }
}
