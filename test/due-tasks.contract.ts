import assert from 'node:assert/strict';

type Status = 'open' | 'in_progress' | 'waiting' | 'done';
type Priority = 'low' | 'normal' | 'high';
type Filters = { owner?: string; clientId?: string };
const special = 'R&D + Ops';
const scopes = [
  { clientId: 'client-1', engagementId: 'engagement-1', projectId: 'project-1' },
  { clientId: 'client-2', engagementId: 'engagement-2' },
  { clientId: 'client-1', engagementId: 'engagement-1' },
  { clientId: 'client-2', engagementId: 'engagement-2', projectId: 'project-2' },
  { clientId: 'client-3', engagementId: 'engagement-3' },
  { clientId: 'client-1', engagementId: 'engagement-4' },
  { clientId: 'client-1', engagementId: 'engagement-1', projectId: 'project-3' },
];

function task(n: number, scope: number, dueDate?: string, status: Status = 'open', owner = 'Sam', priority: Priority = 'normal', archived = false) {
  return { id: `task-${n}`, ...scopes[scope], title: n === 1 ? 'Review <draft>' : `Task ${n}`, context: '', owner, status, priority, ...(dueDate === undefined ? {} : { dueDate }), ...(archived ? { archived } : {}) };
}
type Task = ReturnType<typeof task>;

function workspace(tasks: Task[]) {
  const clients = ['Acme & Co', 'Beta', 'Hidden client'].map((name, i) => ({ id: `client-${i + 1}`, name, background: '', contacts: '', stakeholders: '', requirements: '', objectives: '', archived: i === 2 }));
  const engagements = ['Delivery', 'Support', 'Hidden client work', 'Hidden engagement'].map((name, i) => ({ id: `engagement-${i + 1}`, name, clientId: clients[[0, 1, 2, 0][i]].id, objectives: '', status: 'active' as const, archived: i === 3 }));
  const projects = ['Build <one>', 'Renewal', 'Hidden project'].map((name, i) => ({ id: `project-${i + 1}`, name, engagementId: engagements[[0, 1, 0][i]].id, objectives: '', status: 'active' as const, archived: i === 2 }));
  return { clients, engagements, projects, tasks, items: [], meetings: [] };
}
type Workspace = ReturnType<typeof workspace>;
type Result = { readonly overdue: readonly { id: string }[]; readonly dueSoon: readonly { id: string }[] };

export function contract(impl: { selectDueTasks(snapshot: Workspace, day: string, filters?: Filters): Result }): void {
  function check(snapshot: Workspace, day: string, filters: Filters | undefined, late: number[], soon: number[]) {
    const before = structuredClone(snapshot);
    const result = impl.selectDueTasks(snapshot, day, filters);
    const records = (numbers: number[]) => numbers.map(n => before.tasks.find(t => t.id === `task-${n}`)!);
    assert.deepEqual(result.overdue, records(late));
    assert.deepEqual(result.dueSoon, records(soon));
    assert.deepEqual(snapshot, before);
  }
  const day = '2028-02-23';
  const fixture = workspace([
    task(1, 0, '2028-03-01', 'open', special, 'high'), task(2, 1, '2028-02-20', 'waiting'),
    task(3, 2, day, 'in_progress', ''), task(4, 3, '2028-02-29', 'open', special, 'low'),
    task(5, 1, '2028-03-02'), task(6, 2, '2028-02-20', 'done'), task(7, 0),
    task(8, 2, day, 'open', 'Sam', 'normal', true), task(9, 4, day),
    task(10, 0, '2028-02-20', 'open', special), task(11, 5, '2028-02-20'),
    task(12, 6, day), task(13, 1, '2027-01-15'),
  ]);
  check(fixture, day, undefined, [13, 10, 2], [3, 4, 1]);
  check(fixture, day, { owner: special }, [10], [4, 1]);
  check(fixture, day, { clientId: 'client-1' }, [10], [3, 1]);
  check(fixture, day, { clientId: 'client-1', owner: special }, [10], [1]);
  check(fixture, day, { clientId: 'client-1', owner: 'Sam' }, [], []);
  check(fixture, day, { owner: special.toLowerCase() }, [], []);
  check(fixture, day, { clientId: 'missing-client' }, [], []);
  check(fixture, day, { owner: '', clientId: '' }, [13, 10, 2], [3, 4, 1]);
  check(fixture, '2028-02-24', undefined, [13, 10, 2, 3], [4, 1, 5]);
  check(workspace([task(1, 0, '2026-12-27'), task(2, 0, '2027-01-04'), task(3, 0, '2027-01-05')]), '2026-12-28', undefined, [1], [2]);
  check(workspace([]), day, undefined, [], []);
  const many = Array.from({ length: 25 }, (_, i) => i + 1);
  const byId = (a: number, b: number) => `task-${a}` < `task-${b}` ? -1 : a === b ? 0 : 1;
  check(workspace(many.map(n => task(n, 0, day))), day, undefined, [], [...many].sort(byId));

  let seed = 8407;
  function draw(size: number) {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return Math.floor(seed / 4294967296 * size);
  }
  const owners = ['Sam', 'sam', '', special];
  const statuses: Status[] = ['open', 'waiting', 'in_progress', 'done'];
  for (let trial = 0; trial < 96; trial++) {
    const epoch = Date.UTC(2024 + draw(10), draw(12), 1 + draw(28));
    const dateAt = (offset: number) => new Date(epoch + offset * 86400000).toISOString().slice(0, 10);
    const filters = { owner: ['', 'Sam', special][draw(3)], clientId: ['', 'client-1', 'client-2'][draw(3)] };
    const tasks: Task[] = [];
    const expected: { n: number; offset: number }[] = [];
    for (let n = 32; n > 0; n--) {
      const scope = draw(scopes.length);
      const offset = draw(23) - 11;
      const dated = draw(8) !== 0;
      const archived = draw(7) === 0;
      const owner = owners[draw(owners.length)];
      const status = statuses[draw(statuses.length)];
      tasks.push(task(n, scope, dated ? dateAt(offset) : undefined, status, owner, 'normal', archived));
      const ownerMatches = !filters.owner || owner === filters.owner;
      const clientMatches = !filters.clientId || scopes[scope].clientId === filters.clientId;
      if (scope < 4 && dated && !archived && status !== 'done' && offset <= 7 && ownerMatches && clientMatches) expected.push({ n, offset });
    }
    expected.sort((a, b) => a.offset - b.offset || byId(a.n, b.n));
    check(workspace(tasks), dateAt(0), filters, expected.filter(x => x.offset < 0).map(x => x.n), expected.filter(x => x.offset >= 0).map(x => x.n));
  }
}
