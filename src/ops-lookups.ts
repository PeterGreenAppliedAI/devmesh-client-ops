/**
 * The four read-only record lookups behind the loopback JSON operations: one
 * pure function per record family, each taking one committed snapshot and the
 * exact stored id the caller asked for.
 *
 * A lookup resolves the target by exact stored id inside its own family, then
 * rejects a target the shared archive test hides — its own archival flag or any
 * current archived ancestor, which is also how a meeting inherits visibility.
 * A missing or hidden target both answer the explicit `OPS_MISSING` sentinel
 * rather than an exception, so the API builds the family-specific reason alone
 * and no exception message can reach a response.
 *
 * Nothing here reads a store, a transcript, a download, the activity journal or
 * any storage metadata: every result is built from the snapshot's stored fields
 * by the projections in `src/ops-records.ts`, and work is selected through the
 * shared workspace selector so this module's ordering and visibility can never
 * drift from the pages'.
 */
import { isEffectivelyArchived } from "./archive.ts";
import {
  clientDetail,
  engagementDetail,
  meetingDetail,
  projectDetail,
  taskDetail,
  workItemDetail,
  type OpsClientDetail,
  type OpsEngagementDetail,
  type OpsMeetingDetail,
  type OpsProjectDetail,
  type OpsTaskDetail,
  type OpsWorkItemDetail,
} from "./ops-records.ts";
import type { TaskNote } from "./model.ts";
import { selectWorkspaceRecords } from "./workspace-lists.ts";
import type { Snapshot } from "./store.ts";

/**
 * The explicit missing-result sentinel: no record with that exact stored id is
 * stored, or the record is effectively archived. A symbol, so no stored value
 * and no JSON reply can ever be mistaken for it.
 */
export const OPS_MISSING: unique symbol = Symbol("ops-missing");

/** One lookup's outcome: the family result, or the missing sentinel. */
export type OpsLookup<T> = T | typeof OPS_MISSING;

/** What `get_client` returns: the client, its visible engagements and their projects. */
export interface OpsClientResult {
  readonly client: OpsClientDetail;
  readonly engagements: readonly OpsEngagementDetail[];
  readonly projects: readonly OpsProjectDetail[];
}

/** What `get_engagement` returns: the engagement, its projects and its work. */
export interface OpsEngagementResult {
  readonly engagement: OpsEngagementDetail;
  readonly projects: readonly OpsProjectDetail[];
  readonly tasks: readonly OpsTaskDetail[];
  readonly items: readonly OpsWorkItemDetail[];
  readonly meetings: readonly OpsMeetingDetail[];
}

/** What `get_project` returns: the project and the work linked to it. */
export interface OpsProjectResult {
  readonly project: OpsProjectDetail;
  readonly tasks: readonly OpsTaskDetail[];
  readonly items: readonly OpsWorkItemDetail[];
  readonly meetings: readonly OpsMeetingDetail[];
}

/** What `get_meeting` returns: the meeting alone. */
export interface OpsMeetingResult {
  readonly meeting: OpsMeetingDetail;
}

/** The three selected work families a lookup narrows by one stored parent id. */
interface SelectedWork {
  readonly tasks: Snapshot["tasks"];
  readonly items: Snapshot["items"];
  readonly meetings: Snapshot["meetings"];
}

/**
 * Select the three work families once through the shared workspace selector
 * with each family's own default ordering, so the lookup sees exactly the
 * records, order and archive filtering the workspace lists show: projectless
 * work, done tasks and closed items all remain.
 */
function selectWork(snapshot: Snapshot): SelectedWork {
  return {
    tasks: selectWorkspaceRecords(snapshot, "tasks"),
    items: selectWorkspaceRecords(snapshot, "items"),
    meetings: selectWorkspaceRecords(snapshot, "meetings"),
  };
}

/**
 * Look one client up: its own profile, then its visible engagements in stored
 * order, then the visible projects of those engagements in snapshot order. A
 * client hidden by its own flag answers the missing sentinel, which hides its
 * whole subtree as well.
 */
export function lookupClient(snapshot: Snapshot, clientId: string): OpsLookup<OpsClientResult> {
  const client = snapshot.clients.find((item) => item.id === clientId);
  if (client === undefined || isEffectivelyArchived(snapshot, client)) return OPS_MISSING;
  const engagements = snapshot.engagements.filter(
    (engagement) => engagement.clientId === client.id && !isEffectivelyArchived(snapshot, engagement),
  );
  const engagementIds = new Set(engagements.map((engagement) => engagement.id));
  const projects = snapshot.projects.filter(
    (project) => engagementIds.has(project.engagementId) && !isEffectivelyArchived(snapshot, project),
  );
  return {
    client: clientDetail(snapshot, client),
    engagements: engagements.map((engagement) => engagementDetail(snapshot, engagement)),
    projects: projects.map((project) => projectDetail(snapshot, project)),
  };
}

/**
 * Look one engagement up with its visible projects in snapshot order and every
 * visible work record that names it as its engagement, including work linked to
 * a project of that engagement. The group keys are always present, even when a
 * group is empty.
 */
export function lookupEngagement(
  snapshot: Snapshot,
  engagementId: string,
): OpsLookup<OpsEngagementResult> {
  const engagement = snapshot.engagements.find((item) => item.id === engagementId);
  if (engagement === undefined || isEffectivelyArchived(snapshot, engagement)) return OPS_MISSING;
  const projects = snapshot.projects.filter(
    (project) => project.engagementId === engagement.id && !isEffectivelyArchived(snapshot, project),
  );
  const work = selectWork(snapshot);
  return {
    engagement: engagementDetail(snapshot, engagement),
    projects: projects.map((project) => projectDetail(snapshot, project)),
    tasks: work.tasks
      .filter((task) => task.engagementId === engagement.id)
      .map((task) => taskDetail(snapshot, task)),
    items: work.items
      .filter((item) => item.engagementId === engagement.id)
      .map((item) => workItemDetail(snapshot, item)),
    meetings: work.meetings
      .filter((meeting) => meeting.engagementId === engagement.id)
      .map((meeting) => meetingDetail(snapshot, meeting)),
  };
}

/**
 * Look one project up with the visible work linked to that exact project. A
 * project hidden by its own flag or by an archived ancestor answers the missing
 * sentinel, and a task of the same engagement that names no project stays out.
 */
export function lookupProject(snapshot: Snapshot, projectId: string): OpsLookup<OpsProjectResult> {
  const project = snapshot.projects.find((item) => item.id === projectId);
  if (project === undefined || isEffectivelyArchived(snapshot, project)) return OPS_MISSING;
  const work = selectWork(snapshot);
  return {
    project: projectDetail(snapshot, project),
    tasks: work.tasks
      .filter((task) => task.projectId === project.id)
      .map((task) => taskDetail(snapshot, task)),
    items: work.items
      .filter((item) => item.projectId === project.id)
      .map((item) => workItemDetail(snapshot, item)),
    meetings: work.meetings
      .filter((meeting) => meeting.projectId === project.id)
      .map((meeting) => meetingDetail(snapshot, meeting)),
  };
}

/** What `list_task_notes` returns: one visible task's ordered { text, at } log. */
export interface OpsTaskNotesResult {
  readonly taskId: string;
  readonly notes: readonly TaskNote[];
}

/**
 * Look one meeting up. A meeting carries no archival flag of its own, so the
 * shared archive test hides it through an archived client, engagement or
 * project ancestor; its stored title, date, notes and named scope are returned.
 */
export function lookupMeeting(snapshot: Snapshot, meetingId: string): OpsLookup<OpsMeetingResult> {
  const meeting = snapshot.meetings.find((item) => item.id === meetingId);
  if (meeting === undefined || isEffectivelyArchived(snapshot, meeting)) return OPS_MISSING;
  return { meeting: meetingDetail(snapshot, meeting) };
}

/**
 * Read one visible task's dated log. The task is found by its exact stored id
 * and the shared archive test hides a directly archived task and one under an
 * archived ancestor alike; a visible done task stays eligible. The committed
 * log is copied into fresh `{ text, at }` objects in its stored newest-first
 * order, and an omitted log answers an empty array.
 */
export function lookupTaskNotes(
  snapshot: Snapshot,
  taskId: string,
): OpsLookup<OpsTaskNotesResult> {
  const task = snapshot.tasks.find((item) => item.id === taskId);
  if (task === undefined || isEffectivelyArchived(snapshot, task)) return OPS_MISSING;
  const notes = (task.notes ?? []).map((note) => ({ text: note.text, at: note.at }));
  return { taskId, notes };
}
