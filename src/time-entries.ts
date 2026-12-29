/**
 * Time entries: the durable work ledger. A time entry stores the worked
 * minutes, the billing terms copied from its engagement at creation time and
 * the entry's provenance, while the billed hours and dollar amount are derived
 * by one shared projection. Nothing calculated is ever persisted.
 *
 * The module is pure: it validates create, edit and stored-record shapes and
 * projects an entry, but it reads no clock, snapshot, store or page and never
 * writes anything. Placement resolution, engagement terms, id allocation,
 * parent-chain checks and persistence stay inside the store's write queue.
 */
import {
  recordFieldDiagnostic,
  requireDate,
  requireRateCents,
  requireRoundingRule,
  ValidationError,
  type RecordFieldContext,
  type RoundingRule,
} from "./model.ts";
import { timeAmount, timeHours } from "./time-math.ts";
import { requireTimerPauses } from "./timer-math.ts";
import type { TimerPauseRecord } from "./timer.ts";

/** The exact record identity a time-entry date field carries. */
const ENTRY_DATE_CONTEXT: RecordFieldContext = Object.freeze({ family: "time entry", field: "date" });

/** The exact record identity a time-entry description field carries. */
const ENTRY_DESCRIPTION_CONTEXT: RecordFieldContext = Object.freeze({
  family: "time entry",
  field: "description",
});

/** What kind of work a time entry records. */
export type TimeEntryKind = "meeting" | "build" | "prep" | "research" | "admin";
export const TIME_ENTRY_KINDS: readonly TimeEntryKind[] = [
  "meeting",
  "build",
  "prep",
  "research",
  "admin",
];

/** How the time is billed. */
export type TimeEntryType = "billable" | "bd" | "learning" | "admin_time";
export const TIME_ENTRY_TYPES: readonly TimeEntryType[] = [
  "billable",
  "bd",
  "learning",
  "admin_time",
];

/** Whether the entry is still an editable draft or confirmed. */
export type TimeEntryState = "draft" | "confirmed";
export const TIME_ENTRY_STATES: readonly TimeEntryState[] = ["draft", "confirmed"];

/** Where the entry came from. Timer provenance belongs to the trusted path only. */
export type TimeEntrySource = "manual" | "timer" | "assistant";
export const TIME_ENTRY_SOURCES: readonly TimeEntrySource[] = [
  "manual",
  "timer",
  "assistant",
];

/** The sources an ordinary caller may supply; a timer is created by the store. */
const PUBLIC_SOURCES: readonly TimeEntrySource[] = ["manual", "assistant"];

/**
 * One durable time entry: the stored fields only. Hours and amount are never
 * stored; they are derived by `projectTimeEntry`. A timer entry may also carry
 * its private pause evidence and the original saved end, which end correction
 * reads and ordinary projections omit.
 */
export interface TimeEntry {
  id: string;
  /** The worked calendar day, as YYYY-MM-DD. */
  date: string;
  clientId: string;
  engagementId: string;
  projectId?: string;
  /** The worked minutes actually performed: a positive safe integer. */
  minutes: number;
  kind: TimeEntryKind;
  type: TimeEntryType;
  /**
   * The explicit hourly rate in dollars supplied at creation or by a later
   * edit; null means no rate is set. It is absent on a manual entry that
   * inherited its billing basis, which `inheritedRate` carries instead.
   */
  rate?: number | null;
  /**
   * The historical billing basis a manual entry inherited from its engagement
   * when it carried no explicit override: the engagement's current dollar rate
   * or null when unset. A manual entry carries exactly one of `rate` and
   * `inheritedRate`; no other source carries this field.
   */
  inheritedRate?: number | null;
  /** The rounding rule copied from the engagement at creation time. */
  roundingRule: RoundingRule;
  /** The trimmed single-line description. */
  description: string;
  /** The invoice number; initially empty and a nonempty one locks the entry. */
  invoiceNumber: string;
  state: TimeEntryState;
  source: TimeEntrySource;
  /** Canonical UTC timer start, present only on a trusted timer entry. */
  startedAt?: string;
  /** Canonical UTC timer stop, present only on a trusted timer entry. */
  endedAt?: string;
  /**
   * The private pause history of a stopped timer session: the ordered pairs the
   * stop recorded, absent on an ordinary entry. It is excluded from projections.
   */
  pauseHistory?: readonly TimerPauseRecord[];
  /**
   * The original saved end of a timer entry, retained as the immutable upper
   * bound for a later end correction. It is excluded from projections.
   */
  originalEndedAt?: string;
}

/**
 * The projected view of a time entry: the stored fields plus derived values.
 * The private timer pause evidence, the original saved end and the stored
 * inherited billing basis stay in the stored record and never reach a
 * projection, so they are absent here; `rate` is the effective historical
 * rate selected from whichever billing field the record carries.
 */
export interface TimeEntryView
  extends Omit<TimeEntry, "pauseHistory" | "originalEndedAt" | "inheritedRate"> {
  /** The effective historical hourly rate, or null when no rate is set. */
  rate: number | null;
  /** Present only on a manual entry whose rate was inherited, never stored. */
  readonly rateInherited?: true;
  /** Billed hours: the worked minutes rounded by the entry's rounding rule. */
  readonly hours: number;
  /** The dollar amount earned, or null when no rate is set. */
  readonly amount: number | null;
}

/** The placement and field input shared by a create and a trusted timer stop. */
interface TimeEntryInputBase {
  clientId?: string;
  engagementId?: string;
  projectId?: string;
  date: string;
  minutes: number;
  kind: TimeEntryKind;
  type?: TimeEntryType;
  description?: string;
  /** Omitted inherits the engagement rate; an explicit null leaves it unset. */
  rate?: number | null;
  state?: TimeEntryState;
}

/** Input fields accepted when creating a time entry. */
export interface TimeEntryCreate extends TimeEntryInputBase {
  /** Ordinary creation accepts manual or assistant provenance only. */
  source?: "manual" | "assistant";
}

/**
 * Input accepted by the store's trusted append helper. It adds the timer
 * provenance and its paired canonical timestamps that no ordinary caller may
 * supply.
 */
export interface TimeEntryTrustedCreate extends TimeEntryInputBase {
  source?: TimeEntrySource;
  startedAt?: string;
  endedAt?: string;
  /** Private pause evidence recorded by a timer stop, never supplied ordinarily. */
  pauseHistory?: readonly TimerPauseRecord[];
  /** The original saved end a timer stop recorded, kept as the correction bound. */
  originalEndedAt?: string;
}

/** A partial edit of an unlocked time entry; omitted fields keep their value. */
export interface TimeEntryEdit {
  date?: string;
  minutes?: number;
  kind?: TimeEntryKind;
  type?: TimeEntryType;
  description?: string;
  /** Omitted preserves the stored rate; an explicit null leaves it unset. */
  rate?: number | null;
  /**
   * The internal inheritance command: true drops any stored explicit rate and
   * takes the engagement's current rate as the historical billing basis. It is
   * refused beside a supplied `rate` and on a non-manual entry.
   */
  inheritRate?: true;
  state?: TimeEntryState;
}

/** The validated create fields, with defaults applied and rate possibly absent. */
export interface TimeEntryCreateFields {
  readonly clientId?: string;
  readonly engagementId?: string;
  readonly projectId?: string;
  readonly date: string;
  readonly minutes: number;
  readonly kind: TimeEntryKind;
  readonly type: TimeEntryType;
  readonly description: string;
  /** Absent means inherit the engagement rate on creation. */
  readonly rate?: number | null;
  readonly state: TimeEntryState;
  readonly source: TimeEntrySource;
  readonly startedAt?: string;
  readonly endedAt?: string;
  readonly pauseHistory?: readonly TimerPauseRecord[];
  readonly originalEndedAt?: string;
}

/** The validated partial edit; only supplied fields are present. */
export interface TimeEntryEditFields {
  readonly date?: string;
  readonly minutes?: number;
  readonly kind?: TimeEntryKind;
  readonly type?: TimeEntryType;
  readonly description?: string;
  readonly rate?: number | null;
  readonly inheritRate?: true;
  readonly state?: TimeEntryState;
}

const CREATE_KEYS = [
  "clientId",
  "engagementId",
  "projectId",
  "date",
  "minutes",
  "kind",
  "type",
  "description",
  "rate",
  "state",
  "source",
] as const;
const TRUSTED_CREATE_KEYS = [
  ...CREATE_KEYS,
  "startedAt",
  "endedAt",
  "pauseHistory",
  "originalEndedAt",
] as const;
const EDIT_KEYS = [
  "date",
  "minutes",
  "kind",
  "type",
  "description",
  "rate",
  "inheritRate",
  "state",
] as const;
const TIME_ENTRY_KEYS = [
  "id",
  "date",
  "clientId",
  "engagementId",
  "projectId",
  "minutes",
  "kind",
  "type",
  "rate",
  "inheritedRate",
  "roundingRule",
  "description",
  "invoiceNumber",
  "state",
  "source",
  "startedAt",
  "endedAt",
  "pauseHistory",
  "originalEndedAt",
] as const;

function requireRecord(value: unknown, what: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new ValidationError(`${what} must be an object`);
  }
  return value as Record<string, unknown>;
}

function rejectUnknownKeys(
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

function requireNonblank(value: unknown, what: string): string {
  if (typeof value !== "string") {
    throw new ValidationError(`${what} must be a string`);
  }
  if (value.trim() === "") {
    throw new ValidationError(`${what} must be nonblank`);
  }
  return value;
}

/**
 * Validate one line of invoice text: a string without any line break, refused
 * before it is trimmed, that must be nonblank after trimming. The trimming
 * convention is the one stored time descriptions and invoice prefixes follow,
 * so surrounding whitespace never changes the memo or the lock.
 */
export function requireInvoiceLine(value: unknown, what: string): string {
  if (typeof value !== "string") {
    throw new ValidationError(`${what} must be a string`);
  }
  if (/[\r\n\u2028\u2029]/.test(value)) {
    throw new ValidationError(`${what} must be single-line text`);
  }
  const text = value.trim();
  if (text === "") {
    throw new ValidationError(`${what} must be nonblank`);
  }
  return text;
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

/** Require a positive safe whole number of worked minutes. */
function requireMinutes(value: unknown, what: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0) {
    throw new ValidationError(`${what} must be a positive whole number`);
  }
  return value;
}

/** Require a nonnegative rate with at most two decimals, keeping the shared reasons. */
function requireRate(value: unknown, what: string): number {
  if (typeof value !== "number") {
    throw new ValidationError(`${what} must be a finite number or null`);
  }
  try {
    requireRateCents(value);
  } catch (cause) {
    const message = cause instanceof Error ? cause.message : "must be a finite number or null";
    throw new ValidationError(`${what} ${message.replace(/^rate /, "")}`);
  }
  return value as number;
}

/** An optional placement id must be a string when supplied; blanks stay the resolver's. */
function optionalPlacementId(value: unknown, argument: string): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string") {
    throw new ValidationError(`Argument ${argument} must be a string.`);
  }
  return value;
}

/**
 * A supplied description must be a string without any line break; line breaks
 * are refused before the text is trimmed. A confirmed entry requires nonblank
 * text, while a draft may still be blank.
 */
function requireDescription(
  value: unknown,
  what: string,
  confirmed: boolean,
  trimmed: boolean,
  context?: RecordFieldContext,
): string {
  if (typeof value !== "string") {
    throw new ValidationError(`${what} must be a string`);
  }
  if (/[\r\n\u2028\u2029]/.test(value)) {
    throw new ValidationError(
      `${what} must be single-line text`,
      recordFieldDiagnostic(context, "multiline_description"),
    );
  }
  const text = value.trim();
  if (trimmed && text !== value) {
    throw new ValidationError(`${what} must be trimmed`);
  }
  if (confirmed && text === "") {
    throw new ValidationError(
      `${what} must be nonblank on a confirmed entry`,
      recordFieldDiagnostic(context, "blank_confirmed_description"),
    );
  }
  return text;
}

/** Require a canonical UTC timestamp: fixed format, real instant, exact round trip. */
function requireCanonicalTimestamp(value: unknown, what: string): string {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value)) {
    throw new ValidationError(`${what} must be a canonical UTC timestamp`);
  }
  const date = new Date(value);
  if (Number.isNaN(date.getTime()) || date.toISOString() !== value) {
    throw new ValidationError(`${what} must be a canonical UTC timestamp`);
  }
  return value;
}

/** Accept an absent optional project id; a present one must be nonblank. */
function optionalProjectId(value: unknown, what: string): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string" || value.trim() === "") {
    throw new ValidationError(`${what} must be a nonblank project id when supplied`);
  }
  return value;
}

/**
 * Validate one stored time entry and return it detached, in a consistent
 * property order. A malformed record (unknown or calculated field, bad date,
 * non-positive minutes, invalid rate or rule, line-broken or untrimmed
 * description, blank confirmed description or inconsistent timer provenance)
 * is refused rather than repaired.
 */
export function parseTimeEntry(value: unknown, what = "time entry"): TimeEntry {
  const record = requireRecord(value, what);
  rejectUnknownKeys(record, TIME_ENTRY_KEYS, what);
  const id = requireNonblank(record.id, `${what}.id`);
  const date = requireDate(record.date, `${what}.date`, ENTRY_DATE_CONTEXT);
  const clientId = requireNonblank(record.clientId, `${what}.clientId`);
  const engagementId = requireNonblank(record.engagementId, `${what}.engagementId`);
  const projectId = optionalProjectId(record.projectId, `${what}.projectId`);
  const minutes = requireMinutes(record.minutes, `${what}.minutes`);
  const kind = requireEnum(record.kind, TIME_ENTRY_KINDS, `${what}.kind`);
  const type = requireEnum(record.type, TIME_ENTRY_TYPES, `${what}.type`);
  // A stored record carries exactly one billing field: an explicit rate or the
  // inherited historical basis a manual entry was created without an override
  // on. Both or neither are refused, and the inherited basis belongs to manual
  // entries alone.
  const hasRate = Object.prototype.hasOwnProperty.call(record, "rate");
  const hasInherited = Object.prototype.hasOwnProperty.call(record, "inheritedRate");
  if (hasRate === hasInherited) {
    throw new ValidationError(`${what} must carry exactly one of rate and inheritedRate`);
  }
  const rate = hasRate
    ? record.rate === null
      ? null
      : requireRate(record.rate, `${what}.rate`)
    : undefined;
  const inheritedRate = hasInherited
    ? record.inheritedRate === null
      ? null
      : requireRate(record.inheritedRate, `${what}.inheritedRate`)
    : undefined;
  const roundingRule = requireRoundingRule(record.roundingRule);
  const state = requireEnum(record.state, TIME_ENTRY_STATES, `${what}.state`);
  const description = requireDescription(
    record.description,
    `${what}.description`,
    state === "confirmed",
    true,
    ENTRY_DESCRIPTION_CONTEXT,
  );
  if (typeof record.invoiceNumber !== "string") {
    throw new ValidationError(`${what}.invoiceNumber must be a string`);
  }
  const invoiceNumber = record.invoiceNumber;
  const source = requireEnum(record.source, TIME_ENTRY_SOURCES, `${what}.source`);
  if (hasInherited && source !== "manual") {
    throw new ValidationError(`${what} cannot carry inheritedRate on a ${source} entry`);
  }
  const startedAt =
    record.startedAt === undefined
      ? undefined
      : requireCanonicalTimestamp(record.startedAt, `${what}.startedAt`);
  const endedAt =
    record.endedAt === undefined
      ? undefined
      : requireCanonicalTimestamp(record.endedAt, `${what}.endedAt`);
  if (source === "timer") {
    if (startedAt === undefined || endedAt === undefined) {
      throw new ValidationError(`${what} must carry both timer timestamps`);
    }
    if (endedAt < startedAt) {
      throw new ValidationError(`${what}.endedAt must not be before startedAt`);
    }
  } else if (startedAt !== undefined || endedAt !== undefined) {
    throw new ValidationError("Only a timer time entry may carry timer timestamps");
  }
  if (source !== "timer" && (record.pauseHistory !== undefined || record.originalEndedAt !== undefined)) {
    throw new ValidationError(`${what} cannot carry timer pause evidence on a non-timer entry`);
  }
  const evidence = timerEvidence(
    record.pauseHistory,
    record.originalEndedAt,
    `${what}`,
    source === "timer" ? startedAt : undefined,
    source === "timer" ? endedAt : undefined,
  );
  return {
    id,
    date,
    clientId,
    engagementId,
    ...(projectId === undefined ? {} : { projectId }),
    minutes,
    kind,
    type,
    ...(hasRate ? { rate: rate as number | null } : {}),
    ...(hasInherited ? { inheritedRate: inheritedRate as number | null } : {}),
    roundingRule,
    description,
    invoiceNumber,
    state,
    source,
    ...(startedAt === undefined ? {} : { startedAt }),
    ...(endedAt === undefined ? {} : { endedAt }),
    ...(evidence.pauseHistory === undefined ? {} : { pauseHistory: evidence.pauseHistory }),
    ...(evidence.originalEndedAt === undefined ? {} : { originalEndedAt: evidence.originalEndedAt }),
  };
}

/**
 * Validate the private pause evidence of a timer entry: the ordered pause
 * pairs (canonical UTC timestamps with a null resume for one final open
 * interval, chronological, nonoverlapping and never before the session start),
 * and the original saved end, which is never earlier than the start nor
 * earlier than the current saved end. Both fields are optional so that an
 * existing timestamp-only timer entry keeps its stored shape: an absent
 * history means no recorded pauses, and an absent original end means the
 * current saved end is the immutable correction bound. Ordinary entries may
 * carry neither.
 */
function timerEvidence(
  pauseHistory: unknown,
  originalEndedAt: unknown,
  what: string,
  startedAt: string | undefined,
  endedAt: string | undefined,
): { pauseHistory?: readonly TimerPauseRecord[]; originalEndedAt?: string } {
  let pauses: TimerPauseRecord[] | undefined;
  if (pauseHistory !== undefined) {
    if (!Array.isArray(pauseHistory)) {
      throw new ValidationError(`${what}.pauseHistory must be an array of pause intervals`);
    }
    const raw = pauseHistory as readonly unknown[];
    pauses = [];
    for (let index = 0; index < raw.length; index++) {
      const entry: unknown = raw[index];
      if (!Array.isArray(entry) || entry.length !== 2) {
        throw new ValidationError(
          `${what}.pauseHistory[${index}] must be a [pauseStart, resumeOrNull] pair`,
        );
      }
      pauses.push(
        canonicalPausePair(entry, `${what}.pauseHistory[${index}]`) as TimerPauseRecord,
      );
    }
    if (startedAt !== undefined) {
      requireTimerPauses(
        new Date(startedAt).getTime(),
        pauses.map((pause) => [
          new Date(pause[0]).getTime(),
          pause[1] === null ? null : new Date(pause[1]).getTime(),
        ] as const),
      );
    }
  }
  let original: string | undefined;
  if (originalEndedAt !== undefined) {
    original = requireCanonicalTimestamp(originalEndedAt, `${what}.originalEndedAt`);
    if (startedAt !== undefined && original < startedAt) {
      throw new ValidationError(`${what}.originalEndedAt must not be before startedAt`);
    }
    if (endedAt !== undefined && endedAt > original) {
      throw new ValidationError(`${what}.endedAt must not be after originalEndedAt`);
    }
  }
  return {
    ...(pauses === undefined ? {} : { pauseHistory: pauses }),
    ...(original === undefined ? {} : { originalEndedAt: original }),
  };
}

/** Require one canonical pause pair from a stored history. */
function canonicalPausePair(entry: readonly unknown[], what: string): readonly [string, string | null] {
  const pauseStart = requireCanonicalTimestamp(entry[0], `${what}[0]`);
  const resumeOrNull =
    entry[1] === null ? null : requireCanonicalTimestamp(entry[1], `${what}[1]`);
  return [pauseStart, resumeOrNull] as const;
}

/**
 * Validate a create input and apply its defaults: type billable, state draft,
 * source manual and an empty description. A supplied rate is the explicit
 * override (an explicit null leaves it unset); an omitted rate stays absent so
 * the store inherits the engagement's terms. Timer provenance and its paired
 * timestamps are accepted only when `trusted` is true.
 */
export function validateTimeEntryCreate(
  value: unknown,
  trusted = false,
): TimeEntryCreateFields {
  const what = "time entry";
  const record = requireRecord(value, what);
  rejectUnknownKeys(record, trusted ? TRUSTED_CREATE_KEYS : CREATE_KEYS, what);
  const clientId = optionalPlacementId(record.clientId, "clientId");
  const engagementId = optionalPlacementId(record.engagementId, "engagementId");
  const projectId = optionalPlacementId(record.projectId, "projectId");
  const date = requireDate(record.date, `${what}.date`, ENTRY_DATE_CONTEXT);
  const minutes = requireMinutes(record.minutes, `${what}.minutes`);
  const kind = requireEnum(record.kind, TIME_ENTRY_KINDS, `${what}.kind`);
  const type =
    record.type === undefined
      ? "billable"
      : requireEnum(record.type, TIME_ENTRY_TYPES, `${what}.type`);
  const state =
    record.state === undefined
      ? "draft"
      : requireEnum(record.state, TIME_ENTRY_STATES, `${what}.state`);
  const description =
    record.description === undefined
      ? ""
      : requireDescription(
          record.description,
          `${what}.description`,
          state === "confirmed",
          false,
          ENTRY_DESCRIPTION_CONTEXT,
        );
  let rate: number | null | undefined;
  if (record.rate === undefined) rate = undefined;
  else if (record.rate === null) rate = null;
  else rate = requireRate(record.rate, `${what}.rate`);
  const source =
    record.source === undefined
      ? "manual"
      : requireEnum(record.source, trusted ? TIME_ENTRY_SOURCES : PUBLIC_SOURCES, `${what}.source`);
  let startedAt: string | undefined;
  let endedAt: string | undefined;
  let pauseHistory: readonly TimerPauseRecord[] | undefined;
  let originalEndedAt: string | undefined;
  if (trusted) {
    startedAt =
      record.startedAt === undefined
        ? undefined
        : requireCanonicalTimestamp(record.startedAt, `${what}.startedAt`);
    endedAt =
      record.endedAt === undefined
        ? undefined
        : requireCanonicalTimestamp(record.endedAt, `${what}.endedAt`);
    if (source === "timer") {
      if (startedAt === undefined || endedAt === undefined) {
        throw new ValidationError(`${what} must carry both timer timestamps`);
      }
      if (endedAt < startedAt) {
        throw new ValidationError(`${what}.endedAt must not be before startedAt`);
      }
    } else {
      if (startedAt !== undefined || endedAt !== undefined) {
        throw new ValidationError("Only a timer time entry may carry timer timestamps");
      }
      if (record.pauseHistory !== undefined || record.originalEndedAt !== undefined) {
        throw new ValidationError("Only a timer time entry may carry timer pause evidence");
      }
    }
    const evidence = timerEvidence(
      record.pauseHistory,
      record.originalEndedAt,
      what,
      source === "timer" ? startedAt : undefined,
      source === "timer" ? endedAt : undefined,
    );
    pauseHistory = evidence.pauseHistory;
    originalEndedAt = evidence.originalEndedAt;
  }
  return {
    ...(clientId === undefined ? {} : { clientId }),
    ...(engagementId === undefined ? {} : { engagementId }),
    ...(projectId === undefined ? {} : { projectId }),
    date,
    minutes,
    kind,
    type,
    description,
    ...(rate === undefined ? {} : { rate }),
    state,
    source,
    ...(startedAt === undefined ? {} : { startedAt }),
    ...(endedAt === undefined ? {} : { endedAt }),
    ...(pauseHistory === undefined ? {} : { pauseHistory }),
    ...(originalEndedAt === undefined ? {} : { originalEndedAt }),
  };
}

/**
 * Validate a partial unlocked edit. Only date, minutes, kind, type,
 * description, rate, the internal inheritRate command and state are accepted;
 * every other field — identity, placement, source, invoice number, copied
 * pricing rule and calculated values — is refused. The command is literal
 * true and is mutually exclusive with a supplied rate. An empty edit is
 * refused too.
 */
export function validateTimeEntryEdit(value: unknown): TimeEntryEditFields {
  const what = "time entry edit";
  const record = requireRecord(value, what);
  rejectUnknownKeys(record, EDIT_KEYS, what);
  const changes: {
    date?: string;
    minutes?: number;
    kind?: TimeEntryKind;
    type?: TimeEntryType;
    description?: string;
    rate?: number | null;
    inheritRate?: true;
    state?: TimeEntryState;
  } = {};
  let supplied = false;
  if (record.date !== undefined) {
    changes.date = requireDate(record.date, `${what}.date`, ENTRY_DATE_CONTEXT);
    supplied = true;
  }
  if (record.minutes !== undefined) {
    changes.minutes = requireMinutes(record.minutes, `${what}.minutes`);
    supplied = true;
  }
  if (record.kind !== undefined) {
    changes.kind = requireEnum(record.kind, TIME_ENTRY_KINDS, `${what}.kind`);
    supplied = true;
  }
  if (record.type !== undefined) {
    changes.type = requireEnum(record.type, TIME_ENTRY_TYPES, `${what}.type`);
    supplied = true;
  }
  if (record.description !== undefined) {
    changes.description = requireDescription(
      record.description,
      `${what}.description`,
      false,
      false,
      ENTRY_DESCRIPTION_CONTEXT,
    );
    supplied = true;
  }
  if (record.rate !== undefined) {
    changes.rate = record.rate === null ? null : requireRate(record.rate, `${what}.rate`);
    supplied = true;
  }
  if (record.inheritRate !== undefined) {
    if (record.inheritRate !== true) {
      throw new ValidationError(`${what}.inheritRate must be true when supplied`);
    }
    changes.inheritRate = true;
    supplied = true;
  }
  if (changes.inheritRate === true && changes.rate !== undefined) {
    throw new ValidationError(`${what} cannot supply both rate and inheritRate`);
  }
  if (record.state !== undefined) {
    changes.state = requireEnum(record.state, TIME_ENTRY_STATES, `${what}.state`);
    supplied = true;
  }
  if (!supplied) {
    throw new ValidationError(`${what} must supply at least one field`);
  }
  return changes;
}

/**
 * Project one stored entry: a fresh object carrying every stored field plus
 * the derived billed hours and dollar amount, calculated by the shared time
 * arithmetic so mutation results and frozen snapshots always agree.
 */
export function projectTimeEntry(entry: TimeEntry): TimeEntryView {
  // The private timer pause evidence, the original saved end and the stored
  // inherited billing basis stay in the stored record alone: none leaves the
  // store through a projection. The effective historical rate is selected by
  // which billing field the record carries, so an omitted manual rate prices
  // exactly like an explicit one and the distinction stays private.
  const {
    pauseHistory: _pauses,
    originalEndedAt: _original,
    inheritedRate: _inherited,
    ...visible
  } = entry;
  const inherited = entry.rate === undefined && entry.inheritedRate !== undefined;
  const rate = entry.rate === undefined ? (entry.inheritedRate ?? null) : entry.rate;
  return {
    ...visible,
    rate,
    ...(inherited ? { rateInherited: true as const } : {}),
    hours: timeHours(entry.minutes, entry.roundingRule),
    amount: timeAmount(entry.minutes, entry.roundingRule, rate),
  };
}
