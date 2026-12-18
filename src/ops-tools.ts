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
  /**
   * A string argument whose empty value is meaningful: a search query or a
   * filter where the empty string means "unrestricted", so no blank check runs
   * on it. Every other string argument is still refused when blank.
   */
  readonly allowBlank?: boolean;
  /** The exact permitted values of a closed-choice string argument. */
  readonly choices?: readonly string[];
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

/** The three orderings `list_open_tasks` offers; date is the default when omitted. */
const TASK_SORT_CHOICES: readonly string[] = Object.freeze(["date", "title", "client"]);

/**
 * The four optional hierarchy filters shared by both task operations: each is
 * an exact stored value, and a missing or empty string leaves that dimension
 * unrestricted. A whitespace-only value is an exact nonempty value.
 */
const TASK_FILTER_PROPERTIES: Readonly<Record<string, OpsOperationProperty>> = Object.freeze({
  owner: {
    type: "string",
    description:
      "Optional exact stored owner name; omit or pass an empty string for every owner. An unknown value matches nothing.",
    allowBlank: true,
  },
  clientId: {
    type: "string",
    description:
      "Optional exact stored client id; omit or pass an empty string for every client. An unknown value matches nothing.",
    allowBlank: true,
  },
  engagementId: {
    type: "string",
    description:
      "Optional exact stored engagement id; omit or pass an empty string for every engagement. An unknown value matches nothing.",
    allowBlank: true,
  },
  projectId: {
    type: "string",
    description:
      "Optional exact stored project id; omit or pass an empty string for every project. A supplied project id excludes work with no project, and an unknown value matches nothing.",
    allowBlank: true,
  },
});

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
  {
    name: "search_records",
    description:
      "Search the active workspace records for one query and return the six record groups clients, engagements, projects, tasks, items and meetings, each with its exact match total and at most the 20 best hits. A hit carries the stored id, the stored title or name and its named scope (client, engagement and project, each null when inapplicable). Matching is literal, case-insensitive and whitespace-normalised: a record's primary name or title is matched first and its secondary fields after, with enum values matched in their stored and underscore-free spellings and dates in their stored YYYY-MM-DD spelling. Records archived directly or through an archived ancestor are excluded, transcripts are not searched and no passages group is returned. A blank query returns six empty groups.",
    inputSchema: {
      type: "object",
      properties: {
        query: {
          type: "string",
          description:
            "The word or phrase to search for, matched literally and case-insensitively with whitespace normalised. A blank query returns six empty groups.",
          allowBlank: true,
        },
      },
      required: ["query"],
      additionalProperties: false,
    },
  },
  {
    name: "list_open_tasks",
    description:
      "List the workspace's unfinished tasks — those whose stored status is open, in_progress or waiting; done tasks are excluded — as full task records with their current named scope. The default ordering is date: earliest due date first, undated tasks last and ties by ascending stored id; title orders by title then id and client by the client's stored name, then title then id. Supplied owner, clientId, engagementId and projectId filters match stored values exactly and apply together, with a missing or empty string leaving that dimension unrestricted and an unknown value matching nothing. Archived tasks and tasks under archived ancestors are excluded, undated and later-dated tasks are kept and the list is never capped.",
    inputSchema: {
      type: "object",
      properties: {
        ...TASK_FILTER_PROPERTIES,
        sort: {
          type: "string",
          description:
            "Optional ordering: date (earliest due date first, undated last, ties by ascending id), title (title then id) or client (client name, then title, then id). Omit for date ordering; any other value is refused.",
          choices: TASK_SORT_CHOICES,
        },
      },
      required: [],
      additionalProperties: false,
    },
  },
  {
    name: "list_due_tasks",
    description:
      "List the workspace's unfinished tasks needing attention on the server's local today: overdue holds every unfinished task due before today and dueSoon every unfinished task due from today through seven calendar days ahead inclusive, beside today as a YYYY-MM-DD local calendar date. Only open, in_progress and waiting tasks with a real due date qualify; done, undated and effectively archived tasks are excluded, and each group keeps due-date-then-id order with full task records and their current named scope. Supplied owner, clientId, engagementId and projectId filters match stored values exactly and apply together, with a missing or empty string leaving that dimension unrestricted and an unknown value matching nothing.",
    inputSchema: {
      type: "object",
      properties: {
        ...TASK_FILTER_PROPERTIES,
      },
      required: [],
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
