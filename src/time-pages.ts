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
  MissingRecordError,
  type ValidationDiagnostic,
} from "./model.ts";
import { isReviewedSelectionChanged } from "./invoice-memo.ts";
import { isEffectivelyArchived } from "./archive.ts";
import {
  defaultInvoicePeriod,
  invoicePanelInput,
  invoicePrefixOf,
  openingReviewState,
  refusedReviewState,
  type ReviewState,
  renderInvoicePeriodForm,
  renderInvoicePreviewFromContext,
  renderInvoiceReviewArea,
  renderLockedInvoiceResult,
  selectUnpricedInvoiceEntries,
  setupReviewState,
  type InvoicePanelInput,
} from "./invoice-panels.ts";
import { renderTimeLedger } from "./time-ledger.ts";
import {
  renderPlacementControls,
  renderReviewDialog,
  renderReviewEditForm,
  renderTimerDraftEditor,
  renderManualEditor,
  type EditorInput,
} from "./time-entry-form.ts";
import { placementOptions } from "./time-placement-options.ts";
import { visibleEntryFor } from "./time-routes.ts";
import { rateBoundFields, replacementWarning } from "./time-components.ts";
import type { TimeEntryView } from "./time-entries.ts";
import { TIME_ACTION_TARGETS } from "./time-forms.ts";
import { timerContextFor, timerKindLabel } from "./timer-bar.ts";
import { DEFAULT_TIMER_KIND, TIMER_KINDS, requireTimerTimestamp } from "./timer.ts";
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

/** The stable instance prefix of the Log time page. */
const ENTRY_MANUAL_PREFIX = "new-time";

/** The stable instance prefix of one saved entry's page. */
const ENTRY_PREFIX = "entry";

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

/**
 * One heading in the shared flex title bar: the shell's own single h1, the
 * optional action markup for its right-hand side and the Back to Time link.
 * A marker prefix names the page in the heading's own `data-` attributes;
 * without one the bar carries no page-specific marker.
 */
function pageHeading(h1Html: string, actions: string, marker?: string): string {
  const headingAttrs = marker === undefined ? "" : dataAttr("data-memo-heading", marker);
  const actionsAttrs = marker === undefined ? "" : dataAttr("data-memo-actions", marker);
  const backAttrs = marker === undefined ? "" : dataAttr("data-back-to-time", marker);
  return (
    `<header class="tl-titlebar"${headingAttrs}>` +
    `${h1Html}<div class="tl-actions"${actionsAttrs}>` +
    actions +
    richLink("/time", "tl-time-link ui-link", `${icon("back")}<span>Back to Time</span>`, backAttrs) +
    `</div></header>`
  );
}

/** The Invoice memo heading: the shell's one h1 in the shared flex title bar. */
function memoHeading(h1Html: string): string {
  return pageHeading(h1Html, "", MEMO_PREFIX);
}

/** The Log time heading: the shell's h1 and only the Back to Time link. */
function manualHeading(h1Html: string): string {
  return pageHeading(h1Html, "");
}

/** The Review time entry heading: the shell's h1 and only the Back to Time link. */
function entryHeading(h1Html: string): string {
  return pageHeading(h1Html, "");
}

/**
 * The distinct nonempty invoice numbers the snapshot carries from its
 * effectively visible entries, in first visible occurrence order. An archived
 * entry's number never opens a group, and a hidden member contributes nothing
 * to its group's rows or totals, while the stored assignment stays unchanged.
 */
function lockedInvoiceNumbers(snapshot: Snapshot): readonly string[] {
  const seen = new Set<string>();
  const numbers: string[] = [];
  for (const entry of snapshot.timeEntries ?? []) {
    if (entry.invoiceNumber === "" || seen.has(entry.invoiceNumber)) continue;
    if (isEffectivelyArchived(snapshot, entry)) continue;
    seen.add(entry.invoiceNumber);
    numbers.push(entry.invoiceNumber);
  }
  return numbers;
}

/**
 * The Read-only Invoice memo page: period form, the opening review area and one
 * visible locked-invoice group per effectively visible invoice number, each
 * with a stable prefix derived from the page prefix and the group's ordinal,
 * never from arbitrary invoice text. The fixed editor script is enabled so a
 * presentation-only hint can open one group after marking.
 */
export function renderInvoiceMemoPage(context: TimePageContext): Page {
  const input = invoicePanelInput(context, MEMO_PREFIX);
  const locked = lockedInvoiceNumbers(context.snapshot)
    .map((number, ordinal) =>
      renderLockedInvoiceResult(
        { ...input, prefix: `${MEMO_PREFIX}-group-${ordinal}` },
        number,
      ),
    )
    .join("");
  const review = invoicePrefixOf(context.snapshot) === "" ? setupReviewState() : openingReviewState();
  const body =
    `<div class="inv-layout" data-invoice-page${dataAttr("data-instance", MEMO_PREFIX)}>` +
    renderInvoicePeriodForm(input) +
    renderInvoiceReviewArea(input, review) +
    locked +
    `</div>`;
  return renderPage("Invoice memo", body, {
    ...layoutContextFor("/time/invoice-memo", context.snapshot),
    renderHeading: memoHeading,
    editor: true,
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

/**
 * The reopened locked-invoice page: a submitted invoice identity whose full
 * number has a visible assignment renders the period form restored to the
 * submitted suffix and validated days beside only that invoice's locked result,
 * opened automatically through the existing presentation marker, with the
 * ordinary unbilled review, assignment trigger, confirmation and digest absent.
 * A number with no visible assignment answers `undefined`, so the ordinary
 * reviewed preview and its correction paths are used unchanged.
 */
export function renderLockedInvoicePreviewPage(
  context: TimePageContext & {
    readonly suffix: string;
    readonly from: string;
    readonly to: string;
    readonly invoiceNumber: string;
  },
): Page | undefined {
  if (!lockedInvoiceNumbers(context.snapshot).includes(context.invoiceNumber)) return undefined;
  const input = invoicePanelInput(context, MEMO_PREFIX);
  const restored: InvoicePanelInput = {
    ...input,
    values: { suffix: context.suffix, from: context.from, to: context.to },
  };
  const locked = renderLockedInvoiceResult(
    { ...input, prefix: `${MEMO_PREFIX}-group-0` },
    context.invoiceNumber,
    { open: true },
  );
  const body =
    `<div class="inv-layout" data-invoice-page${dataAttr("data-instance", MEMO_PREFIX)}>` +
    renderInvoicePeriodForm(restored) +
    locked +
    `</div>`;
  return renderPage("Invoice memo", body, {
    ...layoutContextFor("/time/invoice-memo", context.snapshot),
    renderHeading: memoHeading,
    editor: true,
  });
}

/** The server-controlled stopped-draft destination choice: the committed entry. */
export function stoppedDraftDestination(_entry: unknown, _over12Hours: boolean): StoppedDraftChoice {
  return "entry";
}

/**
 * The Log time page: the prepared manual editor with its placement resolution,
 * local date, editable fields, inherited pricing, rate override and preview,
 * posting to `/new/time-entry` with `action=confirm` or `action=draft`.
 */
export function renderManualEntryPage(context: TimePageContext): Page {
  const body = renderManualEditor({
    snapshot: context.snapshot,
    now: context.now,
    prefix: ENTRY_MANUAL_PREFIX,
  });
  return renderPage("Log time", body, {
    ...layoutContextFor("/new/time-entry", context.snapshot),
    renderHeading: manualHeading,
    editor: true,
  });
}

/**
 * One saved entry's page: a stopped timer draft or an unlocked edit renders the
 * prepared review editor, while an entry locked on an invoice renders the
 * locked panel with only the existing clear-invoice POST. The entry is resolved
 * from the canonical path id alone and must be effectively visible.
 */
export function renderEntryPage(context: TimePageContext): Page {
  const snapshot = context.snapshot;
  const id = context.id ?? "";
  const entry = visibleEntryFor(snapshot, id);
  if (entry.invoiceNumber !== "") {
    return renderPage("Entry locked on invoice", lockedEntryPanel(snapshot, context.now, entry, ENTRY_PREFIX), {
      ...layoutContextFor(`/time/${encodeURIComponent(entry.id)}`, snapshot),
      renderHeading: entryHeading,
      editor: true,
    });
  }
  const editorInput: EditorInput = {
    snapshot,
    now: context.now,
    entry,
    prefix: ENTRY_PREFIX,
  };
  const stoppedDraft =
    entry.source === "timer" && entry.state === "draft" && entry.startedAt !== undefined;
  const body = stoppedDraft ? renderTimerDraftEditor(editorInput) : renderReviewEditForm(editorInput);
  return renderPage(stoppedDraft ? "Review time entry" : "Edit time entry", body, {
    ...layoutContextFor(`/time/${encodeURIComponent(entry.id)}`, snapshot),
    renderHeading: entryHeading,
    editor: true,
  });
}

/**
 * The locked-entry page panel: the escaped invoice number and only the
 * single-entry clear-invoice POST, with no editable control.
 */
function lockedEntryPanel(
  snapshot: Snapshot,
  now: Date,
  entry: TimeEntryView,
  prefix: string,
  summary = "",
): string {
  return (
    `<section class="te-dialog te-locked te-locked-panel" data-time-error-form="locked"${dataAttr("data-instance", prefix)} aria-labelledby="${escapeHtml(`${prefix}-locked-title`)}">` +
    `<div class="te-pane-title"><h2 id="${escapeHtml(`${prefix}-locked-title`)}">${icon("alert")}<span>Entry locked on invoice</span></h2></div>` +
    `<div class="te-pop-body">${summary}` +
    `<p class="te-hint">This entry is on invoice <strong data-invoice-number>${escapeHtml(entry.invoiceNumber)}</strong> and cannot be edited. Clear the invoice number to reopen it.</p>` +
    `<form method="post" action="${escapeHtml(`/time/${encodeURIComponent(entry.id)}/clear-invoice`)}" class="te-locked-form" data-form>` +
    `<input type="hidden" name="id" value="${escapeHtml(entry.id)}">` +
    `<div class="te-commit te-pop-commit"><button type="submit" class="action-danger">${icon("close")}<span>Clear invoice</span></button></div>` +
    `</form></div></section>`
  );
}

/** The renderer options this composition supplies to the prepared time table. */
export function timePageOptions(now?: () => Date): TimeRouteOptions {
  // The prepared time table reads one lazy instant per render: inside a
  // response scope the first read fixes the shared instant, and outside one
  // the supplied provider (or the wall clock) answers every read.
  const clock = now ?? ((): Date => new Date());
  return {
    now: () => currentInstant(clock),
    time: renderTimePage,
    newEntry: renderManualEntryPage,
    entry: renderEntryPage,
    invoiceMemo: renderInvoiceMemoPage,
    presentPreview: renderInvoicePreviewPage,
    presentLockedInvoice: renderLockedInvoicePreviewPage,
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
  // Clearing one entry's invoice number returns to the invoice memo; every
  // other server-built destination is already the fixed page the guarded
  // handler chose, so it is passed through unchanged.
  const adapted = (location: string, requestPath: string): Redirect =>
    requestPath.endsWith("/clear-invoice") ? redirect("/time/invoice-memo") : redirect(location);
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
  describedBy?: string,
): string {
  const matched = errors.filter((error) => error.field === name);
  const id = `${prefix}-${name}`;
  let attrs = "";
  let message = "";
  if (matched.length > 0) {
    const errorId = `${id}-error`;
    const tokens =
      describedBy === undefined ? [escapeHtml(errorId)] : [escapeHtml(describedBy), escapeHtml(errorId)];
    attrs = `${dataAttr("aria-invalid", "true")} aria-describedby="${tokens.join(" ")}"`;
    const text = matched.map((error) => escapeHtml(error.display ?? error.message)).join(" ");
    message =
      `<div data-field-errors="${escapeHtml(name)}">` +
      `<p class="tw-field-error" id="${escapeHtml(errorId)}" data-field-error="${escapeHtml(name)}">${text}</p></div>`;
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

/** Join choice labels in stored order with an Oxford-free English conjunction. */
function readableChoices(labels: readonly string[]): string {
  if (labels.length <= 1) return labels.join("");
  if (labels.length === 2) return `${labels[0]} and ${labels[1]}`;
  return `${labels.slice(0, -1).join(", ")} and ${labels.slice(-1)[0]}`;
}

/** The presentation summary and field errors one recognised correction shows. */
interface CorrectionDisplay {
  readonly summary: string;
  readonly errors: readonly FieldError[];
}

/** One lower-bound end refusal's instruction, shared by stop and entry edits. */
const END_AFTER_START = "Choose an end time at or after the timer start.";

/**
 * One control's field error keeping the raw refusal as its identity: the
 * submitted value accompanies it when the submission carried one, and the
 * readable instruction replaces the validator wording only when supplied.
 */
function instructionField(
  field: string,
  raw: string,
  values: Readonly<Record<string, string>>,
  instruction?: string,
): FieldError {
  const value = values[field];
  const display = instruction === undefined ? {} : { display: instruction };
  return value === undefined
    ? { field, message: raw, ...display }
    : { field, message: raw, value, ...display };
}

/** One end-time field error keeping the raw refusal as its identity. */
function endTimeDisplay(
  raw: string,
  instruction: string,
  values: Readonly<Record<string, string>>,
): FieldError {
  return instructionField("endTime", raw, values, instruction);
}

/**
 * Attach one recognised instruction to its own control while keeping every
 * independent field error: another control's reason survives, and so does a
 * second refusal this one does not explain. The raw refusal stays the summary.
 */
function withInstruction(
  error: FormError,
  field: string,
  instruction?: string,
): CorrectionDisplay {
  const raw = error.message;
  const others = error.fieldErrors.filter(
    (fieldError) => fieldError.field !== field && fieldError.message !== raw,
  );
  return {
    summary: raw,
    errors: [instructionField(field, raw, error.values, instruction), ...others],
  };
}

/** One recognised instruction and the control it belongs to. */
interface CorrectionInstruction {
  readonly field: string;
  readonly display: string;
}

/**
 * The instruction a recognised entry refusal shows in place of validator
 * wording, selected by the refusal's structured record-field reason rather
 * than by its sentence, so a rewritten message keeps its own instruction.
 */
function entryInstruction(
  diagnostic: ValidationDiagnostic | undefined,
  values: Readonly<Record<string, string>>,
): CorrectionInstruction | undefined {
  if (diagnostic === undefined || diagnostic.kind !== "record_field") return undefined;
  if (diagnostic.family !== "time entry") return undefined;
  if (diagnostic.field === "date" && diagnostic.reason === "invalid_date") {
    const submitted = (values.date ?? "").trim();
    return {
      field: "date",
      display: submitted === "" ? "Choose a date." : "Choose a valid calendar date.",
    };
  }
  if (diagnostic.field !== "description") return undefined;
  if (diagnostic.reason === "blank_confirmed_description") {
    return { field: "description", display: "Enter an invoice description to confirm this entry." };
  }
  if (diagnostic.reason === "multiline_description") {
    return { field: "description", display: "Enter the invoice description on one line." };
  }
  return undefined;
}

/** The submitted control each eligible missing-record family names. */
const PLACEMENT_SELECTOR_BY_FAMILY: Readonly<Record<string, string>> = Object.freeze({
  client: "clientId",
  engagement: "engagementId",
  project: "projectId",
});

/**
 * The submitted control one placement diagnostic names: the resolver's or
 * parent check's own selector, or the control a missing record's family
 * implies. Untagged and unrelated diagnostics name none.
 */
function placementSelectorOf(diagnostic: ValidationDiagnostic | undefined): string | undefined {
  if (diagnostic === undefined) return undefined;
  if (diagnostic.kind === "placement") return diagnostic.selector;
  if (diagnostic.kind === "missing_record") return PLACEMENT_SELECTOR_BY_FAMILY[diagnostic.family];
  return undefined;
}

/**
 * True when one Start timer refusal is a placement diagnostic the store's
 * placement resolver or parent check produced, so it may be presented as a
 * named instruction. Kind and session parsing refusals carry no such
 * diagnostic and keep their own wording and field associations.
 */
function isStartPlacementDiagnostic(diagnostic: ValidationDiagnostic | undefined): boolean {
  if (diagnostic === undefined) return false;
  if (diagnostic.kind === "missing_record") return PLACEMENT_SELECTOR_BY_FAMILY[diagnostic.family] !== undefined;
  if (diagnostic.kind === "placement") {
    return diagnostic.reason !== "blank_link" && diagnostic.reason !== "blank_selector";
  }
  return false;
}

/** Readable placement instruction for one submitted timer-start placement. */
function timerPlacementInstruction(
  snapshot: Snapshot,
  values: Readonly<Record<string, string>>,
  raw: string,
  selector: string | undefined,
): { readonly field: string; readonly summary: string; readonly errors: readonly FieldError[] } | undefined {
  const options = placementOptions(snapshot);
  const clientId = values.clientId ?? "";
  const engagementId = values.engagementId ?? "";
  const projectId = values.projectId ?? "";
  const rawRefusal = raw;
  const fieldError = (field: string, value: string, display: string): FieldError =>
    value === undefined
      ? { field, message: rawRefusal === "" ? display : rawRefusal, display }
      : { field, message: rawRefusal === "" ? display : rawRefusal, value, display };
  if (selector === "projectId" && projectId !== "") {
    const found = projectPlacementInstruction(options, snapshot, values, projectId, fieldError, rawRefusal);
    if (found !== undefined) return found;
  }
  if (selector === "engagementId" && engagementId !== "") {
    const found = engagementPlacementInstruction(options, snapshot, values, engagementId, fieldError, rawRefusal);
    if (found !== undefined) return found;
  }
  if (selector === "clientId" && clientId !== "") {
    const found = clientPlacementInstruction(options, snapshot, clientId, fieldError, rawRefusal);
    if (found !== undefined) return found;
  }
  if (projectId !== "") {
    const found = projectPlacementInstruction(options, snapshot, values, projectId, fieldError, rawRefusal);
    if (found !== undefined) return found;
  }
  if (engagementId !== "") {
    const found = engagementPlacementInstruction(options, snapshot, values, engagementId, fieldError, rawRefusal);
    if (found !== undefined) return found;
  }
  if (clientId !== "") {
    const found = clientPlacementInstruction(options, snapshot, clientId, fieldError, rawRefusal);
    if (found !== undefined) return found;
  }
  return undefined;
}

type PlacementOptionsOf = ReturnType<typeof placementOptions>;
type PlacementFieldError = (field: string, value: string, display: string) => FieldError;
type PlacementInstruction = { readonly field: string; readonly summary: string; readonly errors: readonly FieldError[] };

/** The unavailable or incompatible project instruction for one submitted project. */
function projectPlacementInstruction(
  options: PlacementOptionsOf,
  snapshot: Snapshot,
  values: Readonly<Record<string, string>>,
  projectId: string,
  fieldError: PlacementFieldError,
  rawRefusal: string,
): PlacementInstruction | undefined {
  const clientId = values.clientId ?? "";
  const engagementId = values.engagementId ?? "";
  const visibleProject = options.projects.find((project) => project.id === projectId);
  const stored = snapshot.projects.find((project) => project.id === projectId);
  if (visibleProject === undefined) {
    const instruction = stored === undefined
      ? "Choose an available project."
      : `${stored.name} is unavailable. Choose another project or select Engagement only.`;
    return { field: "projectId", summary: instruction, errors: [fieldError("projectId", projectId, instruction)] };
  }
  const owner = options.engagements.find((engagement) => engagement.id === visibleProject.engagementId);
  const chosen = options.engagements.find((engagement) => engagement.id === engagementId);
  if (owner !== undefined && chosen !== undefined && owner.id !== chosen.id) {
    const instruction = `${visibleProject.label} belongs to ${owner.label}, not ${chosen.label}. Choose another project or select Engagement only.`;
    return { field: "projectId", summary: instruction, errors: [fieldError("projectId", projectId, instruction)] };
  }
  if (owner !== undefined && clientId !== "" && owner.clientId !== clientId) {
    const owningClient = options.clients.find((client) => client.id === owner.clientId);
    const selectedClient = options.clients.find((client) => client.id === clientId);
    if (owningClient !== undefined && selectedClient !== undefined) {
      const instruction = `${visibleProject.label} belongs to ${owningClient.label}, not ${selectedClient.label}. Choose another project or select Engagement only.`;
      return { field: "projectId", summary: instruction, errors: [fieldError("projectId", projectId, instruction)] };
    }
  }
  return undefined;
}

/** The unavailable or incompatible engagement instruction for one submitted engagement. */
function engagementPlacementInstruction(
  options: PlacementOptionsOf,
  snapshot: Snapshot,
  values: Readonly<Record<string, string>>,
  engagementId: string,
  fieldError: PlacementFieldError,
  rawRefusal: string,
): PlacementInstruction | undefined {
  const clientId = values.clientId ?? "";
  const visibleEngagement = options.engagements.find((engagement) => engagement.id === engagementId);
  if (visibleEngagement === undefined) {
    const stored = snapshot.engagements.find((engagement) => engagement.id === engagementId);
    const instruction = stored === undefined
      ? "Choose an available engagement."
      : `${stored.name} is unavailable. Choose another engagement.`;
    return { field: "engagementId", summary: instruction, errors: [fieldError("engagementId", engagementId, instruction)] };
  }
  if (clientId !== "" && visibleEngagement.clientId !== clientId) {
    const owningClient = options.clients.find((client) => client.id === visibleEngagement.clientId);
    const selectedClient = options.clients.find((client) => client.id === clientId);
    if (owningClient !== undefined && selectedClient !== undefined) {
      const instruction = `${visibleEngagement.label} belongs to ${owningClient.label}, not ${selectedClient.label}. Choose an engagement for ${selectedClient.label}.`;
      return { field: "engagementId", summary: instruction, errors: [fieldError("engagementId", engagementId, instruction)] };
    }
  }
  return undefined;
}

/** The unavailable client instruction for one submitted client. */
function clientPlacementInstruction(
  options: PlacementOptionsOf,
  snapshot: Snapshot,
  clientId: string,
  fieldError: PlacementFieldError,
  _rawRefusal: string,
): PlacementInstruction | undefined {
  const visibleClient = options.clients.find((client) => client.id === clientId);
  if (visibleClient !== undefined) return undefined;
  const stored = snapshot.clients.find((client) => client.id === clientId);
  const instruction = stored === undefined
    ? "Choose an available client."
    : `${stored.name} is unavailable. Choose another client.`;
  return { field: "clientId", summary: instruction, errors: [fieldError("clientId", clientId, instruction)] };
}

/**
 * The presentation boundary of a recognised Time correction: the summary and
 * field errors one refusal shows together. A Start timer refusal becomes a
 * named placement instruction attached to its control, the entry date and
 * invoice-description diagnostics become readable instructions attached to
 * their controls, the two lower-bound end diagnostics become instructions
 * attached to `endTime`, and the running and saved timer upper bounds keep
 * their distinct wording. Where a field error repeats the raw refusal, the
 * summary stays that raw refusal so `renderFormSummary` suppresses the
 * duplicate sentence. Every other refusal keeps its summary and field errors
 * unchanged.
 */
function timerCorrectionDisplay(
  snapshot: Snapshot,
  pattern: string,
  error: FormError,
): CorrectionDisplay {
  const values = error.values;
  const raw = error.message;
  const diagnostic = error.diagnostic;
  const timerDiagnostic = diagnostic !== undefined && diagnostic.kind === "timer_field" ? diagnostic : undefined;
  if (pattern === "/time/timer/start") {
    const options = placementOptions(snapshot);
    const clientId = values.clientId ?? "";
    const engagementId = values.engagementId ?? "";
    const projectId = values.projectId ?? "";
    // A multiline note is associated with its own control directly, keeping
    // the validator's own wording rather than replacing it.
    if (timerDiagnostic !== undefined && timerDiagnostic.field === "note" && timerDiagnostic.reason === "multiline_text") {
      return withInstruction(error, "note");
    }
    // The resolver's ambiguous-client refusal names its client structurally, and
    // the instruction is built from the current visible placement labels of the
    // client-only submission: the readable choices in stored order.
    if (
      diagnostic !== undefined &&
      diagnostic.kind === "placement" &&
      diagnostic.reason === "ambiguous_client" &&
      clientId !== "" &&
      engagementId === "" &&
      projectId === ""
    ) {
      const client = options.clients.find((candidate) => candidate.id === diagnostic.clientId);
      if (client !== undefined) {
        const labels = options.engagements
          .filter((engagement) => engagement.clientId === client.id)
          .map((engagement) => engagement.label);
        if (labels.length > 0) {
          const instruction = `Choose an engagement for ${client.label}. The choices are ${readableChoices(labels)}.`;
          return {
            summary: raw,
            errors: [{ field: "engagementId", message: raw, value: engagementId, display: instruction }],
          };
        }
      }
    }
    // Only a recognised placement diagnostic is replaced by its
    // snapshot-derived instruction. An unrelated parsing refusal (a malformed
    // Kind, for example) carries no placement diagnostic and keeps its own
    // message and field association even when the submitted placement would
    // also be refused, and any independent field error is preserved beside the
    // placement explanation.
    if (isStartPlacementDiagnostic(diagnostic)) {
      const placement = timerPlacementInstruction(
        snapshot,
        values,
        raw,
        placementSelectorOf(diagnostic),
      );
      if (placement !== undefined) {
        const others = error.fieldErrors.filter(
          (fieldError) => fieldError.field !== placement.field && fieldError.message !== raw,
        );
        return { summary: raw, errors: [...placement.errors, ...others] };
      }
    }
    return { summary: raw, errors: error.fieldErrors };
  }
  if (pattern === "/time/timer/stop") {
    if (timerDiagnostic !== undefined && timerDiagnostic.field === "endTime") {
      if (timerDiagnostic.reason === "running_end_before_start") {
        return withInstruction(error, "endTime", END_AFTER_START);
      }
      if (timerDiagnostic.reason === "running_end_after_now") {
        return withInstruction(error, "endTime", "Choose an end time at or before the current time.");
      }
    }
    if (
      timerDiagnostic !== undefined &&
      timerDiagnostic.field === "description" &&
      timerDiagnostic.reason === "multiline_text"
    ) {
      return withInstruction(error, "description", "Enter the invoice description on one line.");
    }
  }
  if (pattern === "/time/time-N") {
    if (timerDiagnostic !== undefined && timerDiagnostic.field === "endTime") {
      if (timerDiagnostic.reason === "saved_end_before_start") {
        return withInstruction(error, "endTime", END_AFTER_START);
      }
      if (timerDiagnostic.reason === "saved_end_after_bound") {
        return withInstruction(
          error,
          "endTime",
          "Choose an end time at or before the saved end time and the current time.",
        );
      }
    }
  }
  if (pattern === "/new/time-entry" || pattern === "/time/time-N") {
    // Only a structured time-entry record-field diagnostic selects an entry
    // instruction, so a placement or timer refusal keeps its own wording.
    const instruction = entryInstruction(diagnostic, values);
    if (instruction !== undefined) {
      return withInstruction(error, instruction.field, instruction.display);
    }
  }
  return { summary: raw, errors: error.fieldErrors };
}

/** The corrected Start timer form, with populated placement controls and values. */
function correctedStartForm(
  snapshot: Snapshot,
  now: Date,
  error: FormError,
  prefix: string,
  display: CorrectionDisplay,
): string {
  const values = error.values;
  const errors = display.errors;
  const selection = {
    clientId: values.clientId ?? "",
    engagementId: values.engagementId ?? "",
    projectId: values.projectId ?? "",
  };
  const placement = renderPlacementControls(
    { snapshot, now, prefix, errors, summary: display.summary, values },
    selection,
    { timerStartCorrection: true },
  );
  const kind = values.kind ?? DEFAULT_TIMER_KIND;
  const kindOptions = TIMER_KINDS.map(
    (value: (typeof TIMER_KINDS)[number]) =>
      `<option value="${escapeHtml(value)}"${value === kind ? " selected" : ""}>${escapeHtml(timerKindLabel(value))}</option>`,
  ).join("");
  const session = timerContextFor(snapshot, now);
  const warning =
    session !== undefined && values.startedAt === session.startedAt ? replacementWarning(session) : "";
  return (
    `<form method="post" action="${escapeHtml(TIME_ACTION_TARGETS["timer-start"])}" class="tw-form" data-form data-time-error-form="timer-start"${dataAttr("data-instance", prefix)} novalidate>` +
    renderFormSummary(display.summary, errors, error.fields) +
    `<div class="tw-pop-body">` +
    `<div class="tw-placement-hook" data-time-editor data-mode="manual"${dataAttr("data-instance", prefix)}>${placement}</div>` +
    correctedField(prefix, "kind", "Kind", `<select id="${escapeHtml(`${prefix}-kind`)}" name="kind" data-field="kind">${kindOptions}</select>`, errors) +
    correctedField(prefix, "note", "Note (optional)", `<input id="${escapeHtml(`${prefix}-note`)}" type="text" name="note" value="${escapeHtml(values.note ?? "")}" placeholder="What are you working on?" data-field="note">`, errors) +
    `<input type="hidden" name="startedAt" value="${escapeHtml(values.startedAt ?? "")}" data-start-identity>` +
    warning +
    `</div>` +
    `<div class="tw-actions-bar">` +
    `${richLink("/time", "action-secondary ui-link", "Cancel")}` +
    `<button type="submit" class="action-primary">${icon("play")}<span>Start timer</span></button>` +
    `</div>` +
    `</form>`
  );
}

/** The two timer transitions a refused session submission can be retried for. */
type TimerTransition = "timer-pause" | "timer-resume";

/** The primary submit wording of each timer transition's retry form. */
const TIMER_TRANSITION_LABELS: Readonly<Record<TimerTransition, string>> = Object.freeze({
  "timer-pause": "Retry pause",
  "timer-resume": "Retry resume",
});

/** The decorative glyph each transition's primary submit button draws. */
const TIMER_TRANSITION_GLYPHS: Readonly<Record<TimerTransition, "pause" | "play">> = Object.freeze({
  "timer-pause": "pause",
  "timer-resume": "play",
});

/**
 * The canonical session identity a refused pause or resume carried, or null
 * when the refusal carries none. The submitted text can be preserved verbatim in
 * the refusal values, so a nonempty string alone never proves the identity is
 * canonical; a missing or unreadable identity keeps the existing refresh
 * guidance instead of manufacturing a retry.
 */
function retrySessionIdentity(error: FormError): string | null {
  const raw = error.values.startedAt;
  if (raw === undefined) return null;
  try {
    return requireTimerTimestamp(raw, "startedAt");
  } catch {
    return null;
  }
}

/**
 * The correction a refused pause or resume shows above the Time ledger: the
 * operation's own fixed target, the refusal summary, the submitted hidden
 * session identity and a secondary Refresh Time link back to the page's current
 * session. The form is separate from the header controls and the Start timer
 * dialog, so a stale retry keeps the identity it was submitted with while the
 * header keeps describing the committed session. A refusal whose identity is
 * missing or unreadable falls back to the refusal summary alone.
 */
function correctedTimerForm(error: FormError, transition: TimerTransition, prefix: string): string {
  const identity = retrySessionIdentity(error);
  const summary = renderFormSummary(error.message, error.fieldErrors, error.fields);
  if (identity === null) return summary;
  return (
    `<form method="post" action="${escapeHtml(TIME_ACTION_TARGETS[transition])}" class="tw-form" data-form data-time-error-form="${transition}"${dataAttr("data-instance", prefix)} novalidate>` +
    summary +
    `<input type="hidden" name="startedAt" value="${escapeHtml(identity)}">` +
    `<div class="tw-actions-bar">` +
    `${richLink("/time", "action-secondary ui-link", "Refresh Time")}` +
    `<button type="submit" class="action-primary">${icon(TIMER_TRANSITION_GLYPHS[transition])}<span>${escapeHtml(TIMER_TRANSITION_LABELS[transition])}</span></button>` +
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
  const invoicePrefixControl =
    `<p class="tw-example" data-invoice-example>Example invoice number — ` +
    `<input id="${escapeHtml(`${prefix}-invoice_prefix`)}" class="tw-prefix" type="text" name="invoice_prefix" value="${escapeHtml(invoicePrefix)}" data-field="invoice_prefix" autocomplete="off" spellcheck="false">` +
    `<span data-invoice-example-suffix>-12</span></p>`;
  return (
    `<form method="post" action="${escapeHtml(TIME_ACTION_TARGETS.settings)}" class="tw-form" data-form data-time-editor data-mode="settings"${dataAttr("data-instance", prefix)} novalidate>` +
    renderFormSummary(error.message, errors, error.fields) +
    `<div class="tw-pop-body"><div class="tw-fields">` +
    control("weekly_target_hours", "Weekly target (hours)", `<input id="${escapeHtml(`${prefix}-weekly_target_hours`)}" type="number" name="weekly_target_hours" value="${escapeHtml(target)}" min="1" step="any" inputmode="decimal" data-field="weekly_target_hours">`) +
    control("idle_prompt_minutes", "Idle prompt (minutes)", `<input id="${escapeHtml(`${prefix}-idle_prompt_minutes`)}" type="number" name="idle_prompt_minutes" value="${escapeHtml(idle)}" min="1" step="1" inputmode="numeric" data-field="idle_prompt_minutes">`) +
    correctedField(prefix, "invoice_prefix", "Invoice prefix", invoicePrefixControl, errors) +
    rateBoundFields(prefix, values, snapshot.settings, (name, label, control, describedBy) =>
      correctedField(prefix, name, label, control, errors, false, describedBy),
    ) +
    `</div></div>` +
    `<div class="tw-actions-bar">` +
    `${richLink("/time", "action-secondary ui-link", "Cancel")}` +
    `<button type="submit" class="action-primary">${icon("check")}<span>Save settings</span></button>` +
    `</div></form>`
  );
}

/**
 * One corrected invoice composition: its body and whether that body carries a
 * compact rate editor the shared `timeEditor` script must drive on the page.
 */
interface InvoiceCorrection {
  readonly body: string;
  readonly editor: boolean;
}

/**
 * The compact rate editors for the unpriced entries a refused preview named.
 * The editor requirement is derived from the same single selection, so a
 * refusal with no unpriced entry stays script-free and one with editors opts
 * into the trusted script.
 */
function unpricedEditors(
  snapshot: Snapshot,
  now: Date,
  from: string,
  to: string,
  prefix: string,
): InvoiceCorrection {
  let entries: ReturnType<typeof selectUnpricedInvoiceEntries> = [];
  try {
    entries = selectUnpricedInvoiceEntries(snapshot, from, to);
  } catch {
    entries = [];
  }
  if (entries.length === 0) return { body: "", editor: false };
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
  return {
    body:
      `<section class="inv-unpriced panel" data-unpriced-editors${dataAttr("data-instance", prefix)}>` +
      `<p class="inv-callout">${icon("alert")}<span>Time entries without a rate cannot be invoiced. Open the compact rate editor for each one, then update the preview again.</span></p>` +
      `<ul class="inv-unpriced-list">${links}</ul>` +
      editors +
      `</section>`,
    editor: true,
  };
}

/**
 * The guidance the two unreviewed review cards show beside a refused invoice
 * submission. A prefix-less workspace keeps the setup instruction; a suffix
 * refusal asks for the suffix, a From or To refusal keeps the period wording,
 * an unpriced preview explains the listed entry's hourly rate and a stale mark
 * asks for an updated preview. Anything else directs the person to the
 * displayed correction without diagnosing a date the submission never named.
 */
function refusedInvoiceGuidance(
  snapshot: Snapshot,
  error: FormError,
  matched: TimeMatch,
  hasUnpricedEditors: boolean,
): ReviewState {
  if (invoicePrefixOf(snapshot) === "") return setupReviewState();
  const fields = error.fieldErrors.map((fieldError) => fieldError.field);
  if (matched.pattern === "/time/invoice-memo/mark") {
    if (isReviewedSelectionChanged(error)) {
      return {
        kind: "unreviewed",
        memoGuidance: "Time entries changed since this preview. Update the preview to build the memo from the current entries.",
        totalGuidance: "The total follows a successful preview. Update the preview to refresh the hours, amount and client subtotals.",
      };
    }
    return {
      kind: "unreviewed",
      memoGuidance: "Follow the displayed correction above and update the preview to build the memo.",
      totalGuidance: "The total follows a successful preview. Follow the displayed correction above and update the preview.",
    };
  }
  if (fields.includes("suffix")) return openingReviewState();
  if (fields.includes("from") || fields.includes("to")) return refusedReviewState(true);
  if (hasUnpricedEditors) {
    return {
      kind: "unreviewed",
      memoGuidance:
        "Time entries without a rate cannot be invoiced. Open the listed entry, enter and save its hourly rate, then update the preview again.",
      totalGuidance: "The total follows a successful preview. Update the preview once every listed entry has an hourly rate.",
    };
  }
  return {
    kind: "unreviewed",
    memoGuidance: "Follow the displayed correction above and update the preview to build the memo.",
    totalGuidance: "The total follows a successful preview. Follow the displayed correction above and update the preview.",
  };
}

/**
 * The corrected invoice composition a refused preview or refused mark returns
 * to: the restored period form followed by one unreviewed review area, with the
 * refusal's guidance chosen from the correction it named. A refused preview
 * appends the compact rate editors of its unpriced entries and tells the page
 * whether the trusted `timeEditor` script must drive them; a refused mark
 * carries no editor.
 */
function correctedInvoiceForm(
  snapshot: Snapshot,
  now: Date,
  error: FormError,
  matched: TimeMatch,
  prefix: string,
): InvoiceCorrection {
  const input: InvoicePanelInput = {
    snapshot,
    now,
    prefix,
    values: error.values,
    errors: error.fieldErrors,
    summary: error.message,
    ...(error.diagnostic === undefined ? {} : { diagnostic: error.diagnostic }),
  };
  const period = renderInvoicePeriodForm(input);
  const defaults = defaultInvoicePeriod(snapshot, now);
  const from = error.values.from ?? defaults.from;
  const to = error.values.to ?? defaults.to;
  const unpriced =
    matched.pattern === "/time/invoice-memo/preview"
      ? unpricedEditors(snapshot, now, from, to, prefix)
      : { body: "", editor: false };
  const review = renderInvoiceReviewArea(
    input,
    refusedInvoiceGuidance(snapshot, error, matched, unpriced.editor),
  );
  return { body: period + review + unpriced.body, editor: unpriced.editor };
}

/**
 * One saved entry's repaired editor, reusing the same page compositions the two
 * GET pages draw: the locked-entry panel for an entry on an invoice, the
 * stopped-timer review for a timer draft and the ordinary edit form otherwise.
 * The authoritative entry comes from the matched canonical path id through the
 * shared visibility check; only submitted values, field errors and summary are
 * restored over the saved scope, so a submitted placement never changes it. An
 * absent or hidden entry returns null and stays unregistered.
 */
function correctedEntryForm(
  snapshot: Snapshot,
  now: Date,
  error: FormError,
  id: string,
  prefix: string,
  display: CorrectionDisplay,
): { readonly title: string; readonly body: string } | null {
  let entry: TimeEntryView;
  try {
    entry = visibleEntryFor(snapshot, id);
  } catch (error) {
    if (error instanceof MissingRecordError) return null;
    throw error;
  }
  if (entry.invoiceNumber !== "") {
    return {
      title: "Entry locked on invoice",
      body: lockedEntryPanel(snapshot, now, entry, prefix, renderFormSummary(display.summary, display.errors, error.fields)),
    };
  }
  const editorInput: EditorInput = {
    snapshot,
    now,
    entry,
    values: error.values,
    errors: display.errors,
    summary: display.summary,
    prefix,
  };
  const stoppedDraft =
    entry.source === "timer" && entry.state === "draft" && entry.startedAt !== undefined;
  return {
    title: stoppedDraft ? "Review time entry" : "Edit time entry",
    body: stoppedDraft ? renderTimerDraftEditor(editorInput) : renderReviewEditForm(editorInput),
  };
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
  const display = timerCorrectionDisplay(snapshot, matched.pattern, error);
  if (matched.pattern === "/time/time-N" || matched.pattern === "/time/time-N/clear-invoice") {
    const repaired = correctedEntryForm(snapshot, now, error, matched.id ?? "", prefix, display);
    if (repaired === null) return null;
    return renderPage(repaired.title, repaired.body, {
      ...layout,
      renderHeading: entryHeading,
      editor: true,
    });
  }
  if (matched.pattern === "/new/time-entry") {
    const body = renderManualEditor({
      snapshot,
      now,
      prefix,
      values: error.values,
      errors: display.errors,
      summary: display.summary,
      ...(error.diagnostic === undefined ? {} : { diagnostic: error.diagnostic }),
    });
    return renderPage("Log time", body, { ...layout, renderHeading: manualHeading, editor: true });
  }
  if (matched.pattern === "/time/timer/start") {
    return renderPage("Start timer", correctedStartForm(snapshot, now, error, prefix, display), { ...layout, editor: true });
  }
  if (matched.pattern === "/time/timer/stop") {
    const body = renderForm({
      action: error.action === "/time/timer/stop" ? error.action : TIME_ACTION_TARGETS["timer-stop"],
      fields: error.fields,
      values: error.values,
      errors: display.errors,
      summary: display.summary,
      submitLabel: "Stop timer",
    });
    return renderPage("Stop timer", body, layout);
  }
  if (matched.pattern === "/time/timer/pause" || matched.pattern === "/time/timer/resume") {
    const ledger = renderTimeLedger({ snapshot, now, prefix: LEDGER_PREFIX });
    const transition: TimerTransition =
      matched.pattern === "/time/timer/pause" ? "timer-pause" : "timer-resume";
    const correction = correctedTimerForm(error, transition, prefix);
    return renderPage("Time", correction + ledger.body, {
      ...layoutContextFor("/time", snapshot),
      renderHeading: ledger.renderHeading,
      editor: ledger.editor,
    });
  }
  if (matched.pattern === "/time/settings") {
    return renderPage("Time settings", correctedSettingsForm(snapshot, error, prefix), { ...layout, editor: true });
  }
  if (matched.pattern === "/time/invoice-memo/preview" || matched.pattern === "/time/invoice-memo/mark") {
    const correction = correctedInvoiceForm(snapshot, now, error, matched, prefix);
    const body =
      `<div class="inv-layout" data-invoice-error${dataAttr("data-instance", prefix)}>` +
      correction.body +
      `</div>`;
    return renderPage("Invoice memo", body, {
      ...layout,
      renderHeading: memoHeading,
      editor: correction.editor,
    });
  }
  return null;
}
