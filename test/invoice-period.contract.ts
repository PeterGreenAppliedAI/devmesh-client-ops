import assert from 'node:assert/strict';

const empty = { clients: [], engagements: [], projects: [], tasks: [], items: [], meetings: [] } as const;
type Period = { readonly from: string; readonly to: string };

export function contract(impl: { defaultInvoicePeriod(snapshot: typeof empty, now: Date): Period }): void {
  function example(now: Date, from: string, to: string): void {
    const before = now.getTime();
    assert.deepEqual(impl.defaultInvoicePeriod(empty, now), { from, to });
    assert.equal(now.getTime(), before);
  }
  example(new Date(2026, 11, 16, 9), '2026-12-14', '2026-12-16');
  example(new Date(2026, 11, 19, 12), '2026-12-14', '2026-12-19');
  example(new Date(2026, 11, 20, 23, 55), '2026-12-14', '2026-12-20');
  example(new Date(2026, 11, 21, 0, 5), '2026-12-21', '2026-12-21');
  let seed = 833;
  function next(): number {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed;
  }
  // Build local instants from calendar labels offset from a known Monday.
  const base = Date.UTC(2024, 0, 1);
  const day = (i: number) => new Date(base + i * 86400000);
  const key = (i: number) => day(i).toISOString().slice(0, 10);
  for (let i = 0; i < 112; i++) {
    const monday = (next() % 420) * 7;
    const offset = monday + i % 7;
    const d = day(offset);
    const now = new Date(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), i % 2 ? 23 : 0, 30);
    example(now, key(monday), key(offset));
  }
}
