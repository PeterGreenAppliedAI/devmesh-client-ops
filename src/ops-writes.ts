/**
 * The three create operations of the loopback JSON endpoint: one asynchronous
 * handler per family that resolves the request's placement against a committed
 * snapshot and hands an explicit input to the running store's serialized
 * mutation, then projects the committed record it returns.
 *
 * Nothing here validates a record, allocates an identifier or writes a file:
 * placement resolution is `resolvePlacement` from `src/ops-placement.ts`, and
 * the parent chain, the nonblank title, the calendar date, the enum values, the
 * defaults and the transactional create event all stay inside the store's own
 * write queue. The handler's job is only to copy the permitted fields the
 * caller supplied — untrimmed, uncoerced and with omissions kept omitted — and
 * to pass the returned record and a fresh committed snapshot to the shared
 * detail projection in `src/ops-records.ts`.
 */
import type {
  ItemKind,
  ItemState,
  TaskPriority,
  TaskStatus,
} from "./model.ts";
import type { Store, TaskCreate, WorkItemCreate, MeetingCreate } from "./store.ts";
import { resolvePlacement, type Placement, type PlacementInput } from "./ops-placement.ts";
import {
  meetingDetail,
  taskDetail,
  workItemDetail,
  type OpsMeetingDetail,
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
