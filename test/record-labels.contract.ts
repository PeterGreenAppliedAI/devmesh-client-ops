import assert from 'node:assert/strict';

type Kind = 'Client' | 'Engagement' | 'Project' | 'Meeting';
type Row = { readonly id: string; readonly name: string; readonly date?: string };

export function contract(impl: {
  collisionIds(rows: readonly Row[]): ReadonlySet<string>;
  numberedLabel(kind: Kind, id: string, name: string): string;
}): void {
  function group(rows: Row[], ids: string[]): void {
    for (const row of rows) Object.freeze(row);
    const found = impl.collisionIds(Object.freeze(rows));
    assert.deepEqual([...found].sort(), [...ids].sort());
  }
  const name = 'Northwind Advisory';
  group([{ id: 'client-12', name }, { id: 'client-3', name }, { id: 'client-8', name: 'Harbor' }], ['client-12', 'client-3']);
  assert.equal(impl.numberedLabel('Client', 'client-12', name), 'Northwind Advisory (Client #12)');
  const meetings = [2, 1, 3].map(n => ({ id: 'meeting-' + n, name: 'Review', date: n === 3 ? '2026-12-04' : '2026-12-03' }));
  group(meetings, ['meeting-1', 'meeting-2']);
  assert.equal(impl.numberedLabel('Meeting', 'meeting-2', 'Review'), 'Review (Meeting #2)');
  let state = 496;
  function next(): number {
    state = (Math.imul(1664525, state) + 1013904223) >>> 0;
    return state >>> 8;
  }
  const kinds: Kind[] = ['Client', 'Engagement', 'Project', 'Meeting'];
  const names = ['A & <B>', 'a', 'A', 'Northwind Advisory', 'A ', 'X — Y'];
  for (let i = 0; i < 96; i++) {
    const kind = kinds[i % kinds.length];
    const rows: Row[] = [];
    const count = next() % 14;
    for (let j = 0; j < count; j++) {
      const n = 100 * (j + 1) + next() % 99;
      const id = kind.toLowerCase() + '-' + n;
      const text = names[next() % names.length];
      const day = '2026-12-0' + (1 + next() % 3);
      rows.push(kind === 'Meeting' ? { id, name: text, date: day } : { id, name: text });
      assert.equal(impl.numberedLabel(kind, id, text), text + ' (' + kind + ' #' + n + ')');
    }
    const ids = rows.filter(a => rows.some(b => a.id !== b.id && a.name === b.name && a.date === b.date)).map(a => a.id);
    group(rows, ids);
    group([...rows].reverse(), ids);
  }
}
