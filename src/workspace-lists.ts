/**
 * The workspace collection selector (UI-9): the one pure place that decides
 * which records the three workspace lists show and in what order.
 *
 * A call filters the requested snapshot family with the effective archive
 * rules and sorts a fresh array of the original records, so record identity is
 * preserved, the snapshot is never mutated or cached, and no list is capped.
 * The module reads only the selected family and the hierarchy it resolves
 * against; it touches no transcript bytes, files, activity or rendering.
 */
import { isEffectivelyArchived } from "./archive.ts";
import type { Snapshot } from "./store.ts";

/** The three workspace list families this selector orders. */
type WorkspaceFamily = "tasks" | "items" | "meetings";

/** The sorts a caller may ask for; anything else falls back to the default. */
type WorkspaceSort = "title" | "client" | "date";

/** The fields every selected record carries, whatever its family. */
interface SortableRecord {
  readonly id: string;
  readonly title: string;
  readonly clientId: string;
  readonly dueDate?: string;
  readonly date?: string;
}

/**
 * The ordering each family shows when the caller asks for nothing, or for a
 * sort the family does not have: tasks and meetings are dated lists, work items
 * are titled ones.
 */
const FAMILY_DEFAULTS: Record<WorkspaceFamily, WorkspaceSort> = {
  tasks: "date",
  items: "title",
  meetings: "date",
};

/** Compare two stored strings by ascending code units, independent of locale. */
function compareStrings(a: string, b: string): number {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

/** Title then id, both ascending: the titled ordering and its tie-breaker. */
function byTitleThenId(a: SortableRecord, b: SortableRecord): number {
  return compareStrings(a.title, b.title) || compareStrings(a.id, b.id);
}

/**
 * The client's stored name first, then title, then id: a client ordering reads
 * the hierarchy once per call, never a field copied onto the record.
 */
function byClientThenTitleThenId(
  a: SortableRecord,
  b: SortableRecord,
  clientNames: ReadonlyMap<string, string>,
): number {
  return (
    compareStrings(clientNames.get(a.clientId) ?? "", clientNames.get(b.clientId) ?? "") ||
    byTitleThenId(a, b)
  );
}

/** Earliest due date first, undated records last, ties by ascending id. */
function byDueDateThenId(a: SortableRecord, b: SortableRecord): number {
  if (a.dueDate === undefined) {
    return b.dueDate === undefined ? compareStrings(a.id, b.id) : 1;
  }
  if (b.dueDate === undefined) return -1;
  return compareStrings(a.dueDate, b.dueDate) || compareStrings(a.id, b.id);
}

/** Latest meeting date first, ties by descending id, matching the histories. */
function byDateThenIdDescending(a: SortableRecord, b: SortableRecord): number {
  return compareStrings(b.date ?? "", a.date ?? "") || compareStrings(b.id, a.id);
}

/** The family's own default when the requested sort is absent or unsupported. */
function resolveSort(family: WorkspaceFamily, sort: string | undefined): WorkspaceSort {
  if (sort === "title" || sort === "client") return sort;
  if (sort === "date" && family !== "items") return sort;
  return FAMILY_DEFAULTS[family];
}

/** One call-local map from client id to stored name, built only for `client`. */
function clientNamesOf(snapshot: Snapshot): ReadonlyMap<string, string> {
  const names = new Map<string, string>();
  for (const client of snapshot.clients) names.set(client.id, client.name);
  return names;
}

/**
 * The records of one workspace list, in display order: every visible record of
 * the requested family exactly once, as a fresh array of the original records.
 * Eligibility follows `src/archive.ts` (a record's own flag or any current
 * archived ancestor, which also hides meetings that carry no flag of their
 * own), so projectless records, done tasks and closed items stay in the list
 * when their own chain is visible. The result is never capped: it is the whole
 * snapshot family, not a page of it.
 */
export function selectWorkspaceRecords<F extends WorkspaceFamily>(
  snapshot: Snapshot,
  family: F,
  sort?: string,
): Snapshot[F] {
  const records: readonly SortableRecord[] = snapshot[family];
  const visible = records.filter((record) => !isEffectivelyArchived(snapshot, record));
  const ordering = resolveSort(family, sort);
  const clientNames = ordering === "client" ? clientNamesOf(snapshot) : undefined;
  visible.sort((a, b) => {
    if (ordering === "client") return byClientThenTitleThenId(a, b, clientNames!);
    if (ordering === "title") return byTitleThenId(a, b);
    if (family === "meetings") return byDateThenIdDescending(a, b);
    return byDueDateThenId(a, b);
  });
  // The records are the snapshot's own records, unchanged; the cast only
  // widens each family to the shared sortable shape and back again.
  return visible as unknown as Snapshot[F];
}
