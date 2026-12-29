/**
 * Invoice previews and the plain-text memo that names them.
 *
 * The module is pure: it reads the frozen snapshot it is handed through the
 * shared time query, formats the selected entries and never touches the store,
 * the clock, the filesystem or the activity journal, so a preview can be built
 * by the browser and rebuilt inside the store's serialized commit for the
 * reviewed-selection guard.
 *
 * Selection reuses `selectUnbilledBillable`, so the eligible entries, their
 * order (ascending date, then ascending numeric id) and the client subtotals
 * and overall totals are exactly the ones the time read model reports. The
 * memo formats them once: whole dollars carry no decimals, fractional dollars
 * always carry two, individual entry hours come from `formatTimeHours` and
 * aggregate hours are rounded to two decimals with redundant zeros removed.
 */
import {
  recordFieldDiagnostic,
  requireDate,
  requireRateCents,
  ValidationError,
  type RecordFieldContext,
  type RecordFieldReason,
} from "./model.ts";
import { requireInvoiceLine } from "./time-entries.ts";
import { formatTimeHours } from "./time-math.ts";
import {
  selectUnbilledBillable,
  type TimeClientTotal,
  type TimeEntryList,
  type TimeEntryRecord,
  type TimeTotals,
} from "./time-queries.ts";
import type { Snapshot } from "./store.ts";

/** The caller's invoice selection: the suffix and the inclusive period. */
export interface InvoicePreviewInput {
  /** The invoice suffix, kept literally so a leading zero survives. */
  readonly suffix: string;
  /** The first day of the reviewed period, as YYYY-MM-DD. */
  readonly from: string;
  /** The last day of the reviewed period, as YYYY-MM-DD. */
  readonly to: string;
}

/** The complete preview shared by memo generation and the reviewed-selection guard. */
export interface InvoicePreview {
  /** The full invoice number: configured prefix, a hyphen and the literal suffix. */
  readonly invoiceNumber: string;
  readonly from: string;
  readonly to: string;
  /** The eligible entry ids in the preview's order. */
  readonly timeEntryIds: readonly string[];
  /** The eligible entries, projected and ordered by the shared time query. */
  readonly entries: readonly TimeEntryRecord[];
  /** One subtotal per client in first-appearance order. */
  readonly byClient: readonly TimeClientTotal[];
  /** The overall totals of the selection. */
  readonly totals: TimeTotals;
  /** The exact plain-text memo, lines joined with LF and no trailing newline. */
  readonly memo: string;
}

/**
 * What a guarded stamp remembers from the reviewed preview: the period and
 * suffix it used and the exact memo the person reviewed. The stamp refuses to
 * apply when rebuilding that preview no longer yields the same selection,
 * number and text.
 */
export interface InvoiceStampReview {
  readonly suffix: string;
  readonly from: string;
  readonly to: string;
  readonly memo: string;
}

/** The fixed message a guarded stamp raises when the preview no longer matches. */
export const INVOICE_REVIEW_CHANGED = "Time entries changed. Update the preview.";

/** The stable reason a reviewed-selection refusal carries beside its message. */
export type InvoiceReviewReason = "reviewed_selection_changed";

/** The one reviewed-selection reason: the reviewed preview no longer matches. */
export const INVOICE_REVIEW_CHANGED_REASON: InvoiceReviewReason = "reviewed_selection_changed";

/** An error carrying the reviewed-selection reason, whatever its wording. */
export interface InvoiceReviewTagged {
  readonly reviewReason?: InvoiceReviewReason;
}

/**
 * Tag one failure with the reviewed-selection reason, so a route or a page
 * recognises a stale review by its structured identity rather than by the
 * sentence it happens to carry. The message is untouched, and a later reword
 * leaves the reason in place.
 */
export function tagInvoiceReview<T extends object>(
  error: T,
  reason: InvoiceReviewReason = INVOICE_REVIEW_CHANGED_REASON,
): T {
  Object.defineProperty(error, "reviewReason", {
    value: reason,
    enumerable: false,
    configurable: true,
    writable: true,
  });
  return error;
}

/** The reviewed-selection reason of one error, or undefined when it carries none. */
export function invoiceReviewReasonOf(error: unknown): InvoiceReviewReason | undefined {
  if (typeof error !== "object" || error === null) return undefined;
  const reason = (error as InvoiceReviewTagged).reviewReason;
  return reason === INVOICE_REVIEW_CHANGED_REASON ? reason : undefined;
}

/** True when the error carries the reviewed-selection reason. */
export function isReviewedSelectionChanged(error: unknown): boolean {
  return invoiceReviewReasonOf(error) === INVOICE_REVIEW_CHANGED_REASON;
}

/** One validated YYYY-MM-DD day as unpadded `M/D` calendar parts. */
function monthDay(date: string): string {
  return `${Number(date.slice(5, 7))}/${Number(date.slice(8, 10))}`;
}

/** Normalize any line break inside an existing client name to a single space. */
function singleLine(name: string): string {
  return name.replace(/\r\n|[\r\n\u2028\u2029]/g, " ");
}

/**
 * Format one dollar value from its exact cents: a whole amount carries no
 * decimals and a fractional amount always carries two, with no grouping.
 */
function formatDollars(value: number): string {
  const cents = requireRateCents(value);
  const whole = cents / 100n;
  const remainder = cents % 100n;
  if (remainder === 0n) return whole.toString();
  return `${whole}.${remainder.toString().padStart(2, "0")}`;
}

/**
 * Format aggregate hours: the summed unformatted hours rounded to two decimals
 * with redundant trailing zeros removed, so 1.25 stays `1.25`, 1 is `1` and
 * 0.8333 becomes `0.83`.
 */
function formatAggregateHours(hours: number): string {
  const rounded = Math.round(hours * 100) / 100;
  const whole = Math.trunc(rounded);
  const hundredths = Math.round((rounded - whole) * 100);
  if (hundredths === 0) return String(whole);
  const fraction = String(hundredths).padStart(2, "0").replace(/0+$/, "");
  return `${whole}.${fraction}`;
}

/** The comma-separated ids of every eligible entry that carries no price. */
function unpricedSentence(ids: readonly string[]): string {
  return `Time entries without a rate cannot be invoiced: ${ids.join(", ")}`;
}

/**
 * Render the memo for one validated invoice number over the inclusive period,
 * returning the shared selection beside the text. The selection, ordering,
 * client subtotals and totals all come from the shared time query; this
 * function only validates and formats them.
 */
function renderInvoice(
  snapshot: Snapshot,
  rawInvoiceNumber: string,
  rawFrom: string,
  rawTo: string,
): {
  readonly invoiceNumber: string;
  readonly from: string;
  readonly to: string;
  readonly list: TimeEntryList;
  readonly memo: string;
} {
  const invoiceNumber = requireInvoiceLine(rawInvoiceNumber, "invoiceNumber");
  const from = requireDate(rawFrom, "from");
  const to = requireDate(rawTo, "to");
  const list = selectUnbilledBillable(snapshot, { from, to });
  const unpricedIds = list.entries
    .filter((entry) => entry.rate === null || entry.amount === null)
    .map((entry) => entry.id);
  if (unpricedIds.length > 0) {
    throw new ValidationError(unpricedSentence(unpricedIds));
  }
  const lines: string[] = [`Invoice ${invoiceNumber}, period ${monthDay(from)} to ${monthDay(to)}`];
  for (const entry of list.entries) {
    const clientName = entry.scope.client === null ? "" : entry.scope.client.name;
    const amount = entry.amount === null ? 0 : entry.amount;
    lines.push(
      `${monthDay(entry.date)} ${singleLine(clientName)}: ${entry.description}, ${formatTimeHours(entry.minutes, entry.roundingRule)} hrs $${formatDollars(entry.rate === null ? 0 : entry.rate)} $${formatDollars(amount)}`,
    );
  }
  for (const group of list.byClient) {
    if (group.amount === null) {
      throw new ValidationError(unpricedSentence([group.clientId]));
    }
    lines.push(
      `${singleLine(group.clientName)}: ${formatAggregateHours(group.hours)} hrs $${formatDollars(group.amount)}`,
    );
  }
  const totalAmount = list.totals.amount;
  if (totalAmount === null) {
    throw new ValidationError(unpricedSentence(list.entries.map((entry) => entry.id)));
  }
  lines.push(
    `Total: ${formatAggregateHours(list.totals.hours)} hrs $${formatDollars(totalAmount)}`,
  );
  return { invoiceNumber, from, to, list, memo: lines.join("\n") };
}


/**
 * The invoice family every period field reports under. The shared diagnostic
 * union has no separate invoice family, so the period and prefix controls keep
 * the existing time-entry family beside their own exact field keys.
 */
const INVOICE_DIAGNOSTIC_FAMILY = "time entry" as const;
const SUFFIX_CONTEXT: RecordFieldContext = Object.freeze({
  family: INVOICE_DIAGNOSTIC_FAMILY,
  field: "suffix",
});
const PREFIX_CONTEXT: RecordFieldContext = Object.freeze({
  family: INVOICE_DIAGNOSTIC_FAMILY,
  field: "invoice_prefix",
});
const FROM_CONTEXT: RecordFieldContext = Object.freeze({
  family: INVOICE_DIAGNOSTIC_FAMILY,
  field: "from",
});
const TO_CONTEXT: RecordFieldContext = Object.freeze({
  family: INVOICE_DIAGNOSTIC_FAMILY,
  field: "to",
});

/** The structured reason of one shared invoice-line refusal. */
function invoiceLineReason(message: string): Exclude<RecordFieldReason, "invalid_choice"> {
  if (/single-line text$/.test(message)) return "multiline_description";
  if (/nonblank$/.test(message)) return "required";
  return "invalid_field";
}

/**
 * Require one single-line invoice value through the shared line validator and
 * attach this field's structured identity to its refusal, keeping the shared
 * validator's message and propagating every other failure untouched.
 */
function invoiceLine(value: unknown, what: string, context: RecordFieldContext): string {
  try {
    return requireInvoiceLine(value, what);
  } catch (error) {
    if (error instanceof ValidationError && error.diagnostic === undefined) {
      throw new ValidationError(
        error.message,
        recordFieldDiagnostic(context, invoiceLineReason(error.message)),
      );
    }
    throw error;
  }
}

/**
 * Validate one submitted invoice identity and period against the snapshot: the
 * input object itself, the literal suffix, both inclusive days, the configured
 * workspace prefix and the inclusive date order, in that order, and build the
 * full number as prefix-suffix without any numeric conversion. The snapshot is
 * only read.
 */
export function validateInvoicePeriod(
  snapshot: Snapshot,
  input: InvoicePreviewInput,
): { readonly invoiceNumber: string; readonly from: string; readonly to: string } {
  if (typeof input !== "object" || input === null || Array.isArray(input)) {
    throw new ValidationError("invoice preview input must be an object");
  }
  const record = input as unknown as Record<string, unknown>;
  const suffix = invoiceLine(record.suffix, "invoice suffix", SUFFIX_CONTEXT);
  const from = requireDate(record.from, "from", FROM_CONTEXT);
  const to = requireDate(record.to, "to", TO_CONTEXT);
  const prefix = invoiceLine(snapshot.settings?.invoice_prefix, "invoice_prefix", PREFIX_CONTEXT);
  const invoiceNumber = `${prefix}-${suffix}`;
  if (from > to) {
    throw new ValidationError(
      "from must not be after to",
      recordFieldDiagnostic(FROM_CONTEXT, "invalid_date"),
    );
  }
  return { invoiceNumber, from, to };
}

/**
 * Select the invoice preview for one period: validate the suffix and the
 * configured workspace prefix, build the full number as prefix-suffix without
 * any numeric conversion, collect the eligible entries from the shared time
 * query and format the memo. The snapshot is only read.
 */
export function selectInvoicePreview(
  snapshot: Snapshot,
  input: InvoicePreviewInput,
): InvoicePreview {
  const { invoiceNumber, from, to } = validateInvoicePeriod(snapshot, input);
  const rendered = renderInvoice(snapshot, invoiceNumber, from, to);
  return {
    invoiceNumber: rendered.invoiceNumber,
    from,
    to,
    timeEntryIds: rendered.list.entries.map((entry) => entry.id),
    entries: rendered.list.entries,
    byClient: rendered.list.byClient,
    totals: rendered.list.totals,
    memo: rendered.memo,
  };
}

/**
 * Build only the exact memo text over an inclusive period, using the same
 * selection and formatting as the preview. The supplied invoice text is the
 * literal suffix, so the configured workspace prefix still applies and a
 * leading zero survives; the wrapper builds the preview and returns its memo.
 */
export function buildInvoiceMemo(
  snapshot: Snapshot,
  input: { readonly invoiceNumber: string; readonly from: string; readonly to: string },
): string {
  if (typeof input !== "object" || input === null || Array.isArray(input)) {
    throw new ValidationError("invoice memo input must be an object");
  }
  const record = input as unknown as Record<string, unknown>;
  return selectInvoicePreview(snapshot, {
    suffix: record.invoiceNumber as string,
    from: record.from as string,
    to: record.to as string,
  }).memo;
}
