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
import { type RoundingRule, type ValidationDiagnostic } from "./model.ts";
import { resolvePlacement } from "./ops-placement.ts";
import type { Snapshot } from "./store.ts";
import { formatTimeHours, timeAmount } from "./time-math.ts";
import {
  MAX_HOURLY_RATE,
  minuteIntervals,
  rateIntervals,
  type LimitInterval,
  type RateLimits,
} from "./time-limits.ts";
import { placementOptions } from "./time-placement-options.ts";
import {
  keepsRecordedHistoricalRate,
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
/** The rounding prompt shown while no compatible engagement is selected. */
const PENDING_RULE_LABEL = "Choose an engagement to see its rounding rule.";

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
  /**
   * The structured refusal the route caught for this correction, when it
   * carries one. A tagged placement failure is reconciled with the
   * snapshot-derived correction of the same diagnostic identity and control,
   * never by comparing its sentence.
   */
  readonly diagnostic?: ValidationDiagnostic;
  /** A unique instance prefix keeping ids, labels and popover targets distinct. */
  readonly prefix: string;
  /** True when a stopped-timer draft carries the authoritative over-12 flag. */
  readonly over12Hours?: boolean;
  /** True to present a stopped-timer review as an in-page `:target` fragment. */
  readonly fragment?: boolean;
  /** Which compact dialog to draw: a draft review or a confirmed-entry edit. */
  readonly variant?: "review" | "entry";
}

/**
 * The private snapshot shape the store supplies: the public snapshot plus the
 * frozen, id-keyed over-twelve-hour decision for each stopped timer draft. The
 * renderer reads only that boolean, never pause evidence or the saved end.
 */
type ReviewSnapshot = Snapshot & {
  readonly timerReviewById?: Readonly<Record<string, boolean>>;
};

/** The authoritative chain a placement resolved to. */
interface ResolvedPlacement {
  readonly clientId: string;
  readonly engagementId: string;
  readonly projectId?: string;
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
    message:
      `<div data-field-errors="${escapeHtml(name)}">` +
      `<p class="te-field-error" id="${escapeHtml(id)}" data-field-error="${escapeHtml(name)}" data-error-for="${escapeHtml(controlId(prefix, name))}">${text}</p></div>`,
    id,
  };
}

/**
 * One labelled field wrapper: a real label-for, the control, any error slot and
 * optional trailing field content. Inline field content may name the element it
 * renders as the control's ordinary accessible description; a submitted field
 * error keeps its exclusive association and the content stays an unassociated
 * helper.
 */
function labelled(
  prefix: string,
  name: string,
  label: string,
  control: string,
  errors: readonly FieldError[],
  cls = "te-field",
  optional = false,
  content?: { readonly id: string; readonly html: string },
): string {
  const { attrs, message } = controlErrors(prefix, name, errors);
  const optionalTag = optional && !label.includes("(optional)")
    ? ` <span class="te-optional">(optional)</span>`
    : "";
  const describedBy = content === undefined || attrs !== ""
    ? ""
    : dataAttr("aria-describedby", content.id);
  const labelledControl = control.replace(`name="${escapeHtml(name)}"`, `name="${escapeHtml(name)}"${attrs}${describedBy}`);
  return (
    `<div class="${escapeHtml(cls)}">` +
    `<label class="te-label" for="${escapeHtml(controlId(prefix, name))}">${escapeHtml(label)}${optionalTag}</label>` +
    `<div class="te-control">${labelledControl}${message}</div>` +
    (content === undefined ? "" : content.html) +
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
  /** The displayed instruction this retained option explains. */
  readonly reason?: string;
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

/** One snapshot-derived placement correction with the identity of the refusal it explains. */
interface DerivedCorrection extends FieldError {
  readonly identity: string;
}

/** The placement control one diagnostic names, when it names one. */
function placementFieldOf(diagnostic: ValidationDiagnostic | undefined): string | undefined {
  if (diagnostic === undefined) return undefined;
  if (diagnostic.kind === "missing_record") {
    if (diagnostic.family === "client") return "clientId";
    if (diagnostic.family === "engagement") return "engagementId";
    if (diagnostic.family === "project") return "projectId";
    return undefined;
  }
  if (diagnostic.kind === "placement") {
    const selector = diagnostic.selector;
    return selector === "clientId" || selector === "engagementId" || selector === "projectId"
      ? selector
      : undefined;
  }
  return undefined;
}

/** The missing-record identity of one submitted selector's own value. */
function missingIdentityFor(field: string, values: SavedValues): string | undefined {
  const family =
    field === "clientId"
      ? "client"
      : field === "engagementId"
        ? "engagement"
        : field === "projectId"
          ? "project"
          : undefined;
  const submitted = values[field] ?? "";
  return family === undefined || submitted === "" ? undefined : `missing:${family}:${submitted}`;
}

/** The structured identity of one placement refusal, shared by parser and store diagnostics. */
function placementIdentity(diagnostic: ValidationDiagnostic | undefined): string | undefined {
  if (diagnostic === undefined) return undefined;
  if (diagnostic.kind === "missing_record") return `missing:${diagnostic.family}:${diagnostic.id}`;
  if (diagnostic.kind === "placement") {
    const selector = diagnostic.selector ?? "";
    if (diagnostic.reason === "conflicting_parents" || diagnostic.reason === "link_mismatch") {
      return `conflict:${selector}:${diagnostic.id ?? ""}`;
    }
    if (diagnostic.reason === "missing_placement") return "missing_placement";
    return `blank:${selector}`;
  }
  return undefined;
}

/** The reason and remedy an incompatible visible project reports, verbatim. */
function incompatibleProjectMessage(
  project: { readonly label: string },
  owner: { readonly label: string },
  engagement: { readonly label: string },
): string {
  return `${project.label} belongs to ${owner.label}, not ${engagement.label}. Choose another project or select Unassigned.`;
}

/** The reason and remedy an unavailable submitted project reports, verbatim. */
function unavailableProjectMessage(unavailable: UnavailableChoice): string {
  return `${unavailable.name} is unavailable. Choose another project or select Unassigned.`;
}

/** The reason and remedy an unavailable submitted engagement reports, verbatim. */
function unavailableEngagementMessage(unavailable: UnavailableChoice): string {
  return `${unavailable.name} is unavailable. Choose another engagement.`;
}

/** The reason and remedy an unavailable submitted client reports, verbatim. */
function unavailableClientMessage(name: string): string {
  return `${name} is unavailable. Choose another client.`;
}

/** The reason and remedy a visible engagement belonging to another client reports. */
function foreignEngagementMessage(
  engagement: { readonly label: string },
  owner: { readonly label: string },
  client: { readonly label: string },
): string {
  return `${engagement.label} belongs to ${owner.label}, not ${client.label}. Choose an engagement for ${client.label}.`;
}

/**
 * One retained unavailable choice: a selected, enabled option carrying its
 * original value, an escaped `data-unavailable` marker and its escaped stored
 * name. Pricing and parent metadata stay exclusive to the visible options, so
 * the fixed script never counts the retained choice as a compatible one.
 */
function unavailableChoiceOption(unavailable: UnavailableChoice): string {
  return `<option value="${escapeHtml(unavailable.id)}"${dataAttr("data-unavailable", "true")}${dataAttr("data-name", unavailable.name)}${unavailable.reason === undefined ? "" : dataAttr("data-reason", unavailable.reason)} selected>${escapeHtml(unavailable.name)} (unavailable)</option>`;
}

/**
 * The placement markup shared by the exported timer renderer and the manual
 * editor. On the timer path a submitted project that belongs to another
 * engagement keeps its ordinary option with an escaped `data-conflict`
 * explanation and stays enabled until the person corrects the placement. The
 * distinct manual path marks Client and Engagement required, keeps Project
 * optional, offers every visible replacement enabled in stored order for
 * scriptless independent changes, and keeps an escaped unavailable project and
 * a visible conflicting project selected and enabled.
 */
function renderPlacementMarkup(
  input: EditorInput,
  selection: {
    readonly clientId: string;
    readonly engagementId: string;
    readonly projectId: string;
  },
  unavailable: UnavailableChoices | undefined,
  marks = false,
  manual = false,
  timerStartCorrection = false,
): string {
  const options = placementOptions(input.snapshot);
  const errors = input.errors ?? [];
  const prefix = input.prefix;
  if (manual) {
    const conflict = unavailable?.conflict;
    const clientIndex = new Map(options.clients.map((client, index) => [client.id, index]));
    const clientOptions = [
      `<option value=""${selection.clientId === "" ? " selected" : ""}>Choose a client</option>`,
      ...options.clients.map(
        (client) =>
          `<option value="${escapeHtml(client.id)}"${dataAttr("data-name", client.label)} class="te-opt-c${clientIndex.get(client.id)}${client.id === selection.clientId ? ` te-sel-c${clientIndex.get(client.id)}` : ""}"${client.id === selection.clientId ? " selected data-submitted" : ""}>${escapeHtml(client.label)}</option>`,
      ),
    ].join("");
    const engagementOptions = [
      `<option value=""${selection.engagementId === "" ? " selected" : ""}>Choose an engagement</option>`,
      ...options.engagements.map((engagement, index) => {
        const rate = engagement.applicableRate === null ? "" : String(engagement.applicableRate);
        return `<option value="${escapeHtml(engagement.id)}" class="te-opt-e${index}${engagement.id === selection.engagementId ? ` te-sel-e${index}` : ""}"${dataAttr("data-client", engagement.clientId)}${dataAttr("data-name", engagement.label)}${dataAttr("data-rate", rate)}${dataAttr("data-rate-source-kind", engagement.rateSource ?? "")}${dataAttr("data-rate-source-label", engagement.rateSourceLabel ?? "")}${dataAttr("data-rule", engagement.roundingRule)}${engagement.id === selection.engagementId ? " selected data-submitted" : ""}>${escapeHtml(engagement.label)}</option>`;
      }),
    ].join("");
    const retainedProject =
      unavailable?.project === undefined ? "" : unavailableChoiceOption(unavailable.project);
    const projectOptions = [
      `<option value=""${selection.projectId === "" ? " selected" : ""}>Unassigned</option>`,
      retainedProject,
      ...options.projects.map((project, index) => {
        const conflicted = conflict !== undefined && conflict.projectId === project.id;
        const conflictAttr = conflicted ? dataAttr("data-conflict", conflict.message) : "";
        const projectClass = conflicted
          ? ""
          : ` class="te-opt-p${index}${project.id === selection.projectId ? ` te-sel-p${index}` : ""}"`;
        const submitted = project.id === selection.projectId ? " selected data-submitted" : "";
        return `<option value="${escapeHtml(project.id)}"${projectClass}${dataAttr("data-engagement", project.engagementId)}${dataAttr("data-client", project.clientId)}${dataAttr("data-name", project.label)}${conflictAttr}${submitted}>${escapeHtml(project.label)}</option>`;
      }),
    ].join("");
    const clientControl =
      `<select id="${escapeHtml(controlId(prefix, "clientId"))}" name="clientId" data-placement-select="client" required>${clientOptions}</select>`;
    const engagementControl =
      `<select id="${escapeHtml(controlId(prefix, "engagementId"))}" name="engagementId" data-placement-select="engagement" required>${engagementOptions}</select>`;
    const projectControl =
      `<select id="${escapeHtml(controlId(prefix, "projectId"))}" name="projectId" data-placement-select="project">${projectOptions}</select>`;
    const needsChoice = selection.engagementId === "";
    const prerequisiteSpans = options.clients.map((client) => {
      const clientEngagements = options.engagements.filter((engagement) => engagement.clientId === client.id);
      const active = client.id === selection.clientId && needsChoice;
      const setupLink = link(
        `/clients/${encodeURIComponent(client.id)}/engagements/new`,
        "Add engagement",
        "ui-link",
      );
      const body = clientEngagements.length === 0
        ? `Add an engagement for ${escapeHtml(client.label)} before logging this time. ${setupLink}`
        : `Choose an engagement for <strong>${escapeHtml(client.label)}.</strong>`;
      return `<span class="te-pre te-pre-c${clientIndex.get(client.id)}" data-prereq-for="${escapeHtml(client.id)}"${active ? "" : " hidden"}>${body}</span>`;
    });
    const emptyPrereq = `<span class="te-pre te-pre-empty" data-prereq-empty${selection.clientId === "" ? "" : " hidden"}>Choose a client to set the placement.</span>`;
    const guidanceId = `${controlId(prefix, "engagementId")}-guidance`;
    const guidance = `<p class="te-prerequisite" id="${escapeHtml(guidanceId)}" data-placement-prerequisite>${emptyPrereq}${prerequisiteSpans.join("")}</p>`;
    return (
      `<div class="te-placement" data-placement-group>` +
      labelled(prefix, "clientId", "Client (required)", clientControl, errors, "te-field te-wide") +
      labelled(prefix, "engagementId", "Engagement (required)", engagementControl, errors, "te-field te-placement-field", false, {
        id: guidanceId,
        html: guidance,
      }) +
      labelled(prefix, "projectId", "Project", projectControl, errors, "te-field te-placement-field", true) +
      `</div>`
    );
  }
  const conflict = unavailable?.conflict;
  const chosenClient = options.clients.find((client) => client.id === selection.clientId);
  const visibleEngagements =
    chosenClient === undefined
      ? []
      : options.engagements.filter((engagement) => engagement.clientId === chosenClient.id);
  const requiresEngagement = timerStartCorrection && chosenClient !== undefined && visibleEngagements.length > 1;
  let engagementSelection = selection.engagementId;
  if (timerStartCorrection && engagementSelection !== "") {
    const compatible = visibleEngagements.some((engagement) => engagement.id === engagementSelection);
    if (!compatible) engagementSelection = "";
  }
  let projectSelection = selection.projectId;
  if (timerStartCorrection && projectSelection !== "") {
    const compatibleEngagement = visibleEngagements.find((engagement) => engagement.id === engagementSelection);
    const projectCompatible =
      compatibleEngagement !== undefined &&
      options.projects.some(
        (project) => project.id === projectSelection && project.engagementId === compatibleEngagement.id,
      );
    if (!projectCompatible) projectSelection = "";
  }
  const clientIndex = new Map(options.clients.map((client, index) => [client.id, index]));
  const clientOptions = [
    `<option value=""${selection.clientId === "" ? " selected" : ""}>Choose a client</option>`,
    ...options.clients.map(
      (client) =>
        `<option value="${escapeHtml(client.id)}"${dataAttr("data-name", client.label)}${marks ? ` class="te-opt-c${clientIndex.get(client.id)}${client.id === selection.clientId ? ` te-sel-c${clientIndex.get(client.id)}` : ""}"` : ""}${client.id === selection.clientId ? " selected" : ""}>${escapeHtml(client.label)}</option>`,
    ),
  ].join("");
  const retainedEngagement =
    unavailable?.engagement === undefined ? "" : unavailableChoiceOption(unavailable.engagement);
  const emptyEngagementPrompt = requiresEngagement
    ? "Choose an engagement"
    : selection.clientId === ""
      ? "Choose a client first"
      : "Client only";
  const engagementOptions = [
    `<option value=""${engagementSelection === "" ? " selected" : ""}>${emptyEngagementPrompt}</option>`,
    retainedEngagement,
    ...options.engagements.map((engagement, index) => {
      const disabled = selection.clientId !== "" && engagement.clientId !== selection.clientId;
      const rate = engagement.applicableRate === null ? "" : String(engagement.applicableRate);
      const marksAttr = marks ? ` class="te-opt-e${index}${engagement.id === engagementSelection ? ` te-sel-e${index}` : ""}"` : "";
      return (
        `<option value="${escapeHtml(engagement.id)}"${marksAttr}${dataAttr("data-client", engagement.clientId)}${dataAttr("data-name", engagement.label)}${dataAttr("data-rate", rate)}${dataAttr("data-rate-source-kind", engagement.rateSource ?? "")}${dataAttr("data-rule", engagement.roundingRule)}${engagement.id === engagementSelection ? " selected" : ""}${disabled ? " disabled hidden" : ""}>${escapeHtml(engagement.label)}</option>`
      );
    }),
  ].join("");
  const retainedProject =
    unavailable?.project === undefined ? "" : unavailableChoiceOption(unavailable.project);
  const projectOptions = [
    `<option value=""${projectSelection === "" ? " selected" : ""}>Engagement only</option>`,
    retainedProject,
    ...options.projects.map((project) => {
      const conflicted = conflict !== undefined && conflict.projectId === project.id;
      const disabled =
        conflicted
          ? false
          : engagementSelection !== "" && project.engagementId !== engagementSelection;
      const conflictAttr = conflicted ? dataAttr("data-conflict", conflict.message) : "";
      return (
        `<option value="${escapeHtml(project.id)}"${dataAttr("data-engagement", project.engagementId)}${dataAttr("data-client", project.clientId)}${dataAttr("data-name", project.label)}${conflictAttr}${project.id === projectSelection ? " selected" : ""}${disabled ? " disabled hidden" : ""}>${escapeHtml(project.label)}</option>`
      );
    }),
  ].join("");
  const clientControl =
    `<select id="${escapeHtml(controlId(prefix, "clientId"))}" name="clientId" data-placement-select="client">${clientOptions}</select>`;
  const engagementControl =
    `<select id="${escapeHtml(controlId(prefix, "engagementId"))}" name="engagementId" data-placement-select="engagement"${requiresEngagement ? " required" : ""}>${engagementOptions}</select>`;
  const projectControl =
    `<select id="${escapeHtml(controlId(prefix, "projectId"))}" name="projectId" data-placement-select="project">${projectOptions}</select>`;
  let prerequisite = "";
  if (selection.clientId !== "") {
    if (chosenClient === undefined) {
      prerequisite = "Choose an available client.";
    } else if (visibleEngagements.length === 0) {
      prerequisite = `Add an engagement for ${chosenClient.label} before logging this time.`;
    } else if (visibleEngagements.length > 1 && engagementSelection === "") {
      prerequisite = `Choose an engagement for ${chosenClient.label}.`;
    }
  }
  const timerEngagement = visibleEngagements.find((engagement) => engagement.id === engagementSelection);
  const engagementLabel = requiresEngagement ? "Engagement (required)" : "Engagement";
  return (
    `<div class="te-placement">` +
    labelled(prefix, "clientId", "Client", clientControl, errors, "te-field te-wide") +
    labelled(prefix, "engagementId", engagementLabel, engagementControl, errors, "te-field te-placement-field", !requiresEngagement) +
    labelled(prefix, "projectId", "Project", projectControl, errors, "te-field te-placement-field", true) +
    `<p class="te-prerequisite" data-placement-prerequisite${prerequisite === "" ? " hidden" : ""}>${escapeHtml(prerequisite)}</p>` +
    timerRateInset(timerEngagement, prerequisite) +
    `</div>`
  );
}

/**
 * The read-only timer rate explanation: the resolved source and price of the
 * compatible selected engagement, `No rate set` for a compatible unpriced one,
 * or plain placement guidance when the selection is unresolved and no
 * prerequisite already explains it. Unnamed and never submitted; the store
 * still resolves the price at stop or replacement.
 */
function timerRateInset(
  engagement: { readonly applicableRate: number | null; readonly rateSource: "engagement" | "client" | null } | undefined,
  prerequisite: string,
): string {
  let kind = "";
  let price = "";
  let tail = "";
  if (engagement === undefined) {
    kind = prerequisite === "" ? "Choose an engagement to see its rate." : "";
  } else if (engagement.applicableRate === null || engagement.rateSource === null) {
    kind = "No rate set";
  } else {
    kind = engagement.rateSource === "client" ? "Client rate" : "Engagement rate";
    price = priceLabel(engagement.applicableRate);
    tail = " per hour";
  }
  const state = price === "" ? (kind === "No rate set" ? "unpriced" : "unresolved") : "priced";
  return (
    `<p class="timer-source" aria-live="polite"${dataAttr("data-timer-rate", state)}>` +
    RATE_SOURCE_ICON +
    `<span class="timer-source-text">` +
    `<span data-timer-rate-kind>${escapeHtml(kind)}</span> ` +
    `<b data-timer-rate-price>${escapeHtml(price)}</b>` +
    `<span data-timer-rate-tail>${escapeHtml(tail)}</span>` +
    `</span>` +
    `</p>`
  );
}

export function renderPlacementControls(
  input: EditorInput,
  selection: {
    readonly clientId: string;
    readonly engagementId: string;
    readonly projectId: string;
  },
  context?: {
    readonly timerStartCorrection?: boolean;
  },
): string {
  return renderPlacementMarkup(
    input,
    selection,
    undefined,
    false,
    false,
    context?.timerStartCorrection === true,
  );
}

/**
 * The editable field controls: local date, positive whole minutes, kind, type,
 * a single-line invoice description and — for a review edit or compact dialog —
 * the overridable hourly rate. Kinds are the five stored values with their
 * readable wording; types are the four readable labels.
 */
export function renderEditableFields(
  input: EditorInput,
  mode: TimeEditorMode,
  rateDefault = "",
): string {
  const entry = input.entry;
  const pricing = entry === undefined ? undefined : savedRatePricing(input, entry);
  return renderEditableFieldsWithPricing(
    input,
    mode,
    pricing === undefined || rateDefault === "" ? pricing : { ...pricing, editableRate: rateDefault },
  );
}

/** The same editable fields for a saved renderer that already resolved pricing. */
function renderEditableFieldsWithPricing(
  input: EditorInput,
  mode: TimeEditorMode,
  pricing?: SavedRatePricing,
): string {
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
    const resolved = pricing ?? (entry === undefined ? undefined : savedRatePricing(input, entry));
    if (resolved !== undefined) parts.push(renderRateField(input, resolved));
  }
  return `<div class="te-fields">${parts.join("")}</div>`;
}

/** The saved pricing provenance and current engagement reference of one editor. */
interface SavedRatePricing {
  /** True when the saved record is a manual entry with a shared optional rate. */
  readonly manual: boolean;
  /** True for an explicitly unpriced manual record (explicit null, no inheritance). */
  readonly unpricedManual: boolean;
  /** The editable value: the explicit override text, or empty for inheritance. */
  readonly editableRate: string;
  /** The current engagement price the blank field would inherit, or null unset. */
  readonly currentRate: number | null;
  /** The current engagement price as option text, or empty when unset. */
  readonly currentPriceText: string;
  /** The current engagement price as two-decimal dollars, or empty when unset. */
  readonly currentPriceLabel: string;
  /** The fixed engagement's id and collision-aware label, when it resolves. */
  readonly engagementId: string;
  readonly engagementLabel: string;
  /** The kind of record supplying the current applicable price, or null unset. */
  readonly currentRateSource: "engagement" | "client" | null;
  /** The collision-aware label of the record that supplies the current price. */
  readonly currentRateSourceLabel: string;
  /** The historical effective rate the saved entry was priced by. */
  readonly historicalRate: number | null;
  /**
   * True when the record is an already inherited manual entry whose recorded
   * basis exceeds the absolute ceiling: a blank rate beside other editor
   * details keeps that basis, so the editors preview and describe it.
   */
  readonly keepsRecordedRate: boolean;
  /**
   * True when this submission's blank rate preserves the recorded historical
   * basis, so the source inset and help describe that preserved price instead
   * of the current agreement price.
   */
  readonly recordedGuidance: boolean;
  /**
   * The committed explicit rate the entry's own override may repeat unchanged,
   * or null when the record has no explicit basis (nil for an inherited manual
   * record and for an explicitly unpriced one).
   */
  readonly committedExplicit: number | null;
  /**
   * The committed inherited basis a blank manual submission may repeat, or null
   * when the record did not inherit its price.
   */
  readonly committedInherited: number | null;
  /** True when the historical effective price came from an inherited basis. */
  readonly historicalInherited: boolean;
}

/**
 * The committed entry kept by id in the snapshot, following the saved-pricing
 * fallback: a standalone fragment fixture with no matching snapshot record
 * falls back to the supplied entry itself.
 */
function committedEntry(input: EditorInput, entry: TimeEntryView): TimeEntryView {
  return (input.snapshot.timeEntries ?? []).find((candidate) => candidate.id === entry.id) ?? entry;
}

/**
 * The saved pricing of one entry, resolved from snapshot provenance: the
 * snapshot kept by id is authoritative because a projected ledger record
 * drops `rateInherited`, and the supplied entry is the fallback for a
 * standalone fragment fixture with no matching snapshot record. A manual
 * record's inherited basis leaves the field empty; any explicit override,
 * zero and equal-price included, is its literal text.
 */
function savedRatePricing(input: EditorInput, entry: TimeEntryView): SavedRatePricing {
  const snapshotEntry = committedEntry(input, entry);
  const manual = snapshotEntry.source === "manual";
  const inherited = manual && snapshotEntry.rateInherited === true;
  const explicit = manual
    ? (!inherited && snapshotEntry.rate !== null ? snapshotEntry.rate : null)
    : snapshotEntry.rate;
  const options = placementOptions(input.snapshot);
  // The committed entry's own ids select the current reference even when the
  // supplied view is a projected fixture, so the engagement and client price
  // stay independent of the current placement renderer.
  const engagement = options.engagements.find(
    (candidate) =>
      candidate.id === snapshotEntry.engagementId && candidate.clientId === snapshotEntry.clientId,
  );
  const currentRate = engagement === undefined ? null : engagement.applicableRate;
  const keepsRecordedRate = manual && keepsRecordedHistoricalRate(snapshotEntry);
  // A saved editor always submits its other controls beside the rate control,
  // so the edit adapter preserves the recorded basis for any blank rate the
  // editor can produce. The source inset describes that recorded price only
  // when the historical number exceeds the absolute ceiling, because an
  // ordinary inherited entry keeps naming the current agreement price while
  // the help states that blank keeps the recorded one.
  const recordedGuidance =
    keepsRecordedRate && snapshotEntry.rate !== null && snapshotEntry.rate > MAX_HOURLY_RATE;
  return {
    manual,
    unpricedManual: manual && !inherited && explicit === null,
    editableRate: explicit === null ? "" : String(explicit),
    currentRate,
    currentPriceText: currentRate === null ? "" : String(currentRate),
    currentPriceLabel: currentRate === null ? "" : priceLabel(currentRate),
    engagementId: engagement?.id ?? "",
    engagementLabel: engagement?.label ?? "",
    currentRateSource: engagement?.rateSource ?? null,
    currentRateSourceLabel: engagement?.rateSourceLabel ?? "",
    historicalRate: snapshotEntry.rate,
    keepsRecordedRate,
    recordedGuidance,
    committedExplicit: explicit,
    committedInherited: inherited ? snapshotEntry.rate : null,
    historicalInherited: inherited,
  };
}

/**
 * The rate a blank saved-manual submission from the editor resolves to: the
 * recorded historical rate whenever the edit adapter keeps that basis — a
 * blank control beside the editor's own other controls on an entry whose
 * recorded basis exceeds the absolute ceiling — and the current applicable
 * price otherwise.
 */
function savedBlankRate(
  pricing: SavedRatePricing,
): number | null {
  if (!pricing.manual) return pricing.currentRate;
  // The saved editors always carry their other editor controls, so a blank
  // rate on a record whose historical basis the adapter preserves resolves to
  // that recorded rate; every other manual blank rate resolves to the current
  // applicable price.
  if (pricing.keepsRecordedRate) return pricing.historicalRate;
  return pricing.currentRate;
}

/** The preview rate a saved renderer reads, with its limit intervals. */
interface SavedRateReadout {
  readonly defaultRate: string;
  readonly effectiveRate: number | null;
  readonly rateInvalid: boolean;
  readonly rateIntervals: readonly LimitInterval[];
}

/**
 * The `data-default-rate` attribute value, the preview rate and its applicable
 * permitted intervals for one saved renderer: the recorded historical price
 * when the adapter preserves that basis, the current applicable price when a
 * blank rate inherits it. A submitted integer, decimal or unchanged exponent
 * spelling keeps its own exact provenance; an unparseable price is marked
 * invalid rather than silently unpriced, while a genuinely blank non-manual
 * or inherited basis stays unpriced.
 */
function savedRateReadout(
  entry: TimeEntryView,
  pricing: SavedRatePricing,
  values: Readonly<Record<string, string>>,
  settings: RateLimits,
): SavedRateReadout {
  const explicitLimits = rateIntervals(settings, pricing.committedExplicit);
  const inheritedLimits = rateIntervals({}, pricing.committedInherited);
  // The typed-price intervals carry the entry's own committed historical price
  // as their unchanged-value exception: a repeated recorded number stays valid
  // whatever basis (explicit or inherited) it lives in, while a different
  // number faces the workspace bounds and the zero exception. The explicit
  // spelling comparison and the blank fallback keep their own provenance.
  const typedLimits = rateIntervals(settings, pricing.historicalRate);
  const spelling = pricing.committedExplicit === null ? "" : String(pricing.committedExplicit);
  const blankRate = savedBlankRate(pricing);
  const defaultRate = pricing.manual
    ? (blankRate === null ? "" : String(blankRate))
    : pricing.editableRate;
  const submittedRate = values["rate"];
  if (submittedRate === undefined) {
    return {
      defaultRate,
      effectiveRate: pricing.historicalRate,
      rateInvalid: false,
      rateIntervals: pricing.historicalInherited ? inheritedLimits : explicitLimits,
    };
  }
  if (!pricing.manual) {
    if (submittedRate === "") {
      return { defaultRate, effectiveRate: null, rateInvalid: false, rateIntervals: explicitLimits };
    }
    if (spelling !== "" && submittedRate === spelling) {
      return { defaultRate, effectiveRate: pricing.committedExplicit, rateInvalid: false, rateIntervals: explicitLimits };
    }
    const parsed = parsedRateText(submittedRate);
    return { defaultRate, effectiveRate: parsed, rateInvalid: parsed === null, rateIntervals: typedLimits };
  }
  if (submittedRate === "") {
    return { defaultRate, effectiveRate: blankRate, rateInvalid: false, rateIntervals: inheritedLimits };
  }
  if (spelling !== "" && submittedRate === spelling) {
    return { defaultRate, effectiveRate: pricing.committedExplicit, rateInvalid: false, rateIntervals: explicitLimits };
  }
  const parsed = parsedRateText(submittedRate);
  return { defaultRate, effectiveRate: parsed, rateInvalid: parsed === null, rateIntervals: typedLimits };
}

/**
 * The hourly-rate field used by a saved-entry edit and a compact dialog. A
 * non-manual saved entry keeps the saved numeric rate beside its Reset
 * control; a manual entry reuses the new-entry optional decimal control,
 * source inset, inheritance help and error association, showing only the
 * explicit override and naming the fixed engagement's current price. A saved
 * manual entry carries no saved-rate Reset.
 */
function renderRateField(input: EditorInput, pricing: SavedRatePricing): string {
  const prefix = input.prefix;
  const errors = input.errors ?? [];
  const values = input.values ?? {};
  const rate = valueOf(values, "rate", pricing.editableRate);
  const inputId = controlId(prefix, "rate");
  const sourceId = escapeHtml(controlId(prefix, "rate-source"));
  const helpId = escapeHtml(controlId(prefix, "rate-help"));
  const errorId = controlId(prefix, "rate-error");
  const matchedErrors = errors.filter((error) => error.field === "rate");
  const describedBy = matchedErrors.length === 0
    ? `${sourceId} ${helpId}`
    : `${sourceId} ${helpId} ${escapeHtml(errorId)}`;
  const errorMessage = matchedErrors.length === 0
    ? ""
    : `<p class="te-field-error" id="${escapeHtml(errorId)}" data-field-error="rate" data-error-for="${escapeHtml(inputId)}">${matchedErrors.map((error) => escapeHtml(error.display ?? error.message)).join(" ")}</p>`;
  const invalidAttr = matchedErrors.length === 0 ? "" : dataAttr("aria-invalid", "true");
  const control =
    `<input id="${escapeHtml(inputId)}" type="text" name="rate" value="${escapeHtml(rate)}" inputmode="decimal" placeholder=" " autocomplete="off" data-field="rate" data-rate-input aria-describedby="${escapeHtml(describedBy)}"${invalidAttr}>`;
  const priced = pricing.currentRate !== null && pricing.currentRateSource !== null;
  const recorded = pricing.recordedGuidance && pricing.historicalRate !== null;
  const keptRate = pricing.keepsRecordedRate && pricing.historicalRate !== null;
  const sourceTitle = recorded
    ? `Recorded rate · ${escapeHtml(priceLabel(pricing.historicalRate as number))} per hour`
    : priced
      ? `${pricing.currentRateSource === "client" ? "Client rate" : "Engagement rate"} · ${escapeHtml(pricing.currentPriceLabel)} per hour`
      : "No rate set";
  const owner = recorded
    ? "Saved on this entry"
    : priced
      ? escapeHtml(pricing.currentRateSourceLabel)
      : "";
  const referenceText = priced
    ? `${pricing.currentRateSource === "client" ? "Client rate" : "Engagement rate"} · ${priceLabel(pricing.currentRate as number)} per hour from ${pricing.currentRateSourceLabel}`
    : "";
  // The saved numeric rate of one entry, shown beside the current reference so
  // the two prices stay readable as independent facts: an explicit manual
  // override names itself as entry-specific, a non-manual record names the
  // amount it saves at or its unpriced state, and equality is described as an
  // amount only, never as an inferred origin.
  const savedNumeric = pricing.manual
    ? (pricing.historicalInherited ? null : pricing.historicalRate)
    : pricing.historicalRate;
  let savedReadout = "";
  if (!pricing.manual) {
    if (pricing.historicalRate === null) {
      savedReadout = "Saved on this entry: unpriced.";
    } else if (
      pricing.currentRate !== null
      && priceLabel(pricing.historicalRate) === priceLabel(pricing.currentRate)
    ) {
      savedReadout = `Saved on this entry: ${priceLabel(pricing.historicalRate)} per hour, the same amount as the current rate.`;
    } else {
      savedReadout = `Saved on this entry: ${priceLabel(pricing.historicalRate)} per hour.`;
    }
  } else if (savedNumeric !== null) {
    savedReadout = `Saved on this entry: ${priceLabel(savedNumeric)} per hour; changes apply only to this entry.`;
  }
  const savedParagraph = savedReadout === ""
    ? ""
    : `<p class="te-hint te-rate-saved" data-rate-saved-readout>${escapeHtml(savedReadout)}</p>`;
  let help: string;
  if (pricing.manual) {
    help = recorded
      ? `Leave blank to keep this entry's recorded rate of ${priceLabel(pricing.historicalRate as number)} per hour when you save. A rate you enter applies only to this entry. Enter 0 for $0.00.`
      : keptRate
        ? `Leave blank to keep this entry's recorded rate of ${priceLabel(pricing.historicalRate as number)} per hour when you save. The current rate shown above is only a reference. A rate you enter applies only to this entry. Enter 0 for $0.00.`
        : pricing.keepsRecordedRate
          ? "Leave blank to keep this entry unpriced when you save. The current rate shown above is only a reference. A rate you enter applies only to this entry. Enter 0 for $0.00."
          : priced
            ? "Leave blank to use the current rate when you save. A rate you enter applies only to this entry. Enter 0 for $0.00."
            : "No current rate is set for this engagement, so a blank rate leaves this entry unpriced. A rate you enter applies only to this entry. Enter 0 for $0.00.";
  } else {
    const savedClause = pricing.historicalRate === null
      ? "The saved rate is unset."
      : `The saved rate is ${priceLabel(pricing.historicalRate)} per hour.`;
    const currentClause = priced
      ? ` The current rate is ${referenceText}.`
      : " The current rate is unavailable, so a blank rate leaves this entry unpriced.";
    help = `Leave blank to leave this entry unpriced when you save. ${savedClause}${currentClause} A rate you enter applies only to this entry. Enter 0 for $0.00.`;
  }
  const settings: RateLimits = input.snapshot.settings ?? {};
  const typedLimits = rateIntervals(settings, pricing.historicalRate);
  const resetEligible = !pricing.manual && priced && pricing.currentRate !== null
    && withinLimits(typedLimits, pricing.currentRate);
  const resetControl = resetEligible
    ? `<button type="button" class="te-reset" data-rate-reset hidden aria-label="${escapeHtml(`Reset rate to ${referenceText}`)}">Reset</button>` +
      `<span class="te-rate-reference" data-rate-reset-reference>${escapeHtml(`Resets to ${referenceText}`)}</span>`
    : "";
  return (
    `<div class="te-field te-rate te-wide">` +
    `<div class="te-rate-block">` +
    `<label class="te-label" for="${escapeHtml(inputId)}">Hourly rate ($) <span class="te-optional">(optional)</span></label>` +
    `<div class="te-control te-control-rate"><span class="te-currency" aria-hidden="true">$</span>${control}${resetControl}</div>` +
    errorMessage +
    savedParagraph +
    `<div class="te-rate-source" data-rate-source-inset>${RATE_SOURCE_ICON}` +
    `<p class="te-source" id="${sourceId}" data-rate-source aria-live="polite">` +
    `<span class="source-title" data-rate-source-title>${sourceTitle}</span> ` +
    `<span class="source-owner" data-rate-source-owner>${owner}</span>` +
    `</p>` +
    `</div>` +
    `<p class="te-hint te-rate-help" id="${helpId}" data-rate-help>${escapeHtml(help)}</p>` +
    `</div>` +
    `</div>`
  );
}

/**
 * The timer amount card: actual worked minutes, calculated hours, the readable
 * rounding rule, the engagement link, the rate multiplication, the saved
 * hourly-rate control with its reset, and the dollar amount. Every calculated
 * output is unnamed, so nothing derived is submitted. A zero rate shows a
 * monetary zero; an unset rate shows a visibly distinct unpriced state rather
 * than a stale amount.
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
  void mode;
  void rateDefault;
  const prefix = input.prefix;
  const ruleLabel = ROUNDING_RULE_LABELS[scope.rule] ?? scope.rule;
  const minutes = scope.minutes;
  const settings: RateLimits = input.snapshot.settings ?? {};
  const values = input.values ?? {};
  const pricing = input.entry === undefined ? undefined : savedRatePricing(input, input.entry);
  const readout = input.entry === undefined || pricing === undefined
    ? undefined
    : savedRateReadout(input.entry, pricing, values, settings);
  const limits = input.entry === undefined || pricing === undefined
    ? { minutes: minuteIntervals(), rates: rateIntervals(settings), inherited: rateIntervals({}), spelling: "" }
    : savedEditorLimits(input, input.entry, pricing);
  const effectiveRate = readout === undefined ? scope.rate : readout.effectiveRate;
  const rateInvalid = readout === undefined
    ? values["rate"] !== undefined && values["rate"] !== "" && scope.rate === null
    : readout.rateInvalid;
  const decision = previewDecision({
    rule: scope.rule,
    minutes,
    minutesIntervals: limits.minutes,
    price: effectiveRate,
    priceInvalid: rateInvalid,
    priceIntervals: readout === undefined ? limits.rates : readout.rateIntervals,
  });
  const hours = decision.hours;
  const separator = `<span aria-hidden="true"> · </span>`;
  const engagement =
    scope.engagementId === undefined
      ? ""
      : `${separator}${link(`/engagements/${encodeURIComponent(scope.engagementId)}`, scope.engagementName ?? scope.engagementId, "ui-link")}`;
  const amountText = previewAmountText(decision);
  const multiplier = decision.state === "priced" && decision.rate !== null
    ? `${hours} h × $${String(decision.rate)}`
    : decision.state === "unpriced"
      ? "No hourly rate"
      : "—";
  const rateField = pricing === undefined ? "" : renderRateField(input, pricing);
  const rateAttrs = pricing === undefined ? "" : savedRateAttributes(pricing, values);
  return (
    `<aside class="te-estimate panel" aria-label="Entry amount">` +
    `<div class="te-pane-title"><h2>${icon("memo")}<span>Entry amount</span></h2></div>` +
    `<div class="te-calc">` +
    `<div class="te-conversion">` +
    `<div><span>Actual time</span><b data-preview-minutes>${escapeHtml(previewMinutesText(minutes))}</b></div>` +
    icon("arrow") +
    `<div><span>Rounded</span><b data-preview-hours>${escapeHtml(previewHoursText(decision))}</b></div>` +
    `</div>` +
    `<p class="te-hint"><span data-preview-rule>${escapeHtml(ruleLabel)}</span>${engagement}</p>` +
    rateField +
    `</div>` +
    `<div class="te-amount">` +
    `<span data-preview-multiplier>${escapeHtml(multiplier)}</span>` +
    `<strong data-preview-amount data-state="${decision.state === "priced" ? "priced" : decision.state === "unpriced" ? "unpriced" : "invalid"}">${escapeHtml(amountText)}</strong>` +
    `</div>` +
    commit +
    `</aside>`
  );
}

/** The decorative chain glyph the manual rate-source inset carries locally. */
const RATE_SOURCE_ICON =
  `<svg class="ico" viewBox="0 0 24 24" aria-hidden="true" focusable="false"><path d="M9 15l6-6m-7.5 3-2 2a4 4 0 0 0 5.7 5.7l3.3-3.3a4 4 0 0 0 0-5.7M16.5 12l2-2a4 4 0 0 0-5.7-5.7L9.5 7.6a4 4 0 0 0 0 5.7"/></svg>`;

/** Escape one rate price as two decimal dollars, or the empty marker. */
function priceLabel(rate: number): string {
  return `$${rate.toFixed(2)}`;
}

/** One interval list as the escaped JSON the fixed script reads once per root. */
interface EditorLimits {
  readonly minutes: readonly LimitInterval[];
  readonly rates: readonly LimitInterval[];
  readonly inherited: readonly LimitInterval[];
  readonly spelling: string;
}

/** The intervals of a fresh manual editor: no committed unchanged exception. */
function newEditorLimits(input: EditorInput): EditorLimits {
  const settings: RateLimits = input.snapshot.settings ?? {};
  return {
    minutes: minuteIntervals(),
    rates: rateIntervals(settings),
    inherited: rateIntervals({}),
    spelling: "",
  };
}

/** The intervals of one saved editor, including only its own committed exceptions. */
function savedEditorLimits(input: EditorInput, entry: TimeEntryView, pricing: SavedRatePricing): EditorLimits {
  const settings: RateLimits = input.snapshot.settings ?? {};
  const committed = committedEntry(input, entry);
  return {
    minutes: minuteIntervals(committed.minutes),
    // The typed-price intervals carry the same committed historical exception
    // the preview readout uses, so both saved renderers serialize one
    // unchanged-value rule for TIME_EDITOR_SCRIPT; the inherited blank-rate
    // intervals, the explicit spelling and the minute intervals keep their own
    // distinct provenance, and a fresh editor adds no historical exception.
    rates: rateIntervals(settings, pricing.historicalRate),
    inherited: rateIntervals({}, pricing.committedInherited),
    spelling: pricing.committedExplicit === null ? "" : String(pricing.committedExplicit),
  };
}

/** The unnamed escaped data attributes transporting one editor's intervals. */
function limitAttributes(limits: EditorLimits): string {
  return (
    dataAttr("data-limit-minutes", JSON.stringify(limits.minutes)) +
    dataAttr("data-limit-rates", JSON.stringify(limits.rates)) +
    dataAttr("data-limit-inherited", JSON.stringify(limits.inherited)) +
    (limits.spelling === "" ? "" : dataAttr("data-limit-rate-spelling", limits.spelling))
  );
}

/** True when one inclusive interval list covers the value. */
function withinLimits(intervals: readonly LimitInterval[], value: number): boolean {
  return intervals.some((interval) => value >= interval.low && value <= interval.high);
}

/** The shared preview decision for server-rendered hours, multiplier and amount. */
interface PreviewDecision {
  /** True when the entered minutes may be estimated. */
  readonly minutes: boolean;
  readonly hours: string | null;
  readonly amount: number | null;
  readonly rate: number | null;
  readonly state: "priced" | "unpriced" | "invalid" | "unavailable";
}

/**
 * The one server preview decision shared by the manual card, the timer card
 * and the saved-entry readout: invalid minutes withhold hours and money,
 * a genuinely unpriced entry keeps its wording, and an invalid or unpermitted
 * price withholds only the multiplier and amount while the hours stay.
 */
function previewDecision(input: {
  readonly rule: RoundingRule;
  readonly minutes: number | null;
  readonly minutesIntervals: readonly LimitInterval[];
  readonly price: number | null;
  readonly priceInvalid: boolean;
  readonly priceIntervals: readonly LimitInterval[];
}): PreviewDecision {
  const minutes = input.minutes;
  if (minutes === null || !withinLimits(input.minutesIntervals, minutes)) {
    return { minutes: false, hours: null, amount: null, rate: input.price, state: "unavailable" };
  }
  const hours = formatTimeHours(minutes, input.rule);
  if (input.price === null) {
    return {
      minutes: true,
      hours,
      amount: null,
      rate: null,
      state: input.priceInvalid ? "invalid" : "unpriced",
    };
  }
  if (input.priceInvalid || !withinLimits(input.priceIntervals, input.price)) {
    return { minutes: true, hours, amount: null, rate: input.price, state: "invalid" };
  }
  return {
    minutes: true,
    hours,
    amount: timeAmount(minutes, input.rule, input.price),
    rate: input.price,
    state: "priced",
  };
}

/** The preview hours text: the rounded hours or the unavailable marker. */
function previewHoursText(decision: PreviewDecision): string {
  return decision.hours === null ? "—" : `${decision.hours} h`;
}

/** The preview actual-time text: the entered minutes or the unavailable marker. */
function previewMinutesText(minutes: number | null): string {
  return minutes === null ? "—" : `${minutes} min`;
}

/** The preview amount text: money, the unpriced wording or the withheld marker. */
function previewAmountText(decision: PreviewDecision): string {
  if (!decision.minutes) return "—";
  if (decision.state === "unpriced") return "No rate set";
  if (decision.state === "invalid") return "—";
  return `$${(decision.amount ?? 0).toFixed(2)}`;
}

/** The preview multiplier text with the caller's own price spelling. */
function previewMultiplierText(
  decision: PreviewDecision,
  price: (rate: number) => string,
): string {
  if (!decision.minutes) return "—";
  if (decision.state === "unpriced") return "No hourly rate";
  if (decision.state === "invalid" || decision.rate === null) return "—";
  return `${decision.hours} h × ${price(decision.rate)}`;
}

/**
 * The manual amount card: the actual minutes, the readable rounding rule, the
 * full-width optional hourly-rate control whose initial value is the submitted
 * own rate string or empty, the plain-text source inset showing where the
 * fallback price comes from, and the amount row. The compatible engagement is
 * derived from the visible options and the selected client, so a missing,
 * incompatible or unpriced engagement reads `No engagement rate`. Every
 * calculated output is unnamed. The source inset is selection-aware without
 * JavaScript through the generated selection rules, and the static fallback
 * labels are rendered from the same visible choices the placement markup uses.
 */
export function renderManualAmountCard(
  input: EditorInput,
  selection: {
    readonly clientId: string;
    readonly engagementId: string;
    readonly compatibleEngagementId: string;
    readonly options: ReturnType<typeof placementOptions>;
  },
  state: {
    readonly rule: RoundingRule;
    readonly minutes: number | null;
    readonly rateText: string;
    readonly rateValue: number | null;
    readonly commit: string;
  },
): string {
  const prefix = input.prefix;
  const errors = input.errors ?? [];
  const options = selection.options;
  const clientIndex = new Map(options.clients.map((client, index) => [client.id, index]));
  const compatibleIndex = options.engagements.findIndex(
    (engagement) => engagement.id === selection.compatibleEngagementId && engagement.clientId === selection.clientId,
  );
  const compatible = compatibleIndex === -1 ? undefined : options.engagements[compatibleIndex];
  // An unresolved placement is pending: no rounding rule, derived hours, price
  // or unpriced conclusion is claimed until a compatible engagement is chosen.
  const pending = compatible === undefined;
  const ruleLabel = pending ? PENDING_RULE_LABEL : ROUNDING_RULE_LABELS[state.rule] ?? state.rule;
  const minutes = state.minutes;
  const settings: RateLimits = input.snapshot.settings ?? {};
  const priceIntervals =
    state.rateText === "" ? rateIntervals({}) : rateIntervals(settings);
  const decision: PreviewDecision = pending
    ? { minutes: false, hours: null, amount: null, rate: null, state: "unavailable" }
    : previewDecision({
        rule: state.rule,
        minutes,
        minutesIntervals: minuteIntervals(),
        price: state.rateValue,
        priceInvalid: state.rateText !== "" && state.rateValue === null,
        priceIntervals,
      });
  const hours = decision.hours;
  const amountText = previewAmountText(decision);
  const multiplier = previewMultiplierText(decision, priceLabel);
  const inputId = escapeHtml(controlId(prefix, "rate"));
  const sourceId = escapeHtml(controlId(prefix, "rate-source"));
  const helpId = escapeHtml(controlId(prefix, "rate-help"));
  const errorId = controlId(prefix, "rate-error");
  const matchedErrors = errors.filter((error) => error.field === "rate");
  const describedBy = matchedErrors.length === 0
    ? `${sourceId} ${helpId}`
    : `${sourceId} ${helpId} ${escapeHtml(errorId)}`;
  const errorMessage = matchedErrors.length === 0
    ? ""
    : `<p class="te-field-error" id="${escapeHtml(errorId)}" data-field-error="rate">${matchedErrors.map((error) => escapeHtml(error.display ?? error.message)).join(" ")}</p>`;
  const invalidAttr = matchedErrors.length === 0 ? "" : dataAttr("aria-invalid", "true");
  const control =
    `<input id="${inputId}" type="text" name="rate" value="${escapeHtml(state.rateText)}" inputmode="decimal" placeholder=" " autocomplete="off" data-field="rate" data-rate-input aria-describedby="${describedBy}"${invalidAttr}>`;
  const sourceTitle = (engagement: (typeof options.engagements)[number]): string => {
    if (engagement.applicableRate === null) return "No rate set";
    const kind = engagement.rateSource === "client" ? "Client rate" : "Engagement rate";
    return `${kind} · ${priceLabel(engagement.applicableRate)} per hour`;
  };
  const sourceSpans = options.engagements
    .map(
      (engagement, index) =>
        `<span class="te-ref te-ref-e${index}" data-rate-ref="${escapeHtml(engagement.id)}">` +
        `<span class="source-title">${escapeHtml(sourceTitle(engagement))}</span> ` +
        `<span class="source-owner">${escapeHtml(engagement.rateSourceLabel ?? engagement.label)}</span></span>`,
    )
    .join("");
  const sourceOwner = (engagement: (typeof options.engagements)[number]): string =>
    engagement.rateSourceLabel ?? engagement.label;
  const pricedReference = (engagement: (typeof options.engagements)[number]): string => {
    if (engagement.applicableRate === null) return "";
    const kind = engagement.rateSource === "client" ? "Client rate" : "Engagement rate";
    return `${kind} \u00b7 ${priceLabel(engagement.applicableRate)} per hour from ${sourceOwner(engagement)}`;
  };
  const unchangedNote =
    "A rate you enter applies only to this entry and leaves the engagement and client rates unchanged.";
  const helpChoose = `Choose an engagement to see its applicable rate. ${unchangedNote} Enter 0 for $0.00.`;
  const helpSetup = `An inherited rate is unavailable until an engagement is added and selected. ${unchangedNote} Enter 0 for $0.00.`;
  const helpOther = "Choose an engagement for this client to see its applicable rate. Enter 0 for $0.00.";
  const engagementHelp = (engagement: (typeof options.engagements)[number]): string =>
    engagement.applicableRate === null
      ? `No rate set. Leaving the rate blank keeps this entry unpriced. ${unchangedNote} Enter 0 for $0.00.`
      : `Leave blank to use this rate: ${pricedReference(engagement)}. Clearing the field restores that inherited rate. ${unchangedNote} Enter 0 for $0.00.`;
  const helpSpans =
    `<span class="te-help te-help-choose">${escapeHtml(helpChoose)}</span>` +
    `<span class="te-help te-help-setup">${escapeHtml(helpSetup)}</span>` +
    `<span class="te-help te-help-other">${escapeHtml(helpOther)}</span>` +
    options.engagements
      .map(
        (engagement, index) =>
          `<span class="te-help te-help-e${index}">${escapeHtml(engagementHelp(engagement))}</span>`,
      )
      .join("");
  const engagementLinks = options.engagements
    .map((engagement, index) =>
      richLink(
        `/engagements/${encodeURIComponent(engagement.id)}`,
        `ui-link te-link te-link-e${index}`,
        escapeHtml(engagement.label),
        dataAttr("data-engagement-link", engagement.id),
      ),
    )
    .join("");
  // The scriptless current rounding rules sit beside the live hook: the pending
  // prompt and each compatible engagement's own readable rule, indexed from the
  // same option markers as the source and help spans so generated CSS never
  // carries a record name or id.
  const ruleSpans =
    `<span class="te-rule te-rule-pending" data-current-rule="pending" hidden>${escapeHtml(PENDING_RULE_LABEL)}</span>` +
    options.engagements
      .map(
        (engagement, index) =>
          `<span class="te-rule te-rule-e${index}" data-current-rule="engagement"${dataAttr("data-engagement-id", engagement.id)} hidden>${escapeHtml(ROUNDING_RULE_LABELS[engagement.roundingRule] ?? engagement.roundingRule)}</span>`,
      )
      .join("");
  const generated: string[] = [];
  const manualScope = `form.te-editor-manual[data-mode="manual"]:not([data-saved-manual])`;
  const scope = `${manualScope}:not([data-live="true"])`;
  // The rounding-rule row's engagement link and separator stay hidden in both
  // rendering modes until a compatible client and engagement pair is selected,
  // so the live editor prefills the selected engagement's link just as the
  // scriptless correction shows only the checked pair's.
  generated.push(`${manualScope} .te-link,${manualScope} [data-engagement-sep]{display:none}`);
  // Every selection-dependent explanation span stays hidden until the
  // scoped selection rules below reveal exactly the one that applies.
  generated.push(`${manualScope} .te-help,${manualScope} .te-setup{display:none}`);
  // Scriptless default: every prerequisite span is hidden and the container is
  // revealed by the scoped selection rules below. A live editor leaves the
  // spans to their own `hidden` attributes, which paintEngagement updates.
  generated.push(`${scope} .te-pre{display:none}`);
  // The scriptless rule spans and current rounded value are hidden in the live
  // editor, where the fixed script writes the existing hooks instead. Without
  // JavaScript the pending rule and dash show until the original compatible
  // pair is still checked.
  generated.push(`${manualScope} .te-rule,${manualScope} .te-hours-scriptless{display:none}`);
  generated.push(`${scope} [data-preview-rule],${scope} [data-preview-hours]{display:none}`);
  generated.push(`${scope} .te-rule-pending{display:inline}`);
  generated.push(`${scope} .te-hours-scriptless{display:inline}`);
  generated.push(`${scope} .te-hours-value{display:none}`);
  generated.push(`${scope} .te-hours-dash{display:inline}`);
  generated.push(`${scope} .te-pre-empty[hidden],${scope} .te-pre[hidden]{display:none}`);
  const allEngagements = options.engagements.map((_, index) => `.te-opt-e${index}:checked`).join(",");
  const noneChecked = options.engagements.length === 0 ? "" : `:not(:has(${allEngagements}))`;
  for (const [index] of options.clients.entries()) {
    const clientScope = `${scope}:has(.te-opt-c${index}:checked)${noneChecked}`;
    generated.push(`${clientScope} .te-choose{display:inline}`);
    generated.push(`${clientScope} .te-ref,${clientScope} .te-other{display:none}`);
  }
  // No selected client is the scriptless default: show the placement prompt
  // until a client and engagement pair supplies its own source.
  const noClient = options.clients.map((_, index) => `:not(:has(.te-opt-c${index}:checked))`).join("");
  generated.push(`${scope}${noClient} .te-choose{display:inline}`);
  generated.push(`${scope}${noClient} .te-help-choose{display:inline}`);
  generated.push(`${scope}${noClient} .te-ref,${scope}${noClient} .te-other{display:none}`);
  generated.push(`${scope}${noClient} .te-pre-empty{display:inline}`);
  // Client-scoped choices: only the selected client's engagements are visible,
  // and only the compatible engagement's projects are visible, so changing a
  // parent exposes its replacements without JavaScript. Retained conflicting
  // and unavailable choices carry no ordinary option marker and stay visible.
  for (const [index, engagement] of options.engagements.entries()) {
    const owner = clientIndex.get(engagement.clientId);
    if (owner === undefined) continue;
    generated.push(`${scope}:not(:has(.te-opt-c${owner}:checked)) .te-opt-e${index}{display:none}`);
  }
  for (const [index, project] of options.projects.entries()) {
    const owner = options.engagements.findIndex((engagement) => engagement.id === project.engagementId);
    if (owner === -1) continue;
    generated.push(`${scope}:not(:has(.te-opt-e${owner}:checked)) .te-opt-p${index}{display:none}`);
  }
  // Client-specific prerequisite guidance and setup link: the empty-client
  // prompt when no client is chosen, the selected client's own prompt while its
  // engagement is empty, and no prompt once a compatible pair is selected.
  generated.push(`${scope}${noClient} [data-placement-prerequisite]{display:block}`);
  generated.push(`${scope}${noClient} .te-commit{display:none}`);
  for (const [index, client] of options.clients.entries()) {
    const count = options.engagements.filter((engagement) => engagement.clientId === client.id).length;
    const clientChecked = `:has(.te-opt-c${index}:checked)`;
    const clientPairless = `${scope}:has(.te-opt-c${index}:checked)${noneChecked}`;
    generated.push(`${scope}${clientChecked} .te-pre-c${index}{display:inline}`);
    generated.push(`${scope}${clientChecked} [data-placement-prerequisite]{display:block}`);
    if (count === 0) {
      // A client with no visible engagement is the setup state: offer the
      // add-and-select explanation instead of a selection prompt, and claim no
      // inherited price even when the client itself carries a rate.
      generated.push(`${scope}${clientChecked} .te-commit{display:none}`);
      generated.push(`${clientPairless} .te-choose{display:none}`);
      generated.push(`${clientPairless} .te-setup{display:inline}`);
      generated.push(`${clientPairless} .te-help-setup{display:inline}`);
    } else {
      generated.push(`${scope}${clientChecked} .te-commit{display:flex}`);
      generated.push(`${clientPairless} .te-help-choose{display:inline}`);
    }
    // Each compatible numbered client and engagement pair hides its client's
    // prompt and, with it, the whole warning container; a foreign engagement
    // never suppresses the selected client's guidance.
    for (const [engagementIndex, engagement] of options.engagements.entries()) {
      if (engagement.clientId !== client.id) continue;
      const compatiblePair = `${scope}${clientChecked}:has(.te-opt-e${engagementIndex}:checked)`;
      generated.push(`${compatiblePair} .te-pre-c${index}{display:none}`);
      generated.push(`${compatiblePair} [data-placement-prerequisite]{display:none}`);
    }
  }
  for (const [index, engagement] of options.engagements.entries()) {
    const owner = clientIndex.get(engagement.clientId);
    if (owner === undefined) continue;
    const matched = `${manualScope}:has(.te-opt-c${owner}:checked):has(.te-opt-e${index}:checked)`;
    generated.push(`${matched} .te-link-e${index},${matched} [data-engagement-sep]{display:inline}`);
  }
  for (const [index, engagement] of options.engagements.entries()) {
    const owner = clientIndex.get(engagement.clientId);
    if (owner === undefined) continue;
    const matched = `${scope}:has(.te-opt-c${owner}:checked):has(.te-opt-e${index}:checked)`;
    generated.push(`${matched} .te-ref-e${index}{display:inline}`);
    generated.push(`${matched} .te-help-e${index}{display:inline}`);
    generated.push(`${matched} .te-rule-e${index}{display:inline}`);
    generated.push(`${matched} .te-rule:not(.te-rule-e${index}){display:none}`);
    generated.push(`${matched} .te-choose,${matched} .te-other,${matched} .te-ref:not(.te-ref-e${index}){display:none}`);
    for (const [other] of options.clients.entries()) {
      if (other === owner) continue;
      const mismatched = `${scope}:has(.te-opt-c${other}:checked):has(.te-opt-e${index}:checked)`;
      generated.push(`${mismatched} .te-other{display:inline}`);
      generated.push(`${mismatched} .te-help-other{display:inline}`);
      generated.push(`${mismatched} .te-choose,${mismatched} .te-ref{display:none}`);
    }
  }
  // A scriptless total stays trustworthy only while the rate box and placement
  // still match what the server priced; anything else shows the neutral readout
  // until a recalculation happens. An originally empty rate keeps its server
  // result (priced or unpriced) only while the compatible client and engagement
  // selection remains checked and the rate box stays empty. An originally
  // nonempty valid override keeps its submitted result only while that same
  // original compatible placement remains checked and the box stays nonempty,
  // so clearing it withdraws the charge immediately. Invalid-rate and
  // invalid-duration submissions emit no calculated guard and keep the neutral
  // row.
  const keepBase = `form.te-editor-manual[data-mode="manual"]:not([data-saved-manual]):not([data-live="true"]):has([data-rate-input]:placeholder-shown)`;
  const liveGuards: string[] = [];
  if (pending) {
    // A pending, unresolved placement shows its dash-only readout for as long as
    // no compatible client and engagement pair is checked: the dashes claim no
    // price, so a literal rate, a missing client or a foreign engagement keeps
    // the same neutral figures. Choosing a compatible pair withdraws it.
    const pairless = options.engagements
      .map((engagement, index) => {
        const owner = clientIndex.get(engagement.clientId);
        return owner === undefined
          ? ""
          : `:not(:has(.te-opt-c${owner}:checked):has(.te-opt-e${index}:checked))`;
      })
      .join("");
    liveGuards.push(`${scope}${pairless}`);
  } else if (state.rateText === "") {
    if (compatible !== undefined) {
      const owner = clientIndex.get(compatible.clientId);
      liveGuards.push(`${keepBase}:has(.te-sel-c${owner}:checked):has(.te-sel-e${compatibleIndex}:checked)`);
    }
  } else if (decision.state === "priced" && compatible !== undefined) {
    const owner = clientIndex.get(compatible.clientId);
    if (owner !== undefined) {
      liveGuards.push(
        `${scope}:has(.te-sel-c${owner}:checked):has(.te-sel-e${compatibleIndex}:checked):has([data-rate-input]:not(:placeholder-shown))`,
      );
    }
  }
  // The current rounded value is the server's figure only while the original
  // compatible client and engagement pair stays checked; clearing or replacing
  // the pair falls back to the dash, so a previous engagement's hours never
  // appear as the new selection's result. The labelled submitted hours remain
  // in their own historical grouping.
  if (compatible !== undefined) {
    const owner = clientIndex.get(compatible.clientId);
    if (owner !== undefined) {
      const hoursKeep = `${scope}:has(.te-sel-c${owner}:checked):has(.te-sel-e${compatibleIndex}:checked)`;
      generated.push(`${hoursKeep} .te-hours-value{display:inline}`);
      generated.push(`${hoursKeep} .te-hours-dash{display:none}`);
    }
  }
  // The submitted block's duration, rounding rule and explanation always stay
  // readable, but its multiplier and total are a calculation, so they follow the
  // same placement and rate guards as the amount row: clearing an override hides
  // them together with the stale total instead of leaving it on screen.
  generated.push(
    ".te-submitted-figures dd[data-submitted-multiplier]," +
      ".te-submitted-figures dd[data-submitted-amount]{display:none}",
  );
  for (const keep of liveGuards) {
    generated.push(`${keep} .te-amount-live{display:flex}`);
    generated.push(`${keep} .te-amount-neutral{display:none}`);
    generated.push(
      `${keep} .te-submitted-figures dd[data-submitted-multiplier],` +
        `${keep} .te-submitted-figures dd[data-submitted-amount]{display:block}`,
    );
  }
  // The manual description placeholder is real text, so it takes the theme's
  // muted foreground instead of the browser's default grey.
  generated.push('.te-editor-manual [data-field="description"]::placeholder{color:var(--muted)}');
  const style = `<style>${generated.join("")}</style>`;
  const submittedId = controlId(prefix, "submitted");
  const submittedDescribedBy = input.values === undefined ? "" : dataAttr("aria-describedby", submittedId);
  const submitted =
    input.values === undefined
      ? ""
      : `<div class="te-submitted" id="${escapeHtml(submittedId)}" data-submitted-calc>` +
        `<p class="te-submitted-title">Last submitted calculation</p>` +
        `<p class="te-hint te-submitted-note">Changes are calculated when you submit.</p>` +
        `<dl class="te-submitted-figures">` +
        `<dt>Actual time</dt><dd data-submitted-minutes>${escapeHtml(previewMinutesText(minutes))}</dd>` +
        `<dt>Rounded</dt><dd data-submitted-hours>${escapeHtml(previewHoursText(decision))}</dd>` +
        `<dt>Rounding rule</dt><dd data-submitted-rule>${escapeHtml(ruleLabel)}</dd>` +
        `<dt>Calculation</dt><dd data-submitted-multiplier>${escapeHtml(multiplier)}</dd>` +
        `<dt>Total</dt><dd data-submitted-amount>${escapeHtml(amountText)}</dd>` +
        `</dl>` +
        `</div>`;
  return (
    `<aside class="te-estimate panel te-estimate-manual" aria-label="Entry amount">` +
    `<div class="te-pane-title"><h2>${icon("memo")}<span>Entry amount</span></h2></div>` +
    `<div class="te-calc">` +
    `<div class="te-conversion"${submittedDescribedBy}>` +
    `<div><span>Actual time</span><b data-preview-minutes>${escapeHtml(previewMinutesText(minutes))}</b></div>` +
    icon("arrow") +
    `<div><span>Rounded</span><b data-preview-hours>${escapeHtml(previewHoursText(decision))}</b>` +
    `<b class="te-hours-scriptless" data-current-hours hidden><span class="te-hours-value">${escapeHtml(previewHoursText(decision))}</span><span class="te-hours-dash">—</span></b></div>` +
    `</div>` +
    `<p class="te-hint" data-preview-rule-row${submittedDescribedBy}><span data-preview-rule>${escapeHtml(ruleLabel)}</span>${ruleSpans}<span aria-hidden="true" data-engagement-sep> · </span>${engagementLinks}</p>` +
    submitted +
    `<div class="te-rate-block">` +
    `<div class="te-rate-head">` +
    `<label class="te-label" for="${inputId}">Hourly rate ($) <span class="te-optional">(optional)</span></label>` +
    `<button type="button" class="te-reset" data-rate-reset aria-label="Reset to the inherited rate" hidden>Reset</button>` +
    `</div>` +
    `<div class="te-control te-control-rate"><span class="te-currency" aria-hidden="true">$</span>${control}</div>` +
    `${errorMessage}` +
    `<div class="te-rate-source" data-rate-source-inset>` +
    `${RATE_SOURCE_ICON}` +
    `<p class="te-source" id="${sourceId}" data-rate-source aria-live="polite">` +
    `${sourceSpans}` +
    `<span class="te-choose">Choose an engagement to see its rate.</span>` +
    `<span class="te-setup">Add an engagement to see its rate.</span>` +
    `<span class="te-other">Choose an engagement for this client.</span>` +
    `<span class="te-live-source" data-rate-live><span class="source-title" data-rate-live-title></span> <span class="source-owner" data-rate-live-owner></span></span>` +
    `</p>` +
    `</div>` +
    `<p class="te-hint te-rate-help" id="${helpId}" data-rate-help>${helpSpans}<span class="te-live-help" data-rate-live-help></span></p>` +
    `</div>` +
    `</div>` +
    `<div class="te-amount">` +
    `<div class="te-amount-live" data-preview-row aria-live="polite"${submittedDescribedBy}>` +
    `<span data-preview-multiplier>${escapeHtml(multiplier)}</span>` +
    `<strong data-preview-amount data-state="${decision.state === "priced" ? "priced" : decision.state === "unpriced" ? "unpriced" : "invalid"}">${escapeHtml(amountText)}</strong>` +
    `</div>` +
    `<div class="te-amount-neutral" data-amount-neutral${submittedDescribedBy}>` +
    `<span>Check entry details</span><strong data-state="unpriced">—</strong>` +
    `</div>` +
    `</div>` +
    state.commit +
    style +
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

/**
 * The server's offset intervals for one correction window: ordered, contiguous
 * `[fromEpochMs, untilEpochMs, offsetMinutes]` triples over the half-open
 * range `fromEpochMs <= instant < untilEpochMs`, with `offsetMinutes` in the
 * sign convention of `Date.getTimezoneOffset()` (UTC minus local minutes, so
 * local components become UTC by adding that count of minutes). The window is
 * padded by one local calendar day on each side of the correction range, so a
 * repeated local minute can be resolved before the session bounds apply. Each
 * offset change is located to the millisecond by hourly probes and a binary
 * search inside the changed hour: a fixed offset, the browser's calendar or a
 * hard-coded zone cannot replace the server's own rules.
 */
function offsetIntervals(startEpochMs: number, limitEpochMs: number): readonly (readonly [number, number, number])[] {
  const startDay = new Date(startEpochMs);
  const limitDay = new Date(limitEpochMs);
  const windowStart = new Date(startDay.getFullYear(), startDay.getMonth(), startDay.getDate() - 1, 0, 0, 0, 0).getTime();
  const windowEnd = new Date(limitDay.getFullYear(), limitDay.getMonth(), limitDay.getDate() + 2, 0, 0, 0, 0).getTime();
  const hourMs = 3_600_000;
  const offsetAt = (epochMs: number): number => new Date(epochMs).getTimezoneOffset();
  const intervals: [number, number, number][] = [];
  let from = windowStart;
  let offset = offsetAt(from);
  for (let probe = from + hourMs; probe <= windowEnd; probe += hourMs) {
    const next = offsetAt(probe);
    if (next === offset) continue;
    // The transition lies in the probed hour: narrow it to the exact millisecond.
    let low = probe - hourMs;
    let high = probe;
    while (high - low > 1) {
      const mid = low + Math.floor((high - low) / 2);
      if (offsetAt(mid) === offset) low = mid;
      else high = mid;
    }
    intervals.push([from, high, offset]);
    from = high;
    offset = offsetAt(from);
  }
  intervals.push([from, windowEnd, offset]);
  return intervals;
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
 * guidance and the exact over-twelve-hour warning. The element also carries
 * the exact start and limit instants as epoch milliseconds and the server's
 * compact offset intervals for the correction window, so the fixed editor
 * script resolves a displayed local minute against the server's own calendar
 * instead of the browser's. Pause-aware recalculation and final bounds stay
 * with `correctTimerEntryEnd` on the server: the browser only previews an
 * uninterrupted estimate.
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
  const limitEpochMs = Date.parse(limitInstant);
  const intervals = offsetIntervals(startInstant.getTime(), limitEpochMs);
  const limitDay = localDayOf(limitInstant);
  const limitTime = localTimeOf(limitInstant);
  const dateValue = valueOf(values, "endDate", savedEndDay);
  const timeValue = valueOf(values, "endTime", savedEndTime);
  const over =
    input.over12Hours ??
    (input.snapshot as ReviewSnapshot).timerReviewById?.[entry.id] ??
    entry.minutes > OVER_12_HOURS_MINUTES;
  const dateControl =
    `<input id="${escapeHtml(controlId(prefix, "endDate"))}" type="date" name="endDate" value="${escapeHtml(dateValue)}" min="${escapeHtml(startDay)}" max="${escapeHtml(limitDay)}" data-end-date>`;
  const timeControl =
    `<input id="${escapeHtml(controlId(prefix, "endTime"))}" type="time" name="endTime" value="${escapeHtml(timeValue)}" min="${escapeHtml(startDay === limitDay ? startTime : "00:00")}" max="${escapeHtml(limitDay === savedEndDay ? savedEndTime : "23:59")}" data-end-time>`;
  const startControl =
    `<input id="${escapeHtml(controlId(prefix, "startTime"))}" type="time" value="${escapeHtml(startTime)}" readonly aria-readonly="true" data-start-time>`;
  const warning =
    `<p class="te-callout te-warn" data-timer-warning${over ? "" : " hidden"} role="status">${icon("alert")}<span data-timer-warning-text>${escapeHtml(OVER_12_HOURS_WARNING)}</span></p>`;
  const note =
    `<p class="te-hint" data-correction-note hidden>Correcting the end time recalculates the minutes from an uninterrupted session; pauses still apply when the entry is saved.</p>`;
  return (
    `<div class="te-session" data-timer-session${dataAttr("data-start-offset-ms", String(startOffsetMs))}${dataAttr("data-start-ms", String(startInstant.getTime()))}${dataAttr("data-limit-ms", String(limitEpochMs))}${dataAttr("data-offset-intervals", JSON.stringify(intervals))}${dataAttr("data-start-date", startDay)}${dataAttr("data-stored-end-date", savedEndDay)}${dataAttr("data-stored-end-time", savedEndTime)}${dataAttr("data-limit-date", limitDay)}${dataAttr("data-limit-time", limitTime)}>` +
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

/**
 * The saved editor's previewed minutes: the committed count when the control
 * was omitted, and exactly the supplied control otherwise — a supplied blank
 * or invalid value stays unavailable rather than falling back to the record.
 */
function submittedMinutes(values: Readonly<Record<string, string>>, entry: TimeEntryView): number | null {
  const text = values["minutes"];
  return text === undefined ? entry.minutes : parsedMinutesText(text);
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
function amountReadout(decision: PreviewDecision): string {
  return (
    `<div class="te-readout">` +
    `<span>Rounded hours</span><b data-preview-hours>${escapeHtml(previewHoursText(decision))}</b>` +
    `<span>Amount</span><b data-preview-amount data-state="${decision.state === "priced" ? "priced" : decision.state === "unpriced" ? "unpriced" : "invalid"}">${escapeHtml(previewAmountText(decision))}</b>` +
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
  const fresh = input.values === undefined;
  const suppliedClient = values["clientId"] ?? "";
  const requestedEngagement = values["engagementId"] ?? "";
  const requestedClient = suppliedClient;
  const requestedProject = values["projectId"] ?? "";
  // Only a fresh editor defaults its client to the first visible one. Every
  // correction keeps the submitted selectors exactly as submitted.
  const clientId = fresh ? options.clients[0]?.id ?? "" : suppliedClient;
  // The explicitly compatible engagement is a visible engagement whose stored
  // client is the selected client; a missing client, a foreign or an
  // unavailable engagement is displayed as the empty choice and supplies no
  // pricing or rounding rule.
  const engagementOption = requestedEngagement === ""
    ? undefined
    : options.engagements.find((engagement) => engagement.id === requestedEngagement);
  // A visible submitted engagement stays selected while its client is still
  // missing, so the person can supply that client explicitly; an unavailable
  // or cross-client engagement is displayed as the empty choice. Pricing and
  // rounding come only from the explicitly compatible engagement.
  const shownEngagement =
    engagementOption !== undefined && (clientId === "" || engagementOption.clientId === clientId)
      ? engagementOption
      : undefined;
  const compatible =
    clientId !== "" && engagementOption !== undefined && engagementOption.clientId === clientId
      ? engagementOption
      : undefined;
  const engagementId = shownEngagement === undefined ? "" : shownEngagement.id;
  const projectOption = requestedProject === ""
    ? undefined
    : options.projects.find((project) => project.id === requestedProject);
  const unavailableProject = requestedProject !== "" && projectOption === undefined
    ? {
        id: requestedProject,
        name: input.snapshot.projects.find((project) => project.id === requestedProject)?.name ?? requestedProject,
      }
    : undefined;
  const owningEngagement = projectOption === undefined
    ? undefined
    : options.engagements.find((engagement) => engagement.id === projectOption.engagementId);
  const placementConflict =
    engagementOption !== undefined &&
    projectOption !== undefined &&
    owningEngagement !== undefined &&
    projectOption.engagementId !== engagementOption.id
      ? {
          projectId: projectOption.id,
          message: incompatibleProjectMessage(projectOption, owningEngagement, engagementOption),
        }
      : undefined;
  // The snapshot-derived placement reasons this refused form must show, in the
  // order the person meets them, each attached to its own control.
  const derived: DerivedCorrection[] = [];
  if (!fresh) {
    if (clientId === "") {
      const storedClient = requestedClient === "" ? undefined : input.snapshot.clients.find((client) => client.id === requestedClient);
      if (storedClient !== undefined) {
        derived.push({
          field: "clientId",
          message: unavailableClientMessage(storedClient.name),
          display: unavailableClientMessage(storedClient.name),
          identity: `missing:client:${requestedClient}`,
        });
      } else if (requestedEngagement !== "" || requestedProject !== "") {
        derived.push({
          field: "clientId",
          message: "Choose a client.",
          identity: "blank:clientId",
        });
      }
    } else if (engagementId === "") {
      const storedEngagement = requestedEngagement === "" || engagementOption !== undefined
        ? undefined
        : input.snapshot.engagements.find((engagement) => engagement.id === requestedEngagement);
      if (storedEngagement !== undefined) {
        derived.push({
          field: "engagementId",
          message: unavailableEngagementMessage(storedEngagement),
          display: unavailableEngagementMessage(storedEngagement),
          identity: `missing:engagement:${requestedEngagement}`,
        });
      } else if (engagementOption !== undefined) {
        const owner = options.clients.find((client) => client.id === engagementOption.clientId);
        const selectedClient = options.clients.find((client) => client.id === clientId);
        if (owner !== undefined && selectedClient !== undefined) {
          const foreign = foreignEngagementMessage(engagementOption, owner, selectedClient);
          derived.push({
            field: "engagementId",
            message: foreign,
            display: foreign,
            identity: `conflict:engagementId:${engagementOption.id}`,
          });
        } else {
          derived.push({
            field: "engagementId",
            message: "Choose an engagement for this client.",
            identity: "blank:engagementId",
          });
        }
      } else if (requestedEngagement !== "" && input.snapshot.engagements.every((engagement) => engagement.id !== requestedEngagement)) {
        derived.push({
          field: "engagementId",
          message: "Choose an available engagement.",
          display: "Choose an available engagement.",
          identity: `missing:engagement:${requestedEngagement}`,
        });
      } else {
        derived.push({
          field: "engagementId",
          message: "Choose an engagement for this client.",
          identity: "blank:engagementId",
        });
      }
    }
    if (unavailableProject !== undefined) {
      derived.push({
        field: "projectId",
        message: unavailableProjectMessage(unavailableProject),
        display: unavailableProjectMessage(unavailableProject),
        identity: `missing:project:${requestedProject}`,
      });
    }
    if (placementConflict !== undefined) {
      derived.push({
        field: "projectId",
        message: placementConflict.message,
        display: placementConflict.message,
        identity: `conflict:projectId:${placementConflict.projectId}`,
      });
    }
  }
  // Reconcile the structured placement failure the route caught with the
  // snapshot-derived correction of the same diagnostic identity and control.
  // The raw refusal stays the FieldError's `message` identity and the readable
  // reason becomes its `display`, so the alert states the reason once. Every
  // unrelated parser error keeps its own message and association, and every
  // independently discovered placement correction follows them.
  const rawSummary = input.summary ?? "";
  const rawIdentity = placementIdentity(input.diagnostic);
  // A structured refusal only names a derived correction when its control
  // association agrees: the diagnostic's own control must be the correction's
  // control, so a summary error on one control is never reconciled with the
  // reason derived for another.
  const matchedIdentity = rawIdentity === undefined
    ? undefined
    : derived.find(
        (candidate) =>
          candidate.identity === rawIdentity && candidate.field === placementFieldOf(input.diagnostic),
      );
  let summaryConsumed = false;
  const mergedErrors: FieldError[] = [];
  for (const fieldError of errors) {
    const summaryError = rawSummary !== "" && fieldError.message === rawSummary;
    const target = summaryError
      ? (matchedIdentity !== undefined && matchedIdentity.field === fieldError.field ? matchedIdentity : undefined) ??
        derived.find(
          (candidate) =>
            candidate.field === fieldError.field &&
            candidate.identity === missingIdentityFor(fieldError.field, values),
        ) ??
        derived.find((candidate) => candidate.field === fieldError.field && candidate.message === fieldError.message)
      : derived.find(
          (candidate) =>
            candidate.field === fieldError.field &&
            candidate.identity === rawIdentity &&
            candidate.message === fieldError.message,
        ) ??
        derived.find((candidate) => candidate.field === fieldError.field && candidate.message === fieldError.message);
    if (target === undefined) {
      mergedErrors.push(fieldError);
      continue;
    }
    if (summaryError && target === matchedIdentity) summaryConsumed = true;
    mergedErrors.push({ ...fieldError, display: target.display ?? target.message });
  }
  // A summary the listed errors never carried still names its own derived
  // correction, attached to the control the diagnostic actually names.
  if (
    rawSummary !== "" &&
    matchedIdentity !== undefined &&
    !summaryConsumed &&
    !mergedErrors.some((error) => error.message === rawSummary)
  ) {
    const value = values[matchedIdentity.field];
    mergedErrors.push({
      field: matchedIdentity.field,
      message: rawSummary,
      ...(value === undefined ? {} : { value }),
      display: matchedIdentity.display ?? matchedIdentity.message,
    });
    summaryConsumed = true;
  }
  for (const candidate of derived) {
    // The derived reason consumed by a reconciled refusal is represented by
    // that error alone; every independent correction follows.
    if (candidate === matchedIdentity && summaryConsumed) continue;
    const display = candidate.display ?? candidate.message;
    const existing = mergedErrors.findIndex(
      (error) => error.field === candidate.field && (error.display ?? error.message) === display,
    );
    if (existing >= 0) continue;
    mergedErrors.push(candidate);
  }
  const prepared: EditorInput = { ...input, errors: mergedErrors };
  const rule: RoundingRule = compatible?.roundingRule ?? DEFAULT_ROUNDING_RULE;
  const fallbackRate = compatible === undefined || compatible.applicableRate === null ? null : compatible.applicableRate;
  const defaultRate = fallbackRate === null ? "" : String(fallbackRate);
  const submittedRateText = values["rate"] ?? "";
  const overrideRate = submittedRateText === "" ? null : parsedRateText(submittedRateText);
  const effectiveRate = submittedRateText === "" ? fallbackRate : overrideRate;
  const minutes = parsedMinutesText(valueOf(values, "minutes", ""));
  const limits = newEditorLimits(input);
  const placement = renderPlacementMarkup(
    prepared,
    { clientId, engagementId, projectId: requestedProject },
    {
      ...(unavailableProject === undefined ? {} : { project: unavailableProject }),
      ...(placementConflict === undefined ? {} : { conflict: placementConflict }),
    },
    true,
    true,
  );
  const editable = renderEditableFields(prepared, "manual");
  const commit =
    `<div class="te-commit">` +
    `<button type="submit" name="action" value="confirm" class="action-primary">${icon("check")}<span>Confirm entry</span></button>` +
    `<button type="submit" name="action" value="draft" class="action-secondary"><span>Save draft</span></button>` +
    `<p class="te-hint">Drafts stay out of invoice totals.</p>` +
    `</div>`;
  const card = renderManualAmountCard(
    prepared,
    {
      clientId,
      engagementId,
      compatibleEngagementId: compatible?.id ?? "",
      options,
    },
    {
      rule,
      minutes,
      rateText: submittedRateText,
      rateValue: effectiveRate,
      commit,
    },
  );
  return (
    `<form method="post" action="${escapeHtml(TIME_ACTION_TARGETS["new-entry"])}" class="te-editor te-editor-manual" data-form data-time-editor data-mode="manual"${dataAttr("data-instance", prefix)}${dataAttr("data-rule", rule)}${dataAttr("data-default-rate", defaultRate)}${limitAttributes(limits)} novalidate>` +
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
  const values = input.values ?? {};
  const pricing = savedRatePricing(input, entry);
  const settings: RateLimits = input.snapshot.settings ?? {};
  const readout = savedRateReadout(entry, pricing, values, settings);
  const defaultRate = readout.defaultRate;
  const rule: RoundingRule = entry.roundingRule;
  const submittedMinutes = values["minutes"];
  const minutes = submittedMinutes === undefined
    ? entry.minutes
    : parsedMinutesText(submittedMinutes);
  const limits = savedEditorLimits(input, entry, pricing);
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
      rate: readout.effectiveRate,
      ...(pricing.engagementId === "" ? {} : { engagementId: pricing.engagementId, engagementName: pricing.engagementLabel }),
    },
    defaultRate,
    commit,
  );
  const rateAttrs = savedRateAttributes(pricing, values);
  return (
    `<form method="post" action="${escapeHtml(entryEditTarget(entry.id))}" class="te-editor te-editor-timer" data-form data-time-editor data-mode="timer"${dataAttr("data-instance", prefix)}${dataAttr("data-rule", rule)}${dataAttr("data-default-rate", defaultRate)}${rateAttrs}${limitAttributes(limits)} novalidate>` +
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
 * The root attributes that carry a saved editor's rate provenance: the
 * historical effective rate, the current applicable rate, and whether this
 * render is a correction of a submitted rate so browser initialization starts
 * from the submitted basis rather than the historical opening basis.
 */
function savedRateAttributes(pricing: SavedRatePricing, values: Readonly<Record<string, string>>): string {
  return (
    dataAttr("data-rate-saved", pricing.historicalRate === null ? "" : String(pricing.historicalRate)) +
    dataAttr("data-rate-historical", pricing.historicalRate === null ? "" : String(pricing.historicalRate)) +
    dataAttr("data-rate-current", pricing.currentRate === null ? "" : String(pricing.currentRate)) +
    // Marked where the editor is rendered: a blank rate from this editor keeps
    // the recorded historical basis, so the preview, the guidance and the
    // browser script read that one marker instead of inferring the adapter's
    // decision from the previously submitted controls.
    dataAttr("data-rate-preserves-recorded", pricing.keepsRecordedRate ? "true" : "false") +
    dataAttr("data-rate-historical-inherited", pricing.historicalInherited ? "true" : "false") +
    (pricing.manual ? " data-rate-manual" : "") +
    (values["rate"] === undefined ? "" : dataAttr("data-rate-submitted", "true"))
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
  const pricing = savedRatePricing(input, entry);
  const settings: RateLimits = input.snapshot.settings ?? {};
  const readout = savedRateReadout(entry, pricing, values, settings);
  const defaultRate = readout.defaultRate;
  const minutes = submittedMinutes(values, entry);
  const limits = savedEditorLimits(input, entry, pricing);
  const decision = previewDecision({
    rule: entry.roundingRule,
    minutes,
    minutesIntervals: limits.minutes,
    price: readout.effectiveRate,
    priceInvalid: readout.rateInvalid,
    priceIntervals: readout.rateIntervals,
  });
  const editable = renderEditableFieldsWithPricing(input, "review", pricing);
  const manualClass = pricing.manual ? " te-editor-manual" : "";
  const manualAttrs = pricing.manual ? dataAttr("data-saved-manual", "true") : "";
  const rateAttrs = savedRateAttributes(pricing, values);
  return (
    `<form method="post" action="${escapeHtml(entryEditTarget(entry.id))}" class="te-editor te-editor-review${manualClass}" data-form data-time-editor data-mode="review"${dataAttr("data-instance", prefix)}${dataAttr("data-rule", entry.roundingRule)}${dataAttr("data-default-rate", defaultRate)}${manualAttrs}${rateAttrs}${limitAttributes(limits)} novalidate>` +
    hiddenField("id", entry.id) +
    renderSummary(input) +
    savedScopeLine(input) +
    editable +
    amountReadout(decision) +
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
  const pricing = savedRatePricing(input, entry);
  const settings: RateLimits = input.snapshot.settings ?? {};
  const readout = savedRateReadout(entry, pricing, values, settings);
  const defaultRate = readout.defaultRate;
  const minutes = submittedMinutes(values, entry);
  const limits = savedEditorLimits(input, entry, pricing);
  const decision = previewDecision({
    rule: entry.roundingRule,
    minutes,
    minutesIntervals: limits.minutes,
    price: readout.effectiveRate,
    priceInvalid: readout.rateInvalid,
    priceIntervals: readout.rateIntervals,
  });
  const editable = renderEditableFieldsWithPricing(input, "dialog", pricing);
  const manualClass = pricing.manual ? " te-editor-manual" : "";
  const manualAttrs = pricing.manual ? dataAttr("data-saved-manual", "true") : "";
  const rateAttrs = savedRateAttributes(pricing, values);
  const timerControls = entry.source === "timer" && entry.startedAt !== undefined
    ? renderTimerSessionControls(input, entry)
    : "";
  const title = variant === "entry" ? "Edit time entry" : "Review draft";
  const closeControl = fragment
    ? richLink("#drafts", "te-xbtn ui-link", icon("close"), `${dataAttr("aria-label", "Close")}${dataAttr("data-fragment-close", entry.id)}`)
    : `<button type="button" class="te-xbtn" popovertarget="${escapeHtml(dialogId)}" aria-label="Close">${icon("close")}</button>`;
  const discard = pricing.manual && pricing.unpricedManual && fragment && variant === "entry"
    ? `<button type="reset" class="action-secondary" data-rate-reset>Discard changes</button>`
    : "";
  const actions = variant === "entry"
    ? stateSelection(input) +
      `<div class="te-commit te-pop-commit">` +
      `${discard}` +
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
    ? `class="te-dialog te-fragment${manualClass}"${dataAttr("data-fragment", entry.id)}`
    : `class="te-dialog${manualClass}" popover="auto"`;
  return (
    `<section id="${escapeHtml(dialogId)}" ${wrapper} aria-labelledby="${escapeHtml(titleId)}" data-time-editor data-mode="review"${dataAttr("data-dialog", prefix)}${dataAttr("data-instance", prefix)}${dataAttr("data-rule", entry.roundingRule)}${dataAttr("data-default-rate", defaultRate)}${manualAttrs}${rateAttrs}${limitAttributes(limits)}>` +
    `<div class="te-pane-title"><h2 id="${escapeHtml(titleId)}">${icon(variant === "entry" ? "edit" : "draft")}<span>${escapeHtml(title)}</span></h2>` +
    `${closeControl}</div>` +
    `<div class="te-pop-body">` +
    renderSummary(input) +
    savedScopeLine(input) +
    `<form method="post" action="${escapeHtml(entryEditTarget(entry.id))}" class="te-editor-pop" data-form novalidate>` +
    hiddenField("id", entry.id) +
    timerControls +
    editable +
    amountReadout(decision) +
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
