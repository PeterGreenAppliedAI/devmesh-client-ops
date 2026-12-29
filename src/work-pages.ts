/**
 * Manual work pages: tasks and work items under an engagement, with an
 * optional project inside that engagement. Every page is server-rendered HTML
 * built from the store's snapshot; every write goes through the validated
 * store methods, so an invalid submission, a tampered parent link or a
 * cross-engagement project is refused by the store and never reaches disk.
 *
 * The client and engagement a work record belongs to are derived from the
 * selected parent in the route path, never taken from the submitted form. The
 * only link a form chooses is the optional project, and the choices offered are
 * exactly the projects of the engagement the record belongs to.
 */
import { icon, priorityGlyph, taskGlyph, type IconName } from "./ui-icons.ts";
import {
  escapeHtml,
  actionLink,
  recordFormFieldErrors,
  link,
  FormError,
  redirect,
  renderForm,
  renderPage,
  renderFormSummary,
  recordPresentation,
  richLink,
  rowEdit,
  pencilEditLink,
  secondaryAction,
  secondaryLink,
  uiLink,
  type DisplayValue,
  type FieldError,
  type FieldSpec,
  type FieldPresentation,
  type FormPresentation,
  type RecordFormDefinition,
  type Page,
  type Redirect,
} from "./html.ts";
import { isEffectivelyArchived, type ArchiveRecord } from "./archive.ts";
import { layoutContextFor, type LayoutAncestryLink, type LayoutContext } from "./layout.ts";
import { initialsOf, localCalendarToday } from "./dashboard.ts";
import { dueLabel, enumLabel, readableDate, statusBadge } from "./ui-values.ts";
import { historyFinishDate } from "./history-controls.ts";
import type { HistoryPreferenceKind } from "./history-preferences.ts";
import { archiveControl, archiveNotice, archiveNoticeFor, visibleRecords, type ArchiveFamily } from "./archive-pages.ts";
import { collisionIds, numberedLabel } from "./record-labels.ts";
import {
  ITEM_KINDS,
  ITEM_STATES,
  MissingRecordError,
  TASK_FORM_STATUSES,
  TASK_PRIORITIES,
  TASK_STATUSES,
  ValidationError,
  type RecordFamily,
  type TaskStatus,
} from "./model.ts";
import type {
  Client,
  Engagement,
  Project,
  Snapshot,
  Store,
  Task,
  TaskCreate,
  TaskEdit,
  TaskNote,
  WorkItem,
  WorkItemCreate,
  WorkItemEdit,
} from "./store.ts";

/** The result of rendering one work page: a page, or a fixed redirect. */
export type WorkPage = Page | Redirect;

/** What a work route may read from an accepted request. */
export interface WorkRequest {
  readonly method: "GET" | "POST";
  /** The request path including any query string. */
  readonly path: string;
  /** The form fields of an accepted POST; empty for a GET. */
  readonly form: Readonly<Record<string, string>>;
}

/** A guarded work route; `render` runs only after the request checks pass. */
export interface WorkRoute {
  readonly method: "GET" | "POST";
  render(request: WorkRequest): Promise<WorkPage> | WorkPage;
}

/** The route shapes registered under one fixed work path. */
export interface WorkPathRoute {
  readonly get?: WorkRoute;
  readonly post?: WorkRoute;
}

/**
 * The work route table. Detail pages are GET-only; edit pages offer a GET form
 * and take its POST; creation forms are GET-only and POST to the engagement or
 * project they belong to.
 */
export interface WorkRoutes {
  readonly tasksRecord: WorkPathRoute;
  readonly tasksEdit: WorkPathRoute;
  readonly tasksNew: WorkPathRoute;
  readonly tasksNotes: WorkPathRoute;
  readonly itemsRecord: WorkPathRoute;
  readonly itemsEdit: WorkPathRoute;
  readonly itemsNew: WorkPathRoute;
}

/** The fixed paths the work table registers, used for matching. */
export type WorkPath =
  | "/tasks/:id"
  | "/tasks/:id/edit"
  | "/tasks/:id/notes"
  | "/engagements/:id/tasks/new"
  | "/projects/:id/tasks/new"
  | "/items/:id"
  | "/items/:id/edit"
  | "/engagements/:id/items/new"
  | "/projects/:id/items/new";

/**
 * Match a request path against the fixed work patterns and return the matched
 * pattern and the id in its path, or null for any other path so an
 * unregistered path is refused before any handler runs. The id is not
 * decoded here: a malformed escape names no record.
 */
export function matchWorkPath(
  path: string,
): { readonly pattern: WorkPath; readonly id: string } | null {
  const pathname = path.split("?")[0];
  const parts = pathname.split("/").slice(1);
  if (parts.some((part) => part === "")) return null;
  const family = parts[0];
  if (family === "tasks" || family === "items") {
    if (parts.length !== 2 && parts.length !== 3) return null;
    if (parts.length === 2 && parts[1] !== "new") {
      return { pattern: `/${family}/:id` as WorkPath, id: parts[1] };
    }
    if (parts.length === 3 && parts[2] === "edit") {
      return { pattern: `/${family}/:id/edit` as WorkPath, id: parts[1] };
    }
    if (family === "tasks" && parts.length === 3 && parts[2] === "notes") {
      return { pattern: "/tasks/:id/notes", id: parts[1] };
    }
    return null;
  }
  if (family === "engagements" || family === "projects") {
    // The child creation routes: a parent id, then the work family's new form.
    if (
      parts.length === 4 &&
      (parts[2] === "tasks" || parts[2] === "items") &&
      parts[3] === "new" &&
      parts[1] !== "new"
    ) {
      return { pattern: `/${family}/:id/${parts[2]}/new` as WorkPath, id: parts[1] };
    }
  }
  return null;
}

/** Pick the registered route for a matched pattern from the table. */
export function routeForWorkPattern(
  routes: WorkRoutes,
  pattern: WorkPath,
  method: "GET" | "POST",
): WorkRoute | undefined {
  const slot = slotFor(routes, pattern);
  return method === "POST" ? slot.post : slot.get;
}

function slotFor(routes: WorkRoutes, pattern: WorkPath): WorkPathRoute {
  switch (pattern) {
    case "/tasks/:id":
      return routes.tasksRecord;
    case "/tasks/:id/edit":
      return routes.tasksEdit;
    case "/tasks/:id/notes":
      return routes.tasksNotes;
    case "/engagements/:id/tasks/new":
    case "/projects/:id/tasks/new":
      return routes.tasksNew;
    case "/items/:id":
      return routes.itemsRecord;
    case "/items/:id/edit":
      return routes.itemsEdit;
    case "/engagements/:id/items/new":
    case "/projects/:id/items/new":
      return routes.itemsNew;
  }
}

// ---------------------------------------------------------------------------
// Shared rendering helpers, reused by the client overview
// ---------------------------------------------------------------------------

/** A link to one of this server's own routes, escaped: the shared renderer. */
export { link };

/**
 * A record title, navigation destination or sort link: the structural link that
 * carries no resting underline and takes one on hover and keyboard focus. The
 * choice is made here, at the call site, by the link's purpose, because a task
 * title, a breadcrumb and a reference inside an explanatory sentence can share
 * the same href.
 */
export function titleLink(path: string, label: string): string {
  return uiLink(path, label);
}

/**
 * A piece of stored text shown as a badge. The label is escaped, so a stored
 * status or state can never bring markup into the page; an unexpected value is
 * still shown as text, never hidden.
 */
export function badge(text: string): string {
  return `<span class="badge">${escapeHtml(text)}</span>`;
}

/** One page section: a heading and a body, so sections can be composed. */
export interface PageSection {
  readonly title: string;
  readonly body: string;
  /**
   * The card's trailing action group, placed beside the escaped heading in the
   * card head. It carries trusted renderer output only — an anchor built by a
   * link helper, or a group of them — never stored text, so the caller escapes
   * every word it puts here. A section without one keeps the empty action slot,
   * so a caller that only needs a heading and a body is unchanged.
   */
  readonly action?: string;
  /**
   * The card icon the section is drawn with, when its page composes
   * icon-headed cards. A section without one keeps the plain heading rule, so
   * a caller that only needs a heading and a body is unchanged.
   */
  readonly icon?: IconName;
}

/**
 * One icon-headed card: the panel head with its glyph, the escaped heading and
 * the optional action, then the card's body. The client profile, the clients
 * directory and the five record detail pages compose every card here, so the
 * icons, headings and actions are declared once instead of at each render site.
 */
export function cardPanel(
  card: {
    readonly title: string;
    readonly icon: IconName;
    readonly action: string;
    readonly body: string;
  },
  options: { readonly marker?: string; readonly className?: string } = {},
): string {
  const marker = options.marker === undefined || options.marker === "" ? "" : ` ${options.marker}`;
  const className =
    options.className === undefined || options.className === ""
      ? "section panel"
      : `section panel ${options.className}`;
  return `<section${marker} class="${className}"><div class="panelhead" data-panel-head><span class="head-icon">${icon(
    card.icon,
  )}</span><h2>${escapeHtml(card.title)}</h2>${card.action}</div>${card.body}</section>`;
}

/** One labelled group inside a section, with its own heading and body. */
export interface PageGroup {
  readonly title: string;
  readonly body: string;
}

/**
 * Render labelled groups under a heading: each group gets its own lower-level
 * heading and body, so sections with several lists stay readable instead of
 * running together. The headings are escaped.
 */
export function groupedSections(groups: readonly PageGroup[], headingLevel: 3 | 4 = 3): string {
  const tag = `h${headingLevel}`;
  return groups
    .map((group) => `<${tag}>${escapeHtml(group.title)}</${tag}>${group.body}`)
    .join("\n");
}

/**
 * A page's primary action: the one link for the most likely next step in the
 * page's own scope. The destination and label are escaped; it is only rendered
 * where the scope is known, never to guess a parent.
 */
export function primaryAction(href: string, label: string): string {
  return `<p class="primary-action">${actionLink("action-primary ui-link", href, label)}</p>`;
}

/**
 * A page's empty state: a sentence that says what is missing and, when the
 * scope offers one, the valid next step that fills it. Without a next step the
 * sentence stands alone, so an empty state never guesses a parent.
 */
export function emptyState(
  message: string,
  next?: { readonly href: string; readonly label: string },
): string {
  const parts = [`<p>${escapeHtml(message)}</p>`];
  if (next !== undefined) parts.push(`<p>${titleLink(next.href, next.label)}</p>`);
  return parts.join("\n");
}

/**
 * Client-level guidance: a client overview cannot create work directly, so it
 * asks the user to choose an engagement first. The link is offered only when
 * the client has an engagement to open; without one the sentence stands alone.
 */
export function clientGuidance(
  engagements: readonly { readonly href: string; readonly label: string }[],
): string {
  const guidance =
    "<p>Tasks, work items and meetings are created under an engagement. Choose an engagement to add them from its page.</p>";
  if (engagements.length === 0) return guidance;
  return `${guidance}\n<p>${engagements
    .map((engagement) => titleLink(engagement.href, engagement.label))
    .join(" ")}</p>`;
}

/**
 * Resolve the deferred attention slots a list emits: each slot carries the
 * structured status and due date of one task, and this resolves them all with
 * the single reference day the page reads, so a page never reads the clock
 * once per row and its markers cannot disagree.
 */
export function resolveAttentionSlots(body: string, today: string): string {
  return body.replace(
    /<span class="attention" data-due-slot data-status="([^"]*)" data-due-date="([^"]*)"><\/span>/g,
    (_match, status: string, dueDate: string) => {
      const label = dueLabel(status, dueDate, today);
      return label === "" ? "" : statusBadge(label === "Overdue" ? "overdue" : "due_soon");
    },
  );
}

/**
 * Render a page from its title, fixed navigation links and section list.
 *
 * All the attention markers a page's lists deferred are resolved here, once,
 * with this page's single reference day: the day is read from the system clock
 * at most once (or taken from the explicit `today` a direct caller supplies),
 * so a page with several lists cannot render two rows against two different
 * days. Nothing below `pageWith` reads the clock for a marker.
 */
export function pageWith(
  title: string,
  links: readonly { readonly label: string; readonly href: string }[],
  sections: readonly PageSection[],
  options: { readonly today?: string } = {},
): Page {
  // The plain page navigation is a wrapping row of separate destinations, each
  // separated by the same middle dot the breadcrumb uses, so adjacent links
  // never read as one run-together word.
  const nav = links
    .map((entry) => titleLink(entry.href, entry.label))
    .join(" · ");
  const rendered = sections
    .map(
      (section) =>
        `<section><h2>${escapeHtml(section.title)}</h2>${section.body}</section>`,
    )
    .join("\n");
  const today = options.today ?? localCalendarToday();
  const body = resolveAttentionSlots(rendered, today);
  return renderPage(title, `<nav>${nav}</nav>\n${body}`);
}

/**
 * A record page's summary fact: a label and its already-escaped value. The
 * caller escapes stored text (and may pass a badge, a link or a semantic
 * `time` element as the value), so the summary never brings raw markup into
 * the page.
 */
export interface SummaryFact {
  readonly label: string;
  readonly value: string;
}

/**
 * One detail panel: the `.section` wrapper every composed page puts around a
 * heading and its already-escaped body. A caller that needs the panel marked
 * (a fragment target, a work group key) supplies its own authored attributes
 * through `options`; both `recordPage` and the client page compose their panels
 * here, so the two never spell the same wrapper twice.
 */
export function sectionPanel(
  section: PageSection,
  options: { readonly marker?: string; readonly className?: string } = {},
): string {
  const marker = options.marker === undefined || options.marker === "" ? "" : ` ${options.marker}`;
  const className =
    options.className === undefined || options.className === ""
      ? "section"
      : `section ${options.className}`;
  return `<section${marker} class="${className}"><h2>${escapeHtml(section.title)}</h2>${section.body}</section>`;
}

/**
 * One reusable record page: a summary surface, one Edit action and the ordered
 * detail sections that follow it. It is the single renderer for the task,
 * work-item and meeting detail GETs, so those pages cannot drift apart in
 * where their title, key facts and edit workflow appear.
 *
 * The shell owns the document's single `h1` and the `Location` breadcrumb; the
 * summary repeats the record title as an ordinary labelled fact and carries
 * the page's one filled action (its Edit link). Detail sections are rendered
 * with the existing `.section` class and an `h2` heading, and an empty section
 * body is skipped, so a page never shows a heading with nothing under it.
 */
export interface RecordPageOptions {
  readonly title: string;
  /** The record family's written label in the header, such as `Task`. */
  readonly family?: string;
  /** The record family's icon in the header and its panel heads. */
  readonly icon?: IconName;
  /**
   * The stored status of a task record, when the page draws one: the header
   * then carries the task list's own status symbol in its leading slot in place
   * of the family icon, so the title symbol states the stored status.
   */
  readonly taskStatus?: TaskStatus;
  readonly facts: readonly SummaryFact[];
  readonly editHref: string;
  readonly editLabel: string;
  /**
   * An optional trusted header action slot, rendered in place of the default
   * Edit anchor: a family that offers more than one header action (Start timer
   * beside Edit engagement) supplies its own already-escaped controls in the
   * order they read, and every other family keeps the default Edit rendering.
   */
  readonly headerAction?: string;
  /** Trusted popover dialogs rendered after the detail grid, outside any panel. */
  readonly after?: string;
  readonly sections: readonly PageSection[];
  readonly layout?: LayoutContext;
  /**
   * An optional extra class on the detail grid, for a page family with its own
   * composition: the hierarchy details name their grid so the sheet can place
   * its management panel after the work and meetings.
   */
  readonly gridClass?: string;
  /**
   * When true, the final populated panel spans the whole detail area on the
   * desktop grid, so a page whose last section is its Record management panel
   * keeps it full-width below the two-column sections above it.
   */
  readonly spanLast?: boolean;
}

/**
 * Render one record page: one full-width summary, then the nonempty detail
 * panels.
 *
 * The summary is a two-track grid: a shrinkable facts list and the record's
 * one Edit action in an auto-width trailing track, so a long value wraps in
 * its own track instead of pushing the action onto a line of its own. The
 * panels below share a detail grid: one track by default, so they stack in
 * DOM order, and at the shell's desktop breakpoint the first panel takes the
 * wider track with a lone panel spanning the whole area.
 *
 * A section with an empty title is a quiet empty-text line rather than a
 * panel: its body is the plain sentence to show, escaped into one paragraph
 * before the remaining panels, so a blank field never leaves an empty heading
 * or a blank placeholder pair.
 */
export function recordPage(options: RecordPageOptions): Page {
  const facts = options.facts
    .map((fact) => `<dt>${escapeHtml(fact.label)}</dt><dd>${fact.value}</dd>`)
    .join("");
  // Every record page opens on one marked header: the family's glyph and
  // written label, the shell's own `h1`, the labelled facts as divided rows and
  // the record's visible family-specific Edit action beside them. The header is
  // the summary surface a reader states the facts and the edit destination
  // from, so the title, the facts and the one edit action are never spread over
  // two surfaces.
  const summary = [
    '<header class="record-header" data-record="summary" data-record-header>',
    options.taskStatus === undefined
      ? `<span class="head-icon" aria-hidden="true">${icon(options.icon ?? "tasks")}</span>`
      : taskGlyph(options.taskStatus),
    '<div class="client-head-text">',
    `<p class="client-type">${escapeHtml(options.family ?? "Record")}</p>`,
    "__HEADING__",
    `<dl class="record-facts" data-record="facts">${facts}</dl>`,
    "</div>",
    options.headerAction === undefined
      ? secondaryLinkNamed(options.editHref, options.editLabel)
      : `<div class="record-actions" data-record-actions>${options.headerAction}</div>`,
    "</header>",
  ].join("\n");
  const quiet = options.sections
    .filter((section) => section.title === "" && section.body.trim() !== "")
    .map((section) => `<p class="record-empty" data-record="empty">${escapeHtml(section.body)}</p>`)
    .join("\n");
  // The populated panels stay one array of their own, so the count that picks
  // `detail-single` and the markup that is joined are the same length. Each
  // panel is rendered by the one shared section renderer, so every page family
  // that composes panels — a record page or a composed client page — shows the
  // same `.section` markup with the same escaped heading.
  const sections = options.sections.filter(
    (section) => section.title !== "" && section.body.trim() !== "",
  );
  // A page whose last panel is its record management puts that panel on its own
  // full-width row below the sections above it: the spanning class is chosen
  // here, where the panel is rendered, and every panel is marked with its place
  // so a reader picks a section by its marker rather than by its heading text.
  const spanningIndex =
    options.spanLast === true && sections.length > 1 ? sections.length - 1 : -1;
  // Each panel is the same icon-headed card the client profile draws, marked
  // with its own heading so a reader picks a section by that marker rather than
  // by its heading text.
  const panels = sections.map((section, index) => {
    const extra: string[] = [];
    if (index === spanningIndex) extra.push("grid-span-last");
    if (section.icon === undefined) extra.push("plain");
    return cardPanel(
      {
        title: section.title,
        icon: section.icon ?? options.icon ?? "tasks",
        action: section.action ?? "",
        body: section.body,
      },
      {
        marker: `data-record-panel="${escapeHtml(section.title)}"`,
        className: extra.join(" "),
      },
    );
  });
  const grid =
    panels.length === 0
      ? ""
      : `<div class="detail-grid client-grid record-grid${
          panels.length === 1 ? " detail-single" : ""
        }${options.gridClass === undefined ? "" : escapeHtml(options.gridClass)}">${panels.join("\n")}</div>`;
  const details = [quiet, grid, options.after ?? ""].filter((part) => part !== "").join("\n");
  // A page rendered without the shell has no heading hook, so it shows the same
  // labelled facts in the plain summary surface and the bare document's `h1`
  // names the record; a page rendered through the shell composes its header
  // around that same single `h1`.
  if (options.layout === undefined) {
    return renderPage(
      options.title,
      [
        [
          '<div class="summary" data-record="summary">',
          `<dl data-record="facts">${facts}</dl>`,
          secondaryLink(options.editHref, options.editLabel, true),
          "</div>",
        ].join("\n"),
        details,
      ].join("\n"),
    );
  }
  const layout = {
    ...options.layout,
    renderHeading: (heading: string) => summary.replace("__HEADING__", () => heading),
  };
  return renderPage(options.title, details, layout);
}

/**
 * The header's Edit control: one outlined secondary anchor carrying the
 * record family's glyph and the readable family-specific label, so a person
 * reads what the edit changes (a task, a meeting) rather than a bare `Edit`.
 */
function secondaryLinkNamed(href: string, label: string): string {
  return richLink(
    href,
    "action-secondary ui-link record-edit",
    `${icon("edit")}<span>${escapeHtml(label)}</span>`,
  );
}

/** A stored value shown as escaped text, with a placeholder when blank. */
export function showValue(value: string): string {
  return value === "" ? "<em>(none)</em>" : escapeHtml(value);
}

/**
 * A stored free-text value shown as one paragraph, with the same placeholder
 * for a blank value. Callers that show notes or context never branch on
 * emptiness themselves: this is the one paragraph renderer.
 */
export function showParagraph(value: string): string {
  return `<p>${showValue(value)}</p>`;
}

/**
 * The display values of a record's fields. A field marked as a badge in its
 * presentation metadata is shown as a text badge; every other field is plain
 * text. Identity and parent fields are left out: they are shown separately, as
 * links or read-only text, never as editable values.
 */
export function displayValues(
  fields: readonly FieldSpec[],
  record: object,
): readonly DisplayValue[] {
  const values = record as Readonly<Record<string, string | undefined>>;
  return fields
    .filter((field) => field.presentation?.identity !== true)
    .map((field) => ({
      label: field.label,
      value: values[field.name] ?? "",
      badge: field.presentation?.badge === true,
    }));
}

/** Render display values as a description list, escaped, badges as badges. */
export function displayList(
  values: readonly DisplayValue[],
  renderBadge: (value: string) => string = badge,
): string {
  const rows = values.map(
    (value) =>
      `<dt>${escapeHtml(value.label)}</dt><dd>${value.badge ? renderBadge(value.value) : showValue(value.value)}</dd>`,
  );
  return `<dl>${rows.join("")}</dl>`;
}

/**
 * Render every profile field of a record, escaped; badges stay badges. A caller
 * that knows the field's vocabulary passes its own badge renderer, so a stored
 * value such as `in_progress` is shown as the readable label it stands for.
 */
export function profileFields(
  fields: readonly FieldSpec[],
  record: object,
  renderBadge: (value: string) => string = badge,
): string {
  return displayList(displayValues(fields, record), renderBadge);
}

/** One linked list entry: where it links, what it says and its text badges. */
export interface ListEntry {
  readonly href: string;
  readonly label: string;
  /** Stored text shown as escaped text badges beside the link. */
  readonly badges?: readonly string[];
  /** Already-escaped markup shown after the badges, such as a parent link. */
  readonly trailing?: string;
}

/**
 * Render a list of links, or a sentence when there are none. A list entry's
 * badges (a stored status, for example) are shown as escaped text badges beside
 * its link, so a state is readable at a glance without markup of its own. Any
 * trailing markup the entry carries (a parent link, for example) follows the
 * badges; the caller escaped it.
 */
export function childList(items: readonly ListEntry[]): string {
  if (items.length === 0) return "<p>None yet.</p>";
  return `<ul>${items
    .map((item) => {
      const badges = (item.badges ?? []).map((text) => ` ${badge(text)}`).join("");
      const trailing = item.trailing === undefined ? "" : ` · ${item.trailing}`;
      return `<li>${titleLink(item.href, item.label)}${badges}${trailing}</li>`;
    })
    .join("")}</ul>`;
}

/**
 * A work record shown in a card: its title, the text badges that state its
 * status and priority (or kind and state) and the rest of its detail, escaped.
 */
export interface WorkEntry {
  readonly id: string;
  readonly title: string;
  /** The badges shown beside the title, in a fixed order. */
  readonly badges: readonly string[];
  /** The plain detail text, escaped when shown. */
  readonly detail: string;
  /** The detail's own text badges, after the entry's badges. */
  readonly detailBadges?: readonly string[];
  /**
   * The structured fields of a task row, when the caller knows them. The row
   * renders its owner, semantic due date and attention marker from these
   * fields alone: a date-shaped owner is never mistaken for a due date. A row
   * without them falls back to its escaped detail text, so legacy callers that
   * forward only an id, a title, badges and a detail keep working.
   */
  readonly status?: string;
  readonly owner?: string;
  readonly dueDate?: string;
  /**
   * The structured fields of a work-item row: its stored kind and its state.
   * The kind is stored vocabulary and renders as neutral plain text, while the
   * state is a workflow status and renders through `statusBadge`, so a kind
   * `waiting` never borrows a waiting task status's warning tone.
   */
  readonly kind?: string;
  readonly state?: string;
  /**
   * The server-owned completion day of a finished record, when stored. An
   * absent property stays absent, so an undated legacy finished row invents no
   * date and the finished-row presentation states that absence instead.
   */
  readonly finishedOn?: string;
}

/**
 * The empty sentence of a scoped work list: it names what is missing, so an
 * empty list says which family it is rather than a shared placeholder.
 */
function workEmptyMessage(base: "/tasks" | "/items"): string {
  return base === "/tasks" ? "No tasks recorded yet." : "No work items recorded yet.";
}

/**
 * The attention marker of a dated task row: a deferred slot the page resolves
 * once, with its one reference day, or the resolved badge when the caller
 * supplies that day directly.
 */
function attentionSlot(status: string, dueDate: string, today?: string): string {
  if (dueDate === "" || status === "done") return "";
  if (today !== undefined) {
    const label = dueLabel(status, dueDate, today);
    if (label === "") return "";
    return ` ${statusBadge(label === "Overdue" ? "overdue" : "due_soon")}`;
  }
  return ` <span class="attention" data-due-slot data-status="${escapeHtml(status)}" data-due-date="${escapeHtml(dueDate)}"></span>`;
}

/**
 * Render a list of work records as compact rows. Every row links to its detail
 * page and, separately, offers its edit workflow, so a closed or completed
 * record is just as reachable as an open one. A row with structured fields
 * renders its badges, owner, semantic `time` element and attention marker from
 * those fields; a legacy row renders its already-prepared escaped detail. A
 * list with a creation destination puts one outlined add action above its rows
 * (or above its missing-content sentence), so the next step sits with the list.
 */
export function workList(
  base: "/tasks" | "/items",
  entries: readonly WorkEntry[],
  options: {
    readonly today?: string;
    readonly newHref?: string;
    readonly newLabel?: string;
    /** The scope's own missing-content sentence, instead of the family default. */
    readonly empty?: string;
    /**
     * Opt in to the client page's row presentation: the quiet Edit control
     * carries an accessible name built from the record's escaped title, so a
     * page with many rows never offers a list of identical `Edit` links to a
     * screen reader. Absent, the row keeps the plain `Edit` label every other
     * caller has always rendered.
     */
    readonly editName?: boolean;
    /**
     * Opt in to the client page's composed row: the linked title and its named
     * pencil above a line of labelled facts (owner initials and name, priority
     * glyph and word, status pill, calendar date and the applicable urgency),
     * instead of the compact single-run row every other page keeps.
     */
    readonly clientRow?: boolean;
    /**
     * Opt in to the project's task row presentation: a dated task's calendar
     * date and its urgency label move into one deadline wrapper inside the
     * facts group, so the page's scoped rules can place the pair as one unit
     * beneath the title on a narrow list while keeping the desktop placement
     * on the facts line. Absent, the urgency stays the separate trailing line
     * and every other caller's markup is unchanged.
     */
    readonly projectTasks?: boolean;
    /**
     * Opt in to the finished-row presentation of the composed row: the row is
     * marked `data-row` for a shared disclosure reader, a finished task labels
     * its due date distinctly without an urgency, and a separate closing line
     * states the finish or closing day through `historyFinishDate`, or names
     * the missing date for an undated legacy record. Absent, every other
     * caller keeps its existing output exactly.
     */
    readonly finished?: HistoryPreferenceKind;
  } = {},
): string {
  const parts: string[] = [];
  if (options.newHref !== undefined && options.newHref !== "") {
    parts.push(
      secondaryAction(
        options.newHref,
        options.newLabel ?? (base === "/tasks" ? "Add task" : "Add work item"),
        true,
      ),
    );
  }
  if (entries.length === 0) {
    parts.push(`<p>${escapeHtml(options.empty ?? workEmptyMessage(base))}</p>`);
    return parts.join("\n");
  }
  const rows = entries
    .map((entry) => {
      const href = `${base}/${encodeURIComponent(entry.id)}`;
      const pieces: string[] = [titleLink(href, entry.title)];
      // The structured metadata a badge helper carries on its result is read
      // here, so a caller that forwards only `taskBadges`/`itemBadges` (the
      // hierarchy pages' legacy adapter) still renders typed fields; a caller
      // that supplies the fields itself wins.
      const carried = entry.badges as readonly string[] & {
        readonly status?: string;
        readonly owner?: string;
        readonly dueDate?: string;
        readonly kind?: string;
        readonly state?: string;
      };
      const status = entry.status ?? carried.status;
      const owner = entry.owner ?? carried.owner;
      const dueDate = entry.dueDate ?? carried.dueDate;
      const kind = entry.kind ?? carried.kind;
      const state = entry.state ?? carried.state;
      const known = status !== undefined && owner !== undefined;
      const itemKnown = kind !== undefined && state !== undefined;
      if (options.clientRow === true && (known || itemKnown)) {
        // The client page's composed row: the title and its pencil above one
        // line of labelled facts. Each fact is marked with the field it
        // states, so the page's own reader picks the owner, the priority, the
        // status, the date and the urgency from their own scopes.
        const priority = known ? entry.badges[1] ?? "" : "";
        const facts: string[] = [];
        if (known) {
          if (owner !== "") {
            facts.push(
              `<span class="owner"><span class="avatar" aria-hidden="true">${escapeHtml(initialsOf(owner!))}</span><span data-fact="owner">${escapeHtml(owner!)}</span></span>`,
            );
          }
          const priorityWord = enumLabel(priority);
          const tone = priority === "high" ? "high" : priority === "low" ? "low" : "normal";
          facts.push(
            `<span class="priority ${tone}" data-fact="priority">${priorityGlyph(priority)}<span>${escapeHtml(priorityWord)}</span></span>`,
          );
        }
        if (known) {
          facts.push(`<span data-fact="status" data-value="${escapeHtml(status!)}">${statusBadge(status!)}</span>`);
        } else {
          facts.push(`<span data-fact="kind">${escapeHtml(enumLabel(kind!))}</span>`);
          facts.push(`<span data-fact="state" data-value="${escapeHtml(state!)}">${statusBadge(state!)}</span>`);
        }
        const finishedKind = options.finished;
        let urgency = "";
        let deadlineDate = "";
        if (known && dueDate !== undefined && dueDate !== "") {
          const dueWord =
            finishedKind === undefined ? "" : `<span class="due-label">${escapeHtml("Due")}</span>`;
          deadlineDate = `<span class="date" data-row-date>${icon("calendar")}${dueWord}<time datetime="${escapeHtml(dueDate)}">${escapeHtml(readableDate(dueDate))}</time></span>`;
          const reference = options.today ?? localCalendarToday();
          urgency = finishedKind === undefined ? dueLabel(status!, dueDate, reference) : "";
        }
        const urgencyClass = urgency === "Overdue" ? "late" : urgency === "Due soon" ? "soon" : "";
        const urgencyLine =
          urgency === ""
            ? ""
            : `<p class="urgency ${urgencyClass}" data-fact="urgency">${escapeHtml(urgency)}</p>`;
        // A dated project task groups its date and its urgency in one wrapper
        // inside the facts group, so the page's scoped rules move the pair as
        // one unit; an undated task adds nothing. Every other caller keeps the
        // date among the facts and the urgency as its separate trailing line.
        if (options.projectTasks === true) {
          if (deadlineDate !== "") {
            facts.push(`<div class="deadline">${deadlineDate}${urgencyLine}</div>`);
          }
        } else if (deadlineDate !== "") {
          facts.push(deadlineDate);
        }
        const trailingUrgency = options.projectTasks === true ? "" : urgencyLine;
        const finishedLine =
          finishedKind === undefined
            ? ""
            : `<div class="finished" data-finished-line>${
                historyFinishDate(finishedKind, entry.finishedOn) ||
                escapeHtml(
                  finishedKind === "done" ? "Finish date not recorded" : "Closing date not recorded",
                )
              }</div>`;
        const holder = finishedKind === undefined ? "" : " data-row";
        const content = [
          `<div class="row-content" data-row-content data-record-id="${escapeHtml(entry.id)}"${holder}>`,
          `<div class="rowtop" data-row-title><span class="target">${titleLink(href, entry.title)}</span>${pencilEditLink(
            `${href}/edit`,
            entry.title,
          )}</div>`,
          `<div class="facts" data-row-facts>${facts.join(" ")}</div>`,
          trailingUrgency,
          finishedLine,
          "</div>",
        ].join("");
        return `<li class="row">${content}</li>`;
      }
      if (known) {
        // Every status renders with the shared semantic badge and its human
        // wording, so a done row is as readable as an open one.
        // The task priority rides in the second badge the helper returns.
        const priority = entry.badges[1];
        pieces.push(statusBadge(status));
        if (priority !== undefined) pieces.push(escapeHtml(enumLabel(priority)));
        if (owner !== "") pieces.push(escapeHtml(owner));
        if (dueDate !== undefined && dueDate !== "") {
          pieces.push(
            `<time datetime="${escapeHtml(dueDate)}">${escapeHtml(readableDate(dueDate))}</time>`,
          );
          const slot = attentionSlot(status, dueDate, options.today);
          if (slot !== "") pieces.push(slot.trim());
        }
      } else if (itemKnown) {
        // The kind is plain text; the state is a workflow status and takes the
        // shared semantic badge, exactly as the item's own summary does.
        pieces.push(escapeHtml(enumLabel(kind)));
        pieces.push(statusBadge(state));
      } else {
        for (const text of entry.badges) pieces.push(badge(text));
      }
      // A caller-supplied detail and detail badges are never dropped: the
      // structured fields decide the typed values, and whatever else the
      // caller carried still renders after them, escaped. The one exception is
      // a legacy caller's detail that only repeats the facts already rendered
      // from the structured fields (`describeTask`'s own wording): repeating
      // them would show the owner and raw due date twice. Anything else the
      // caller wrote is kept verbatim.
      for (const text of entry.detailBadges ?? []) pieces.push(badge(text));
      const redundant =
        known && entry.detail !== "" && entry.detail === generatedTaskDetail(owner!, dueDate);
      if (entry.detail !== "" && !redundant) {
        pieces.push(`<span class="detail">${escapeHtml(entry.detail)}</span>`);
      }
      // The row's content is one shrinkable track and its Edit action the
      // auto-width track beside it, so a long value wraps inside the content
      // before it can force the action onto a line of its own.
      // The row's content names the record it shows, whatever label its Edit
      // control carries: the stored id and the accessible edit name are two
      // separate decisions, so a reader ties a row to its record from the id.
      const content = `<span class="row-content" data-row-content data-record-id="${escapeHtml(entry.id)}">${pieces.filter((piece) => piece !== "").join(" ")}</span>`;
      const edit = rowEdit(`${href}/edit`, options.editName === true ? entry.title : undefined);
      // The client page's row presentation selects a row by its stored id, so a
      // test reads that row's own title, fields and Edit control without
      // inferring the record from a repeated name or from the row's position.
      return `<li class="row">${content}${edit}</li>`;
    })
    .join("\n");
  // The list that holds the rows is marked where it is rendered, so the inset
  // the phone layout gives the rows is read from this very element instead of
  // being inferred from its place beside the panel header.
  const listClass = options.projectTasks === true ? "rows task-list" : "rows";
  parts.push(`<ul class="${listClass}" data-row-list>${rows}</ul>`);
  return parts.join("\n");
}

/** The plain detail text of a task: owner and due date, when present. */
export function describeTask(task: Task): string {
  return generatedTaskDetail(task.owner, task.dueDate);
}

/**
 * The detail text `describeTask` writes for an owner and a due date. A row
 * that already renders those same facts from its structured fields drops a
 * caller detail that is exactly this text, so nothing is shown twice; the
 * helper is here so the two spellings cannot drift apart.
 */
function generatedTaskDetail(owner: string, dueDate: string | undefined): string {
  const parts: string[] = [];
  if (owner.trim() !== "") parts.push(`owner ${owner}`);
  if (dueDate !== undefined) parts.push(`due ${dueDate}`);
  return parts.join(", ");
}

/**
 * The text badges of a task: its status and its priority, in that fixed order.
 * The structured status, owner and due date ride on the same result as optional
 * properties, so a row renderer reads the typed fields instead of parsing the
 * detail text; the two array elements stay exactly as they were for callers
 * that only want the badges.
 */
export function taskBadges(task: Task): readonly string[] & {
  readonly status: string;
  readonly owner: string;
  readonly dueDate?: string;
} {
  return Object.assign([task.status, task.priority], {
    status: task.status,
    owner: task.owner,
    ...(task.dueDate === undefined ? {} : { dueDate: task.dueDate }),
  });
}

/** The plain detail text of a work item: none beyond its kind and state badges. */
export function describeItem(item: WorkItem): string {
  return "";
}

/**
 * The text badges of a work item: its kind and its state, in that fixed order.
 * The structured kind and state ride on the same result as optional properties,
 * so a row renders the kind as neutral text and the state as a status badge
 * instead of treating two different vocabularies alike; the two array elements
 * stay exactly as they were for callers that only want the badges.
 */
export function itemBadges(item: WorkItem): readonly string[] & {
  readonly kind: string;
  readonly state: string;
} {
  return Object.assign([item.kind, item.state], { kind: item.kind, state: item.state });
}

/** One row of a tally. */
export interface CountRow {
  readonly label: string;
  readonly count: number;
}

/** Render a tally as a list; a zero count is shown, not hidden. */
export function countList(rows: readonly CountRow[]): string {
  return `<ul>${rows
    .map((row) => `<li>${escapeHtml(row.label)}: ${escapeHtml(String(row.count))}</li>`)
    .join("")}</ul>`;
}

/** A work selection: one engagement, or one project inside it. */
type WorkScope =
  | { readonly engagementId: string }
  | { readonly engagementId: string; readonly projectId: string };

/**
 * Task counts by status for the selected engagement or project. Each scope is
 * selected explicitly through the store's filter, so a sibling's records are
 * never folded into another's tally. A task is in exactly one scope (its
 * engagement, or a project of it), so the counts of the engagement's
 * engagement-only work and of each project add up without counting a task
 * twice.
 */
export function taskStatusCounts(
  store: Store,
  clientId: string,
  scope: WorkScope,
): readonly CountRow[] {
  const snapshot = store.snapshot();
  // Effectively archived tasks are hidden from the tally, exactly as they are
  // hidden from the lists beside it, so the counts and the lists agree.
  const tasks = store
    .listTasks({ clientId, ...scope })
    .filter((task) => !isEffectivelyArchived(snapshot, task));
  return TASK_STATUSES.map((status) => ({
    label: status,
    count: tasks.filter((task) => task.status === status).length,
  }));
}

/** Open work-item counts for the selected engagement or project. */
export function openItemCount(
  store: Store,
  clientId: string,
  scope: WorkScope,
): number {
  const snapshot = store.snapshot();
  return store
    .listItems({ clientId, ...scope })
    .filter((item) => item.state === "open" && !isEffectivelyArchived(snapshot, item)).length;
}

/** The tasks and items that belong to an engagement but to no project. */
export function engagementOnlyWork(
  store: Store,
  clientId: string,
  engagementId: string,
): { readonly tasks: readonly Task[]; readonly items: readonly WorkItem[] } {
  const snapshot = store.snapshot();
  const tasks = store
    .listTasks({ clientId, engagementId })
    .filter((task) => task.projectId === undefined && !isEffectivelyArchived(snapshot, task));
  const items = store
    .listItems({ clientId, engagementId })
    .filter((item) => item.projectId === undefined && !isEffectivelyArchived(snapshot, item));
  return { tasks, items };
}

/** The tasks and items of one project. */
export function projectWork(
  store: Store,
  clientId: string,
  engagementId: string,
  projectId: string,
): { readonly tasks: readonly Task[]; readonly items: readonly WorkItem[] } {
  const snapshot = store.snapshot();
  return {
    tasks: store
      .listTasks({ clientId, engagementId, projectId })
      .filter((task) => !isEffectivelyArchived(snapshot, task)),
    items: store
      .listItems({ clientId, engagementId, projectId })
      .filter((item) => !isEffectivelyArchived(snapshot, item)),
  };
}

/** The row entries for a set of tasks, with their structured fields. */
export function taskEntries(tasks: readonly Task[]): readonly WorkEntry[] {
  return tasks.map((task) => ({
    id: task.id,
    title: task.title,
    badges: taskBadges(task),
    detail: describeTask(task),
    status: task.status,
    owner: task.owner,
    ...(task.dueDate === undefined ? {} : { dueDate: task.dueDate }),
    ...(task.finishedOn === undefined ? {} : { finishedOn: task.finishedOn }),
  }));
}

/** The card entries for a set of work items. */
export function itemEntries(items: readonly WorkItem[]): readonly WorkEntry[] {
  return items.map((item) => ({
    id: item.id,
    title: item.title,
    badges: itemBadges(item),
    detail: describeItem(item),
    kind: item.kind,
    state: item.state,
    ...(item.finishedOn === undefined ? {} : { finishedOn: item.finishedOn }),
  }));
}

/**
 * One linked work section: a heading, one outlined creation action and the
 * compact rows. The creation link sits above the rows, or above the missing
 * content sentence when the list is empty, so the next step stays adjacent.
 */
export function workSection(
  title: string,
  base: "/tasks" | "/items",
  newHref: string,
  entries: readonly WorkEntry[],
  options: { readonly today?: string } = {},
): PageSection {
  return {
    title,
    body: workList(base, entries, {
      ...(options.today === undefined ? {} : { today: options.today }),
      ...(newHref === "" ? {} : { newHref }),
    }),
  };
}

// ---------------------------------------------------------------------------
// Form controls and values
// ---------------------------------------------------------------------------

// Every task status is offered, `waiting` included: the temporary gate that
// refused a submitted waiting value is gone now the boards expose it.
// The offered enum options keep the exact stored token as each option's value;
// their common human wording is resolved when the form is rendered.
const STATUS_OPTIONS = TASK_FORM_STATUSES.map((status) => ({ value: status, label: status }));
const PRIORITY_OPTIONS = TASK_PRIORITIES.map((priority) => ({ value: priority, label: priority }));
const KIND_OPTIONS = ITEM_KINDS.map((kind) => ({ value: kind, label: kind }));
const STATE_OPTIONS = ITEM_STATES.map((state) => ({ value: state, label: state }));

// The presentation metadata that makes status, state, priority and kind
// values show as text badges on a record page or in a list.
const BADGE: FieldPresentation = Object.freeze({ badge: true });

/**
 * The optional no-project choice, offered first so it is the default, and every
 * project of the engagement. A project that is effectively archived stays
 * offered but is labelled as archived, so an existing link can be kept or
 * chosen rather than silently dropped; the label is text, escaped on render.
 */
function projectOptions(
  projects: readonly Project[],
  snapshot: Snapshot,
): readonly { readonly value: string; readonly label: string }[] {
  return [
    { value: "", label: "(no project)" },
    ...projects.map((project) => ({
      value: project.id,
      label: isEffectivelyArchived(snapshot, project) ? `${project.name} (archived)` : project.name,
    })),
  ];
}

const TASK_FIELDS: readonly FieldSpec[] = [
  { name: "title", label: "Title", required: true },
  { name: "status", label: "Status", type: "select", options: STATUS_OPTIONS, enumOptions: true, presentation: BADGE },
  { name: "priority", label: "Priority", type: "select", options: PRIORITY_OPTIONS, enumOptions: true, presentation: BADGE },
  { name: "owner", label: "Owner", optional: true },
  { name: "dueDate", label: "Due date", type: "date", optional: true },
  { name: "context", label: "Context", type: "textarea", optional: true },
];

const ITEM_FIELDS: readonly FieldSpec[] = [
  { name: "kind", label: "Kind", type: "select", options: KIND_OPTIONS, enumOptions: true, presentation: BADGE },
  { name: "title", label: "Title", required: true },
  { name: "context", label: "Context", type: "textarea", optional: true },
  { name: "state", label: "State", type: "select", options: STATE_OPTIONS, enumOptions: true, presentation: BADGE },
];

/**
 * The presentation of each work form, defined once per family: the ordered
 * groups its controls are shown under and the wording of its one filled button
 * in each mode. A route supplies the presentation of the mode it renders, so a
 * family's GET and its correction page share one definition. The groups name
 * the controls the existing field definitions supply, so profile views and
 * stored values are unchanged.
 */
const TASK_FORM: RecordFormDefinition = {
  groups: [
    { legend: "Task details", fields: ["title", "context"] },
    { legend: "Planning", fields: ["status", "priority", "owner", "dueDate", "projectId"] },
  ],
  labels: { create: "Create task", save: "Save task" },
};
const ITEM_FORM: RecordFormDefinition = {
  groups: [
    { legend: "Work item details", fields: ["title", "kind", "state", "context"] },
    { legend: "Placement", fields: ["projectId"] },
  ],
  labels: { create: "Create work item", save: "Save work item" },
};

// The presentation each route renders: the family's groups with the wording of
// the mode it shows.
const TASK_CREATE = recordPresentation(TASK_FORM, "create");
const TASK_SAVE = recordPresentation(TASK_FORM, "save");
const ITEM_CREATE = recordPresentation(ITEM_FORM, "create");
const ITEM_SAVE = recordPresentation(ITEM_FORM, "save");

/** The form values of a stored task, plus the id its edit posts back. */
function taskFormValues(task: Task): Record<string, string> {
  return {
    id: task.id,
    title: task.title,
    status: task.status,
    priority: task.priority,
    owner: task.owner,
    dueDate: task.dueDate ?? "",
    context: task.context,
    projectId: task.projectId ?? "",
  };
}

/** The form values of a stored work item, plus the id its edit posts back. */
function itemFormValues(item: WorkItem): Record<string, string> {
  return {
    id: item.id,
    kind: item.kind,
    title: item.title,
    context: item.context,
    state: item.state,
    projectId: item.projectId ?? "",
  };
}

/**
 * The controls of a task form: the record id and parent engagement (hidden,
 * server-chosen, so a corrected resubmission names the same record and parent),
 * the base fields and the project select. The optional `clientId` control is
 * hidden too; it is only added for an edit, whose submitted client is checked
 * against the stored record.
 */
function taskFields(
  projects: readonly Project[],
  snapshot: Snapshot,
  id = "",
  engagementId = "",
  clientId?: string,
): readonly FieldSpec[] {
  return [
    { name: "id", label: "Id", hidden: true, value: id },
    { name: "engagementId", label: "Engagement", hidden: true, value: engagementId },
    ...(clientId === undefined
      ? []
      : [{ name: "clientId", label: "Client", hidden: true, value: clientId }]),
    ...TASK_FIELDS,
    { name: "projectId", label: "Project", type: "select", options: projectOptions(projects, snapshot), optional: true },
  ];
}

function itemFields(
  projects: readonly Project[],
  snapshot: Snapshot,
  id = "",
  engagementId = "",
  clientId?: string,
): readonly FieldSpec[] {
  return [
    { name: "id", label: "Id", hidden: true, value: id },
    { name: "engagementId", label: "Engagement", hidden: true, value: engagementId },
    ...(clientId === undefined
      ? []
      : [{ name: "clientId", label: "Client", hidden: true, value: clientId }]),
    ...ITEM_FIELDS,
    { name: "projectId", label: "Project", type: "select", options: projectOptions(projects, snapshot), optional: true },
  ];
}

/** Initial values for a create form: selects at their first choice. */
function createTaskValues(): Record<string, string> {
  return {
    title: "",
    status: TASK_FORM_STATUSES[0],
    priority: TASK_PRIORITIES[1],
    owner: "",
    dueDate: "",
    context: "",
    projectId: "",
  };
}

function createItemValues(): Record<string, string> {
  return {
    kind: ITEM_KINDS[0],
    title: "",
    context: "",
    state: ITEM_STATES[0],
    projectId: "",
  };
}

/**
 * The values a work form actually supplied, for a correction form or for the
 * store. The parent links are never taken from the form. An edit changes only
 * the fields it was given and keeps the others. The project select always has
 * a value (empty for no project): on an edit an empty value clears the link,
 * and on a create it is an absent link.
 */
function suppliedValues(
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


/** The store's task edit for the supplied values; a blank project clears it. */
function taskEdit(values: Readonly<Record<string, string>>, create: boolean): TaskEdit {
  const edit: TaskEdit = {};
  for (const [key, value] of Object.entries(values)) {
    if (key === "projectId") continue;
    (edit as Record<string, string>)[key] = value;
  }
  if (Object.hasOwn(values, "projectId")) {
    if (values.projectId === "") {
      if (!create) edit.clearProject = true;
    } else {
      edit.projectId = values.projectId;
    }
  }
  return edit;
}

/** The store's work-item edit for the supplied values. */
function itemEdit(values: Readonly<Record<string, string>>, create: boolean): WorkItemEdit {
  const edit: WorkItemEdit = {};
  for (const [key, value] of Object.entries(values)) {
    if (key === "projectId") continue;
    (edit as Record<string, string>)[key] = value;
  }
  if (Object.hasOwn(values, "projectId")) {
    if (values.projectId === "") {
      if (!create) edit.clearProject = true;
    } else {
      edit.projectId = values.projectId;
    }
  }
  return edit;
}


/**
 * The controls of a form the submission omitted: the record's current value
 * when the edit has a record, otherwise the control's own initial value (a
 * create's select starts at its first choice). This is the value the rendered
 * form shows for an omitted control, so a supplied value is compared fairly
 * with it.
 */
function omittedControlValue(field: FieldSpec, record: object): string | undefined {
  const stored = record as Readonly<Record<string, unknown>>;
  const value = stored[field.name];
  if (typeof value === "string") return value;
  if (field.value !== undefined) return field.value;
  if (field.type === "select") return field.options?.[0]?.value ?? "";
  return undefined;
}

/**
 * Build a correctable form error from a refusal. The submitted values are kept
 * exactly as posted; every control the submission omitted is filled from the
 * stored record, so a corrected form carries the current record rather than
 * blank controls and an edit never blanks what it did not touch. A hidden
 * control keeps the server-chosen value. The refusal's message names the form's
 * problems in the summary and, for every visible control it names, associates
 * the message with that control.
 *
 * A validation refusal and a missing record named by the submission (a
 * nonexistent project selected on the form) are both problems the user can
 * correct, so both become form errors. A missing URL parent or edit target is
 * resolved before the write and never reaches here.
 *
 * `selected` is the project the submission chose on the form, when it chose
 * one. A refusal about that visible choice (an unknown project, on a create or
 * an edit) is associated with the project select; a refusal about the parent
 * chain or identity links names no visible control and stays in the summary.
 *
 * A create form always checks its submitted project itself: an unknown project
 * is refused with a message about `projectId`, associated with the project
 * select. An edit form's save goes to the store, which refuses a project that
 * does not exist with a missing-record message (`No project with id "..."`)
 * naming no control of its own; the presentation boundary associates such an
 * unknown project with the project select, as on the create path. A parent-chain
 * refusal (which needs a submitted parent link) names the hidden engagement
 * link and stays in the summary alone, and an existing identity conflict keeps
 * its precedence in the summary.
 */
function formFailure(
  error: unknown,
  values: Readonly<Record<string, string>>,
  fields: readonly FieldSpec[],
  action: string,
  record: ArchiveRecord | undefined,
  submittedProjectId: string | undefined,
  snapshot: Snapshot | undefined,
  recordFamily: ArchiveFamily | null,
  notice: string,
  presentation: FormPresentation,
): FormError | null {
  if (!(error instanceof ValidationError) && !(error instanceof MissingRecordError)) {
    return null;
  }
  const base = record ?? {};
  const filled: Record<string, string> = {};
  for (const field of fields) {
    // A hidden control keeps the server-chosen value; a visible one shows the
    // submitted value, else the stored value (or the control's initial value
    // for a create), else nothing.
    if (field.hidden) {
      filled[field.name] = field.value ?? "";
    } else if (Object.hasOwn(values, field.name)) {
      filled[field.name] = values[field.name];
    } else {
      filled[field.name] = omittedControlValue(field, base) ?? "";
    }
  }
  const errors = recordFormFieldErrors(
    error,
    recordFormFamily(recordFamily),
    filled,
    fields,
    submittedProjectId,
  );
  // A record hidden by an archive keeps its page marked after a refused save;
  // a creation form under an archived scope carries the parent's notice.
  const archive =
    record === undefined || snapshot === undefined || recordFamily === null
      ? ""
      : archiveNoticeFor(snapshot, record, recordFamily);
  const failure = new FormError(error.message, filled, errors, fields, action, error.diagnostic).withNotice(
    archive + notice,
  );
  return failure.withPresentation(presentation);
}

/** The model record family of one work route family. */
function recordFormFamily(family: ArchiveFamily | null): RecordFamily {
  return family === "items" ? "work item" : "task";
}

/** A record id from a path that names no record: a missing record. */
function decodeId(rawId: string, kind: string): string {
  try {
    return decodeURIComponent(rawId);
  } catch {
    throw new MissingRecordError(`No ${kind} for that path`);
  }
}

function findRecord<T extends { readonly id: string }>(
  items: readonly T[],
  id: string,
  kind: string,
): T {
  const found = items.find((item) => item.id === id);
  if (found === undefined) {
    throw new MissingRecordError(`No ${kind} with id ${JSON.stringify(id)}`);
  }
  return found;
}

/** The record id from a detail, edit or child-new path. */
function idFromPath(path: string): string {
  const parts = path.split("?")[0].split("/").slice(1);
  if (parts.length < 2) throw new MissingRecordError("No record for that path");
  return parts[1];
}

/** The projects of one engagement, ordered by name then id for a select. */
function projectChoices(snapshot: Snapshot, engagementId: string): readonly Project[] {
  return snapshot.projects
    .filter((project) => project.engagementId === engagementId)
    .sort((a, b) => (a.name === b.name ? a.id.localeCompare(b.id) : a.name.localeCompare(b.name)));
}

// ---------------------------------------------------------------------------
// Routes
// ---------------------------------------------------------------------------

function text(form: Readonly<Record<string, string>>, name: string): string {
  return form[name] ?? "";
}

/** A creation scope: the parent from the path, and its project when known. */
interface CreateScope {
  readonly client: Client;
  readonly engagement: Engagement;
  /** The project the creation form belongs to, when the path names one. */
  readonly project?: Project;
}

/** The note composer's one control: a required multi-line plain-text field. */
const NOTE_FIELDS: readonly FieldSpec[] = Object.freeze([
  { name: "text", label: "New note", type: "textarea" as const, required: true },
]);

/** The exact guidance shown for an empty or whitespace-only note. */
const NOTE_BLANK = "Type a note before adding it. Spaces alone don’t count.";

/** The corrected note form keeps its one filled button's wording. */
const NOTE_PRESENTATION: FormPresentation = Object.freeze({ submitLabel: "Add note" });

/** The decorative descending-order glyph beside a populated log's heading. */
const NOTE_ORDER_GLYPH =
  '<svg class="ico" viewBox="0 0 24 24" aria-hidden="true" focusable="false"><path d="M6 4v16m-3.5-4L6 20l3.5-4M11 5h10M11 10h7M11 15h4"/></svg>';

/** Build the work routes for a store. */
export function workRoutes(
  store: Store,
  options: { readonly now?: () => Date } = {},
): WorkRoutes {
  const snapshot = (): Snapshot => store.snapshot();
  /** The page's one reference day, from the injected clock when given. */
  const today = (): string => localCalendarToday(options.now?.() ?? new Date());

  /** The engagement and client a creation path names. */
  function engagementScope(snap: Snapshot, engagementId: string): CreateScope {
    const engagement = findRecord(snap.engagements, engagementId, "engagement");
    const client = findRecord(snap.clients, engagement.clientId, "client");
    return { client, engagement };
  }

  /** The project, engagement and client a creation path names. */
  function projectScope(snap: Snapshot, projectId: string): CreateScope {
    const project = findRecord(snap.projects, projectId, "project");
    const engagement = findRecord(snap.engagements, project.engagementId, "engagement");
    const client = findRecord(snap.clients, engagement.clientId, "client");
    return { client, engagement, project };
  }

  /**
   * The parent a creation POST names: the client and engagement derived from
   * the URL alone, never from the submitted form. The URL parent is
   * authoritative; a supplied parent id that differs from it, a blank one
   * included, is a refused submission and is reported as a correctable error
   * before any write or any submitted-project lookup. An omitted or matching
   * parent id is valid and the URL parent decides. This resolves only the
   * parent; the optional selected project is resolved separately, inside the
   * correction boundary, so an unknown or cross-engagement project becomes a
   * correctable form error. A nonexistent URL parent (or URL project) is a
   * missing record and stays a 404.
   */
  function postedParent(
    snap: Snapshot,
    path: string,
    form: Readonly<Record<string, string>>,
  ): {
    readonly scope: CreateScope;
    /** The project the URL path names, when it names one; the parent only. */
    readonly project?: Project;
    readonly parent: { readonly name: "engagementId"; readonly id: string };
    readonly conflict: ValidationError | null;
  } {
    const pathname = path.split("?")[0];
    const parts = pathname.split("/").slice(1);
    if (parts[0] === "engagements") {
      const engagementId = decodeId(parts[1] ?? "", "engagement");
      const scope = engagementScope(snap, engagementId);
      return {
        scope,
        parent: { name: "engagementId", id: engagementId },
        conflict: submittedParentConflict(form, scope),
      };
    }
    if (parts[0] === "projects") {
      // The project form posts to the engagement's new endpoint, with the
      // engagement derived from the URL project as its parent. The URL project
      // stays the parent; the submitted project is resolved separately.
      const projectId = decodeId(parts[1] ?? "", "project");
      const projectScopeResult = projectScope(snap, projectId);
      // The create form's scope is the engagement only (a blank project selector
      // creates engagement-only work); the URL project is reported separately so
      // a refusal still shows its notice.
      const scope = { client: projectScopeResult.client, engagement: projectScopeResult.engagement };
      return {
        scope,
        project: projectScopeResult.project,
        parent: { name: "engagementId", id: scope.engagement.id },
        conflict: submittedParentConflict(form, scope),
      };
    }
    throw new MissingRecordError("No parent for that path");
  }

  /**
   * Check that every submitted parent id, when present, names the parent the
   * URL chose. An omitted control is fine (a client that does not resubmit
   * hidden fields cannot tamper); a present but different value is refused,
   * and so is a present blank value (the client and engagement are never
   * chosen by a blank parent) or a submitted client id that names a different
   * client. The URL parent stays authoritative either way. The problem is
   * reported as invalid input on the correction form.
   */
  function submittedParentConflict(
    form: Readonly<Record<string, string>>,
    scope: CreateScope,
  ): ValidationError | null {
    if (
      Object.hasOwn(form, "engagementId") &&
      form["engagementId"] !== scope.engagement.id
    ) {
      const submitted = form["engagementId"];
      return new ValidationError(
        `Submitted engagementId ${JSON.stringify(submitted)} is not the parent engagement of this form`,
        {
          kind: "placement",
          reason: "conflicting_parents",
          selector: "engagementId",
          family: "engagement",
          id: submitted,
          links: [submitted, scope.engagement.id],
        },
      );
    }
    if (Object.hasOwn(form, "clientId") && form["clientId"] !== scope.client.id) {
      const submitted = form["clientId"];
      return new ValidationError(
        `Submitted clientId ${JSON.stringify(submitted)} is not the client of this engagement`,
        {
          kind: "placement",
          reason: "conflicting_parents",
          selector: "clientId",
          family: "client",
          id: submitted,
          links: [submitted, scope.client.id],
        },
      );
    }
    return null;
  }

  /**
   * The action a creation POST writes to: the parent engagement's new endpoint.
   * A project form posts to that endpoint too, with the engagement as parent.
   */
  function createAction(scope: CreateScope, family: "tasks" | "items"): string {
    return `/engagements/${encodeURIComponent(scope.engagement.id)}/${family}/new`;
  }

  /**
   * Attach the project a submission selected, refusing one outside the
   * engagement. This runs before the store so the correction form keeps the
   * submitted project and reports the problem in place.
   */
  function withSelectedProject(
    snap: Snapshot,
    scope: CreateScope,
    projectId: string,
    family: "tasks" | "items",
  ): CreateScope {
    if (projectId === "") return scope;
    const project = snap.projects.find((candidate) => candidate.id === projectId);
    if (project === undefined) {
      // The submitted project is the form's own visible choice, so the refusal
      // is associated with that control; the summary carries the same message.
      throw new ValidationError(
        `projectId: ${JSON.stringify(projectId)} is not a project of this engagement`,
        {
          kind: "record_field",
          family: family === "tasks" ? "task" : "work item",
          field: "projectId",
          reason: "invalid_project_id",
        },
      );
    }
    if (project.engagementId !== scope.engagement.id) {
      // An existing project of another engagement is not this form's choice: the
      // store owns that refusal and its message, so the selection is left
      // unattached and the notice keeps coming from the URL scope instead of
      // the foreign project.
      return scope;
    }
    return { ...scope, project };
  }

  /** The archive notice of the URL scope: the project of a project-scoped
   * create, otherwise the engagement. Each is resolved to its stored record so
   * the notice names the archived parent it is derived from. */
  function noticeText(snap: Snapshot, scope: CreateScope): string {
    const direct = scope.project !== undefined ? scope.project : scope.engagement;
    return archiveNotice(snap, direct);
  }

  /**
   * The archive notice a creation form, and a refused create, shows, chosen
   * from the submission's own project selector. A valid selected project of the
   * authoritative engagement is the record's effective parent, so its notice is
   * the one that matches the record the submission would create. An omitted
   * selector takes the URL scope: a project-scoped create keeps the URL
   * project's notice, otherwise the engagement's. A blank, unknown or
   * cross-engagement selection is not a parent of any record under this
   * engagement, so it keeps the URL scope's notice; the store still owns the
   * refusal of that selection, and existing validation stays unchanged.
   */
  function createFormNotice(
    snap: Snapshot,
    scope: CreateScope,
    selectedId: string,
    urlProject?: Project,
  ): string {
    if (selectedId !== "") {
      const selected = snap.projects.find((candidate) => candidate.id === selectedId);
      if (selected !== undefined && selected.engagementId === scope.engagement.id) {
        return archiveNotice(snap, selected);
      }
    }
    return archiveNotice(snap, urlProject !== undefined ? urlProject : scope.engagement);
  }

  function newPage(
    snap: Snapshot,
    scope: CreateScope,
    title: string,
    action: string,
    fields: readonly FieldSpec[],
    values: Readonly<Record<string, string>>,
    cancelHref: string,
    presentation: FormPresentation,
  ): Page {
    return renderPage(
      title,
      [
        `<nav>${titleLink("/", "Home")} · ${titleLink(cancelHref, "Cancel")}</nav>`,
        noticeText(snap, scope),
        renderForm({ action, fields, values, presentation }),
      ].join("\n"),
    );
  }

  /**
   * The controls and initial values of a creation form. A form opened under a
   * project preselects that project; the form posts to the engagement's new
   * endpoint with the engagement id as its hidden parent.
   */
  function createForm(
    title: string,
    snap: Snapshot,
    scope: CreateScope,
    base: "tasks" | "items",
  ): Page {
    const all = base === "tasks"
      ? taskFields(projectChoices(snap, scope.engagement.id), snap, "", scope.engagement.id)
      : itemFields(projectChoices(snap, scope.engagement.id), snap, "", scope.engagement.id);
    const fields: readonly FieldSpec[] = all.filter((field) => field.name !== "id");
    const values = base === "tasks" ? createTaskValues() : createItemValues();
    if (scope.project !== undefined) values.projectId = scope.project.id;
    const cancelHref = scope.project !== undefined
      ? `/projects/${encodeURIComponent(scope.project.id)}`
      : `/engagements/${encodeURIComponent(scope.engagement.id)}`;
    // A creation form under an archived scope stays usable; the notice names
    // the archived parent so the user knows the new record inherits its hiding.
    return newPage(
      snap,
      scope,
      title,
      createAction(scope, base),
      fields,
      values,
      cancelHref,
      base === "tasks" ? TASK_CREATE : ITEM_CREATE,
    );
  }

  /**
   * The controls of a create refusal: the URL parent as the hidden, fixed
   * engagement id and the submitted values. The hidden controls are filled
   * from their fixed values, never from the submission, so a corrected
   * resubmission names the same URL parent.
   */
  function createFields(snap: Snapshot, scope: CreateScope, base: "tasks" | "items"): readonly FieldSpec[] {
    const all = base === "tasks"
      ? taskFields(projectChoices(snap, scope.engagement.id), snap, "", scope.engagement.id)
      : itemFields(projectChoices(snap, scope.engagement.id), snap, "", scope.engagement.id);
    return all.filter((field) => field.name !== "id");
  }

  async function createTask(request: WorkRequest): Promise<WorkPage> {
    const snap = snapshot();
    // The URL parent is resolved first and stays a 404 when it is missing.
    const { scope, project: urlProject, conflict } = postedParent(snap, request.path, request.form);
    const action = createAction(scope, "tasks");
    const fields = createFields(snap, scope, "tasks");
    const values = suppliedValues(request.form, fields);
    // The selected project, when the submission gave a valid one, is resolved
    // inside the boundary; it stays available to the correction form so a
    // refused create keeps the selected project's archive notice.
    let selected: CreateScope = scope;
    try {
      // A supplied parent that differs from the URL parent is settled before any
      // submitted project is read, so a tampered request is refused without
      // resolving it and nothing is written.
      if (conflict !== null) throw conflict;
      // The optional selected project is resolved inside the boundary: an
      // unknown project is a correctable error, a blank one creates
      // engagement-only work.
      selected = withSelectedProject(snap, scope, text(request.form, "projectId"), "tasks");
      const input = {
        ...taskEdit(values, true),
        clientId: scope.client.id,
        engagementId: scope.engagement.id,
      };
      if (selected.project !== undefined) input.projectId = selected.project.id;
      const task = await store.createTask(input as TaskCreate);
      return redirect(`/tasks/${encodeURIComponent(task.id)}`);
    } catch (error) {
      const failure = formFailure(
        error,
        values,
        fields,
        action,
        undefined,
        undefined,
        snap,
        "tasks",
        createFormNotice(snap, scope, text(request.form, "projectId"), urlProject),
        TASK_CREATE,
      );
      if (failure !== null) throw failure;
      throw error;
    }
  }

  async function createItem(request: WorkRequest): Promise<WorkPage> {
    const snap = snapshot();
    // The URL parent is resolved first and stays a 404 when it is missing.
    const { scope, project: urlProject, conflict } = postedParent(snap, request.path, request.form);
    const action = createAction(scope, "items");
    const fields = createFields(snap, scope, "items");
    const values = suppliedValues(request.form, fields);
    // The selected project, when the submission gave a valid one, is resolved
    // inside the boundary; it stays available to the correction form so a
    // refused create keeps the selected project's archive notice.
    let selected: CreateScope = scope;
    try {
      // A supplied parent that differs from the URL parent is settled before any
      // submitted project is read, so a tampered request is refused without
      // resolving it and nothing is written.
      if (conflict !== null) throw conflict;
      // The optional selected project is resolved inside the boundary: an
      // unknown project is a correctable error, a blank one creates
      // engagement-only work.
      selected = withSelectedProject(snap, scope, text(request.form, "projectId"), "items");
      const input = {
        ...itemEdit(values, true),
        clientId: scope.client.id,
        engagementId: scope.engagement.id,
      };
      if (selected.project !== undefined) input.projectId = selected.project.id;
      const item = await store.createItem(input as WorkItemCreate);
      return redirect(`/items/${encodeURIComponent(item.id)}`);
    } catch (error) {
      const failure = formFailure(
        error,
        values,
        fields,
        action,
        undefined,
        undefined,
        snap,
        "items",
        createFormNotice(snap, scope, text(request.form, "projectId"), urlProject),
        ITEM_CREATE,
      );
      if (failure !== null) throw failure;
      throw error;
    }
  }

  /** The stored record an edit names, and its immutable parents. */
  function editTarget(
    request: WorkRequest,
    family: "tasks" | "items",
  ): {
    readonly snap: Snapshot;
    readonly record: Task | WorkItem;
    readonly engagement: Engagement;
    readonly fields: readonly FieldSpec[];
    readonly action: string;
    readonly conflict: ValidationError | null;
    readonly id: string;
  } {
    const snap = snapshot();
    const id = decodeId(idFromPath(request.path), family === "tasks" ? "task" : "item");
    const record =
      family === "tasks"
        ? findRecord(snap.tasks, id, "task")
        : findRecord(snap.items, id, "item");
    const engagement = findRecord(snap.engagements, record.engagementId, "engagement");
    const client = findRecord(snap.clients, engagement.clientId, "client");
    const fields = family === "tasks"
      ? taskFields(projectChoices(snap, engagement.id), snap, id, engagement.id, client.id)
      : itemFields(projectChoices(snap, engagement.id), snap, id, engagement.id, client.id);
    // An existing identity conflict takes precedence: a submitted id that
    // differs from the URL record is refused before any parent is compared.
    const submitted = request.form["id"];
    let conflict: ValidationError | null =
      submitted !== undefined && submitted !== "" && submitted !== record.id
        ? new ValidationError(
            `The submitted ${family === "tasks" ? "task" : "item"} id does not match this URL`,
            {
              kind: "placement",
              reason: "link_mismatch",
              selector: "id",
              family: family === "tasks" ? "task" : "work item",
              id: submitted,
              links: [submitted, record.id],
            },
          )
        : null;
    if (conflict === null) {
      // The record's own parents are immutable, so a supplied client or
      // engagement id that differs from them (a blank one included) is refused
      // before the store sees the edit; the rest of the submission is not
      // saved.
      const scope = { client, engagement };
      conflict = submittedParentConflict(request.form, scope);
    }
    return {
      snap,
      record,
      engagement,
      fields,
      action: `/${family}/${encodeURIComponent(record.id)}/edit`,
      id: record.id,
      conflict,
    };
  }

  async function updateTask(request: WorkRequest): Promise<WorkPage> {
    const target = editTarget(request, "tasks");
    const task = target.record as Task;
    const values = suppliedValues(request.form, target.fields);
    const recordId = task.id;
    const stored = target.snap.tasks.find((candidate) => candidate.id === recordId)!;
    try {
      if (target.conflict !== null) throw target.conflict;
      await store.updateTask(task.id, taskEdit(values, false));
      return redirect(`/tasks/${encodeURIComponent(task.id)}`);
    } catch (error) {
      const failure = formFailure(
        error,
        values,
        target.fields,
        target.action,
        stored,
        values["projectId"],
        target.snap,
        "tasks",
        "",
        TASK_SAVE,
      );
      if (failure !== null) throw failure;
      throw error;
    }
  }

  async function updateItem(request: WorkRequest): Promise<WorkPage> {
    const target = editTarget(request, "items");
    const item = target.record as WorkItem;
    const values = suppliedValues(request.form, target.fields);
    const recordId = item.id;
    const stored = target.snap.items.find((candidate) => candidate.id === recordId)!;
    try {
      if (target.conflict !== null) throw target.conflict;
      await store.updateItem(item.id, itemEdit(values, false));
      return redirect(`/items/${encodeURIComponent(item.id)}`);
    } catch (error) {
      const failure = formFailure(
        error,
        values,
        target.fields,
        target.action,
        stored,
        values["projectId"],
        target.snap,
        "items",
        "",
        ITEM_SAVE,
      );
      if (failure !== null) throw failure;
      throw error;
    }
  }

  /** Edit a task: the GET form starts from the stored record, the POST saves. */
  function editTaskForm(request: WorkRequest): Page {
    const target = editTarget(request, "tasks");
    const task = target.record as Task;
    const engagement = target.engagement;
    const client = findRecord(target.snap.clients, engagement.clientId, "client");
    return renderPage(
      "Edit task",
      [
        `<nav>${titleLink("/", "Home")} · ${titleLink(`/tasks/${encodeURIComponent(task.id)}`, "Cancel")}</nav>`,
        archiveNotice(snapshot(), task, { family: "tasks" }),
        renderForm({
          action: target.action,
          fields: target.fields,
          values: taskFormValues(task),
          presentation: TASK_SAVE,
        }),
        `<p>${uiLink(`/clients/${encodeURIComponent(client.id)}`, client.name)} · ${uiLink(`/engagements/${encodeURIComponent(engagement.id)}`, engagement.name)}</p>`,
      ].join("\n"),
    );
  }

  function editItemForm(request: WorkRequest): Page {
    const target = editTarget(request, "items");
    const item = target.record as WorkItem;
    const engagement = target.engagement;
    const client = findRecord(target.snap.clients, engagement.clientId, "client");
    return renderPage(
      "Edit work item",
      [
        `<nav>${titleLink("/", "Home")} · ${titleLink(`/items/${encodeURIComponent(item.id)}`, "Cancel")}</nav>`,
        archiveNotice(snapshot(), item, { family: "items" }),
        renderForm({
          action: target.action,
          fields: target.fields,
          values: itemFormValues(item),
          presentation: ITEM_SAVE,
        }),
        `<p>${uiLink(`/clients/${encodeURIComponent(client.id)}`, client.name)} · ${uiLink(`/engagements/${encodeURIComponent(engagement.id)}`, engagement.name)}</p>`,
      ].join("\n"),
    );
  }

  /** One task detail parent's own family and its resolved ancestry link. */
  interface TaskParent {
    readonly family: "Client" | "Engagement" | "Project";
    readonly link: LayoutAncestryLink;
  }

  /** The workspace-wide records whose names one hierarchy family can repeat. */
  function familyRecords(
    snap: Snapshot,
    family: TaskParent["family"],
  ): readonly { readonly id: string; readonly name: string }[] {
    if (family === "Client") return snap.clients;
    if (family === "Engagement") return snap.engagements;
    return snap.projects;
  }

  /**
   * The task's actual client, engagement and optional project, read from the
   * ancestry the layout already resolved for this path: the stored names and
   * the encoded detail destinations the record carries, archived or not.
   */
  function taskParents(
    task: Task,
    ancestry: readonly LayoutAncestryLink[],
  ): readonly TaskParent[] {
    const resolveParent = (id: string, kind: string): LayoutAncestryLink => {
      const found = ancestry.find((entry) => entry.id === id);
      if (found === undefined) {
        throw new MissingRecordError(`No ${kind} ancestry with id ${JSON.stringify(id)}`);
      }
      return found;
    };
    const parents: TaskParent[] = [
      { family: "Client", link: resolveParent(task.clientId, "client") },
      { family: "Engagement", link: resolveParent(task.engagementId, "engagement") },
    ];
    if (task.projectId !== undefined) {
      parents.push({ family: "Project", link: resolveParent(task.projectId, "project") });
    }
    return parents;
  }

  /**
   * Home's hierarchy qualification rule, applied to the task's actual parents: a
   * repeated exact name inside the chain, or a parent id whose name repeats in
   * its own workspace-wide visible family, numbers every parent the task links;
   * otherwise the plain stored names stand. The within-chain comparison uses the
   * actual resolved parents, so an archived task keeps the links it really has.
   */
  function taskParentLabels(
    parents: readonly TaskParent[],
    snap: Snapshot,
  ): readonly string[] {
    const names = new Set(parents.map((parent) => parent.link.name));
    const ambiguous =
      names.size < parents.length ||
      parents.some((parent) =>
        collisionIds(visibleRecords(snap, familyRecords(snap, parent.family))).has(parent.link.id),
      );
    return parents.map((parent) =>
      ambiguous ? numberedLabel(parent.family, parent.link.id, parent.link.name) : parent.link.name,
    );
  }

  /** The summary facts of a task, from its stored fields and the one day. */
  function taskSummaryFacts(
    task: Task,
    today: string,
    ancestry: readonly LayoutAncestryLink[],
    snap: Snapshot,
  ): readonly SummaryFact[] {
    // The title is the shell's single h1, never a summary fact. The task's
    // linked placement is stated once by the summary's own Client, Engagement
    // and Project facts, immediately after the due date, so a person arriving
    // directly at the task reads where it sits without opening anything.
    const facts: SummaryFact[] = [
      { label: "Status", value: statusBadge(task.status) },
      { label: "Priority", value: escapeHtml(enumLabel(task.priority)) },
      { label: "Owner", value: showValue(task.owner) },
      {
        label: "Due date",
        value:
          task.dueDate === undefined || task.dueDate === ""
            ? showValue("")
            : `<time datetime="${escapeHtml(task.dueDate)}">${escapeHtml(readableDate(task.dueDate))}</time>`,
      },
    ];
    const parents = taskParents(task, ancestry);
    const labels = taskParentLabels(parents, snap);
    parents.forEach((parent, at) => {
      facts.push({ label: parent.family, value: link(parent.link.href, labels[at]!) });
    });
    if (task.projectId === undefined) {
      facts.push({ label: "Project", value: escapeHtml("No project") });
    }
    if (task.dueDate !== undefined && task.dueDate !== "") {
      const label = dueLabel(task.status, task.dueDate, today);
      if (label !== "") {
        facts.push({
          label: "Attention",
          value: statusBadge(label === "Overdue" ? "overdue" : "due_soon"),
        });
      }
    }
    return facts;
  }

  /**
   * Append one dated note to a task: the URL task is resolved before the form
   * is inspected, so a missing or malformed target stays its own 404. Every
   * submitted control outside the one allowed `text` control is refused as a
   * summary-only correction that keeps the offered text; a blank text (spaces
   * and line breaks alone) is a field problem on the note control with the
   * exact guidance; any other refusal is the store's own and is left to its
   * existing path. A valid addition goes through the store's validated
   * `addTaskNote` unchanged and redirects back to the task.
   */
  async function submitTaskNote(request: WorkRequest): Promise<WorkPage> {
    const snap = snapshot();
    const id = decodeId(idFromPath(request.path), "task");
    const task = findRecord(snap.tasks, id, "task");
    const action = `/tasks/${encodeURIComponent(task.id)}/notes`;
    const detail = `/tasks/${encodeURIComponent(task.id)}`;
    const refusal = (
      values: Readonly<Record<string, string>>,
      errors: readonly FieldError[],
      message: string,
    ): FormError =>
      new FormError(message, values, errors, NOTE_FIELDS, action)
        .withNotice(archiveNotice(snap, task, { family: "tasks" }))
        .withPresentation(NOTE_PRESENTATION);
    const submitted = Object.keys(request.form);
    const unsupported = submitted.find((name) => name !== "text");
    const offered = text(request.form, "text");
    if (unsupported !== undefined) {
      throw refusal(
        { text: offered },
        [],
        `The form carried an unsupported field ${JSON.stringify(unsupported)}.`,
      );
    }
    if (offered.trim() === "") {
      throw refusal(
        { text: offered },
        [{ field: "text", message: NOTE_BLANK, value: offered, display: NOTE_BLANK }],
        NOTE_BLANK,
      );
    }
    // The submitted text reaches the store unchanged; a store or clock failure
    // keeps its own error path rather than becoming a correctable note error.
    await store.addTaskNote(task.id, offered);
    return redirect(detail);
  }

  /** One note's stored instant as the local calendar date and zero-padded time. */
  function noteTimestamp(note: TaskNote): string {
    const at = new Date(note.at);
    // The complete shared local date, weekday included, for the instant's own day.
    const dateText = readableDate(localCalendarToday(at));
    const hours = String(at.getHours()).padStart(2, "0");
    const minutes = String(at.getMinutes()).padStart(2, "0");
    return (
      `<time data-task-note-time datetime="${escapeHtml(note.at)}">` +
      `<strong data-task-note-date>${escapeHtml(dateText)}</strong> ` +
      `<span data-task-note-clock>${hours}:${minutes}</span></time>`
    );
  }

  /** The Notes section's action slot: the count and, when populated, the order. */
  function notesAction(count: number): string {
    const order =
      count === 0
        ? ""
        : `<span class="note-order" data-task-note-order>${NOTE_ORDER_GLYPH}Newest first</span>`;
    return `<span class="note-meta" data-task-note-meta><span class="note-count" data-task-note-count>${count}</span>${order}</span>`;
  }

  /** The native note composer posting to the task's own notes action. */
  function noteComposer(task: Task): string {
    return [
      `<form method="post" action="/tasks/${escapeHtml(encodeURIComponent(task.id))}/notes" class="note-composer" data-form data-task-note-composer>`,
      '<label class="visually-hidden" for="task-note-text">New note</label>',
      '<textarea id="task-note-text" name="text" rows="2" required placeholder="Write a note about this task…" aria-describedby="task-note-error" data-task-note-input></textarea>',
      `<button class="action-primary" type="submit">${icon("plus")}Add note</button>`,
      `<span class="note-error" id="task-note-error" role="alert" data-task-note-error>${escapeHtml(NOTE_BLANK)}</span>`,
      "</form>",
    ].join("\n");
  }

  /** The Notes panel: the composer, then the stored log in its stored order. */
  function notesSection(task: Task): PageSection {
    const notes = task.notes ?? [];
    const entries =
      notes.length === 0
        ? ""
        : [
            '<ol class="note-entries" data-task-note-entries>',
            ...notes.map(
              (note) =>
                `<li data-task-note-entry>${noteTimestamp(note)}<p data-task-note-text>${escapeHtml(note.text)}</p></li>`,
            ),
            "</ol>",
          ].join("\n");
    const empty =
      notes.length === 0
        ? '<p class="note-empty" data-task-note-empty>No notes yet.</p>'
        : "";
    return {
      title: "Notes",
      action: notesAction(notes.length),
      body: `<div class="note-body" data-task-note-body>${noteComposer(task)}${empty}${entries}</div>`,
    };
  }

  function showTask(request: WorkRequest): Page {
    const snap = snapshot();
    const id = decodeId(idFromPath(request.path), "task");
    const task = findRecord(snap.tasks, id, "task");
    // One reference day for this page: the summary's attention marker and
    // every marker its sections carry are resolved from it.
    const day = today();
    // One layout for this page: the shared shell and the summary's linked
    // parent facts read the very same resolved ancestry.
    const layout = layoutContextFor(request.path, snap);
    return recordPage({
      title: task.title,
      family: "Task",
      icon: "tasks",
      taskStatus: task.status,
      facts: taskSummaryFacts(task, day, layout.ancestry, snap),
      editHref: `/tasks/${encodeURIComponent(task.id)}/edit`,
      editLabel: "Edit task",
      layout,
      gridClass: " task-detail",
      sections: [
        // A stored context is prose under its own heading; a blank one is the
        // single quiet sentence, with no empty heading or placeholder pair.
        task.context === ""
          ? { title: "", body: "No context recorded." }
          : { title: "Context", body: showParagraph(task.context), icon: "scope" },
        notesSection(task),
        {
          title: "Record management",
          icon: "archive",
          body: [
            archiveNotice(snap, task, { family: "tasks" }),
            archiveControl("tasks", task.id, task.archived === true),
          ].join("\n"),
        },
      ],
    });
  }

  function showItem(request: WorkRequest): Page {
    const snap = snapshot();
    const id = decodeId(idFromPath(request.path), "item");
    const item = findRecord(snap.items, id, "item");
    return recordPage({
      title: item.title,
      family: "Work item",
      icon: "items",
      // The item's project is its linked ancestry, stated once by the shell's
      // Location breadcrumb; the facts state only the absence, when there is no
      // project to link.
      facts: [
        // Kind is stored vocabulary, not a workflow state: it is shown as
        // plain text, so a kind `waiting` never borrows a status's warning tone.
        { label: "Kind", value: escapeHtml(enumLabel(item.kind)) },
        { label: "State", value: statusBadge(item.state) },
        ...(item.projectId === undefined
          ? [{ label: "Project", value: escapeHtml("No project") }]
          : []),
      ],
      editHref: `/items/${encodeURIComponent(item.id)}/edit`,
      editLabel: "Edit work item",
      layout: layoutContextFor(request.path, snap),
      sections: [
        item.context === ""
          ? { title: "", body: "No context recorded." }
          : { title: "Context", body: showParagraph(item.context), icon: "scope" },
        {
          title: "Record management",
          icon: "archive",
          body: [
            archiveNotice(snap, item, { family: "items" }),
            archiveControl("items", item.id, item.archived === true),
          ].join("\n"),
        },
      ],
    });
  }

  return {
    tasksRecord: {
      get: { method: "GET", render: (request) => showTask(request) },
    },
    tasksEdit: {
      get: { method: "GET", render: (request) => editTaskForm(request) },
      post: {
        method: "POST",
        async render(request) {
          // A refused write throws a FormError, which the shell renders as a
          // correctable 400 page with the submitted values kept.
          return await updateTask(request);
        },
      },
    },
    tasksNotes: {
      post: {
        method: "POST",
        async render(request) {
          return await submitTaskNote(request);
        },
      },
    },
    tasksNew: {
      get: {
        method: "GET",
        render: (request) => {
          const snap = snapshot();
          const parts = request.path.split("?")[0].split("/").slice(1);
          const scope =
            parts[0] === "engagements"
              ? engagementScope(snap, decodeId(parts[1] ?? "", "engagement"))
              : projectScope(snap, decodeId(parts[1] ?? "", "project"));
          return createForm("New task", snap, scope, "tasks");
        },
      },
      post: {
        method: "POST",
        async render(request) {
          return await createTask(request);
        },
      },
    },
    itemsRecord: {
      get: { method: "GET", render: (request) => showItem(request) },
    },
    itemsEdit: {
      get: { method: "GET", render: (request) => editItemForm(request) },
      post: {
        method: "POST",
        async render(request) {
          return await updateItem(request);
        },
      },
    },
    itemsNew: {
      get: {
        method: "GET",
        render: (request) => {
          const snap = snapshot();
          const parts = request.path.split("?")[0].split("/").slice(1);
          const scope =
            parts[0] === "engagements"
              ? engagementScope(snap, decodeId(parts[1] ?? "", "engagement"))
              : projectScope(snap, decodeId(parts[1] ?? "", "project"));
          return createForm("New work item", snap, scope, "items");
        },
      },
      post: {
        method: "POST",
        async render(request) {
          return await createItem(request);
        },
      },
    },
  };
}

