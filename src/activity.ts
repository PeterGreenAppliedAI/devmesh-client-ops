/**
 * Activity journal storage: the persisted record shape and its strict
 * validation. Recording events is not part of this module yet; it only defines
 * what a stored event is and how the journal and its counter are validated, so
 * that a document carrying a journal can be read and written faithfully.
 */
import {
  clone,
  deepFreeze,
  ValidationError,
  type Client,
  type Engagement,
  type Meeting,
  type Project,
  type Task,
  type WorkItem,
} from "./model.ts";
import { isEffectivelyArchived, type ArchiveState } from "./archive.ts";
import {
  ENGAGEMENT_STATUSES,
  ITEM_STATES,
  TASK_STATUSES,
  type EngagementStatus,
  type ItemState,
  type TaskStatus,
} from "./model.ts";

/** The actions a journal event can describe. */
export type ActivityAction = "create" | "edit" | "archive" | "restore";
export const ACTIVITY_ACTIONS: readonly ActivityAction[] = [
  "create",
  "edit",
  "archive",
  "restore",
];

/** The record families a journal event can target. */
export type ActivityTargetKind =
  | "client"
  | "engagement"
  | "project"
  | "task"
  | "item"
  | "meeting";
export const ACTIVITY_TARGET_KINDS: readonly ActivityTargetKind[] = [
  "client",
  "engagement",
  "project",
  "task",
  "item",
  "meeting",
];

/**
 * The ordered edit fields each record family offers, written once and shared by
 * the identifiers below and by the parser's order check. The sequences are
 * closed: a stored detail names a subset of its own family's sequence, in this
 * order, and nothing else.
 */
const ACTIVITY_EDIT_FIELDS = {
  client: [
    "name",
    "background",
    "contacts",
    "stakeholders",
    "requirements",
    "objectives",
    "hourlyRate",
  ],
  engagement: ["status", "name", "objectives", "hourlyRate", "roundingRule"],
  project: ["status", "name", "objectives"],
  task: ["status", "title", "priority", "owner", "dueDate", "context", "projectId"],
  item: ["state", "kind", "title", "context", "projectId"],
  meeting: ["title", "date", "notes", "projectId"],
} as const satisfies Record<ActivityTargetKind, readonly string[]>;

/**
 * The detail an ordinary edit earned: the changed field identifiers in the
 * family's own order, and, only when a workflow field (`status` or `state`)
 * changed, the validated destination the replacement holds. A comparison of
 * two validated records only: identity, ancestry, archive flags, `finishedOn`
 * and task note arrays are outside the allowlist, and strict inequality keeps a
 * zero rate distinct from an absent one. An empty difference is undefined.
 */
export function changedEditDetail(
  targetKind: ActivityTargetKind,
  current: object,
  updated: object,
): { fields: ActivityEditField[]; to?: ActivityDestination } | undefined {
  const before = current as Record<string, unknown>;
  const after = updated as Record<string, unknown>;
  const fields: ActivityEditField[] = [];
  for (const field of ACTIVITY_EDIT_FIELDS[targetKind] as readonly string[]) {
    if (before[field] !== after[field]) fields.push(field as ActivityEditField);
  }
  if (fields.length === 0) return undefined;
  const destination = after.status ?? after.state;
  if (fields.includes("status") || fields.includes("state")) {
    return { fields, to: destination as ActivityDestination };
  }
  return { fields };
}

/** One edit field identifier a stored detail may name. */
export type ActivityEditField =
  | (typeof ACTIVITY_EDIT_FIELDS)[ActivityTargetKind][number]
  | "transcript";

/** The destination a status or state edit moved its target to. */
export type ActivityDestination = EngagementStatus | TaskStatus | ItemState;

/** The longest ordinary field sequence any one target family offers. */
const MAX_EDIT_FIELDS = 7;

/** The destinations each target family's status or state edit may name. */
const ACTIVITY_DESTINATIONS: Partial<Record<ActivityTargetKind, readonly ActivityDestination[]>> = {
  engagement: ENGAGEMENT_STATUSES,
  project: ENGAGEMENT_STATUSES,
  task: TASK_STATUSES,
  item: ITEM_STATES,
};

/**
 * One recorded change: a locally assigned identity, a canonical UTC timestamp,
 * the action performed and the record it targeted. IDs never repeat and are
 * never reused; events are kept in the order they were recorded. An edit may
 * carry the closed, target-specific detail of the fields it changed; a legacy
 * event carries the five keys alone and keeps that exact shape.
 */
export interface ActivityEvent {
  id: number;
  at: string;
  action: ActivityAction;
  targetKind: ActivityTargetKind;
  targetId: string;
  detail?: { fields: readonly ActivityEditField[]; to?: ActivityDestination };
}

/**
 * The record collections an event's target is looked up in. Meetings share the
 * `meeting` kind; their IDs are generated in the same `meeting-N` shape as the
 * other families.
 */
export interface ActivityTargets {
  readonly clients: readonly Client[];
  readonly engagements: readonly Engagement[];
  readonly projects: readonly Project[];
  readonly tasks: readonly Task[];
  readonly items: readonly WorkItem[];
  readonly meetings: readonly Meeting[];
}

const ACTIVITY_EVENT_KEYS = [
  "id",
  "at",
  "action",
  "targetKind",
  "targetId",
] as const;

/** The one optional key an edit event may carry beside the five required ones. */
const ACTIVITY_DETAIL_KEY = "detail";

/** The exact keys a present detail may carry: `fields` and, for a movement, `to`. */
const ACTIVITY_DETAIL_KEYS = ["fields", "to"] as const;

const ISO_INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

/**
 * The stored text is also compared with its own length, so a match cannot hide
 * trailing text: a JavaScript `$` anchor also matches just before a final
 * newline, which would otherwise let a non-canonical value through.
 */
function isCanonicalInstant(text: string): boolean {
  return ISO_INSTANT.test(text) && text.length === 24;
}

function requireText(value: unknown, what: string): string {
  if (typeof value !== "string") {
    throw new ValidationError(`${what} must be a string`);
  }
  return value;
}

/**
 * Accept a canonical UTC timestamp: a calendar date and time with exactly
 * three fractional digits and a trailing `Z`, and a date that exists. The value
 * must already be in that form; a locally offset or otherwise spelled instant
 * is refused rather than normalised, so the stored text is the recorded text.
 */
function requireTimestamp(value: unknown, what: string): string {
  const text = requireText(value, what);
  if (!isCanonicalInstant(text)) {
    throw new ValidationError(`${what} must be a canonical UTC ISO timestamp`);
  }
  const [year, month, day] = text.slice(0, 10).split("-").map(Number);
  const [hour, minute, second] = text.slice(11, 19).split(":").map(Number);
  if (month < 1 || month > 12) {
    throw new ValidationError(`${what} must be a real calendar date`);
  }
  const daysInMonth = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month - 1];
  const leap = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
  const limit = month === 2 && leap ? 29 : daysInMonth;
  if (day < 1 || day > limit || hour > 23 || minute > 59 || second > 59) {
    throw new ValidationError(`${what} must be a real calendar date and time`);
  }
  return text;
}

/**
 * Accept a positive safe integer id strictly below the safe-integer ceiling.
 * The ceiling itself is reserved: an id there cannot be safely represented and
 * the journal counter cannot advance past it, so it is refused as an event id.
 */
function requireEventId(value: unknown, what: string): number {
  if (
    typeof value !== "number" ||
    !Number.isSafeInteger(value) ||
    value < 1 ||
    value >= Number.MAX_SAFE_INTEGER
  ) {
    throw new ValidationError(
      `${what} must be a positive safe integer below the safe-integer ceiling`,
    );
  }
  return value;
}

function requireEnum<T extends string>(
  value: unknown,
  allowed: readonly T[],
  what: string,
): T {
  if (typeof value !== "string" || !allowed.includes(value as T)) {
    throw new ValidationError(`${what} must be one of ${allowed.join(", ")}`);
  }
  return value as T;
}

/**
 * Parse one stored journal event. The keys are exact, the id is a positive safe
 * integer below the ceiling, the timestamp is a canonical UTC instant, and the
 * action and target kind are from their fixed lists. Target existence, meeting
 * archive/restore refusal and id uniqueness need the whole document, so they
 * are checked by `parseActivity`.
 */
export function parseActivityEvent(value: unknown, what = "activity event"): ActivityEvent {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new ValidationError(`${what} must be an object`);
  }
  const record = value as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    if (
      !(ACTIVITY_EVENT_KEYS as readonly string[]).includes(key) &&
      key !== ACTIVITY_DETAIL_KEY
    ) {
      throw new ValidationError(`${what} has unsupported field ${JSON.stringify(key)}`);
    }
  }
  for (const key of ACTIVITY_EVENT_KEYS) {
    if (!(key in record)) {
      throw new ValidationError(`${what} is missing field ${JSON.stringify(key)}`);
    }
  }
  const action = requireEnum(record.action, ACTIVITY_ACTIONS, `${what}.action`);
  const targetKind = requireEnum(
    record.targetKind,
    ACTIVITY_TARGET_KINDS,
    `${what}.targetKind`,
  );
  // A meeting inherits visibility and never carries a flag, so it cannot be
  // archived or restored; such an event is refused rather than kept.
  if (targetKind === "meeting" && (action === "archive" || action === "restore")) {
    throw new ValidationError(
      `${what} cannot ${action} a meeting: meetings are never archived`,
    );
  }
  // Detail is an edit's alone: a create, archive or restore that names it is
  // refused, and an event without it keeps exactly its five keys.
  const hasDetail = Object.hasOwn(record, ACTIVITY_DETAIL_KEY);
  if (hasDetail && action !== "edit") {
    throw new ValidationError(`${what} cannot carry detail: only an edit does`);
  }
  const parsed: ActivityEvent = {
    id: requireEventId(record.id, `${what}.id`),
    at: requireTimestamp(record.at, `${what}.at`),
    action,
    targetKind,
    targetId: requireText(record.targetId, `${what}.targetId`),
  };
  if (hasDetail) {
    parsed.detail = requireEditDetail(record.detail, targetKind, `${what}.detail`);
  }
  return parsed;
}

/**
 * Parse a stored edit detail for one target family. The value is a fresh object
 * carrying exactly `fields` and, for a movement, `to`, and nothing of the input
 * is kept: a client edit names its own fields, a task note is the standalone
 * `["notes"]` sequence and a meeting transcript the standalone
 * `["transcript"]`, and any other list must be a strictly ordered subset of
 * its family's own sequence. A movement (`status` or `state`) requires a
 * destination from that family's enum, and a detail without one refuses a
 * destination outright.
 */
function requireEditDetail(
  value: unknown,
  targetKind: ActivityTargetKind,
  what: string,
): { fields: readonly ActivityEditField[]; to?: ActivityDestination } {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new ValidationError(`${what} must be an object`);
  }
  const record = value as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    if (!(ACTIVITY_DETAIL_KEYS as readonly string[]).includes(key)) {
      throw new ValidationError(`${what} has unsupported field ${JSON.stringify(key)}`);
    }
  }
  if (!Object.hasOwn(record, "fields")) {
    throw new ValidationError(`${what} is missing field \"fields\"`);
  }
  const raw = record.fields;
  if (!Array.isArray(raw)) {
    throw new ValidationError(`${what}.fields must be an array`);
  }
  if (raw.length === 0) {
    throw new ValidationError(`${what}.fields must name at least one field`);
  }
  if (raw.length > MAX_EDIT_FIELDS) {
    throw new ValidationError(`${what}.fields names too many fields`);
  }
  const named: string[] = [];
  for (let index = 0; index < raw.length; index += 1) {
    if (!Object.hasOwn(raw, index)) {
      throw new ValidationError(`${what}.fields must be a dense array of names`);
    }
    const entry: unknown = raw[index];
    if (typeof entry !== "string") {
      throw new ValidationError(`${what}.fields must contain strings only`);
    }
    named.push(entry);
  }
  const fields = orderedEditFields(named, targetKind, what);
  const movements = fields.includes("status") || fields.includes("state");
  const allowed = ACTIVITY_DESTINATIONS[targetKind];
  const carriesTo = Object.hasOwn(record, "to");
  if (!movements) {
    if (carriesTo) {
      throw new ValidationError(`${what} cannot carry a destination without a status or state`);
    }
    return { fields };
  }
  if (allowed === undefined) {
    throw new ValidationError(`${what} cannot name a destination for a ${targetKind}`);
  }
  const to = requireEnum(record.to, allowed, `${what}.to`);
  return { fields, to };
}

/**
 * Check one family's field list against its closed sequence. The task note and
 * the meeting transcript are standalone sequences of their own; every other
 * list is a strictly increasing subset of the family's ordered tuple, which
 * refuses an unknown field, a field from another family, a duplicate and any
 * out-of-order list at once.
 */
function orderedEditFields(
  named: readonly string[],
  targetKind: ActivityTargetKind,
  what: string,
): readonly ActivityEditField[] {
  if (named.length === 1) {
    const single = named[0];
    if (single === "transcript") {
      if (targetKind !== "meeting") {
        throw new ValidationError(`${what}.fields names transcript, which only a meeting has`);
      }
      return ["transcript"];
    }
    if (single === "notes" && targetKind === "task") {
      return ["notes"];
    }
  }
  const sequence = ACTIVITY_EDIT_FIELDS[targetKind] as readonly string[];
  const fields: ActivityEditField[] = [];
  let previous = -1;
  for (const entry of named) {
    const position = sequence.indexOf(entry);
    if (position === -1) {
      throw new ValidationError(
        `${what}.fields names ${JSON.stringify(entry)}, which a ${targetKind} edit does not offer`,
      );
    }
    if (position <= previous) {
      throw new ValidationError(
        `${what}.fields must be distinct and in ${targetKind} order`,
      );
    }
    previous = position;
    fields.push(entry as ActivityEditField);
  }
  return fields;
}

function targetExists(
  targets: ActivityTargets,
  targetKind: ActivityTargetKind,
  id: string,
): boolean {
  const ids = new Set<string>();
  for (const record of targets[`${targetKind}s` as keyof ActivityTargets]) {
    ids.add(record.id);
  }
  return ids.has(id);
}

/**
 * Parse a stored journal and its counter against the document's records. Every
 * event is validated strictly; ids are unique, and every target must exist.
 * Events are not required to be stored in id order: identity is the id, and
 * uniqueness is what the counter has to cover. The counter is a positive safe
 * integer, the ceiling included, that is greater than every event id, so the
 * next allocation cannot reproduce one; a counter at the ceiling therefore
 * means the journal is exhausted, and allocation there is refused. The
 * returned events are detached and frozen.
 */
export function parseActivity(
  value: unknown,
  nextActivityId: unknown,
  targets: ActivityTargets,
): { activity: readonly ActivityEvent[]; nextActivityId: number } {
  if (!Array.isArray(value)) {
    throw new ValidationError("activity must be an array");
  }
  const seen = new Set<number>();
  const events = value.map((raw, index) => {
    const event = parseActivityEvent(raw, `activity[${index}]`);
    if (seen.has(event.id)) {
      throw new ValidationError(
        `activity contains duplicate id ${JSON.stringify(event.id)}`,
      );
    }
    if (!targetExists(targets, event.targetKind, event.targetId)) {
      throw new ValidationError(
        `activity[${index}] references missing ${event.targetKind} ${JSON.stringify(event.targetId)}`,
      );
    }
    seen.add(event.id);
    return event;
  });
  const highest = events.reduce((max, event) => Math.max(max, event.id), 0);
  if (
    typeof nextActivityId !== "number" ||
    !Number.isSafeInteger(nextActivityId) ||
    nextActivityId < 1
  ) {
    throw new ValidationError("nextActivityId must be a positive safe integer");
  }
  if (nextActivityId <= highest) {
    throw new ValidationError(
      `nextActivityId cannot safely advance past existing event id ${highest}`,
    );
  }
  return { activity: deepFreeze(clone(events)), nextActivityId };
}

/** The number of journal events a committed workspace retains. */
export const ACTIVITY_RETENTION_LIMIT = 5000;

/**
 * The journal prefix a snapshot or a saved document exposes: the last
 * `ACTIVITY_RETENTION_LIMIT` events in their stored array order. Validation
 * always reads the whole journal first; this helper only selects which
 * already-validated events are exposed or written. An array at or below the
 * limit is returned unchanged, so a short journal keeps every event.
 */
export function retainedActivity(
  events: readonly ActivityEvent[],
): readonly ActivityEvent[] {
  return events.length <= ACTIVITY_RETENTION_LIMIT
    ? events
    : events.slice(events.length - ACTIVITY_RETENTION_LIMIT);
}

/**
 * Allocate the next journal event id and advance the counter. Allocation needs
 * room to advance: a counter at the safe-integer ceiling cannot produce a
 * further id, so it is refused and the state is left unchanged. The caller
 * owns the state passed in; this function never captures an event or writes
 * one to disk, it only hands out the next identity.
 */
export function allocateActivityId(
  state: { activity: readonly ActivityEvent[]; nextActivityId: number },
): number {
  const next = state.nextActivityId;
  if (!Number.isSafeInteger(next) || next < 1 || next >= Number.MAX_SAFE_INTEGER) {
    throw new ValidationError(
      "Cannot allocate an activity event id: the journal counter cannot advance safely",
    );
  }
  if (state.activity.some((event) => event.id === next)) {
    throw new ValidationError(
      `Cannot allocate an activity event id: ${next} is already used`,
    );
  }
  state.nextActivityId = next + 1;
  return next;
}

/** The number of events the recent-activity view keeps. */
export const RECENT_ACTIVITY_LIMIT = 20;

/**
 * The stored snapshot an activity view reads: the records, the journal (absent
 * meaning empty) and enough of the hierarchy to resolve archival ancestry.
 */
export interface ActivityView {
  readonly clients: readonly Client[];
  readonly engagements: readonly Engagement[];
  readonly projects: readonly Project[];
  readonly tasks: readonly Task[];
  readonly items: readonly WorkItem[];
  readonly meetings: readonly Meeting[];
  readonly activity?: readonly ActivityEvent[];
}

/**
 * Resolve the current record an event targets, by the target's family. A record
 * that no longer exists is not resolved; a meeting never carries a flag but
 * still inherits its parents' visibility.
 */
function currentTarget(
  view: ActivityView,
  event: ActivityEvent,
): Client | Engagement | Project | Task | WorkItem | Meeting | undefined {
  const records = view[`${event.targetKind}s` as keyof ActivityView] as
    | readonly { id: string }[]
    | undefined;
  return records?.find((record) => record.id === event.targetId) as
    | Client
    | Engagement
    | Project
    | Task
    | WorkItem
    | Meeting
    | undefined;
}

/**
 * Select the latest visible activity: events whose current target exists and is
 * not effectively archived, resolved against the current records and their
 * current ancestry (never the historical names, links or flags). Events are
 * ordered by timestamp descending, then by event id descending, and the first
 * 20 are kept. There is no date cutoff, and an absent or empty journal yields
 * an empty list. The result is detached and frozen.
 */
export function selectRecentActivity(
  snapshot: ActivityView,
): readonly ActivityEvent[] {
  const journal = snapshot.activity ?? [];
  const archiveState: ArchiveState = snapshot;
  const visible = journal.filter((event) => {
    const target = currentTarget(snapshot, event);
    if (target === undefined) return false;
    return !isEffectivelyArchived(archiveState, target);
  });
  // Timestamps are canonical, equal-length UTC instants, so the stored text
  // compares chronologically as well as lexically.
  const ordered = [...visible].sort((a, b) => {
    if (a.at !== b.at) return a.at < b.at ? 1 : -1;
    return b.id - a.id;
  });
  return deepFreeze(clone(ordered.slice(0, RECENT_ACTIVITY_LIMIT)));
}
