/**
 * The operations endpoint's Content-Type guard. The wire grammar is small and
 * closed: one field occurrence naming `application/json`, optionally followed
 * by one `charset=utf-8` parameter whose value is bare or enclosed by one
 * matching pair of double quotes. The media type, parameter name and charset
 * compare case-insensitively, and horizontal whitespace (space or tab) is
 * permitted around the type, the separator, the equals sign and the parameter
 * value. Any other occurrence — a missing header, a repeated field, a
 * comma-separated list, an unmatched quote, an extra parameter, a repeated
 * charset, a different charset or a trailing semicolon — is refused.
 */
const OPS_CONTENT_TYPE =
  /^[ \t]*application\/json[ \t]*(?:;[ \t]*charset[ \t]*=[ \t]*(?:utf-8|"utf-8")[ \t]*)?$/i;

/**
 * True only when the request carried exactly one Content-Type field occurrence
 * and that occurrence matches the complete operations media type grammar.
 * `values` are the individual occurrences of the field, so a duplicate
 * declaration is visible here even though the normalized header would fold it.
 */
export function acceptsOpsContentType(values: readonly string[]): boolean {
  if (values.length !== 1) return false;
  const [value] = values;
  if (value === undefined) return false;
  return OPS_CONTENT_TYPE.test(value);
}
