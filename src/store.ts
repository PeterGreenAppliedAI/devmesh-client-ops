/**
 * Internal persistent workspace: a versioned JSON document owned by one
 * application process at a time, mutated serially and written atomically.
 */
import {
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  renameSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { join } from "node:path";
import {
  BusyStoreError,
  clone,
  deepFreeze,
  LEGACY_TASK_STATUSES,
  MissingRecordError,
  parseClient,
  parseEngagement,
  parseMeeting,
  parseProject,
  parseTask,
  parseWorkItem,
  PersistenceError,
  recordFieldDiagnostic,
  requireDate,
  requireRateCents,
  timerFieldDiagnostic,
  requireRoundingRule,
  ValidationError,
  type PlacementSelector,
  type RecordFamily,
  type RecordFieldContext,
  type Client,
  type Engagement,
  type EngagementStatus,
  type ItemKind,
  type ItemState,
  type Meeting,
  type Project,
  type ProjectStatus,
  type RoundingRule,
  type Task,
  type TaskNote,
  type TaskPriority,
  type TaskStatus,
  type WorkItem,
} from "./model.ts";
import { requireArchiveArguments, type ArchiveKind } from "./archive.ts";
import {
  assertTaskIdentity,
  requireBoardScope,
  requireBoardStatus,
  requireExpectations,
  taskInScope,
  type BoardScope,
  type TaskIdentityExpectation,
} from "./kanban.ts";
import {
  allocateActivityId,
  changedEditDetail,
  parseActivity,
  parseActivityEvent,
  retainedActivity,
  type ActivityAction,
  type ActivityEvent,
  type ActivityTargetKind,
} from "./activity.ts";
import { openOriginalStore, type OriginalFileSystem, type OriginalStore } from "./transcript-files.ts";
import {
  acquireWorkspaceLock,
  type WorkspaceLock,
  type WorkspaceLockOptions,
} from "./workspace-lock.ts";
import { isEffectivelyArchived } from "./archive.ts";
import { resolvePlacement } from "./ops-placement.ts";
import { resolveHourlyRate } from "./hourly-rate.ts";
import { rateBounds, requireEntryMinutes, requireEntryRate, type RateLimits } from "./time-limits.ts";
import {
  parseTimeEntry,
  projectTimeEntry,
  requireInvoiceLine,
  validateTimeEntryCreate,
  validateTimeEntryEdit,
  type TimeEntry,
  type TimeEntryCreate,
  type TimeEntryEdit,
  type TimeEntryCreateFields,
  type TimeEntryEditFields,
  type TimeEntryKind,
  type TimeEntryState,
  type TimeEntryTrustedCreate,
  type TimeEntryType,
  type TimeEntryView,
} from "./time-entries.ts";
import {
  INVOICE_REVIEW_CHANGED,
  selectInvoicePreview,
  tagInvoiceReview,
  type InvoiceStampReview,
} from "./invoice-memo.ts";
import {
  activeMilliseconds,
  REVIEW_THRESHOLD_MILLISECONDS,
  stopDetails,
} from "./timer-math.ts";
import {
  parseRunningTimer,
  pauseTimerRecord,
  requireTimerTimestamp,
  projectRunningTimer,
  resumeTimerRecord,
  startTimerRecord,
  timerPausesInMilliseconds,
  TIMER_KINDS,
  type RunningTimer,
  type RunningTimerView,
  type TimerKind,
} from "./timer.ts";
import {
  canonicalIdentityOf,
  canonicalize,
  IMPORT_FORMATS,
  isWellFormedUnicode,
  MAX_CONTENT_BYTES,
  utf8Length,
  validatePassage,
  type ImportFormat,
  type Passage,
  type PassageLocation,
  type PassageRange,
} from "./transcript.ts";

export type {
  ActivityAction,
  ActivityEvent,
  ActivityTargetKind,
  ActivityView,
} from "./activity.ts";
export {
  ACTIVITY_ACTIONS,
  ACTIVITY_RETENTION_LIMIT,
  ACTIVITY_TARGET_KINDS,
  parseActivityEvent,
  RECENT_ACTIVITY_LIMIT,
  retainedActivity,
  selectRecentActivity,
} from "./activity.ts";

export type {
  Client,
  Engagement,
  EngagementStatus,
  ItemKind,
  ItemState,
  Meeting,
  Project,
  ProjectStatus,
  Task,
  TaskNote,
  TaskPriority,
  TaskStatus,
  WorkItem,
} from "./model.ts";
export { ITEM_KINDS, ITEM_STATES, ROUNDING_RULES, TASK_PRIORITIES, TASK_STATUSES } from "./model.ts";
export type { RoundingRule } from "./model.ts";
export type {
  TimeEntry,
  TimeEntryCreate,
  TimeEntryEdit,
  TimeEntryKind,
  TimeEntrySource,
  TimeEntryState,
  TimeEntryTrustedCreate,
  TimeEntryType,
  TimeEntryView,
} from "./time-entries.ts";
export type { RunningTimer, RunningTimerView, TimerKind } from "./timer.ts";
export { TIMER_KINDS } from "./timer.ts";
export {
  BusyStoreError,
  MissingRecordError,
  PersistenceError,
  ValidationError,
} from "./model.ts";

/**
 * Version 7 adds the engagement terms (an optional hourly rate and a rounding
 * rule), the validated workspace time settings, the validated time ledger and
 * the one running stopwatch record.
 */
const SCHEMA_VERSION = 7;
/** Version 1 stored only the client/engagement/project hierarchy. */
const LEGACY_SCHEMA_VERSION = 1;
/** Version 3 stored the hierarchy and work collections, without archival flags. */
const WORK_SCHEMA_VERSION = 3;
/** Version 4 added archival flags but predates the activity journal. */
const FLAGS_SCHEMA_VERSION = 4;
/** Version 5 added the activity journal but predates the transcripts. */
const JOURNAL_SCHEMA_VERSION = 5;
/** Version 6 added the transcript metadata and predates billing settings. */
const TRANSCRIPT_SCHEMA_VERSION = 6;
const STORE_FILE = "workspace.json";
const WORK_KEYS = ["tasks", "items", "meetings"] as const;
const LEGACY_STATE_KEYS = [
  "schemaVersion",
  "clients",
  "engagements",
  "projects",
  "nextIds",
] as const;
const FLAGS_STATE_KEYS = [
  ...LEGACY_STATE_KEYS.slice(0, 4),
  ...WORK_KEYS,
  "nextIds",
] as const;
const ACTIVITY_KEYS = ["activity", "nextActivityId"] as const;
const TRANSCRIPT_KEYS = ["transcripts"] as const;
const JOURNAL_STATE_KEYS = [...FLAGS_STATE_KEYS, ...ACTIVITY_KEYS] as const;
/** The exact top-level keys a version-6 document carries. */
const PREVIOUS_STATE_KEYS = [...JOURNAL_STATE_KEYS, ...TRANSCRIPT_KEYS] as const;
/** The three settings every stored document must state. */
const REQUIRED_SETTINGS_KEYS = [
  "weekly_target_hours",
  "idle_prompt_minutes",
  "invoice_prefix",
] as const;
/** The two optional hourly-rate bounds a stored document may carry. */
const RATE_LIMIT_KEYS = ["lowest_hourly_rate", "highest_hourly_rate"] as const;
/** Every field a settings object or a settings edit may name. */
const SETTINGS_KEYS = [...REQUIRED_SETTINGS_KEYS, ...RATE_LIMIT_KEYS] as const;
const SETTINGS_TOP_KEY = ["settings"] as const;
const TIMER_KEYS = ["timeEntries", "runningTimer"] as const;
const STATE_KEYS = [
  ...PREVIOUS_STATE_KEYS,
  ...SETTINGS_TOP_KEY,
  ...TIMER_KEYS,
] as const;

/** Input fields accepted when creating a client. */
export interface ClientCreate {
  name: string;
  background?: string;
  contacts?: string;
  stakeholders?: string;
  requirements?: string;
  objectives?: string;
  /** Optional hourly billing rate in dollars; omitted means unset. */
  hourlyRate?: number;
}

/**
 * Partial update of a client; omitted fields keep their current value. A
 * supplied hourlyRate sets the rate, an explicit null clears it, and omission
 * preserves it.
 */
export type ClientEdit = Partial<Omit<ClientCreate, "hourlyRate">> & {
  hourlyRate?: number | null;
};

/** Input fields accepted when creating an engagement. */
export interface EngagementCreate {
  clientId: string;
  name: string;
  objectives?: string;
  status?: EngagementStatus;
  /** Optional hourly billing rate in dollars; omitted means unset. */
  hourlyRate?: number;
  /** Optional rounding rule; omitted is stored as quarter_hour. */
  roundingRule?: RoundingRule;
}

/**
 * Partial update of an engagement; parent links are immutable. A supplied
 * hourlyRate sets the rate, an explicit null clears it, and omission preserves
 * it.
 */
export type EngagementEdit = Partial<
  Pick<EngagementCreate, "name" | "objectives" | "status" | "roundingRule">
> & { hourlyRate?: number | null };

/** Input fields accepted when creating a project. */
export interface ProjectCreate {
  engagementId: string;
  name: string;
  objectives?: string;
  status?: ProjectStatus;
}

/** Partial update of a project; parent links are immutable. */
export type ProjectEdit = Partial<
  Pick<ProjectCreate, "name" | "objectives" | "status">
>;

/** Input fields accepted when creating a task. */
export interface TaskCreate {
  clientId: string;
  engagementId: string;
  projectId?: string;
  title: string;
  status?: TaskStatus;
  priority?: TaskPriority;
  owner?: string;
  dueDate?: string;
  context?: string;
}

/**
 * Partial update of a task. Omitted fields keep their current value; the client
 * and engagement links are immutable. A project link can be set or changed by
 * supplying `projectId`, and cleared only by setting `clearProject` to true.
 */
export interface TaskEdit extends Partial<
  Pick<TaskCreate, "title" | "status" | "priority" | "owner" | "dueDate" | "context">
> {
  projectId?: string;
  clearProject?: boolean;
  /** Supplied parent links are ignored: a task cannot move between parents. */
  clientId?: string;
  engagementId?: string;
}

/** Input fields accepted when creating a work item. */
export interface WorkItemCreate {
  clientId: string;
  engagementId: string;
  projectId?: string;
  kind: ItemKind;
  title: string;
  context?: string;
  state?: ItemState;
}

/** Partial update of a work item; client and engagement links are immutable. */
export interface WorkItemEdit extends Partial<
  Pick<WorkItemCreate, "kind" | "title" | "context" | "state">
> {
  projectId?: string;
  clearProject?: boolean;
  /** Supplied parent links are ignored: a work item cannot move between parents. */
  clientId?: string;
  engagementId?: string;
}

/**
 * The validated workspace time settings persisted in schema 7. The three
 * required keys are always present; the two optional hourly-rate bounds stay
 * absent until they are supplied and an explicit zero is a real bound.
 */
export interface TimeSettings extends RateLimits {
  /** The weekly target in hours: finite and at least 1. */
  weekly_target_hours: number;
  /** The idle prompt interval in minutes: a positive safe integer. */
  idle_prompt_minutes: number;
  /** The trimmed single-line invoice prefix; empty clears it. */
  invoice_prefix: string;
}

/**
 * A partial settings edit; omitted fields keep their current committed value.
 * Each rate bound also accepts `null`, which removes the stored bound.
 */
export type TimeSettingsEdit = Partial<Omit<TimeSettings, keyof RateLimits>> &
  Partial<Record<keyof RateLimits, number | null>>;

const DEFAULT_TIME_SETTINGS: TimeSettings = {
  weekly_target_hours: 25,
  idle_prompt_minutes: 90,
  invoice_prefix: "",
};

/**
 * Validate a complete set of workspace time settings and return a detached
 * copy. The three required keys are exact, the weekly target is finite and at
 * least 1, the idle interval is a positive safe integer and the invoice prefix
 * is single-line text that is trimmed (so blank text clears it). The two
 * optional hourly-rate bounds may be absent, are each taken only when present
 * and are validated as a pair through the shared `rateBounds`; without the
 * copy's effective fallback endpoints.
 */
/**
 * The structured context of one workspace settings control. The shared
 * diagnostic union has no separate settings family, so the settings controls
 * keep the existing time-entry family beside their own exact field keys.
 */
function settingsContext(field: string): RecordFieldContext {
  return { family: "time entry", field };
}

export function validateTimeSettings(value: unknown): TimeSettings {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new ValidationError("settings must be an object");
  }
  const record = value as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    if (!(SETTINGS_KEYS as readonly string[]).includes(key)) {
      throw new ValidationError(`settings has unsupported field ${JSON.stringify(key)}`);
    }
  }
  for (const key of REQUIRED_SETTINGS_KEYS) {
    if (!Object.prototype.hasOwnProperty.call(record, key)) {
      throw new ValidationError(
        `settings is missing field ${JSON.stringify(key)}`,
        recordFieldDiagnostic(settingsContext(key), "required"),
      );
    }
  }
  const weekly = record.weekly_target_hours;
  if (typeof weekly !== "number" || !Number.isFinite(weekly) || weekly < 1) {
    throw new ValidationError(
      "weekly_target_hours must be a finite number of at least 1",
      recordFieldDiagnostic(settingsContext("weekly_target_hours"), "invalid_field"),
    );
  }
  const idle = record.idle_prompt_minutes;
  if (typeof idle !== "number" || !Number.isSafeInteger(idle) || idle <= 0) {
    throw new ValidationError(
      "idle_prompt_minutes must be a positive whole number",
      recordFieldDiagnostic(settingsContext("idle_prompt_minutes"), "invalid_field"),
    );
  }
  const prefix = record.invoice_prefix;
  if (typeof prefix !== "string") {
    throw new ValidationError(
      "invoice_prefix must be a string",
      recordFieldDiagnostic(settingsContext("invoice_prefix"), "invalid_field"),
    );
  }
  if (/[\r\n\u2028\u2029]/.test(prefix)) {
    throw new ValidationError(
      "invoice_prefix must be single-line text",
      recordFieldDiagnostic(settingsContext("invoice_prefix"), "multiline_description"),
    );
  }
  const limits: { lowest_hourly_rate?: number; highest_hourly_rate?: number } = {};
  for (const key of RATE_LIMIT_KEYS) {
    if (!Object.prototype.hasOwnProperty.call(record, key)) continue;
    const supplied = record[key];
    if (typeof supplied !== "number") {
      throw new ValidationError(
        `${key} must be a number`,
        recordFieldDiagnostic(settingsContext(key), "invalid_field"),
      );
    }
    limits[key] = supplied;
  }
  rateBounds(limits);
  return {
    weekly_target_hours: weekly,
    idle_prompt_minutes: idle,
    invoice_prefix: prefix.trim(),
    ...limits,
  };
}

/**
 * Extract a validated partial settings edit: only the allowed keys survive,
 * `undefined` means omitted and a rate bound's `null` is kept for the store
 * to apply as a removal.
 */
function settingsEdit(value: unknown): Partial<Record<keyof TimeSettings, unknown>> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new ValidationError("settings edit must be an object");
  }
  const record = value as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    if (!(SETTINGS_KEYS as readonly string[]).includes(key)) {
      throw new ValidationError(`settings has unsupported field ${JSON.stringify(key)}`);
    }
  }
  const changes: Partial<Record<keyof TimeSettings, unknown>> = {};
  for (const key of SETTINGS_KEYS) {
    if (record[key] !== undefined) changes[key] = record[key];
  }
  return changes;
}

/** Input fields accepted when creating a meeting. */
export interface MeetingCreate {
  clientId: string;
  engagementId: string;
  projectId?: string;
  title: string;
  date: string;
  notes?: string;
}

/** Partial update of a meeting; client and engagement links are immutable. */
export interface MeetingEdit extends Partial<
  Pick<MeetingCreate, "title" | "date" | "notes">
> {
  projectId?: string;
  clearProject?: boolean;
  /** Supplied parent links are ignored: a meeting cannot move between parents. */
  clientId?: string;
  engagementId?: string;
}

/**
 * One stored transcript source: the original content a transcript was imported
 * from and the text extracted from it. The source identity is stored, never
 * regenerated on load.
 *
 * A source's original content is either a pasted original, kept as its own
 * exact JSON string, or a file original, named by the SHA-256 of its exact
 * bytes together with the byte length (the bytes stay on disk as a hash
 * reference; they are never base64 in the JSON). Exactly one of the two is
 * present, chosen by the source's stored format: a `paste` source is exact
 * text, while every file format (`txt`, `markdown`, `docx`, `pdf`) is a hash
 * reference. `extractedText` is the text extracted from the original, and the
 * passages carry its ranges and locations.
 *
 * Each source is identified separately and keeps its stored identity: the
 * format and filename are the source's own, and its passages name it. The
 * canonical content identity is the transcript's: the canonical transcript is
 * engagement-wide, while distinct originals (different formats or bytes) may
 * back it as separate sources.
 */
export interface TranscriptSource {
  /** The source's own identity, stored and never regenerated on load. */
  readonly id: string;
  readonly format: ImportFormat;
  /** The display filename. */
  readonly filename: string;
  /** The SHA-256 hex digest of the file original's exact bytes. */
  readonly originalSha256?: string;
  /** The file original's exact byte length. */
  readonly originalLength?: number;
  /** The exact pasted original text, for a pasted source. */
  readonly originalText?: string;
  /** The text extracted from the original content. */
  readonly extractedText: string;
  /** The passages of the extracted text, with their stored identities. */
  readonly passages: readonly Passage[];
}

/**
 * One canonical transcript: its identity, canonical content, the meeting it
 * belongs to and its sources. A transcript belongs to one meeting, and its
 * canonical content is unique within that meeting's engagement.
 */
export interface Transcript {
  /** The canonical transcript identity: `sha256:` plus the canonical content's hash. */
  readonly id: string;
  /** The canonical content: the source text with whitespace runs collapsed. */
  readonly canonicalText: string;
  /** The meeting the transcript belongs to. */
  readonly meetingId: string;
  /** The sources the transcript was imported from, each with stored identities. */
  readonly sources: readonly TranscriptSource[];
}

/** Detached, read-only view of the committed state. */
export interface Snapshot {
  readonly clients: readonly Client[];
  readonly engagements: readonly Engagement[];
  readonly projects: readonly Project[];
  readonly tasks: readonly Task[];
  readonly items: readonly WorkItem[];
  readonly meetings: readonly Meeting[];
  /**
   * The activity journal, oldest first. Snapshots built by hand may omit it;
   * an absent journal means no events have been recorded.
   */
  readonly activity?: readonly ActivityEvent[];
  /**
   * The stored transcript metadata. Snapshots built by hand may omit it; an
   * absent list means no transcripts have been stored.
   */
  readonly transcripts?: readonly Transcript[];
  /**
   * The validated workspace time settings. Snapshots built by hand may omit
   * them; an opened store always supplies the committed settings.
   */
  readonly settings?: TimeSettings;
  /**
   * The stored time entries, each projected with its derived billed hours and
   * dollar amount. Snapshots built by hand may omit the list; an opened store
   * always supplies it frozen.
   */
  readonly timeEntries?: readonly TimeEntryView[];
  /**
   * The one running stopwatch record, or null when no session is open. It is
   * detached and frozen, and a hand-built snapshot may omit it.
   */
  readonly runningTimer?: RunningTimer | null;
}

/** Internal file-system adapter, injectable so tests can simulate failures. */
export interface FileSystem {
  existsSync(path: string): boolean;
  mkdirSync(path: string, options: { recursive: true }): void;
  /** Resolve a directory to its canonical real path. */
  realpathSync(path: string): string;
  /**
   * Read a file's text when the `"utf8"` encoding is given, or its exact bytes
   * when no encoding is given (for verifying an original file's content).
   */
  readFileSync(path: string, encoding?: "utf8"): string | Uint8Array;
  /**
   * Open a file for exclusive creation; fails with EEXIST if it already exists.
   * It also opens a directory for reading when flushing it, with the "r" flag.
   */
  openSync(path: string, flags: "wx" | "r"): number;
  /** Write bytes at the descriptor's current position; returns bytes written. */
  writeSync(fd: number, data: Uint8Array): number;
  fsyncSync(fd: number): void;
  closeSync(fd: number): void;
  renameSync(oldPath: string, newPath: string): void;
  unlinkSync(path: string): void;
  /**
   * Flush a directory entry. The adapter itself decides whether the platform
   * supports this: it returns normally when unsupported, and throws only for a
   * genuine failure. The store never suppresses a throw from this operation.
   * It obtains the directory's handle by opening it through this adapter's own
   * `openSync` with the "r" flag, then flushes and closes it through this
   * adapter's own `fsyncSync` and `closeSync`, in that order, so each of those
   * operations can be observed and can fail on its own.
   */
  fsyncDirectorySync?(path: string): void;
}

/** Selector scope: records of one client, narrowed by engagement or project. */
export interface WorkFilter {
  clientId: string;
  engagementId?: string;
  projectId?: string;
}

/** The read-only board a movement may target: see `kanban.ts`. */
export type { BoardScope, TaskIdentityExpectation } from "./kanban.ts";

/** Internal options accepted by openStore; only tests pass them. */
export interface StoreOptions {
  fs?: Partial<FileSystem>;
  /**
   * Overrides for the original-file store's file operations, so a test can
   * fail an original's publication or verification through the interface the
   * store accepts. Only tests pass them.
   */
  originalsFs?: Partial<OriginalFileSystem>;
  /**
   * Overrides for the workspace ownership socket, so a test can fail the bind
   * or the release through the interface the store accepts. Only tests pass
   * them.
   */
  lock?: WorkspaceLockOptions;
  /**
   * The platform whose directory-durability rules apply; defaults to
   * `process.platform`. Only tests pass it, so they can exercise either the
   * Windows skip or the POSIX directory flush on any operating system.
   */
  platform?: string;
  /**
   * The clock that stamps journal events and timestamps every timer
   * transition; defaults to the server clock (`() => new Date()`). It is read
   * inside the serialized commit of a mutation that records an event or moves
   * the stopwatch, after the mutation has been built and validated, so events
   * and timer instants are stamped in commit order. A mutation that neither
   * records an event nor touches the timer does not read it. If it fails or
   * returns a value that is not a canonical instant, the whole mutation is
   * rejected as a persistence failure.
   */
  now?: () => Date;
}

/**
 * Validate the stored transcript list against the loaded records and return it
 * detached, exactly as opening a document validates it. A transcript store uses
 * this to keep its stored metadata identical to what reopening would accept.
 */
export function validateTranscripts(
  value: unknown,
  snapshot: Pick<Snapshot, "clients" | "engagements" | "projects" | "meetings">,
): readonly Transcript[] {
  return parseTranscripts(value, clone(snapshot));
}

/** A collection of records that a store persists. */
interface Collection<T extends { id: string }> {
  readonly key:
    | "clients"
    | "engagements"
    | "projects"
    | "tasks"
    | "items"
    | "meetings"
    | "timeEntries";
  readonly kind:
    | "client"
    | "engagement"
    | "project"
    | "task"
    | "item"
    | "meeting"
    | "time";
  parse(value: unknown, what: string): T;
}

const collections = {
  clients: {
    key: "clients",
    kind: "client",
    parse: parseClient,
  },
  engagements: {
    key: "engagements",
    kind: "engagement",
    parse: parseEngagement,
  },
  projects: {
    key: "projects",
    kind: "project",
    parse: parseProject,
  },
  tasks: {
    key: "tasks",
    kind: "task",
    parse: parseTask,
  },
  items: {
    key: "items",
    kind: "item",
    parse: parseWorkItem,
  },
  meetings: {
    key: "meetings",
    kind: "meeting",
    parse: parseMeeting,
  },
  timeEntries: {
    key: "timeEntries",
    kind: "time",
    parse: parseTimeEntry,
  },
} satisfies Record<string, Collection<{ id: string }>>;

type CollectionKey = keyof typeof collections;
type Kind = (typeof collections)[CollectionKey]["kind"];
type CounterKey = (typeof collections)[CollectionKey]["key"];
const LEGACY_COLLECTION_KEYS = ["clients", "engagements", "projects"] as const;
const TIME_ENTRY_COLLECTION_KEYS = ["timeEntries"] as const;
/** Collections every pre-7 schema shares: the hierarchy plus the work records. */
const PRE_TIME_COLLECTION_KEYS = [...LEGACY_COLLECTION_KEYS, ...WORK_KEYS] as const;
const COLLECTION_KEYS = [...PRE_TIME_COLLECTION_KEYS, ...TIME_ENTRY_COLLECTION_KEYS] as const;
/**
 * The persisted collection for each archivable kind. Meetings are absent: they
 * inherit visibility and never carry a flag.
 */
const ARCHIVE_COLLECTION_KEYS = {
  client: "clients",
  engagement: "engagements",
  project: "projects",
  task: "tasks",
  item: "items",
} satisfies Record<ArchiveKind, CounterKey>;

interface State {
  clients: Client[];
  engagements: Engagement[];
  projects: Project[];
  tasks: Task[];
  items: WorkItem[];
  meetings: Meeting[];
  nextIds: Record<string, number>;
  activity: ActivityEvent[];
  nextActivityId: number;
  transcripts: Transcript[];
  settings: TimeSettings;
  /** The validated work ledger; schema 7 stores every entry. */
  timeEntries: TimeEntry[];
  /** The one validated running stopwatch record, or null when no session is open. */
  runningTimer: RunningTimer | null;
}

/**
 * Flush a directory through the adapter's own open, flush and close
 * operations, so a test that injects this adapter can fail any of the three.
 *
 * Directory durability is handled explicitly per platform: on Windows a
 * directory cannot be opened or flushed as a directory handle, so the step is
 * skipped by checking the platform before any operation, leaving the rename as
 * the durability point. That decision is never made by catching errors. On
 * every other platform a directory handle is requested from the adapter,
 * then flushed and closed through it, and a failure at any of those steps is a
 * genuine persistence failure that is reported; if the flush fails and the
 * close then fails too, the flush error is the one reported, with the close
 * error attached as context. A directory handle is requested by opening the
 * directory through the adapter's own `openSync` with the "r" flag, so a test
 * adapter can observe that open and can supply a simulated handle on any
 * operating system.
 *
 * The platform is the store's configured one, never read from process here.
 */
function flushDirectorySync(fs: FileSystem, path: string, platform: string): void {
  if (platform === "win32") return;
  const fd = fs.openSync(path, "r");
  let flushFailure: unknown;
  try {
    fs.fsyncSync(fd);
  } catch (cause) {
    flushFailure = cause;
  }
  try {
    fs.closeSync(fd);
  } catch (closeCause) {
    if (flushFailure !== undefined) {
      // A close error never replaces the flush error; it is kept as context.
      throw new PersistenceError("Failed to flush the store directory and could not close it", {
        cause: failureOr(flushFailure, closeCause),
      });
    }
    throw closeCause;
  }
  if (flushFailure !== undefined) throw flushFailure;
}

function defaultFileSystem(platform: string): FileSystem {
  const fs: FileSystem = {
    existsSync,
    mkdirSync: (path, options) => mkdirSync(path, options),
    realpathSync: (path) => realpathSync(path),
    readFileSync: ((path: string, encoding?: "utf8"): string | Uint8Array =>
    encoding === undefined
      ? new Uint8Array(readFileSync(path))
      : (readFileSync(path, "utf8") as string)) as FileSystem["readFileSync"],
    openSync: (path, flags) => openSync(path, flags),
    writeSync: (fd, data) => writeSync(fd, data),
    fsyncSync: (fd) => fsyncSync(fd),
    closeSync: (fd) => closeSync(fd),
    renameSync: (oldPath, newPath) => renameSync(oldPath, newPath),
    unlinkSync: (path) => unlinkSync(path),
    fsyncDirectorySync: (path) => flushDirectorySync(fs, path, platform),
  };
  return fs;
}

function toJson(state: State): string {
  const document = {
    schemaVersion: SCHEMA_VERSION,
    clients: state.clients,
    engagements: state.engagements,
    projects: state.projects,
    tasks: state.tasks,
    items: state.items,
    meetings: state.meetings,
    // Transcript metadata is stored exactly as validated: the stored source
    // and passage identities, original hash/length or pasted original text.
    transcripts: state.transcripts,
    settings: state.settings,
    timeEntries: state.timeEntries,
    runningTimer: state.runningTimer,
    activity: state.activity,
    // The journal counter is the next event id to allocate. It is serialized as
    // it stands: the ceiling is a valid stored value, meaning the journal is
    // exhausted, and allocating there is refused rather than clamped.
    nextActivityId: state.nextActivityId,
    // A stored counter is the next id to allocate. It must therefore stay below
    // the safe-integer ceiling so the loader accepts it and allocation can
    // still advance: when the highest allocated id is one less than the
    // ceiling, the stored counter equals that highest id, which the loader
    // accepts as "cannot advance" and the next allocation refuses.
    nextIds: countersOf(state),
  };
  return `${JSON.stringify(document, null, 2)}\n`;
}

function countersOf(state: State): Record<string, number> {
  const nextIds: Record<string, number> = {};
  for (const [key, value] of Object.entries(state.nextIds)) {
    nextIds[key] = Math.min(value, Number.MAX_SAFE_INTEGER - 1);
  }
  return nextIds;
}

function emptyState(): State {
  return {
    clients: [],
    engagements: [],
    projects: [],
    tasks: [],
    items: [],
    meetings: [],
    nextIds: {},
    activity: [],
    nextActivityId: 1,
    transcripts: [],
    settings: { ...DEFAULT_TIME_SETTINGS },
    timeEntries: [],
    runningTimer: null,
  };
}

function idSuffix(kind: Kind, id: string): number | null {
  const prefix = `${kind}-`;
  if (!id.startsWith(prefix)) return null;
  const suffix = id.slice(prefix.length);
  if (!/^[1-9][0-9]*$/.test(suffix)) return null;
  const value = Number(suffix);
  return Number.isSafeInteger(value) ? value : null;
}

const HASH = /^[0-9a-f]{64}$/;
const IDENTITY = /^sha256:[0-9a-f]{64}$/;
const TRANSCRIPT_RECORD_KEYS = [
  "id",
  "canonicalText",
  "meetingId",
  "sources",
] as const;
const SOURCE_FILE_KEYS = [
  "id",
  "format",
  "filename",
  "originalSha256",
  "originalLength",
  "extractedText",
  "passages",
] as const;
const SOURCE_PASTE_KEYS = [
  "id",
  "format",
  "filename",
  "originalText",
  "extractedText",
  "passages",
] as const;

function transcriptRecord(
  value: unknown,
  what: string,
  keys: readonly string[],
): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new ValidationError(`${what} must be an object`);
  }
  const record = value as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    if (!keys.includes(key)) {
      throw new ValidationError(`${what} has unsupported field ${JSON.stringify(key)}`);
    }
  }
  for (const key of keys) {
    if (!Object.prototype.hasOwnProperty.call(record, key)) {
      throw new ValidationError(`${what} is missing field ${JSON.stringify(key)}`);
    }
  }
  return record;
}

function transcriptString(value: unknown, what: string): string {
  if (typeof value !== "string") throw new ValidationError(`${what} must be a string`);
  return value;
}

function transcriptNonblank(value: unknown, what: string): string {
  const text = transcriptString(value, what);
  if (text.trim() === "") throw new ValidationError(`${what} must be a nonblank string`);
  return text;
}

function transcriptFormat(value: unknown, what: string): ImportFormat {
  if (typeof value !== "string" || !(IMPORT_FORMATS as readonly string[]).includes(value)) {
    throw new ValidationError(`${what} must be one of ${IMPORT_FORMATS.join(", ")}`);
  }
  return value as ImportFormat;
}

/**
 * Require `text` to be well-formed Unicode within the content limit, then
 * require its canonical content and identity to be `canonicalText` and
 * `identity`. Ill-formed text (a lone surrogate) is refused before it could be
 * encoded lossily, exactly as an import refuses it.
 */
function requireCanonicalText(text: string, canonicalText: unknown, identity: unknown, what: string): void {
  if (!isWellFormedUnicode(text)) {
    throw new ValidationError(`${what} is not well-formed Unicode`);
  }
  if (utf8Length(text) > MAX_CONTENT_BYTES) {
    throw new ValidationError(`${what} exceeds the content limit`);
  }
  if (canonicalText !== canonicalize(text)) {
    throw new ValidationError(`${what}.canonicalText is not the canonical content`);
  }
  if (identity !== canonicalIdentityOf(text)) {
    throw new ValidationError(`${what}.id does not match the canonical content`);
  }
}

/**
 * Validate one stored transcript source and return it detached. The source has
 * its own stored identity and the source's format selects the original's
 * shape: a `paste` source is the exact pasted text (its own JSON string), and
 * every file format is a hash reference, the file original's SHA-256 and exact
 * byte length (never base64 content). The extracted text is the authority for
 * the passages: every passage must name the stored source identity, keep its
 * stored id, sit at an in-bounds range that matches its text, and carry its
 * real line and column. Source and passage ids are never regenerated.
 */
function parseSource(
  value: unknown,
  what: string,
  transcriptId: string,
  format: ImportFormat,
): TranscriptSource {
  // The original's representation is chosen by the stored format, never by
  // which key happens to be present: a pasted source must carry its exact
  // text, while a file-format source must carry a hash and length. A source
  // carrying the other representation (or both) fails the exact key set.
  const pasted = format === "paste";
  const keys = pasted ? SOURCE_PASTE_KEYS : SOURCE_FILE_KEYS;
  const record = transcriptRecord(value, what, keys);
  const id = transcriptNonblank(record.id, `${what}.id`);
  const filename = transcriptNonblank(record.filename, `${what}.filename`);
  const extractedText = transcriptString(record.extractedText, `${what}.extractedText`);
  // The extracted text's identity must be the transcript's canonical identity,
  // so every source backs the one canonical transcript.
  requireCanonicalText(extractedText, canonicalize(extractedText), transcriptId, what);

  if (pasted) {
    // A pasted original is its exact text; the extracted text is the same text.
    const originalText = transcriptString(record.originalText, `${what}.originalText`);
    if (!isWellFormedUnicode(originalText)) {
      throw new ValidationError(`${what}.originalText is not well-formed Unicode`);
    }
    if (originalText !== extractedText) {
      throw new ValidationError(`${what}.extractedText must equal the pasted original text`);
    }
    return {
      id,
      format,
      filename,
      originalText,
      extractedText,
      passages: parsePassages(record.passages, extractedText, id, what),
    };
  }

  const originalSha256 = transcriptString(record.originalSha256, `${what}.originalSha256`);
  if (!HASH.test(originalSha256)) {
    throw new ValidationError(`${what}.originalSha256 must be a lowercase hex SHA-256`);
  }
  const originalLength = record.originalLength;
  if (
    typeof originalLength !== "number" ||
    !Number.isSafeInteger(originalLength) ||
    originalLength < 0 ||
    originalLength > MAX_CONTENT_BYTES
  ) {
    throw new ValidationError(
      `${what}.originalLength must be a non-negative safe integer within the content limit`,
    );
  }

  return {
    id,
    format,
    filename,
    originalSha256,
    originalLength,
    extractedText,
    passages: parsePassages(record.passages, extractedText, id, what),
  };
}

/**
 * Validate the stored passages of one source against its extracted text and
 * return them detached, keeping the stored identities exactly. Every passage
 * names the source, its id is unique, its range is in bounds and matches its
 * text, it does not overlap the passage before it, its location is the real
 * line and column, and a page-based source's pages never go backwards.
 */
function parsePassages(
  value: unknown,
  extractedText: string,
  id: string,
  what: string,
): readonly Passage[] {
  if (!Array.isArray(value)) {
    throw new ValidationError(`${what}.passages must be an array`);
  }
  const passages = value as readonly unknown[];
  if (passages.length === 0) {
    throw new ValidationError(`${what}.passages must not be empty`);
  }
  const breaks = lineBreaks(extractedText);
  const seen = new Set<string>();
  const validated: Passage[] = [];
  let previousEnd = 0;
  let previousPage = 0;
  for (let index = 0; index < passages.length; index += 1) {
    let passage: Passage;
    try {
      passage = validatePassage(passages[index]);
    } catch (cause) {
      throw new ValidationError(
        `${what}.passages[${index}] is invalid: ${cause instanceof Error ? cause.message : "unknown"}`,
      );
    }
    if (passage.sourceId !== id) {
      throw new ValidationError(`${what}.passages[${index}].sourceId must equal the source id`);
    }
    if (seen.has(passage.id)) {
      throw new ValidationError(`${what}.passages[${index}].id is duplicated`);
    }
    seen.add(passage.id);
    if (passage.range.end > extractedText.length || passage.range.start > extractedText.length) {
      throw new ValidationError(`${what}.passages[${index}] range runs past the extracted text`);
    }
    if (extractedText.slice(passage.range.start, passage.range.end) !== passage.text) {
      throw new ValidationError(`${what}.passages[${index}] text does not match its exact range`);
    }
    if (passage.range.start < previousEnd) {
      throw new ValidationError(`${what}.passages[${index}] overlaps the previous passage`);
    }
    const { line, column } = locateLineColumn(extractedText, passage.range.start, breaks);
    if (passage.location.line !== line || passage.location.column !== column) {
      throw new ValidationError(`${what}.passages[${index}] location is not the real line and column`);
    }
    if (passage.page !== undefined) {
      if (passage.page < previousPage) {
        throw new ValidationError(`${what}.passages[${index}] page goes backwards`);
      }
      previousPage = passage.page;
    }
    previousEnd = passage.range.end;
    validated.push(passage);
  }
  return validated;
}

/**
 * Validate one stored transcript: exact keys and types, its identity and
 * canonical content consistent, its meeting present, its sources non-empty,
 * each source with its own stored identity and exactly one kind of original,
 * chosen by its format, and its passages validated against each source.
 *
 * The stored canonical content is the transcript's, and each source's
 * extracted text must canonicalise to it. Several sources may back one
 * canonical transcript, with distinct originals (formats or bytes), but every
 * source identity is its own: no source may reuse another source's id.
 */
function parseTranscript(value: unknown, what: string): Transcript {
  const record = transcriptRecord(value, what, TRANSCRIPT_RECORD_KEYS);
  const id = transcriptString(record.id, `${what}.id`);
  if (!IDENTITY.test(id)) {
    throw new ValidationError(`${what}.id must be sha256: plus lowercase hex`);
  }
  const canonicalText = transcriptString(record.canonicalText, `${what}.canonicalText`);
  requireCanonicalText(canonicalText, canonicalText, id, what);
  // The canonical content is the content of a source: every source's extracted
  // text must canonicalise to it, so a transcript cannot mix unrelated content.
  const meetingId = transcriptNonblank(record.meetingId, `${what}.meetingId`);
  if (!Array.isArray(record.sources)) {
    throw new ValidationError(`${what}.sources must be an array`);
  }
  const rawSources = record.sources as readonly unknown[];
  if (rawSources.length === 0) {
    throw new ValidationError(`${what}.sources must not be empty`);
  }
  const sources: TranscriptSource[] = [];
  const seen = new Set<string>();
  for (let index = 0; index < rawSources.length; index += 1) {
    const raw = rawSources[index];
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
      throw new ValidationError(`${what}.sources[${index}] must be an object`);
    }
    const sourceFormat = transcriptFormat(
      (raw as Record<string, unknown>).format,
      `${what}.sources[${index}].format`,
    );
    const source = parseSource(raw, `${what}.sources[${index}]`, id, sourceFormat);
    if (seen.has(source.id)) {
      throw new ValidationError(`${what}.sources[${index}].id is duplicated`);
    }
    if (canonicalize(source.extractedText) !== canonicalText) {
      throw new ValidationError(
        `${what}.sources[${index}].extractedText is not the transcript's canonical content`,
      );
    }
    seen.add(source.id);
    sources.push(source);
  }
  return { id, canonicalText, meetingId, sources };
}

/**
 * Validate the stored transcript list against the loaded records and return it
 * detached. Each transcript belongs to exactly one meeting; the meeting must
 * exist and its engagement is resolved through the meeting's authoritative
 * parents, so the meeting's stored client and engagement links are the only
 * ones trusted. A transcript is an engagement-wide record: its identity and
 * its canonical content are unique within its engagement, even when two
 * transcripts' originals differ, so no engagement may hold the same
 * transcript twice. The same content in a different engagement is a different
 * transcript, not a clash, so identical canonical content may exist once in
 * each of several engagements. A stored source or passage identity is kept as
 * stored and never regenerated.
 */
function parseTranscripts(
  value: unknown,
  state: Pick<Snapshot, "clients" | "engagements" | "projects" | "meetings">,
): readonly Transcript[] {
  if (!Array.isArray(value)) {
    throw new ValidationError("transcripts must be an array");
  }
  const seenIds = new Set<string>();
  const seenContent = new Map<string, string>();
  return value.map((raw, index) => {
    const transcript = parseTranscript(raw, `transcripts[${index}]`);
    const meeting = state.meetings.find((m) => m.id === transcript.meetingId);
    if (meeting === undefined) {
      throw new ValidationError(
        `transcripts[${index}] references missing meeting ${JSON.stringify(transcript.meetingId)}`,
      );
    }
    try {
      requireWorkParents(state, meeting.clientId, meeting.engagementId, meeting.projectId);
    } catch (cause) {
      throw new ValidationError(
        `transcripts[${index}] meeting ${JSON.stringify(meeting.id)} has invalid parent links`,
      );
    }
    // The identity and the canonical content are unique within the engagement
    // the meeting authoritatively belongs to. A distinct engagement is a
    // distinct scope, so the same identity there is a different transcript.
    const idKey = `${meeting.engagementId}\u0000${transcript.id}`;
    if (seenIds.has(idKey)) {
      throw new ValidationError(
        `engagement ${JSON.stringify(meeting.engagementId)} holds duplicate transcript id ` +
          JSON.stringify(transcript.id),
      );
    }
    seenIds.add(idKey);
    const key = `${meeting.engagementId}\u0000${transcript.canonicalText}`;
    const previous = seenContent.get(key);
    if (previous !== undefined) {
      throw new ValidationError(
        `engagement ${JSON.stringify(meeting.engagementId)} holds duplicate canonical transcript content ` +
          `(${JSON.stringify(previous)} and ${JSON.stringify(transcript.id)})`,
      );
    }
    seenContent.set(key, transcript.id);
    return transcript;
  });
}

/** The line breaks in `text`, as UTF-16 offsets; a `\r\n` counts once at its `\r`. */
function lineBreaks(text: string): number[] {
  const offsets: number[] = [];
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    if (code === 13) {
      offsets.push(index);
      if (text.charCodeAt(index + 1) === 10) index += 1;
    } else if (code === 10) {
      offsets.push(index);
    }
  }
  return offsets;
}

/** The 1-based line and column of an offset, found in the sorted `breaks` list. */
function locateLineColumn(
  text: string,
  offset: number,
  breaks: readonly number[],
): { line: number; column: number } {
  let low = 0;
  let high = breaks.length;
  while (low < high) {
    const middle = (low + high) >>> 1;
    if (breaks[middle] < offset) low = middle + 1;
    else high = middle;
  }
  let lineStart = 0;
  if (low > 0) {
    const previous = breaks[low - 1];
    lineStart =
      text.charCodeAt(previous) === 13 && text.charCodeAt(previous + 1) === 10
        ? previous + 2
        : previous + 1;
  }
  return { line: low + 1, column: offset - lineStart + 1 };
}

function parseState(text: string): State {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (cause) {
    throw new PersistenceError("Stored data is not valid JSON", { cause });
  }
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new PersistenceError("Stored data must be a JSON object");
  }
  const record = raw as Record<string, unknown>;
  const version = record.schemaVersion;
  if (
    version !== SCHEMA_VERSION &&
    version !== TRANSCRIPT_SCHEMA_VERSION &&
    version !== JOURNAL_SCHEMA_VERSION &&
    version !== FLAGS_SCHEMA_VERSION &&
    version !== WORK_SCHEMA_VERSION &&
    version !== LEGACY_SCHEMA_VERSION
  ) {
    throw new PersistenceError(
      `Unsupported stored schema version: ${JSON.stringify(version)}`,
    );
  }
  // Version 1 snapshots predate the work collections; they are accepted as
  // documents with empty task, item and meeting collections. Versions 1 and 3
  // predate archival flags: they are accepted as active records, and no flag is
  // invented for them. Versions 1, 3 and 4 predate the activity journal: they
  // are accepted with an empty journal in memory and the file is not rewritten
  // at open time. Versions 1 to 5 predate the transcripts: they are accepted
  // with an empty transcript list, and no transcript is invented for them.
  // Each version keeps the strict key rules of its own generation: version 1
  // must contain exactly the hierarchy keys, so a document that mentions a work
  // collection or a work counter while claiming the old version is refused
  // rather than guessed at. Versions 3 and 4 must contain exactly the hierarchy
  // plus the work collections, version 5 must contain exactly those plus the
  // journal, and version 6 must contain exactly those plus the transcripts.
  // Only versions 4, 5 and 6 may carry an `archived` field, and only as a
  // boolean; `true` means archived and `false` means active, read exactly as an
  // absent flag.
  const legacy = version === LEGACY_SCHEMA_VERSION;
  const latest = version === SCHEMA_VERSION;
  const transcriptSchema = version === SCHEMA_VERSION || version === TRANSCRIPT_SCHEMA_VERSION;
  const journal =
    transcriptSchema || version === JOURNAL_SCHEMA_VERSION;
  const transcripts = transcriptSchema;
  const flagsAllowed =
    journal || version === FLAGS_SCHEMA_VERSION;
  const allowedKeys = legacy
    ? LEGACY_STATE_KEYS
    : latest
      ? STATE_KEYS
      : transcriptSchema
        ? PREVIOUS_STATE_KEYS
        : journal
          ? JOURNAL_STATE_KEYS
          : FLAGS_STATE_KEYS;
  for (const key of Object.keys(record)) {
    if (!(allowedKeys as readonly string[]).includes(key)) {
      throw new PersistenceError(`Stored data has unsupported field ${JSON.stringify(key)}`);
    }
  }
  if (!transcripts && version !== LEGACY_SCHEMA_VERSION) {
    if ("transcripts" in record) {
      throw new PersistenceError(
        `Stored schema version ${version} cannot contain transcripts`,
      );
    }
  }
  if (legacy) {
    for (const key of WORK_KEYS) {
      if (key in record) {
        throw new PersistenceError(
          `Stored schema version ${LEGACY_SCHEMA_VERSION} cannot contain ${key}`,
        );
      }
    }
  }
  if (!journal) {
    for (const key of ACTIVITY_KEYS) {
      if (key in record) {
        throw new PersistenceError(
          `Stored schema version ${version} cannot contain ${key}`,
        );
      }
    }
  }
  const state = emptyState();
  const highest: Record<string, number> = {};
  for (const key of COLLECTION_KEYS) {
    const collection = collections[key];
    // Older documents predate the work collections and the ledger: they are
    // read as empty lists in memory, and a key they do mention is refused by
    // the exact-key check above.
    const values =
      legacy && (WORK_KEYS as readonly string[]).includes(key)
        ? []
        : key === "timeEntries" && !latest
          ? []
          : record[key];
    if (!Array.isArray(values)) {
      throw new PersistenceError(`Stored ${key} must be an array`);
    }
    const seen = new Set<string>();
    const parsedItems = values.map((value, index) => {
      let parsed: { id: string; archived?: boolean; finishedOn?: string };
      try {
        // Engagement billing terms belong to schema 7 alone: a raw pre-7
        // record is refused before the parser could default the rule.
        if (
          key === "engagements" &&
          !latest &&
          typeof value === "object" &&
          value !== null &&
          !Array.isArray(value)
        ) {
          const raw = value as Record<string, unknown>;
          if (raw.hourlyRate !== undefined || raw.roundingRule !== undefined) {
            throw new ValidationError(
              `Stored schema version ${version} cannot contain engagement billing terms`,
            );
          }
        }
        // A client hourly rate belongs to schema 7 alone: a raw pre-7 client
        // naming the field is refused before the parser could read or drop it.
        if (
          key === "clients" &&
          !latest &&
          typeof value === "object" &&
          value !== null &&
          !Array.isArray(value)
        ) {
          const raw = value as Record<string, unknown>;
          if (Object.hasOwn(raw, "hourlyRate")) {
            throw new ValidationError(
              `Stored schema version ${version} cannot contain client billing terms`,
            );
          }
        }
        // Task note logs belong to schema 7 alone: a raw pre-7 task naming the
        // field — an empty array included — is refused rather than trimmed or
        // read as an unrecorded log.
        if (
          key === "tasks" &&
          !latest &&
          typeof value === "object" &&
          value !== null &&
          !Array.isArray(value)
        ) {
          const raw = value as Record<string, unknown>;
          if (Object.hasOwn(raw, "notes")) {
            throw new ValidationError(
              `Stored schema version ${version} cannot contain task notes`,
            );
          }
        }
        parsed = collection.parse(value, `${key}[${index}]`);
        // Only schema 4 may carry archival flags; older documents are read
        // strictly, so a flag on a version 1 or 3 record is refused rather
        // than silently dropped. Meetings never carry a flag.
        if (!flagsAllowed && parsed.archived !== undefined) {
          throw new ValidationError(
            `Stored schema version ${version} cannot contain an archived flag`,
          );
        }
        // Completion dates are a schema 6 field: older documents keep their
        // own exact-field rules, so a date in a pre-6 record is refused rather
        // than dropped or turned into an undated one.
        if (!transcriptSchema && parsed.finishedOn !== undefined) {
          throw new ValidationError(
            `Stored schema version ${version} cannot contain a finishedOn date`,
          );
        }
        // Schema 5 added the task status `waiting`. The legacy schemas keep
        // their old status rules, so a legacy task must still hold one of the
        // three original statuses rather than being read under the new rule.
        if (
          key === "tasks" &&
          !journal &&
          !(LEGACY_TASK_STATUSES as readonly string[]).includes(
            (parsed as Task).status,
          )
        ) {
          throw new ValidationError(
            `Stored schema version ${version} cannot contain task status ${JSON.stringify((parsed as Task).status)}`,
          );
        }
      } catch (cause) {
        throw new PersistenceError(
          `Stored ${collection.kind} at ${key}[${index}] is invalid`,
          { cause },
        );
      }
      if (seen.has(parsed.id)) {
        throw new PersistenceError(
          `Stored ${key} contains duplicate id ${JSON.stringify(parsed.id)}`,
        );
      }
      seen.add(parsed.id);
      const suffix = idSuffix(collection.kind, parsed.id);
      if (suffix === null) {
        throw new PersistenceError(
          `Stored ${collection.kind} id ${JSON.stringify(parsed.id)} is not a stable generated id`,
        );
      }
      highest[key] = Math.max(highest[key] ?? 0, suffix);
      return parsed;
    });
    (state[key] as unknown[]).push(...parsedItems);
  }
  const nextIds = record.nextIds;
  if (typeof nextIds !== "object" || nextIds === null || Array.isArray(nextIds)) {
    throw new PersistenceError("Stored nextIds must be an object");
  }
  // Only schema 7 may carry the ledger's counter: an older document naming it
  // is refused rather than guessed at.
  const allowedCounters = legacy
    ? LEGACY_COLLECTION_KEYS
    : latest
      ? COLLECTION_KEYS
      : PRE_TIME_COLLECTION_KEYS;
  for (const [key, value] of Object.entries(nextIds)) {
    if (!(allowedCounters as readonly string[]).includes(key)) {
      throw new PersistenceError(`Stored nextIds has unsupported field ${JSON.stringify(key)}`);
    }
    if (
      !Number.isSafeInteger(value) ||
      (value as number) < 1 ||
      (value as number) >= Number.MAX_SAFE_INTEGER
    ) {
      // A counter at the safe-integer ceiling would produce a duplicate id on
      // the next allocation, so it is refused rather than accepted.
      throw new PersistenceError(
        `Stored nextIds.${key} must be a positive safe integer that can still advance`,
      );
    }
    const used = highest[key] ?? 0;
    // The counter may equal the highest allocated id only when that id is the
    // last one that can be allocated safely: the collection is then exhausted
    // and allocation is refused rather than producing a duplicate or an unsafe
    // counter. A counter below the highest id would reproduce an existing id,
    // so it is refused.
    if (
      (value as number) < used ||
      ((value as number) === used && used !== Number.MAX_SAFE_INTEGER - 1)
    ) {
      throw new PersistenceError(
        `Stored nextIds.${key} cannot safely advance past existing id ${collections[key as CounterKey].kind}-${used}`,
      )
    }
    state.nextIds[key] = value as number;
  }
  // Every collection with records must have a counter that covers them.
  for (const key of COLLECTION_KEYS) {
    const used = highest[key] ?? 0;
    if (used > 0 && state.nextIds[key] === undefined) {
      throw new PersistenceError(
        `Stored nextIds.${key} is missing while id ${collections[key].kind}-${used} exists`,
      );
    }
  }
  // Referential integrity must hold when loading.
  for (const engagement of state.engagements) {
    if (!state.clients.some((client) => client.id === engagement.clientId)) {
      throw new PersistenceError(
        `Stored engagement ${engagement.id} references missing client ${engagement.clientId}`,
      );
    }
  }
  for (const project of state.projects) {
    if (!state.engagements.some((e) => e.id === project.engagementId)) {
      throw new PersistenceError(
        `Stored project ${project.id} references missing engagement ${project.engagementId}`,
      );
    }
  }
  if (journal) {
    // A schema 5 document must carry both journal fields. The journal is
    // validated against the records just parsed: every target must exist, ids
    // must be unique, and the counter must be able to advance past them. No
    // event is invented for older documents, and a malformed
    // journal refuses the whole document rather than being repaired.
    try {
      const parsed = parseActivity(record.activity, record.nextActivityId, state);
      state.activity = [...parsed.activity];
      state.nextActivityId = parsed.nextActivityId;
    } catch (cause) {
      throw new PersistenceError("Stored activity journal is invalid", { cause });
    }
  }
  // Work records are linked to a client, that client's engagement and, when
  // present, a project inside the same engagement, exactly as for new creates.
  for (const key of WORK_KEYS) {
    for (const record of state[key] as readonly WorkRecord[]) {
      try {
        requireWorkParents(state, record.clientId, record.engagementId, record.projectId);
      } catch (cause) {
        throw new PersistenceError(
          `Stored ${collections[key].kind} ${record.id} has invalid parent links`,
          { cause },
        );
      }
    }
  }
  if (latest) {
    // Every stored time entry keeps the parent chain it was written with: its
    // client, that client's engagement and, when linked, a project inside it.
    for (const entry of state.timeEntries) {
      try {
        requireWorkParents(state, entry.clientId, entry.engagementId, entry.projectId);
      } catch (cause) {
        throw new PersistenceError(
          `Stored time entry ${entry.id} has invalid parent links`,
          { cause },
        );
      }
    }
  }
  if (transcripts) {
    // A malformed transcript refuses the whole document rather than being
    // repaired. Opening never rewrites the file, and the file is left intact
    // when opening is refused.
    try {
      state.transcripts = [...parseTranscripts(record.transcripts, state)];
    } catch (cause) {
      throw new PersistenceError(`Stored transcripts are invalid: ${(cause as Error)?.message}`, { cause });
    }
  }
  // Version 7 stores the validated time settings, the validated time entries
  // and the one running stopwatch record. The settings must be complete and
  // valid, each entry is parsed and linked like any create, and the timer
  // record is validated strictly — exact keys, canonical timestamps, pause
  // chronology and the summed paused milliseconds — against the same parent
  // chain check. Legacy documents keep the defaults initialized in memory
  // without rewriting the file on open.
  if (latest) {
    if (!("settings" in record)) {
      throw new PersistenceError("Stored schema version 7 must contain settings");
    }
    try {
      state.settings = validateTimeSettings(record.settings);
    } catch (cause) {
      throw new PersistenceError("Stored settings are invalid", { cause });
    }
    if (!("runningTimer" in record)) {
      throw new PersistenceError("Stored schema version 7 must contain runningTimer");
    }
    if (record.runningTimer !== null) {
      let timer: RunningTimer;
      try {
        timer = parseRunningTimer(record.runningTimer, "runningTimer");
        requireWorkParents(state, timer.clientId, timer.engagementId, timer.projectId);
      } catch (cause) {
        throw new PersistenceError("Stored runningTimer is invalid", { cause });
      }
      state.runningTimer = timer;
    } else {
      state.runningTimer = null;
    }
  }
  return state;
}

/**
 * The private snapshot the store hands its own renderer: the public snapshot
 * plus a frozen, id-keyed over-twelve-hour review decision for every stopped
 * timer draft. The lookup is attached non-enumerably, so Object.keys and JSON
 * serialization see the public shape alone and no pause evidence escapes.
 */
type ReviewSnapshot = Snapshot & {
  readonly timerReviewById?: Readonly<Record<string, boolean>>;
};

function snapshotOf(state: State): Snapshot {
  const reviewById: Record<string, boolean> = {};
  for (const entry of state.timeEntries) {
    if (entry.startedAt === undefined || entry.endedAt === undefined) continue;
    const pauses = (entry.pauseHistory ?? []).map(
      (pause) =>
        [
          new Date(pause[0]).getTime(),
          pause[1] === null ? null : new Date(pause[1]).getTime(),
        ] as const,
    );
    const active = activeMilliseconds(
      new Date(entry.startedAt).getTime(),
      new Date(entry.endedAt).getTime(),
      pauses,
    );
    reviewById[entry.id] = active > REVIEW_THRESHOLD_MILLISECONDS;
  }
  const snapshot = {
    clients: clone(state.clients),
    engagements: clone(state.engagements),
    projects: clone(state.projects),
    tasks: clone(state.tasks),
    items: clone(state.items),
    meetings: clone(state.meetings),
    // A snapshot exposes only the retained journal. The loaded state keeps the
    // whole validated history until a successful save writes the bounded
    // journal, so a failed save can roll back to the previous disk contents.
    activity: clone(retainedActivity(state.activity)),
    transcripts: clone(state.transcripts),
    settings: clone(state.settings),
    // Every snapshot entry carries the one shared projection, so a reader and
    // a mutation result always report the same hours and amount. The running
    // timer is cloned before the freeze so a reader can never reach committed
    // state through it.
    timeEntries: clone(state.timeEntries.map(projectTimeEntry)),
    runningTimer: state.runningTimer === null ? null : clone(state.runningTimer),
  } as ReviewSnapshot;
  Object.defineProperty(snapshot, "timerReviewById", {
    value: Object.freeze(reviewById),
    enumerable: false,
    writable: false,
    configurable: false,
  });
  return deepFreeze(snapshot);
}

/** The parent links every work record shares. */
interface WorkParents {
  readonly clientId: string;
  readonly engagementId: string;
  readonly projectId?: string;
}

type WorkRecord = WorkParents & { readonly id: string };

/**
 * Check that a work record's links form a chain: the engagement belongs to the
 * client and, when a project is given, the project belongs to that engagement.
 * A link value that is not a usable id, or a missing or mismatched record, is
 * refused. This is shared by creates, edits and snapshot loading.
 */
function requireWorkParents(
  state: Pick<Snapshot, "clients" | "engagements" | "projects">,
  clientId: string,
  engagementId: string,
  projectId: string | undefined,
): void {
  const client = requireParentId(clientId, "clientId", "client");
  const engagement = requireParentId(engagementId, "engagementId", "engagement");
  findRecord(state.clients, client, "client");
  const parent = findRecord(state.engagements, engagement, "engagement");
  if (parent.clientId !== client) {
    throw new ValidationError(
      `engagementId ${JSON.stringify(engagement)} does not belong to clientId ${JSON.stringify(client)}`,
      {
        kind: "placement",
        reason: "link_mismatch",
        selector: "engagementId",
        family: "engagement",
        id: engagement,
        clientId: client,
        links: [engagement, parent.clientId, client],
      },
    );
  }
  if (projectId === undefined) return;
  const project = requireParentId(projectId, "projectId", "project");
  const found = findRecord(state.projects, project, "project");
  if (found.engagementId !== engagement) {
    throw new ValidationError(
      `projectId ${JSON.stringify(project)} does not belong to engagementId ${JSON.stringify(engagement)}`,
      {
        kind: "placement",
        reason: "link_mismatch",
        selector: "projectId",
        family: "project",
        id: project,
        links: [project, found.engagementId, engagement],
      },
    );
  }
}

/**
 * Resolve the project link for a create from the supplied field, then validate
 * the whole parent chain.
 */
function workParentFields(
  state: State,
  input: WorkParents,
): { clientId: string; engagementId: string; projectId?: string } {
  const projectId = input.projectId;
  requireWorkParents(state, input.clientId, input.engagementId, projectId);
  return {
    clientId: input.clientId,
    engagementId: input.engagementId,
    ...(projectId === undefined ? {} : { projectId }),
  };
}

/**
 * Resolve the project link for an edit. The supplied link is validated against
 * the record's immutable engagement, so it can be set or changed only within
 * that engagement. `clearProject` removes it; supplying both is refused rather
 * than silently preferring one.
 */
function editedProjectId(
  state: State,
  current: WorkRecord,
  edit: { projectId?: string; clearProject?: boolean },
): { projectId: string | undefined; clear: boolean } {
  if (edit.clearProject !== undefined && typeof edit.clearProject !== "boolean") {
    throw new ValidationError("clearProject must be a boolean");
  }
  if (edit.clearProject === true && edit.projectId !== undefined) {
    throw new ValidationError("projectId and clearProject cannot both be supplied");
  }
  if (edit.clearProject === true) return { projectId: undefined, clear: true };
  return {
    projectId: edit.projectId === undefined ? current.projectId : edit.projectId,
    clear: false,
  };
}

/**
 * Build the shared parent fields of an edited work record. `clear` says whether
 * the edit cleared the project link, so the record's old project link is
 * dropped rather than retained when the fields are merged.
 */
function editedParents(
  state: State,
  current: WorkRecord,
  edit: { projectId?: string; clearProject?: boolean },
): { clientId: string; engagementId: string; projectId?: string; clear: boolean } {
  const { projectId, clear } = editedProjectId(state, current, edit);
  requireWorkParents(state, current.clientId, current.engagementId, projectId);
  return {
    clientId: current.clientId,
    engagementId: current.engagementId,
    ...(projectId === undefined ? {} : { projectId }),
    clear,
  };
}

/**
 * Return the detached, frozen records in `items` whose links match a selector
 * scope. The scope is always a client, optionally narrowed by engagement or
 * project; an omitted filter is refused rather than widening to every client.
 * The caller's filter is never trusted as a record link: it only narrows which
 * records are returned.
 */
function selectWork<T extends WorkParents>(
  items: readonly T[],
  filter: WorkFilter,
): readonly T[] {
  if (filter === undefined || filter === null || typeof filter !== "object") {
    throw new ValidationError("a client-scoped WorkFilter is required");
  }
  const clientId = requireParentId(filter.clientId, "clientId", "client");
  const engagementId =
    filter.engagementId === undefined
      ? undefined
      : requireParentId(filter.engagementId, "engagementId", "engagement");
  const projectId =
    filter.projectId === undefined
      ? undefined
      : requireParentId(filter.projectId, "projectId", "project");
  return deepFreeze(
    clone(
      items.filter(
        (item) =>
          item.clientId === clientId &&
          (engagementId === undefined || item.engagementId === engagementId) &&
          (projectId === undefined || item.projectId === projectId),
      ),
    ),
  );
}

function findRecord<T extends { id: string }>(
  items: readonly T[],
  id: string,
  kind: string,
): T {
  const found = items.find((item) => item.id === id);
  if (!found) {
    const message = `No ${kind} with id ${JSON.stringify(id)}`;
    if (kind === "time entry") {
      throw new MissingRecordError(
        message,
        { kind: "time entry", id },
        { kind: "missing_record", family: "time entry", id },
      );
    }
    throw new MissingRecordError(message, undefined, {
      kind: "missing_record",
      family: recordFamilyOf(kind),
      id,
    });
  }
  return found;
}

/** The model's record family for one store kind argument. */
function recordFamilyOf(kind: string): RecordFamily {
  if (kind === "item" || kind === "work item") return "work item";
  if (kind === "client" || kind === "engagement" || kind === "project" || kind === "task" || kind === "meeting") return kind;
  return "time entry";
}

/** Copy the fields the caller supplied; omitted fields are absent. */
function supplied<T extends object>(input: T, keys: readonly (keyof T)[]): Partial<T> {
  const result: Partial<T> = {};
  for (const key of keys) {
    if (input[key] !== undefined) result[key] = input[key];
  }
  return result;
}

/** Validate a supplied parent link value before checking that it exists. */
function requireParentId(value: unknown, field: string, kind: string): string {
  if (typeof value !== "string" || value.trim() === "") {
    throw new ValidationError(`${field} must be a nonblank ${kind} id`, {
      kind: "placement",
      reason: "blank_link",
      selector: field as PlacementSelector,
      family: recordFamilyOf(kind),
      id: typeof value === "string" ? value : undefined,
    });
  }
  return value;
}

/**
 * Format a validated instant as the canonical UTC text the journal stores: a
 * calendar date and time with exactly three fractional digits and a trailing
 * `Z`. Years outside the four-digit range a canonical timestamp can spell are
 * refused rather than padded or truncated.
 */
function canonicalInstant(date: Date): string {
  let year: number;
  let instant: number;
  let iso: string;
  try {
    // An invalid `Date` (for example `new Date(NaN)`) has no instant: reading
    // its year and time yields NaN and `toISOString` throws a `RangeError`.
    // Both are turned into a persistence failure here, never a raw error.
    year = date.getUTCFullYear();
    instant = date.getTime();
    iso = date.toISOString();
  } catch (cause) {
    throw new PersistenceError("The activity clock returned an invalid date", { cause });
  }
  if (
    typeof iso !== "string" ||
    Number.isNaN(year) ||
    year < 0 ||
    year > 9999 ||
    !Number.isFinite(instant)
  ) {
    throw new PersistenceError(
      "The activity clock returned an instant outside the canonical year range",
    );
  }
  // `toISOString` spells years 0 to 9999 as four digits already; a signed or
  // extended year would not be canonical.
  if (iso.length !== 24) {
    throw new PersistenceError(
      "The activity clock returned an instant outside the canonical year range",
    );
  }
  // A `Date` whose `toISOString` is overridden (or otherwise returns
  // malformed text) can pass the length check while carrying a non-canonical
  // or impossible instant. Rebuild the canonical text from the intrinsic
  // millisecond value and require the supplied text to be exactly that, so
  // only a well-formed instant that round-trips is accepted.
  let rebuilt: string;
  try {
    // A finite millisecond value can still lie outside the range `Date`
    // supports, in which case reconstruction throws a `RangeError`. That is
    // an invalid clock, never a raw error escaping the mutation.
    rebuilt = new Date(instant).toISOString();
  } catch (cause) {
    throw new PersistenceError("The activity clock returned an invalid date", { cause });
  }
  if (rebuilt !== iso) {
    throw new PersistenceError(
      "The activity clock returned text that is not a canonical UTC instant",
    );
  }
  return iso;
}

/**
 * The outcome of a mutation that is about to be persisted: the validated
 * resulting value the operation resolves with, and, when the mutation changed
 * the record effectively, the journal event it earns. A no-op mutation has no
 * `event` and records nothing.
 */
interface MutationChange<T> {
  readonly value: T;
  readonly event?: {
    readonly action: ActivityAction;
    readonly targetKind: ActivityTargetKind;
    readonly targetId: string;
    readonly detail?: ActivityEvent["detail"];
  };
  /**
   * The draft record that is entering its finished state in this mutation. Its
   * completion date is stamped inside `commit`, from the same validated clock
   * reading that stamps this mutation's journal event, so the record and the
   * event describe one instant and are saved by the one write.
   */
  readonly finished?: { readonly record: { finishedOn?: string } };
}

/**
 * The store's local calendar day for a validated UTC instant, as YYYY-MM-DD.
 * Local getters are used on purpose: the completion date is the day the
 * server's own calendar shows, and it is read from the one clock reading the
 * commit already validated rather than from a second reading.
 */
function localFinishedOn(instant: string): string {
  const date = new Date(instant);
  const text = `${String(date.getFullYear()).padStart(4, "0")}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
  try {
    return requireDate(text, "finishedOn");
  } catch (cause) {
    throw new PersistenceError("The activity clock returned an unrepresentable local date", { cause });
  }
}

/**
 * What a transcript commit resolves with: the committed meeting, the canonical
 * transcript and its sources, and whether the commit created a meeting, wrote
 * a new original or only recorded the metadata.
 */
export interface TranscriptCommit {
  readonly meetingId: string;
  readonly transcriptId: string;
  readonly sourceIds: readonly string[];
  /** True when this commit created a meeting (one create event). */
  readonly createdMeeting: boolean;
  /** True when this commit attached a new original (one edit event). */
  readonly attachedOriginal: boolean;
}

/**
 * Whether two record values are the same validated record, treating an absent
 * archival flag and `false` as equivalent: that is the only difference the two
 * spellings may show.
 */
/**
 * Attach the completion stamp to an edit that genuinely enters the finished
 * state. The same record object is named as the returned value and as the
 * stamp target, so the clone the operation resolves with and the record the
 * draft persists through the same field.
 */
function withFinished<T extends object>(
  change: MutationChange<T>,
  entering: boolean,
  record: T,
): MutationChange<T> {
  return entering ? { ...change, finished: { record } } : change;
}

/**
 * The change of an edit, or undefined when nothing actually changed. The
 * comparison uses the validated resulting record values, with absent and
 * `false` archival flags equivalent, so an edit that only respells a flag, or
 * that supplies the values already stored, is a no-op and records no event.
 */
function editedChange<T extends object & { id: string }>(
  targetKind: ActivityTargetKind,
  updated: T,
  current: object,
): MutationChange<T> {
  const detail = changedEditDetail(targetKind, current, updated);
  return detail === undefined
    ? { value: updated }
    : {
        value: updated,
        event: { action: "edit", targetKind, targetId: updated.id, detail },
      };
}

/**
 * The change of an archive or restore, or undefined when the record already
 * holds the requested flag. An absent flag and `false` both mean active, so
 * respelling an active record's flag is a no-op that records no event.
 */
function archivedChange<T extends object & { id: string }>(
  updated: T,
  current: object,
  targetKind: ActivityTargetKind,
  archived: boolean,
): MutationChange<T> {
  const already = ((current as { archived?: boolean }).archived === true) === archived;
  return already
    ? { value: updated }
    : {
        value: updated,
        event: {
          action: archived ? "archive" : "restore",
          targetKind,
          targetId: updated.id,
        },
      };
}

/**
 * Apply one validated archive or restore to the draft and report its change.
 * The event's target kind is the validated archival kind.
 */
function applyArchivedChange(
  draft: State,
  args: { kind: ArchiveKind; id: string; archived: boolean },
): MutationChange<void> {
  const key = ARCHIVE_COLLECTION_KEYS[args.kind];
  const items = draft[key];
  const current = findRecord(
    items as readonly { id: string }[],
    args.id,
    args.kind,
  );
  // Rebuild the record so `true` adds the flag and `false` drops it; every
  // other field, including links and counters, is untouched. The record is
  // parsed again so a rebuilt record is still strictly valid.
  const rebuilt: Record<string, unknown> = { ...current };
  if (args.archived) rebuilt.archived = true;
  else delete rebuilt.archived;
  const updated = collections[key].parse(rebuilt, args.kind);
  const index = items.findIndex((item) => item.id === args.id);
  (items as unknown[])[index] = updated;
  // `true` archives and `false` removes the flag. When the record already
  // effectively holds the requested flag, this is a no-op: the record is
  // rebuilt (respelled) and persisted as before, but no event is recorded.
  return { value: undefined, event: archivedChange(updated, current, args.kind, args.archived).event };
}

function errorCode(cause: unknown): string | undefined {
  if (typeof cause !== "object" || cause === null) return undefined;
  const code = (cause as { code?: unknown }).code;
  return typeof code === "string" ? code : undefined;
}

function isMissing(cause: unknown): boolean {
  return errorCode(cause) === "ENOENT";
}

/** Write all of `data`, honoring Node's byte offset when a write is short. */
function writeFully(fs: FileSystem, fd: number, data: string): void {
  const buffer = Buffer.from(data, "utf8");
  let offset = 0;
  while (offset < buffer.length) {
    const written = fs.writeSync(fd, buffer.subarray(offset));
    if (!Number.isInteger(written) || written <= 0 || written > buffer.length - offset) {
      throw new PersistenceError("Failed to write the temporary store file");
    }
    offset += written;
  }
}

/**
 * Close a descriptor on an initial (non-cleanup) path. Any failure, including
 * one that resembles an already-closed descriptor, is an operation failure that
 * must be reported; only cleanup after a reported failure may treat EBADF as
 * released.
 */
function closeInitialDescriptorSync(fs: FileSystem, fd: number): void {
  fs.closeSync(fd);
}

/**
 * Close a descriptor owned during lock acquisition. EBADF means it is already
 * closed; any other failure leaves it possibly open.
 */
function closeDescriptorSync(
  fs: FileSystem,
  fd: number,
): { closed: boolean; failure?: unknown } {
  try {
    fs.closeSync(fd);
    return { closed: true };
  } catch (cause) {
    if (errorCode(cause) === "EBADF") return { closed: true };
    return { closed: false, failure: cause };
  }
}

/**
 * An implementation-owned failure that retains both the operation failure and
 * the cleanup failure that followed it. The original failures are never
 * mutated, so a frozen error or a non-Error throw is preserved intact.
 */
class CombinedFailure extends Error {
  readonly operation: unknown;
  readonly cleanup: unknown;

  constructor(operation: unknown, cleanup: unknown) {
    super("The operation failed and its cleanup also failed");
    this.name = "CombinedFailure";
    this.operation = operation;
    this.cleanup = cleanup;
  }
}

/** Keep both the operation failure and the cleanup failure as one owned error. */
function failureOr(cause: unknown, cleanup: unknown): unknown {
  return new CombinedFailure(cause, cleanup);
}

/** Input fields accepted when starting a stopwatch session. */
export interface TimerStart {
  clientId?: string;
  engagementId?: string;
  projectId?: string;
  /** Defaults to research. */
  kind?: TimerKind;
  /** Optional trimmed single-line note; blank when omitted. */
  note?: string;
}

/** Input fields accepted when stopping the running session. */
export interface TimerStop {
  /** Explicit description wins over the session note; blank falls back. */
  description?: string;
  /** Canonical UTC end; omitted defaults to the clock instant. */
  endedAt?: string;
}

/** The review fields a timer end correction may apply beside the new end. */
export interface TimerEndCorrection {
  date?: string;
  kind?: TimeEntryKind;
  type?: TimeEntryType;
  description?: string;
  /** Omitted preserves the stored rate; an explicit null leaves it unset. */
  rate?: number | null;
  state?: TimeEntryState;
}

/** What a stop or an end correction resolves with: the draft and its review flag. */
export interface TimerStopResult {
  readonly entry: TimeEntryView;
  readonly over12Hours: boolean;
}

const TIMER_START_KEYS = ["clientId", "engagementId", "projectId", "kind", "note"] as const;
const TIMER_STOP_KEYS = ["description", "endedAt"] as const;
const TIMER_CORRECTION_KEYS = [
  "date",
  "kind",
  "type",
  "description",
  "rate",
  "state",
] as const;

/** Reject any key outside a closed list before a value is read. */
function requireClosedKeys(record: Record<string, unknown>, keys: readonly string[], what: string): void {
  for (const key of Object.keys(record)) {
    if (!(keys as readonly string[]).includes(key)) {
      throw new ValidationError(`${what} has unsupported field ${JSON.stringify(key)}`);
    }
  }
}

function requireKeyRecord(value: unknown, what: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new ValidationError(`${what} must be an object`);
  }
  return value as Record<string, unknown>;
}

/**
 * Validate a timer note or stop description: single-line text, refused before
 * trimming, then trimmed. The readable label and the submitted control key are
 * supplied separately so a multiline refusal always names its own control.
 */
function requireTimerNote(value: unknown, what: string, control: string): string {
  if (typeof value !== "string") {
    throw new ValidationError(`${what} must be a string`);
  }
  if (/[\r\n\u2028\u2029]/.test(value)) {
    throw new ValidationError(
      `${what} must be single-line text`,
      timerFieldDiagnostic(control, "multiline_text"),
    );
  }
  return value.trim();
}

/**
 * Validate the closed start input of a stopwatch session. The requested
 * placement is kept as supplied so the shared resolver produces its own
 * missing, ambiguous and mismatched messages; the kind defaults to research
 * and the note to empty text.
 */
function requireTimerStart(value: unknown): {
  readonly placement: { readonly clientId?: string; readonly engagementId?: string; readonly projectId?: string };
  readonly kind: TimerKind;
  readonly note: string;
} {
  const what = "timer";
  const record = requireKeyRecord(value, what);
  requireClosedKeys(record, TIMER_START_KEYS, what);
  const placement: { clientId?: string; engagementId?: string; projectId?: string } = {};
  for (const key of ["clientId", "engagementId", "projectId"] as const) {
    const supplied = record[key];
    if (supplied === undefined) continue;
    if (typeof supplied !== "string") {
      throw new ValidationError(`Argument ${key} must be a string.`);
    }
    placement[key] = supplied;
  }
  const kind =
    record.kind === undefined
      ? ("research" as TimerKind)
      : (function validated(): TimerKind {
          if (
            typeof record.kind !== "string" ||
            !(TIMER_KINDS as readonly string[]).includes(record.kind)
          ) {
            throw new ValidationError(`timer.kind must be one of ${TIMER_KINDS.join(", ")}`);
          }
          return record.kind as TimerKind;
        })();
  const note = record.note === undefined ? "" : requireTimerNote(record.note, "timer.note", "note");
  return { placement, kind, note };
}

/** Validate the closed stop input: an optional description and end instant. */
function requireTimerStop(value: unknown): { readonly description?: string; readonly endedAt?: string } {
  const what = "timer stop";
  const record = requireKeyRecord(value, what);
  requireClosedKeys(record, TIMER_STOP_KEYS, what);
  const description =
    record.description === undefined ? undefined : requireTimerNote(record.description, `${what}.description`, "description");
  const endedAt =
    record.endedAt === undefined ? undefined : requireTimerTimestamp(record.endedAt, `${what}.endedAt`);
  return {
    ...(description === undefined ? {} : { description }),
    ...(endedAt === undefined ? {} : { endedAt }),
  };
}

/** The readable refusal a stale timer expectation raises inside the commit. */
const TIMER_CHANGED = "The timer changed. Refresh the page and try again.";

/**
 * Compare a caller's optional session identity expectation with the committed
 * running timer inside the serialized commit, before anything is changed. An
 * omitted expectation accepts whatever session is committed, keeping every
 * existing caller unchanged; an empty string expects no session at all and a
 * canonical instant must be the committed session's own `startedAt`.
 */
function requireQueuedTimer(
  expectedStart: string | undefined,
  current: RunningTimer | null,
): void {
  if (expectedStart === undefined) return;
  if (expectedStart === "") {
    if (current === null) return;
    throw new ValidationError(TIMER_CHANGED);
  }
  const expected = requireTimerTimestamp(expectedStart, "expectedStart");
  if (current === null || current.startedAt !== expected) {
    throw new ValidationError(TIMER_CHANGED);
  }
}

/**
 * Validate the review fields an end correction may accompany the new end
 * with. Minutes are excluded because the corrected end determines the saved
 * duration; every other ordinary edit field is accepted through the same
 * shared edit validation the manual edit path uses.
 */
function requireTimerCorrection(value: unknown): TimeEntryEditFields {
  if (value === undefined) return {};
  const what = "timer end correction";
  const record = requireKeyRecord(value, what);
  requireClosedKeys(record, TIMER_CORRECTION_KEYS, what);
  // An empty review object is valid: the corrected end alone already determines
  // the saved minutes, so no ordinary edit field has to accompany it.
  if (Object.keys(record).length === 0) return {};
  return validateTimeEntryEdit(record);
}

export interface Store {
  /** Detached, read-only snapshot of the committed state. */
  snapshot(): Snapshot;
  createClient(input: ClientCreate): Promise<Client>;
  /**
   * Apply one partial client edit inside the serialized queue. The optional
   * `beforeEdit` callback is internal, exactly as on `updateTask`: it receives
   * a detached, frozen snapshot of the state the edit is about to replace,
   * synchronously, inside the same queue turn and before the edit is applied,
   * and a thrown refusal aborts the commit so nothing is persisted or published.
   */
  updateClient(id: string, edit: ClientEdit, beforeEdit?: (snapshot: Snapshot) => void): Promise<Client>;
  createEngagement(input: EngagementCreate): Promise<Engagement>;
  /**
   * Apply one partial engagement edit inside the serialized queue, with the
   * same optional internal `beforeEdit` callback as `updateClient` and
   * `updateTask`.
   */
  updateEngagement(id: string, edit: EngagementEdit, beforeEdit?: (snapshot: Snapshot) => void): Promise<Engagement>;
  createProject(input: ProjectCreate): Promise<Project>;
  updateProject(id: string, edit: ProjectEdit): Promise<Project>;
  createTask(input: TaskCreate): Promise<Task>;
  /**
   * Apply one partial task edit inside the serialized queue. The optional
   * `beforeEdit` callback is internal: it receives a detached, frozen snapshot
   * of the state the edit is about to replace, synchronously, inside the same
   * queue turn and before the edit is applied, and a thrown refusal aborts the
   * commit so nothing is persisted or published.
   */
  updateTask(id: string, edit: TaskEdit, beforeEdit?: (snapshot: Snapshot) => void): Promise<Task>;
  /**
   * Append one dated note to a task's log inside the serialized queue, stamped
   * from the one validated clock reading that stamps its edit event, validate
   * the rebuilt task and return the added note detached from its stored log.
   * A blank text is refused and leaves the workspace, counters and journal
   * unchanged.
   */
  addTaskNote(id: string, text: string): Promise<TaskNote>;
  createItem(input: WorkItemCreate): Promise<WorkItem>;
  /**
   * Apply one partial work-item edit inside the serialized queue. The optional
   * `beforeEdit` callback is internal, exactly as on `updateTask`: it receives
   * a detached, frozen snapshot of the state the edit is about to replace,
   * synchronously, inside the same queue turn and before the edit is applied,
   * and a thrown refusal aborts the commit so nothing is persisted or published.
   */
  updateItem(id: string, edit: WorkItemEdit, beforeEdit?: (snapshot: Snapshot) => void): Promise<WorkItem>;
  createMeeting(input: MeetingCreate): Promise<Meeting>;
  /**
   * Apply one partial meeting edit inside the serialized queue, with the same
   * optional internal `beforeEdit` callback as `updateTask` and `updateItem`.
   */
  updateMeeting(id: string, edit: MeetingEdit, beforeEdit?: (snapshot: Snapshot) => void): Promise<Meeting>;
  /**
   * Set the archival flag on a client, engagement, project, task or work item.
   * `true` archives the record, `false` removes the flag. Descendants are never
   * changed; restoring a parent preserves independently archived children.
   */
  setArchived(kind: ArchiveKind, id: string, archived: boolean): Promise<void>;
  /**
   * Merge a partial time-settings edit into the committed settings inside the
   * serialized queue, validate the result and return the committed settings.
   * Settings are not journaled: no activity event is recorded.
   */
  updateTimeSettings(edit: TimeSettingsEdit): Promise<TimeSettings>;
  /**
   * Create one time entry inside the serialized queue: resolve its placement,
   * validate every field, copy the engagement's current billing terms (with an
   * explicit rate override), allocate its id, validate the complete record and
   * persist it atomically. The result is the shared projection of the stored
   * entry; no activity event is recorded.
   */
  createTimeEntry(input: TimeEntryCreate): Promise<TimeEntryView>;
  /**
   * Apply a nonempty partial edit to an unlocked, uninvoiced time entry. Its
   * placement, source, pricing rule, invoice number and provenance are kept
   * unchanged and a confirmed entry must keep a nonblank description.
   */
  updateTimeEntry(id: string, edit: TimeEntryEdit): Promise<TimeEntryView>;
  /**
   * Stamp every listed time entry with one full invoice number inside a single
   * serialized commit. The ids must be a nonempty array of distinct nonblank
   * strings and the number a nonblank single-line text. Every requested record
   * must exist, be visible, be confirmed and carry either the empty number or
   * the same number; any refusal leaves the whole batch and the file unchanged.
   * The committed entries come back projected in request order and no activity
   * event is recorded. With a reviewed selection, the commit rebuilds the shared
   * preview from its own draft and refuses a changed or unpriced selection with
   * `Time entries changed. Update the preview.`.
   */
  setTimeEntriesInvoice(
    timeEntryIds: readonly string[],
    invoiceNumber: string,
    reviewed?: InvoiceStampReview,
  ): Promise<readonly TimeEntryView[]>;
  /**
   * Clear one visible time entry's invoice number inside the serialized queue,
   * unlocking it for ordinary edits and returning its shared projection with no
   * activity event.
   */
  clearTimeEntryInvoice(timeEntryId: string): Promise<TimeEntryView>;
  /**
   * Start a stopwatch session at the clock instant: resolve the supplied
   * placement, validate the kind (default research) and note, and, when a
   * session is already running or paused, replace it in the same commit by
   * saving its timer draft first. The result is the projected running timer.
   * A failure leaves the previous session and every counter unchanged.
   */
  startTimer(input: TimerStart, expectedStart?: string): Promise<RunningTimerView>;
  /** Open a pause interval on the running timer at the clock instant. */
  pauseTimer(expectedStart?: string): Promise<RunningTimerView>;
  /** Close the open pause interval at the clock instant, accumulating pausedMs. */
  resumeTimer(expectedStart?: string): Promise<RunningTimerView>;
  /**
   * Stop the running or paused session at the supplied end (defaulting to the
   * clock instant): atomically clear the running timer and append one billable
   * timer draft, returning it with its twelve-hour review flag.
   */
  stopTimer(input?: TimerStop, expectedStart?: string): Promise<TimerStopResult>;
  /**
   * The detached read of the committed running timer at the supplied instant:
   * elapsed milliseconds, floored elapsed minutes and the paused state. It
   * reads no clock, takes no queue turn and writes nothing.
   */
  getRunningTimer(now: Date): RunningTimerView | null;
  /**
   * Correct a stopped timer draft's end within its immutable bounds — the
   * start, the original saved end, the current saved end and `now` — and
   * recompute its minutes and review flag against the retained pause history
   * in one commit. The invoice lock is preserved.
   */
  correctTimerEntryEnd(
    id: string,
    endedAt: string,
    edit?: TimerEndCorrection,
  ): Promise<TimerStopResult>;
  /** Tasks of a client, optionally narrowed to one engagement or project. */
  listTasks(filter: WorkFilter): readonly Task[];
  /**
   * Replace one task's status inside the mutation queue, after checking the
   * record against the board scope and the optional identity assertions. Any
   * status may change to any other status; the previous status is not
   * remembered. Only the status and the transactional edit event change, and a
   * movement to the status the task already holds records no event.
   */
  moveTask(
    id: string,
    status: TaskStatus,
    scope: BoardScope,
    expected?: TaskIdentityExpectation,
  ): Promise<Task>;
  /** Work items of a client, optionally narrowed to one engagement or project. */
  listItems(filter: WorkFilter): readonly WorkItem[];
  /** Meetings of a client, optionally narrowed to one engagement or project. */
  listMeetings(filter: WorkFilter): readonly Meeting[];
  /**
   * Stop admitting work, drain the queue and release ownership. The result is
   * terminal: every call shares the first close outcome and never retries the
   * socket release.
   */
  close(): Promise<void>;
}

/**
 * Validate a stamp batch: a nonempty array of distinct nonblank string ids,
 * kept exactly as supplied. Every refusal happens before any record is read.
 */
function requireInvoiceBatch(value: unknown): readonly string[] {
  if (!Array.isArray(value) || value.length === 0) {
    throw new ValidationError("timeEntryIds must be a nonempty array of ids");
  }
  const seen = new Set<string>();
  const ids: string[] = [];
  for (const id of value) {
    if (typeof id !== "string" || id.trim() === "") {
      throw new ValidationError("timeEntryIds must be nonblank strings");
    }
    if (seen.has(id)) {
      throw new ValidationError(`timeEntryIds repeats ${JSON.stringify(id)}`);
    }
    seen.add(id);
    ids.push(id);
  }
  return ids;
}

/**
 * Refuse a guarded stamp when rebuilding the reviewed preview from the draft
 * no longer yields the same ordered ids, full invoice number and exact memo.
 * The rebuild reads only the draft's own snapshot, so an intervening edit,
 * a newly unpriced or unbillable entry, a missing prefix or a missing rate all
 * surface as the one reviewed-selection message.
 */
function requireReviewedSelection(
  draft: State,
  ids: readonly string[],
  invoiceNumber: string,
  reviewed: InvoiceStampReview,
): void {
  let preview;
  try {
    preview = selectInvoicePreview(snapshotOf(draft), {
      suffix: reviewed.suffix,
      from: reviewed.from,
      to: reviewed.to,
    });
  } catch {
    throw tagInvoiceReview(new ValidationError(INVOICE_REVIEW_CHANGED));
  }
  const sameIds =
    preview.timeEntryIds.length === ids.length &&
    preview.timeEntryIds.every((id, index) => id === ids[index]);
  if (
    preview.invoiceNumber !== invoiceNumber ||
    preview.memo !== reviewed.memo ||
    !sameIds
  ) {
    throw tagInvoiceReview(new ValidationError(INVOICE_REVIEW_CHANGED));
  }
}

class StoreImpl implements Store {
  private state: State;
  private readonly fs: FileSystem;
  private readonly now: () => Date;
  private readonly directory: string;
  private readonly storePath: string;
  private readonly lock: WorkspaceLock;
  /**
   * The original-file store for this workspace, used to publish and verify
   * transcript originals before the metadata that names them is committed.
   */
  private readonly originals: OriginalStore;
  private queue: Promise<unknown> = Promise.resolve();
  private closed = false;
  private closeResult: Promise<void> | null = null;
  /**
   * Set when a failed save could not restore the committed file and the store
   * therefore cannot tell whether disk and memory agree. All further mutations
   * are refused until the store is closed and reopened; memory is never
   * published from a failed save.
   */
  private blocked: PersistenceError | null = null;
  /**
   * The original legacy document text, retained until the first durable save so
   * a directory-flush failure after rename can restore the exact original bytes
   * instead of rewriting them under the current schema. Null once a save has
   * committed the current document text.
   */
  private originalText: string | null;

  constructor(
    state: State,
    fs: FileSystem,
    directory: string,
    now: () => Date,
    originals: OriginalStore,
    lock: WorkspaceLock,
    originalText: string | null = null,
  ) {
    this.originalText = originalText;
    this.state = state;
    this.fs = fs;
    this.now = now;
    this.directory = directory;
    this.storePath = join(directory, STORE_FILE);
    this.originals = originals;
    this.lock = lock;
  }

  snapshot(): Snapshot {
    return snapshotOf(this.state);
  }

  /** True once the store has been closed or blocked. */
  unavailable(): PersistenceError | null {
    if (this.closed) return new PersistenceError("Store is closed");
    return this.blocked;
  }

  /**
   * The failure that refuses a write while the store's state is not known to be
   * committed, or null. An operation already admitted to the queue checks this
   * inside its turn; it is not refused merely because close has started.
   */
  writeBlock(): PersistenceError | null {
    return this.blocked;
  }

  /** The original-file store over the same workspace directory. */
  originalFiles(): OriginalStore {
    return this.originals;
  }

  /**
   * Run an unexposed store operation inside this store's own mutation queue, so
   * it is serialized with every ordinary create, edit and save of the store: no
   * other mutation can interleave with the operation between reading the
   * committed state and committing its result. The operation is the one queue
   * admission for the whole import: inside its turn it commits directly through
   * `commitTranscripts` and never enqueues again. An operation admitted before
   * close keeps running and commits until its turn ends, exactly like an
   * ordinary mutation, which close drains; a call admitted after close is
   * refused. A failed operation publishes nothing and rejects with its own
   * error.
   */
  async runExclusive<T>(operation: () => Promise<T>): Promise<T> {
    return this.enqueue(operation);
  }

  /**
   * Rebuild and persist the transcript list, then publish the new committed
   * state. The caller's build is applied to a draft of the committed state and
   * validated exactly as reopening validates it, before anything is written.
   * The activity event, when earned, is stamped and allocated inside this
   * serialized write, so a meeting create or an attachment and its event are
   * saved by one write. Persistence failures publish nothing.
   */
  async commitTranscripts(
    mutate: (draft: State) => MutationChange<TranscriptCommit>,
  ): Promise<TranscriptCommit> {
    // Called inside the caller's queue turn (see `runExclusive`), so it must not
    // enqueue again; the admission was decided when the operation was accepted,
    // and an operation accepted before close keeps committing until its turn
    // ends, exactly like an ordinary mutation close drains. A store whose state
    // became blocked is still refused before anything is written; a call made
    // after close never reaches here, because it is refused on admission.
    if (this.blocked) {
      throw new PersistenceError(
        "The store cannot accept further mutations until it is reopened",
        { cause: this.blocked },
      );
    }
    const draft: State = clone(this.state);
    const change = mutate(draft);
    const transcripts = validateTranscripts(clone(draft.transcripts), draft);
    draft.transcripts = [...transcripts];
    if (change.event !== undefined) {
      const at = this.clock();
      let id: number;
      try {
        id = allocateActivityId(draft);
      } catch (cause) {
        throw new PersistenceError("Failed to allocate the next activity event id", { cause });
      }
      draft.activity.push({
        id,
        at,
        action: change.event.action,
        targetKind: change.event.targetKind,
        targetId: change.event.targetId,
        ...(change.event.action === "edit"
          ? { detail: { fields: ["transcript" as const] } }
          : {}),
      });
    }
    await this.persist(draft);
    return clone(change.value);
  }

  private enqueue<T>(operation: () => Promise<T>): Promise<T> {
    if (this.closed) {
      return Promise.reject(new PersistenceError("Store is closed"));
    }
    if (this.blocked) {
      // A failed save could not restore the committed file, so disk and memory
      // may disagree. Refuse to build a new write on state that is not known to
      // be committed; the store must be closed and reopened.
      return Promise.reject(
        new PersistenceError(
          "The store cannot accept further mutations until it is reopened",
          { cause: this.blocked },
        ),
      );
    }
    const run = this.queue.then(operation);
    this.queue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  /** Allocate the next id of a collection in the persisted draft. */
  nextId(draft: State, key: CounterKey): string {
    const next = draft.nextIds[key] ?? 1;
    const items = draft[key] as readonly { id: string }[];
    const kind = collections[key].kind;
    if (!Number.isSafeInteger(next) || next < 1 || next >= Number.MAX_SAFE_INTEGER) {
      throw new PersistenceError(
        `Cannot allocate a new ${kind}: the id counter cannot advance safely`,
      );
    }
    // A counter that equals an existing id would reproduce it. The loader only
    // accepts such a counter when the collection is exhausted at the safe-integer
    // boundary, and allocation there must be refused.
    if (items.some((item) => idSuffix(kind, item.id) === next)) {
      throw new PersistenceError(
        `Cannot allocate a new ${kind}: the id counter cannot advance safely`,
      );
    }
    draft.nextIds[key] = next + 1;
    return `${kind}-${next}`;
  }

  /**
   * Write the draft to a same-directory temporary file, flush it, replace the
   * store file atomically, then sync the directory entry.
   *
   * Failures before the rename leave the previous store file untouched, so the
   * previously committed state stays in effect and nothing is published. If the
   * directory flush after the rename fails, the new bytes are already in the
   * store file, so the previous committed state is written back, flushed and
   * the operation is rejected: both disk and memory then hold the previously
   * committed state, and later writes never build on stale state. If that
   * restore fails too, the store is blocked: it never publishes the failed
   * mutation, and refuses every further mutation until it is reopened. Only a
   * fully successful write is acknowledged and published.
   */
  private async persist(next: State): Promise<void> {
    // A committed document keeps only the retained journal. The draft is
    // bounded here, immediately before the atomic replacement, so every save
    // (an event-earning mutation, a no-op or a transcript commit) publishes the
    // same window. Until this write succeeds the committed state still holds
    // the whole validated history, so a failed save can restore the previous
    // file, older prefix included.
    next.activity = [...retainedActivity(next.activity)];
    let replaced = false;
    try {
      replaced = this.replaceFile(next);
    } catch (cause) {
      // A cleanup failure already has a specific persistence message; keep it.
      if (cause instanceof PersistenceError) throw cause;
      throw new PersistenceError("Failed to persist workspace data", { cause });
    }

    if (replaced && this.fs.fsyncDirectorySync) {
      try {
        this.fs.fsyncDirectorySync(this.directory);
      } catch (cause) {
        // The replacement already happened, so the store file now holds `next`
        // even though the change was not acknowledged. Write the previously
        // committed state back, including its own directory flush, so disk and
        // memory agree before any later write; then reject without publishing.
        try {
          if (this.originalText === null) this.replaceFile(this.state);
          else this.replaceText(this.originalText);
          this.fs.fsyncDirectorySync(this.directory);
        } catch (restoreCause) {
          this.blocked = new PersistenceError(
            "Failed to flush the store directory and could not restore the previous state",
            { cause: failureOr(cause, restoreCause) },
          );
          throw this.blocked;
        }
        throw new PersistenceError("Failed to flush the store directory", { cause });
      }
    }

    // Only now, after the file is safely in place, acknowledge the new state.
    this.state = next;
    this.originalText = null;
  }

  /**
   * Replace the store file with `state` through a flushed temporary file in the
   * same directory. The previous file is left alone if anything fails before
   * the rename, and the temporary file is only removed once it is closed.
   * Returns true when the rename has happened, so the caller knows the store
   * file now holds `state` even if a later directory flush fails.
   */
  private replaceFile(state: State): boolean {
    return this.replaceText(toJson(state));
  }

  /** Replace the store file with exact document text, as `replaceFile` does. */
  private replaceText(document: string): boolean {
    const tempPath = `${this.storePath}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2)}.tmp`;
    let fd: number | null = null;
    let tempCreated = false;
    try {
      fd = this.fs.openSync(tempPath, "wx");
      tempCreated = true;
      writeFully(this.fs, fd, document);
      this.fs.fsyncSync(fd);
      // Clear ownership only after close returns; a close that reports failure
      // might have left the descriptor open, and cleanup must close it again.
      const closed = this.closeInitialDescriptor(fd);
      if (!closed.closed) throw closed.failure;
      fd = null;
      this.fs.renameSync(tempPath, this.storePath);
      return true;
    } catch (cause) {
      const cleanupFailure = this.discardTemp(tempPath, fd, tempCreated);
      if (cleanupFailure !== undefined) {
        throw new PersistenceError(
          "Failed to persist workspace data and could not remove the temporary file",
          { cause: failureOr(cause, cleanupFailure) },
        );
      }
      throw cause;
    }
  }

  /**
   * Close a descriptor we own. An EBADF means the descriptor is already closed
   * (for example after an injected close failure that still closed it), so it
   * is treated as released; any other failure leaves it possibly open.
   */
  private closeDescriptor(fd: number): { closed: boolean; failure?: unknown } {
    return closeDescriptorSync(this.fs, fd);
  }

  /**
   * Close a descriptor on the successful persistence path. There is no failure
   * to clean up here, so an EBADF is a genuine failure to report, not a
   * descriptor that may be considered released.
   */
  private closeInitialDescriptor(fd: number): { closed: boolean; failure?: unknown } {
    try {
      closeInitialDescriptorSync(this.fs, fd);
      return { closed: true };
    } catch (failure) {
      return { closed: false, failure };
    }
  }

  /**
   * Remove resources left behind by a failed write: close a descriptor we still
   * own and remove the temporary file only when we created it. The file is only
   * unlinked once its descriptor is known to be closed, so no open file is
   * deleted. Returns the cleanup error, if any, so the caller can report it.
   */
  private discardTemp(
    tempPath: string,
    fd: number | null,
    tempCreated: boolean,
  ): unknown {
    let cleanupFailure: unknown;
    let descriptorClosed = true;
    if (fd !== null) {
      const result = this.closeDescriptor(fd);
      descriptorClosed = result.closed;
      if (!result.closed) cleanupFailure = result.failure;
    }
    if (tempCreated && descriptorClosed) {
      try {
        this.fs.unlinkSync(tempPath);
      } catch (cause) {
        if (!isMissing(cause) && cleanupFailure === undefined) cleanupFailure = cause;
      }
    }
    return cleanupFailure;
  }

  /**
   * Run one mutation against a draft of the committed state and persist it.
   *
   * A create, an effective edit or an archive/restore returns a recorded change,
   * which appends exactly one journal event here: the id and canonical UTC
   * timestamp are allocated inside this serialized commit, after the mutation's
   * own validation and before the draft is persisted, so the event is saved with
   * the record change in the same write. A no-op mutation returns no change; it
   * is still persisted exactly as before but records no event. Reads, opening
   * the store and failed validation never reach here, so they record nothing.
   * If the clock fails or the event counter is exhausted, the whole mutation is
   * rejected before anything is persisted or published.
   *
   * A mutation that moves the stopwatch sets `usesClock` and receives the one
   * validated clock reading of its commit as the second argument, so every
   * timer instant in the mutation comes from the same instant that stamps the
   * journal event and saves the draft in the one write.
   */
  private async commit<T>(
    mutate: (draft: State, at: string) => MutationChange<T>,
    options: { readonly usesClock?: boolean } = {},
  ): Promise<T> {
    // An earlier operation may have failed recovery while this one waited.
    if (this.blocked) {
      throw new PersistenceError(
        "The store cannot accept further mutations until it is reopened",
        { cause: this.blocked },
      );
    }
    const draft: State = clone(this.state);
    // A mutation that moves the stopwatch reads the clock before its own
    // validation, so every timer instant it writes comes from this commit's
    // one validated reading and a failed clock rejects it before anything is
    // persisted. A mutation that only records an event or stamps a completion
    // date reads the clock after its own validation, exactly as before.
    const timerAt = options.usesClock === true ? this.clock() : null;
    const change = mutate(draft, timerAt ?? "");
    const at =
      timerAt ??
      (change.event !== undefined || change.finished !== undefined ? this.clock() : null);
    if (at !== null) {
      if (change.finished !== undefined) {
        change.finished.record.finishedOn = localFinishedOn(at);
      }
      if (change.event !== undefined) {
        let id: number;
        try {
          // An exhausted or inconsistent journal counter rejects the whole
          // mutation as a persistence failure, publishing nothing.
          id = allocateActivityId(draft);
        } catch (cause) {
          throw new PersistenceError("Failed to allocate the next activity event id", { cause });
        }
        draft.activity.push({
          id,
          at,
          action: change.event.action,
          targetKind: change.event.targetKind,
          targetId: change.event.targetId,
          ...(change.event.detail === undefined
            ? {}
            : { detail: clone(change.event.detail) }),
        });
      }
    }
    await this.persist(draft);
    return clone(change.value);
  }

  /** Read the clock for a journal event, refusing a failure or invalid value. */
  private clock(): string {
    let value: unknown;
    try {
      value = this.now();
    } catch (cause) {
      throw new PersistenceError("The activity clock failed", { cause });
    }
    if (!(value instanceof Date)) {
      throw new PersistenceError("The activity clock returned an invalid date");
    }
    return canonicalInstant(value);
  }

  createClient(input: ClientCreate): Promise<Client> {
    return this.enqueue(() =>
      this.commit((draft: State) => {
        const fields = supplied(input, [
          "name",
          "background",
          "contacts",
          "stakeholders",
          "requirements",
          "objectives",
          "hourlyRate",
        ]);
        // Defaults apply only to omitted fields; an explicitly supplied null or
        // other invalid value reaches validation and is rejected.
        const client = parseClient({
          id: this.nextId(draft, "clients"),
          name: fields.name,
          background: "background" in fields ? fields.background : "",
          contacts: "contacts" in fields ? fields.contacts : "",
          stakeholders: "stakeholders" in fields ? fields.stakeholders : "",
          requirements: "requirements" in fields ? fields.requirements : "",
          objectives: "objectives" in fields ? fields.objectives : "",
          ...("hourlyRate" in fields ? { hourlyRate: fields.hourlyRate } : {}),
        });
        // The shared rate rule decides whether a newly entered own rate is
        // permitted; a create supplies no previous value to except.
        requireEntryRate(client.hourlyRate, draft.settings);
        draft.clients.push(client);
        return {
          value: client,
          event: { action: "create", targetKind: "client", targetId: client.id },
        };
      }),
    );
  }

  updateClient(
    id: string,
    edit: ClientEdit,
    beforeEdit?: (snapshot: Snapshot) => void,
  ): Promise<Client> {
    return this.enqueue(() =>
      this.commit((draft: State) => {
        // The optional internal callback runs synchronously once in this queue
        // turn against a detached pre-edit snapshot; a throw aborts the commit.
        beforeEdit?.(this.snapshot());
        const current = findRecord(draft.clients, id, "client");
        const changes = supplied(edit, [
          "name",
          "background",
          "contacts",
          "stakeholders",
          "requirements",
          "objectives",
          "hourlyRate",
        ]);
        const base: Record<string, unknown> = { ...current };
        const { hourlyRate, ...rest } = changes;
        // An explicit null edit clears the stored rate; omission preserves it.
        if (hourlyRate === null) delete base.hourlyRate;
        else if (hourlyRate !== undefined) base.hourlyRate = hourlyRate;
        const updated = parseClient({ ...base, ...rest });
        // The previous own rate, not the applicable parent price, is what the
        // unchanged-value exception compares against.
        requireEntryRate(updated.hourlyRate, draft.settings, current.hourlyRate);
        draft.clients = draft.clients.map((c) => (c.id === id ? updated : c));
        return editedChange("client", updated, current);
      }),
    );
  }

  createEngagement(input: EngagementCreate): Promise<Engagement> {
    return this.enqueue(() =>
      this.commit((draft: State) => {
        const clientId = requireParentId(input.clientId, "clientId", "client");
        findRecord(draft.clients, clientId, "client");
        const fields = supplied(input, [
          "name",
          "objectives",
          "status",
          "hourlyRate",
          "roundingRule",
        ]);
        const engagement = parseEngagement({
          id: this.nextId(draft, "engagements"),
          clientId,
          name: fields.name,
          objectives: "objectives" in fields ? fields.objectives : "",
          status: "status" in fields ? fields.status : "planned",
          ...("hourlyRate" in fields ? { hourlyRate: fields.hourlyRate } : {}),
          ...("roundingRule" in fields ? { roundingRule: fields.roundingRule } : {}),
        });
        requireEntryRate(engagement.hourlyRate, draft.settings);
        draft.engagements.push(engagement);
        return {
          value: engagement,
          event: { action: "create", targetKind: "engagement", targetId: engagement.id },
        };
      }),
    );
  }

  updateEngagement(
    id: string,
    edit: EngagementEdit,
    beforeEdit?: (snapshot: Snapshot) => void,
  ): Promise<Engagement> {
    return this.enqueue(() =>
      this.commit((draft: State) => {
        // The optional internal callback runs synchronously once in this queue
        // turn against a detached pre-edit snapshot; a throw aborts the commit.
        beforeEdit?.(this.snapshot());
        const current = findRecord(draft.engagements, id, "engagement");
        const changes = supplied(edit, [
          "name",
          "objectives",
          "status",
          "hourlyRate",
          "roundingRule",
        ]);
        const base: Record<string, unknown> = { ...current };
        const { hourlyRate, ...rest } = changes;
        // An explicit null edit clears the stored rate; omission preserves it.
        if (hourlyRate === null) delete base.hourlyRate;
        else if (hourlyRate !== undefined) base.hourlyRate = hourlyRate;
        const updated = parseEngagement({ ...base, ...rest });
        requireEntryRate(updated.hourlyRate, draft.settings, current.hourlyRate);
        draft.engagements = draft.engagements.map((e) => (e.id === id ? updated : e));
        return editedChange("engagement", updated, current);
      }),
    );
  }

  createProject(input: ProjectCreate): Promise<Project> {
    return this.enqueue(() =>
      this.commit((draft: State) => {
        const engagementId = requireParentId(input.engagementId, "engagementId", "engagement");
        findRecord(draft.engagements, engagementId, "engagement");
        const fields = supplied(input, ["name", "objectives", "status"]);
        const project = parseProject({
          id: this.nextId(draft, "projects"),
          engagementId,
          name: fields.name,
          objectives: "objectives" in fields ? fields.objectives : "",
          status: "status" in fields ? fields.status : "planned",
        });
        draft.projects.push(project);
        return {
          value: project,
          event: { action: "create", targetKind: "project", targetId: project.id },
        };
      }),
    );
  }

  updateProject(id: string, edit: ProjectEdit): Promise<Project> {
    return this.enqueue(() =>
      this.commit((draft: State) => {
        const current = findRecord(draft.projects, id, "project");
        const changes = supplied(edit, ["name", "objectives", "status"]);
        const updated = parseProject({ ...current, ...changes });
        draft.projects = draft.projects.map((p) => (p.id === id ? updated : p));
        return editedChange("project", updated, current);
      }),
    );
  }

  createTask(input: TaskCreate): Promise<Task> {
    return this.enqueue(() =>
      this.commit((draft: State) => {
        const parents = workParentFields(draft, input);
        const fields = supplied(input, [
          "title",
          "status",
          "priority",
          "owner",
          "dueDate",
          "context",
        ]);
        const task = parseTask({
          id: this.nextId(draft, "tasks"),
          ...parents,
          title: fields.title,
          status: "status" in fields ? fields.status : "open",
          priority: "priority" in fields ? fields.priority : "normal",
          owner: "owner" in fields ? fields.owner : "",
          // A blank due date means the task has no due date; there is no default.
          dueDate: fields.dueDate,
          context: "context" in fields ? fields.context : "",
        });
        draft.tasks.push(task);
        // A task created in the finished state is stamped by this commit.
        return {
          value: task,
          event: { action: "create", targetKind: "task", targetId: task.id },
          ...(task.status === "done" ? { finished: { record: task } } : {}),
        };
      }),
    );
  }

  updateTask(
    id: string,
    edit: TaskEdit,
    beforeEdit?: (snapshot: Snapshot) => void,
  ): Promise<Task> {
    return this.enqueue(() =>
      this.commit((draft: State) => {
        // The optional internal callback runs synchronously once in this queue
        // turn against a detached pre-edit snapshot; a throw aborts the commit.
        beforeEdit?.(this.snapshot());
        const current = findRecord(draft.tasks, id, "task");
        const { clear, ...parents } = editedParents(draft, current, edit);
        const changes = supplied(edit, [
          "title",
          "status",
          "priority",
          "owner",
          "dueDate",
          "context",
        ]);
        const base = { ...current, projectId: clear ? undefined : parents.projectId };
        const nextStatus = changes.status ?? current.status;
        // The stored completion date belongs to the finished state alone: a
        // record leaving `done` drops it before it is parsed again, and a
        // record that stays done keeps its stored date (or its legacy absence).
        if (nextStatus !== "done") delete (base as { finishedOn?: string }).finishedOn;
        const updated = parseTask({ ...base, ...parents, ...changes });
        draft.tasks = draft.tasks.map((t) => (t.id === id ? updated : t));
        return withFinished(
          editedChange("task", updated, current),
          current.status !== "done" && updated.status === "done",
          updated,
        );
      }),
    );
  }

  addTaskNote(id: string, text: string): Promise<TaskNote> {
    return this.enqueue(() =>
      this.commit(
        (draft: State, at: string) => {
          const current = findRecord(draft.tasks, id, "task");
          // The note is built from the caller's own text, kept exactly as
          // supplied and validated by `parseTask` beside the rest of the
          // rebuilt record; a blank text is refused before anything is kept.
          const note: TaskNote = { text, at };
          const updated = parseTask({
            ...current,
            notes: [note, ...(current.notes ?? [])],
          });
          draft.tasks = draft.tasks.map((t) => (t.id === id ? updated : t));
          // An addition always records one edit event, even when the rebuilt
          // record matches the record it replaces.
          return {
            value: (updated.notes ?? []).find(
              (n) => n.text === note.text && n.at === note.at,
            ) ?? note,
            event: {
              action: "edit",
              targetKind: "task",
              targetId: current.id,
              detail: { fields: ["notes"] },
            },
          };
        },
        { usesClock: true },
      ),
    );
  }

  createItem(input: WorkItemCreate): Promise<WorkItem> {
    return this.enqueue(() =>
      this.commit((draft: State) => {
        const parents = workParentFields(draft, input);
        const fields = supplied(input, ["kind", "title", "context", "state"]);
        const item = parseWorkItem({
          id: this.nextId(draft, "items"),
          ...parents,
          kind: fields.kind,
          title: fields.title,
          context: "context" in fields ? fields.context : "",
          state: "state" in fields ? fields.state : "open",
        });
        draft.items.push(item);
        return {
          value: item,
          event: { action: "create", targetKind: "item", targetId: item.id },
          ...(item.state === "closed" ? { finished: { record: item } } : {}),
        };
      }),
    );
  }

  updateItem(
    id: string,
    edit: WorkItemEdit,
    beforeEdit?: (snapshot: Snapshot) => void,
  ): Promise<WorkItem> {
    return this.enqueue(() =>
      this.commit((draft: State) => {
        // The optional internal callback runs synchronously once in this queue
        // turn against a detached pre-edit snapshot; a throw aborts the commit.
        beforeEdit?.(this.snapshot());
        const current = findRecord(draft.items, id, "item");
        const { clear, ...parents } = editedParents(draft, current, edit);
        const changes = supplied(edit, ["kind", "title", "context", "state"]);
        const base = { ...current, projectId: clear ? undefined : parents.projectId };
        const nextState = changes.state ?? current.state;
        // A reopened item drops its stored completion date before it is parsed
        // again; a same-state edit keeps the date it already holds.
        if (nextState !== "closed") delete (base as { finishedOn?: string }).finishedOn;
        const updated = parseWorkItem({ ...base, ...parents, ...changes });
        draft.items = draft.items.map((i) => (i.id === id ? updated : i));
        return withFinished(
          editedChange("item", updated, current),
          current.state !== "closed" && updated.state === "closed",
          updated,
        );
      }),
    );
  }

  createMeeting(input: MeetingCreate): Promise<Meeting> {
    return this.enqueue(() =>
      this.commit((draft: State) => {
        const parents = workParentFields(draft, input);
        const fields = supplied(input, ["title", "date", "notes"]);
        const meeting = parseMeeting({
          id: this.nextId(draft, "meetings"),
          ...parents,
          title: fields.title,
          date: fields.date,
          notes: "notes" in fields ? fields.notes : "",
        });
        draft.meetings.push(meeting);
        return {
          value: meeting,
          event: { action: "create", targetKind: "meeting", targetId: meeting.id },
        };
      }),
    );
  }

  updateMeeting(
    id: string,
    edit: MeetingEdit,
    beforeEdit?: (snapshot: Snapshot) => void,
  ): Promise<Meeting> {
    return this.enqueue(() =>
      this.commit((draft: State) => {
        // The optional internal callback runs synchronously once in this queue
        // turn against a detached pre-edit snapshot; a throw aborts the commit.
        beforeEdit?.(this.snapshot());
        const current = findRecord(draft.meetings, id, "meeting");
        const { clear, ...parents } = editedParents(draft, current, edit);
        const changes = supplied(edit, ["title", "date", "notes"]);
        const base = { ...current, projectId: clear ? undefined : parents.projectId };
        const updated = parseMeeting({ ...base, ...parents, ...changes });
        draft.meetings = draft.meetings.map((m) => (m.id === id ? updated : m));
        return editedChange("meeting", updated, current);
      }),
    );
  }

  setArchived(kind: ArchiveKind, id: string, archived: boolean): Promise<void> {
    // Archival is an ordinary mutation: it enters the queue first, so a closed
    // or blocked store refuses it exactly as it refuses every other mutation.
    // The arguments are then validated inside the queued operation, and only
    // after that is the record looked up; a bad argument is refused without
    // writing anything.
    return this.enqueue(() =>
      this.commit((draft: State) => {
        const args = requireArchiveArguments(kind, id, archived);
        return applyArchivedChange(draft, args);
      }),
    );
  }

  updateTimeSettings(edit: TimeSettingsEdit): Promise<TimeSettings> {
    return this.enqueue(() =>
      this.commit((draft: State) => {
        const changes = settingsEdit(edit);
        const candidate: Record<string, unknown> = { ...draft.settings, ...changes };
        for (const key of RATE_LIMIT_KEYS) {
          if (candidate[key] === null) delete candidate[key];
        }
        const settings = validateTimeSettings(candidate);
        draft.settings = settings;
        return { value: settings };
      }),
    );
  }

  /**
   * Validate one ordinary create, resolve its placement against the supplied
   * draft and append the complete entry. The caller supplies only the closed
   * public create shape, so an ordinary create can never forge timer
   * provenance, its paired timestamps or the private pause evidence: those
   * fields fail the create allowlist before any placement is resolved.
   */
  private appendTimeEntry(draft: State, input: TimeEntryCreate): TimeEntry {
    const fields = validateTimeEntryCreate(input, false);
    // The supplied placement is resolved against the current draft, so its
    // ambiguity, missing, hidden and mismatch messages are the resolver's own.
    const placement = resolvePlacement(draft, {
      ...(fields.clientId === undefined ? {} : { clientId: fields.clientId }),
      ...(fields.engagementId === undefined ? {} : { engagementId: fields.engagementId }),
      ...(fields.projectId === undefined ? {} : { projectId: fields.projectId }),
    });
    requireWorkParents(draft, placement.clientId, placement.engagementId, placement.projectId);
    // An ordinary create supplies no previous value, so the shared minute rule
    // and the configured rate bounds apply to every new entry before anything
    // is allocated, priced or projected. The affected record, counters, journal
    // and committed bytes are left untouched by a refusal.
    requireEntryMinutes(fields.minutes);
    if (fields.rate !== undefined) requireEntryRate(fields.rate, draft.settings);
    return this.appendResolvedTimeEntry(draft, placement, fields);
  }

  /**
   * Resolve the hourly rate an omitted entry rate inherits from the owning
   * engagement and client in the supplied draft. The engagement's rate wins,
   * then the client's, then an unpriced null; the source is discarded because
   * the stored billing fields already record which source supplied the amount.
   */
  private inheritedRateFor(
    draft: State,
    engagement: Engagement,
    clientId: string,
  ): number | null {
    const client = findRecord(draft.clients, clientId, "client");
    return resolveHourlyRate(engagement.hourlyRate, client.hourlyRate).rate;
  }

  /**
   * Share the trusted append of one entry whose placement chain is already
   * resolved and validated: allocate the next id, copy the engagement's
   * current billing terms, validate the complete record and append it. An
   * explicit rate override (including zero, and an explicit null that leaves
   * it unset) wins on the single stored `rate` field. With an omitted rate the
   * pure hourly-rate resolver chooses the engagement's rate, then the owning
   * client's rate, then none: a manual entry stores the resolved number or
   * null in the separate historical `inheritedRate` basis with no `rate`,
   * while an assistant or timer entry stores it in `rate` with
   * `inheritedRate` absent.
   */
  private appendResolvedTimeEntry(
    draft: State,
    placement: { readonly clientId: string; readonly engagementId: string; readonly projectId?: string },
    fields: TimeEntryCreateFields,
  ): TimeEntry {
    const engagement = findRecord(draft.engagements, placement.engagementId, "engagement");
    const inheritedRate =
      fields.rate === undefined ? this.inheritedRateFor(draft, engagement, placement.clientId) : undefined;
    // A create that copies an inherited price — an ordinary create and the
    // trusted timer branch alike — validates the effective amount against the
    // absolute ceiling alone: an existing agreement may sit outside the owner's
    // optional band, but it can never be above the shared ceiling. The timer
    // branch keeps its existing recovery guidance, which names the parent
    // prices to correct before retrying; the ordinary create keeps its own.
    if (inheritedRate !== undefined && inheritedRate !== null) {
      try {
        requireEntryRate(inheritedRate, {});
      } catch (error) {
        if (!(error instanceof ValidationError)) throw error;
        const recovery =
          fields.source === "timer"
            ? " Correct the engagement or client rate before retrying."
            : " Correct the inherited rate or enter an override.";
        const guidance = new ValidationError(`${error.message}${recovery}`);
        (guidance as ValidationError & { field?: string }).field =
          (error as ValidationError & { field?: string }).field;
        throw guidance;
      }
    }
    const billing =
      fields.rate !== undefined
        ? { rate: fields.rate }
        : fields.source === "manual"
          ? { inheritedRate: inheritedRate ?? null }
          : { rate: inheritedRate ?? null };
    const roundingRule = engagement.roundingRule ?? "quarter_hour";
    const entry = parseTimeEntry({
      id: this.nextId(draft, "timeEntries"),
      date: fields.date,
      clientId: placement.clientId,
      engagementId: placement.engagementId,
      ...(placement.projectId === undefined ? {} : { projectId: placement.projectId }),
      minutes: fields.minutes,
      kind: fields.kind,
      type: fields.type,
      ...billing,
      roundingRule,
      description: fields.description,
      invoiceNumber: "",
      state: fields.state,
      source: fields.source,
      ...(fields.startedAt === undefined ? {} : { startedAt: fields.startedAt }),
      ...(fields.endedAt === undefined ? {} : { endedAt: fields.endedAt }),
      ...(fields.pauseHistory === undefined ? {} : { pauseHistory: fields.pauseHistory }),
      ...(fields.originalEndedAt === undefined ? {} : { originalEndedAt: fields.originalEndedAt }),
    });
    draft.timeEntries.push(entry);
    return entry;
  }

  createTimeEntry(input: TimeEntryCreate): Promise<TimeEntryView> {
    return this.enqueue(() =>
      this.commit((draft: State) => ({
        value: projectTimeEntry(this.appendTimeEntry(draft, input)),
      })),
    );
  }

  /**
   * Stop one timer against the supplied commit draft: validate the chosen end
   * against the session start and the commit instant through `stopDetails`,
   * require the already-resolved parent chain (never the placement resolver,
   * so an archived parent cannot strand a running session), copy the
   * engagement's and owning client's current pricing through the hourly-rate
   * resolver, derive the local start date with the
   * `localFinishedOn` convention, append the billable timer draft carrying the
   * original start, chosen end, kind, pause evidence and explicit description
   * (falling back to the note, then empty text) and clear the running timer.
   * Returns the projected draft with its twelve-hour review flag.
   */
  private stopRunningTimer(
    draft: State,
    timer: RunningTimer,
    at: string,
    options: {
      readonly description?: string;
      readonly endedAt?: string;
      /** True when this stop is the automatic stop a replacement start performs. */
      readonly replacement?: boolean;
    },
  ): TimerStopResult {
    const startMs = new Date(timer.startedAt).getTime();
    const nowMs = new Date(at).getTime();
    const endMs =
      options.endedAt === undefined
        ? nowMs
        : new Date(requireTimerTimestamp(options.endedAt, "endedAt")).getTime();
    const details = stopDetails(startMs, endMs, nowMs, timerPausesInMilliseconds(timer));
    // The shared worked-minute limit applies to the derived duration before
    // anything is priced, allocated, appended or cleared, so an overlong stop
    // leaves the session, the ledger and the next identifier exactly as they
    // were. The shared refusal keeps its field association and gains the
    // recovery sentence that names the earlier end the person can supply.
    try {
      requireEntryMinutes(details.minutes);
    } catch (error) {
      if (!(error instanceof ValidationError)) throw error;
      const recovery =
        options.replacement === true
          ? " Stop the current timer with an earlier end time first."
          : " Choose an earlier end time to stop this timer.";
      const guidance = new ValidationError(`${error.message}${recovery}`, error.diagnostic);
      (guidance as ValidationError & { field?: string }).field =
        (error as ValidationError & { field?: string }).field;
      throw guidance;
    }
    const endedAt = new Date(endMs).toISOString();
    const placement = {
      clientId: timer.clientId,
      engagementId: timer.engagementId,
      ...(timer.projectId === undefined ? {} : { projectId: timer.projectId }),
    };
    requireWorkParents(draft, timer.clientId, timer.engagementId, timer.projectId);
    const selected =
      options.description === undefined ? "" : options.description.trim();
    const description = selected === "" ? timer.note : selected;
    const fields = validateTimeEntryCreate(
      {
        clientId: timer.clientId,
        engagementId: timer.engagementId,
        ...(timer.projectId === undefined ? {} : { projectId: timer.projectId }),
        date: localFinishedOn(timer.startedAt),
        minutes: details.minutes,
        kind: timer.kind,
        type: "billable",
        description,
        state: "draft",
        source: "timer",
        startedAt: timer.startedAt,
        endedAt,
        pauseHistory: timer.pauses,
        originalEndedAt: endedAt,
      },
      true,
    );
    const entry = this.appendResolvedTimeEntry(draft, placement, fields);
    draft.runningTimer = null;
    return { entry: projectTimeEntry(entry), over12Hours: details.needsReview };
  }

  /**
   * Start one stopwatch session at the commit instant. The requested
   * placement, kind and note are validated before any existing session is
   * touched; a running or paused session is then replaced inside the same
   * draft by stopping it through the private helper, and the new session is
   * installed with the same clock reading. A failure anywhere rolls the whole
   * draft back, leaving the prior timer, entries and counters unchanged.
   */
  startTimer(input: TimerStart, expectedStart?: string): Promise<RunningTimerView> {
    return this.enqueue(() =>
      this.commit((draft: State, at: string) => {
        const requested = requireTimerStart(input);
        const placement = resolvePlacement(draft, requested.placement);
        requireWorkParents(draft, placement.clientId, placement.engagementId, placement.projectId);
        // The session identity is compared with the committed timer before the
        // replacement's automatic stop touches anything, so a stale page cannot
        // replace a session that started after it was drawn.
        requireQueuedTimer(expectedStart, draft.runningTimer);
        const fresh = startTimerRecord(placement, requested.kind, requested.note, at);
        if (draft.runningTimer !== null) {
          // The automatic stop is the replacement path: an overlong current
          // session refuses the replacement and asks for the earlier end first,
          // and the whole draft — the prior session, the ledger and the
          // counters — is discarded with the failure.
          this.stopRunningTimer(draft, draft.runningTimer, at, { replacement: true });
        }
        draft.runningTimer = fresh;
        return { value: projectRunningTimer(fresh, new Date(at)) };
      }, { usesClock: true }),
    );
  }

  /** Open a pause interval on the running timer at the commit instant. */
  pauseTimer(expectedStart?: string): Promise<RunningTimerView> {
    return this.enqueue(() =>
      this.commit((draft: State, at: string) => {
        const current = draft.runningTimer;
        requireQueuedTimer(expectedStart, current);
        if (current === null) {
          throw new ValidationError("There is no running timer to pause");
        }
        const paused = pauseTimerRecord(current, at);
        draft.runningTimer = paused;
        return { value: projectRunningTimer(paused, new Date(at)) };
      }, { usesClock: true }),
    );
  }

  /** Close the open pause interval at the commit instant, accumulating pausedMs. */
  resumeTimer(expectedStart?: string): Promise<RunningTimerView> {
    return this.enqueue(() =>
      this.commit((draft: State, at: string) => {
        const current = draft.runningTimer;
        requireQueuedTimer(expectedStart, current);
        if (current === null) {
          throw new ValidationError("There is no running timer to resume");
        }
        const resumed = resumeTimerRecord(current, at);
        draft.runningTimer = resumed;
        return { value: projectRunningTimer(resumed, new Date(at)) };
      }, { usesClock: true }),
    );
  }

  /** Stop the running or paused session at the supplied end and save its draft. */
  stopTimer(input: TimerStop = {}, expectedStart?: string): Promise<TimerStopResult> {
    return this.enqueue(() =>
      this.commit((draft: State, at: string) => {
        const timer = draft.runningTimer;
        requireQueuedTimer(expectedStart, timer);
        if (timer === null) {
          throw new ValidationError("There is no running timer to stop");
        }
        const stop = requireTimerStop(input);
        return { value: this.stopRunningTimer(draft, timer, at, stop) };
      }, { usesClock: true }),
    );
  }

  /**
   * The detached read of the committed running timer at the supplied instant.
   * It is synchronous: it takes no queue turn, reads no clock, writes no file
   * and returns a fresh object that never reaches the committed state.
   */
  getRunningTimer(now: Date): RunningTimerView | null {
    const timer = this.state.runningTimer;
    if (timer === null) return null;
    return projectRunningTimer(timer, now);
  }

  /**
   * Look one time entry up in the supplied draft, reporting a missing record or
   * an effectively hidden one (an archived ancestor) exactly alike: archival
   * hides the record without rewriting it.
   */
  private visibleTimeEntry(draft: State, id: string): TimeEntry {
    const current = findRecord(draft.timeEntries, id, "time entry");
    if (isEffectivelyArchived(draft, current)) {
      throw new MissingRecordError(`No time entry with id ${JSON.stringify(id)}`, {
        kind: "time entry",
        id,
      });
    }
    return current;
  }

  updateTimeEntry(id: string, edit: TimeEntryEdit): Promise<TimeEntryView> {
    return this.enqueue(() =>
      this.commit((draft: State) => {
        const current = this.visibleTimeEntry(draft, id);
        if (current.invoiceNumber !== "") {
          throw new ValidationError("An invoiced time entry cannot be edited");
        }
        const changes: TimeEntryEditFields = validateTimeEntryEdit(edit);
        // The shared limits are applied inside the serialized commit, against
        // the record and settings that are actually being edited: a supplied
        // duration is compared with the entry's own stored minutes and a
        // supplied price with the historical basis that field carries, so one
        // grandfather exception never authorizes a different excessive value.
        // The explicit undefined checks keep zero and null meanings intact.
        if (changes.minutes !== undefined) {
          requireEntryMinutes(changes.minutes, current.minutes);
        }
        // The inheritance command and the price are separated from the ordinary
        // edits before anything is merged, because they decide the stored billing
        // shape rather than a single field.
        const { inheritRate: _inheritRate, rate: submittedRate, ...ordinary } = changes;
        let updated: TimeEntry;
        if (changes.inheritRate === true) {
          if (current.source !== "manual") {
            throw new ValidationError("Only a manual time entry can inherit the engagement rate");
          }
          const engagement = findRecord(draft.engagements, current.engagementId, "engagement");
          const resolved = this.inheritedRateFor(draft, engagement, current.clientId);
          // A deliberate copy of the current agreement is a newly copied price:
          // it faces the absolute ceiling unless it restores the inherited
          // historical basis the record already held.
          requireEntryRate(resolved, {}, current.inheritedRate);
          const { rate: _rate, ...retained } = current;
          updated = parseTimeEntry({
            ...retained,
            ...ordinary,
            inheritedRate: resolved,
          });
        } else if (submittedRate !== undefined) {
          // The entry's own recorded price is resolved from whichever billing
          // field the record carries, exactly as the projection selects the
          // effective rate: a repeated number is the unchanged-value exception
          // and leaves the stored basis intact, while a different number — zero
          // and null included — is a price change that replaces any inherited
          // basis with the new explicit rate instead of sitting beside it.
          const previous = current.rate === undefined ? (current.inheritedRate ?? null) : current.rate;
          requireEntryRate(submittedRate, draft.settings, previous);
          if (typeof submittedRate === "number" && submittedRate === previous) {
            // A numeric repetition applies only the other supplied edits, so an
            // inherited basis stays inherited and an explicit rate stays explicit.
            updated = parseTimeEntry({ ...current, ...ordinary });
          } else {
            const { inheritedRate: _inheritedRate, ...retained } = current;
            updated = parseTimeEntry({ ...retained, ...ordinary, rate: submittedRate });
          }
        } else {
          updated = parseTimeEntry({ ...current, ...ordinary });
        }
        requireWorkParents(draft, updated.clientId, updated.engagementId, updated.projectId);
        draft.timeEntries = draft.timeEntries.map((entry) =>
          entry.id === id ? updated : entry,
        );
        return { value: projectTimeEntry(updated) };
      }),
    );
  }

  /**
   * Correct the end of one stopped timer draft inside the serialized queue:
   * the corrected instant is bounded by the session start, the immutable
   * original saved end, the current saved end and the commit instant, its
   * minutes and twelve-hour review flag are recomputed through `stopDetails`
   * against the retained pause history, and any supplied review fields are
   * merged in the same commit. The entry's placement, source and copied
   * pricing are preserved unless explicitly edited, and the invoice lock and
   * the parent-chain check still apply.
   */
  correctTimerEntryEnd(
    id: string,
    endedAt: string,
    edit?: TimerEndCorrection,
  ): Promise<TimerStopResult> {
    return this.enqueue(() =>
      this.commit((draft: State, at: string) => {
        const current = this.visibleTimeEntry(draft, id);
        if (current.invoiceNumber !== "") {
          throw new ValidationError("An invoiced time entry cannot be edited");
        }
        if (current.source !== "timer" || current.startedAt === undefined || current.endedAt === undefined) {
          throw new ValidationError("Only a stopped timer draft can have its end corrected");
        }
        if (current.state !== "draft") {
          throw new ValidationError("Only a stopped timer draft can have its end corrected");
        }
        const changes = requireTimerCorrection(edit);
        if (changes.minutes !== undefined) {
          throw new ValidationError("timer end correction cannot supply minutes");
        }
        const correctedAt = requireTimerTimestamp(endedAt, "endedAt");
        const startMs = new Date(current.startedAt).getTime();
        const originalEnd = current.originalEndedAt ?? current.endedAt;
        const bound = Math.min(
          new Date(originalEnd).getTime(),
          new Date(current.endedAt).getTime(),
          new Date(at).getTime(),
        );
        const endMs = new Date(correctedAt).getTime();
        if (endMs < startMs) {
          throw new ValidationError(
            "The corrected end must not be before the timer start",
            timerFieldDiagnostic("endTime", "saved_end_before_start"),
          );
        }
        if (endMs > bound) {
          throw new ValidationError(
            "The corrected end must not be after the original, current or clock instant",
            timerFieldDiagnostic("endTime", "saved_end_after_bound"),
          );
        }
        const pauses = current.pauseHistory ?? [];
        const details = stopDetails(
          startMs,
          endMs,
          new Date(at).getTime(),
          pauses.map(
            (pause) =>
              [
                new Date(pause[0]).getTime(),
                pause[1] === null ? null : new Date(pause[1]).getTime(),
              ] as const,
          ),
        );
        // The corrected duration faces the shared minute rule with the entry's
        // own stored minutes as its historical exception, and a supplied rate
        // faces the shared rate rule with the entry's stored explicit rate and
        // the draft's settings. Both are checked inside this commit before the
        // merge, so a refusal leaves the stored draft untouched; the derived
        // duration is decided first, so an overlong correction reports the
        // earlier end before any price problem.
        try {
          requireEntryMinutes(details.minutes, current.minutes);
        } catch (error) {
          if (!(error instanceof ValidationError)) throw error;
          const guidance = new ValidationError(`${error.message} Choose an earlier end time.`, error.diagnostic);
          (guidance as ValidationError & { field?: string }).field =
            (error as ValidationError & { field?: string }).field;
          throw guidance;
        }
        if (changes.rate !== undefined) {
          requireEntryRate(changes.rate, draft.settings, current.rate);
        }
        const updated = parseTimeEntry({
          ...current,
          ...changes,
          endedAt: new Date(endMs).toISOString(),
          originalEndedAt: originalEnd,
          minutes: details.minutes,
        });
        requireWorkParents(draft, updated.clientId, updated.engagementId, updated.projectId);
        draft.timeEntries = draft.timeEntries.map((entry) =>
          entry.id === id ? updated : entry,
        );
        return {
          value: { entry: projectTimeEntry(updated), over12Hours: details.needsReview },
        };
      }, { usesClock: true }),
    );
  }

  setTimeEntriesInvoice(
    timeEntryIds: readonly string[],
    invoiceNumber: string,
    reviewed?: InvoiceStampReview,
  ): Promise<readonly TimeEntryView[]> {
    return this.enqueue(() =>
      this.commit((draft: State) => {
        const ids = requireInvoiceBatch(timeEntryIds);
        const number = requireInvoiceLine(invoiceNumber, "invoiceNumber");
        // Resolve and validate the whole batch before any record is replaced, so
        // a refused id leaves every requested entry exactly as it was stored.
        const updates = new Map<string, TimeEntry>();
        for (const id of ids) {
          const current = this.visibleTimeEntry(draft, id);
          if (current.state !== "confirmed") {
            throw new ValidationError(
              `Time entry ${JSON.stringify(id)} must be confirmed before it can be invoiced`,
            );
          }
          if (current.invoiceNumber !== "" && current.invoiceNumber !== number) {
            throw new ValidationError(
              `Time entry ${JSON.stringify(id)} is already on invoice ${JSON.stringify(current.invoiceNumber)}`,
            );
          }
          updates.set(id, parseTimeEntry({ ...current, invoiceNumber: number }));
        }
        if (reviewed !== undefined) {
          requireReviewedSelection(draft, ids, number, reviewed);
        }
        draft.timeEntries = draft.timeEntries.map((entry) => updates.get(entry.id) ?? entry);
        return { value: ids.map((id) => projectTimeEntry(updates.get(id) as TimeEntry)) };
      }),
    );
  }

  clearTimeEntryInvoice(timeEntryId: string): Promise<TimeEntryView> {
    return this.enqueue(() =>
      this.commit((draft: State) => {
        if (typeof timeEntryId !== "string" || timeEntryId.trim() === "") {
          throw new ValidationError("timeEntryId must be a nonblank string");
        }
        const current = this.visibleTimeEntry(draft, timeEntryId);
        const cleared = parseTimeEntry({ ...current, invoiceNumber: "" });
        draft.timeEntries = draft.timeEntries.map((entry) =>
          entry.id === cleared.id ? cleared : entry,
        );
        return { value: projectTimeEntry(cleared) };
      }),
    );
  }

  listTasks(filter: WorkFilter): readonly Task[] {
    return selectWork(this.state.tasks, filter);
  }

  moveTask(
    id: string,
    status: TaskStatus,
    scope: BoardScope,
    expected?: TaskIdentityExpectation,
  ): Promise<Task> {
    // A movement is an ordinary mutation: it enters the queue first, so a
    // closed or blocked store refuses it exactly as it refuses every other
    // mutation. The scope, the new status, the assertions and finally the
    // record are validated inside the queued operation against the current
    // committed state, so a movement queued behind another write sees the
    // record as that write left it. A bad argument or a conflicting assertion
    // is refused before anything is written.
    return this.enqueue(() =>
      this.commit((draft: State) => {
        const checkedScope = requireBoardScope(scope);
        requireBoardStatus(status);
        const assertions = requireExpectations(expected);
        const current = findRecord(draft.tasks, id, "task");
        assertTaskIdentity(current, assertions);
        if (!taskInScope(current, checkedScope)) {
          throw new ValidationError(
            `task ${JSON.stringify(current.id)} is outside the board scope`,
          );
        }
        // Rebuild the record with the new status; every other field, including
        // links, due date and the archival flag, is untouched. A movement out of
        // `done` drops the stored completion date, while a movement into `done`
        // is stamped by this commit. The record is parsed again so the rebuilt
        // record is still strictly valid.
        const rebuilt: Record<string, unknown> = { ...current, status };
        if (status !== "done") delete rebuilt.finishedOn;
        const updated = parseTask(rebuilt);
        draft.tasks = draft.tasks.map((t) => (t.id === id ? updated : t));
        return withFinished(
          editedChange("task", updated, current),
          current.status !== "done" && updated.status === "done",
          updated,
        );
      }),
    );
  }

  listItems(filter: WorkFilter): readonly WorkItem[] {
    return selectWork(this.state.items, filter);
  }

  listMeetings(filter: WorkFilter): readonly Meeting[] {
    return selectWork(this.state.meetings, filter);
  }

  close(): Promise<void> {
    if (this.closeResult !== null) return this.closeResult;
    // Stop admitting new work immediately. Operations already admitted keep
    // running; the close waits for them before releasing the socket.
    this.closed = true;
    const pending = this.queue;
    this.closeResult = pending.then(
      () => this.lock.close(),
      () => this.lock.close(),
    );
    return this.closeResult;
  }
}

export async function openStore(
  directory: string,
  options: StoreOptions = {},
): Promise<Store> {
  // The default adapter's directory flush calls back into the adapter it was
  // built for, so merge the injected operations onto that one instead of onto a
  // copy: an injected open, flush or close is then the operation the flush uses.
  const platform = options.platform ?? process.platform;
  const fs = defaultFileSystem(platform);
  Object.assign(fs, options.fs);
  if (options.fs?.fsyncDirectorySync === undefined) {
    // A copy without an injected directory flush still reaches the merged adapter.
    fs.fsyncDirectorySync = (path) => flushDirectorySync(fs, path, platform);
  }
  let lock: WorkspaceLock | null = null;
  try {
    // Ownership is acquired before workspace.json is read, so a contender never
    // observes or acts on data while another holder owns the folder.
    lock = await acquireWorkspaceLock(directory, {
      fs: options.lock?.fs === undefined ? fs : { ...fs, ...options.lock.fs },
      ...(options.lock?.network === undefined ? {} : { network: options.lock.network }),
    });

    // Every path below uses the canonical folder that the socket actually
    // named, never the caller's spelling. If an alias is redirected after this
    // point, an ordinary save still stays inside the folder this holder owns.
    const canonicalDirectory = lock.canonicalDirectory;
    const storePath = join(canonicalDirectory, STORE_FILE);

    const now = options.now ?? (() => new Date());
    if (typeof now !== "function") {
      throw new PersistenceError("The activity clock must be a function");
    }

    let state = emptyState();
    let originalText: string | null = null;
    if (fs.existsSync(storePath)) {
      let text: string;
      try {
        const read = fs.readFileSync(storePath, "utf8");
        if (typeof read !== "string") {
          throw new PersistenceError("Failed to read workspace data as text");
        }
        text = read;
      } catch (cause) {
        throw new PersistenceError("Failed to read workspace data", { cause });
      }
      state = parseState(text);
      originalText = text;
    }
    // The original store shares the canonical workspace directory and, on
    // POSIX, its directory-durability rules; it never reads or writes
    // workspace.json.
    const originals = openOriginalStore(canonicalDirectory, {
      platform,
      ...(options.originalsFs === undefined ? {} : { fs: options.originalsFs }),
    });
    return new StoreImpl(state, fs, canonicalDirectory, now, originals, lock, originalText);
  } catch (error) {
    if (lock !== null) {
      try {
        // The acquisition's socket is released once and never retried.
        await lock.close();
      } catch (cleanupCause) {
        throw new PersistenceError(
          "Store initialization failed and its lock could not be released",
          { cause: failureOr(error, cleanupCause) },
        );
      }
    }
    throw error;
  }
}
