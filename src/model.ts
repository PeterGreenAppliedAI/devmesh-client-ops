/** Record types and validation for the internal client operations workspace. */

export type EngagementStatus = "planned" | "active" | "on_hold" | "completed";
export type ProjectStatus = EngagementStatus;

export const ENGAGEMENT_STATUSES: readonly EngagementStatus[] = [
  "planned",
  "active",
  "on_hold",
  "completed",
];

/** The rounding a worked minute count takes before hours or money derive from it. */
export type RoundingRule = "none" | "quarter_hour" | "half_hour" | "whole_hour";

/** Every rounding rule the workspace accepts, in the order the forms offer them. */
export const ROUNDING_RULES: readonly RoundingRule[] = [
  "none",
  "quarter_hour",
  "half_hour",
  "whole_hour",
];

export interface Client {
  id: string;
  name: string;
  background: string;
  contacts: string;
  stakeholders: string;
  requirements: string;
  objectives: string;
  /** Optional hourly billing rate in dollars; absent means unset. */
  hourlyRate?: number;
  /** True when the record is archived; false or absent means active. */
  archived?: boolean;
}

export interface Engagement {
  id: string;
  clientId: string;
  name: string;
  objectives: string;
  status: EngagementStatus;
  /** Optional hourly billing rate in dollars; absent means unset. */
  hourlyRate?: number;
  /** The rounding rule the engagement uses; absent is read as quarter_hour. */
  roundingRule?: RoundingRule;
  /** True when the record is archived; false or absent means active. */
  archived?: boolean;
}

export interface Project {
  id: string;
  engagementId: string;
  name: string;
  objectives: string;
  status: ProjectStatus;
  /** True when the record is archived; false or absent means active. */
  archived?: boolean;
}

/** The record family a structured diagnostic names. */
export type RecordFamily =
  | "client"
  | "engagement"
  | "project"
  | "task"
  | "work item"
  | "meeting"
  | "time entry";

/** The reasons a record field refusal carries as structured information. */
export type RecordFieldReason =
  | "required"
  | "invalid_choice"
  | "invalid_date"
  | "invalid_project_id"
  | "negative_rate"
  | "invalid_rate_precision"
  | "invalid_field"
  | "blank_confirmed_description"
  | "multiline_description";

/** A refused record field: its family, exact field key and reason. */
export type RecordFieldDiagnostic =
  | {
      readonly kind: "record_field";
      readonly family: RecordFamily;
      readonly field: string;
      readonly reason: Exclude<RecordFieldReason, "invalid_choice">;
    }
  | {
      readonly kind: "record_field";
      readonly family: RecordFamily;
      readonly field: string;
      readonly reason: "invalid_choice";
      /** The ordered vocabulary the field offers. */
      readonly allowed: readonly string[];
    };

/** The stable reasons a timer control refusal carries. */
export type TimerFieldReason =
  | "running_end_before_start"
  | "running_end_after_now"
  | "saved_end_before_start"
  | "saved_end_after_bound"
  | "multiline_text";

/** A refused timer control: its control key and stable reason. */
export interface TimerFieldDiagnostic {
  readonly kind: "timer_field";
  /** The submitted control key the refusal concerns. */
  readonly field: string;
  readonly reason: TimerFieldReason;
}

/** Build the structured identity of one refused timer control. */
export function timerFieldDiagnostic(field: string, reason: TimerFieldReason): TimerFieldDiagnostic {
  return { kind: "timer_field", field, reason };
}

/** A referenced record that does not exist: its family and exact decoded id. */
export interface MissingRecordDiagnostic {
  readonly kind: "missing_record";
  readonly family: RecordFamily;
  readonly id: string;
}

/** The placement control a placement refusal names. */
export type PlacementSelector = "clientId" | "engagementId" | "projectId";

/** The reasons one placement resolver or parent check reports. */
export type PlacementReason =
  | "missing_placement"
  | "blank_selector"
  | "zero_eligible_engagements"
  | "ambiguous_client"
  | "conflicting_parents"
  | "blank_link"
  | "blank_work_link"
  | "link_mismatch";

/**
 * A placement resolution refusal: its reason, the selector it concerns, the
 * record family, the exact supplied identifier, the ambiguous client and the
 * conflicting link identities the refusal compared.
 */
export interface PlacementDiagnostic {
  readonly kind: "placement";
  readonly reason: PlacementReason;
  /** The submitted control the refusal concerns, when one is named. */
  readonly selector?: PlacementSelector | string;
  /** The record family the refusal names, when one is named. */
  readonly family?: RecordFamily;
  /** The exact supplied identifier the refusal compared. */
  readonly id?: string;
  /** The client whose engagements made the choice ambiguous. */
  readonly clientId?: string;
  /** Every link identity the refusal compared: supplied ones then the stored one. */
  readonly links?: readonly string[];
}

/**
 * The stable reasons a transcript submission refusal carries as structured
 * information: the submission-only decisions the shared record vocabulary
 * cannot express without ambiguity.
 */
export type TranscriptFieldReason =
  | "project_outside_engagement"
  | "omitted_create_controls"
  | "conflicting_assertion"
  | "source_exclusivity"
  | "input_refused"
  | "blank_date";

/**
 * A transcript submission refusal: its stable reason and the exact context the
 * validation boundary knew: the submitted project and engagement scope, the
 * omitted create controls in title/date order, the asserted key and compared
 * identities, the source kind, or the adapter's refusal code.
 */
export interface TranscriptFieldDiagnostic {
  readonly kind: "transcript_field";
  readonly reason: TranscriptFieldReason;
  /** The visible control the refusal is shown beside, when one is known. */
  readonly field?: string;
  /** The omitted create controls, in title/date order. */
  readonly missing?: readonly string[];
  /** The asserted control key a conflicting assertion named. */
  readonly assertedKey?: string;
  /** The supplied value a refusal compared (an assertion or exclusivity kind). */
  readonly supplied?: string;
  /** The derived value a conflicting assertion compared against. */
  readonly expected?: string;
  /** The exact submitted project id the scope check refused. */
  readonly projectId?: string;
  /** The engagement scope the submitted project id was checked against. */
  readonly engagementId?: string;
  /** Which transcript source an input refusal concerns. */
  readonly source?: "paste" | "file";
  /** The adapter's classified refusal code for a content refusal. */
  readonly code?: string;
}

/** Structured validation information carried beside the readable message. */
export type ValidationDiagnostic =
  | RecordFieldDiagnostic
  | MissingRecordDiagnostic
  | PlacementDiagnostic
  | TimerFieldDiagnostic
  | TranscriptFieldDiagnostic;

/** The record family and exact field key a validator is reporting on. */
export interface RecordFieldContext {
  readonly family: RecordFamily;
  readonly field: string;
}

/** Build a record-field diagnostic when a validator knows its context. */
export function recordFieldDiagnostic(
  context: RecordFieldContext | undefined,
  reason: Exclude<RecordFieldReason, "invalid_choice">,
): RecordFieldDiagnostic | undefined {
  return context === undefined ? undefined : { kind: "record_field", family: context.family, field: context.field, reason };
}

/** Build an invalid-choice diagnostic carrying the ordered allowed values. */
export function choiceDiagnostic(
  context: RecordFieldContext | undefined,
  allowed: readonly string[],
): RecordFieldDiagnostic | undefined {
  return context === undefined
    ? undefined
    : { kind: "record_field", family: context.family, field: context.field, reason: "invalid_choice", allowed: [...allowed] };
}

/** Error raised when a record or one of its fields is invalid. */
export class ValidationError extends Error {
  /** Structured reason and field identity, when the thrower knows them. */
  readonly diagnostic?: ValidationDiagnostic;

  constructor(message: string, diagnostic?: ValidationDiagnostic) {
    super(message);
    this.name = "ValidationError";
    this.diagnostic = diagnostic;
  }
}

/** Error raised when a referenced record does not exist. */
export class MissingRecordError extends Error {
  /** Structured identity of a missing time entry, when the thrower knows it. */
  readonly record?: { readonly kind: "time entry"; readonly id: string };
  /** Structured family and exact id of the record that is missing. */
  readonly diagnostic?: ValidationDiagnostic;

  constructor(
    message: string,
    record?: { readonly kind: "time entry"; readonly id: string },
    diagnostic?: ValidationDiagnostic,
  ) {
    super(message);
    this.name = "MissingRecordError";
    this.record = record;
    this.diagnostic = diagnostic;
  }
}

/** Error raised when the data directory is already owned by another writer. */
export class BusyStoreError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "BusyStoreError";
  }
}

/** Error raised when persisted data cannot be read, parsed, written or owned. */
export class PersistenceError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "PersistenceError";
  }
}

function requireObject(value: unknown, what: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new ValidationError(`${what} must be an object`);
  }
  return value as Record<string, unknown>;
}

function requireExactKeys(
  record: Record<string, unknown>,
  keys: readonly string[],
  what: string,
): void {
  for (const key of Object.keys(record)) {
    if (!keys.includes(key)) {
      throw new ValidationError(`${what} has unsupported field ${JSON.stringify(key)}`);
    }
  }
}

function requireText(value: unknown, what: string, context?: RecordFieldContext): string {
  if (typeof value !== "string") {
    throw new ValidationError(`${what} must be a string`, recordFieldDiagnostic(context, "invalid_field"));
  }
  return value;
}

function requireName(value: unknown, what: string, context: RecordFieldContext): string {
  if (typeof value !== "string") {
    throw new ValidationError(`${what} must be a string`, recordFieldDiagnostic(context, "invalid_field"));
  }
  if (value.trim() === "") {
    throw new ValidationError(`${what} must be nonblank`, recordFieldDiagnostic(context, "required"));
  }
  return value;
}

function requireStatus(
  value: unknown,
  what: string,
  context: RecordFieldContext,
): EngagementStatus {
  if (typeof value !== "string" || !ENGAGEMENT_STATUSES.includes(value as EngagementStatus)) {
    throw new ValidationError(
      `${what} must be one of ${ENGAGEMENT_STATUSES.join(", ")}`,
      choiceDiagnostic(context, ENGAGEMENT_STATUSES),
    );
  }
  return value as EngagementStatus;
}

/**
 * Accept an optional archival flag. The flag is only ever boolean; `true`
 * marks a record archived and `false` means active. A stored document may
 * spell active either as an absent flag or as `false`; both are read as
 * active. Removing the flag from a record is `setArchived(false)`'s job, not
 * the parser's, so a stored `false` is accepted rather than refused.
 */
function optionalArchived(
  value: unknown,
  what: string,
  context: RecordFieldContext,
): boolean | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "boolean") {
    throw new ValidationError(`${what} must be a boolean`, recordFieldDiagnostic(context, "invalid_field"));
  }
  return value;
}

/**
 * Accept an absent completion date, and a present one only on a record that is
 * in its finished state: a done task or a closed work item. The field is
 * server-owned, so a caller can never supply one; a stored undated finished
 * record stays valid and no date is invented for it.
 */
function optionalFinishedOn(
  value: unknown,
  what: string,
  finished: boolean,
  context: RecordFieldContext,
): string | undefined {
  if (value === undefined) return undefined;
  const date = requireDate(value, what, context);
  if (!finished) {
    throw new ValidationError(
      `${what} is only valid on a finished record`,
      recordFieldDiagnostic(context, "invalid_field"),
    );
  }
  return date;
}

/** Keep the archival flag when one is given; otherwise the field is absent. */
function withArchived<T extends { archived?: boolean }>(
  record: T,
  archived: boolean | undefined,
): T {
  if (archived !== undefined) record.archived = archived;
  return record;
}

/** Require one of the four supported rounding rules. */
export function requireRoundingRule(
  rule: unknown,
  context?: RecordFieldContext,
): RoundingRule {
  if (typeof rule !== "string" || !(ROUNDING_RULES as readonly string[]).includes(rule)) {
    throw new ValidationError(
      `rule must be one of ${ROUNDING_RULES.join(", ")}`,
      choiceDiagnostic(context, ROUNDING_RULES),
    );
  }
  return rule as RoundingRule;
}

/**
 * The integer cents a rate spells, read from the number's own decimal text
 * rather than from binary multiplication, so `0.29` is 29 cents and not a
 * sub-cent rate. A rate is nonnegative, finite and carries at most two decimal
 * places; exponent notation is expanded before the cents are counted.
 */
function rateCentsFor(
  rate: unknown,
  subject: string,
  context?: RecordFieldContext,
): bigint {
  if (typeof rate !== "number" || !Number.isFinite(rate)) {
    throw new ValidationError(
      `${subject} must be a finite number or null`,
      recordFieldDiagnostic(context, "invalid_field"),
    );
  }
  if (rate < 0) {
    throw new ValidationError(
      `${subject} must not be negative`,
      recordFieldDiagnostic(context, "negative_rate"),
    );
  }
  const match = /^(\d+)(?:\.(\d+))?(?:e([+-]?\d+))?$/i.exec(String(rate));
  if (match === null) {
    throw new ValidationError(
      `${subject} must be a nonnegative number with at most two decimal places`,
      recordFieldDiagnostic(context, "invalid_field"),
    );
  }
  const fraction = match[2] ?? "";
  const exponent = match[3] === undefined ? 0 : Number(match[3]);
  const digits = BigInt(match[1] + fraction);
  const scale = fraction.length - exponent;
  if (scale <= 2) return digits * 10n ** BigInt(2 - scale);
  const divisor = 10n ** BigInt(scale - 2);
  if (digits % divisor !== 0n) {
    throw new ValidationError(
      `${subject} must have at most two decimal places`,
      recordFieldDiagnostic(context, "invalid_rate_precision"),
    );
  }
  return digits / divisor;
}

export function requireRateCents(rate: unknown): bigint {
  return rateCentsFor(rate, "rate");
}

/**
 * Report a supplied client or engagement hourly rate with its field name,
 * keeping the shared numeric reasons.
 */
function requireHourlyRate(value: unknown, what: string, context: RecordFieldContext): number {
  if (value === null) {
    throw new ValidationError(
      `${what} must be a finite number when supplied`,
      recordFieldDiagnostic(context, "invalid_field"),
    );
  }
  rateCentsFor(value, what, context);
  return value as number;
}

const CLIENT_KEYS = [
  "id",
  "name",
  "background",
  "contacts",
  "stakeholders",
  "requirements",
  "objectives",
  "hourlyRate",
  "archived",
] as const;
const ENGAGEMENT_KEYS = [
  "id",
  "clientId",
  "name",
  "objectives",
  "status",
  "hourlyRate",
  "roundingRule",
  "archived",
] as const;
const PROJECT_KEYS = [
  "id",
  "engagementId",
  "name",
  "objectives",
  "status",
  "archived",
] as const;

export function parseClient(value: unknown, what = "client"): Client {
  const record = requireObject(value, what);
  requireExactKeys(record, CLIENT_KEYS, what);
  const family: RecordFamily = "client";
  return withArchived<Client>(
    {
      id: requireName(record.id, `${what}.id`, { family, field: "id" }),
      name: requireName(record.name, `${what}.name`, { family, field: "name" }),
      background: requireText(record.background, `${what}.background`, { family, field: "background" }),
      contacts: requireText(record.contacts, `${what}.contacts`, { family, field: "contacts" }),
      stakeholders: requireText(record.stakeholders, `${what}.stakeholders`, { family, field: "stakeholders" }),
      requirements: requireText(record.requirements, `${what}.requirements`, { family, field: "requirements" }),
      objectives: requireText(record.objectives, `${what}.objectives`, { family, field: "objectives" }),
      ...(record.hourlyRate === undefined
        ? {}
        : {
            hourlyRate: requireHourlyRate(record.hourlyRate, `${what}.hourlyRate`, {
              family,
              field: "hourlyRate",
            }),
          }),
    },
    optionalArchived(record.archived, `${what}.archived`, { family, field: "archived" }),
  );
}

export function parseEngagement(value: unknown, what = "engagement"): Engagement {
  const record = requireObject(value, what);
  requireExactKeys(record, ENGAGEMENT_KEYS, what);
  const family: RecordFamily = "engagement";
  const fields: Engagement = {
    id: requireName(record.id, `${what}.id`, { family, field: "id" }),
    clientId: requireName(record.clientId, `${what}.clientId`, { family, field: "clientId" }),
    name: requireName(record.name, `${what}.name`, { family, field: "name" }),
    objectives: requireText(record.objectives, `${what}.objectives`, { family, field: "objectives" }),
    status: requireStatus(record.status, `${what}.status`, { family, field: "status" }),
    roundingRule:
      record.roundingRule === undefined
        ? "quarter_hour"
        : requireRoundingRule(record.roundingRule, { family, field: "roundingRule" }),
  };
  if (record.hourlyRate !== undefined) {
    fields.hourlyRate = requireHourlyRate(record.hourlyRate, `${what}.hourlyRate`, {
      family,
      field: "hourlyRate",
    });
  }
  // Keep one consistent property order so equivalent records compare equal.
  const ordered: Engagement = {
    id: fields.id,
    clientId: fields.clientId,
    name: fields.name,
    objectives: fields.objectives,
    status: fields.status,
    ...(fields.hourlyRate === undefined ? {} : { hourlyRate: fields.hourlyRate }),
    roundingRule: fields.roundingRule,
  };
  return withArchived<Engagement>(
    ordered,
    optionalArchived(record.archived, `${what}.archived`, { family, field: "archived" }),
  );
}

export function parseProject(value: unknown, what = "project"): Project {
  const record = requireObject(value, what);
  requireExactKeys(record, PROJECT_KEYS, what);
  const family: RecordFamily = "project";
  return withArchived<Project>(
    {
      id: requireName(record.id, `${what}.id`, { family, field: "id" }),
      engagementId: requireName(record.engagementId, `${what}.engagementId`, {
        family,
        field: "engagementId",
      }),
      name: requireName(record.name, `${what}.name`, { family, field: "name" }),
      objectives: requireText(record.objectives, `${what}.objectives`, { family, field: "objectives" }),
      status: requireStatus(record.status, `${what}.status`, { family, field: "status" }),
    },
    optionalArchived(record.archived, `${what}.archived`, { family, field: "archived" }),
  );
}

/** Freeze an array (and nested plain objects) so snapshots cannot be mutated. */
export function deepFreeze<T>(value: T): T {
  if (Array.isArray(value)) {
    for (const item of value) deepFreeze(item);
    return Object.freeze(value) as T;
  }
  if (typeof value === "object" && value !== null) {
    for (const item of Object.values(value)) deepFreeze(item);
    return Object.freeze(value) as T;
  }
  return value;
}

export function clone<T>(value: T): T {
  return structuredClone(value);
}

export type TaskStatus = "open" | "in_progress" | "waiting" | "done";
export const TASK_STATUSES: readonly TaskStatus[] = ["open", "in_progress", "waiting", "done"];
/**
 * The statuses a stored document may carry. Schema 5 added `waiting`; the
 * legacy schemas 1, 3 and 4 keep their old status rules, so a task in a legacy
 * document must still hold one of the three original statuses.
 */
export const LEGACY_TASK_STATUSES: readonly TaskStatus[] = ["open", "in_progress", "done"];
/**
 * The statuses the task form offers. Every status is offered, `waiting`
 * included: the boards expose waiting as its own group, so the task form no
 * longer holds a temporary gate against it.
 */
export const TASK_FORM_STATUSES: readonly TaskStatus[] = ["open", "in_progress", "waiting", "done"];

/**
 * The assertions a board movement may make about the target record before it
 * is moved. Each supplied id must equal the current stored record's link; an
 * absent project link compares as the empty string, so a caller can assert
 * that a task belongs to no project.
 */
export interface TaskIdentityExpectation {
  id?: string;
  clientId?: string;
  engagementId?: string;
  projectId?: string;
}

export type TaskPriority = "low" | "normal" | "high";
export const TASK_PRIORITIES: readonly TaskPriority[] = ["low", "normal", "high"];

export type ItemKind =
  | "decision"
  | "question"
  | "blocker"
  | "commitment"
  | "waiting"
  | "follow_up";
export const ITEM_KINDS: readonly ItemKind[] = [
  "decision",
  "question",
  "blocker",
  "commitment",
  "waiting",
  "follow_up",
];

export type ItemState = "open" | "closed";
export const ITEM_STATES: readonly ItemState[] = ["open", "closed"];

export interface Task {
  id: string;
  clientId: string;
  engagementId: string;
  projectId?: string;
  title: string;
  status: TaskStatus;
  priority: TaskPriority;
  owner: string;
  dueDate?: string;
  context: string;
  /** True when the record is archived; false or absent means active. */
  archived?: boolean;
  /**
   * The local calendar day the task entered `done`, as YYYY-MM-DD. The store
   * owns the field; an undated legacy done record is valid without it.
   */
  finishedOn?: string;
  /**
   * The task's optional dated log, newest first. An absent key means no notes
   * have been recorded, and the omission is preserved when the record is
   * parsed or saved again.
   */
  notes?: readonly TaskNote[];
}

/** One dated note in a task's append-only log. */
export interface TaskNote {
  /** The note's text exactly as stored; it is never trimmed. */
  text: string;
  /** The canonical 24-character UTC instant the note was added. */
  at: string;
}

export interface WorkItem {
  id: string;
  clientId: string;
  engagementId: string;
  projectId?: string;
  kind: ItemKind;
  title: string;
  context: string;
  state: ItemState;
  /** True when the record is archived; false or absent means active. */
  archived?: boolean;
  /**
   * The local calendar day the item entered `closed`, as YYYY-MM-DD. The store
   * owns the field; an undated legacy closed record is valid without it.
   */
  finishedOn?: string;
}

export interface Meeting {
  id: string;
  clientId: string;
  engagementId: string;
  projectId?: string;
  title: string;
  date: string;
  notes: string;
}

/**
 * Report a required date that is not a real YYYY-MM-DD calendar date. The
 * format, the month/day ranges and leap years are all checked, so dates such as
 * 2023-02-29 or 2026-13-01 are refused rather than normalised.
 */
export function requireDate(
  value: unknown,
  what: string,
  context?: RecordFieldContext,
): string {
  if (typeof value !== "string") {
    throw new ValidationError(
      `${what} must be a string`,
      recordFieldDiagnostic(context, "invalid_field"),
    );
  }
  const text = value;
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(text);
  if (!match) {
    throw new ValidationError(
      `${what} must be a YYYY-MM-DD date`,
      recordFieldDiagnostic(context, "invalid_date"),
    );
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (month < 1 || month > 12) {
    throw new ValidationError(
      `${what} must be a real calendar date`,
      recordFieldDiagnostic(context, "invalid_date"),
    );
  }
  const daysInMonth = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month - 1];
  const leap = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
  const limit = month === 2 && leap ? 29 : daysInMonth;
  if (day < 1 || day > limit) {
    throw new ValidationError(
      `${what} must be a real calendar date`,
      recordFieldDiagnostic(context, "invalid_date"),
    );
  }
  return text;
}

/**
 * Accept an absent optional project link. A project link is either omitted
 * (absent) or a nonblank project id; null is not a way to clear it, an edit
 * clears it only by supplying the `clearProject` flag.
 */
function requireOptionalParentId(
  value: unknown,
  what: string,
  context: RecordFieldContext,
): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string" || value.trim() === "") {
    throw new ValidationError(
      `${what} must be a nonblank project id when supplied`,
      recordFieldDiagnostic(context, "invalid_project_id"),
    );
  }
  return value;
}

/** Accept an absent task due date; a blank date means the field is absent. */
function optionalDate(
  value: unknown,
  what: string,
  context: RecordFieldContext,
): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value === "string" && value.trim() === "") return undefined;
  return requireDate(value, what, context);
}

function requireEnum<T extends string>(
  value: unknown,
  allowed: readonly T[],
  what: string,
  context: RecordFieldContext,
): T {
  if (typeof value !== "string" || !allowed.includes(value as T)) {
    throw new ValidationError(
      `${what} must be one of ${allowed.join(", ")}`,
      choiceDiagnostic(context, allowed),
    );
  }
  return value as T;
}

const TASK_KEYS = [
  "id",
  "clientId",
  "engagementId",
  "projectId",
  "title",
  "status",
  "priority",
  "owner",
  "dueDate",
  "context",
  "archived",
  "finishedOn",
  "notes",
] as const;
const ITEM_KEYS = [
  "id",
  "clientId",
  "engagementId",
  "projectId",
  "kind",
  "title",
  "context",
  "state",
  "archived",
  "finishedOn",
] as const;
const MEETING_KEYS = [
  "id",
  "clientId",
  "engagementId",
  "projectId",
  "title",
  "date",
  "notes",
] as const;

export function parseTask(value: unknown, what = "task"): Task {
  const record = requireObject(value, what);
  requireExactKeys(record, TASK_KEYS, what);
  const family: RecordFamily = "task";
  const field = (name: string): RecordFieldContext => ({ family, field: name });
  const task: Task = {
    id: requireName(record.id, `${what}.id`, field("id")),
    clientId: requireName(record.clientId, `${what}.clientId`, field("clientId")),
    engagementId: requireName(record.engagementId, `${what}.engagementId`, field("engagementId")),
    title: requireName(record.title, `${what}.title`, field("title")),
    status: requireEnum(record.status, TASK_STATUSES, `${what}.status`, field("status")),
    priority: requireEnum(record.priority, TASK_PRIORITIES, `${what}.priority`, field("priority")),
    owner: requireText(record.owner, `${what}.owner`, field("owner")),
    context: requireText(record.context, `${what}.context`, field("context")),
  };
  const projectId = requireOptionalParentId(record.projectId, `${what}.projectId`, field("projectId"));
  if (projectId !== undefined) task.projectId = projectId;
  const dueDate = optionalDate(record.dueDate, `${what}.dueDate`, field("dueDate"));
  if (dueDate !== undefined) task.dueDate = dueDate;
  withArchived(task, optionalArchived(record.archived, `${what}.archived`, field("archived")));
  // A task that never carried a note log keeps the absent key, so parsing and
  // saving a legacy record never invents an empty log; a present log of any
  // other shape, including an explicit undefined or null, is refused whole.
  // The log is attached before `finishedOn` so a completed task keeps the same
  // property order as the record it was parsed from.
  if (Object.hasOwn(record, "notes")) {
    task.notes = parseTaskNotes(record.notes, `${what}.notes`);
  }
  const finishedOn = optionalFinishedOn(
    record.finishedOn,
    `${what}.finishedOn`,
    task.status === "done",
    field("finishedOn"),
  );
  if (finishedOn !== undefined) task.finishedOn = finishedOn;
  return task;
}

/**
 * Accept a task note log: an array of objects with exactly `text` and `at`.
 * The text must be a nonblank string kept exactly as supplied, and the instant
 * must be a canonical 24-character UTC spelling that round-trips through the
 * date's own ISO text. The returned log is a fresh array of fresh notes, sorted
 * newest first by the canonical instant, with equal instants kept in input
 * order; the caller's array and objects are never touched.
 */
function parseTaskNotes(value: unknown, what: string): readonly TaskNote[] {
  if (!Array.isArray(value)) {
    throw new ValidationError(`${what} must be an array`);
  }
  const notes = value.map((entry, index) => requireTaskNote(entry, `${what}[${index}]`));
  return notes.sort((a, b) => (a.at < b.at ? 1 : a.at > b.at ? -1 : 0));
}

/** Validate one stored note and return a fresh detached copy. */
function requireTaskNote(value: unknown, what: string): TaskNote {
  const record = requireObject(value, what);
  requireExactKeys(record, TASK_NOTE_KEYS, what);
  const text = requireText(record.text, `${what}.text`);
  if (text.trim() === "") {
    throw new ValidationError(`${what}.text must be nonblank`);
  }
  return { text, at: requireCanonicalInstant(record.at, `${what}.at`) };
}

/** The exact key list and instant spelling a stored task note carries. */
const TASK_NOTE_KEYS = ["text", "at"] as const;
const CANONICAL_UTC_INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

/**
 * Require a canonical 24-character UTC instant: the fixed-width spelling with
 * exactly three fractional digits, a finite parsed value and an identical
 * `toISOString()` round trip, so an impossible calendar day or a missing digit
 * is refused rather than normalised.
 */
function requireCanonicalInstant(value: unknown, what: string): string {
  const text = requireText(value, what);
  if (!CANONICAL_UTC_INSTANT.test(text)) {
    throw new ValidationError(`${what} must be a canonical UTC instant`);
  }
  const instant = Date.parse(text);
  if (!Number.isFinite(instant)) {
    throw new ValidationError(`${what} must be a real UTC instant`);
  }
  let rebuilt: string;
  try {
    rebuilt = new Date(instant).toISOString();
  } catch {
    throw new ValidationError(`${what} must be a real UTC instant`);
  }
  if (rebuilt !== text) {
    throw new ValidationError(`${what} must be a canonical UTC instant`);
  }
  return text;
}

export function parseWorkItem(value: unknown, what = "work item"): WorkItem {
  const record = requireObject(value, what);
  requireExactKeys(record, ITEM_KEYS, what);
  const family: RecordFamily = "work item";
  const field = (name: string): RecordFieldContext => ({ family, field: name });
  const item: WorkItem = {
    id: requireName(record.id, `${what}.id`, field("id")),
    clientId: requireName(record.clientId, `${what}.clientId`, field("clientId")),
    engagementId: requireName(record.engagementId, `${what}.engagementId`, field("engagementId")),
    kind: requireEnum(record.kind, ITEM_KINDS, `${what}.kind`, field("kind")),
    title: requireName(record.title, `${what}.title`, field("title")),
    context: requireText(record.context, `${what}.context`, field("context")),
    state: requireEnum(record.state, ITEM_STATES, `${what}.state`, field("state")),
  };
  const projectId = requireOptionalParentId(record.projectId, `${what}.projectId`, field("projectId"));
  if (projectId !== undefined) item.projectId = projectId;
  withArchived(item, optionalArchived(record.archived, `${what}.archived`, field("archived")));
  const finishedOn = optionalFinishedOn(
    record.finishedOn,
    `${what}.finishedOn`,
    item.state === "closed",
    field("finishedOn"),
  );
  if (finishedOn !== undefined) item.finishedOn = finishedOn;
  return item;
}

export function parseMeeting(value: unknown, what = "meeting"): Meeting {
  const record = requireObject(value, what);
  requireExactKeys(record, MEETING_KEYS, what);
  const family: RecordFamily = "meeting";
  const field = (name: string): RecordFieldContext => ({ family, field: name });
  const meeting: Meeting = {
    id: requireName(record.id, `${what}.id`, field("id")),
    clientId: requireName(record.clientId, `${what}.clientId`, field("clientId")),
    engagementId: requireName(record.engagementId, `${what}.engagementId`, field("engagementId")),
    title: requireName(record.title, `${what}.title`, field("title")),
    date: requireDate(record.date, `${what}.date`, field("date")),
    notes: requireText(record.notes, `${what}.notes`, field("notes")),
  };
  const projectId = requireOptionalParentId(record.projectId, `${what}.projectId`, field("projectId"));
  if (projectId !== undefined) meeting.projectId = projectId;
  return meeting;
}
