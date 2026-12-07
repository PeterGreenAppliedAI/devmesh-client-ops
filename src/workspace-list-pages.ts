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
import { createStartHref, type CreateStartFamily } from "./create-start-pages.ts";
import { escapeHtml, primaryAddLink, renderPage, type Page } from "./html.ts";
import { layoutContextFor } from "./layout.ts";
import { localCalendarToday } from "./dashboard.ts";
import { dueLabel, enumLabel, readableDate, statusBadge } from "./ui-values.ts";
import { selectWorkspaceRecords } from "./workspace-lists.ts";
import type { Snapshot } from "./store.ts";
import { link, titleLink } from "./work-pages.ts";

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
  },
  items: {
    path: "/items",
    title: "Work items",
    add: "work-item",
    addLabel: "Add work item",
    empty: "No work items in this workspace yet.",
    dateHeading: "Due date",
    dateSortDescending: false,
  },
  meetings: {
    path: "/meetings",
    title: "Meetings",
    add: "meeting",
    addLabel: "Add meeting",
    empty: "No meetings in this workspace yet.",
    dateHeading: "Meeting date",
    dateSortDescending: true,
  },
});

/** One ordering a family's table actually offers: its key and its direction. */
interface SortLink {
  readonly sort: WorkspaceSort;
  readonly ascending: boolean;
}

/**
 * The sort links one family's table renders, in column order: Title and Client
 * always, plus the date column for the two families that have one.
 */
function sortLinks(family: WorkspaceListFamily): SortLink[] {
  const links: SortLink[] = [{ sort: "title", ascending: true }];
  if (family !== "items") links.push({ sort: "date", ascending: !FAMILIES[family].dateSortDescending });
  links.push({ sort: "client", ascending: true });
  return links;
}

/**
 * The header the table marks as sorted: the rendered sort link whose key the
 * caller asked for, else the family's sortable date header when it renders one,
 * else Title. Reading the links the table itself emits, and falling back in the
 * same order `selectWorkspaceRecords` falls back, keeps the marked header and
 * the row order from ever disagreeing without a second resolver.
 */
function activeSort(family: WorkspaceListFamily, requested: string | undefined): SortLink {
  const links = sortLinks(family);
  return links.find((one) => one.sort === requested) ?? links.find((one) => one.sort === "date") ?? links[0];
}

/** A column heading that is also a sort link, escaped, marked when active. */
function sortableHeader(label: string, sort: SortLink, active: SortLink, hook = "", role = ""): string {
  const arrow =
    sort.sort === active.sort ? (sort.ascending ? ' aria-sort="ascending"' : ' aria-sort="descending"') : "";
  const cls = hook === "" ? "" : ` class="${hook}"`;
  const roleAttr = role === "" ? "" : ` role="${role}"`;
  return `<th scope="col"${roleAttr}${arrow}${cls}>${titleLink(`?sort=${sort.sort}`, label)}</th>`;
}

/**
 * A plain, escaped column heading: one the family cannot order by. A `hook`
 * names the column for the phone layout, where the Tasks table's own phone
 * query, not this markup, visually hides the Status and Owner headings while
 * keeping them in the accessibility tree.
 */
function plainHeader(label: string, hook = ""): string {
  const cls = hook === "" ? "" : ` class="${hook}"`;
  return `<th scope="col"${cls}>${escapeHtml(label)}</th>`;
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
  return titleLink(`/clients/${encodeURIComponent(clientId)}`, name);
}

/** The attention badge a dated, unfinished task earns at the reference day. */
function attention(task: { readonly status: string; readonly dueDate?: string }, today: string): string {
  const label = dueLabel(task.status, task.dueDate, today);
  if (label === "Overdue") return statusBadge("overdue");
  if (label === "Due soon") return statusBadge("due_soon");
  return "";
}

/**
 * A visible, `aria-hidden` phone label for one field: real HTML text that the
 * phone layout shows above the value, and that assistive technology ignores
 * because the column header already names the field at both widths. The label
 * carries the words a person reads, so a reader pairs the value marked with
 * the same words in the cell beside it.
 */
function phoneLabel(label: string): string {
  return `<span class="phone-label" aria-hidden="true" data-field="${escapeHtml(label)}">${escapeHtml(label)}</span>`;
}

/** One marked field value, so a reader pairs it with the label beside it. */
function fieldValue(label: string, value: string): string {
  return `<span data-field-value="${escapeHtml(label)}">${value}</span>`;
}

/**
 * One task row: title, status badge, owner, date with attention, client. Each
 * cell carries a layout hook and, for the three fields whose header cannot be
 * read beside a stacked value, a phone label; every stored value stays in its
 * own cell, in the desktop column order Title, Status, Owner, Due date, Client.
 */
function taskRow(
  task: Snapshot["tasks"][number],
  today: string,
  clientNames: ReadonlyMap<string, string>,
): string {
  const dueDate = task.dueDate ?? "";
  const dateCell = dueDate === "" ? unavailable("Not set") : `${time(dueDate)} ${attention(task, today)}`;
  return [
    `<tr role="row" data-row data-record-id="${escapeHtml(task.id)}">`,
    `<td role="cell" class="cell cell-title">${fieldValue("Title", titleLink(`/tasks/${encodeURIComponent(task.id)}`, task.title))}</td>`,
    `<td role="cell" class="cell cell-status">${fieldValue("Status", statusBadge(task.status))}</td>`,
    `<td role="cell" class="cell cell-owner">${phoneLabel("Owner")}${fieldValue("Owner", task.owner === "" ? unavailable("Not set") : escapeHtml(task.owner))}</td>`,
    `<td role="cell" class="cell cell-due">${phoneLabel("Due date")}${fieldValue("Due date", dateCell)}</td>`,
    `<td role="cell" class="cell cell-client">${phoneLabel("Client")}${fieldValue("Client", clientCell(clientNames, task.clientId))}</td>`,
    "</tr>",
  ].join("");
}

/** One work item row: title with its kind beside it, state, two missing fields. */
function itemRow(
  item: Snapshot["items"][number],
  clientNames: ReadonlyMap<string, string>,
): string {
  return [
    `<tr data-row data-record-id="${escapeHtml(item.id)}">`,
    `<td>${fieldValue("Title", `${titleLink(`/items/${encodeURIComponent(item.id)}`, item.title)} ${escapeHtml(enumLabel(item.kind))}`)}</td>`,
    `<td>${fieldValue("Status", statusBadge(item.state))}</td>`,
    `<td>${fieldValue("Owner", unavailable("Not applicable"))}</td>`,
    `<td>${fieldValue("Due date", unavailable("Not applicable"))}</td>`,
    `<td>${fieldValue("Client", clientCell(clientNames, item.clientId))}</td>`,
    "</tr>",
  ].join("");
}

/** One meeting row: title, two inapplicable fields, its date, its client. */
function meetingRow(
  meeting: Snapshot["meetings"][number],
  clientNames: ReadonlyMap<string, string>,
): string {
  return [
    `<tr data-row data-record-id="${escapeHtml(meeting.id)}">`,
    `<td>${fieldValue("Title", titleLink(`/meetings/${encodeURIComponent(meeting.id)}`, meeting.title))}</td>`,
    `<td>${fieldValue("Status", unavailable("Not applicable"))}</td>`,
    `<td>${fieldValue("Owner", unavailable("Not applicable"))}</td>`,
    `<td>${fieldValue("Due date", time(meeting.date))}</td>`,
    `<td>${fieldValue("Client", clientCell(clientNames, meeting.clientId))}</td>`,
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
  active: SortLink,
): string {
  const spec = FAMILIES[family];
  const phone = family === "tasks";
  const links = sortLinks(family);
  const linkFor = (key: WorkspaceSort): SortLink | undefined => links.find((one) => one.sort === key);
  const headerFor = (label: string, sort: SortLink | undefined, hook = ""): string =>
    sort === undefined ? plainHeader(label, hook) : sortableHeader(label, sort, active, hook, phone ? "columnheader" : "");
  // Only the Tasks table reflows to a phone grid, so only it needs the role
  // attributes that survive the CSS display overrides; the other two families
  // keep their untouched native table markup.
  const header = phone
    ? '<th scope="col" role="columnheader" class="col col-status">Status</th>'
    : plainHeader("Status");
  const roleOf = (name: string): string => (phone ? ` role="${name}"` : "");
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
  return [
    '<div class="collection-table">',
    `<div class="table-scroll" role="region" aria-label="${escapeHtml(spec.title)}" tabindex="0" data-collection="${escapeHtml(family)}">`,
    phone ? '<table class="tasks-table" role="table">' : "<table>",
    `<thead${roleOf("rowgroup")}><tr${roleOf("row")}>`,
    headerFor("Title", linkFor("title"), phone ? "col col-title" : ""),
    header,
    phone ? '<th scope="col" role="columnheader" class="col col-owner">Owner</th>' : plainHeader("Owner"),
    headerFor(spec.dateHeading, linkFor("date"), phone ? "col col-due" : ""),
    headerFor("Client", linkFor("client"), phone ? "col col-client" : ""),
    "</tr></thead>",
    `<tbody${roleOf("rowgroup")}>`,
    ...rows,
    "</tbody>",
    "</table>",
    "</div>",
    "</div>",
  ].join("\n");
}

/**
 * The page introduction: the shell's one heading beside the family's principal
 * creation action. The action is composed once here and placed in the
 * introduction rather than inside a table's scroll region, so it stays visible
 * for an empty collection and is never scrolled away with the last column.
 */
function collectionIntro(h1Html: string, action: string): string {
  return [
    '<div class="collection-intro">',
    `<div class="collection-intro-text">${h1Html}</div>`,
    action,
    "</div>",
  ].join("\n");
}

/**
 * Render one workspace collection list from one snapshot, the request's
 * injected clock and its optional decoded query. The first `sort` value is read
 * once and handed to the selector, so a repeated parameter reads like a browser
 * form; an absent, empty or unsupported value leaves the family's own default
 * ordering in place. The layout is built from the same snapshot at the list's
 * own path, and the shell's one heading is paired with the family's filled Add
 * action through the layout's heading hook, so the page opens on its title and
 * its principal creation control.
 */
export function renderWorkspaceListPage(
  family: WorkspaceListFamily,
  snapshot: Snapshot,
  now: Date,
  query?: URLSearchParams,
): Page {
  const spec = FAMILIES[family];
  const requested = query?.get("sort") ?? undefined;
  const active = activeSort(family, requested);
  const today = localCalendarToday(now);
  const records = selectWorkspaceRecords(snapshot, family, requested);
  const addHref = createStartHref(spec.add);
  const action = `<div class="collection-action" data-collection-action="${escapeHtml(family)}">${primaryAddLink(
    addHref,
    spec.addLabel,
  )}</div>`;
  const body = [
    records.length === 0
      ? `<p data-collection-empty="${escapeHtml(family)}">${escapeHtml(spec.empty)}</p>`
      : tableBody(family, records, today, snapshot, active),
  ].join("\n");
  return renderPage(spec.title, body, {
    ...layoutContextFor(spec.path, snapshot),
    renderHeading: (h1Html: string) => collectionIntro(h1Html, action),
  });
}
