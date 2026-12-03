/**
 * Workspace search selection: one compiled literal matcher, one pass over the
 * current snapshot, and seven bounded result groups (clients, engagements,
 * projects, tasks, items, meetings, passages).
 *
 * The snapshot is read, never written. Visibility follows `./archive.ts`:
 * `archived === true` on a record or on any current ancestor hides it, and a
 * meeting inherits its parents' visibility. Every request builds its own
 * parent lookup maps, so a candidate costs a bounded number of map reads
 * rather than a hierarchy scan.
 *
 * Each group counts every eligible match and keeps only its best 20, with 140
 * kept overall. There is no full-match sort: a private bounded-insertion
 * helper holds a sorted buffer per group, so a late exact match can displace
 * the current worst without collecting the whole match set.
 */
import type { Client, Engagement, Meeting, Project, Snapshot, Task, WorkItem } from "./store.ts";
import { compileSearch } from "./search-text.ts";

/** The groups a workspace search returns, always all seven. */
export const WORKSPACE_SEARCH_GROUPS = [
  "clients",
  "engagements",
  "projects",
  "tasks",
  "items",
  "meetings",
  "passages",
] as const;

/** A group name. */
export type WorkspaceSearchGroupName = typeof WORKSPACE_SEARCH_GROUPS[number];

/** The most hits retained in one group; the allowance is 140 overall. */
const GROUP_LIMIT = 20;

/** A record hit: its identity, original primary text and applicable ancestors. */
export interface WorkspaceSearchRecordHit {
  readonly id: string;
  readonly title: string;
  readonly client?: string;
  readonly engagement?: string;
  readonly project?: string;
}

/** A passage hit: a record-shaped hit plus the source identity and excerpt. */
export interface WorkspaceSearchPassageHit extends WorkspaceSearchRecordHit {
  readonly meetingId: string;
  readonly meetingTitle: string;
  readonly transcriptId: string;
  readonly sourceId: string;
  readonly excerpt: string;
}

/** One group's exact eligible-match total and its bounded, ordered hits. */
export interface WorkspaceSearchGroup<Hit> {
  readonly total: number;
  readonly hits: readonly Hit[];
}

/** The selector's result: seven groups, each with a total and its best hits. */
export interface WorkspaceSearchResults {
  readonly clients: WorkspaceSearchGroup<WorkspaceSearchRecordHit>;
  readonly engagements: WorkspaceSearchGroup<WorkspaceSearchRecordHit>;
  readonly projects: WorkspaceSearchGroup<WorkspaceSearchRecordHit>;
  readonly tasks: WorkspaceSearchGroup<WorkspaceSearchRecordHit>;
  readonly items: WorkspaceSearchGroup<WorkspaceSearchRecordHit>;
  readonly meetings: WorkspaceSearchGroup<WorkspaceSearchRecordHit>;
  readonly passages: WorkspaceSearchGroup<WorkspaceSearchPassageHit>;
}

/** A record candidate kept while it is being ranked and ordered. */
interface RecordCandidate {
  readonly rank: number;
  readonly id: string;
  readonly hit: WorkspaceSearchRecordHit;
}

/** A passage candidate: its private ordering data plus the public hit. */
interface PassageCandidate {
  readonly rank: number;
  readonly meetingId: string;
  readonly transcriptId: string;
  readonly sourceId: string;
  readonly start: number;
  readonly id: string;
  readonly hit: WorkspaceSearchPassageHit;
}

/** Compare two strings by raw JS code units, ascending. */
function compareIds(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** Order record candidates by rank, then raw stored id. */
function compareRecords(a: RecordCandidate, b: RecordCandidate): number {
  return a.rank - b.rank || compareIds(a.id, b.id);
}

/**
 * Order passage candidates by rank, then raw meeting, transcript and source
 * ids, then the numeric range start, then the raw passage id.
 */
function comparePassages(a: PassageCandidate, b: PassageCandidate): number {
  return (
    a.rank - b.rank ||
    compareIds(a.meetingId, b.meetingId) ||
    compareIds(a.transcriptId, b.transcriptId) ||
    compareIds(a.sourceId, b.sourceId) ||
    a.start - b.start ||
    compareIds(a.id, b.id)
  );
}

/**
 * One group's bounded selection: an independent counter and a sorted buffer of
 * at most `GROUP_LIMIT` candidates. The counter counts before the cutoff, so a
 * candidate that is dropped still contributes to the total.
 */
class BoundedSelection<Candidate> {
  private total = 0;
  private readonly buffer: Candidate[] = [];
  private readonly compare: (a: Candidate, b: Candidate) => number;

  constructor(compare: (a: Candidate, b: Candidate) => number) {
    this.compare = compare;
  }

  /** Count one match and keep it only while it beats the current worst hit. */
  offer(candidate: Candidate): void {
    this.total += 1;
    if (
      this.buffer.length === GROUP_LIMIT &&
      this.compare(candidate, this.buffer[this.buffer.length - 1]) >= 0
    ) {
      return;
    }
    let index = 0;
    while (index < this.buffer.length && this.compare(this.buffer[index], candidate) <= 0) {
      index += 1;
    }
    this.buffer.splice(index, 0, candidate);
    if (this.buffer.length > GROUP_LIMIT) this.buffer.length = GROUP_LIMIT;
  }

  /** The group's exact total and public hits, in order. */
  result<Hit>(publicHit: (candidate: Candidate) => Hit): WorkspaceSearchGroup<Hit> {
    return { total: this.total, hits: this.buffer.map(publicHit) };
  }
}

/** The request-local lookup maps a candidate's ancestors are resolved from. */
interface Hierarchy {
  readonly clients: ReadonlyMap<string, Client>;
  readonly engagements: ReadonlyMap<string, Engagement>;
  readonly projects: ReadonlyMap<string, Project>;
}

/** True when a client id is visible: absent or not archived. */
function clientVisible(hierarchy: Hierarchy, clientId: string | undefined): boolean {
  if (clientId === undefined) return true;
  const client = hierarchy.clients.get(clientId);
  return client === undefined || client.archived !== true;
}

/** True when an engagement id and its client are visible. */
function engagementVisible(hierarchy: Hierarchy, engagementId: string | undefined): boolean {
  if (engagementId === undefined) return true;
  const engagement = hierarchy.engagements.get(engagementId);
  if (engagement === undefined) return true;
  return engagement.archived !== true && clientVisible(hierarchy, engagement.clientId);
}

/** True when a project id and its engagement chain are visible. */
function projectVisible(hierarchy: Hierarchy, projectId: string | undefined): boolean {
  if (projectId === undefined) return true;
  const project = hierarchy.projects.get(projectId);
  if (project === undefined) return true;
  return project.archived !== true && engagementVisible(hierarchy, project.engagementId);
}

/** The names of the ancestors a record's links reach, as far as they exist. */
function ancestorNames(
  hierarchy: Hierarchy,
  clientId: string | undefined,
  engagementId: string | undefined,
  projectId: string | undefined,
): { client?: string; engagement?: string; project?: string } {
  const names: { client?: string; engagement?: string; project?: string } = {};
  if (clientId !== undefined) {
    const client = hierarchy.clients.get(clientId);
    if (client !== undefined) names.client = client.name;
  }
  if (engagementId !== undefined) {
    const engagement = hierarchy.engagements.get(engagementId);
    if (engagement !== undefined) names.engagement = engagement.name;
  }
  if (projectId !== undefined) {
    const project = hierarchy.projects.get(projectId);
    if (project !== undefined) names.project = project.name;
  }
  return names;
}

/** A compiled matcher, as returned by `compileSearch`. */
type Matcher = NonNullable<ReturnType<typeof compileSearch>>;

/**
 * The best rank a stored record can reach: the matcher's rank on its primary
 * field, otherwise 3 on the first independently matching secondary field.
 * Fields are tested one at a time and never concatenated.
 */
function rankRecord(primary: string, secondary: readonly (string | undefined)[], matcher: Matcher): number | null {
  const primaryMatch = matcher(primary);
  if (primaryMatch !== null) return primaryMatch.rank;
  for (const field of secondary) {
    if (field === undefined) continue;
    if (matcher(field) !== null) return 3;
  }
  return null;
}

/** The stored spelling and the display spelling of an enum value. */
function enumSpellings(value: string | undefined): readonly (string | undefined)[] {
  if (value === undefined) return [];
  return [value, value.replace(/_/gu, " ")];
}

/**
 * Select the best visible workspace search hits for one query.
 *
 * A blank query has nothing to look for: all seven groups are empty and the
 * snapshot is never read. Every other query scans each visible collection
 * once, then each visible meeting's transcripts once.
 */
export function selectWorkspaceSearch(snapshot: Snapshot, query: string): WorkspaceSearchResults {
  const clients = new BoundedSelection(compareRecords);
  const engagements = new BoundedSelection(compareRecords);
  const projects = new BoundedSelection(compareRecords);
  const tasks = new BoundedSelection(compareRecords);
  const items = new BoundedSelection(compareRecords);
  const meetings = new BoundedSelection(compareRecords);
  const passages = new BoundedSelection(comparePassages);
  const empty = (): WorkspaceSearchResults => ({
    clients: clients.result((c: RecordCandidate) => c.hit),
    engagements: engagements.result((c: RecordCandidate) => c.hit),
    projects: projects.result((c: RecordCandidate) => c.hit),
    tasks: tasks.result((c: RecordCandidate) => c.hit),
    items: items.result((c: RecordCandidate) => c.hit),
    meetings: meetings.result((c: RecordCandidate) => c.hit),
    passages: passages.result((c: PassageCandidate) => c.hit),
  });

  const matcher = compileSearch(query);
  if (matcher === null) return empty();

  const hierarchy: Hierarchy = {
    clients: new Map(snapshot.clients.map((record) => [record.id, record])),
    engagements: new Map(snapshot.engagements.map((record) => [record.id, record])),
    projects: new Map(snapshot.projects.map((record) => [record.id, record])),
  };
  const visibleMeetings = new Map<string, Meeting>();

  for (const client of snapshot.clients) {
    if (client.archived === true) continue;
    const rank = rankRecord(
      client.name,
      [client.background, client.contacts, client.stakeholders, client.requirements, client.objectives],
      matcher,
    );
    if (rank !== null) clients.offer({ rank, id: client.id, hit: { id: client.id, title: client.name } });
  }

  for (const engagement of snapshot.engagements) {
    if (engagement.archived === true || !clientVisible(hierarchy, engagement.clientId)) continue;
    const rank = rankRecord(
      engagement.name,
      [engagement.objectives, ...enumSpellings(engagement.status)],
      matcher,
    );
    if (rank === null) continue;
    const hit = { id: engagement.id, title: engagement.name };
    engagements.offer({
      rank,
      id: engagement.id,
      hit: { ...hit, ...ancestorNames(hierarchy, engagement.clientId, undefined, undefined) },
    });
  }

  for (const project of snapshot.projects) {
    if (project.archived === true || !engagementVisible(hierarchy, project.engagementId)) continue;
    const rank = rankRecord(project.name, [project.objectives, ...enumSpellings(project.status)], matcher);
    if (rank === null) continue;
    const engagement = hierarchy.engagements.get(project.engagementId);
    projects.offer({
      rank,
      id: project.id,
      hit: {
        id: project.id,
        title: project.name,
        ...ancestorNames(hierarchy, engagement?.clientId, project.engagementId, undefined),
      },
    });
  }

  const workRecords = (records: readonly (Task | WorkItem)[]) => {
    for (const record of records) {
      if (!workVisible(hierarchy, record.clientId, record.engagementId, record.projectId, record.archived)) continue;
      const secondary =
        "status" in record
          ? [record.context, record.owner, ...enumSpellings(record.priority), ...enumSpellings(record.status), record.dueDate]
          : [record.context, ...enumSpellings(record.kind), ...enumSpellings(record.state)];
      const rank = rankRecord(record.title, secondary, matcher);
      if (rank === null) continue;
      const candidate = {
        rank,
        id: record.id,
        hit: {
          id: record.id,
          title: record.title,
          ...ancestorNames(hierarchy, record.clientId, record.engagementId, record.projectId),
        },
      };
      if ("status" in record) tasks.offer(candidate);
      else items.offer(candidate);
    }
  };
  workRecords(snapshot.tasks);
  workRecords(snapshot.items);

  for (const meeting of snapshot.meetings) {
    if (!workVisible(hierarchy, meeting.clientId, meeting.engagementId, meeting.projectId, undefined)) continue;
    visibleMeetings.set(meeting.id, meeting);
    const rank = rankRecord(meeting.title, [meeting.date, meeting.notes], matcher);
    if (rank === null) continue;
    meetings.offer({
      rank,
      id: meeting.id,
      hit: {
        id: meeting.id,
        title: meeting.title,
        ...ancestorNames(hierarchy, meeting.clientId, meeting.engagementId, meeting.projectId),
      },
    });
  }

  for (const transcript of snapshot.transcripts ?? []) {
    const meeting = visibleMeetings.get(transcript.meetingId);
    if (meeting === undefined) continue;
    const ancestors = ancestorNames(hierarchy, meeting.clientId, meeting.engagementId, meeting.projectId);
    for (const source of transcript.sources) {
      for (const passage of source.passages) {
        const match = matcher(passage.text, true);
        if (match === null) continue;
        passages.offer({
          rank: match.rank,
          meetingId: meeting.id,
          transcriptId: transcript.id,
          sourceId: source.id,
          start: passage.range.start,
          id: passage.id,
          hit: {
            id: passage.id,
            title: source.filename,
            ...ancestors,
            meetingId: meeting.id,
            meetingTitle: meeting.title,
            transcriptId: transcript.id,
            sourceId: source.id,
            excerpt: match.excerpt ?? "",
          },
        });
      }
    }
  }

  return empty();
}

/** True when a work record or meeting is visible: itself and its whole chain. */
function workVisible(
  hierarchy: Hierarchy,
  clientId: string | undefined,
  engagementId: string | undefined,
  projectId: string | undefined,
  archived: boolean | undefined,
): boolean {
  return (
    archived !== true &&
    clientVisible(hierarchy, clientId) &&
    engagementVisible(hierarchy, engagementId) &&
    projectVisible(hierarchy, projectId)
  );
}
