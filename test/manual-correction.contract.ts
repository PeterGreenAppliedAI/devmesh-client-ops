import assert from 'node:assert/strict';

type Fields = Record<string, string>;
type Facts = { engagements: { id: string, clientId: string }[] };
type Result = { input: { clientId?: string, engagementId?: string, projectId?: string, rate?: number | null, minutes: number, state?: string }, values: Readonly<Fields> };

export function contract(impl: { readNewEntryForm(form: Fields, facts: Facts): Result }): void {
  const engagementMessage = 'Choose an engagement for this client.';
  function run(n: number, action: string, raw: string, project: boolean, sole: boolean): void {
    const north = 'client-' + n;
    const harbor = 'client-' + (n + 1);
    const spring = 'engagement-' + n;
    const annual = 'engagement-' + (n + 1);
    const brand = 'engagement-' + (n + 2);
    const facts: Facts = { engagements: [{ id: annual, clientId: north }, { id: brand, clientId: harbor }] };
    if (!sole) facts.engagements.push({ id: spring, clientId: north });
    const fields: Fields = { clientId: north, engagementId: annual, projectId: project ? 'project-' + n : '', date: '2026-12-21', minutes: '30', kind: 'research', type: 'billable', description: 'Planning', rate: raw, action };
    function refused(form: Fields, message: string): void {
      const before = { ...form };
      assert.throws(() => impl.readNewEntryForm(form, facts), (e: unknown) => {
        const error = e as { name: string, action: string, message: string, values: Fields };
        assert.equal(error.name, 'FormError');
        assert.equal(error.action, '/new/time-entry');
        assert.equal(error.message, message);
        assert.deepEqual(error.values, before);
        return true;
      });
      assert.deepEqual(form, before);
    }
    refused({ ...fields, engagementId: '' }, engagementMessage);
    const omitted = { ...fields };
    delete omitted.engagementId;
    refused(omitted, engagementMessage);
    refused({ ...fields, clientId: harbor }, engagementMessage);
    if (sole) refused({ ...fields, engagementId: spring }, engagementMessage);
    refused({ ...fields, minutes: '0' }, 'minutes must be a whole number of at least 1.');
    const corrected = { ...fields, clientId: harbor, engagementId: brand, projectId: '' };
    const before = { ...corrected };
    const result = impl.readNewEntryForm(corrected, facts);
    assert.deepEqual(corrected, before);
    assert.deepEqual(result.values, before);
    assert.equal(result.input.clientId, harbor);
    assert.equal(result.input.engagementId, brand);
    assert.equal(result.input.projectId, undefined);
    assert.equal(result.input.minutes, 30);
    assert.equal(result.input.state, action === 'confirm' ? 'confirmed' : 'draft');
    if (raw === '') assert.equal('rate' in result.input, false);
    else assert.equal(result.input.rate, Number(raw));
  }
  for (const action of ['confirm', 'draft']) {
    run(1, action, '', true, false);
    run(1, action, '80', false, true);
    run(1, action, '0', true, true);
    run(1, action, '200.00', false, false);
  }
  let seed = 976;
  const next = () => (seed = (Math.imul(1664525, seed) + 1013904223) >>> 0);
  for (let i = 0; i < 32; i++) {
    const rates = ['', '0', '80', '150.00', String(1 + next() % 350) + '.25'];
    run(10 + next() % 500, i % 2 ? 'confirm' : 'draft', rates[i % rates.length]!, (i & 2) !== 0, (i & 4) !== 0);
  }
}
