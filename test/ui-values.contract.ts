import assert from 'node:assert/strict';

type API = {
  enumLabel(value: string): string;
  readableDate(day: string): string;
  dueLabel(status: string, dueDate: string | undefined, today: string): string;
  statusBadge(value: string): string;
};

export function contract(impl: API): void {
  const labels = { open: 'Open', in_progress: 'In progress', waiting: 'Waiting', done: 'Done', planned: 'Planned', active: 'Active', on_hold: 'On hold', completed: 'Completed', closed: 'Closed', archived: 'Archived', overdue: 'Overdue', due_soon: 'Due soon', low: 'Low', normal: 'Normal', high: 'High', decision: 'Decision', question: 'Question', blocker: 'Blocker', commitment: 'Commitment', follow_up: 'Follow-up' };
  for (const [value, label] of Object.entries(labels)) assert.equal(impl.enumLabel(value), label);
  for (const [tone, values] of Object.entries({ neutral: ['open', 'planned'], info: ['in_progress'], success: ['active', 'done', 'completed', 'closed'], warning: ['waiting', 'on_hold', 'archived', 'due_soon'], danger: ['overdue'] })) {
    for (const value of values) {
      const html = impl.statusBadge(value);
      assert.match(html, /class="[^"]*\bbadge\b[^"]*"/);
      assert.ok(html.includes(`data-tone="${tone}"`));
      assert.ok(html.includes(`>${impl.enumLabel(value)}</span>`));
    }
  }
  assert.equal(impl.enumLabel('<bad>'), '<bad>');
  assert.match(impl.statusBadge('<bad>'), /data-tone="neutral"/);
  assert.ok(impl.statusBadge('<bad>').includes('&lt;bad&gt;'));
  assert.ok(!impl.statusBadge('<bad>').includes('<bad>'));
  assert.equal(impl.readableDate('2028-02-29'), 'Tue 29 Feb 2028');
  assert.equal(impl.readableDate('0001-01-01'), 'Mon 1 Jan 0001');
  const start = '2028-02-28';
  for (const [day, label] of [['2028-02-27', 'Overdue'], [start, 'Due soon'], ['2028-03-06', 'Due soon'], ['2028-03-07', '']]) assert.equal(impl.dueLabel('waiting', day, start), label);
  assert.equal(impl.dueLabel('done', '2028-02-27', start), '');
  assert.equal(impl.dueLabel('open', undefined, start), '');
  let seed = 96;
  const next = () => (seed = (Math.imul(1664525, seed) + 1013904223) >>> 0);
  const dayMs = 86400000;
  const weekdays = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
  const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  for (let i = 0; i < 100; i++) {
    const today = Date.UTC(1980, 0, 1) + (next() % 30000) * dayMs;
    const delta = next() % 32 - 12;
    const due = new Date(today + delta * dayMs);
    const day = due.toISOString().slice(0, 10);
    const status = ['open', 'in_progress', 'waiting', 'done'][i % 4];
    assert.equal(impl.readableDate(day), `${weekdays[due.getUTCDay()]} ${due.getUTCDate()} ${months[due.getUTCMonth()]} ${due.getUTCFullYear()}`);
    assert.equal(impl.dueLabel(status, day, new Date(today).toISOString().slice(0, 10)), status === 'done' ? '' : delta < 0 ? 'Overdue' : delta <= 7 ? 'Due soon' : '');
    const unknown = `custom_${next()}`;
    assert.equal(impl.enumLabel(unknown), unknown);
    assert.match(impl.statusBadge(unknown), /data-tone="neutral"/);
    assert.ok(impl.statusBadge(unknown).includes(`>${unknown}</span>`));
  }
}
