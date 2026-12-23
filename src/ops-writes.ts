/**
 * The create operations of the loopback JSON endpoint: one asynchronous handler
 * per family — the three hierarchy creates (client, engagement, project) and the
 * three work creates (task, work item, meeting) — each of which hands an
 * explicit input to the running store's serialized mutation and projects the
 * committed record it returns. The work creates resolve a placement through
 * `resolvePlacement`; the three hierarchy creates name one direct parent each
 * and never infer a placement.
 *
 * Nothing here validates a record, allocates an identifier or writes a file:
 * placement resolution is `resolvePlacement` from `src/ops-placement.ts`, and
 * the parent chain, the nonblank name or title, the calendar date, the enum
 * values, the defaults and the transactional create event all stay inside the
 * store's own write queue. The handler's job is only to check the direct parent
 * is visible where one applies, to copy the permitted fields the caller
 * supplied — untrimmed, uncoerced and with omissions kept omitted — and to pass
 * the returned record and a fresh committed snapshot to the shared detail
 * projection in `src/ops-records.ts`.
 */
import { MissingRecordError, ValidationError, TASK_PRIORITIES, TASK_STATUSES } from "./model.ts";
import { submitTranscript } from "./transcript-import.ts";
import { transcriptService, type TranscriptImportOutcome } from "./transcript-store.ts";
import type {
  EngagementStatus,
  ItemKind,
  ItemState,
  ProjectStatus,
  Task,
  TaskNote,
  TaskPriority,
  TaskStatus,
} from "./model.ts";
import { isEffectivelyArchived } from "./archive.ts";
import type {
  ClientCreate,
  EngagementCreate,
  MeetingCreate,
  ProjectCreate,
  Snapshot,
  Store,
  TaskCreate,
  TaskEdit,
  WorkItemCreate,
} from "./store.ts";
import { resolvePlacement, type Placement, type PlacementInput } from "./ops-placement.ts";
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

/** True when the validated arguments supplied `key` at all, blank values included. */
function hasArgument(args: Record<string, unknown>, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(args, key);
}

/** A supplied string argument, or undefined when the key was omitted. */
function optionalString(args: Record<string, unknown>, key: string): string | undefined {
  return hasArgument(args, key) ? (args[key] as string) : undefined;
}

/**
 * The placement fields the caller actually supplied. A field that was omitted
 * stays absent, so the resolver sees exactly the scope choice the caller made:
 * a blank `projectId` is the form selector's "unassigned" and resolves to the
 * engagement chain, while a blank `clientId` or `engagementId` is refused by
 * the resolver itself.
 */
function placementInput(args: Record<string, unknown>): PlacementInput {
  const input: { clientId?: string; engagementId?: string; projectId?: string } = {};
  for (const key of ["clientId", "engagementId", "projectId"] as const) {
    if (hasArgument(args, key)) input[key] = args[key] as string;
  }
  return input;
}

/** The stored parent links of one resolved placement, project link only when resolved. */
function parentLinks(placement: Placement): { clientId: string; engagementId: string; projectId?: string } {
  const links: { clientId: string; engagementId: string; projectId?: string } = {
    clientId: placement.clientId,
    engagementId: placement.engagementId,
  };
  if (placement.projectId !== undefined) links.projectId = placement.projectId;
  return links;
}

/**
 * Resolve one create request's placement from the committed snapshot and return
 * its parent links. A refusal is thrown by the resolver as its own
 * `ValidationError` or `MissingRecordError`, which the operation path maps to
 * the API's readable reasons.
 */
function resolveParents(store: Store, args: Record<string, unknown>): Placement {
  return resolvePlacement(store.snapshot(), placementInput(args));
}

/**
 * Find one visible client by its exact stored id in the committed snapshot. An
 * absent id and an effectively archived client are the same refusal, naming the
 * client the caller supplied.
 */
function visibleClient(snapshot: Snapshot, clientId: string): void {
  const client = snapshot.clients.find((entry) => entry.id === clientId);
  if (client === undefined || isEffectivelyArchived(snapshot, client)) {
    throw new MissingRecordError(`Unknown client ${clientId}.`);
  }
}

/**
 * Find one visible engagement by its exact stored id in the committed snapshot.
 * A directly archived engagement and one hidden through an archived client are
 * the same refusal, naming the engagement the caller asked for.
 */
function visibleEngagement(snapshot: Snapshot, engagementId: string): void {
  const engagement = snapshot.engagements.find((entry) => entry.id === engagementId);
  if (engagement === undefined || isEffectivelyArchived(snapshot, engagement)) {
    throw new MissingRecordError(`Unknown engagement ${engagementId}.`);
  }
}

/**
 * Create one client and return its committed detail. No parent is looked up and
 * no placement is resolved: only the supplied profile fields reach the store,
 * which applies its own defaults (empty profile text), refuses a blank name,
 * allocates the next client id and appends the create event in one transaction.
 */
export async function createClientOperation(
  store: Store,
  args: Record<string, unknown>,
): Promise<{ readonly client: OpsClientDetail }> {
  const input: ClientCreate = { name: optionalString(args, "name") ?? "" };
  for (const key of ["background", "contacts", "stakeholders", "requirements", "objectives"] as const) {
    const value = optionalString(args, key);
    if (value !== undefined) input[key] = value;
  }
  const client = await store.createClient(input);
  return { client: clientDetail(store.snapshot(), client) };
}

/**
 * Create one engagement directly under a visible client and return its committed
 * detail. The client id is matched exactly against the committed snapshot and
 * `isEffectivelyArchived` hides a directly archived client; no work-placement
 * inference runs, so a client with zero, one or several engagements is equally
 * valid. The store applies its own defaults (`planned`, empty objectives) and
 * refuses a blank name or an unknown status itself.
 */
export async function createEngagementOperation(
  store: Store,
  args: Record<string, unknown>,
): Promise<{ readonly engagement: OpsEngagementDetail }> {
  const clientId = optionalString(args, "clientId") ?? "";
  visibleClient(store.snapshot(), clientId);
  const input: EngagementCreate = { clientId, name: optionalString(args, "name") ?? "" };
  const objectives = optionalString(args, "objectives");
  if (objectives !== undefined) input.objectives = objectives;
  const status = optionalString(args, "status");
  if (status !== undefined) input.status = status as EngagementStatus;
  const engagement = await store.createEngagement(input);
  return { engagement: engagementDetail(store.snapshot(), engagement) };
}

/**
 * Create one project directly under a visible engagement and return its committed
 * detail. The engagement id is matched exactly against the committed snapshot
 * and an engagement hidden by its own flag or by its client's is unknown, so an
 * archived client's engagement can take no new project. The project inherits its
 * client through that engagement; the store applies its own defaults (`planned`,
 * empty objectives) and validates the name and status itself.
 */
export async function createProjectOperation(
  store: Store,
  args: Record<string, unknown>,
): Promise<{ readonly project: OpsProjectDetail }> {
  const engagementId = optionalString(args, "engagementId") ?? "";
  visibleEngagement(store.snapshot(), engagementId);
  const input: ProjectCreate = { engagementId, name: optionalString(args, "name") ?? "" };
  const objectives = optionalString(args, "objectives");
  if (objectives !== undefined) input.objectives = objectives;
  const status = optionalString(args, "status");
  if (status !== undefined) input.status = status as ProjectStatus;
  const project = await store.createProject(input);
  return { project: projectDetail(store.snapshot(), project) };
}

/**
 * Create one task at the resolved placement and return its committed detail.
 * Only the fields the caller supplied are copied onto the input, so the store
 * applies its own defaults (`open`, `normal`, empty owner and context, no due
 * date) and refuses a blank title or an impossible calendar date itself.
 */
export async function createTaskOperation(
  store: Store,
  args: Record<string, unknown>,
): Promise<{ readonly task: OpsTaskDetail }> {
  const input: TaskCreate = { ...parentLinks(resolveParents(store, args)), title: optionalString(args, "title") ?? "" };
  const status = optionalString(args, "status");
  if (status !== undefined) input.status = status as TaskStatus;
  const priority = optionalString(args, "priority");
  if (priority !== undefined) input.priority = priority as TaskPriority;
  const owner = optionalString(args, "owner");
  if (owner !== undefined) input.owner = owner;
  const dueDate = optionalString(args, "dueDate");
  if (dueDate !== undefined) input.dueDate = dueDate;
  const context = optionalString(args, "context");
  if (context !== undefined) input.context = context;
  const task = await store.createTask(input);
  return { task: taskDetail(store.snapshot(), task) };
}

/**
 * Create one work item at the resolved placement and return its committed
 * detail. `kind` is required by the catalogue and the store validates it, so
 * the candidate value is passed through unchanged in its supplied spelling.
 */
export async function createWorkItemOperation(
  store: Store,
  args: Record<string, unknown>,
): Promise<{ readonly item: OpsWorkItemDetail }> {
  const input: WorkItemCreate = {
    ...parentLinks(resolveParents(store, args)),
    kind: optionalString(args, "kind") as ItemKind,
    title: optionalString(args, "title") ?? "",
  };
  const context = optionalString(args, "context");
  if (context !== undefined) input.context = context;
  const state = optionalString(args, "state");
  if (state !== undefined) input.state = state as ItemState;
  const item = await store.createItem(input);
  return { item: workItemDetail(store.snapshot(), item) };
}

/**
 * Create one meeting at the resolved placement and return its committed detail.
 * The calendar day is passed as supplied, keeping the model's real
 * `YYYY-MM-DD` rules inside the store's commit.
 */
export async function createMeetingOperation(
  store: Store,
  args: Record<string, unknown>,
): Promise<{ readonly meeting: OpsMeetingDetail }> {
  const input: MeetingCreate = {
    ...parentLinks(resolveParents(store, args)),
    title: optionalString(args, "title") ?? "",
    date: optionalString(args, "date") ?? "",
  };
  const notes = optionalString(args, "notes");
  if (notes !== undefined) input.notes = notes;
  const meeting = await store.createMeeting(input);
  return { meeting: meetingDetail(store.snapshot(), meeting) };
}

/**
 * Find one visible task by its exact stored id in the committed snapshot. An
 * absent id and an effectively archived task are the same refusal: the caller
 * sees the family's own unknown-target message.
 */
function visibleTask(snapshot: Snapshot, taskId: string): Task {
  const task = snapshot.tasks.find((entry) => entry.id === taskId);
  if (task === undefined || isEffectivelyArchived(snapshot, task)) {
    throw new MissingRecordError(`Unknown task ${taskId}.`);
  }
  return task;
}

/** Find one visible work item by its exact stored id; absent or hidden alike. */
function visibleItem(snapshot: Snapshot, itemId: string): void {
  const item = snapshot.items.find((entry) => entry.id === itemId);
  if (item === undefined || isEffectivelyArchived(snapshot, item)) {
    throw new MissingRecordError(`Unknown work item ${itemId}.`);
  }
}

/**
 * Change one visible task's status through the store's partial edit. Only
 * `{ status }` reaches the store, so the record's other fields, links and
 * activity behaviour stay exactly those of the form's partial edit, and the
 * supplied status string is passed unchanged for the store to validate.
 */
/** One scalar field of a task's saved record, as the change map reports it. */
type PatchScalarField = "title" | "status" | "priority" | "owner" | "dueDate" | "context" | "projectId";

/** The editable scalar fields a supplied patch can actually change. */
const PATCH_SCALAR_FIELDS: readonly PatchScalarField[] = [
  "title",
  "status",
  "priority",
  "owner",
  "dueDate",
  "context",
  "projectId",
];

/** The output-only completion day, reported beside the editable fields. */
type PatchReportField = PatchScalarField | "finishedOn";

/** The editable fields the change map compares, completion day included. */
const PATCH_REPORT_FIELDS: readonly PatchReportField[] = [...PATCH_SCALAR_FIELDS, "finishedOn"];

/** The store's own validated-text and date reasons a task edit can raise. */
const PATCH_TITLE_REASON = "task.title must be nonblank";
const PATCH_DUE_DATE_REASONS: readonly string[] = [
  "task.dueDate must be a YYYY-MM-DD date",
  "task.dueDate must be a real calendar date",
];
const PATCH_STATUS_REASON = `task.status must be one of ${TASK_STATUSES.join(", ")}`;
const PATCH_PRIORITY_REASON = `task.priority must be one of ${TASK_PRIORITIES.join(", ")}`;

/** The record form's wording for one task edit refusal. */
const PATCH_TITLE_REQUIRED = "Title is required";
const PATCH_DUE_DATE_INVALID = "Enter a valid date for due date";
const PATCH_STATUS_CHOICE = "Choose a valid status";
const PATCH_PRIORITY_CHOICE = "Choose a valid priority";

/** The record form's wording for a project selection that is not a usable id. */
const PATCH_PROJECT_REASON = "task.projectId must be a nonblank project id";
const PATCH_PROJECT_NONBLANK = "Project must be a nonblank project id";

/** The store's cross-engagement reason, matched exactly before translation. */
function patchProjectChainReason(projectId: string, engagementId: string): string {
  return `projectId ${JSON.stringify(projectId)} does not belong to engagementId ${JSON.stringify(engagementId)}`;
}

/**
 * Decide one supplied `projectId` for a task edit against the task's committed
 * record and the pre-edit snapshot: an omitted key is absent from the edit (the
 * link stays as stored), the empty string clears the link, and any other
 * supplied id must be nonblank, visible and exist in the workspace. The store
 * still enforces that the project belongs to the task's own engagement.
 */
function projectSelection(
  snapshot: Snapshot,
  task: Task,
  args: Record<string, unknown>,
  edit: TaskEdit,
): string | undefined {
  if (!hasArgument(args, "projectId")) return undefined;
  const supplied = args["projectId"] as string;
  if (supplied === "") {
    edit.clearProject = true;
    return undefined;
  }
  if (supplied.trim() === "") {
    throw new ValidationError(PATCH_PROJECT_NONBLANK);
  }
  const project = snapshot.projects.find((entry) => entry.id === supplied);
  if (project === undefined || isEffectivelyArchived(snapshot, project)) {
    throw new ValidationError(`No project with id ${JSON.stringify(supplied)}`);
  }
  edit.projectId = supplied;
  return supplied;
}

/**
 * Translate only the task edit's own store refusals into the wording the task
 * form shows a person; every other failure is propagated unchanged so create
 * operations and unrelated validation reasons keep their own messages.
 */
function editRefusal(error: unknown): unknown {
  if (!(error instanceof ValidationError)) return error;
  const message = error.message;
  if (message === PATCH_TITLE_REASON) return new ValidationError(PATCH_TITLE_REQUIRED);
  if (PATCH_DUE_DATE_REASONS.includes(message)) return new ValidationError(PATCH_DUE_DATE_INVALID);
  if (message === PATCH_STATUS_REASON) return new ValidationError(PATCH_STATUS_CHOICE);
  if (message === PATCH_PRIORITY_REASON) return new ValidationError(PATCH_PRIORITY_CHOICE);
  if (message === PATCH_PROJECT_REASON) return new ValidationError(PATCH_PROJECT_NONBLANK);
  return error;
}

/**
 * Translate the store's own cross-engagement refusal of a supplied project id,
 * naming the supplied project and the task's stored engagement in the form's
 * wording; every other failure is returned unchanged.
 */
function projectChainRefusal(error: unknown, projectId: string | undefined, engagementId: string): unknown {
  if (!(error instanceof ValidationError) || projectId === undefined || engagementId === "") return error;
  if (error.message !== patchProjectChainReason(projectId, engagementId)) return error;
  return new ValidationError(
    `Project ${JSON.stringify(projectId)} does not belong to Engagement ${JSON.stringify(engagementId)}`,
  );
}

/** One scalar value as the change map reports it: null when the stored record has none. */
function scalarChangeValue(task: Task, field: PatchReportField): string | null {
  const value = task[field];
  return value === undefined ? null : value;
}

/**
 * The actual scalar differences between the task as it stood before the edit
 * and the record the store saved: identical fields are absent, an absent
 * optional value is reported as null, and links, derived scope and the note
 * log are never part of the map.
 */
function taskChanges(
  before: Task,
  after: Task,
  fields: readonly PatchReportField[],
): Record<string, { readonly old: string | null; readonly new: string | null }> {
  const changes: Record<string, { readonly old: string | null; readonly new: string | null }> = {};
  for (const field of fields) {
    const oldValue = scalarChangeValue(before, field);
    const newValue = scalarChangeValue(after, field);
    if (oldValue !== newValue) changes[field] = { old: oldValue, new: newValue };
  }
  return changes;
}

/**
 * Edit one visible task's permitted fields through the store's partial edit and
 * report the saved record beside the fields that actually changed. Only the
 * supplied editable properties are copied into the `TaskEdit`, untrimmed and
 * with omitted keys left out, so the store keeps every other field, the task's
 * note log and its parent links. The pre-edit record and the selected project's
 * visibility are checked inside the store's own queue turn through `updateTask`'s
 * internal callback, so both describe exactly the record the edit replaced. An
 * empty edit is refused before the queue runs.
 */
export async function patchTaskOperation(
  store: Store,
  args: Record<string, unknown>,
): Promise<{
  readonly task: OpsTaskDetail;
  readonly changes: Readonly<Record<string, { readonly old: string | null; readonly new: string | null }>>;
}> {
  const taskId = optionalString(args, "taskId") ?? "";
  visibleTask(store.snapshot(), taskId);
  const edit: TaskEdit = {};
  const title = optionalString(args, "title");
  if (title !== undefined) edit.title = title;
  const owner = optionalString(args, "owner");
  if (owner !== undefined) edit.owner = owner;
  const dueDate = optionalString(args, "dueDate");
  if (dueDate !== undefined) edit.dueDate = dueDate;
  const context = optionalString(args, "context");
  if (context !== undefined) edit.context = context;
  const status = optionalString(args, "status");
  if (status !== undefined) edit.status = status as TaskStatus;
  const priority = optionalString(args, "priority");
  if (priority !== undefined) edit.priority = priority as TaskPriority;
  // The project selection is resolved again inside the queue, so the project's
  // visibility is judged against the snapshot the edit is about to replace.
  projectSelection(store.snapshot(), visibleTask(store.snapshot(), taskId), args, edit);
  if (Object.keys(edit).length === 0 && !hasArgument(args, "projectId")) {
    throw new ValidationError("Supply at least one field to change.");
  }
  let original: Task | undefined;
  let engagementId = "";
  let selected: string | undefined;
  try {
    const saved = await store.updateTask(taskId, edit, (snapshot) => {
      const current = visibleTask(snapshot, taskId);
      original = current;
      engagementId = current.engagementId;
      // Re-resolve the project selection from the queued snapshot so a project
      // hidden since the request is refused before the link is applied.
      delete edit.projectId;
      delete edit.clearProject;
      selected = projectSelection(snapshot, current, args, edit);
    });
    const before = original;
    if (before === undefined) {
      throw new Error("The queued task edit did not capture its pre-edit record.");
    }
    return {
      task: taskDetail(store.snapshot(), saved),
      changes: taskChanges(before, saved, PATCH_REPORT_FIELDS),
    };
  } catch (error) {
    throw projectChainRefusal(editRefusal(error), selected, engagementId);
  }
}

export async function setTaskStatusOperation(
  store: Store,
  args: Record<string, unknown>,
): Promise<{ readonly task: OpsTaskDetail }> {
  const taskId = optionalString(args, "taskId") ?? "";
  visibleTask(store.snapshot(), taskId);
  const task = await store.updateTask(taskId, { status: optionalString(args, "status") as TaskStatus });
  return { task: taskDetail(store.snapshot(), task) };
}

/**
 * Change one visible work item's state through the store's partial edit. Only
 * `{ state }` reaches the store, and the supplied state string is passed
 * unchanged for the store's own enum validator to judge.
 */
/**
 * Append one dated note to a visible task's committed log. The visibility
 * check runs first against one snapshot, the validated taskId and the literal
 * text reach `store.addTaskNote` unchanged exactly once, and the result is
 * built from the requested id and the note the store committed — the clock
 * reading, ordering, persistence and journal event stay inside the store.
 */
export async function addTaskNoteOperation(
  store: Store,
  args: Record<string, unknown>,
): Promise<{ readonly taskId: string; readonly note: TaskNote }> {
  const taskId = optionalString(args, "taskId") ?? "";
  const text = optionalString(args, "text") ?? "";
  visibleTask(store.snapshot(), taskId);
  const note = await store.addTaskNote(taskId, text);
  return { taskId, note };
}

export async function setWorkItemStateOperation(
  store: Store,
  args: Record<string, unknown>,
): Promise<{ readonly item: OpsWorkItemDetail }> {
  const itemId = optionalString(args, "itemId") ?? "";
  visibleItem(store.snapshot(), itemId);
  const item = await store.updateItem(itemId, { state: optionalString(args, "state") as ItemState });
  return { item: workItemDetail(store.snapshot(), item) };
}

/**
 * Find one visible meeting by its exact stored id in the committed snapshot. An
 * absent id and an effectively archived meeting (its own flag or an archived
 * ancestor) are the same refusal, naming the meeting the caller asked for.
 */
function visibleMeeting(snapshot: Snapshot, meetingId: string): void {
  const meeting = snapshot.meetings.find((entry) => entry.id === meetingId);
  if (meeting === undefined || isEffectivelyArchived(snapshot, meeting)) {
    throw new MissingRecordError(`Unknown meeting ${meetingId}.`);
  }
}

/**
 * Attach plain transcript text to one visible meeting through the existing web
 * paste importer on the running store. The supplied id is a stored id, so it is
 * encoded once for the importer's raw URL segment, and the text is passed
 * unchanged: validation, canonical reuse, original retention, queueing,
 * persistence and activity stay with the borrowed transcript service, so this
 * handler opens no second store and performs no separate meeting edit. Only the
 * committed meeting id and the classified outcome are projected.
 */
export async function attachTranscriptOperation(
  store: Store,
  args: Record<string, unknown>,
): Promise<{ readonly meetingId: string; readonly outcome: TranscriptImportOutcome }> {
  const meetingId = optionalString(args, "meetingId") ?? "";
  const text = optionalString(args, "text") ?? "";
  visibleMeeting(store.snapshot(), meetingId);
  const imported = await submitTranscript(transcriptService(store), {
    kind: "meeting",
    rawId: encodeURIComponent(meetingId),
    fields: { paste: text },
    file: null,
  });
  return { meetingId: imported.meeting.id, outcome: imported.outcome };
}
