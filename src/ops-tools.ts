/**
 * The data-only operation catalogue for the loopback JSON endpoint. It names
 * each operation, describes it and declares the JSON Schema object its
 * arguments must satisfy: explicit properties, required keys and
 * `additionalProperties: false`.
 *
 * This module holds no handler and reaches no store, so the transport module
 * validates request shape against the same table it dispatches from, and the
 * handler that runs an operation is named explicitly elsewhere. A future
 * operation extends this array and that explicit dispatch together.
 */

/** One declared argument property of an operation's input schema. */
export interface OpsOperationProperty {
  readonly type: "string" | "number" | "boolean";
  readonly description: string;
}

/** One catalogue entry: a name, a description and its object input schema. */
export interface OpsOperation {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: {
    readonly type: "object";
    readonly properties: Readonly<Record<string, OpsOperationProperty>>;
    readonly required: readonly string[];
    readonly additionalProperties: false;
  };
}

/**
 * The closed catalogue, in declaration order. Entries are looked up by exact
 * name with a linear scan, so no inherited object property can ever be taken
 * for an operation.
 */
export const OPS_OPERATIONS: readonly OpsOperation[] = Object.freeze([
  {
    name: "list_clients",
    description: "List the active clients of the workspace in stored order.",
    inputSchema: {
      type: "object",
      properties: {},
      required: [],
      additionalProperties: false,
    },
  },
]);

/**
 * Find one catalogue entry by its exact name, or undefined when the catalogue
 * declares no operation of that name. The lookup compares strings only, so
 * names such as `constructor` or `__proto__` match nothing.
 */
export function findOperation(name: string): OpsOperation | undefined {
  return OPS_OPERATIONS.find((entry) => entry.name === name);
}

/** The declared JSON type names a schema property accepts. */
export function isDeclaredScalar(value: unknown, type: OpsOperationProperty["type"]): boolean {
  if (type === "string") return typeof value === "string";
  if (type === "number") return typeof value === "number" && Number.isFinite(value);
  return typeof value === "boolean";
}
