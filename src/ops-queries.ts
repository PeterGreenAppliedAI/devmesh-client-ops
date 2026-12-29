/**
 * The pure query handlers behind the read-only search and task operations:
 * `searchRecords`, `listOpenTasks` and `listDueTasks`.
 *
 * Nothing here reads a store, the clock, a page or the activity journal: each
 * handler takes the one committed snapshot it was handed and its already
 * validated arguments, and returns a fresh plain JSON value. Selection is
 * delegated to the shared selectors — `selectWorkspaceSearch` for search,
 * `selectWorkspaceRecords` for the uncapped Tasks list and `selectDueTasks` for
 * the overdue and due-soon groups — so matching, ranking, archive visibility,
 * ordering and the 20-hit group cutoff stay the selectors' own behaviour, and
 * every record is projected through the shared projections in
 * `src/ops-records.ts`.
 */
import { selectDueTasks } from "./dashboard.ts";
import { taskInScope, type BoardScope } from "./kanban.ts";
import {
  searchHit,
  taskDetail,
  type OpsSearchFamily,
  type OpsSearchHit,
  type OpsTaskDetail,
} from "./ops-records.ts";
import { selectWorkspaceRecords } from "./workspace-lists.ts";
import { selectWorkspaceSearch, type WorkspaceSearchRecordHit } from "./workspace-search.ts";
import type { Snapshot, Task } from "./store.ts";

/** One search group: the selector's exact total and its bounded, ordered hits. */
export interface OpsSearchGroup {
  readonly total: number;
  readonly hits: readonly OpsSearchHit[];
}

/** What `search_records` returns: the six record groups, never passages. */
export interface OpsSearchResult {
  readonly clients: OpsSearchGroup;
  readonly engagements: OpsSearchGroup;
  readonly projects: OpsSearchGroup;
  readonly tasks: OpsSearchGroup;
  readonly items: OpsSearchGroup;
  readonly meetings: OpsSearchGroup;
}

/** The six record families a search response carries, in response order. */
const SEARCH_FAMILIES: readonly OpsSearchFamily[] = Object.freeze([
  "clients",
  "engagements",
  "projects",
  "tasks",
  "items",
  "meetings",
]);

/** The input the shared search selector receives: records only, no transcripts. */
interface RecordOnlySelectorInput {
  readonly clients: Snapshot["clients"];
  readonly engagements: Snapshot["engagements"];
  readonly projects: Snapshot["projects"];
  readonly tasks: Snapshot["tasks"];
  readonly items: Snapshot["items"];
  readonly meetings: Snapshot["meetings"];
}

/** Project one selector group: its exact total and its ordered hits, scoped. */
function searchGroup(
  snapshot: Snapshot,
  family: OpsSearchFamily,
  group: { readonly total: number; readonly hits: readonly WorkspaceSearchRecordHit[] },
): OpsSearchGroup {
  return {
    total: group.total,
    hits: group.hits.map((hit) => searchHit(snapshot, family, hit)),
  };
}

/**
 * Search the six record families of one snapshot for one query.
 *
 * The selector input is built explicitly from the record collections alone —
 * transcripts and the activity journal are not passed at all — so record search
 * never scans a passage, and the selector's literal, whitespace-normalised,
 * case-insensitive matching, primary-then-secondary field ranking, archive
 * visibility, exact totals, 20-hit group cutoff and blank-query empty groups
 * are kept exactly as the Search page shows them. Space is kept per record:
 * each hit id is resolved inside its own family of the supplied snapshot so a
 * task and a meeting with the same id never borrow each other's scope.
 */
export function searchRecords(snapshot: Snapshot, query: string): OpsSearchResult {
  const input: RecordOnlySelectorInput = {
    clients: snapshot.clients,
    engagements: snapshot.engagements,
    projects: snapshot.projects,
    tasks: snapshot.tasks,
    items: snapshot.items,
    meetings: snapshot.meetings,
  };
  const selected = selectWorkspaceSearch(input, query);
  return {
    clients: searchGroup(snapshot, "clients", selected.clients),
    engagements: searchGroup(snapshot, "engagements", selected.engagements),
    projects: searchGroup(snapshot, "projects", selected.projects),
    tasks: searchGroup(snapshot, "tasks", selected.tasks),
    items: searchGroup(snapshot, "items", selected.items),
    meetings: searchGroup(snapshot, "meetings", selected.meetings),
  };
}

/**
 * The optional filters both task operations share: each is an exact stored
 * value, and a missing or empty string leaves that dimension unrestricted.
 */
export interface TaskQueryFilters {
  readonly owner?: string;
  readonly clientId?: string;
  readonly engagementId?: string;
  readonly projectId?: string;
}

/** The `list_open_tasks` arguments: the shared filters plus an optional sort. */
export interface OpenTaskQuery extends TaskQueryFilters {
  readonly sort?: string;
}

/** The task statuses `list_open_tasks` retains as unfinished work. */
const OPEN_TASK_STATUSES: ReadonlySet<string> = new Set(["open", "in_progress", "waiting"]);

/** True when a supplied filter value restricts its dimension. */
function restricts(value: string | undefined): value is string {
  return value !== undefined && value !== "";
}

/**
 * The board scopes the supplied hierarchy ids name: each nonempty client,
 * engagement or project id becomes the corresponding scope, so membership is
 * decided by the one shared `taskInScope` test a board uses.
 */
function hierarchyScopes(filters: TaskQueryFilters): readonly BoardScope[] {
  const scopes: BoardScope[] = [];
  const clientId = filters.clientId;
  if (restricts(clientId)) scopes.push({ kind: "client", id: clientId });
  const engagementId = filters.engagementId;
  if (restricts(engagementId)) scopes.push({ kind: "engagement", id: engagementId });
  const projectId = filters.projectId;
  if (restricts(projectId)) scopes.push({ kind: "project", id: projectId });
  return scopes;
}

/**
 * The engagement and project restrictions handed on to the shared scope
 * helpers: the owner and client dimensions stay `selectDueTasks`' own, so they
 * are never re-read while a due group is narrowed.
 */
interface HierarchyScopeFilters {
  readonly engagementId?: string;
  readonly projectId?: string;
}

/**
 * Copy the engagement and project restrictions once into an explicit object so
 * the original filter object never reaches the narrowing helpers and its owner
 * and client getters are read only by selection.
 */
function hierarchyNarrowing(filters: HierarchyScopeFilters): HierarchyScopeFilters {
  return { engagementId: filters.engagementId, projectId: filters.projectId };
}

/**
 * Whether one task survives every supplied filter: the exact stored owner and
 * each nonempty hierarchy id, applied together through `taskInScope`. A
 * whitespace-only value is an exact nonempty value, matching what is stored.
 */
function taskMatchesFilters(task: Task, filters: TaskQueryFilters, scopes: readonly BoardScope[]): boolean {
  if (restricts(filters.owner) && task.owner !== filters.owner) return false;
  return scopes.every((scope) => taskInScope(task, scope));
}

/**
 * List the workspace's unfinished tasks for the supplied filters and ordering.
 *
 * Selection is the shared Tasks list selector with the caller's sort, so the
 * visible tasks, the default date ordering (earliest due date first, undated
 * last, ties by ascending id), the title and client orderings, the effective
 * archive exclusions and the absence of any cap are the selector's own; the
 * remaining `open`, `in_progress` and `waiting` records are then narrowed by
 * the exact combined filters, projected through `taskDetail` in the selector's
 * order and never reordered, date-filtered or truncated here.
 */
export function listOpenTasks(snapshot: Snapshot, args: OpenTaskQuery): { readonly tasks: readonly OpsTaskDetail[] } {
  const selected = selectWorkspaceRecords(snapshot, "tasks", args.sort);
  const scopes = hierarchyScopes(args);
  const tasks = selected
    .filter((task) => OPEN_TASK_STATUSES.has(task.status) && taskMatchesFilters(task, args, scopes))
    .map((task) => taskDetail(snapshot, task));
  return { tasks };
}

/** What `list_due_tasks` returns: the reference day and both due groups. */
export interface DueTaskResult {
  readonly today: string;
  readonly overdue: readonly OpsTaskDetail[];
  readonly dueSoon: readonly OpsTaskDetail[];
}

/**
 * List the tasks needing attention at one local reference day.
 *
 * `today` is the reference day the caller derived once from its clock. The
 * overdue and due-soon membership, calendar arithmetic, unfinished-status
 * selection, archive exclusions, exact owner and client matching and ordering
 * are `selectDueTasks`' own: the owner and client filters are handed to it
 * once, with empty strings for omission, and never reach the narrowing step.
 * Each returned group is then narrowed by the supplied engagement and project
 * scope ids through the same shared filter helper, kept in selection order and
 * projected through `taskDetail`.
 */
export function listDueTasks(
  snapshot: Snapshot,
  today: string,
  filters: TaskQueryFilters = {},
): DueTaskResult {
  const selected = selectDueTasks(snapshot, today, {
    owner: filters.owner ?? "",
    clientId: filters.clientId ?? "",
  });
  const narrowing = hierarchyNarrowing(filters);
  const scopes = hierarchyScopes(narrowing);
  const narrow = (tasks: readonly Task[]): readonly OpsTaskDetail[] =>
    tasks
      .filter((task) => taskMatchesFilters(task, narrowing, scopes))
      .map((task) => taskDetail(snapshot, task));
  return {
    today,
    overdue: narrow(selected.overdue),
    dueSoon: narrow(selected.dueSoon),
  };
}
