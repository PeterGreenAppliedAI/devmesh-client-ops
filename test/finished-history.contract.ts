import assert from 'node:assert/strict';

type Row = { id: string; finishedOn?: string; title: string };
type Group = { readonly key: string; readonly rows: readonly Row[] };
type Entry = readonly [string, string?];
type Expected = readonly [string, readonly string[]];

export function contract(impl: { groupFinished(records: readonly Row[], today: string): readonly Group[] }): void {
  function check(today: string, entries: readonly Entry[], expected: readonly Expected[]) {
    const rows: Row[] = entries.map(([id, day]) => ({ id, title: 'Synthetic ' + id, ...(day === undefined ? {} : { finishedOn: day }) }));
    const before = structuredClone(rows);
    const result = impl.groupFinished(rows, today);
    assert.deepEqual(rows, before, 'input changed');
    assert.deepEqual(result.map(g => [g.key, g.rows.map(r => r.id)]), expected, today);
    const byId = new Map(before.map(r => [r.id, r]));
    for (const group of result) for (const row of group.rows) assert.deepEqual(row, byId.get(row.id));
  }
  check('2026-12-18', [['a','2026-12-06'],['b','2026-12-14'],['c','2026-12-13'],['d','2026-12-17'],['e','2026-12-07'],['f','2026-11-30'],['g']], [['this-week',['d','b']],['last-week',['c','e']],['2026-12',['a']],['2026-11',['f']],['earlier',['g']]]);
  check('2027-01-01', [['z','2026-12-28'],['a','2026-12-28'],['b','2026-12-27'],['c','2025-12-01'],['d','2026-12-20']], [['this-week',['a','z']],['last-week',['b']],['2026-12',['d']],['2025-12',['c']]]);
  check('2026-12-18', [['z'],['a']], [['earlier',['a','z']]]);
  check('2026-12-18', [], []);
  let seed = 664;
  function next(n: number): number {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed % n;
  }
  const day = 86400000;
  const iso = (n: number) => new Date(n).toISOString().slice(0, 10);
  const cmp = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0;
  for (let run = 0; run < 160; run++) {
    const now = Date.UTC(2024, 0, 1) + next(1540) * day;
    const offset = (new Date(now).getUTCDay() + 6) % 7;
    const entries: Entry[] = [];
    const buckets = new Map<string, Entry[]>();
    const size = 6 + next(18);
    for (let i = 0; i < size; i++) {
      const age = i < 5 ? [offset, offset + 1, offset + 7, offset + 8, offset][i] : next(750);
      const id = 'record-' + (size - i);
      const dated = i < 5 || next(5) !== 0;
      const when = iso(now - age * day);
      const entry: Entry = dated ? [id, when] : [id];
      entries.push(entry);
      const key = !dated ? 'earlier' : age <= offset ? 'this-week' : age <= offset + 7 ? 'last-week' : when.slice(0, 7);
      const bucket = buckets.get(key) ?? [];
      bucket.push(entry);
      buckets.set(key, bucket);
    }
    const months = [...buckets.keys()].filter(k => /^\d{4}-\d{2}$/.test(k)).sort().reverse();
    const expected: Expected[] = [];
    for (const key of ['this-week','last-week',...months,'earlier']) {
      const bucket = buckets.get(key);
      if (!bucket) continue;
      bucket.sort((a,b) => cmp(b[1] ?? '', a[1] ?? '') || cmp(a[0], b[0]));
      expected.push([key, bucket.map(row => row[0])]);
    }
    check(iso(now), entries, expected);
  }
}
