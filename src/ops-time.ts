/**
 * The time-entry operations of the loopback JSON endpoint: `create_time_entry`,
 * `update_time_entry` and `list_time_entries`.
 *
 * The two mutations hand an explicit `TimeEntryCreate` or `TimeEntryEdit` to
 * the running store's serialized mutation exactly once and project the
 * committed record with the shared named scope of `src/ops-records.ts`. The
 * store keeps placement resolution, engagement pricing, defaults, allocation,
 * invoice locking and record validation; nothing here duplicates them. The list
 * handler is synchronous and returns the shared `listTimeEntries` result of
 * `src/time-queries.ts` unchanged, so visibility, ordering, inclusive date
 * validation, draft treatment and aggregation stay the query module's.
 */
import { MissingRecordError, ValidationError } from "./model.ts";
import { linkedScope } from "./ops-records.ts";
import { listTimeEntries, type TimeEntryFilters, type TimeEntryList, type TimeEntryRecord } from "./time-queries.ts";
import {
  type TimeEntryCreate,
  type TimeEntryEdit,
  type TimeEntryKind,
  type TimeEntryState,
  type TimeEntryType,
  type TimeEntryView,
} from "./time-entries.ts";
import type { Store } from "./store.ts";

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
  return { ...entry, scope: linkedScope(store.snapshot(), entry) };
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
