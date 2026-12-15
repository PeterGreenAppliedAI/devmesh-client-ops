/**
 * The reusable collection content of the three workspace lists served at
 * `/tasks`, `/items` and `/meetings`: one family table, one sort-header
 * renderer, one row renderer per family and the table-or-empty body.
 *
 * It is split out of `src/workspace-list-pages.ts` so the workspace Tasks
 * document (which composes the same task table with the board) can render the
 * content without importing the list page back, which would be a cycle. The
 * list page and the Tasks document both call `renderWorkspaceCollectionContent`
 * with their own introduction, action and output, so Work items and Meetings
 * keep exactly the page they had.
 *
 * Visibility and ordering are delegated entirely to `selectWorkspaceRecords`,
 * so a table shows exactly the records the other workspace views show, in the
 * selector's own order. The client names a row links are read from the same
 * snapshot. Every stored value is escaped and each raw id is encoded once as one
 * URL segment.
 */
import { createStartHref, type CreateStartFamily } from "./create-start-pages.ts";
import { escapeHtml, link, primaryAddLink, richLink, uiLink } from "./html.ts";
import { initialsOf } from "./dashboard.ts";
import { icon } from "./ui-icons.ts";
import { titleLink } from "./work-pages.ts";
import { enumLabel, readableDate, statusBadge, taskAttentionBadge } from "./ui-values.ts";
import { selectWorkspaceRecords } from "./workspace-lists.ts";
import { meetingLabels } from "./meeting-labels.ts";
import { collisionIds, numberedLabel } from "./record-labels.ts";
import { visibleRecords } from "./archive-pages.ts";
import type { Snapshot } from "./store.ts";

/** The three workspace collection families this module renders. */
export type WorkspaceListFamily = "tasks" | "items" | "meetings";

/** The sort a list shows when nothing valid was asked for. */
export type WorkspaceSort = "title" | "client" | "date";

/** One family's fixed page title, path, Add action and empty sentence. */
export interface FamilySpec {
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
export const FAMILIES: Readonly<Record<WorkspaceListFamily, FamilySpec>> = Object.freeze({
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
export interface SortLink {
  readonly sort: WorkspaceSort;
  readonly ascending: boolean;
}

/**
 * The sort links one family's table renders, in column order: Title and Client
 * always, plus the date column for the two families that have one.
 */
export function sortLinks(family: WorkspaceListFamily): SortLink[] {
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
export function activeSort(family: WorkspaceListFamily, requested: string | undefined): SortLink {
  const links = sortLinks(family);
  return links.find((one) => one.sort === requested) ?? links.find((one) => one.sort === "date") ?? links[0];
}

/**
 * The absolute destination of one column's sort: the family's own path with the
 * sort key, so a sorted list is reachable from anywhere — including from the
 * board entry, whose list panel links the same absolute `/tasks?sort=…` paths.
 */
export function sortHref(family: WorkspaceListFamily, sort: WorkspaceSort): string {
  return `${FAMILIES[family].path}?sort=${sort}`;
}

/** The decorative sort indicator a sortable heading carries. */
function sortIndicator(): string {
  return `<svg class="ico sort-indicator" viewBox="0 0 24 24" aria-hidden="true" focusable="false"><path d="m8 10 4-4 4 4m-8 4 4 4 4-4"/></svg>`;
}

/** A column heading that is also a sort link, escaped, marked when active. */
function sortableHeader(
  family: WorkspaceListFamily,
  label: string,
  sort: SortLink,
  active: SortLink,
  hook = "",
  role = "",
): string {
  const arrow =
    sort.sort === active.sort ? (sort.ascending ? ' aria-sort="ascending"' : ' aria-sort="descending"') : "";
  const cls = hook === "" ? "" : ` class="${hook}"`;
  const roleAttr = role === "" ? "" : ` role="${role}"`;
  // The Tasks phone presentation words the effective direction beside the
  // active anchor. The words are phone-only and `aria-hidden`, because the
  // column header already announces the same direction through its `aria-sort`.
  const direction =
    family === "tasks" && sort.sort === active.sort
      ? `<span class="sort-direction" aria-hidden="true" data-sort-direction="${sort.ascending ? "ascending" : "descending"}">${sort.ascending ? "ascending" : "descending"}</span>`
      : "";
  return `<th scope="col"${roleAttr}${arrow}${cls}>${richLink(sortHref(family, sort.sort), "ui-link", `${escapeHtml(label)}${sortIndicator()}`)}${direction}</th>`;
}

/**
 * A plain, escaped column heading: one the family cannot order by. A `hook`
 * names the column for the phone layout, where the Tasks table's own phone
 * query, not this markup, visually hides the Status and Owner headings while
 * keeping them in the accessibility tree.
 */
function plainHeader(label: string, hook = "", role = ""): string {
  const cls = hook === "" ? "" : ` class="${hook}"`;
  const roleAttr = role === "" ? "" : ` role="${role}"`;
  return `<th scope="col"${roleAttr}${cls}>${escapeHtml(label)}</th>`;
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

/**
 * One row's client cell: the client's own page, or the missing-value mark. The
 * caller owns the link's decoration decision — the Tasks table opts its client
 * reference into the ordinary underlined prose link, while Items and Meetings
 * keep the structural title treatment they have always had.
 */
function clientCell(
  clientNames: ReadonlyMap<string, string>,
  clientId: string,
  render: (path: string, label: string) => string = titleLink,
): string {
  const name = clientName(clientNames, clientId);
  if (name === "") return unavailable("Not set");
  return render(`/clients/${encodeURIComponent(clientId)}`, name);
}

/**
 * A visible, `aria-hidden` phone label for one field: real HTML text that the
 * phone layout shows above the value, and that assistive technology ignores
 * because the column header already names the field at both widths.
 */
function phoneLabel(label: string): string {
  return `<span class="phone-label" aria-hidden="true" data-field="${escapeHtml(label)}">${escapeHtml(label)}</span>`;
}

/** One marked field value, so a reader pairs it with the label beside it. */
function fieldValue(label: string, value: string): string {
  return `<span data-field-value="${escapeHtml(label)}">${value}</span>`;
}

/**
 * One task row: the task glyph and linked title, status badge, owner with a
 * decorative initials avatar, date with the shared deadline badge, client. The
 * desktop column order stays Title, Status, Owner, Due date, Client.
 */
function taskRow(
  task: Snapshot["tasks"][number],
  today: string,
  clientNames: ReadonlyMap<string, string>,
): string {
  const dueDate = task.dueDate ?? "";
  const attention = dueDate === "" ? "" : taskAttentionBadge(task.status, dueDate, today);
  const dateCell = dueDate === "" ? unavailable("Not set") : `${time(dueDate)}${attention === "" ? "" : ` ${attention}`}`;
  const owner =
    task.owner === ""
      ? unavailable("Not set")
      : `<span class="person"><b class="avatar" aria-hidden="true">${escapeHtml(initialsOf(task.owner))}</b>${escapeHtml(task.owner)}</span>`;
  return [
    `<tr role="row" data-row data-record-id="${escapeHtml(task.id)}">`,
    `<td role="cell" class="cell cell-title">${fieldValue("Title", `<span class="task-glyph" aria-hidden="true">${icon("tasks")}</span>${uiLink(`/tasks/${encodeURIComponent(task.id)}`, task.title)}`)}</td>`,
    `<td role="cell" class="cell cell-status">${fieldValue("Status", statusBadge(task.status))}</td>`,
    `<td role="cell" class="cell cell-owner">${phoneLabel("Owner")}${fieldValue("Owner", owner)}</td>`,
    `<td role="cell" class="cell cell-due">${phoneLabel("Due date")}${fieldValue("Due date", dateCell)}</td>`,
    `<td role="cell" class="cell cell-client">${phoneLabel("Client")}${fieldValue("Client", clientCell(clientNames, task.clientId, link))}</td>`,
    "</tr>",
  ].join("");
}

/**
 * One work item row: the linked title alone in its Title cell, then the item's
 * kind as its own marked block beneath the link, then state, the two missing
 * fields and the client, each paired with the label a phone shows beside it.
 */
function itemRow(item: Snapshot["items"][number], clientNames: ReadonlyMap<string, string>): string {
  return [
    `<tr role="row" data-row data-record-id="${escapeHtml(item.id)}">`,
    `<td role="cell" class="cell cell-title">${fieldValue("Title", titleLink(`/items/${encodeURIComponent(item.id)}`, item.title))}<span class="item-kind" data-item-kind>${escapeHtml(enumLabel(item.kind))}</span></td>`,
    `<td role="cell" class="cell cell-status">${phoneLabel("Status")}${fieldValue("Status", statusBadge(item.state))}</td>`,
    `<td role="cell" class="cell cell-owner">${phoneLabel("Owner")}${fieldValue("Owner", unavailable("Not applicable"))}</td>`,
    `<td role="cell" class="cell cell-due">${phoneLabel("Due date")}${fieldValue("Due date", unavailable("Not applicable"))}</td>`,
    `<td role="cell" class="cell cell-client">${phoneLabel("Client")}${fieldValue("Client", clientCell(clientNames, item.clientId))}</td>`,
    "</tr>",
  ].join("");
}

/**
 * One meeting row: the linked title, two inapplicable fields, its date under the
 * `Meeting date` label and its client, each paired with its phone label.
 */
function meetingRow(
  meeting: Snapshot["meetings"][number],
  clientNames: ReadonlyMap<string, string>,
  clientLabels: ReadonlyMap<string, string>,
  meetingTitles: ReadonlyMap<string, string>,
): string {
  return [
    `<tr role="row" data-row data-record-id="${escapeHtml(meeting.id)}">`,
    `<td role="cell" class="cell cell-title">${fieldValue("Title", titleLink(`/meetings/${encodeURIComponent(meeting.id)}`, meetingTitles.get(meeting.id) ?? meeting.title))}</td>`,
    `<td role="cell" class="cell cell-status">${phoneLabel("Status")}${fieldValue("Status", unavailable("Not applicable"))}</td>`,
    `<td role="cell" class="cell cell-owner">${phoneLabel("Owner")}${fieldValue("Owner", unavailable("Not applicable"))}</td>`,
    `<td role="cell" class="cell cell-due">${phoneLabel("Meeting date")}${fieldValue("Meeting date", time(meeting.date))}</td>`,
    `<td role="cell" class="cell cell-client">${phoneLabel("Client")}${fieldValue("Client", clientCell(clientLabels, meeting.clientId))}</td>`,
    "</tr>",
  ].join("");
}

/**
 * The table for one family: five column headings, Title, the dated heading and
 * Client linked to their absolute sorts, `aria-sort` on the effective heading
 * only, and one body row per record in selector order. The region is labelled
 * by the family's title and focusable, so a keyboard user can scroll it
 * horizontally to reach the last column.
 *
 * The Tasks table keeps its own phone presentation. Work items and Meetings
 * share the `collection-grid` hook: the same five associated headings in cell
 * order, a wrapping sort group named `Sort by` for the headers' own links, and
 * a body row per record whose fields each pair a phone label with its value.
 */
function tableBody(
  family: WorkspaceListFamily,
  records: readonly { readonly id: string }[],
  today: string,
  snapshot: Snapshot,
  active: SortLink,
): string {
  const spec = FAMILIES[family];
  const grid = family !== "tasks";
  const links = sortLinks(family);
  const linkFor = (key: WorkspaceSort): SortLink | undefined => links.find((one) => one.sort === key);
  const headerFor = (label: string, sort: SortLink | undefined, hook = ""): string =>
    sort === undefined ? plainHeader(label, hook, "columnheader") : sortableHeader(family, label, sort, active, hook, "columnheader");
  // A heading a family cannot order by is shown in words on a desktop and
  // visually hidden -- but kept in the accessibility tree -- on a phone, where
  // the row's own label beside each value names the field instead. Only the two
  // plain collections carry the extra hook; the Tasks table keeps its own.
  const plainHook = grid ? " col-plain" : "";
  const header = plainHeader("Status", `col col-status${plainHook}`, "columnheader");
  const ownerHook = `col col-owner${plainHook}`;
  const dateHook = linkFor("date") === undefined ? `col col-due${plainHook}` : "col col-due";
  const clientNames = new Map<string, string>();
  for (const client of snapshot.clients) clientNames.set(client.id, client.name);
  // The Meetings table reads the same collision rule the client directory and
  // the shared shortcuts use, so a duplicate active client is qualified in its
  // Client cell. Tasks and Work items keep the plain stored client name.
  const clientLabels = new Map<string, string>();
  if (family === "meetings") {
    const visibleClients = visibleRecords(snapshot, snapshot.clients);
    const clientCollisions = collisionIds(visibleClients);
    for (const client of snapshot.clients) {
      clientLabels.set(
        client.id,
        clientCollisions.has(client.id) ? numberedLabel("Client", client.id, client.name) : client.name,
      );
    }
  }
  const meetingTitles = new Map<string, string>();
  if (family === "meetings") {
    const labels = meetingLabels(records as readonly Snapshot["meetings"][number][], snapshot);
    for (const [id, label] of labels) meetingTitles.set(id, label);
  }
  const rows: string[] = [];
  for (const record of records) {
    if (family === "tasks") {
      rows.push(taskRow(record as Snapshot["tasks"][number], today, clientNames));
    } else if (family === "items") {
      rows.push(itemRow(record as Snapshot["items"][number], clientNames));
    } else {
      rows.push(
        meetingRow(record as Snapshot["meetings"][number], clientNames, clientLabels, meetingTitles),
      );
    }
  }
  return [
    '<div class="collection-table">',
    // The sort group's own label above the controls: a phone-only visible strip
    // on the Tasks table, and the labelled group Work items and Meetings use at
    // both widths.
    family === "tasks" ? '<p class="tasks-sort-label" data-sort-label>Sort by</p>' : '<p class="collection-sort-label" data-sort-label>Sort by</p>',
    `<div class="table-scroll" role="region" aria-label="${escapeHtml(spec.title)}" tabindex="0" data-collection="${escapeHtml(family)}">`,
    family === "tasks" ? '<table class="tasks-table" role="table">' : '<table class="collection-grid" role="table">',
    `<thead role="rowgroup"><tr role="row" aria-label="Sort by">`,
    headerFor("Title", linkFor("title"), "col col-title"),
    header,
    plainHeader("Owner", ownerHook, "columnheader"),
    headerFor(spec.dateHeading, linkFor("date"), dateHook),
    headerFor("Client", linkFor("client"), "col col-client"),
    "</tr></thead>",
    '<tbody role="rowgroup">',
    ...rows,
    "</tbody>",
    "</table>",
    "</div>",
    "</div>",
  ].join("\n");
}

/** One family's rendered content: its table or empty sentence, and its action. */
export interface CollectionContent {
  /** The table, or the family's empty sentence when it has nothing to show. */
  readonly body: string;
  /** The family's own filled principal creation action, with its collection hook. */
  readonly action: string;
  /** The heading the table marks as sorted. */
  readonly active: SortLink;
  /** The records the table draws, in the selector's order. */
  readonly records: readonly { readonly id: string }[];
}

/**
 * Render one family's content from one snapshot and the request's reference day
 * and optional decoded query. The first `sort` value is read once and handed to
 * the selector, so a repeated parameter reads like a browser form; an absent,
 * empty or unsupported value leaves the family's own default ordering in place.
 */
export function renderWorkspaceCollectionContent(
  family: WorkspaceListFamily,
  snapshot: Snapshot,
  today: string,
  query?: URLSearchParams,
): CollectionContent {
  const spec = FAMILIES[family];
  const requested = query?.get("sort") ?? undefined;
  const active = activeSort(family, requested);
  const records = selectWorkspaceRecords(snapshot, family, requested);
  const addHref = createStartHref(spec.add);
  const action = `<div class="collection-action" data-collection-action="${escapeHtml(family)}">${primaryAddLink(
    addHref,
    spec.addLabel,
  )}</div>`;
  const body =
    records.length === 0
      ? `<p data-collection-empty="${escapeHtml(family)}">${escapeHtml(spec.empty)}</p>`
      : tableBody(family, records, today, snapshot, active);
  return { body, action, active, records };
}

/**
 * The page introduction: the shell's one heading beside the family's principal
 * creation action. The action is composed once and placed in the introduction
 * rather than inside a table's scroll region, so it stays visible for an empty
 * collection and is never scrolled away with the last column.
 */
export function collectionIntro(h1Html: string, action: string): string {
  return [
    '<div class="collection-intro">',
    `<div class="collection-intro-text">${h1Html}</div>`,
    action,
    "</div>",
  ].join("\n");
}
