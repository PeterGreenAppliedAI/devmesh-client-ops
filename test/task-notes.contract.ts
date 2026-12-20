import assert from 'node:assert/strict';

export function contract(impl: { parseTask(value: unknown): unknown }): void {
  const task = { id: 'task-1', clientId: 'client-1', engagementId: 'engagement-1',
    title: 'Review', status: 'waiting', priority: 'high', owner: 'Sam',
    dueDate: '2026-12-22', context: 'Renewals' };
  const first = { text: 'Drafted', at: '2026-12-20T10:15:00.000Z' };
  const last = { text: 'Sent', at: '2026-12-20T14:35:00.000Z' };
  function valid(input: object, expected: object): void {
    const original = structuredClone(input);
    assert.deepEqual(impl.parseTask(input), expected);
    assert.deepEqual(input, original);
  }
  function invalid(notes: unknown): void {
    assert.throws(() => impl.parseTask({ ...task, notes }), { name: 'ValidationError' });
  }
  valid(task, structuredClone(task));
  valid({ ...task, notes: [] }, { ...task, notes: [] });
  valid({ ...task, notes: [first, last] }, { ...task, notes: [last, first] });
  for (const text of ['', ' \t\n', 4, null]) invalid([{ ...last, text }, first]);
  for (const notes of [null, 'memo', {}, [null], [{ text: 'x' }], [{ at: last.at }],
    [{ ...first, extra: true }], [{ ...last, at: '2026-02-30T12:00:00.000Z' }],
    [{ ...first, at: '2026-12-20T10:15:00Z' }]]) invalid(notes);

  let seed = 855;
  const next = () => (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0);
  for (let i = 0; i < 48; i++) {
    const notes = Array.from({ length: 3 + next() % 6 }, (_, j) => ({
      text: '  #' + j + '\n<&> ' + next() + ' ',
      at: new Date(Date.UTC(2026, 11, 20) + next() % 3).toISOString()
    }));
    const saved = { ...task, id: 'task-' + (i + 2), notes };
    const expected = structuredClone(saved);
    expected.notes.sort((a, b) => Date.parse(b.at) - Date.parse(a.at));
    valid(saved, expected);
    const k = next() % notes.length;
    invalid(notes.map((n, j) => j === k ? { ...n, text: '\t \n'.repeat(1 + next() % 4) } : n));
    invalid(notes.map((n, j) => j === k ? { ...n, at: n.at.slice(0, -1) } : n));
  }
}
