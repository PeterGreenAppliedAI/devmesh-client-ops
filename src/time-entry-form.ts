/**
 * Reusable, server-rendered time-entry fragments backed by the existing
 * placement, form and calculation modules: placement controls, editable
 * fields, the amount card, timer session controls and compact review/edit
 * dialogs. The module registers no route and never changes the generic form
 * renderers; it is a set of typed inputs and pure renderers that a later page
 * composes into the manual entry, stopped-timer review and compact Time-page
 * dialogs.
 *
 * Every stored or submitted value is escaped exactly once, every control has an
 * instance-specific id so several dialogs can coexist on one page, and every
 * calculated output is unnamed, so nothing derived is ever submitted. The
 * browser preview mirrors `src/time-math.ts` but the guarded POST handlers
 * remain the only authority: a rate override belongs to the entry until the
 * person changes placement or resets it, and a saved entry's historical rate and
 * rounding rule are shown as they were stored.
 */
import { isEffectivelyArchived } from "./archive.ts";
import { actionLink, dataAttr, escapeHtml, link, renderFormSummary, richLink, type FieldError } from "./html.ts";
import { type RoundingRule } from "./model.ts";
import { resolvePlacement } from "./ops-placement.ts";
import type { Snapshot } from "./store.ts";
import { formatTimeHours, timeAmount } from "./time-math.ts";
import { placementOptions } from "./time-placement-options.ts";
import {
  localDayOf,
  localTimeOf,
  TIME_ACTION_TARGETS,
} from "./time-forms.ts";
import { timerKindLabel } from "./timer-bar.ts";
import { DEFAULT_TIMER_KIND } from "./timer.ts";
import {
  TIME_ENTRY_KINDS,
  TIME_ENTRY_STATES,
  TIME_ENTRY_TYPES,
  type TimeEntryKind,
  type TimeEntrySource,
  type TimeEntryState,
  type TimeEntryType,
  type TimeEntryView,
} from "./time-entries.ts";
import { type IconName, icon } from "./ui-icons.ts";

/** The four readable type labels, exhaustive over the closed set. */
export const TIME_ENTRY_TYPE_LABELS: Readonly<Record<TimeEntryType, string>> = Object.freeze({
  billable: "Billable",
  bd: "Business development",
  learning: "Learning",
  admin_time: "Admin time",
});

/** The readable rounding-rule wording, exhaustive over the closed set. */
export const ROUNDING_RULE_LABELS: Readonly<Record<RoundingRule, string>> = Object.freeze({
  none: "Exact minutes",
  quarter_hour: "Nearest quarter hour",
  half_hour: "Nearest half hour",
  whole_hour: "Nearest whole hour",
});

/** The readable source wording, exhaustive over the closed set. */
export const TIME_ENTRY_SOURCE_LABELS: Readonly<Record<TimeEntrySource, string>> = Object.freeze({
  manual: "Manual",
  timer: "Timer",
  assistant: "Assistant",
});

/** The fixed warning a stopped session over twelve active hours shows, verbatim. */
export const OVER_12_HOURS_WARNING = "Timer ran over 12 hours. Check the end time before confirming.";

/** The active-minute threshold above which the over-twelve-hour warning applies. */
const OVER_12_HOURS_MINUTES = 720;

/** The fallback rule when an engagement has none; the store uses the same. */
const DEFAULT_ROUNDING_RULE: RoundingRule = "quarter_hour";

/** What mode one editor renders: a new manual entry, a stopped timer or a review. */
export type TimeEditorMode = "manual" | "timer" | "review" | "dialog";

/** The editable values a person submitted, kept exactly for a corrected form. */
export type SavedValues = Readonly<Record<string, string>>;

/** The typed input every editor fragment accepts. */
export interface EditorInput {
  readonly snapshot: Snapshot;
  /** The single reference instant this render was built from. */
  readonly now: Date;
  /** The saved entry for a review, edit or locked fragment; absent for manual. */
  readonly entry?: TimeEntryView;
  /** Submitted values restored over the saved/defaults, keyed by control name. */
  readonly values?: SavedValues;
  /** Validation messages with their controls, in the form's own order. */
  readonly errors?: readonly FieldError[];
  /** The form summary message shown above the controls when refused. */
  readonly summary?: string;
  /** A unique instance prefix keeping ids, labels and popover targets distinct. */
  readonly prefix: string;
  /** True when a stopped-timer draft carries the authoritative over-12 flag. */
  readonly over12Hours?: boolean;
  /** True to present a stopped-timer review as an in-page `:target` fragment. */
  readonly fragment?: boolean;
  /** Which compact dialog to draw: a draft review or a confirmed-entry edit. */
  readonly variant?: "review" | "entry";
}

/** The authoritative chain a placement resolved to. */
interface ResolvedPlacement {
  readonly clientId: string;
  readonly engagementId: string;
  readonly projectId?: string;
}

/** The supplied nonempty placement selectors of one submitted form. */
function submittedPlacement(values: SavedValues): {
  readonly clientId?: string;
  readonly engagementId?: string;
  readonly projectId?: string;
} {
  const placement: { clientId?: string; engagementId?: string; projectId?: string } = {};
  for (const name of ["clientId", "engagementId", "projectId"] as const) {
    const value = values[name];
    if (value !== undefined && value !== "") placement[name] = value;
  }
  return placement;
}

/**
 * Resolve one initial placement, preferring a valid selection and allowing
 * the sole-visible-engagement inference when the selector names a client
 * alone. A refusal is simply "not resolved", so the fragment renders an
 * explanatory prerequisite instead of guessing a chain.
 */
export function resolvePlacementOrNull(
  snapshot: Snapshot,
  clientId: string,
  engagementId: string,
  projectId: string,
): ResolvedPlacement | null {
  if (clientId === "" && engagementId === "" && projectId === "") return null;
  if (engagementId === "" && projectId === "" && clientId !== "") {
    const choices = snapshot.engagements.filter(
      (engagement) =>
        engagement.clientId === clientId && !isEffectivelyArchived(snapshot, engagement),
    );
    if (choices.length !== 1) return null;
  }
  try {
    return resolvePlacement(snapshot, {
      ...(clientId === "" ? {} : { clientId }),
      ...(engagementId === "" ? {} : { engagementId }),
      ...(projectId === "" ? {} : { projectId }),
    });
  } catch {
    return null;
  }
}

/** The rendered element id of one control, unique per instance prefix. */
function controlId(prefix: string, name: string): string {
  return `${prefix}-${name}`;
}

/** The aria attributes and inline error message for one submitted field. */
function controlErrors(
  prefix: string,
  name: string,
  errors: readonly FieldError[],
): { readonly attrs: string; readonly message: string; readonly id: string } {
  const matched = errors.filter((error) => error.field === name);
  const id = `${controlId(prefix, name)}-error`;
  if (matched.length === 0) return { attrs: "", message: "", id };
  const text = matched.map((error) => escapeHtml(error.display ?? error.message)).join(" ");
  return {
    attrs: `${dataAttr("aria-invalid", "true")} aria-describedby="${escapeHtml(id)}"`,
    message: `<p class="te-field-error" id="${escapeHtml(id)}" data-field-error="${escapeHtml(name)}">${text}</p>`,
    id,
  };
}

/** One labelled field wrapper: a real label-for, the control and any error slot. */
function labelled(
  prefix: string,
  name: string,
  label: string,
  control: string,
  errors: readonly FieldError[],
  cls = "te-field",
  optional = false,
): string {
  const { attrs, message } = controlErrors(prefix, name, errors);
  const optionalTag = optional && !label.includes("(optional)")
    ? ` <span class="te-optional">(optional)</span>`
    : "";
  const labelledControl = control.replace(`name="${escapeHtml(name)}"`, `name="${escapeHtml(name)}"${attrs}`);
  return (
    `<div class="${escapeHtml(cls)}">` +
    `<label class="te-label" for="${escapeHtml(controlId(prefix, name))}">${escapeHtml(label)}${optionalTag}</label>` +
    `<div class="te-control">${labelledControl}${message}</div>` +
    `</div>`
  );
}

/** The hidden control carrying one server-chosen identity. */
function hiddenField(name: string, value: string): string {
  return `<input type="hidden" name="${escapeHtml(name)}" value="${escapeHtml(value)}">`;
}

/** The options of one enum-shaped select, exhaustive and escaped. */
function enumOptions<T extends string>(
  values: readonly T[],
  labelOf: (value: T) => string,
  selected: string,
): string {
  return values
    .map(
      (value) =>
        `<option value="${escapeHtml(value)}"${value === selected ? " selected" : ""}>${escapeHtml(labelOf(value))}</option>`,
    )
    .join("");
}

/** One saved or submitted value restored over its default. */
function valueOf(values: SavedValues, name: string, fallback: string): string {
  const value = values[name];
  return value === undefined ? fallback : value;
}

/** The validation summary above the controls, shown only when there is one. */
function renderSummary(input: EditorInput): string {
  const errors = input.errors ?? [];
  if (input.summary === undefined && errors.length === 0) return "";
  return renderFormSummary(input.summary ?? "", errors, []);
}

/**
 * The placement controls: a client, an engagement and a project selector, each
 * option carrying its stored parent id and pricing, plus the explanatory
 * prerequisite when placement is unavailable or an engagement choice is
 * required. The resolved selection is supplied explicitly, so the rendered form
 * shows what the resolver decided and the fixed client script can keep the
 * inference honest on later changes.
 */
interface UnavailableChoice {
  readonly id: string;
  readonly name: string;
}

/** A visible submitted project whose stored engagement is not the submitted one. */
interface PlacementConflict {
  readonly projectId: string;
  readonly message: string;
}

/** The unavailable submitted choices retained beside the visible ones. */
interface UnavailableChoices {
  readonly engagement?: UnavailableChoice;
  readonly project?: UnavailableChoice;
  readonly conflict?: PlacementConflict;
}

/** The reason and remedy an incompatible visible project reports, verbatim. */
function incompatibleProjectMessage(
  project: { readonly label: string },
  owner: { readonly label: string },
  engagement: { readonly label: string },
): string {
  return `${project.label} belongs to ${owner.label}, not ${engagement.label}. Choose another project or select Engagement only.`;
}

/** The reason and remedy an unavailable submitted project reports, verbatim. */
function unavailableProjectMessage(unavailable: UnavailableChoice): string {
  return `${unavailable.name} is unavailable. Choose another project or select Engagement only.`;
}

/** The reason and remedy an unavailable submitted engagement reports, verbatim. */
function unavailableEngagementMessage(unavailable: UnavailableChoice): string {
  return `${unavailable.name} is unavailable. Choose another engagement.`;
}

/**
 * One retained unavailable choice: a selected, enabled option carrying its
 * original value, an escaped `data-unavailable` marker and its escaped stored
 * name. Pricing and parent metadata stay exclusive to the visible options, so
 * the fixed script never counts the retained choice as a compatible one.
 */
function unavailableChoiceOption(unavailable: UnavailableChoice): string {
  return `<option value="${escapeHtml(unavailable.id)}"${dataAttr("data-unavailable", "true")}${dataAttr("data-name", unavailable.name)} selected>${escapeHtml(unavailable.name)} (unavailable)</option>`;
}

/**
 * The placement markup shared by the exported renderer and the manual
 * correction: an unavailable submitted engagement or project is a selected,
 * enabled option carrying its original value and an escaped
 * `data-unavailable` marker, beside the ordinary empty choice. A submitted
 * project that is visible but belongs to another engagement keeps its ordinary
 * option and gains an escaped `data-conflict` explanation, and stays enabled
 * and visible despite the engagement filter so the browser still submits it
 * until the person corrects the placement. The reason and remedy reach the
 * summary and the matching control association through `input.errors`, which
 * the manual correction prepares once for every renderer it calls.
 */
function renderPlacementMarkup(
  input: EditorInput,
  selection: {
    readonly clientId: string;
    readonly engagementId: string;
    readonly projectId: string;
  },
  unavailable: UnavailableChoices | undefined,
): string {
  const options = placementOptions(input.snapshot);
  const errors = input.errors ?? [];
  const prefix = input.prefix;
  const conflict = unavailable?.conflict;
  const clientOptions = [
    `<option value=""${selection.clientId === "" ? " selected" : ""}>Choose a client</option>`,
    ...options.clients.map(
      (client) =>
        `<option value="${escapeHtml(client.id)}"${dataAttr("data-name", client.label)}${client.id === selection.clientId ? " selected" : ""}>${escapeHtml(client.label)}</option>`,
    ),
  ].join("");
  const retainedEngagement =
    unavailable?.engagement === undefined ? "" : unavailableChoiceOption(unavailable.engagement);
  const engagementOptions = [
    `<option value=""${selection.engagementId === "" ? " selected" : ""}>${selection.clientId === "" ? "Choose a client first" : "Client only"}</option>`,
    retainedEngagement,
    ...options.engagements.map((engagement) => {
      const disabled = selection.clientId !== "" && engagement.clientId !== selection.clientId;
      const rate = engagement.hourlyRate === null ? "" : String(engagement.hourlyRate);
      return (
        `<option value="${escapeHtml(engagement.id)}"${dataAttr("data-client", engagement.clientId)}${dataAttr("data-name", engagement.label)}${dataAttr("data-rate", rate)}${dataAttr("data-rule", engagement.roundingRule)}${engagement.id === selection.engagementId ? " selected" : ""}${disabled ? " disabled hidden" : ""}>${escapeHtml(engagement.label)}</option>`
      );
    }),
  ].join("");
  const retainedProject =
    unavailable?.project === undefined ? "" : unavailableChoiceOption(unavailable.project);
  const projectOptions = [
    `<option value=""${selection.projectId === "" ? " selected" : ""}>Engagement only</option>`,
    retainedProject,
    ...options.projects.map((project) => {
      // A manual correction whose engagement is unavailable offers the visible
      // projects of the submitted client as immediate replacements, so the
      // replacement project needs no separate failed submission. Every other
      // placement, including the timer renderer, keeps the engagement filter,
      // except the one conflicting project the person submitted, which stays
      // enabled and visible with its explanation until they correct it.
      const conflicted = conflict !== undefined && conflict.projectId === project.id;
      const disabled =
        conflicted
          ? false
          : unavailable?.engagement !== undefined
            ? selection.clientId !== "" && project.clientId !== selection.clientId
            : selection.engagementId !== "" && project.engagementId !== selection.engagementId;
      const conflictAttr = conflicted ? dataAttr("data-conflict", conflict.message) : "";
      return (
        `<option value="${escapeHtml(project.id)}"${dataAttr("data-engagement", project.engagementId)}${dataAttr("data-client", project.clientId)}${dataAttr("data-name", project.label)}${conflictAttr}${project.id === selection.projectId ? " selected" : ""}${disabled ? " disabled hidden" : ""}>${escapeHtml(project.label)}</option>`
      );
    }),
  ].join("");
  const clientControl =
    `<select id="${escapeHtml(controlId(prefix, "clientId"))}" name="clientId" data-placement-select="client">${clientOptions}</select>`;
  const engagementControl =
    `<select id="${escapeHtml(controlId(prefix, "engagementId"))}" name="engagementId" data-placement-select="engagement">${engagementOptions}</select>`;
  const projectControl =
    `<select id="${escapeHtml(controlId(prefix, "projectId"))}" name="projectId" data-placement-select="project">${projectOptions}</select>`;
  const chosenClient = options.clients.find((client) => client.id === selection.clientId);
  const visibleEngagements = options.engagements.filter((engagement) => engagement.clientId === selection.clientId);
  let prerequisite = "";
  if (selection.clientId !== "") {
    if (visibleEngagements.length === 0) {
      prerequisite = `Add an engagement for ${chosenClient?.name ?? selection.clientId} before logging this time.`;
    } else if (visibleEngagements.length > 1 && selection.engagementId === "") {
      prerequisite = `Choose an engagement for ${chosenClient?.name ?? selection.clientId}.`;
    }
  }
  return (
    `<div class="te-placement">` +
    labelled(prefix, "clientId", "Client", clientControl, errors, "te-field te-wide") +
    labelled(prefix, "engagementId", "Engagement", engagementControl, errors, "te-field te-placement-field", true) +
    labelled(prefix, "projectId", "Project", projectControl, errors, "te-field te-placement-field", true) +
    `<p class="te-prerequisite" data-placement-prerequisite${prerequisite === "" ? " hidden" : ""}>${escapeHtml(prerequisite)}</p>` +
    `</div>`
  );
}

export function renderPlacementControls(
  input: EditorInput,
  selection: {
    readonly clientId: string;
    readonly engagementId: string;
    readonly projectId: string;
  },
): string {
  return renderPlacementMarkup(input, selection, undefined);
}

/**
 * The editable field controls: local date, positive whole minutes, kind, type,
 * a single-line invoice description and — for a review edit or compact dialog —
 * the overridable hourly rate. Kinds are the five stored values with their
 * readable wording; types are the four readable labels.
 */
export function renderEditableFields(input: EditorInput, mode: TimeEditorMode, rateDefault = ""): string {
  const prefix = input.prefix;
  const errors = input.errors ?? [];
  const values = input.values ?? {};
  const entry = input.entry;
  const savedDate = entry === undefined ? localDayOf(input.now.toISOString()) : entry.date;
  const savedKind: TimeEntryKind = entry === undefined ? DEFAULT_TIMER_KIND : entry.kind;
  const savedType: TimeEntryType = entry === undefined ? "billable" : entry.type;
  const savedMinutes = entry === undefined ? "" : String(entry.minutes);
  const savedDescription = entry === undefined ? "" : entry.description;
  const date = valueOf(values, "date", savedDate);
  const minutes = valueOf(values, "minutes", savedMinutes);
  const kind = valueOf(values, "kind", savedKind);
  const type = valueOf(values, "type", savedType);
  const description = valueOf(values, "description", savedDescription);
  const dateControl =
    `<input id="${escapeHtml(controlId(prefix, "date"))}" type="date" name="date" value="${escapeHtml(date)}" required data-field="date">`;
  const minutesControl =
    `<input id="${escapeHtml(controlId(prefix, "minutes"))}" type="number" name="minutes" value="${escapeHtml(minutes)}" min="1" step="1" inputmode="numeric" required data-field="minutes">`;
  const kindControl =
    `<select id="${escapeHtml(controlId(prefix, "kind"))}" name="kind" required data-field="kind">${enumOptions(TIME_ENTRY_KINDS, timerKindLabel, kind)}</select>`;
  const typeControl =
    `<select id="${escapeHtml(controlId(prefix, "type"))}" name="type" data-field="type">${enumOptions(TIME_ENTRY_TYPES, (value) => TIME_ENTRY_TYPE_LABELS[value], type)}</select>`;
  const descriptionControl =
    `<input id="${escapeHtml(controlId(prefix, "description"))}" type="text" name="description" value="${escapeHtml(description)}" placeholder="Describe the work in one line" data-field="description">`;
  const parts = [
    labelled(prefix, "date", "Date", dateControl, errors),
    labelled(prefix, "minutes", "Minutes", minutesControl, errors),
    labelled(prefix, "kind", "Kind", kindControl, errors),
    labelled(prefix, "type", "Type", typeControl, errors),
    labelled(prefix, "description", "Invoice description", descriptionControl, errors, "te-field te-wide"),
  ];
  if (mode === "review" || mode === "dialog") {
    parts.push(renderRateField(input, rateDefault));
  }
  return `<div class="te-fields">${parts.join("")}</div>`;
}

/**
 * The hourly-rate field used by a saved-entry edit and a compact dialog: a
 * nonnegative dollar amount with cent precision, the copy of the saved rate and
 * the reset control beside it.
 */
function renderRateField(input: EditorInput, rateDefault: string): string {
  const prefix = input.prefix;
  const errors = input.errors ?? [];
  const values = input.values ?? {};
  const rate = valueOf(values, "rate", rateDefault);
  const error = controlErrors(prefix, "rate", errors);
  const control =
    `<input id="${escapeHtml(controlId(prefix, "rate"))}" type="number" name="rate" value="${escapeHtml(rate)}" min="0" step="0.01" inputmode="decimal" data-field="rate" data-rate-input${error.attrs}>`;
  return (
    `<div class="te-field te-rate">` +
    `<label class="te-label" for="${escapeHtml(controlId(prefix, "rate"))}">Hourly rate ($)</label>` +
    `<div class="te-control">${control}` +
    `<button type="button" class="te-reset" data-rate-reset aria-label="Reset rate to the saved rate">Reset</button></div>` +
    `${error.message}` +
    `<p class="te-hint" data-rate-hint>Rate is the saved rate for this entry. Changes here apply only to this entry.</p>` +
    `</div>`
  );
}

/**
 * The amount card: actual worked minutes, calculated hours, the readable
 * rounding rule, the engagement link, the rate multiplication, the hourly-rate
 * control and the dollar amount. Every calculated output is unnamed, so nothing
 * derived is submitted. A zero rate shows a monetary zero; an unset rate shows
 * a visibly distinct unpriced state rather than a stale amount.
 */
export function renderAmountCard(
  input: EditorInput,
  mode: "manual" | "timer",
  scope: {
    readonly minutes: number | null;
    readonly rule: RoundingRule;
    readonly rate: number | null;
    readonly engagementId?: string;
    readonly engagementName?: string;
  },
  rateDefault = "",
  commit = "",
): string {
  const prefix = input.prefix;
  const ruleLabel = ROUNDING_RULE_LABELS[scope.rule] ?? scope.rule;
  const minutes = scope.minutes;
  const hours = minutes === null ? null : formatTimeHours(minutes, scope.rule);
  const amount = minutes === null || scope.rate === null ? null : timeAmount(minutes, scope.rule, scope.rate);
  const unpriced = scope.rate === null;
  const separator = `<span aria-hidden="true"> · </span>`;
  const engagementLink =
    scope.engagementId === undefined
      ? ""
      : `${separator}${link(`/engagements/${encodeURIComponent(scope.engagementId)}`, scope.engagementName ?? scope.engagementId, "ui-link")}`;
  // The manual card keeps a dedicated, editor-local slot for the optional
  // engagement separator and link, so the fixed script can create, update or
  // remove one anchor inside it from the same compatible option that drives
  // pricing. An unresolved placement hides the slot without any destination;
  // the timer card keeps its server-rendered scope line unchanged.
  const engagement =
    mode === "timer"
      ? engagementLink
      : `<span data-preview-engagement${scope.engagementId === undefined ? " hidden" : ""}>${scope.engagementId === undefined ? separator : engagementLink}</span>`;
  const amountText = minutes === null
    ? "—"
    : unpriced
      ? "No rate set"
      : `$${(amount ?? 0).toFixed(2)}`;
  const multiplier = minutes === null || hours === null
    ? "—"
    : unpriced
      ? "No hourly rate"
      : `${hours} h × $${String(scope.rate)}`;
  const savedPricingHint = "Rate copied from the engagement. Changes here apply only to this entry.";
  const error = controlErrors(prefix, "rate", input.errors ?? []);
  const rate = valueOf(input.values ?? {}, "rate", rateDefault);
  const rateControl =
    `<input id="${escapeHtml(controlId(prefix, "rate"))}" type="number" name="rate" value="${escapeHtml(rate)}" min="0" step="0.01" inputmode="decimal" data-field="rate" data-rate-input${error.attrs}>`;
  return (
    `<aside class="te-estimate panel" aria-label="Entry amount">` +
    `<div class="te-pane-title"><h2>${icon("memo")}<span>Entry amount</span></h2></div>` +
    `<div class="te-calc">` +
    `<div class="te-conversion">` +
    `<div><span>Actual time</span><b data-preview-minutes>${escapeHtml(minutes === null ? "—" : `${minutes} min`)}</b></div>` +
    icon("arrow") +
    `<div><span>Rounded</span><b data-preview-hours>${escapeHtml(hours === null ? "—" : `${hours} h`)}</b></div>` +
    `</div>` +
    `<p class="te-hint"><span data-preview-rule>${escapeHtml(ruleLabel)}</span>${engagement}</p>` +
    `<label class="te-label" for="${escapeHtml(controlId(prefix, "rate"))}">Hourly rate ($)${mode === "manual" ? ` <span class="te-optional">(optional)</span>` : ""}</label>` +
    `<div class="te-control">${rateControl}` +
    `<button type="button" class="te-reset" data-rate-reset aria-label="${escapeHtml(mode === "manual" ? "Reset rate to the engagement rate" : "Reset rate to the saved rate")}">Reset</button></div>` +
    `${error.message}` +
    `<p class="te-hint" data-pricing-hint>${escapeHtml(savedPricingHint)}</p>` +
    `</div>` +
    `<div class="te-amount">` +
    `<span data-preview-multiplier>${escapeHtml(multiplier)}</span>` +
    `<strong data-preview-amount data-state="${unpriced ? "unpriced" : "priced"}">${escapeHtml(amountText)}</strong>` +
    `</div>` +
    commit +
    `</aside>`
  );
}

/** The readable scope line of a saved entry: its client, source and chain. */
function savedScopeLine(input: EditorInput): string {
  const entry = input.entry;
  if (entry === undefined) return "";
  const client = input.snapshot.clients.find((candidate) => candidate.id === entry.clientId);
  const engagement = input.snapshot.engagements.find((candidate) => candidate.id === entry.engagementId);
  const project = entry.projectId === undefined
    ? undefined
    : input.snapshot.projects.find((candidate) => candidate.id === entry.projectId);
  const chain = [engagement?.name, project?.name].filter((part): part is string => part !== undefined);
  const source = TIME_ENTRY_SOURCE_LABELS[entry.source] ?? entry.source;
  return (
    `<p class="te-scope" data-saved-scope>` +
    `<span data-saved-client>${escapeHtml(client === undefined ? entry.clientId : client.name)}</span>` +
    ` <span aria-hidden="true">·</span> <span data-saved-source>${escapeHtml(source)}</span>` +
    (chain.length === 0
      ? ""
      : ` <span aria-hidden="true">·</span> <span data-saved-chain>${escapeHtml(chain.join(" · "))}</span>`) +
    `</p>`
  );
}

/** A readable local time for correction guidance, such as `9:00 AM`. */
function formatTimeLabel(hhmm: string): string {
  const match = /^(\d{2}):(\d{2})$/.exec(hhmm);
  if (match === null) return hhmm;
  const hour24 = Number(match[1]);
  const suffix = hour24 < 12 ? "AM" : "PM";
  const hour12 = hour24 % 12 === 0 ? 12 : hour24 % 12;
  return `${hour12}:${match[2]} ${suffix}`;
}

/**
 * The timer session controls for a stopped-timer draft: the saved start shown
 * read-only and an editable end (`endDate` and `endTime`) initialized from the
 * saved end with `localDayOf` and `localTimeOf`, bounded between the start and
 * the earlier of the saved end and the reference instant, with correction
 * guidance and the exact over-twelve-hour warning. Pause-aware recalculation
 * and final bounds stay with `correctTimerEntryEnd` on the server: the browser
 * only previews an uninterrupted estimate.
 */
export function renderTimerSessionControls(input: EditorInput, entry: TimeEntryView): string {
  const prefix = input.prefix;
  const errors = input.errors ?? [];
  const values = input.values ?? {};
  const reference = input.now.toISOString();
  const startedAt = entry.startedAt ?? reference;
  const savedEnd = entry.endedAt ?? reference;
  const startInstant = new Date(startedAt);
  const startOffsetMs = startInstant.getSeconds() * 1000 + startInstant.getMilliseconds();
  const startDay = localDayOf(startedAt);
  const startTime = localTimeOf(startedAt);
  const savedEndDay = localDayOf(savedEnd);
  const savedEndTime = localTimeOf(savedEnd);
  const limitInstant = Date.parse(savedEnd) <= Date.parse(reference) ? savedEnd : reference;
  const limitDay = localDayOf(limitInstant);
  const limitTime = localTimeOf(limitInstant);
  const dateValue = valueOf(values, "endDate", savedEndDay);
  const timeValue = valueOf(values, "endTime", savedEndTime);
  const over = input.over12Hours === true || entry.minutes > OVER_12_HOURS_MINUTES;
  const dateControl =
    `<input id="${escapeHtml(controlId(prefix, "endDate"))}" type="date" name="endDate" value="${escapeHtml(dateValue)}" data-end-date>`;
  const timeControl =
    `<input id="${escapeHtml(controlId(prefix, "endTime"))}" type="time" name="endTime" value="${escapeHtml(timeValue)}" min="${escapeHtml(startDay === limitDay ? startTime : "00:00")}" max="${escapeHtml(limitDay === savedEndDay ? savedEndTime : "23:59")}" data-end-time>`;
  const startControl =
    `<input id="${escapeHtml(controlId(prefix, "startTime"))}" type="time" value="${escapeHtml(startTime)}" readonly aria-readonly="true" data-start-time>`;
  const warning =
    `<p class="te-callout te-warn" data-timer-warning${over ? "" : " hidden"} role="status">${icon("alert")}<span data-timer-warning-text>${escapeHtml(OVER_12_HOURS_WARNING)}</span></p>`;
  const note =
    `<p class="te-hint" data-correction-note hidden>Correcting the end time recalculates the minutes from an uninterrupted session; pauses still apply when the entry is saved.</p>`;
  return (
    `<div class="te-session" data-timer-session${dataAttr("data-start-offset-ms", String(startOffsetMs))}${dataAttr("data-start-date", startDay)}${dataAttr("data-stored-end-date", savedEndDay)}${dataAttr("data-stored-end-time", savedEndTime)}${dataAttr("data-limit-date", limitDay)}${dataAttr("data-limit-time", limitTime)}>` +
    `<div class="te-fields te-session-fields">` +
    labelled(prefix, "startTime", "Start time", startControl, errors) +
    labelled(prefix, "endTime", "End time", timeControl, errors) +
    labelled(prefix, "endDate", "End date", dateControl, errors) +
    `</div>` +
    `<p class="te-hint" data-move-hint>You can move the end time back as far as ${escapeHtml(formatTimeLabel(startTime))}.</p>` +
    note +
    warning +
    `</div>`
  );
}

/** The target of one saved-entry edit, built from the committed id alone. */
function entryEditTarget(id: string): string {
  return `/time/${encodeURIComponent(id)}`;
}

/** The single-entry clear-invoice action target, from the committed id alone. */
function clearInvoiceTarget(id: string): string {
  return `/time/${encodeURIComponent(id)}/clear-invoice`;
}

/** The save-state selector for an existing entry: Draft or Confirmed. */
function stateSelection(input: EditorInput): string {
  const entry = input.entry!;
  const errors = input.errors ?? [];
  const selected = valueOf(input.values ?? {}, "state", entry.state);
  const control =
    `<select id="${escapeHtml(controlId(input.prefix, "state"))}" name="state" data-field="state">${enumOptions(TIME_ENTRY_STATES, (value: TimeEntryState) => (value === "confirmed" ? "Confirmed" : "Draft"), selected)}</select>`;
  return labelled(input.prefix, "state", "State", control, errors, "te-field te-wide");
}

/** The parsed whole-minute value, or null when blank or invalid. */
function parsedMinutesText(text: string): number | null {
  if (!/^[1-9][0-9]*$/.test(text)) return null;
  const value = Number(text);
  return Number.isSafeInteger(value) ? value : null;
}

/** The effective rate number from a text input value, or null when unset. */
function parsedRateText(text: string): number | null {
  if (text === "" || !/^[0-9]+(\.[0-9]{1,2})?$/.test(text)) return null;
  const value = Number(text);
  return Number.isFinite(value) ? value : null;
}

/** The amount readout shared by the review dialog and edit form. */
function amountReadout(minutes: number | null, rule: RoundingRule, rate: number | null): string {
  const hours = minutes === null ? null : formatTimeHours(minutes, rule);
  const amount = minutes === null || rate === null ? null : timeAmount(minutes, rule, rate);
  const amountText = minutes === null
    ? "—"
    : rate === null
      ? "No rate set"
      : `$${(amount ?? 0).toFixed(2)}`;
  return (
    `<div class="te-readout">` +
    `<span>Rounded hours</span><b data-preview-hours>${escapeHtml(hours === null ? "—" : `${hours} h`)}</b>` +
    `<span>Amount</span><b data-preview-amount data-state="${rate === null ? "unpriced" : "priced"}">${escapeHtml(amountText)}</b>` +
    `</div>`
  );
}

/**
 * The manual editor fragment: placement, editable fields and the two-column
 * amount card, posting to `/new/time-entry` with `action=draft` or
 * `action=confirm`. A valid submitted placement is restored; a refused
 * submission's messages are associated with their controls by the instance
 * prefix.
 */
export function renderManualEditor(input: EditorInput): string {
  const prefix = input.prefix;
  const errors = input.errors ?? [];
  const values = input.values ?? {};
  const options = placementOptions(input.snapshot);
  const submitted = submittedPlacement(values);
  // A submitted placement is resolved together first, so a project or an
  // engagement alone supplies its stored parents and the editor's initial
  // client default is never applied to an unresolved submitted chain.
  const suppliedClient = submitted.clientId ?? "";
  const requestedEngagement = submitted.engagementId ?? "";
  const requestedProject = submitted.projectId ?? "";
  // A changed client with an empty engagement needs an explicit replacement:
  // the previous visible engagement belongs to another client, so neither a
  // sole match nor a project may supply the new client's engagement.
  const previousCorrectionId = values["correctionEngagementId"] ?? "";
  const previousCorrectionOption = previousCorrectionId === ""
    ? undefined
    : options.engagements.find((engagement) => engagement.id === previousCorrectionId);
  const explicitReplacementRequired =
    input.values !== undefined &&
    suppliedClient !== "" &&
    requestedEngagement === "" &&
    previousCorrectionOption !== undefined &&
    previousCorrectionOption.clientId !== suppliedClient;
  const resolved = explicitReplacementRequired
    ? null
    : resolvePlacementOrNull(
        input.snapshot,
        suppliedClient,
        requestedEngagement,
        requestedProject,
      );
  // A fresh manual editor keeps its first-client default; a correction keeps
  // the submitted placement as it stands, so empty selectors stay empty and
  // an unchanged retry is refused instead of defaulting to other work.
  const freshClient = input.values === undefined ? options.clients[0]?.id ?? "" : "";
  const clientId = resolved?.clientId ?? (suppliedClient === "" ? freshClient : suppliedClient);
  const engagementId = resolved?.engagementId ?? requestedEngagement;
  const projectId = resolved?.projectId ?? requestedProject;
  // A submitted engagement or project absent from the visible placement
  // choices is retained as a distinct unavailable choice, so its id survives
  // serialization until the person explicitly chooses a compatible replacement
  // (or, for a project, Engagement only). The two retentions stay independent.
  const unavailableEngagement =
    requestedEngagement !== "" && !options.engagements.some((engagement) => engagement.id === requestedEngagement)
      ? {
          id: requestedEngagement,
          name: input.snapshot.engagements.find((engagement) => engagement.id === requestedEngagement)?.name ?? requestedEngagement,
        }
      : undefined;
  const unavailableProject = requestedProject !== "" && !options.projects.some((project) => project.id === requestedProject)
    ? {
        id: requestedProject,
        name: input.snapshot.projects.find((project) => project.id === requestedProject)?.name ?? requestedProject,
      }
    : undefined;
  // A submitted engagement and project that are both visible but belong to
  // different chains stay exactly as submitted and gain one specific Project
  // explanation. The conflict is independent of the two unavailable
  // retentions above: a submitted record that is not visible is handled by its
  // own retained choice alone.
  const submittedEngagementOption = requestedEngagement === ""
    ? undefined
    : options.engagements.find((engagement) => engagement.id === requestedEngagement);
  const submittedProjectOption = requestedProject === ""
    ? undefined
    : options.projects.find((project) => project.id === requestedProject);
  const owningEngagement = submittedProjectOption === undefined
    ? undefined
    : options.engagements.find((engagement) => engagement.id === submittedProjectOption.engagementId);
  const placementConflict =
    submittedEngagementOption !== undefined &&
    submittedProjectOption !== undefined &&
    owningEngagement !== undefined &&
    submittedProjectOption.engagementId !== submittedEngagementOption.id
      ? {
          projectId: submittedProjectOption.id,
          message: incompatibleProjectMessage(
            submittedProjectOption,
            owningEngagement,
            submittedEngagementOption,
          ),
        }
      : undefined;
  // One prepared error collection supplies both the summary above the editor
  // and every inline association: each retained unavailable choice and the
  // placed conflict append their own reason and remedy to the original
  // refusal's errors, so a person reading the summary learns the same required
  // correction the control repeats.
  const retainedErrors: FieldError[] = [
    ...errors,
    ...(unavailableEngagement === undefined
      ? []
      : [{ field: "engagementId", message: unavailableEngagementMessage(unavailableEngagement) }]),
    ...(unavailableProject === undefined
      ? []
      : [{ field: "projectId", message: unavailableProjectMessage(unavailableProject) }]),
    ...(placementConflict === undefined
      ? []
      : [{ field: "projectId", message: placementConflict.message }]),
  ];
  const prepared: EditorInput = retainedErrors.length === errors.length
    ? input
    : { ...input, errors: retainedErrors };
  const chosenEngagement = options.engagements.find((engagement) => engagement.id === engagementId);
  const rule: RoundingRule = chosenEngagement?.roundingRule ?? DEFAULT_ROUNDING_RULE;
  const defaultRate =
    chosenEngagement === undefined || chosenEngagement.hourlyRate === null
      ? ""
      : String(chosenEngagement.hourlyRate);
  const submittedRate = values["rate"];
  const effectiveRate = submittedRate === undefined || submittedRate === ""
    ? parsedRateText(defaultRate)
    : parsedRateText(submittedRate);
  const minutes = parsedMinutesText(valueOf(values, "minutes", ""));
  // The correction context: a correction carries the identity of the
  // engagement its editor was rendered for, including a resolved parent or a
  // conflicting selection, and carries the copied amount only when the person's
  // rate still represents that engagement's stored hourly rate. The comparison
  // is numeric and falls back to the stored billing terms and the retained
  // correction amount once the engagement has become unavailable, so an old
  // copied amount is never mistaken for an explicit override.
  const renderedEngagementId = input.values === undefined ? "" : engagementId;
  const correctionIdentity = renderedEngagementId === "" ? previousCorrectionId : renderedEngagementId;
  const renderedEngagementRecord =
    renderedEngagementId === ""
      ? undefined
      : options.engagements.find((engagement) => engagement.id === renderedEngagementId) ??
        input.snapshot.engagements.find((engagement) => engagement.id === renderedEngagementId);
  const storedHourlyRate =
    renderedEngagementRecord === undefined ? null : renderedEngagementRecord.hourlyRate ?? null;
  const displayedRate =
    submittedRate === undefined || submittedRate === ""
      ? parsedRateText(defaultRate)
      : parsedRateText(submittedRate);
  const retainedInherited = values["correctionInheritedRate"] ?? "";
  let inheritedRate = "";
  if (renderedEngagementId !== "" && displayedRate !== null) {
    if (storedHourlyRate !== null && displayedRate === storedHourlyRate) {
      inheritedRate = String(storedHourlyRate);
    } else if (retainedInherited !== "" && parsedRateText(retainedInherited) === displayedRate) {
      inheritedRate = retainedInherited;
    }
  } else if (renderedEngagementId === "" && retainedInherited !== "") {
    inheritedRate = retainedInherited;
  }
  const correctionFields =
    correctionIdentity === ""
      ? ""
      : hiddenField("correctionEngagementId", correctionIdentity) +
        (inheritedRate === "" ? "" : hiddenField("correctionInheritedRate", inheritedRate));
  const placement = renderPlacementMarkup(
    prepared,
    { clientId, engagementId, projectId },
    {
      ...(unavailableEngagement === undefined ? {} : { engagement: unavailableEngagement }),
      ...(unavailableProject === undefined ? {} : { project: unavailableProject }),
      ...(placementConflict === undefined ? {} : { conflict: placementConflict }),
    },
  );
  const editable = renderEditableFields(prepared, "manual");
  const commit =
    `<div class="te-commit">` +
    `<button type="submit" name="action" value="confirm" class="action-primary">${icon("check")}<span>Confirm entry</span></button>` +
    `<button type="submit" name="action" value="draft" class="action-secondary"><span>Save draft</span></button>` +
    `<p class="te-hint">Drafts stay out of invoice totals.</p>` +
    `</div>`;
  const card = renderAmountCard(
    prepared,
    "manual",
    {
      minutes,
      rule,
      rate: effectiveRate,
      ...(chosenEngagement === undefined ? {} : { engagementId, engagementName: chosenEngagement.label }),
    },
    defaultRate,
    commit,
  );
  return (
    `<form method="post" action="${escapeHtml(TIME_ACTION_TARGETS["new-entry"])}" class="te-editor te-editor-manual" data-form data-time-editor data-mode="manual"${dataAttr("data-instance", prefix)}${dataAttr("data-rule", rule)}${dataAttr("data-default-rate", defaultRate)} novalidate>` +
    (unavailableEngagement === undefined ? "" : hiddenField("pendingEngagementId", unavailableEngagement.id)) +
    correctionFields +
    renderSummary(prepared) +
    `<div class="te-ledger">` +
    `<section class="te-panel">` +
    `<div class="te-pane-title"><h2>${icon("edit")}<span>Manual entry</span></h2></div>` +
    placement +
    editable +
    `</section>` +
    card +
    `</div>` +
    `</form>`
  );
}

/**
 * The saved placement of one committed entry, shown as disabled selectors so
 * the approved review displays the stored client, engagement and project while
 * the entry-edit allowlist keeps placement unchangeable: disabled controls are
 * never submitted and carry no `name`.
 */
function renderSavedPlacement(input: EditorInput, entry: TimeEntryView): string {
  const options = placementOptions(input.snapshot);
  const prefix = input.prefix;
  const client = options.clients.find((candidate) => candidate.id === entry.clientId);
  const engagement = options.engagements.find((candidate) => candidate.id === entry.engagementId);
  const project =
    entry.projectId === undefined
      ? undefined
      : options.projects.find((candidate) => candidate.id === entry.projectId);
  const select = (key: string, field: string, label: string, value: string, cls: string): string =>
    `<div class="${cls}">` +
    `<label class="te-label" for="${escapeHtml(controlId(prefix, field))}">${escapeHtml(label)}</label>` +
    `<div class="te-control"><select id="${escapeHtml(controlId(prefix, field))}" disabled aria-disabled="true" data-saved-placement="${escapeHtml(key)}">` +
    `<option selected>${escapeHtml(value)}</option></select></div></div>`;
  return (
    `<div class="te-placement" data-saved-scope>` +
    select("client", "clientId", "Client", client?.label ?? entry.clientId, "te-field te-wide") +
    select("engagement", "engagementId", "Engagement (optional)", engagement?.label ?? entry.engagementId, "te-field te-placement-field") +
    select("project", "projectId", "Project (optional)", project?.label ?? entry.projectId ?? "Engagement only", "te-field te-placement-field") +
    `</div>`
  );
}

/**
 * The stopped-timer draft editor: the saved start, the bounded editable end,
 * correction guidance and the over-twelve-hour warning, then the saved scope
 * and pricing, editable fields and the amount card. Both Save draft and Confirm
 * entry post to `/time/{id}` with the submitted state; the server's
 * `readEntryEditForm` reads `state` and `correctTimerEntryEnd` stays the final
 * bound.
 */
export function renderTimerDraftEditor(input: EditorInput): string {
  const entry = input.entry;
  if (entry === undefined) return "";
  const prefix = input.prefix;
  const errors = input.errors ?? [];
  const values = input.values ?? {};
  const options = placementOptions(input.snapshot);
  const engagement = options.engagements.find((candidate) => candidate.id === entry.engagementId);
  const rule: RoundingRule = entry.roundingRule;
  const defaultRate = entry.rate === null ? "" : String(entry.rate);
  const submittedRate = values["rate"];
  const effectiveRate = submittedRate === undefined
    ? entry.rate
    : parsedRateText(submittedRate);
  const minutes = parsedMinutesText(valueOf(values, "minutes", String(entry.minutes))) ?? entry.minutes;
  const session = renderTimerSessionControls(input, entry);
  const placement = renderSavedPlacement(input, entry);
  const editable = renderEditableFields(input, "timer");
  const commit =
    `<div class="te-commit">` +
    `<button type="submit" name="state" value="confirmed" class="action-primary">${icon("check")}<span>Confirm entry</span></button>` +
    `<button type="submit" name="state" value="draft" class="action-secondary"><span>Save draft</span></button>` +
    `<p class="te-hint">Drafts stay out of invoice totals.</p>` +
    `</div>`;
  const card = renderAmountCard(
    input,
    "timer",
    {
      minutes,
      rule,
      rate: effectiveRate,
      ...(engagement === undefined ? {} : { engagementId: engagement.id, engagementName: engagement.label }),
    },
    defaultRate,
    commit,
  );
  return (
    `<form method="post" action="${escapeHtml(entryEditTarget(entry.id))}" class="te-editor te-editor-timer" data-form data-time-editor data-mode="timer"${dataAttr("data-instance", prefix)}${dataAttr("data-rule", rule)}${dataAttr("data-default-rate", defaultRate)} novalidate>` +
    hiddenField("id", entry.id) +
    renderSummary(input) +
    `<div class="te-ledger">` +
    `<section class="te-panel">` +
    `<div class="te-pane-title"><h2>${icon("stopwatch")}<span>Timer stopped</span></h2><span class="badge badge-warning" data-state-badge>${escapeHtml(entry.state === "confirmed" ? "Confirmed" : "Draft")}</span></div>` +
    session +
    placement +
    editable +
    `</section>` +
    card +
    `</div>` +
    `</form>`
  );
}

/**
 * The saved-entry edit form: editable date, minutes, kind, type, description
 * and rate, then a save-state selector and Save changes, posting to
 * `/time/{id}`. A non-submitting Cancel control abandons the edit without
 * writing; the saved scope and source are shown as text.
 */
export function renderReviewEditForm(input: EditorInput): string {
  const entry = input.entry;
  if (entry === undefined) return "";
  const prefix = input.prefix;
  const values = input.values ?? {};
  const defaultRate = entry.rate === null ? "" : String(entry.rate);
  const minutes = parsedMinutesText(valueOf(values, "minutes", String(entry.minutes))) ?? entry.minutes;
  const rateText = valueOf(values, "rate", defaultRate);
  const effectiveRate = parsedRateText(rateText);
  const editable = renderEditableFields(input, "review", defaultRate);
  return (
    `<form method="post" action="${escapeHtml(entryEditTarget(entry.id))}" class="te-editor te-editor-review" data-form data-time-editor data-mode="review"${dataAttr("data-instance", prefix)}${dataAttr("data-rule", entry.roundingRule)}${dataAttr("data-default-rate", defaultRate)} novalidate>` +
    hiddenField("id", entry.id) +
    renderSummary(input) +
    savedScopeLine(input) +
    editable +
    amountReadout(minutes, entry.roundingRule, effectiveRate) +
    stateSelection(input) +
    `<div class="te-commit">` +
    `<button type="submit" class="action-primary">${icon("check")}<span>Save changes</span></button>` +
    actionLink("action-secondary ui-link", "/time", "Cancel") +
    `</div>` +
    `</form>`
  );
}

/**
 * The compact review dialog for one saved draft: its client, source, editable
 * date, minutes, kind, type, description, rate and rounded hours, with Save
 * draft and Confirm entry actions. It carries its own unique popover target and
 * heading id so several dialogs coexist on one page.
 */
export function renderReviewDialog(input: EditorInput): string {
  const entry = input.entry;
  if (entry === undefined) return "";
  const prefix = input.prefix;
  const values = input.values ?? {};
  const fragment = input.fragment === true;
  const variant = input.variant ?? "review";
  const dialogId = fragment ? entry.id : `te-review-${prefix}`;
  const titleId = `${prefix}-review-title`;
  const defaultRate = entry.rate === null ? "" : String(entry.rate);
  const minutes = parsedMinutesText(valueOf(values, "minutes", String(entry.minutes))) ?? entry.minutes;
  const effectiveRate = parsedRateText(valueOf(values, "rate", defaultRate));
  const editable = renderEditableFields(input, "dialog", defaultRate);
  const timerControls = entry.source === "timer" && entry.startedAt !== undefined
    ? renderTimerSessionControls(input, entry)
    : "";
  const title = variant === "entry" ? "Edit time entry" : "Review draft";
  const closeControl = fragment
    ? richLink("#drafts", "te-xbtn ui-link", icon("close"), `${dataAttr("aria-label", "Close")}${dataAttr("data-fragment-close", entry.id)}`)
    : `<button type="button" class="te-xbtn" popovertarget="${escapeHtml(dialogId)}" aria-label="Close">${icon("close")}</button>`;
  const actions = variant === "entry"
    ? stateSelection(input) +
      `<div class="te-commit te-pop-commit">` +
      `<button type="submit" class="action-primary">${icon("check")}<span>Save changes</span></button>` +
      (fragment
        ? actionLink("action-secondary ui-link", "#drafts", "Cancel")
        : `<button type="button" class="action-secondary" popovertarget="${escapeHtml(dialogId)}">Cancel</button>`) +
      `</div>`
    : `<div class="te-commit te-pop-commit">` +
      `<button type="submit" name="state" value="draft" class="action-secondary"><span>Save draft</span></button>` +
      `<button type="submit" name="state" value="confirmed" class="action-primary">${icon("check")}<span>Confirm entry</span></button>` +
      `</div>`;
  const wrapper = fragment
    ? `class="te-dialog te-fragment"${dataAttr("data-fragment", entry.id)}`
    : `class="te-dialog" popover="auto"`;
  return (
    `<section id="${escapeHtml(dialogId)}" ${wrapper} aria-labelledby="${escapeHtml(titleId)}" data-time-editor data-mode="review"${dataAttr("data-dialog", prefix)}${dataAttr("data-instance", prefix)}${dataAttr("data-rule", entry.roundingRule)}${dataAttr("data-default-rate", defaultRate)}>` +
    `<div class="te-pane-title"><h2 id="${escapeHtml(titleId)}">${icon(variant === "entry" ? "edit" : "draft")}<span>${escapeHtml(title)}</span></h2>` +
    `${closeControl}</div>` +
    `<div class="te-pop-body">` +
    renderSummary(input) +
    savedScopeLine(input) +
    `<form method="post" action="${escapeHtml(entryEditTarget(entry.id))}" class="te-editor-pop" data-form novalidate>` +
    hiddenField("id", entry.id) +
    timerControls +
    editable +
    amountReadout(minutes, entry.roundingRule, effectiveRate) +
    actions +
    `</form>` +
    `</div>` +
    `</section>`
  );
}

/**
 * The locked-entry dialog: the escaped invoice number and only the
 * single-entry POST to `/time/{id}/clear-invoice`, with its own unique popover
 * target and heading id. No editable control is offered.
 */
export function renderLockedEntry(input: EditorInput): string {
  const entry = input.entry;
  if (entry === undefined) return "";
  const prefix = input.prefix;
  const dialogId = `te-locked-${prefix}`;
  const titleId = `${prefix}-locked-title`;
  return (
    `<section id="${escapeHtml(dialogId)}" class="te-dialog te-locked" popover="auto" aria-labelledby="${escapeHtml(titleId)}"${dataAttr("data-dialog", prefix)}${dataAttr("data-instance", prefix)}>` +
    `<div class="te-pane-title"><h2 id="${escapeHtml(titleId)}">${icon("alert")}<span>Entry locked on invoice</span></h2>` +
    `<button type="button" class="te-xbtn" popovertarget="${escapeHtml(dialogId)}" aria-label="Close">${icon("close")}</button></div>` +
    `<div class="te-pop-body">` +
    renderSummary(input) +
    savedScopeLine(input) +
    `<p class="te-hint">This entry is on invoice <strong data-invoice-number>${escapeHtml(entry.invoiceNumber)}</strong> and cannot be edited. Clear the invoice number to reopen it.</p>` +
    `<form method="post" action="${escapeHtml(clearInvoiceTarget(entry.id))}" class="te-locked-form" data-form>` +
    hiddenField("id", entry.id) +
    `<div class="te-commit te-pop-commit">` +
    `<button type="submit" class="action-danger">${icon("close")}<span>Clear invoice</span></button>` +
    `</div>` +
    `</form>` +
    `</div>` +
    `</section>`
  );
}

/** The closed set of icons an editor draws; each name is a fixed trusted glyph. */
export const EDITOR_ICONS: readonly IconName[] = Object.freeze([
  "memo",
  "arrow",
  "check",
  "close",
  "alert",
  "stopwatch",
  "edit",
  "draft",
]);

/** The format helper for billed hours, re-exported so a test can compare it. */
export const editorFormatHours = formatTimeHours;

/** The calculation helper for an amount, re-exported so a test can compare it. */
export const editorAmount = timeAmount;

/** The readable type label, re-exported for the dialog and page vocabulary. */
export function timeTypeLabel(type: TimeEntryType): string {
  return TIME_ENTRY_TYPE_LABELS[type];
}
