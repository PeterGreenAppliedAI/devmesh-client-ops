import assert from 'node:assert/strict';

type Fields = Record<string, string>;
type Facts = {
  engagements: { id: string, clientId: string, hourlyRate: number, roundingRule: 'quarter_hour' | 'half_hour' }[],
  projects: { id: string, clientId: string, engagementId: string }[]
};
type Result = { input: { engagementId?: string, projectId?: string, minutes: number, state?: string, rate?: number | null } };

export function contract(impl: { readNewEntryForm(form: Fields, facts: Facts): Result }): void {
  function run(mode: number, n: number, price: number, action: string, raw: string, override?: number) {
    // `override === undefined` submits a genuinely empty rate so the store
    // inherits the engagement's price; any supplied override is a literal
    // numeric amount kept exactly as entered.
    const clientId = 'client-' + n;
    const spring = 'engagement-' + n;
    const annual = 'engagement-' + (n + 1);
    const conflict = mode === 1;
    const prior = conflict ? annual : spring;
    const replacement = conflict ? spring : annual;
    const projectId = conflict ? 'project-' + n : '';
    const facts: Facts = {
      engagements: [{ id: annual, clientId, hourlyRate: price * 2, roundingRule: 'half_hour' }],
      projects: []
    };
    if (conflict) {
      facts.engagements.push({ id: spring, clientId, hourlyRate: price, roundingRule: 'quarter_hour' });
      facts.projects.push({ id: projectId, clientId, engagementId: spring });
    }
    if (mode === 2) facts.engagements.push({ id: 'engagement-' + (n + 2), clientId, hourlyRate: 75, roundingRule: 'quarter_hour' });
    const rate = override === undefined ? '' : String(override);
    const form: Fields = { clientId, projectId, action, date: '2026-12-18', minutes: raw, kind: 'prep', type: 'billable', description: 'Planning', rate, correctionEngagementId: prior };
    if (n % 2) form.engagementId = '';
    const read = (fields: Fields) => impl.readNewEntryForm(fields, facts);
    function refused(fields: Fields, message: string) {
      assert.throws(() => read(fields), (e: unknown) => {
        const error = e as { name: string, message: string, action: string, values: Fields };
        assert.equal(error.name, 'FormError');
        assert.equal(error.action, '/new/time-entry');
        assert.equal(error.message, message);
        assert.equal(error.values.engagementId, prior);
        for (const key of ['clientId', 'projectId', 'minutes', 'description', 'rate']) assert.equal(error.values[key], fields[key]);
        return true;
      });
    }
    refused(form, 'minutes must be a whole number of at least 1.');
    const retry = { ...form, minutes: '30' };
    refused(retry, 'Choose another engagement before saving this entry.');
    const { input } = read({ ...retry, engagementId: replacement });
    assert.equal(input.engagementId, replacement);
    assert.equal(input.projectId, projectId || undefined);
    assert.equal(input.minutes, 30);
    assert.equal(input.state, action === 'confirm' ? 'confirmed' : 'draft');
    if (override === undefined) assert.equal('rate' in input, false);
    else assert.equal(input.rate, override);
  }
  for (const action of ['confirm', 'draft']) {
    for (const mode of [0, 1, 2]) run(mode, 1, 100, action, '0');
  }
  let seed = 962;
  const next = () => (seed = (Math.imul(1664525, seed) + 1013904223) >>> 0);
  for (let i = 0; i < 48; i++) {
    run(i % 3, 2 + next() % 500, 50 + next() % 200, i % 2 ? 'confirm' : 'draft',
      ['', '0', '2.5', '-5'][next() % 4]!, [undefined, 0, 31, undefined][Math.floor(i / 3) % 4]);
  }
}
