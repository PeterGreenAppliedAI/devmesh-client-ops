/**
 * The home dashboard: what needs attention across every client, computed from
 * one full stored snapshot.
 *
 * The selector is pure and takes its reference date as an injected clock, so a
 * caller (a test, or the server) chooses "today" rather than a module reading
 * it. Dates are calendar days: they are parsed and compared as YYYY-MM-DD
 * strings, so a task due yesterday stays overdue across the night and a task
 * due today is not "overdue" because a 24-hour interval has not elapsed. The
 * server hands this module the day from its own local calendar.
 *
 * Nothing here reads or writes the store: the snapshot is the read, and the
 * result is a fresh value, so a dashboard render cannot mutate a record.
 *
 * The board keeps the six original attention sections in their order and adds
 * the sections the owner asked for: high-priority actionable tasks, waiting
 * tasks, open follow-ups, recent activity and the unfinished engagements. A
 * record may qualify for more than one section (a dated waiting task is both
 * overdue/due soon and waiting), but it is listed at most once within any one
 * section.
 */
import { isEffectivelyArchived, type ArchiveState } from "./archive.ts";
import { selectRecentActivity, type ActivityEvent, type ActivityTargetKind } from "./activity.ts";
import { createStartHref } from "./create-start-pages.ts";
import { escapeHtml, renderPage, type Page } from "./html.ts";
import type { Snapshot, Task, WorkItem } from "./store.ts";
import { dueLabel, enumLabel, readableDate, statusBadge } from "./ui-values.ts";
import { link, showValue } from "./work-pages.ts";

/** The attention sections, in the order the home page shows them. */
export type DashboardSectionKind =
  | "overdue"
  | "due_soon"
  | "blocker"
  | "question"
  | "commitment"
  | "waiting"
  | "high_priority"
  | "waiting_tasks"
  | "follow_up"
  | "recent_activity"
  | "engagement";

/** How many calendar days ahead of today "due soon" extends (today + 7). */
export const DUE_SOON_DAYS = 7;

/**
 * One qualifying record: where it links, what it says and who owns it.
 *
 * A task or item row links its own record and its actual client, engagement
 * and (when it has one) project. An engagement row (kind "engagement") links
 * its engagement and client. A recent-activity row (kind "activity") links its
 * current target record, its client and (unless the target is a client) its
 * engagement.
 */
export interface DashboardRow {
  readonly kind: "task" | "item" | "engagement" | "activity";
  readonly id: string;
  readonly title: string;
  /** The record's detail URL, internal and already escaped. */
  readonly href: string;
  readonly clientId: string;
  readonly clientName: string;
  readonly engagementId: string;
  readonly engagementName: string;
  /** The actual project the record belongs to, when it has one. */
  readonly projectId?: string;
  readonly projectName?: string;
  /** The task's due date, or the work item's kind text; shown as-is. */
  readonly detail: string;
  /** For a task, its status and priority; for an item, its kind and state. */
  readonly badges: readonly string[];
  /** For a recent-activity row, the action performed. */
  readonly action?: string;
  /** For a recent-activity row, the record family of its current target. */
  readonly targetKind?: ActivityTargetKind;
  /** The task or work item's stored owner, shown as the actual owner. */
  readonly owner?: string;
}

/** One section: its kind, title, rows (in display order) and range text. */
export interface DashboardSection {
  readonly kind: DashboardSectionKind;
  readonly title: string;
  readonly rows: readonly DashboardRow[];
  /**
   * The actual calendar range the section covers, such as
   * "2026-11-22 to 2026-11-29", or null for a section that has no range.
   */
  readonly range: string | null;
  /**
   * False for a section whose rows are not workspace records needing attention
   * (recent activity and the engagement overview), so its empty state says so
   * rather than offering the client list as a next step.
   */
  readonly attention?: boolean;
}

/** The dashboard's result: the reference day and the sections in order. */
export interface Dashboard {
  readonly today: string;
  readonly sections: readonly DashboardSection[];
}

const SECTION_TITLES: Readonly<Record<DashboardSectionKind, string>> = Object.freeze({
  overdue: "Overdue tasks",
  due_soon: "Tasks due soon",
  blocker: "Open blockers",
  question: "Open questions",
  commitment: "Open commitments",
  waiting: "Open waiting items",
  high_priority: "High-priority tasks",
  waiting_tasks: "Waiting tasks",
  follow_up: "Open follow-ups",
  recent_activity: "Recent activity",
  engagement: "Engagements in progress",
});

/** The work-item kinds that have their own attention section; decisions do not. */
const ITEM_SECTION_KINDS: ReadonlySet<string> = new Set([
  "blocker",
  "question",
  "commitment",
  "waiting",
  "follow_up",
]);

/**
 * The task statuses that count as actionable: high-priority tasks are shown
 * only when open or in progress, never when waiting or done.
 */
const ACTIONABLE_TASK_STATUSES: ReadonlySet<string> = new Set(["open", "in_progress"]);

/** The engagement statuses that are unfinished: planned, active and on hold. */
const UNFINISHED_ENGAGEMENT_STATUSES: ReadonlySet<string> = new Set([
  "planned",
  "active",
  "on_hold",
]);

/**
 * True when `value` is a real YYYY-MM-DD calendar date. The selector compares
 * dates as strings, which only orders correctly for well-formed dates, so an
 * unexpected stored value is refused rather than silently misordered.
 */
export function isCalendarDate(value: string): boolean {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!match) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (month < 1 || month > 12) return false;
  const monthLength = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month - 1];
  const leap = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
  const limit = month === 2 && leap ? 29 : monthLength;
  return day >= 1 && day <= limit;
}

/** The calendar day `days` days after `date`; negative values go backwards. */
export function addCalendarDays(date: string, days: number): string {
  const year = Number(date.slice(0, 4));
  const month = Number(date.slice(5, 7));
  const day = Number(date.slice(8, 10));
  // Date.UTC is pure calendar arithmetic; the result is read back through the
  // UTC getters so no local time zone can shift the day. Date.UTC maps years
  // 0-99 to 1900-1999, so `new Date(0)` is first given the literal year through
  // setUTCFullYear (with the time of day kept), then the day offset is added.
  const shifted = new Date(0);
  shifted.setUTCFullYear(year, month - 1, day);
  shifted.setUTCDate(shifted.getUTCDate() + days);
  const yyyy = String(shifted.getUTCFullYear()).padStart(4, "0");
  const mm = String(shifted.getUTCMonth() + 1).padStart(2, "0");
  const dd = String(shifted.getUTCDate()).padStart(2, "0");
  return `${yyyy}-${mm}-${dd}`;
}

/**
 * The server's local calendar day as YYYY-MM-DD. Local getters are used on
 * purpose: the day the server's own calendar shows is the reference the owner
 * asked for, not a UTC day that may differ near midnight.
 */
export function localCalendarToday(now: Date = new Date()): string {
  const yyyy = String(now.getFullYear()).padStart(4, "0");
  const mm = String(now.getMonth() + 1).padStart(2, "0");
  const dd = String(now.getDate()).padStart(2, "0");
  return `${yyyy}-${mm}-${dd}`;
}

function byId<T extends { readonly id: string }>(records: readonly T[]): Map<string, T> {
  return new Map(records.map((record) => [record.id, record]));
}

/**
 * True when `at` is a canonical UTC instant (YYYY-MM-DDTHH:MM:SS.mmmZ). The
 * dashboard orders activity by this stored text, which only compares
 * chronologically for that exact shape, so any other value is refused.
 */
function isCanonicalInstant(text: string): boolean {
  return /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(text) && text.length === 24;
}

/** The detail route path of a record family's current target. */
function targetHref(kind: ActivityTargetKind, id: string): string {
  const family = kind === "item" ? "items" : `${kind}s`;
  return `/${family}/${encodeURIComponent(id)}`;
}

/** The current display title of a record family's target. */
function targetTitle(
  kind: ActivityTargetKind,
  record: { readonly title?: string; readonly name?: string },
): string {
  if (kind === "client" || kind === "engagement" || kind === "project") {
    return record.name ?? "";
  }
  return record.title ?? "";
}

/**
 * The task statuses that count as unfinished work for the date groups.
 */
const DUE_TASK_STATUSES: ReadonlySet<string> = new Set(["open", "in_progress", "waiting"]);

/**
 * Select the tasks needing attention at one reference day: the overdue group
 * (every date before today) and the due-this-week group (today through today+7
 * inclusive).
 *
 * Only unfinished tasks (open, in progress, waiting) with a real calendar due
 * date qualify; done, undated, directly archived and effectively archived tasks
 * never do. A task with no project still belongs to its engagement and client,
 * so it qualifies like any other. A nonempty filter matches the stored owner
 * string or client id exactly, and both filters apply together; missing and
 * empty values mean "all" for that dimension, while an unknown nonempty value
 * matches nothing.
 *
 * The result holds the original task records, sorted into fresh arrays by
 * ascending due date then ascending id, so the snapshot itself is untouched.
 */
export function selectDueTasks(
  snapshot: Snapshot,
  referenceDate: string,
  filters: { readonly owner?: string; readonly clientId?: string } = {},
): { readonly overdue: readonly Task[]; readonly dueSoon: readonly Task[] } {
  if (!isCalendarDate(referenceDate)) {
    throw new Error(`reference date must be a YYYY-MM-DD calendar date, got ${JSON.stringify(referenceDate)}`);
  }
  const owner = filters.owner ?? "";
  const clientId = filters.clientId ?? "";
  const lastDueSoon = addCalendarDays(referenceDate, DUE_SOON_DAYS);
  const dated = snapshot.tasks.filter(
    (task) =>
      !isEffectivelyArchived(snapshot, task) &&
      DUE_TASK_STATUSES.has(task.status) &&
      task.dueDate !== undefined &&
      isCalendarDate(task.dueDate) &&
      (owner === "" || task.owner === owner) &&
      (clientId === "" || task.clientId === clientId),
  );
  return {
    overdue: dated
      .filter((task) => (task.dueDate as string) < referenceDate)
      .sort(compareTasks),
    dueSoon: dated
      .filter(
        (task) =>
          (task.dueDate as string) >= referenceDate &&
          (task.dueDate as string) <= lastDueSoon,
      )
      .sort(compareTasks),
  };
}

/**
 * Compute the attention sections from one snapshot at one reference day.
 *
 * Tasks are eligible for the date sections when they are open, in progress or
 * waiting and carry a due date; done and undated tasks never appear there.
 * Overdue is a date before today, due soon is today through today+7 inclusive
 * (eight calendar dates). High-priority tasks are open or in progress tasks of
 * high priority, dated or not, ordered by due date then id with undated tasks
 * last; normal and low tasks never fall back into this section. Waiting tasks
 * are every waiting task (dated or undated) and are eligible for the date
 * sections too. Items are eligible when their kind has a section and their
 * state is open; decisions have no section. Unfinished engagements are the
 * planned, active and on-hold ones, ordered by client name, engagement name
 * and id. Recent activity is the latest 20 visible events. Effectively
 * archived records (the record's own flag or any of its current ancestors')
 * are excluded throughout.
 *
 * Task groups are sorted by ascending due date (undated last), then by id.
 * Item groups keep the snapshot's own order, so the rows are exactly the
 * qualifying records in the order the store reported them, never truncated.
 */
export function selectDashboard(
  snapshot: Snapshot,
  referenceDate: string,
): Dashboard {
  // The date sections are exactly the unfiltered Due selection, so the home
  // counts and the Due page can never disagree about what needs attention. The
  // selector validates the reference day itself, once, for both callers.
  const due = selectDueTasks(snapshot, referenceDate);
  const state: ArchiveState = snapshot;
  const clients = byId(snapshot.clients);
  const engagements = byId(snapshot.engagements);
  const projects = byId(snapshot.projects);
  const lastDueSoon = addCalendarDays(referenceDate, DUE_SOON_DAYS);

  // The ancestry of a record: its client and its engagement. The store refuses
  // broken parent links on open, so a missing one is simply absent here.
  const ancestryOf = (
    record: { readonly clientId: string; readonly engagementId: string },
  ): { clientName: string; engagementName: string } | null => {
    const client = clients.get(record.clientId);
    const engagement = engagements.get(record.engagementId);
    if (client === undefined || engagement === undefined) return null;
    return { clientName: client.name, engagementName: engagement.name };
  };

  // The actual project a task or item belongs to, when its link resolves. A
  // record whose project is directly archived is itself effectively archived
  // and never reaches a row, so a shown project link always names a visible
  // project.
  const projectOf = (
    record: { readonly projectId?: string },
  ): { projectId: string; projectName: string } | null => {
    if (record.projectId === undefined) return null;
    const project = projects.get(record.projectId);
    if (project === undefined) return null;
    return { projectId: project.id, projectName: project.name };
  };

  const taskRow = (task: Snapshot["tasks"][number]): DashboardRow | null => {
    const names = ancestryOf(task);
    if (names === null) return null;
    const project = projectOf(task);
    const row: DashboardRow = {
      kind: "task",
      id: task.id,
      title: task.title,
      href: `/tasks/${encodeURIComponent(task.id)}`,
      clientId: task.clientId,
      clientName: names.clientName,
      engagementId: task.engagementId,
      engagementName: names.engagementName,
      detail: task.dueDate ?? "",
      badges: [task.status, task.priority],
      owner: task.owner,
    };
    return project === null ? row : { ...row, ...project };
  };

  const itemRow = (item: WorkItem): DashboardRow | null => {
    const names = ancestryOf(item);
    if (names === null) return null;
    const project = projectOf(item);
    const row: DashboardRow = {
      kind: "item",
      id: item.id,
      title: item.title,
      href: `/items/${encodeURIComponent(item.id)}`,
      clientId: item.clientId,
      clientName: names.clientName,
      engagementId: item.engagementId,
      engagementName: names.engagementName,
      detail: item.kind,
      badges: [item.kind, item.state],
      owner: "",
    };
    return project === null ? row : { ...row, ...project };
  };

  const engagementRow = (engagement: Snapshot["engagements"][number]): DashboardRow | null => {
    const client = clients.get(engagement.clientId);
    if (client === undefined) return null;
    return {
      kind: "engagement",
      id: engagement.id,
      title: engagement.name,
      href: `/engagements/${encodeURIComponent(engagement.id)}`,
      clientId: client.id,
      clientName: client.name,
      engagementId: engagement.id,
      engagementName: engagement.name,
      detail: engagement.status,
      badges: [engagement.status],
    };
  };

  const visibleTasks = snapshot.tasks.filter((task) => !isEffectivelyArchived(state, task));
  const overdueTasks = due.overdue;
  const dueSoonTasks = due.dueSoon;

  const highPriorityTasks = visibleTasks
    .filter((task) => task.priority === "high" && ACTIONABLE_TASK_STATUSES.has(task.status))
    .sort(compareTasks);

  const waitingTasks = visibleTasks
    .filter((task) => task.status === "waiting")
    .sort(compareTasks);

  const eligibleItems = snapshot.items.filter(
    (item) =>
      item.state === "open" &&
      ITEM_SECTION_KINDS.has(item.kind) &&
      !isEffectivelyArchived(state, item),
  );

  const unfinishedEngagements = snapshot.engagements
    .filter(
      (engagement) =>
        UNFINISHED_ENGAGEMENT_STATUSES.has(engagement.status) &&
        !isEffectivelyArchived(state, engagement),
    )
    .sort((left, right) => {
      const clientA = clients.get(left.clientId)?.name ?? "";
      const clientB = clients.get(right.clientId)?.name ?? "";
      if (clientA < clientB) return -1;
      if (clientA > clientB) return 1;
      if (left.name < right.name) return -1;
      if (left.name > right.name) return 1;
      if (left.id < right.id) return -1;
      if (left.id > right.id) return 1;
      return 0;
    });

  // The recent-activity rows resolve each visible event's current target, so
  // the label and links are the record as it is now, never a stored history.
  const activityRow = (event: ActivityEvent): DashboardRow | null => {
    const kind = event.targetKind;
    const records = snapshot[`${kind}s` as keyof Snapshot] as
      | readonly { id: string }[]
      | undefined;
    if (records === undefined) return null;
    const record = records.find((candidate) => candidate.id === event.targetId);
    if (record === undefined) return null;
    const target = record as unknown as {
      readonly id: string;
      readonly title?: string;
      readonly name?: string;
      readonly clientId?: string;
      readonly engagementId?: string;
    };
    // A client has no parent; every other family carries its client and
    // engagement links, while a project names only its engagement and reaches
    // its client through the engagement's own stored link, exactly as the
    // archive helpers do. An engagement is its own record: its engagement id
    // is the target id itself, never a link field it does not carry.
    const engagementId =
      kind === "client" ? "" : kind === "engagement" ? target.id : target.engagementId ?? "";
    const clientId =
      kind === "client"
        ? target.id
        : kind === "engagement"
          ? target.clientId ?? ""
          : target.clientId ?? engagements.get(engagementId)?.clientId ?? "";
    const client = clients.get(clientId);
    const engagement = engagements.get(engagementId);
    if (client === undefined) return null;
    if (kind !== "client" && engagement === undefined) return null;
    return {
      kind: "activity",
      id: String(event.id),
      title: targetTitle(kind, target),
      href: targetHref(kind, event.targetId),
      clientId: client.id,
      clientName: client.name,
      engagementId,
      engagementName: engagement?.name ?? "",
      detail: event.at,
      badges: [kind],
      action: event.action,
      targetKind: kind,
    };
  };
  // A stored timestamp that cannot be ordered would silently misorder the
  // activity, so it is refused rather than guessed at; the response boundary
  // then answers with its generic 500.
  const journal = snapshot.activity ?? [];
  if (!journal.every((event) => isCanonicalInstant(event.at))) {
    throw new Error("stored activity timestamp is not a canonical UTC instant");
  }
  const activityRows = selectRecentActivity(snapshot)
    .map(activityRow)
    .filter((row): row is DashboardRow => row !== null);

  const rowsOf = (
    tasks: readonly Snapshot["tasks"][number][],
    items: readonly WorkItem[] = [],
    engagements: readonly Snapshot["engagements"][number][] = [],
  ): readonly DashboardRow[] => [
    ...tasks.map(taskRow).filter((row): row is DashboardRow => row !== null),
    ...items.map(itemRow).filter((row): row is DashboardRow => row !== null),
    ...engagements.map(engagementRow).filter((row): row is DashboardRow => row !== null),
  ];

  const itemRows = (kind: string): readonly DashboardRow[] =>
    rowsOf([], eligibleItems.filter((item) => item.kind === kind));

  return {
    today: referenceDate,
    sections: [
      {
        kind: "overdue",
        title: SECTION_TITLES.overdue,
        rows: rowsOf(overdueTasks),
        // Overdue spans every date before today; its actual range runs from the
        // earliest overdue due date through yesterday.
        range:
          overdueTasks.length === 0
            ? null
            : `${overdueTasks[0].dueDate} to ${addCalendarDays(referenceDate, -1)}`,
      },
      {
        kind: "due_soon",
        title: SECTION_TITLES.due_soon,
        rows: rowsOf(dueSoonTasks),
        range: `${referenceDate} to ${lastDueSoon}`,
      },
      {
        kind: "blocker",
        title: SECTION_TITLES.blocker,
        rows: itemRows("blocker"),
        range: null,
      },
      {
        kind: "question",
        title: SECTION_TITLES.question,
        rows: itemRows("question"),
        range: null,
      },
      {
        kind: "commitment",
        title: SECTION_TITLES.commitment,
        rows: itemRows("commitment"),
        range: null,
      },
      {
        kind: "waiting",
        title: SECTION_TITLES.waiting,
        rows: itemRows("waiting"),
        range: null,
      },
      {
        kind: "high_priority",
        title: SECTION_TITLES.high_priority,
        rows: rowsOf(highPriorityTasks),
        range: null,
      },
      {
        kind: "waiting_tasks",
        title: SECTION_TITLES.waiting_tasks,
        rows: rowsOf(waitingTasks),
        range: null,
      },
      {
        kind: "follow_up",
        title: SECTION_TITLES.follow_up,
        rows: itemRows("follow_up"),
        range: null,
      },
      {
        kind: "recent_activity",
        title: SECTION_TITLES.recent_activity,
        rows: activityRows,
        range: null,
        attention: false,
      },
      {
        kind: "engagement",
        title: SECTION_TITLES.engagement,
        rows: rowsOf([], [], unfinishedEngagements),
        range: null,
        attention: false,
      },
    ],
  };
}

/**
 * Ascending due date, then ascending id, for a task-like row. Undated tasks
 * sort after every dated one, as the owner asked.
 */
function compareTasks(
  left: { readonly dueDate?: string; readonly id: string },
  right: { readonly dueDate?: string; readonly id: string },
): number {
  const a = left.dueDate ?? null;
  const b = right.dueDate ?? null;
  if (a !== b) {
    if (a === null) return 1;
    if (b === null) return -1;
    return a < b ? -1 : 1;
  }
  if (left.id < right.id) return -1;
  if (left.id > right.id) return 1;
  return 0;
}

/**
 * The past-tense wording of each stored activity action token. A token the
 * table does not know is shown exactly as it is stored, so an unexpected
 * action never disappears from the journal.
 */
const ACTION_LABELS: Readonly<Record<string, string>> = Object.freeze({
  create: "Created",
  edit: "Edited",
  archive: "Archived",
  restore: "Restored",
});

/** A stored action token as the sentence people read. */
function actionLabel(action: string): string {
  return ACTION_LABELS[action] ?? action;
}

const ACTIVITY_WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"] as const;
const ACTIVITY_MONTHS = [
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
 * One canonical UTC instant as the calendar day and hour people read: the
 * stored components are read directly, through UTC arithmetic for the weekday,
 * so no local time zone can shift either the day or the hour. The result is
 * `Ddd D Mon YYYY, HH:mm UTC`, never a locale-formatted string.
 */
function activityTime(instant: string): string {
  const year = Number(instant.slice(0, 4));
  const month = Number(instant.slice(5, 7));
  const date = Number(instant.slice(8, 10));
  const at = new Date(0);
  at.setUTCFullYear(year, month - 1, date);
  const hours = instant.slice(11, 13);
  const minutes = instant.slice(14, 16);
  return `${ACTIVITY_WEEKDAYS[at.getUTCDay()]} ${date} ${ACTIVITY_MONTHS[month - 1]} ${instant.slice(0, 4)}, ${hours}:${minutes} UTC`;
}

/** One stored calendar day as a semantic `time`, both parts escaped. */
function dayTime(day: string): string {
  return `<time datetime="${escapeHtml(day)}">${escapeHtml(readableDate(day))}</time>`;
}

/**
 * An attention badge for one dated task at the reference day, or nothing when
 * the task needs no attention. The label comes from `dueLabel`, so the badge
 * and the groups always agree; the tone class follows the label through the
 * shared badge vocabulary.
 */
function attentionBadge(row: DashboardRow, today: string): string {
  if (row.kind !== "task") return "";
  const label = dueLabel(row.badges[0] ?? "", row.detail === "" ? undefined : row.detail, today);
  if (label === "") return "";
  return statusBadge(label === "Overdue" ? "overdue" : "due_soon");
}

/** The engagement creation link one active client offers, in stored order. */
function addClientEngagement(clientId: string, clientName: string): string {
  return `<li>${link(`/clients/${encodeURIComponent(clientId)}/engagements/new`, `Add engagement for ${clientName}`)}</li>`;
}

/** The leading Add action of one section, before its rows or its empty copy. */
function sectionAdd(
  section: DashboardSection,
  snapshot: Snapshot,
): string {
  const family =
    ADDABLE_TASK_SECTIONS.has(section.kind) ? "task" : ADDABLE_ITEM_SECTIONS.has(section.kind) ? "work-item" : null;
  if (family !== null) {
    const label = family === "task" ? "Add task" : "Add work item";
    return `<p class="section-add"><a class="action-secondary" href="${escapeHtml(createStartHref(family))}">${label}</a></p>`;
  }
  if (section.kind !== "engagement") return "";
  const active = snapshot.clients.filter((client) => !isEffectivelyArchived(snapshot, client));
  if (active.length === 0) {
    return `<p class="section-add">${link("/clients/new", "Add client")} to start an engagement.</p>`;
  }
  return `<p class="section-add">Add an engagement for</p><ul class="section-add-list">${active
    .map((client) => addClientEngagement(client.id, client.name))
    .join("")}</ul>`;
}

/** The task sections whose rows are tasks and which offer the task chooser. */
const ADDABLE_TASK_SECTIONS: ReadonlySet<DashboardSectionKind> = new Set([
  "overdue",
  "due_soon",
  "high_priority",
  "waiting_tasks",
]);

/** The work-item sections whose rows are items and which offer the item chooser. */
const ADDABLE_ITEM_SECTIONS: ReadonlySet<DashboardSectionKind> = new Set([
  "blocker",
  "question",
  "commitment",
  "waiting",
  "follow_up",
]);

/** The empty-state sentence for a section: nothing needs attention there. */
function emptyMessage(section: DashboardSection): string {
  switch (section.kind) {
    case "overdue":
      return "No tasks are overdue. Nothing needs attention here.";
    case "due_soon":
      return "No tasks are due in this range. Nothing needs attention here.";
    case "recent_activity":
      return "No recorded activity yet. Creating, editing, archiving or restoring a record adds an entry here.";
    case "engagement":
      return "No unfinished engagements (planned, active or on hold).";
    default:
      return `No open ${section.title.replace(/^Open /, "").toLowerCase()} here. Nothing needs attention here.`;
  }
}

/** The trailing next-step link of an empty section. */
function emptyNextStep(section: DashboardSection): string {
  if (section.kind === "recent_activity") return `\n<p>${link("/clients", "Open Clients")}</p>`;
  if (section.attention === false) return "";
  return `\n<p>${link("/clients", "Browse clients")}</p>`;
}

/** One row's ancestry: its client, engagement and optional project, linked. */
function ancestry(row: DashboardRow): string {
  const client = `client ${link(`/clients/${encodeURIComponent(row.clientId)}`, row.clientName)}`;
  const engagement = `engagement ${link(`/engagements/${encodeURIComponent(row.engagementId)}`, row.engagementName)}`;
  const project =
    row.projectId === undefined
      ? ""
      : `<span class="ancestry-project">project ${link(`/projects/${encodeURIComponent(row.projectId)}`, row.projectName ?? "")}</span>`;
  return `<span class="ancestry">${client} · ${engagement}${project === "" ? "" : ` · ${project}`}</span>`;
}

/**
 * One task or item row as a compact row: its record link, then the human
 * status badge, the plain enum labels of its other stored values, the actual
 * owner and its linked ancestry. A task's due date is a semantic `time`; an
 * item's kind is plain text.
 */
function renderRecordRow(row: DashboardRow, today: string): string {
  const status = row.kind === "task" ? row.badges[0] : row.badges[1];
  const other = row.kind === "task" ? enumLabel(row.badges[1] ?? "") : enumLabel(row.badges[0] ?? "");
  const attention = attentionBadge(row, today);
  const detail =
    row.kind === "task"
      ? row.detail === ""
        ? `<span class="detail">no due date</span>`
        : `<span class="detail">due ${dayTime(row.detail)}</span>`
      : `<span class="detail">${escapeHtml(other)}</span>`;
  const owner =
    row.kind === "task"
      ? `<span class="owner">owner ${showValue(row.owner ?? "")}</span>`
      : "";
  return [
    `<li class="row">`,
    link(row.href, row.title),
    ` ${statusBadge(status)}`,
    attention === "" ? "" : ` ${attention}`,
    ` ${detail}`,
    row.kind === "task" ? ` <span class="priority">${escapeHtml(other)} priority</span>` : "",
    owner === "" ? "" : ` ${owner}`,
    ` ${ancestry(row)}`,
    `</li>`,
  ].join("");
}

/** One engagement row as a compact row: its link, its status and its client. */
function renderEngagementRow(row: DashboardRow): string {
  return [
    `<li class="row">`,
    link(row.href, row.title),
    ` ${statusBadge(row.detail)}`,
    ` <span class="ancestry">client ${link(`/clients/${encodeURIComponent(row.clientId)}`, row.clientName)}</span>`,
    `</li>`,
  ].join("");
}

/**
 * One recent-activity row as a compact row: the past-tense action, the current
 * target's record link with its current label, the instant as a semantic
 * `time` keeping the stored instant in `datetime`, and the ancestry links.
 */
function renderActivityRow(row: DashboardRow): string {
  const target = link(row.href, row.title);
  const client = link(`/clients/${encodeURIComponent(row.clientId)}`, row.clientName);
  const ancestryText =
    row.targetKind === "client"
      ? `client ${client}`
      : `client ${client} · engagement ${link(`/engagements/${encodeURIComponent(row.engagementId)}`, row.engagementName)}`;
  const at = `<time datetime="${escapeHtml(row.detail)}">${escapeHtml(activityTime(row.detail))}</time>`;
  return [
    `<li class="row">`,
    `<span class="action">${escapeHtml(actionLabel(row.action ?? ""))}</span> `,
    `<span class="target">${target}</span>`,
    ` ${at}`,
    ` <span class="ancestry">${ancestryText}</span>`,
    `</li>`,
  ].join("");
}

function renderRow(row: DashboardRow, today: string): string {
  switch (row.kind) {
    case "engagement":
      return renderEngagementRow(row);
    case "activity":
      return renderActivityRow(row);
    default:
      return renderRecordRow(row, today);
  }
}

/**
 * One section: its heading, its readable range, its leading Add action and
 * then either its compact rows or its empty sentence.
 */
function renderSection(section: DashboardSection, snapshot: Snapshot, today: string): string {
  const heading = `<h2>${escapeHtml(section.title)}</h2>`;
  const range =
    section.range === null
      ? ""
      : `<p class="range">${section.range
          .split(" to ")
          .map((end) => dayTime(end))
          .join(" to ")}</p>`;
  const add = sectionAdd(section, snapshot);
  if (section.rows.length === 0) {
    return `<section>${heading}${range}${add}<p>${escapeHtml(emptyMessage(section))}</p>${emptyNextStep(section)}</section>`;
  }
  return `<section>${heading}${range}${add}<ul class="rows">${section.rows.map((row) => renderRow(row, today)).join("")}</ul></section>`;
}

/**
 * Render the dashboard as a page. The snapshot is read once; the reference day
 * is the given clock's local calendar day, derived exactly once so a render
 * makes one clock call. The page is built through `renderPage` so the server
 * wraps it in the shared shell exactly as the other pages are, and every stored
 * value is escaped.
 */
export function renderDashboard(
  snapshot: Snapshot,
  now: Date = new Date(),
): Page {
  const dashboard = selectDashboard(snapshot, localCalendarToday(now));
  const countOf = (kind: DashboardSectionKind): number =>
    dashboard.sections.find((section) => section.kind === kind)?.rows.length ?? 0;
  const summary =
    `<p class="due-summary">${link(
      "/due",
      `${countOf("overdue")} overdue \u00b7 ${countOf("due_soon")} due this week`,
    )}</p>`;
  const body = [
    `<p class="as-of">Attention across the workspace as of ${dayTime(dashboard.today)}.</p>`,
    summary,
    ...dashboard.sections.map((section) => renderSection(section, snapshot, dashboard.today)),
  ].join("\n");
  return renderPage("Client operations", body);
}
