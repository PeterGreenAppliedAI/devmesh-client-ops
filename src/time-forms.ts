/**
 * Guarded time form adapters: the one place a time-form submission is read,
 * checked and turned into the typed store input the existing store methods
 * already validate.
 *
 * Every action has a literal field allowlist, so a control the action does not
 * name is refused before any value is read. Only own properties of the supplied
 * form record are ever read, an empty optional placement selector is omitted so
 * the store's own placement resolver decides, and every number is validated as
 * a complete numeric string before it is converted. The raw form strings are
 * kept beside the typed values, so a corrected form can be shown exactly as it
 * was submitted while the store still receives typed input.
 *
 * The module is pure: it reads no clock, snapshot, store, file or page. The
 * server-local end control is interpreted through the runtime's own local
 * calendar, and every failure a person can correct is reported as a
 * `FormError` carrying the action it posted to, the submitted values, the
 * controls and their field associations.
 */
import {
  fieldErrorsFor,
  FormError,
  type FieldError,
  type FieldSpec,
} from "./html.ts";
import type { InvoicePreview, InvoiceStampReview } from "./invoice-memo.ts";
import type { RoundingRule } from "./model.ts";
import { requireTimerTimestamp } from "./timer.ts";
import {
  TIME_ENTRY_KINDS,
  TIME_ENTRY_STATES,
  TIME_ENTRY_TYPES,
  type TimeEntryCreate,
  type TimeEntryEdit,
  type TimeEntryKind,
  type TimeEntryState,
  type TimeEntryType,
  type TimeEntryView,
} from "./time-entries.ts";
import type { TimerStart, TimerStop, TimeSettingsEdit } from "./store.ts";

/** The closed set of guarded time form actions, one per form destination. */
export type TimeAction =
  | "settings"
  | "new-entry"
  | "timer-start"
  | "timer-pause"
  | "timer-resume"
  | "timer-stop"
  | "entry-edit"
  | "invoice-preview"
  | "invoice-mark"
  | "invoice-clear";

/** The one pattern every guarded time form posts to, per action. */
export const TIME_ACTION_TARGETS: Readonly<Record<TimeAction, string>> = Object.freeze({
  settings: "/time/settings",
  "new-entry": "/new/time-entry",
  "timer-start": "/time/timer/start",
  "timer-pause": "/time/timer/pause",
  "timer-resume": "/time/timer/resume",
  "timer-stop": "/time/timer/stop",
  "entry-edit": "/time/time-N",
  "invoice-preview": "/time/invoice-memo/preview",
  "invoice-mark": "/time/invoice-memo/mark",
  "invoice-clear": "/time/time-N/clear-invoice",
});

/**
 * The literal field allowlist of each action. A submitted control the action
 * does not name is refused, so an unknown control can never reach the store.
 */
export const TIME_ACTION_FIELDS: Readonly<Record<TimeAction, readonly string[]>> = Object.freeze({
  settings: Object.freeze(["weekly_target_hours", "idle_prompt_minutes", "invoice_prefix"]),
  "new-entry": Object.freeze([
    "clientId",
    "engagementId",
    "projectId",
    "date",
    "minutes",
    "kind",
    "description",
    "type",
    "rate",
    "action",
    "pendingEngagementId",
    "correctionEngagementId",
    "correctionInheritedRate",
  ]),
  "timer-start": Object.freeze([
    "clientId",
    "engagementId",
    "projectId",
    "kind",
    "note",
    "startedAt",
  ]),
  "timer-pause": Object.freeze(["startedAt"]),
  "timer-resume": Object.freeze(["startedAt"]),
  "timer-stop": Object.freeze(["startedAt", "description", "endTime", "endDate"]),
  "entry-edit": Object.freeze([
    "id",
    "date",
    "minutes",
    "kind",
    "type",
    "description",
    "rate",
    "state",
    "action",
    "endTime",
    "endDate",
  ]),
  "invoice-preview": Object.freeze(["suffix", "from", "to"]),
  "invoice-mark": Object.freeze(["suffix", "from", "to", "invoiceNumber", "digest"]),
  "invoice-clear": Object.freeze(["id"]),
});

/** One supplied control as a person's own text, kept for a corrected form. */
export type FormValues = Readonly<Record<string, string>>;

/** The target of one action, for its corrected form, never a request path. */
function targetOf(action: TimeAction): string {
  return TIME_ACTION_TARGETS[action];
}

/** The form problem a person can correct: the action, values, controls, messages. */
function refusal(
  action: TimeAction,
  values: FormValues,
  fields: readonly FieldSpec[],
  message: string,
  errors: readonly FieldError[] = [],
): FormError {
  return new FormError(message, values, errors, fields, targetOf(action));
}

/** The field problems of a refusal message, associated with visible controls. */
function errorsFor(
  message: string,
  values: FormValues,
  fields: readonly FieldSpec[],
): readonly FieldError[] {
  return fieldErrorsFor(message, values, fields);
}

/** True when the submitted form supplied `name` as its own property. */
function supplied(form: FormValues, name: string): boolean {
  return Object.prototype.hasOwnProperty.call(form, name);
}

/**
 * Refuse any submitted control outside the action's literal allowlist and
 * return only the allowed own properties, so no value outside the allowlist is
 * ever read.
 */
export function readActionForm(
  action: TimeAction,
  form: FormValues,
): Record<string, string> {
  const allowed = TIME_ACTION_FIELDS[action];
  if (typeof form !== "object" || form === null || Array.isArray(form)) {
    throw refusal(action, {}, [], "The form submission could not be read.");
  }
  const read: Record<string, string> = {};
  for (const name of Object.keys(form)) {
    if (!allowed.includes(name)) {
      throw refusal(
        action,
        {},
        [],
        `The form carried an unsupported field ${JSON.stringify(name)}.`,
      );
    }
    const value = (form as Record<string, unknown>)[name];
    // Only a submitted string is read as text; any other supplied value is
    // read as the empty string rather than stringified through the prototype.
    read[name] = typeof value === "string" ? value : "";
  }
  return read;
}

/** The submitted text of `name`, or undefined when the control was not supplied. */
function text(form: Record<string, string>, name: string): string | undefined {
  return supplied(form, name) ? (form[name] ?? "") : undefined;
}

/**
 * A positive safe integer written as complete digits with no leading zero, sign,
 * fraction, whitespace or exponent. The whole string must match before the
 * conversion, so a partially numeric control is refused rather than truncated.
 */
function positiveInteger(raw: string, label: string, action: TimeAction, values: FormValues, fields: readonly FieldSpec[]): number {
  if (!/^[1-9][0-9]*$/.test(raw)) {
    const message = `${label} must be a whole number of at least 1.`;
    throw refusal(action, values, fields, message, errorsFor(message, values, fields));
  }
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < 1) {
    throw refusal(action, values, fields, `${label} must be a whole number of at least 1.`);
  }
  return value;
}

/** A finite decimal value of at least 1, written as complete digits and maybe a fraction. */
function targetHours(raw: string, action: TimeAction, values: FormValues, fields: readonly FieldSpec[]): number {
  const message = "weekly_target_hours must be a number of at least 1.";
  if (!/^[0-9]+(\.[0-9]+)?$/.test(raw)) {
    throw refusal(action, values, fields, message, errorsFor(message, values, fields));
  }
  const value = Number(raw);
  if (!Number.isFinite(value) || value < 1) {
    throw refusal(action, values, fields, message, errorsFor(message, values, fields));
  }
  return value;
}

/** A nonnegative dollar rate with at most two decimal places, or null when blank. */
function rateValue(raw: string, action: TimeAction, values: FormValues, fields: readonly FieldSpec[]): number | null {
  const message = "rate must be a nonnegative dollar amount with at most two decimal places.";
  if (!/^[0-9]+(\.[0-9]{1,2})?$/.test(raw)) {
    throw refusal(action, values, fields, message, errorsFor(message, values, fields));
  }
  const value = Number(raw);
  if (!Number.isFinite(value) || value < 0) {
    throw refusal(action, values, fields, message, errorsFor(message, values, fields));
  }
  return value;
}

/** One enum control: the stored token must be one of the offered values. */
function enumValue<T extends string>(
  raw: string,
  allowed: readonly T[],
  label: string,
  action: TimeAction,
  values: FormValues,
  fields: readonly FieldSpec[],
): T {
  if (!(allowed as readonly string[]).includes(raw)) {
    const message = `${label} must be one of ${allowed.join(", ")}.`;
    throw refusal(action, values, fields, message, errorsFor(message, values, fields));
  }
  return raw as T;
}

// ---------------------------------------------------------------------------
// Field definitions: the controls a corrected form is shown with
// ---------------------------------------------------------------------------

function spec(
  name: string,
  label: string,
  options: {
    readonly type?: FieldSpec["type"];
    readonly hidden?: boolean;
    readonly optional?: boolean;
    readonly required?: boolean;
    readonly choices?: readonly string[];
    readonly enumOptions?: boolean;
  } = {},
): FieldSpec {
  return {
    name,
    label,
    ...(options.type === undefined ? {} : { type: options.type }),
    ...(options.hidden === true ? { hidden: true } : {}),
    ...(options.optional === true ? { optional: true } : {}),
    ...(options.required === true ? { required: true } : {}),
    ...(options.choices === undefined
      ? {}
      : {
          options: options.choices.map((value) => ({ value, label: value })),
          ...(options.enumOptions === true ? { enumOptions: true } : {}),
        }),
  };
}

/** The three settings controls, in the order the Time page shows them. */
export const SETTINGS_FIELDS: readonly FieldSpec[] = Object.freeze([
  spec("weekly_target_hours", "Weekly target hours", { required: true, type: "text" }),
  spec("idle_prompt_minutes", "Idle prompt minutes", { required: true, type: "text" }),
  spec("invoice_prefix", "Invoice prefix", { type: "text" }),
]);

/** The manual-entry controls: placement selectors, day, minutes, kind and words. */
export const NEW_ENTRY_FIELDS: readonly FieldSpec[] = Object.freeze([
  spec("clientId", "Client", { type: "select", optional: true }),
  spec("engagementId", "Engagement", { type: "select", optional: true }),
  spec("projectId", "Project", { type: "select", optional: true }),
  spec("date", "Date", { type: "date", required: true }),
  spec("minutes", "Minutes", { type: "text", required: true }),
  spec("kind", "Kind", { type: "select", required: true, choices: TIME_ENTRY_KINDS, enumOptions: true }),
  spec("description", "Description", { type: "textarea" }),
  spec("type", "Type", { type: "select", optional: true, choices: TIME_ENTRY_TYPES, enumOptions: true }),
  spec("rate", "Rate", { type: "text", optional: true }),
  spec("action", "Submit action", { hidden: true }),
]);

/** The start controls: a placement, a kind and a note, with the session identity. */
export const TIMER_START_FIELDS: readonly FieldSpec[] = Object.freeze([
  spec("clientId", "Client", { type: "select", optional: true }),
  spec("engagementId", "Engagement", { type: "select", optional: true }),
  spec("projectId", "Project", { type: "select", optional: true }),
  spec("kind", "Kind", { type: "select", choices: TIME_ENTRY_KINDS, enumOptions: true }),
  spec("note", "Note", { type: "text", optional: true }),
  spec("startedAt", "Session", { hidden: true }),
]);

/** The stop controls: the session identity, an optional description and a local end. */
export const TIMER_STOP_FIELDS: readonly FieldSpec[] = Object.freeze([
  spec("startedAt", "Session", { hidden: true }),
  spec("description", "Description", { type: "textarea", optional: true }),
  spec("endTime", "End time", { type: "text", optional: true }),
  spec("endDate", "End date", { type: "date", optional: true }),
]);

/** The entry editor's controls: the path identity and the editable values. */
export const ENTRY_EDIT_FIELDS: readonly FieldSpec[] = Object.freeze([
  spec("id", "Entry", { hidden: true }),
  spec("date", "Date", { type: "date", optional: true }),
  spec("minutes", "Minutes", { type: "text", optional: true }),
  spec("kind", "Kind", { type: "select", optional: true, choices: TIME_ENTRY_KINDS, enumOptions: true }),
  spec("type", "Type", { type: "select", optional: true, choices: TIME_ENTRY_TYPES, enumOptions: true }),
  spec("description", "Description", { type: "textarea", optional: true }),
  spec("rate", "Rate", { type: "text", optional: true }),
  spec("state", "State", { type: "select", optional: true, choices: TIME_ENTRY_STATES, enumOptions: true }),
  spec("action", "Submit action", { hidden: true }),
  spec("endTime", "End time", { type: "text", optional: true }),
  spec("endDate", "End date", { type: "date", optional: true }),
]);

/** The invoice review controls: a literal suffix and an inclusive period. */
export const INVOICE_FIELDS: readonly FieldSpec[] = Object.freeze([
  spec("suffix", "Invoice suffix", { required: true, type: "text" }),
  spec("from", "From", { required: true, type: "date" }),
  spec("to", "To", { required: true, type: "date" }),
]);

/** The stamp controls: the reviewed period, suffix, number and digest. */
export const INVOICE_MARK_FIELDS: readonly FieldSpec[] = Object.freeze([
  ...INVOICE_FIELDS,
  spec("invoiceNumber", "Invoice number", { hidden: true }),
  spec("digest", "Preview digest", { hidden: true }),
]);

// ---------------------------------------------------------------------------
// Typed input builders
// ---------------------------------------------------------------------------

/** One read settings submission: the typed edit and the values to show again. */
export interface SettingsForm {
  readonly edit: TimeSettingsEdit;
  readonly values: FormValues;
  readonly fields: readonly FieldSpec[];
}

/**
 * The controls a corrected settings form is shown with: only the controls the
 * submission itself carried, so an omitted setting stays omitted on retry
 * instead of being re-submitted as its saved value.
 */
function settingsFieldsFor(values: Record<string, string>): readonly FieldSpec[] {
  return Object.freeze(SETTINGS_FIELDS.filter((field) => supplied(values, field.name)));
}

/**
 * Read the settings form: the weekly target (finite decimals of at least 1),
 * the idle prompt interval (a positive safe integer) and the invoice prefix.
 * Only a supplied control is read, so an omitted one keeps its saved value and
 * a refusal keeps every submitted string exactly as it arrived, reported over
 * the controls the submission itself carried.
 */
export function readSettingsForm(form: FormValues): SettingsForm {
  const values = readActionForm("settings", form);
  const fields = settingsFieldsFor(values);
  const edit: TimeSettingsEdit = {};
  const hours = text(values, "weekly_target_hours");
  if (hours !== undefined) {
    edit.weekly_target_hours = targetHours(hours, "settings", values, fields);
  }
  const idle = text(values, "idle_prompt_minutes");
  if (idle !== undefined) {
    try {
      edit.idle_prompt_minutes = positiveInteger(idle, "idle_prompt_minutes", "settings", values, fields);
    } catch (error) {
      if (error instanceof FormError) {
        throw refusal("settings", values, fields, error.message, errorsFor(error.message, values, fields));
      }
      throw error;
    }
  }
  const prefix = text(values, "invoice_prefix");
  if (prefix !== undefined) edit.invoice_prefix = prefix;
  if (Object.keys(edit).length === 0) {
    throw refusal("settings", values, fields, "Nothing was submitted to save.");
  }
  return { edit, values, fields };
}

/**
 * The placement a submitted form names: only supplied, nonempty selectors are
 * copied, so an empty optional selector is omitted and the store's own resolver
 * decides the chain.
 */
function readPlacement(values: Record<string, string>): {
  readonly clientId?: string;
  readonly engagementId?: string;
  readonly projectId?: string;
} {
  const placement: { clientId?: string; engagementId?: string; projectId?: string } = {};
  for (const name of ["clientId", "engagementId", "projectId"] as const) {
    const value = text(values, name);
    if (value === undefined || value === "") continue;
    placement[name] = value;
  }
  return placement;
}

/** One visible engagement's identity and current billing terms. */
export interface NewEntryEngagementFacts {
  readonly id: string;
  readonly clientId: string;
  readonly hourlyRate: number | null;
  readonly roundingRule: RoundingRule;
}

/** One visible project's stored owner facts. */
export interface NewEntryProjectFacts {
  readonly id: string;
  readonly engagementId: string;
  readonly clientId: string;
}

/**
 * The narrow read-only placement facts the manual correction decision reads:
 * the currently visible engagement ids with their billing terms and the
 * currently visible projects with their stored ownership. The route reads one
 * snapshot and supplies this projection, so the adapter stays pure.
 */
export interface NewEntryPlacementFacts {
  readonly engagements: readonly NewEntryEngagementFacts[];
  readonly projects: readonly NewEntryProjectFacts[];
}

/** One read manual-entry submission. */
export interface NewEntryForm {
  readonly input: TimeEntryCreate;
  readonly values: FormValues;
  readonly fields: readonly FieldSpec[];
}

/** A complete valid dollar rate string: whole digits and at most two decimals. */
function validRateText(raw: string): boolean {
  return /^[0-9]+(\.[0-9]{1,2})?$/.test(raw);
}

/** What one manual-entry correction prepares before any field is validated. */
interface PreparedNewEntry {
  /** The values a refusal shows again: restored context and refreshed pricing. */
  readonly values: FormValues;
  /** True when an empty engagement still had unresolved correction context. */
  readonly unresolvedEngagement: boolean;
  /** True when the rate is the replacement's copied amount rather than an override. */
  readonly inheritsReplacement: boolean;
}

/**
 * Prepare one manual-entry submission's correction decision before any field
 * validation can throw, reading every allowed own property through `text` and
 * never inventing placement or billing terms of its own.
 *
 * An empty or omitted submitted engagement keeps its context for redisplay: a
 * nonempty `pendingEngagementId` has precedence, otherwise a nonempty
 * `correctionEngagementId` is restored when it is absent from the visible
 * engagements while a client or project remains, or when the submitted visible
 * project belongs to another engagement. A nonempty submitted client differing
 * from the previous visible engagement's client with an empty or omitted
 * engagement is refused as unresolved with the empty engagement kept, so the
 * old client's engagement cannot repopulate the new client's selector; the
 * submitted client and project and the intact billing history travel with the
 * refusal, evaluated before the previous engagement is restored. The
 * independently submitted client,
 * project, rate and correction metadata are preserved in every case, and an
 * ordinary fully cleared placement is left to the store's resolver. A nonempty
 * submitted engagement differing from the rendered correction engagement is an
 * explicit visible replacement: its displayed rate and correction context are
 * refreshed from the replacement's terms when the submitted rate is blank or a
 * complete valid amount numerically equal to the previous inherited amount, so
 * the store inherits the replacement's current pricing, while a distinct
 * override, zero included, and an invalid rate string are kept as submitted. A
 * scripted replacement whose hidden identity and copied amount already describe
 * the selected visible engagement is recognized as an unchanged numeric
 * inherited marker, so it likewise omits `rate` and refreshes the inherited
 * context from the visible terms.
 */
function prepareNewEntry(
  values: Record<string, string>,
  placement: NewEntryPlacementFacts,
): PreparedNewEntry {
  const pendingEngagementId = text(values, "pendingEngagementId") ?? "";
  const submittedEngagementId = text(values, "engagementId") ?? "";
  const submittedClientId = text(values, "clientId") ?? "";
  const submittedProjectId = text(values, "projectId") ?? "";
  const correctionEngagementId = text(values, "correctionEngagementId") ?? "";
  const correctionInheritedRate = text(values, "correctionInheritedRate") ?? "";
  const previousVisible =
    correctionEngagementId === ""
      ? undefined
      : placement.engagements.find((engagement) => engagement.id === correctionEngagementId);
  const selectedEngagement =
    submittedEngagementId === ""
      ? undefined
      : placement.engagements.find((engagement) => engagement.id === submittedEngagementId);
  const explicitReplacement =
    selectedEngagement !== undefined && submittedEngagementId !== correctionEngagementId;
  const replacementDefault =
    selectedEngagement === undefined || selectedEngagement.hourlyRate === null
      ? ""
      : String(selectedEngagement.hourlyRate);
  const submittedRateText = text(values, "rate") ?? "";
  const unchangedInherited =
    submittedRateText !== "" &&
    correctionInheritedRate !== "" &&
    validRateText(submittedRateText) &&
    validRateText(correctionInheritedRate) &&
    Number(submittedRateText) === Number(correctionInheritedRate);
  // A scripted replacement synchronizes the hidden correction identity and its
  // copied amount with the newly chosen visible engagement, so an unchanged
  // numeric marker that still matches the selected visible terms is the same
  // inherited amount as an explicit replacement's copied rate.
  const synchronizedInherited =
    selectedEngagement !== undefined &&
    !explicitReplacement &&
    unchangedInherited &&
    validRateText(replacementDefault) &&
    Number(submittedRateText) === Number(replacementDefault);
  const inheritsReplacement =
    (explicitReplacement && (submittedRateText === "" || unchangedInherited)) ||
    synchronizedInherited;
  const prepared: FormValues = inheritsReplacement
    ? {
        ...values,
        rate: replacementDefault,
        correctionEngagementId: submittedEngagementId,
        correctionInheritedRate: replacementDefault,
      }
    : values;
  if (submittedEngagementId !== "") {
    return { values: prepared, unresolvedEngagement: false, inheritsReplacement };
  }
  if (pendingEngagementId !== "") {
    return {
      values: { ...prepared, engagementId: pendingEngagementId },
      unresolvedEngagement: true,
      inheritsReplacement,
    };
  }
  if (correctionEngagementId === "") {
    return { values: prepared, unresolvedEngagement: false, inheritsReplacement };
  }
  const placementRemains = submittedClientId !== "" || submittedProjectId !== "";
  const selectedProject =
    submittedProjectId === ""
      ? undefined
      : placement.projects.find((project) => project.id === submittedProjectId);
  const projectConflict =
    selectedProject !== undefined && selectedProject.engagementId !== correctionEngagementId;
  // The previous visible engagement's own client is read from the visible
  // facts, independently of the submitted selectors. A changed client with an
  // empty or omitted engagement must choose a replacement explicitly, so the
  // old client's engagement is never restored into the new client's selector.
  // A conflicting project keeps its own explanation and restoration.
  if (
    !projectConflict &&
    previousVisible !== undefined &&
    submittedClientId !== "" &&
    previousVisible.clientId !== submittedClientId
  ) {
    return {
      values: { ...prepared, engagementId: "" },
      unresolvedEngagement: true,
      inheritsReplacement,
    };
  }
  const unresolved = (previousVisible === undefined && placementRemains) || projectConflict;
  if (!unresolved) {
    return { values: prepared, unresolvedEngagement: false, inheritsReplacement };
  }
  return {
    values: { ...prepared, engagementId: correctionEngagementId },
    unresolvedEngagement: true,
    inheritsReplacement,
  };
}

/**
 * Read the manual-entry creation form. Placement selectors and the optional
 * type and rate are copied only when supplied and nonempty; the rate inherits
 * the engagement's pricing when blank, and the two submit actions select the
 * entry's state, with `confirm` selecting confirmed and anything else draft.
 *
 * A correction carries the identity of the engagement its editor was rendered
 * for and, only when the rendered rate was a copy of that engagement's price,
 * `correctionInheritedRate`. That context is prepared before any field is
 * validated: an empty or omitted engagement restores the pending or previous
 * engagement for redisplay when its correction is still unresolved, and an
 * explicit visible replacement refreshes the displayed rate and its inherited
 * context from the replacement's terms. Field refusals keep those prepared
 * values and the existing messages and order, a valid submission whose empty
 * engagement is still unresolved is refused with `Choose another engagement
 * before saving this entry.` before the store input is built, and an ordinary
 * fully cleared placement keeps the store's own empty-placement refusal. An
 * explicit replacement omits `rate` when it is blank or still the previous
 * inherited amount by value, so the store copies the replacement's current
 * terms; a distinct valid override is kept.
 */
export function readNewEntryForm(
  form: FormValues,
  placement: NewEntryPlacementFacts = { engagements: [], projects: [] },
): NewEntryForm {
  const action = "new-entry";
  const values = readActionForm(action, form);
  const fields = NEW_ENTRY_FIELDS;
  const submit = text(values, "action");
  if (submit !== "draft" && submit !== "confirm") {
    const message = "action must name draft or confirm.";
    throw refusal(action, values, fields, message);
  }
  // The correction decision is made once, before Minutes, Kind, Type or Rate
  // can refuse, so every refusal keeps the restored engagement, the refreshed
  // replacement pricing and the independently submitted strings.
  const prepared = prepareNewEntry(values, placement);
  const effectiveValues = prepared.values;
  const inheritsReplacement = prepared.inheritsReplacement;
  const date = text(effectiveValues, "date") ?? "";
  const minutesText = text(effectiveValues, "minutes") ?? "";
  const kindText = text(effectiveValues, "kind") ?? "";
  const description = text(effectiveValues, "description") ?? "";
  const minutes = positiveInteger(minutesText, "minutes", action, effectiveValues, fields);
  const kind = enumValue<TimeEntryKind>(kindText, TIME_ENTRY_KINDS, "kind", action, effectiveValues, fields);
  const typeText = text(effectiveValues, "type");
  const type = typeText === undefined || typeText === ""
    ? undefined
    : enumValue<TimeEntryType>(typeText, TIME_ENTRY_TYPES, "type", action, effectiveValues, fields);
  const rateText = text(effectiveValues, "rate");
  const rate = inheritsReplacement
    ? undefined
    : rateText === undefined || rateText === ""
      ? undefined
      : rateValue(rateText, action, effectiveValues, fields);
  // A restored engagement is for redisplay only and never counts as a
  // submitted replacement: once the fields are valid, an unresolved empty or
  // omitted engagement is refused before the store input is built, even when a
  // project could supply an engagement, so nothing is silently inferred.
  if (prepared.unresolvedEngagement) {
    throw refusal(
      action,
      effectiveValues,
      fields,
      "Choose another engagement before saving this entry.",
    );
  }
  const state: TimeEntryState = submit === "confirm" ? "confirmed" : "draft";
  const input: TimeEntryCreate = {
    ...readPlacement(effectiveValues),
    date,
    minutes,
    kind,
    description,
    state,
    source: "manual",
  };
  if (type !== undefined) (input as { type?: TimeEntryType }).type = type;
  if (rate !== undefined) (input as { rate?: number | null }).rate = rate;
  return { input, values: effectiveValues, fields };
}

/** One read timer start submission: its input and its session expectation. */
export interface TimerStartForm {
  readonly input: TimerStart;
  readonly expectedStart: string;
  readonly values: FormValues;
  readonly fields: readonly FieldSpec[];
}

/**
 * Read the submitted session identity a timer action carries. An empty string
 * expresses the expectation that no session is running; anything else must be a
 * canonical UTC timestamp, so a stale page can never act on a replacement.
 */
export function readTimerIdentity(form: FormValues, action: TimeAction): string {
  const values = readActionForm(action, form);
  const raw = text(values, "startedAt");
  if (raw === undefined) return "";
  if (raw === "") return "";
  try {
    return requireTimerTimestamp(raw, "startedAt");
  } catch {
    throw refusal(action, values, actionFields(action), "The timer session could not be read. Refresh the page.");
  }
}

/** The controls one timer action offers, for a corrected form. */
function actionFields(action: TimeAction): readonly FieldSpec[] {
  if (action === "timer-start") return TIMER_START_FIELDS;
  if (action === "timer-stop") return TIMER_STOP_FIELDS;
  return Object.freeze([spec("startedAt", "Session", { hidden: true })]);
}

/** Read the start form: placement, kind (default research) and note. */
export function readTimerStartForm(form: FormValues): TimerStartForm {
  const action = "timer-start";
  const values = readActionForm(action, form);
  const fields = TIMER_START_FIELDS;
  const expectedStart = readTimerIdentity(form, action);
  const input: TimerStart = { ...readPlacement(values) };
  const kindText = text(values, "kind");
  if (kindText !== undefined && kindText !== "") {
    (input as { kind?: TimeEntryKind }).kind = enumValue<TimeEntryKind>(
      kindText,
      TIME_ENTRY_KINDS,
      "Kind",
      action,
      values,
      fields,
    );
  }
  const note = text(values, "note");
  if (note !== undefined) (input as { note?: string }).note = note;
  return { input, expectedStart, values, fields };
}

/** One read stop submission: the optional description and canonical end. */
export interface TimerStopForm {
  readonly input: TimerStop;
  readonly expectedStart: string;
  readonly values: FormValues;
  readonly fields: readonly FieldSpec[];
}

/**
 * Read the stop form. An optional local `HH:mm` end is interpreted against the
 * server-local calendar day of the stored session start, and an explicit
 * `YYYY-MM-DD` end date selects another day for an overnight stop. With neither
 * an end time nor a date, the store's own clock supplies the end.
 */
export function readTimerStopForm(form: FormValues, sessionStart: string | null): TimerStopForm {
  const action = "timer-stop";
  const values = readActionForm(action, form);
  const fields = TIMER_STOP_FIELDS;
  const expectedStart = readTimerIdentity(form, action);
  const input: TimerStop = {};
  const description = text(values, "description");
  if (description !== undefined) (input as { description?: string }).description = description;
  const end = readEndControl(values, action, fields, sessionStart);
  if (end !== undefined) (input as { endedAt?: string }).endedAt = end.instant;
  return { input, expectedStart, values, fields };
}

/** One read entry-edit submission: the partial edit and its end correction. */
export interface EntryEditForm {
  readonly edit: TimeEntryEdit;
  /** The corrected canonical end, present only when the end control changed it. */
  readonly endedAt?: string;
  readonly values: FormValues;
  readonly fields: readonly FieldSpec[];
}

/**
 * The controls a corrected partial edit is shown with: only the controls the
 * submission itself carried, so an omitted editable field stays omitted on
 * retry instead of being re-submitted as its stored value, plus the entry's
 * hidden identity, which carries the authoritative id the matched path named
 * and never anything the form supplied.
 */
/**
 * The entry detail and end controls that mark a submission as an editor form
 * rather than a sparse state command: one of these beside a state names the
 * complete editor the person was shown.
 */
const EDITOR_SUBMISSION_CONTROLS = Object.freeze([
  "id",
  "date",
  "kind",
  "type",
  "description",
  "rate",
  "endDate",
  "endTime",
] as const);

function editFieldsFor(values: Record<string, string>, entry: TimeEntryView): readonly FieldSpec[] {
  return Object.freeze(
    ENTRY_EDIT_FIELDS.filter(
      (field) => field.name === "id" || supplied(values, field.name),
    ).map((field) => (field.name === "id" ? { ...field, value: entry.id } : field)),
  );
}

/**
 * Read the partial edit of one visible entry, giving every parsing refusal the
 * concrete destination of the visible entry the edit corrects. The parser keeps
 * its own values, field specifications and messages; only the destination it
 * reports is rebuilt here, because the pattern target `/time/time-N` is not a
 * route the matcher accepts and never came from submitted text.
 */
export function readEntryEditForm(
  form: FormValues,
  entry: TimeEntryView,
): EntryEditForm {
  try {
    return parseEntryEditForm(form, entry);
  } catch (error) {
    if (error instanceof FormError) {
      throw new FormError(
        error.message,
        error.values,
        error.fieldErrors,
        error.fields,
        `/time/${encodeURIComponent(entry.id)}`,
      );
    }
    throw error;
  }
}

/**
 * Read the partial edit of one visible entry. Only supplied editable fields
 * are built, so an omitted control keeps its stored value; a blank edit rate is
 * an explicit null and an omitted one is left out, exactly as the store
 * distinguishes them. A supplied local end is compared as a local calendar day
 * and `HH:mm` minute with the stored end's own local components, before any
 * conversion of a changed end to UTC, so an unchanged control keeps the stored
 * instant exactly as it is and permits an ordinary minutes edit.
 *
 * A changed local end is resolved before any minutes parsing, because that end
 * already determines the saved duration: `correctTimerEntryEnd` recomputes the
 * minutes from the session, so a submitted minutes control is not parsed in
 * that branch (it is merely kept in `values` for a corrected form). Only when
 * the end is omitted or unchanged does a supplied minutes control have to pass
 * `positiveInteger` and become the edit's minutes: a nonempty value always, and
 * an explicitly blank value when a saved draft is being confirmed through an
 * editor submission (one carrying an entry detail or end control beside its
 * state command), because an unavailable duration cannot confirm the stored
 * one. An omitted minutes control and a sparse state command keep their
 * partial-edit semantics, and Save draft never validates a blank minutes.
 *
 * A supplied nonempty `state` is validated first; a recognized submit action
 * (`confirm` or `draft`) then decides the final state, overriding it. Either
 * recognized action also counts as an edit by itself, and the mapping is
 * applied before the minutes decision and the empty-edit refusal so both use
 * the effective confirmation without duplicating the action precedence.
 */
function parseEntryEditForm(
  form: FormValues,
  entry: TimeEntryView,
): EntryEditForm {
  const action = "entry-edit";
  const values = readActionForm(action, form);
  const fields = editFieldsFor(values, entry);
  const edit: {
    date?: string;
    minutes?: number;
    kind?: TimeEntryKind;
    type?: TimeEntryType;
    description?: string;
    rate?: number | null;
    state?: TimeEntryState;
  } = {};
  const date = text(values, "date");
  if (date !== undefined) edit.date = date;
  // The displayed controls are compared with the stored end's own local
  // calendar day and minute, the precision they are shown with, before a
  // changed end is converted to a UTC instant. An unchanged control leaves the
  // stored instant exactly as it is, and an explicit overnight `endDate` still
  // names the day the session ended.
  const submittedEnd = readEndControl(values, action, fields, entry.startedAt ?? null);
  const unchanged =
    submittedEnd !== undefined &&
    entry.endedAt !== undefined &&
    localDayOf(entry.endedAt) === submittedEnd.day &&
    localTimeOf(entry.endedAt) === submittedEnd.time;
  const endedAt = submittedEnd === undefined || unchanged ? undefined : submittedEnd.instant;
  const kindText = text(values, "kind");
  if (kindText !== undefined) {
    edit.kind = enumValue<TimeEntryKind>(kindText, TIME_ENTRY_KINDS, "kind", action, values, fields);
  }
  const typeText = text(values, "type");
  if (typeText !== undefined) {
    edit.type = enumValue<TimeEntryType>(typeText, TIME_ENTRY_TYPES, "type", action, values, fields);
  }
  const description = text(values, "description");
  if (description !== undefined) edit.description = description;
  const rateText = text(values, "rate");
  if (rateText !== undefined) edit.rate = rateText === "" ? null : rateValue(rateText, action, values, fields);
  const stateText = text(values, "state");
  if (stateText !== undefined && stateText !== "") {
    edit.state = enumValue<TimeEntryState>(stateText, TIME_ENTRY_STATES, "state", action, values, fields);
  }
  // The submit action decides the entry's state after any supplied state has
  // been validated; any other action leaves that validated or omitted state
  // alone, and either recognized action is an edit by itself.
  const submitAction = text(values, "action");
  if (submitAction === "confirm") edit.state = "confirmed";
  else if (submitAction === "draft") edit.state = "draft";
  // A changed end determines the duration, so minutes are only read and
  // validated when no changed end does. With an omitted or unchanged end, a
  // supplied nonempty Minutes control must pass `positiveInteger`, and so must
  // an explicitly blank one when the saved draft is being confirmed through an
  // editor submission: the preview shows no duration to confirm. The missing
  // Minutes control and a sparse state command keep their partial-edit
  // semantics.
  if (endedAt === undefined) {
    const minutesText = text(values, "minutes");
    const editorSubmission = EDITOR_SUBMISSION_CONTROLS.some((name) => supplied(values, name));
    const confirmingDraft =
      entry.state === "draft" && edit.state === "confirmed" && editorSubmission;
    if (minutesText !== undefined && (minutesText !== "" || confirmingDraft)) {
      edit.minutes = positiveInteger(minutesText, "minutes", action, values, fields);
    }
  }
  if (Object.keys(edit).length === 0 && endedAt === undefined) {
    const message = "Supply at least one change to the entry.";
    throw refusal(action, values, fields, message);
  }
  return {
    edit: edit as TimeEntryEdit,
    ...(endedAt === undefined ? {} : { endedAt }),
    values,
    fields,
  };
}

/** One read end control: the local day and `HH:mm` it shows and its UTC instant. */
interface EndControl {
  readonly day: string;
  readonly time: string;
  readonly instant: string;
}

/**
 * Read the optional local end control: an `HH:mm` time against the given day
 * (the stored session's server-local day by default) and an optional explicit
 * `YYYY-MM-DD` day for an overnight change. Both empty means no end supplied.
 * The local components are returned beside the converted instant, so an editor
 * can compare the controls a person saw with the stored end's own local
 * calendar before a changed value is converted to UTC.
 */
function readEndControl(
  values: Record<string, string>,
  action: TimeAction,
  fields: readonly FieldSpec[],
  sessionStart: string | null,
): EndControl | undefined {
  const timeText = text(values, "endTime") ?? "";
  const dateText = text(values, "endDate") ?? "";
  if (timeText === "" && dateText === "") return undefined;
  if (timeText === "") {
    const message = "endTime is needed as well as endDate.";
    throw refusal(action, values, fields, message, errorsFor(message, values, fields));
  }
  const day = dateText !== "" ? dateText : sessionStart === null ? "" : localDayOf(sessionStart);
  if (day === "") {
    const message = "Choose the day the timer ended.";
    throw refusal(action, values, fields, message, errorsFor(message, values, fields));
  }
  const instant = localEndInstant(day, timeText);
  if (instant === null) {
    const message = "endTime must be a real HH:mm time on a real endDate.";
    throw refusal(action, values, fields, message, errorsFor(message, values, fields));
  }
  return { day, time: timeText, instant };
}

/**
 * The server-local calendar day of one instant, as `YYYY-MM-DD`, using the
 * runtime's own local calendar so a submitted local control is interpreted in
 * the same day the stored session started.
 */
export function localDayOf(instant: string): string {
  const date = new Date(instant);
  if (Number.isNaN(date.getTime())) return "";
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${date.getFullYear()}-${month}-${day}`;
}

/**
 * The server-local `HH:mm` minute of one instant, the precision a local time
 * control is displayed with, using the runtime's own local calendar so it is
 * read in the same day and zone the stored session was shown in.
 */
export function localTimeOf(instant: string): string {
  const date = new Date(instant);
  if (Number.isNaN(date.getTime())) return "";
  return `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`;
}

/**
 * Convert one local `HH:mm` control on a `YYYY-MM-DD` day into a canonical UTC
 * instant, validating the local components by round trip and refusing seconds
 * or a malformed day. Returns null for any value that is not a real local
 * minute, so the caller reports one correctable message.
 */
export function localEndInstant(day: string, hhmm: string): string | null {
  const dayMatch = /^(\d{4})-(\d{2})-(\d{2})$/.exec(day);
  const timeMatch = /^(\d{2}):(\d{2})$/.exec(hhmm);
  if (dayMatch === null || timeMatch === null) return null;
  const year = Number(dayMatch[1]);
  const month = Number(dayMatch[2]);
  const date = Number(dayMatch[3]);
  const hour = Number(timeMatch[1]);
  const minute = Number(timeMatch[2]);
  if (month < 1 || month > 12 || date < 1 || date > 31) return null;
  if (hour > 23 || minute > 59) return null;
  const local = new Date(year, month - 1, date, hour, minute, 0, 0);
  if (Number.isNaN(local.getTime())) return null;
  // The round trip refuses a day the calendar rolled over (for example
  // 2026-02-30) instead of silently reading a later day.
  if (
    local.getFullYear() !== year ||
    local.getMonth() !== month - 1 ||
    local.getDate() !== date ||
    local.getHours() !== hour ||
    local.getMinutes() !== minute
  ) {
    return null;
  }
  return local.toISOString();
}

/** One read invoice preview submission. */
export interface InvoicePreviewForm {
  readonly suffix: string;
  readonly from: string;
  readonly to: string;
  readonly values: FormValues;
  readonly fields: readonly FieldSpec[];
}

/** Read the invoice review period and literal suffix from the preview form. */
export function readInvoicePreviewForm(form: FormValues): InvoicePreviewForm {
  const action = "invoice-preview";
  const values = readActionForm(action, form);
  const fields = INVOICE_FIELDS;
  const suffix = text(values, "suffix") ?? "";
  const from = text(values, "from") ?? "";
  const to = text(values, "to") ?? "";
  return { suffix, from, to, values, fields };
}

/** One read stamp submission: the reviewed period, suffix, number and digest. */
export interface InvoiceMarkForm extends InvoicePreviewForm {
  readonly invoiceNumber: string;
  readonly digest: string;
}

/**
 * Read the stamp form. The four hidden identities are authoritative: the
 * period and suffix rebuild the preview, and the number and digest must equal
 * the rebuilt preview's own, so a stale or tampered review is refused before
 * any entry is stamped.
 */
export function readInvoiceMarkForm(form: FormValues): InvoiceMarkForm {
  const values = readActionForm("invoice-mark", form);
  const fields = INVOICE_MARK_FIELDS;
  const suffix = text(values, "suffix") ?? "";
  const from = text(values, "from") ?? "";
  const to = text(values, "to") ?? "";
  const invoiceNumber = text(values, "invoiceNumber") ?? "";
  const digest = text(values, "digest") ?? "";
  return { suffix, from, to, invoiceNumber, digest, values, fields };
}

/**
 * The submission the mark route requires when the reviewed preview no longer
 * matches the rebuilt one: the same form values and controls, with the shared
 * changed-selection message associated with the entry's own controls.
 */
export function markRefusal(form: InvoiceMarkForm, message: string): FormError {
  return new FormError(message, form.values, [], form.fields, targetOf("invoice-mark"));
}

/**
 * Project one reviewed preview, its literal suffix and the server-generated
 * digest into the five existing invoice-mark fields: the period and suffix that
 * rebuild the selection, the full number the review named and the digest of
 * that exact review. No allowlist, digest material or store guard changes, so a
 * caller can post these values to the fixed mark target unchanged.
 */
export function invoiceMarkFields(
  preview: InvoicePreview,
  suffix: string,
  digest: string,
): FormValues {
  return {
    suffix,
    from: preview.from,
    to: preview.to,
    invoiceNumber: preview.invoiceNumber,
    digest,
  };
}

/** The review stamp the store's own batch guard rebuilds against its draft. */
export function reviewedSelection(
  preview: InvoicePreview,
  suffix: string,
): InvoiceStampReview {
  return {
    suffix,
    from: preview.from,
    to: preview.to,
    memo: preview.memo,
  };
}

/**
 * The one unambiguous serialization a preview digest is taken over: the ordered
 * selection, the literal suffix, the full number, the inclusive period and the
 * exact memo text, in one fixed-order JSON array so no two different previews
 * serialize alike and no description or workspace text travels in a control.
 */
export function previewDigestMaterial(
  preview: InvoicePreview,
  suffix: string,
): readonly unknown[] {
  return Object.freeze([
    "time-invoice-preview/1",
    preview.from,
    preview.to,
    suffix,
    preview.invoiceNumber,
    preview.timeEntryIds,
    preview.memo,
  ]);
}
