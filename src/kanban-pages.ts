/**
 * Protected board pages: the read-only kanban views under `/kanban` and the
 * exact `POST /tasks/:id/move` movement endpoint.
 *
 * A board is server-rendered HTML built from the store's own read-only
 * selector (`selectKanban`), so it shows exactly the visible tasks of one
 * scope in the four fixed counted lanes open, in_progress, waiting and done.
 * The page opens on one introduction holding the shell's own `Kanban` heading,
 * a summary derived from the very groups the lanes show (`6 tasks across 2
 * clients`) and the scope's one filled `Add task` action. Below it one board
 * header pairs a `Task board` title with the board's one closed `Scope: …`
 * picker, which offers every real board link grouped by kind. The four lanes
 * follow, each with a tinted header carrying a status dot, the status in words
 * and its own numeric count. Every card links to its task detail page and keeps
 * the decisions on its closed face: an icon-labelled priority beside one
 * ellipsis `Task options` disclosure, the linked title, the linked client with
 * its coloured dot, the owner with initials and, when dated, the readable date
 * with its attention badge. The engagement and optional project links, the
 * missing facts and the native movement form sit inside that disclosure.
 *
 * Movement is a small, no-script form post: the URL names the task and the
 * submission carries `status`, `scopeKind` and `scopeId` plus the optional
 * `id`, `clientId`, `engagementId` and `projectId` identity assertions. The
 * assertions are compared with the current record by the store and never edit
 * anything else; other fields are ignored. The URL ids are decoded and looked
 * up first, so a missing or malformed id is a 404. An invalid status is a
 * correctable `FormError` (400) that keeps the submitted status and the
 * validated scope; an invalid scope or a conflicting assertion is a plain 400
 * without a write; a persistence failure propagates as the shell's generic 500.
 * A successful move redirects (303) to the server-built path of the validated
 * scope, never to a submitted destination.
 *
 * Archived scopes stay usable: their board page carries an archive notice and
 * shows an empty board, and a stale submission from such a page still moves the
 * archived task (existing editable-archive practice) while the redirected board
 * keeps hiding it.
 */
import { isEffectivelyArchived } from "./archive.ts";
import {
  escapeHtml,
  fieldErrorsForDiagnostic,
  link,
  primaryAddLink,
  uiLink,
  FormError,
  redirect,
  renderPage,
  type FieldSpec,
  type Page,
  type Redirect,
} from "./html.ts";
import { choiceDiagnostic } from "./model.ts";
import {
  assertTaskIdentity,
  requireBoardScope,
  requireBoardStatus,
  requireExpectations,
  selectKanban,
  taskInScope,
  type BoardScope,
  type KanbanBoard,
  type KanbanGroup,
  type KanbanGroupKind,
} from "./kanban.ts";
import { MissingRecordError, ValidationError, type Task, type TaskIdentityExpectation } from "./model.ts";
import type { Client, Engagement, Project, Snapshot, Store } from "./store.ts";
import { archiveNotice } from "./archive-pages.ts";
import { renderWorkspaceCollectionContent, tasksSortValue } from "./workspace-list-content.ts";
import { renderTasksDocument, TASK_BOARD_ID, TASK_LIST_ID } from "./task-views.ts";
import { createStartHref } from "./create-start-pages.ts";
import { layoutContextFor } from "./layout.ts";
import { initialsOf, localCalendarToday, taskDate } from "./dashboard.ts";
import { enumLabel, statusBadge } from "./ui-values.ts";
import { icon, priorityGlyph } from "./ui-icons.ts";
import { titleLink } from "./work-pages.ts";
import { groupFinished } from "./finished-history.ts";
import { HISTORY_STYLE, historyFinishDate, historySections, historySwitch } from "./history-controls.ts";
import type { HistoryPreferences } from "./history-preferences.ts";
import type { FinishedGroup } from "./finished-history.ts";

/** The result of rendering one board page, or a fixed redirect after a move. */
export type KanbanPage = Page | Redirect;

/** What a board route may read from an accepted request. */
export interface KanbanRequest {
  readonly method: "GET" | "POST";
  /** The request path including any query string (the query is never read). */
  readonly path: string;
  /** The form fields of an accepted POST; empty for a GET. */
  readonly form: Readonly<Record<string, string>>;
  /** The remembered history preferences the server supplies for an eligible GET. */
  readonly history?: HistoryPreferences;
}

/** A guarded board route; `render` runs only after the request checks pass. */
export interface KanbanRoute {
  readonly method: "GET" | "POST";
  render(request: KanbanRequest): Promise<KanbanPage> | KanbanPage;
}

/** The route shape registered under one fixed board path. */
export interface KanbanPathRoute {
  readonly get?: KanbanRoute;
  readonly post?: KanbanRoute;
}

/** The board route table. Boards are GET-only; movement takes the POST. */
export interface KanbanRoutes {
  readonly board: KanbanPathRoute;
  readonly move: KanbanPathRoute;
}

/** The fixed board paths the table registers. */
export type KanbanPath =
  | "/kanban"
  | "/clients/:id/kanban"
  | "/engagements/:id/kanban"
  | "/projects/:id/kanban"
  | "/tasks/:id/move";

/**
 * Match a request path against the fixed board patterns, returning the matched
 * pattern and the raw (undecoded) id in its path, or null for any other path so
 * an unregistered path is refused before any handler runs. The id is not
 * decoded here: a malformed escape names no record.
 */
export function matchKanbanPath(
  path: string,
): { readonly pattern: KanbanPath; readonly id: string } | null {
  const pathname = path.split("?")[0];
  if (pathname === "/kanban") return { pattern: "/kanban", id: "" };
  const parts = pathname.split("/").slice(1);
  // A trailing slash leaves an empty segment, which names no record.
  if (parts.length !== 3) return null;
  if (parts.some((part) => part === "")) return null;
  if (
    parts[2] === "kanban" &&
    (parts[0] === "clients" || parts[0] === "engagements" || parts[0] === "projects") &&
    parts[1] !== "new"
  ) {
    return { pattern: `/${parts[0]}/:id/kanban` as KanbanPath, id: parts[1] };
  }
  if (parts[0] === "tasks" && parts[2] === "move" && parts[1] !== "new") {
    return { pattern: "/tasks/:id/move", id: parts[1] };
  }
  return null;
}

/** Pick the registered route for a matched pattern from the table. */
export function routeForKanbanPattern(
  routes: KanbanRoutes,
  pattern: KanbanPath,
  method: "GET" | "POST",
): KanbanRoute | undefined {
  const slot = pattern === "/tasks/:id/move" ? routes.move : routes.board;
  return method === "POST" ? slot.post : slot.get;
}

// ---------------------------------------------------------------------------
// Rendering helpers
// ---------------------------------------------------------------------------

/** The scope's own heading word, per narrowed kind. */
const SCOPE_WORDS: Readonly<Record<"client" | "engagement" | "project", string>> = Object.freeze({
  client: "Client",
  engagement: "Engagement",
  project: "Project",
});

/**
 * The closed picker's own summary: the whole workspace, or the scope kind and
 * the stored record's name. It is plain text, escaped by its renderer.
 */
function scopeSummary(snapshot: Snapshot, board: KanbanBoard): string {
  const scope = board.scope;
  if (scope.kind === "all") return "Scope: All work";
  const name =
    scope.kind === "client"
      ? findScopeName<Client>(snapshot.clients, scope.id, "client")
      : scope.kind === "engagement"
        ? findScopeName<Engagement>(snapshot.engagements, scope.id, "engagement")
        : findScopeName<Project>(snapshot.projects, scope.id, "project");
  return `Scope: ${SCOPE_WORDS[scope.kind]} \u00b7 ${name}`;
}

/**
 * The board's one scope picker: a native `details`, closed on arrival, whose
 * summary names the board's own scope and whose body is the grouped navigation
 * of every real board link.
 */
function scopePicker(snapshot: Snapshot, board: KanbanBoard): string {
  return `<details class="board-scope scope-picker" data-disclosure="scope"><summary>${icon("scope")}<span data-field="scope-summary">${escapeHtml(scopeSummary(snapshot, board))}</span>${icon("down")}</summary>${scopeNavigation(snapshot, board)}</details>`;
}

/**
 * The heading summary of a board: the sum of `group.tasks.length` over the very
 * groups `selectKanban` returned, so finished tasks are counted whether Show
 * done is enabled or not while archive exclusions stay untouched. A client
 * board names its own client, resolved from the stored record so even a board
 * with no tasks reads `0 tasks for Northwind Advisory`; every other scope keeps
 * the distinct-client count and `across` wording. The result is plain text,
 * escaped once by its introduction.
 */
function boardSummary(snapshot: Snapshot, board: KanbanBoard): string {
  const tasks = board.groups.reduce((total, group) => total + group.tasks.length, 0);
  const taskWord = tasks === 1 ? "task" : "tasks";
  if (board.scope.kind === "client") {
    const name = findScopeName<Client>(snapshot.clients, board.scope.id, "client");
    return `${tasks} ${taskWord} for ${name}`;
  }
  const clients = new Set(board.groups.flatMap((group) => group.tasks.map((task) => task.clientId)));
  const clientWord = clients.size === 1 ? "client" : "clients";
  return `${tasks} ${taskWord} across ${clients.size} ${clientWord}`;
}

/**
 * The board's introduction: the supplied `Kanban` heading and the counted
 * summary on the left, and the scope's one creation control (or the restore
 * sentence of an archived scope) on the right, in one row.
 */
function introduction(h1Html: string, summary: string, creation: string): string {
  return [
    `<div class="board-intro" data-board-intro>`,
    `<div class="board-intro-text">`,
    h1Html,
    `<p class="board-summary" data-field="summary">${escapeHtml(summary)}</p>`,
    `</div>`,
    `<div class="board-start">${creation}</div>`,
    `</div>`,
  ].join("");
}

/** The one named heading the board header carries opposite its scope picker. */
function boardHeading(): string {
  return `<h2 class="board-title" data-field="board-heading">${icon("board")}<span>Task board</span></h2>`;
}

/**
 * The server-built, redirect-safe path of a validated scope: the whole board,
 * or the exact record's board. Every id is escaped for the path, never taken
 * from a submitted destination.
 */
export function boardPath(scope: BoardScope): string {
  if (scope.kind === "all") return "/kanban";
  return `/${scope.kind}s/${encodeURIComponent(scope.id)}/kanban`;
}

/** A stored value shown at most once, escaped; blank values read as "(none)". */
function fieldValue(value: string | undefined): string {
  return value === undefined || value === "" ? "<em>(none)</em>" : escapeHtml(value);
}

/** The four scope kind headings, in the order a board shows its navigation. */
const SCOPE_HEADINGS = ["All work", "Clients", "Engagements", "Projects"] as const;

/**
 * The fixed scope navigation of a board: the whole workspace plus one link for
 * every visible client, engagement and project, each marked current when it is
 * the board's own scope. Every link is the server-built board path of a stored
 * record, so the chain all → client → engagement → project is always followed
 * through existing records. Archived records are left out, exactly as the
 * navigation and the boards hide them.
 */
function scopeNavigation(snapshot: Snapshot, board: KanbanBoard): string {
  const current = board.scope.kind === "all" ? "/kanban" : boardPath(board.scope);
  const link_ = (href: string, label: string): string => {
    const now = href === current ? ' aria-current="page"' : "";
    return `<li><a href="${escapeHtml(href)}"${now} class="ui-link" data-action="scope">${escapeHtml(label)}</a></li>`;
  };
  const groups: string[] = [];
  groups.push(
    `<h3>${escapeHtml(SCOPE_HEADINGS[0])}</h3><ul>${link_("/kanban", "All work")}</ul>`,
  );
  const visibleClients = snapshot.clients.filter((client) => !isEffectivelyArchived(snapshot, client));
  const visibleEngagements = snapshot.engagements.filter((engagement) => !isEffectivelyArchived(snapshot, engagement));
  const visibleProjects = snapshot.projects.filter((project) => !isEffectivelyArchived(snapshot, project));
  const clientsBody =
    visibleClients.length === 0
      ? "<p>No clients yet.</p>"
      : `<ul>${visibleClients.map((client) => link_(boardPath({ kind: "client", id: client.id }), client.name)).join("")}</ul>`;
  groups.push(`<h3>${escapeHtml(SCOPE_HEADINGS[1])}</h3>${clientsBody}`);
  const engagementsBody =
    visibleEngagements.length === 0
      ? "<p>No engagements yet.</p>"
      : `<ul>${visibleEngagements
          .map((engagement) => link_(boardPath({ kind: "engagement", id: engagement.id }), engagement.name))
          .join("")}</ul>`;
  groups.push(`<h3>${escapeHtml(SCOPE_HEADINGS[2])}</h3>${engagementsBody}`);
  const engagementById = new Map(visibleEngagements.map((engagement) => [engagement.id, engagement]));
  const projectsBody =
    visibleProjects.length === 0
      ? "<p>No projects yet.</p>"
      : `<ul>${visibleProjects
          .map((project) => {
            const engagement = engagementById.get(project.engagementId);
            const name = engagement === undefined ? project.name : `${project.name} (${engagement.name})`;
            return link_(boardPath({ kind: "project", id: project.id }), name);
          })
          .join("")}</ul>`;
  groups.push(`<h3>${escapeHtml(SCOPE_HEADINGS[3])}</h3>${projectsBody}`);
  return `<nav class="scope-nav" aria-label="Board scopes">${groups.join("\n")}</nav>`;
}

/** The stored record the board scope names; a missing record cannot happen. */
function findScopeName<T extends { readonly id: string; readonly name: string }>(
  records: readonly T[],
  id: string,
  kind: string,
): string {
  const found = records.find((record) => record.id === id);
  if (found === undefined) {
    throw new MissingRecordError(
      `No ${kind} with id ${JSON.stringify(id)}`,
      undefined,
      { kind: "missing_record", family: kind as "client" | "engagement" | "project", id },
    );
  }
  return found.name;
}

/**
 * One linked card. The face carries only the decisions: the task title linking
 * to its detail page, plain priority wording, the stored owner when there is
 * one and, for a dated task, the readable date with its attention badge (the
 * column heading already states the status). Everything historical or
 * corrective — the actual client, engagement and project links, the missing
 * facts and the native move form — sits in one `Task options` disclosure.
 */
function card(
  task: Task,
  client: Client | undefined,
  engagement: Engagement | undefined,
  project: Project | undefined,
  move: string,
  today: string,
  titleId: string,
  clientTone: string,
  history = false,
): string {
  const clientLink =
    client === undefined
      ? "<em>(missing client)</em>"
      : uiLink(`/clients/${encodeURIComponent(client.id)}`, client.name);
  // The client's destination, built once from the same stored record, so the
  // closed face's secondary reference and the ancestry link inside the options
  // disclosure always point at the same page. The face renders it as an
  // ordinary underlined prose link; the disclosure keeps the structural one.
  const clientFaceLink =
    client === undefined
      ? "<em>(missing client)</em>"
      : link(`/clients/${encodeURIComponent(client.id)}`, client.name);
  const engagementLink =
    engagement === undefined
      ? "<em>(missing engagement)</em>"
      : uiLink(`/engagements/${encodeURIComponent(engagement.id)}`, engagement.name);
  const projectLink =
    project === undefined
      ? "<em>(no project)</em>"
      : uiLink(`/projects/${encodeURIComponent(project.id)}`, project.name);
  const owner =
    task.owner === ""
      ? ""
      : `<span class="card-owner" data-field="owner"><span class="avatar" aria-hidden="true">${escapeHtml(initialsOf(task.owner))}</span><span data-field="owner-name">${escapeHtml(task.owner)}</span></span>`;
  const dated = task.dueDate !== undefined && task.dueDate !== "";
  const date = dated
    ? `<p class="card-bottom" data-field="date">${icon("calendar")}${history ? "Due " : ""}${taskDate(task, today)}</p>`
    : "";
  // A finished card states its status on the face and, when the scope stored
  // one, its completion date on its own line beside the separately labelled due
  // date; the active lanes keep the lane heading as their status statement.
  const statusField = history
    ? `<span class="card-status" data-field="status">${statusBadge("done")}</span>`
    : "";
  const finishedDate = historyFinishDate("done", task.finishedOn);
  const finishedCheck =
    '<svg class="ico check" viewBox="0 0 24 24" aria-hidden="true" focusable="false"><circle cx="12" cy="12" r="9"></circle><path d="m8 12 2.75 2.75L16 9"></path></svg>';
  const finished = history
    ? `<p class="finished" data-field="finished">${finishedCheck}${finishedDate === "" ? "Finish date not recorded" : finishedDate}</p>`
    : "";
  // The stored priority token supplies both the chip's own tone class and the
  // glyph beside the words, exactly as the dashboard draws it: double chevrons
  // for High, a flag for Normal and bars for Low, so a Normal task never takes
  // the Low glyph. The words stay the escaped shared enum label.
  const priority = `<span class="priority ${escapeHtml(task.priority)}" data-field="priority">${priorityGlyph(task.priority)}<span>${escapeHtml(enumLabel(task.priority))}</span></span>`;
  const dot = client === undefined ? "" : `<i class="client-dot ${escapeHtml(clientTone)}" aria-hidden="true"></i>`;
  const clientFace = `<p class="card-client" data-field="client">${dot}${clientFaceLink}</p>`;
  // The face is its own element so a reader never has to infer where it ends
  // from the position of the disclosure that follows it: the markup names both
  // regions, and every board that renders a card renders them here. The closed
  // face carries the decisions and the client, while the ancestry, the missing
  // facts and the native move form wait inside the one options disclosure.
  //
  // The disclosure takes the panel out of the card's flow instead of growing
  // it: the panel is positioned against the card and the lane keeps the height
  // its ordinary contents need in every state. The panel carries its own header,
  // its own × hit area and a footer holding the move form, and the × is the one
  // pointer-only control, layered over the panel header rather than over the
  // ancestry links or the form.
  return [
    `<li class="row board-card" data-row data-record-id="${escapeHtml(task.id)}">`,
    `<div class="card-tools" data-field="tools">`,
    priority,
    statusField,
    `<details class="card-options" data-disclosure="options"><summary aria-label="Task options for ${escapeHtml(task.title)}">${icon("more")}<span class="visually-hidden">${TASK_OPTIONS}</span><span class="close-position" aria-hidden="true"><span class="close-hit" data-close>${icon("close")}</span></span></summary>`,
    `<div class="opt-panel card-options-body" data-options-panel="options">`,
    `<header class="panel-heading"><span class="heading-icon">${icon("file")}</span><span class="panel-title" role="heading" aria-level="4">${TASK_OPTIONS}</span></header>`,
    `<dl class="card-options-fields">`,
    `<div class="fact"><dt>Client</dt><dd data-field="client">${clientLink}</dd></div>`,
    `<div class="fact"><dt>Engagement</dt><dd data-field="engagement">${engagementLink}</dd></div>`,
    `<div class="fact"><dt>Project</dt><dd data-field="project">${projectLink}</dd></div>`,
    `<div class="fact"><dt>Owner</dt><dd data-field="owner">${fieldValue(task.owner)}</dd></div>`,
    `<div class="fact"><dt>Due date</dt><dd data-field="due-date">${taskDate(task, today)}</dd></div>`,
    `</dl>`,
    move,
    `</div>`,
    `</details>`,
    `</div>`,
    `<div class="card-face" data-field="face">`,
    `<h3 class="card-title" data-field="title" id="${escapeHtml(titleId)}">${titleLink(`/tasks/${encodeURIComponent(task.id)}`, task.title)}</h3>`,
    clientFace,
    owner,
    finished,
    date,
    `</div>`,
    `</li>`,
  ].join("");
}

/** The one disclosure summary every card carries. */
const TASK_OPTIONS = "Task options";

/** The scope's own record, resolved from the board's validated scope. */
function scopeRecord(snapshot: Snapshot, board: KanbanBoard): Client | Engagement | Project | undefined {
  const scope = board.scope;
  switch (scope.kind) {
    case "all":
      return undefined;
    case "client":
      return snapshot.clients.find((client) => client.id === scope.id);
    case "engagement":
      return snapshot.engagements.find((engagement) => engagement.id === scope.id);
    case "project":
      return snapshot.projects.find((project) => project.id === scope.id);
  }
}

/**
 * The move form of one card: a POST to the task's own move endpoint with the
 * new status, the validated scope and the record's current identity as the
 * assertions the store compares. The status is a native select, shown on the
 * card's own status, so a keyboard user chooses any of the four statuses
 * directly and submits that choice; every control is native, so the form
 * works from the keyboard with no script. A task already in the chosen status
 * is still offered (a move to its own status records no event).
 */
function moveForm(
  task: Task,
  status: KanbanGroupKind,
  scope: BoardScope,
  titleId: string,
): string {
  const hidden = (name: string, value: string): string =>
    `<input type="hidden" name="${escapeHtml(name)}" value="${escapeHtml(value)}">`;
  const id = `field-status-${escapeHtml(titleId)}`;
  const options = moveStatusOptions()
    .map((option) => {
      const selected = option.value === status ? " selected" : "";
      return `<option value="${escapeHtml(option.value)}"${selected}>${escapeHtml(option.label)}</option>`;
    })
    .join("");
  return `<form class="move-form" data-form="move" method="post" aria-labelledby="${escapeHtml(titleId)}" action="${escapeHtml(`/tasks/${encodeURIComponent(task.id)}/move`)}">${
    hidden("scopeKind", scope.kind) +
    hidden("scopeId", scope.kind === "all" ? "" : scope.id) +
    hidden("id", task.id) +
    hidden("clientId", task.clientId) +
    hidden("engagementId", task.engagementId) +
    hidden("projectId", task.projectId ?? "")
  }<label for="${id}">Move to</label><div class="select-row"><select id="${id}" name="status">${options}</select><button type="submit">Move${icon("arrow")}</button></div></form>`;
}

/** The sentence an archived scope's board shows instead of an Add link. */
const RESTORE_BEFORE_ADDING = "Restore this scope before adding tasks.";

/**
 * The creation markup one validated board scope offers its columns, returned
 * already rendered so a caller never has to branch a second time on an absent
 * href: the shared outlined `Add task` anchor for an active board, or the
 * restore sentence for a hidden one. A directly or effectively archived scope
 * record hides its board and every scoped creation form with it, so the columns
 * name what restores the scope instead of linking a write; the whole-workspace
 * board always starts `/new/task` and a narrowed board passes its own tagged
 * scope to `createStartHref`, which encodes the raw id exactly once.
 */
function boardCreation(snapshot: Snapshot, board: KanbanBoard): string {
  const scope = board.scope;
  if (scope.kind !== "all") {
    const record = scopeRecord(snapshot, board);
    if (record !== undefined && isEffectivelyArchived(snapshot, record)) {
      return `<p data-field="restore">${escapeHtml(RESTORE_BEFORE_ADDING)}</p>`;
    }
  }
  const href =
    scope.kind === "all"
      ? createStartHref("task")
      : createStartHref("task", { kind: scope.kind, id: scope.id });
  return `<p class="board-add">${primaryAddLink(href, "Add task", "add-task")}</p>`;
}

/**
 * The markup of one lane: its counted heading and, when it holds work, its
 * cards. An empty lane is its header alone — no creation control, no empty
 * sentence — so a board with nothing due reads as four counts.
 */
interface CardLookup {
  readonly clients: ReadonlyMap<string, Client>;
  readonly engagements: ReadonlyMap<string, Engagement>;
  readonly projects: ReadonlyMap<string, Project>;
}

/**
 * One card built from its stored task through the shared lookup: the active
 * lanes and the finished history alike reuse this one builder, so a card's
 * links, owner, priority, escaping and move form never drift between them.
 */
function cardFor(
  task: Task,
  board: KanbanBoard,
  lookup: CardLookup,
  today: string,
  titleId: string,
  status: KanbanGroupKind,
  history: boolean,
): string {
  return card(
    task,
    lookup.clients.get(task.clientId),
    lookup.engagements.get(task.engagementId),
    task.projectId === undefined ? undefined : lookup.projects.get(task.projectId),
    moveForm(task, status, board.scope, titleId),
    today,
    titleId,
    clientToneOf(lookup.clients, task.clientId),
    history,
  );
}

function column(
  group: KanbanGroup,
  board: KanbanBoard,
  lookup: CardLookup,
  today: string,
): string {
  const heading = `<header class="lane-head"><h2 class="lane-name"><i aria-hidden="true"></i><span data-field="lane-name">${escapeHtml(enumLabel(group.kind))}</span></h2><span class="lane-count" data-field="lane-count">${group.tasks.length}</span></header>`;
  const lane = `data-lane="${escapeHtml(group.kind)}"`;
  if (group.tasks.length === 0) {
    return `<section class="board-column lane column-${escapeHtml(group.kind)}" ${lane}>${heading}</section>`;
  }
  const cards = group.tasks
    .map((task, index) => cardFor(task, board, lookup, today, `card-${group.kind}-row-${index + 1}`, group.kind, false))
    .join("");
  return `<section class="board-column lane column-${escapeHtml(group.kind)}" ${lane}>${heading}<ul class="rows">${cards}</ul></section>`;
}

function clientToneOf(clients: ReadonlyMap<string, Client>, clientId: string): string {
  const order = [...clients.keys()];
  const at = order.indexOf(clientId);
  const tones = ["dot-info", "dot-success", "dot-warning", "dot-danger"] as const;
  return at < 0 ? tones[0] : tones[at % tones.length];
}

/** The archive route family of each record scope kind. */
const SCOPE_FAMILY: Readonly<Record<"client" | "engagement" | "project", "clients" | "engagements" | "projects">> =
  Object.freeze({ client: "clients", engagement: "engagements", project: "projects" });

/**
 * The archive notice of a board whose scope record is effectively archived.
 * The board stays usable and shows an empty board (its tasks are hidden with
 * it); a stale movement submission from it still moves the archived task.
 */
function boardNotice(snapshot: Snapshot, board: KanbanBoard): string {
  const record = scopeRecord(snapshot, board);
  if (record === undefined || board.scope.kind === "all") return "";
  return archiveNotice(snapshot, record, { family: SCOPE_FAMILY[board.scope.kind] });
}

/** The optional presentation settings of the reusable board fragment. */
export interface BoardFragmentOptions {
  /** True when the remembered Show done choice is on. */
  readonly showDone?: boolean;
  /** False when an enclosing toolbar already supplies the Show done switch. */
  readonly includeSwitch?: boolean;
}

/**
 * The board's own header and lanes as one fragment, shared by the scoped
 * boards and the workspace Tasks document: three active lanes, the counted Show
 * done switch beside the scope picker unless an enclosing toolbar supplies it
 * (`includeSwitch: false`) and, when the switch is on, the grouped finished
 * cards beneath. The local day is passed in, so a caller derives it once.
 */
export function renderBoardFragment(
  board: KanbanBoard,
  snapshot: Snapshot,
  today: string,
  options: BoardFragmentOptions = {},
): string {
  const lookup: CardLookup = {
    clients: new Map(snapshot.clients.map((client) => [client.id, client])),
    engagements: new Map(snapshot.engagements.map((engagement) => [engagement.id, engagement])),
    projects: new Map(snapshot.projects.map((project) => [project.id, project])),
  };
  const showDone = options.showDone ?? false;
  const includeSwitch = options.includeSwitch ?? true;
  const active = board.groups.filter((group) => group.kind !== "done");
  const done = board.groups.find((group) => group.kind === "done")?.tasks ?? [];
  const columns = active.map((group) => column(group, board, lookup, today)).join("\n");
  const toggle = includeSwitch
    ? historySwitch({ kind: "done", enabled: showDone, count: done.length, returnTo: boardPath(board.scope) })
    : "";
  const controls = toggle === "" ? scopePicker(snapshot, board) : `<div class="board-controls" data-board-controls>${toggle}${scopePicker(snapshot, board)}</div>`;
  const header = `<div class="boardbar" data-board-header>${boardHeading()}${controls}</div>`;
  // The history rows share one increasing Done-row counter across every period,
  // so each finished card's title ID is unique on the board while the active
  // lanes keep their existing positional IDs.
  let doneRow = 0;
  const groups: readonly FinishedGroup<Task>[] = showDone ? groupFinished(done, today) : [];
  const history = historySections<Task>({
    kind: "done",
    today,
    groups,
    row: (group) =>
      `<ul class="rows history-rows">${group.rows
        .map((task) => {
          doneRow += 1;
          return cardFor(task, board, lookup, today, `card-done-row-${doneRow}`, "done", true);
        })
        .join("")}</ul>`,
  });
  const historyPart = history === "" ? "" : `<div class="board-history" data-board-history>${history}</div>`;
  return [
    header,
    `<div class="board" role="group" aria-label="Kanban board" data-board-mode="scoped">${columns}</div>`,
    historyPart,
  ]
    .filter((part) => part !== "")
    .join("\n");
}

/**
 * Render one board page from its validated scope and the current snapshot. The
 * whole-workspace scope is a view of Tasks, so it renders the composed Tasks
 * document with Board selected at `/kanban`, keeping the address the person
 * opened and offering the List switch beside it. A client, engagement or
 * project board keeps its own scoped page — its scoped creation action, archive
 * notice and return path — exactly as before.
 */
export function renderBoard(snapshot: Snapshot, scope: BoardScope, showDone = false): Page {
  const today = localCalendarToday();
  if (scope.kind === "all") return renderWorkspaceTaskPage("board", snapshot, today, undefined, showDone);
  const board = selectKanban(snapshot, scope);
  const notice = boardNotice(snapshot, board);
  const creation = boardCreation(snapshot, board);
  const body = [
    `<style>${BOARD_STYLE}${HISTORY_STYLE}</style>`,
    notice,
    renderBoardFragment(board, snapshot, today, { showDone }),
  ]
    .filter((part) => part !== "")
    .join("\n");
  // The shell supplies the single page heading; the board's introduction places
  // it beside the counted summary and the scope's one creation control.
  return renderPage("Kanban", body, {
    ...layoutContextFor(boardPath(scope), snapshot),
    renderHeading: (h1Html: string) => introduction(h1Html, boardSummary(snapshot, board), creation),
  });
}

/**
 * The workspace Tasks document, the one page served at both entry URLs: the
 * same snapshot and the same local reference day build both panels, so their
 * records, counts and dates always agree. The List panel is the extracted task
 * table, ordered by the requested sort; the Board panel is the all-scope board
 * fragment reused from the standalone board. The summary is derived from the
 * very groups the lanes show, so the sentence and the four counts cannot
 * disagree.
 *
 * `initial` is the choice the entry URL selects: List at `/tasks`, Board at
 * `/kanban`. The path supplied to the layout is the entry path, so the shell
 * marks Tasks current at both and the address the person opened is kept.
 */
export function renderWorkspaceTaskPage(
  initial: "list" | "board",
  snapshot: Snapshot,
  today: string,
  requestedSort?: string,
  showDone = false,
): Page {
  const query = requestedSort === undefined ? undefined : new URLSearchParams([["sort", requestedSort]]);
  const content = renderWorkspaceCollectionContent("tasks", snapshot, today, query, false, showDone);
  const board = selectKanban(snapshot, { kind: "all" });
  return renderTasksDocument({
    snapshot,
    path: initial === "list" ? "/tasks" : "/kanban",
    initial,
    summary: boardSummary(snapshot, board),
    list: { id: TASK_LIST_ID, label: "Task list", fragment: content.body },
    board: {
      id: TASK_BOARD_ID,
      label: "Task board",
      fragment: renderBoardFragment(board, snapshot, today, { showDone, includeSwitch: false }),
    },
    styles: [BOARD_STYLE, HISTORY_STYLE],
    showDone,
    doneCount: content.doneCount,
    listSort: tasksSortValue(content.active),
  });
}

/**
 * The board's own stylesheet additions: four columns that reflow to two and
 * then one without hiding any control, and status styling that pairs colour
 * with the text label already shown in each heading.
 *
 * This is a board-only addition. It declares no base tokens: every colour,
 * font and spacing value resolves through the shared tokens `UI_STYLE` defines,
 * so a rendered board contains exactly one definition of each token per theme.
 * A status or attention badge takes its own shared tone pair from
 * `statusBadge`; no column rule recolours every badge inside it. Move buttons
 * are ordinary buttons, which the shared stylesheet styles as outlined
 * secondary actions; a board with many move forms therefore never has more
 * than one filled primary action.
 */
export const BOARD_STYLE = [
  // The board's introduction: the supplied heading and its counted summary in
  // a shrinkable title column, the scope's one filled creation control in an
  // intrinsic-width action column opposite it. The two columns stay on one row
  // at every width, so the phone wraps the count under the title rather than
  // pushing the action onto a second line.
  ".board-intro{display:grid;grid-template-columns:minmax(0,1fr) auto;align-items:start;gap:var(--space-2) var(--space-4);min-width:0;margin:var(--space-0) var(--space-0) var(--space-4)}",
  ".board-intro-text{min-width:0;overflow-wrap:anywhere}",
  ".board-intro h1{margin-bottom:var(--space-1);overflow-wrap:anywhere}",
  ".board-summary{font-size:var(--size-sm);color:var(--muted);margin:var(--space-0);max-width:none}",
  ".board-start{min-width:0;max-width:100%}",
  ".board-start p{margin:var(--space-0);display:flex;flex-wrap:wrap;align-items:center}",
  ".board-start>.action-primary{margin-top:var(--space-0);white-space:nowrap}",
  // The board header: the Task board title and its glyph opposite one compact
  // closed scope picker, over a divider, exactly as the reference draws it.
  ".boardbar{display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:var(--space-2) var(--space-4);padding:var(--space-3) var(--space-0);border-top:1px solid var(--divider);margin-bottom:var(--space-1)}",
  ".board-title{display:flex;align-items:center;gap:var(--space-2);font-size:var(--size-md);font-weight:var(--weight-semibold);margin:var(--space-0);min-width:0;overflow-wrap:anywhere}",
  ".board-title .ico{width:20px;height:20px;color:var(--muted)}",
  // Both disclosures on a board — the scope picker and each card's options —
  // are the same outlined control: a block summary carrying its own glyphs and
  // no browser triangle, so a keyboard user opens either with Enter.
  ".board-scope>summary,.board-card .card-options>summary{display:flex;align-items:center;gap:var(--space-2);cursor:pointer;font-weight:var(--weight-semibold);font-size:var(--size-sm);line-height:var(--line-height);padding:var(--space-2) var(--space-3);min-width:24px;min-height:24px;border:1px solid var(--control-border);border-radius:var(--radius-control);color:var(--text);overflow-wrap:anywhere}",
  ".board-scope>summary{background:var(--surface)}",
  ".board-scope>summary .ico,.board-card .card-options>summary .ico{width:16px;height:16px;color:var(--muted);flex:0 0 auto}",
  ".board-scope>summary>span{min-width:0;overflow-wrap:anywhere}",
  ".board-scope[open]>summary{margin-bottom:var(--space-2)}",
  // The card's own trigger is bare on the card surface: its edge and fill take
  // the card's own surface token so the closed ellipsis reads as a mark rather
  // than an outlined control, while its padding keeps the hit area and the
  // shared `summary:focus-visible` ring keeps the keyboard focus visible. The
  // scope picker keeps its outlined treatment, so the two never look alike.
  ".board-card .card-options>summary{background:var(--surface);padding:var(--space-1) var(--space-2);border-color:var(--surface)}",
  ".scope-nav{min-width:0;overflow-wrap:anywhere}",
  ".scope-nav h3{font-size:var(--size-xs);font-weight:var(--weight-semibold);color:var(--muted);margin:var(--space-2) var(--space-0) var(--space-1)}",
  ".scope-nav ul{list-style:none;margin:var(--space-1) var(--space-0) var(--space-2);padding:var(--space-0)}",
  ".scope-nav li{margin:var(--space-1) var(--space-0);overflow-wrap:anywhere}",
  ".scope-nav a[aria-current=page]{font-weight:var(--weight-bold);color:var(--accent)}",
  ".scope-nav a[aria-current=page]:visited{color:var(--accent)}",
  // Three active lanes side by side at the laptop width, two and then one below.
  ".board{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:var(--space-3);align-items:stretch}",
  ".board-column{min-width:0;border:1px solid var(--divider);border-radius:var(--radius-panel);padding:var(--space-3);background:var(--surface-muted);overflow-wrap:anywhere}",
  // A lane's heading sits directly on the neutral lane, with no tinted band:
  // a decorative status dot, the status in words in ordinary heading ink and
  // its tally in a small separate count box. The three group together at the
  // leading edge of the lane, including the zero of an empty lane, so a reader
  // compares the tallies across lanes instead of scanning two edges. The dot
  // carries the status colour and the words always say the status, so colour is
  // never the only signal.
  ".lane-head{display:flex;flex-wrap:wrap;align-items:center;gap:var(--space-2);padding:var(--space-1) var(--space-1) var(--space-3)}",
  ".lane-name{display:flex;align-items:center;gap:var(--space-2);font-size:var(--size-sm);font-weight:var(--weight-semibold);color:var(--text);margin:var(--space-0);min-width:0;overflow-wrap:anywhere}",
  // The status words keep normal heading ink, set on the label span, while the
  // status colour rides in the h2 itself and is inherited by its dot: neutral
  // for Open, blue for In progress, amber for Waiting and green for Done.
  ".lane-name span{color:var(--text)}",
  ".lane-name i{width:8px;height:8px;border-radius:var(--radius-pill);background:currentColor;flex:0 0 auto}",
  ".lane-count{color:var(--muted);background:var(--surface);border:1px solid var(--divider);border-radius:var(--radius-badge);padding:var(--space-0) var(--space-2);font-size:var(--size-xs);font-weight:var(--weight-semibold);font-variant-numeric:tabular-nums}",
  ".column-open h2{color:var(--muted)}",
  ".column-in_progress h2{color:var(--info-text)}",
  ".column-waiting h2{color:var(--warning-text)}",
  // A short card: the priority and the options control in one top row, then
  // the linked title, the linked client with its coloured dot, the owner with
  // initials, and the dated foot. Everything wraps rather than clipping.
  ".board-card{display:grid;grid-template-columns:minmax(0,1fr);gap:var(--space-2);min-width:0;margin:var(--space-0) var(--space-0) var(--space-3);padding:var(--space-3);border:1px solid var(--divider);border-radius:var(--radius-control);background:var(--surface);overflow-wrap:anywhere;position:relative}",
  ".board-card p,.board-card dd,.board-card dt{max-width:none}",
  ".board-card .card-tools{display:flex;align-items:center;justify-content:space-between;gap:var(--space-2);min-width:0;position:relative}",
  ".board-card .priority{display:inline-flex;align-items:center;gap:var(--space-1);flex:0 0 auto;white-space:nowrap;font-size:var(--size-xs);font-weight:var(--weight-semibold);background:var(--surface-muted);color:var(--text);border-radius:var(--radius-badge);padding:var(--space-1) var(--space-2);min-width:0}",
  ".board-card .priority .ico{width:14px;height:14px;color:currentColor}",
  ".board-card .priority.high{color:var(--danger-text);background:var(--danger-bg)}",
  ".board-card .card-face{display:grid;grid-template-columns:minmax(0,1fr);gap:var(--space-2);min-width:0;overflow-wrap:anywhere}",
  ".board-card .card-title{font-size:var(--size-base);font-weight:var(--weight-semibold);line-height:var(--line-height-tight);margin:var(--space-1) var(--space-0) var(--space-1);overflow-wrap:anywhere}",
  // The linked record title carries theme text ink whether it has been visited
  // or not; its hover and focus underlines stay the shared link affordances.
  ".board-card .card-title a:link,.board-card .card-title a:visited{color:var(--text)}",
  // A Waiting card's title carries the workflow's waiting ink in both its
  // link and visited states, so the card's own state cue reads beside the lane
  // heading. Only the title anchor takes it: the client link, the shared hover
  // and focus affordances, and the deadline badge's own urgency tone (Due soon
  // keeps information, Overdue keeps danger) stay independent of the cue.
  ".column-waiting .board-card .card-title a:link,.column-waiting .board-card .card-title a:visited{color:var(--warning-text)}",
  ".board-card .card-client{display:flex;align-items:center;gap:var(--space-2);font-size:var(--size-xs);color:var(--muted);margin:var(--space-0);min-width:0;overflow-wrap:anywhere}",
  ".board-card .card-client a{color:var(--muted);overflow-wrap:anywhere}",
  ".client-dot{width:8px;height:8px;border-radius:var(--radius-pill);display:inline-block;flex:0 0 auto}",
  ".client-dot.dot-info{background:var(--info-line)}",
  ".client-dot.dot-success{background:var(--success-line)}",
  ".client-dot.dot-warning{background:var(--warning-line)}",
  ".client-dot.dot-danger{background:var(--danger-line)}",
  ".board-card .card-owner{display:inline-flex;align-items:center;gap:var(--space-2);font-size:var(--size-xs);color:var(--muted);margin:var(--space-2) var(--space-0);min-width:0;overflow-wrap:anywhere}",
  // The dated foot keeps the calendar and the full semantic date together at
  // the leading edge with the urgency chip trailing, on the compact type scale
  // and compact gaps, so a four-column lane fits `Wed 9 Dec 2026` and its chip
  // on one line at the laptop width. It still wraps rather than clipping when
  // the card is narrow, and the badge's own horizontal padding stays small.
  ".board-card .card-bottom{display:flex;flex-wrap:wrap;align-items:center;gap:var(--space-1);padding-top:var(--space-2);border-top:1px solid var(--divider);font-size:var(--size-xs);line-height:var(--line-height-badge);color:var(--muted);margin:var(--space-0);min-width:0}",
  ".board-card .card-bottom .ico{width:14px;height:14px;flex:0 0 auto}",
  ".board-card .card-bottom time{white-space:nowrap}",
  ".board-card .card-bottom .badge{margin-left:auto;padding:var(--space-0) var(--space-1);white-space:nowrap}",
  // The options disclosure never joins the card's flow: it is a positioned
  // anchor for the panel, sized to its own trigger, so the card and its lane
  // keep the height their ordinary contents need whichever state it is in.
  ".board-card .card-options{flex:0 0 auto;min-width:0;overflow-wrap:anywhere;position:relative}",
  ".board-card:focus-within,.board-card:has(.card-options[open]){z-index:3}",
  // The × rides inside the trigger's own summary, layered over the panel
  // header only while the panel is open, and only its hit area takes a pointer,
  // so the ancestry links and the form below are never intercepted.
  ".card-options .close-position{display:none}",
  ".card-options .close-hit{display:grid;place-items:center;width:var(--space-8);height:var(--space-8);border-radius:var(--radius-control);color:var(--muted);pointer-events:auto}",
  ".close-hit .ico{width:16px;height:16px}",
  ".card-options[open]>summary{color:var(--info-text);background:var(--info-bg);border-color:var(--info-line)}",
  ".card-options[open]>summary .ico{color:inherit}",
  // The open panel is absolutely positioned against the card and given its own
  // width, so it floats over the neighbouring lane rather than widening the
  // card: it opens to the right from Open and In progress, and to the left from
  // Waiting and Done, pointing back at its trigger.
  ".board-card .card-options-body{position:absolute;top:var(--space-0);left:calc(100% + var(--space-3));right:auto;z-index:1;width:19.25rem;max-width:none;margin:var(--space-0);padding:var(--space-0);border:1px solid var(--divider);border-radius:var(--radius-panel);background:var(--surface);color:var(--text);font-size:var(--size-sm);min-width:0;overflow-wrap:anywhere}",
  ".column-waiting .card-options-body{left:auto;right:calc(100% + var(--space-3))}",
  ".card-options[open] .close-position{display:flex;justify-content:flex-end;position:absolute;top:var(--space-0);left:calc(100% + var(--space-3));right:auto;width:19.25rem;padding:var(--space-3);pointer-events:none;z-index:2}",
  ".column-waiting .card-options[open] .close-position{left:auto;right:calc(100% + var(--space-3))}",
  // The pointer that joins the panel to its trigger, drawn from the panel's own
  // surface and divider, pointing left at an Open or In progress card and right
  // at a Waiting or Done one.
  ".board-card .card-options-body::before{content:\"\";position:absolute;z-index:0;top:var(--space-4);left:calc(var(--space-1) * -1.5);width:var(--space-2);height:var(--space-2);transform:rotate(45deg);background:var(--surface);border-left:1px solid var(--divider);border-bottom:1px solid var(--divider)}",
  ".column-waiting .card-options-body::before{right:calc(var(--space-1) * -1.5);left:auto;transform:rotate(225deg)}",
  ".board-card .panel-heading{display:flex;align-items:center;gap:var(--space-2);padding:var(--space-3) var(--space-12) var(--space-3) var(--space-4);border-bottom:1px solid var(--divider)}",
  ".board-card .panel-heading [role=heading]{margin:var(--space-0);font-size:var(--size-base);font-weight:var(--weight-semibold);line-height:var(--line-height-tight);letter-spacing:var(--tracking-heading)}",
  ".board-card .heading-icon{display:grid;flex:0 0 auto;place-items:center;width:var(--space-8);height:var(--space-8);border-radius:var(--radius-control);background:var(--info-bg);color:var(--info-text)}",
  ".board-card .heading-icon .ico{width:16px;height:16px}",
  // The aligned fact rows share one label column, so every value starts on the
  // same line; names wrap inside their own column instead of pushing it wide.
  ".board-card .card-options-fields{margin:var(--space-0);padding:var(--space-3) var(--space-4)}",
  ".board-card .fact{display:grid;grid-template-columns:5.25rem minmax(0,1fr);gap:var(--space-2);align-items:baseline;padding:var(--space-1) var(--space-0);min-width:0}",
  ".board-card .card-options-fields dt{font-size:var(--size-xs);line-height:var(--line-height-badge);font-weight:var(--weight-semibold);color:var(--muted)}",
  ".board-card .card-options-fields dd{margin:var(--space-0);min-width:0;overflow-wrap:anywhere}",
  // The form is the panel's own footer, divided from the facts and holding the
  // label above one row of the native select and the one Move submit.
  ".move-form{display:block;margin:var(--space-0);padding:var(--space-3) var(--space-4) var(--space-4);background:var(--surface-muted);border-top:1px solid var(--divider);border-radius:var(--space-0) var(--space-0) var(--radius-panel) var(--radius-panel);min-width:0;max-width:none}",
  ".move-form label{display:block;margin:var(--space-0) var(--space-0) var(--space-2);font-size:var(--size-xs);font-weight:var(--weight-semibold);color:var(--muted)}",
  ".move-form .select-row{display:flex;gap:var(--space-2);align-items:stretch;min-width:0}",
  ".move-form select{flex:1 1 auto;width:var(--space-0);min-width:0;max-width:none;min-height:var(--space-8);margin:var(--space-0)}",
  ".move-form button{display:inline-flex;align-items:center;justify-content:center;gap:var(--space-2);flex:0 0 auto;width:auto;margin:var(--space-0);min-height:var(--space-8);padding:var(--space-1) var(--space-3)}",
  ".move-form button .ico{width:15px;height:15px}",

  // Below two columns the panel has no neighbouring lane to float over: it
  // anchors under the ellipsis and is bounded to the card's own space, so both
  // the status select and the Move submit stay on the screen.
  // The scoped presentation: three active lanes at the laptop width, the counted
  // Show done switch beside the scope picker, grouped finished cards beneath the
  // lanes and the completion line on each finished card face.
  ".board-controls{display:flex;flex-wrap:wrap;align-items:center;justify-content:flex-end;gap:var(--space-2);min-width:0;max-width:100%}",

  ".board-history{min-width:0;margin-top:var(--space-3)}",
  ".board-history .history-period+.history-period{margin-top:var(--space-2)}",
  ".board-history .history-rows{list-style:none;margin:var(--space-2) var(--space-0) var(--space-0);padding:var(--space-0);display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:var(--space-3);align-items:start}",
  ".board-history .board-card{margin-bottom:var(--space-0)}",
  // A period that holds one finished card lays it out as the reference's one
  // horizontal row spanning the period: the title and client in the first
  // column, the owner in the second, the finish and due lines in the third and
  // the priority, Done badge and options in the last. Two or more cards in a
  // period keep the card grid above.
  ".board-history .history-rows>.board-card:only-child{grid-column:1/-1}",
  "@media (min-width:1001px){.board-history .history-rows>.board-card:only-child{grid-template-columns:minmax(0,1.4fr) minmax(124px,1fr) minmax(210px,1fr) auto;align-items:center;gap:var(--space-2) var(--space-4);padding:var(--space-3) var(--space-4)}.board-history .history-rows>.board-card:only-child .card-face{display:contents}.board-history .history-rows>.board-card:only-child .card-title{grid-column:1;grid-row:1;margin:var(--space-0)}.board-history .history-rows>.board-card:only-child .card-client{grid-column:1;grid-row:2}.board-history .history-rows>.board-card:only-child .card-owner{grid-column:2;grid-row:1/3;margin:var(--space-0)}.board-history .history-rows>.board-card:only-child .finished{grid-column:3;grid-row:1}.board-history .history-rows>.board-card:only-child .card-bottom{grid-column:3;grid-row:2;padding-top:var(--space-0);border-top:0}.board-history .history-rows>.board-card:only-child .card-tools{grid-column:4;grid-row:1/3}}",
  // A history card spans the whole content column, so its ellipsis already sits
  // at the far right: the panel and its × drop beneath the trigger, right-aligned
  // and bounded to the viewport, instead of floating off the page edge.
  ".board-history .board-card .card-options-body,.board-history .card-options[open] .close-position{top:calc(100% + var(--space-2));left:auto;right:var(--space-0);width:min(19.25rem,calc(100vw - var(--space-12)))}",
  ".board-history .card-options-body::before{display:none}",
  ".board-history .finished{display:flex;flex-wrap:wrap;align-items:center;gap:var(--space-1);font-size:var(--size-xs);color:var(--success-text);font-weight:var(--weight-semibold);margin:var(--space-0);min-width:0}",
  ".board-history .finished .ico{width:16px;height:16px;flex:0 0 auto}",
  ".board-history .board-card .card-tools .badge{margin-right:auto}",
  ".board-card .card-status{display:inline-flex;align-items:center;flex:0 0 auto}",
  "@media (max-width:1000px){.board,.board-history .history-rows{grid-template-columns:repeat(2,minmax(0,1fr))}}",
  "@media (max-width:560px){.board,.board-history .history-rows{grid-template-columns:minmax(0,1fr)}.board-controls{justify-content:flex-start}}",
  "@media (max-width:1000px){.board-card .card-options-body{top:calc(100% + var(--space-2));left:auto;right:var(--space-0);width:min(19.25rem,calc((100vw - var(--space-12)) / 2))}.card-options[open] .close-position{top:calc(100% + var(--space-2));left:auto;right:var(--space-0);width:min(19.25rem,calc((100vw - var(--space-12)) / 2))}.column-waiting .card-options-body{right:var(--space-0)}.column-waiting .card-options[open] .close-position{right:var(--space-0)}.card-options-body::before{display:none}}",
  "@media (max-width:560px){.boardbar{align-items:flex-start}.board-card .card-options-body,.card-options[open] .close-position{width:min(19.25rem,calc(100vw - var(--space-12)))}.board-card .panel-heading{padding-right:var(--space-8)}}",
].join("");

// ---------------------------------------------------------------------------
// Movement arguments
// ---------------------------------------------------------------------------

/** The fixed status choices of a move form, in board order. */
function moveStatusOptions(): readonly { readonly value: string; readonly label: string }[] {
  return (["open", "in_progress", "waiting", "done"] as const).map((status) => ({
    value: status,
    label: enumLabel(status),
  }));
}

/**
 * The validated scope the submission names. `scopeKind` must be one of the four
 * known kinds and `scopeId` must be blank for `all`; the three narrowed kinds
 * require a nonblank id. A malformed value is a `ValidationError` and no write.
 */
function submittedScope(form: Readonly<Record<string, string>>): BoardScope {
  const kind = form["scopeKind"] ?? "";
  const id = form["scopeId"] ?? "";
  if (kind !== "all" && kind !== "client" && kind !== "engagement" && kind !== "project") {
    throw new ValidationError(
      "scopeKind must be one of all, client, engagement, project",
    );
  }
  if (kind === "all") {
    if (id !== "") {
      throw new ValidationError("scopeId must be empty for the all scope");
    }
    return requireBoardScope({ kind });
  }
  return requireBoardScope({ kind, id });
}

/** The optional identity assertions the submission carries, validated. */
function submittedExpectations(form: Readonly<Record<string, string>>): TaskIdentityExpectation {
  const expected: Record<string, string> = {};
  for (const key of ["id", "clientId", "engagementId", "projectId"] as const) {
    if (Object.hasOwn(form, key)) expected[key] = form[key];
  }
  return requireExpectations(expected);
}

/** A record id from a path that names no record: a missing record (404). */
function decodeId(rawId: string, kind: string): string {
  try {
    return decodeURIComponent(rawId);
  } catch {
    throw new MissingRecordError(`No ${kind} for that path`);
  }
}

/** The stored record a submitted scope names; an unknown scope is invalid input (400). */
function findScopeRecord<T extends { readonly id: string }>(
  records: readonly T[],
  id: string,
  kind: string,
): T {
  const found = records.find((record) => record.id === id);
  if (found === undefined) {
    throw new ValidationError(`scopeId ${JSON.stringify(id)} is not a stored ${kind}`);
  }
  return found;
}

/** The stored task a path names, or a missing record (404). */
function findTask(snapshot: Snapshot, rawId: string): Task {
  const id = decodeId(rawId, "task");
  const found = snapshot.tasks.find((task) => task.id === id);
  if (found === undefined) {
    throw new MissingRecordError(
      `No task with id ${JSON.stringify(id)}`,
      undefined,
      { kind: "missing_record", family: "task", id },
    );
  }
  return found;
}

/**
 * The scope a board path names: the whole board for `/kanban`, else the
 * decoded record id of one client, engagement or project. A malformed or
 * unknown id is a 404 before any board is selected.
 */
function boardScopeFromPath(snapshot: Snapshot, path: string): BoardScope {
  const matched = matchKanbanPath(path);
  if (matched === null || matched.pattern === "/tasks/:id/move") {
    throw new MissingRecordError("No board for that path");
  }
  if (matched.pattern === "/kanban") return { kind: "all" };
  const kind = matched.pattern.split("/")[1] as "clients" | "engagements" | "projects";
  const id = decodeId(matched.id, kind.slice(0, -1));
  const records: readonly { readonly id: string }[] =
    kind === "clients" ? snapshot.clients : kind === "engagements" ? snapshot.engagements : snapshot.projects;
  if (!records.some((record) => record.id === id)) {
    throw new MissingRecordError(`No ${kind.slice(0, -1)} with id ${JSON.stringify(id)}`, undefined, {
      kind: "missing_record",
      family: kind.slice(0, -1) as "client" | "engagement" | "project",
      id,
    });
  }
  return { kind: kind.slice(0, -1) as "client" | "engagement" | "project", id };
}

/**
 * Build the board routes for a store. Read pages never write; a movement goes
 * only through the store's own `moveTask`, whose single record/event
 * transaction is the only write. A persistence failure is not caught here, so
 * it becomes the shell's generic 500 and the committed memory is left as it was.
 */
export function kanbanRoutes(store: Store): KanbanRoutes {
  const snapshot = (): Snapshot => store.snapshot();

  /** A board page for a matched path; a missing or malformed id is a 404. */
  function showBoard(request: KanbanRequest): Page {
    const snap = snapshot();
    const scope = boardScopeFromPath(snap, request.path);
    return renderBoard(snap, scope, request.history?.showDone ?? false);
  }

  /**
   * A move: the URL task is resolved first (404 when missing), then the
   * submitted status, scope and assertions are validated. An invalid status is
   * a correctable `FormError` retaining the submitted status and the validated
   * scope; an invalid scope or conflicting assertion is a plain 400. Only valid
   * arguments reach the store, whose transaction is the single write.
   */
  async function move(request: KanbanRequest): Promise<KanbanPage> {
    const snap = snapshot();
    const matched = matchKanbanPath(request.path);
    if (matched === null || matched.pattern !== "/tasks/:id/move") {
      throw new MissingRecordError("No task for that path");
    }
    const task = findTask(snap, matched.id);
    const form = request.form;
    const submittedStatus = form["status"] ?? "";
    // The scope is validated before the status so a correction keeps the
    // validated scope; a bad scope is a plain 400 and no write. A named scope
    // record must exist, so an unknown scope id is refused before any write and
    // the scope navigation of the board never names an invented record.
    const scope = submittedScope(form);
    if (scope.kind === "client") findScopeRecord(snap.clients, scope.id, "client");
    if (scope.kind === "engagement") findScopeRecord(snap.engagements, scope.id, "engagement");
    if (scope.kind === "project") findScopeRecord(snap.projects, scope.id, "project");
    const expected = submittedExpectations(form);
    // The identity assertions and the scope membership are checked against the
    // current record here, before any correction is rendered, so a conflict is
    // refused as a plain 400 with no write even alongside an invalid status.
    // The store checks the same assertions again inside its queue at commit
    // time, so a movement queued behind another write is still judged by the
    // state it writes to. Both checks are pure and never write.
    assertTaskIdentity(task, expected);
    if (!taskInScope(task, scope)) {
      throw new ValidationError(`task ${JSON.stringify(task.id)} is outside the board scope`);
    }
    if (!(TASK_STATUS_VALUES as readonly string[]).includes(submittedStatus)) {
      // Correctable: the submitted status is retained (even an unoffered one),
      // the validated scope and the (already checked) submitted assertions are
      // kept, and the status select is the marked control.
      const values = moveValues(submittedStatus, scope, expected);
      const fields = moveFields(scope, expected);
      const message = `task.status must be one of ${TASK_STATUS_VALUES.join(", ")}`;
      const diagnostic = choiceDiagnostic(
        { family: "task", field: "status" },
        TASK_STATUS_VALUES,
      );
      throw new FormError(
        message,
        values,
        fieldErrorsForDiagnostic(diagnostic, message, values, fields),
        fields,
        taskMoveAction(task.id),
        diagnostic,
      ).withPresentation({ submitLabel: "Move", submitVariant: "secondary" });
    }
    const status = requireBoardStatus(submittedStatus);
    // The store validates the scope record, the assertions and the membership
    // again inside its queue; a refusal there is a plain 400 and no write.
    await store.moveTask(task.id, status, scope, expected);
    return redirect(boardPath(scope));
  }

  return {
    board: {
      get: { method: "GET", render: (request) => showBoard(request) },
    },
    move: {
      post: {
        method: "POST",
        async render(request) {
          return await move(request);
        },
      },
    },
  };
}

/** The known task statuses in board order, for the refusal message. */
const TASK_STATUS_VALUES = ["open", "in_progress", "waiting", "done"] as const;

/** The fixed destination one task's movement posts to. */
function taskMoveAction(id: string): string {
  return `/tasks/${encodeURIComponent(id)}/move`;
}

/**
 * The controls of a move correction: a visible status select and the hidden
 * links. The identity assertions are optional in a submission, so a hidden
 * assertion control is rendered only for an assertion the submission actually
 * carried; the corrected form then resubmits exactly the assertions that were
 * submitted, and an omitted assertion stays omitted instead of becoming a
 * blank value that a resubmission would fail.
 */
function moveFields(
  scope: BoardScope,
  expected: TaskIdentityExpectation,
): readonly FieldSpec[] {
  const fields: FieldSpec[] = [
    {
      name: "status",
      label: "Status",
      type: "select",
      options: moveStatusOptions(),
      value: "open",
    },
    { name: "scopeKind", label: "Scope kind", hidden: true, value: scope.kind },
    { name: "scopeId", label: "Scope id", hidden: true, value: scope.kind === "all" ? "" : scope.id },
  ];
  const assertionControls: Readonly<Record<keyof TaskIdentityExpectation, { readonly label: string }>> = {
    id: { label: "Id" },
    clientId: { label: "Client" },
    engagementId: { label: "Engagement" },
    projectId: { label: "Project" },
  };
  for (const key of ["id", "clientId", "engagementId", "projectId"] as const) {
    if (expected[key] === undefined) continue;
    fields.push({ name: key, label: assertionControls[key].label, hidden: true, value: expected[key] });
  }
  return fields;
}

/**
 * The submitted values kept for a status correction: the submitted status, the
 * validated scope (server-built, never a submitted id) and the submitted
 * identity assertions the target task already matched, so a corrected
 * resubmission names the same record and scope. An assertion the submission did
 * not carry stays absent, exactly as it was submitted.
 */
function moveValues(
  submittedStatus: string,
  scope: BoardScope,
  expected: TaskIdentityExpectation,
): Record<string, string> {
  const values: Record<string, string> = {
    status: submittedStatus,
    scopeKind: scope.kind,
    scopeId: scope.kind === "all" ? "" : scope.id,
  };
  for (const key of ["id", "clientId", "engagementId", "projectId"] as const) {
    if (expected[key] !== undefined) values[key] = expected[key];
  }
  return values;
}
