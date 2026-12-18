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

/** The catalogue entries, typed so each nested object literal is checked against the entry shape. */
const OPERATIONS: readonly OpsOperation[] = [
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
  {
    name: "get_client",
    description:
      "Get one client's stored profile with its visible engagements and their projects. Supply the client id from list_clients.",
    inputSchema: {
      type: "object",
      properties: {
        clientId: { type: "string", description: "The stored client id, as list_clients returns it." },
      },
      required: ["clientId"],
      additionalProperties: false,
    },
  },
  {
    name: "get_engagement",
    description:
      "Get one engagement's stored profile with its visible projects and its tasks, work items and meetings. Supply the engagement id from get_client.",
    inputSchema: {
      type: "object",
      properties: {
        engagementId: {
          type: "string",
          description: "The stored engagement id, as get_client returns it.",
        },
      },
      required: ["engagementId"],
      additionalProperties: false,
    },
  },
  {
    name: "get_project",
    description:
      "Get one project's stored profile with its tasks, work items and meetings. Supply the project id from get_client.",
    inputSchema: {
      type: "object",
      properties: {
        projectId: { type: "string", description: "The stored project id, as get_client returns it." },
      },
      required: ["projectId"],
      additionalProperties: false,
    },
  },
  {
    name: "get_meeting",
    description:
      "Get one meeting's stored title, date and notes with its named scope. Supply the meeting id from get_engagement or get_project.",
    inputSchema: {
      type: "object",
      properties: {
        meetingId: {
          type: "string",
          description: "The stored meeting id, as get_engagement or get_project returns it.",
        },
      },
      required: ["meetingId"],
      additionalProperties: false,
    },
  },
];

/**
 * The closed catalogue, in declaration order. Entries are looked up by exact
 * name with a linear scan, so no inherited object property can ever be taken
 * for an operation.
 */
export const OPS_OPERATIONS: readonly OpsOperation[] = Object.freeze(OPERATIONS);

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
