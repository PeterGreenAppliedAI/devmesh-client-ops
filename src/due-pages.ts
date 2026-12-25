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
 * matches nothing. One Add task action sits beside the page heading, scoped to
 * the active client filter, and the page offers no write action.
 */
import {
  addCalendarDays,
  DUE_SOON_DAYS,
  localCalendarToday,
  selectDueTasks,
} from "./dashboard.ts";
import { createStartHref } from "./create-start-pages.ts";
import { escapeHtml, link, primaryAddLink, renderPage, type Page } from "./html.ts";
import { statusBadge, enumLabel, readableDate } from "./ui-values.ts";
import { initialsOf } from "./dashboard.ts";
import { layoutContextFor, type LayoutClient } from "./layout.ts";
import type { Snapshot, Task } from "./store.ts";
import { showValue, titleLink } from "./work-pages.ts";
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
 * `datetime` attribute and the readable words as its content, both escaped.
 * The weekday is omitted only where a range or caption reads as one phrase
 * (`22 Dec 2026 – 29 Dec 2026`), while the full weekday-bearing readable date
 * stays the title and the row and introduction keep their own weekday.
 */
function time(day: string, withWeekday = true): string {
  const readable = readableDate(day);
  if (withWeekday) {
    return `<time datetime="${escapeHtml(day)}">${escapeHtml(readable)}</time>`;
  }
  const words = readable.split(" ").slice(1).join(" ");
  return `<time datetime="${escapeHtml(day)}" title="${escapeHtml(readable)}">${escapeHtml(words)}</time>`;
}

/** The inclusive rolling window spelled as one written range, spaced en dash. */
function duesoonRange(today: string, lastDueSoon: string): string {
  return `${time(today, false)} – ${time(lastDueSoon, false)}`;
}

/** UTC calendar-day ordinal of an already selected ISO day, in whole days. */
function dayOrdinal(day: string): number {
  const at = new Date(0);
  at.setUTCFullYear(Number(day.slice(0, 4)), Number(day.slice(5, 7)) - 1, Number(day.slice(8, 10)));
  at.setUTCHours(0, 0, 0, 0);
  return Math.round(at.getTime() / 86400000);
}

/**
 * The signed whole-day distance from the reference day to a stored calendar
 * day, read from UTC midnight ordinals of the two literal ISO dates so no
 * daylight-saving shift can change the count. Positive is ahead, negative is
 * overdue and zero is today.
 */
function daysFrom(today: string, day: string): number {
  return dayOrdinal(day) - dayOrdinal(today);
}

/**
 * The relative deadline beside the exact date: the singular, plural and Today
 * forms all derived from the signed calendar-day difference, never from
 * elapsed local hours. An unrecognized or empty day has no relative wording.
 */
function relativeDeadline(today: string, day: string): string {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) return "";
  const delta = daysFrom(today, day);
  if (delta === 0) return "Today";
  if (delta < 0) {
    const late = -delta;
    return `${late} ${late === 1 ? "day" : "days"} overdue`;
  }
  return `In ${delta} ${delta === 1 ? "day" : "days"}`;
}

/**
 * One task row: the details area holding the linked title with its status badge
 * opposite, the slash-separated ancestry of its actual client, engagement and
 * (optional) project as working links and its owner with initials and priority;
 * then the deadline block with the relative wording above the calendar-marked
 * exact stored day. The date is a semantic `time` holding the stored calendar
 * day with readable text, so a day reads the same here as in the introduction
 * and both group captions. Every stored value is escaped and the title link
 * points at the existing detail page, with the task id encoded as one URL
 * segment.
 */
function renderTaskRow(task: Task, snapshot: Snapshot, today: string): string {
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
  const relative = relativeDeadline(today, dueDate);
  const relativeHtml =
    relative === ""
      ? ""
      : `<strong class="deadline-word" data-deadline>${escapeHtml(relative)}</strong>`;
  return [
    `<li class="row due-row" data-row data-record-id="${escapeHtml(task.id)}">`,
    `<div class="details">`,
    `<span class="rowtop"><span class="target" data-field-label="Task"><span class="field-label">Task</span> <span class="field-value" data-field-value="Task">${titleLink(
      `/tasks/${encodeURIComponent(task.id)}`,
      task.title,
    )}</span></span> ${field("Status", statusBadge(task.status))}</span>`,
    `<span class="ancestry">${ancestry.join(separator)}</span>`,
    `<span class="facts">${owner} ${field("Priority", `${priorityGlyph(task.priority)} ${escapeHtml(enumLabel(task.priority))}`)}</span>`,
    `</div>`,
    `<div class="deadline">${relativeHtml}<span class="field date" data-field-label="Due"><span class="field-label">Due</span> <span class="field-value" data-field-value="Due"><span class="glyph" data-icon="calendar">${icon("calendar")}</span>${time(dueDate)}</span></span></div>`,
    `</li>`,
  ].join("");
}

/** The singular or plural count wording for one printed tally. */
function countWording(count: number, one: string, many: string): string {
  return `${count} ${count === 1 ? one : many}`;
}

/**
 * One group panel: a separately marked visible heading carrying its own numeric
 * count chip, its applicable range caption, then the rows -- or, for an empty
 * group, the group's explanatory sentence. The count is derived from the rows
 * the panel draws in both branches, and the band keeps its own `id` so the
 * shared group-heading tint rules reach it. `caption` is already-composed
 * markup (the shared `time` helper's output), so it is placed as given and
 * never escaped a second time; only the title and the empty sentence are plain
 * text, escaped here.
 */
function renderGroup(
  title: string,
  id: string,
  caption: string,
  tasks: readonly Task[],
  snapshot: Snapshot,
  empty: string,
  today: string,
): string {
  const count = tasks.length;
  const heading = [
    `<div class="grouphead">`,
    `<h2 data-group-heading="${escapeHtml(title)}"><i aria-hidden="true"></i><span class="group-title" data-group-title>${escapeHtml(title)}</span> <span class="count" data-group-count aria-hidden="true">${count}</span><span class="visually-hidden" data-group-count-said>${escapeHtml(countWording(count, "task", "tasks"))}</span></h2>`,
    `<p class="range" data-range="${escapeHtml(title)}">${caption}</p>`,
    `</div>`,
  ].join("");
  if (tasks.length === 0) {
    return `<section class="group due-group panel" id="${id}" data-group="${escapeHtml(title)}">${heading}<p data-group-empty="${escapeHtml(title)}">${escapeHtml(empty)}</p></section>`;
  }
  return [
    `<section class="group due-group panel" id="${id}" data-group="${escapeHtml(title)}">`,
    heading,
    `<ul class="rows due-list">`,
    ...tasks.map((task) => renderTaskRow(task, snapshot, today)),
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

/** One calendar day tile: its weekday or Today, unpadded number, month note. */
function renderCalendarDay(day: string, today: string, tasks: number): string {
  const readable = readableDate(day);
  const [weekday, number, month, year] = readable.split(" ");
  const isToday = day === today;
  const previous = addCalendarDays(day, -1);
  const monthChanges = previous.slice(0, 7) !== day.slice(0, 7);
  const dayNumber = Number(number);
  const classes = ["calendar-day"];
  if (isToday) classes.push("today");
  if (monthChanges) classes.push("new-month");
  const said = ` ${month} ${year}, ${tasks === 0 ? "no tasks" : countWording(tasks, "task", "tasks")}`;
  // The date label starts on the tile's own text so a screen reader announcing
  // the date hears the month and year beside the words and number it reads.
  const monthNote =
    monthChanges && !isToday
      ? `<small class="calendar-month" aria-hidden="true">${escapeHtml(month ?? "")}</small>`
      : "";
  return [
    `<li class="${classes.join(" ")}" data-calendar-day data-calendar-date="${escapeHtml(day)}" data-calendar-tasks="${tasks}"${isToday ? ' data-calendar-today aria-current="date"' : ""}${monthChanges ? " data-calendar-month" : ""}${tasks > 0 ? " data-calendar-occupied" : ""}>`,
    `<time datetime="${escapeHtml(day)}" title="${escapeHtml(readable)}"><span>${isToday ? "Today" : escapeHtml(weekday ?? "")}</span><b>${escapeHtml(String(dayNumber))}</b>${monthNote}</time>`,
    `<span class="visually-hidden" data-calendar-said>${escapeHtml(said)}</span>`,
    tasks > 0 ? `<i class="calendar-marker" aria-hidden="true" data-calendar-marker></i>` : "",
    `</li>`,
  ].join("");
}

/** The day tiles of the rolling window, with the shared label and range. */
function renderCalendar(today: string, lastDueSoon: string, tasks: readonly Task[]): string {
  const byDay = new Map<string, number>();
  for (const task of tasks) {
    const day = task.dueDate ?? "";
    if (day === "") continue;
    byDay.set(day, (byDay.get(day) ?? 0) + 1);
  }
  const days: string[] = [];
  for (let offset = 0; offset <= DUE_SOON_DAYS; offset += 1) {
    days.push(addCalendarDays(today, offset));
  }
  const total = [...byDay.values()].reduce((sum, count) => sum + count, 0);
  const todayCount = byDay.get(today) ?? 0;
  const label = enumLabel("due_soon");
  return [
    `<section class="overview due-calendar" data-due-calendar aria-labelledby="due-calendar-title">`,
    `<div class="overview-title"><span class="glyph" data-icon="calendar">${icon("calendar")}</span><h2 id="due-calendar-title" data-calendar-title>${escapeHtml(label)}</h2></div>`,
    `<p class="calendar-range" data-calendar-range>${duesoonRange(today, lastDueSoon)}</p>`,
    `<ol class="days" aria-label="Tasks by due date">`,
    ...days.map((day) => renderCalendarDay(day, today, byDay.get(day) ?? 0)),
    `</ol>`,
    `<div class="overview-foot"><span data-calendar-total><i class="marker" aria-hidden="true"></i>${escapeHtml(countWording(total, "task due", "tasks due"))}</span><span data-calendar-due-today>${escapeHtml(`${todayCount} due today`)}</span></div>`,
    `</section>`,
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
 * value still narrows the list to nothing. The page heading carries the one
 * scoped Add task action; the calendar, filter and both groups all derive from
 * the same selected tasks.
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
  const summary = [
    `<div class="due-summary" data-due-summary>`,
    renderFilterForm(layout.clients, ownerOptionsOf(unfiltered), owner, clientId),
    renderCalendar(today, lastDueSoon, selected.dueSoon),
    `</div>`,
  ].join("\n");
  const body = [
    summary,
    renderGroup(
      "Overdue",
      "overdue",
      `Before ${time(today, false)}`,
      selected.overdue,
      snapshot,
      "No tasks are overdue for this filter.",
      today,
    ),
    renderGroup(
      enumLabel("due_soon"),
      "due-soon",
      duesoonRange(today, lastDueSoon),
      selected.dueSoon,
      snapshot,
      "No tasks are due in this range for this filter.",
      today,
    ),
  ].join("\n");
  return renderPage("Due", body, {
    ...layout,
    renderHeading: (h1Html: string) => [
      `<div class="due-head">`,
      `<div class="due-head-row">${h1Html}<p class="due-start">${primaryAddLink(creationHref, "Add task")}</p></div>`,
      `<p class="due-intro" data-due-introduction>Tasks needing attention as of ${time(today)}.</p>`,
      `</div>`,
    ].join("\n"),
  });
}
