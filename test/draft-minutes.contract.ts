import assert from 'node:assert/strict';

const iso = (hour: number, minute: number, second = 0) =>
  new Date(2026, 11, 18, hour, minute, second).toISOString();
const draft = {
  id: 'time-1', clientId: 'client-1', engagementId: 'engagement-1', projectId: 'project-1',
  source: 'timer', state: 'draft', date: '2026-12-18', kind: 'build', type: 'billable',
  description: 'Original', rate: 100, roundingRule: 'quarter_hour', invoiceNumber: '',
  startedAt: iso(9, 0), endedAt: iso(10, 0, 45), minutes: 60, hours: 1, amount: 100
} as const;
type Fields = Record<string, string>;
type Entry = Omit<typeof draft, 'id'> & { id: string };
type Result = { edit: { minutes?: number; state?: string }; endedAt?: string };

export function contract(impl: { readEntryEditForm(form: Fields, entry: Entry): Result }): void {
  const message = 'minutes must be a whole number of at least 1.';
  function exercise(id: string, submit: Fields, minutes: number, minute: number): void {
    const read = (fields: Fields) => impl.readEntryEditForm({ ...fields }, { ...draft, id });
    const details = { id, date: draft.date, kind: draft.kind, type: draft.type,
      description: draft.description, rate: '100', ...submit };
    const full = { ...details, endDate: draft.date, endTime: '10:00' };
    function refused(fields: Fields): void {
      assert.throws(() => read(fields), {
        name: 'FormError', action: '/time/' + id, message, values: fields,
        fieldErrors: [{ field: 'minutes', message, value: '' }]
      });
    }
    refused({ ...full, minutes: '' });
    const retry = read({ ...full, minutes: String(minutes) });
    assert.equal(retry.endedAt, undefined);
    assert.equal(retry.edit.minutes, minutes);
    assert.equal(retry.edit.state, 'confirmed');
    const endTime = '09:' + String(minute).padStart(2, '0');
    const changed = read({ ...full, endTime, minutes: '' });
    assert.equal(changed.endedAt, iso(9, minute));
    assert.equal(changed.edit.minutes, undefined);
    assert.equal(changed.edit.state, 'confirmed');
    refused({ ...details, minutes: '' });
    const partial = read(submit);
    assert.equal(partial.edit.state, 'confirmed');
    assert.equal(partial.edit.minutes, undefined);
  }

  exercise('time-1', { state: 'confirmed' }, 45, 30);
  let seed = 906;
  function next(): number {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed;
  }
  for (let i = 0; i < 24; i++) {
    const submit: Fields = i % 3 === 0 ? { state: 'confirmed' }
      : i % 3 === 1 ? { action: 'confirm' } : { action: 'confirm', state: 'draft' };
    exercise('time-' + (2 + next() % 500), submit, 1 + next() % 120, 1 + next() % 59);
  }
}
