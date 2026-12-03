import assert from 'node:assert/strict';
import { it } from 'node:test';
import type { Snapshot } from '../src/store.ts';
import { compileSearch } from '../src/search-text.ts';
import { selectWorkspaceSearch } from '../src/workspace-search.ts';
import { ENGAGEMENT_STATUSES, TASK_STATUSES, ITEM_STATES, type EngagementStatus } from '../src/model.ts';

const keys = ['clients', 'engagements', 'projects', 'tasks', 'items', 'meetings', 'passages'] as const;

/** A writable view of a detached snapshot, so a test can shape its fixture. */
type Mutable<T> = T extends readonly (infer U)[] ? Mutable<U>[] : T extends object ? { -readonly [K in keyof T]: Mutable<T[K]> } : T;

const location = { client: 'Hit Client', engagement: 'Hit Engagement', project: 'Hit Project' };

function passage(id: string, text: string, start = 0, sourceId = 's') {
  return { id, sourceId, text, range: { start, end: start + text.length }, location: { start, end: start + text.length, line: 1, column: start + 1 } };
}

function fixture(): Mutable<Snapshot> {
  return {
    clients: [{ id: 'c', name: 'Hit Client', background: '', contacts: '', stakeholders: '', requirements: '', objectives: '' }],
    engagements: [{ id: 'e', clientId: 'c', name: 'Hit Engagement', objectives: '', status: 'on_hold' }],
    projects: [{ id: 'p', engagementId: 'e', name: 'Hit Project', objectives: '', status: 'completed' }],
    tasks: [{ id: 't', clientId: 'c', engagementId: 'e', projectId: 'p', title: 'Hit Task', context: '', owner: '', status: 'in_progress', priority: 'high', dueDate: '2027-03-02' }],
    items: [{ id: 'i', clientId: 'c', engagementId: 'e', projectId: 'p', title: 'Hit Item', context: '', state: 'closed', kind: 'follow_up' }],
    meetings: [{ id: 'm', clientId: 'c', engagementId: 'e', projectId: 'p', title: 'Hit Meeting', date: '2027-04-03', notes: '' }],
    transcripts: [{ id: 'tr', canonicalText: 'Hit twice hit', meetingId: 'm', sources: [{ id: 's', filename: 'minutes.txt', format: 'txt', extractedText: 'Hit twice hit', passages: [passage('p1', 'Hit twice hit')] }] }]
  } as Mutable<Snapshot>;
}

function run(s: Mutable<Snapshot>, q: string) {
  const before = structuredClone(s);
  const result = selectWorkspaceSearch(s, q);
  assert.deepEqual(s, before);
  assert.deepEqual(Object.keys(result).sort(), [...keys].sort());
  return result;
}

/** All seven groups empty with a zero total. */
function assertEmpty(result: ReturnType<typeof run>) {
  for (const k of keys) assert.deepEqual(result[k], { total: 0, hits: [] });
}

function ids(result: { hits: readonly { id: string }[] }): string[] {
  return result.hits.map((h) => h.id);
}

it('returns seven empty groups for a blank query without touching the snapshot', () => {
  const throwing = new Proxy({} as Snapshot, {
    get(_target, key) {
      throw new Error(`snapshot property ${String(key)} was read`);
    }
  });
  for (const q of ['', ' ', '\t\n  ']) {
    const result = selectWorkspaceSearch(throwing, q);
    assert.deepEqual(Object.keys(result).sort(), [...keys].sort());
    assertEmpty(result);
  }
});

it('returns seven empty groups for a term absent from a populated snapshot', () => {
  assertEmpty(run(fixture(), 'missing'));
});

it('keeps every task status and item state searchable in both spellings', () => {
  for (const status of TASK_STATUSES) {
    const s = fixture();
    s.tasks[0].status = status;
    for (const q of [status, status.replace(/_/gu, ' ')]) {
      const result = run(s, q);
      assert.deepEqual(ids(result.tasks), ['t'], `${q} should find the task`);
      assert.equal(result.tasks.total, 1);
      for (const k of keys) if (k !== 'tasks') assert.equal(result[k].total, 0, `${q} leaked into ${k}`);
    }
  }
  for (const state of ITEM_STATES) {
    const s = fixture();
    s.items[0].state = state;
    for (const q of [state, state.replace(/_/gu, ' ')]) {
      const result = run(s, q);
      assert.deepEqual(ids(result.items), ['i'], `${q} should find the item`);
      for (const k of keys) if (k !== 'items') assert.equal(result[k].total, 0);
    }
  }
});

it('keeps every engagement and project status searchable in both spellings', () => {
  for (const status of [...ENGAGEMENT_STATUSES] as EngagementStatus[]) {
    const s = fixture();
    s.engagements[0].status = status;
    s.projects[0].status = status;
    for (const q of [status, status.replace(/_/gu, ' ')]) {
      const result = run(s, q);
      assert.deepEqual(ids(result.engagements), ['e'], `${q} should find the engagement`);
      assert.deepEqual(ids(result.projects), ['p'], `${q} should find the project`);
      for (const k of keys) if (k !== 'engagements' && k !== 'projects') assert.equal(result[k].total, 0);
    }
  }
});

it('matches a task with no due date on its title and both stored ISO dates', () => {
  const undated = fixture();
  delete undated.tasks[0].dueDate;
  assert.deepEqual(ids(run(undated, 'hit').tasks), ['t']);
  for (const [q, k] of [['2027-03-02', 'tasks'], ['2027-04-03', 'meetings']] as const) {
    const result = run(fixture(), q);
    assert.equal(result[k].total, 1);
    for (const other of keys) if (other !== k) assert.equal(result[other].total, 0);
  }
});

it('never matches across fields, parent names, ids, filenames or the journal', () => {
  const split = fixture();
  split.clients[0].contacts = 'blue';
  split.clients[0].stakeholders = 'bird';
  assertEmpty(run(split, 'blue bird'));

  const parentOnly = fixture();
  parentOnly.clients[0].name = 'Unique Client Name';
  const result = run(parentOnly, 'unique client name');
  assert.deepEqual(ids(result.clients), ['c']);
  for (const k of keys) if (k !== 'clients') assert.equal(result[k].total, 0);

  const titleOnly = fixture();
  titleOnly.meetings[0].title = 'Unique Meeting Title';
  const titled = run(titleOnly, 'unique meeting title');
  assert.deepEqual(ids(titled.meetings), ['m']);
  assert.deepEqual(titled.passages, { total: 0, hits: [] });

  const hidden = fixture();
  hidden.clients[0].id = 'cid-9000';
  hidden.meetings[0].id = 'mid-9000';
  hidden.transcripts![0].sources[0].filename = 'minutes-9000.txt';
  hidden.activity = [{ id: 1, at: '2027-01-01T00:00:00.000Z', action: 'create', targetKind: 'client', targetId: 'x' }];
  for (const q of ['cid-9000', 'minutes-9000.txt', 'journal-9000']) assertEmpty(run(hidden, q));
});

it('keeps unprojected work, meeting and passage hits when an unrelated project is archived', () => {
  const s = fixture();
  s.projects.push({ id: 'other', engagementId: 'e', name: 'Other Project', objectives: '', status: 'active', archived: true });
  s.tasks[0].projectId = undefined;
  s.items[0].projectId = undefined;
  delete s.meetings[0].projectId;
  const result = run(s, 'hit');
  assert.deepEqual(result.tasks.hits, [{ id: 't', title: 'Hit Task', client: 'Hit Client', engagement: 'Hit Engagement' }]);
  assert.deepEqual(result.items.hits, [{ id: 'i', title: 'Hit Item', client: 'Hit Client', engagement: 'Hit Engagement' }]);
  assert.deepEqual(result.meetings.hits, [{ id: 'm', title: 'Hit Meeting', client: 'Hit Client', engagement: 'Hit Engagement' }]);
  assert.deepEqual(result.passages.hits, [{
    id: 'p1', title: 'minutes.txt', client: 'Hit Client', engagement: 'Hit Engagement',
    meetingId: 'm', meetingTitle: 'Hit Meeting', transcriptId: 'tr', sourceId: 's', excerpt: 'Hit twice hit'
  }]);
});

it('orders passages by rank, raw ids and numeric range start under every input order', () => {
  const s = fixture();
  const meeting = s.meetings[0];
  const transcript = s.transcripts![0];
  const source = (id: string, order: readonly number[]) => ({
    id, filename: `${id}.txt`, format: 'txt' as const, extractedText: 'Hit twice hit Hit',
    passages: order.map((start) => passage('p' + start, 'Hit', start, id))
  });
  transcript.sources = [source('b', [12, 2]), source('a', [12, 2])];
  const expectedOrder = [['a', 'p2', 2], ['a', 'p12', 12], ['b', 'p2', 2], ['b', 'p12', 12]] as const;
  for (const reverse of [false, true]) {
    if (reverse) {
      transcript.sources = [...transcript.sources].reverse().map((src) => ({ ...src, passages: [...src.passages].reverse() }));
    }
    const result = run(s, 'hit');
    // The passage ids are shared by both sources, so each hit is
    // source-qualified; the start is read from the hit's own source.
    assert.deepEqual(
      result.passages.hits.map((h) => [h.sourceId, h.id]),
      expectedOrder.map(([sourceId, id]) => [sourceId, id]),
      `input order reverse=${reverse}`,
    );
    assert.equal(result.passages.total, 4);
    assert.equal(meeting.id, result.passages.hits[0].meetingId);
    // One row per stored passage even when a passage holds several occurrences.
    assert.equal(new Set(result.passages.hits.map((h) => h.sourceId + '/' + h.id)).size, 4);
    assert.ok(result.passages.hits.every((h) => h.excerpt === 'Hit'));
  }
});

it('matches the compiled matcher excerpt with 32 code points of context per side', () => {
  const s = fixture();
  const text = 'abcdefghijklmnopqrstuvwxyz0123456789 Hit abcdefghijklmnopqrstuvwxyz0123456789';
  s.transcripts![0].sources[0].passages = [passage('p1', text)];
  const result = run(s, 'hit');
  const matcher = compileSearch('hit')!;
  const from = text.indexOf('Hit');
  assert.equal(result.passages.hits[0].excerpt, matcher(text, true)!.excerpt);
  assert.equal(result.passages.hits[0].excerpt, '…' + text.slice(from - 32, from + 3 + 32) + '…');
  assert.equal(result.passages.total, 1);
});

it('saturates all seven groups with 21 prefixes and a late exact match per kind', () => {
  const s = fixture();
  const names = (prefix: string) => Array.from({ length: 21 }, (_, i) => prefix + String(i).padStart(2, '0'));
  const link = { clientId: 'cz', engagementId: 'ez', projectId: 'pz' };
  s.clients = [...names('c').map((id) => ({ id, name: 'Hit more', background: '', contacts: '', stakeholders: '', requirements: '', objectives: '' })), { id: 'cz', name: 'Hit', background: '', contacts: '', stakeholders: '', requirements: '', objectives: '' }];
  s.engagements = [...names('e').map((id) => ({ id, clientId: 'cz', name: 'Hit more', objectives: '', status: 'active' as const })), { id: 'ez', clientId: 'cz', name: 'Hit', objectives: '', status: 'active' as const }];
  s.projects = [...names('p').map((id) => ({ id, engagementId: 'ez', name: 'Hit more', objectives: '', status: 'active' as const })), { id: 'pz', engagementId: 'ez', name: 'Hit', objectives: '', status: 'active' as const }];
  s.tasks = [...names('t').map((id) => ({ id, ...link, title: 'Hit more', context: '', owner: '', status: 'open' as const, priority: 'low' as const })), { id: 'tz', ...link, title: 'Hit', context: '', owner: '', status: 'open' as const, priority: 'low' as const }];
  s.items = [...names('i').map((id) => ({ id, ...link, title: 'Hit more', context: '', state: 'open' as const, kind: 'decision' as const })), { id: 'iz', ...link, title: 'Hit', context: '', state: 'open' as const, kind: 'decision' as const }];
  s.meetings = [...names('m').map((id) => ({ id, ...link, title: 'Hit more', date: '2027-04-03', notes: '' })), { id: 'mz', ...link, title: 'Hit', date: '2027-04-03', notes: '' }];
  s.transcripts = [{
    id: 'tr', canonicalText: 'Hit more', meetingId: 'mz',
    sources: [
      { id: 's1', filename: 'a.txt', format: 'txt', extractedText: 'Hit more', passages: names('q').map((id) => passage(id, 'Hit more', 0, 's1')) },
      { id: 's2', filename: 'b.txt', format: 'txt', extractedText: 'Hit', passages: [passage('zz', 'Hit', 0, 's2')] }
    ]
  }];
  const result = run(s, 'hit');
  const expectation: Record<string, string> = {
    clients: 'cz', engagements: 'ez', projects: 'pz', tasks: 'tz', items: 'iz', meetings: 'mz'
  };
  for (const k of keys) {
    assert.equal(result[k].total, 22, `${k} total`);
    assert.equal(result[k].hits.length, 20, `${k} retained`);
    const prefix = k === 'passages' ? 'q' : { clients: 'c', engagements: 'e', projects: 'p', tasks: 't', items: 'i', meetings: 'm' }[k as Exclude<typeof k, 'passages'>];
    const exact = k === 'passages' ? 'zz' : expectation[k];
    assert.deepEqual(ids(result[k]), [exact, ...Array.from({ length: 19 }, (_, i) => prefix + String(i).padStart(2, '0'))], `${k} order`);
  }
  const overall = keys.reduce((n, k) => n + result[k].hits.length, 0);
  assert.equal(overall, 140);
});
