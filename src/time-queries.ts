/**
 * Time queries: the one snapshot read model behind the time operations, the
 * Time and Home pages and invoice selection.
 *
 * The module is pure. It reads the frozen snapshot it is handed — never the
 * store, the clock, a page or the activity journal — and nothing here writes
 * anything: every result is a fresh plain value, so the snapshot's entry
 * objects, hierarchy and settings are left untouched. Entry selection, archive
 * visibility, ordering and aggregation are shared by `listTimeEntries`,
 * `selectTimeDrafts`, `selectUnbilledBillable` and `selectTimeWeek`, so every
 * consumer sees the same scope projection, the same filters and the same
 * client totals.
 *
 * The stored entries are the snapshot's already-projected `TimeEntryView`
 * records, priced by `projectTimeEntry` from their historical billing terms;
 * the billed `hours` and dollar `amount` are copied as they are and only the
 * named `scope` is added, resolved through the shared `linkedScope` of
 * `src/ops-records.ts` so projectless work keeps a null project level.
 */
import { isEffectivelyArchived } from "./archive.ts";
import { requireDate, requireRateCents, ValidationError } from "./model.ts";
import { linkedScope, type OpsScope } from "./ops-records.ts";
import {
  TIME_ENTRY_STATES,
  TIME_ENTRY_TYPES,
  type TimeEntry,
  type TimeEntryState,
  type TimeEntryType,
  type TimeEntryView,
} from "./time-entries.ts";
import type { Snapshot } from "./store.ts";

/** The weekly target hours a snapshot without settings carries. */
const DEFAULT_WEEKLY_TARGET_HOURS = 25;

/** One projected time entry: every stored field, its derived values and its scope. */
export interface TimeEntryRecord extends TimeEntryView {
  /** The named hierarchy the entry's own stored links resolve in this snapshot. */
  readonly scope: OpsScope;
}

/**
 * The optional filters every time query accepts: exact hierarchy ids where an
 * omitted or empty value leaves that level unrestricted, inclusive `YYYY-MM-DD`
 * calendar bounds, a closed type and state, and the unbilled switch.
 */
export interface TimeEntryFilters {
  readonly clientId?: string;
  readonly engagementId?: string;
  readonly projectId?: string;
  readonly from?: string;
  readonly to?: string;
  readonly type?: TimeEntryType;
  readonly state?: TimeEntryState;
  readonly unbilledOnly?: boolean;
}

/** One client's totals over the contributing entries, in first-appearance order. */
export interface TimeClientTotal {
  readonly clientId: string;
  readonly clientName: string;
  readonly minutes: number;
  readonly hours: number;
  /** The summed line amounts in dollars, or null when any contributing line is unpriced. */
  readonly amount: number | null;
  readonly count: number;
}

/** The overall totals of one query: the same four numeric measures. */
export interface TimeTotals {
  readonly minutes: number;
  readonly hours: number;
  readonly amount: number | null;
  readonly count: number;
}

/** What every time list query returns: selected entries, client groups and totals. */
export interface TimeEntryList {
  readonly entries: readonly TimeEntryRecord[];
  readonly byClient: readonly TimeClientTotal[];
  readonly totals: TimeTotals;
}

/** One populated day of the selected week: its calendar key, entries and hours. */
export interface TimeWeekDay {
  readonly date: string;
  readonly entries: readonly TimeEntryRecord[];
  readonly hours: number;
}

/** The weekly selection: seven ordered days, week measures and the cross-date lists. */
export interface TimeWeek {
  readonly days: readonly TimeWeekDay[];
  readonly totalHours: number;
  readonly billableHours: number;
  readonly targetHours: number;
  /** Every visible draft, newest date first, whatever its date. */
  readonly drafts: TimeEntryList;
  /** Every confirmed unbilled billable entry, whatever its date, with client totals. */
  readonly unbilled: TimeEntryList;
}

/** The validated filters every query runs against. */
interface NormalizedFilters {
  readonly clientId?: string;
  readonly engagementId?: string;
  readonly projectId?: string;
  readonly from?: string;
  readonly to?: string;
  readonly type?: TimeEntryType;
  readonly state?: TimeEntryState;
  readonly unbilledOnly: boolean;
}

/** One client's running totals inside a single aggregation pass. */
interface ClientAccumulator {
  readonly clientId: string;
  readonly clientName: string;
  minutes: number;
  hours: number;
  cents: bigint;
  unpriced: boolean;
  count: number;
}

/** The running overall totals inside a single aggregation pass. */
interface TotalsAccumulator {
  minutes: number;
  hours: number;
  cents: bigint;
  unpriced: boolean;
  count: number;
}

/** Require a hierarchy filter to be a string when supplied; blank leaves it open. */
function optionalHierarchyFilter(value: unknown, what: string): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string") {
    throw new ValidationError(`${what} must be a string`);
  }
  return value === "" ? undefined : value;
}

/** Require a supplied date bound to be a real calendar day; only omission leaves it unrestricted. */
function optionalDateFilter(value: unknown, what: string): string | undefined {
  if (value === undefined) return undefined;
  return requireDate(value, what);
}

/** Require a supplied closed enum value. */
function optionalEnumFilter<T extends string>(
  value: unknown,
  allowed: readonly T[],
  what: string,
): T | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string" || !(allowed as readonly string[]).includes(value)) {
    throw new ValidationError(`${what} must be one of ${allowed.join(", ")}`);
  }
  return value as T;
}

/**
 * Validate the supplied filters once: every supplied date goes through
 * `requireDate`, a range whose end precedes its start is refused, type and
 * state must name a stored token and `unbilledOnly` must be a boolean. An
 * omitted or empty hierarchy id leaves that level unrestricted, while a date
 * bound is open only when omitted.
 */
function normalizeFilters(filters: TimeEntryFilters): NormalizedFilters {
  const input = filters as unknown as Readonly<Record<string, unknown>>;
  if (typeof input !== "object" || input === null || Array.isArray(input)) {
    throw new ValidationError("time filters must be an object");
  }
  const clientId = optionalHierarchyFilter(input.clientId, "clientId");
  const engagementId = optionalHierarchyFilter(input.engagementId, "engagementId");
  const projectId = optionalHierarchyFilter(input.projectId, "projectId");
  const from = optionalDateFilter(input.from, "from");
  const to = optionalDateFilter(input.to, "to");
  if (from !== undefined && to !== undefined && from > to) {
    throw new ValidationError("from must not be after to");
  }
  const type = optionalEnumFilter(input.type, TIME_ENTRY_TYPES, "type");
  const state = optionalEnumFilter(input.state, TIME_ENTRY_STATES, "state");
  const unbilled = input.unbilledOnly;
  if (unbilled !== undefined && typeof unbilled !== "boolean") {
    throw new ValidationError("unbilledOnly must be a boolean");
  }
  return { clientId, engagementId, projectId, from, to, type, state, unbilledOnly: unbilled === true };
}

/** True when one stored entry survives every supplied filter. */
function matchesFilters(entry: TimeEntry, filters: NormalizedFilters): boolean {
  if (filters.clientId !== undefined && entry.clientId !== filters.clientId) return false;
  if (filters.engagementId !== undefined && entry.engagementId !== filters.engagementId) return false;
  if (filters.projectId !== undefined && entry.projectId !== filters.projectId) return false;
  if (filters.from !== undefined && entry.date < filters.from) return false;
  if (filters.to !== undefined && entry.date > filters.to) return false;
  if (filters.type !== undefined && entry.type !== filters.type) return false;
  if (filters.state !== undefined && entry.state !== filters.state) return false;
  return true;
}

/** Every effectively visible entry of the snapshot, in stored order. */
function visibleEntries(snapshot: Snapshot): readonly TimeEntryView[] {
  return (snapshot.timeEntries ?? []).filter((entry) => !isEffectivelyArchived(snapshot, entry));
}

/** Project one entry: a fresh object with every stored field, its values and its scope. */
function scopeEntry(snapshot: Snapshot, entry: TimeEntryView): TimeEntryRecord {
  return {
    id: entry.id,
    date: entry.date,
    clientId: entry.clientId,
    engagementId: entry.engagementId,
    ...(entry.projectId === undefined ? {} : { projectId: entry.projectId }),
    minutes: entry.minutes,
    kind: entry.kind,
    type: entry.type,
    rate: entry.rate,
    roundingRule: entry.roundingRule,
    description: entry.description,
    invoiceNumber: entry.invoiceNumber,
    state: entry.state,
    source: entry.source,
    ...(entry.startedAt === undefined ? {} : { startedAt: entry.startedAt }),
    ...(entry.endedAt === undefined ? {} : { endedAt: entry.endedAt }),
    hours: entry.hours,
    amount: entry.amount,
    scope: linkedScope(snapshot, entry),
  };
}

const ID_SUFFIX = /(\d+)$/;

/** The numeric suffix of a time id such as `time-12`, or null when it has none. */
function idOrdinal(id: string): number | null {
  const match = ID_SUFFIX.exec(id);
  return match === null ? null : Number(match[1]);
}

/** Compare two time ids by ascending numeric suffix, falling back to code units. */
function compareIds(a: string, b: string): number {
  const left = idOrdinal(a);
  const right = idOrdinal(b);
  if (left !== null && right !== null && left !== right) return left - right;
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

/** Ascending calendar date, then ascending numeric time id. */
function compareEntries(a: TimeEntryView, b: TimeEntryView): number {
  if (a.date !== b.date) return a.date < b.date ? -1 : 1;
  return compareIds(a.id, b.id);
}

/** Descending calendar date, then ascending numeric time id. */
function compareNewestFirst(a: TimeEntryView, b: TimeEntryView): number {
  if (a.date !== b.date) return a.date < b.date ? 1 : -1;
  return compareIds(a.id, b.id);
}

/**
 * Aggregate the contributing entries into insertion-ordered client groups and
 * overall totals. Worked minutes, billed hours and the count add directly;
 * every priced line contributes its dollar amount as integer cents read through
 * `requireRateCents`, so the sum never drifts in binary floating point. A
 * client group whose contributing lines include an unpriced one reports a null
 * amount, and so do the overall totals; an empty selection reports zeros.
 */
function aggregate(entries: readonly TimeEntryRecord[]): {
  readonly byClient: readonly TimeClientTotal[];
  readonly totals: TimeTotals;
} {
  const totals: TotalsAccumulator = { minutes: 0, hours: 0, cents: 0n, unpriced: false, count: 0 };
  const clients = new Map<string, ClientAccumulator>();
  for (const entry of entries) {
    const cents = entry.amount === null ? null : requireRateCents(entry.amount);
    let group = clients.get(entry.clientId);
    if (group === undefined) {
      group = {
        clientId: entry.clientId,
        clientName: entry.scope.client === null ? "" : entry.scope.client.name,
        minutes: 0,
        hours: 0,
        cents: 0n,
        unpriced: false,
        count: 0,
      };
      clients.set(entry.clientId, group);
    }
    group.minutes += entry.minutes;
    group.hours += entry.hours;
    group.count += 1;
    totals.minutes += entry.minutes;
    totals.hours += entry.hours;
    totals.count += 1;
    if (cents === null) {
      group.unpriced = true;
      totals.unpriced = true;
      continue;
    }
    group.cents += cents;
    totals.cents += cents;
  }
  const byClient = [...clients.values()].map((group) => ({
    clientId: group.clientId,
    clientName: group.clientName,
    minutes: group.minutes,
    hours: group.hours,
    amount: group.unpriced ? null : Number(group.cents) / 100,
    count: group.count,
  }));
  return {
    byClient,
    totals: {
      minutes: totals.minutes,
      hours: totals.hours,
      amount: totals.unpriced ? null : Number(totals.cents) / 100,
      count: totals.count,
    },
  };
}

/**
 * Run one validated query: the visible entries matching every filter, ordered
 * and projected with their scope. In unbilled mode only entries with an empty
 * invoice number are retained and only the confirmed ones feed the client
 * groups and totals, so drafts stay in the list without being counted as
 * invoiceable work.
 */
function queryEntries(
  snapshot: Snapshot,
  filters: NormalizedFilters,
  newestFirst: boolean,
): TimeEntryList {
  const ordered = [...visibleEntries(snapshot)]
    .filter((entry) => matchesFilters(entry, filters));
  ordered.sort(newestFirst ? compareNewestFirst : compareEntries);
  const projects = ordered.map((entry) => scopeEntry(snapshot, entry));
  if (!filters.unbilledOnly) {
    return { entries: projects, ...aggregate(projects) };
  }
  const entries = projects.filter((entry) => entry.invoiceNumber === "");
  const contributing = entries.filter((entry) => entry.state === "confirmed");
  return { entries, ...aggregate(contributing) };
}

/**
 * List the snapshot's time entries for the supplied filters.
 *
 * Every filter applies together: exact `clientId`, `engagementId` and
 * `projectId` where supplied and nonempty, inclusive `from`/`to` calendar
 * bounds, the closed `type` and `state`, and the boolean `unbilledOnly`.
 * Effectively archived entries are excluded through the shared archive test.
 * Entries come back freshly projected with their named `scope`, `hours` and
 * `amount`, ordered by ascending date and then ascending numeric time id, and
 * the client groups and overall totals cover the selected rows. With
 * `unbilledOnly: true` the retained entries carry an empty invoice number and
 * only the confirmed matches are aggregated.
 */
export function listTimeEntries(snapshot: Snapshot, filters: TimeEntryFilters = {}): TimeEntryList {
  return queryEntries(snapshot, normalizeFilters(filters), false);
}

/**
 * Every visible draft of the snapshot, whatever its date, newest date first
 * and then ascending numeric id, with draft client groups and totals. The
 * weekly calendar presents drafts separately from its days, so this list is
 * chosen across all dates rather than within the reference week.
 */
export function selectTimeDrafts(snapshot: Snapshot): TimeEntryList {
  return queryEntries(snapshot, normalizeFilters({ state: "draft" }), true);
}

/**
 * The confirmed unbilled billable entries across all dates, for invoice
 * selection and the weekly UI: hierarchy and date filters are honoured while
 * the type is fixed to `billable`, the state to `confirmed` and `unbilledOnly`
 * to true. The result is the shared list shape, so a caller reads both the
 * individual lines and the client totals from one selection.
 */
export function selectUnbilledBillable(
  snapshot: Snapshot,
  filters: TimeEntryFilters = {},
): TimeEntryList {
  const requested = normalizeFilters(filters);
  const fixed: NormalizedFilters = {
    clientId: requested.clientId,
    engagementId: requested.engagementId,
    projectId: requested.projectId,
    from: requested.from,
    to: requested.to,
    type: "billable",
    state: "confirmed",
    unbilledOnly: true,
  };
  return queryEntries(snapshot, fixed, false);
}

/** Format one UTC calendar day as `YYYY-MM-DD`, keeping literal years below 100. */
function dateKey(value: Date): string {
  const year = String(value.getUTCFullYear()).padStart(4, "0");
  const month = String(value.getUTCMonth() + 1).padStart(2, "0");
  const day = String(value.getUTCDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

/**
 * The seven calendar keys of the Monday-through-Sunday week holding the
 * reference day, computed with UTC calendar arithmetic from the parsed day
 * parts so the process timezone, daylight-saving transitions and the clock
 * never take part.
 */
function weekDates(today: string): readonly string[] {
  const [year, month, date] = today.split("-").map(Number);
  const monday = new Date(0);
  monday.setUTCHours(0, 0, 0, 0);
  monday.setUTCFullYear(year, month - 1, date);
  monday.setUTCDate(monday.getUTCDate() - ((monday.getUTCDay() + 6) % 7));
  const dates: string[] = [];
  for (let offset = 0; offset < 7; offset += 1) {
    const day = new Date(monday.getTime());
    day.setUTCDate(day.getUTCDate() + offset);
    dates.push(dateKey(day));
  }
  return dates;
}

/** The billed hours summed over one collection of projected entries. */
function sumHours(entries: readonly { readonly hours: number }[]): number {
  let total = 0;
  for (const entry of entries) total += entry.hours;
  return total;
}

/**
 * Select one reference week of confirmed time: seven ordered days from the
 * Monday of `today`'s week through its Sunday, each carrying its calendar key,
 * the confirmed entries worked that day in the shared entry order and their
 * summed billed hours, with empty days present at zero. Invoiced entries count
 * in their day, the total hours and the billable hours exactly as uninvoiced
 * ones do; drafts never enter a day. `targetHours` is the snapshot's
 * `weekly_target_hours`, or 25 when the snapshot carries no settings. The
 * cross-date draft list and the confirmed unbilled billable grouping come from
 * the two shared selectors, so the week, the Time page and invoice selection
 * agree on every line and every client total.
 */
export function selectTimeWeek(snapshot: Snapshot, today: string): TimeWeek {
  const reference = requireDate(today, "today");
  const dates = weekDates(reference);
  const buckets = new Map<string, TimeEntryView[]>();
  for (const date of dates) buckets.set(date, []);
  for (const entry of visibleEntries(snapshot)) {
    if (entry.state !== "confirmed") continue;
    const bucket = buckets.get(entry.date);
    if (bucket !== undefined) bucket.push(entry);
  }
  const days: TimeWeekDay[] = dates.map((date) => {
    const entries = [...(buckets.get(date) ?? [])].sort(compareEntries);
    const projected = entries.map((entry) => scopeEntry(snapshot, entry));
    return { date, entries: projected, hours: sumHours(projected) };
  });
  let billableHours = 0;
  for (const day of days) {
    for (const entry of day.entries) {
      if (entry.type === "billable") billableHours += entry.hours;
    }
  }
  return {
    days,
    totalHours: days.reduce((total, day) => total + day.hours, 0),
    billableHours,
    targetHours: snapshot.settings?.weekly_target_hours ?? DEFAULT_WEEKLY_TARGET_HOURS,
    drafts: selectTimeDrafts(snapshot),
    unbilled: selectUnbilledBillable(snapshot),
  };
}
