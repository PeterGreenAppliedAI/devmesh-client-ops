/**
 * Reusable server-rendered history controls: one script-free preference switch
 * and one expandable period section per populated finished group.
 *
 * The module renders only markup and style: it reads no store, selects no
 * record, stores no preference and routes nothing. Callers keep grouping,
 * selection, preference storage and destination validation, and a caller's
 * trusted row callback owns each row's structure, status badge and actions.
 * Every dynamic value is escaped here; icon geometry is trusted markup.
 */
import { dataAttr, escapeHtml } from "./html.ts";
import { icon } from "./ui-icons.ts";
import { readableDate } from "./ui-values.ts";
import type { FinishedGroup } from "./finished-history.ts";
import type { HistoryPreferenceKind } from "./history-preferences.ts";

/** The fixed destination every switch posts to. */
const PREFERENCE_ACTION = "/preferences/history";

/** The visible verb of each switch, keyed by the preference it carries. */
const SWITCH_LABELS: Readonly<Record<HistoryPreferenceKind, string>> = Object.freeze({
  done: "Show done",
  closed: "Show closed",
});

/** The visible unit word each kind's period count carries. */
const PERIOD_UNITS: Readonly<Record<HistoryPreferenceKind, string>> = Object.freeze({
  done: "done",
  closed: "closed",
});

/** The trailing explanation of the undated group, per kind. */
const UNDATED_TEXT: Readonly<Record<HistoryPreferenceKind, string>> = Object.freeze({
  done: "No finish date",
  closed: "No closing date",
});

/** The date-line prefix each kind earns, per kind. */
const DATE_PREFIX: Readonly<Record<HistoryPreferenceKind, string>> = Object.freeze({
  done: "Finished on",
  closed: "Closed on",
});

/** Full English month names, indexed by the stored month number less one. */
const FULL_MONTHS = [
  "January",
  "February",
  "March",
  "April",
  "May",
  "June",
  "July",
  "August",
  "September",
  "October",
  "November",
  "December",
] as const;

/** One switch's caller-supplied settings. */
export interface HistorySwitchOptions {
  /** The preference the switch controls. */
  readonly kind: HistoryPreferenceKind;
  /** The remembered state: true when the choice is on, false when it is off. */
  readonly enabled: boolean;
  /** How many finished records the choice reveals; zero still states the state. */
  readonly count: number;
  /** The canonical destination to return to after the preference is stored. */
  readonly returnTo: string;
  /** The optional supported collection sort the destination keeps. */
  readonly sort?: string;
  /** A plain-text scope label naming where the switch applies, when needed. */
  readonly scope?: string;
}

/** One section list's caller-supplied settings. */
export interface HistorySectionsOptions<T> {
  /** The preference kind the groups were selected by. */
  readonly kind: HistoryPreferenceKind;
  /** The reference calendar day the grouping used. */
  readonly today: string;
  /** The populated groups, in the order the caller supplied them. */
  readonly groups: readonly FinishedGroup<T>[];
  /** The trusted row renderer, called once per populated group with its rows. */
  readonly row: (group: FinishedGroup<T>) => string;
}

/** UTC midnight of a calendar day, preserving literal years below 100. */
function utcMidnight(year: number, month: number, date: number): Date {
  const value = new Date(0);
  value.setUTCHours(0, 0, 0, 0);
  value.setUTCFullYear(year, month - 1, date);
  return value;
}

/** The UTC midnight Monday of the stored day's calendar week. */
function mondayOf(day: string): Date {
  const [year, month, date] = day.split("-").map(Number);
  const monday = utcMidnight(year, month, date);
  monday.setUTCDate(monday.getUTCDate() - ((monday.getUTCDay() + 6) % 7));
  return monday;
}

/** One calendar range endpoint as its stored day parts and abbreviated month. */
interface DayEndpoint {
  readonly date: number;
  readonly month: number;
  readonly year: number;
  readonly monthName: string;
}

/** Read one UTC instant as the endpoint a period range prints. */
function endpoint(at: Date): DayEndpoint {
  const month = at.getUTCMonth() + 1;
  const stored = `${String(at.getUTCFullYear()).padStart(4, "0")}-${String(month).padStart(2, "0")}-${String(at.getUTCDate()).padStart(2, "0")}`;
  return {
    date: at.getUTCDate(),
    month,
    year: at.getUTCFullYear(),
    monthName: readableDate(stored).split(" ")[2] ?? "",
  };
}

/** One endpoint as a range prints it, with the year only where it is needed. */
function formatEndpoint(one: DayEndpoint, includeYear: boolean): string {
  return includeYear ? `${one.date} ${one.monthName} ${fourDigitYear(one.year)}` : `${one.date} ${one.monthName}`;
}

/** A four-digit year, preserving literal years below 100. */
function fourDigitYear(year: number): string {
  return String(year).padStart(4, "0");
}

/** The en dash joining the two ends of every period range. */
const RANGE_DASH = "\u2013";

/**
 * The displayed period range of a week group: the Monday through Sunday of the
 * reference week, or of the week before it for `last-week`. Same-month weeks
 * print `14–20 Dec`, cross-month weeks `30 Nov–6 Dec` and cross-year weeks
 * `28 Dec 2026–3 Jan 2027`.
 */
function weekRange(today: string, lastWeek: boolean): string {
  const monday = mondayOf(today);
  if (lastWeek) monday.setUTCDate(monday.getUTCDate() - 7);
  const sunday = new Date(monday.getTime());
  sunday.setUTCDate(sunday.getUTCDate() + 6);
  const start = endpoint(monday);
  const end = endpoint(sunday);
  const crossYear = start.year !== end.year;
  const sameMonth = start.month === end.month && !crossYear;
  if (sameMonth) return `${start.date}${RANGE_DASH}${formatEndpoint(end, false)}`;
  return `${formatEndpoint(start, crossYear)}${RANGE_DASH}${formatEndpoint(end, crossYear)}`;
}

/** The full English month name of a stored `YYYY-MM` key. */
function monthName(key: string): string {
  const month = Number(key.slice(5, 7));
  return FULL_MONTHS[month - 1] ?? key;
}

/** The four-digit year of a stored `YYYY-MM` key, exactly as stored. */
function monthYear(key: string): string {
  return key.slice(0, 4);
}

/** One group's period title, trailing information and whether it opens. */
interface PeriodText {
  readonly title: string;
  readonly trailing: string;
  readonly open: boolean;
}

/** The period wording of one group key at the caller's reference day. */
function periodText(key: string, today: string, sole: boolean): PeriodText {
  if (key === "this-week") return { title: "This week", trailing: weekRange(today, false), open: true };
  if (key === "last-week") return { title: "Last week", trailing: weekRange(today, true), open: true };
  if (key === "earlier") return { title: "Earlier", trailing: "", open: sole };
  return { title: monthName(key), trailing: monthYear(key), open: false };
}

/**
 * One keyboard-operable preference switch: a native form posting the opposite
 * explicit value to the fixed preference destination, so a single activation
 * stores the new choice without a script. The disabled state is an off
 * preference, so the switch stays operable and submits `value=1`; an enabled
 * switch submits `value=0`. The visible wording, its numeric count and the
 * optional scope label name the control, the count keeps its accurate state at
 * zero, and no id is emitted so repeated switches stay independent.
 */
export function historySwitch(options: HistorySwitchOptions): string {
  const kind = options.kind;
  const label = SWITCH_LABELS[kind];
  const name = options.scope === undefined ? `${label} ${options.count}` : `${label} ${options.count} ${options.scope}`;
  const fields = [
    `<input type="hidden" name="kind" value="${escapeHtml(kind)}">`,
    `<input type="hidden" name="value" value="${options.enabled ? "0" : "1"}">`,
    `<input type="hidden" name="returnTo" value="${escapeHtml(options.returnTo)}">`,
  ];
  if (options.sort !== undefined) {
    fields.push(`<input type="hidden" name="sort" value="${escapeHtml(options.sort)}">`);
  }
  return [
    `<form class="history-switch" method="post" action="${PREFERENCE_ACTION}"`,
    dataAttr("data-history-switch", kind),
    dataAttr("data-history-count", String(options.count)),
    `>`,
    `<button type="submit" class="history-toggle" role="switch" aria-checked="${options.enabled ? "true" : "false"}" aria-label="${escapeHtml(name)}">`,
    `<span class="history-track" aria-hidden="true"></span>`,
    `<span class="history-switch-label">${escapeHtml(label)}</span>`,
    ` `,
    `<span class="history-count" aria-hidden="true">${escapeHtml(String(options.count))}</span>`,
    `</button>`,
    ...fields,
    `</form>`,
  ].join("");
}

/**
 * One expandable period disclosure per populated group, in the supplied order,
 * or the empty string when no group holds a row. Each disclosure is a native
 * `details` whose summary carries the decorative chevron, the period title, the
 * middle-dot count and unit word and the trailing range, year or undated
 * explanation. Both week groups open initially and the undated group opens only
 * when it is the sole populated group; months stay closed. The trusted row
 * callback is invoked exactly once per populated group with that group's own
 * rows, and owns everything inside the disclosure below its summary.
 */
export function historySections<T>(options: HistorySectionsOptions<T>): string {
  const populated = options.groups.filter((group) => group.rows.length > 0);
  if (populated.length === 0) return "";
  const parts: string[] = [];
  for (const group of populated) {
    const period = periodText(group.key, options.today, populated.length === 1);
    const trailing = group.key === "earlier" ? UNDATED_TEXT[options.kind] : period.trailing;
    const attrs = [
      dataAttr("data-history-period", group.key),
      dataAttr("data-history-count", String(group.rows.length)),
      dataAttr("data-history-kind", options.kind),
    ].join("");
    parts.push(
      [
        `<details class="history-period"${attrs}${period.open ? " open" : ""}>`,
        `<summary>`,
        icon("right"),
        `<span class="history-title">${escapeHtml(period.title)}</span>`,
        ` `,
        `<span class="history-quantity">\u00b7 ${escapeHtml(String(group.rows.length))} ${PERIOD_UNITS[options.kind]}</span>`,
        trailing === "" ? "" : ` <span class="history-range">${escapeHtml(trailing)}</span>`,
        `</summary>`,
        options.row(group),
        `</details>`,
      ].join(""),
    );
  }
  return `<div class="history"${dataAttr("data-history-kind", options.kind)}>${parts.join("")}</div>`;
}

/**
 * One record's completion date line, such as `Finished on Fri 20 Nov 2026` or
 * `Closed on Thu 17 Dec 2026`, with the stored day kept in a semantic `time`
 * element and the displayed day taken from `readableDate`. An undated record
 * has no invented date line and answers the empty string.
 */
export function historyFinishDate(kind: HistoryPreferenceKind, finishedOn: string | undefined): string {
  if (finishedOn === undefined || finishedOn === "") return "";
  const day = escapeHtml(finishedOn);
  return [
    `<span class="history-finished">${DATE_PREFIX[kind]} `,
    `<time datetime="${day}"${dataAttr("data-history-date", finishedOn)}>${escapeHtml(readableDate(finishedOn))}</time>`,
    `</span>`,
  ].join("");
}

/**
 * The history controls' own scoped stylesheet, for a page module to include
 * once after the shared sheet. Every selector is scoped to these components'
 * hooks and every colour and measure resolves through the shared tokens, so
 * including it leaves unrelated content intact. It declares no script, event
 * handler or global rule, and supports compact heading and collection-toolbar
 * placement at narrow widths.
 */
export const HISTORY_STYLE = [
  // The switch: one inline control with a decorative track, its visible label
  // and its count chip. The track is drawn from the shared divider and accent.
  "[data-history-switch]{display:inline-flex;align-items:center;margin:var(--space-0);min-width:0;max-width:100%}",
  ".history-toggle{display:inline-flex;align-items:center;gap:var(--space-2);min-height:44px;position:relative;padding:var(--space-1) var(--space-2);border:0;border-radius:var(--radius-control);background:transparent;color:var(--text);font:inherit;font-size:var(--size-sm);font-weight:var(--weight-semibold);cursor:pointer;user-select:none}",
  ".history-toggle:focus-visible{outline:3px solid var(--focus);outline-offset:2px}",
  ".history-toggle:hover .history-switch-label{color:var(--accent)}",
  ".history-track{display:flex;align-items:center;width:36px;height:21px;padding:3px;border-radius:var(--radius-pill);background:var(--border);flex:none}",
  ".history-track::after{content:\"\";width:15px;height:15px;border-radius:50%;background:var(--surface);box-shadow:0 1px 3px rgba(11,23,66,.18)}",
  ".history-toggle[aria-checked=true] .history-track{background:var(--accent);justify-content:flex-end}",
  ".history-toggle[aria-checked=true] .history-count{color:var(--info-text);background:var(--info-bg);border-color:transparent}",
  ".history-count{display:inline-flex;align-items:center;justify-content:center;min-width:24px;padding:var(--space-0) 6px;border-radius:var(--radius-control);border:1px solid var(--divider);background:var(--surface-muted);color:var(--muted);font-size:var(--size-xs);line-height:20px;font-weight:var(--weight-semibold)}",
  // The period sections: one surfaced list whose summaries are the period bars.
  ".history{font-size:var(--size-sm);min-width:0;background:var(--surface);border:1px solid var(--divider);border-radius:var(--radius-panel);padding:var(--space-2);overflow-wrap:anywhere}",
  ".history-period{min-width:0}",
  ".history-period>summary{display:flex;flex-wrap:wrap;align-items:center;gap:var(--space-1) var(--space-2);min-height:44px;padding:var(--space-2) var(--space-3);border-radius:var(--radius-control);background:var(--surface-muted);border-bottom:1px solid var(--divider);color:var(--muted);font-size:var(--size-sm);cursor:pointer}",
  ".history-period>summary:hover{background:var(--info-bg)}",
  ".history-period>summary:hover .history-title{color:var(--accent)}",
  ".history-period>summary:focus-visible{outline:3px solid var(--focus);outline-offset:-3px}",
  ".history-period>summary>.ico{width:16px;height:16px;flex:none;transition:transform .15s ease}",
  ".history-period[open]>summary>.ico{transform:rotate(90deg)}",
  ".history-title{font-weight:var(--weight-bold);color:var(--text)}",
  ".history-quantity{font-size:var(--size-xs);color:var(--success-text);font-weight:var(--weight-semibold)}",
  ".history-range{margin-left:auto;font-size:var(--size-xs);color:var(--muted)}",
  // The completion date line a row's trusted callback can place.
  ".history-finished{font-size:var(--size-xs);color:var(--success-text);font-weight:var(--weight-semibold)}",
  // Narrow widths: the period bar wraps its trailing information onto its own
  // line and the switch keeps its own reachable control without overflowing.
  "@media (max-width:760px){.history-period>summary{padding:var(--space-2);gap:var(--space-1)}.history-range{margin-left:0}}",
  "@media (max-width:560px){[data-history-switch]{max-width:100%}.history-toggle{gap:var(--space-1);padding:var(--space-1) var(--space-1)}}.history-toggle{white-space:nowrap}",
  "@media (forced-colors:active){.history-track{border:1px solid ButtonText}.history-toggle:focus-visible{outline-color:Highlight}}",
].join("");
