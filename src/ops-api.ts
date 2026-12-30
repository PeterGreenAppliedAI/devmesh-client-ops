/**
 * The loopback JSON operation entry point: envelope validation, schema
 * validation against the data-only catalogue in `src/ops-tools.ts`, explicit
 * dispatch by operation name and the operation error mapping.
 *
 * The caller passes the bound request bytes; nothing here reads a stream, a
 * header or a path, so the shell keeps every request check. Only the named
 * operation runs, and its result is a plain JSON value built by a projection,
 * never a snapshot, journal, transcript or exception detail.
 */
import { MissingRecordError, ValidationError, type RecordFamily } from "./model.ts";
import type { Store } from "./store.ts";
import {
  findOperation,
  isDeclaredScalar,
  type OpsArrayProperty,
  type OpsOperation,
} from "./ops-tools.ts";
import { listClientEntries } from "./ops-records.ts";
import {
  OPS_MISSING,
  lookupClient,
  lookupEngagement,
  lookupMeeting,
  lookupProject,
  lookupTaskNotes,
} from "./ops-lookups.ts";
import { listDueTasks, listOpenTasks, searchRecords, type OpenTaskQuery, type TaskQueryFilters } from "./ops-queries.ts";
import { localCalendarToday } from "./dashboard.ts";
import {
  createClientOperation,
  createEngagementOperation,
  createMeetingOperation,
  createProjectOperation,
  createTaskOperation,
  createWorkItemOperation,
  setTaskStatusOperation,
  patchTaskOperation,
  patchWorkItemOperation,
  patchMeetingOperation,
  setWorkItemStateOperation,
  setClientRateOperation,
  setEngagementRateOperation,
  attachTranscriptOperation,
  addTaskNoteOperation,
  TASK_STATUS_CHOICE,
  hasRecordFieldDiagnostic,
  taskValidationMessage,
} from "./ops-writes.ts";
import {
  buildInvoiceMemoOperation,
  clearTimeEntryInvoiceOperation,
  createTimeEntryOperation,
  getRunningTimerOperation,
  listTimeEntriesOperation,
  pauseTimerOperation,
  resumeTimerOperation,
  setTimeEntriesInvoiceOperation,
  missingTimeEntryId,
  startTimerOperation,
  stopTimerOperation,
  updateTimeEntryOperation,
} from "./ops-time.ts";

/** One JSON reply the shell writes as `application/json; charset=utf-8`. */
export interface OpsReply {
  readonly status: number;
  readonly body: string;
}

/**
 * What a dispatch returns: a read branch's plain synchronous reply, or an
 * awaitable reply for a pending write whose status and body exist only once
 * the queued mutation has settled. Callers await it or narrow it by the
 * absence of `then` before reading either field.
 */
export type OpsOperationResult = OpsReply | PromiseLike<OpsReply>;

/** The generic reason for an unexpected operation failure; no detail leaks. */
const OPS_GENERIC_FAILURE = "An unexpected error occurred.";

/** The exact reason for an operation name the catalogue does not declare. */
const OPS_UNKNOWN_OPERATION = "Unknown operation.";

/** The reason for an unknown or effectively archived lookup target of a family. */
function unknownRecord(family: string, id: string): string {
  return `Unknown ${family} ${id}.`;
}

function reply(status: number, value: unknown): OpsReply {
  return { status, body: JSON.stringify(value) };
}

function errorReply(status: number, error: string): OpsReply {
  return reply(status, { error });
}

/** The three time-entry mutations that report a missing target from its validated record identity. */
const TIME_ENTRY_MUTATIONS: readonly string[] = [
  "update_time_entry",
  "set_time_entries_invoice",
  "clear_time_entry_invoice",
];

/**
 * The record families one write operation may name in a caller-facing
 * missing-target reply: a placement-based create or timer start may name any
 * level of the resolved placement chain, a hierarchy create only its single
 * direct parent, and a record operation only its own family. Any other family
 * belongs to an unrelated internal lookup and keeps the generic reply.
 */
function publicMissingFamilies(operation: string): readonly RecordFamily[] {
  switch (operation) {
    case "create_task":
    case "create_work_item":
    case "create_meeting":
    case "create_time_entry":
    case "start_timer":
      return ["client", "engagement", "project"];
    case "create_engagement":
      return ["client"];
    case "create_project":
      return ["engagement"];
    case "set_task_status":
    case "add_task_note":
    case "patch_task":
      return ["task"];
    case "set_work_item_state":
    case "patch_work_item":
      return ["work item"];
    case "patch_meeting":
    case "attach_transcript":
      return ["meeting"];
    case "set_client_rate":
      return ["client"];
    case "set_engagement_rate":
      return ["engagement"];
    default:
      return [];
  }
}

/**
 * The caller-facing `Unknown <family> <id>.` reason for a missing target the
 * declared operation may publicly report, or undefined for an unclassified
 * store failure. The three time-entry mutations read only the validated
 * `time entry` record identity, never the exception prose; every other write
 * accepts only a `missing_record` diagnostic whose family the operation may
 * name and whose id is a nonblank string, echoed untrimmed.
 */
function publicMissingMessage(error: MissingRecordError, operation: string): string | undefined {
  if (TIME_ENTRY_MUTATIONS.includes(operation)) {
    const id = missingTimeEntryId(error);
    return id === undefined ? undefined : unknownRecord("time entry", id);
  }
  const diagnostic = error.diagnostic;
  if (diagnostic === undefined || diagnostic.kind !== "missing_record") return undefined;
  if (typeof diagnostic.id !== "string" || diagnostic.id.trim() === "") return undefined;
  if (!publicMissingFamilies(operation).includes(diagnostic.family)) return undefined;
  return unknownRecord(diagnostic.family, diagnostic.id);
}

/**
 * The store's validators' own structured refusals, mapped to the wording the
 * same record forms show a person, scoped to the operation that raised them so
 * an identical diagnostic from another operation keeps its raw reason. The
 * task title, status and due-date diagnostics come from the shared task
 * translation that the patch handler uses too; a hierarchy create maps its own
 * family's required name and closed status vocabulary; the task and item state
 * setters map their own family's closed status choice. Every other refusal,
 * tagged or untagged, passes through unchanged with its own message.
 */
const ITEM_STATE_CHOICE = "Choose a valid state";
const HIERARCHY_NAME_REQUIRED = "Name is required";

/** One hierarchy create's form wording for its own family's name and status refusals. */
function hierarchyReason(error: ValidationError, family: "client" | "engagement" | "project"): string | undefined {
  if (family !== "client" && hasRecordFieldDiagnostic(error, family, "status", "invalid_choice")) {
    return TASK_STATUS_CHOICE;
  }
  if (hasRecordFieldDiagnostic(error, family, "name", "required")) return HIERARCHY_NAME_REQUIRED;
  return undefined;
}

/** One validation failure's API wording for the operation that raised it, or the reason as is. */
function validationReason(error: ValidationError, operation: string): string {
  if (operation === "create_task") {
    const task = taskValidationMessage(error);
    if (task !== undefined) return task;
  }
  if (operation === "set_task_status" && hasRecordFieldDiagnostic(error, "task", "status", "invalid_choice")) {
    return TASK_STATUS_CHOICE;
  }
  if (operation === "set_work_item_state" && hasRecordFieldDiagnostic(error, "work item", "state", "invalid_choice")) {
    return ITEM_STATE_CHOICE;
  }
  if (operation === "create_client") {
    const client = hierarchyReason(error, "client");
    if (client !== undefined) return client;
  }
  if (operation === "create_engagement") {
    const engagement = hierarchyReason(error, "engagement");
    if (engagement !== undefined) return engagement;
  }
  if (operation === "create_project") {
    const project = hierarchyReason(error, "project");
    if (project !== undefined) return project;
  }
  return error.message;
}

/**
 * The transcript importer's classified content refusal, when `error` carries
 * the importer's structurally checked `parser_refused` classification: its
 * mapped status and the nested readable refusal message. Any other validation
 * error is not a content refusal.
 */
function transcriptRefusal(error: ValidationError): { readonly status: number; readonly message: string } | undefined {
  const classified = error as ValidationError & { readonly code?: unknown; readonly refusal?: unknown };
  if (classified.code !== "parser_refused") return undefined;
  const refusal = classified.refusal as { readonly code?: unknown; readonly message?: unknown } | undefined;
  if (typeof refusal !== "object" || refusal === null) return undefined;
  if (typeof refusal.code !== "string" || typeof refusal.message !== "string") return undefined;
  return { status: refusal.code === "too_large" ? 413 : 400, message: refusal.message };
}

/**
 * Map a refused or failed write to the API's own reply: a classified transcript
 * content refusal answers `413` for `too_large` and `400` otherwise with the
 * refusal's own readable message, a record or placement refusal answers `400`
 * with its readable reason, a missing target the declared operation may name
 * answers `404` with `Unknown <family> <id>.` built from the structured
 * diagnostic or validated record identity and, for anything else, answers `404`
 * with the generic `Not found.`, and any other failure answers `500` with the
 * fixed generic reason so no exception message, path or store detail leaks.
 */
function writeFailure(error: unknown, operation: string): OpsReply {
  if (error instanceof ValidationError) {
    const refusal = transcriptRefusal(error);
    if (refusal !== undefined) return errorReply(refusal.status, refusal.message);
    return errorReply(400, validationReason(error, operation));
  }
  if (error instanceof MissingRecordError) {
    return errorReply(404, publicMissingMessage(error, operation) ?? "Not found.");
  }
  return errorReply(500, OPS_GENERIC_FAILURE);
}

/** The settled reply of one write, never rejecting so its failure is a reply. */
async function settleWrite(work: Promise<unknown>, operation: string): Promise<OpsReply> {
  try {
    return reply(200, { result: await work });
  } catch (error) {
    return writeFailure(error, operation);
  }
}

/**
 * An awaitable reply for a pending write. The queued mutation must commit
 * before the status and body exist, so the object delegates `then` to the
 * write's own promise and throws when a caller reads `status` or `body`
 * before it has settled. The server already awaits `run(bytes)`, so awaiting
 * this reply yields the committed `{ result }` or the mapped refusal, while
 * every synchronous read keeps its plain `OpsReply`. Its declared type is
 * only the awaitable member, so every caller awaits or narrows before reading.
 */
function pendingWriteReply(work: Promise<unknown>, operation: string): PromiseLike<OpsReply> {
  let settled: OpsReply | undefined;
  const settlement = settleWrite(work, operation).then((value) => {
    settled = value;
    return value;
  });
  const requireSettled = (): OpsReply => {
    if (settled === undefined) {
      throw new Error("The write operation has not settled yet; await the reply before reading it.");
    }
    return settled;
  };
  const pending: OpsReply & PromiseLike<OpsReply> = {
    get status(): number {
      return requireSettled().status;
    },
    get body(): string {
      return requireSettled().body;
    },
    then<TResult1 = OpsReply, TResult2 = never>(
      onfulfilled?: ((value: OpsReply) => TResult1 | PromiseLike<TResult1>) | null,
      onrejected?: ((reason: unknown) => TResult2 | PromiseLike<TResult2>) | null,
    ): PromiseLike<TResult1 | TResult2> {
      return settlement.then(onfulfilled, onrejected);
    },
  };
  return pending;
}

/** A plain object: not null, not an array, not a primitive. */
function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** The own enumerable keys of a value, read without inherited properties. */
function ownKeys(value: object): readonly string[] {
  return Object.keys(value);
}

/**
 * Validate one operation's arguments against its declared schema: only the
 * declared property keys, every required key present and every supplied value
 * of its declared type. Returns the readable reason, or null when valid.
 *
 * A declared string id is trimmed only to detect a blank one: every supplied
 * string is passed to its handler unchanged, because lookups need the exact
 * stored identity and the query arguments take the caller's own text. A
 * property declared `allowBlank` — a search query or an optional task filter —
 * accepts the empty string, which means "unrestricted" for a filter. A property
 * that declares `choices` is a closed choice: any other supplied value, the
 * empty string included, is refused naming the permitted values.
 */
/**
 * The readable refusal of one declared array argument, or null when it is a
 * nonempty list of distinct nonblank strings. Duplicate ids are compared by
 * exact string equality and each id is trimmed only to detect a blank one, so
 * the supplied list is never normalised before it reaches its handler.
 */
function arrayArgumentReason(key: string, declared: OpsArrayProperty, value: unknown): string | null {
  if (!Array.isArray(value)) return `Argument ${key} must be an array of strings.`;
  if (value.length === 0) return `Argument ${key} must not be an empty array.`;
  const seen = new Set<string>();
  for (const item of value) {
    if (typeof item !== "string") {
      return `Argument ${key} must contain only ${declared.items.type} values.`;
    }
    if (item.trim() === "") return `Argument ${key} must not contain a blank value.`;
    if (seen.has(item)) return `Argument ${key} repeats ${JSON.stringify(item)}.`;
    seen.add(item);
  }
  return null;
}

function validateArguments(operation: OpsOperation, value: Record<string, unknown>): string | null {
  const schema = operation.inputSchema;
  const properties = schema.properties;
  for (const key of ownKeys(value)) {
    if (!Object.prototype.hasOwnProperty.call(properties, key)) {
      return `Unknown argument: ${key}.`;
    }
    const declared = properties[key];
    if (declared.type === "array") {
      const reason = arrayArgumentReason(key, declared, value[key]);
      if (reason !== null) return reason;
      continue;
    }
    if (!isDeclaredScalar(value[key], declared.type)) {
      return `Argument ${key} must be a ${declared.type}.`;
    }
    const supplied = value[key];
    if (typeof supplied !== "string") continue;
    if (declared.choices !== undefined) {
      if (!declared.choices.includes(supplied)) {
        // A task create's status is the one schema-level task translation: the
        // closed catalogue choice set is refused in the task form's own words.
        if (operation.name === "create_task" && key === "status") return TASK_STATUS_CHOICE;
        return `Argument ${key} must be one of ${declared.choices.join(", ")}.`;
      }
      continue;
    }
    // Blank check, kept for every string argument that has no `allowBlank`: a
    // lookup's id must name a record, while a query or a filter takes the
    // empty string as meaningful. The supplied string is never normalised.
    if (declared.allowBlank !== true && supplied.trim() === "") {
      return `Argument ${key} must not be blank.`;
    }
  }
  for (const key of schema.required) {
    if (!Object.prototype.hasOwnProperty.call(value, key)) {
      return `Missing argument: ${key}.`;
    }
  }
  return null;
}

/** The supplied string argument `key`, already validated against the schema. */
function stringArgument(args: Record<string, unknown>, key: string): string {
  return args[key] as string;
}

/** An optional, schema-validated string argument: absent when the key was not supplied. */
function optionalStringArgument(args: Record<string, unknown>, key: string): string | undefined {
  return Object.prototype.hasOwnProperty.call(args, key) ? (args[key] as string) : undefined;
}

/** The shared exact task filters a task operation was given, absent keys omitted. */
function taskFilterArguments(args: Record<string, unknown>): TaskQueryFilters {
  const filters: {
    owner?: string;
    clientId?: string;
    engagementId?: string;
    projectId?: string;
  } = {};
  for (const key of ["owner", "clientId", "engagementId", "projectId"] as const) {
    const supplied = optionalStringArgument(args, key);
    if (supplied !== undefined) filters[key] = supplied;
  }
  return filters;
}

/** The validated `list_open_tasks` arguments: the shared filters plus any sort. */
function openTaskArguments(args: Record<string, unknown>): OpenTaskQuery {
  const filters = taskFilterArguments(args) as {
    owner?: string;
    clientId?: string;
    engagementId?: string;
    projectId?: string;
    sort?: string;
  };
  const sort = optionalStringArgument(args, "sort");
  if (sort !== undefined) filters.sort = sort;
  return filters;
}

/**
 * The outcome of one synchronous body preparation: either the parsed unknown
 * JSON value, or the distinct `400` reply for invalid UTF-8 or invalid JSON.
 * A discriminated union so an arbitrary parsed value can never be mistaken for
 * an error reply.
 */
export type PreparedOperationBody =
  | { readonly ok: true; readonly value: unknown }
  | { readonly ok: false; readonly reply: OpsReply };

/**
 * Prepare one operation body once, synchronously: fatal UTF-8 decoding followed
 * by JSON parsing. A decode failure answers the fixed UTF-8 `400` reply and a
 * parse failure the fixed JSON `400` reply; every other check belongs to the
 * envelope reader. No state is retained: the parsed value belongs to its one
 * caller.
 */
export function prepareOperationBody(bytes: Uint8Array): PreparedOperationBody {
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return { ok: false, reply: errorReply(400, "The request body is not valid UTF-8.") };
  }
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return { ok: false, reply: errorReply(400, "The request body is not valid JSON.") };
  }
  return { ok: true, value };
}

/** Validate the already-prepared body value and return the operation it names. */
function readEnvelope(envelope: unknown): { readonly operation: string; readonly args: Record<string, unknown> } | OpsReply {
  if (!isPlainObject(envelope)) {
    return errorReply(400, "The request body must be a JSON object.");
  }
  const keys = ownKeys(envelope);
  if (keys.length !== 2 || !keys.includes("operation") || !keys.includes("arguments")) {
    return errorReply(400, "The request must carry exactly the operation and arguments keys.");
  }
  const operation = envelope["operation"];
  if (typeof operation !== "string") {
    return errorReply(400, "The operation must be a string.");
  }
  const args = envelope["arguments"];
  if (!isPlainObject(args)) {
    return errorReply(400, "The arguments must be a JSON object.");
  }
  return { operation, args };
}

/**
 * Run one operation. The bytes are decoded as UTF-8, parsed as JSON and
 * validated against the catalogue before any handler runs; an unknown name is
 * refused with exactly `Unknown operation.`, a declared string id that is
 * blank is refused with the argument's own name and `400`, a blank search
 * query or task filter is accepted, and a supplied `sort` outside its three
 * choices is refused naming them. Each operation reads exactly one
 * `store.snapshot()` — the committed state, with no queue and no I/O — and
 * answers its own result, wrapped as `{ result }`: the catalogue lookups
 * answer their family result, the search answers its six record groups and
 * the task operations answer their projected task lists. A lookup that finds
 * no visible target answers `404` with `Unknown <family> <id>.`, an expected
 * `MissingRecordError` answers `404` with the generic `Not found.`, and any
 * other failure answers `500` with a fixed generic reason, so no exception
 * message, path, snapshot, journal or transcript reaches a response. Only the
 * due operation and `get_running_timer` read the clock, deriving the server's
 * local calendar day once through `localCalendarToday` and the timer's elapsed
 * minutes from the one instant `clock()` returns; every other read operation
 * reads no time.
 *
 * The twelve synchronous reads answer a plain reply the caller reads directly:
 * the five lookups, `list_task_notes`, the search, the two task lists,
 * `list_time_entries`,
 * `build_invoice_memo`, whose own `ValidationError` (an impossible or reversed
 * date range, a missing invoice prefix or an unpriced entry) is mapped inline
 * to a readable `400`, and `get_running_timer`, whose store read receives the
 * one instant `clock()` returned for its elapsed calculation.
 *
 * The twenty-three asynchronous writes are the one exception to the synchronous
 * read shape: the three work creates and `create_time_entry` resolve placement
 * from one `store.snapshot()`, the three hierarchy creates check their single
 * direct parent against one snapshot without any placement inference, the two
 * status operations and `add_task_note` check the exact visible id against one
 * snapshot, `patch_task`, `patch_work_item` and `patch_meeting` hand their
 * allowlisted edit to the store's own locked partial record edit and capture
 * the pre-edit record inside the same queue turn through the store's internal
 * `beforeEdit` callback so they can report the saved record beside the fields
 * that actually changed, `set_client_rate` and `set_engagement_rate` hand their
 * single own-rate edit to the store's locked client or engagement edit and
 * capture the pre-edit record through the same `beforeEdit` callback so they
 * can report the saved detail beside the stored own-rate change,
 * `update_time_entry` hands its edit straight to the store's own locked
 * partial update, `set_time_entries_invoice` and `clear_time_entry_invoice`
 * hand their validated ids and invoice number straight to the store's own
 * atomic invoice mutations, and the four stopwatch writes `start_timer`,
 * `pause_timer`, `resume_timer` and `stop_timer` hand only their allowlisted
 * arguments to the store's own serialized timer transitions. Each branch awaits
 * the store's serialized mutation exactly once and returns an awaitable reply
 * whose status and body exist only after
 * that commit has settled. A refused write is mapped the same way — `400` with
 * a `ValidationError`'s own readable reason (the two status reasons become the
 * form's own `Choose a valid status` and `Choose a valid state` prompts, the
 * two hierarchy status reasons become `Choose a valid status` and the three
 * hierarchy name reasons become `Name is required`; a `patch_task` refusal
 * carries the task form's own `Title is required`, `Enter a valid date for due
 * date`, `Choose a valid status` or `Choose a valid priority` wording, a
 * `patch_work_item` refusal the item form's own `Title is required`,
 * `Choose a valid kind` or `Choose a valid state`, a `patch_meeting` refusal
 * the meeting form's own `Title is required` or `Enter a valid date for date`,
 * and each of the three carries its project selection's own missing or
 * cross-engagement reasons), `404` with the resolver's
 * or visibility check's unknown-target message or the generic `Not found.`,
 * and `500` with the fixed generic reason — while the failure still reaches
 * the JSON error mapping. Every other branch stays synchronous because its
 * caller reads the status and body directly. The declared result is the
 * shared union: a caller awaiting it gets the settled reply either way, and a
 * caller reading a field directly narrows by the absence of `then` first.
 */
export function runOperation(store: Store, clock: () => Date, bytes: Uint8Array): OpsOperationResult {
  const prepared = prepareOperationBody(bytes);
  if (!prepared.ok) return prepared.reply;
  return runPreparedOperation(store, clock, prepared.value);
}

/**
 * Run one operation from its already-prepared body value: validate the envelope
 * shape, find the declared operation, validate its arguments and dispatch it.
 * The preparation step has already run once for this value, so no second decode
 * or parse happens here. Synchronous throughout, like `runOperation`.
 */
export function runPreparedOperation(store: Store, clock: () => Date, value: unknown): OpsOperationResult {
  const envelope = readEnvelope(value);
  if ("status" in envelope) return envelope;
  const declared = findOperation(envelope.operation);
  if (declared === undefined) return errorReply(400, OPS_UNKNOWN_OPERATION);
  const invalid = validateArguments(declared, envelope.args);
  if (invalid !== null) return errorReply(400, invalid);
  const args = envelope.args;
  try {
    switch (declared.name) {
      case "list_clients": {
        const snapshot = store.snapshot();
        return reply(200, { result: { clients: listClientEntries(snapshot) } });
      }
      case "get_client": {
        const clientId = stringArgument(args, "clientId");
        const result = lookupClient(store.snapshot(), clientId);
        if (result === OPS_MISSING) return errorReply(404, unknownRecord("client", clientId));
        return reply(200, { result });
      }
      case "get_engagement": {
        const engagementId = stringArgument(args, "engagementId");
        const result = lookupEngagement(store.snapshot(), engagementId);
        if (result === OPS_MISSING) return errorReply(404, unknownRecord("engagement", engagementId));
        return reply(200, { result });
      }
      case "get_project": {
        const projectId = stringArgument(args, "projectId");
        const result = lookupProject(store.snapshot(), projectId);
        if (result === OPS_MISSING) return errorReply(404, unknownRecord("project", projectId));
        return reply(200, { result });
      }
      case "get_meeting": {
        const meetingId = stringArgument(args, "meetingId");
        const result = lookupMeeting(store.snapshot(), meetingId);
        if (result === OPS_MISSING) return errorReply(404, unknownRecord("meeting", meetingId));
        return reply(200, { result });
      }
      case "search_records": {
        const query = stringArgument(args, "query");
        return reply(200, { result: searchRecords(store.snapshot(), query) });
      }
      case "list_open_tasks": {
        const result = listOpenTasks(store.snapshot(), openTaskArguments(args));
        return reply(200, { result });
      }
      case "list_due_tasks": {
        const today = localCalendarToday(clock());
        const result = listDueTasks(store.snapshot(), today, taskFilterArguments(args));
        return reply(200, { result });
      }
      case "add_task_note":
        return pendingWriteReply(addTaskNoteOperation(store, args), declared.name);
      case "list_task_notes": {
        const taskId = stringArgument(args, "taskId");
        const result = lookupTaskNotes(store.snapshot(), taskId);
        if (result === OPS_MISSING) return errorReply(404, unknownRecord("task", taskId));
        return reply(200, { result });
      }
      case "create_client":
        return pendingWriteReply(createClientOperation(store, args), declared.name);
      case "create_engagement":
        return pendingWriteReply(createEngagementOperation(store, args), declared.name);
      case "create_project":
        return pendingWriteReply(createProjectOperation(store, args), declared.name);
      case "create_task":
        return pendingWriteReply(createTaskOperation(store, args), declared.name);
      case "create_work_item":
        return pendingWriteReply(createWorkItemOperation(store, args), declared.name);
      case "create_meeting":
        return pendingWriteReply(createMeetingOperation(store, args), declared.name);
      case "set_task_status":
        return pendingWriteReply(setTaskStatusOperation(store, args), declared.name);
      case "patch_task":
        return pendingWriteReply(patchTaskOperation(store, args), declared.name);
      case "patch_work_item":
        return pendingWriteReply(patchWorkItemOperation(store, args), declared.name);
      case "patch_meeting":
        return pendingWriteReply(patchMeetingOperation(store, args), declared.name);
      case "set_work_item_state":
        return pendingWriteReply(setWorkItemStateOperation(store, args), declared.name);
      case "set_client_rate":
        return pendingWriteReply(setClientRateOperation(store, args), declared.name);
      case "set_engagement_rate":
        return pendingWriteReply(setEngagementRateOperation(store, args), declared.name);
      case "attach_transcript":
        return pendingWriteReply(attachTranscriptOperation(store, args), declared.name);
      case "create_time_entry":
        return pendingWriteReply(createTimeEntryOperation(store, args), declared.name);
      case "update_time_entry":
        return pendingWriteReply(updateTimeEntryOperation(store, args), declared.name);
      case "set_time_entries_invoice":
        return pendingWriteReply(setTimeEntriesInvoiceOperation(store, args), declared.name);
      case "clear_time_entry_invoice":
        return pendingWriteReply(clearTimeEntryInvoiceOperation(store, args), declared.name);
      case "start_timer":
        return pendingWriteReply(startTimerOperation(store, args), declared.name);
      case "pause_timer":
        return pendingWriteReply(pauseTimerOperation(store), declared.name);
      case "resume_timer":
        return pendingWriteReply(resumeTimerOperation(store), declared.name);
      case "stop_timer":
        return pendingWriteReply(stopTimerOperation(store, args), declared.name);
      case "get_running_timer": {
        try {
          return reply(200, { result: getRunningTimerOperation(store, clock()) });
        } catch (error) {
          if (error instanceof ValidationError) return errorReply(400, validationReason(error, declared.name));
          throw error;
        }
      }
      case "build_invoice_memo": {
        try {
          return reply(200, { result: buildInvoiceMemoOperation(store, args) });
        } catch (error) {
          if (error instanceof ValidationError) return errorReply(400, validationReason(error, declared.name));
          throw error;
        }
      }
      case "list_time_entries": {
        try {
          return reply(200, { result: listTimeEntriesOperation(store, args) });
        } catch (error) {
          if (error instanceof ValidationError) return errorReply(400, validationReason(error, declared.name));
          throw error;
        }
      }
      default:
        return errorReply(400, OPS_UNKNOWN_OPERATION);
    }
  } catch (error) {
    if (error instanceof MissingRecordError) return errorReply(404, "Not found.");
    return errorReply(500, OPS_GENERIC_FAILURE);
  }
}
