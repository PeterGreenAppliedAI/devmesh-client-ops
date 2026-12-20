import assert from 'node:assert/strict';

const iso = (h: number, m: number, s = 0) => new Date(2026, 11, 18, h, m, s).toISOString();
const saved = {
  id: 'time-2', date: '2026-12-18', clientId: 'client-1', engagementId: 'engagement-1',
  source: 'timer', state: 'draft', kind: 'build', type: 'billable', description: 'Original',
  minutes: 60, rate: 100, roundingRule: 'quarter_hour', hours: 1, amount: 100,
  invoiceNumber: '', startedAt: iso(9, 0), endedAt: iso(10, 0, 45)
} as const;
type Fields = Record<string, string>;
type Result = { edit: { minutes?: number; state?: string; description?: string }; endedAt?: string };

export function contract(impl: { readEntryEditForm(form: Fields, entry: typeof saved): Result }): void {
  const read = (form: Fields) => impl.readEntryEditForm(form, { ...saved });
  const form = (action: string, endTime: string, minutes: string) => ({
    action, endDate: saved.date, endTime, minutes, description: 'Revised'
  });
  function correction(input: Fields, minute: number, state: string): void {
    const result = read(input);
    assert.equal(result.endedAt, iso(9, minute));
    assert.equal('minutes' in result.edit, false);
    assert.equal(result.edit.state, state);
    assert.equal(result.edit.description, 'Revised');
  }
  function invalid(input: Fields): void {
    assert.throws(() => read(input), {
      name: 'FormError', action: '/time/time-2', message: 'minutes must be a whole number of at least 1.'
    });
  }
  function ordinary(input: Fields, minutes: number, state: string | undefined): void {
    const result = read(input);
    assert.equal(result.endedAt, undefined);
    assert.equal(result.edit.minutes, minutes);
    assert.equal(result.edit.state, state);
  }

  correction(form('confirm', '09:30', '60'), 30, 'confirmed');
  correction(form('draft', '09:40', '0'), 40, 'draft');
  invalid(form('confirm', '10:00', '0'));
  ordinary(form('confirm', '10:00', '45'), 45, 'confirmed');

  let seed = 776;
  function next(): number {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed;
  }
  const bad = ['0', '-3', '1.5', '12x', '05', '9007199254740992'];
  for (let i = 0; i < 30; i++) {
    const minute = 1 + next() % 59;
    const time = '09:' + String(minute).padStart(2, '0');
    const minutes = 1 + next() % 120;
    const raw = bad[i % bad.length]!;
    const action = i % 2 ? 'confirm' : 'draft';
    const state = action === 'confirm' ? 'confirmed' : 'draft';
    correction(form(action, time, raw), minute, state);
    correction(form(action, time, String(minutes)), minute, state);
    invalid(form(action, '10:00', raw));
    ordinary(form(action, '10:00', String(minutes)), minutes, state);
    ordinary({ action, minutes: String(minutes) }, minutes, state);
    ordinary({ state, minutes: String(minutes) }, minutes, state);
    ordinary({ minutes: String(minutes) }, minutes, undefined);
    assert.equal(read({ action }).edit.state, state);
    assert.equal(read({ action, state: i % 2 ? 'draft' : 'confirmed', minutes: '' }).edit.state, state);
    invalid({ action, minutes: raw });
  }
}
