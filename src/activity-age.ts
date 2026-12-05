/**
 * Relative activity time: how long ago (or how far ahead) a stored activity
 * instant sits from the one request clock the page is rendered against.
 *
 * This is a presentation rule for activity instants only. It works on absolute
 * millisecond differences, so the local calendar day, a time zone or a
 * daylight-saving change never shifts the wording, and it floors to completed
 * units. Calendar-day handling for tasks stays where it was, on `YYYY-MM-DD`
 * strings.
 */

/** One minute in milliseconds. */
const MINUTE = 60_000;
/** One hour in milliseconds. */
const HOUR = 3_600_000;
/** One day in milliseconds. */
const DAY = 86_400_000;

/**
 * The relative wording of `at` against `now`: `just now` under a minute in
 * either direction, then `N min`, `N hr` and `N day`/`N days` with the count
 * floored to completed units, read as `N unit ago` for a past instant and
 * `in N unit` for a future one. The supplied clock is never modified.
 */
export function activityAge(at: string, now: Date): string {
  const elapsed = Date.parse(at) - now.getTime();
  const magnitude = Math.abs(elapsed);
  if (magnitude < MINUTE) return "just now";
  if (magnitude < HOUR) {
    return elapsed < 0
      ? `${Math.floor(magnitude / MINUTE)} min ago`
      : `in ${Math.floor(magnitude / MINUTE)} min`;
  }
  if (magnitude < DAY) {
    return elapsed < 0
      ? `${Math.floor(magnitude / HOUR)} hr ago`
      : `in ${Math.floor(magnitude / HOUR)} hr`;
  }
  const days = Math.floor(magnitude / DAY);
  const word = days === 1 ? "day" : "days";
  return elapsed < 0 ? `${days} ${word} ago` : `in ${days} ${word}`;
}
