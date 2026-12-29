/**
 * Reusable, server-rendered invoice panels built on the existing invoice
 * preview, form adapters and guarded store actions: the review period form, the
 * memo preview, the invoice total card, the mark confirmation popover and the
 * locked-invoice result.
 *
 * Every renderer is pure: it reads the snapshot it is handed, escapes every
 * stored or submitted string exactly once, never calculates a billing amount
 * (the shared `selectInvoicePreview` and `listTimeEntries` selectors already
 * did), and derives every destination from the fixed action targets and
 * committed ids alone. Each instance takes a unique `prefix` so several panels
 * can coexist on one page, and every derived output is unnamed text, so nothing
 * calculated is ever submitted.
 */
import { dataAttr, escapeHtml, renderFormSummary, richLink, type FieldError, type FieldSpec } from "./html.ts";
import {
  selectInvoicePreview,
  type InvoicePreview,
} from "./invoice-memo.ts";
import {
  selectTimeWeek,
  listTimeEntries,
  selectUnbilledBillable,
  type TimeClientTotal,
  type TimeEntryList,
  type TimeEntryRecord,
} from "./time-queries.ts";
import { TIME_ACTION_TARGETS, invoiceMarkFields, localDayOf } from "./time-forms.ts";
import type { InvoicePreviewContext, TimePageContext } from "./time-routes.ts";
import type { Snapshot } from "./store.ts";
import { icon } from "./ui-icons.ts";
import { requireRateCents } from "./model.ts";
import type { ValidationDiagnostic } from "./model.ts";

/** The typed input every invoice panel accepts. */
export interface InvoicePanelInput {
  readonly snapshot: Snapshot;
  /** The single reference instant this render was built from. */
  readonly now: Date;
  /** Submitted values restored over the saved/defaults, keyed by control name. */
  readonly values?: Readonly<Record<string, string>>;
  /** Validation messages with their controls, in the form's own order. */
  readonly errors?: readonly FieldError[];
  /** The form summary message shown above the controls when refused. */
  readonly summary?: string;
  /** A unique instance prefix keeping ids and popover targets distinct. */
  readonly prefix: string;
  /**
   * The structured refusal this correction came from, when the boundary knows
   * it. The prefix-less presentation reads it to suppress only the setup
   * problem the prerequisite already states, leaving independent problems and
   * summaries visible.
   */
  readonly diagnostic?: ValidationDiagnostic;
}

/** One rendered control's id, unique per instance prefix. */
function controlId(prefix: string, name: string): string {
  return `${prefix}-${name}`;
}

/** The aria attributes and inline correction for one control. */
function controlErrors(
  prefix: string,
  name: string,
  errors: readonly FieldError[],
): { readonly attrs: string; readonly message: string } {
  const matched = errors.filter((error) => error.field === name);
  if (matched.length === 0) return { attrs: "", message: "" };
  const id = `${controlId(prefix, name)}-error`;
  const text = matched.map((error) => escapeHtml(error.display ?? error.message)).join(" ");
  return {
    attrs: `${dataAttr("aria-invalid", "true")} aria-describedby="${escapeHtml(id)}"`,
    message: `<p class="inv-field-error" id="${escapeHtml(id)}" data-field-errors="${escapeHtml(name)}">${text}</p>`,
  };
}

/** One supplied value restored over its default, including a submitted blank. */
function valueOf(
  values: Readonly<Record<string, string>>,
  name: string,
  fallback: string,
): string {
  const value = values[name];
  return value === undefined ? fallback : value;
}

/** One labelled field wrapper: a real label-for, the control and any error. */
function labelled(
  prefix: string,
  name: string,
  label: string,
  control: string,
  errors: readonly FieldError[],
): string {
  const { attrs, message } = controlErrors(prefix, name, errors);
  const labelledControl = control.replace(
    `name="${escapeHtml(name)}"`,
    `name="${escapeHtml(name)}"${attrs}`,
  );
  return (
    `<div class="inv-field">` +
    `<label class="inv-label" for="${escapeHtml(controlId(prefix, name))}">${escapeHtml(label)}</label>` +
    `<div class="inv-control">${labelledControl}${message}</div>` +
    `</div>`
  );
}

/** The validation summary above the controls, shown only when there is one. */
function renderSummary(summary: string | undefined, errors: readonly FieldError[]): string {
  const text = summary ?? "";
  if (text === "" && errors.length === 0) return "";
  return renderFormSummary(text, errors, []);
}

/** Format one dollar value from its exact cents, as the memo does. */
export function invoiceDollars(value: number): string {
  const cents = requireRateCents(value);
  const whole = cents / 100n;
  const remainder = cents % 100n;
  if (remainder === 0n) return `$${whole.toString()}`;
  return `$${whole.toString()}.${remainder.toString().padStart(2, "0")}`;
}

/**
 * The grouped display form of the invoice total headline: the exact-cent
 * dollars from `invoiceDollars` with the whole-dollar digits grouped in threes
 * from the right, following the ledger's own grouping convention. The memo
 * keeps its ungrouped `invoiceDollars` text.
 */
function invoiceHeadlineDollars(value: number): string {
  const text = invoiceDollars(value);
  const point = text.indexOf(".");
  const whole = point === -1 ? text.slice(1) : text.slice(1, point);
  const fraction = point === -1 ? "" : text.slice(point);
  return `$${whole.replace(/\B(?=(\d{3})+(?!\d))/g, ",")}${fraction}`;
}

/** Format aggregate hours rounded to two decimals, as the memo's totals do. */
export function invoiceHours(hours: number): string {
  const rounded = Math.round(hours * 100) / 100;
  const whole = Math.trunc(rounded);
  const hundredths = Math.round((rounded - whole) * 100);
  if (hundredths === 0) return String(whole);
  const fraction = String(hundredths).padStart(2, "0").replace(/0+$/, "");
  return `${whole}.${fraction}`;
}

/** One readable calendar day such as `14 Dec`, from a stored YYYY-MM-DD. */
export function invoiceDayLabel(day: string): string {
  const month = Number(day.slice(5, 7));
  const date = Number(day.slice(8, 10));
  const names = [
    "Jan", "Feb", "Mar", "Apr", "May", "Jun",
    "Jul", "Aug", "Sep", "Oct", "Nov", "Dec",
  ];
  if (!Number.isFinite(month) || month < 1 || month > 12 || !Number.isFinite(date)) return day;
  return `${date} ${names[month - 1]}`;
}

/** The configured invoice prefix, or "" when unset. */
export function invoicePrefixOf(snapshot: Snapshot): string {
  return snapshot.settings?.invoice_prefix ?? "";
}

/**
 * The default period: Monday of the current server-local week through the
 * reference day inclusive, so a midweek review stops today and a Saturday or
 * Sunday review still includes the work done since Friday. The supplied
 * instant is never mutated.
 */
export function defaultInvoicePeriod(snapshot: Snapshot, now: Date): {
  readonly from: string;
  readonly to: string;
} {
  const today = localDayOf(now.toISOString());
  const week = selectTimeWeek(snapshot, today);
  return { from: week.days[0].date, to: today };
}

/** The path of one entry's editor, built from the committed id alone. */
export function invoiceEntryPath(id: string): string {
  return `/time/${encodeURIComponent(id)}`;
}

/** The single-entry clear-invoice target, built from the committed id alone. */
export function invoiceClearTarget(id: string): string {
  return `${invoiceEntryPath(id)}/clear-invoice`;
}

/**
 * The review period form: a POST to the fixed preview target carrying the
 * literal suffix and the inclusive period. The suffix defaults to empty only on
 * first open, a submitted string (including a blank) is restored exactly, and
 * the escaped configured prefix and its hyphen stand beside the suffix input.
 * An unset prefix replaces the whole suffix field, label and error with one
 * prerequisite whose Time settings link is the primary action, and leaves the
 * form's only submit button natively disabled so implicit Enter submission is
 * blocked without any script.
 */
export function renderInvoicePeriodForm(input: InvoicePanelInput): string {
  const prefix = input.prefix;
  const configured = invoicePrefixOf(input.snapshot);
  const hasPrefix = configured !== "";
  const errors = hasPrefix ? input.errors ?? [] : setupErrors(input);
  const summary = hasPrefix ? input.summary : setupSummary(input);
  const values = input.values ?? {};
  const defaults = defaultInvoicePeriod(input.snapshot, input.now);
  const suffix = valueOf(values, "suffix", "");
  const from = valueOf(values, "from", defaults.from);
  const to = valueOf(values, "to", defaults.to);
  const suffixError = hasPrefix ? controlErrors(prefix, "suffix", errors) : { attrs: "", message: "" };
  const suffixControl =
    `<input id="${escapeHtml(controlId(prefix, "suffix"))}" type="text" name="suffix" value="${escapeHtml(suffix)}" required data-field="suffix"${suffixError.attrs}>`;
  const fromControl =
    `<input id="${escapeHtml(controlId(prefix, "from"))}" type="date" name="from" value="${escapeHtml(from)}" required data-field="from">`;
  const toControl =
    `<input id="${escapeHtml(controlId(prefix, "to"))}" type="date" name="to" value="${escapeHtml(to)}" required data-field="to">`;
  const settingsLink = richLink(
    "/time#settings",
    "action-primary inv-settings ui-link",
    "<span>Time settings</span>",
    dataAttr("data-time-settings", ""),
  );
  const numberField = hasPrefix
    ? `<div class="inv-field inv-number"><label class="inv-label" for="${escapeHtml(controlId(prefix, "suffix"))}">Invoice suffix</label>` +
      `<div class="inv-control"><span class="inv-number-group"><span class="inv-prefix" data-invoice-prefix>${escapeHtml(configured)}-</span>${suffixControl}</span></div>${suffixError.message}</div>`
    : `<div class="inv-field inv-number"><p class="inv-prerequisite" data-invoice-prefix-missing>${icon("alert")}<span>Set an invoice prefix in Time settings before numbering and previewing invoices.</span>${settingsLink}</p></div>`;
  const submit = hasPrefix
    ? `<button type="submit" class="action-primary">${icon("memo")}<span>Update preview</span></button>`
    : `<button type="submit" class="action-primary inv-disabled" disabled>${icon("memo")}<span>Update preview</span></button>`;
  return (
    `<form method="post" action="${escapeHtml(TIME_ACTION_TARGETS["invoice-preview"])}" class="inv-period panel" data-form data-invoice-period${dataAttr("data-instance", prefix)} novalidate>` +
    renderSummary(summary, errors) +
    `<div class="inv-period-fields">` +
    numberField +
    labelled(prefix, "from", "From", fromControl, errors) +
    labelled(prefix, "to", "To", toControl, errors) +
    submit +
    `</div>` +
    `</form>`
  );
}

/** The setup control a refusal names when it is the suffix or the absent prefix. */
type SetupField = "suffix" | "invoice_prefix";

/**
 * The setup control a structured refusal identifies: the suffix or the absent
 * workspace prefix, and nothing else. An untagged refusal or a diagnostic for
 * another control names no setup problem.
 */
function setupFieldOf(diagnostic: ValidationDiagnostic | undefined): SetupField | undefined {
  if (diagnostic === undefined || diagnostic.kind !== "record_field") return undefined;
  return diagnostic.field === "suffix" || diagnostic.field === "invoice_prefix"
    ? diagnostic.field
    : undefined;
}

/**
 * The corrections a prefix-less refresh presents: the control setup already
 * explains goes, because the prerequisite states that one problem once, while
 * every unrelated date error and stale-review reason stays. A structured
 * refusal suppresses the setup control's own correction; an untagged direct
 * fixture keeps its explicit suffix association, so only that control's error
 * is folded into the prerequisite.
 */
function setupErrors(input: InvoicePanelInput): readonly FieldError[] {
  const setup = setupFieldOf(input.diagnostic) ?? "suffix";
  return (input.errors ?? []).filter(
    (error) => error.field !== "suffix" && error.field !== setup,
  );
}

/**
 * The summary of a prefix-less refresh: absent when the refusal is the setup
 * problem the prerequisite already explains — its structured diagnostic names
 * the setup control, or its sentence is the one the suppressed correction
 * carried — and present for every independent summary.
 */
function setupSummary(input: InvoicePanelInput): string | undefined {
  const original = input.summary;
  if (original === undefined) return undefined;
  if (setupFieldOf(input.diagnostic) !== undefined) return undefined;
  const folded = (input.errors ?? []).some(
    (error) => error.field === "suffix" && error.message === original,
  );
  return folded ? undefined : original;
}

/** The ordered client subtotals of one preview, each named and priced. */
function renderSubtotals(byClient: readonly TimeClientTotal[]): string {
  if (byClient.length === 0) return "";
  return (
    `<ul class="inv-subtotals" data-invoice-subtotals>` +
    byClient
      .map((group) => {
        const amount = group.amount === null ? "" : invoiceDollars(group.amount);
        return (
          `<li class="inv-subtotal"${dataAttr("data-client", group.clientId)}>` +
          `<div><b data-client-name>${escapeHtml(group.clientName)}</b>` +
          `<p class="inv-sub">${escapeHtml(`${invoiceHours(group.hours)} h`)}</p></div>` +
          `<b data-client-amount>${escapeHtml(amount)}</b>` +
          `</li>`
        );
      })
      .join("") +
    `</ul>`
  );
}

/** What a review card shows: a genuine reviewed preview or the guidance of an unreviewed page. */
export type ReviewState =
  | { readonly kind: "reviewed"; readonly preview: InvoicePreview; readonly digest: string }
  | { readonly kind: "unreviewed"; readonly memoGuidance: string; readonly totalGuidance: string };

/**
 * The unreviewed guidance of a prefix-less workspace. The period form above
 * carries the single instruction to set the prefix, so each card only says what
 * becomes available once a preview has been built.
 */
export function setupReviewState(): ReviewState {
  return {
    kind: "unreviewed",
    memoGuidance: "The memo text appears here once a preview has been built.",
    totalGuidance: "The total follows a successful preview, showing the hours, the amount and the client subtotals.",
  };
}

/** The unreviewed guidance of a configured opening page: the suffix and period are entered next. */
export function openingReviewState(): ReviewState {
  return {
    kind: "unreviewed",
    memoGuidance: "Enter the invoice suffix and update the preview to build the memo.",
    totalGuidance: "The total follows a successful preview. Update the preview to see the hours, amount and client subtotals.",
  };
}

/**
 * The unreviewed guidance of a refused selection: the period form above states
 * the reason, so the cards say only what is still missing. A refused preview
 * whose committed prefix is unset keeps the setup instruction.
 */
export function refusedReviewState(prefixConfigured: boolean): ReviewState {
  return prefixConfigured
    ? {
        kind: "unreviewed",
        memoGuidance: "Correct the period above and update the preview to build the memo.",
        totalGuidance: "The total follows a successful preview. Correct the period above and update the preview.",
      }
    : setupReviewState();
}

/**
 * The memo preview shell: the shared heading, the Unbilled badge and the scope
 * note stand on every state, while the selectable memo, the untouched count and
 * the explanation appear only for a genuine reviewed preview.
 */
function memoShell(input: InvoicePanelInput, state: ReviewState): string {
  const title =
    `<div class="inv-pane-title"><h2>${icon("paper")}<span>Memo preview</span></h2><span class="badge badge-info" data-invoice-status>Unbilled</span></div>` +
    `<p class="inv-scope">Only confirmed, unbilled billable time is included.</p>`;
  if (state.kind === "unreviewed") {
    return (
      `<section class="inv-panel panel" data-invoice-memo${dataAttr("data-instance", input.prefix)} data-invoice-unreviewed>` +
      title +
      `<p class="inv-guidance" data-invoice-memo-guidance>${escapeHtml(state.memoGuidance)}</p>` +
      `</section>`
    );
  }
  const count = state.preview.entries.length;
  const untouched = count === 1 ? "1 entry" : `${count} entries`;
  return (
    `<section class="inv-panel panel" data-invoice-memo${dataAttr("data-instance", input.prefix)}>` +
    title +
    `<pre class="inv-memo" data-invoice-memo-text>${escapeHtml(state.preview.memo)}</pre>` +
    `<p class="inv-help">${icon("check")}<span>Previewing this memo leaves all ${escapeHtml(untouched)} unbilled.</span></p>` +
    `</section>`
  );
}

/**
 * The invoice total shell: the aggregate dollars, the aggregate hours, the
 * entry count and the client count, the ordered client subtotals and the mark
 * trigger beside its explanation, with its confirmation form. An unreviewed
 * card explains what is still needed and offers a disabled `Mark entries
 * invoiced` control with no popover target and no calculated output.
 */
function totalShell(input: InvoicePanelInput, state: ReviewState): string {
  const prefix = input.prefix;
  const title = `<div class="inv-pane-title"><h2>${icon("memo")}<span>Invoice total</span></h2></div>`;
  if (state.kind === "unreviewed") {
    return (
      `<aside class="inv-estimate panel" data-invoice-total${dataAttr("data-instance", prefix)} data-invoice-unreviewed>` +
      title +
      `<p class="inv-guidance" data-invoice-total-guidance>${escapeHtml(state.totalGuidance)}</p>` +
      `<div class="inv-commit"><button type="button" class="action-primary inv-mark-trigger inv-disabled" disabled>${icon("lock")}<span>Mark entries invoiced</span></button></div>` +
      `</aside>`
    );
  }
  const preview = state.preview;
  const count = preview.totals.count;
  const clients = preview.byClient.length;
  const amount = preview.totals.amount === null ? "" : invoiceHeadlineDollars(preview.totals.amount);
  const summary = `${invoiceHours(preview.totals.hours)} hours · ${count} ${count === 1 ? "entry" : "entries"} · ${clients} ${clients === 1 ? "client" : "clients"}`;
  const empty = preview.entries.length === 0;
  const trigger = empty
    ? `<p class="inv-sub" data-invoice-empty>No unbilled entries in this period.</p>`
    : `<button type="button" class="action-primary inv-mark-trigger" popovertarget="${escapeHtml(`inv-mark-${prefix}`)}" data-invoice-mark-trigger>${icon("lock")}<span>Mark entries invoiced</span></button>` +
      `<p class="inv-sub">Assigning ${escapeHtml(preview.invoiceNumber)} locks these entries until you clear their invoice number.</p>`;
  return (
    `<aside class="inv-estimate panel" data-invoice-total${dataAttr("data-instance", prefix)}>` +
    title +
    `<div class="inv-sum"><strong data-invoice-amount>${escapeHtml(amount)}</strong>` +
    `<p class="inv-sub" data-invoice-summary>${escapeHtml(summary)}</p></div>` +
    renderSubtotals(preview.byClient) +
    `<div class="inv-commit">${trigger}</div>` +
    `</aside>` +
    (empty ? "" : renderInvoiceMarkConfirm(input, preview, state.digest))
  );
}

/** The memo preview of one reviewed preview supplied directly. */
export function renderInvoiceMemoPanel(
  input: InvoicePanelInput,
  preview: InvoicePreview,
): string {
  return memoShell(input, { kind: "reviewed", preview, digest: "" });
}

/** The invoice total card of one reviewed preview supplied directly. */
export function renderInvoiceTotalCard(
  input: InvoicePanelInput,
  preview: InvoicePreview,
  digest: string,
): string {
  return totalShell(input, { kind: "reviewed", preview, digest });
}

/** The shared review area: the memo shell beside the total shell in one ledger. */
export function renderInvoiceReviewArea(input: InvoicePanelInput, state: ReviewState): string {
  return `<div class="inv-ledger">` + memoShell(input, state) + totalShell(input, state) + `</div>`;
}

/**
 * The mark confirmation popover: a labelled native dialog naming the reviewed
 * full number, the entry count and the amount, explaining that a whole batch
 * is refused unchanged when any entry is a draft or already billed, and posting
 * only the suffix, period, full number and digest to the fixed mark target.
 * Cancel and Close both dismiss the popover without submitting.
 */
export function renderInvoiceMarkConfirm(
  input: InvoicePanelInput,
  preview: InvoicePreview,
  digest: string,
): string {
  const prefix = input.prefix;
  const dialogId = `inv-mark-${prefix}`;
  const titleId = `inv-mark-title-${prefix}`;
  const count = preview.entries.length;
  if (count === 0) return "";
  const countText = count === 1 ? "1 entry" : `${count} entries`;
  const amount = preview.totals.amount === null ? "" : invoiceDollars(preview.totals.amount);
  const suffix =
    input.values?.suffix ??
    preview.invoiceNumber.slice(invoicePrefixOf(input.snapshot).length + 1);
  const fields = invoiceMarkFields(preview, suffix, digest);
  const hidden = (
    ["suffix", "from", "to", "invoiceNumber", "digest"] as const)
    .map((name) => `<input type="hidden" name="${name}" value="${escapeHtml(fields[name] ?? "")}">`)
    .join("");
  return (
    `<section id="${escapeHtml(dialogId)}" class="inv-dialog" popover="auto" aria-labelledby="${escapeHtml(titleId)}" data-invoice-confirm${dataAttr("data-instance", prefix)}>` +
    `<div class="inv-pane-title"><h2 id="${escapeHtml(titleId)}">${icon("lock")}<span>Mark ${escapeHtml(countText)} invoiced?</span></h2>` +
    `<button type="button" class="te-xbtn" popovertarget="${escapeHtml(dialogId)}" aria-label="Close">${icon("close")}</button></div>` +
    `<div class="inv-pop-body">` +
    `<p>Assign <b data-confirm-number>${escapeHtml(preview.invoiceNumber)}</b> to all ${escapeHtml(countText)} for <b data-confirm-amount>${escapeHtml(amount)}</b>.</p>` +
    `<p class="inv-sub">If any entry is a draft or already billed elsewhere, the whole batch stays unchanged.</p>` +
    `<form method="post" action="${escapeHtml(TIME_ACTION_TARGETS["invoice-mark"])}" class="inv-mark-form" data-form>` +
    hidden +
    `<div class="inv-pop-actions">` +
    `<button type="button" class="action-secondary" popovertarget="${escapeHtml(dialogId)}" data-invoice-cancel>Cancel</button>` +
    `<button type="submit" class="action-primary">${icon("lock")}<span>Mark invoiced</span></button>` +
    `</div>` +
    `</form>` +
    `</div>` +
    `</section>`
  );
}

/**
 * Select one invoice's locked entries from a fresh snapshot: the snapshot's own
 * ledger is narrowed to entries carrying that exact nonempty invoice number and
 * the narrowed snapshot is handed to the shared `listTimeEntries`, so
 * visibility, ordering, named scope and totals are the time read model's own.
 */
export function selectLockedInvoice(snapshot: Snapshot, invoiceNumber: string): TimeEntryList {
  if (invoiceNumber === "") return { entries: [], byClient: [], totals: { minutes: 0, hours: 0, amount: 0, count: 0 } };
  const entries = (snapshot.timeEntries ?? []).filter((entry) => entry.invoiceNumber === invoiceNumber);
  const narrowed: Snapshot = { ...snapshot, timeEntries: entries };
  return listTimeEntries(narrowed);
}

/** Optional presentation a page composition may request for one locked group. */
export interface LockedResultPresentation {
  /** Request that the group's popover open automatically on a scripted page. */
  readonly open?: boolean;
}

/**
 * The locked-invoice result for one invoice number over a fresh snapshot: a
 * labelled native popover opener followed by its self-contained result dialog.
 * The dialog carries the escaped identifier as its title, the locked count,
 * aggregate hours and dollars, every locked entry's description, date and
 * client beside its own single-entry clear-invoice POST carrying only its
 * committed id, and a Done link to Time. Every derived id comes from the safe
 * instance prefix, never from the invoice number. An empty selection returns
 * the existing direct zero-entry notice, with no opener, lock summary, rows or
 * clear action, so the standalone end state stays available after the final
 * clear.
 */
export function renderLockedInvoiceResult(
  input: InvoicePanelInput,
  invoiceNumber: string,
  presentation?: LockedResultPresentation,
): string {
  const prefix = input.prefix;
  const result = selectLockedInvoice(input.snapshot, invoiceNumber);
  const count = result.entries.length;
  if (count === 0) {
    return (
      `<section class="inv-locked panel" data-locked-result${dataAttr("data-invoice", invoiceNumber)}${dataAttr("data-instance", prefix)}>` +
      `<div class="inv-pane-title"><h2>${icon("lock")}<span>Invoice <b data-locked-number>${escapeHtml(invoiceNumber)}</b></span></h2></div>` +
      `<div class="inv-pop-body"><p class="inv-sub" data-locked-empty>No entries are locked on invoice ${escapeHtml(invoiceNumber)}.</p></div>` +
      `</section>`
    );
  }
  const dialogId = `${prefix}-locked`;
  const titleId = `${prefix}-locked-title`;
  const amount = result.totals.amount === null ? "" : invoiceHeadlineDollars(result.totals.amount);
  const countText = count === 1 ? "1 entry locked" : `${count} entries locked`;
  const summary =
    `<p class="inv-callout" data-locked-summary>${icon("lock")}` +
    `<span>${escapeHtml(`${countText} · ${invoiceHours(result.totals.hours)} h · ${amount}`)}</span></p>`;
  const rows =
    `<ul class="inv-locked-list" data-locked-list>` +
    result.entries
      .map((entry) => {
        const description = entry.description === "" ? entry.id : entry.description;
        return (
          `<li class="inv-locked-item"${dataAttr("data-entry", entry.id)}>` +
          `<div><b data-entry-description>${escapeHtml(description)}</b>` +
          `<p class="inv-sub">${escapeHtml(`${invoiceDayLabel(entry.date)} · ${clientNameOf(entry)}`)}</p></div>` +
          `<form method="post" action="${escapeHtml(invoiceClearTarget(entry.id))}" class="inv-clear-form" data-form>` +
          `<input type="hidden" name="id" value="${escapeHtml(entry.id)}">` +
          `<button type="submit" class="ui-link inv-clear"${dataAttr("aria-label", `Clear invoice for ${description}`)}>Clear invoice</button>` +
          `</form>` +
          `</li>`
        );
      })
      .join("") +
    `</ul>`;
  const openMarker = presentation?.open === true ? ` data-locked-open="true"` : "";
  const opener =
    `<button type="button" class="action-secondary inv-opener" popovertarget="${escapeHtml(dialogId)}"` +
    `${dataAttr("data-locked-opener", "")}${dataAttr("data-locked-for", invoiceNumber)}` +
    `${dataAttr("aria-haspopup", "dialog")}${dataAttr("aria-controls", dialogId)}>` +
    `${icon("lock")}<span>Invoice <b data-locked-number>${escapeHtml(invoiceNumber)}</b></span>` +
    `<span class="inv-opener-count">${escapeHtml(countText)}</span></button>`;
  const dialog =
    `<section id="${escapeHtml(dialogId)}" class="inv-dialog inv-locked-result" popover="auto"` +
    ` aria-labelledby="${escapeHtml(titleId)}"` +
    `${dataAttr("data-locked-result", "")}${dataAttr("data-invoice", invoiceNumber)}` +
    `${dataAttr("data-instance", prefix)}${openMarker}>` +
    `<div class="inv-pane-title"><h2 id="${escapeHtml(titleId)}">${icon("lock")}<span>Invoice <b data-locked-number>${escapeHtml(invoiceNumber)}</b></span></h2>` +
    `<button type="button" class="te-xbtn" popovertarget="${escapeHtml(dialogId)}" aria-label="Close">${icon("close")}</button></div>` +
    `<div class="inv-pop-body">` +
    summary +
    `<p class="inv-sub">Clear the invoice number on an entry to edit it again.</p>` +
    rows +
    `</div>` +
    `<footer class="inv-pop-actions">` +
    richLink("/time", "action-primary ui-link", "<span>Done</span>", dataAttr("data-locked-done", "")) +
    `</footer>` +
    `</section>`;
  return opener + dialog;
}

/** The client name of one projected entry, or its stored client id. */
function clientNameOf(entry: TimeEntryRecord): string {
  const client = entry.scope.client;
  return client === null ? entry.clientId : client.name;
}

/**
 * The unpriced work a submitted valid period names: every confirmed unbilled
 * billable entry in that period, so the form can link each affected description
 * and id to its editor instead of hiding the refusal.
 */
export function selectUnpricedInvoiceEntries(
  snapshot: Snapshot,
  from: string,
  to: string,
): readonly TimeEntryRecord[] {
  const list = selectUnbilledBillable(snapshot, { from, to });
  return list.entries.filter((entry) => entry.rate === null || entry.amount === null);
}

/**
 * The unpriced notice: the shared refusal sentence with each affected entry's
 * description and id linked to its own editor, so a person can price it and
 * come back to the period form.
 */
export function renderUnpricedNotice(
  input: InvoicePanelInput,
  entries: readonly TimeEntryRecord[],
): string {
  if (entries.length === 0) return "";
  return (
    `<section class="inv-unpriced panel" data-unpriced-notice${dataAttr("data-instance", input.prefix)}>` +
    `<p class="inv-callout">${icon("alert")}<span>Time entries without a rate cannot be invoiced:</span></p>` +
    `<ul class="inv-unpriced-list">` +
    entries
      .map(
        (entry) =>
          `<li${dataAttr("data-entry", entry.id)}>` +
          richLink(
            invoiceEntryPath(entry.id),
            "ui-link",
            `<span data-entry-description>${escapeHtml(entry.description === "" ? entry.id : entry.description)}</span>` +
              ` <span data-entry-id>${escapeHtml(entry.id)}</span>`,
            dataAttr("data-unpriced-link", ""),
          ) +
          `</li>`,
      )
      .join("") +
    `</ul>` +
    `</section>`
  );
}

/** A context-compatible input from one Time page context. */
export function invoicePanelInput(
  context: TimePageContext,
  prefix: string,
): InvoicePanelInput {
  return { snapshot: context.snapshot, now: context.now, prefix };
}

/** The supplied preview and digest of one preview context, consumed directly. */
export function invoicePreviewPanels(
  context: InvoicePreviewContext,
  prefix: string,
): { readonly input: InvoicePanelInput; readonly preview: InvoicePreview; readonly digest: string } {
  return {
    input: { snapshot: context.snapshot, now: context.now, prefix },
    preview: context.preview,
    digest: context.digest,
  };
}

/**
 * Compose the whole reviewed preview from one preview context: the period form
 * restored to the reviewed values, the memo panel and the total card with its
 * mark confirmation. The supplied preview is consumed directly, so the digest
 * the confirmation posts is the one the server generated for this review.
 */
export function renderInvoicePreviewFromContext(
  context: InvoicePreviewContext,
  prefix = "inv",
): string {
  const { input, preview, digest } = invoicePreviewPanels(context, prefix);
  const restored: InvoicePanelInput = {
    ...input,
    values: {
      suffix: context.suffix,
      from: context.preview.from,
      to: context.preview.to,
    },
  };
  return (
    `<div class="inv-layout" data-invoice-review${dataAttr("data-instance", prefix)}>` +
    renderInvoicePeriodForm(restored) +
    renderInvoiceReviewArea(restored, { kind: "reviewed", preview, digest }) +
    `</div>`
  );
}

/** Select the preview for submitted values, or null when the period is invalid. */
export function safeInvoicePreview(
  input: InvoicePanelInput,
): InvoicePreview | null {
  const defaults = defaultInvoicePeriod(input.snapshot, input.now);
  const values = input.values ?? {};
  const suffix = valueOf(values, "suffix", "");
  const from = valueOf(values, "from", defaults.from);
  const to = valueOf(values, "to", defaults.to);
  try {
    return selectInvoicePreview(input.snapshot, { suffix, from, to });
  } catch {
    return null;
  }
}

/** One field spec list for a caller that needs the form's control order. */
export const INVOICE_PANEL_FIELDS: readonly FieldSpec[] = Object.freeze([]);
