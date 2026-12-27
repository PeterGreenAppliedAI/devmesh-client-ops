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
import { dataAttr, escapeHtml, link, primaryAddLink, richLink, uiLink } from "./html.ts";
import { initialsOf, isCalendarDate } from "./dashboard.ts";
import { icon, taskGlyph } from "./ui-icons.ts";
import { titleLink } from "./work-pages.ts";
import { enumLabel, readableDate, statusBadge, taskAttentionBadge } from "./ui-values.ts";
import { selectWorkspaceRecords } from "./workspace-lists.ts";
import { meetingLabels } from "./meeting-labels.ts";
import { collisionIds, numberedLabel } from "./record-labels.ts";
import { visibleRecords } from "./archive-pages.ts";
import { groupFinished, type FinishedGroup } from "./finished-history.ts";
import { historyFinishDate, historySections, historySwitch } from "./history-controls.ts";
import type { HistoryPreferences } from "./history-preferences.ts";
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
    empty: "No work items",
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
  if (family === "tasks") {
    // Tasks recognises exactly its six supported values: the three fields in
    // ascending form and the same three with the explicit -desc suffix.
    const value = requested ?? "";
    const descending = value.endsWith("-desc");
    const field = descending ? value.slice(0, -5) : value;
    if (field === "title" || field === "date" || field === "client") {
      return { sort: field, ascending: !descending };
    }
    return { sort: "date", ascending: true };
  }
  const links = sortLinks(family);
  return links.find((one) => one.sort === requested) ?? links.find((one) => one.sort === "date") ?? links[0];
}

/**
 * The full Tasks sort value a List preference must carry, including the
 * descending suffix when selected. Only Tasks sorts directionally; the other
 * families keep their single ascending sort key.
 */
export function tasksSortValue(active: SortLink): string {
  return active.ascending ? active.sort : `${active.sort}-desc`;
}

/** Ascending code-unit comparison of two stored strings, independent of locale. */
function compareText(a: string, b: string): number {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

/**
 * The selected Tasks records in the requested direction. Eligibility and the
 * ascending ordering (including every tie-break) stay the selector's own; a
 * descending request stably reverses only the primary key over a copy of its
 * result, so equal primary keys keep the selector's ascending tie order and
 * undated tasks remain last in either direction. The snapshot is never touched.
 */
function selectTaskRecords(snapshot: Snapshot, active: SortLink): readonly Snapshot["tasks"][number][] {
  const selected = selectWorkspaceRecords(snapshot, "tasks", active.sort) as readonly Snapshot["tasks"][number][];
  if (active.ascending) return selected;
  const clientNames = new Map<string, string>();
  for (const client of snapshot.clients) clientNames.set(client.id, client.name);
  const primary = (a: Snapshot["tasks"][number], b: Snapshot["tasks"][number]): number => {
    if (active.sort === "title") return compareText(b.title, a.title);
    if (active.sort === "client") {
      return compareText(clientNames.get(b.clientId) ?? "", clientNames.get(a.clientId) ?? "");
    }
    const aDue = a.dueDate ?? "";
    const bDue = b.dueDate ?? "";
    if (aDue === "" && bDue === "") return 0;
    if (aDue === "") return 1;
    if (bDue === "") return -1;
    return compareText(bDue, aDue);
  };
  return [...selected].sort(primary);
}

/**
 * The absolute destination of one column's sort: the family's own path with the
 * sort key, so a sorted list is reachable from anywhere — including from the
 * board entry, whose list panel links the same absolute `/tasks?sort=…` paths.
 */
export function sortHref(family: WorkspaceListFamily, sort: WorkspaceSort): string {
  return `${FAMILIES[family].path}?sort=${sort}`;
}

/** The decorative sort indicator a sortable heading carries: one arrow when active, else chevrons. */
function sortIndicator(active = false): string {
  const geometry = active ? "M12 20V4m-6.5 6.5L12 4l6.5 6.5" : "m8 10 4-4 4 4m-8 4 4 4 4-4";
  return `<svg class="ico sort-indicator" viewBox="0 0 24 24" aria-hidden="true" focusable="false"><path d="${geometry}"/></svg>`;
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
  const marked = sort.sort === active.sort;
  const indicator = sortIndicator(family === "items" && marked && sort.ascending);
  return `<th scope="col"${roleAttr}${arrow}${cls}>${richLink(sortHref(family, sort.sort), "ui-link", `${escapeHtml(label)}${indicator}`)}</th>`;
}

/**
 * A plain, escaped column heading: one the family cannot order by. A `hook`
 * names the column for the phone layout, where the Tasks table's own phone
 * query, not this markup, visually hides the Status and Owner headings while
 * keeping them in the accessibility tree.
 */
function plainHeader(label: string, hook = "", role = "", extra = ""): string {
  const cls = hook === "" ? "" : ` class="${hook}"`;
  const roleAttr = role === "" ? "" : ` role="${role}"`;
  return `<th scope="col"${roleAttr}${extra}${cls}>${escapeHtml(label)}</th>`;
}

/** The decorative up-arrow the direction picker displays, flipped for descending. */
const SORT_ARROW_UP = '<path d="M12 20V4m-7 7 7-7 7 7"/>';

/** The mockup's decorative Title glyph inside the sorting group. */
const TITLE_SORT_GLYPH =
  '<svg class="ico" viewBox="0 0 24 24" aria-hidden="true" focusable="false"><path d="M3 8V5h12v3M9 5v14m-3 0h6m1-8h8m-4-3v9a2 2 0 0 0 2 2h1"/></svg>';

/** One field choice's decorative glyph: Title, Due date and Client each draw one. */
function sortFieldGlyph(field: WorkspaceSort): string {
  if (field === "title") return TITLE_SORT_GLYPH;
  if (field === "date") return icon("calendar");
  return icon("clients");
}

/**
 * The Tasks List's one labelled sorting group: the three field choices in
 * column order, each an ordinary absolute `/tasks?sort=…` link that keeps the
 * selected direction, with the current field marked by `aria-current`, and a
 * native details/summary direction picker showing the current arrow and word
 * and offering both directions for the current field as absolute links. It is
 * script-free and stands immediately before the named scroll region.
 */
function tasksSortGroup(active: SortLink): string {
  const fields: readonly { readonly key: WorkspaceSort; readonly label: string }[] = [
    { key: "title", label: "Title" },
    { key: "date", label: FAMILIES.tasks.dateHeading },
    { key: "client", label: "Client" },
  ];
  const valueFor = (field: WorkspaceSort, ascending: boolean): string =>
    `${field}${ascending ? "" : "-desc"}`;
  const links = fields
    .map((field) => {
      const href = `${FAMILIES.tasks.path}?sort=${valueFor(field.key, active.ascending)}`;
      const selected = field.key === active.sort ? ' aria-current="true"' : "";
      return richLink(
        href,
        "ui-link sort-field",
        `${sortFieldGlyph(field.key)}<span>${escapeHtml(field.label)}</span>`,
        `${dataAttr("data-sort-field", field.key)}${selected}`,
      );
    })
    .join("");
  const directionWord = active.ascending ? "Ascending" : "Descending";
  const option = (label: string, ascending: boolean): string => {
    const href = `${FAMILIES.tasks.path}?sort=${valueFor(active.sort, ascending)}`;
    const selected = ascending === active.ascending ? dataAttr("data-selected", "true") : "";
    return richLink(
      href,
      "ui-link direction-option",
      escapeHtml(label),
      `${dataAttr("data-direction-option", ascending ? "ascending" : "descending")}${selected}`,
    );
  };
  return [
    `<div class="sort-tools" data-sort-group role="group" aria-labelledby="task-sort-label">`,
    `<span id="task-sort-label" class="sort-label" data-sort-label>Sort by</span>`,
    `<div class="field-set" data-sort-fields>${links}</div>`,
    `<details class="direction"${dataAttr("data-direction-picker", "")}${dataAttr("data-sort-direction", active.ascending ? "ascending" : "descending")}>`,
    `<summary${dataAttr("data-direction-summary", "")}>`,
    `<svg class="ico direction-arrow" viewBox="0 0 24 24" aria-hidden="true" focusable="false">${SORT_ARROW_UP}</svg>`,
    `<span class="visually-hidden">Sort direction </span>`,
    `<span class="direction-value"${dataAttr("data-direction-value", "")}>${escapeHtml(directionWord)}</span>`,
    `${icon("down").replace('class="ico"', 'class="ico caret"')}`,
    `</summary>`,
    `<div class="direction-options"${dataAttr("data-direction-options", "")}>${option("Ascending", true)}${option("Descending", false)}</div>`,
    `</details>`,
    `</div>`,
  ].join("");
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
 * One task row: the status-specific title symbol and linked title, status
 * badge, owner with a decorative initials avatar, date with the shared deadline
 * badge, client. The desktop column order stays Title, Status, Owner, Due date,
 * Client.
 */
function taskRow(
  task: Snapshot["tasks"][number],
  today: string,
  clientNames: ReadonlyMap<string, string>,
  history = false,
): string {
  const dueDate = task.dueDate ?? "";
  const attention = dueDate === "" ? "" : taskAttentionBadge(task.status, dueDate, today);
  const dateCell = dueDate === "" ? unavailable("Not set") : `${time(dueDate)}${attention === "" ? "" : ` ${attention}`}`;
  // A finished task drawn in its history table states its own completion line
  // beneath the linked title, outside the title's marked value; a legacy task
  // with no recorded finish day earns no line and no invented day.
  const finishLine = history ? historyFinishDate("done", task.finishedOn) || "Finish date not recorded" : "";
  const owner =
    task.owner === ""
      ? unavailable("Not set")
      : `<span class="person"><b class="avatar" aria-hidden="true">${escapeHtml(initialsOf(task.owner))}</b>${escapeHtml(task.owner)}</span>`;
  return [
    `<tr role="row" data-row data-record-id="${escapeHtml(task.id)}">`,
    `<td role="cell" class="cell cell-title">${fieldValue("Title", `${taskGlyph(task.status)}${uiLink(`/tasks/${encodeURIComponent(task.id)}`, task.title)}`)}${finishLine === "" ? "" : `<div class="task-finished">${finishLine}</div>`}</td>`,
    `<td role="cell" class="cell cell-status">${fieldValue("Status", statusBadge(task.status))}</td>`,
    `<td role="cell" class="cell cell-owner">${phoneLabel("Owner")}${fieldValue("Owner", owner)}</td>`,
    `<td role="cell" class="cell cell-due">${phoneLabel("Due date")}${fieldValue("Due date", dateCell)}</td>`,
    `<td role="cell" class="cell cell-client">${phoneLabel("Client")}${fieldValue("Client", clientCell(clientNames, task.clientId, link))}</td>`,
    "</tr>",
  ].join("");
}

/**
 * One item as this renderer presents it: the stored item, optionally enriched
 * with two presentation-only optional strings, `owner` and `dueDate`. Neither
 * is persisted or parsed by the store, so an ordinary stored item carries
 * neither and a supplied value is read directly from the record.
 */
type ItemPresentation = Snapshot["items"][number] & {
  readonly owner?: string;
  readonly dueDate?: string;
};

/** A supplied optional string, trimmed; an absent or blank value reads as "". */
function supplied(value: string | undefined): string {
  return typeof value === "string" ? value.trim() : "";
}

/** The item's supplied owner, or "" when absent or blank. */
function itemOwner(item: ItemPresentation): string {
  return supplied(item.owner);
}

/** The item's supplied due date when it is a real calendar day, else "". */
function itemDueDate(item: ItemPresentation): string {
  const day = supplied(item.dueDate);
  return isCalendarDate(day) ? day : "";
}

/** The fixed, private decorative geometry of the four item kinds the mockup draws. */
const ITEM_GLYPHS: Readonly<Record<string, string>> = Object.freeze({
  question:
    '<circle cx="12" cy="12" r="9"/><path d="M9.4 9.1a2.65 2.65 0 1 1 4 2.35c-1.05.6-1.4.88-1.4 2.05m0 3h.01"/>',
  decision:
    '<path d="M12 21v-6a5 5 0 0 0-5-5H4m4-4-4 4 4 4m4 2v-4a6 6 0 0 1 6-6h2m-4-4 4 4-4 4"/>',
  commitment:
    '<rect width="9" height="4" x="7.5" y="2" rx="1.5"/><path d="M7 4H6a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V6a2 2 0 0 0-2-2h-1M8.5 13l2.5 2.5 5-5"/>',
  blocker: '<circle cx="12" cy="12" r="9"/><path d="M7.5 12h9"/>',
});

/** The decorative name of an item kind's glyph, or "" when it draws none. */
function itemGlyphName(kind: string): string {
  if (Object.hasOwn(ITEM_GLYPHS, kind)) return kind;
  if (kind === "waiting") return "clock";
  if (kind === "follow_up") return "arrow";
  return "";
}

/** The hidden, unfocusable decorative glyph of an item kind. */
function itemGlyph(kind: string): string {
  const name = itemGlyphName(kind);
  if (name === "") return "";
  const drawn =
    kind === "waiting"
      ? icon("clock")
      : kind === "follow_up"
        ? icon("arrow")
        : `<svg class="ico" viewBox="0 0 24 24" aria-hidden="true" focusable="false">${ITEM_GLYPHS[kind]}</svg>`;
  return `<span class="glyph" data-icon="${name}" aria-hidden="true">${drawn}</span>`;
}

/**
 * One work item row: the linked title, a separate Type cell holding the
 * decorative type tile and the escaped kind word, the state badge, the
 * optional Owner and Due date cells the displayed collection retains, and the
 * underlined Client link. A retained optional column this record leaves blank
 * keeps its alignment cell marked empty, with no phone label and no
 * missing-value mark.
 */
function itemRow(
  item: ItemPresentation,
  clientNames: ReadonlyMap<string, string>,
  columns: { readonly owner: boolean; readonly due: boolean },
  history = false,
): string {
  const owner = itemOwner(item);
  const due = itemDueDate(item);
  // A closed record drawn in its history table states its own closing date
  // beneath the linked title, outside the title's value wrapper; an undated
  // record earns no line and no invented day.
  const closedOn = history ? historyFinishDate("closed", item.finishedOn) : "";
  const titleValue = fieldValue("Title", titleLink(`/items/${encodeURIComponent(item.id)}`, item.title));
  const cells: string[] = [
    `<tr role="row" data-row data-record-id="${escapeHtml(item.id)}">`,
    `<td role="cell" class="cell cell-title">${titleValue}${closedOn === "" ? "" : `<div class="item-finished">${closedOn}</div>`}</td>`,
    `<td role="cell" class="cell cell-type">${fieldValue("Type", `${itemGlyph(item.kind)}<span class="item-kind" data-item-kind>${escapeHtml(enumLabel(item.kind))}</span>`)}</td>`,
    `<td role="cell" class="cell cell-status">${fieldValue("Status", statusBadge(item.state))}</td>`,
  ];
  if (columns.owner) {
    cells.push(
      owner === ""
        ? `<td role="cell" class="cell cell-owner cell-empty"><span class="empty-value" data-field-value="Owner"></span></td>`
        : `<td role="cell" class="cell cell-owner">${phoneLabel("Owner")}${fieldValue("Owner", escapeHtml(owner))}</td>`,
    );
  }
  if (columns.due) {
    cells.push(
      due === ""
        ? `<td role="cell" class="cell cell-due cell-empty"><span class="empty-value" data-field-value="Due date"></span></td>`
        : `<td role="cell" class="cell cell-due">${phoneLabel("Due date")}${fieldValue("Due date", time(due))}</td>`,
    );
  }
  cells.push(
    `<td role="cell" class="cell cell-client">${fieldValue("Client", clientCell(clientNames, item.clientId, link))}</td>`,
    "</tr>",
  );
  return cells.join("");
}

/**
 * The text of one protected, generated identifier such as `(Meeting #2)` or
 * `(Project #1)` inside an otherwise qualified label, kept on one line so a
 * reader never mistakes which record a suffix belongs to. The text is escaped
 * once here; the surrounding fragments are the caller's own escaped text.
 */
function idSuffix(text: string): string {
  return `<span class="id-suffix" data-id-suffix>${escapeHtml(text)}</span>`;
}

/**
 * One qualified meeting's two presentation fragments, split on the boundaries
 * the shared label helpers generated rather than on any punctuation the stored
 * text may carry: the primary fragment is the stored title, followed by the
 * generated `(Meeting #N)` when there is a collision, and the secondary is the
 * generated `· Parent (Kind #M)` context, or "" when the meeting is a singleton.
 */
function meetingFragments(
  meeting: Snapshot["meetings"][number],
  label: string,
): { readonly primary: string; readonly secondary: string } {
  if (label === meeting.title) return { primary: meeting.title, secondary: "" };
  const head = numberedLabel("Meeting", meeting.id, meeting.title);
  // `meetingLabels` builds the qualified label as `${head} · ${parent}`, so the
  // generated separator is found at the exact boundary `head` ends at.
  const rest = label.startsWith(head) && label.slice(head.length).startsWith(" · ")
    ? label.slice(head.length + 3)
    : "";
  if (rest === "") return { primary: label, secondary: "" };
  return { primary: head, secondary: `· ${rest}` };
}

/**
 * One composed meeting title: the escaped primary fragment as the linked
 * primary text with its final title word and generated meeting identifier
 * grouped in one shrink-to-fit block, followed by the quieter secondary
 * context on its own line, all inside the one meeting link. Each text fragment
 * is escaped exactly once and the identifier is encoded exactly once.
 */
function meetingTitleLink(
  path: string,
  meeting: Snapshot["meetings"][number],
  label: string,
): string {
  const { primary, secondary } = meetingFragments(meeting, label);
  const generated = / \(Meeting #[^)]*\)$/.exec(primary)?.[0] ?? "";
  const body = generated === "" ? primary : primary.slice(0, primary.length - generated.length);
  const cut = body.lastIndexOf(" ");
  const head = cut < 0 ? "" : body.slice(0, cut + 1);
  const finalWord = cut < 0 ? body : body.slice(cut + 1);
  const suffix = generated === "" ? "" : ` ${idSuffix(generated.slice(1))}`;
  const tail = `<span class="title-tail" data-title-tail>${escapeHtml(finalWord)}${suffix}</span>`;
  const context =
    secondary === ""
      ? ""
      : (() => {
          const parent = / \([A-Z][a-z]+ #[^)]*\)$/.exec(secondary)?.[0] ?? "";
          const words = parent === "" ? secondary : secondary.slice(0, secondary.length - parent.length);
          return `<span class="meeting-context" data-meeting-context>${escapeHtml(words)}${
            parent === "" ? "" : ` ${idSuffix(parent.slice(1))}`
          }</span>`;
        })();
  const lead = head === "" ? "" : `<span data-title-head>${escapeHtml(head)}</span>`;
  const content = `<span class="meeting-primary" data-meeting-primary>${lead} ${tail}</span>${context}`;
  return richLink(path, "ui-link", content);
}

/**
 * One meeting's client reference: the client's own link, qualified the same way
 * the client directory qualifies a duplicate active name so the generated
 * `(Client #N)` stays together while the stored name wraps independently.
 */
function meetingClientCell(
  clientNames: ReadonlyMap<string, string>,
  clientLabels: ReadonlyMap<string, string>,
  clientId: string,
): string {
  const name = clientName(clientNames, clientId);
  if (name === "") return unavailable("Not set");
  const label = clientLabels.get(clientId) ?? name;
  const suffix = label.startsWith(name) && label.length > name.length ? label.slice(name.length) : "";
  const content = suffix === "" ? escapeHtml(label) : `${escapeHtml(name)} ${idSuffix(suffix.trim())}`;
  return richLink(`/clients/${encodeURIComponent(clientId)}`, "ui-link", content);
}

/**
 * One meeting row: its grouped title link, its date under the `Meeting date`
 * phone label and its client under the `Client` one. Meetings carry no status
 * or owner, so the row is exactly these three associated fields.
 */
function meetingRow(
  meeting: Snapshot["meetings"][number],
  clientNames: ReadonlyMap<string, string>,
  clientLabels: ReadonlyMap<string, string>,
  meetingTitles: ReadonlyMap<string, string>,
): string {
  return [
    `<tr role="row" data-row data-record-id="${escapeHtml(meeting.id)}">`,
    `<td role="cell" class="cell cell-title">${fieldValue("Title", meetingTitleLink(`/meetings/${encodeURIComponent(meeting.id)}`, meeting, meetingTitles.get(meeting.id) ?? meeting.title))}</td>`,
    `<td role="cell" class="cell cell-due">${phoneLabel("Meeting date")}${fieldValue("Meeting date", time(meeting.date))}</td>`,
    `<td role="cell" class="cell cell-client">${phoneLabel("Client")}${fieldValue("Client", meetingClientCell(clientNames, clientLabels, meeting.clientId))}</td>`,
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
interface TableHistory {
  /** Every displayed item, open and revealed closed together, for the optional columns. */
  readonly display: readonly ItemPresentation[];
  /** The populated history groups of the family, in the order they are drawn. */
  readonly groups: readonly FinishedGroup<unknown>[];
}

function tableBody(
  family: WorkspaceListFamily,
  records: readonly { readonly id: string }[],
  today: string,
  snapshot: Snapshot,
  active: SortLink,
  history?: TableHistory,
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
  // Work items derive each optional column independently from the displayed
  // collection, so Owner and Due date appear only when at least one visible
  // record carries that value. Both flags come from the same records the rows
  // draw, so a column can never head a list in which nothing supplies it.
  const displayedItems =
    family !== "items"
      ? []
      : history === undefined
        ? (records as readonly ItemPresentation[])
        : [...(records as readonly ItemPresentation[]), ...history.groups.flatMap((group) => group.rows as readonly ItemPresentation[])];
  const showsOwner = displayedItems.some((item) => itemOwner(item) !== "");
  const showsDue = displayedItems.some((item) => itemDueDate(item) !== "");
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
      rows.push(itemRow(record as ItemPresentation, clientNames, { owner: showsOwner, due: showsDue }));
    } else {
      rows.push(
        meetingRow(record as Snapshot["meetings"][number], clientNames, clientLabels, meetingTitles),
      );
    }
  }
  const sortAttr = active.ascending ? ' aria-sort="ascending"' : ' aria-sort="descending"';
  const taskHeader = (label: string, hook: string, key: WorkspaceSort): string =>
    plainHeader(label, hook, "columnheader", active.sort === key ? sortAttr : "");
  const headerCells: string[] =
    family === "items"
      ? [
          headerFor("Title", linkFor("title"), "col col-title"),
          plainHeader("Type", "col col-type col-plain", "columnheader"),
          plainHeader("Status", "col col-status col-plain", "columnheader"),
          ...(showsOwner ? [plainHeader("Owner", "col col-owner col-plain", "columnheader")] : []),
          ...(showsDue ? [plainHeader("Due date", "col col-due col-plain", "columnheader")] : []),
          headerFor("Client", linkFor("client"), "col col-client"),
        ]
      : family === "meetings"
        ? [
            headerFor("Title", linkFor("title"), "col col-title"),
            headerFor(spec.dateHeading, linkFor("date"), "col col-due"),
            headerFor("Client", linkFor("client"), "col col-client"),
          ]
        : [
            taskHeader("Title", "col col-title", "title"),
            header,
            plainHeader("Owner", ownerHook, "columnheader"),
            taskHeader(spec.dateHeading, dateHook, "date"),
            taskHeader("Client", "col col-client", "client"),
          ];
    // The revealed finished-tasks table repeats the leading table's columns as
    // plain, noninteractive labels: the same hooks keep every column aligned with
    // the active table above it, while no sort link and no `aria-sort` is repeated
    // outside the one table that owns the ordering.
    const historyHeaderCells: string[] =
      family === "tasks"
        ? [
            plainHeader("Title", "col col-title", "columnheader"),
            plainHeader("Status", `col col-status${plainHook}`, "columnheader"),
            plainHeader("Owner", ownerHook, "columnheader"),
            plainHeader(spec.dateHeading, dateHook, "columnheader"),
            plainHeader("Client", "col col-client", "columnheader"),
          ]
        : [];
  // The revealed closed groups are drawn in their own aligned tables inside the
  // shared native period disclosures, after the leading open table and inside
  // the same collection panel. Each disclosure's callback returns one complete
  // labelled table with its own body, so no disclosure ever sits inside a table
  // row group.
  const historyHtml =
    family === "items" && history !== undefined && history.groups.length > 0
      ? historySections<ItemPresentation>({
          kind: "closed",
          today,
          groups: history.groups as readonly FinishedGroup<ItemPresentation>[],
          row: (group) => [
            '<table class="collection-grid items-table" role="table" aria-label="Closed work items">',
            '<tbody role="rowgroup">',
            ...group.rows.map((item) =>
              itemRow(item, clientNames, { owner: showsOwner, due: showsDue }, true),
            ),
            "</tbody>",
            "</table>",
          ].join("\n"),
        })
      : family === "tasks" && history !== undefined && history.groups.length > 0
        ? historySections<Snapshot["tasks"][number]>({
            kind: "done",
            today,
            groups: history.groups as readonly FinishedGroup<Snapshot["tasks"][number]>[],
            row: (group) => [
              '<table class="tasks-table tasks-history-table" role="table" aria-label="Finished tasks" data-history-table>',
              '<colgroup><col class="col col-title"><col class="col col-status"><col class="col col-owner"><col class="col col-due"><col class="col col-client"></colgroup>',
              '<thead role="rowgroup"><tr role="row" aria-label="Finished tasks">',
              ...historyHeaderCells,
              "</tr></thead>",
              '<tbody role="rowgroup">',
              ...group.rows.map((task) => taskRow(task, today, clientNames, true)),
              "</tbody>",
              "</table>",
            ].join("\n"),
          })
        : "";
  const columns =
    family === "items"
      ? ` data-items-columns="${2 + (showsOwner ? 1 : 0) + (showsDue ? 1 : 0)}"`
      : "";
  const headerRowLabel = family === "tasks" ? "" : ' aria-label="Sort by"';
  return [
    `<div class="collection-table${family === "items" ? " items-panel" : ""}"${columns}>`,
    // The Tasks List draws one labelled sorting group before the named scroll
    // region; Work items and Meetings keep their own label above the headers.
    family === "tasks"
      ? tasksSortGroup(active)
      : '<p class="collection-sort-label" data-sort-label>Sort by</p>',
    `<div class="table-scroll" role="region" aria-label="${escapeHtml(spec.title)}" tabindex="0" data-collection="${escapeHtml(family)}">`,
    family === "tasks"
      ? '<table class="tasks-table" role="table">'
      : family === "items"
        ? '<table class="collection-grid items-table" role="table">'
        : '<table class="collection-grid" role="table">',
    family === "tasks"
      ? '<colgroup><col class="col col-title"><col class="col col-status"><col class="col col-owner"><col class="col col-due"><col class="col col-client"></colgroup>'
      : "",
    `<thead role="rowgroup"><tr role="row"${headerRowLabel}>`,
    ...headerCells,
    "</tr></thead>",
    '<tbody role="rowgroup">',
    ...rows,
    "</tbody>",
    "</table>",
    "</div>",
    historyHtml,
    "</div>",
  ].join("\n");
}

/** The private descending-order glyph the example's Notes header draws. */
const EXAMPLE_ORDER_GLYPH =
  '<svg class="ico" viewBox="0 0 24 24" aria-hidden="true" focusable="false"><path d="M6 4v16m-3.5-4L6 20l3.5-4M11 5h10M11 10h7M11 15h4"/></svg>';

/**
 * The fixed notes the empty Tasks list previews: each entry is display copy
 * only, its `at` written without a zone so the example reads the same calendar
 * times wherever the page is served.
 */
const TASK_EXAMPLE_NOTES: readonly {
  readonly at: string;
  readonly day: string;
  readonly clock: string;
  readonly text: string;
}[] = [
  {
    at: "2026-12-20T14:35",
    day: "20 Dec 2026",
    clock: "14:35",
    text: "Sent the revised slides to the client. They asked to cover renewals first on Monday.",
  },
  {
    at: "2026-12-20T10:15",
    day: "20 Dec 2026",
    clock: "10:15",
    text: "Finance confirmed two renewals moved to January. Updated the forecast slide.",
  },
  {
    at: "2026-12-18T16:40",
    day: "18 Dec 2026",
    clock: "16:40",
    text: "Drafted the agenda and asked finance for the final renewal figures.",
  },
];

/**
 * The private example card the empty Tasks list previews: one labelled task
 * whose Notes section shows the count, the newest-first order, a disabled
 * composer pair and the three dated entries. Every value is fixed display copy
 * and nothing here reads the snapshot, the clock, task identifiers or the store,
 * so the preview never becomes a record, a link or a submission.
 */
function renderTaskExample(): string {
  const entries = TASK_EXAMPLE_NOTES.map((note) =>
    [
      "<li data-task-example-note-entry>",
      `<time data-task-example-note-time datetime="${escapeHtml(note.at)}">`,
      `<strong data-task-example-note-date>${escapeHtml(note.day)}</strong> `,
      `<span data-task-example-note-clock>${escapeHtml(note.clock)}</span></time>`,
      `<p data-task-example-note-text>${escapeHtml(note.text)}</p>`,
      "</li>",
    ].join(""),
  ).join("\n");
  return [
    '<article class="task-example" data-task-example aria-labelledby="task-example-title task-example-badge">',
    '<header class="task-summary" data-task-example-header>',
    `<span class="task-symbol" data-task-example-icon aria-hidden="true">${icon("tasks")}</span>`,
    '<h2 id="task-example-title" data-task-example-title>Prepare the quarterly review</h2>',
    '<span class="example" id="task-example-badge" data-task-example-badge>Example task</span>',
    "<p data-task-example-description>Summarise renewals and next quarter\u2019s priorities for Monday\u2019s client meeting.</p>",
    "</header>",
    '<section class="log" data-task-example-notes aria-labelledby="task-example-notes-heading">',
    '<div class="log-title">',
    `<h3 id="task-example-notes-heading">Notes <span class="note-count" data-task-example-note-count>${TASK_EXAMPLE_NOTES.length}</span></h3>`,
    `<span class="note-order" data-task-example-note-order>${EXAMPLE_ORDER_GLYPH}Newest first</span>`,
    "</div>",
    '<div class="composer" data-task-example-composer>',
    '<label class="visually-hidden" for="task-example-note-text">New note</label>',
    '<textarea id="task-example-note-text" rows="2" disabled placeholder="Write a note about this task\u2026" data-task-example-note-input></textarea>',
    `<button class="action-primary" type="button" disabled data-task-example-note-button>${icon("plus")}Add note</button>`,
    "</div>",
    '<ol class="note-entries" data-task-example-note-entries aria-labelledby="task-example-notes-heading">',
    entries,
    "</ol>",
    "</section>",
    "</article>",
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
  /** The records the leading table draws, in the selector's order. */
  readonly records: readonly { readonly id: string }[];
  /** The page introduction's counted history switch, or "" when the family renders none. */
  readonly history: string;
  /** How many hidden finished records the family's history choice counts, done tasks for Tasks. */
  readonly doneCount: number;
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
  showClosed = false,
  showDone = false,
): CollectionContent {
  const spec = FAMILIES[family];
  const requested = query?.get("sort") ?? undefined;
  const active = activeSort(family, requested);
  const selected = family === "tasks"
    ? selectTaskRecords(snapshot, active)
    : selectWorkspaceRecords(snapshot, family, requested);
  const addHref = createStartHref(spec.add);
  const action = `<div class="collection-action" data-collection-action="${escapeHtml(family)}">${primaryAddLink(
    addHref,
    spec.addLabel,
  )}</div>`;
  if (family === "tasks") {
    // Tasks: partition the selector's complete result in the renderer, so
    // archive eligibility, ordering and the full selected family stay the
    // selector's own. Active rows keep the selector's order; the done rows are
    // counted before any visibility filter and grouped only when revealed.
    const all = selected as readonly Snapshot["tasks"][number][];
    const open = all.filter((task) => task.status !== "done");
    const done = all.filter((task) => task.status === "done");
    // Period membership and period order stay `groupFinished`'s own; within each
    // revealed period the rows are reordered by the List's own rank map over
    // the ordered records, so every group shows the selected List order.
    const rank = new Map(all.map((task, index) => [task.id, index] as const));
    const groups = showDone
      ? groupFinished(done, today).map((group) => ({
          ...group,
          rows: [...group.rows].sort((a, b) => (rank.get(a.id) ?? 0) - (rank.get(b.id) ?? 0)),
        }))
      : [];
    const toggle = historySwitch({
      kind: "done",
      enabled: showDone,
      count: done.length,
      returnTo: FAMILIES.tasks.path,
      sort: tasksSortValue(active),
    });
    let body: string;
    if (all.length === 0) {
      body = `<p data-collection-empty="tasks">${escapeHtml(spec.empty)}</p>${renderTaskExample()}`;
    } else if (open.length === 0 && !showDone) {
      body = `<p data-collection-empty="tasks">No open tasks.</p>`;
    } else {
      body = tableBody("tasks", open, today, snapshot, active, { display: [], groups });
    }
    return { body, action, active, records: open, history: toggle, doneCount: done.length };
  }
  if (family !== "items") {
    const body =
      selected.length === 0
        ? `<p data-collection-empty="${escapeHtml(family)}">${escapeHtml(spec.empty)}</p>`
        : tableBody(family, selected, today, snapshot, active);
    return { body, action, active, records: selected, history: "", doneCount: 0 };
  }
  // Work items: partition the selector's complete result in the renderer, so
  // archive eligibility, ordering and the full selected family stay the
  // selector's own. Open records keep the selector's order; the closed ones are
  // counted before any visibility filter and grouped only when revealed.
  const all = selected as readonly ItemPresentation[];
  const open = all.filter((item) => item.state !== "closed");
  const closed = all.filter((item) => item.state === "closed");
  const shownClosed = showClosed ? closed : [];
  const groups = showClosed ? groupFinished(closed, today) : [];
  const history = historySwitch({
    kind: "closed",
    enabled: showClosed,
    count: closed.length,
    returnTo: FAMILIES.items.path,
    sort: active.sort,
  });
  let body: string;
  if (all.length === 0) {
    body = `<p class="collection-empty items-empty" data-collection-empty="items">${escapeHtml(spec.empty)}</p>`;
  } else if (open.length === 0 && !showClosed) {
    body = `<p class="collection-empty items-empty" data-collection-empty="items">No open work items.</p>`;
  } else {
    body = tableBody("items", open, today, snapshot, active, {
      display: [...open, ...shownClosed],
      groups,
    });
  }
  return { body, action, active, records: open, history, doneCount: 0 };
}

/**
 * The page introduction: the shell's one heading beside the family's principal
 * creation action. The action is composed once and placed in the introduction
 * rather than inside a table's scroll region, so it stays visible for an empty
 * collection and is never scrolled away with the last column.
 */
export function collectionIntro(h1Html: string, action: string, history = ""): string {
  const heading = `<div class="collection-intro-text">${h1Html}</div>`;
  if (history === "") return [`<div class="collection-intro">`, heading, action, "</div>"].join("\n");
  // A counted history switch sits beside the heading in one left-aligned group
  // with the mockup's divider, while the creation action keeps its own right
  // alignment; the group wraps inside itself on narrow screens.
  return [
    `<div class="collection-intro collection-intro-history">`,
    `<div class="collection-intro-group">`,
    heading,
    history,
    "</div>",
    action,
    "</div>",
  ].join("\n");
}
