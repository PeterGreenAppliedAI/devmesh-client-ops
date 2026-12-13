/**
 * The shared presentation vocabulary for stored values: the human wording of an
 * enum, the readable calendar date, the attention label for a dated task, and
 * the escaped semantic status badge.
 *
 * The module is the one place UI-13 and UI-14 are implemented. `enumLabel`,
 * `readableDate` and `dueLabel` return plain text, so a caller decides where
 * that text lands; `statusBadge` returns escaped HTML, carrying the common
 * `badge` class, the stylesheet's `badge-<tone>` class and a matching
 * `data-tone`, so a status renders the same pair everywhere. A caller must not
 * put stored free text (an owner, a title, a name) through the enum formatter:
 * only a workflow status or an attention indicator takes the semantic badge.
 *
 * Due is the first consumer; the calendar convention it used to keep locally
 * (English abbreviated weekday and month, unpadded day, the four-digit stored
 * year, derived through UTC arithmetic so no local time zone shifts the day)
 * lives here now.
 */
import { addCalendarDays, DUE_SOON_DAYS } from "./dashboard.ts";
import { escapeHtml } from "./html.ts";

/**
 * The human wording of every stored enum value the pages show, spelled as
 * people write it ("In progress", "Follow-up"). The table is an exact-key
 * lookup, built without a prototype so a key such as `constructor` or
 * `toString` finds nothing and falls through to the verbatim text; an
 * unexpected value is shown exactly as it is stored.
 */
const ENUM_LABELS: ReadonlyMap<string, string> = new Map(
  Object.entries({
    open: "Open",
    in_progress: "In progress",
    waiting: "Waiting",
    done: "Done",
    planned: "Planned",
    active: "Active",
    on_hold: "On hold",
    completed: "Completed",
    closed: "Closed",
    archived: "Archived",
    overdue: "Overdue",
    due_soon: "Due soon",
    low: "Low",
    normal: "Normal",
    high: "High",
    decision: "Decision",
    question: "Question",
    blocker: "Blocker",
    commitment: "Commitment",
    follow_up: "Follow-up",
  }),
);

/**
 * A stored enum value as people write it, or the value verbatim when it is not
 * one of the known ones. The lookup is by exact key, so a stored value that
 * happens to name an object member (`constructor`) is preserved as text.
 */
export function enumLabel(value: string): string {
  return ENUM_LABELS.get(value) ?? value;
}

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
 * "Tue 29 Feb 2028": English abbreviated weekday and month, an unpadded day and
 * the four-digit year exactly as stored. The weekday is derived from the stored
 * components through UTC arithmetic (`setUTCFullYear`, because `Date.UTC` maps
 * years 0-99 to 1900-1999), so no local time zone can shift the calendar day.
 */
export function readableDate(day: string): string {
  const year = Number(day.slice(0, 4));
  const month = Number(day.slice(5, 7));
  const date = Number(day.slice(8, 10));
  const at = new Date(0);
  at.setUTCFullYear(year, month - 1, date);
  return `${WEEKDAYS[at.getUTCDay()]} ${date} ${MONTHS[month - 1]} ${day.slice(0, 4)}`;
}

/**
 * The attention label for a task at one reference day, as plain text: an
 * unfinished task dated before today is `Overdue`, one dated from today through
 * today + `DUE_SOON_DAYS` inclusive is `Due soon`, and a later, absent or done
 * task has none. The horizon is the dashboard selector's own, so the marker and
 * the groups never disagree.
 */
export function dueLabel(
  status: string,
  dueDate: string | undefined,
  today: string,
): string {
  if (status === "done" || dueDate === undefined || dueDate === "") return "";
  if (dueDate < today) return "Overdue";
  if (dueDate <= addCalendarDays(today, DUE_SOON_DAYS)) return "Due soon";
  return "";
}

/**
 * The semantic tone of a workflow status: the stylesheet pair the badge
 * selects. Neutral is an open or planned status — a record that is not yet
 * underway and has nothing urgent to say. Info is the one in progress status.
 * Success is active, done, completed or closed. Warning is a waiting, on hold,
 * archived or due soon one; danger is overdue. Anything unknown is the neutral
 * pair too, so an unexpected stored value never borrows another status's
 * colour.
 */
const STATUS_TONES: ReadonlyMap<string, string> = new Map(
  Object.entries({
    open: "neutral",
    in_progress: "info",
    planned: "neutral",
    active: "success",
    waiting: "warning",
    on_hold: "warning",
    archived: "warning",
    due_soon: "warning",
    done: "success",
    completed: "success",
    closed: "success",
    overdue: "danger",
  }),
);

/**
 * The tone class a badge carries, per tone. Each is the stylesheet's existing
 * semantic pair; the neutral pair is the base `.badge` rule's own tokens, and
 * `.badge[data-tone="neutral"]` re-points the base info pair at it.
 */
const TONE_CLASSES: ReadonlyMap<string, string> = new Map([
  ["info", "badge-info"],
  ["warning", "badge-warning"],
  ["success", "badge-success"],
  ["danger", "badge-danger"],
]);

/**
 * One escaped badge with a plain label and a semantic tone: the common `badge`
 * class, the tone class for the stylesheet's pair and a matching `data-tone`, so
 * the class and the attribute always name the same tone. The label is escaped,
 * so an unexpected stored value is shown as text and never as markup. This is
 * the one construction every badge on every page goes through.
 */
function badge(label: string, tone: string): string {
  const toneClass = TONE_CLASSES.get(tone);
  const classes = toneClass === undefined ? "badge" : `badge ${toneClass}`;
  return `<span class="${classes}" data-tone="${tone}">${escapeHtml(label)}</span>`;
}

/**
 * A status as escaped, labelled HTML: its human wording and the semantic tone
 * the workflow status carries, with an unknown value taking the neutral pair.
 */
export function statusBadge(value: string): string {
  return badge(enumLabel(value), STATUS_TONES.get(value) ?? "neutral");
}

/**
 * A dated, unfinished task's own deadline as escaped, labelled HTML: `Due soon`
 * in the information tone, `Overdue` in the danger tone, or the empty string
 * when the date earns no attention at the reference day. The Board's card date
 * and the List's Due date cell both call this, so a waiting task's deadline is
 * blue while its workflow status stays amber: `statusBadge` alone would give a
 * due-soon deadline the warning tone its status also takes.
 */
export function taskAttentionBadge(status: string, dueDate: string | undefined, today: string): string {
  const label = dueLabel(status, dueDate, today);
  if (label === "") return "";
  return badge(label, label === "Overdue" ? "danger" : "info");
}
