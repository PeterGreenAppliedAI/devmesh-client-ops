import assert from 'node:assert/strict';
import type { Snapshot } from '../src/store.ts';

const keys = ['clients', 'engagements', 'projects', 'tasks', 'items', 'meetings', 'passages'] as const;
type Key = typeof keys[number];
type Hit = { id: string; title: string; client?: string; engagement?: string; project?: string; meetingId?: string; meetingTitle?: string; transcriptId?: string; sourceId?: string; excerpt?: string };
type Groups = Record<Key, { total: number; hits: readonly Hit[] }>;
function fixture(hidden = '', projectMeeting = true) {
  const scope = { clientId: 'c', engagementId: 'e', projectId: 'p' };
  const passage = { id: 'p1', sourceId: 's', text: 'Hit twice hit', range: { start: 0, end: 13 }, location: { start: 0, end: 13, line: 1, column: 1 } };
  return {
    clients: [{ id: 'c', name: 'Hit Client', background: '', contacts: '', stakeholders: '', requirements: '', objectives: '', archived: hidden === 'clients' }],
    engagements: [{ id: 'e', clientId: 'c', name: 'Hit Engagement', objectives: '', status: 'on_hold' as const, archived: hidden === 'engagements' }],
    projects: [{ id: 'p', engagementId: 'e', name: 'Hit Project', objectives: '', status: 'completed' as const, archived: hidden === 'projects' }],
    tasks: [{ id: 't', ...scope, title: 'Hit Task', context: '', owner: '', status: 'in_progress' as const, priority: 'high' as const, dueDate: '2027-03-02', archived: hidden === 'tasks' }],
    items: [{ id: 'i', ...scope, title: 'Hit Item', context: '', state: 'closed' as const, kind: 'follow_up' as const, archived: hidden === 'items' }],
    meetings: [{ id: 'm', ...(projectMeeting ? scope : { clientId: 'c', engagementId: 'e' }), title: 'Hit Meeting', date: '2027-04-03', notes: '' }],
    transcripts: [{ id: 'tr', canonicalText: passage.text, meetingId: 'm', sources: [{ id: 's', filename: 'minutes.txt', format: 'txt' as const, extractedText: passage.text, passages: [passage] }] }]
  } satisfies Snapshot;
}
const location = { client: 'Hit Client', engagement: 'Hit Engagement', project: 'Hit Project' };
const expected: Record<Key, Hit> = {
  clients: { id: 'c', title: location.client }, engagements: { id: 'e', title: location.engagement, client: location.client }, projects: { id: 'p', title: location.project, client: location.client, engagement: location.engagement },
  tasks: { id: 't', title: 'Hit Task', ...location }, items: { id: 'i', title: 'Hit Item', ...location }, meetings: { id: 'm', title: 'Hit Meeting', ...location },
  passages: { id: 'p1', title: 'minutes.txt', ...location, meetingId: 'm', meetingTitle: 'Hit Meeting', transcriptId: 'tr', sourceId: 's', excerpt: 'Hit twice hit' }
};

export function contract(impl: { selectWorkspaceSearch(snapshot: Snapshot, query: string): Groups }): void {
  function run(s: Snapshot, q: string) {
    const before = structuredClone(s);
    const result = impl.selectWorkspaceSearch(s, q);
    assert.deepEqual(s, before);
    assert.deepEqual(Object.keys(result).sort(), [...keys].sort());
    return result;
  }
  function oneEach(s: Snapshot, q: string, visible: readonly Key[], project = true) {
    const result = run(s, q);
    for (const k of keys) {
      const hit = { ...expected[k] };
      if (!project && (k === 'meetings' || k === 'passages')) delete hit.project;
      const hits = visible.includes(k) ? [hit] : [];
      assert.deepEqual(result[k], { total: hits.length, hits });
    }
  }
  oneEach(fixture(), ' HiT ', keys);
  for (const q of [' ', 'missing', 'minutes.txt', 'p1']) oneEach(fixture(), q, []);
  oneEach(fixture(), 'Hit Client', ['clients']);
  const { transcripts, ...legacy } = fixture();
  oneEach(legacy, 'hit', keys.filter(k => k !== 'passages'));
  oneEach(fixture('clients'), 'hit', []);
  oneEach(fixture('engagements'), 'hit', ['clients']);
  oneEach(fixture('projects'), 'hit', ['clients', 'engagements']);
  for (const k of ['tasks', 'items'] as const) oneEach(fixture(k), 'hit', keys.filter(x => x !== k));
  oneEach(fixture('projects', false), 'hit', ['clients', 'engagements', 'meetings', 'passages'], false);
  const fields = { clients: ['background', 'contacts', 'stakeholders', 'requirements', 'objectives'], engagements: ['objectives'], projects: ['objectives'], tasks: ['owner', 'context'], items: ['context'], meetings: ['notes'] };
  for (const k of Object.keys(fields) as (keyof typeof fields)[]) {
    for (const field of fields[k]) {
      const s = fixture();
      Object.assign(s[k][0], { [field]: 'own UNIQUE\tphrase here' });
      oneEach(s, 'unique phrase', [k]);
    }
  }
  for (const [q, k] of [['on hold','engagements'], ['on_hold','engagements'], ['completed','projects'], ['in progress','tasks'], ['in_progress','tasks'], ['high','tasks'], ['2027-03-02','tasks'], ['follow up','items'], ['follow_up','items'], ['closed','items'], ['2027-04-03','meetings']] as const) oneEach(fixture(), q, [k]);
  const split = fixture();
  Object.assign(split.clients[0], { contacts: 'blue', stakeholders: 'bird' });
  oneEach(split, 'blue bird', []);
  const both = fixture();
  const source = both.transcripts[0].sources[0];
  both.transcripts[0].sources.unshift({ ...source, id: 'v', passages: source.passages.map(p => ({ ...p, sourceId: 'v' })) });
  assert.deepEqual(run(both, 'hit').passages, { total: 2, hits: [expected.passages, { ...expected.passages, sourceId: 'v' }] });
  const offsets = fixture();
  const src = offsets.transcripts[0].sources[0];
  src.passages = [12, 2].map((start, i) => ({ ...src.passages[0], id: ['a','z'][i], text: 'Hit', range: { start, end: start + 3 }, location: { start, end: start + 3, line: 1, column: start + 1 } }));
  src.extractedText = '  Hit       Hit';
  assert.deepEqual(run(offsets, 'hit').passages.hits.map(p => p.id), ['z','a']);
  function taskCase(rows: { id: string; title: string; context: string; archived?: boolean }[], ids: string[], total: number) {
    const s = fixture();
    s.tasks = rows.map(r => ({ ...s.tasks[0], ...r }));
    const g = run(s, 'hit').tasks;
    assert.equal(g.total, total);
    assert.deepEqual(g.hits.map(h => h.id), ids);
  }
  taskCase([['z','Other','Hit'],['b','A hit',''],['c','Hit list',''],['a','Hit',''],['d','Hit','Hit']].map(([id,title,context]) => ({ id,title,context })), ['a','d','c','b','z'], 5);
  const many = Array.from({ length: 21 }, (_, i) => ({ id: 't' + String(i).padStart(2, '0'), title: 'Hit more', context: '' }));
  taskCase([...many, { id: 'zz', title: 'Hit', context: '' }], ['zz', ...many.slice(0, 19).map(r => r.id)], 22);
  taskCase(many.slice(0,20).map(r => ({ ...r, title: 'Hit' })), many.slice(0,20).map(r => r.id), 20);
  let seed = 8702;
  function draw(n: number) {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return Math.floor(seed / 4294967296 * n);
  }
  for (let i = 0; i < 64; i++) {
    const rows = Array.from({ length: 25 + draw(30) }, (_, j) => {
      const rank = draw(5);
      return { id: 'task-' + j, title: ['HiT','HIT list','List hit','List','List'][rank], context: rank === 3 ? 'a hit' : '', archived: draw(8) === 0, rank };
    }).reverse();
    const matches = rows.filter(r => r.rank < 4 && !r.archived).sort((a,b) => a.rank - b.rank || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    taskCase(rows, matches.slice(0,20).map(r => r.id), matches.length);
    const hidden = ['', 'clients', 'engagements', 'projects', 'tasks', 'items'][draw(6)];
    const linked = draw(2) === 1;
    const visible = keys.filter(k => {
      if (hidden === 'clients' || hidden === k) return false;
      if (hidden === 'engagements') return k === 'clients';
      if (hidden === 'projects') return k === 'clients' || k === 'engagements' || (!linked && (k === 'meetings' || k === 'passages'));
      return true;
    });
    oneEach(fixture(hidden, linked), ' HIT ', visible, linked);
  }
}
