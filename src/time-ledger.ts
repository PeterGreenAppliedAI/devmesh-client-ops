/**
 * The Time ledger: the reusable, server-rendered body and heading actions of
 * the Time view, composed from one existing weekly snapshot selection.
 *
 * The module is pure: it reads the frozen snapshot it is handed, takes one
 * reference instant and derives the week once through `selectTimeWeek`, so the
 * weekly panel, the cross-date drafts, the unbilled billable groups and the
 * seven daily lists all read the same selection. Every stored or submitted
 * value is escaped once with the shared helpers, every dialog is owned by one
 * map keyed by the entry's canonical id (so the unbilled pencil and the daily
 * entry open the same editor without duplicating controls), and no route is
 * registered here: the later Time route composition supplies the page shell
 * and this module's `renderHeading` callback.
 */
import { initialsOf } from "./dashboard.ts";
import { dataAttr, escapeHtml, richLink, type FieldError } from "./html.ts";
import { invoiceDayLabel, invoiceDollars, invoiceHours } from "./invoice-panels.ts";
import type { Snapshot } from "./store.ts";
import {
  renderLockedEntry,
  renderManualEditor,
  renderReviewDialog,
  TIME_ENTRY_SOURCE_LABELS,
  timeTypeLabel,
} from "./time-entry-form.ts";
import {
  referenceDayOf,
  renderStartTimerDialog,
  renderTimeSettingsDialog,
  renderWeeklyPanel,
  startTimerTrigger,
  timeSettingsTrigger,
  type TimeComponentsInput,
} from "./time-components.ts";
import { selectTimeWeek, type TimeEntryRecord, type TimeWeek, type TimeWeekDay } from "./time-queries.ts";
import { timerKindLabel } from "./timer-bar.ts";
import { icon } from "./ui-icons.ts";

/** The ledger's own input: the shared component input, with its instance prefix. */
export interface TimeLedgerInput extends TimeComponentsInput {}

/** What the ledger hands the page shell: its body, heading and editor opt-in. */
export interface TimeLedgerResult {
  /** The already-escaped page body: weekly panel, ledger columns and dialogs. */
  readonly body: string;
  /** The heading composition receiving the shell's one escaped `h1` markup. */
  readonly renderHeading: (h1Html: string) => string;
  /** True because the body owns time-entry editors the shared script resolves. */
  readonly editor: true;
}

/** The full weekday names, Monday-first, matching the week order. */
const WEEKDAY_NAMES = ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"] as const;

/** The three-letter uppercase month names the day tiles print. */
const MONTH_NAMES = ["JAN", "FEB", "MAR", "APR", "MAY", "JUN", "JUL", "AUG", "SEP", "OCT", "NOV", "DEC"] as const;

/** The active-minute threshold above which a timer draft shows the warning. */
const OVER_12_HOURS_MINUTES = 720;

/** The fixed wording of the over-twelve-hour ledger warning. */
const OVER_12_HOURS_TEXT = "Over 12 h · Check end time";

/** The fallback shown instead of a missing description. */
const MISSING_DESCRIPTION = "Add a description";

/** The fallback shown instead of an unset rate or an unpriced amount. */
const RATE_NEEDED = "Rate needed";

/** The Monday-first weekday index of one stored calendar day. */
function weekdayIndex(day: string): number {
  const [year, month, date] = day.split("-").map(Number);
  const at = new Date(0);
  at.setUTCHours(0, 0, 0, 0);
  at.setUTCFullYear(year!, month! - 1, date!);
  return (at.getUTCDay() + 6) % 7;
}

/** The full weekday name of one stored calendar day. */
function weekdayName(day: string): string {
  return WEEKDAY_NAMES[weekdayIndex(day)] ?? "";
}

/** The three-letter uppercase month of one stored calendar day. */
function monthTile(day: string): string {
  const month = Number(day.slice(5, 7));
  return Number.isFinite(month) && month >= 1 && month <= 12 ? MONTH_NAMES[month - 1]! : "";
}

/** The calendar day number of one stored day, without its leading zero. */
function dayNumber(day: string): string {
  const date = Number(day.slice(8, 10));
  return Number.isFinite(date) ? String(date) : day;
}

/** The actual worked duration, such as `50 min` or `12 h 15 min`. */
export function actualDuration(minutes: number): string {
  if (minutes < 60) return `${minutes} min`;
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  return rest === 0 ? `${hours} h` : `${hours} h ${rest} min`;
}

/** Group the whole-dollar digits of `invoiceDollars`, so `$1650` reads `$1,650`. */
export function ledgerDollars(value: number): string {
  const text = invoiceDollars(value);
  const point = text.indexOf(".");
  const whole = point === -1 ? text.slice(1) : text.slice(1, point);
  const fraction = point === -1 ? "" : text.slice(point);
  return `$${whole.replace(/\B(?=(\d{3})+(?!\d))/g, ",")}${fraction}`;
}

/** One stored rate as `$100/h`, keeping a priced zero as `$0/h`. */
function ledgerRate(rate: number | null): string {
  if (rate === null) return RATE_NEEDED;
  const text = Number.isInteger(rate) ? String(rate) : String(Math.round(rate * 100) / 100);
  return `$${text}/h`;
}

/** The stored description, or the clear prompt that asks for one. */
function descriptionOf(entry: TimeEntryRecord): string {
  return entry.description === "" ? MISSING_DESCRIPTION : entry.description;
}

/** The stored client name, or the stored id when no client resolves. */
function clientNameOf(snapshot: Snapshot, entry: TimeEntryRecord): string {
  if (entry.scope.client !== null) return entry.scope.client.name;
  const client = snapshot.clients.find((candidate) => candidate.id === entry.clientId);
  return client === undefined ? entry.clientId : client.name;
}

/** One entry's shared compact editor prefix, keyed by its canonical id. */
function editorPrefix(prefix: string, entry: TimeEntryRecord): string {
  return `${prefix}-${entry.id}`;
}

/** True when a draft is a stopped timer and opens by its own fragment. */
function isStoppedTimerDraft(entry: TimeEntryRecord): boolean {
  return entry.source === "timer" && entry.startedAt !== undefined && entry.state === "draft";
}

/** The dialog id of one editable entry's compact editor. */
function dialogIdOf(prefix: string, entry: TimeEntryRecord): string {
  if (entry.invoiceNumber !== "") return `te-locked-${editorPrefix(prefix, entry)}`;
  return isStoppedTimerDraft(entry) ? entry.id : `te-review-${editorPrefix(prefix, entry)}`;
}

/** The status line of one draft: its client, kind and source. */
function draftScope(snapshot: Snapshot, entry: TimeEntryRecord): string {
  const source = TIME_ENTRY_SOURCE_LABELS[entry.source] ?? entry.source;
  return `${clientNameOf(snapshot, entry)} · ${timerKindLabel(entry.kind)} · ${source}`;
}

/** One row of the Drafts to confirm list. */
function draftRow(input: TimeLedgerInput, entry: TimeEntryRecord): string {
  const prefix = input.prefix;
  const warning = entry.source === "timer" && entry.minutes > OVER_12_HOURS_MINUTES
    ? `<span class="tl-flag"${dataAttr("data-draft-warning", entry.id)}>${icon("alert")}<span>${escapeHtml(OVER_12_HOURS_TEXT)}</span></span>`
    : "";
  const reviewLabel = `Review ${descriptionOf(entry)}`;
  const review = isStoppedTimerDraft(entry)
    ? richLink(
        `#${entry.id}`,
        "soft-btn ui-link",
        "Review",
        `${dataAttr("aria-label", reviewLabel)}${dataAttr("data-draft-review", entry.id)}`,
      )
    : `<button type="button" class="soft-btn" popovertarget="${escapeHtml(dialogIdOf(prefix, entry))}"${dataAttr("aria-label", reviewLabel)}${dataAttr("data-draft-review", entry.id)}>Review</button>`;
  return (
    `<article class="tl-line tl-draft"${dataAttr("data-draft-entry", entry.id)}>` +
    `<time class="tl-daybox" datetime="${escapeHtml(entry.date)}"><small>${escapeHtml(monthTile(entry.date))}</small><b>${escapeHtml(dayNumber(entry.date))}</b></time>` +
    `<div class="tl-line-text"><h3>${escapeHtml(descriptionOf(entry))}</h3><p>${escapeHtml(draftScope(input.snapshot, entry))}</p>${warning}</div>` +
    `<div class="tl-num"><b>${escapeHtml(actualDuration(entry.minutes))}</b><small>${escapeHtml(invoiceHours(entry.hours))} h rounded</small></div>` +
    review +
    `</article>`
  );
}

/** The Drafts to confirm panel: count chip, rows in selector order and its empty message. */
function renderDrafts(input: TimeLedgerInput, week: TimeWeek): string {
  const count = week.drafts.totals.count;
  const rows = week.drafts.entries.map((entry) => draftRow(input, entry)).join("");
  const body = rows === ""
    ? `<p class="tl-empty"${dataAttr("data-drafts-empty", "")}>No drafts to confirm.</p>`
    : rows;
  return (
    `<section class="panel tl-panel" id="drafts" aria-labelledby="${escapeHtml(input.prefix)}-drafts-heading"${dataAttr("data-ledger-drafts", input.prefix)}>` +
    `<div class="tl-pane-title"><h2 id="${escapeHtml(input.prefix)}-drafts-heading">${icon("draft")}<span>Drafts to confirm</span></h2>` +
    `<span class="tl-count"${dataAttr("data-draft-count", String(count))}>${escapeHtml(String(count))}</span></div>` +
    body +
    `</section>`
  );
}

/** One client group of the unbilled list: its band, rows and subtotal. */
function unbilledClient(
  input: TimeLedgerInput,
  clientId: string,
  clientName: string,
  hours: number,
  amount: number | null,
  entries: readonly TimeEntryRecord[],
): string {
  const prefix = input.prefix;
  const money = amount === null ? RATE_NEEDED : ledgerDollars(amount);
  const rows = entries.map((entry) => {
    const rowAmount = entry.amount === null ? RATE_NEEDED : ledgerDollars(entry.amount);
    const edit =
      `<button type="button" class="tl-xbtn" popovertarget="${escapeHtml(dialogIdOf(prefix, entry))}"` +
      `${dataAttr("aria-label", `Edit ${descriptionOf(entry)}`)}${dataAttr("data-unbilled-edit", entry.id)}>${icon("edit")}</button>`;
    return (
      `<div class="tl-line tl-bill"${dataAttr("data-unbilled-entry", entry.id)}>` +
      `<div class="tl-line-text"><b>${escapeHtml(descriptionOf(entry))}</b>` +
      `<p>${escapeHtml(invoiceDayLabel(entry.date))} · ${escapeHtml(timerKindLabel(entry.kind))} · ${escapeHtml(ledgerRate(entry.rate))}</p></div>` +
      `<span>${escapeHtml(invoiceHours(entry.hours))} h</span>` +
      `<b${dataAttr("data-unbilled-amount", entry.id)}${entry.amount === null ? ` data-state="unpriced"` : ""}>${escapeHtml(rowAmount)}</b>` +
      edit +
      `</div>`
    );
  }).join("");
  return (
    `<div class="tl-client-band"${dataAttr("data-unbilled-client", clientId)}>` +
    `<span class="tl-client-tile" aria-hidden="true">${escapeHtml(initialsOf(clientName))}</span>` +
    `<h3>${richLink(`/clients/${encodeURIComponent(clientId)}`, "ui-link", escapeHtml(clientName))}</h3>` +
    `<strong${dataAttr("data-client-hours", clientId)}>${escapeHtml(invoiceHours(hours))} h</strong>` +
    `<strong${dataAttr("data-client-amount", clientId)}${amount === null ? ` data-state="unpriced"` : ""}>${escapeHtml(money)}</strong>` +
    `</div>` +
    rows
  );
}

/** The Unbilled by client panel, grouped by client identity in selector order. */
function renderUnbilled(input: TimeLedgerInput, week: TimeWeek): string {
  const list = week.unbilled;
  const buckets = new Map<string, TimeEntryRecord[]>();
  for (const entry of list.entries) {
    const bucket = buckets.get(entry.clientId);
    if (bucket === undefined) buckets.set(entry.clientId, [entry]);
    else bucket.push(entry);
  }
  const groups = list.byClient
    .map((total) =>
      unbilledClient(input, total.clientId, total.clientName, total.hours, total.amount, buckets.get(total.clientId) ?? []),
    )
    .join("");
  const totals = list.totals;
  const totalMoney = totals.amount === null ? RATE_NEEDED : ledgerDollars(totals.amount);
  const empty = totals.count === 0 && list.entries.length === 0
    ? `<p class="tl-empty"${dataAttr("data-unbilled-empty", "")}>No confirmed unbilled billable entries.</p>`
    : "";
  const totalBand = totals.count === 0
    ? ""
    : `<div class="tl-total"${dataAttr("data-unbilled-total", input.prefix)}>` +
      `<strong>Total</strong>` +
      `<strong${dataAttr("data-total-hours", "")}>${escapeHtml(invoiceHours(totals.hours))} h</strong>` +
      `<strong${dataAttr("data-total-amount", "")}${totals.amount === null ? ` data-state="unpriced"` : ""}>${escapeHtml(totalMoney)}</strong>` +
      `</div>`;
  return (
    `<section class="panel tl-panel" id="unbilled" aria-labelledby="unbilled-heading"${dataAttr("data-ledger-unbilled", input.prefix)}>` +
    `<div class="tl-pane-title"><h2 id="unbilled-heading">${icon("paper")}<span>Unbilled by client</span></h2>` +
    richLink(
      "/time/invoice-memo",
      "tl-time-link ui-link",
      `${icon("memo")}<span>Invoice memo</span>`,
      dataAttr("data-invoice-memo", input.prefix),
    ) +
    `</div>` +
    `<p class="tl-scope-note">Confirmed billable entries</p>` +
    empty +
    groups +
    totalBand +
    `</section>`
  );
}

/** One day row of This week by day: an expandable populated day or an empty 0 h day. */
function dayRow(input: TimeLedgerInput, day: TimeWeekDay, today: string): string {
  const prefix = input.prefix;
  const label = `<span>${escapeHtml(weekdayName(day.date))}<small>${escapeHtml(invoiceDayLabel(day.date))}</small></span>`;
  if (day.entries.length === 0) {
    return `<div class="tl-empty-day"${dataAttr("data-week-day", day.date)}${dataAttr("data-day-empty", "true")}>${label}<b>0 h</b></div>`;
  }
  const rows = day.entries.map((entry) => {
    const target = dialogIdOf(prefix, entry);
    const locked = entry.invoiceNumber !== "";
    const lockedNote = locked
      ? `<small class="tl-locked-note"${dataAttr("data-locked-notice", entry.id)}>${icon("lock")}<span>Locked · invoice ${escapeHtml(entry.invoiceNumber)}</span></small>`
      : "";
    return (
      `<button type="button" class="tl-day-entry" popovertarget="${escapeHtml(target)}"${dataAttr("data-day-entry", entry.id)}${locked ? ` data-locked="true"` : ""}>` +
      `<span>${escapeHtml(descriptionOf(entry))}<small>${escapeHtml(clientNameOf(input.snapshot, entry))} · ${escapeHtml(timeTypeLabel(entry.type))}</small>${lockedNote}</span>` +
      `<b>${escapeHtml(invoiceHours(entry.hours))} h</b></button>`
    );
  }).join("");
  const open = day.date === today ? " open" : "";
  const current = day.date === today ? ` class="tl-today"` : "";
  return (
    `<details${current}${open}${dataAttr("data-week-day", day.date)}>` +
    `<summary>${label}<b>${escapeHtml(invoiceHours(day.hours))} h</b>${icon("down")}</summary>` +
    rows +
    `</details>`
  );
}

/** The This week by day panel: Monday through Sunday in the week's own order. */
function renderDays(input: TimeLedgerInput, week: TimeWeek, today: string): string {
  const rows = week.days.map((day) => dayRow(input, day, today)).join("");
  return (
    `<section class="panel tl-panel tl-days" aria-labelledby="by-day-heading"${dataAttr("data-ledger-days", input.prefix)}>` +
    `<div class="tl-pane-title"><h2 id="by-day-heading">${icon("calendar")}<span>This week by day</span></h2></div>` +
    rows +
    `</section>`
  );
}

/**
 * Collect one shared editor per saved entry, keyed by the entry's canonical
 * id, so the unbilled pencil and the daily entry open the same dialog and no
 * controls are duplicated. Stopped timer drafts open by their own fragment id.
 */
function collectEditors(input: TimeLedgerInput, week: TimeWeek): readonly string[] {
  const prefix = input.prefix;
  const editors = new Map<string, string>();
  const add = (entry: TimeEntryRecord): void => {
    if (editors.has(entry.id)) return;
    const scopedPrefix = editorPrefix(prefix, entry);
    if (entry.invoiceNumber !== "") {
      editors.set(entry.id, renderLockedEntry({ snapshot: input.snapshot, now: input.now, entry, prefix: scopedPrefix }));
      return;
    }
    const fragment = isStoppedTimerDraft(entry);
    editors.set(
      entry.id,
      renderReviewDialog({
        snapshot: input.snapshot,
        now: input.now,
        entry,
        prefix: scopedPrefix,
        ...(fragment ? { fragment: true } : { variant: entry.state === "confirmed" ? "entry" : "review" }),
      }),
    );
  };
  for (const entry of week.drafts.entries) add(entry);
  for (const entry of week.unbilled.entries) add(entry);
  for (const day of week.days) for (const entry of day.entries) add(entry);
  return [...editors.values()];
}

/** The temporary manual-entry dialog opened from the heading's Log time action. */
function renderManualDialog(input: TimeLedgerInput): string {
  const prefix = input.prefix;
  const dialogId = `${prefix}-manual`;
  const titleId = `${prefix}-manual-title`;
  return (
    `<section id="${escapeHtml(dialogId)}" class="te-dialog tl-manual-dialog" popover="auto" aria-labelledby="${escapeHtml(titleId)}"${dataAttr("data-ledger-manual", prefix)}>` +
    `<div class="te-pane-title"><h2 id="${escapeHtml(titleId)}">${icon("edit")}<span>Log time</span></h2>` +
    `<button type="button" class="te-xbtn" popovertarget="${escapeHtml(dialogId)}" aria-label="Close">${icon("close")}</button></div>` +
    `<div class="te-pop-body">` +
    renderManualEditor({ snapshot: input.snapshot, now: input.now, prefix: `${prefix}-manual-form` }) +
    `</div>` +
    `</section>`
  );
}

/**
 * Compose the Time ledger from one weekly snapshot selection: the weekly
 * panel, the Drafts to confirm and Unbilled by client column, the This week by
 * day column and every shared editor and dialog the body opens.
 */
export function renderTimeLedger(input: TimeLedgerInput): TimeLedgerResult {
  const prefix = input.prefix;
  const today = referenceDayOf(input.now);
  const week = selectTimeWeek(input.snapshot, today);
  const fragments = collectEditors(input, week).join("");
  const dialogs = renderStartTimerDialog(input) + renderTimeSettingsDialog(input) + renderManualDialog(input);
  const body = [
    renderWeeklyPanel(input, "time", week),
    `<div class="tl-layout"${dataAttr("data-ledger", prefix)}${dataAttr("data-ledger-today", today)}>`,
    `<div class="tl-column">`,
    renderDrafts(input, week),
    renderUnbilled(input, week),
    `</div>`,
    renderDays(input, week, today),
    `</div>`,
    `<div class="tl-fragments"${dataAttr("data-ledger-fragments", prefix)}>${fragments}</div>`,
    dialogs,
  ].join("");
  return {
    body,
    editor: true,
    renderHeading: (h1Html: string) =>
      `<header class="tl-titlebar"${dataAttr("data-ledger-heading", prefix)}>` +
      `${h1Html}<div class="tl-actions"${dataAttr("data-ledger-actions", prefix)}>` +
      timeSettingsTrigger(prefix) +
      startTimerTrigger(prefix) +
      `<button type="button" class="tl-log-time" popovertarget="${escapeHtml(`${prefix}-manual`)}"${dataAttr("data-ledger-log-time", prefix)}>${icon("plus")}<span>Log time</span></button>` +
      `</div></header>`,
  };
}
