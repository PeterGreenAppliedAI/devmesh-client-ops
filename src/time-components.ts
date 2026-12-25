/**
 * Reusable, server-rendered time components shared by later Time, Home and
 * hierarchy pages: the weekly progress panel, the Start timer dialog, the Time
 * settings dialog and the reusable popover triggers and idle-prompt preview.
 *
 * Every renderer is pure: it reads the snapshot it is handed, escapes every
 * stored or submitted value exactly once with the shared HTML helpers, derives
 * the reference week through the existing `selectTimeWeek` selector and reuses
 * the shared placement controls, timer context and guarded form action targets.
 * Nothing here opens a store, takes a clock of its own or writes anything, and
 * every instance takes a unique `prefix` so several popovers can coexist.
 */
import { dataAttr, escapeHtml, renderFormSummary, richLink, type FieldError } from "./html.ts";
import { invoiceHours } from "./invoice-panels.ts";
import { selectTimeWeek, type TimeWeek } from "./time-queries.ts";
import { localDayOf, TIME_ACTION_TARGETS } from "./time-forms.ts";
import { MAX_HOURLY_RATE, MAX_WORKED_MINUTES } from "./time-limits.ts";
import { renderPlacementControls, resolvePlacementOrNull } from "./time-entry-form.ts";
import { timerContextFor, timerKindLabel, type TimerContext } from "./timer-bar.ts";
import { DEFAULT_TIMER_KIND, TIMER_KINDS, type TimerKind } from "./timer.ts";
import type { Snapshot } from "./store.ts";
import { icon } from "./ui-icons.ts";

/** The typed input every time component accepts. */
export interface TimeComponentsInput {
  readonly snapshot: Snapshot;
  /** The single reference instant this render was built from. */
  readonly now: Date;
  /** A unique instance prefix keeping ids and popover targets distinct. */
  readonly prefix: string;
  /** Submitted values restored over the saved/defaults, keyed by control name. */
  readonly values?: Readonly<Record<string, string>>;
  /** Validation messages with their controls, in the form's own order. */
  readonly errors?: readonly FieldError[];
  /** The form summary message shown above the controls when refused. */
  readonly summary?: string;
}

/** The two weekly-panel modes: the Time page and the Home page. */
export type WeekPanelMode = "time" | "home";

/** A supplied optional preselected placement for a Start timer dialog. */
export interface PlacementChoice {
  readonly clientId?: string;
  readonly engagementId?: string;
  readonly projectId?: string;
}

/** The seven short weekday names, exhaustive for one ordered week. */
const WEEKDAY_NAMES = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"] as const;

/** The configured idle interval, or the store's 90-minute default. */
function idleMinutesOf(snapshot: Snapshot): number {
  return snapshot.settings?.idle_prompt_minutes ?? 90;
}

/** One endpoint of the week range: its day, month and four-digit year. */
function rangeEndpoint(day: string): {
  readonly date: number;
  readonly month: number;
  readonly year: number;
  readonly monthName: string;
} {
  const year = Number(day.slice(0, 4));
  const month = Number(day.slice(5, 7));
  const date = Number(day.slice(8, 10));
  const names = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  const monthName = Number.isFinite(month) && month >= 1 && month <= 12 ? names[month - 1]! : "";
  return { date, month, year, monthName };
}

/**
 * The compact range of the reference week: `14–20 Dec` within one month,
 * `30 Nov–6 Dec` across months and `28 Dec 2026–3 Jan 2027` across years,
 * matching the period ranges the history sections print.
 */
export function weekRangeLabel(days: readonly { readonly date: string }[]): string {
  const first = days[0];
  const last = days[days.length - 1];
  if (first === undefined || last === undefined) return "";
  const start = rangeEndpoint(first.date);
  const end = rangeEndpoint(last.date);
  const dash = "\u2013";
  const year = (value: number) => String(value).padStart(4, "0");
  const crossYear = start.year !== end.year;
  const sameMonth = start.month === end.month && !crossYear;
  if (sameMonth) return `${start.date}${dash}${end.date} ${end.monthName}`;
  if (crossYear) {
    return `${start.date} ${start.monthName} ${year(start.year)}${dash}${end.date} ${end.monthName} ${year(end.year)}`;
  }
  return `${start.date} ${start.monthName}${dash}${end.date} ${end.monthName}`;
}

/** The weekday short name of one stored calendar day, Monday-first. */
function weekdayOf(day: string): string {
  const [year, month, date] = day.split("-").map(Number);
  const at = new Date(0);
  at.setUTCHours(0, 0, 0, 0);
  at.setUTCFullYear(year!, month! - 1, date!);
  return WEEKDAY_NAMES[(at.getUTCDay() + 6) % 7] ?? "";
}

/** The reference day of the week: the supplied instant's server-local day. */
export function referenceDayOf(now: Date): string {
  return localDayOf(now.toISOString());
}

/** The unrounded percentage of target worked, capped for the drawn fill. */
export function weeklyPercent(week: TimeWeek): number {
  if (!(week.targetHours > 0)) return 0;
  return Math.round((week.totalHours / week.targetHours) * 100);
}

/**
 * The weekly progress panel: the reference week's range, the confirmed total
 * and target, the billable hours, a named percentage meter capped at its track,
 * the seven ordered daily bars and the three shortcuts to drafts, unbilled work
 * and the invoice memo. Time mode labels the total Confirmed hours; Home mode
 * supplies Log time and Open Time.
 */
export function renderWeeklyPanel(
  input: TimeComponentsInput,
  mode: WeekPanelMode,
  selected?: TimeWeek,
): string {
  const today = referenceDayOf(input.now);
  const week = selected ?? selectTimeWeek(input.snapshot, today);
  const totalText = `${invoiceHours(week.totalHours)} h`;
  const targetText = `of ${invoiceHours(week.targetHours)} h target`;
  const billableText = `${invoiceHours(week.billableHours)} h`;
  const percent = weeklyPercent(week);
  const capped = Math.max(0, Math.min(100, percent));
  const headingId = `${input.prefix}-week-heading`;
  const largest = week.days.reduce((max, day) => Math.max(max, day.hours), 0);
  const actions =
    mode === "time"
      ? `<span class="tw-sub" data-week-confirmed>Confirmed hours</span>`
      : `<div class="tw-actions" data-week-actions>` +
        richLink("/new/time-entry", "ui-link", `${icon("plus")}<span>Log time</span>`, dataAttr("data-week-link", "log-time")) +
        richLink("/time", "ui-link", `<span>Open Time</span>${icon("right")}`, dataAttr("data-week-link", "open-time")) +
        `</div>`;
  const days = week.days
    .map((day, index) => {
      // The rounded share stays the compatibility attribute both modes emit; Home
      // draws the unrounded ratio against the day's drawing space so fractional
      // hours keep their relative heights, while Time keeps the rounded percentage.
      const ratio = largest > 0 ? Math.max(0, day.hours) / largest : 0;
      const share = largest <= 0 ? 0 : Math.round(ratio * 100);
      const drawn = mode === "home" ? ratio * 100 : share;
      const current = day.date === today ? ` aria-current="date"` : "";
      const tone = day.hours <= 0 ? ` data-zero="true"` : "";
      return (
        `<li class="tw-day"${dataAttr("data-day", day.date)}${current}${tone}>` +
        `<span class="tw-day-hours" data-day-hours>${escapeHtml(invoiceHours(day.hours))}</span>` +
        `<span class="tw-plot" data-day-plot aria-hidden="true"><span class="tw-bar" data-day-bar data-day-share="${share}" style="height:${drawn}%"></span></span>` +
        `<time datetime="${escapeHtml(day.date)}">${escapeHtml(weekdayOf(day.date) || String(index + 1))}</time>` +
        `</li>`
      );
    })
    .join("");
  const shortcuts =
    `<div class="tw-review">` +
    richLink(
      "/time#drafts",
      "ui-link",
      `${icon("draft")}<span>Drafts to confirm</span><strong data-week-drafts>${week.drafts.totals.count}</strong>${icon("right")}`,
      dataAttr("data-week-link", "drafts"),
    ) +
    richLink(
      "/time#unbilled",
      "ui-link",
      `${icon("paper")}<span>Unbilled</span><strong data-week-unbilled>${escapeHtml(invoiceHours(week.unbilled.totals.hours))} h</strong>${icon("right")}`,
      dataAttr("data-week-link", "unbilled"),
    ) +
    richLink(
      "/time/invoice-memo",
      "tw-preview ui-link",
      `${icon("memo")}<span>Preview invoice memo</span>${icon("arrow")}`,
      dataAttr("data-week-link", "invoice-preview"),
    ) +
    `</div>`;
  return (
    `<section class="panel tw-panel" aria-labelledby="${escapeHtml(headingId)}"${dataAttr("data-week-panel", mode)}${dataAttr("data-week-today", today)}>` +
    `<div class="tw-top"><h2 id="${escapeHtml(headingId)}">${icon("clock")}<span>Time this week</span></h2>` +
    `<span class="tw-range" data-week-range>${escapeHtml(weekRangeLabel(week.days))}</span>${actions}</div>` +
    `<div class="tw-data">` +
    `<div class="tw-metrics">` +
    `<div class="tw-value"><strong data-week-total>${escapeHtml(totalText)}</strong><span data-week-target>${escapeHtml(targetText)}</span></div>` +
    `<div class="tw-progress" role="meter" aria-label="Hours this week" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${capped}" data-week-percent="${percent}" aria-valuetext="${escapeHtml(`${totalText} of ${invoiceHours(week.targetHours)} h target`)}">` +
    `<span data-week-meter-fill style="width:${capped}%"></span></div>` +
    `<p class="tw-billable"><b data-week-billable>${escapeHtml(billableText)}</b> billable</p>` +
    `</div>` +
    `<ol class="tw-days" aria-label="Total hours by day">${days}</ol>` +
    shortcuts +
    `</div>` +
    `</section>`
  );
}

/**
 * Resolve one supplied placement for a Start timer dialog: the stored parents
 * of a supplied project or engagement win, an ambiguous client keeps its empty
 * engagement and the shared explanation, and no supplied placement leaves the
 * client unselected because a generic timer start has no authoritative context.
 */
function resolvedTimerPlacement(
  snapshot: Snapshot,
  placement: PlacementChoice | undefined,
): { readonly clientId: string; readonly engagementId: string; readonly projectId: string } {
  const suppliedClient = placement?.clientId ?? "";
  const suppliedEngagement = placement?.engagementId ?? "";
  const suppliedProject = placement?.projectId ?? "";
  const resolved = resolvePlacementOrNull(snapshot, suppliedClient, suppliedEngagement, suppliedProject);
  if (resolved !== null) {
    return {
      clientId: resolved.clientId,
      engagementId: resolved.engagementId,
      projectId: resolved.projectId ?? suppliedProject,
    };
  }
  return { clientId: suppliedClient, engagementId: suppliedEngagement, projectId: suppliedProject };
}

/**
 * One labelled dialog field: a real label-for, the escaped control and the
 * shared field-error slot, scoped to the component rather than the editor.
 */
function dialogField(
  prefix: string,
  name: string,
  label: string,
  control: string,
  errors: readonly FieldError[],
  wide: boolean,
  describedBy?: string,
): string {
  const matched = errors.filter((error) => error.field === name);
  const id = `${prefix}-${name}`;
  let attrs = "";
  let message = "";
  if (matched.length > 0) {
    const errorId = `${id}-error`;
    const tokens = describedBy === undefined ? escapeHtml(errorId) : `${escapeHtml(describedBy)} ${escapeHtml(errorId)}`;
    attrs = `${dataAttr("aria-invalid", "true")} aria-describedby="${tokens}"`;
    const text = matched.map((error) => escapeHtml(error.display ?? error.message)).join(" ");
    message = `<p class="tw-field-error" id="${escapeHtml(errorId)}" data-field-error="${escapeHtml(name)}">${text}</p>`;
  } else if (describedBy !== undefined) {
    attrs = ` aria-describedby="${escapeHtml(describedBy)}"`;
  }
  const labelled = control.replace(`name="${escapeHtml(name)}"`, `name="${escapeHtml(name)}"${attrs}`);
  return (
    `<div class="tw-field${wide ? " tw-wide" : ""}">` +
    `<label class="tw-label" for="${escapeHtml(id)}">${escapeHtml(label)}</label>` +
    `${labelled}${message}</div>`
  );
}

/**
 * The shared replacement callout the Start timer dialog and the corrected Start
 * timer form both render while a session exists: the pause-adjusted whole
 * minutes of the draft the guarded replacement saves, never zero because the
 * store keeps a one-minute minimum, and the lowercase kind of the session being
 * saved. Through the worked-minute ceiling the callout promises that draft;
 * above it the replacement cannot be saved at the present duration, so the
 * callout instead carries the recovery sentence that explains how to stop it
 * with an earlier end time and names the limit in hours. The session's
 * canonical identity and kind travel on the text span as escaped data
 * attributes so the fixed timer script can keep every matching callout current
 * without reading editable destination fields. An absent session renders
 * nothing.
 */
export function replacementWarning(session: TimerContext | undefined): string {
  if (session === undefined) return "";
  const minutes = Math.max(1, Math.floor(session.elapsedMs / 60000));
  const unit = minutes === 1 ? "minute" : "minutes";
  const kind = session.kindLabel.toLowerCase();
  const recovery =
    "The current timer exceeds the limit of 24 hours. Stop it with an earlier end time before starting a new timer.";
  const sentence =
    minutes > MAX_WORKED_MINUTES
      ? recovery
      : `Starting a new timer saves the current ${minutes} ${unit} of ${kind} as a draft.`;
  return (
    `<p class="tw-callout" role="status" data-replacement-warning>` +
    `${icon("stopwatch")}<span data-replacement-text${dataAttr("data-replacement-started-at", session.startedAt)}${dataAttr("data-replacement-kind", session.kind)}${dataAttr("data-replacement-max-minutes", String(MAX_WORKED_MINUTES))}${dataAttr("data-replacement-recovery", recovery)}>${escapeHtml(sentence)}</span></p>`
  );
}

/** The three controls that make up one submitted placement group. */
const TIMER_PLACEMENT_FIELDS = ["clientId", "engagementId", "projectId"] as const;

/**
 * A submitted placement group, detected by the presence of any placement key so
 * an explicit empty selection — including a cleared project — is preserved
 * rather than replaced by the original page placement.
 */
function submittedTimerPlacement(
  values: Readonly<Record<string, string>>,
): PlacementChoice | undefined {
  const supplied = TIMER_PLACEMENT_FIELDS.some((name) => Object.hasOwn(values, name));
  if (!supplied) return undefined;
  return {
    clientId: values["clientId"] ?? "",
    engagementId: values["engagementId"] ?? "",
    projectId: values["projectId"] ?? "",
  };
}

/** The reusable Start timer trigger that opens the dialog by its unique id. */
export function startTimerTrigger(prefix: string, label = "Start timer"): string {
  const dialogId = `${prefix}-start`;
  return (
    `<button type="button" class="tw-trigger" popovertarget="${escapeHtml(dialogId)}"${dataAttr("data-start-timer-trigger", prefix)}>` +
    `${icon("play")}<span>${escapeHtml(label)}</span></button>`
  );
}

/**
 * One scoped Start timer composition: the trigger that opens the dialog by its
 * shared instance prefix and the dialog itself, built from the same
 * `TimeComponentsInput` and optional `PlacementChoice` so the two can never
 * drift apart or repeat the prefix rule at a call site. The returned
 * `trigger` and `dialog` are separate fragments because a composing layout
 * places the trigger in its header action slot and the dialog after the
 * detail grid, outside every panel.
 */
export function renderTimerStart(
  input: TimeComponentsInput,
  placement?: PlacementChoice,
): { readonly trigger: string; readonly dialog: string } {
  return {
    trigger: startTimerTrigger(input.prefix),
    dialog: renderStartTimerDialog(input, placement),
  };
}

/**
 * The reusable Time settings trigger that opens the dialog by its unique id.
 * The canonical Time ledger instance also carries the unique `settings`
 * fragment identity that `/time#settings` targets; every other instance keeps
 * only its own prefix-scoped identity.
 */
export function timeSettingsTrigger(prefix: string, label = "Settings"): string {
  const dialogId = `${prefix}-settings`;
  const fragmentId = prefix === "time" ? ' id="settings"' : "";
  return (
    `<button type="button" class="tw-trigger tw-plain"${fragmentId} popovertarget="${escapeHtml(dialogId)}"${dataAttr("data-time-settings-trigger", prefix)}>` +
    `${icon("scope")}<span>${escapeHtml(label)}</span></button>`
  );
}

/**
 * The Start timer dialog: optional preselected placement through the shared
 * placement controls, the closed kind vocabulary defaulted to research, an
 * optional note, the hidden canonical session identity and, while a session
 * exists, the pause-adjusted replacement warning. It posts only the six
 * allowed timer-start fields to the existing guarded target. The placement
 * controls sit under the trusted editor's `data-time-editor` and manual-mode
 * hooks so a composing layout that opts into the script resolves dependants.
 */
export function renderStartTimerDialog(
  input: TimeComponentsInput,
  placement?: PlacementChoice,
): string {
  const prefix = input.prefix;
  const errors = input.errors ?? [];
  const values = input.values ?? {};
  const dialogId = `${prefix}-start`;
  const titleId = `${prefix}-start-title`;
  const session = timerContextFor(input.snapshot, input.now);
  const startedAt = session?.startedAt ?? "";
  const selection = resolvedTimerPlacement(
    input.snapshot,
    submittedTimerPlacement(values) ?? placement,
  );
  const kindValue = values["kind"] ?? DEFAULT_TIMER_KIND;
  const kindOptions = TIMER_KINDS.map(
    (kind: TimerKind) =>
      `<option value="${escapeHtml(kind)}"${kind === kindValue ? " selected" : ""}>${escapeHtml(timerKindLabel(kind))}</option>`,
  ).join("");
  const warning = replacementWarning(session);
  const summary = input.summary === undefined && errors.length === 0
    ? ""
    : renderFormSummary(input.summary ?? "", errors, []);
  const placementControls = renderPlacementControls(
    { snapshot: input.snapshot, now: input.now, prefix, errors },
    selection,
  );
  return (
    `<section id="${escapeHtml(dialogId)}" class="tw-dialog te-dialog" popover="auto" aria-labelledby="${escapeHtml(titleId)}"${dataAttr("data-start-timer-dialog", prefix)}>` +
    `<div class="te-pane-title"><h2 id="${escapeHtml(titleId)}">${icon("stopwatch")}<span>Start timer</span></h2>` +
    `<button type="button" class="te-xbtn" popovertarget="${escapeHtml(dialogId)}" aria-label="Close">${icon("close")}</button></div>` +
    `<form method="post" action="${escapeHtml(TIME_ACTION_TARGETS["timer-start"])}" class="tw-form" data-form novalidate>` +
    `<div class="tw-pop-body">` +
    summary +
    `<div class="tw-placement-hook" data-time-editor data-mode="manual"${dataAttr("data-instance", prefix)}>` +
    placementControls +
    `</div>` +
    dialogField(
      prefix,
      "kind",
      "Kind",
      `<select id="${escapeHtml(`${prefix}-kind`)}" name="kind" data-field="kind">${kindOptions}</select>`,
      errors,
      true,
    ) +
    dialogField(
      prefix,
      "note",
      "Note (optional)",
      `<input id="${escapeHtml(`${prefix}-note`)}" type="text" name="note" value="${escapeHtml(values["note"] ?? "")}" placeholder="What are you working on?" data-field="note">`,
      errors,
      true,
    ) +
    `<input type="hidden" name="startedAt" value="${escapeHtml(startedAt)}" data-start-identity>` +
    warning +
    `</div>` +
    `<div class="tw-actions-bar">` +
    `<button type="button" class="action-secondary" popovertarget="${escapeHtml(dialogId)}" data-start-cancel>Cancel</button>` +
    `<button type="submit" class="action-primary">${icon("play")}<span>Start timer</span></button>` +
    `</div>` +
    `</form>` +
    `</section>`
  );
}

/**
 * One optional hourly-rate bound: the submitted text when the submission
 * carried it, otherwise the stored amount at two decimal places, including
 * `0.00`, and an empty string when the side carries no bound. The input is
 * text with a decimal keypad and a decorative visible dollar sign, so a
 * malformed submission and its original spelling survive correction.
 */
function rateBoundText(
  values: Readonly<Record<string, string>>,
  name: string,
  stored: number | undefined,
): string {
  const submitted = values[name];
  if (submitted !== undefined) return submitted;
  return stored === undefined ? "" : stored.toFixed(2);
}

/**
 * The two optional hourly-rate bound controls, labelled, ordered and marked
 * with the same accessible help: either side left empty removes the owner's
 * limit on that side, the absolute ceiling is the shared policy's maximum and
 * zero stays available for unpaid work. `renderField` places the label, the
 * control and its error slot on the surface the fields are shown in, so the
 * dialog and the correction page share one field definition, order and help.
 */
export function rateBoundFields(
  prefix: string,
  values: Readonly<Record<string, string>>,
  settings: Snapshot["settings"],
  renderField: (name: string, label: string, control: string, describedBy: string) => string,
): string {
  const helpId = `${prefix}-rate-help`;
  const ceiling = MAX_HOURLY_RATE.toLocaleString("en-US", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
  const bounds: readonly [string, string, number | undefined][] = [
    ["lowest_hourly_rate", "Lowest hourly rate", settings?.lowest_hourly_rate],
    ["highest_hourly_rate", "Highest hourly rate", settings?.highest_hourly_rate],
  ];
  return (
    bounds
      .map(([name, label, stored]) => {
        const id = `${prefix}-${name}`;
        const control =
          `<span class="tw-example" data-rate-control>` +
          `<span aria-hidden="true">$</span>` +
          `<input id="${escapeHtml(id)}" class="tw-prefix" type="text" name="${escapeHtml(name)}" value="${escapeHtml(rateBoundText(values, name, stored))}" inputmode="decimal" autocomplete="off" spellcheck="false" data-field="${escapeHtml(name)}">` +
          `</span>`;
        return renderField(name, label, control, helpId);
      })
      .join("") +
    `<p class="tw-field tw-wide te-hint" id="${escapeHtml(helpId)}" data-rate-bounds-help>` +
    `Leave either hourly-rate limit empty to remove the owner's limit on that side. ` +
    `The absolute maximum is $${escapeHtml(ceiling)}, and $0.00 remains available for unpaid work.` +
    `</p>`
  );
}

/**
 * The Time settings dialog: the stored weekly target, idle-prompt interval,
 * invoice prefix and two optional hourly-rate bounds, defaulting to 25, 90 and
 * an empty prefix, posting the five guarded settings fields to the existing
 * target. The example invoice number shows the editable prefix beside the
 * fixed, unsubmitted `-12` suffix, so typing updates the example without
 * another script, and Save settings, Cancel and Preview idle prompt follow the
 * reference dialog.
 */
export function renderTimeSettingsDialog(input: TimeComponentsInput): string {
  const prefix = input.prefix;
  const errors = input.errors ?? [];
  const values = input.values ?? {};
  const settings = input.snapshot.settings;
  const dialogId = `${prefix}-settings`;
  const titleId = `${prefix}-settings-title`;
  const previewId = `${prefix}-idle`;
  const target = values["weekly_target_hours"] ?? String(settings?.weekly_target_hours ?? 25);
  const idle = values["idle_prompt_minutes"] ?? String(settings?.idle_prompt_minutes ?? 90);
  const invoicePrefix = values["invoice_prefix"] ?? settings?.invoice_prefix ?? "";
  return (
    `<section id="${escapeHtml(dialogId)}" class="tw-dialog te-dialog" popover="auto" aria-labelledby="${escapeHtml(titleId)}"${dataAttr("data-settings-dialog", prefix)}>` +
    `<div class="te-pane-title"><h2 id="${escapeHtml(titleId)}">${icon("scope")}<span>Time settings</span></h2>` +
    `<button type="button" class="te-xbtn" popovertarget="${escapeHtml(dialogId)}" aria-label="Close">${icon("close")}</button></div>` +
    `<form method="post" action="${escapeHtml(TIME_ACTION_TARGETS.settings)}" class="tw-form" data-form data-time-editor data-mode="settings"${dataAttr("data-instance", prefix)} novalidate>` +
    `<div class="tw-pop-body">` +
    `<div class="tw-fields">` +
    dialogField(
      prefix,
      "weekly_target_hours",
      "Weekly target (hours)",
      `<input id="${escapeHtml(`${prefix}-weekly_target_hours`)}" type="number" name="weekly_target_hours" value="${escapeHtml(target)}" min="1" step="any" inputmode="decimal" data-field="weekly_target_hours">`,
      errors,
      false,
    ) +
    dialogField(
      prefix,
      "idle_prompt_minutes",
      "Idle prompt (minutes)",
      `<input id="${escapeHtml(`${prefix}-idle_prompt_minutes`)}" type="number" name="idle_prompt_minutes" value="${escapeHtml(idle)}" min="1" step="1" inputmode="numeric" data-field="idle_prompt_minutes">`,
      errors,
      false,
    ) +
    `<div class="tw-field tw-wide">` +
    `<label class="tw-label" for="${escapeHtml(`${prefix}-invoice_prefix`)}">Invoice prefix</label>` +
    `<p class="tw-example" data-invoice-example>Example invoice number — ` +
    `<input id="${escapeHtml(`${prefix}-invoice_prefix`)}" class="tw-prefix" type="text" name="invoice_prefix" value="${escapeHtml(invoicePrefix)}" data-field="invoice_prefix" autocomplete="off" spellcheck="false">` +
    `<span data-invoice-example-suffix>-12</span></p>` +
    (errors.some((error) => error.field === "invoice_prefix")
      ? `<p class="tw-field-error" id="${escapeHtml(`${prefix}-invoice_prefix-error`)}" data-field-error="invoice_prefix">${escapeHtml(
          errors
            .filter((error) => error.field === "invoice_prefix")
            .map((error) => error.display ?? error.message)
            .join(" "),
        )}</p>`
      : "") +
    `</div>` +
    rateBoundFields(prefix, values, settings, (name, label, control, describedBy) =>
      dialogField(prefix, name, label, control, errors, false, describedBy),
    ) +
    `<button type="button" class="tw-link-button" popovertarget="${escapeHtml(previewId)}"${dataAttr("data-idle-preview-trigger", prefix)}>${icon("stopwatch")}<span>Preview idle prompt</span></button>` +
    `</div>` +
    `<div class="tw-actions-bar">` +
    `<button type="button" class="action-secondary" popovertarget="${escapeHtml(dialogId)}" data-settings-cancel>Cancel</button>` +
    `<button type="submit" class="action-primary">${icon("check")}<span>Save settings</span></button>` +
    `</div>` +
    `</form>` +
    `</section>` +
    renderIdlePreview(input, previewId)
  );
}

/**
 * The instance-scoped idle-prompt preview: the configured interval's example
 * wording and the three choices as non-submitting buttons that dismiss the
 * example. It carries no POST form, no session identity and no live-timer hook,
 * so dismissing or choosing can never write or disturb a running timer.
 */
export function renderIdlePreview(input: TimeComponentsInput, previewId?: string): string {
  const prefix = input.prefix;
  const id = previewId ?? `${prefix}-idle`;
  const titleId = `${prefix}-idle-title`;
  const minutes = idleMinutesOf(input.snapshot);
  const dismiss = `type="button" popovertarget="${escapeHtml(id)}"`;
  return (
    `<section id="${escapeHtml(id)}" class="tw-dialog te-dialog" popover="auto" aria-labelledby="${escapeHtml(titleId)}"${dataAttr("data-idle-preview", prefix)}>` +
    `<div class="te-pane-title"><h2 id="${escapeHtml(titleId)}">${icon("stopwatch")}<span>Still on this?</span></h2>` +
    `<button ${dismiss} class="te-xbtn" aria-label="Close">${icon("close")}</button></div>` +
    `<div class="tw-pop-body">` +
    `<p class="tw-preview-who" data-idle-preview-who>Northwind Advisory · Research</p>` +
    `<p class="tw-sub" data-idle-preview-message>You’ve been idle for ${escapeHtml(String(minutes))} minutes. When should the timer stop?</p>` +
    `<div class="tw-stack">` +
    `<button ${dismiss} class="action-primary" data-idle-choice="keep-going">${icon("play")}<span>Keep going</span></button>` +
    `<button ${dismiss} class="action-secondary" data-idle-choice="stop-now">Stop now</button>` +
    `<button ${dismiss} class="action-secondary" data-idle-choice="stop-idle">Stop at the time I went idle</button>` +
    `</div>` +
    `</div>` +
    `</section>`
  );
}
