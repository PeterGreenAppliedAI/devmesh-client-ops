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
import { activityAge } from "./activity-age.ts";
import { isEffectivelyArchived, type ArchiveState } from "./archive.ts";
import { visibleRecords } from "./archive-pages.ts";
import { meetingHeadings } from "./meeting-labels.ts";
import {
  selectRecentActivity,
  type ActivityEditField,
  type ActivityEvent,
  type ActivityTargetKind,
} from "./activity.ts";
import { createStartHref } from "./create-start-pages.ts";
import {
  dataAttr,
  escapeHtml,
  primaryAddLink,
  renderPage,
  richLink,
  secondaryAction,
  secondaryAddLink,
  secondaryLink,
  type Page,
} from "./html.ts";
import { layoutContextFor } from "./layout.ts";
import { renderWeeklyPanel } from "./time-components.ts";
import { collisionIds, numberedLabel } from "./record-labels.ts";
import type { Client, Engagement, Meeting, Project, Snapshot, Task, WorkItem } from "./store.ts";
import { icon, priorityGlyph, type IconName } from "./ui-icons.ts";
import { dueLabel, enumLabel, readableDate, statusBadge, taskAttentionBadge } from "./ui-values.ts";
import { link, titleLink } from "./work-pages.ts";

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

/**
 * The shorter display labels the three lead agenda groups carry in their tinted
 * heading bands, as the approved Home reference writes them. The section titles
 * themselves stay as the selector names them, so the contract values that tests
 * and other callers read are unchanged.
 */
const GROUP_LABELS: Readonly<Partial<Record<DashboardSectionKind, string>>> = Object.freeze({
  overdue: "Overdue",
  due_soon: "Due soon",
  waiting_tasks: "Waiting",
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

/** The one sentence Home states when no attention group has a displayed row. */
const NOTHING_NEEDS_ATTENTION = "Nothing needs attention.";

/** The past-tense wording of each typed activity action. */
const ACTION_LABELS: Readonly<Record<string, string>> = Object.freeze({
  create: "Created",
  edit: "Edited",
  archive: "Archived",
  restore: "Restored",
});

/**
 * The plain-text wording of each saved edit field identifier, so one ordinary
 * edit names the fields it changed in its own stored order and never their
 * values. The table is a closed lookup built without a prototype: an identifier
 * outside it falls through to itself rather than to a language built-in.
 */
const EDIT_FIELD_LABELS: ReadonlyMap<string, string> = new Map<string, string>([
  ["name", "name"],
  ["background", "background"],
  ["contacts", "contacts"],
  ["stakeholders", "stakeholders"],
  ["requirements", "requirements"],
  ["objectives", "objectives"],
  ["title", "title"],
  ["priority", "priority"],
  ["owner", "owner"],
  ["context", "context"],
  ["kind", "kind"],
  ["date", "date"],
  ["notes", "notes"],
  ["transcript", "transcript"],
  ["dueDate", "due date"],
  ["hourlyRate", "hourly rate"],
  ["roundingRule", "rounding rule"],
  ["projectId", "project"],
  ["status", "status"],
  ["state", "state"],
] satisfies readonly (readonly [ActivityEditField, string])[]);

/** A saved field identifier as the words a reader meets, in plain text. */
function editFieldLabel(field: ActivityEditField): string {
  return EDIT_FIELD_LABELS.get(field) ?? field;
}

/**
 * One saved list of changed fields as plain text, in its own stored order and
 * never sorted or rewritten: one label alone, two joined with " and ", and
 * three or more with commas before a final " and ".
 */
function joinedFieldLabels(labels: readonly string[]): string {
  if (labels.length === 0) return "";
  if (labels.length === 1) return labels[0]!;
  if (labels.length === 2) return `${labels[0]} and ${labels[1]}`;
  return `${labels.slice(0, -1).join(", ")} and ${labels[labels.length - 1]}`;
}

/**
 * The plain-text description of one recorded event, derived from the event's
 * own saved detail and never from any current record value. A creation,
 * archive or restore reads its past-tense label; an edit without detail keeps
 * the legacy `Edited`; an edit with detail names the destination it moved a
 * workflow field to and the ordinary fields it changed, in the saved order,
 * with the movement first and the two phrases joined by a period. A task's
 * standalone note reads `Added note`; a meeting's transcript attachment reads
 * `Changed transcript`. The whole result is plain text, escaped by the caller.
 */
function activityActionText(event: ActivityEvent): string {
  const plain = ACTION_LABELS[event.action] ?? event.action;
  const detail = event.detail;
  if (event.action !== "edit" || detail === undefined) return plain;
  const fields = detail.fields;
  if (event.targetKind === "task" && fields.length === 1 && fields[0] === "notes") {
    return "Added note";
  }
  const movementField = fields.includes("status")
    ? "status"
    : fields.includes("state")
      ? "state"
      : undefined;
  const movement =
    movementField === undefined || detail.to === undefined
      ? ""
      : `${movementField === "status" ? "Moved to" : "Changed state to"} ${enumLabel(detail.to)}`;
  const ordinary = fields
    .filter((field) => field !== movementField && field !== "status" && field !== "state")
    .map(editFieldLabel);
  const changed = ordinary.length === 0 ? "" : `Changed ${joinedFieldLabels(ordinary)}`;
  if (movement === "" && changed === "") return plain;
  if (movement === "") return changed;
  if (changed === "") return movement;
  return `${movement}. ${changed}`;
}

/**
 * The request-local record lookups a dashboard render needs: the typed records
 * the selector's rows name, resolved once from the same snapshot the selection
 * read, so a row is rendered from its record's own fields and never from a
 * concatenated display string.
 */
interface RenderContext {
  /** The one reference day the whole page is rendered against. */
  readonly today: string;
  /** The one request clock the whole page is rendered against. */
  readonly now: Date;
  readonly tasks: ReadonlyMap<string, Task>;
  readonly items: ReadonlyMap<string, WorkItem>;
  readonly events: ReadonlyMap<string, ActivityEvent>;
  /** The engagements, projects and meetings the snapshot holds, by stored id. */
  readonly engagements: ReadonlyMap<string, Engagement>;
  readonly projects: ReadonlyMap<string, Project>;
  readonly meetings: ReadonlyMap<string, Meeting>;
  /**
   * The compact page heading of every visible meeting, keyed by stored meeting
   * id: the stored title alone when it is unique in the visible workspace and
   * `Title (Meeting #N)` when an exact namesake exists on any date. Home's
   * activity rows link this heading so the feed and the destination page agree.
   */
  readonly meetingHeadings: ReadonlyMap<string, string>;
  /** The ids whose exact stored name occurs on two visible records of one family. */
  readonly collidingClients: ReadonlySet<string>;
  readonly collidingEngagements: ReadonlySet<string>;
  readonly collidingProjects: ReadonlySet<string>;
  /** The active clients, in stored order, an engagement action can start from. */
  readonly activeClients: readonly Client[];
}

/** The sentence Home shows for a workspace with no active client at all. */
const ADD_CLIENT_PREREQUISITE = "Add a client before adding an engagement.";

/**
 * The active clients' engagement starts: one closed native `Add engagement`
 * disclosure, each link the client-scoped new-engagement GET with the id
 * encoded and the label escaped, in the stored order of the active clients.
 * With no active client it offers Add client beside the existing prerequisite
 * sentence instead of a disclosure with nothing in it.
 */
function engagementActions(context: RenderContext): string {
  if (context.activeClients.length === 0) {
    return [
      secondaryAction("/clients/new", "Add client", true),
      `<p>${escapeHtml(ADD_CLIENT_PREREQUISITE)}</p>`,
    ].join("\n");
  }
  const links = context.activeClients
    .map((client) =>
      `<li class="row">${secondaryLink(
        `/clients/${encodeURIComponent(client.id)}/engagements/new`,
        `Add engagement for ${client.name}`,
        true,
      )}</li>`,
    )
    .join("");
  return `<details class="add-engagement dropdown"><summary>Add engagement ${icon("down")}</summary><ul class="rows drop-panel">${links}</ul></details>`;
}

/**
 * The agenda footer: Add work item, then the client-scoped engagement starts,
 * or the client prerequisite when no client is active. Every destination is
 * offered once for the page, and the footer survives an empty agenda, so the
 * starts never depend on there being work to show.
 */
function homeActions(context: RenderContext): string {
  return [
    `<div class="home-actions" data-actions="agenda">`,
    secondaryAddLink(createStartHref("work-item"), "Add work item"),
    engagementActions(context),
    `</div>`,
  ].join("\n");
}

/**
 * The one UTC English long-date formatter: the platform spells the weekday and
 * month and orders the parts, so Home carries no second implementation of the
 * calendar parsing and weekday arithmetic `readableDate` already owns.
 */
const LONG_DATE = new Intl.DateTimeFormat("en-GB", {
  timeZone: "UTC",
  weekday: "long",
  day: "numeric",
  month: "long",
  year: "numeric",
});

/**
 * One already-selected calendar day written in long English form, such as
 * `Saturday, 5 December 2026`. The formatter reads the stored components through
 * UTC only, so formatting the day can never shift it, and the day it shows is
 * always the one the selection used.
 */
export function longDate(day: string): string {
  return LONG_DATE.format(new Date(`${day}T00:00:00.000Z`));
}

/** A stored calendar day as a semantic `time` element, both parts escaped. */
function dayTime(day: string): string {
  return `<time datetime="${escapeHtml(day)}">${escapeHtml(readableDate(day))}</time>`;
}

/**
 * A compact written date: the day and abbreviated month, with the year only when
 * it differs from the reference day's. The semantic `datetime` carries the exact
 * stored day and the `title` the accessible full date, so the short visible text
 * never costs the reader the real calendar day.
 */
function compactDay(day: string, today: string): string {
  const readable = readableDate(day);
  const parts = readable.split(" ");
  const sameYear = day.slice(0, 4) === today.slice(0, 4);
  const text = sameYear ? `${parts[1]} ${parts[2]}` : `${parts[1]} ${parts[2]} ${parts[3]}`;
  return `<time datetime="${escapeHtml(day)}" title="${escapeHtml(readable)}">${escapeHtml(text)}</time>`;
}

/**
 * The inclusive due-soon window as one written calendar range, both endpoints
 * spelled in full English with their year: each endpoint is its own semantic
 * `time` carrying the stored ISO day and its weekday-less readable words, and
 * the two are joined by a spaced en dash. The formatter is the one path the
 * summary tile and the agenda caption share, so both always name the same
 * rolling window.
 */
function dueSoonRange(today: string): string {
  const from = today;
  const to = addCalendarDays(today, DUE_SOON_DAYS);
  return `${rangeDay(from)} – ${rangeDay(to)}`;
}

/** One endpoint of a calendar range: its stored ISO day and its readable words. */
function rangeDay(day: string): string {
  const readable = readableDate(day);
  const words = readable.split(" ").slice(1).join(" ");
  return `<time datetime="${escapeHtml(day)}" title="${escapeHtml(readable)}">${escapeHtml(words)}</time>`;
}

/**
 * A section's two range endpoints. A due-soon band names the whole rolling
 * calendar window in full dates; every overdue band keeps its compact written
 * range derived from the earliest overdue task and the day before today, never
 * from the selector's display string.
 */
function rangeMarkup(section: DashboardSection, context: RenderContext): string {
  if (section.range === null) return "";
  if (section.kind === "due_soon") {
    return `<span class="range" data-field="range">${dueSoonRange(context.today)}</span>`;
  }
  if (section.kind === "overdue") {
    const first = section.rows[0];
    const start = first === undefined ? undefined : context.tasks.get(first.id)?.dueDate;
    if (start === undefined || start === "") return "";
    const to = addCalendarDays(context.today, -1);
    return `<span class="range" data-field="range">${compactDay(start, context.today)}–${compactDay(to, context.today)}</span>`;
  }
  return "";
}

/**
 * The record's ancestry as one slash-separated line of working links: its actual
 * client, its engagement and, when it has one, its project. The separators are
 * decorative spans, so a reader following the line moves from the client
 * through the engagement to the project, exactly as the approved Home reference
 * writes it.
 */
/** The three hierarchy families a record's ancestry is made of. */
type HierarchyFamily = "Client" | "Engagement" | "Project";

/** One hierarchy level: its family, stored id, unmodified name and detail route. */
interface HierarchyLevel {
  readonly family: HierarchyFamily;
  readonly id: string;
  readonly name: string;
  readonly href: string;
}

/** One hierarchy with its resolved display labels, kept apart from the stored names. */
interface Hierarchy {
  readonly levels: readonly HierarchyLevel[];
  readonly labels: readonly string[];
  /** True when at least two levels share a name or a level collides in its family. */
  readonly ambiguous: boolean;
}

/**
 * The colliding ids of one hierarchy family, computed once per render from the
 * effectively visible records of that family alone.
 */
function collisionsOf(family: HierarchyFamily, context: RenderContext): ReadonlySet<string> {
  if (family === "Client") return context.collidingClients;
  if (family === "Engagement") return context.collidingEngagements;
  return context.collidingProjects;
}

/**
 * Resolve one hierarchy's display labels from its actual levels. A hierarchy is
 * ambiguous when fewer distinct exact names survive than it has levels, so two
 * of its own levels share a name, or when any represented level belongs to its
 * family's duplicate set; an ambiguous hierarchy numbers every level it shows,
 * and an ordinary one keeps the unmodified stored names.
 */
function hierarchyOf(levels: readonly HierarchyLevel[], context: RenderContext): Hierarchy {
  const names = new Set(levels.map((level) => level.name));
  const ambiguous =
    names.size < levels.length ||
    levels.some((level) => collisionsOf(level.family, context).has(level.id));
  const labels = levels.map((level) =>
    ambiguous ? numberedLabel(level.family, level.id, level.name) : level.name,
  );
  return { levels, labels, ambiguous };
}

/** One record's actual client, engagement and optional project, in that order. */
function clientLevel(row: DashboardRow): HierarchyLevel {
  return {
    family: "Client",
    id: row.clientId,
    name: row.clientName,
    href: `/clients/${encodeURIComponent(row.clientId)}`,
  };
}

function engagementLevel(row: DashboardRow): HierarchyLevel {
  return {
    family: "Engagement",
    id: row.engagementId,
    name: row.engagementName,
    href: `/engagements/${encodeURIComponent(row.engagementId)}`,
  };
}

function projectLevel(project: { readonly id: string; readonly name: string }): HierarchyLevel {
  return {
    family: "Project",
    id: project.id,
    name: project.name,
    href: `/projects/${encodeURIComponent(project.id)}`,
  };
}

/**
 * The record's ancestry as one slash-separated line of working links: its actual
 * client, its engagement and, when it has one, its project. The separators are
 * decorative spans, so a reader following the line moves from the client
 * through the engagement to the project, exactly as the approved Home reference
 * writes it. The labels are resolved from the render's request-local collision
 * sets, so coincident levels name themselves and ordinary ones stay unchanged.
 */
function ancestry(row: DashboardRow, context: RenderContext): string {
  const levels: HierarchyLevel[] = [clientLevel(row), engagementLevel(row)];
  if (row.projectId !== undefined) {
    levels.push(projectLevel({ id: row.projectId, name: row.projectName ?? "" }));
  }
  const hierarchy = hierarchyOf(levels, context);
  const parts = hierarchy.levels.map((level, at) => link(level.href, hierarchy.labels[at]!));
  const separator = '<span aria-hidden="true">/</span>';
  return `<span class="ancestry" data-field="ancestry">${parts.join(separator)}</span>`;
}

/**
 * One task's date facts for the shared surfaces that show a record's own due
 * date: a readable `time` element for a stored due date, the shared attention
 * badge the date earns at the reference day, or the literal `No due date` for a
 * task that carries none. This is the one task-date renderer Kanban's card and
 * detail use, each passing its own request-local day.
 */
export function taskDate(task: Task, today: string): string {
  const dueDate = task.dueDate ?? "";
  if (dueDate === "") return `<span class="detail">No due date</span>`;
  const attention = taskAttentionBadge(task.status, dueDate, today);
  return `${dayTime(dueDate)}${attention === "" ? "" : ` ${attention}`}`;
}

/**
 * Home's compact date presentation for a task row: a calendar glyph beside a
 * compact written day whose `datetime` is the exact stored day and whose `title`
 * is the accessible full date; a task dated the request day reads `Today ·` and
 * one that carries no date says `No due date`. A late date takes the row's own
 * late ink. Kanban keeps the exported `taskDate`, so the shared card is
 * unchanged.
 */
function homeTaskDate(task: Task, today: string): string {
  const dueDate = task.dueDate ?? "";
  if (dueDate === "") {
    return `<span class="date" data-field="date"><span class="detail">No due date</span></span>`;
  }
  const label = dueLabel(task.status, dueDate, today);
  const ink = label === "Overdue" ? " late" : dueDate === today ? " today" : "";
  const prefix = dueDate === today ? "Today \u00b7 " : "";
  return `<span class="date${ink}" data-field="date">${icon("calendar")}${prefix}${compactDay(dueDate, today)}</span>`;
}

/**
 * The initials any stored personal name earns: the first letter of its first
 * two words, uppercased, and nothing invented for an empty name. The full name
 * is always shown as escaped text beside them, so the initials are decoration
 * only. This is the one initials formatter: Home's owner tiles and the client
 * header both read it, by code point, so neither can split a character.
 */
export function initialsOf(name: string): string {
  const words = name.trim().split(/\s+/).filter((word) => word !== "");
  return words
    .slice(0, 2)
    .map((word) => [...word][0] ?? "")
    .join("")
    .toUpperCase();
}

/**
 * One status badge inside a Home row, carrying the hook that names the fact it
 * prints. The badge's own construction stays `statusBadge`'s; this only adds
 * the mark the element is rendered with, so a test reads the status by name
 * rather than by its classes or its attribute order.
 */
function homeStatusBadge(value: string): string {
  return statusBadge(value).replace(/^(<span [^>]*)>/, '$1 data-field="status">');
}

/**
 * One task's owner facts: the initials in a decorative tile and the whole stored
 * name as escaped text. A task with no stored owner renders nothing here.
 */
function ownerMarkup(task: Task): string {
  if (task.owner === "") return "";
  const initials = initialsOf(task.owner);
  const tile =
    initials === "" ? "" : `<span class="avatar" aria-hidden="true" data-field="initials">${escapeHtml(initials)}</span>`;
  return `<span class="owner" data-field="owner">${tile}${escapeHtml(task.owner)}</span>`;
}

/**
 * One task's priority facts: the priority's own glyph beside its shared enum
 * wording, with the word `priority` supplied to assistive technology so the
 * compact row still says what the glyph and word describe.
 */
function priorityMarkup(task: Task): string {
  return `<span class="priority ${escapeHtml(task.priority)}" data-field="priority">${priorityGlyph(task.priority)}${escapeHtml(
    enumLabel(task.priority),
  )}<span class="visually-hidden"> priority</span></span>`;
}

/**
 * The stable DOM id of one displayed attention row, derived from the stored
 * record id, so two records that share a title still have distinct rows and a
 * tile can name exactly the row it means. The same escaped value is used in the
 * `id` attribute and in the fragment href, so the two always agree.
 */
function rowDomId(row: DashboardRow): string {
  return escapeHtml(`home-row-${row.id}`);
}

/**
 * One task row, in the reference's three lines: the linked title with its status
 * badge opposite, the slash-separated ancestry links, then the owner's initials
 * and name with the priority glyph and word at the left and the task's calendar
 * date at the right. Its own distinct row id lets a tile name exactly this row.
 */
function renderTaskRow(row: DashboardRow, task: Task, context: RenderContext): string {
  return [
    `<li class="row" data-row data-record-id="${escapeHtml(String(row.id))}">`,
    `<span class="rowtop"><span class="target" id="${rowDomId(row)}" data-field="title">${titleLink(
      row.href,
      row.title,
    )}</span> ${homeStatusBadge(task.status)}</span>`,
    ` ${ancestry(row, context)}`,
    `<span class="facts" data-field="facts">${ownerMarkup(task)} ${priorityMarkup(task)} ${homeTaskDate(
      task,
      context.today,
    )}</span>`,
    `</li>`,
  ].join("");
}

/**
 * One work-item row: the linked title with its state badge opposite, the
 * slash-separated ancestry links and, at the right, the item's plain kind.
 */
function renderItemRow(row: DashboardRow, item: WorkItem, context: RenderContext): string {
  return [
    `<li class="row" data-row data-record-id="${escapeHtml(String(row.id))}">`,
    `<span class="rowtop"><span class="target" id="${rowDomId(row)}" data-field="title">${titleLink(
      row.href,
      row.title,
    )}</span> ${homeStatusBadge(item.state)}</span>`,
    ` ${ancestry(row, context)}`,
    `<span class="facts" data-field="facts"><span class="priority" data-field="priority">${escapeHtml(enumLabel(item.kind))}</span></span>`,
    `</li>`,
  ].join("");
}

/**
 * The decorative glyph each typed target kind earns in the activity feed: a
 * fixed, authored icon per family, never a value read from an event, so the
 * small tile identifies the kind of record while the linked title names it.
 */
const EVENT_ICONS: Readonly<Record<ActivityTargetKind, IconName>> = Object.freeze({
  client: "clients",
  engagement: "items",
  project: "folder",
  task: "tasks",
  item: "items",
  meeting: "meeting",
});

/**
 * The glyph one event's target earns: the family glyph above, except that a work
 * item stored as a decision takes the shared decision glyph, so the tile shows
 * the decision the record actually is rather than the family it belongs to.
 */
function eventIcon(kind: ActivityTargetKind, targetId: string, context: RenderContext): IconName {
  if (kind === "item" && context.items.get(targetId)?.kind === "decision") return "decision";
  return EVENT_ICONS[kind];
}

/**
 * One recent-activity row: a decorative tile naming the target's kind, then the
 * connected event body — the current target's record link, the target's
 * ancestry links and one metadata line holding the past-tense action and the
 * stored instant as a machine-readable `time` element whose visible text is the
 * relative age against the request clock.
 */
/**
 * One activity target's complete hierarchy: its client, its engagement and the
 * current optional project the target's own record carries, resolved by stored
 * id from the render's request-local maps. A client, engagement or project is
 * itself one of the hierarchy levels, so it is represented exactly once and its
 * index is returned; a task, item or meeting sits outside the hierarchy itself
 * and yields -1.
 */
function activityHierarchyOf(
  row: DashboardRow,
  event: ActivityEvent,
  context: RenderContext,
): { readonly hierarchy: Hierarchy; readonly targetIndex: number } {
  const kind = row.targetKind ?? "task";
  const levels: HierarchyLevel[] = [clientLevel(row)];
  if (kind === "client") {
    return { hierarchy: hierarchyOf(levels, context), targetIndex: 0 };
  }
  levels.push(engagementLevel(row));
  if (kind === "engagement") {
    return { hierarchy: hierarchyOf(levels, context), targetIndex: 1 };
  }
  if (kind === "project") {
    const project = context.projects.get(event.targetId);
    levels.push(projectLevel({ id: event.targetId, name: project?.name ?? row.projectName ?? row.title }));
    return { hierarchy: hierarchyOf(levels, context), targetIndex: 2 };
  }
  const record =
    kind === "task"
      ? context.tasks.get(event.targetId)
      : kind === "item"
        ? context.items.get(event.targetId)
        : context.meetings.get(event.targetId);
  const projectId = record?.projectId;
  const project = projectId === undefined ? undefined : context.projects.get(projectId);
  if (project !== undefined) levels.push(projectLevel(project));
  return { hierarchy: hierarchyOf(levels, context), targetIndex: -1 };
}

/**
 * One recent-activity row: a decorative tile naming the target's kind, then the
 * connected event body — the current target's record link, the target's
 * ancestry links and one metadata line holding the past-tense action and the
 * stored instant as a machine-readable `time` element whose visible text is the
 * relative age against the request clock.
 */
function renderActivityRow(row: DashboardRow, event: ActivityEvent, context: RenderContext): string {
  const kind = row.targetKind ?? "task";
  const { hierarchy, targetIndex } = activityHierarchyOf(row, event, context);
  // A client, engagement or project target names itself through the hierarchy's
  // own display label, so a coincident level is qualified; a meeting is named by
  // the compact heading looked up from its stored target id — the event's own id
  // is a journal id — so the same numbered title the detail page serves is the
  // link's text; a task or item keeps its stored title. Its ancestry is the
  // target when the target is a level, or the whole hierarchy for a leaf, whose
  // optional project appears only when the hierarchy is ambiguous.
  const leafTitle = kind === "meeting" ? context.meetingHeadings.get(event.targetId) ?? row.title : row.title;
  const target = titleLink(
    row.href,
    targetIndex >= 0 ? hierarchy.labels[targetIndex]! : leafTitle,
  );
  const ancestors =
    targetIndex >= 0
      ? hierarchy.levels.slice(0, targetIndex).map((level, at) => ({ level, label: hierarchy.labels[at]! }))
      : hierarchy.levels
          .slice(0, hierarchy.ambiguous ? hierarchy.levels.length : 2)
          .map((level, at) => ({ level, label: hierarchy.labels[at]! }));
  const ancestry = ancestors.map(({ level, label }) => link(level.href, label)).join(" \u00b7 ");
  const at = event.at;
  const age = activityAge(at, context.now);
  return [
    `<li class="row" data-row data-record-id="${escapeHtml(String(row.id))}">`,
    `<span class="event-icon ${kind}" aria-hidden="true" data-field="icon" data-kind="${escapeHtml(kind)}" data-icon="${escapeHtml(eventIcon(kind, event.targetId, context))}">${icon(eventIcon(kind, event.targetId, context))}</span>`,
    `<span class="activity-inline activity-body">`,
    `<span class="target" data-field="title">${target}</span>`,
    ancestry === "" ? "" : `<span class="ancestry" data-field="ancestry">${ancestry}</span>`,
    `<small class="activity-meta" data-field="meta">`,
    `<span class="action" data-field="action">${escapeHtml(activityActionText(event))}</span> \u00b7 `,
    `<time datetime="${escapeHtml(at)}">${escapeHtml(age)}</time>`,
    `</small>`,
    `</span>`,
    `</li>`,
  ].join("");
}

/**
 * The row kinds the shared row renderer receives. An engagement row is never
 * among them: the engagements panel renders each selected engagement with its
 * own compact tile, so the renderer's switch is exhaustive over these three.
 */
type RenderedRow = DashboardRow & { readonly kind: "task" | "item" | "activity" };

/**
 * One selected row as a compact list row. A record row renders from the typed
 * record the same snapshot holds; a row whose record is absent from the
 * snapshot is not rendered at all.
 */
function renderRow(row: RenderedRow, context: RenderContext): string {
  switch (row.kind) {
    case "task": {
      const task = context.tasks.get(row.id);
      return task === undefined ? "" : renderTaskRow(row, task, context);
    }
    case "item": {
      const item = context.items.get(row.id);
      return item === undefined ? "" : renderItemRow(row, item, context);
    }
    case "activity": {
      const event = context.events.get(row.id);
      return event === undefined ? "" : renderActivityRow(row, event, context);
    }
  }
}

/** The number of activity rows Home shows before its disclosure. */
const ACTIVITY_LEAD_ROWS = 5;

/**
 * The recent-activity panel: the newest `ACTIVITY_LEAD_ROWS` selected events in
 * one ordered list and every older one in a second ordered list inside a
 * single closed native `details` in the panel's footer, whose summary names
 * that slice's own count and turns its glyph when opened. The panel's own heading names the feed, so no lead markup
 * is supplied by the caller.
 */
function renderActivityFeed(section: DashboardSection, context: RenderContext): string {
  const rowsOf = (slice: readonly DashboardRow[]): string =>
    slice.map((row) => renderRow(row as RenderedRow, context)).join("");
  const fresh = section.rows.slice(0, ACTIVITY_LEAD_ROWS);
  const earlier = section.rows.slice(ACTIVITY_LEAD_ROWS);
  const disclosure =
    earlier.length === 0
      ? ""
      : `<details class="activity-earlier" data-disclosure="earlier"><summary>${earlier.length} earlier ${earlier.length === 1 ? "event" : "events"}${icon("down")}</summary><ol class="rows">${rowsOf(earlier)}</ol></details>`;
  return [
    `<section class="panel panel-feed" id="${GROUP_IDS.recent_activity}" data-panel="activity">`,
    `<div class="panelhead">${icon("activity")}<h2>${escapeHtml(section.title)}</h2></div>`,
    `<ol class="rows activity-list" data-list="initial">${rowsOf(fresh)}</ol>`,
    disclosure,
    `</section>`,
  ].join("\n");
}

/**
 * The engagements panel: one compact tile per selected engagement, in the
 * selector's own order. Each tile carries the client's decorative initials,
 * the linked engagement title, the linked client name from that row and the
 * engagement's own stored status badge.
 */
function renderEngagementPanel(section: DashboardSection): string {
  const rows = section.rows.map((row) => {
    const initials = initialsOf(row.clientName);
    const tile =
      initials === "" ? "" : `<span class="client-tile" aria-hidden="true" data-field="initials">${escapeHtml(initials)}</span>`;
    const client = link(`/clients/${encodeURIComponent(row.clientId)}`, row.clientName);
    return [
      `<div class="mini-eng" data-row data-record-id="${escapeHtml(row.id)}">`,
      tile,
      `<span class="eng-body">`,
      `<h3 class="target" data-field="title">${titleLink(row.href, row.title)}</h3>`,
      `<p class="ancestry" data-field="ancestry">${client}</p>`,
      `</span>`,
      homeStatusBadge(row.badges[0] ?? ""),
      `</div>`,
    ].join("");
  });
  return [
    `<section class="panel panel-engagements" id="${GROUP_IDS.engagement}" data-panel="engagements">`,
    `<div class="panelhead">${icon("items")}<h2>${escapeHtml(section.title)}</h2></div>`,
    `<div class="engagement-list">${rows.join("\n")}</div>`,
    `</section>`,
  ].join("\n");
}

/**
 * The agenda's display order: the date groups and the waiting tasks first, so
 * the tiles' own destinations are the agenda's leading content, then the
 * remaining high-priority tasks, then every item group in its established
 * relative order.
 */
export const AGENDA_ORDER: readonly DashboardSectionKind[] = [
  "overdue",
  "due_soon",
  "waiting_tasks",
  "high_priority",
  "blocker",
  "question",
  "commitment",
  "waiting",
  "follow_up",
];

/**
 * The stable fragment id of each agenda group. The three a summary tile points
 * at take the reference's own anchor names; the rest are named after their kind,
 * so every populated group is addressable and no fragment names absent content.
 */
export const GROUP_IDS: Readonly<Record<DashboardSectionKind, string>> = Object.freeze({
  overdue: "overdue",
  due_soon: "due-soon",
  blocker: "blockers",
  question: "questions",
  commitment: "commitments",
  waiting: "waiting-items",
  high_priority: "high-priority",
  waiting_tasks: "waiting",
  follow_up: "follow-ups",
  recent_activity: "recent-activity",
  engagement: "engagements",
});

/**
 * One attention group: its stable fragment id, its heading, its two range
 * endpoints and its surviving rows. A group is rendered only when it holds at
 * least one displayed row, so no empty heading and no empty-state sentence is
 * drawn.
 */
function renderGroup(section: DashboardSection, rows: readonly DashboardRow[], context: RenderContext): string {
  const label = GROUP_LABELS[section.kind] ?? section.title;
  const range = rangeMarkup(section, context);
  const groupId = GROUP_IDS[section.kind];
  // An Open blocker's own state is the neutral Open tone, so the group's
  // decorative dot carries that same semantic mark: the heading and the record
  // it leads state one workflow state. Every other group keeps its plain dot.
  const tone = groupId === GROUP_IDS.blocker ? ' data-tone="neutral"' : "";
  const rendered = rows.map((row) => renderRow(row as RenderedRow, context)).join("");
  return `<section class="group agenda-group" id="${groupId}" data-group-id="${groupId}"><div class="grouphead"><h2><i aria-hidden="true"${tone}></i>${escapeHtml(label)}</h2>${range}</div><ul class="rows">${rendered}</ul></section>`;
}

/** The rows each group actually displays, plus the fragments the tiles need. */
interface Agenda {
  /** The agenda's rendered markup, empty when no attention row survives. */
  readonly html: string;
  /**
   * The fragment the Waiting tile links to: the waiting group's own id when it
   * holds a row, otherwise the first selected waiting task's displayed row, or
   * null when no waiting task is selected at all.
   */
  readonly waitingFragment: string | null;
  /**
   * The Waiting tile's hint: the title of the first row the Waiting group
   * actually displays, or, when that group is empty, the title of the task the
   * tile's fragment targets. Null when no waiting task is selected at all.
   */
  readonly waitingHint: string | null;
}

/**
 * The attention area: every agenda group in the display order, each task shown
 * once in the first group it qualifies for. The displayed rows are prepared
 * before any HTML is emitted, so a request-local set of displayed task ids keeps
 * the first occurrence and drops later repeats, while each item group keeps its
 * own rows untouched. Groups with no surviving row are suppressed.
 */
function agenda(byKind: ReadonlyMap<DashboardSectionKind, DashboardSection>, context: RenderContext): Agenda {
  const shownTasks = new Set<string>();
  const displayed = new Map<DashboardSectionKind, readonly DashboardRow[]>();
  const parts: string[] = [];
  for (const kind of AGENDA_ORDER) {
    const section = byKind.get(kind);
    if (section === undefined) continue;
    const rows = section.rows.filter((row) => {
      if (row.kind !== "task") return true;
      if (shownTasks.has(row.id)) return false;
      shownTasks.add(row.id);
      return true;
    });
    displayed.set(kind, rows);
    if (rows.length > 0) parts.push(renderGroup(section, rows, context));
  }
  const waiting = byKind.get("waiting_tasks");
  const waitingShown = displayed.get("waiting_tasks") ?? [];
  let waitingFragment: string | null = null;
  let waitingHint: string | null = null;
  if (waitingShown.length > 0) {
    waitingFragment = `#${GROUP_IDS.waiting_tasks}`;
    // The hint names the row the group leads with, not the raw selection.
    waitingHint = escapeHtml(waitingShown[0].title);
  } else if (waiting !== undefined && waiting.rows.length > 0) {
    // Every selected waiting task already leads a date group: the tile names the
    // row where the first one is actually displayed.
    waitingFragment = `#${rowDomId(waiting.rows[0])}`;
    waitingHint = escapeHtml(waiting.rows[0].title);
  }
  return { html: parts.join("\n"), waitingFragment, waitingHint };
}

/**
 * One summary tile: a real fragment link when the count is nonzero and the
 * content it names exists, and otherwise ordinary readable content with no
 * destination, so a zero tile is readable and inert rather than a dead link.
 * The label, the count, the icon and the written hint are all visible text.
 */
/** The reference's contour lines behind the featured tile, as trusted markup. */
const CONTOURS = [
  "M30 -20 C190 48, 5 100, 130 200",
  "M45 -20 C202 48, 23 100, 145 200",
  "M60 -20 C214 48, 41 100, 160 200",
  "M75 -20 C226 48, 59 100, 175 200",
  "M90 -20 C238 48, 77 100, 190 200",
  "M105 -20 C250 48, 95 100, 205 200",
  "M120 -20 C262 48, 113 100, 220 200",
  "M135 -20 C274 48, 131 100, 235 200",
  "M150 -20 C286 48, 149 100, 250 200",
  "M165 -20 C298 48, 167 100, 265 200",
]
  .map((path) => `<path d="${path}"/>`)
  .join("");
const CONTOUR_SVG = `<svg class="contour" viewBox="0 0 240 180" preserveAspectRatio="none" aria-hidden="true" focusable="false">${CONTOURS}</svg>`;

/**
 * The same decorative contour artwork as trusted markup, for another surface
 * that wants the reference's fine line texture behind its own content: the
 * client page's patterned hero. It is decorative and hidden from assistive
 * technology; the caller places it and names it with its own class.
 */
export function contourSvg(className: string): string {
  return `<svg class="${escapeHtml(className)}" viewBox="0 0 240 180" preserveAspectRatio="none" aria-hidden="true" focusable="false">${CONTOURS}</svg>`;
}

/**
 * One summary tile: a real fragment link when the count is nonzero and the
 * content it names exists, and otherwise ordinary readable content with no
 * destination, so a zero tile is readable and inert rather than a dead link. The
 * label, the count, the icon and the written hint are all visible text; the
 * featured tile also carries the reference's contour lines, which are decorative
 * and hidden from assistive technology.
 */
function tile(
  className: string,
  fragment: string | null,
  label: string,
  iconName: IconName,
  count: number,
  hint: string,
): string {
  const contours = className.includes("stat-overdue") ? CONTOUR_SVG : "";
  const key = className.replace(/^stat-/, "");
  const body = [
    contours,
    `<span class="stat-label" data-field="label">${icon(iconName)}${escapeHtml(label)}</span>`,
    `<strong data-count="${escapeHtml(className.replace("stat-", ""))}">${count}</strong>`,
    `<span class="hint" data-field="hint">${hint}</span>`,
  ].join("");
  if (fragment === null || count === 0) {
    return `<span class="stat ${className} is-zero" data-card="${escapeHtml(key)}">${body}</span>`;
  }
  return richLink(fragment, `stat ${className} ui-link`, body, dataAttr("data-card", key));
}

/**
 * The three tiles, in Overdue, Due soon, Waiting order, all derived from
 * the one selected dashboard. Each tile counts its whole selection, never the
 * deduplicated agenda, so a task displayed once still counts in both tiles it
 * qualifies for; the Due tile's today subtotal counts the selected rows whose
 * stored due date is the request-local day.
 */
function tiles(
  agendaResult: Agenda,
  byKind: ReadonlyMap<DashboardSectionKind, DashboardSection>,
  context: RenderContext,
): string {
  const rowsOf = (kind: DashboardSectionKind): readonly DashboardRow[] => byKind.get(kind)?.rows ?? [];
  const overdue = rowsOf("overdue");
  const dueSoon = rowsOf("due_soon");
  const waiting = rowsOf("waiting_tasks");
  const dueToday = dueSoon.filter((row) => row.detail === context.today).length;
  const overdueHint = overdue.length === 0 ? "Nothing overdue" : escapeHtml(overdue[0].title);
  const dueHint = `${dueToday} due today \u00b7 <span class="stat-range" data-field="range" data-range="due-soon">${dueSoonRange(context.today)}</span>`;
  const waitingHint = agendaResult.waitingHint ?? "Nothing waiting";
  return [
    `<div class="stats">`,
    tile(
      "stat-overdue",
      overdue.length === 0 ? null : `#${GROUP_IDS.overdue}`,
      "Overdue task",
      "alert",
      overdue.length,
      overdueHint,
    ),
    tile(
      "stat-due",
      dueSoon.length === 0 ? null : `#${GROUP_IDS.due_soon}`,
      GROUP_LABELS.due_soon ?? "Due soon",
      "calendar",
      dueSoon.length,
      dueHint,
    ),
    tile("stat-waiting", agendaResult.waitingFragment, "Waiting task", "pause", waiting.length, waitingHint),
    `</div>`,
  ].join("\n");
}

/**
 * Home's introduction: the supplied `Workspace overview` heading, the
 * request-local date as one semantic `time`, and the page's one Add task start.
 * The heading arrives already escaped from the shell, which owns the title; this
 * renderer only places it.
 */
function introduction(h1Html: string, today: string): string {
  return [
    `<div class="home-intro">`,
    `<div class="home-intro-text">`,
    h1Html,
    `<p class="home-day">${icon("calendar")}<time datetime="${escapeHtml(today)}">${escapeHtml(
      longDate(today),
    )}</time></p>`,
    `</div>`,
    `<p class="home-start">${primaryAddLink(createStartHref("task"), "Add task")}</p>`,
    `</div>`,
  ].join("\n");
}

/**
 * Home's secondary column: the Recent activity panel first, then the
 * Engagements in progress panel, each its own section with its own heading and
 * independently populated. Neither list is an attention set, so an empty one
 * is omitted rather than explained, and when both are empty the column is not
 * drawn at all.
 */
function secondaryPanel(byKind: ReadonlyMap<DashboardSectionKind, DashboardSection>, context: RenderContext): string {
  const parts: string[] = [];
  const activity = byKind.get("recent_activity");
  const engagements = byKind.get("engagement");
  if (activity !== undefined && activity.rows.length > 0) {
    parts.push(renderActivityFeed(activity, context));
  }
  if (engagements !== undefined && engagements.rows.length > 0) {
    parts.push(renderEngagementPanel(engagements));
  }
  return parts.join("\n");
}

/**
 * Render the dashboard as a page. The snapshot is read once; the reference day
 * is the given clock's local calendar day, and every part of the page — the
 * introduction's date, the tiles' counts and fragments, the agenda's groups and
 * rows — is derived from that one selection and that one request clock.
 *
 * The shell keeps ownership of the title: it builds the escaped `h1` and hands
 * it to Home's introduction through the layout context's heading hook, so the
 * page shows `Workspace overview` while the document title, the Location
 * landmark and the navigation label stay `Home`.
 */
export function renderDashboard(
  snapshot: Snapshot,
  now: Date = new Date(),
): Page {
  const dashboard = selectDashboard(snapshot, localCalendarToday(now));
  const activeClients = snapshot.clients.filter((client) => !isEffectivelyArchived(snapshot, client));
  const visibleEngagements = snapshot.engagements.filter((one) => !isEffectivelyArchived(snapshot, one));
  const visibleProjects = snapshot.projects.filter((one) => !isEffectivelyArchived(snapshot, one));
  const context: RenderContext = {
    today: dashboard.today,
    tasks: byId(snapshot.tasks),
    items: byId(snapshot.items),
    events: new Map((snapshot.activity ?? []).map((event) => [String(event.id), event])),
    engagements: byId(snapshot.engagements),
    projects: byId(snapshot.projects),
    meetings: byId(snapshot.meetings),
    meetingHeadings: meetingHeadings(visibleRecords(snapshot, snapshot.meetings)),
    collidingClients: collisionIds(activeClients),
    collidingEngagements: collisionIds(visibleEngagements),
    collidingProjects: collisionIds(visibleProjects),
    now,
    activeClients,
  };
  // The section index is built once here and read by the agenda, the tiles and
  // the Due summary, so no part of the page re-scans the selection.
  const byKind = new Map<DashboardSectionKind, DashboardSection>(
    dashboard.sections.map((section) => [section.kind, section]),
  );
  const agendaResult = agenda(byKind, context);
  const secondary = secondaryPanel(byKind, context);
  const agendaPanel = [
    `<section class="panel agenda">`,
    `<div class="panelhead"><h2>${icon("tasks")}Task agenda</h2><p class="board-link">${richLink(
      "/kanban",
      "board-link ui-link",
      `Open board ${icon("arrow")}`,
    )}</p></div>`,
    agendaResult.html,
    agendaResult.html === "" ? `<p class="home-empty">${escapeHtml(NOTHING_NEEDS_ATTENTION)}</p>` : "",
    homeActions(context),
    `</section>`,
  ]
    .filter((part) => part !== "")
    .join("\n");
  const workPanel = `<div class="home-panel home-work">${agendaPanel}</div>`;
  const grid = `<div class="home-grid${secondary === "" ? " home-single" : ""}">${workPanel}${
    secondary === "" ? "" : `<div class="home-panel home-secondary">${secondary}</div>`
  }</div>`;
  const weekly = renderWeeklyPanel({ snapshot, now, prefix: "home" }, "home");
  const body = [
    tiles(agendaResult, byKind, context),
    weekly,
    grid,
  ].join("\n");
  const layout = layoutContextFor("/", snapshot);
  return renderPage("Workspace overview", body, {
    ...layout,
    renderHeading: (h1Html: string) => introduction(h1Html, dashboard.today),
  });
}
