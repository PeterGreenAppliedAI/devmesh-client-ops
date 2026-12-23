/**
 * Shared projections for the loopback JSON operations: one identity shape, one
 * hierarchy scope shape and the record projections the lookup operations return.
 *
 * Nothing here reads the store or writes anything: each projection takes the
 * committed snapshot it was handed and returns plain JSON values composed from
 * the stored record's own fields, so a stored record object is never handed out
 * by reference and no journal or transcript collection is ever serialized. The
 * stored text, enum tokens and the presence or absence of every optional field
 * are copied as they are stored.
 */
import { isEffectivelyArchived } from "./archive.ts";
import { resolveHourlyRate } from "./hourly-rate.ts";
import type { Client, Engagement, Meeting, Project, Task, WorkItem } from "./model.ts";
import type { Snapshot } from "./store.ts";

/** The stored identity of one record, as the operations return it. */
export interface OpsIdentity {
  readonly id: string;
  readonly name: string;
}

/** One client list entry: its identity and its own scope. */
export interface OpsClientEntry extends OpsIdentity {
  readonly scope: OpsScope;
}

/**
 * The hierarchy a record sits in. Each applicable level carries its own stored
 * identity, including the record itself for a hierarchy record, and an
 * inapplicable level is JSON `null`.
 */
export interface OpsScope {
  readonly client: OpsIdentity | null;
  readonly engagement: OpsIdentity | null;
  readonly project: OpsIdentity | null;
}

/** One stored client with every stored profile field, its own rate and its own scope. */
export interface OpsClientDetail extends OpsIdentity {
  readonly background: string;
  readonly contacts: string;
  readonly stakeholders: string;
  readonly requirements: string;
  readonly objectives: string;
  /** The client's own stored hourly rate in dollars, zero included, or null when unset. */
  readonly hourlyRate: number | null;
  readonly archived?: boolean;
  readonly scope: OpsScope;
}

/** One stored engagement with its stored fields, its client link and its scope. */
export interface OpsEngagementDetail extends OpsIdentity {
  readonly clientId: string;
  readonly objectives: string;
  readonly status: Engagement["status"];
  /** The engagement's own stored hourly rate in dollars, zero included, or null when unset. */
  readonly hourlyRate: number | null;
  /**
   * The derived rate a new entry under this engagement would take: the
   * engagement's own stored rate first, then its owning client's stored rate,
   * or null when neither carries one.
   */
  readonly applicableRate: number | null;
  /** Which record supplied `applicableRate`: the engagement, the client, or null when unpriced. */
  readonly rateSource: "engagement" | "client" | null;
  /** The effective rounding rule: quarter_hour when the stored record is absent. */
  readonly roundingRule: NonNullable<Engagement["roundingRule"]>;
  readonly archived?: boolean;
  readonly scope: OpsScope;
}

/** One stored project with its stored fields, its engagement link and its scope. */
export interface OpsProjectDetail extends OpsIdentity {
  readonly engagementId: string;
  readonly objectives: string;
  readonly status: Project["status"];
  readonly archived?: boolean;
  readonly scope: OpsScope;
}

/** One stored task with every stored field, its links and its scope. */
export interface OpsTaskDetail {
  readonly id: string;
  readonly clientId: string;
  readonly engagementId: string;
  readonly projectId?: string;
  readonly title: string;
  readonly status: Task["status"];
  readonly priority: Task["priority"];
  readonly owner: string;
  readonly dueDate?: string;
  readonly context: string;
  readonly archived?: boolean;
  readonly finishedOn?: string;
  readonly scope: OpsScope;
}

/** One stored work item with every stored field, its links and its scope. */
export interface OpsWorkItemDetail {
  readonly id: string;
  readonly clientId: string;
  readonly engagementId: string;
  readonly projectId?: string;
  readonly kind: WorkItem["kind"];
  readonly title: string;
  readonly context: string;
  readonly state: WorkItem["state"];
  readonly archived?: boolean;
  readonly finishedOn?: string;
  readonly scope: OpsScope;
}

/** One stored meeting with its stored title, date, notes, links and scope. */
export interface OpsMeetingDetail {
  readonly id: string;
  readonly clientId: string;
  readonly engagementId: string;
  readonly projectId?: string;
  readonly title: string;
  readonly date: string;
  readonly notes: string;
  readonly scope: OpsScope;
}

/** The identity of a stored client: its own id and name, nothing else. */
export function clientIdentity(client: Pick<Client, "id" | "name">): OpsIdentity {
  return { id: client.id, name: client.name };
}

/** The identity of a named hierarchy record: its own stored id and name. */
function hierarchyIdentity(record: { readonly id: string; readonly name: string }): OpsIdentity {
  return { id: record.id, name: record.name };
}

/** The stored client identity for an id, or null when the snapshot has no such client. */
function clientIdentityById(snapshot: Snapshot, id: string): OpsIdentity | null {
  const client = snapshot.clients.find((item) => item.id === id);
  return client === undefined ? null : clientIdentity(client);
}

/** The stored engagement identity for an id, or null when it is not stored. */
function engagementIdentityById(snapshot: Snapshot, id: string): OpsIdentity | null {
  const engagement = snapshot.engagements.find((item) => item.id === id);
  return engagement === undefined ? null : hierarchyIdentity(engagement);
}

/** The stored project identity for an id, or null when it is not stored. */
function projectIdentityById(snapshot: Snapshot, id: string): OpsIdentity | null {
  const project = snapshot.projects.find((item) => item.id === id);
  return project === undefined ? null : hierarchyIdentity(project);
}

/**
 * Project one stored client. The client is its own scope level; it has no
 * engagement or project level, so both are `null`.
 */
export function clientEntry(client: Pick<Client, "id" | "name">): OpsClientEntry {
  const identity = clientIdentity(client);
  return {
    id: identity.id,
    name: identity.name,
    scope: { client: identity, engagement: null, project: null },
  };
}

/** One record search hit: its identity and the named scope of its stored record. */
export interface OpsSearchHit {
  readonly id: string;
  readonly title: string;
  readonly scope: OpsScope;
}

/** The six record families a workspace search can return. */
export type OpsSearchFamily = "clients" | "engagements" | "projects" | "tasks" | "items" | "meetings";

/** One record hit as the shared search selector returns it. */
export interface OpsSearchSelectorHit {
  readonly id: string;
  readonly title: string;
}

/** One stored client's full profile, with every stored field copied as stored. */
export function clientDetail(snapshot: Snapshot, client: Client): OpsClientDetail {
  const detail: {
    id: string;
    name: string;
    background: string;
    contacts: string;
    stakeholders: string;
    requirements: string;
    objectives: string;
    hourlyRate: number | null;
    archived?: boolean;
    scope: OpsScope;
  } = {
    id: client.id,
    name: client.name,
    background: client.background,
    contacts: client.contacts,
    stakeholders: client.stakeholders,
    requirements: client.requirements,
    objectives: client.objectives,
    hourlyRate: client.hourlyRate ?? null,
    scope: { client: clientIdentity(client), engagement: null, project: null },
  };
  if (client.archived !== undefined) detail.archived = client.archived;
  return detail;
}

/**
 * One stored engagement: its own level plus the client resolved by its stored
 * link, with the engagement's own stored rate kept apart from the rate the
 * shared hourly-rate resolver derives for a new entry.
 */
export function engagementDetail(snapshot: Snapshot, engagement: Engagement): OpsEngagementDetail {
  const owner = snapshot.clients.find((item) => item.id === engagement.clientId);
  const resolved = resolveHourlyRate(engagement.hourlyRate, owner?.hourlyRate);
  const detail: {
    id: string;
    clientId: string;
    name: string;
    objectives: string;
    status: Engagement["status"];
    hourlyRate: number | null;
    applicableRate: number | null;
    rateSource: "engagement" | "client" | null;
    roundingRule: NonNullable<Engagement["roundingRule"]>;
    archived?: boolean;
    scope: OpsScope;
  } = {
    id: engagement.id,
    clientId: engagement.clientId,
    name: engagement.name,
    objectives: engagement.objectives,
    status: engagement.status,
    hourlyRate: engagement.hourlyRate ?? null,
    applicableRate: resolved.rate,
    rateSource: resolved.source,
    roundingRule: engagement.roundingRule ?? "quarter_hour",
    scope: {
      client: clientIdentityById(snapshot, engagement.clientId),
      engagement: hierarchyIdentity(engagement),
      project: null,
    },
  };
  if (engagement.archived !== undefined) detail.archived = engagement.archived;
  return detail;
}

/**
 * One stored project: its own level and its engagement, with the client
 * resolved through that stored engagement rather than from a field of its own.
 */
export function projectDetail(snapshot: Snapshot, project: Project): OpsProjectDetail {
  const engagement = snapshot.engagements.find((item) => item.id === project.engagementId);
  const detail: {
    id: string;
    engagementId: string;
    name: string;
    objectives: string;
    status: Project["status"];
    archived?: boolean;
    scope: OpsScope;
  } = {
    id: project.id,
    engagementId: project.engagementId,
    name: project.name,
    objectives: project.objectives,
    status: project.status,
    scope: {
      client: engagement === undefined ? null : clientIdentityById(snapshot, engagement.clientId),
      engagement: engagement === undefined ? null : hierarchyIdentity(engagement),
      project: hierarchyIdentity(project),
    },
  };
  if (project.archived !== undefined) detail.archived = project.archived;
  return detail;
}

/** The scope of a work, meeting or time entry, resolved from its own stored links. */
export function linkedScope(
  snapshot: Snapshot,
  record: { readonly clientId: string; readonly engagementId: string; readonly projectId?: string },
): OpsScope {
  return {
    client: clientIdentityById(snapshot, record.clientId),
    engagement: engagementIdentityById(snapshot, record.engagementId),
    project: record.projectId === undefined ? null : projectIdentityById(snapshot, record.projectId),
  };
}

/** One stored task with every stored field, its links kept explicit. */
export function taskDetail(snapshot: Snapshot, task: Task): OpsTaskDetail {
  const detail: {
    id: string;
    clientId: string;
    engagementId: string;
    projectId?: string;
    title: string;
    status: Task["status"];
    priority: Task["priority"];
    owner: string;
    dueDate?: string;
    context: string;
    archived?: boolean;
    finishedOn?: string;
    scope: OpsScope;
  } = {
    id: task.id,
    clientId: task.clientId,
    engagementId: task.engagementId,
    title: task.title,
    status: task.status,
    priority: task.priority,
    owner: task.owner,
    context: task.context,
    scope: linkedScope(snapshot, task),
  };
  if (task.projectId !== undefined) detail.projectId = task.projectId;
  if (task.dueDate !== undefined) detail.dueDate = task.dueDate;
  if (task.archived !== undefined) detail.archived = task.archived;
  if (task.finishedOn !== undefined) detail.finishedOn = task.finishedOn;
  return detail;
}

/** One stored work item with every stored field, its links kept explicit. */
export function workItemDetail(snapshot: Snapshot, item: WorkItem): OpsWorkItemDetail {
  const detail: {
    id: string;
    clientId: string;
    engagementId: string;
    projectId?: string;
    kind: WorkItem["kind"];
    title: string;
    context: string;
    state: WorkItem["state"];
    archived?: boolean;
    finishedOn?: string;
    scope: OpsScope;
  } = {
    id: item.id,
    clientId: item.clientId,
    engagementId: item.engagementId,
    kind: item.kind,
    title: item.title,
    context: item.context,
    state: item.state,
    scope: linkedScope(snapshot, item),
  };
  if (item.projectId !== undefined) detail.projectId = item.projectId;
  if (item.archived !== undefined) detail.archived = item.archived;
  if (item.finishedOn !== undefined) detail.finishedOn = item.finishedOn;
  return detail;
}

/** One stored meeting: its title, date and notes with its links and named scope. */
export function meetingDetail(snapshot: Snapshot, meeting: Meeting): OpsMeetingDetail {
  const detail: {
    id: string;
    clientId: string;
    engagementId: string;
    projectId?: string;
    title: string;
    date: string;
    notes: string;
    scope: OpsScope;
  } = {
    id: meeting.id,
    clientId: meeting.clientId,
    engagementId: meeting.engagementId,
    title: meeting.title,
    date: meeting.date,
    notes: meeting.notes,
    scope: linkedScope(snapshot, meeting),
  };
  if (meeting.projectId !== undefined) detail.projectId = meeting.projectId;
  return detail;
}

/**
 * Project one search hit: the selector's own id and title plus the named scope
 * of the record found by that id inside its own family of this snapshot. A
 * hierarchy record is resolved through its detail projection, so an engagement
 * carries its client and a project reaches its client through its engagement;
 * a task, work item or meeting is resolved from its own stored links, keeping
 * a null project for projectless work and a null level for a link the snapshot
 * does not resolve. The snapshot is read, never written.
 */
export function searchHit(
  snapshot: Snapshot,
  family: OpsSearchFamily,
  hit: OpsSearchSelectorHit,
): OpsSearchHit {
  const scope = scopeOfSearchHit(snapshot, family, hit.id);
  return { id: hit.id, title: hit.title, scope };
}

/** The named scope of one stored record identified by its id inside its family. */
function scopeOfSearchHit(snapshot: Snapshot, family: OpsSearchFamily, id: string): OpsScope {
  if (family === "clients") {
    const client = snapshot.clients.find((item) => item.id === id);
    return client === undefined ? EMPTY_SCOPE : clientEntry(client).scope;
  }
  if (family === "engagements") {
    const engagement = snapshot.engagements.find((item) => item.id === id);
    return engagement === undefined ? EMPTY_SCOPE : engagementDetail(snapshot, engagement).scope;
  }
  if (family === "projects") {
    const project = snapshot.projects.find((item) => item.id === id);
    return project === undefined ? EMPTY_SCOPE : projectDetail(snapshot, project).scope;
  }
  const record = snapshot[family].find((item) => item.id === id);
  return record === undefined ? EMPTY_SCOPE : linkedScope(snapshot, record);
}

/** Every level inapplicable: the scope of a hit the snapshot does not resolve. */
const EMPTY_SCOPE: OpsScope = Object.freeze({ client: null, engagement: null, project: null });

/**
 * Every effectively active client of the snapshot, in stored order, projected
 * from one committed snapshot. A client hidden by its own flag or by any
 * archived ancestor is excluded by the shared archive test.
 */
export function listClientEntries(
  snapshot: Pick<Snapshot, "clients" | "engagements" | "projects">,
): readonly OpsClientEntry[] {
  return snapshot.clients
    .filter((client) => !isEffectivelyArchived(snapshot, client))
    .map((client) => clientEntry(client));
}
