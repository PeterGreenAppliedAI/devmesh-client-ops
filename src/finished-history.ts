/**
 * Finished-history grouping: the one pure place that decides which calendar
 * group a finished record belongs to.
 *
 * The caller supplies the finished records it already selected for its scope
 * and archive visibility, together with a reference calendar day. Each call
 * keeps its state local: a shallow copy of the records is sorted by descending
 * completion date and ascending id, then traversed once into insertion-ordered
 * groups, so the original array, the record references and every other field
 * are left untouched. Weeks are computed with UTC calendar arithmetic, never
 * the process timezone or the clock. The module does not filter statuses,
 * archives or scopes, count or format anything, or apply user preferences.
 */

/** One populated group of finished records under its display key. */
export interface FinishedGroup<T> {
  readonly key: string;
  readonly rows: readonly T[];
}

/** The minimal shape every grouped record carries. */
interface FinishedRecord {
  readonly id: string;
  readonly finishedOn?: string;
}

/** Compare two stored strings by ascending code units, independent of locale. */
function compareStrings(a: string, b: string): number {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

/** Split a stored `YYYY-MM-DD` day into its numeric calendar parts. */
function calendarParts(day: string): { year: number; month: number; date: number } {
  const [year, month, date] = day.split("-").map(Number);
  return { year, month, date };
}

/** UTC midnight of a calendar day, preserving literal years below 100. */
function utcMidnight(year: number, month: number, date: number): Date {
  const value = new Date(0);
  value.setUTCHours(0, 0, 0, 0);
  value.setUTCFullYear(year, month - 1, date);
  return value;
}

/** UTC midnight timestamp of a stored `YYYY-MM-DD` day. */
function dayTimestamp(day: string): number {
  const { year, month, date } = calendarParts(day);
  return utcMidnight(year, month, date).getTime();
}

/**
 * The two Monday boundaries of the reference week: the Monday of `today`'s
 * week and the Monday seven days before it, both as UTC midnight timestamps.
 */
function weekMondays(today: string): { thisMonday: number; lastMonday: number } {
  const { year, month, date } = calendarParts(today);
  const monday = utcMidnight(year, month, date);
  const offset = (monday.getUTCDay() + 6) % 7;
  monday.setUTCDate(monday.getUTCDate() - offset);
  const lastMonday = new Date(monday.getTime());
  lastMonday.setUTCDate(lastMonday.getUTCDate() - 7);
  return { thisMonday: monday.getTime(), lastMonday: lastMonday.getTime() };
}

/** The group key of one record: week, calendar month or the undated `earlier`. */
function groupKey(record: FinishedRecord, thisMonday: number, lastMonday: number): string {
  if (record.finishedOn === undefined) return "earlier";
  const when = dayTimestamp(record.finishedOn);
  if (when >= thisMonday) return "this-week";
  if (when >= lastMonday) return "last-week";
  return record.finishedOn.slice(0, 7);
}

/**
 * Group finished records by calendar week, calendar month and missing date.
 *
 * Dates on or after the reference week's Monday — including future dates — go
 * into `this-week`, dates from the previous Monday through the previous Sunday
 * into `last-week`, remaining dated records into their own `YYYY-MM` month and
 * undated records into `earlier`. Rows are ordered by descending finished date
 * and, for equal or absent dates, by ascending id, so traversing the sorted
 * copy establishes the group order: `this-week`, `last-week`, descending month
 * keys, then `earlier`, with populated groups only. The result preserves the
 * input array and returns the original record references.
 */
export function groupFinished<T extends FinishedRecord>(
  records: readonly T[],
  today: string,
): readonly FinishedGroup<T>[] {
  const { thisMonday, lastMonday } = weekMondays(today);
  const ordered = [...records].sort(
    (a, b) =>
      compareStrings(b.finishedOn ?? "", a.finishedOn ?? "") || compareStrings(a.id, b.id),
  );
  const groups = new Map<string, T[]>();
  for (const record of ordered) {
    const key = groupKey(record, thisMonday, lastMonday);
    const rows = groups.get(key);
    if (rows === undefined) groups.set(key, [record]);
    else rows.push(record);
  }
  return [...groups].map(([key, rows]) => ({ key, rows }));
}
