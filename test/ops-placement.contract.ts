import assert from 'node:assert/strict';

type Input = { clientId?: string; engagementId?: string; projectId?: string };
type Placement = { clientId: string; engagementId: string; projectId?: string };
function client(id: string, name: string, archived = false) {
  return { id, name, archived, background: '', contacts: '', stakeholders: '', requirements: '', objectives: '' };
}
function engagement(id: string, clientId: string, name: string, archived = false) {
  return { id, clientId, name, archived, objectives: '', status: 'active' as const };
}
function project(id: string, engagementId: string, archived = false) {
  return { id, engagementId, name: 'Launch', archived, objectives: '', status: 'active' as const };
}
type Hierarchy = { clients: ReturnType<typeof client>[]; engagements: ReturnType<typeof engagement>[]; projects: ReturnType<typeof project>[] };

export function contract(impl: { resolvePlacement(snapshot: Hierarchy, input: Input): Placement }): void {
  function run(s: Hierarchy, input: Input, expected: Placement | [string, string]) {
    const before = structuredClone({ s, input });
    if (Array.isArray(expected)) {
      assert.throws(() => impl.resolvePlacement(s, input), { name: expected[0], message: expected[1] });
    } else {
      const result = impl.resolvePlacement(s, input);
      assert.deepEqual(result, expected);
      assert.notEqual(result, input);
    }
    assert.deepEqual({ s, input }, before);
  }
  const invalid = (message: string): [string, string] => ['ValidationError', message];
  const missing = (kind: string, id: string): [string, string] => ['MissingRecordError', `Unknown ${kind} ${id}.`];
  const conflict = invalid('The supplied parent IDs do not match.');
  const empty = invalid('Add an engagement before adding work.');
  const base: Hierarchy = {
    clients: [client('client-1', 'North'), client('client-2', 'South')],
    engagements: [engagement('engagement-1', 'client-1', 'Build'), engagement('engagement-2', 'client-1', 'Support', true)],
    projects: [project('project-1', 'engagement-1')],
  };
  const parent = { clientId: 'client-1', engagementId: 'engagement-1' };
  run(base, { clientId: 'client-1' }, parent);
  run(base, { clientId: 'client-2' }, empty);
  run(base, {}, invalid('Choose a client, engagement or project.'));
  run(base, { engagementId: 'engagement-2' }, missing('engagement', 'engagement-2'));
  base.engagements[1].archived = false;
  run(base, { clientId: 'client-1' }, invalid('Choose an engagement for North (client-1) from Build (engagement-1), Support (engagement-2).'));
  run(base, { engagementId: 'engagement-2' }, { clientId: 'client-1', engagementId: 'engagement-2' });
  run(base, { projectId: 'project-1' }, { ...parent, projectId: 'project-1' });
  run(base, { projectId: 'project-1', engagementId: 'engagement-2' }, conflict);
  run(base, { ...parent, projectId: '' }, parent);
  run(base, { clientId: 'client-2', engagementId: 'engagement-1' }, conflict);
  run(base, { projectId: 'project-99' }, missing('project', 'project-99'));
  for (const input of [{ clientId: ' ' }, { engagementId: '' }, { engagementId: 'engagement-1', projectId: ' ' }]) {
    assert.throws(() => impl.resolvePlacement(base, input), { name: 'ValidationError' });
  }
  let seed = 594;
  function next() {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed;
  }
  for (let i = 0; i < 36; i++) {
    const n = 10 + next() % 9000;
    const c = `client-${n}`;
    const other = `client-${n + 1}`;
    const p = `project-${n}`;
    const count = i % 4;
    const name = `Team ${next() % 9}`;
    const active = Array.from({ length: count }, (_, j) => engagement(`engagement-${n + j}`, c, `Work ${next() % 2}`));
    const hidden = engagement(`engagement-${n + 5}`, c, 'Hidden', true);
    const sibling = engagement(`engagement-${n + 6}`, other, 'Elsewhere');
    const s: Hierarchy = { clients: [client(other, 'Other'), client(c, name)], engagements: [sibling, hidden, ...active], projects: [] };
    const choices = active.map(e => `${e.name} (${e.id})`).join(', ');
    const first = active[0];
    run(s, { clientId: c }, count === 0 ? empty : count === 1 ? { clientId: c, engagementId: first.id } : invalid(`Choose an engagement for ${name} (${c}) from ${choices}.`));
    run(s, { clientId: other }, { clientId: other, engagementId: sibling.id });
    run(s, { engagementId: hidden.id }, missing('engagement', hidden.id));
    if (count === 0) continue;
    s.projects.push(project(p, first.id));
    const expected = { clientId: c, engagementId: first.id, projectId: p };
    run(s, { projectId: p }, expected);
    run(s, { ...expected }, expected);
    run(s, { clientId: other, projectId: p }, conflict);
    const branch = i % 3;
    if (branch === 0) s.clients[1].archived = true;
    if (branch === 1) first.archived = true;
    if (branch === 2) s.projects[0].archived = true;
    run(s, { projectId: p }, missing('project', p));
    if (branch === 0) run(s, { clientId: c }, missing('client', c));
  }
}
