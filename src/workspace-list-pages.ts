/**
 * The three workspace collection lists served at the fixed, GET-only paths
 * `/tasks`, `/items` and `/meetings`.
 *
 * One renderer serves all three families. A request reads one snapshot and one
 * local reference day; visibility and ordering are delegated entirely to
 * `selectWorkspaceRecords`, so a list shows exactly the records the other
 * workspace views show, in the selector's own order. The client names a row
 * links are read from that same snapshot, and the shell's layout is built from
 * it too, so a response needs no second snapshot.
 *
 * Each page offers one primary action (the family's Add destination), the
 * family's empty sentence when it has nothing to show, or one semantic table in
 * a labelled, keyboard-scrollable region. Every row links its title to the
 * record's detail page and its client to the client's own page; every stored
 * value is escaped and each raw id is encoded once as one URL segment.
 */
import { isEffectivelyArchived, type ArchiveRecord, type ArchiveState } from "./archive.ts";
import { createStartHref, type CreateStartFamily } from "./create-start-pages.ts";
import { escapeHtml, renderPage, type Page } from "./html.ts";
import { layoutContextFor } from "./layout.ts";
import { localCalendarToday } from "./dashboard.ts";
import { dueLabel, enumLabel, readableDate, statusBadge } from "./ui-values.ts";
import { selectWorkspaceRecords } from "./workspace-lists.ts";
import type { Snapshot } from "./store.ts";
import { link } from "./work-pages.ts";

/** The three workspace collection families this module renders. */
export type WorkspaceListFamily = "tasks" | "items" | "meetings";

/** The sort a list shows when nothing valid was asked for. */
type WorkspaceSort = "title" | "client" | "date";

/** One family's fixed page title, path, Add action and empty sentence. */
interface FamilySpec {
  readonly path: string;
  readonly title: string;
  readonly add: CreateStartFamily;
  readonly addLabel: string;
  readonly empty: string;
  /** The fourth column's heading; work items have no date of their own. */
  readonly dateHeading: string;
  /** True when the family's dated ordering is the default and sorts descending. */
  readonly dateSortDescending: boolean;
  /** The ordering shown when the caller asks for nothing or for no usable sort. */
  readonly defaultSort: WorkspaceSort;
}

/** The fixed family table: one row per served list. */
const FAMILIES: Readonly<Record<WorkspaceListFamily, FamilySpec>> = Object.freeze({
  tasks: {
    path: "/tasks",
    title: "Tasks",
    add: "task",
    addLabel: "Add task",
    empty: "No tasks in this workspace yet.",
    dateHeading: "Due date",
    dateSortDescending: false,
    defaultSort: "date",
  },
  items: {
    path: "/items",
    title: "Work items",
    add: "work-item",
    addLabel: "Add work item",
    empty: "No work items in this workspace yet.",
    dateHeading: "Due date",
    dateSortDescending: false,
    defaultSort: "title",
  },
  meetings: {
    path: "/meetings",
    title: "Meetings",
    add: "meeting",
    addLabel: "Add meeting",
    empty: "No meetings in this workspace yet.",
    dateHeading: "Meeting date",
    dateSortDescending: true,
    defaultSort: "date",
  },
});

/**
 * The ordering the selector will actually use for a requested sort: Title and
 * Client always apply, a date sort applies to the dated families only, and
 * anything else falls back to the family's own default. The list's headers mark
 * this ordering, so the marked header and the row order never disagree.
 */
function effectiveSort(family: WorkspaceListFamily, sort: string | undefined): WorkspaceSort {
  if (sort === "title" || sort === "client") return sort;
  if (sort === "date" && family !== "items") return sort;
  return FAMILIES[family].defaultSort;
}

/** A column heading that is also a sort link, escaped. */
function sortableHeader(label: string, sort: WorkspaceSort, active: boolean, ascending: boolean): string {
  const arrow = active ? (ascending ? ' aria-sort="ascending"' : ' aria-sort="descending"') : "";
  return `<th scope="col"${arrow}>${link(`?sort=${sort}`, label)}</th>`;
}

/** A plain, escaped column heading: one the family cannot order by. */
function plainHeader(label: string): string {
  return `<th scope="col">${escapeHtml(label)}</th>`;
}

/**
 * A visible em dash with an accessible name, so assistive technology announces
 * why the cell holds no value while the cell visibly contains only the mark.
 */
function unavailable(reason: "Not set" | "Not applicable"): string {
  return `<span role="img" aria-label="${reason}">—</span>`;
}

/** A stored calendar day as a semantic `time`, both parts escaped. */
function time(day: string): string {
  return `<time datetime="${escapeHtml(day)}">${escapeHtml(readableDate(day))}</time>`;
}

/** The stored name of one client, or an empty string when the snapshot lacks it. */
function clientName(clientNames: ReadonlyMap<string, string>, clientId: string): string {
  return clientNames.get(clientId) ?? "";
}

/** One row's client cell: the client's own page, or the missing-value mark. */
function clientCell(
  clientNames: ReadonlyMap<string, string>,
  clientId: string,
): string {
  const name = clientName(clientNames, clientId);
  if (name === "") return unavailable("Not set");
  return link(`/clients/${encodeURIComponent(clientId)}`, name);
}

/** The attention badge a dated, unfinished task earns at the reference day. */
function attention(task: { readonly status: string; readonly dueDate?: string }, today: string): string {
  const label = dueLabel(task.status, task.dueDate, today);
  if (label === "Overdue") return statusBadge("overdue");
  if (label === "Due soon") return statusBadge("due_soon");
  return "";
}

/** One task row: title, status badge, owner, date with attention, client. */
function taskRow(
  task: Snapshot["tasks"][number],
  today: string,
  clientNames: ReadonlyMap<string, string>,
): string {
  const dueDate = task.dueDate ?? "";
  const dateCell =
    dueDate === ""
      ? unavailable("Not set")
      : `${time(dueDate)}${attention(task, today)}`;
  return [
    "<tr>",
    `<td>${link(`/tasks/${encodeURIComponent(task.id)}`, task.title)}</td>`,
    `<td>${statusBadge(task.status)}</td>`,
    `<td>${task.owner === "" ? unavailable("Not set") : escapeHtml(task.owner)}</td>`,
    `<td>${dateCell}</td>`,
    `<td>${clientCell(clientNames, task.clientId)}</td>`,
    "</tr>",
  ].join("");
}

/** One work item row: title with its kind beside it, state, two missing fields. */
function itemRow(
  item: Snapshot["items"][number],
  clientNames: ReadonlyMap<string, string>,
): string {
  return [
    "<tr>",
    `<td>${link(`/items/${encodeURIComponent(item.id)}`, item.title)} ${escapeHtml(enumLabel(item.kind))}</td>`,
    `<td>${statusBadge(item.state)}</td>`,
    `<td>${unavailable("Not applicable")}</td>`,
    `<td>${unavailable("Not applicable")}</td>`,
    `<td>${clientCell(clientNames, item.clientId)}</td>`,
    "</tr>",
  ].join("");
}

/** One meeting row: title, two inapplicable fields, its date, its client. */
function meetingRow(
  meeting: Snapshot["meetings"][number],
  clientNames: ReadonlyMap<string, string>,
): string {
  return [
    "<tr>",
    `<td>${link(`/meetings/${encodeURIComponent(meeting.id)}`, meeting.title)}</td>`,
    `<td>${unavailable("Not applicable")}</td>`,
    `<td>${unavailable("Not applicable")}</td>`,
    `<td>${time(meeting.date)}</td>`,
    `<td>${clientCell(clientNames, meeting.clientId)}</td>`,
    "</tr>",
  ].join("");
}

/**
 * The table for one family: five column headings, the Title and Client headings
 * linked to their sorts, the date heading linked for the two dated families,
 * `aria-sort` on the effective heading only, and one body row per record in
 * selector order. The region is labelled by the family's title and focusable,
 * so a keyboard user can scroll it horizontally to reach the last column.
 */
function tableBody(
  family: WorkspaceListFamily,
  records: readonly { readonly id: string }[],
  today: string,
  snapshot: Snapshot,
  sort: WorkspaceSort,
): string {
  const spec = FAMILIES[family];
  const clientNames = new Map<string, string>();
  for (const client of snapshot.clients) clientNames.set(client.id, client.name);
  const rows: string[] = [];
  for (const record of records) {
    if (family === "tasks") {
      rows.push(taskRow(record as Snapshot["tasks"][number], today, clientNames));
    } else if (family === "items") {
      rows.push(itemRow(record as Snapshot["items"][number], clientNames));
    } else {
      rows.push(meetingRow(record as Snapshot["meetings"][number], clientNames));
    }
  }
  const dateHeader =
    family === "items"
      ? plainHeader(spec.dateHeading)
      : sortableHeader(
          spec.dateHeading,
          "date",
          sort === "date",
          !spec.dateSortDescending,
        );
  return [
    `<div class="table-scroll" role="region" aria-label="${escapeHtml(spec.title)}" tabindex="0">`,
    "<table>",
    "<thead><tr>",
    sortableHeader("Title", "title", sort === "title", true),
    plainHeader("Status"),
    plainHeader("Owner"),
    dateHeader,
    sortableHeader("Client", "client", sort === "client", true),
    "</tr></thead>",
    "<tbody>",
    ...rows,
    "</tbody>",
    "</table>",
    "</div>",
  ].join("\n");
}

/**
 * Render one workspace collection list from one snapshot, the request's
 * injected clock and its optional decoded query. The first `sort` value is read
 * once and handed to the selector, so a repeated parameter reads like a browser
 * form; an absent, empty or unsupported value leaves the family's own default
 * ordering in place. The layout is built from the same snapshot at the list's
 * own path, so the shell supplies the single h1 and this body starts with the
 * one primary action.
 */
export function renderWorkspaceListPage(
  family: WorkspaceListFamily,
  snapshot: Snapshot,
  now: Date,
  query?: URLSearchParams,
): Page {
  const spec = FAMILIES[family];
  const requested = query?.get("sort") ?? undefined;
  const sort = effectiveSort(family, requested);
  const today = localCalendarToday(now);
  const records = selectWorkspaceRecords(snapshot, family, requested);
  const addHref = createStartHref(spec.add);
  const body = [
    `<p class="primary-action"><a class="action-primary" href="${escapeHtml(addHref)}">${escapeHtml(spec.addLabel)}</a></p>`,
    records.length === 0
      ? `<p>${escapeHtml(spec.empty)}</p>`
      : tableBody(family, records, today, snapshot, sort),
  ].join("\n");
  return renderPage(spec.title, body, layoutContextFor(spec.path, snapshot));
}

/** The path one family's list is served at; used by the route table. */
export function workspaceListPath(family: WorkspaceListFamily): string {
  return FAMILIES[family].path;
}

/**
 * True when a record is visible under the effective archive rules, so a caller
 * outside this module can ask the same question the selector asks without
 * rebuilding the ancestor walk. The record must carry the links archive
 * resolution needs; a meeting has no flag of its own and inherits visibility
 * from its parents.
 */
export function visibleInWorkspace(state: ArchiveState, record: ArchiveRecord): boolean {
  return !isEffectivelyArchived(state, record);
}
