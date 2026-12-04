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
  escapeHtml,
  fieldErrorsFor,
  FormError,
  redirect,
  renderForm,
  renderFormError,
  renderPage,
  recordPresentation,
  type FieldSpec,
  type FormPresentation,
  type RecordFormDefinition,
  type Page,
  type Redirect,
} from "./html.ts";
import { isEffectivelyArchived } from "./archive.ts";
import { ENGAGEMENT_STATUSES, MissingRecordError, ValidationError } from "./model.ts";
import { statusBadge } from "./ui-values.ts";
import { localCalendarToday } from "./dashboard.ts";
import { createStartHref } from "./create-start-pages.ts";
import { layoutContextFor } from "./layout.ts";
import type {
  Client,
  ClientCreate,
  Engagement,
  EngagementCreate,
  Project,
  ProjectCreate,
  Snapshot,
  Store,
  Task,
  WorkItem,
} from "./store.ts";
import {
  engagementOnlyWork,
  itemEntries,
  link,
  openItemCount,
  profileFields,
  projectWork,
  recordPage,
  taskEntries,
  taskStatusCounts,
  workList,
  type PageSection,
  type WorkEntry,
} from "./work-pages.ts";
import { archiveControl, archiveNotice, archiveNoticeFor, visibleRecords } from "./archive-pages.ts";
import {
  clientMeetings,
  engagementImportHref,
  engagementMeetings,
  meetingSection,
  projectImportHref,
  projectMeetings,
} from "./meeting-pages.ts";

/** A route's result: a page, or a fixed internal redirect after a write. */
export type HierarchyResult = Page | Redirect;

/** What a hierarchy route may read from an accepted request. */
export interface HierarchyRequest {
  readonly method: "GET" | "POST";
  /** The request path including any query string. */
  readonly path: string;
  /** The form fields of an accepted POST; empty for a GET. */
  readonly form: Readonly<Record<string, string>>;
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
  kind: string,
): T {
  let id: string;
  try {
    id = decodeURIComponent(rawId);
  } catch {
    // A malformed escape names no record: it is a missing record, not a
    // malformed request.
    throw new MissingRecordError(`No ${kind} with id ${JSON.stringify(rawId)}`);
  }
  const found = items.find((item) => item.id === id);
  if (found === undefined) {
    throw new MissingRecordError(`No ${kind} with id ${JSON.stringify(id)}`);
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

const CLIENT_FIELDS: readonly FieldSpec[] = [
  { name: "name", label: "Name", required: true },
  { name: "background", label: "Background", type: "textarea", optional: true },
  { name: "contacts", label: "Contacts", type: "textarea", optional: true },
  { name: "stakeholders", label: "Stakeholders", type: "textarea", optional: true },
  { name: "requirements", label: "Requirements", type: "textarea", optional: true },
  { name: "objectives", label: "Objectives", type: "textarea", optional: true },
];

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
    { legend: "Client details", fields: ["name", "background", "requirements", "objectives"] },
    { legend: "People", fields: ["contacts", "stakeholders"] },
  ],
  labels: { create: "Create client", save: "Save client" },
};
const ENGAGEMENT_FORM: RecordFormDefinition = {
  groups: [{ legend: "Engagement details", fields: ["name", "objectives", "status"] }],
  labels: { create: "Create engagement", save: "Save engagement" },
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
const ENGAGEMENT_CREATE = recordPresentation(ENGAGEMENT_FORM, "create");
const ENGAGEMENT_SAVE = recordPresentation(ENGAGEMENT_FORM, "save");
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

/** The status tally of one scope as number-first phrases; a zero is shown. */
function statusTally(rows: readonly { readonly label: string; readonly count: number }[]): string {
  const words: Readonly<Record<string, readonly [string, string]>> = {
    open: ["open task", "open tasks"],
    in_progress: ["task in progress", "tasks in progress"],
    waiting: ["waiting task", "waiting tasks"],
    done: ["done task", "done tasks"],
  };
  return `<ul>${rows
    .map((row) => {
      const [singular, plural] = words[row.label] ?? [row.label, row.label];
      return `<li>${escapeHtml(tallyPhrase(row.count, singular, plural))}</li>`;
    })
    .join("")}</ul>`;
}

/** The open work-item tally of one scope, number-first. */
function openItemPhrase(count: number): string {
  return `<p>${escapeHtml(tallyPhrase(count, "open work item", "open work items"))}</p>`;
}

/** The one outlined creation action of a list, ahead of its rows. */
function addAction(href: string, label: string): string {
  return `<p><a class="action-secondary" href="${escapeHtml(href)}">${escapeHtml(label)}</a></p>`;
}

/**
 * The prerequisite sentence of an archived client: every list of creatable
 * records names the existing `Restore` control in Overview instead of offering a
 * scoped chooser, because a hidden client's children stay hidden until it is
 * restored.
 */
const RESTORE_PREREQUISITE =
  "Use the Restore control in Overview before adding to this archived client.";

/** The prerequisite of a list whose scope is an archived client. */
function restorePrerequisite(): string {
  return `<p>${escapeHtml(RESTORE_PREREQUISITE)}</p>`;
}

/** One nested section of a page section: a heading and its body, as its own `<section>`. */
function nested(title: string, body: string): string {
  return `<section><h2>${escapeHtml(title)}</h2>${body}</section>`;
}

/** One compact hierarchy row: a linked record, its status badge and an optional tail. */
function statusRow(href: string, name: string, status: string, tail = ""): string {
  return `<li class="row"><a href="${escapeHtml(href)}">${escapeHtml(name)}</a> ${statusBadge(status)}${
    tail === "" ? "" : ` ${tail}`
  }</li>`;
}

/** A compact linked list, or the scope's own sentence when it has none. */
function rowsOr(rows: readonly string[], empty: string): string {
  return rows.length === 0
    ? `<p>${escapeHtml(empty)}</p>`
    : `<ul class="rows">${rows.join("\n")}</ul>`;
}

/** The Clients collection: one leading `Add client`, then visible clients in stored order. */
function clientsListPage(snapshot: Snapshot): Page {
  // Effectively archived clients are hidden from the normal list; an archived
  // client stays reachable through its own URL and the Archived page.
  const rows = visibleRecords(snapshot, snapshot.clients).map(
    (client) =>
      `<li class="row"><a href="/clients/${encodeURIComponent(client.id)}">${escapeHtml(client.name)}</a></li>`,
  );
  const body = [
    `<p class="primary-action"><a class="action-primary" href="/clients/new">Add client</a></p>`,
    rowsOr(rows, NO_CLIENTS_SENTENCE),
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

/** One scoped work group: its own heading, its own creation action and its rows. */
interface WorkGroup {
  readonly base: "/tasks" | "/items";
  /** The scope's creation destination; empty when the scope has no chooser. */
  readonly href: string;
  /** Shown before the rows in place of the action, when the scope has none. */
  readonly prerequisite?: string;
  readonly entries: readonly WorkEntry[];
  readonly empty: string;
}

/**
 * Render one scoped work group: its action first, then its rows or the group's
 * own missing-content sentence. The sentence is said once, so a group never
 * repeats a placeholder beside its own wording.
 */
function workGroupSection(group: WorkGroup, today: string): string {
  const label = group.base === "/tasks" ? "Add task" : "Add work item";
  // The shared row renderer owns the action, the rows and the sentence, so a
  // group that has its own wording passes it the same `newHref` and day.
  const list = workList(group.base, group.entries, {
    newHref: group.href,
    newLabel: label,
    today,
    empty: group.empty,
  });
  return group.href === "" && group.prerequisite !== undefined
    ? `<p>${escapeHtml(group.prerequisite)}</p>\n${list}`
    : list;
}

/**
 * The work groups of one client-wide or engagement-only scope, rendered as their
 * own nested sections: current tasks, open blockers, open questions, every
 * decision, and the three separate open next-step groups under one heading. Each
 * group is its own list with its own creation action, so a follow-up, a
 * commitment and a waiting item are never merged into one list.
 */
function clientWorkSections(
  tasks: readonly Task[],
  items: readonly WorkItem[],
  taskHref: string,
  itemHref: string,
  today: string,
  archived = false,
): string {
  // Current tasks include waiting: open, in_progress and waiting are all live
  // work; done is not.
  const currentTasks = tasks.filter(
    (task) => task.status === "open" || task.status === "in_progress" || task.status === "waiting",
  );
  const openItems = (kind: string) =>
    items.filter((item) => item.kind === kind && item.state === "open");
  const sections: readonly { readonly title: string; readonly body: string }[] = [
    {
      title: "Current tasks",
      body: workGroupSection(
        { base: "/tasks", href: taskHref,
          prerequisite: archived ? RESTORE_PREREQUISITE : undefined, entries: taskEntries(currentTasks), empty: "No current tasks." },
        today,
      ),
    },
    {
      title: "Open blockers",
      body: workGroupSection(
        { base: "/items", href: itemHref,
          prerequisite: archived ? RESTORE_PREREQUISITE : undefined, entries: itemEntries(openItems("blocker")), empty: "No open blockers." },
        today,
      ),
    },
    {
      title: "Open questions",
      body: workGroupSection(
        { base: "/items", href: itemHref,
          prerequisite: archived ? RESTORE_PREREQUISITE : undefined, entries: itemEntries(openItems("question")), empty: "No open questions." },
        today,
      ),
    },
    {
      title: "Decisions",
      body: workGroupSection(
        {
          base: "/items",
          href: itemHref,
          prerequisite: archived ? RESTORE_PREREQUISITE : undefined,
          entries: itemEntries(items.filter((item) => item.kind === "decision")),
          empty: "No decisions recorded yet.",
        },
        today,
      ),
    },
  ];
  const nextSteps: readonly { readonly title: string; readonly items: readonly WorkItem[]; readonly empty: string }[] = [
    { title: "Open follow-ups", items: openItems("follow_up"), empty: "No open follow-ups." },
    { title: "Open commitments", items: openItems("commitment"), empty: "No open commitments." },
    { title: "Open waiting items", items: openItems("waiting"), empty: "No open waiting items." },
  ];
  return [
    ...sections.map((section) => nested(section.title, section.body)),
    nested(
      "Next steps",
      nextSteps
        .map(
          (group) =>
            `<h3>${escapeHtml(group.title)}</h3>${workGroupSection(
              { base: "/items", href: itemHref,
          prerequisite: archived ? RESTORE_PREREQUISITE : undefined, entries: itemEntries(group.items), empty: group.empty },
              today,
            )}`,
        )
        .join("\n"),
    ),
  ].join("\n");
}

/**
 * The client detail page: the summary first, then Overview, Engagements, Work
 * and Meetings, in that order. Every selector is narrowed by this client id, so
 * a sibling client's records never appear in the lists, histories or counts.
 */
function clientShowPage(client: Client, snapshot: Snapshot, store: Store): Page {
  const clientId = client.id;
  const today = localCalendarToday();
  // An archived client's choosers are dead ends: the scoped Add destinations
  // refuse a hidden client, so every list of creatable records names the
  // existing Restore control in Overview as its prerequisite instead.
  const archived = isEffectivelyArchived(snapshot, client);
  const engagements = visibleRecords(
    snapshot,
    snapshot.engagements.filter((engagement) => engagement.clientId === clientId),
  );
  const engagementIds = new Set(engagements.map((engagement) => engagement.id));
  const projects = visibleRecords(
    snapshot,
    snapshot.projects.filter((project) => engagementIds.has(project.engagementId)),
  );
  const tasks = visibleRecords(snapshot, store.listTasks({ clientId }));
  const items = visibleRecords(snapshot, store.listItems({ clientId }));

  // The client-wide choosers are restricted to this client's own engagements;
  // an archived client offers the Restore prerequisite in their place.
  const taskHref = archived ? "" : createStartHref("task", { kind: "client", id: clientId });
  const itemHref = archived ? "" : createStartHref("work-item", { kind: "client", id: clientId });
  const meetingHref = archived ? "" : createStartHref("meeting", { kind: "client", id: clientId });

  // The client's engagements, each with its status, and the projects of those
  // engagements nested under the Engagements section, each with its status and
  // a link back to its parent engagement.
  const engagementRows = engagements.map(
    (engagement) =>
      `<li class="row"><a href="/engagements/${encodeURIComponent(engagement.id)}">${escapeHtml(
        engagement.name,
      )}</a> ${statusBadge(engagement.status)}</li>`,
  );
  const projectRows = projects.map((project) => {
    const parent = engagements.find((engagement) => engagement.id === project.engagementId);
    return statusRow(
      `/projects/${encodeURIComponent(project.id)}`,
      project.name,
      project.status,
      parent === undefined
        ? ""
        : link(`/engagements/${encodeURIComponent(parent.id)}`, parent.name),
    );
  });
  // The project list leads with its scoped actions: one per visible engagement
  // (each an outlined secondary action labelled with its engagement), or the
  // client's own new-engagement action first, then the prerequisite sentence,
  // then the empty list's sentence.
  // The archived case comes first: an archived client hides its engagements
  // from `visibleRecords`, so the new-engagement instruction belongs only to an
  // active client that has no visible engagement yet.
  const projectChoices = archived
    ? restorePrerequisite()
    : engagements.length === 0
      ? [
          addAction(newEngagementHref(clientId), "Add engagement"),
          `<p>${escapeHtml("Add an engagement before adding projects.")}</p>`,
        ].join("\n")
      : engagements
          .map((engagement) =>
            addAction(newProjectHref(engagement.id), `Add project to ${engagement.name}`),
          )
          .join("\n");
  // Per-engagement task totals stay together, each counted once by its own
  // scope so a project's tasks are never summed twice.
  const countRows = engagements.map(
    (engagement) =>
      `<li><a href="/engagements/${encodeURIComponent(engagement.id)}">${escapeHtml(
        engagement.name,
      )}</a>${statusTally(taskStatusCounts(store, clientId, { engagementId: engagement.id }))}</li>`,
  );

  const overview: PageSection = {
    title: "Overview",
    body: [
      nested("Profile", profileFields(CLIENT_FIELDS, client)),
      archiveNotice(snapshot, client, { family: "clients" }),
      archiveControl("clients", client.id, client.archived === true),
    ]
      .filter((part) => part !== "")
      .join("\n"),
  };

  const engagementSection: PageSection = {
    title: "Engagements",
    body: [
      archived ? restorePrerequisite() : addAction(newEngagementHref(clientId), "Add engagement"),
      rowsOr(engagementRows, "No engagements yet."),
      nested("Projects", [projectChoices, rowsOr(projectRows, "No projects yet.")].join("\n")),
      countRows.length === 0 ? "" : nested("Engagement counts", `<ul>${countRows.join("")}</ul>`),
    ]
      .filter((part) => part !== "")
      .join("\n"),
  };

  const workSection: PageSection = {
    title: "Work",
    body: clientWorkSections(tasks, items, taskHref, itemHref, today, archived),
  };

  const meetings = clientMeetings(store, clientId);
  const meetingBody = meetingSection("Meeting history", meetingHref, meetings);
  const meetingContent: PageSection = {
    title: "Meetings",
    body: nested(
      meetingBody.title,
      [archived ? restorePrerequisite() : "", meetingBody.body].filter((part) => part !== "").join("\n"),
    ),
  };

  return recordPage({
    title: client.name,
    facts: [
      { label: "Name", value: escapeHtml(client.name) },
      {
        label: "Status",
        value: statusBadge(isEffectivelyArchived(snapshot, client) ? "archived" : "active"),
      },
      {
        label: "Engagements",
        value: escapeHtml(tallyPhrase(engagements.length, "visible engagement", "visible engagements")),
      },
      {
        label: "Board",
        value: link(`/clients/${encodeURIComponent(clientId)}/kanban`, "Client board"),
      },
    ],
    editHref: `/clients/${encodeURIComponent(clientId)}/edit`,
    editLabel: "Edit client",
    sections: [overview, engagementSection, workSection, meetingContent],
    layout: layoutContextFor(`/clients/${encodeURIComponent(clientId)}`, snapshot),
  });
}

/**
 * The engagement detail page: the summary first, then Overview, Projects, Work
 * and Meetings. Work shows the engagement-only tasks and items, then each
 * visible project's own lists, so a project task is never listed twice.
 */
function engagementShowPage(engagement: Engagement, snapshot: Snapshot, store: Store): Page {
  const client = findRecord(snapshot.clients, engagement.clientId, "client");
  const clientId = client.id;
  const engagementId = engagement.id;
  const today = localCalendarToday();
  const projects = visibleRecords(
    snapshot,
    snapshot.projects.filter((project) => project.engagementId === engagementId),
  );
  const only = engagementOnlyWork(store, clientId, engagementId);
  const taskHref = createStartHref("task", { kind: "engagement", id: engagementId });
  const itemHref = createStartHref("work-item", { kind: "engagement", id: engagementId });
  const meetingHref = createStartHref("meeting", { kind: "engagement", id: engagementId });

  const overview: PageSection = {
    title: "Overview",
    body: [
      nested("Profile", profileFields(ENGAGEMENT_FIELDS, engagement, statusBadge)),
      archiveNotice(snapshot, engagement, { family: "engagements" }),
      archiveControl("engagements", engagement.id, engagement.archived === true),
      nested(
        "Counts",
        [
          statusTally(taskStatusCounts(store, clientId, { engagementId })),
          openItemPhrase(openItemCount(store, clientId, { engagementId })),
        ].join("\n"),
      ),
    ]
      .filter((part) => part !== "")
      .join("\n"),
  };

  const projectRows = projects.map((project) =>
    statusRow(
      `/projects/${encodeURIComponent(project.id)}`,
      project.name,
      project.status,
      link(`/engagements/${encodeURIComponent(engagementId)}`, engagement.name),
    ),
  );
  const projectSection: PageSection = {
    title: "Projects",
    body: [
      addAction(newProjectHref(engagementId), "Add project"),
      rowsOr(projectRows, "No projects yet."),
    ].join("\n"),
  };

  const projectSections = projects.map((project) => {
    const work = projectWork(store, clientId, engagementId, project.id);
    const body = [
      `<p>${link(`/projects/${encodeURIComponent(project.id)}`, "Open project")}</p>`,
      `<h3>Tasks</h3>`,
      workGroupSection(
        {
          base: "/tasks",
          href: createStartHref("task", { kind: "project", id: project.id }),
          entries: taskEntries(work.tasks),
          empty: "No tasks recorded yet.",
        },
        today,
      ),
      `<h3>Work items</h3>`,
      workGroupSection(
        {
          base: "/items",
          href: createStartHref("work-item", { kind: "project", id: project.id }),
          entries: itemEntries(work.items),
          empty: "No work items recorded yet.",
        },
        today,
      ),
      `<h3>Project totals</h3>`,
      statusTally(taskStatusCounts(store, clientId, { engagementId, projectId: project.id })),
      openItemPhrase(openItemCount(store, clientId, { engagementId, projectId: project.id })),
    ].join("\n");
    return `<h2>${escapeHtml(`Project ${project.name}`)}</h2>${body}`;
  });

  const workSection: PageSection = {
    title: "Work",
    body: [
      nested("Tasks without a project", workGroupSection(
        {
          base: "/tasks",
          href: taskHref,
          entries: taskEntries(only.tasks),
          empty: "No tasks recorded yet.",
        },
        today,
      )),
      nested("Work items without a project", workGroupSection(
        {
          base: "/items",
          href: itemHref,
          entries: itemEntries(only.items),
          empty: "No work items recorded yet.",
        },
        today,
      )),
      ...projectSections,
    ].join("\n"),
  };

  const meetings = engagementMeetings(store, clientId, engagementId);
  const meetingBody = meetingSection(
    "Meeting history",
    meetingHref,
    meetings,
    undefined,
    engagementImportHref(engagement.id),
  );
  const meetingContent: PageSection = {
    title: "Meetings",
    body: nested(meetingBody.title, meetingBody.body),
  };

  return recordPage({
    title: engagement.name,
    facts: [
      { label: "Name", value: escapeHtml(engagement.name) },
      { label: "Status", value: statusBadge(engagement.status) },
      { label: "Client", value: link(`/clients/${encodeURIComponent(clientId)}`, client.name) },
      {
        label: "Projects",
        value: escapeHtml(tallyPhrase(projects.length, "visible project", "visible projects")),
      },
      {
        label: "Board",
        value: link(`/engagements/${encodeURIComponent(engagementId)}/kanban`, "Engagement board"),
      },
    ],
    editHref: `/engagements/${encodeURIComponent(engagementId)}/edit`,
    editLabel: "Edit engagement",
    sections: [overview, projectSection, workSection, meetingContent],
    layout: layoutContextFor(`/engagements/${encodeURIComponent(engagementId)}`, snapshot),
  });
}

/**
 * The project detail page: the summary first, then Overview, Work and Meetings.
 * Only this project's own selection is shown, so a sibling project's work never
 * appears.
 */
function projectShowPage(project: Project, snapshot: Snapshot, store: Store): Page {
  const engagement = findRecord(snapshot.engagements, project.engagementId, "engagement");
  const client = findRecord(snapshot.clients, engagement.clientId, "client");
  const clientId = client.id;
  const engagementId = engagement.id;
  const projectId = project.id;
  const today = localCalendarToday();
  const work = projectWork(store, clientId, engagementId, projectId);

  const overview: PageSection = {
    title: "Overview",
    body: [
      nested("Profile", profileFields(PROJECT_FIELDS, project, statusBadge)),
      archiveNotice(snapshot, project, { family: "projects" }),
      archiveControl("projects", project.id, project.archived === true),
      nested(
        "Counts",
        [
          statusTally(taskStatusCounts(store, clientId, { engagementId, projectId })),
          openItemPhrase(openItemCount(store, clientId, { engagementId, projectId })),
        ].join("\n"),
      ),
    ]
      .filter((part) => part !== "")
      .join("\n"),
  };

  const workSection: PageSection = {
    title: "Work",
    body: [
      nested("Tasks", workGroupSection(
        {
          base: "/tasks",
          href: createStartHref("task", { kind: "project", id: projectId }),
          entries: taskEntries(work.tasks),
          empty: "No tasks recorded yet.",
        },
        today,
      )),
      nested("Work items", workGroupSection(
        {
          base: "/items",
          href: createStartHref("work-item", { kind: "project", id: projectId }),
          entries: itemEntries(work.items),
          empty: "No work items recorded yet.",
        },
        today,
      )),
    ].join("\n"),
  };

  const meetings = projectMeetings(store, clientId, engagementId, projectId);
  const meetingBody = meetingSection(
    "Meeting history",
    createStartHref("meeting", { kind: "project", id: projectId }),
    meetings,
    undefined,
    projectImportHref(projectId),
  );
  const meetingContent: PageSection = {
    title: "Meetings",
    body: nested(meetingBody.title, meetingBody.body),
  };

  return recordPage({
    title: project.name,
    facts: [
      { label: "Name", value: escapeHtml(project.name) },
      { label: "Status", value: statusBadge(project.status) },
      { label: "Client", value: link(`/clients/${encodeURIComponent(clientId)}`, client.name) },
      {
        label: "Engagement",
        value: link(`/engagements/${encodeURIComponent(engagementId)}`, engagement.name),
      },
      {
        label: "Board",
        value: link(`/projects/${encodeURIComponent(projectId)}/kanban`, "Project board"),
      },
    ],
    editHref: `/projects/${encodeURIComponent(projectId)}/edit`,
    editLabel: "Edit project",
    sections: [overview, workSection, meetingContent],
    layout: layoutContextFor(`/projects/${encodeURIComponent(projectId)}`, snapshot),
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

/** Values for an edit form: every field starts from the stored record. */
function editFormValues(record: object): Record<string, string> {
  const values: Record<string, string> = {};
  for (const [key, value] of Object.entries(record)) {
    if (typeof value === "string") values[key] = value;
  }
  return values;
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
  const body = [
    `<nav>${link("/", "Home")}${link(cancelHref, "Cancel")}</nav>`,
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
  const base = record === undefined ? {} : editFormValues(record);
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
  const errors = fieldErrorsFor(error.message, filled, fields);
  return new FormError(error.message, filled, errors, fields, action)
    .withNotice(notice)
    .withPresentation(presentation);
}

function text(form: Readonly<Record<string, string>>, name: string): string {
  return form[name] ?? "";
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
  kind: string,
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
      const client = await store.createClient(values as unknown as ClientCreate);
      return redirect(`/clients/${encodeURIComponent(client.id)}`);
    } catch (error) {
      const failure = formFailure(error, values, CLIENT_FIELDS, "/clients/new", undefined, "", CLIENT_CREATE);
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
      await store.updateClient(client.id, values);
      return redirect(`/clients/${encodeURIComponent(client.id)}`);
    } catch (error) {
      const failure = formFailure(
        error,
        values,
        fields,
        action,
        client,
        archiveNoticeFor(snapshot(), client, "clients"),
        CLIENT_SAVE,
      );
      if (failure !== null) throw failure;
      throw error;
    }
  }

  async function createEngagement(form: Readonly<Record<string, string>>): Promise<HierarchyResult> {
    const client = findRecord(snapshot().clients, text(form, "clientId"), "client");
    const values = suppliedFields(form, ENGAGEMENT_FIELDS);
    const input = { ...values, clientId: client.id } as unknown as EngagementCreate;
    try {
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
        ENGAGEMENT_CREATE,
      );
      if (failure !== null) throw failure;
      throw error;
    }
  }

  async function editEngagement(request: HierarchyRequest): Promise<HierarchyResult> {
    const target = editTarget(snapshot().engagements, request, "engagement");
    const engagement = target.record;
    const action = `/engagements/${encodeURIComponent(engagement.id)}/edit`;
    const fields = submissionFields(ENGAGEMENT_FIELDS, hiddenId(engagement.id));
    const values = suppliedFields(request.form, ENGAGEMENT_FIELDS);
    const refusal = target.conflict;
    try {
      if (refusal !== null) throw refusal;
      await store.updateEngagement(engagement.id, values);
      return redirect(`/engagements/${encodeURIComponent(engagement.id)}`);
    } catch (error) {
      const failure = formFailure(
        error,
        values,
        fields,
        action,
        engagement,
        archiveNoticeFor(snapshot(), engagement, "engagements"),
        ENGAGEMENT_SAVE,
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
          renderHierarchyForm("New client", "/clients/new", CLIENT_FIELDS, createFormValues(CLIENT_FIELDS), CLIENT_CREATE, "/clients"),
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
            editFormValues({ ...client, id: client.id }),
            CLIENT_SAVE,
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
            "New engagement",
            // The form posts to the collection's new endpoint, which writes
            // one engagement under the client carried in the hidden field.
            `/engagements/new`,
            fields,
            createFormValues(fields),
            ENGAGEMENT_CREATE,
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
          ),
      },
    },
    engagementsEdit: {
      get: {
        method: "GET",
        render: (request) => {
          const snap = snapshot();
          const engagement = findRecord(snap.engagements, idFromPath(request.path), "engagement");
          const fields = submissionFields(ENGAGEMENT_FIELDS, hiddenId(engagement.id));
          return renderHierarchyForm(
            "Edit engagement",
            `/engagements/${encodeURIComponent(engagement.id)}/edit`,
            fields,
            editFormValues({ ...engagement, id: engagement.id }),
            ENGAGEMENT_SAVE,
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
