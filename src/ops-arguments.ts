/**
 * The dependency-free argument readers shared by the two operation handler
 * modules, `src/ops-writes.ts` and `src/ops-time.ts`: one own-property presence
 * test and one optional literal-string read.
 *
 * Both readers consume arguments the API's schema validation in `src/ops-api.ts`
 * has already accepted. Presence is the object's own property alone, so an
 * explicitly supplied blank string, a numeric zero and a boolean false are all
 * present while an inherited property is absent, and an object created without
 * a prototype stays readable because the check borrows
 * `Object.prototype.hasOwnProperty` rather than calling a method on the value.
 * This module imports nothing, validates nothing, trims nothing and coerces
 * nothing: placement resolution, blank-policy decisions, typed number and
 * boolean reads and record validation stay with their existing boundaries.
 */

/** True when the validated arguments supplied `key` at all, blank values included. */
export function hasArgument(args: Record<string, unknown>, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(args, key);
}

/** A supplied string argument, or undefined when the key was omitted. */
export function optionalString(args: Record<string, unknown>, key: string): string | undefined {
  return hasArgument(args, key) ? (args[key] as string) : undefined;
}
