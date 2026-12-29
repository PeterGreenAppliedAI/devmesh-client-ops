/**
 * The shared application shell: the product header with its New… disclosure,
 * the primary navigation, the active-client shortcuts, a skip link, a location
 * header and one main landmark around every application HTML page.
 *
 * The shell is built from explicit layout context, not from mutable global
 * state. The context is derived once per response from the accepted route (its
 * path) and the full authoritative snapshot the store returned for that
 * response, so it is a read-only view of records that already exist. A global
 * page carries no ancestry; a record page carries only the ancestry the
 * snapshot actually knows (client > engagement > project), never a guessed
 * parent.
 *
 * Which primary destination is current is a property of the request path
 * alone: every primary link's canonical href is the section identifier, so the
 * active destination is derived from the query-free pathname and never from a
 * user-set page title. The active client shortcut, by contrast, is a property
 * of the snapshot: the first record of the known ancestry names the client,
 * and only clients that exist and are not effectively archived are listed.
 *
 * The laptop sidebar is persistent; the phone header carries a native `details`
 * Menu control and a native `details` New… disclosure, so both open and close
 * from the keyboard with no script (the document's content security policy
 * forbids scripts).
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { isEffectivelyArchived } from "./archive.ts";
import { createStartHref } from "./create-start-pages.ts";
import { escapeHtml, layoutScripts, link, trustedScriptTags, uiLink } from "./html.ts";
import { collisionIds, numberedLabel } from "./record-labels.ts";
import type { Snapshot } from "./store.ts";
import { matchTranscriptSourcePath, resolveSourceTarget, sourceHref } from "./transcript-source-pages.ts";
import { devMeshMark, icon, type IconName } from "./ui-icons.ts";
import { renderTimerBar, timerContextFor, type TimerContext } from "./timer-bar.ts";
import { matchTimePath } from "./time-routes.ts";
import { UI_STYLESHEET_PATH } from "./ui-stylesheet.ts";

/** One client shortcut: its id and its escaped-by-render name. */
export interface LayoutClient {
  readonly id: string;
  readonly name: string;
}

/** One link of the ancestry chain: a stored record and its detail route. */
export interface LayoutAncestryLink {
  readonly id: string;
  readonly name: string;
  readonly href: string;
}

/**
 * The ordered primary destinations of the application frame: one table shared
 * by the two navigation presentations, the section type and its tests.
 */
export const PRIMARY_LINKS = [
  { name: "Home", href: "/" },
  { name: "Search", href: "/search" },
  { name: "Due", href: "/due" },
  { name: "Clients", href: "/clients" },
  { name: "Tasks", href: "/tasks" },
  { name: "Work items", href: "/items" },
  { name: "Meetings", href: "/meetings" },
  { name: "Time", href: "/time" },
  { name: "Archived", href: "/archived" },
] as const;

/** The canonical href of one primary destination; the section identifier. */
export type LayoutSection = (typeof PRIMARY_LINKS)[number]["href"];

/**
 * The New… disclosure's five entries: two fixed destinations (the client
 * form and the dedicated Log time page) and the three work families, whose
 * hrefs are built by the chooser module's own `createStartHref` when the menu
 * is rendered. The work hrefs are evaluated at
 * call time on purpose: this module and `src/create-start-pages.ts` import each
 * other, so a module-initialization-time call could read the helper before that
 * module finished initializing. The fixed client href carries no such call.
 */
const NEW_ENTRIES = [
  { name: "Client", href: "/clients/new" },
  { name: "Task", family: "task" },
  { name: "Work item", family: "work-item" },
  { name: "Meeting", family: "meeting" },
  { name: "Time entry", href: "/new/time-entry" },
] as const;

/** The product name the header bar carries. */
export const PRODUCT_NAME = "DevMesh Client Operations";

/**
 * The explicit layout context for one response: the active clients for the
 * shortcut navigation, the client of the current page (if any), the known
 * ancestry from the client down to the nearest stored record and the primary
 * destination the accepted path belongs to (absent when it belongs to none).
 * The `section` field is additive and optional, so a direct render caller that
 * passes no section keeps working and renders no current primary link.
 */
export interface LayoutContext {
  readonly clients: readonly LayoutClient[];
  readonly activeClientId?: string;
  readonly ancestry: readonly LayoutAncestryLink[];
  readonly section?: LayoutSection;
  /**
   * An optional presentation hook for the one page heading. The shell builds
   * the complete, already escaped `h1` from the title and hands it to this
   * trusted renderer, which places it once inside whatever introduction it
   * composes; without a supplied renderer the shell emits that same `h1` at
   * its own position, so every existing page is unchanged. The renderer never
   * receives an unescaped title, so a stored value can still only arrive as
   * text.
   */
  readonly renderHeading?: (h1Html: string) => string;
  /**
   * The optional trusted timer context prepared from the snapshot and one
   * reference instant. Absent for an ordinary page, whose markup stays exactly
   * as it was and whose response stays script-free; present only when the
   * caller opts the page into the shared live timer bar.
   */
  readonly timer?: TimerContext;
  /**
   * An optional explicit opt-in for the fixed time-entry editor script: true
   * when the page body holds one or more time-entry editors (a manual entry,
   * a stopped-timer draft, a compact review dialog or a locked-entry notice).
   * Absent or false leaves the page's script selection exactly as it was, so
   * an ordinary, timer-only or locked-only layout keeps its existing trusted
   * selection.
   */
  readonly editor?: boolean;
  /**
   * An optional explicit opt-in for the fixed passage-bookmark recovery script:
   * true when the page is one of the reader's transcript passages pages, whose
   * rows are the fragment destinations a saved bookmark names. Absent or false
   * leaves the page's script selection exactly as it was, so every other page
   * keeps its existing trusted selection and script-free markup.
   */
  readonly passageBookmark?: boolean;
}

/**
 * The private context subtype the renderer reads for detail-route collision
 * handling. The exported `LayoutContext` and every exported signature stay as
 * they were; this flag only ever travels from `layoutContextFor` to the shared
 * Location builder inside this module.
 */
interface DetailLayoutContext extends LayoutContext {
  readonly qualifyAncestry?: boolean;
}

/**
 * The response-scoped clock the HTTP shell enters around one request handler.
 * The scope holds one lazy, request-local reference instant derived from the
 * registered clock: the first read fixes it for the whole response, so the
 * header timer, the page body and every transcript measurement that renders in
 * this request agree on the same instant, and a request refused before any
 * render reads no clock at all. Outside a scope the existing standalone
 * rendering behaviour is unchanged: `layoutContextFor` derives no timer from
 * the snapshot on its own.
 */
interface TimerScope {
  readonly instant: () => Date;
}

const timerScope = new AsyncLocalStorage<TimerScope>();

/**
 * Run one request handler inside the response-scoped clock. The reference
 * instant is computed lazily on the first read and shared afterwards; a request
 * that never renders never reads the clock.
 */
export function runWithTimerScope<T>(clock: () => Date, run: () => T): T {
  let cached: Date | undefined;
  const scope: TimerScope = {
    instant: () => {
      if (cached === undefined) cached = clock();
      return cached;
    },
  };
  return timerScope.run(scope, run);
}

/**
 * The reference instant for one render: the response-scoped instant when this
 * request runs inside the shell's scope, otherwise the supplied clock. Page
 * callbacks and the layout both read through this one function, so a page body
 * and its shell never disagree about the instant.
 */
export function currentInstant(clock: () => Date): Date {
  const scope = timerScope.getStore();
  return scope === undefined ? clock() : scope.instant();
}

/**
 * The timer context the response-scoped clock derives from one snapshot. An
 * absent scope or an absent running timer yields `undefined`, so a standalone
 * render keeps exactly the layout it had and a request without a timer reads no
 * clock at all.
 */
function timerContextFromScope(snapshot: Snapshot): TimerContext | undefined {
  const scope = timerScope.getStore();
  if (scope === undefined) return undefined;
  const timer = snapshot.runningTimer;
  if (timer === undefined || timer === null) return undefined;
  return timerContextFor(snapshot, scope.instant());
}

/** The five record detail families whose Location chain can repeat a name. */
const DETAIL_FAMILIES: ReadonlySet<string> = new Set([
  "engagements",
  "projects",
  "tasks",
  "items",
  "meetings",
]);

/** A record that can name an ancestor chain. */
interface LinkedRecord {
  readonly id: string;
  readonly clientId?: string;
  readonly engagementId?: string;
  readonly projectId?: string;
}

/**
 * The primary destination of each work family a scoped child-create form can
 * create. Only the three work families are looked up; the hierarchy families'
 * child forms are Clients and are classified explicitly.
 */
const FAMILY_SECTION: Readonly<Record<string, LayoutSection>> = {
  tasks: "/tasks",
  items: "/items",
  meetings: "/meetings",
};

/** The fixed collection Add destinations, and the family each creates in. */
const NEW_DESTINATIONS: Readonly<Record<string, LayoutSection>> = {
  "/new/task": "/tasks",
  "/new/work-item": "/items",
  "/new/meeting": "/meetings",
};

/** Decode a path id; a malformed escape names no record. */
function decodeId(rawId: string): string | null {
  try {
    return decodeURIComponent(rawId);
  } catch {
    return null;
  }
}

/**
 * The meeting a served transcript source path names, or null.
 *
 * The reader owns the shape and the segment codec: `matchTranscriptSourcePath`
 * recognizes the exact served shapes and hands back the still-encoded segment
 * ids, and `resolveSourceTarget` decodes them and resolves the meeting, the
 * transcript and the source together. Only a chain whose three ids all name
 * stored records that belong together yields a meeting from that resolution.
 *
 * A path can nonetheless carry a stored meeting beside a source that does not
 * exist yet: the reader's own passages planner is measured against such a path
 * before the source is written. For that case the meeting segment is compared
 * with the one the reader's exported `sourceHref` builds from each stored
 * meeting id, so the layout still uses the reader's encoding rather than a
 * second copy of the codec.
 */
function sourceMeetingId(path: string, snapshot: Snapshot): string | null {
  const matched = matchTranscriptSourcePath(path);
  if (matched === null) return null;
  try {
    return resolveSourceTarget(
      snapshot,
      matched.meetingId,
      matched.transcriptId,
      matched.sourceId,
    ).meetingId;
  } catch {
    const [carried] = path.split("?")[0].split("/transcripts/");
    for (const meeting of snapshot.meetings) {
      const built = sourceHref(meeting.id, PATH_PROBE, PATH_PROBE, "passages");
      if (built.slice(0, built.indexOf("/transcripts/")) === carried) return meeting.id;
    }
    return null;
  }
}

/** A placeholder id whose only job is to let `sourceHref` build a prefix. */
const PATH_PROBE = "probe";

/**
 * The primary destination an accepted path belongs to, or none.
 *
 * Exact global destinations are classified first, so `/clients` is Clients and
 * never a record family fallback. The workspace board at `/kanban` is the one
 * served path that is a destination without being a primary link: it is
 * matched exactly and classified as Tasks, the one section the boards belong
 * to. Then only the shapes the router actually serves are recognized, from the
 * segments the caller already computed: a task record or its edit form, a
 * scoped board path or `/tasks/:id/move` (all Tasks), a work or meeting record
 * and its edit form, the hierarchy detail, edit, archive and two served
 * child-create forms (Clients), and the three work families' scoped
 * child-create forms (that child's family). Transcript import paths and
 * transcript source paths are recognized by the modules that own them, and
 * everything else — health, an unknown path, an unserved deeper shape — returns
 * `undefined`, so no destination is marked current for a route the router
 * refuses.
 */
function sectionFor(pathname: string, segments: readonly string[]): LayoutSection | undefined {
  // One exact global destination, matched against the same query-free path.
  const exact = PRIMARY_LINKS.find((link) => link.href === pathname);
  if (exact !== undefined) return exact.href;
  // The workspace board is served at its own URL but is a view of Tasks, so it
  // carries the Tasks section and never a primary link of its own.
  if (pathname === "/kanban") return "/tasks";
  const newDestination = NEW_DESTINATIONS[pathname];
  if (newDestination !== undefined) return newDestination;
  // Every accepted Time destination — the ledger, the invoice memo, the manual
  // create form and each guarded action path — is classified by the matcher
  // that serves it, so a malformed `time-N` segment is never marked current.
  if (matchTimePath(pathname) !== null) return "/time";

  // A transcript source view is the reader's own shape under `/meetings`, so
  // it is matched by the reader before the meeting family is classified.
  if (meetingSourceMatches(pathname)) return "/meetings";

  const [family, rawId, third, fourth] = segments;
  const depth = segments.length;
  if (family === undefined) return "/";
  // `new` is a form segment only where the router serves one; elsewhere it is
  // an id segment that names no record, so no shape below accepts it.
  const namedRecord = rawId !== undefined && rawId !== "new";

  if (family === "tasks") {
    // The movement endpoint, a task record and its edit form; nothing else.
    if (depth === 2 && namedRecord) return "/tasks";
    if (depth === 3 && namedRecord && third === "edit") return "/tasks";
    if (depth === 3 && namedRecord && third === "notes") return "/tasks";
    if (depth === 3 && namedRecord && third === "move") return "/tasks";
    return undefined;
  }
  if (family === "items") {
    if (depth === 2 && namedRecord) return "/items";
    if (depth === 3 && namedRecord && third === "edit") return "/items";
    return undefined;
  }
  if (family === "meetings") {
    // A meeting record, its edit form and a meeting's transcript import. Every
    // transcript source view is matched by the reader above.
    if (depth === 2 && namedRecord) return "/meetings";
    if (depth === 3 && namedRecord && third === "edit") return "/meetings";
    if (depth === 4 && namedRecord && third === "transcripts" && fourth === "import") {
      return "/meetings";
    }
    return undefined;
  }
  if (family === "clients" || family === "engagements" || family === "projects") {
    // The three collection lists, `/clients/new` and the two collection-create
    // endpoints whose refused form is rendered through this path are Clients.
    if (depth === 1) return "/clients";
    if (depth === 2) return "/clients";
    if (!namedRecord) return undefined;
    // A record's detail page and its edit form are Clients; a scoped board is
    // Tasks. The archive endpoints are POST-only, so no page renders them.
    if (depth === 3 && third === "edit") return "/clients";
    if (depth === 3 && third === "kanban") return "/tasks";
    if (depth === 4 && fourth === "new") {
      // The two served hierarchy child-create forms create a client-owned
      // engagement or project, and the three work families create their own
      // record.
      if (family === "clients" && third === "engagements") return "/clients";
      if (family === "engagements" && third === "projects") return "/clients";
      if (
        (family === "engagements" || family === "projects") &&
        (third === "tasks" || third === "items" || third === "meetings")
      ) {
        return FAMILY_SECTION[third];
      }
      return undefined;
    }
    // An import form creates or attaches a meeting, and only the engagement and
    // project import scopes live under this family branch.
    if (depth === 4 && third === "transcripts" && fourth === "import") {
      return family === "clients" ? undefined : "/meetings";
    }
    return undefined;
  }
  return undefined;
}

/**
 * Whether an accepted path is one of the reader's transcript source views.
 * The reader's matcher owns that shape; only its result is read here, so a
 * deeper or malformed path the reader does not serve matches nothing.
 */
function meetingSourceMatches(pathname: string): boolean {
  return matchTranscriptSourcePath(pathname) !== null;
}

/** The active clients, in stored order, for the shortcut navigation. */
function navigationClients(snapshot: Snapshot): readonly LayoutClient[] {
  return snapshot.clients
    .filter((client) => !isEffectivelyArchived(snapshot, client))
    .map((client) => ({ id: client.id, name: client.name }));
}

function clientLink(snapshot: Snapshot, clientId: string): LayoutAncestryLink | null {
  const client = snapshot.clients.find((candidate) => candidate.id === clientId);
  return client === undefined
    ? null
    : { id: client.id, name: client.name, href: `/clients/${encodeURIComponent(client.id)}` };
}

function engagementLink(
  snapshot: Snapshot,
  engagementId: string,
): LayoutAncestryLink | null {
  const engagement = snapshot.engagements.find((candidate) => candidate.id === engagementId);
  return engagement === undefined
    ? null
    : {
        id: engagement.id,
        name: engagement.name,
        href: `/engagements/${encodeURIComponent(engagement.id)}`,
      };
}

function projectLink(snapshot: Snapshot, projectId: string): LayoutAncestryLink | null {
  const project = snapshot.projects.find((candidate) => candidate.id === projectId);
  return project === undefined
    ? null
    : { id: project.id, name: project.name, href: `/projects/${encodeURIComponent(project.id)}` };
}

/** The client, engagement and project a record names, in hierarchy order. */
function chainFor(snapshot: Snapshot, record: LinkedRecord): readonly LayoutAncestryLink[] {
  const links: LayoutAncestryLink[] = [];
  if (record.clientId !== undefined) {
    const client = clientLink(snapshot, record.clientId);
    if (client !== null) links.push(client);
  }
  if (record.engagementId !== undefined) {
    const engagement = engagementLink(snapshot, record.engagementId);
    if (engagement !== null) links.push(engagement);
  }
  if (record.projectId !== undefined) {
    const project = projectLink(snapshot, record.projectId);
    if (project !== null) links.push(project);
  }
  return links;
}

/** Find a hierarchy record by id for the ancestry of its own detail page. */
function hierarchyChain(
  snapshot: Snapshot,
  kind: "clients" | "engagements" | "projects",
  id: string,
): readonly LayoutAncestryLink[] {
  if (kind === "clients") {
    const link = clientLink(snapshot, id);
    return link === null ? [] : [link];
  }
  if (kind === "engagements") {
    const engagement = snapshot.engagements.find((candidate) => candidate.id === id);
    if (engagement === undefined) return [];
    const client = clientLink(snapshot, engagement.clientId);
    const self = engagementLink(snapshot, engagement.id);
    return [...(client === null ? [] : [client]), ...(self === null ? [] : [self])];
  }
  const project = snapshot.projects.find((candidate) => candidate.id === id);
  if (project === undefined) return [];
  const self = projectLink(snapshot, project.id);
  const engagement = snapshot.engagements.find(
    (candidate) => candidate.id === project.engagementId,
  );
  if (engagement === undefined) return self === null ? [] : [self];
  const client = clientLink(snapshot, engagement.clientId);
  const parentEngagement = engagementLink(snapshot, engagement.id);
  return [
    ...(client === null ? [] : [client]),
    ...(parentEngagement === null ? [] : [parentEngagement]),
    ...(self === null ? [] : [self]),
  ];
}

/** Find a work or meeting record by id and return its known ancestry. */
function recordChain(
  snapshot: Snapshot,
  kind: "tasks" | "items" | "meetings",
  id: string,
): readonly LayoutAncestryLink[] {
  const records: readonly LinkedRecord[] =
    kind === "tasks" ? snapshot.tasks : kind === "items" ? snapshot.items : snapshot.meetings;
  const record = records.find((candidate) => candidate.id === id);
  return record === undefined ? [] : chainFor(snapshot, record);
}

/**
 * The ancestry for a path: a global page (root, health, the collection lists
 * and the New forms) has none, a record page shows the chain the snapshot
 * knows, and a new-child form shows its parent chain from the path alone.
 */
function ancestryFor(
  path: string,
  segments: readonly string[],
  snapshot: Snapshot,
): readonly LayoutAncestryLink[] {
  const [family, rawId] = segments;
  if (family === undefined) return [];
  if (family === "health") return [];
  if (family === "kanban") return [];
  // A board page for one record's scope (`/clients/:id/kanban`) shows the same
  // known chain as that record's detail page, because its first two segments
  // name the record; the trailing `kanban` segment does not change the chain.
  if (family === "clients") {
    if (rawId === undefined || rawId === "new") return [];
    const id = decodeId(rawId);
    return id === null ? [] : hierarchyChain(snapshot, "clients", id);
  }
  if (family === "engagements") {
    if (rawId === undefined || rawId === "new") return [];
    const id = decodeId(rawId);
    return id === null ? [] : hierarchyChain(snapshot, "engagements", id);
  }
  if (family === "projects") {
    if (rawId === undefined || rawId === "new") return [];
    const id = decodeId(rawId);
    return id === null ? [] : hierarchyChain(snapshot, "projects", id);
  }
  if (family === "meetings" && matchTranscriptSourcePath(path) !== null) {
    // A transcript source page names its meeting in the reader's own segment
    // codec; the reader resolves the meeting, transcript and source together,
    // so the stored id comes from that resolution and never from the path text.
    const id = sourceMeetingId(path, snapshot);
    return id === null ? [] : recordChain(snapshot, "meetings", id);
  }
  if (family === "tasks" || family === "items" || family === "meetings") {
    if (rawId === undefined) return [];
    const id = decodeId(rawId);
    return id === null ? [] : recordChain(snapshot, family, id);
  }
  return [];
}

/**
 * Build the layout context for an accepted route path from the full snapshot.
 * The navigation always lists exactly the active clients; a record page marks
 * its client as current. A transcript source page names its meeting in the
 * reader's segment codec, so its ancestry comes from decoding that segment.
 * Nothing is invented: a path that names no stored record contributes no
 * ancestry, and a path that names no served shape contributes no section.
 */
export function layoutContextFor(
  path: string,
  snapshot: Snapshot,
  timer?: TimerContext,
): LayoutContext {
  const pathname = path.split("?")[0];
  const segments = pathname.split("/").filter((segment) => segment !== "");
  const ancestry = ancestryFor(pathname, segments, snapshot);
  const activeClientId = ancestry.length > 0 ? ancestry[0].id : undefined;
  const section = sectionFor(pathname, segments);
  // Only the two-segment engagement, project, task, item and meeting detail
  // paths may qualify a repeated name: an edit form, a board, a creation path
  // or a transcript source view is not a detail route and keeps literal names.
  const detail = detailRoute(segments);
  // An explicit timer input is respected exactly; otherwise the response-scoped
  // clock derives the timer context from this call's own snapshot, so explicit
  // page layouts, corrected forms and transcript measurement all see the same
  // running timer the shell header shows. Outside the scope nothing changes.
  const resolvedTimer = timer ?? timerContextFromScope(snapshot);
  const context: DetailLayoutContext = {
    clients: navigationClients(snapshot),
    ...(activeClientId === undefined ? {} : { activeClientId }),
    ancestry,
    ...(section === undefined ? {} : { section }),
    ...(detail ? { qualifyAncestry: true } : {}),
    ...(resolvedTimer === undefined ? {} : { timer: resolvedTimer }),
    ...(readerPassagesView(pathname) ? { passageBookmark: true } : {}),
  };
  return context;
}

/**
 * Whether an accepted path is one of the reader's passages views, including its
 * numbered pages: the pre-import measurement shape matches the reader's own
 * pattern with no stored source yet, so the same document is measured with the
 * script it will carry. The resolver path is not a page and carries no rows to
 * recover, so it is excluded here.
 */
function readerPassagesView(pathname: string): boolean {
  const matched = matchTranscriptSourcePath(pathname);
  return matched !== null && matched.view === "passages" && matched.resolveAnchor === undefined && matched.page !== undefined;
}

/** Whether the accepted path is one of the five record detail shapes. */
function detailRoute(segments: readonly string[]): boolean {
  if (segments.length !== 2) return false;
  const [family, rawId] = segments;
  if (family === undefined || rawId === undefined || rawId === "new") return false;
  return DETAIL_FAMILIES.has(family);
}

/** A hidden control that carries a server-chosen parent id. */
interface HiddenParentField {
  readonly name: string;
  readonly hidden?: boolean;
  readonly value?: string;
}

/**
 * The layout context for a correctable form error. The URL path is used first,
 * so a refused edit keeps the authoritative context of its record, including
 * the primary destination its path belongs to. A collection-create refusal
 * posts to `/engagements/new` or `/projects/new`, which name no parent in the
 * path; its validated parent id travels as a hidden control, so that validated
 * field supplies the ancestry instead of a guessed one. Submitted visible
 * values are never read here, so no breadcrumb href can be built from them.
 */
export function layoutContextForFormError(
  fields: readonly HiddenParentField[],
  path: string,
  snapshot: Snapshot,
  timer?: TimerContext,
): LayoutContext {
  const base = layoutContextFor(path, snapshot, timer);
  const timerField = base.timer === undefined ? {} : { timer: base.timer };
  if (base.ancestry.length > 0) return base;
  const hiddenValue = (name: string): string | undefined => {
    const field = fields.find((candidate) => candidate.hidden === true && candidate.name === name);
    return field?.value;
  };
  const clientId = hiddenValue("clientId");
  if (clientId !== undefined) {
    const client = clientLink(snapshot, clientId);
    if (client !== null) {
      return {
        clients: base.clients,
        activeClientId: client.id,
        ancestry: [client],
        ...(base.section === undefined ? {} : { section: base.section }),
        ...timerField,
      };
    }
  }
  const engagementId = hiddenValue("engagementId");
  if (engagementId !== undefined) {
    const engagement = snapshot.engagements.find((candidate) => candidate.id === engagementId);
    if (engagement !== undefined) {
      const client = clientLink(snapshot, engagement.clientId);
      const self = engagementLink(snapshot, engagement.id);
      if (client !== null && self !== null) {
        return {
          clients: base.clients,
          activeClientId: client.id,
          ancestry: [client, self],
          ...(base.section === undefined ? {} : { section: base.section }),
          ...timerField,
        };
      }
    }
  }
  return base;
}

/**
 * The one icon each primary destination draws. The name of a destination is
 * what names its link; the glyph is decoration beside it. The one Archived
 * destination is deliberately absent here, because it is drawn at the foot of
 * the rail by `archivedNav` rather than in the Workspace list. Every
 * destination that `destination` renders has an icon, so the parameter is a
 * required `IconName` and no unrendered fallback branch survives.
 */
const PRIMARY_ICONS: Readonly<Record<string, IconName>> = {
  "/": "home",
  "/search": "search",
  "/due": "calendar",
  "/clients": "clients",
  "/tasks": "tasks",
  "/items": "items",
  "/meetings": "meeting",
  "/time": "clock",
};

/** The eight Workspace destinations: the primary table without Archived. */
const WORKSPACE_LINKS = PRIMARY_LINKS.filter((link) => link.href !== "/archived");

/** The one Archived destination, drawn near the foot of the rail. */
const ARCHIVED_LINK = PRIMARY_LINKS.find((link) => link.href === "/archived")!;

/**
 * One navigation destination: its decorative icon, then the visible text that
 * names it. The icon never carries a name and the label never carries a glyph.
 */
function destination(item: { readonly name: string; readonly href: string }, iconName: IconName, current: boolean): string {
  const mark = `${icon(iconName)}<span>${escapeHtml(item.name)}</span>`;
  return `<li><a href="${escapeHtml(item.href)}"${current ? ' aria-current="page"' : ""} class="ui-link">${mark}</a></li>`;
}

/**
 * The Workspace list: exactly the eight fixed destinations of the primary
 * table that carry a section, in order, with the one destination the accepted
 * path belongs to marked current. It is shared by the rail and the phone menu,
 * so both presentations carry the same links in the same order.
 */
function workspaceNav(context: LayoutContext): string {
  const items = WORKSPACE_LINKS.map((link) =>
    destination(link, PRIMARY_ICONS[link.href], link.href === context.section),
  ).join("");
  return `<div class="nav-title">Workspace</div><nav class="primary-nav" aria-label="Primary"><ul>${items}</ul></nav>`;
}

/**
 * The separate Archived destination near the foot of the navigation. It is a
 * primary destination like the seven above it, but it is not one of the
 * Workspace links, so it keeps its own landmark and its own place: the same
 * current marker is derived from the same canonical href.
 */
function archivedNav(context: LayoutContext): string {
  const current = ARCHIVED_LINK.href === context.section;
  return `<nav class="archived-nav" aria-label="Archived"><ul>${destination(ARCHIVED_LINK, "archive", current)}</ul></nav>`;
}

/**
 * The active-client shortcuts, in stored order, a separate landmark from the
 * primary destinations so a client name can never be read as a section. The
 * current page's client is marked as the current location, and an archived
 * client is absent even on its own detail page.
 *
 * The shortcuts are visible on arrival rather than hidden in a disclosure: one
 * named navigation landmark carrying its own `Client shortcuts` heading and
 * the compact anchors under it. A workspace with no active client emits nothing
 * at all, so no empty landmark appears. The fragment is shared by the rail and
 * the phone Menu, so both presentations carry the same list.
 */
/**
 * The second dot tone a shortcut takes: an id of the shape `client-` followed
 * only by decimal digits whose final digit is even. Only the final digit is
 * read, so an id of any length is classified without integer conversion and a
 * renderer-supplied opaque id keeps the first tone as its fallback.
 */
const EVEN_CLIENT_ID = /^client-[0-9]*[02468]$/;

/**
 * The palette tone a client shortcut's dot takes, decided by the stored id
 * alone: the first tone unless the id is `client-` plus decimal digits ending in
 * an even digit, which takes the second. Nothing about the current route, the
 * client's name or archive filtering enters into it, so the same client keeps
 * the same dot everywhere.
 */
export function clientDotTone(id: string): "lavender" | "teal" {
  return EVEN_CLIENT_ID.test(id) ? "teal" : "lavender";
}

function clientShortcuts(context: LayoutContext): string {
  if (context.clients.length === 0) return "";
  // Block anchors sit directly in the named navigation: no list wrapper, so the
  // per-client markup that the shared layout repeats in both presentations
  // stays as small as the row it draws. The dot's own tone is the client's, not
  // the current route's: it is fixed by the stored id alone, so archive
  // filtering and the active page never repaint it. The tone class is appended
  // to the shared anchor markup only where the id earns the second tone, so a
  // typical document adds nothing.
  const collisions = collisionIds(context.clients);
  const items = context.clients
    .map((client) => {
      const current = client.id === context.activeClientId ? ' aria-current="location"' : "";
      // The dot's own tone is a stable hook on the anchor, emitted only where
      // the id earns the second tone, so a typical document adds no bytes.
      const tone = clientDotTone(client.id) === "teal" ? ' data-dot-tone="teal"' : "";
      const label = collisions.has(client.id) ? numberedLabel("Client", client.id, client.name) : client.name;
      return `<a href="/clients/${encodeURIComponent(client.id)}"${current}${tone} class="ui-link">${escapeHtml(label)}</a>`;
    })
    .join("");
  return `<nav class="client-shortcuts" aria-label="Client shortcuts"><div class="nav-title">Client shortcuts</div>${items}</nav>`;
}

/**
 * The header's one New… disclosure: five ordinary creation links, no form.
 * The work hrefs are built here, at call time, so `createStartHref` is read
 * only after its module has finished initializing.
 */
function newMenu(): string {
  const items = NEW_ENTRIES.map((entry) => {
    const href = "family" in entry ? createStartHref(entry.family) : entry.href;
    return `<li>${uiLink(href, entry.name)}</li>`;
  }).join("");
  return `<details class="new-menu"><summary>${icon("plus")}<span>New record</span>${icon("down")}</summary><ul>${items}</ul></details>`;
}

/**
 * The destination family a canonical ancestry href names, from its collection
 * segment alone, so the qualifier always agrees with the link it is inside.
 * Any other shape contributes no qualifier.
 */
function destinationFamily(href: string): string {
  const collection = href.split("/")[1];
  if (collection === "clients") return "client";
  if (collection === "engagements") return "engagement";
  if (collection === "projects") return "project";
  return "";
}

/**
 * The Location landmark of the top bar: the Workspace root, the section the
 * accepted path belongs to and the known ancestry chain, in order. A section
 * is the page's own place, so it is text marked as the current page; the
 * ancestors are real linked destinations, deduplicated by href so two records
 * with the same name each keep their own link. A page with neither a section
 * nor an ancestor still names itself with its escaped title.
 *
 * The fragment is emitted twice from this one builder: first inside the native
 * Menu disclosure, so opening Menu on a phone reveals the linked ancestry as
 * part of the navigation and closing it takes those links out of the layout
 * and the tab order; then as the Menu's desktop-only sibling, which the 901 px
 * query shows as the top bar's own row and the phone hides.
 */
function locationHeader(context: LayoutContext, title: string): string {
  const items: string[] = [`<li>${icon("grid")}<span>Workspace</span></li>`];
  const sectionName =
    context.section === undefined
      ? undefined
      : PRIMARY_LINKS.find((link) => link.href === context.section)?.name;
  if (sectionName !== undefined) {
    items.push(`<li><span aria-current="page">${escapeHtml(sectionName)}</span></li>`);
  } else if (context.ancestry.length === 0) {
    items.push(`<li><span class="crumb-title">${escapeHtml(title)}</span></li>`);
  }
  // The distinct destinations of the chain, in order, deduplicated by href so
  // two records that happen to share a name each keep their own link.
  const destinations: LayoutAncestryLink[] = [];
  const seen = new Set<string>();
  for (const ancestor of context.ancestry) {
    if (seen.has(ancestor.href)) continue;
    seen.add(ancestor.href);
    destinations.push(ancestor);
  }
  // On the five record detail routes only, and across those distinct
  // destinations only, a stored name carried by two or three of them is
  // qualified by the family its own canonical href names. The comparison is on
  // the raw stored strings; a matching name elsewhere in the workspace is not
  // in the chain and so changes nothing.
  const qualifying = (context as DetailLayoutContext).qualifyAncestry === true;
  const occurrences = new Map<string, number>();
  if (qualifying) {
    for (const destination of destinations) {
      occurrences.set(destination.name, (occurrences.get(destination.name) ?? 0) + 1);
    }
  }
  for (const destination of destinations) {
    const repeated = qualifying && (occurrences.get(destination.name) ?? 0) > 1;
    const family = repeated ? destinationFamily(destination.href) : "";
    const label = family === "" ? destination.name : `${destination.name} (${family})`;
    items.push(`<li>${uiLink(destination.href, label)}</li>`);
  }
  // The chevron between consecutive entries is drawn by the renderer as a
  // fixed decorative glyph, never by the stylesheet's generated content.
  const withChevrons = items
    .map((item, index) =>
      index === 0 ? item : `<li class="crumb-sep" aria-hidden="true">${icon("right")}</li>${item}`,
    )
    .join("");
  return `<header class="location"><nav class="breadcrumb" aria-label="Location"><ol>${withChevrons}</ol></nav></header>`;
}

/**
 * The two-line brand: the drawn mark, then the product's first word over its
 * quieter second line. The brand link is the one destination home, and its
 * name is the visible text, never the mark.
 */
function brand(extraClass: string): string {
  const cls = extraClass === "" ? "brand ui-link" : `brand ${extraClass} ui-link`;
  return [
    `<a class="${cls}" href="/">`,
    devMeshMark(),
    `<span>DevMesh<small>Client operations</small></span>`,
    "</a>",
  ].join("");
}

/**
 * The one navigation fragment, shared by the laptop rail and the phone Menu:
 * the Workspace links, the native client-shortcuts disclosure between them and
 * the separate Archived destination at the foot. Both presentations therefore
 * offer exactly the same destinations, in the same order, with the same current
 * markers, and the per-client markup is emitted twice rather than re-derived.
 */
function navigation(context: LayoutContext): string {
  return `${workspaceNav(context)}${clientShortcuts(context)}<div class="nav-foot">${archivedNav(context)}</div>`;
}

/**
 * Render one complete application document around its main content: the skip
 * link, the top bar (compact brand, phone Menu, the Location landmark and the
 * one New record disclosure), the persistent laptop rail, and one
 * `<main id="main">` landmark holding the page heading and body. Every value is
 * escaped; the body is already-escaped application markup. The skip link, the
 * single main landmark and the one page heading stay the document renderer's
 * own responsibility.
 */
export function renderLayoutDocument(
  context: LayoutContext,
  title: string,
  body: string,
): string {
  // The one navigation fragment is built once per document and inserted in both
  // presentations, so the rail and the phone Menu cannot drift apart.
  const nav = navigation(context);
  // The one Location fragment, built once from the accepted path and the title.
  // It is emitted twice: inside the phone Menu, where opening it reveals the
  // ancestry, and as a desktop-only sibling beside that Menu, which the 901 px
  // query shows and which the phone hides. Both copies are the same markup from
  // the same builder, so the two presentations cannot drift apart.
  const location = locationHeader(context, title);
  // The one page heading is built here, once, from the escaped title; a
  // supplied renderer receives exactly this markup and includes it once.
  const heading = `<h1>${escapeHtml(title)}</h1>`;
  const pageHeading =
    context.renderHeading === undefined ? heading : context.renderHeading(heading);
  // The timer bar is emitted exactly once, between the desktop Location and
  // New record, outside the phone Menu; an empty context adds no markup at all.
  const timerBar = context.timer === undefined ? "" : renderTimerBar(context.timer);
  // The trusted script tags follow the same closed selection as the response's
  // script-src hashes, so ordinary pages carry none.
  const scripts = layoutScripts(context);
  const scriptTags = scripts.length === 0 ? "" : trustedScriptTags(scripts);
  return [
    "<!doctype html>",
    '<html lang="en">',
    "<head>",
    '<meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width, initial-scale=1">',
    `<title>${escapeHtml(title)}</title>`,
    // The document's one stylesheet: the shared sheet is linked, never inlined,
    // at its root-relative content-addressed address, so a nested record or a
    // passages page resolves the same asset and the response's CSP permits it.
    `<link rel="stylesheet" href="${UI_STYLESHEET_PATH}">`,
    "</head>",
    "<body>",
    link("#main", "Skip to main content", "skip-link ui-link"),
    '<div class="layout">',
    // The phone bar in DOM order: the icon-only Menu, the linked DevMesh
    // wordmark, then New record at the trailing edge. Menu carries the Location
    // fragment first and the shared navigation after it, and both disclosures
    // arrive closed. The desktop Location is the Menu's own sibling beside it,
    // drawn only at 901 px: the top bar reads its row outside the Menu, and the
    // phone bar stays one row of three controls.
    `<header class="masthead app-header"><details class="phone-menu" data-shell="phone-menu"><summary aria-label="Menu">${icon("menu")}</summary>${location}${nav}</details>${brand("mobile-brand")}<div class="desktop-location" data-shell="desktop-location">${location}</div>${timerBar}${newMenu()}</header>`,
    // The rail is one navy surface stretched across the masthead and content
    // rows of the viewport-minimum grid; the brand and both navigation copies
    // live in its own sticky, viewport-bounded, scrollable inner column, so the
    // surface reaches the document bottom while Archived stays reachable.
    `<aside class="sidebar" data-shell="rail"><div class="rail-inner">${brand("")}${nav}</div></aside>`,
    // The outermost inset the phone layout puts around a served page is marked
    // here, where the shell renders it, so a check that measures the room left
    // for a row's line ends at that element rather than at a guessed ancestor.
    '<div class="content" data-content-column>',
    `<main id="main">${pageHeading}`,
    body,
    "</main>",
    "</div>",
    "</div>",
    ...(scriptTags === "" ? [] : [scriptTags]),
    "</body>",
    "</html>",
  ].join("\n");
}
