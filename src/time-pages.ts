/**
 * The Time composition layer: the one place where the prepared Time ledger,
 * invoice panels and guarded time handlers are joined into page documents with
 * the shared application shell.
 *
 * Parsing, validation, calculations, session identity checks, reviewed-selection
 * verification and every write stay in the supplied adapters (`src/time-routes.ts`)
 * and the owned store. This module only turns one snapshot and one reference
 * instant into a page, and adapts the server-built redirects a successful time
 * write returns so every destination names a registered GET page.
 */
import {
  dataAttr,
  escapeHtml,
  FormError,
  redirect,
  renderForm,
  renderFormSummary,
  renderPage,
  richLink,
  type FieldError,
  type Page,
  type Redirect,
} from "./html.ts";
import { currentInstant, layoutContextFor, layoutContextForFormError } from "./layout.ts";
import {
  defaultInvoicePeriod,
  invoicePanelInput,
  renderInvoicePeriodForm,
  renderInvoicePreviewFromContext,
  renderLockedInvoiceResult,
  selectUnpricedInvoiceEntries,
  type InvoicePanelInput,
} from "./invoice-panels.ts";
import { renderTimeLedger } from "./time-ledger.ts";
import {
  renderPlacementControls,
  renderReviewDialog,
  renderReviewEditForm,
  renderTimerDraftEditor,
  renderManualEditor,
} from "./time-entry-form.ts";
import { TIME_ACTION_TARGETS } from "./time-forms.ts";
import { timerKindLabel } from "./timer-bar.ts";
import { DEFAULT_TIMER_KIND, TIMER_KINDS } from "./timer.ts";
import {
  matchTimePath,
  timeRoutes,
  type InvoicePreviewContext,
  type StoppedDraftChoice,
  type TimeMatch,
  type TimePageContext,
  type TimeRouteOptions,
  type TimeRouteTable,
} from "./time-routes.ts";
import type { Snapshot, Store } from "./store.ts";
import { icon } from "./ui-icons.ts";

/** The stable instance prefix of the Time ledger page. */
const LEDGER_PREFIX = "time";

/** The stable instance prefix of the invoice memo page. */
const MEMO_PREFIX = "inv";

/** The one committed entry id a redirect path names, or null. */
function entryIdOf(location: string): string | null {
  const match = /^\/time\/(time-[1-9][0-9]*)$/.exec(location);
  return match === null ? null : match[1];
}

/** One Time page: the ledger body, its heading actions and the shared shell. */
export function renderTimePage(context: TimePageContext): Page {
  const ledger = renderTimeLedger({
    snapshot: context.snapshot,
    now: context.now,
    prefix: LEDGER_PREFIX,
  });
  return renderPage("Time", ledger.body, {
    ...layoutContextFor("/time", context.snapshot),
    renderHeading: ledger.renderHeading,
    editor: ledger.editor,
  });
}

/** The Invoice memo heading: the shell's one h1 in the shared flex title bar. */
function memoHeading(h1Html: string): string {
  return (
    `<header class="tl-titlebar"${dataAttr("data-memo-heading", MEMO_PREFIX)}>` +
    `${h1Html}<div class="tl-actions"${dataAttr("data-memo-actions", MEMO_PREFIX)}>` +
    richLink("/time", "tl-time-link ui-link", `${icon("back")}<span>Back to Time</span>`, dataAttr("data-back-to-time", MEMO_PREFIX)) +
    `</div></header>`
  );
}

/** The distinct nonempty invoice numbers the snapshot carries, in order. */
function lockedInvoiceNumbers(snapshot: Snapshot): readonly string[] {
  const seen = new Set<string>();
  const numbers: string[] = [];
  for (const entry of snapshot.timeEntries ?? []) {
    if (entry.invoiceNumber === "" || seen.has(entry.invoiceNumber)) continue;
    seen.add(entry.invoiceNumber);
    numbers.push(entry.invoiceNumber);
  }
  return numbers;
}

/** The Read-only Invoice memo page: period form and the locked invoice groups. */
export function renderInvoiceMemoPage(context: TimePageContext): Page {
  const input = invoicePanelInput(context, MEMO_PREFIX);
  const locked = lockedInvoiceNumbers(context.snapshot)
    .map((number) => renderLockedInvoiceResult({ ...input, prefix: `${MEMO_PREFIX}-${number}` }, number))
    .join("");
  const body =
    `<div class="inv-layout" data-invoice-page${dataAttr("data-instance", MEMO_PREFIX)}>` +
    renderInvoicePeriodForm(input) +
    locked +
    `</div>`;
  return renderPage("Invoice memo", body, {
    ...layoutContextFor("/time/invoice-memo", context.snapshot),
    renderHeading: memoHeading,
  });
}

/** One reviewed preview page composed directly from the supplied preview context. */
export function renderInvoicePreviewPage(context: InvoicePreviewContext): Page {
  return renderPage("Invoice memo", renderInvoicePreviewFromContext(context, MEMO_PREFIX), {
    ...layoutContextFor("/time/invoice-memo", context.snapshot),
    renderHeading: memoHeading,
    editor: true,
  });
}

/** The server-controlled stopped-draft destination choice: the committed entry. */
export function stoppedDraftDestination(_entry: unknown, _over12Hours: boolean): StoppedDraftChoice {
  return "entry";
}

/** The renderer options this composition supplies to the prepared time table. */
export function timePageOptions(now?: () => Date): TimeRouteOptions {
  return {
    ...(now === undefined ? {} : { now }),
    time: renderTimePage,
    invoiceMemo: renderInvoiceMemoPage,
    presentPreview: renderInvoicePreviewPage,
    stoppedDraft: stoppedDraftDestination,
  };
}

/**
 * Build the Time route table and adapt its server-built redirects: an edit or
 * end correction returns to Time at the committed entry's anchor rather than to
 * the deferred entry GET, and clearing one entry's invoice number returns to
 * the invoice memo. Destinations come from the committed id the store returned
 * and the matched server path alone.
 */
export function composeTimeRoutes(store: Store, now?: () => Date): TimeRouteTable {
  const table = timeRoutes(store, timePageOptions(now));
  const adapted = (location: string, requestPath: string): Redirect => {
    if (requestPath.endsWith("/clear-invoice")) return redirect("/time/invoice-memo");
    const id = entryIdOf(location);
    return id === null ? redirect(location) : redirect(`/time#${id}`);
  };
  return {
    match: (path: string): TimeMatch | null => table.match(path),
    route: (matched: TimeMatch, method: "GET" | "POST") => {
      const route = table.route(matched, method);
      if (route === undefined) return undefined;
      return {
        ...route,
        render(request) {
          return Promise.resolve(route.render(request)).then((result) =>
            "location" in result && "headers" in result ? adapted(result.location, request.path) : result,
          );
        },
      };
    },
  };
}

/** One controlled field with its error association, for a corrected Time form. */
function correctedField(
  prefix: string,
  name: string,
  label: string,
  control: string,
  errors: readonly FieldError[],
  wide = true,
): string {
  const matched = errors.filter((error) => error.field === name);
  const id = `${prefix}-${name}`;
  let attrs = "";
  let message = "";
  if (matched.length > 0) {
    const errorId = `${id}-error`;
    attrs = `${dataAttr("aria-invalid", "true")} aria-describedby="${escapeHtml(errorId)}"`;
    const text = matched.map((error) => escapeHtml(error.display ?? error.message)).join(" ");
    message = `<p class="tw-field-error" id="${escapeHtml(errorId)}" data-field-error="${escapeHtml(name)}">${text}</p>`;
  }
  const labelled = control.replace(`name="${escapeHtml(name)}"`, `name="${escapeHtml(name)}"${attrs}`);
  return (
    `<div class="tw-field${wide ? " tw-wide" : ""}">` +
    `<label class="tw-label" for="${escapeHtml(id)}">${escapeHtml(label)}</label>` +
    `${labelled}${message}</div>`
  );
}

/** The corrected Start timer form, with populated placement controls and values. */
function correctedStartForm(
  snapshot: Snapshot,
  now: Date,
  error: FormError,
  prefix: string,
): string {
  const values = error.values;
  const errors = error.fieldErrors;
  const selection = {
    clientId: values.clientId ?? "",
    engagementId: values.engagementId ?? "",
    projectId: values.projectId ?? "",
  };
  const placement = renderPlacementControls(
    { snapshot, now, prefix, errors, summary: error.message, values },
    selection,
  );
  const kind = values.kind ?? DEFAULT_TIMER_KIND;
  const kindOptions = TIMER_KINDS.map(
    (value: (typeof TIMER_KINDS)[number]) =>
      `<option value="${escapeHtml(value)}"${value === kind ? " selected" : ""}>${escapeHtml(timerKindLabel(value))}</option>`,
  ).join("");
  return (
    `<form method="post" action="${escapeHtml(TIME_ACTION_TARGETS["timer-start"])}" class="tw-form" data-form data-time-error-form="timer-start"${dataAttr("data-instance", prefix)} novalidate>` +
    renderFormSummary(error.message, errors, error.fields) +
    `<div class="tw-pop-body">` +
    `<div class="tw-placement-hook" data-time-editor data-mode="manual"${dataAttr("data-instance", prefix)}>${placement}</div>` +
    correctedField(prefix, "kind", "Kind", `<select id="${escapeHtml(`${prefix}-kind`)}" name="kind" data-field="kind">${kindOptions}</select>`, errors) +
    correctedField(prefix, "note", "Note", `<input id="${escapeHtml(`${prefix}-note`)}" type="text" name="note" value="${escapeHtml(values.note ?? "")}" placeholder="What are you working on?" data-field="note">`, errors) +
    `<input type="hidden" name="startedAt" value="${escapeHtml(values.startedAt ?? "")}" data-start-identity>` +
    `</div>` +
    `<div class="tw-actions-bar">` +
    `${richLink("/time", "action-secondary ui-link", "Cancel")}` +
    `<button type="submit" class="action-primary">${icon("play")}<span>Start timer</span></button>` +
    `</div>` +
    `</form>`
  );
}

/** The corrected Time settings form, with restored values and field errors. */
function correctedSettingsForm(snapshot: Snapshot, error: FormError, prefix: string): string {
  const values = error.values;
  const errors = error.fieldErrors;
  const target = values.weekly_target_hours ?? String(snapshot.settings?.weekly_target_hours ?? 25);
  const idle = values.idle_prompt_minutes ?? String(snapshot.settings?.idle_prompt_minutes ?? 90);
  const invoicePrefix = values.invoice_prefix ?? snapshot.settings?.invoice_prefix ?? "";
  const control = (name: string, label: string, input: string): string =>
    correctedField(prefix, name, label, input, errors, false);
  return (
    `<form method="post" action="${escapeHtml(TIME_ACTION_TARGETS.settings)}" class="tw-form" data-form data-time-editor data-mode="settings"${dataAttr("data-instance", prefix)} novalidate>` +
    renderFormSummary(error.message, errors, error.fields) +
    `<div class="tw-pop-body"><div class="tw-fields">` +
    control("weekly_target_hours", "Weekly target (hours)", `<input id="${escapeHtml(`${prefix}-weekly_target_hours`)}" type="number" name="weekly_target_hours" value="${escapeHtml(target)}" min="1" step="any" inputmode="decimal" data-field="weekly_target_hours">`) +
    control("idle_prompt_minutes", "Idle prompt (minutes)", `<input id="${escapeHtml(`${prefix}-idle_prompt_minutes`)}" type="number" name="idle_prompt_minutes" value="${escapeHtml(idle)}" min="1" step="1" inputmode="numeric" data-field="idle_prompt_minutes">`) +
    `<div class="tw-field tw-wide"><label class="tw-label" for="${escapeHtml(`${prefix}-invoice_prefix`)}">Invoice prefix</label>` +
    `<p class="tw-example" data-invoice-example>Example invoice number — ` +
    `<input id="${escapeHtml(`${prefix}-invoice_prefix`)}" class="tw-prefix" type="text" name="invoice_prefix" value="${escapeHtml(invoicePrefix)}" data-field="invoice_prefix" autocomplete="off" spellcheck="false">` +
    `<span data-invoice-example-suffix>-12</span></p>` +
    (errors.some((entry) => entry.field === "invoice_prefix")
      ? `<p class="tw-field-error" id="${escapeHtml(`${prefix}-invoice_prefix-error`)}" data-field-error="invoice_prefix">${escapeHtml(errors.filter((entry) => entry.field === "invoice_prefix").map((entry) => entry.display ?? entry.message).join(" "))}</p>`
      : "") +
    `</div></div>` +
    `<div class="tw-actions-bar">` +
    `${richLink("/time", "action-secondary ui-link", "Cancel")}` +
    `<button type="submit" class="action-primary">${icon("check")}<span>Save settings</span></button>` +
    `</div></form>`
  );
}

/** The compact rate editors for the unpriced entries a refused preview named. */
function unpricedEditors(
  snapshot: Snapshot,
  now: Date,
  from: string,
  to: string,
  prefix: string,
): string {
  let entries: ReturnType<typeof selectUnpricedInvoiceEntries> = [];
  try {
    entries = selectUnpricedInvoiceEntries(snapshot, from, to);
  } catch {
    entries = [];
  }
  if (entries.length === 0) return "";
  const links = entries
    .map((entry) => {
      const description = entry.description === "" ? entry.id : entry.description;
      return (
        `<li${dataAttr("data-entry", entry.id)}>` +
        richLink(
          `#${encodeURIComponent(entry.id)}`,
          "ui-link",
          `<span data-entry-description>${escapeHtml(description)}</span> <span data-entry-id>${escapeHtml(entry.id)}</span>`,
          dataAttr("data-unpriced-editor", entry.id),
        ) +
        `</li>`
      );
    })
    .join("");
  const editors = entries
    .map((entry) =>
      renderReviewDialog({
        snapshot,
        now,
        entry,
        prefix: `${prefix}-${entry.id}`,
        fragment: true,
        variant: "entry",
      }),
    )
    .join("");
  return (
    `<section class="inv-unpriced panel" data-unpriced-editors${dataAttr("data-instance", prefix)}>` +
    `<p class="inv-callout">${icon("alert")}<span>Time entries without a rate cannot be invoiced. Open the compact rate editor for each one, then update the preview again.</span></p>` +
    `<ul class="inv-unpriced-list">${links}</ul>` +
    editors +
    `</section>`
  );
}

/** The corrected period form a refused preview or stale mark returns to. */
function correctedInvoiceForm(
  snapshot: Snapshot,
  now: Date,
  error: FormError,
  matched: TimeMatch,
  prefix: string,
): string {
  const input: InvoicePanelInput = {
    snapshot,
    now,
    prefix,
    values: error.values,
    errors: error.fieldErrors,
    summary: error.message,
  };
  const period = renderInvoicePeriodForm(input);
  if (matched.pattern !== "/time/invoice-memo/preview") return period;
  const defaults = defaultInvoicePeriod(snapshot, now);
  const from = error.values.from ?? defaults.from;
  const to = error.values.to ?? defaults.to;
  return period + unpricedEditors(snapshot, now, from, to, prefix);
}

/** A corrected entry editor using the committed id the matched path carries. */
function correctedEntryForm(
  snapshot: Snapshot,
  now: Date,
  error: FormError,
  id: string,
  prefix: string,
): string | null {
  const entry = (snapshot.timeEntries ?? []).find((candidate) => candidate.id === id);
  if (entry === undefined) return null;
  const summary = renderFormSummary(error.message, error.fieldErrors, error.fields);
  if (entry.invoiceNumber !== "") {
    return (
      `<section class="te-dialog te-locked" data-time-error-form="locked"${dataAttr("data-instance", prefix)}>` +
      `<div class="te-pane-title"><h2>${icon("alert")}<span>Entry locked on invoice</span></h2></div>` +
      `<div class="te-pop-body">${summary}` +
      `<p class="te-hint">This entry is on invoice <strong data-invoice-number>${escapeHtml(entry.invoiceNumber)}</strong> and cannot be edited. Clear the invoice number to reopen it.</p>` +
      `<form method="post" action="${escapeHtml(`/time/${encodeURIComponent(entry.id)}/clear-invoice`)}" class="te-locked-form" data-form>` +
      `<input type="hidden" name="id" value="${escapeHtml(entry.id)}">` +
      `<div class="te-commit te-pop-commit"><button type="submit" class="action-danger">${icon("close")}<span>Clear invoice</span></button></div>` +
      `</form></div></section>`
    );
  }
  const editorInput = {
    snapshot,
    now,
    entry,
    values: error.values,
    errors: error.fieldErrors,
    summary: error.message,
    prefix,
  };
  if (entry.source === "timer" && entry.state === "draft" && entry.startedAt !== undefined) {
    return renderTimerDraftEditor(editorInput);
  }
  return renderReviewEditForm(editorInput);
}

/**
 * The dedicated corrected-form renderer for a refused Time submission, or null
 * for a request that is not a matched Time path. The authoritative id comes
 * from the matched path, submitted strings and field errors are preserved, and
 * the existing Time editors, placement controls and settings controls are used
 * so every correction can be submitted again.
 */
export function timeFormErrorPage(
  error: FormError,
  requestPath: string,
  store: Store,
  clock: () => Date = () => new Date(),
): Page | null {
  const matched = matchTimePath(requestPath);
  if (matched === null) return null;
  const snapshot = store.snapshot();
  const now = currentInstant(clock);
  const layout = layoutContextForFormError(error.fields, requestPath, snapshot);
  const prefix = `time-error-${matched.pattern === "/time/time-N" || matched.pattern === "/time/time-N/clear-invoice" ? matched.id ?? "entry" : matched.pattern.replace(/[^a-z0-9]+/gi, "-")}`;
  if (matched.pattern === "/time/time-N" || matched.pattern === "/time/time-N/clear-invoice") {
    const body = correctedEntryForm(snapshot, now, error, matched.id ?? "", prefix);
    if (body === null) return null;
    return renderPage("Edit time entry", body, {
      ...layout,
      renderHeading: memoHeadingForTime,
      editor: true,
    });
  }
  if (matched.pattern === "/new/time-entry") {
    const body = renderManualEditor({
      snapshot,
      now,
      prefix,
      values: error.values,
      errors: error.fieldErrors,
      summary: error.message,
    });
    return renderPage("Log time", body, { ...layout, editor: true });
  }
  if (matched.pattern === "/time/timer/start") {
    return renderPage("Start timer", correctedStartForm(snapshot, now, error, prefix), { ...layout, editor: true });
  }
  if (matched.pattern === "/time/timer/stop") {
    const body = renderForm({
      action: error.action === "/time/timer/stop" ? error.action : TIME_ACTION_TARGETS["timer-stop"],
      fields: error.fields,
      values: error.values,
      errors: error.fieldErrors,
      summary: error.message,
      submitLabel: "Stop timer",
    });
    return renderPage("Stop timer", body, layout);
  }
  if (matched.pattern === "/time/timer/pause" || matched.pattern === "/time/timer/resume") {
    const ledger = renderTimeLedger({ snapshot, now, prefix: LEDGER_PREFIX });
    const alert = renderFormSummary(error.message, error.fieldErrors, error.fields);
    return renderPage("Time", alert + ledger.body, {
      ...layoutContextFor("/time", snapshot),
      renderHeading: ledger.renderHeading,
      editor: ledger.editor,
    });
  }
  if (matched.pattern === "/time/settings") {
    return renderPage("Time settings", correctedSettingsForm(snapshot, error, prefix), { ...layout, editor: true });
  }
  if (matched.pattern === "/time/invoice-memo/preview" || matched.pattern === "/time/invoice-memo/mark") {
    const body =
      `<div class="inv-layout" data-invoice-error${dataAttr("data-instance", prefix)}>` +
      correctedInvoiceForm(snapshot, now, error, matched, prefix) +
      `</div>`;
    return renderPage("Invoice memo", body, { ...layout, renderHeading: memoHeading });
  }
  return null;
}

/** The plain Time heading used by an entry correction page. */
function memoHeadingForTime(h1Html: string): string {
  return `<header class="tl-titlebar">${h1Html}</header>`;
}
