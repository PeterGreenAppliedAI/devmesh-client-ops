/**
 * Hierarchy pages: clients (list, create, view, edit), engagements and projects
 * (create, view, edit). Each page is server-rendered HTML built from the store's
 * snapshot; every write goes through the validated store methods, so an invalid
 * submission is refused by the store and never reaches disk.
 *
 * Pages are organised into sections so later work and history sections can be
 * added without changing the surrounding navigation, forms or child lists.
 */
import {
  dataAttr,
  escapeHtml,
  renderField,
  fieldErrorsForDiagnostic,
  FormError,
  redirect,
  renderForm,
  renderPage,
  recordPresentation,
  secondaryLink,
  richLink,
  uiLink,
  engagementRateHelpId,
  engagementRateExplanation,
  renderEngagementRateField,
  type EngagementFormPresentation,
  type FieldSpec,
  type FieldError,
  type FormPresentation,
  type RecordFormDefinition,
  type Page,
  type Redirect,
} from "./html.ts";
import { requireEntryRate, type RateLimits } from "./time-limits.ts";
import { isEffectivelyArchived } from "./archive.ts";
import {
  choiceDiagnostic,
  ENGAGEMENT_STATUSES,
  MissingRecordError,
  recordFieldDiagnostic,
  ROUNDING_RULES,
  ValidationError,
  type RecordFieldContext,
  type RecordFamily,
  type RoundingRule,
  type ValidationDiagnostic,
} from "./model.ts";
import { statusBadge } from "./ui-values.ts";
import { HISTORY_STYLE } from "./history-controls.ts";
import { scopedHistory, type ScopedHistory } from "./scoped-history.ts";
import type { HistoryPreferences } from "./history-preferences.ts";
import { collisionIds, numberedLabel } from "./record-labels.ts";
import { meetingLabels } from "./meeting-labels.ts";
import { icon, type IconName } from "./ui-icons.ts";
import { secondaryAddLink, pencilEditLink, primaryAddLink } from "./html.ts";
import { initialsOf, localCalendarToday } from "./dashboard.ts";
import { createStartHref } from "./create-start-pages.ts";
import { currentInstant, layoutContextFor } from "./layout.ts";
import { renderStartTimerDialog, renderTimerStart, startTimerTrigger } from "./time-components.ts";
import type {
  Client,
  ClientCreate,
  ClientEdit,
  Meeting,
  Engagement,
  EngagementCreate,
  EngagementEdit,
  Project,
  ProjectCreate,
  Snapshot,
  Store,
  Task,
  WorkItem,
} from "./store.ts";
import {
  cardPanel,
  engagementOnlyWork,
  itemEntries,
  openItemCount,
  profileFields,
  projectWork,
  recordPage,
  sectionPanel,
  taskEntries,
  taskStatusCounts,
  titleLink,
  workList,
  type PageSection,
  type WorkEntry,
} from "./work-pages.ts";
import { archiveControl, archiveNotice, archiveNoticeFor, visibleRecords } from "./archive-pages.ts";
import {
  clientMeetings,
  engagementImportHref,
  engagementMeetings,
  meetingList,
  projectImportHref,
  projectMeetings,
} from "./meeting-pages.ts";

/**
 * The client banner's decorative artwork: the reference `client.html`'s 240 by
 * 180 set of closely spaced contour paths, drawn inline on the hero itself. The
 * paths are generated from the reference's own sequence (one every five units
 * from its first to its last), so the fine line texture matches the mockup
 * without a second copy of thirty path strings. The artwork is decorative and
 * hidden from assistive technology; the stylesheet confines it to the trailing
 * edge behind the heading and keeps it independent of Home's featured tile.
 */
const CLIENT_WAVES: string = `<svg class="waves" viewBox="0 0 240 180" preserveAspectRatio="none" aria-hidden="true" focusable="false">${Array.from(
  { length: 31 },
  (_, index) => {
    const start = 30 + index * 5;
    return `<path d="M${start} -20 C${190 + index * 4} 48, ${5 + index * 6} 100, ${130 + index * 5} 200"/>`;
  },
).join("")}</svg>`;

/** A route's result: a page, or a fixed internal redirect after a write. */
export type HierarchyResult = Page | Redirect;

/** What a hierarchy route may read from an accepted request. */
export interface HierarchyRequest {
  readonly method: "GET" | "POST";
  /** The request path including any query string. */
  readonly path: string;
  /** The form fields of an accepted POST; empty for a GET. */
  readonly form: Readonly<Record<string, string>>;
  /**
   * The browser's decoded history visibility choices for this request, absent
   * when the route does not forward any. A route that reads it decides for
   * itself which of its lists apply the preference; a route that ignores it
   * keeps both choices off.
   */
  readonly history?: HistoryPreferences;
}

/** A guarded hierarchy route; `render` runs only after the request checks pass. */
export interface HierarchyRoute {
  readonly method: "GET" | "POST";
  render(request: HierarchyRequest): Promise<HierarchyResult> | HierarchyResult;
}

/** The route shape registered under one canonical hierarchy path. */
export interface HierarchyPathRoute {
  readonly get?: HierarchyRoute;
  readonly post?: HierarchyRoute;
}

/**
 * The hierarchy route table. Paths are canonical list/detail routes; new/edit
 * forms are explicit; POST actions are routed to the collection, record or new
 * endpoint they write. Every key is an exact path.
 */
export interface HierarchyRoutes {
  readonly clients: HierarchyPathRoute;
  readonly clientsNew: HierarchyPathRoute;
  readonly clientsRecord: HierarchyPathRoute;
  readonly clientsEdit: HierarchyPathRoute;
  readonly clientEngagementsNew: HierarchyPathRoute;
  readonly engagementsNew: HierarchyPathRoute;
  readonly engagementsRecord: HierarchyPathRoute;
  readonly engagementsEdit: HierarchyPathRoute;
  readonly engagementProjectsNew: HierarchyPathRoute;
  readonly projectsNew: HierarchyPathRoute;
  readonly projectsRecord: HierarchyPathRoute;
  readonly projectsEdit: HierarchyPathRoute;
}

/** The fixed paths the hierarchy table registers, used for matching. */
export type HierarchyPath =
  | "/clients"
  | "/clients/new"
  | "/clients/:id"
  | "/clients/:id/edit"
  | "/clients/:id/engagements/new"
  | "/engagements/new"
  | "/engagements/:id"
  | "/engagements/:id/edit"
  | "/engagements/:id/projects/new"
  | "/projects/new"
  | "/projects/:id"
  | "/projects/:id/edit";

/**
 * Match a request path against the hierarchy route patterns. Returns the
 * matched pattern and its record id (an empty string for list and new routes),
 * or null for a non-hierarchy path, so an unregistered path is refused before
 * any handler runs. A query string is never part of a match: a child form's
 * parent is carried in the path, not in a query.
 */
export function matchHierarchyPath(
  path: string,
): { readonly pattern: HierarchyPath; readonly id: string } | null {
  const pathname = path.split("?")[0];
  if (pathname === "/clients") return { pattern: "/clients", id: "" };
  const parts = pathname.split("/").slice(1);
  // A trailing slash leaves an empty segment, which names no record.
  if (parts.some((part) => part === "")) return null;
  if (parts.length === 2 && parts[0] === "clients" && parts[1] === "new") {
    return { pattern: "/clients/new", id: "" };
  }
  // The new engagement and project endpoints. Their GET forms live under the
  // parent (see below); these paths take the POST that writes the record.
  if (parts.length === 2 && parts[0] === "engagements" && parts[1] === "new") {
    return { pattern: "/engagements/new", id: "" };
  }
  if (parts.length === 2 && parts[0] === "projects" && parts[1] === "new") {
    return { pattern: "/projects/new", id: "" };
  }
  // A client's new-engagement form; the client id is the parent in the path.
  if (parts.length === 4 && parts[0] === "clients" && parts[1] !== "new" && parts[2] === "engagements" && parts[3] === "new") {
    return { pattern: "/clients/:id/engagements/new", id: parts[1] };
  }
  // An engagement's new-project form; the engagement id is the parent.
  if (parts.length === 4 && parts[0] === "engagements" && parts[1] !== "new" && parts[2] === "projects" && parts[3] === "new") {
    return { pattern: "/engagements/:id/projects/new", id: parts[1] };
  }
  if (parts.length === 2 && isFamily(parts[0]) && parts[1] !== "new") {
    return { pattern: `/${parts[0]}/:id` as HierarchyPath, id: parts[1] };
  }
  if (parts.length === 3 && isFamily(parts[0]) && parts[1] !== "new" && parts[2] === "edit") {
    return { pattern: `/${parts[0]}/:id/edit` as HierarchyPath, id: parts[1] };
  }
  return null;
}

function isFamily(segment: string | undefined): segment is "clients" | "engagements" | "projects" {
  return segment === "clients" || segment === "engagements" || segment === "projects";
}

/** Pick the registered route for a matched pattern from the table. */
export function routeForPattern(
  routes: HierarchyRoutes,
  pattern: HierarchyPath,
  method: "GET" | "POST",
): HierarchyRoute | undefined {
  const slot = slotFor(routes, pattern);
  return method === "POST" ? slot.post : slot.get;
}

function slotFor(routes: HierarchyRoutes, pattern: HierarchyPath): HierarchyPathRoute {
  switch (pattern) {
    case "/clients":
      return routes.clients;
    case "/clients/new":
      return routes.clientsNew;
    case "/clients/:id":
      return routes.clientsRecord;
    case "/clients/:id/edit":
      return routes.clientsEdit;
    case "/clients/:id/engagements/new":
      return routes.clientEngagementsNew;
    case "/engagements/new":
      return routes.engagementsNew;
    case "/engagements/:id":
      return routes.engagementsRecord;
    case "/engagements/:id/edit":
      return routes.engagementsEdit;
    case "/engagements/:id/projects/new":
      return routes.engagementProjectsNew;
    case "/projects/new":
      return routes.projectsNew;
    case "/projects/:id":
      return routes.projectsRecord;
    case "/projects/:id/edit":
      return routes.projectsEdit;
  }
}

/** A record id from the path that names no record in the store. */
function findRecord<T extends { readonly id: string }>(
  items: readonly T[],
  rawId: string,
  kind: RecordFamily,
): T {
  let id: string;
  try {
    id = decodeURIComponent(rawId);
  } catch {
    // A malformed escape names no record: it is a missing record, not a
    // malformed request, and without a decoded id there is no exact identity
    // for a structured diagnostic.
    throw new MissingRecordError(`No ${kind} with id ${JSON.stringify(rawId)}`);
  }
  const found = items.find((item) => item.id === id);
  if (found === undefined) {
    throw new MissingRecordError(`No ${kind} with id ${JSON.stringify(id)}`, undefined, {
      kind: "missing_record",
      family: kind,
      id,
    });
  }
  return found;
}

/**
 * The record id from a detail, edit or child-new path such as
 * `/clients/client-1`, `/clients/client-1/edit` or
 * `/engagements/engagement-1/projects/new`. The path was matched by the server
 * before dispatch, so its shape is one of the fixed patterns.
 */
function idFromPath(path: string): string {
  const parts = path.split("?")[0].split("/").slice(1);
  // The family is the first segment, the record id the second.
  if (parts[0] === "clients" || parts[0] === "engagements" || parts[0] === "projects") {
    return parts[1] ?? "";
  }
  throw new MissingRecordError("No record for that path");
}

/** The statuses offered in a select control. */
const STATUS_OPTIONS: readonly { readonly value: string; readonly label: string }[] =
  ENGAGEMENT_STATUSES.map((status) => ({ value: status, label: status }));

/**
 * The six client profile text controls the create and edit handlers accept, in
 * the shared field order. One tuple, so the two allowlists cannot drift apart.
 */
const CLIENT_TEXT_FIELDS = [
  "name",
  "background",
  "contacts",
  "stakeholders",
  "requirements",
  "objectives",
] as const;

const CLIENT_FIELDS: readonly FieldSpec[] = [
  { name: "name", label: "Name", required: true },
  {
    name: "hourlyRate",
    label: "Hourly rate ($)",
    type: "number",
    decimal: true,
    optional: true,
  },
  { name: "background", label: "Background", type: "textarea", optional: true },
  { name: "contacts", label: "Contacts", type: "textarea", optional: true },
  { name: "stakeholders", label: "Stakeholders", type: "textarea", optional: true },
  { name: "requirements", label: "Requirements", type: "textarea", optional: true },
  { name: "objectives", label: "Objectives", type: "textarea", optional: true },
];

/** The readable wording each stored rounding rule is offered under. */
const ROUNDING_RULE_OPTIONS: readonly { readonly value: string; readonly label: string }[] =
  ROUNDING_RULES.map((rule) => ({
    value: rule,
    label: { none: "None", quarter_hour: "Quarter hour", half_hour: "Half hour", whole_hour: "Whole hour" }[rule],
  }));

/** The rounding rule an engagement defaults to when none is chosen. */
const DEFAULT_ROUNDING_RULE: RoundingRule = "quarter_hour";

const ENGAGEMENT_FIELDS: readonly FieldSpec[] = [
  { name: "name", label: "Name", required: true },
  { name: "objectives", label: "Objectives", type: "textarea", optional: true },
  {
    name: "status",
    label: "Status",
    type: "select",
    options: STATUS_OPTIONS,
    enumOptions: true,
    presentation: { badge: true },
  },
  {
    name: "hourlyRate",
    label: "Hourly rate ($, optional)",
    type: "number",
    decimal: true,
    optional: true,
  },
  {
    name: "roundingRule",
    label: "Rounding rule",
    type: "select",
    options: ROUNDING_RULE_OPTIONS,
    value: DEFAULT_ROUNDING_RULE,
  },
];

const PROJECT_FIELDS: readonly FieldSpec[] = [
  { name: "name", label: "Name", required: true },
  { name: "objectives", label: "Objectives", type: "textarea", optional: true },
  {
    name: "status",
    label: "Status",
    type: "select",
    options: STATUS_OPTIONS,
    enumOptions: true,
    presentation: { badge: true },
  },
];

/**
 * The presentation of each record form, defined once per family: the ordered
 * groups its controls are shown under and the wording of its one filled button
 * in each mode. A route supplies the presentation of the mode it renders, so a
 * family's GET and its correction page share one definition. The groups name
 * the controls the existing field definitions supply, so the profile views and
 * the stored values are untouched; only the form's layout and wording change.
 */
const CLIENT_FORM: RecordFormDefinition = {
  groups: [
    {
      legend: "Client details",
      fields: ["name", "hourlyRate", "background", "contacts", "stakeholders", "requirements", "objectives"],
    },
  ],
  labels: { create: "Add client", save: "Save client" },
};
const ENGAGEMENT_FORM: RecordFormDefinition = {
  groups: [
    {
      legend: "Engagement details",
      fields: ["name", "objectives", "status", "hourlyRate", "roundingRule"],
    },
  ],
  labels: { create: "Add engagement", save: "Save engagement" },
};
const PROJECT_FORM: RecordFormDefinition = {
  groups: [{ legend: "Project details", fields: ["name", "objectives", "status"] }],
  labels: { create: "Create project", save: "Save project" },
};

// The presentation each route renders: the family's groups with the wording of
// the mode it shows. The GET and the correction page of one mode ask for the
// same value, so they can never drift apart.
const CLIENT_CREATE = recordPresentation(CLIENT_FORM, "create");
const CLIENT_SAVE = recordPresentation(CLIENT_FORM, "save");

/**
 * The rate help shown under a client form's rate control, per mode. The create
 * wording explains the inherited default; the edit wording adds clearing and
 * the fact that past entries keep the prices they were recorded with.
 */
const CLIENT_RATE_HELP_CREATE =
  "Engagements without their own rate use this rate. Leave blank for no default, or enter 0 for $0.00.";
const CLIENT_RATE_HELP_EDIT =
  "Engagements without their own rate use this rate. Leave blank to clear it, or enter 0 for $0.00. Past entries keep their prices.";

/**
 * The client form's own presentation for one mode: the shared record wording,
 * the Cancel destination (the list on add, the encoded detail on edit), the
 * archive-derived Status word and the mode's rate help. Built once per form so
 * the GET page and its correction page share one definition.
 */
function clientPresentation(
  mode: "create" | "edit",
  cancelHref: string,
  archived: boolean,
): FormPresentation {
  return {
    ...recordPresentation(CLIENT_FORM, mode === "create" ? "create" : "save"),
    client: {
      mode,
      cancelHref,
      statusLabel: archived ? "Archived" : "Active",
      help: mode === "create" ? CLIENT_RATE_HELP_CREATE : CLIENT_RATE_HELP_EDIT,
    },
  };
}
const ENGAGEMENT_CREATE = recordPresentation(ENGAGEMENT_FORM, "create");
const ENGAGEMENT_SAVE = recordPresentation(ENGAGEMENT_FORM, "save");

/**
 * The engagement card presentation, built once from the resolved parent client
 * so the fresh form and its refused submission share one definition. Add is the
 * default; a stored engagement passes it explicitly, which selects the Edit
 * save wording, the Edit heading, the encoded engagement detail URL for Cancel
 * and the edit-only historical-price note. The linked parent's identity and
 * nullable dollar rate always come from the resolved client.
 */
function engagementPresentation(
  client: Client,
  stored?: Engagement,
): FormPresentation & { readonly engagement: EngagementFormPresentation } {
  const base = stored === undefined ? ENGAGEMENT_CREATE : ENGAGEMENT_SAVE;
  const lastSegment = stored === undefined ? encodeURIComponent(client.id) : encodeURIComponent(stored.id);
  const cancelHref = stored === undefined
    ? `/clients/${encodeURIComponent(client.id)}`
    : `/engagements/${lastSegment}`;
  return {
    ...base,
    engagement: {
      heading: stored === undefined ? base.submitLabel ?? "Add engagement" : "Edit engagement",
      clientId: client.id,
      clientName: client.name,
      clientRate:
        typeof client.hourlyRate === "number" && Number.isFinite(client.hourlyRate) ? client.hourlyRate : null,
      cancelHref,
      historicalNote: stored !== undefined,
    },
  };
}
const PROJECT_CREATE = recordPresentation(PROJECT_FORM, "create");
const PROJECT_SAVE = recordPresentation(PROJECT_FORM, "save");

// The page, form and list helpers now live in `work-pages.ts` so the work
// pages and the hierarchy pages render with the same escaped helpers.
export type { PageSection } from "./work-pages.ts";

/** The sentence shown when the workspace has no visible clients. */
const NO_CLIENTS_SENTENCE = "No clients in this workspace yet.";

/** A number-first human tally: `2 open tasks`, `1 task in progress`, `0 waiting tasks`. */
function tallyPhrase(count: number, singular: string, plural: string): string {
  return `${count} ${count === 1 ? singular : plural}`;
}

/** The readable label of each task status, in workflow order. */
const STATUS_COUNT_LABELS: Readonly<Record<string, string>> = {
  open: "Open",
  in_progress: "In progress",
  waiting: "Waiting",
  done: "Done",
};

/**
 * One scope's four labelled task counts: each count leads its status's own
 * written label and colour, so a tally is read as words rather than inferred
 * from a colour or a stored token. Zero counts are shown, exactly as the
 * compact tally phrase shows them elsewhere.
 */
function labelledCounts(
  rows: readonly { readonly label: string; readonly count: number }[],
  scope: "project" | "engagement",
): string {
  return `<ul class="counts" data-count-scope="${scope}">${rows
    .map(
      (row) =>
        `<li data-value="${escapeHtml((row.label ?? "").toLowerCase())}"><strong>${row.count}</strong>${statusBadge((row.label ?? "").toLowerCase())}</li>`,
    )
    .join("")}</ul>`;
}

/** The open work-item tally of one scope, number-first. */
function openItemPhrase(count: number): string {
  return `<p data-tally="open-items">${escapeHtml(tallyPhrase(count, "open work item", "open work items"))}</p>`;
}

/**
 * The prerequisite sentence of an archived client: every list of creatable
 * records names the existing `Restore` control in the page's own Record
 * management section instead of offering a scoped chooser, because a hidden
 * client's children stay hidden until it is restored.
 */
const RESTORE_PREREQUISITE =
  "Use the Restore control in Record management before adding to this archived client.";

/** The client profile fields, read-only, in the order the Profile section shows them. */
const CLIENT_PROFILE_FIELDS: readonly FieldSpec[] = CLIENT_FIELDS.filter((field) =>
  ["background", "contacts", "stakeholders", "requirements", "objectives"].includes(field.name),
);

/** The scope sentence beside the Profile rate row. */
const CLIENT_PROFILE_RATE_SCOPE = "For engagements without their own rate.";

/** The inline rate editor's help: clearing, zero and historical prices. */
const CLIENT_PROFILE_RATE_HELP =
  "Leave blank to clear the rate. Enter 0 for $0.00. Past entries keep their prices.";

/**
 * The Profile card's always-present rate row: the Hourly rate label, the
 * displayed amount (`$120.00`) or `Not set`, and a native disclosure that opens
 * the in-place editor. Closing the disclosure is the Cancel: it is the summary
 * toggle itself, so it sends nothing. The editor is its own POST form carrying
 * only the hidden identity and the optional dollar input, so it submits
 * through the existing `/clients/:id/edit` handler without touching any other
 * field or the archive state. The displayed value and the editor start from the
 * same stored rate through `clientEditValues`, so the two never disagree.
 */
function clientProfileRate(client: Client, editHref: string): string {
  const rate = clientEditValues(client)["hourlyRate"];
  const state = rate === undefined ? "unset" : "set";
  const shown = rate === undefined ? "Not set" : `$${rate}`;
  return [
    `<div class="profile-rate" data-profile-rate data-rate-state="${state}">`,
    `<span class="rate-name" data-fact="rate-name">${escapeHtml("Hourly rate")}</span>`,
    `<details class="rate-change" data-rate-change>`,
    `<summary><span class="rate-value" data-fact="rate-value" data-rate-state="${state}">${escapeHtml(shown)}</span><span class="edit-rate">${icon("edit")}<span>Edit rate</span></span><span class="edit-cancel">Cancel</span></summary>`,
    `<form class="inline-rate" data-rate-form method="post" action="${escapeHtml(editHref)}">`,
    `<input type="hidden" name="id" value="${escapeHtml(client.id)}">`,
    `<label class="rate-label" for="client-profile-rate">${escapeHtml("Hourly rate ($)")} <span>(optional)</span></label>`,
    `<div class="rate-input-line"><div class="rate-field"><span aria-hidden="true">$</span><input id="client-profile-rate" name="hourlyRate" type="text" inputmode="decimal" value="${escapeHtml(rate ?? "")}" aria-describedby="client-profile-rate-help"></div><button type="submit" class="action-primary">${escapeHtml("Save rate")}</button></div>`,
    `<p class="rate-help" data-fact="rate-help" id="client-profile-rate-help">${escapeHtml(CLIENT_PROFILE_RATE_HELP)}</p>`,
    "</form>",
    "</details>",
    `<p class="rate-help" data-fact="rate-scope">${escapeHtml(CLIENT_PROFILE_RATE_SCOPE)}</p>`,
    "</div>",
  ].join("");
}

/**
 * The client's Profile body: the always-visible Hourly rate row first, then the
 * nonblank read-only values of Background, Contacts, Stakeholders, Requirements
 * and Objectives in that field order. Trimming only decides whether a value
 * counts as blank; each populated value is passed through unchanged to the
 * shared escaped display renderer, so the stored text is escaped exactly once.
 * The definition list is appended only when it has a populated fact; the rate
 * row alone keeps Profile meaningful for a client with no text profile.
 */
function clientProfile(client: Client, editHref: string): string {
  const values = client as unknown as Readonly<Record<string, string | undefined>>;
  const filled = CLIENT_PROFILE_FIELDS.filter((field) => (values[field.name] ?? "").trim() !== "");
  const facts = filled.length === 0 ? "" : profileFields(filled, client);
  // The client page divides its facts into label-over-value rows, so the pairs
  // sit inside one marked profile block rather than a bare list.
  return `<div class="profile" data-fact="profile">${clientProfileRate(client, editHref)}${facts}</div>`;
}

/** The prerequisite of a list whose scope is an archived client. */
function restorePrerequisite(): string {
  return `<p>${escapeHtml(RESTORE_PREREQUISITE)}</p>`;
}

/**
 * One nested section of a page section: a heading and its body, as its own
 * `<section>`. A caller that supplies the heading's own action group gets the
 * heading and those controls in one wrapping header, so a project group reads
 * as a titled card with its controls beside its title; a caller without one
 * keeps the plain heading exactly as before.
 */
function nested(title: string, body: string, marker = "", action = ""): string {
  const extra = marker === "" ? "" : ` ${marker}`;
  const head =
    action === ""
      ? `<h2>${escapeHtml(title)}</h2>`
      : `<div class="group-head" data-group-head><h2>${escapeHtml(title)}</h2>${action}</div>`;
  return `<section${extra}>${head}${body}</section>`;
}

/**
 * A card head's trailing action group: the trusted link fragments one section
 * offers, wrapped so they align and wrap together rather than running into the
 * heading. The fragments are renderer output, never stored text.
 */
function headerActions(...actions: readonly string[]): string {
  return `<div class="header-actions" data-header-actions>${actions.join("\n")}</div>`;
}

/**
 * One segmented header action group: the same trusted link fragments as
 * `headerActions`, wrapped so the panel head draws one joined control bar with
 * its own dividers.
 */
function segmentedActions(...actions: readonly string[]): string {
  return `<div class="header-actions tools" data-header-actions>${actions.join("\n")}</div>`;
}

/**
 * One decorative engagement glyph, marked with the same `IconName` that drew it
 * so a reader can name the cue beside the word it accompanies. The wrapper is
 * `aria-hidden`, so assistive technology never announces the graphic.
 */
function markedGlyph(name: IconName): string {
  return `<span class="glyph" data-icon="${escapeHtml(name)}" aria-hidden="true">${icon(name)}</span>`;
}

/**
 * One engagement project control: its short visible label with the project's
 * own escaped name in the accessible name, so repeated project actions stay
 * distinguishable to assistive technology.
 */
function projectQualifiedLink(
  href: string,
  label: string,
  accessibleName: string,
  fixedClass: string,
  glyph: string,
): string {
  return richLink(
    href,
    fixedClass,
    `${glyph}<span>${escapeHtml(label)}</span>`,
    dataAttr("aria-label", accessibleName),
  );
}

/**
 * One counted engagement work family: a marked section whose toolbar carries the
 * family's own heading, its visible quantity over the complete eligible
 * selection, and the remembered preference switch counted from the finished
 * subset. The active rows lead the section and the revealed history follows.
 */
function countedHistory(
  title: string,
  quantity: number,
  level: "h3" | "h4",
  family: "tasks" | "work-items",
  list: ScopedHistory,
): string {
  return [
    `<section data-work-family="${escapeHtml(family)}">`,
    `<div class="group-toolbar" data-group-toolbar><${level}>${escapeHtml(title)} <span class="quantity" data-quantity>${quantity}</span></${level}>${list.switch}</div>`,
    list.active,
    list.history,
    `</section>`,
  ].join("");
}

/** The shared settings one engagement work scope hands to both its families. */
interface EngagementWorkScopeSettings {
  readonly today: string;
  readonly preferences: HistoryPreferences;
  readonly returnTo: string;
  readonly level: "h3" | "h4";
  readonly taskTitle: string;
  readonly itemTitle: string;
  readonly taskScope: string;
  readonly itemScope: string;
}

/**
 * One engagement work scope's tasks then work items, each family assembled by
 * the shared scoped-history helper from its complete eligible selection. A
 * family with any eligible record keeps its heading and counted switch, so a
 * finished-only family stays discoverable; an empty scope answers the one
 * sentence the caller names.
 */
function engagementWorkScope(
  tasks: readonly Task[],
  items: readonly WorkItem[],
  settings: EngagementWorkScopeSettings,
  empty: string,
): string {
  const families: string[] = [];
  if (tasks.length > 0) {
    const list = scopedHistory({
      family: "task",
      records: tasks,
      today: settings.today,
      preferences: settings.preferences,
      returnTo: settings.returnTo,
      scope: settings.taskScope,
    });
    families.push(countedHistory(settings.taskTitle, tasks.length, settings.level, "tasks", list));
  }
  if (items.length > 0) {
    const list = scopedHistory({
      family: "work-item",
      records: items,
      today: settings.today,
      preferences: settings.preferences,
      returnTo: settings.returnTo,
      scope: settings.itemScope,
    });
    families.push(countedHistory(settings.itemTitle, items.length, settings.level, "work-items", list));
  }
  return families.length === 0 ? `<p>${escapeHtml(empty)}</p>` : families.join("\n");
}

/**
 * One engagement project group: its named head, the project's own three
 * controls, its totals immediately beneath the head and then its populated
 * work families or the one empty sentence.
 */
function engagementProjectGroup(
  project: Project,
  store: Store,
  clientId: string,
  engagementId: string,
  today: string,
  preferences: HistoryPreferences,
  returnTo: string,
  scopeName: string,
): string {
  const work = projectWork(store, clientId, engagementId, project.id);
  const headingId = `project-heading-${project.id}`;
  const name = project.name;
  const head = [
    `<div class="group-head" data-group-head>`,
    `<h3 id="${escapeHtml(headingId)}"><span class="level">${escapeHtml("Project")}</span> ${escapeHtml(name)}</h3>`,
    headerActions(
      projectQualifiedLink(
        `/projects/${encodeURIComponent(project.id)}`,
        "Open project",
        `Open project ${name}`,
        "ui-link open-project",
        markedGlyph("open-folder"),
      ),
      projectQualifiedLink(
        createStartHref("task", { kind: "project", id: project.id }),
        "Add task",
        `Add task to ${name}`,
        "secondary-add ui-link",
        markedGlyph("plus"),
      ),
      projectQualifiedLink(
        createStartHref("work-item", { kind: "project", id: project.id }),
        "Add work item",
        `Add work item to ${name}`,
        "secondary-add ui-link",
        markedGlyph("plus"),
      ),
    ),
    `</div>`,
  ].join("");
  const totals = `<section data-tally-block="project"><h4>${escapeHtml("Project totals")}</h4>${scopeTally(
    store,
    clientId,
    { engagementId, projectId: project.id },
    "project",
  )}</section>`;
  const body = engagementWorkScope(
    work.tasks,
    work.items,
    {
      today,
      preferences,
      returnTo,
      level: "h4",
      taskTitle: "Tasks",
      itemTitle: "Work items",
      taskScope: `Tasks in project ${scopeName}`,
      itemScope: `Work items in project ${scopeName}`,
    },
    "No tasks or work items recorded yet.",
  );
  // Emptiness is decided from the project's own eligible selection before the
  // history preferences hide finished rows, so a project holding only a done
  // task still carries its totals while a project with no work at all can be
  // compacted on phones by the marker alone.
  const empty = work.tasks.length === 0 && work.items.length === 0;
  const emptyMark = empty ? " data-project-empty" : "";
  return `<section aria-labelledby="${escapeHtml(headingId)}" data-project-scope="${escapeHtml(project.id)}"${emptyMark}>${head}${totals}${body}</section>`;
}

/**
 * One compact hierarchy row: a linked record's own name and its status badge.
 * The row is marked with the record's stored id where it is rendered, so two
 * records that share a name stay distinguishable and a reader ties every row
 * to the record it draws.
 */
function statusRow(
  id: string,
  href: string,
  name: string,
  status: string,
  marker = "",
): string {
  const extra = marker === "" ? "" : ` ${marker}`;
  return `<li class="row" data-row data-record-id="${escapeHtml(id)}"${extra}>${uiLink(href, name)} ${statusBadge(status)}</li>`;
}

/** A compact linked list, or the scope's own sentence when it has none. */
function rowsOr(rows: readonly string[], empty: string): string {
  return rows.length === 0
    ? `<p>${escapeHtml(empty)}</p>`
    : `<ul class="rows">${rows.join("\n")}</ul>`;
}

/**
 * The Clients collection: one icon-headed directory card whose header carries
 * the principal `Add client` action, then the visible clients as compact linked
 * rows in stored order -- or the existing empty sentence inside that same card,
 * so the action is offered whether or not the workspace has a client yet.
 */
function clientsListPage(snapshot: Snapshot): Page {
  // Effectively archived clients are hidden from the normal list; an archived
  // client stays reachable through its own URL and the Archived page.
  const clients = visibleRecords(snapshot, snapshot.clients);
  // Two active clients sharing a name would otherwise be indistinguishable in
  // the directory, so each colliding row carries its stable, id-derived
  // reference. A name that is unique in the visible list stays plain.
  const collisions = collisionIds(clients);
  const rows = clients.map((client) => {
    const label = collisions.has(client.id) ? numberedLabel("Client", client.id, client.name) : client.name;
    return `<li class="row" data-row data-record-id="${escapeHtml(client.id)}">${uiLink(`/clients/${encodeURIComponent(client.id)}`, label)}</li>`;
  });
  const body = [
    `<div data-collection-action="clients">${panelWith(
      {
        // The card names its own contents rather than repeating the page's one
        // heading, so the directory reads as one section under `Clients`.
        title: "Client directory",
        icon: "clients",
        action: primaryAddLink("/clients/new", "Add client"),
        body:
          rows.length === 0
            ? `<p data-collection-empty="clients">${escapeHtml(NO_CLIENTS_SENTENCE)}</p>`
            : `<ul class="rows" data-collection="clients">${rows.join("\n")}</ul>`,
      },
      { marker: 'data-client-directory', className: "collection-panel client-directory" },
    )}</div>`,
  ].join("\n");
  return renderPage("Clients", body);
}

/** An engagement's new-engagement prerequisite: the client's own creation form. */
function newEngagementHref(clientId: string): string {
  return `/clients/${encodeURIComponent(clientId)}/engagements/new`;
}

/** A scoped new-project form under one engagement. */
function newProjectHref(engagementId: string): string {
  return `/engagements/${encodeURIComponent(engagementId)}/projects/new`;
}

/**
 * One populated open work-item category of the client page: its marker key
 * where it is rendered, the stored kind it selects, its visible heading, its
 * own decorative glyph and the card class it is drawn in. The order of the
 * categories is the order a reader meets their cards or headings, so the
 * selection reads them in that order instead of in the order the records
 * happen to be stored.
 */
interface WorkCategory {
  readonly slug: string;
  readonly kind: string;
  readonly title: string;
  readonly icon: IconName;
  readonly className: string;
}

/** The six open work-item categories of the client page, in fixed order. */
const CLIENT_WORK_CATEGORIES: readonly WorkCategory[] = [
  { slug: "open-blockers", kind: "blocker", title: "Open blockers", icon: "alert", className: "client-blockers" },
  { slug: "open-questions", kind: "question", title: "Open questions", icon: "items", className: "client-questions" },
  { slug: "open-follow-ups", kind: "follow_up", title: "Open follow-ups", icon: "arrow", className: "client-follow-ups" },
  { slug: "open-commitments", kind: "commitment", title: "Open commitments", icon: "items", className: "client-commitments" },
  { slug: "open-waiting-items", kind: "waiting", title: "Open waiting items", icon: "clock", className: "client-waiting" },
  { slug: "decisions", kind: "decision", title: "Decisions", icon: "decision", className: "client-decisions" },
];
/** The blocker card the Work stack leads with after Current tasks. */
const CLIENT_BLOCKER_CATEGORY = CLIENT_WORK_CATEGORIES[0]!;
/** The Decisions card the Meetings stack closes with, carrying Add work item. */
const CLIENT_DECISION_CATEGORY = CLIENT_WORK_CATEGORIES[CLIENT_WORK_CATEGORIES.length - 1]!;
/** The remaining open categories, grouped inside the shared Work items card. */
const CLIENT_GROUP_CATEGORIES: readonly WorkCategory[] = CLIENT_WORK_CATEGORIES.filter(
  (category) => category !== CLIENT_BLOCKER_CATEGORY && category !== CLIENT_DECISION_CATEGORY,
);

/** One category's own open entries, keeping the store's order. */
function categoryEntries(open: readonly WorkEntry[], category: WorkCategory): readonly WorkEntry[] {
  return open.filter((entry) => entry.kind === category.kind);
}

/**
 * One populated open category band inside the combined Work items card: an
 * icon-led heading band, then that category's own rows in the shared work-row
 * presentation. The group carries its own marker key, so a reader picks a
 * category by that key rather than by its position among the headings or by
 * slicing the page between two heading strings. Only populated categories are
 * ever rendered, so a category never states its own emptiness beside a heading.
 */
function workCategoryGroup(
  category: WorkCategory,
  entries: readonly WorkEntry[],
  today: string,
): string {
  const body = workList("/items", entries, { today, editName: true, clientRow: true });
  return [
    `<section data-work-group="${escapeHtml(category.slug)}">`,
    `<h3 class="kind-title">${icon(category.icon)}${escapeHtml(category.title)}</h3>`,
    body,
    "</section>",
  ].join("");
}

/**
 * The grouped presentation of the client's remaining open work items: the
 * ordered open entries are filtered by each non-card category in turn and only
 * the populated categories render, each with its own heading band and rows.
 * Blockers and decisions have their own cards and are never repeated here.
 */
function clientWorkGroups(open: readonly WorkEntry[], today: string): string {
  return CLIENT_GROUP_CATEGORIES.map((category) => ({
    category,
    entries: categoryEntries(open, category),
  }))
    .filter((group) => group.entries.length > 0)
    .map((group) => workCategoryGroup(group.category, group.entries, today))
    .join("\n");
}

/**
 * One project's Work panel list: its Tasks then its Work items, each family
 * built by the shared scoped-history helper from that family's complete
 * eligible records. A family that has any eligible record keeps its heading and
 * its counted switch, with its active rows first and its remembered history
 * directly beneath them; a family with no eligible record at all is omitted. A
 * panel whose two families are both empty states the one plain sentence.
 */
function projectWorkPanel(
  tasks: readonly Task[],
  items: readonly WorkItem[],
  today: string,
  preferences: HistoryPreferences,
  returnTo: string,
): string {
  if (tasks.length === 0 && items.length === 0) {
    return `<p>${escapeHtml("No tasks or work items recorded yet.")}</p>`;
  }
  const taskList = scopedHistory({
    family: "task",
    records: tasks,
    today,
    preferences,
    returnTo,
    scope: "project Tasks",
    projectTasks: true,
  });
  const itemList = scopedHistory({
    family: "work-item",
    records: items,
    today,
    preferences,
    returnTo,
    scope: "project Work items",
  });
  const families: string[] = [];
  if (tasks.length > 0) {
    families.push(
      nested(
        "Tasks",
        `${taskList.active}${taskList.history}`,
        'data-work-family="tasks"',
        `<div class="group-toolbar" data-group-toolbar>${taskList.switch}</div>`,
      ),
    );
  }
  if (items.length > 0) {
    families.push(
      nested(
        "Work items",
        `${itemList.active}${itemList.history}`,
        'data-work-family="work-items"',
        `<div class="group-toolbar" data-group-toolbar>${itemList.switch}</div>`,
      ),
    );
  }
  return families.join("\n");
}

/**
 * One scope's tally: the four labelled task counts in workflow order and the
 * open work-item sentence beneath them, both read through the shared helpers
 * so the engagement page's tallies cannot drift from the project page's.
 */
function scopeTally(
  store: Store,
  clientId: string,
  selection: { readonly engagementId: string; readonly projectId?: string },
  scope: "project" | "engagement",
): string {
  return [
    labelledCounts(taskStatusCounts(store, clientId, selection), scope),
    openItemPhrase(openItemCount(store, clientId, selection)),
  ].join("\n");
}

/**
 * The client's Work and Meetings panels, matching the approved client mockup's
 * component for component. Current tasks always renders (the Work jump needs a
 * stable destination whatever the task count) and leads the Work stack with the
 * client's one Add task chooser, its counted Show done switch and the shared
 * grouped history of the client's done tasks. Beneath it a populated Open
 * blockers card is drawn as its own icon-led card in the left column, while the
 * other open kinds keep their grouped bands inside the one Work items card,
 * which owns the counted Show closed switch followed by the client's one
 * guarded primary Add work item link and the one chronological history across
 * every closed kind. The Meetings stack holds the meeting history with the
 * client's one Add meeting chooser, then the Decisions card retaining its rows
 * or its quiet guidance without a creation action of its own. Each card carries its own marker key where it is
 * rendered, so a reader picks a card by that key rather than by its position on
 * the page. The Work stack carries the `#work` destination and the Meetings
 * stack carries `#meetings`.
 */
function clientWorkPanels(
  tasks: readonly Task[],
  items: readonly WorkItem[],
  choosers: { readonly task: string; readonly item: string },
  today: string,
  preferences: HistoryPreferences,
  returnTo: string,
  meetings: readonly Meeting[],
  meetingChooser: string,
): string {
  const taskList = scopedHistory({
    family: "task",
    records: tasks,
    today,
    preferences,
    returnTo,
    scope: "client Tasks",
    editName: true,
  });
  const itemList = scopedHistory({
    family: "work-item",
    records: items,
    today,
    preferences,
    returnTo,
    scope: "client Work items",
    editName: true,
    renderActive: (open) => clientWorkGroups(open, today),
  });
  // The history controls' one local stylesheet travels with the Work stack:
  // it is placed inside the first card's body so it never precedes the page's
  // banner and never becomes a child of the page's own grid.
  const currentTasksBody = [
    `<style>${HISTORY_STYLE}</style>`,
    taskList.active === "" ? `<p>${escapeHtml("No current tasks.")}</p>` : taskList.active,
    taskList.history,
  ].join("\n");
  const currentTasksPanel = panelWith(
    {
      title: "Current tasks",
      icon: "tasks",
      action: [
        taskList.switch,
        choosers.task === "" ? "" : primaryAddLink(choosers.task, "Add task"),
      ].join(""),
      body: currentTasksBody,
    },
    { marker: 'data-work-group="current-tasks"', className: "client-work" },
  );
  // The open categories are read once from the store's own items and split into
  // the two cards the approved mockup draws in different columns — Open
  // blockers beneath Current tasks and Decisions beneath Meetings — and the
  // other kinds that keep their grouped bands inside the one Work items card.
  // Only populated categories render rows, so no category states emptiness
  // beside a heading it does not have.
  const openEntries = itemEntries(items.filter((item) => item.state !== "closed"));
  const blockerEntries = categoryEntries(openEntries, CLIENT_BLOCKER_CATEGORY);
  const decisionEntries = categoryEntries(openEntries, CLIENT_DECISION_CATEGORY);
  const blockerCards =
    blockerEntries.length === 0
      ? ""
      : panelWith(
          {
            title: CLIENT_BLOCKER_CATEGORY.title,
            icon: CLIENT_BLOCKER_CATEGORY.icon,
            action: "",
            body: workList("/items", blockerEntries, { today, editName: true, clientRow: true }),
          },
          {
            marker: `data-work-group="${escapeHtml(CLIENT_BLOCKER_CATEGORY.slug)}"`,
            className: CLIENT_BLOCKER_CATEGORY.className,
          },
        );
  const groupedBands = clientWorkGroups(openEntries, today);
  // The panel's body is one of four statements and is assembled once here, so
  // desktop, phone and preference-return requests share it: the populated
  // grouped bands when any remain, the quiet emptiness sentence when the client
  // has no open work item at all, and otherwise — blockers and decisions only —
  // the one sentence naming the separate cards that hold those open rows, in
  // the order those cards are met. The closed history is appended after it, so
  // the explanation stays independent of the closed count and the remembered
  // preference.
  const destinations = [
    blockerEntries.length === 0 ? "" : CLIENT_BLOCKER_CATEGORY.title,
    decisionEntries.length === 0 ? "" : CLIENT_DECISION_CATEGORY.title,
  ].filter((title) => title !== "");
  const openItemsSentence =
    openEntries.length === 0
      ? "No open work items."
      : `Open items are listed under ${destinations.join(" and ")}.`;
  const workItemsBody = [
    groupedBands === "" ? `<p>${escapeHtml(openItemsSentence)}</p>` : groupedBands,
    itemList.history,
  ]
    .filter((part) => part !== "")
    .join("\n");
  // The one Work items card owns the shared Show closed switch followed by the
  // client's one guarded primary Add work item link, grouped beside the heading
  // in the header's action group, over the one chronological history across
  // every closed kind and the grouped bands of the remaining populated kinds, so
  // a closed kind still lives in one place even though its open rows are drawn
  // in their own cards above. The creation link sits outside the history form.
  const workItemsPanel = panelWith(
    {
      title: "Work items",
      icon: "items",
      action: headerActions(
        itemList.switch,
        choosers.item === "" ? "" : primaryAddLink(choosers.item, "Add work item"),
      ),
      body: workItemsBody,
    },
    { marker: 'data-work-group="work-items"', className: "client-items" },
  );
  const meetingsPanel = panelWith(
    {
      title: "Meetings",
      icon: "meeting",
      action: meetingChooser === "" ? "" : secondaryAddLink(meetingChooser, "Add meeting"),
      body: meetingList(meetings, { editName: true, clientRow: true }),
    },
    { marker: 'data-panel="meetings"', className: "client-meetings" },
  );
  // Decisions is the right column's closing card: it retains its own decision
  // rows, or states its one quiet guidance sentence when no decision is open,
  // and carries no creation action — the client's one Add work item lives in
  // the Work items header.
  const decisionsPanel = panelWith(
    {
      title: CLIENT_DECISION_CATEGORY.title,
      icon: CLIENT_DECISION_CATEGORY.icon,
      action: "",
      body:
        decisionEntries.length === 0
          ? `<p>${escapeHtml("No decisions recorded yet.")}</p>`
          : workList("/items", decisionEntries, { today, editName: true, clientRow: true }),
    },
    {
      marker: `data-work-group="${escapeHtml(CLIENT_DECISION_CATEGORY.slug)}"`,
      className: CLIENT_DECISION_CATEGORY.className,
    },
  );
  // Two sibling wrappers, never nested in one another: the Work stack carries
  // the `#work` destination (Current tasks leads it, the populated Open
  // blockers card follows, and one Work items card carries the remaining
  // populated bands and the shared closed history) and the Meetings stack
  // carries `#meetings` (Meetings leads it, Decisions closes it). The page puts both of them, and the Profile and Engagements
  // panels, in one flow container whose columns continue independently at a
  // desktop width, so a long engagement list never pushes Current tasks down
  // and a long work list never widens the meetings column.
  return [
    `<div class="client-stack client-work-area" id="work">${[currentTasksPanel, blockerCards, workItemsPanel].filter((part) => part !== "").join("\n")}</div>`,
    `<div class="client-stack client-meeting-area" id="meetings">${[meetingsPanel, decisionsPanel].join("\n")}</div>`,
  ].join("\n");
}

/**
 * One client card: its icon-led heading with the optional action beside it, then
 * the card's body. The card carries the panel marker the page's reader scopes by
 * and the same `panel` surface every other card on the page uses, so the icons,
 * headings and actions of Profile, Engagements, Current tasks, Meetings and
 * Decisions are declared once here instead of at each render site. The card
 * markup itself is the shared renderer's, so the client profile and the five
 * record detail pages cannot drift apart.
 */
function panelWith(
  card: {
    readonly title: string;
    readonly icon: IconName;
    readonly action: string;
    readonly body: string;
  },
  options: { readonly marker?: string; readonly className?: string } = {},
): string {
  return cardPanel(card, options);
}

/**
 * The one engagement row of a client's Engagements section: the linked
 * engagement and its stored status, then that engagement's own visible projects
 * with their statuses, its own labelled task tally (zero counts included) and
 * its own new-project action. Everything inside the row is narrowed by the
 * engagement's stored id, so two engagements that share a name keep separate
 * projects, counts and creation destinations.
 */
function clientEngagementRow(
  engagement: Engagement,
  projects: readonly Project[],
  counts: readonly { readonly label: string; readonly count: number }[],
  store: Store,
  clientId: string,
  visibleTasks: readonly Task[],
  showEngagementTally: boolean,
): string {
  const href = `/engagements/${encodeURIComponent(engagement.id)}`;
  // One labelled project card per visible project: the folder glyph, the
  // linked name and stored status, then that project's own four labelled task
  // counts, computed from its own scope so a sibling's tasks never leak in.
  const projectRows = projects.map((project) => {
    const projectCounts = taskStatusCounts(store, clientId, {
      engagementId: engagement.id,
      projectId: project.id,
    });
    // The card opens on its `Project` label, states the folder-and-name heading
    // opposite the stored status, then prints the project's own four labelled
    // counts inside the card. The li keeps the original row hooks (`data-row`
    // and the escaped `data-record-id`) so existing readers still tie the card
    // to its stored project.
    return [
      `<li class="project" data-row="" data-project-row="" data-record-id="${escapeHtml(project.id)}">`,
      `<p class="eyebrow">${escapeHtml("Project")}</p>`,
      `<div class="eng-title project-head" data-value="${escapeHtml(project.status)}"><h4>${icon("folder")}${uiLink(
        `/projects/${encodeURIComponent(project.id)}`,
        project.name,
      )}</h4>${statusBadge(project.status)}</div>`,
      `<p class="caption" data-fact="project-counts-label">${escapeHtml("Task counts")}</p>`,
      // The tally's own wrapper names the card it belongs to, so the width the
      // card leaves for the four tracks is read from the element that carries
      // them rather than inferred from the page's nesting.
      `<div data-fact="project-counts" data-project-counts>${labelledCounts(projectCounts, "project")}</div>`,
      "</li>",
    ].join("\n");
  });
  // The engagement's own tally is rendered beside its projects only when its
  // scope is genuinely wider than the project cards: zero or several visible
  // projects, or a visible task that belongs to the engagement itself rather
  // than to any project. A single project covering every visible task already
  // states the four counts once, so the engagement never repeats them.
  const tallyBlock = showEngagementTally
    ? [
        `<p class="caption" data-fact="tally-label">${escapeHtml("Engagement task counts")}</p>`,
        `<div data-fact="tally">${labelledCounts(counts, "engagement")}</div>`,
      ].join("")
    : "";
  // Every part below is rendered unconditionally: the linked engagement, its
  // projects (or its own missing-project sentence), its tally when its scope is
  // wider than a single project, and the scoped Add project. The row never
  // decides whether a child-creation action belongs on the page — the owning
  // client section does.
  const content = [
    `<div class="eng-title" data-fact="name" data-value="${escapeHtml(engagement.status)}"><h3>${uiLink(
      href,
      engagement.name,
    )}</h3>${statusBadge(engagement.status)}</div>`,
    projects.length === 0
      ? `<p>${escapeHtml("No projects yet.")}</p>`
      : `<ul class="projects">${projectRows.join("\n")}</ul>`,
    tallyBlock,
    `<div data-fact="add-project">${secondaryAddLink(newProjectHref(engagement.id), "Add project")}</div>`,
  ];
  // The row is marked with the engagement's own stored id where it is
  // rendered, so a reader (or a test) can tie every nested project, tally and
  // destination inside it to that id directly, instead of inferring the scope
  // from the row's position or from the name it happens to repeat.
  return `<li class="row"><div class="row-content engagement-content" data-engagement-id="${escapeHtml(
    engagement.id,
  )}">${content.join("\n")}</div></li>`;
}

/**
 * The one h1 of the client page, in the composed client header: decorative
 * initials, the Client profile label, the shell's own heading, the workflow
 * status, the visible-engagement count and the trailing Edit client action.
 * The shell builds and escapes the heading itself and hands it here, so the
 * stored name arrives as the page's single h1 and never as an attribute or a
 * second copy of the title.
 */
function clientHeader(
  initials: string,
  status: string,
  engagementCount: number,
  editHref: string,
  heading: string,
  startTrigger = "",
): string {
  return [
    '<header class="client-header client-hero" data-client-header>',
    CLIENT_WAVES,
    `<span class="hero-initial" aria-hidden="true" data-fact="initials">${escapeHtml(initials)}</span>`,
    '<div class="client-head-text">',
    '<p class="client-type">Client profile</p>',
    heading,
    `<p class="client-meta" data-client-meta><span data-fact="status" data-value="${escapeHtml(status)}">${statusBadge(status)}</span><span data-fact="engagement-count">${escapeHtml(
      tallyPhrase(engagementCount, "visible engagement", "visible engagements"),
    )}</span></p>`,
    "</div>",
    startTrigger === ""
      ? pencilEditLinkNamed(editHref, "Edit client")
      : `<div class="record-actions" data-record-actions>${startTrigger}${pencilEditLinkNamed(editHref, "Edit client")}</div>`,
    "</header>",
  ].join("\n");
}

/**
 * The hero's Edit control: one outlined secondary action carrying the pencil
 * glyph and the readable `Edit client` label, so the action is named in words
 * the page's own reader can look up and a screen reader hears it too.
 */
function pencilEditLinkNamed(href: string, label: string): string {
  return richLink(href, "action-secondary ui-link record-edit", `${icon("edit")}<span>${escapeHtml(label)}</span>`);
}

/**
 * The client detail page: the composed client header and its jump bar, then
 * the Profile and Engagements pair, the Work and Meetings panels and finally
 * Record management. Every selector is narrowed by this client id, so a
 * sibling client's records never appear in the lists, histories or counts.
 */
/**
 * Qualify one hierarchy history's displayed meetings: the presentation-copy
 * mapping every client, engagement and project Meetings panel shares. The
 * caller passes its already selected, visible and ordered meetings plus the
 * request snapshot; `meetingLabels` decides collisions only inside that one
 * supplied history, and each returned copy differs from its stored record in
 * its title alone. Escaping, ordering, links and the stored record are the
 * existing renderers' own business.
 */
function labelledMeetingHistory(meetings: readonly Meeting[], snapshot: Snapshot): readonly Meeting[] {
  const labels = meetingLabels(meetings, snapshot);
  return meetings.map((meeting) => ({ ...meeting, title: labels.get(meeting.id) ?? meeting.title }));
}

function clientShowPage(
  client: Client,
  snapshot: Snapshot,
  store: Store,
  preferences: HistoryPreferences = { showDone: false, showClosed: false },
): Page {
  const clientId = client.id;
  const now = currentInstant(() => new Date());
  const today = localCalendarToday(now);
  // An archived client's choosers are dead ends: the scoped Add destinations
  // refuse a hidden client, so the page offers no child-creation action and its
  // management section names the Restore control once instead.
  const archived = isEffectivelyArchived(snapshot, client);
  const engagements = visibleRecords(
    snapshot,
    snapshot.engagements.filter((engagement) => engagement.clientId === clientId),
  );
  // One Set of this client's visible engagement ids, so each project's
  // membership is a lookup rather than a scan of the engagement list.
  const engagementIds = new Set(engagements.map((engagement) => engagement.id));
  const projects = visibleRecords(
    snapshot,
    snapshot.projects.filter((project) => engagementIds.has(project.engagementId)),
  );
  const tasks = visibleRecords(snapshot, store.listTasks({ clientId }));
  const items = visibleRecords(snapshot, store.listItems({ clientId }));

  // The client-wide choosers are restricted to this client's own engagements;
  // an archived client has none of them and states the restore prerequisite in
  // its management section instead. The client's Work section renders its two
  // work actions here, where the archived decision is made, so the renderer
  // below never has to guard a chooser that cannot exist.
  const meetingHref = archived ? "" : createStartHref("meeting", { kind: "client", id: clientId });

  // Every rendered engagement row has a project destination: a client with no
  // visible engagement renders no row at all, so an archived client's rows
  // never reach this renderer. Child creation is withheld where the client
  // sections own that decision, not inferred inside the row.
  const engagementRows = engagements.map((engagement) => {
    const engagementProjects = projects.filter((project) => project.engagementId === engagement.id);
    const projectIds = new Set(engagementProjects.map((project) => project.id));
    const engagementTasks = tasks.filter((task) => task.engagementId === engagement.id);
    const directTasks = engagementTasks.filter(
      (task) => task.projectId === undefined || !projectIds.has(task.projectId),
    );
    // The engagement's own tally is shown beside its project cards only when
    // its scope is wider than the single project card that would otherwise
    // state the same four counts: no visible project, several of them, or a
    // visible task that belongs to the engagement itself.
    const showEngagementTally = engagementProjects.length !== 1 || directTasks.length > 0;
    return clientEngagementRow(
      engagement,
      engagementProjects,
      taskStatusCounts(store, clientId, { engagementId: engagement.id }),
      store,
      clientId,
      engagementTasks,
      showEngagementTally,
    );
  });

  const editHref = `/clients/${encodeURIComponent(clientId)}/edit`;
  const profileSection: PageSection = { title: "Profile", body: clientProfile(client, editHref) };

  // An active client with no visible engagement gets its one Add engagement
  // action and the one prerequisite sentence that says why it cannot add
  // projects yet, never a second empty sentence beside them; an archived client
  // keeps the plain empty sentence because its management section states how to
  // restore it.
  const emptyEngagements = archived
    ? `<p>${escapeHtml("No engagements yet.")}</p>`
    : `<p>${escapeHtml("Add an engagement before adding projects.")}</p>`;
  const engagementSection: PageSection = {
    title: "Engagements",
    body: [
      engagements.length === 0
        ? emptyEngagements
        : `<ul class="rows engagements">${engagementRows.join("\n")}</ul>`,
    ].join("\n"),
  };

  // The client's meetings panel qualifies two identical meetings the same way
  // the workspace Meetings table does, so a visitor can tell the title and its
  // pencil apart before opening either. The labels are presentation copies only:
  // the stored records and the edit form's title stay untouched.
  const labelledMeetings = labelledMeetingHistory(clientMeetings(store, clientId), snapshot);

  const managementSection: PageSection = {
    title: "Record management",
    body: [
      archiveNotice(snapshot, client, { family: "clients" }),
      archiveControl("clients", client.id, client.archived === true, { label: "Archive client" }),
      archived ? restorePrerequisite() : "",
    ]
      .filter((part) => part !== "")
      .join("\n"),
  };

  const boardHref = `/clients/${encodeURIComponent(clientId)}/kanban`;
  // The scoped Start timer: one prefix for the trigger and the dialog it opens,
  // the client placed by its own id so the shared resolver offers the sole
  // visible engagement or both choices when the client has several. An
  // effectively archived client starts nothing and keeps only its Edit control.
  const timerPrefix = `client-${clientId}`;
  const clientTimer = archived
    ? undefined
    : renderTimerStart({ snapshot, now, prefix: timerPrefix }, { clientId });
  // The one client detail path every remembered switch on this page returns
  // to after storing its choice, built once so the two switches cannot drift.
  const returnTo = `/clients/${encodeURIComponent(clientId)}`;

  // The labelled jump bar follows the header, and each in-page destination is
  // a fragment on a real section below: Profile and Engagements share the pair
  // `#profile`, Current tasks carries `#work` (and stays rendered when it is
  // empty, so the jump always lands somewhere) and the Meetings stack carries
  // `#meetings`. The Client board is the existing encoded client board route.
  const jumpBar = [
    '<nav class="client-jump" aria-label="Client sections">',
    uiLink("#profile", "Profile"),
    uiLink("#work", "Work"),
    uiLink("#meetings", "Meetings"),
    richLink(
      boardHref,
      "board-link ui-link",
      `${icon("board")}<span>${escapeHtml("Client board")}</span>${icon("arrow")}`,
    ),
    "</nav>",
  ].join("\n");

  // The composed page body: the jump bar, then one flow container whose four
  // children follow the document order the phone reads — Profile, Engagements,
  // the Work stack and the Meetings stack — and which at a desktop width lets its
  // two columns continue independently. Profile stays the `#profile`
  // destination and keeps the same `data-panel` marker. Record management
  // follows the container and is last.
  const body = [
    jumpBar,
    '<div class="detail-grid hierarchy-detail client-pair client-grid">',
    panelWith(
      { title: "Profile", icon: "clients", action: "", body: profileSection.body },
      { marker: 'id="profile" data-panel="profile"' },
    ),
    panelWith(
      {
        title: "Engagements",
        icon: "items",
        action: archived ? "" : secondaryAddLink(newEngagementHref(clientId), "Add engagement"),
        body: engagementSection.body,
      },
      { marker: 'data-panel="engagements"' },
    ),
    clientWorkPanels(
      tasks,
      items,
      {
        task: archived ? "" : createStartHref("task", { kind: "client", id: clientId }),
        item: archived ? "" : createStartHref("work-item", { kind: "client", id: clientId }),
      },
      today,
      preferences,
      returnTo,
      labelledMeetings,
      meetingHref,
    ),
    "</div>",
    // Record management is the page's footer, not a sixth card: an ordinary
    // section heading over the archive disclosure, whose own summary carries
    // the archive glyph and the `Archive client` label beside it. The archived
    // client's restore control stays in the same place, in the same section.
    sectionPanel(managementSection, {
      marker: 'data-panel="record-management"',
      className: "records client-management",
    }),
    clientTimer?.dialog ?? "",
  ].join("\n");

  return renderPage(client.name, body, {
    ...layoutContextFor(`/clients/${encodeURIComponent(clientId)}`, snapshot),
    renderHeading: (heading) =>
      clientHeader(
        initialsOf(client.name),
        archived ? "archived" : "active",
        engagements.length,
        editHref,
        heading,
        clientTimer?.trigger ?? "",
      ),
    ...(clientTimer === undefined ? {} : { editor: true }),
  });
}

/**
 * The engagement detail page: the summary first, then Details, Projects, Work,
 * Meetings and Record management. Work shows the engagement-only tasks and
 * items, then each visible project's own lists, so a project task is never
 * listed twice.
 */
function engagementShowPage(
  engagement: Engagement,
  snapshot: Snapshot,
  store: Store,
  preferences: HistoryPreferences = {
    showDone: false,
    showClosed: false,
  },
): Page {
  const client = findRecord(snapshot.clients, engagement.clientId, "client");
  const clientId = client.id;
  const engagementId = engagement.id;
  const now = currentInstant(() => new Date());
  const today = localCalendarToday(now);
  const returnTo = `/engagements/${encodeURIComponent(engagementId)}`;
  const projects = visibleRecords(
    snapshot,
    snapshot.projects.filter((project) => project.engagementId === engagementId),
  );
  const only = engagementOnlyWork(store, clientId, engagementId);
  // Repeated project names in one engagement scope cannot be told apart by name
  // alone, so each colliding visible project qualifies its switch scope with
  // its stored identifier.
  const nameCollisions = collisionIds(projects);
  const scopeNameOf = (project: Project): string =>
    nameCollisions.has(project.id) ? `${project.name} (${project.id})` : project.name;
  const taskHref = createStartHref("task", { kind: "engagement", id: engagementId });
  const itemHref = createStartHref("work-item", { kind: "engagement", id: engagementId });
  const meetingHref = createStartHref("meeting", { kind: "engagement", id: engagementId });

  const archivedEngagement = isEffectivelyArchived(snapshot, engagement);
  const encodedEngagement = encodeURIComponent(engagementId);
  const detailsAction = `/engagements/${encodedEngagement}/edit`;
  // Both rendered editors — the Details terms form and the header popover —
  // show the stored engagement and its owning client from this one snapshot, so
  // each prints the saved own rate to two places independently of the other's
  // unsaved controls.
  const editValues = engagementEditValues({ ...engagement, id: engagementId });
  const rateField = ENGAGEMENT_FIELDS.find((field) => field.name === "hourlyRate");
  const ruleField = ENGAGEMENT_FIELDS.find((field) => field.name === "roundingRule");
  const termsPresentation = engagementPresentation(client, engagement).engagement;
  const termsHelpId = engagementRateHelpId("terms-");
  const editHelpId = engagementRateHelpId("edit-");
  // The engagement's inline terms form: only the hidden identity and the two
  // pricing controls, posting through the same edit handler as the full form.
  // The shared rate control and explanation identify which price is in effect;
  // the client fallback is presentation only and never a submitted field.
  const termsForm = [
    `<form method="post" action="${escapeHtml(detailsAction)}" class="billing" data-form data-engagement-terms novalidate>`,
    `<input type="hidden" name="id" value="${escapeHtml(engagementId)}">`,
    `<div class="rate-fields" data-rate-fields>`,
    rateField === undefined ? "" : renderEngagementRateField(rateField, editValues, [], "terms-"),
    ruleField === undefined ? "" : renderField(ruleField, editValues, "terms-"),
    `</div>`,
    engagementRateExplanation(termsPresentation, termsHelpId),
    `<div class="rate-note" data-rate-note>`,
    `<p>${escapeHtml("Existing entries keep their rate.")}</p>`,
    `<button type="submit" class="action-secondary">${escapeHtml("Save changes")}</button>`,
    `</div>`,
    `</form>`,
  ].join("\n");

  const objectives = engagement.objectives.trim();
  const detailsSection: PageSection = {
    title: "Details",
    icon: "scope",
    body: [
      objectives === ""
        ? `<p>${escapeHtml("No objectives recorded yet.")}</p>`
        : `<dl><dt>${escapeHtml("Objectives")}</dt><dd>${escapeHtml(engagement.objectives)}</dd></dl>`,
      termsForm,
    ].join("\n"),
  };

  // The header's ordered actions: a filled play Start timer then the pencil
  // Edit engagement disclosure, both scoped to this engagement. An effectively
  // archived engagement hides the scoped timer, since the shared placement
  // controls exclude archived records.
  const timerPrefix = `engagement-${engagementId}`;
  const editPopoverId = `${timerPrefix}-edit`;
  const editTrigger =
    `<button type="button" class="tw-trigger tw-plain record-edit" popovertarget="${escapeHtml(editPopoverId)}" data-edit-engagement` +
    `${dataAttr("data-edit-href", detailsAction)}${dataAttr("aria-label", "Edit engagement")}>` +
    `${icon("edit")}<span>${escapeHtml("Edit engagement")}</span></button>`;
  const headerAction = archivedEngagement
    ? editTrigger
    : `${startTimerTrigger(timerPrefix)}${editTrigger}`;
  // The header popover: the same stored values and the same shared rate control
  // and explanation as Details, under its own `edit-` identities so both forms
  // keep distinct labels, help associations and placeholder-state switches.
  // Its Cancel dismisses without writing and its submit posts to the same edit
  // handler, whose correction page renders the full form on refusal.
  const editDialog = [
    `<section id="${escapeHtml(editPopoverId)}" class="tw-dialog te-dialog" popover="auto" aria-labelledby="${escapeHtml(`${editPopoverId}-title`)}" data-edit-dialog>`,
    `<div class="te-pane-title"><h2 id="${escapeHtml(`${editPopoverId}-title`)}">${icon("edit")}<span>${escapeHtml("Edit engagement")}</span></h2>`,
    `<button type="button" class="te-xbtn" popovertarget="${escapeHtml(editPopoverId)}" aria-label="Close">${icon("close")}</button></div>`,
    `<form method="post" action="${escapeHtml(detailsAction)}" class="tw-form" data-form novalidate>`,
    `<input type="hidden" name="id" value="${escapeHtml(engagementId)}">`,
    `<div class="tw-pop-body"><div class="tw-fields">`,
    ...ENGAGEMENT_FIELDS.filter((field) => field.name !== "hourlyRate" && field.name !== "roundingRule").map(
      (field) => `<div class="tw-field tw-wide">${renderField(field, editValues, "edit-")}</div>`,
    ),
    rateField === undefined ? "" : `<div class="tw-field">${renderEngagementRateField(rateField, editValues, [], "edit-")}</div>`,
    ruleField === undefined ? "" : `<div class="tw-field">${renderField(ruleField, editValues, "edit-")}</div>`,
    `</div>`,
    engagementRateExplanation(termsPresentation, editHelpId),
    `<p class="tw-sub">${escapeHtml("Changes to the rate apply only to new entries.")}</p></div>`,
    `<div class="tw-actions-bar">`,
    `${richLink(detailsAction, "action-secondary ui-link", "Open the full edit form")}`,
    `<button type="button" class="action-secondary" popovertarget="${escapeHtml(editPopoverId)}" data-edit-cancel>${escapeHtml("Cancel")}</button>`,
    `<button type="submit" class="action-primary">${icon("check")}<span>${escapeHtml("Save engagement")}</span></button>`,
    `</div></form></section>`,
  ].join("");
  const timerDialog = archivedEngagement
    ? ""
    : renderStartTimerDialog({ snapshot, now, prefix: timerPrefix }, { clientId, engagementId });

  const projectRows = projects.map((project) =>
    statusRow(
      project.id,
      `/projects/${encodeURIComponent(project.id)}`,
      project.name,
      project.status,
      'data-project-row=""',
    ),
  );
  const projectSection: PageSection = {
    title: "Projects",
    icon: "folder",
    action: headerActions(secondaryAddLink(newProjectHref(engagementId), "Add project")),
    body: rowsOr(projectRows, "No projects yet."),
  };

  // Each visible project keeps its own named group: its own heading carries
  // the Project label above the escaped name, its three scoped controls follow
  // beside it, its Project totals sit immediately beneath the head and its
  // populated histories (or the one empty sentence) come last, so a project
  // task is never counted against the engagement twice.
  const projectSections = projects.map((project) =>
    engagementProjectGroup(
      project,
      store,
      clientId,
      engagementId,
      today,
      preferences,
      returnTo,
      scopeNameOf(project),
    ),
  );

  // The projectless work keeps its own subordinate families beneath the Work
  // heading, each with its own heading quantity and counted switch.
  const projectlessWork = engagementWorkScope(
    only.tasks,
    only.items,
    {
      today,
      preferences,
      returnTo,
      level: "h3",
      taskTitle: "Tasks without a project",
      itemTitle: "Work items without a project",
      taskScope: "Tasks without a project",
      itemScope: "Work items without a project",
    },
    "No tasks or work items without a project.",
  );

  // Work opens on the engagement-wide tally: the projectless tasks and every
  // visible project's tasks counted once each, ahead of the projectless
  // families and then the project groups in their existing order.
  const workSection: PageSection = {
    title: "Work",
    icon: "tasks",
    action: segmentedActions(
      primaryAddLink(taskHref, "Add task"),
      secondaryAddLink(itemHref, "Add work item"),
    ),
    body: [
      `<style>${HISTORY_STYLE}</style>`,
      `<div class="scope-tally" data-tally-block="engagement"><h3 class="tally-heading">${escapeHtml("Task counts")}</h3>${scopeTally(store, clientId, { engagementId }, "engagement")}</div>`,
      projectlessWork,
      ...projectSections,
    ].join("\n"),
  };

  const meetings = labelledMeetingHistory(engagementMeetings(store, clientId, engagementId), snapshot);
  // The engagement history is inclusive: its engagement-only meetings and its
  // projects' meetings, each once, in the dated tile rows the client profile
  // draws with their named pencil.
  const meetingSectionContent: PageSection = {
    title: "Meetings",
    icon: "meeting" as const,
    action: segmentedActions(
      secondaryAddLink(meetingHref, "Add meeting"),
      richLink(
        engagementImportHref(engagement.id),
        "ui-link",
        `${markedGlyph("upload")}<span>${escapeHtml("Import transcript")}</span>`,
      ),
    ),
    body: meetingList(meetings, { editName: true, clientRow: true }),
  };

  const managementSection: PageSection = {
    title: "Record management",
    icon: "archive",
    body: [
      archiveNotice(snapshot, engagement, { family: "engagements" }),
      archiveControl("engagements", engagement.id, engagement.archived === true),
    ]
      .filter((part) => part !== "")
      .join("\n"),
  };

  return recordPage({
    title: engagement.name,
    family: "Engagement",
    icon: "clients",
    facts: [
      { label: "Status", value: statusBadge(engagement.status) },
      {
        label: "Projects",
        value: escapeHtml(tallyPhrase(projects.length, "visible project", "visible projects")),
      },
      {
        label: "Board",
        value: uiLink(`/engagements/${encodeURIComponent(engagementId)}/kanban`, "Engagement board"),
      },
    ],
    editHref: `/engagements/${encodeURIComponent(engagementId)}/edit`,
    editLabel: "Edit engagement",
    headerAction,
    after: `${timerDialog}${editDialog}`,
    sections: [detailsSection, projectSection, workSection, meetingSectionContent, managementSection],
    layout: {
      ...layoutContextFor(`/engagements/${encodeURIComponent(engagementId)}`, snapshot),
      ...(archivedEngagement ? {} : { editor: true }),
    },
    gridClass: " hierarchy-detail engagement-detail",
    spanLast: true,
  });
}

/**
 * The project detail page: the summary first, then Details, Work, Meetings and
 * Record management. Only this project's own selection is shown, so a sibling
 * project's work never appears.
 */
function projectShowPage(
  project: Project,
  snapshot: Snapshot,
  store: Store,
  preferences: HistoryPreferences = {
    showDone: false,
    showClosed: false,
  },
): Page {
  const engagement = findRecord(snapshot.engagements, project.engagementId, "engagement");
  const client = findRecord(snapshot.clients, engagement.clientId, "client");
  const clientId = client.id;
  const engagementId = engagement.id;
  const projectId = project.id;
  const now = currentInstant(() => new Date());
  const today = localCalendarToday(now);
  const work = projectWork(store, clientId, engagementId, projectId);
  // The project's scoped Start timer: the trigger opens the dialog and both
  // preselected the project's own stored client, engagement and project. An
  // effectively archived project starts nothing and keeps only its Edit control.
  const archivedProject = isEffectivelyArchived(snapshot, project);
  const projectTimer = archivedProject
    ? undefined
    : renderTimerStart(
        { snapshot, now, prefix: `project-${projectId}` },
        { clientId, engagementId, projectId },
      );

  const taskHref = createStartHref("task", { kind: "project", id: projectId });
  const itemHref = createStartHref("work-item", { kind: "project", id: projectId });
  const meetingHref = createStartHref("meeting", { kind: "project", id: projectId });

  const objectives = project.objectives.trim();
  const detailsSection: PageSection = {
    title: "Details",
    icon: "scope",
    body: [
      objectives === ""
        ? `<p>${escapeHtml("No objectives recorded yet.")}</p>`
        : `<dl><dt>${escapeHtml("Objectives")}</dt><dd>${escapeHtml(project.objectives)}</dd></dl>`,
      nested(
        "Task counts",
        scopeTally(store, clientId, { engagementId, projectId }, "project"),
        'data-tally-block="project"',
      ),
    ].join("\n"),
  };

  // The project's own creation controls sit in its panel headers, exactly as
  // the engagement page's do: the one filled Add task leads Work's group and
  // the quieter Add work item follows it, while Meetings leads with Add meeting
  // and ends with the scoped transcript import.
  const workSection: PageSection = {
    title: "Work",
    icon: "tasks",
    action: headerActions(primaryAddLink(taskHref, "Add task"), secondaryAddLink(itemHref, "Add work item")),
    body: [
      `<style>${HISTORY_STYLE}</style>`,
      projectWorkPanel(
        work.tasks,
        work.items,
        today,
        preferences,
        `/projects/${encodeURIComponent(projectId)}`,
      ),
    ].join("\n"),
  };

  const meetings = labelledMeetingHistory(projectMeetings(store, clientId, engagementId, projectId), snapshot);
  const meetingSectionContent: PageSection = {
    title: "Meetings",
    icon: "meeting",
    action: headerActions(
      secondaryAddLink(meetingHref, "Add meeting"),
      uiLink(projectImportHref(projectId), "Import transcript"),
    ),
    body: meetingList(meetings, { editName: true, clientRow: true }),
  };

  const managementSection: PageSection = {
    title: "Record management",
    icon: "archive",
    body: [
      archiveNotice(snapshot, project, { family: "projects" }),
      archiveControl("projects", project.id, project.archived === true),
    ]
      .filter((part) => part !== "")
      .join("\n"),
  };

  return recordPage({
    title: project.name,
    family: "Project",
    icon: "folder",
    facts: [
      { label: "Status", value: statusBadge(project.status) },
      {
        label: "Board",
        value: uiLink(`/projects/${encodeURIComponent(projectId)}/kanban`, "Project board"),
      },
    ],
    editHref: `/projects/${encodeURIComponent(projectId)}/edit`,
    editLabel: "Edit project",
    ...(projectTimer === undefined
      ? {}
      : {
          headerAction: `${projectTimer.trigger}${pencilEditLinkNamed(
            `/projects/${encodeURIComponent(projectId)}/edit`,
            "Edit project",
          )}`,
        }),
    after: projectTimer?.dialog ?? "",
    sections: [detailsSection, workSection, meetingSectionContent, managementSection],
    layout: {
      ...layoutContextFor(`/projects/${encodeURIComponent(projectId)}`, snapshot),
      ...(projectTimer === undefined ? {} : { editor: true }),
    },
    gridClass: " hierarchy-detail project-detail",
    spanLast: true,
  });
}

/** Values for a create form: selects start at their first choice. */
function createFormValues(fields: readonly FieldSpec[]): Record<string, string> {
  const values: Record<string, string> = {};
  for (const field of fields) {
    if (field.hidden) continue;
    values[field.name] = field.value ?? (field.type === "select" ? ENGAGEMENT_STATUSES[0] : "");
  }
  return values;
}

/**
 * Values for an edit form: every field starts from the stored record. A stored
 * rate is stringified exactly (zero included) for every family; the client
 * edit form shows its rate to two decimal places, so `clientEditValues` adds
 * that presentation on top for clients alone and the engagement and project
 * forms keep the stored digits exactly.
 */
function editFormValues(record: object): Record<string, string> {
  const values: Record<string, string> = {};
  for (const [key, value] of Object.entries(record)) {
    if (typeof value === "string") values[key] = value;
    else if (key === "hourlyRate" && typeof value === "number" && Number.isFinite(value)) {
      values[key] = String(value);
    }
  }
  return values;
}

/** A client's edit values: a stored rate is shown to two decimal places. */
function clientEditValues(client: object): Record<string, string> {
  const values = editFormValues(client);
  const record = client as { readonly hourlyRate?: unknown };
  if (typeof record.hourlyRate === "number" && Number.isFinite(record.hourlyRate)) {
    values["hourlyRate"] = record.hourlyRate.toFixed(2);
  }
  return values;
}

/**
 * An engagement's edit values: the stored record formatted for the full edit
 * page, the inline Details terms form and the header Edit engagement popover,
 * where the own stored rate reads to two decimal places (zero included) and an
 * absent rate stays blank. Every rendered editor prints the same stored digits.
 */
function engagementEditValues(engagement: object): Record<string, string> {
  const values = editFormValues(engagement);
  const record = engagement as { readonly hourlyRate?: unknown };
  if (typeof record.hourlyRate === "number" && Number.isFinite(record.hourlyRate)) {
    values["hourlyRate"] = record.hourlyRate.toFixed(2);
  }
  return values;
}

/** The stored base values of a refused edit, by the presentation's family. */
function correctionBase(record: object, presentation: FormPresentation): Record<string, string> {
  if (presentation.client !== undefined) return clientEditValues(record);
  if (presentation.engagement !== undefined) return engagementEditValues(record);
  return editFormValues(record);
}

function renderHierarchyForm(
  title: string,
  action: string,
  fields: readonly FieldSpec[],
  values: Readonly<Record<string, string>>,
  presentation: FormPresentation,
  cancelHref: string,
  notice = "",
): Page {
  // The client and engagement cards carry their own footer Cancel link, so the
  // plain Home/Cancel navigation every other family keeps is suppressed.
  const navigation =
    presentation.client === undefined && presentation.engagement === undefined
      ? [`<nav>${titleLink("/", "Home")} · ${titleLink(cancelHref, "Cancel")}</nav>`]
      : [];
  const body = [
    ...navigation,
    notice,
    renderForm({ action, fields, values, presentation }),
  ].join("\n");
  return renderPage(title, body);
}

/**
 * The controls for a submission that the store refused. The fixed hidden
 * fields (a record id or a parent id) are part of the form, so a corrected
 * resubmission still names the same record or parent.
 */
function submissionFields(
  base: readonly FieldSpec[],
  hidden: readonly FieldSpec[],
): readonly FieldSpec[] {
  return [...hidden, ...base];
}


/**
 * Build a correctable form error from a store refusal. The submitted values are
 * kept exactly as posted (an explicitly empty value stays empty), and every
 * field the submission omitted is filled from `record` when the edit names a
 * stored record, so the form the user corrects and resubmits carries the
 * current record instead of blank controls. A create has no record, so its
 * omitted controls stay blank. The store's validation message names the field
 * and the reason; it is shown as the form summary, and is associated with each
 * visible control it names.
 */
function formFailure(
  error: unknown,
  values: Readonly<Record<string, string>>,
  fields: readonly FieldSpec[],
  action: string,
  record: object | undefined,
  notice: string,
  presentation: FormPresentation,
): FormError | null {
  if (!(error instanceof ValidationError)) return null;
  const base = record === undefined ? {} : correctionBase(record, presentation);
  const filled: Record<string, string> = {};
  for (const field of fields) {
    // A hidden control keeps the server-chosen value; a visible one shows the
    // submitted value, else the stored value, else nothing.
    if (field.hidden) {
      filled[field.name] = field.value ?? "";
    } else if (Object.hasOwn(values, field.name)) {
      filled[field.name] = values[field.name];
    } else if (Object.hasOwn(base, field.name)) {
      filled[field.name] = base[field.name];
    }
  }
  const errors =
    rateErrorFields(error, filled, fields) ??
    fieldErrorsForDiagnostic(error.diagnostic, error.message, filled, fields);
  return new FormError(error.message, filled, errors, fields, action, error.diagnostic)
    .withNotice(notice)
    .withPresentation(presentation);
}

function text(form: Readonly<Record<string, string>>, name: string): string {
  return form[name] ?? "";
}

/** The settings a write is judged under: the snapshot's committed limits. */
function rateSettings(snapshot: Snapshot): RateLimits {
  return snapshot.settings ?? {};
}

/**
 * The shared rate rule's very large candidate, used only to obtain its own
 * range refusal. A finite candidate no limit can cover produces the configured
 * message, so this page names no range constant and compares no bound itself.
 */
const EXCESSIVE_RATE = Number.MAX_VALUE;

/**
 * A shared range refusal's field association: the store's `limitError` carries
 * `field === 'rate'`, so the hourly-rate control keeps the refusal's own wording
 * and the submitted digits the person typed. Every other refusal keeps the
 * existing field-by-field association.
 */
function rateErrorFields(
  error: ValidationError,
  values: Readonly<Record<string, string>>,
  fields: readonly FieldSpec[],
): readonly FieldError[] | undefined {
  const associated = (error as ValidationError & { readonly field?: string }).field;
  if (associated !== "rate") return undefined;
  const field = fields.find((candidate) => candidate.name === "hourlyRate" && candidate.hidden !== true);
  if (field === undefined) return undefined;
  const value = values["hourlyRate"] ?? field.value;
  return [
    value === undefined
      ? { field: "hourlyRate", message: error.message }
      : { field: "hourlyRate", message: error.message, value },
  ];
}
/**
 * The fields the submission actually supplied: only names present in the form.
 * An edit changes only what was posted and keeps every omitted field, which is
 * the store's own partial-update contract.
 */
function suppliedFields(
  form: Readonly<Record<string, string>>,
  fields: readonly FieldSpec[],
): Record<string, string> {
  const values: Record<string, string> = {};
  for (const field of fields) {
    if (field.hidden) continue;
    if (Object.hasOwn(form, field.name)) values[field.name] = form[field.name];
  }
  return values;
}

/**
 * Convert one submitted engagement terms pair into typed inputs. A blank rate
 * becomes `null` on an edit (clearing it) or is omitted on creation; an omitted
 * rate keeps the stored one, and an omitted rule is left absent so partial
 * edits preserve it. Malformed or negative rates and unknown rule tokens raise
 * a ValidationError naming the control, so the shared correction page
 * associates each message with its own field.
 */
/**
 * Keep only the named own string properties of a submission, so the typed
 * engagement input carries the controls it declares and never a raw rate or
 * rule string the converter has already typed.
 */
function pickFields(
  values: Readonly<Record<string, string>>,
  names: readonly string[],
): { readonly [name: string]: string } {
  const picked: Record<string, string> = {};
  for (const name of names) {
    if (Object.hasOwn(values, name)) picked[name] = values[name];
  }
  return picked;
}

/**
 * Convert one submitted hourly rate into its typed input: absent when the
 * control was not supplied, `null` when an edit explicitly cleared it, and a
 * finite nonnegative number otherwise. Whitespace is trimmed before the decimal
 * syntax check; a malformed, negative or nonfinite rate raises the shared
 * ValidationError naming the control. Rounding-rule validation stays with the
 * engagement terms input, which owns the rule alone.
 */
function hourlyRateInput(
  values: Readonly<Record<string, string>>,
  mode: "create" | "edit",
  family: "client" | "engagement",
  previous?: number | null,
  settings?: RateLimits,
): { readonly hourlyRate?: number | null } {
  const input: { hourlyRate?: number | null } = {};
  const context: RecordFieldContext = { family, field: "hourlyRate" };
  if (!Object.hasOwn(values, "hourlyRate")) return input;
  const raw = (values["hourlyRate"] ?? "").trim();
  if (raw === "") {
    if (mode === "edit") input.hourlyRate = null;
    return input;
  }
  const message = "hourlyRate must be a nonnegative dollar amount with at most two decimal places";
  // Both editors print a stored rate with `toFixed(2)`, so a submission that
  // repeats those exact digits is the saved own rate resubmitted unchanged and
  // keeps its number, including a historical magnitude that spells itself in
  // exponent form. Newly typed exponent syntax stays malformed.
  if (typeof previous === "number" && Number.isFinite(previous) && raw === previous.toFixed(2)) {
    input.hourlyRate = previous;
    return input;
  }
  if (!/^[0-9]+(\.[0-9]{1,2})?$/.test(raw)) {
    throw new ValidationError(message, recordFieldDiagnostic(context, "invalid_field"));
  }
  const rate = Number(raw);
  // A syntactically valid decimal that converts to a nonfinite number is
  // excessive, not malformed: the shared rule supplies its own range refusal so
  // this page keeps no range constant of its own.
  if (!Number.isFinite(rate)) {
    requireEntryRate(EXCESSIVE_RATE, settings ?? {});
    throw new ValidationError(message, recordFieldDiagnostic(context, "invalid_field"));
  }
  if (rate < 0) {
    throw new ValidationError(message, recordFieldDiagnostic(context, "negative_rate"));
  }
  input.hourlyRate = rate;
  return input;
}

function engagementTermsInput(
  values: Readonly<Record<string, string>>,
  mode: "create" | "edit",
  previous?: number | null,
  settings?: RateLimits,
): { readonly hourlyRate?: number | null; readonly roundingRule?: RoundingRule } {
  const input: { hourlyRate?: number | null; roundingRule?: RoundingRule } = {
    ...hourlyRateInput(values, mode, "engagement", previous, settings),
  };
  if (Object.hasOwn(values, "roundingRule")) {
    const rule = values["roundingRule"] ?? "";
    if (!(ROUNDING_RULES as readonly string[]).includes(rule)) {
      throw new ValidationError(
        `roundingRule must be one of ${ROUNDING_RULES.join(", ")}`,
        choiceDiagnostic({ family: "engagement", field: "roundingRule" }, ROUNDING_RULES),
      );
    }
    input.roundingRule = rule as RoundingRule;
  }
  return input;
}

/** The record an edit names and the identity it posts back. */
interface EditTarget<T> {
  readonly record: T;
  readonly id: string;
  /** A problem with the submitted identity; the target record is still shown. */
  readonly conflict: ValidationError | null;
}

/**
 * Resolve the record an edit names. The target is always the record in the URL
 * path; a submitted `id` must either be absent or name that same record, so one
 * record's edit URL can never write another record. A conflicting id is
 * reported as invalid input on a correctable form for the URL record, and a
 * missing target is a missing record.
 */
function editTarget<T extends { readonly id: string }>(
  items: readonly T[],
  request: HierarchyRequest,
  kind: RecordFamily,
): EditTarget<T> {
  let id: string;
  try {
    id = decodeURIComponent(idFromPath(request.path));
  } catch {
    throw new MissingRecordError(`No ${kind} for that path`);
  }
  const record = findRecord(items, id, kind);
  const submitted = request.form["id"];
  return {
    id,
    record,
    conflict:
      submitted !== undefined && submitted !== "" && submitted !== id
        ? new ValidationError(`The submitted ${kind} id does not match this URL`)
        : null,
  };
}

/** Build the hierarchy routes for a store. */
export function hierarchyRoutes(store: Store): HierarchyRoutes {
  const snapshot = (): Snapshot => store.snapshot();

  function hiddenId(id: string): readonly FieldSpec[] {
    return [{ name: "id", label: "Id", hidden: true, value: id }];
  }

  function hiddenParent(name: string, id: string, label: string): readonly FieldSpec[] {
    return [{ name, label, hidden: true, value: id }];
  }

  async function createClient(form: Readonly<Record<string, string>>): Promise<HierarchyResult> {
    const values = suppliedFields(form, CLIENT_FIELDS);
    try {
      const client = await store.createClient({
        ...pickFields(values, CLIENT_TEXT_FIELDS),
        ...hourlyRateInput(values, "create", "client", undefined, rateSettings(snapshot())),
      } as ClientCreate);
      return redirect(`/clients/${encodeURIComponent(client.id)}`);
    } catch (error) {
      const failure = formFailure(
        error,
        values,
        CLIENT_FIELDS,
        "/clients/new",
        undefined,
        "",
        clientPresentation("create", "/clients", false),
      );
      if (failure !== null) throw failure;
      throw error;
    }
  }

  async function editClient(request: HierarchyRequest): Promise<HierarchyResult> {
    const target = editTarget(snapshot().clients, request, "client");
    const client = target.record;
    const action = `/clients/${encodeURIComponent(client.id)}/edit`;
    // The corrected form always targets the record in the URL, whatever id the
    // submission carried.
    const fields = submissionFields(CLIENT_FIELDS, hiddenId(client.id));
    // An edit changes only the fields it was given and keeps the others, so a
    // name-only submission leaves the rest of the profile untouched.
    const values = suppliedFields(request.form, CLIENT_FIELDS);
    const refusal = target.conflict;
    try {
      if (refusal !== null) throw refusal;
      const edit = {
        ...pickFields(values, CLIENT_TEXT_FIELDS),
        ...hourlyRateInput(values, "edit", "client", client.hourlyRate, rateSettings(snapshot())),
      } as ClientEdit;
      await store.updateClient(client.id, edit);
      return redirect(`/clients/${encodeURIComponent(client.id)}`);
    } catch (error) {
      const failure = formFailure(
        error,
        values,
        fields,
        action,
        client,
        archiveNoticeFor(snapshot(), client, "clients"),
        clientPresentation(
          "edit",
          `/clients/${encodeURIComponent(client.id)}`,
          isEffectivelyArchived(snapshot(), client),
        ),
      );
      if (failure !== null) throw failure;
      throw error;
    }
  }

  async function createEngagement(form: Readonly<Record<string, string>>): Promise<HierarchyResult> {
    const client = findRecord(snapshot().clients, text(form, "clientId"), "client");
    const values = suppliedFields(form, ENGAGEMENT_FIELDS);
    try {
      const terms = engagementTermsInput(values, "create", undefined, rateSettings(snapshot()));
      const input: EngagementCreate = {
        ...pickFields(values, ["name", "objectives", "status"]),
        ...terms,
        ...(terms.hourlyRate === undefined || terms.hourlyRate === null
          ? {}
          : { hourlyRate: terms.hourlyRate }),
        clientId: client.id,
      } as EngagementCreate;
      const engagement = await store.createEngagement(input);
      return redirect(`/engagements/${encodeURIComponent(engagement.id)}`);
    } catch (error) {
      // The correction form repeats the hidden parent so the client is kept,
      // and posts to the same new endpoint again.
      const fields = submissionFields(
        ENGAGEMENT_FIELDS,
        hiddenParent("clientId", client.id, "Client"),
      );
      const failure = formFailure(
        error,
        values,
        fields,
        "/engagements/new",
        undefined,
        archiveNoticeFor(snapshot(), client, "clients"),
        engagementPresentation(client),
      );
      if (failure !== null) throw failure;
      throw error;
    }
  }

  async function editEngagement(request: HierarchyRequest): Promise<HierarchyResult> {
    const snap = snapshot();
    const target = editTarget(snap.engagements, request, "engagement");
    const engagement = target.record;
    const client = findRecord(snap.clients, engagement.clientId, "client");
    const action = `/engagements/${encodeURIComponent(engagement.id)}/edit`;
    const fields = submissionFields(ENGAGEMENT_FIELDS, hiddenId(engagement.id));
    const values = suppliedFields(request.form, ENGAGEMENT_FIELDS);
    const refusal = target.conflict;
    try {
      if (refusal !== null) throw refusal;
      const terms = engagementTermsInput(values, "edit", engagement.hourlyRate, rateSettings(snapshot()));
      const edit: EngagementEdit = {
        ...pickFields(values, ["name", "objectives", "status"]),
        ...terms,
      } as EngagementEdit;
      await store.updateEngagement(engagement.id, edit);
      return redirect(`/engagements/${encodeURIComponent(engagement.id)}`);
    } catch (error) {
      const failure = formFailure(
        error,
        values,
        fields,
        action,
        engagement,
        archiveNoticeFor(snapshot(), engagement, "engagements"),
        engagementPresentation(client, engagement),
      );
      if (failure !== null) throw failure;
      throw error;
    }
  }

  async function createProject(form: Readonly<Record<string, string>>): Promise<HierarchyResult> {
    const engagement = findRecord(snapshot().engagements, text(form, "engagementId"), "engagement");
    const values = suppliedFields(form, PROJECT_FIELDS);
    const input = { ...values, engagementId: engagement.id } as unknown as ProjectCreate;
    try {
      const project = await store.createProject(input);
      return redirect(`/projects/${encodeURIComponent(project.id)}`);
    } catch (error) {
      const fields = submissionFields(
        PROJECT_FIELDS,
        hiddenParent("engagementId", engagement.id, "Engagement"),
      );
      const failure = formFailure(
        error,
        values,
        fields,
        "/projects/new",
        undefined,
        archiveNoticeFor(snapshot(), engagement, "engagements"),
        PROJECT_CREATE,
      );
      if (failure !== null) throw failure;
      throw error;
    }
  }

  async function editProject(request: HierarchyRequest): Promise<HierarchyResult> {
    const target = editTarget(snapshot().projects, request, "project");
    const project = target.record;
    const action = `/projects/${encodeURIComponent(project.id)}/edit`;
    const fields = submissionFields(PROJECT_FIELDS, hiddenId(project.id));
    const values = suppliedFields(request.form, PROJECT_FIELDS);
    const refusal = target.conflict;
    try {
      if (refusal !== null) throw refusal;
      await store.updateProject(project.id, values);
      return redirect(`/projects/${encodeURIComponent(project.id)}`);
    } catch (error) {
      const failure = formFailure(
        error,
        values,
        fields,
        action,
        project,
        archiveNoticeFor(snapshot(), project, "projects"),
        PROJECT_SAVE,
      );
      if (failure !== null) throw failure;
      throw error;
    }
  }

  return {
    clients: {
      get: { method: "GET", render: () => clientsListPage(snapshot()) },
    },
    clientsNew: {
      get: {
        method: "GET",
        render: () =>
          renderHierarchyForm(
            "Add client",
            "/clients/new",
            CLIENT_FIELDS,
            createFormValues(CLIENT_FIELDS),
            clientPresentation("create", "/clients", false),
            "/clients",
          ),
      },
      post: {
        method: "POST",
        async render(request) {
          // A refused write throws a FormError, which the shell renders as a
          // correctable 400 page with the submitted values kept.
          return await createClient(request.form);
        },
      },
    },
    clientsRecord: {
      get: {
        method: "GET",
        render: (request) =>
          clientShowPage(
            findRecord(snapshot().clients, idFromPath(request.path), "client"),
            snapshot(),
            store,
            request.history ?? { showDone: false, showClosed: false },
          ),
      },
    },
    clientsEdit: {
      get: {
        method: "GET",
        render: (request) => {
          const snap = snapshot();
          const client = findRecord(snap.clients, idFromPath(request.path), "client");
          const fields = submissionFields(CLIENT_FIELDS, hiddenId(client.id));
          return renderHierarchyForm(
            "Edit client",
            `/clients/${encodeURIComponent(client.id)}/edit`,
            fields,
            clientEditValues({ ...client, id: client.id }),
            clientPresentation(
              "edit",
              `/clients/${encodeURIComponent(client.id)}`,
              isEffectivelyArchived(snap, client),
            ),
            `/clients/${encodeURIComponent(client.id)}`,
            archiveNotice(snap, client, { family: "clients" }),
          );
        },
      },
      post: {
        method: "POST",
        async render(request) {
          // A refused write throws a FormError, which the shell renders as a
          // correctable 400 page with the submitted values kept.
          return await editClient(request);
        },
      },
    },
    clientEngagementsNew: {
      get: {
        method: "GET",
        render: (request) => {
          const snap = snapshot();
          const client = findRecord(snap.clients, idFromPath(request.path), "client");
          const fields = submissionFields(
            ENGAGEMENT_FIELDS,
            hiddenParent("clientId", client.id, "Client"),
          );
          return renderHierarchyForm(
            "Add engagement",
            // The form posts to the collection's new endpoint, which writes
            // one engagement under the client carried in the hidden field.
            `/engagements/new`,
            fields,
            createFormValues(fields),
            engagementPresentation(client),
            `/clients/${encodeURIComponent(client.id)}`,
            archiveNotice(snap, client, { family: "clients" }),
          );
        },
      },
    },
    engagementsNew: {
      post: {
        method: "POST",
        async render(request) {
          // A refused write throws a FormError, which the shell renders as a
          // correctable 400 page with the submitted values kept.
          return await createEngagement(request.form);
        },
      },
    },
    engagementsRecord: {
      get: {
        method: "GET",
        render: (request) =>
          engagementShowPage(
            findRecord(snapshot().engagements, idFromPath(request.path), "engagement"),
            snapshot(),
            store,
            request.history ?? { showDone: false, showClosed: false },
          ),
      },
    },
    engagementsEdit: {
      get: {
        method: "GET",
        render: (request) => {
          const snap = snapshot();
          const engagement = findRecord(snap.engagements, idFromPath(request.path), "engagement");
          const client = findRecord(snap.clients, engagement.clientId, "client");
          const fields = submissionFields(ENGAGEMENT_FIELDS, hiddenId(engagement.id));
          return renderHierarchyForm(
            "Edit engagement",
            `/engagements/${encodeURIComponent(engagement.id)}/edit`,
            fields,
            engagementEditValues({ ...engagement, id: engagement.id }),
            engagementPresentation(client, engagement),
            `/engagements/${encodeURIComponent(engagement.id)}`,
            archiveNotice(snap, engagement, { family: "engagements" }),
          );
        },
      },
      post: {
        method: "POST",
        async render(request) {
          // A refused write throws a FormError, which the shell renders as a
          // correctable 400 page with the submitted values kept.
          return await editEngagement(request);
        },
      },
    },
    engagementProjectsNew: {
      get: {
        method: "GET",
        render: (request) => {
          const snap = snapshot();
          const engagement = findRecord(snap.engagements, idFromPath(request.path), "engagement");
          const fields = submissionFields(
            PROJECT_FIELDS,
            hiddenParent("engagementId", engagement.id, "Engagement"),
          );
          return renderHierarchyForm(
            "New project",
            `/projects/new`,
            fields,
            createFormValues(fields),
            PROJECT_CREATE,
            `/engagements/${encodeURIComponent(engagement.id)}`,
            archiveNotice(snap, engagement, { family: "engagements" }),
          );
        },
      },
    },
    projectsNew: {
      post: {
        method: "POST",
        async render(request) {
          // A refused write throws a FormError, which the shell renders as a
          // correctable 400 page with the submitted values kept.
          return await createProject(request.form);
        },
      },
    },
    projectsRecord: {
      get: {
        method: "GET",
        render: (request) =>
          projectShowPage(
            findRecord(snapshot().projects, idFromPath(request.path), "project"),
            snapshot(),
            store,
            request.history ?? { showDone: false, showClosed: false },
          ),
      },
    },
    projectsEdit: {
      get: {
        method: "GET",
        render: (request) => {
          const snap = snapshot();
          const project = findRecord(snap.projects, idFromPath(request.path), "project");
          const fields = submissionFields(PROJECT_FIELDS, hiddenId(project.id));
          return renderHierarchyForm(
            "Edit project",
            `/projects/${encodeURIComponent(project.id)}/edit`,
            fields,
            editFormValues({ ...project, id: project.id }),
            PROJECT_SAVE,
            `/projects/${encodeURIComponent(project.id)}`,
            archiveNotice(snap, project, { family: "projects" }),
          );
        },
      },
      post: {
        method: "POST",
        async render(request) {
          // A refused write throws a FormError, which the shell renders as a
          // correctable 400 page with the submitted values kept.
          return await editProject(request);
        },
      },
    },
  };
}
