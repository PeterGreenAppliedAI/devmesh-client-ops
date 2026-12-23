import assert from 'node:assert/strict';

type Price = number | undefined;
function client(id: string, rate: Price) {
  return { id, name: `Studio ${id}`, background: '', contacts: '', stakeholders: '', requirements: '', objectives: '', ...(rate === undefined ? {} : { hourlyRate: rate }) };
}
function engagement(id: string, clientId: string, rate: Price) {
  return { id, clientId, name: `Pilot ${id}`, objectives: '', status: 'active' as const, ...(rate === undefined ? {} : { hourlyRate: rate }) };
}
function fixture(parent: Price, own: Price, other: number, reverse: boolean) {
  const clients = [client('client-2', other), client('client-1', parent)];
  if (reverse) clients.reverse();
  return { clients, engagements: [engagement('engagement-2', 'client-2', 19), engagement('engagement-1', 'client-1', own)], projects: [], tasks: [], items: [], meetings: [] };
}
type Fixture = ReturnType<typeof fixture>;
type Row = Record<string, unknown>;
function row(value: unknown): Row {
  assert.ok(value !== null && typeof value === 'object' && !Array.isArray(value));
  return value as Row;
}

export function contract(impl: { lookupClient(snapshot: Fixture, id: string): unknown; lookupEngagement(snapshot: Fixture, id: string): unknown }): void {
  function run(parent: Price, own: Price, other: number, reverse: boolean) {
    const snapshot = fixture(parent, own, other, reverse);
    const before = structuredClone(snapshot);
    const clientResult = row(impl.lookupClient(snapshot, 'client-1'));
    const clientDetail = row(clientResult.client);
    assert.equal(clientDetail.id, 'client-1');
    assert.equal(clientDetail.hourlyRate, parent ?? null);
    assert.ok(Array.isArray(clientResult.engagements));
    const nested = clientResult.engagements.map(row).find(e => e.id === 'engagement-1');
    assert.ok(nested);
    const direct = row(row(impl.lookupEngagement(snapshot, 'engagement-1')).engagement);
    const price = own !== undefined ? own : parent !== undefined ? parent : null;
    const source = own !== undefined ? 'engagement' : parent !== undefined ? 'client' : null;
    for (const detail of [nested, direct]) {
      assert.equal(detail.id, 'engagement-1');
      assert.equal(detail.hourlyRate, own ?? null);
      assert.equal(detail.applicableRate, price);
      assert.equal(detail.rateSource, source);
    }
    assert.deepEqual(snapshot, before);
  }
  run(120, undefined, 32, false);
  run(120, 0, 32, false);
  run(undefined, undefined, 32, false);
  run(120, 80, 32, true);
  run(80, 80, 32, true);
  run(0, undefined, 32, false);
  let seed = 1282;
  function next(): number {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed;
  }
  function rate(): Price {
    const choice = next() % 7;
    return choice === 0 ? undefined : choice === 1 ? 0 : (next() % 1000001) / 100;
  }
  for (let i = 0; i < 120; i++) {
    const parent = rate();
    const own = i % 5 === 0 ? undefined : i % 7 === 0 ? parent : rate();
    run(parent, own, 10 + i, i % 2 === 0);
  }
}
