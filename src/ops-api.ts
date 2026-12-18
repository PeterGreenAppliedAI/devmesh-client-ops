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
import { MissingRecordError } from "./store.ts";
import type { Store } from "./store.ts";
import { findOperation, isDeclaredScalar, type OpsOperation } from "./ops-tools.ts";
import { listClientEntries } from "./ops-records.ts";
import {
  OPS_MISSING,
  lookupClient,
  lookupEngagement,
  lookupMeeting,
  lookupProject,
} from "./ops-lookups.ts";

/** One JSON reply the shell writes as `application/json; charset=utf-8`. */
export interface OpsReply {
  readonly status: number;
  readonly body: string;
}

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
 */
function validateArguments(schema: OpsOperation["inputSchema"], value: Record<string, unknown>): string | null {
  const properties = schema.properties;
  for (const key of ownKeys(value)) {
    if (!Object.prototype.hasOwnProperty.call(properties, key)) {
      return `Unknown argument: ${key}.`;
    }
    const declared = properties[key];
    if (!isDeclaredScalar(value[key], declared.type)) {
      return `Argument ${key} must be a ${declared.type}.`;
    }
    // A declared string id is trimmed only to detect a blank one: a lookup
    // compares the supplied string unchanged, because it needs the exact
    // stored identity, so no id is normalised on its way to a handler.
    const supplied = value[key];
    if (declared.type === "string" && typeof supplied === "string" && supplied.trim() === "") {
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

/** Validate the decoded UTF-8 body and return the operation it names. */
function readEnvelope(bytes: Uint8Array): { readonly operation: string; readonly args: Record<string, unknown> } | OpsReply {
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return errorReply(400, "The request body is not valid UTF-8.");
  }
  let envelope: unknown;
  try {
    envelope = JSON.parse(text);
  } catch {
    return errorReply(400, "The request body is not valid JSON.");
  }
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
 * refused with exactly `Unknown operation.`, and a declared string id that is
 * blank is refused with the argument's own name and `400`. Each lookup reads
 * exactly one `store.snapshot()` — the committed state, with no queue and no
 * I/O — and answers its own family result, wrapped as `{ result }`. A lookup
 * that finds no visible target answers `404` with `Unknown <family> <id>.`, an
 * expected `MissingRecordError` answers `404` with the generic `Not found.`,
 * and any other failure answers `500` with a fixed generic reason, so no
 * exception message, path, snapshot, journal or transcript reaches a response.
 */
export function runOperation(store: Store, clock: () => Date, bytes: Uint8Array): OpsReply {
  const envelope = readEnvelope(bytes);
  if ("status" in envelope) return envelope;
  const declared = findOperation(envelope.operation);
  if (declared === undefined) return errorReply(400, OPS_UNKNOWN_OPERATION);
  const invalid = validateArguments(declared.inputSchema, envelope.args);
  if (invalid !== null) return errorReply(400, invalid);
  // The clock is carried for the task operations a later issue adds; the first
  // operation reads no time, so it is read here only when one does.
  void clock;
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
      default:
        return errorReply(400, OPS_UNKNOWN_OPERATION);
    }
  } catch (error) {
    if (error instanceof MissingRecordError) return errorReply(404, "Not found.");
    return errorReply(500, OPS_GENERIC_FAILURE);
  }
}
