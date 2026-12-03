import assert from 'node:assert/strict';
import type { Snapshot } from '../src/store.ts';

type Family = 'tasks' | 'items' | 'meetings';
type API = { selectWorkspaceRecords(s: Snapshot, family: Family, sort?: string): readonly { id: string }[] };
const cmp = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0;
function fixture() {
  const c = { id: 'x', name: 'Zulu', background: '', contacts: '', stakeholders: '', objectives: '', requirements: '', archived: false };
  const e = { id: 'e', clientId: 'x', name: 'E', objectives: '', status: 'active' as const, archived: false };
  const p = { id: 'p', engagementId: 'e', name: 'P', objectives: '', status: 'active' as const, archived: false };
  const base = { clientId: 'x', engagementId: 'e', title: 'Beta', projectId: 'p' as string | undefined };
  const t = { ...base, id: 'b', context: '', owner: '', priority: 'normal' as const, status: 'open' as 'open' | 'done', dueDate: '2028-03-01' as string | undefined, archived: false };
  const i = { ...base, id: 'a', context: '', state: 'open' as 'open' | 'closed', kind: 'decision' as const, archived: false };
  const m = { ...base, id: 'a', date: '2028-03-01', notes: '' };
  return { clients: [c, { ...c, id: 'y', name: 'Alpha' }], engagements: [e, { ...e, id: 'f', clientId: 'y' }], projects: [p], tasks: [t, { ...t, id: 'z', title: 'Alpha', clientId: 'y', engagementId: 'f', projectId: undefined, dueDate: undefined }, { ...t, id: 'a', projectId: undefined, status: 'done' as const }, { ...t, id: 'hidden', archived: true }], items: [i, { ...i, id: 'z', title: 'Alpha', projectId: undefined, state: 'closed' as const }], meetings: [m, { ...m, id: 'b', projectId: undefined }, { ...m, id: 'c', date: '2028-03-02' }] } satisfies Snapshot;
}

export function contract(impl: API): void {
  function check(s: Snapshot, f: Family, sort: string | undefined, ids: string[]) {
    const before = structuredClone(s);
    const rows = impl.selectWorkspaceRecords(s, f, sort);
    assert.deepEqual(rows, ids.map(id => s[f].find(r => r.id === id)));
    assert.notEqual(rows, s[f]);
    assert.deepEqual(s, before);
  }
  const s = fixture();
  check(s, 'tasks', undefined, ['a', 'b', 'z']);
  check(s, 'meetings', undefined, ['c', 'b', 'a']);
  check(s, 'items', undefined, ['z', 'a']);
  s.projects[0].archived = true;
  check(s, 'tasks', 'date', ['a', 'z']);
  check(s, 'items', 'title', ['z']);
  check(s, 'meetings', 'date', ['b']);
  s.projects[0].archived = false;
  check(s, 'tasks', undefined, ['a', 'b', 'z']);
  const families = ['tasks', 'items', 'meetings'] as const;
  for (const f of families) check({ clients: [], engagements: [], projects: [], tasks: [], items: [], meetings: [] }, f, undefined, []);
  let seed = 96;
  const next = () => (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0);
  for (let n = 0; n < 12; n++) {
    const a = fixture();
    a.clients[0].archived = n % 5 === 1;
    a.engagements[0].archived = n % 5 === 2;
    a.projects[0].archived = n % 5 === 3;
    const extra = n === 0 ? 25 : next() % 8;
    for (let j = 0; j < extra; j++) {
      const id = `g${next()}`;
      const title = ['A', 'a', 'Beta'][next() % 3];
      const other = next() % 3 === 0;
      const scope = other ? { clientId: 'y', engagementId: 'f', projectId: undefined } : { clientId: 'x', engagementId: 'e', projectId: j % 2 ? 'p' : undefined };
      const day = `2028-03-0${1 + next() % 3}`;
      a.tasks.push({ ...a.tasks[0], ...scope, title, id, dueDate: j % 3 ? day : undefined, archived: j % 7 === 0 });
      a.items.push({ ...a.items[0], ...scope, title, id, archived: j % 6 === 0 });
      a.meetings.push({ ...a.meetings[0], ...scope, title, id, date: day });
    }
    for (const f of families) {
      a[f].reverse();
      for (const sort of ['title', 'client', 'date', 'unknown', '']) {
        const rows = [...a[f]].filter(r => !('archived' in r && r.archived) && !(r.clientId === 'x' && (a.clients[0].archived || a.engagements[0].archived)) && !(r.projectId === 'p' && a.projects[0].archived));
        rows.sort((l, r) => {
          const titleOrder = cmp(l.title, r.title) || cmp(l.id, r.id);
          if (sort === 'client') return cmp(l.clientId === 'x' ? 'Zulu' : 'Alpha', r.clientId === 'x' ? 'Zulu' : 'Alpha') || titleOrder;
          if (sort === 'title' || f === 'items') return titleOrder;
          if ('date' in l && 'date' in r) return cmp(r.date, l.date) || cmp(r.id, l.id);
          const ld = 'dueDate' in l ? l.dueDate : undefined;
          const rd = 'dueDate' in r ? r.dueDate : undefined;
          return cmp(ld ?? '~', rd ?? '~') || cmp(l.id, r.id);
        });
        check(a, f, sort, rows.map(r => r.id));
      }
    }
  }
}
