/**
 * Resolve the hourly rate one time entry inherits when it carries no explicit
 * override. The pure helper takes the engagement's optional dollar rate and the
 * owning client's optional dollar rate — both already validated by the record
 * parsers — and selects the engagement amount first, then the client amount,
 * then no rate at all. Presence decides precedence, so an engagement zero wins
 * over a client rate and an explicit zero is returned exactly as supplied.
 *
 * The returned `source` names which record supplied the number (or `null` when
 * neither carries one) for callers that want to explain the choice; the store
 * stores only the resolved amount in its existing source-specific billing
 * field. This module has no dependencies and neither reads the disk nor the
 * clock.
 */
export interface ResolvedHourlyRate {
  /** The inherited dollar rate, or `null` when neither record carries one. */
  readonly rate: number | null;
  /** Which record supplied the amount, or `null` when none did. */
  readonly source: "engagement" | "client" | null;
}

/**
 * Select the hourly rate a time entry inherits: an engagement amount takes
 * precedence, then a client amount, then an unpriced `{ rate: null, source:
 * null }`. Presence determines precedence, including equal amounts and zero,
 * and the exact supplied number is returned.
 */
export function resolveHourlyRate(
  engagementRate: number | undefined,
  clientRate: number | undefined,
): ResolvedHourlyRate {
  if (engagementRate !== undefined) return { rate: engagementRate, source: "engagement" };
  if (clientRate !== undefined) return { rate: clientRate, source: "client" };
  return { rate: null, source: null };
}
