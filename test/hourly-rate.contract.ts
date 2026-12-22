import assert from 'node:assert/strict';

type Price = { rate: number | null, source: 'engagement' | 'client' | null };
type Resolver = (engagementRate: number | undefined, clientRate: number | undefined) => Price;

export function contract(impl: { resolveHourlyRate: Resolver }): void {
  const run = (own: number | undefined, client: number | undefined, expected: Price): void => {
    assert.deepEqual(impl.resolveHourlyRate(own, client), expected, `engagement=${own}, client=${client}`);
  };
  run(undefined, 120, { rate: 120, source: 'client' });
  run(undefined, 130, { rate: 130, source: 'client' });
  run(80, 120, { rate: 80, source: 'engagement' });
  run(0, 120, { rate: 0, source: 'engagement' });
  run(undefined, 0, { rate: 0, source: 'client' });
  run(65, undefined, { rate: 65, source: 'engagement' });
  run(120, 120, { rate: 120, source: 'engagement' });
  run(undefined, undefined, { rate: null, source: null });
  let seed = 1061;
  function next(): number {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed;
  }
  for (let i = 0; i < 180; i++) {
    const a = (1 + next() % 100000) / 100;
    const b = (1 + next() % 100000) / 100;
    const own = [undefined, 0, a, undefined, a, a][i % 6];
    const client = [b, b, b, undefined, undefined, a][i % 6];
    if (typeof own === 'number') run(own, client, { rate: own, source: 'engagement' });
    else if (typeof client === 'number') run(own, client, { rate: client, source: 'client' });
    else run(own, client, { rate: null, source: null });
  }
}
