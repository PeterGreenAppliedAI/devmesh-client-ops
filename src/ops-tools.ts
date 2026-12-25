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

import { ITEM_KINDS, ITEM_STATES, TASK_PRIORITIES, TASK_STATUSES } from "./model.ts";
import { TIME_ENTRY_KINDS, TIME_ENTRY_STATES, TIME_ENTRY_TYPES } from "./time-entries.ts";
import { MAX_HOURLY_RATE, MAX_WORKED_MINUTES } from "./time-limits.ts";
import { TIMER_KINDS } from "./timer.ts";

/** One declared scalar argument property of an operation's input schema. */
export interface OpsScalarProperty {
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

/**
 * The one array argument shape the catalogue declares: a nonempty list of
 * distinct nonblank strings. `items` is mandatory, so a later array of another
 * member type has to say so explicitly and no scalar property carries it.
 */
export interface OpsArrayProperty {
  readonly type: "array";
  readonly description: string;
  readonly items: { readonly type: "string" };
}

/** One declared argument property of an operation's input schema. */
export type OpsOperationProperty = OpsScalarProperty | OpsArrayProperty;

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

/**
 * The three optional placement arguments the three work-create operations share
 * (create_task, create_work_item, create_meeting). The hierarchy creates do not
 * use placement inference: each names its own single direct parent instead. The
 * catalogue describes the scope choice in words because the MCP bridge
 * advertises only each property's type and description, never its choices.
 */
const PLACEMENT_PROPERTIES: Readonly<Record<string, OpsOperationProperty>> = Object.freeze({
  clientId: {
    type: "string",
    description:
      "Optional stored client id. Supplying clientId on its own resolves to that client's sole effectively visible engagement and is refused naming the choices when the client has several, so supply engagementId whenever more than one is visible. A supplied clientId must agree with the stored chain of a supplied engagementId or projectId.",
  },
  engagementId: {
    type: "string",
    description:
      "Optional stored engagement id. Its owning client is resolved from the store, so clientId may be omitted; a supplied clientId must name that same client. Omit projectId to keep the record under the engagement with no project.",
  },
  projectId: {
    type: "string",
    description:
      "Optional stored project id. The project resolves its engagement and client from the store, and a supplied engagementId or clientId must match that stored chain. Omit it, or pass the empty string, to place the record under the engagement with no project.",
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
      "Get one client's stored profile with its visible engagements and their projects. Supply the id from list_clients. The client carries its own stored hourlyRate in dollars, a number including zero or null when the client has no stored price, and each visible engagement carries three pricing fields: hourlyRate is that engagement's own stored dollar amount, a number including zero or null when it has none; applicableRate is the dollar amount a new entry under that engagement would take; and rateSource names which record supplied applicableRate. An engagement's own stored rate takes precedence, including an explicit zero and a rate equal to the client's, and it reports rateSource \"engagement\"; with no own rate the owning client's stored rate applies and rateSource is \"client\"; when neither record carries a stored rate the applicable rate and the source are both null. The engagement's own hourlyRate stays distinct from the inherited applicableRate, so an unpriced engagement under a priced client reads hourlyRate null with applicableRate equal to the client's rate and rateSource \"client\".",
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
      "Get one engagement's stored profile with its visible projects and its tasks, work items and meetings. Supply the id from get_client. The engagement carries three pricing fields in dollars: hourlyRate is its own stored dollar amount, a number including zero or null when it has no stored price; applicableRate is the amount a new entry under it would take; and rateSource names which record supplied applicableRate. The engagement's own stored rate takes precedence, including an explicit zero and a rate equal to its owning client's, and it reports rateSource \"engagement\"; with no own rate the owning client's stored rate applies and rateSource is \"client\"; when neither carries a stored rate the applicable rate and the source are both null. The stored hourlyRate and the derived applicableRate are reported separately, so an unpriced engagement under a priced client reads hourlyRate null with applicableRate equal to the client's rate and rateSource \"client\".",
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
  {
    name: "add_task_note",
    description:
      "Append one dated note to a visible task's log and return { taskId, note } with the committed note's stored text and server-owned timestamp. Supply the exact stored taskId from list_open_tasks, get_engagement, get_project or create_task, and text as plain text: the string is kept literally, so surrounding whitespace and line breaks are stored unchanged, and a blank text is refused with Argument text must not be blank. The timestamp is owned by the server — it is the commit instant in canonical UTC and a caller-supplied at is refused as an unknown argument. The note is prepended to the task's log, so list_task_notes returns newest first; the task's title, status and placement stay as stored, and each addition records one edit activity event. A missing or effectively archived task, including one hidden by an archived client, engagement or project, answers 404 with Unknown task <taskId>. Visible done tasks remain eligible and note editing or deletion is not offered.",
    inputSchema: {
      type: "object",
      properties: {
        taskId: {
          type: "string",
          description: "The exact stored task id, as list_open_tasks, get_engagement, get_project or create_task returns it; it must be nonblank.",
        },
        text: {
          type: "string",
          description:
            "The note's plain text, stored exactly as supplied with surrounding whitespace and line breaks kept; it must be nonblank.",
        },
      },
      required: ["taskId", "text"],
      additionalProperties: false,
    },
  },
  {
    name: "list_task_notes",
    description:
      "Read one visible task's complete dated log and return { taskId, notes } with each stored note as { text, at } in stored order, newest first, and an empty notes array for a task with no recorded notes. Supply the exact stored taskId from list_open_tasks, get_engagement, get_project or create_task. Each at is the server-owned canonical UTC instant the note was added and no timestamp is accepted as an argument. A missing or effectively archived task, including one hidden by an archived client, engagement or project, answers 404 with Unknown task <taskId>. Visible done tasks remain eligible. Reading takes no queue turn, writes nothing and leaves the workspace bytes, activity journal and tasks untouched.",
    inputSchema: {
      type: "object",
      properties: {
        taskId: {
          type: "string",
          description: "The exact stored task id, as list_open_tasks, get_engagement, get_project or create_task returns it; it must be nonblank.",
        },
      },
      required: ["taskId"],
      additionalProperties: false,
    },
  },
  {
    name: "set_task_status",
    description:
      "Change one visible task's status and return { task } with the committed record, its stored links and its named scope. Supply the exact stored taskId from list_open_tasks, search_records, get_engagement, get_project or create_task, and status: open, in_progress (shown as In progress), waiting or done. Every move between those four values is accepted, including reopening a done task; the task's title, placement, priority, owner, due date and context stay as stored. A missing or effectively archived task answers 404 with Unknown task <taskId>. A request may carry only taskId and status, so no other edit — title, owner, context, parent IDs, archival or clearProject — can ride along. An invalid status answers 400 with Choose a valid status, matching the record form.",
    inputSchema: {
      type: "object",
      properties: {
        taskId: {
          type: "string",
          description: "The exact stored task id, as the lookups and list_open_tasks return it; it must be nonblank.",
        },
        status: {
          type: "string",
          description:
            "The task's new status: open, in_progress, waiting or done. in_progress is shown as In progress. Any other value is refused by the store with Choose a valid status.",
          allowBlank: true,
        },
      },
      required: ["taskId", "status"],
      additionalProperties: false,
    },
  },
  {
    name: "patch_task",
    description:
      `Edit one visible task's permitted fields in a single partial update and return { task, changes }: the saved task record with its stored links and named scope, beside a change map holding only the fields that actually differ, each as { old, new } with null for an absent value and an empty {} when a supplied value already matched. Supply the exact stored taskId from list_open_tasks, get_engagement, get_project or create_task, and at least one of the seven editable properties title, status, priority, owner, dueDate, context and projectId; a request with taskId alone is refused with Supply at least one field to change. Omitted properties keep their stored values; there is no need to resend fields the user did not ask to change, but read the task first with list_open_tasks for unfinished tasks, get_engagement for visible tasks in the engagement or get_project for visible tasks linked to the project, since those task results include the task with its current context, and always include the full text the user wants kept whenever you supply context or an empty value would erase it, because a supplied context replaces the complete stored context rather than appending to it. Supplied text is stored literally, so surrounding whitespace and line breaks are kept: an empty owner or context clears that text, a blank dueDate removes the optional date, and a nonblank dueDate must be a real YYYY-MM-DD calendar day. status is one of ${TASK_STATUSES.join(", ")} (in_progress is shown as In progress) and priority is one of ${TASK_PRIORITIES.join(", ")}; any other value is refused with Choose a valid status or Choose a valid priority, a blank title with Title is required and an impossible or malformed date with Enter a valid date for due date. projectId selects the task's project within its stored engagement: omit it to leave the link untouched, pass the empty string to clear the link back to no project, or pass an existing visible project id of the task's own engaged hierarchy — a missing or effectively archived project answers No project with id "<projectId>" and another engagement's project is refused naming both ids. The task's client and engagement are immutable, so clientId, engagementId, clearProject, finishedOn, notes, archived and every other undeclared property are refused as unknown arguments. A missing or effectively archived task, including one hidden by an archived client, engagement or project, answers 404 with Unknown task <taskId>. Moving status into done stamps the server-owned completion date finishedOn with the commit's local calendar day and reports it in changes; leaving done removes it, and a same-value submission returns changes: {} and records no activity. The task's dated note log stays separate: this operation never edits or deletes notes, so use list_task_notes and add_task_note for them, and supply context only when the note text is not what the user asked to change. A refused edit leaves the snapshot, the committed document and the activity journal unchanged.`,
    inputSchema: {
      type: "object",
      properties: {
        taskId: {
          type: "string",
          description:
            "The exact stored task id, as list_open_tasks, get_engagement, get_project, create_task or search_records returns it; it must be nonblank.",
        },
        title: {
          type: "string",
          description:
            "Optional new title, stored literally with surrounding whitespace kept; a blank title is refused with Title is required. Omit to keep the stored title.",
          allowBlank: true,
        },
        status: {
          type: "string",
          description:
            `Optional new status: ${TASK_STATUSES.join(", ")} (in_progress is shown as In progress). Omit to keep the stored status; any other value is refused with Choose a valid status.`,
          allowBlank: true,
        },
        priority: {
          type: "string",
          description:
            `Optional new priority: ${TASK_PRIORITIES.join(", ")}. Omit to keep the stored priority; any other value is refused with Choose a valid priority.`,
          allowBlank: true,
        },
        owner: {
          type: "string",
          description:
            "Optional new owner, stored literally; pass the empty string to clear the owner. Omit to keep the stored owner.",
          allowBlank: true,
        },
        dueDate: {
          type: "string",
          description:
            "Optional new due date as a real YYYY-MM-DD calendar day; pass the empty string to remove the due date. Omit to keep the stored date; a malformed or impossible day is refused with Enter a valid date for due date.",
          allowBlank: true,
        },
        context: {
          type: "string",
          description:
            "Optional complete replacement for the task's stored context, kept literally with surrounding whitespace and line breaks; pass the empty string to clear it. Read the task first and resend the existing text you want kept, because a supplied context replaces the whole stored value. Omit to keep the stored context.",
          allowBlank: true,
        },
        projectId: {
          type: "string",
          description:
            "Optional project link within the task's stored engagement: omit to leave the link as stored, pass the empty string to clear it back to no project, or pass an existing visible project id of that engagement. A missing or hidden project answers No project with id \"<projectId>\" and another engagement's project is refused naming both ids.",
          allowBlank: true,
        },
      },
      required: ["taskId"],
      additionalProperties: false,
    },
  },
  {
    name: "patch_work_item",
    description:
      `Edit one visible work item's permitted fields in a single partial update and return { item, changes }: the saved work item record with its stored links and named scope, beside a change map holding only the fields that actually differ, each as { old, new } with null for an absent value. Supply the exact stored itemId from get_engagement, get_project or create_work_item and at least one of the five editable properties title, kind, state, context and projectId; a request carrying itemId alone is refused with Supply at least one field to change. Omitted properties keep their stored values, and there is no need to resend fields the user did not ask to change — but read the work item first with get_engagement or get_project to see the current context and always resend the full text the user wants kept whenever you supply context, because a supplied context replaces the complete stored context rather than appending to it; pass the empty string to clear it. Supplied text is stored literally, so surrounding whitespace and line breaks are kept. kind is one of ${ITEM_KINDS.join(", ")} and state is one of ${ITEM_STATES.join(", ")}; any other kind is refused with Choose a valid kind, any other state with Choose a valid state and a blank title with Title is required. projectId selects the work item's project within its stored engagement: omit it to leave the link untouched, pass the empty string to clear the link back to no project, or pass an existing visible project id of the item's own engagement — a missing or effectively archived project answers No project with id "<projectId>" and another engagement's project is refused naming both ids. The item's client and engagement links are immutable, so parent links, clearProject, finishedOn, archived, transcript text and every other undeclared property are refused as unknown arguments. A missing or effectively archived work item, including one hidden by an archived client, engagement or project, answers 404 with Unknown work item <itemId>. Closing an item stamps the server-owned completion date finishedOn with the commit's local calendar day and reports it in changes; reopening removes it, a title-only edit keeps an existing completion date, and a same-value submission returns changes: {} and records no activity. The supplied text is the whole field, so preserve the text the user did not ask to change. A refused edit leaves the snapshot, the committed document and the activity journal unchanged.`,
    inputSchema: {
      type: "object",
      properties: {
        itemId: {
          type: "string",
          description:
            "The exact stored work item id, as get_engagement, get_project or create_work_item returns it; it must be nonblank.",
        },
        title: {
          type: "string",
          description:
            "Optional new title, stored literally with surrounding whitespace kept; a blank title is refused with Title is required. Omit to keep the stored title.",
          allowBlank: true,
        },
        kind: {
          type: "string",
          description:
            `Optional new kind: ${ITEM_KINDS.join(", ")}. Omit to keep the stored kind; any other value is refused with Choose a valid kind.`,
          allowBlank: true,
        },
        state: {
          type: "string",
          description:
            `Optional new state: ${ITEM_STATES.join(", ")}. Omit to keep the stored state; any other value is refused with Choose a valid state.`,
          allowBlank: true,
        },
        context: {
          type: "string",
          description:
            "Optional complete replacement for the work item's stored context, kept literally with surrounding whitespace and line breaks; pass the empty string to clear it. Read the item first with get_engagement or get_project and resend the existing text you want kept, because a supplied context replaces the whole stored value. Omit to keep the stored context.",
          allowBlank: true,
        },
        projectId: {
          type: "string",
          description:
            "Optional project link within the work item's stored engagement: omit to leave the link as stored, pass the empty string to clear it back to no project, or pass an existing visible project id of that engagement. A missing or hidden project answers No project with id \"<projectId>\" and another engagement's project is refused naming both ids.",
          allowBlank: true,
        },
      },
      required: ["itemId"],
      additionalProperties: false,
    },
  },
  {
    name: "patch_meeting",
    description:
      `Edit one visible meeting's permitted fields in a single partial update and return { meeting, changes }: the saved meeting record with its stored links and named scope, beside a change map holding only the fields that actually differ, each as { old, new } with null for an absent value. Supply the exact stored meetingId from get_engagement, get_project or get_meeting and at least one of the four editable properties title, date, notes and projectId; a request carrying meetingId alone is refused with Supply at least one field to change. Omitted properties keep their stored values; read the meeting first with get_meeting to see the current notes and always resend the full text the user wants kept whenever you supply notes, because a supplied notes value replaces the complete stored notes rather than appending to it — pass the empty string to clear the notes altogether. Supplied text is stored literally, so surrounding whitespace and line breaks are kept. date is a required stored calendar day in YYYY-MM-DD form and cannot be cleared: a malformed or impossible date such as 2026-02-30 is refused with Enter a valid date for date, and a blank title with Title is required. projectId selects the meeting's project within its stored engagement: omit it to leave the link untouched, pass the empty string to clear the link back to no project, or pass an existing visible project id of the meeting's own engagement — a missing or effectively archived project answers No project with id "<projectId>" and another engagement's project is refused naming both ids. Meeting notes and attached transcripts remain distinct: this operation rewrites only the meeting's stored notes text and never the transcript sources, so use attach_transcript for transcript text. The meeting's client and engagement links are immutable, so parent links, clearProject, archived and every other undeclared property are refused as unknown arguments. A missing or effectively archived meeting, including one hidden by an archived client, engagement or project, answers 404 with Unknown meeting <meetingId>. A same-value submission returns changes: {} and records no activity, and a refused edit leaves the snapshot, the committed document, the attached transcripts and the activity journal unchanged.`,
    inputSchema: {
      type: "object",
      properties: {
        meetingId: {
          type: "string",
          description:
            "The exact stored meeting id, as get_engagement, get_project or get_meeting returns it; it must be nonblank.",
        },
        title: {
          type: "string",
          description:
            "Optional new title, stored literally with surrounding whitespace kept; a blank title is refused with Title is required. Omit to keep the stored title.",
          allowBlank: true,
        },
        date: {
          type: "string",
          description:
            "Optional new meeting date as a real YYYY-MM-DD calendar day; it cannot be cleared, and a blank, malformed or impossible day is refused with Enter a valid date for date. Omit to keep the stored date.",
          allowBlank: true,
        },
        notes: {
          type: "string",
          description:
            "Optional complete replacement for the meeting's stored notes, kept literally with surrounding whitespace and line breaks; pass the empty string to clear them. Read the meeting first with get_meeting and resend the existing text you want kept, because a supplied notes value replaces the whole stored notes. Transcript text is separate and is not edited here. Omit to keep the stored notes.",
          allowBlank: true,
        },
        projectId: {
          type: "string",
          description:
            "Optional project link within the meeting's stored engagement: omit to leave the link as stored, pass the empty string to clear it back to no project, or pass an existing visible project id of that engagement. A missing or hidden project answers No project with id \"<projectId>\" and another engagement's project is refused naming both ids.",
          allowBlank: true,
        },
      },
      required: ["meetingId"],
      additionalProperties: false,
    },
  },
  {
    name: "set_client_rate",
    description:
      `Set, change or clear one visible client's own hourly rate in dollars and return { client, changes }: the saved client detail with its stored profile, its own hourlyRate (a number including zero, or null when unset) and its named scope, beside a change map holding only the field that actually differs as { old, new } with null for an unset price, so a repeated price or clearing an already unset rate returns changes: {}. Supply the exact stored clientId from list_clients, get_client or search_records and exactly one of hourlyRate — a numeric dollar amount with at most two decimals, where an explicit 0 records unpaid work — or clearRate: true, which removes the client's own stored price and leaves it unpriced so engagements without their own rate inherit nothing. A request carrying clientId alone is refused with Supply at least one field to change, and supplying both hourlyRate and clearRate or clearRate: false is refused with Supply either hourlyRate or clearRate: true. A supplied price must follow the workspace Time settings: it must fall within the configured lowest and highest hourly rates inclusively (defaults $0.00 and $${MAX_HOURLY_RATE}.00), explicit zero is permitted below a positive minimum, and the absolute ceiling is $${MAX_HOURLY_RATE}.00; a value outside that range is refused with Enter an hourly rate from $<low> to $<high>, or $0.00 for unpaid work., while an unchanged historical own price is still accepted. A negative or sub-cent price is refused with Hourly rate ($) must be a nonnegative dollar amount with at most two decimal places. String prices and JSON null are invalid arguments. Names, profile text, objectives, rounding rules, archival and parent links cannot be changed here and any other property is refused as an unknown argument. Only future entries use the new terms: previously recorded time entries keep their recorded rates, hours, amounts, invoice numbers and sources untouched. A missing or effectively archived client answers 404 with Unknown client <clientId>. A refused request leaves the committed document, the activity journal and the ledger unchanged.`,
    inputSchema: {
      type: "object",
      properties: {
        clientId: {
          type: "string",
          description:
            "The exact stored client id, as list_clients or get_client returns it; it must be nonblank.",
        },
        hourlyRate: {
          type: "number",
          description: `Optional new own hourly rate in dollars with at most two decimals; zero is kept for unpaid work and an explicit price must fall within the workspace's configured hourly-rate bounds when supplied, never above the absolute $${MAX_HOURLY_RATE}.00 ceiling. Omit it, or use clearRate: true, to leave the stored price alone or remove it; supplying both is refused.`,
        },
        clearRate: {
          type: "boolean",
          description:
            "Optional clear command: true alone removes the client's own stored hourly rate, leaving the client unpriced, and reports { old, new } with new null. Supplying it beside hourlyRate, or as false, is refused with Supply either hourlyRate or clearRate: true.",
        },
      },
      required: ["clientId"],
      additionalProperties: false,
    },
  },
  {
    name: "set_engagement_rate",
    description:
      `Set, change or clear one visible engagement's own hourly rate in dollars and return { engagement, changes }: the saved engagement detail with its own hourlyRate (a number including zero, or null when unset), its applicableRate and rateSource (engagement when its own price applies, otherwise client when it falls back to the owning client's price, otherwise null and unpriced), its rounding rule and its named scope, beside a change map holding only hourlyRate as { old, new } with null for an unset price, so a repeated price or clearing an already unset override returns changes: {} and a derived fallback never becomes a change key. Supply the exact stored engagementId from get_client, get_engagement, get_project, list_open_tasks, search_records or create_engagement and exactly one of hourlyRate — a numeric dollar amount with at most two decimals, where an explicit 0 keeps a zero override — or clearRate: true, which removes the engagement's override so new entries fall back to the owning client's rate, or stay unpriced when the client has none. A request carrying engagementId alone is refused with Supply at least one field to change, and supplying both hourlyRate and clearRate or clearRate: false is refused with Supply either hourlyRate or clearRate: true. A supplied price must follow the workspace Time settings: it must fall within the configured lowest and highest hourly rates inclusively (defaults $0.00 and $${MAX_HOURLY_RATE}.00), explicit zero is permitted below a positive minimum, and the absolute ceiling is $${MAX_HOURLY_RATE}.00; a value outside that range is refused with Enter an hourly rate from $<low> to $<high>, or $0.00 for unpaid work., while an unchanged historical own price is still accepted. A negative or sub-cent price is refused with Hourly rate ($, optional) must be a nonnegative dollar amount with at most two decimal places. String prices and JSON null are invalid arguments. Names, objectives, status, rounding rules, archival and parent links cannot be changed here and any other property is refused as an unknown argument. Only future entries use the new terms: previously recorded time entries keep their recorded rates, hours, amounts, invoice numbers and sources untouched, and an engagement hidden by its own archive flag or by an archived client answers 404 with Unknown engagement <engagementId>. A refused request leaves the committed document, the activity journal and the ledger unchanged.`,
    inputSchema: {
      type: "object",
      properties: {
        engagementId: {
          type: "string",
          description:
            "The exact stored engagement id, as get_engagement or get_client returns it; it must be nonblank.",
        },
        hourlyRate: {
          type: "number",
          description: `Optional new own hourly rate in dollars with at most two decimals overriding the client's rate for future entries; zero is kept for unpaid work and an explicit price must fall within the workspace's configured hourly-rate bounds when supplied, never above the absolute $${MAX_HOURLY_RATE}.00 ceiling. Omit it, or use clearRate: true, to leave the stored override alone or remove it; supplying both is refused.`,
        },
        clearRate: {
          type: "boolean",
          description:
            "Optional clear command: true alone removes the engagement's own rate override, so future entries inherit the owning client's rate or stay unpriced, and reports { old, new } with new null. Supplying it beside hourlyRate, or as false, is refused with Supply either hourlyRate or clearRate: true.",
        },
      },
      required: ["engagementId"],
      additionalProperties: false,
    },
  },
  {
    name: "set_work_item_state",
    description:
      "Change one visible work item's state and return { item } with the committed record, its stored links and its named scope. Supply the exact stored itemId from the lookups, search_records or create_work_item, and state: open or closed. Both moves are accepted, including reopening a closed item; the item's title, kind, placement and context stay as stored. A missing or effectively archived item answers 404 with Unknown work item <itemId>. A request may carry only itemId and state, so no other edit can ride along. An invalid state answers 400 with Choose a valid state, matching the record form.",
    inputSchema: {
      type: "object",
      properties: {
        itemId: {
          type: "string",
          description: "The exact stored work item id, as the lookups return it; it must be nonblank.",
        },
        state: {
          type: "string",
          description:
            "The work item's new state: open or closed. Any other value is refused by the store with Choose a valid state.",
          allowBlank: true,
        },
      },
      required: ["itemId", "state"],
      additionalProperties: false,
    },
  },
  {
    name: "create_task",
    description:
      "Create one task at the supplied placement (clientId, engagementId or projectId — at least one is required, and clientId alone resolves only when that client has exactly one visible engagement) and return { task } with the committed record, its stored parent links and its named scope. Supplied optional values are kept exactly as given: status is one of open, in_progress, waiting, done and defaults to open; priority is one of low, normal, high and defaults to normal; owner and context default to empty text; dueDate is a real YYYY-MM-DD calendar day and a blank or omitted dueDate leaves the task undated. The title must be nonblank. A refused create leaves the records, counters and activity unchanged.",
    inputSchema: {
      type: "object",
      properties: {
        ...PLACEMENT_PROPERTIES,
        title: {
          type: "string",
          description: "The task's title, stored exactly as supplied; it must be nonblank.",
          allowBlank: true,
        },
        status: {
          type: "string",
          description:
            "Optional task status: open, in_progress, waiting or done. Omit for the default open; any other value is refused.",
          choices: TASK_STATUSES,
        },
        priority: {
          type: "string",
          description:
            "Optional task priority: low, normal or high. Omit for the default normal; any other value is refused.",
          choices: TASK_PRIORITIES,
        },
        owner: {
          type: "string",
          description: "Optional owner name, stored exactly as supplied. Omit or pass an empty string for an unowned task.",
          allowBlank: true,
        },
        dueDate: {
          type: "string",
          description:
            "Optional due date as a real YYYY-MM-DD calendar day (no impossible date such as 2023-02-29). Omit or pass an empty string to leave the task undated.",
          allowBlank: true,
        },
        context: {
          type: "string",
          description: "Optional context text, stored exactly as supplied. Omit or pass an empty string for no context.",
          allowBlank: true,
        },
      },
      required: ["title"],
      additionalProperties: false,
    },
  },
  {
    name: "create_work_item",
    description:
      "Create one work item at the supplied placement (clientId, engagementId or projectId — at least one is required, and clientId alone resolves only when that client has exactly one visible engagement) and return { item } with the committed record, its stored parent links and its named scope. The title must be nonblank and the kind is one of decision, question, blocker, commitment, waiting or follow_up. Optional context defaults to empty text and optional state is open or closed, defaulting to open. A refused create leaves the records, counters and activity unchanged.",
    inputSchema: {
      type: "object",
      properties: {
        ...PLACEMENT_PROPERTIES,
        title: {
          type: "string",
          description: "The work item's title, stored exactly as supplied; it must be nonblank.",
          allowBlank: true,
        },
        kind: {
          type: "string",
          description:
            "The work item kind: decision, question, blocker, commitment, waiting or follow_up. Any other value is refused.",
          choices: ITEM_KINDS,
        },
        context: {
          type: "string",
          description: "Optional context text, stored exactly as supplied. Omit or pass an empty string for no context.",
          allowBlank: true,
        },
        state: {
          type: "string",
          description: "Optional work item state: open or closed. Omit for the default open; any other value is refused.",
          choices: ITEM_STATES,
        },
      },
      required: ["title", "kind"],
      additionalProperties: false,
    },
  },
  {
    name: "create_meeting",
    description:
      "Create one meeting at the supplied placement (clientId, engagementId or projectId — at least one is required, and clientId alone resolves only when that client has exactly one visible engagement) and return { meeting } with the committed record, its stored parent links and its named scope. The title must be nonblank and the date is a required real YYYY-MM-DD calendar day (no impossible date such as 2023-02-29). Optional notes default to empty text. A refused create leaves the records, counters and activity unchanged.",
    inputSchema: {
      type: "object",
      properties: {
        ...PLACEMENT_PROPERTIES,
        title: {
          type: "string",
          description: "The meeting's title, stored exactly as supplied; it must be nonblank.",
          allowBlank: true,
        },
        date: {
          type: "string",
          description: "The meeting date as a real YYYY-MM-DD calendar day; an impossible date is refused.",
          allowBlank: true,
        },
        notes: {
          type: "string",
          description: "Optional meeting notes, stored exactly as supplied. Omit or pass an empty string for no notes.",
          allowBlank: true,
        },
      },
      required: ["title", "date"],
      additionalProperties: false,
    },
  },
  {
    name: "create_client",
    description:
      "Create one client with no pre-existing engagement and return { client } with the committed record, its stored profile and its named scope. The name must be nonblank; background, contacts, stakeholders, requirements and objectives are optional profile text kept exactly as supplied and default to empty text when omitted. A created client is reusable straight away: the returned client.id (for example client-1) is the clientId a later create_engagement needs. A refused create leaves the records, counters and activity unchanged.",
    inputSchema: {
      type: "object",
      properties: {
        name: {
          type: "string",
          description: "The client's name, stored exactly as supplied; it must be nonblank.",
          allowBlank: true,
        },
        background: {
          type: "string",
          description: "Optional background text, stored exactly as supplied. Omit or pass an empty string for no background.",
          allowBlank: true,
        },
        contacts: {
          type: "string",
          description: "Optional contacts text, stored exactly as supplied. Omit or pass an empty string for no contacts.",
          allowBlank: true,
        },
        stakeholders: {
          type: "string",
          description: "Optional stakeholders text, stored exactly as supplied. Omit or pass an empty string for no stakeholders.",
          allowBlank: true,
        },
        requirements: {
          type: "string",
          description: "Optional requirements text, stored exactly as supplied. Omit or pass an empty string for no requirements.",
          allowBlank: true,
        },
        objectives: {
          type: "string",
          description: "Optional objectives text, stored exactly as supplied. Omit or pass an empty string for no objectives.",
          allowBlank: true,
        },
      },
      required: ["name"],
      additionalProperties: false,
    },
  },
  {
    name: "create_engagement",
    description:
      "Create one engagement directly under an existing client and return { engagement } with the committed record, its clientId link and its named scope (client and engagement, no project). The clientId is required and must name a visible stored client exactly — take it from list_clients, create_client or get_client — and a missing or archived client answers 404 with Unknown client <clientId>. The engagement is valid whether that client has zero, one or several engagements; no work-placement inference applies. The name must be nonblank. Optional objectives text is kept exactly as supplied and defaults to empty text; optional status is planned, active, on_hold (shown as On hold) or completed and defaults to planned, and any other value is refused. The returned engagement.id (for example engagement-1) is the engagementId a later create_project needs. A refused create leaves the records, counters and activity unchanged.",
    inputSchema: {
      type: "object",
      properties: {
        clientId: {
          type: "string",
          description:
            "The exact stored id of the client this engagement belongs to, as list_clients, create_client or get_client returns it; it must be nonblank and the client must be visible.",
        },
        name: {
          type: "string",
          description: "The engagement's name, stored exactly as supplied; it must be nonblank.",
          allowBlank: true,
        },
        objectives: {
          type: "string",
          description: "Optional objectives text, stored exactly as supplied. Omit or pass an empty string for no objectives.",
          allowBlank: true,
        },
        status: {
          type: "string",
          description:
            "Optional engagement status: planned, active, on_hold (shown as On hold) or completed. Omit for the default planned; any other value is refused by the store with Choose a valid status.",
          allowBlank: true,
        },
      },
      required: ["clientId", "name"],
      additionalProperties: false,
    },
  },
  {
    name: "create_project",
    description:
      "Create one project directly under an existing engagement and return { project } with the committed record, its engagementId link and its named scope (client, engagement and project, with the client resolved through that engagement). The engagementId is required and must name a visible stored engagement exactly — take it from get_client, get_engagement or create_engagement — and a missing or archived engagement, or one under an archived client, answers 404 with Unknown engagement <engagementId>. The name must be nonblank. Optional objectives text is kept exactly as supplied and defaults to empty text; optional status is planned, active, on_hold (shown as On hold) or completed and defaults to planned, and any other value is refused. A refused create leaves the records, counters and activity unchanged.",
    inputSchema: {
      type: "object",
      properties: {
        engagementId: {
          type: "string",
          description:
            "The exact stored id of the engagement this project belongs to, as get_client, get_engagement or create_engagement returns it; it must be nonblank and the engagement must be visible.",
        },
        name: {
          type: "string",
          description: "The project's name, stored exactly as supplied; it must be nonblank.",
          allowBlank: true,
        },
        objectives: {
          type: "string",
          description: "Optional objectives text, stored exactly as supplied. Omit or pass an empty string for no objectives.",
          allowBlank: true,
        },
        status: {
          type: "string",
          description:
            "Optional project status: planned, active, on_hold (shown as On hold) or completed. Omit for the default planned; any other value is refused by the store with Choose a valid status.",
          allowBlank: true,
        },
      },
      required: ["engagementId", "name"],
      additionalProperties: false,
    },
  },
  {
    name: "attach_transcript",
    description:
      "Attach plain transcript text to one visible meeting and return the committed meetingId and outcome. Supply the meetingId from get_engagement, get_project or create_meeting, and the text to import as plain text: the operation reads the string literally, so a path-like value is stored as text and no file, filename, attachment or meeting edit is accepted. The text is measured in UTF-8 and must be at most 10,485,760 bytes inclusive; the JSON envelope and its escaping consume wire bytes only. A successful import answers { meetingId, outcome } where outcome is attached for a meeting's first transcript, reused for canonical content the engagement already holds or an exact repeat of a stored original, and new_source for a distinct original added to the same canonical transcript; the returned meetingId is the actual committed meeting id, which may name another meeting when canonical reuse points elsewhere. The meeting keeps its title, date, notes and placement, an exact repeat adds no source and no activity, and different content aimed at a meeting that already holds a transcript is refused. A missing or effectively archived meeting answers 404 with Unknown meeting <meetingId>. Word and PDF uploads are available only on the web import pages, never through this operation.",
    inputSchema: {
      type: "object",
      properties: {
        meetingId: {
          type: "string",
          description:
            "The exact stored meeting id, as get_engagement, get_project or create_meeting returns it; it must be nonblank and name a visible meeting.",
        },
        text: {
          type: "string",
          description:
            "The plain transcript text to attach, stored exactly as supplied and read literally. It must be nonblank and at most 10,485,760 UTF-8 bytes inclusive.",
        },
      },
      required: ["meetingId", "text"],
      additionalProperties: false,
    },
  },
  {
    name: "create_time_entry",
    description:
      `Create one time entry for the assistant and return { timeEntry } with the committed record, its calculated hours and amount and its named scope. Placement follows the usual rules: supply clientId, engagementId or projectId, at least one is required, and clientId alone resolves only when that client has exactly one effectively visible engagement — several choices are refused naming them. The date is a real YYYY-MM-DD calendar day; minutes is an inclusive positive whole number from 1 to ${MAX_WORKED_MINUTES} (24 hours maximum) and an excessive or nonwhole value is refused without rounding; kind is one of meeting, build, prep, research or admin; description is single-line text, required on every create and allowed to be blank on a draft while a confirmed entry requires it nonblank. Optional type is billable (the default), bd, learning or admin_time; optional state is draft (the default) or confirmed; optional rate is a numeric hourly-dollar override with at most two decimals — zero keeps an unpaid entry — and an explicit price must fall within the workspace's configured lowest and highest hourly rates when supplied, never above the absolute $${MAX_HOURLY_RATE}.00 ceiling, while an omitted rate inherits the engagement's current rate first, then the owning client's rate, and remains unpriced when neither carries one, always under the engagement's rounding rule; a copied inherited rate above the absolute ceiling is refused with guidance to correct it or enter an override. The source is always assistant and the entry starts with no invoice number. Calculated hours, amount, invoice number and source are refused as arguments. A refused create leaves the records, counters and activity unchanged.`,
    inputSchema: {
      type: "object",
      properties: {
        ...PLACEMENT_PROPERTIES,
        date: {
          type: "string",
          description: "The worked calendar day as a real YYYY-MM-DD date; an impossible date is refused.",
        },
        minutes: {
          type: "number",
          description: `The worked minutes actually performed: a positive whole number from 1 to ${MAX_WORKED_MINUTES} (24 hours maximum), inclusive.`,
        },
        kind: {
          type: "string",
          description:
            "What the time recorded: meeting, build, prep, research or admin. Any other value is refused.",
          choices: TIME_ENTRY_KINDS,
        },
        description: {
          type: "string",
          description:
            "One line of description text with no line break, stored trimmed. It is required, may be blank on a draft and must be nonblank on a confirmed entry.",
          allowBlank: true,
        },
        type: {
          type: "string",
          description:
            "Optional billing type: billable, bd, learning or admin_time. Omit for the default billable; any other value is refused.",
          choices: TIME_ENTRY_TYPES,
        },
        rate: {
          type: "number",
          description: `Optional numeric hourly rate in dollars with at most two decimals that overrides the engagement's and client's rate for this entry: zero is kept for unpaid work and an explicit price must fall within the workspace's configured hourly-rate bounds when supplied, never above the absolute $${MAX_HOURLY_RATE}.00 ceiling. Omit to inherit the engagement's current rate first, then the owning client's rate, leaving the entry unpriced when neither exists, always under the engagement's rounding rule; a copied inherited rate above the absolute ceiling is refused with guidance to correct it or enter an override.`,
        },
        state: {
          type: "string",
          description:
            "Optional entry state: draft or confirmed. Omit for the default draft; any other value is refused.",
          choices: TIME_ENTRY_STATES,
        },
      },
      required: ["date", "minutes", "kind", "description"],
      additionalProperties: false,
    },
  },
  {
    name: "update_time_entry",
    description:
      `Edit one visible unlocked time entry and return { timeEntry } with the committed record, its recalculated hours and amount and its named scope. Supply the exact stored timeEntryId from list_time_entries and at least one editable field: date (a real YYYY-MM-DD calendar day), minutes (a positive whole number from 1 to ${MAX_WORKED_MINUTES}, 24 hours maximum), kind (meeting, build, prep, research or admin), type (billable, bd, learning or admin_time), description (single-line text, nonblank on a confirmed entry), rate (a numeric hourly-dollar override with at most two decimals; zero is kept for unpaid work) or state (draft or confirmed). A supplied minutes must fall within 1 to ${MAX_WORKED_MINUTES} unless it repeats the entry's own stored historical value, and a supplied rate must be zero or within the workspace's configured lowest and highest hourly rates unless it repeats the historical rate the entry already carries, never above the absolute $${MAX_HOURLY_RATE}.00 ceiling; each limit is checked against that same previously saved field only, so a historical exception never authorizes a different excessive value, and an inherited price is bounded by the absolute ceiling alone. Omitted fields keep their stored value, so an omitted minutes and omitted pricing preserve the stored duration and billing basis exactly. The entry's placement, source, copied rounding rule and invoice number can never be changed here, and calculated hours, amount and amount fields are refused as arguments. A missing or effectively archived entry answers 404 with Unknown time entry <timeEntryId>. An invoiced entry cannot be edited and an empty edit is refused, both with a readable 400.`,
    inputSchema: {
      type: "object",
      properties: {
        timeEntryId: {
          type: "string",
          description: "The exact stored time entry id, as list_time_entries returns it; it must be nonblank.",
        },
        date: {
          type: "string",
          description: "Optional new worked calendar day as a real YYYY-MM-DD date.",
        },
        minutes: {
          type: "number",
          description: `Optional new worked minutes: a positive whole number from 1 to ${MAX_WORKED_MINUTES} (24 hours maximum), inclusive; an excessive or nonwhole value is refused with that range, and omitting minutes keeps the stored duration.`,
        },
        kind: {
          type: "string",
          description:
            "Optional new kind: meeting, build, prep, research or admin. Any other value is refused.",
          choices: TIME_ENTRY_KINDS,
        },
        type: {
          type: "string",
          description:
            "Optional new billing type: billable, bd, learning or admin_time. Any other value is refused.",
          choices: TIME_ENTRY_TYPES,
        },
        description: {
          type: "string",
          description:
            "Optional new single-line description text, stored trimmed; it must be nonblank when the entry is confirmed.",
          allowBlank: true,
        },
        rate: {
          type: "number",
          description: `Optional new numeric hourly rate in dollars with at most two decimals: zero is kept for unpaid work and an explicit price must fall within the workspace's configured hourly-rate bounds when supplied, never above the absolute $${MAX_HOURLY_RATE}.00 ceiling, while a value equal to the rate this entry already carries is accepted unchanged. Omit rate to preserve the recorded pricing basis exactly, and note that omitting minutes and pricing leaves both stored values untouched.`,
        },
        state: {
          type: "string",
          description:
            "Optional new state: draft or confirmed. Any other value is refused.",
          choices: TIME_ENTRY_STATES,
        },
      },
      required: ["timeEntryId"],
      additionalProperties: false,
    },
  },
  {
    name: "build_invoice_memo",
    description:
      "Preview one invoice as plain-text memo lines without writing anything. Supply the literal invoice suffix as invoiceNumber — the configured workspace invoice_prefix is prepended with a hyphen, so a leading zero survives — and the inclusive period from and to as real YYYY-MM-DD calendar days. The memo selects the confirmed, billable, uninvoiced entries inside that period across the visible workspace, ordered by ascending date and then ascending numeric id: a header line naming the full invoice number and both days, one line per entry, one subtotal line per client and a final Total line, joined with LF and with no trailing newline. An impossible date, a from after to, a missing prefix or an unpriced entry answers 400 with a readable reason, and the entries stay unbilled.",
    inputSchema: {
      type: "object",
      properties: {
        invoiceNumber: {
          type: "string",
          description:
            "The literal invoice suffix for the simulation, without the configured prefix: the full number is written as <invoice_prefix>-<invoiceNumber>.",
        },
        from: {
          type: "string",
          description: "The inclusive first day of the preview period as a real YYYY-MM-DD calendar day.",
        },
        to: {
          type: "string",
          description: "The inclusive last day of the preview period as a real YYYY-MM-DD calendar day; a to before from is refused.",
        },
      },
      required: ["invoiceNumber", "from", "to"],
      additionalProperties: false,
    },
  },
  {
    name: "set_time_entries_invoice",
    description:
      "Stamp one full invoice number on every listed time entry in a single atomic commit and return { timeEntries } in the request order. Supply timeEntryIds as a nonempty array of distinct nonblank stored entry ids and invoiceNumber as the full invoice text — the configured prefix included, for example DEMO-12. Every listed entry must be visible, confirmed and either uninvoiced or already carrying that same number: a missing or effectively archived id in the batch, a draft, or an entry on a different invoice answers with a readable refusal naming that entry and leaves the whole batch and the stored file unchanged. The entries keep their order, historical terms, placement and provenance and no activity event is recorded.",
    inputSchema: {
      type: "object",
      properties: {
        timeEntryIds: {
          type: "array",
          items: { type: "string" },
          description:
            "The exact stored time entry ids to stamp, as list_time_entries returns them: a nonempty array of distinct nonblank strings. A scalar, an empty array, a repeated id, a blank id or a non-string member is refused before anything is committed.",
        },
        invoiceNumber: {
          type: "string",
          description:
            "The full single-line invoice number to stamp on the whole batch, configured prefix included; an entry already carrying a different number is refused.",
        },
      },
      required: ["timeEntryIds", "invoiceNumber"],
      additionalProperties: false,
    },
  },
  {
    name: "clear_time_entry_invoice",
    description:
      "Clear one visible time entry's invoice number back to the empty string in one atomic commit, unlocking it for ordinary edits, and return { timeEntry } with the committed record, its calculated hours and amount and its named scope. Supply the exact stored timeEntryId from list_time_entries; a missing or effectively archived entry answers 404 with Unknown time entry <timeEntryId>.",
    inputSchema: {
      type: "object",
      properties: {
        timeEntryId: {
          type: "string",
          description: "The exact stored time entry id, as list_time_entries returns it; it must be nonblank.",
        },
      },
      required: ["timeEntryId"],
      additionalProperties: false,
    },
  },
  {
    name: "list_time_entries",
    description:
      "List the workspace's visible time entries as { entries, byClient, totals } with each row's stored fields, calculated hours and amount and its named scope, ordered by ascending date and then ascending numeric id. Every supplied filter applies together: exact clientId, engagementId and projectId where nonempty (an omitted or empty string leaves that level unrestricted and an unknown value matches nothing), inclusive YYYY-MM-DD from and to calendar bounds (a real date; an empty string, an impossible one or a from after to is refused with a readable 400), type (billable, bd, learning or admin_time), state (draft or confirmed), and the boolean unbilledOnly. With unbilledOnly: true only entries with an empty invoice number are retained in entries, and only the confirmed ones are counted in byClient and totals, so drafts stay listed without being aggregated as invoiceable work. Effectively archived entries and entries under an archived ancestor are excluded and the list is never capped.",
    inputSchema: {
      type: "object",
      properties: {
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
            "Optional exact stored project id; omit or pass an empty string for every project. A supplied project id excludes entries with no project, and an unknown value matches nothing.",
          allowBlank: true,
        },
        from: {
          type: "string",
          description:
            "Optional inclusive lower bound and the first day kept, as a real YYYY-MM-DD calendar date. Omit it to leave the lower side unrestricted; an empty string is refused rather than treated as no bound.",
          allowBlank: true,
        },
        to: {
          type: "string",
          description:
            "Optional inclusive upper bound and the last day kept, as a real YYYY-MM-DD calendar date. Omit it to leave the upper side unrestricted; an empty string is refused rather than treated as no bound. A to before from is refused.",
          allowBlank: true,
        },
        type: {
          type: "string",
          description:
            "Optional billing type filter: billable, bd, learning or admin_time. Any other value is refused.",
          choices: TIME_ENTRY_TYPES,
        },
        state: {
          type: "string",
          description: "Optional entry state filter: draft or confirmed. Any other value is refused.",
          choices: TIME_ENTRY_STATES,
        },
        unbilledOnly: {
          type: "boolean",
          description:
            "Optional switch: true retains only entries with an empty invoice number in entries while byClient and totals count only the confirmed matches, so uninvoiced drafts remain listed but are not aggregated. Omit or pass false for every visible entry and all of them aggregated.",
        },
      },
      required: [],
      additionalProperties: false,
    },
  },
  {
    name: "start_timer",
    description:
      "Start the workspace stopwatch and return { timer } with the committed session: its placement ids, its named scope, the canonical UTC startedAt, its kind, its note, the accumulated pausedMs, the paused state and the elapsedMinutes at the commit instant. Supply the usual optional placement — clientId, engagementId or projectId, at least one, where clientId alone resolves only for a client with exactly one visible engagement and is refused naming the choices otherwise. Optional kind is meeting, build, prep, research or admin, defaulting to research; optional note is trimmed single-line text, blank when omitted. A session that is already running or paused is replaced atomically in the same commit: the previous session is stopped and saved as its timer draft first, so it stays visible through list_time_entries. A refused start leaves the previous session and every counter unchanged. An automatic stop records 1 to 1440 active minutes (24 hours maximum): an overlong current session refuses the replacement, keeps the session and the empty ledger, and asks for stop_timer with an earlier timezone-qualified endedAt first.",
    inputSchema: {
      type: "object",
      properties: {
        ...PLACEMENT_PROPERTIES,
        kind: {
          type: "string",
          description:
            "Optional kind of work the session records: meeting, build, prep, research or admin. Omit for the default research; any other value is refused.",
          choices: TIMER_KINDS,
        },
        note: {
          type: "string",
          description:
            "Optional single-line note with no line break, stored trimmed. Omit or pass an empty string for no note.",
          allowBlank: true,
        },
      },
      required: [],
      additionalProperties: false,
    },
  },
  {
    name: "pause_timer",
    description:
      "Open a pause interval on the running stopwatch at the operation's commit instant and return { timer } with the committed session, its named scope, pausedMs, paused: true and the elapsedMinutes up to the pause start. A session that is absent or already paused is refused with a readable 400; the pause history stays internal and is never returned.",
    inputSchema: {
      type: "object",
      properties: {},
      required: [],
      additionalProperties: false,
    },
  },
  {
    name: "resume_timer",
    description:
      "Close the open pause interval at the operation's commit instant and return { timer } with the committed session: pausedMs now includes the closed pause, paused is false and elapsedMinutes counts the active time alone. A session that is absent or not paused is refused with a readable 400.",
    inputSchema: {
      type: "object",
      properties: {},
      required: [],
      additionalProperties: false,
    },
  },
  {
    name: "get_running_timer",
    description:
      "Read the committed running stopwatch at the operation's instant without writing anything and return { timer } — or { timer: null } when no session is open — with its placement ids, its named scope, startedAt, kind, note, pausedMs, paused and elapsedMinutes. The read takes no queue turn and observes whatever the previous commit published.",
    inputSchema: {
      type: "object",
      properties: {},
      required: [],
      additionalProperties: false,
    },
  },
  {
    name: "stop_timer",
    description:
      "Stop the running or paused stopwatch, clearing the session and saving one billable timer draft, and return { timeEntry } with the committed draft, its calculated hours and amount, its named scope and the over12Hours review flag. Optional description is trimmed single-line text: an omitted or blank description falls back to the session note, then to empty text. Optional endedAt is an ISO date and time with an explicit Z or numeric timezone offset — validated as a real instant and normalized to canonical UTC — and may not precede the session start or fall after the operation's own instant; omit it for the commit instant. A session that is absent is refused with a readable 400. The saved draft records 1 to 1440 active minutes (24 hours maximum) and a copied price no higher than the absolute $10,000.00 ceiling: an overlong session or an excessive copied engagement or client price is refused with a readable 400 that reports the limit and its recovery, keeping the session, its pause history, the empty ledger and the next id exactly as they were; retry stop_timer with an earlier timezone-qualified endedAt (for example endedAt: \"2026-12-21T10:00:00Z\") so the active time falls in range, and correct the engagement or client rate before retrying when the copied price is above the ceiling.",
    inputSchema: {
      type: "object",
      properties: {
        description: {
          type: "string",
          description:
            "Optional single-line description for the saved draft, stored trimmed; an omitted or blank value falls back to the session note and then to empty text.",
          allowBlank: true,
        },
        endedAt: {
          type: "string",
          description:
            "Optional end instant as an ISO date and time with an explicit timezone, for example 2026-12-21T09:45:00Z or 2026-12-21T11:45:00+02:00. It is normalized to canonical UTC, may not precede the start or fall after the current instant, and an impossible date, a missing timezone or an invalid offset is refused.",
        },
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

/**
 * True when `value` is one of the declared scalar JSON types. Array properties
 * are validated separately, so `array` is deliberately not a scalar type here.
 */
export function isDeclaredScalar(value: unknown, type: OpsScalarProperty["type"]): boolean {
  if (type === "string") return typeof value === "string";
  if (type === "number") return typeof value === "number" && Number.isFinite(value);
  return typeof value === "boolean";
}
