/**
 * The Due page: every unfinished, dated task that needs attention now, in one
 * list shared with the home dashboard.
 *
 * The page is a read-only view of one snapshot at one injected clock. It takes
 * the reference day from the server's local calendar through
 * `localCalendarToday`, never from a query parameter or the browser, and it
 * narrows the two groups by an optional owner and client filter read from the
 * request's decoded query. Selection is delegated to `selectDueTasks`, so the
 * order, the window and the archive rules are exactly the dashboard's.
 *
 * The filter is a native GET form targeting `/due`: returning both controls to
 * All restores the full list, and the controls stay usable when a filter
 * matches nothing. The page offers no write action.
 */
import {
  addCalendarDays,
  DUE_SOON_DAYS,
  localCalendarToday,
  selectDueTasks,
} from "./dashboard.ts";
import { escapeHtml, renderPage, type Page } from "./html.ts";
import { layoutContextFor, type LayoutClient } from "./layout.ts";
import type { Snapshot, Task } from "./store.ts";
import { link, showValue } from "./work-pages.ts";

/** The task statuses and priorities, spelled as people write them. */
const STATUS_LABELS: Readonly<Record<string, string>> = Object.freeze({
  open: "Open",
  in_progress: "In progress",
  waiting: "Waiting",
  done: "Done",
});

const PRIORITY_LABELS: Readonly<Record<string, string>> = Object.freeze({
  low: "Low",
  normal: "Normal",
  high: "High",
});

const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"] as const;
const MONTHS = [
  "Jan",
  "Feb",
  "Mar",
  "Apr",
  "May",
  "Jun",
  "Jul",
  "Aug",
  "Sep",
  "Oct",
  "Nov",
  "Dec",
] as const;

/**
 * A stored YYYY-MM-DD calendar date written out readably, such as
 * "Wed 1 Mar 2028". The weekday is derived from the stored components through
 * UTC arithmetic, so no local time zone can shift the day.
 */
function readableDate(date: string): string {
  const year = Number(date.slice(0, 4));
  const month = Number(date.slice(5, 7));
  const day = Number(date.slice(8, 10));
  const at = new Date(0);
  at.setUTCFullYear(year, month - 1, day);
  return `${WEEKDAYS[at.getUTCDay()]} ${day} ${MONTHS[month - 1]} ${year}`;
}

/** A status as people write it; an unexpected value is shown as it is stored. */
function statusLabel(status: string): string {
  return STATUS_LABELS[status] ?? status;
}

/** A priority as people write it; an unexpected value is shown as stored. */
function priorityLabel(priority: string): string {
  return PRIORITY_LABELS[priority] ?? priority;
}

/** The board convention for a task without a project. */
function showProject(name: string | undefined): string {
  return name === undefined || name === "" ? "<em>(no project)</em>" : escapeHtml(name);
}

function nameOf(
  records: readonly { readonly id: string; readonly name: string }[],
  id: string,
): string {
  return records.find((record) => record.id === id)?.name ?? "";
}

/** One labelled field inside a row. */
function field(labelText: string, value: string): string {
  return `<div class="field"><span class="field-label">${escapeHtml(labelText)}</span> <span class="field-value">${value}</span></div>`;
}

/**
 * One task row: its title link, then its due date, owner, priority, status and
 * the names of its actual client, engagement and (optional) project. The date
 * is a semantic `time` holding the stored calendar date, with readable text.
 * Every stored value is escaped and the title link points at the existing
 * detail page, with the task id encoded as one URL segment.
 */
function renderTaskRow(task: Task, snapshot: Snapshot): string {
  const dueDate = task.dueDate ?? "";
  const clientName = nameOf(snapshot.clients, task.clientId);
  const engagementName = nameOf(snapshot.engagements, task.engagementId);
  const projectName =
    task.projectId === undefined ? undefined : nameOf(snapshot.projects, task.projectId);
  return [
    `<li class="due-row">`,
    `<div class="field due-title"><span class="field-label">Task</span> <span class="field-value">${link(
      `/tasks/${encodeURIComponent(task.id)}`,
      task.title,
    )}</span></div>`,
    field(
      "Due",
      `<time datetime="${escapeHtml(dueDate)}">${escapeHtml(readableDate(dueDate))}</time>`,
    ),
    field("Owner", showValue(task.owner)),
    field("Priority", escapeHtml(priorityLabel(task.priority))),
    field("Status", escapeHtml(statusLabel(task.status))),
    field("Client", escapeHtml(clientName)),
    field("Engagement", escapeHtml(engagementName)),
    field("Project", showProject(projectName)),
    `</li>`,
  ].join("");
}

/** One labelled group of rows, or its explanatory sentence when it is empty. */
function renderGroup(
  title: string,
  range: string,
  tasks: readonly Task[],
  snapshot: Snapshot,
  empty: string,
): string {
  const heading = `<div class="group-heading"><h2>${escapeHtml(title)}</h2><p class="range">${escapeHtml(range)}</p></div>`;
  if (tasks.length === 0) {
    return `<section class="due-group">${heading}<p>${escapeHtml(empty)}</p></section>`;
  }
  return [
    `<section class="due-group">`,
    heading,
    `<ul class="due-list">`,
    ...tasks.map((task) => renderTaskRow(task, snapshot)),
    `</ul></section>`,
  ].join("");
}

/** One `<option>` of a filter select, selected when it is the current value. */
function option(value: string, label: string, selectedValue: string): string {
  const selected = value === selectedValue ? " selected" : "";
  return `<option value="${escapeHtml(value)}"${selected}>${escapeHtml(label)}</option>`;
}

/**
 * The labelled, keyboard-operable GET form that narrows both groups: a native
 * submit, no script, and both selects offering All first.
 */
function renderFilterForm(
  clients: readonly LayoutClient[],
  ownerOptions: readonly string[],
  owner: string,
  clientId: string,
): string {
  return [
    `<form method="get" action="/due" class="due-filter">`,
    `<h2>Filter</h2>`,
    `<label for="owner">Owner</label>`,
    `<select id="owner" name="owner">`,
    option("", "All owners", owner),
    ...ownerOptions.map((name) => option(name, name, owner)),
    `</select>`,
    `<label for="client">Client</label>`,
    `<select id="client" name="client">`,
    option("", "All clients", clientId),
    ...clients.map((client) => option(client.id, client.name, clientId)),
    `</select>`,
    `<button type="submit">Apply filters</button>`,
    `</form>`,
  ].join("\n");
}

/** The distinct nonempty owners of the unfiltered selection, by stored string. */
function ownerOptionsOf(groups: {
  readonly overdue: readonly Task[];
  readonly dueSoon: readonly Task[];
}): readonly string[] {
  return [...new Set([...groups.overdue, ...groups.dueSoon].map((task) => task.owner))]
    .filter((name) => name !== "")
    .sort((left, right) => (left < right ? -1 : left > right ? 1 : 0));
}

/**
 * Render the Due page from one snapshot at one clock. The local calendar day is
 * derived once; the owner and client filters come from the supplied decoded
 * query by `get`, ignoring every other parameter. The unfiltered selection is
 * reused when both controls are clear, and the selector is asked again
 * otherwise, so a missing or empty value means All and an unknown nonempty
 * value still narrows the list to nothing.
 */
export function renderDuePage(
  snapshot: Snapshot,
  now: Date,
  query?: URLSearchParams,
): Page {
  const today = localCalendarToday(now);
  // Due is a global page, so its layout context is the global `/due` one: the
  // active clients the shared navigation lists are exactly the clients the
  // filter offers, built once for the whole response.
  const layout = layoutContextFor("/due", snapshot);
  const lastDueSoon = addCalendarDays(today, DUE_SOON_DAYS);
  const owner = query?.get("owner") ?? "";
  const clientId = query?.get("client") ?? "";
  const unfiltered = selectDueTasks(snapshot, today);
  const selected =
    owner === "" && clientId === ""
      ? unfiltered
      : selectDueTasks(snapshot, today, { owner, clientId });
  const body = [
    `<p>Tasks needing attention as of ${escapeHtml(today)}.</p>`,
    renderFilterForm(layout.clients, ownerOptionsOf(unfiltered), owner, clientId),
    renderGroup(
      "Overdue",
      `Before ${today}`,
      selected.overdue,
      snapshot,
      "No tasks are overdue for this filter.",
    ),
    renderGroup(
      "Due this week",
      `${today} to ${lastDueSoon}`,
      selected.dueSoon,
      snapshot,
      "No tasks are due in this range for this filter.",
    ),
  ].join("\n");
  return renderPage("Due", body, layout);
}
