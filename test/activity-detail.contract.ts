import assert from 'node:assert/strict';

type Parser = { parseActivityEvent(value: unknown): unknown };
type Family = { kind: string; fields: string[]; destinations: string[] };

export function contract(impl: Parser): void {
  const families: Family[] = [
    { kind: 'client', fields: ['name', 'background', 'contacts', 'stakeholders', 'requirements', 'objectives', 'hourlyRate'], destinations: [] },
    { kind: 'engagement', fields: ['status', 'name', 'objectives', 'hourlyRate', 'roundingRule'], destinations: ['planned', 'active', 'on_hold', 'completed'] },
    { kind: 'project', fields: ['status', 'name', 'objectives'], destinations: ['planned', 'active', 'on_hold', 'completed'] },
    { kind: 'task', fields: ['status', 'title', 'priority', 'owner', 'dueDate', 'context', 'projectId'], destinations: ['open', 'in_progress', 'waiting', 'done'] },
    { kind: 'item', fields: ['state', 'kind', 'title', 'context', 'projectId'], destinations: ['open', 'closed'] },
    { kind: 'meeting', fields: ['title', 'date', 'notes', 'projectId'], destinations: [] }
  ];
  function event(kind: string, id = 1) {
    return { id, at: '2027-01-02T09:00:00.000Z', action: 'edit', targetKind: kind, targetId: kind + '-1' };
  }
  function valid(value: object): void {
    const original = structuredClone(value);
    const parsed = impl.parseActivityEvent(value);
    assert.deepEqual(parsed, original);
    assert.deepEqual(value, original);
    if ('detail' in value) {
      const input = value as { detail: { fields: string[] } };
      const output = parsed as { detail: { fields: string[] } };
      assert.notEqual(output.detail, input.detail);
      assert.notEqual(output.detail.fields, input.detail.fields);
    }
  }
  function invalid(value: object): void {
    assert.throws(() => impl.parseActivityEvent(value), { name: 'ValidationError' });
  }
  valid(event('task'));
  valid({ ...event('task', 2), detail: { fields: ['status'], to: 'waiting' } });
  valid({ ...event('task'), detail: { fields: ['status', 'title', 'priority'], to: 'in_progress' } });
  valid({ ...event('item'), detail: { fields: ['state'], to: 'closed' } });
  valid({ ...event('task'), detail: { fields: ['notes'] } });
  valid({ ...event('meeting'), detail: { fields: ['transcript'] } });
  valid({ ...event('meeting'), detail: { fields: ['title', 'date', 'notes', 'projectId'] } });
  invalid({ ...event('task'), detail: { fields: ['status'], to: 'closed' } });
  invalid({ ...event('client'), detail: { fields: ['hourlyRate'], value: 137.25 } });
  invalid({ ...event('meeting'), action: 'create', detail: { fields: ['notes'] } });
  for (const detail of [null, false, 'Changed title', [], {}, { fields: null }, { fields: 'title' },
    { fields: [] }, { fields: [1] }, { fields: ['title', 'title'] }, { fields: ['priority', 'title'] },
    { fields: ['notes', 'context'] }, { fields: ['title', 'notes'] }, { fields: ['status'] },
    { fields: ['status'], to: 'Waiting' }, { fields: ['status'], to: 1 }, { fields: ['title'], to: 'open' },
    { fields: ['finishedOn'] }, { fields: ['state'], to: 'open' }, { fields: ['hourlyRate'] },
    { fields: ['constructor'] }, { fields: ['__proto__'] }, { fields: ['context'], text: 'Invented text' }]) {
    invalid({ ...event('task'), detail });
  }
  invalid({ ...event('meeting'), detail: { fields: ['notes', 'transcript'] } });
  invalid({ ...event('item'), detail: { fields: ['state'], to: 'done' } });
  invalid({ ...event('engagement'), detail: { fields: ['status'], to: 'open' } });
  invalid({ ...event('project'), detail: { fields: ['hourlyRate'] } });
  invalid({ ...event('task'), extra: true, detail: { fields: ['title'] } });
  for (const action of ['create', 'archive', 'restore']) {
    valid({ ...event('task'), action });
    invalid({ ...event('task'), action, detail: { fields: ['title'] } });
  }
  let seed = 1628;
  const next = () => (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0);
  for (let i = 0; i < 72; i++) {
    const family = families[i % families.length];
    const mask = 1 + next() % ((1 << family.fields.length) - 1);
    const fields = family.fields.filter((_, j) => (mask & (1 << j)) !== 0);
    const movement = fields.includes('status') || fields.includes('state');
    const detail = movement ? { fields, to: family.destinations[next() % family.destinations.length] } : { fields };
    const base = event(family.kind, 10 + i);
    valid({ ...base, detail });
    const badFields = [...fields];
    badFields.splice(next() % fields.length, 0, i % 2 === 0 ? fields[0] : 'private-' + next());
    invalid({ ...base, detail: { ...detail, fields: badFields } });
    if (i % 3 === 0) invalid({ ...base, detail: { ...detail, old: 'Private-' + next() } });
    else if (movement) invalid({ ...base, detail: { fields, to: 'unknown-' + next() } });
    else invalid({ ...base, detail: { fields, to: 'waiting' } });
  }
  for (const family of families) {
    for (const to of family.destinations) {
      valid({ ...event(family.kind), detail: { fields: [family.fields[0]], to } });
    }
  }
}
