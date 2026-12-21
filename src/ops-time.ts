/**
 * The time-entry operations of the loopback JSON endpoint: `create_time_entry`,
 * `update_time_entry`, `list_time_entries`, `build_invoice_memo`,
 * `set_time_entries_invoice` and `clear_time_entry_invoice`.
 *
 * Every mutation hands explicit values to the running store's serialized
 * mutation exactly once and projects the committed record with the shared named
 * scope of `src/ops-records.ts`. The store keeps placement resolution,
 * engagement pricing, defaults, allocation, invoice locking and record
 * validation; nothing here duplicates them. The read handlers are synchronous:
 * `list_time_entries` returns the shared `listTimeEntries` result of
 * `src/time-queries.ts` unchanged and `build_invoice_memo` returns the memo text
 * `buildInvoiceMemo` of `src/invoice-memo.ts` alone produces, so visibility,
 * ordering, date validation, draft treatment, aggregation and formatting stay
 * in those modules.
 */
import { buildInvoiceMemo } from "./invoice-memo.ts";
import { MissingRecordError, requireDate, ValidationError } from "./model.ts";
import { linkedScope, type OpsScope } from "./ops-records.ts";
import { listTimeEntries, type TimeEntryFilters, type TimeEntryList, type TimeEntryRecord } from "./time-queries.ts";
import {
  type TimeEntryCreate,
  type TimeEntryEdit,
  type TimeEntryKind,
  type TimeEntryState,
  type TimeEntryType,
  type TimeEntryView,
} from "./time-entries.ts";
import {
  requireTimerTimestamp,
  type RunningTimerView,
  type TimerKind,
} from "./timer.ts";
import type { Store, TimerStart, TimerStop } from "./store.ts";

/** True when the validated arguments supplied `key` at all, blank values included. */
function hasArgument(args: Record<string, unknown>, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(args, key);
}

/** A supplied string argument, or undefined when the key was omitted. */
function optionalString(args: Record<string, unknown>, key: string): string | undefined {
  return hasArgument(args, key) ? (args[key] as string) : undefined;
}

/** The committed record with its shared named scope, resolved from one snapshot. */
function timeEntryRecord(store: Store, entry: TimeEntryView): TimeEntryRecord {
  return timeEntryRecordIn(store.snapshot(), entry);
}

/**
 * The same projection against one supplied committed snapshot. The inherited
 * rate distinction is internal to the ledger and its editors, so the public
 * record omits it before the named scope is added.
 */
function timeEntryRecordIn(
  snapshot: ReturnType<Store["snapshot"]>,
  entry: TimeEntryView,
): TimeEntryRecord {
  const { rateInherited: _rateInherited, ...visible } = entry;
  return { ...visible, scope: linkedScope(snapshot, entry) };
}

/**
 * One store refusal's API wording for the invoice mutations: a `MissingRecordError`
 * raised by the store's own visibility check names the raw record, so it is
 * rewritten to the same readable `Unknown time entry <id>.` reason the update
 * operation gives, which the API maps to `404`. Every `ValidationError` reason
 * — a draft in the batch, a conflicting invoice number, a missing prefix — is
 * already readable and is passed through unchanged.
 */
function invoiceFailure(error: unknown): unknown {
  if (!(error instanceof MissingRecordError)) return error;
  const prefix = "No time entry with id ";
  if (!error.message.startsWith(prefix)) return error;
  try {
    return new MissingRecordError(`Unknown time entry ${JSON.parse(error.message.slice(prefix.length)) as string}.`);
  } catch {
    return error;
  }
}

/**
 * Create one assistant-sourced time entry and return its committed projection.
 * Only the allowlisted fields the caller supplied are copied, so omissions stay
 * omitted for the store's own defaults and pricing: an omitted rate inherits
 * the engagement's current rate while a supplied rate — zero included — is the
 * explicit override. Placement resolution, the parent-chain check, the
 * engagement rounding rule and the record validation all run inside the one
 * awaited store commit.
 */
export async function createTimeEntryOperation(
  store: Store,
  args: Record<string, unknown>,
): Promise<{ readonly timeEntry: TimeEntryRecord }> {
  const input: TimeEntryCreate = {
    date: optionalString(args, "date") ?? "",
    minutes: args["minutes"] as number,
    kind: args["kind"] as TimeEntryKind,
    description: optionalString(args, "description") ?? "",
    source: "assistant",
  };
  for (const key of ["clientId", "engagementId", "projectId"] as const) {
    const value = optionalString(args, key);
    if (value !== undefined) input[key] = value;
  }
  const type = optionalString(args, "type");
  if (type !== undefined) input.type = type as TimeEntryType;
  if (hasArgument(args, "rate")) input.rate = args["rate"] as number;
  const state = optionalString(args, "state");
  if (state !== undefined) input.state = state as TimeEntryState;
  const entry = await store.createTimeEntry(input);
  return { timeEntry: timeEntryRecord(store, entry) };
}

/**
 * Edit one visible unlocked time entry and return its committed projection.
 * The identifier is separated from the edit before the store is called, only
 * the seven editable fields the caller supplied are copied, and an edit that
 * names none of them is refused with the store's own empty-edit reason before
 * any mutation is queued. A missing or effectively archived entry is reported
 * with the family's readable unknown-target wording; the store keeps the
 * invoiced-entry lock and every record validator.
 */
export async function updateTimeEntryOperation(
  store: Store,
  args: Record<string, unknown>,
): Promise<{ readonly timeEntry: TimeEntryRecord }> {
  const timeEntryId = optionalString(args, "timeEntryId") ?? "";
  const edit: {
    date?: string;
    minutes?: number;
    kind?: TimeEntryKind;
    type?: TimeEntryType;
    description?: string;
    rate?: number;
    state?: TimeEntryState;
  } = {};
  const date = optionalString(args, "date");
  if (date !== undefined) edit.date = date;
  if (hasArgument(args, "minutes")) edit.minutes = args["minutes"] as number;
  const kind = optionalString(args, "kind");
  if (kind !== undefined) edit.kind = kind as TimeEntryKind;
  const type = optionalString(args, "type");
  if (type !== undefined) edit.type = type as TimeEntryType;
  const description = optionalString(args, "description");
  if (description !== undefined) edit.description = description;
  if (hasArgument(args, "rate")) edit.rate = args["rate"] as number;
  const state = optionalString(args, "state");
  if (state !== undefined) edit.state = state as TimeEntryState;
  if (Object.keys(edit).length === 0) {
    throw new ValidationError("time entry edit must supply at least one field");
  }
  try {
    const entry = await store.updateTimeEntry(timeEntryId, edit as TimeEntryEdit);
    return { timeEntry: timeEntryRecord(store, entry) };
  } catch (error) {
    if (error instanceof MissingRecordError) {
      throw new MissingRecordError(`Unknown time entry ${timeEntryId}.`);
    }
    throw error;
  }
}

/**
 * List the snapshot's visible time entries for the supplied filters. The
 * validated arguments are copied onto the shared `TimeEntryFilters` shape and
 * handed to `listTimeEntries` with one committed snapshot, so the query module
 * alone validates the dates and the range, applies visibility and the filters,
 * orders the rows and aggregates the client groups and totals.
 */
export function listTimeEntriesOperation(
  store: Store,
  args: Record<string, unknown>,
): TimeEntryList {
  const filters: {
    clientId?: string;
    engagementId?: string;
    projectId?: string;
    from?: string;
    to?: string;
    type?: TimeEntryType;
    state?: TimeEntryState;
    unbilledOnly?: boolean;
  } = {};
  for (const key of ["clientId", "engagementId", "projectId", "from", "to"] as const) {
    const value = optionalString(args, key);
    if (value !== undefined) filters[key] = value;
  }
  const type = optionalString(args, "type");
  if (type !== undefined) filters.type = type as TimeEntryType;
  const state = optionalString(args, "state");
  if (state !== undefined) filters.state = state as TimeEntryState;
  if (hasArgument(args, "unbilledOnly")) filters.unbilledOnly = args["unbilledOnly"] as boolean;
  return listTimeEntries(store.snapshot(), filters as TimeEntryFilters);
}

/**
 * Preview one invoice as plain-text memo lines without writing anything. The
 * validated `invoiceNumber` is the literal suffix, so the configured workspace
 * prefix still applies, and the inclusive `from` / `to` days are passed
 * straight through: one committed snapshot and those three values reach
 * `buildInvoiceMemo` of `src/invoice-memo.ts`, whose unchanged string is
 * returned as `{ text }`. Date, range, prefix and pricing validation stay in
 * that module, and its `ValidationError` reaches the caller as a readable 400.
 */
export function buildInvoiceMemoOperation(
  store: Store,
  args: Record<string, unknown>,
): { readonly text: string } {
  const text = buildInvoiceMemo(store.snapshot(), {
    invoiceNumber: args["invoiceNumber"] as string,
    from: args["from"] as string,
    to: args["to"] as string,
  });
  return { text };
}

/**
 * Stamp one full invoice number on every listed entry in one atomic store
 * commit. The validated ids are handed to `store.setTimeEntriesInvoice`
 * unchanged and exactly once, so the whole batch is validated and replaced
 * inside that single serialized mutation and a refused id, a draft or a
 * conflicting invoice leaves every entry as it was. The returned entries keep
 * the store's request order and are projected with the shared named scope of
 * `src/ops-records.ts` against one committed snapshot read after the commit.
 */
export async function setTimeEntriesInvoiceOperation(
  store: Store,
  args: Record<string, unknown>,
): Promise<{ readonly timeEntries: readonly TimeEntryRecord[] }> {
  const timeEntryIds = args["timeEntryIds"] as readonly string[];
  const invoiceNumber = args["invoiceNumber"] as string;
  try {
    const committed = await store.setTimeEntriesInvoice(timeEntryIds, invoiceNumber);
    const snapshot = store.snapshot();
    return { timeEntries: committed.map((entry) => timeEntryRecordIn(snapshot, entry)) };
  } catch (error) {
    throw invoiceFailure(error);
  }
}

/**
 * Clear one entry's invoice number back to the empty string in one atomic store
 * commit and return the committed record as `{ timeEntry }` with its named
 * scope. The store keeps the blank-id, visibility and locking validation.
 */
export async function clearTimeEntryInvoiceOperation(
  store: Store,
  args: Record<string, unknown>,
): Promise<{ readonly timeEntry: TimeEntryRecord }> {
  const timeEntryId = args["timeEntryId"] as string;
  try {
    const entry = await store.clearTimeEntryInvoice(timeEntryId);
    return { timeEntry: timeEntryRecord(store, entry) };
  } catch (error) {
    throw invoiceFailure(error);
  }
}

/** One ISO instant: a calendar day, a time of day, optional milliseconds and an explicit zone. */
const ISO_INSTANT =
  /^(\d{4}-\d{2}-\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,3}))?(Z|[+-]\d{2}:?\d{2})$/;

/**
 * Normalise one supplied timer end instant to canonical UTC. The value must be
 * an ISO date and time carrying an explicit `Z` or numeric timezone offset: the
 * calendar day is validated by the shared `requireDate`, the time of day and
 * the offset ranges are checked before any conversion, and an impossible or
 * nonfinite instant is refused with a readable `ValidationError`. The canonical
 * UTC string is what the store's `requireTimerTimestamp` accepts.
 */
export function normalizeTimerEndedAt(value: string, what = "timer stop.endedAt"): string {
  const match = ISO_INSTANT.exec(value);
  if (match === null) {
    throw new ValidationError(`${what} must be an ISO timestamp with an explicit timezone`);
  }
  requireDate(match[1], what);
  const hour = Number(match[2]);
  const minute = Number(match[3]);
  const second = Number(match[4]);
  if (hour > 23 || minute > 59 || second > 59) {
    throw new ValidationError(`${what} must be a real time of day`);
  }
  const zone = match[6];
  if (zone !== "Z") {
    const digits = zone.slice(1).replace(":", "");
    const offsetHours = Number(digits.slice(0, 2));
    const offsetMinutes = Number(digits.slice(2, 4));
    if (offsetHours > 23 || offsetMinutes > 59) {
      throw new ValidationError(`${what} must carry a valid timezone offset`);
    }
  }
  const instant = new Date(value);
  const time = instant.getTime();
  if (!Number.isFinite(time)) {
    throw new ValidationError(`${what} must be a real instant`);
  }
  return requireTimerTimestamp(instant.toISOString(), what);
}

/** One running timer as the JSON and MCP API returns it: named scope, no pause evidence. */
export interface TimerRecord {
  readonly clientId: string;
  readonly engagementId: string;
  readonly projectId?: string;
  readonly scope: OpsScope;
  readonly startedAt: string;
  readonly kind: TimerKind;
  readonly note: string;
  readonly pausedMs: number;
  readonly paused: boolean;
  readonly elapsedMinutes: number;
}

/** One timer response: the committed running session, or null when none is open. */
export interface TimerResult {
  readonly timer: TimerRecord | null;
}

/**
 * Project one committed running timer against a committed snapshot: the
 * placement ids, the shared named scope, the canonical start, kind and note,
 * the accumulated closed-pause milliseconds, the paused state and the floored
 * elapsed minutes. `pausedAt`, the pause history and the raw millisecond total
 * are private evidence and never leave the projection.
 */
function timerRecordIn(
  snapshot: ReturnType<Store["snapshot"]>,
  view: RunningTimerView,
): TimerRecord {
  const pausedMs = snapshot.runningTimer?.pausedMs ?? 0;
  return {
    clientId: view.clientId,
    engagementId: view.engagementId,
    ...(view.projectId === undefined ? {} : { projectId: view.projectId }),
    scope: linkedScope(snapshot, view),
    startedAt: view.startedAt,
    kind: view.kind,
    note: view.note,
    pausedMs,
    paused: view.paused,
    elapsedMinutes: view.elapsedMinutes,
  };
}

/** The committed running timer's projection from the snapshot it was committed in. */
function timerRecord(store: Store, view: RunningTimerView): TimerRecord {
  return timerRecordIn(store.snapshot(), view);
}

/**
 * Start the workspace stopwatch and return { timer } with the committed session.
 * Only the allowlisted arguments the caller supplied are copied into the
 * store's `TimerStart`, so an omitted kind keeps the research default and an
 * omitted note stays blank. The store's one awaited commit resolves placement,
 * validates kind and note and atomically replaces any running session — saving
 * it as a timer draft first — and the returned projection reads the snapshot
 * that commit left behind.
 */
export async function startTimerOperation(
  store: Store,
  args: Record<string, unknown>,
): Promise<TimerResult> {
  const input: TimerStart = {};
  for (const key of ["clientId", "engagementId", "projectId"] as const) {
    const value = optionalString(args, key);
    if (value !== undefined) input[key] = value;
  }
  const kind = optionalString(args, "kind");
  if (kind !== undefined) input.kind = kind as TimerKind;
  const note = optionalString(args, "note");
  if (note !== undefined) input.note = note;
  const view = await store.startTimer(input);
  return { timer: timerRecord(store, view) };
}

/** Open a pause interval on the running timer at the store's commit instant. */
export async function pauseTimerOperation(store: Store): Promise<TimerResult> {
  const view = await store.pauseTimer();
  return { timer: timerRecord(store, view) };
}

/** Close the open pause interval at the store's commit instant, accumulating pausedMs. */
export async function resumeTimerOperation(store: Store): Promise<TimerResult> {
  const view = await store.resumeTimer();
  return { timer: timerRecord(store, view) };
}

/**
 * Read the committed running timer at the supplied operation instant through the
 * store's synchronous projection: no queue turn and no write. An absent session
 * answers { timer: null }.
 */
export function getRunningTimerOperation(store: Store, now: Date): TimerResult {
  const view = store.getRunningTimer(now);
  if (view === null) return { timer: null };
  return { timer: timerRecord(store, view) };
}

/**
 * Stop the running or paused session and return { timeEntry } with the
 * committed timer draft: the store's calculated hours, amount and canonical
 * timestamps, the entry's named scope and the twelve-hour review flag. An
 * omitted endedAt keeps the store's commit instant; a supplied endedAt is
 * normalised to canonical UTC first, and an omitted description falls back to
 * the session note inside the store's own commit.
 */
export async function stopTimerOperation(
  store: Store,
  args: Record<string, unknown>,
): Promise<{ readonly timeEntry: TimeEntryRecord & { readonly over12Hours: boolean } }> {
  const input: TimerStop = {};
  const description = optionalString(args, "description");
  if (description !== undefined) input.description = description;
  const endedAt = optionalString(args, "endedAt");
  if (endedAt !== undefined) input.endedAt = normalizeTimerEndedAt(endedAt);
  const result = await store.stopTimer(input);
  return {
    timeEntry: { ...timeEntryRecord(store, result.entry), over12Hours: result.over12Hours },
  };
}
