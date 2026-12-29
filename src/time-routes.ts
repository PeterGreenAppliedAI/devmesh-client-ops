/**
 * The guarded time route table: an exact path matcher and one route lookup for
 * every time write this server performs on the person's behalf, plus the page
 * renderers a page composition part registers separately.
 *
 * The shell keeps the matched value opaque and only the matcher decides what a
 * match is, so no route name ever comes from a request. Matching is exact and
 * query-free: the fixed time destinations and the canonical `/time/time-N`
 * detail and editor pattern whose suffix follows the store's own id convention
 * (a positive safe integer without a leading zero, zero or a sign). Any other
 * path matches nothing and is refused like any unregistered path, before any
 * handler runs.
 *
 * Every POST adapter reads the submission through `src/time-forms.ts`, which
 * holds the literal field allowlist, parses every number explicitly and keeps
 * the submitted strings for a corrected form. All validation, placement
 * resolution, pricing defaults, record locking and persistence stay in the
 * store's own serialized methods: this table calls them, builds a destination
 * from server constants and committed ids only, and returns `redirect()` after
 * the awaited write so the shell sends 303.
 *
 * Page renderers are typed optional callbacks: an absent renderer leaves its
 * page unregistered rather than guessing a layout, and the independent POST
 * writes stay available whether or not page composition has registered a page.
 */
import { createHash } from "node:crypto";
import {
  fieldErrorsForDiagnostic,
  FormError,
  redirect,
  type FieldError,
  type FieldSpec,
  type Page,
  type Redirect,
} from "./html.ts";
import {
  INVOICE_REVIEW_CHANGED,
  isReviewedSelectionChanged,
  selectInvoicePreview,
  tagInvoiceReview,
  validateInvoicePeriod,
  type InvoicePreview,
} from "./invoice-memo.ts";
import { isEffectivelyArchived } from "./archive.ts";
import { MissingRecordError, ValidationError } from "./model.ts";
import type { PathRouteTable, Route, RouteRequest, RouteResult } from "./server.ts";
import type { Snapshot, Store } from "./store.ts";
import type { TimeEntryView } from "./time-entries.ts";
import {
  INVOICE_MARK_FIELDS,
  NEW_ENTRY_FIELDS,
  TIMER_START_FIELDS,
  TIMER_STOP_FIELDS,
  markRefusal,
  previewDigestMaterial,
  readActionForm,
  readEntryEditForm,
  readInvoiceMarkForm,
  readInvoicePreviewForm,
  readNewEntryForm,
  readSettingsForm,
  readTimerIdentity,
  readTimerStartForm,
  readTimerStopForm,
  reviewedSelection,
  type NewEntryForm,
  type TimeAction,
} from "./time-forms.ts";
import { placementOptions } from "./time-placement-options.ts";

/** Where every guarded time write posts, on the server's own fixed paths. */
export type TimeWriteTarget =
  | "/time/settings"
  | "/time/timer/start"
  | "/time/timer/pause"
  | "/time/timer/resume"
  | "/time/timer/stop"
  | "/time/invoice-memo/preview"
  | "/time/invoice-memo/mark"
  | "/time/time-N/clear-invoice";

/** One canonical time-entry id, matched exactly as the store spells it. */
export type TimeEntryIdPattern = "time-N";

/**
 * The closed set of time patterns. A fixed pattern is a literal path; the two
 * entry patterns carry the canonical id in their matched value, never in a
 * route name.
 */
export type TimePath =
  | "/time"
  | "/new/time-entry"
  | "/time/invoice-memo"
  | "/time/time-N"
  | TimeWriteTarget;

/** One matched time path: its fixed pattern and, for an entry path, its id. */
export interface TimeMatch {
  readonly pattern: TimePath;
  /** The canonical committed id the pattern named, present only on entry paths. */
  readonly id?: string;
}

/**
 * The store's own id convention for a time entry: the `time-` prefix and a
 * positive safe integer suffix written without a leading zero. Zero, a leading
 * zero, a sign, a fraction and an unsafe large suffix all fail here, so a
 * malformed segment never names a record.
 */
export function requireTimeEntryId(raw: string): string | null {
  const prefix = "time-";
  if (!raw.startsWith(prefix)) return null;
  const suffix = raw.slice(prefix.length);
  if (!/^[1-9][0-9]*$/.test(suffix)) return null;
  return Number.isSafeInteger(Number(suffix)) ? raw : null;
}

/**
 * Match one request path against the fixed time destinations and the canonical
 * `/time/time-N` entry pattern. The query string is removed first and matching
 * is exact, so a trailing slash, an extra segment, a leading zero or an unsafe
 * suffix matches nothing and is refused by the shell as unregistered.
 */
export function matchTimePath(path: string): TimeMatch | null {
  const pathname = path.split("?")[0];
  if (pathname === "/time") return { pattern: "/time" };
  if (pathname === "/new/time-entry") return { pattern: "/new/time-entry" };
  if (pathname === "/time/invoice-memo") return { pattern: "/time/invoice-memo" };
  if (pathname === "/time/settings") return { pattern: "/time/settings" };
  if (pathname === "/time/timer/start") return { pattern: "/time/timer/start" };
  if (pathname === "/time/timer/pause") return { pattern: "/time/timer/pause" };
  if (pathname === "/time/timer/resume") return { pattern: "/time/timer/resume" };
  if (pathname === "/time/timer/stop") return { pattern: "/time/timer/stop" };
  if (pathname === "/time/invoice-memo/preview") return { pattern: "/time/invoice-memo/preview" };
  if (pathname === "/time/invoice-memo/mark") return { pattern: "/time/invoice-memo/mark" };
  const clear = /^\/time\/([^/]+)\/clear-invoice$/.exec(pathname);
  if (clear !== null) {
    const id = requireTimeEntryId(clear[1]);
    return id === null ? null : { pattern: "/time/time-N/clear-invoice", id };
  }
  const detail = /^\/time\/([^/]+)$/.exec(pathname);
  if (detail !== null) {
    const id = requireTimeEntryId(detail[1]);
    return id === null ? null : { pattern: "/time/time-N", id };
  }
  return null;
}

/** What a page renderer receives: one snapshot, one clock reading, the matched id. */
export interface TimePageContext {
  readonly snapshot: Snapshot;
  /** The injected clock reading for this render, taken once. */
  readonly now: Date;
  /** The canonical entry id the matched path named, on an entry page only. */
  readonly id?: string;
}

/** What the preview renderer receives: the preview, its digest and one snapshot. */
export interface InvoicePreviewContext {
  readonly snapshot: Snapshot;
  readonly now: Date;
  readonly preview: InvoicePreview;
  readonly digest: string;
  /** The literal suffix the review was built from. */
  readonly suffix: string;
}

/**
 * The server-controlled destination choice after a stop or an end correction:
 * the ordinary time page, or the committed entry's own editor page. The choice
 * is a constant; the path is built from the server's own pattern and the
 * committed id the store returned, never from a submitted value.
 */
export type StoppedDraftChoice = "time" | "entry";

/** The typed optional renderers and presentation hooks page composition supplies. */
export interface TimeRenderers {
  readonly time?: (context: TimePageContext) => Promise<Page> | Page;
  readonly newEntry?: (context: TimePageContext) => Promise<Page> | Page;
  readonly entry?: (context: TimePageContext) => Promise<Page> | Page;
  readonly invoiceMemo?: (context: TimePageContext) => Promise<Page> | Page;
  readonly presentPreview?: (context: InvoicePreviewContext) => Promise<Page> | Page;
  /**
   * The optional locked-invoice presenter: it receives one page context
   * extended with the literal suffix, the validated period and the normalized
   * full number, and answers the page for a visible match or `undefined` when
   * the number has no visible assignment so the ordinary preview runs.
   */
  readonly presentLockedInvoice?: (
    context: TimePageContext & {
      readonly suffix: string;
      readonly from: string;
      readonly to: string;
      readonly invoiceNumber: string;
    },
  ) => Promise<Page | undefined> | Page | undefined;
  readonly stoppedDraft?: (
    entry: TimeEntryView,
    over12Hours: boolean,
  ) => StoppedDraftChoice;
}

/** What `timeRoutes` may be given: the clock and each optional renderer. */
export interface TimeRouteOptions extends TimeRenderers {
  /** The injected clock; defaults to the wall clock at each page render. */
  readonly now?: () => Date;
}

/** The time extension table handed to the shell as its `hierarchy` slot. */
export type TimeRouteTable = PathRouteTable<TimeMatch>;

/** The digest a preview carries into a hidden control: SHA-256 hex of its material. */
export function previewDigest(preview: InvoicePreview, suffix: string): string {
  return createHash("sha256")
    .update(JSON.stringify(previewDigestMaterial(preview, suffix)), "utf8")
    .digest("hex");
}

/** The one hidden control a pause or resume posts: the session identity. */
const SESSION_FIELDS: readonly FieldSpec[] = Object.freeze([
  { name: "startedAt", label: "Session", hidden: true },
]);

/** The fixed page a server-built redirect names, from the committed id alone. */
function entryPage(id: string): string {
  return `/time/${id}`;
}

/**
 * The committed, effectively visible entry one canonical path id names. An
 * absent entry and an entry whose own or inherited archive state hides it from
 * the ledger's lists are equally unreachable, so both raise the store's own
 * `MissingRecordError` the shell answers with 404. The entry page renderer and
 * the edit POST share this one visibility check, which the POST applies before
 * any submitted field is parsed.
 */
export function visibleEntryFor(snapshot: Snapshot, id: string): TimeEntryView {
  const entry = (snapshot.timeEntries ?? []).find((candidate) => candidate.id === id);
  if (entry === undefined || isEffectivelyArchived(snapshot, entry)) {
    throw new MissingRecordError(`No time entry with id ${JSON.stringify(id)}`);
  }
  return entry;
}

/** The fixed redirect every ordinary successful time write returns. */
const TIME_PAGE = "/time";

/** The fixed redirect a successful invoice review returns to. */
const INVOICE_PAGE = "/time/invoice-memo";

/**
 * The control association of a tagged placement refusal: the visible selector
 * the diagnostic names, carrying the submitted value, or nothing at all when
 * the diagnostic names no visible control (a summary-only refusal). A tagged
 * placement failure is never attributed to an unrelated field by scanning its
 * sentence.
 */
function placementFieldErrors(
  error: ValidationError,
  values: Readonly<Record<string, string>>,
  fields: readonly FieldSpec[],
): readonly FieldError[] | undefined {
  const diagnostic = error.diagnostic;
  if (diagnostic === undefined || diagnostic.kind !== "placement") return undefined;
  const selector = diagnostic.selector;
  if (selector === undefined) return [];
  const field = fields.find((candidate) => candidate.name === selector && candidate.hidden !== true);
  if (field === undefined) return [];
  const value = values[field.name];
  return [
    value === undefined
      ? { field: field.name, message: error.message }
      : { field: field.name, message: error.message, value },
  ];
}

/**
 * The field association of one shared limit refusal. A `ValidationError`
 * carrying `field === 'minutes'` or `'rate'` is attached to the visible
 * control of that name, keeping the store's shared message and the submitted
 * digits; a settings refusal naming one hourly-rate bound is attached to that
 * bound's supplied control, preferring the bound the policy named and falling
 * back to the other bound when only that one was supplied. Anything else,
 * including a refusal whose control this form does not show, answers undefined
 * so the shared structured conversion decides the association.
 */
function limitFieldErrors(
  error: ValidationError,
  values: Readonly<Record<string, string>>,
  fields: readonly FieldSpec[],
  context?: LimitFieldContext,
): readonly FieldError[] | undefined {
  const associated = (error as ValidationError & { readonly field?: string }).field;
  const visible = (candidate: string): FieldSpec | undefined =>
    fields.find((field) => field.name === candidate && field.hidden !== true);
  if (associated === "lowest_hourly_rate" || associated === "highest_hourly_rate") {
    // A reversed pair belongs to the lowest control, and a one-sided conflict
    // belongs to whichever side the submission actually carried, so the person
    // is shown the value they must change.
    const other = associated === "lowest_hourly_rate" ? "highest_hourly_rate" : "lowest_hourly_rate";
    const field = visible(associated) ?? visible(other);
    if (field === undefined) return undefined;
    const value = values[field.name];
    return [
      value === undefined
        ? { field: field.name, message: error.message }
        : { field: field.name, message: error.message, value },
    ];
  }
  if (associated !== "minutes" && associated !== "rate") return undefined;
  // A derived duration refusal belongs to whatever control determines the
  // duration on this form: the ordinary Minutes control where the form has
  // one, and the local end control on a timer stop or a timer end correction,
  // where the submitted end itself is the value the person must change.
  const name = associated === "minutes" && context?.minutesField !== undefined ? context.minutesField : associated;
  const field = visible(name) ?? visible(associated);
  if (field === undefined) return undefined;
  const value = values[field.name];
  return [
    value === undefined
      ? { field: field.name, message: error.message }
      : { field: field.name, message: error.message, value },
  ];
}

/**
 * The optional control association a form supplies for a derived duration
 * refusal: a stop form and a timer end correction name their local end
 * control, so an overlong duration is reported beside the value the person
 * must change rather than beside a Minutes control the stop form never shows.
 */
interface LimitFieldContext {
  readonly minutesField?: string;
}

/**
 * Turn a correctable failure into a `FormError` carrying the action the form
 * posted to, the submitted values, the controls and the field associations.
 * A missing or hidden path target is never converted: it propagates as
 * `MissingRecordError` and the shell answers 404.
 */
function correctable(
  target: string,
  values: Readonly<Record<string, string>>,
  fields: readonly FieldSpec[],
  error: unknown,
  context?: LimitFieldContext,
): FormError | null {
  if (error instanceof FormError) return error;
  if (error instanceof ValidationError) {
    return new FormError(
      error.message,
      values,
      limitFieldErrors(error, values, fields, context) ??
        placementFieldErrors(error, values, fields) ??
        fieldErrorsForDiagnostic(error.diagnostic, error.message, values, fields),
      fields,
      target,
      error.diagnostic,
    );
  }
  return null;
}

/** The submitted control each eligible missing-record family names. */
const MISSING_RECORD_SELECTORS: Readonly<Record<string, string>> = Object.freeze({
  client: "clientId",
  engagement: "engagementId",
  project: "projectId",
});

/**
 * True when a tagged store refusal names exactly one of the submitted
 * placement selectors: the diagnostic's family picks the control, and the
 * exact nonempty submitted string must equal the diagnostic's identifier.
 * Untagged and unrelated missing-record refusals name no selector, so they
 * stay with the shell.
 */
function namesSubmittedSelector(
  error: MissingRecordError,
  values: Readonly<Record<string, string>>,
): boolean {
  const diagnostic = error.diagnostic;
  if (diagnostic === undefined || diagnostic.kind !== "missing_record") return false;
  const selector = MISSING_RECORD_SELECTORS[diagnostic.family];
  if (selector === undefined) return false;
  const submitted = values[selector];
  return submitted !== undefined && submitted !== "" && submitted === diagnostic.id;
}

/** A correctable placement failure: the store's own message over the selectors. */
function placementRefusal(
  target: string,
  values: Readonly<Record<string, string>>,
  fields: readonly FieldSpec[],
  error: MissingRecordError,
): FormError {
  return new FormError(error.message, values, [], fields, target, error.diagnostic);
}

/** The FormError of one refused submission: the original action, values and controls. */
function formFailure(
  target: string,
  values: Readonly<Record<string, string>>,
  fields: readonly FieldSpec[],
  message: string,
): FormError {
  return new FormError(message, values, [], fields, target);
}

/**
 * Read the canonical session identity a browser timer form carries and require
 * it present: pause, resume and stop act on the session the page showed, so an
 * absent or malformed identity is refused before any transition is attempted.
 */
function requireSessionIdentity(
  form: RouteRequest["form"],
  action: TimeAction,
  target: string,
  fields: readonly FieldSpec[],
  values: Readonly<Record<string, string>>,
): string {
  const identity = readTimerIdentity(form, action);
  if (identity === "") {
    throw formFailure(target, values, fields, "The timer session could not be read. Refresh the page.");
  }
  return identity;
}

/** The optional committed timer view a page renderer may read without a write. */
function safeSessionStart(form: RouteRequest["form"]): string | null {
  const raw = form["startedAt"];
  return typeof raw === "string" && raw !== "" ? raw : null;
}

/**
 * The actionable Engagement correction for a submitted engagement that
 * disappeared while the write was queued: the fresh visible options are read
 * from the current snapshot, and an engagement that is no longer visible for
 * the submitted client is reported through the Engagement control.
 */
function disappearedEngagementMessage(
  store: Store,
  values: Readonly<Record<string, string>>,
): string | null {
  const engagementId = values["engagementId"] ?? "";
  if (engagementId === "") return null;
  const clientId = values["clientId"] ?? "";
  const options = placementOptions(store.snapshot());
  const visible = options.engagements.some(
    (engagement) => engagement.id === engagementId && engagement.clientId === clientId,
  );
  return visible ? null : "Choose an engagement for this client.";
}

/**
 * Build the guarded time route table over the owned store. Lookup reads nothing
 * and writes nothing: a matched value is produced by `matchTimePath` alone and
 * the lookup only selects the fixed handler. An absent renderer leaves its page
 * unregistered; an unsupported method on a registered path returns undefined,
 * which the shell answers with `405`.
 */
export function timeRoutes(store: Store, options: TimeRouteOptions = {}): TimeRouteTable {
  const clock = options.now ?? ((): Date => new Date());

  /** One page context: one read-only snapshot and one clock reading. */
  const contextFor = (id?: string): TimePageContext => ({
    snapshot: store.snapshot(),
    now: clock(),
    ...(id === undefined ? {} : { id }),
  });

  /** One POST route with the default url-encoded body policy. */
  const post = (render: (request: RouteRequest) => Promise<RouteResult> | RouteResult): Route => ({
    method: "POST",
    render,
  });

  /** One GET page route, present only when its renderer is supplied. */
  const get = (
    renderer: ((context: TimePageContext) => Promise<Page> | Page) | undefined,
    id?: string,
  ): Route | undefined =>
    renderer === undefined
      ? undefined
      : {
          method: "GET",
          render: (): Promise<RouteResult> | RouteResult => renderer(contextFor(id)),
        };

  /** The ordinary time page a successful write redirects to. */
  const timePage = (): Redirect => redirect(TIME_PAGE);

  /**
   * Enrich one manual-entry refusal with fresh copies of the current snapshot's
   * visible placement choices: each placement select keeps its own metadata and
   * its submitted value and gains options of an empty optional choice followed
   * by the visible stored records as `{ value: id, label }`, in stored order.
   * Every other field is copied unchanged, the original message, values, field
   * errors and action are kept, and a refusal carrying no placement control
   * (an unsupported field included) is returned untouched.
   */
  const manualRefusal = (error: FormError): FormError => {
    const names = new Set(error.fields.map((field) => field.name));
    if (!names.has("clientId") && !names.has("engagementId") && !names.has("projectId")) {
      return error;
    }
    const options = placementOptions(store.snapshot());
    const choices: Readonly<Record<string, readonly { readonly value: string; readonly label: string }[]>> = {
      clientId: [
        { value: "", label: "Choose a client" },
        ...options.clients.map((client) => ({ value: client.id, label: client.label })),
      ],
      engagementId: [
        { value: "", label: "Choose an engagement" },
        ...options.engagements.map((engagement) => ({ value: engagement.id, label: engagement.label })),
      ],
      projectId: [
        { value: "", label: "Choose a project" },
        ...options.projects.map((project) => ({ value: project.id, label: project.label })),
      ],
    };
    const fields = error.fields.map((field) => {
      const offered = choices[field.name];
      return offered === undefined ? { ...field } : { ...field, options: offered };
    });
    return new FormError(error.message, error.values, error.fieldErrors, fields, error.action, error.diagnostic);
  };

  const routes = {
    /** GET /time: the time page, only when page composition supplies a renderer. */
    time: (): Route | undefined => get(options.time),

    /** GET and POST /new/time-entry: the manual entry form and its write. */
    newEntry: (method: "GET" | "POST"): Route | undefined => {
      if (method === "GET") return get(options.newEntry);
      return post((request) => {
        // Parsing stays separate from store-error classification: an
        // unsupported control is refused before any request value is restored,
        // and its empty control list is left untouched.
        // The route owns the one snapshot and passes the pure adapter a narrow
        // read-only projection of the visible engagements with their owning
        // clients; every parent, pricing and project decision stays in the
        // store's queued validation.
        let form: NewEntryForm;
        try {
          const snapshot = store.snapshot();
          const facts = placementOptions(snapshot);
          form = readNewEntryForm(request.form, {
            engagements: facts.engagements.map((engagement) => ({
              id: engagement.id,
              clientId: engagement.clientId,
            })),
          });
        } catch (error) {
          if (error instanceof FormError) throw manualRefusal(error);
          throw error;
        }
        return (async (): Promise<RouteResult> => {
          try {
            await store.createTimeEntry(form.input);
          } catch (error) {
            if (error instanceof MissingRecordError && namesSubmittedSelector(error, form.values)) {
              const engagementMessage = disappearedEngagementMessage(store, form.values);
              if (engagementMessage !== null) {
                throw manualRefusal(
                  new FormError(
                    engagementMessage,
                    form.values,
                    [{ field: "engagementId", message: engagementMessage }],
                    NEW_ENTRY_FIELDS,
                    "/new/time-entry",
                    error.diagnostic,
                  ),
                );
              }
              throw manualRefusal(
                placementRefusal("/new/time-entry", form.values, NEW_ENTRY_FIELDS, error),
              );
            }
            const corrected = correctable("/new/time-entry", form.values, form.fields, error);
            if (corrected !== null) throw manualRefusal(corrected);
            throw error;
          }
          return timePage();
        })();
      });
    },

    /** GET /time/time-N and POST /time/time-N: the editor page and its partial edit. */
    entry: (method: "GET" | "POST", id: string | undefined): Route | undefined => {
      if (id === undefined) return undefined;
      const entryId = id;
      if (method === "GET") return get(options.entry, entryId);
      return post((request) => {
        const submitted = request.form["id"];
        // The path id is authoritative: a hidden identity that names another
        // entry is refused before the form is read any further.
        if (submitted !== undefined && submitted !== entryId) {
          throw new ValidationError("The submitted time entry does not match the requested entry.");
        }
        return (async (): Promise<RouteResult> => {
          const current = visibleEntryFor(store.snapshot(), entryId);
          const form = readEntryEditForm(request.form, current);
          try {
            if (form.endedAt !== undefined) {
              await store.correctTimerEntryEnd(entryId, form.endedAt, form.edit);
            } else {
              await store.updateTimeEntry(entryId, form.edit);
            }
          } catch (error) {
            if (error instanceof MissingRecordError) throw error;
            // A changed end determines the duration, so a refusal of that
            // derived duration belongs to the local end control the
            // submission carried; an ordinary minutes or rate edit keeps its
            // own association.
            const corrected = correctable(
              entryPage(entryId),
              form.values,
              form.fields,
              error,
              form.endedAt === undefined ? undefined : { minutesField: "endTime" },
            );
            if (corrected !== null) throw corrected;
            throw error;
          }
          return timePage();
        })();
      });
    },

    /** GET /time/invoice-memo: the review page, only when its renderer exists. */
    invoiceMemo: (): Route | undefined => get(options.invoiceMemo),

    /** POST /time/settings: the three workspace time settings. */
    settings: (): Route =>
      post((request) =>
        (async (): Promise<RouteResult> => {
          const form = readSettingsForm(request.form);
          try {
            await store.updateTimeSettings(form.edit);
          } catch (error) {
            const corrected = correctable("/time/settings", form.values, form.fields, error);
            if (corrected !== null) throw corrected;
            throw error;
          }
          return timePage();
        })(),
      ),

    /** POST /time/timer/start: start or replace the session at the clock instant. */
    timerStart: (): Route =>
      post((request) => {
        const form = readTimerStartForm(request.form);
        return (async (): Promise<RouteResult> => {
          try {
            await store.startTimer(form.input, form.expectedStart);
          } catch (error) {
            if (error instanceof MissingRecordError && namesSubmittedSelector(error, form.values)) {
              throw placementRefusal("/time/timer/start", form.values, TIMER_START_FIELDS, error);
            }
            const corrected = correctable(
              "/time/timer/start",
              form.values,
              form.fields,
              error,
            );
            if (corrected !== null) throw corrected;
            throw error;
          }
          return timePage();
        })();
      }),

    /** POST /time/timer/pause: pause the session the page showed. */
    timerPause: (): Route =>
      post((request) => {
        const expected = requireSessionIdentity(request.form, "timer-pause", "/time/timer/pause", SESSION_FIELDS, request.form);
        return (async (): Promise<RouteResult> => {
          try {
            await store.pauseTimer(expected);
          } catch (error) {
            const corrected = correctable("/time/timer/pause", { startedAt: expected }, SESSION_FIELDS, error);
            if (corrected !== null) throw corrected;
            throw error;
          }
          return timePage();
        })();
      }),

    /** POST /time/timer/resume: resume the session the page showed. */
    timerResume: (): Route =>
      post((request) => {
        const expected = requireSessionIdentity(request.form, "timer-resume", "/time/timer/resume", SESSION_FIELDS, request.form);
        return (async (): Promise<RouteResult> => {
          try {
            await store.resumeTimer(expected);
          } catch (error) {
            const corrected = correctable("/time/timer/resume", { startedAt: expected }, SESSION_FIELDS, error);
            if (corrected !== null) throw corrected;
            throw error;
          }
          return timePage();
        })();
      }),

    /** POST /time/timer/stop: stop the session and choose the committed destination. */
    timerStop: (): Route =>
      post((request) => {
        const expected = requireSessionIdentity(request.form, "timer-stop", "/time/timer/stop", TIMER_STOP_FIELDS, request.form);
        return (async (): Promise<RouteResult> => {
          const form = readTimerStopForm(request.form, safeSessionStart(request.form));
          let result;
          try {
            result = await store.stopTimer(form.input, expected);
          } catch (error) {
            const corrected = correctable(
              "/time/timer/stop",
              form.values,
              TIMER_STOP_FIELDS,
              error,
              { minutesField: "endTime" },
            );
            if (corrected !== null) throw corrected;
            throw error;
          }
          const choice = options.stoppedDraft?.(result.entry, result.over12Hours) ?? "entry";
          // The destination is built from the server's own pattern and the
          // committed id the store just returned, never from a submitted value.
          return choice === "entry" ? redirect(entryPage(result.entry.id)) : timePage();
        })();
      }),

    /**
     * POST /time/invoice-memo/preview: the read-only review page. One snapshot
     * is read once, the preview is selected from it by the shared selector and
     * the server-generated digest is handed to the renderer with the preview.
     */
    invoicePreview: (): Route | undefined => {
      const present = options.presentPreview;
      if (present === undefined) return undefined;
      const presentLocked = options.presentLockedInvoice;
      return post((request) => {
        const form = readInvoicePreviewForm(request.form);
        return (async (): Promise<RouteResult> => {
          const context = contextFor();
          const snapshot = context.snapshot;
          const refuse = (error: unknown): never => {
            const corrected = correctable(
              "/time/invoice-memo/preview",
              form.values,
              form.fields,
              error,
            );
            if (corrected !== null) throw corrected;
            throw error;
          };
          const period = ((): { readonly invoiceNumber: string; readonly from: string; readonly to: string } => {
            try {
              return validateInvoicePeriod(snapshot, {
                suffix: form.suffix,
                from: form.from,
                to: form.to,
              });
            } catch (error) {
              return refuse(error);
            }
          })();
          // A registered locked presenter answers a visible assignment from the
          // same snapshot before any unbilled selection or digest is built, so
          // reopening an assigned invoice never prices unbilled work; an absent
          // or refused match falls through to the ordinary reviewed preview.
          if (presentLocked !== undefined) {
            const locked = await presentLocked({ ...context, suffix: form.suffix, ...period });
            if (locked !== undefined) return locked;
          }
          const preview = ((): InvoicePreview => {
            try {
              return selectInvoicePreview(snapshot, {
                suffix: form.suffix,
                from: form.from,
                to: form.to,
              });
            } catch (error) {
              return refuse(error);
            }
          })();
          const digest = previewDigest(preview, form.suffix);
          return present({ snapshot, now: context.now, preview, digest, suffix: form.suffix });
        })();
      });
    },

    /**
     * POST /time/invoice-memo/mark: stamp the reviewed selection. The preview is
     * rebuilt server-side from the submitted period and suffix, the number and
     * digest are compared with the rebuilt values, and only the rebuilt ordered
     * ids and full number reach the store's batch method, together with the
     * rebuilt review stamp its own commit verifies against the pending draft.
     */
    invoiceMark: (): Route =>
      post((request) => {
        const form = readInvoiceMarkForm(request.form);
        return (async (): Promise<RouteResult> => {
          const snapshot = store.snapshot();
          let preview: InvoicePreview;
          try {
            preview = selectInvoicePreview(snapshot, {
              suffix: form.suffix,
              from: form.from,
              to: form.to,
            });
          } catch {
            throw tagInvoiceReview(markRefusal(form, INVOICE_REVIEW_CHANGED));
          }
          const digest = previewDigest(preview, form.suffix);
          if (digest !== form.digest || preview.invoiceNumber !== form.invoiceNumber) {
            throw tagInvoiceReview(markRefusal(form, INVOICE_REVIEW_CHANGED));
          }
          try {
            await store.setTimeEntriesInvoice(
              preview.timeEntryIds,
              preview.invoiceNumber,
              reviewedSelection(preview, form.suffix),
            );
          } catch (error) {
            if (error instanceof ValidationError && isReviewedSelectionChanged(error)) {
              throw tagInvoiceReview(markRefusal(form, INVOICE_REVIEW_CHANGED));
            }
            if (error instanceof ValidationError) {
              throw formFailure("/time/invoice-memo/mark", form.values, INVOICE_MARK_FIELDS, error.message);
            }
            throw error;
          }
          return redirect(INVOICE_PAGE);
        })();
      }),

    /** POST /time/time-N/clear-invoice: clear one entry's invoice lock. */
    invoiceClear: (id: string | undefined): Route | undefined => {
      if (id === undefined) return undefined;
      return post((request) => {
        // Validate the complete submitted field set before comparing the
        // optional supplied identity, so an unsupported control is refused as
        // such and the path id alone remains the write target.
        const values = readActionForm("invoice-clear", request.form);
        if (Object.hasOwn(values, "id") && values.id !== id) {
          throw new ValidationError("The submitted time entry does not match the requested entry.");
        }
        return (async (): Promise<RouteResult> => {
          await store.clearTimeEntryInvoice(id);
          return redirect(entryPage(id));
        })();
      });
    },
  };

  return {
    match: (path: string): TimeMatch | null => matchTimePath(path),
    route: (matched: TimeMatch, method: "GET" | "POST"): Route | undefined => {
      switch (matched.pattern) {
        case "/time":
          return method === "GET" ? routes.time() : undefined;
        case "/new/time-entry":
          return routes.newEntry(method);
        case "/time/time-N":
          return routes.entry(method, matched.id);
        case "/time/invoice-memo":
          return method === "GET" ? routes.invoiceMemo() : undefined;
        case "/time/settings":
          return method === "POST" ? routes.settings() : undefined;
        case "/time/timer/start":
          return method === "POST" ? routes.timerStart() : undefined;
        case "/time/timer/pause":
          return method === "POST" ? routes.timerPause() : undefined;
        case "/time/timer/resume":
          return method === "POST" ? routes.timerResume() : undefined;
        case "/time/timer/stop":
          return method === "POST" ? routes.timerStop() : undefined;
        case "/time/invoice-memo/preview":
          return method === "POST" ? routes.invoicePreview() : undefined;
        case "/time/invoice-memo/mark":
          return method === "POST" ? routes.invoiceMark() : undefined;
        case "/time/time-N/clear-invoice":
          return method === "POST" ? routes.invoiceClear(matched.id) : undefined;
        default:
          return undefined;
      }
    },
  };
}
