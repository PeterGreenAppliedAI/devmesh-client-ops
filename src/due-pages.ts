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
import { createStartHref } from "./create-start-pages.ts";
import { escapeHtml, renderPage, secondaryAddLink, type Page } from "./html.ts";
import { statusBadge, enumLabel, readableDate } from "./ui-values.ts";
import { initialsOf } from "./dashboard.ts";
import { layoutContextFor, type LayoutClient } from "./layout.ts";
import type { Snapshot, Task } from "./store.ts";
import { link, showValue, titleLink } from "./work-pages.ts";
import { icon, priorityGlyph } from "./ui-icons.ts";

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

/** One labelled field inside a row, with its label and value marked. */
function field(labelText: string, value: string): string {
  const shown =
    labelText === "Owner" ? "owner" : labelText === "Priority" ? "priority" : labelText === "Due" ? "date" : labelText;
  return `<div class="field ${shown}" data-field-label="${escapeHtml(labelText)}"><span class="field-label">${escapeHtml(labelText)}</span> <span class="field-value" data-field-value="${escapeHtml(labelText)}">${value}</span></div>`;
}

/**
 * One stored calendar day as a semantic `time`: the machine date as the
 * `datetime` attribute and the shared readable text as its content, both
 * escaped. The row's date field, the introduction and both group captions use
 * this one helper, so a day reads the same everywhere on the page.
 */
function time(day: string): string {
  return `<time datetime="${escapeHtml(day)}">${escapeHtml(readableDate(day))}</time>`;
}

/**
 * One task row in the reference's three lines: the linked title with its status
 * badge opposite, the slash-separated ancestry of its actual client, engagement
 * and (optional) project as working links, then its owner with initials, its
 * priority and its calendar-marked due date at the right. The date is a
 * semantic `time` holding the stored calendar day with readable text, so a day
 * reads the same here as in the introduction and both group captions. Every
 * stored value is escaped and the title link points at the existing detail page,
 * with the task id encoded as one URL segment.
 */
function renderTaskRow(task: Task, snapshot: Snapshot): string {
  const dueDate = task.dueDate ?? "";
  const clientName = nameOf(snapshot.clients, task.clientId);
  const engagementName = nameOf(snapshot.engagements, task.engagementId);
  const projectName =
    task.projectId === undefined ? undefined : nameOf(snapshot.projects, task.projectId);
  // The ancestry line names the same three fields the row has always shown, as
  // working links to the client's, engagement's and project's own pages, with
  // the missing-value wording each field keeps when it points at nothing.
  const ancestry = [
    `<span class="field" data-field-label="Client"><span class="field-label">Client</span> <span class="field-value" data-field-value="Client">${clientName === "" ? showValue(clientName) : link(`/clients/${encodeURIComponent(task.clientId)}`, clientName)}</span></span>`,
    `<span class="field" data-field-label="Engagement"><span class="field-label">Engagement</span> <span class="field-value" data-field-value="Engagement">${engagementName === "" ? showValue(engagementName) : link(`/engagements/${encodeURIComponent(task.engagementId)}`, engagementName)}</span></span>`,
  ];
  const projectId = task.projectId;
  const storedProject = projectName ?? "";
  const projectHref =
    projectId === undefined || storedProject === ""
      ? ""
      : `/projects/${encodeURIComponent(projectId)}`;
  ancestry.push(
    field(
      "Project",
      projectHref === "" ? showProject(projectName) : link(projectHref, storedProject),
    ),
  );
  const separator = '<span aria-hidden="true">/</span>';
  const initials = initialsOf(task.owner);
  // The decorative initials tile sits beside the labelled field, never inside
  // its value, so the label still reads beside exactly the stored name.
  const ownerTile =
    task.owner === "" || initials === ""
      ? ""
      : `<span class="avatar" aria-hidden="true">${escapeHtml(initials)}</span>`;
  const owner = `${ownerTile}${field("Owner", showValue(task.owner))}`;
  return [
    `<li class="row" data-row data-record-id="${escapeHtml(task.id)}">`,
    `<span class="rowtop"><span class="target" data-field-label="Task"><span class="field-label">Task</span> <span class="field-value" data-field-value="Task">${titleLink(
      `/tasks/${encodeURIComponent(task.id)}`,
      task.title,
    )}</span></span> ${field("Status", statusBadge(task.status))}</span>`,
    `<span class="ancestry">${ancestry.join(separator)}</span>`,
    `<span class="facts">${owner} ${field("Priority", `${priorityGlyph(task.priority)} ${escapeHtml(enumLabel(task.priority))}`)} ${field(
      "Due",
      `<span class="glyph" data-icon="calendar">${icon("calendar")}</span>${time(dueDate)}`,
    )}</span>`,
    `</li>`,
  ].join("");
}

/**
 * One group band: its display name and applicable range at the left of the
 * reference's tinted heading rule, its own Add task action beside them, then
 * the rows -- or, for an empty group, the group's explanatory sentence. The
 * band takes its own `id` so the shared group-heading tint rules reach it, and
 * the action is offered in both branches, so an empty group still leads to its
 * own creation flow. `caption` is already-composed markup (the shared `time`
 * helper's output), so it is placed as given and never escaped a second time;
 * only the title and the empty sentence are plain text, escaped here.
 */
function renderGroup(
  title: string,
  id: string,
  caption: string,
  action: string,
  tasks: readonly Task[],
  snapshot: Snapshot,
  empty: string,
): string {
  const heading = `<div class="grouphead"><h2 data-group-heading="${escapeHtml(title)}"><i aria-hidden="true"></i>${escapeHtml(title)}</h2><p class="range" data-range="${escapeHtml(title)}">${caption}</p>${secondaryAddLink(action, "Add task")}</div>`;
  if (tasks.length === 0) {
    return `<section class="group due-group" id="${id}" data-group="${escapeHtml(title)}">${heading}<p data-group-empty="${escapeHtml(title)}">${escapeHtml(empty)}</p></section>`;
  }
  return [
    `<section class="group due-group" id="${id}" data-group="${escapeHtml(title)}">`,
    heading,
    `<ul class="rows due-list">`,
    ...tasks.map((task) => renderTaskRow(task, snapshot)),
    `</ul></section>`,
  ].join("\n");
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
    `<form method="get" action="/due" class="panel due-filter" data-due-filter>`,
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
  // The creation scope is resolved once against the active clients the filter
  // itself offers: only a submitted id that names one of them becomes the
  // client scope, so an absent, empty, unknown or archived filter keeps the
  // workspace-wide Add task destination. The submitted values themselves are
  // still passed to selection and to the filter rendering unchanged.
  const matchedClient = layout.clients.find((client) => client.id === clientId);
  const creationHref = createStartHref(
    "task",
    matchedClient === undefined ? undefined : { kind: "client", id: matchedClient.id },
  );
  const body = [
    `<p data-due-introduction>Tasks needing attention as of ${time(today)}.</p>`,
    renderFilterForm(layout.clients, ownerOptionsOf(unfiltered), owner, clientId),
    renderGroup(
      "Overdue",
      "overdue",
      `Before ${time(today)}`,
      creationHref,
      selected.overdue,
      snapshot,
      "No tasks are overdue for this filter.",
    ),
    renderGroup(
      "Due this week",
      "due-soon",
      `${time(today)} to ${time(lastDueSoon)}`,
      creationHref,
      selected.dueSoon,
      snapshot,
      "No tasks are due in this range for this filter.",
    ),
  ].join("\n");
  return renderPage("Due", body, layout);
}
