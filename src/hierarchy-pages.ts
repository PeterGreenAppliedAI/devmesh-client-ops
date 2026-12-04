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
  childList,
  countList,
  describeItem,
  describeTask,
  clientGuidance,
  emptyState,
  groupedSections,
  itemBadges,
  primaryAction,
  taskBadges,
  engagementOnlyWork,
  link,
  openItemCount,
  pageWith,
  profileFields,
  projectWork,
  taskStatusCounts,
  taskEntries,
  itemEntries,
  workSection,
  workList,
  type PageSection,
  type WorkEntry,
} from "./work-pages.ts";
import { archiveControl, archiveNotice, archiveNoticeFor, visibleRecords } from "./archive-pages.ts";
import { localCalendarToday } from "./dashboard.ts";
import {
  clientMeetings,
  engagementImportHref,
  engagementMeetings,
  meetingSection,
  projectImportHref,
  projectMeetings,
} from "./meeting-pages.ts";

/** The card entries of a set of records, for `workList`. */
function workEntries<T extends { readonly id: string; readonly title: string }>(
  records: readonly T[],
  describe: (record: T) => string,
  badges: (record: T) => readonly string[],
): readonly WorkEntry[] {
  return records.map((record) => ({
    id: record.id,
    title: record.title,
    badges: badges(record),
    detail: describe(record),
  }));
}

/**
 * The row entries of a set of tasks, carrying the structured fields a row
 * renders from: the status, the owner and the stored due date. The task entry
 * helper does the same for the work pages, so a task row reads its typed fields
 * in both places and never a rewritten detail string.
 */
function taskWorkEntries(tasks: readonly Task[]): readonly WorkEntry[] {
  return tasks.map((task) => ({
    id: task.id,
    title: task.title,
    badges: taskBadges(task),
    detail: describeTask(task),
    status: task.status,
    owner: task.owner,
    ...(task.dueDate === undefined ? {} : { dueDate: task.dueDate }),
  }));
}

/** The row entries of a set of work items, carrying their structured kind and state. */
function itemWorkEntries(items: readonly WorkItem[]): readonly WorkEntry[] {
  return items.map((item) => ({
    id: item.id,
    title: item.title,
    badges: itemBadges(item),
    detail: describeItem(item),
    kind: item.kind,
    state: item.state,
  }));
}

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

function clientsListPage(snapshot: Snapshot): Page {
  // Effectively archived clients are hidden from the normal list; an archived
  // client stays reachable through its own URL and the Archived page, which
  // links every hidden record for discovery and restoration.
  const items = snapshot.clients
    .filter((client) => !isEffectivelyArchived(snapshot, client))
    .map((client) => ({
      href: `/clients/${encodeURIComponent(client.id)}`,
      label: client.name,
    }));
  return pageWith(
    "Clients",
    [
      { label: "Home", href: "/" },
      { label: "Clients", href: "/clients" },
    ],
    [
      { title: "Clients", body: `<p>${link("/clients/new", "New client")}</p>${childList(items)}` },
    ],
  );
}

/**
 * A linked list section: the page's one primary creation action (when given),
 * then the entries. When there are none, the empty state names what is missing
 * and offers the same creation action as the valid next step, or the scope's
 * own next step when the section cannot create its records directly (a
 * client's project list asks for an engagement first).
 */
function listSection(
  title: string,
  items: readonly { readonly href: string; readonly label: string; readonly badges?: readonly string[] }[],
  options: {
    readonly newHref?: string;
    readonly newLabel?: string;
    readonly empty?: string;
    readonly nextStep?: { readonly href: string; readonly label: string };
  } = {},
): PageSection {
  const body: string[] = [];
  if (options.newHref !== undefined && options.newLabel !== undefined) {
    body.push(primaryAction(options.newHref, options.newLabel));
  }
  if (items.length === 0 && options.empty !== undefined) {
    body.push(
      emptyState(
        options.empty,
        options.newHref !== undefined && options.newLabel !== undefined
          ? { href: options.newHref, label: options.newLabel }
          : options.nextStep,
      ),
    );
  } else {
    body.push(childList(items));
  }
  return { title, body: body.join("\n") };
}

/**
 * A card list section: the rendered cards, or an empty state that names what is
 * missing and points the user at the valid next step for this scope: opening
 * one of the client's engagements (where the work is created), or creating the
 * client's first engagement. The client overview never guesses a parent, so the
 * next step is an engagement page or its creation form, not a creation URL
 * under a guessed parent.
 */
function cardSection(
  title: string,
  cards: string,
  options: {
    readonly empty: string;
    readonly nextStep?: { readonly href: string; readonly label: string };
  },
): PageSection {
  const rendered = cards.trim();
  // A card list renders its cards, or its own placeholder sentence when it has
  // no entries; the placeholder is replaced by this section's empty state.
  const hasCards = rendered.includes("<li");
  return {
    title,
    body: hasCards ? rendered : emptyState(options.empty, options.nextStep),
  };
}

/** The card list of a set of tasks, showing their status and priority badges. */
function taskCardList(tasks: readonly Task[]): string {
  return workList("/tasks", taskEntries(tasks));
}

/** The card list of a set of work items, showing their kind and state badges. */
function itemCardList(items: readonly WorkItem[]): string {
  return workList("/items", itemEntries(items));
}

/**
 * The client overview: the profile, the client's engagements with their
 * statuses and projects, the work that needs attention, and the client-wide
 * meeting history. Closed and completed records are not hidden: they stay
 * reachable through their own lists, linked from the overview where they
 * belong. Every selector is narrowed by this client id, so a sibling client's
 * records never appear in the lists, histories or counts.
 */
function clientShowPage(client: Client, snapshot: Snapshot, store: Store, day: string): Page {
  const clientId = client.id;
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

  const engagementItems = engagements.map((engagement) => ({
    href: `/engagements/${encodeURIComponent(engagement.id)}`,
    label: engagement.name,
    badges: [engagement.status],
  }));
  const engagementById = new Map(engagements.map((engagement) => [engagement.id, engagement]));
  const projectItems = projects.map((project) => {
    const engagement = engagementById.get(project.engagementId);
    return {
      href: `/projects/${encodeURIComponent(project.id)}`,
      label: project.name,
      // The project's own status is the badge; its engagement is a separate
      // link, so a stored name can never be read as part of the status.
      badges: [project.status],
      trailing:
        engagement === undefined
          ? undefined
          : link(`/engagements/${encodeURIComponent(engagement.id)}`, engagement.name),
    };
  });

  // Current tasks include waiting: the actionable and waiting statuses are all
  // still live work, so open, in_progress and waiting are current; done is not.
  const currentTasks = tasks.filter(
    (task) => task.status === "open" || task.status === "in_progress" || task.status === "waiting",
  );
  const blockers = items.filter((item) => item.kind === "blocker" && item.state === "open");
  const questions = items.filter((item) => item.kind === "question" && item.state === "open");
  const decisions = items.filter((item) => item.kind === "decision");
  const openItems = (kind: "follow_up" | "commitment" | "waiting") =>
    items.filter((item) => item.kind === kind && item.state === "open");

  // Every empty list on the client overview points at its own valid next step:
  // choosing one of this client's engagements, where the work is created. A
  // client without an engagement is pointed at creating one. The client never
  // guesses a parent by opening the first engagement, so the choice is a link
  // to the client's engagement list (or to the client's new-engagement form),
  // never directly to an engagement page or a creation form under a guessed
  // parent.
  const nextStep: { readonly href: string; readonly label: string } =
    engagements.length === 0
      ? { href: `/clients/${encodeURIComponent(clientId)}/engagements/new`, label: "New engagement" }
      : { href: `/clients/${encodeURIComponent(clientId)}`, label: "Choose an engagement" };

  // The next steps are grouped by kind, each group with its own heading and
  // list (or its own empty state), so a follow-up, a commitment and a waiting
  // item are never merged into one undifferentiated list. Closed items are
  // excluded from every group; they stay reachable through their own lists on
  // the engagement and project pages.
  const nextStepGroups: readonly { readonly title: string; readonly empty: string; readonly items: readonly WorkItem[] }[] = [
    { title: "Open follow-ups", empty: "No open follow-ups.", items: openItems("follow_up") },
    { title: "Open commitments", empty: "No open commitments.", items: openItems("commitment") },
    { title: "Open waiting items", empty: "No open waiting items.", items: openItems("waiting") },
  ];
  const nextStepsBody = groupedSections(
    nextStepGroups.map((group) => ({
      title: group.title,
      body:
        group.items.length === 0
          ? emptyState(group.empty, nextStep)
          : itemCardList(group.items),
    })),
  );

  // Derived engagement counts: an engagement's tally is selected by its own
  // scope, which includes its project-linked records once. Summing project
  // tallies would count those twice, so only scope counts are shown.
  const countLines = engagements.map(
    (engagement) =>
      `<li>${link(`/engagements/${encodeURIComponent(engagement.id)}`, engagement.name)}${countList(
        taskStatusCounts(store, clientId, { engagementId: engagement.id }),
      )}</li>`,
  );

  return pageWith(
    client.name,
    [
      { label: "Home", href: "/" },
      { label: "Clients", href: "/clients" },
      { label: "Edit client", href: `/clients/${encodeURIComponent(clientId)}/edit` },
      { label: "Client board", href: `/clients/${encodeURIComponent(clientId)}/kanban` },
    ],
    [
      {
        title: "Archive",
        body: [archiveNotice(snapshot, client, { family: "clients" }), archiveControl("clients", client.id, client.archived === true)].join("\n"),
      },
      { title: "Profile", body: profileFields(CLIENT_FIELDS, client) },
      listSection("Engagements", engagementItems, {
        newHref: `/clients/${encodeURIComponent(clientId)}/engagements/new`,
        newLabel: "New engagement",
        empty: "No engagements yet.",
      }),
      listSection("Projects", projectItems, { empty: "No projects yet.", nextStep }),
      {
        title: "Adding work",
        body: clientGuidance(
          engagements.map((engagement) => ({
            href: `/engagements/${encodeURIComponent(engagement.id)}`,
            label: engagement.name,
          })),
        ),
      },
      {
        title: "Engagement counts",
        body:
          engagements.length === 0
            ? emptyState("No engagement counts yet.", {
                href: `/clients/${encodeURIComponent(clientId)}/engagements/new`,
                label: "New engagement",
              })
            : `<ul>${countLines.join("")}</ul>`,
      },
      cardSection("Current tasks (open, in progress or waiting)", taskCardList(currentTasks), {
        empty: "No current tasks.",
        nextStep,
      }),
      cardSection("Open blockers", itemCardList(blockers), {
        empty: "No open blockers.",
        nextStep,
      }),
      cardSection("Open questions", itemCardList(questions), {
        empty: "No open questions.",
        nextStep,
      }),
      cardSection("Decisions", itemCardList(decisions), {
        empty: "No decisions recorded yet.",
        nextStep,
      }),
      { title: "Next steps", body: nextStepsBody },
      meetingSection("Meeting history", "", clientMeetings(store, clientId), nextStep),
    ],
  );
}

function engagementShowPage(engagement: Engagement, snapshot: Snapshot, store: Store, day: string): Page {
  const client = findRecord(snapshot.clients, engagement.clientId, "client");
  const projects = visibleRecords(
    snapshot,
    snapshot.projects.filter((project) => project.engagementId === engagement.id),
  ).map((project) => ({
      href: `/projects/${encodeURIComponent(project.id)}`,
      label: project.name,
      badges: [project.status],
    }));
  const clientId = client.id;
  const engagementId = engagement.id;
  const newTaskHref = `/engagements/${encodeURIComponent(engagementId)}/tasks/new`;
  const newItemHref = `/engagements/${encodeURIComponent(engagementId)}/items/new`;
  const projectNewHref = `/engagements/${encodeURIComponent(engagementId)}/projects/new`;

  // Engagement-only work: tasks and items that belong to no project. Each
  // project's own work is shown beside it, so a project task is never listed
  // twice and every project list is a separate, explicit selection.
  const only = engagementOnlyWork(store, clientId, engagementId);
  const sections: PageSection[] = [
    {
      title: "Archive",
      body: [archiveNotice(snapshot, engagement, { family: "engagements" }), archiveControl("engagements", engagement.id, engagement.archived === true)].join("\n"),
    },
    { title: "Profile", body: profileFields(ENGAGEMENT_FIELDS, engagement) },
    {
      title: "Projects",
      body: [
        primaryAction(projectNewHref, "New project"),
        projects.length === 0
          ? emptyState("No projects yet.", { href: projectNewHref, label: "New project" })
          : childList(projects),
      ].join("\n"),
    },
    {
      title: "Engagement-only work",
      body: [
        ...[
          workSection("Tasks without a project", "/tasks", newTaskHref, taskWorkEntries(only.tasks), { today: day }),
          workSection("Work items without a project", "/items", newItemHref, itemWorkEntries(only.items), { today: day }),
        ].map((section) => `<h3>${escapeHtml(section.title)}</h3>${section.body}`),
        `<h3>Counts</h3>${countList(taskStatusCounts(store, clientId, { engagementId }))}`,
        `<p>Open work items: ${escapeHtml(String(openItemCount(store, clientId, { engagementId })))}</p>`,
      ].join("\n"),
    },
  ];

  sections.push(
    meetingSection(
      "Meeting history",
      `/engagements/${encodeURIComponent(engagementId)}/meetings/new`,
      engagementMeetings(store, clientId, engagementId),
      undefined,
      engagementImportHref(engagement.id),
    ),
  );

  for (const project of visibleRecords(
    snapshot,
    snapshot.projects.filter((candidate) => candidate.engagementId === engagementId),
  )) {
    const work = projectWork(store, clientId, engagementId, project.id);
    sections.push({
      title: `Project ${project.name}`,
      body: [
        `<p>${link(`/projects/${encodeURIComponent(project.id)}`, "Open project")}</p>`,
        `<h3>Tasks</h3>`,
        workList("/tasks", taskWorkEntries(work.tasks), { today: day }),
        `<h3>Work items</h3>`,
        workList("/items", itemWorkEntries(work.items), { today: day }),
        `<h3>Counts</h3>${countList(taskStatusCounts(store, clientId, { engagementId, projectId: project.id }))}`,
        `<p>Open work items: ${escapeHtml(String(openItemCount(store, clientId, { engagementId, projectId: project.id })))}</p>`,
      ].join("\n"),
    });
  }

  return pageWith(
    engagement.name,
    [
      { label: "Home", href: "/" },
      { label: "Clients", href: "/clients" },
      { label: client.name, href: `/clients/${encodeURIComponent(client.id)}` },
      { label: "Edit engagement", href: `/engagements/${encodeURIComponent(engagement.id)}/edit` },
      { label: "Engagement board", href: `/engagements/${encodeURIComponent(engagement.id)}/kanban` },
    ],
    sections,
  );
}

function projectShowPage(project: Project, snapshot: Snapshot, store: Store, day: string): Page {
  const engagement = findRecord(snapshot.engagements, project.engagementId, "engagement");
  const client = findRecord(snapshot.clients, engagement.clientId, "client");
  const work = projectWork(store, client.id, engagement.id, project.id);
  return pageWith(
    project.name,
    [
      { label: "Home", href: "/" },
      { label: "Clients", href: "/clients" },
      { label: client.name, href: `/clients/${encodeURIComponent(client.id)}` },
      { label: engagement.name, href: `/engagements/${encodeURIComponent(engagement.id)}` },
      { label: "Edit project", href: `/projects/${encodeURIComponent(project.id)}/edit` },
      { label: "Project board", href: `/projects/${encodeURIComponent(project.id)}/kanban` },
    ],
    [
      {
        title: "Archive",
        body: [archiveNotice(snapshot, project, { family: "projects" }), archiveControl("projects", project.id, project.archived === true)].join("\n"),
      },
      { title: "Profile", body: profileFields(PROJECT_FIELDS, project) },
      workSection(
        "Tasks",
        "/tasks",
        `/projects/${encodeURIComponent(project.id)}/tasks/new`,
        taskWorkEntries(work.tasks),
        { today: day },
      ),
      workSection(
        "Work items",
        "/items",
        `/projects/${encodeURIComponent(project.id)}/items/new`,
        itemWorkEntries(work.items),
        { today: day },
      ),
      {
        title: "Counts",
        body: [
          `<h3>Tasks by status</h3>${countList(taskStatusCounts(store, client.id, { engagementId: engagement.id, projectId: project.id }))}`,
          `<p>Open work items: ${escapeHtml(String(openItemCount(store, client.id, { engagementId: engagement.id, projectId: project.id })))}</p>`,
        ].join("\n"),
      },
      meetingSection(
        "Meeting history",
        `/projects/${encodeURIComponent(project.id)}/meetings/new`,
        projectMeetings(store, client.id, engagement.id, project.id),
        undefined,
        projectImportHref(project.id),
      ),
    ],
  );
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
export function hierarchyRoutes(
  store: Store,
  options: { readonly now?: () => Date } = {},
): HierarchyRoutes {
  const snapshot = (): Snapshot => store.snapshot();
  /**
   * The page's one reference day, from the injected clock when given. Every
   * hierarchy page resolves every deferred attention slot with this one value,
   * so several lists assembled before one render cannot disagree.
   */
  const today = (): string => localCalendarToday(options.now?.() ?? new Date());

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
            today(),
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
            today(),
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
            today(),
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
