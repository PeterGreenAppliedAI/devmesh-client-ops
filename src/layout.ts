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
import { isEffectivelyArchived } from "./archive.ts";
import { createStartHref } from "./create-start-pages.ts";
import { escapeHtml, link, uiLink } from "./html.ts";
import type { Snapshot } from "./store.ts";
import { matchTranscriptSourcePath, resolveSourceTarget, sourceHref } from "./transcript-source-pages.ts";
import { brandMark, icon, type UiIconName } from "./ui-icons.ts";
import { UI_STYLE } from "./ui-style.ts";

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
  { name: "Kanban", href: "/kanban" },
  { name: "Archived", href: "/archived" },
] as const;

/** The canonical href of one primary destination; the section identifier. */
export type LayoutSection = (typeof PRIMARY_LINKS)[number]["href"];

/**
 * The New… disclosure's four entries: one fixed client destination and the
 * three work families, whose hrefs are built by the chooser module's own
 * `createStartHref` when the menu is rendered. The work hrefs are evaluated at
 * call time on purpose: this module and `src/create-start-pages.ts` import each
 * other, so a module-initialization-time call could read the helper before that
 * module finished initializing. The fixed client href carries no such call.
 */
const NEW_ENTRIES = [
  { name: "Client", href: "/clients/new" },
  { name: "Task", family: "task" },
  { name: "Work item", family: "work-item" },
  { name: "Meeting", family: "meeting" },
] as const;

/** The product name the header bar carries. */
export const PRODUCT_NAME = "DevMesh Client Operations";

/**
 * The glyph each primary destination shows, selected by its canonical href and
 * never by its title. Archived is drawn in its own landmark near the foot of
 * the rail, but it is still one entry of the same table.
 */
const SECTION_ICON: Readonly<Record<string, UiIconName>> = {
  "/": "home",
  "/search": "search",
  "/due": "due",
  "/clients": "clients",
  "/tasks": "tasks",
  "/items": "items",
  "/meetings": "meetings",
  "/kanban": "kanban",
  "/archived": "archive",
};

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
}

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
 * never a record family fallback. Then only the shapes the router actually
 * serves are recognized, from the segments the caller already computed: a task
 * record or its edit form, a scoped board path or `/tasks/:id/move` (Kanban), a
 * work or meeting record and its edit form, the hierarchy detail, edit, archive
 * and two served child-create forms (Clients), and the three work families'
 * scoped child-create forms (that child's family). Transcript import paths and
 * transcript source paths are recognized by the modules that own them, and
 * everything else — health, an unknown path, an unserved deeper shape — returns
 * `undefined`, so no destination is marked current for a route the router
 * refuses.
 */
function sectionFor(pathname: string, segments: readonly string[]): LayoutSection | undefined {
  // One exact global destination, matched against the same query-free path.
  const exact = PRIMARY_LINKS.find((link) => link.href === pathname);
  if (exact !== undefined) return exact.href;
  const newDestination = NEW_DESTINATIONS[pathname];
  if (newDestination !== undefined) return newDestination;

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
    if (depth === 3 && namedRecord && third === "move") return "/kanban";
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
    // Kanban. The archive endpoints are POST-only, so no page renders them.
    if (depth === 3 && third === "edit") return "/clients";
    if (depth === 3 && third === "kanban") return "/kanban";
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
export function layoutContextFor(path: string, snapshot: Snapshot): LayoutContext {
  const pathname = path.split("?")[0];
  const segments = pathname.split("/").filter((segment) => segment !== "");
  const ancestry = ancestryFor(pathname, segments, snapshot);
  const activeClientId = ancestry.length > 0 ? ancestry[0].id : undefined;
  const section = sectionFor(pathname, segments);
  return {
    clients: navigationClients(snapshot),
    ...(activeClientId === undefined ? {} : { activeClientId }),
    ancestry,
    ...(section === undefined ? {} : { section }),
  };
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
): LayoutContext {
  const base = layoutContextFor(path, snapshot);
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
        };
      }
    }
  }
  return base;
}

/**
 * The primary navigation list: exactly the nine destinations of the shared
 * table, in table order, with the one the accepted path belongs to marked
 * current. It is shared by the rail and the phone Menu, so both presentations
 * carry the same links in the same order. Archived keeps its table position and
 * is drawn near the foot of the rail by the frame's own layout rules.
 */
function primaryNav(context: LayoutContext): string {
  const items = PRIMARY_LINKS.map((link) => {
    const current = link.href === context.section ? ' aria-current="page"' : "";
    return `<li>${icon(SECTION_ICON[link.href])}<a href="${escapeHtml(link.href)}"${current} class="ui-link">${escapeHtml(link.name)}</a></li>`;
  }).join("");
  return `<nav class="primary-nav" aria-label="Primary"><ul><li class="nav-title">Workspace</li>${items}</ul></nav>`;
}

/**
 * The active-client shortcuts, in stored order, a separate landmark from the
 * primary destinations so a client name can never be read as a section. The
 * current page's client is marked as the current location, and an archived
 * client is absent even on its own detail page.
 *
 * The shortcuts are a long, per-workspace list, so they sit in one native
 * `details` disclosure labelled `Client shortcuts` and closed on arrival: the
 * navigation landmark and its compact anchors are unchanged inside it, and a
 * workspace with no active client emits nothing at all rather than an empty
 * disclosure. The fragment is shared by the rail and the phone Menu, so both
 * presentations carry the same disclosure.
 */
function clientShortcuts(context: LayoutContext): string {
  if (context.clients.length === 0) return "";
  // Block anchors sit directly in the named navigation: no list wrapper, so the
  // per-client markup that the shared layout repeats in both presentations
  // stays as small as the row it draws.
  const items = context.clients
    .map((client) => {
      const current = client.id === context.activeClientId ? ' aria-current="location"' : "";
      return `<a href="/clients/${encodeURIComponent(client.id)}"${current} class="ui-link">${escapeHtml(client.name)}</a>`;
    })
    .join("");
  return `<details class="client-shortcuts-menu"><summary>Client shortcuts</summary><nav class="client-shortcuts" aria-label="Client shortcuts">${items}</nav></details>`;
}

/**
 * The top bar's one New record disclosure: four ordinary creation links, no
 * form. The work hrefs are built here, at call time, so `createStartHref` is
 * read only after its module has finished initializing.
 */
function newMenu(): string {
  const items = NEW_ENTRIES.map((entry) => {
    const href = "family" in entry ? createStartHref(entry.family) : entry.href;
    return `<li>${uiLink(href, entry.name)}</li>`;
  }).join("");
  return `<details class="new-menu"><summary>New record</summary><ul>${items}</ul></details>`;
}

/**
 * The location landmark: the `Workspace` root label, the current primary
 * section and every linked ancestor, in hierarchy order. One landmark serves
 * both widths and may take a whole row of its own on a phone. Ancestors are
 * deduplicated by href, so an identical destination is listed once while equal
 * names on different records survive as different links. A page with no section
 * and no ancestry falls back to its escaped title, kept available but visually
 * hidden because it repeats the one main heading.
 */
function locationHeader(context: LayoutContext, title: string): string {
  const ancestors: LayoutAncestryLink[] = [];
  const seen = new Set<string>();
  for (const ancestor of context.ancestry) {
    if (seen.has(ancestor.href)) continue;
    seen.add(ancestor.href);
    ancestors.push(ancestor);
  }
  const section = context.section === undefined
    ? undefined
    : PRIMARY_LINKS.find((link) => link.href === context.section);
  // A global page carries no ancestry: its single-item crumb names the page
  // alone and is visually hidden, because it repeats the one main heading. Its
  // `Location` landmark and its current item stay in the accessibility tree and
  // the `Workspace` root label is left out of that fallback only.
  if (ancestors.length === 0) {
    const sectionItem =
      section === undefined
        ? `<li><span aria-current="page">${escapeHtml(title)}</span></li>`
        : `<li><a href="${escapeHtml(section.href)}" aria-current="page" class="ui-link">${escapeHtml(section.name)}</a></li>`;
    return `<header class="location"><nav class="breadcrumb visually-hidden" aria-label="Location"><ol>${sectionItem}</ol></nav></header>`;
  }
  const items: string[] = [];
  if (section !== undefined) {
    items.push(
      `<li class="crumb-section"><a href="${escapeHtml(section.href)}" class="ui-link">${escapeHtml(section.name)}</a></li>`,
    );
  }
  for (const ancestor of ancestors) {
    items.push(`<li>${uiLink(ancestor.href, ancestor.name)}</li>`);
  }
  return `<header class="location"><p class="crumb-root">${icon("grid")}<span>Workspace</span></p><nav class="breadcrumb" aria-label="Location"><ol>${items.join("")}</ol></nav></header>`;
}

/**
 * The two-line wordmark: the drawn mark and the product name over the
 * `Client Operations` line, one link home. The mark is decorative, so the
 * product name alone names the destination.
 */
function brand(): string {
  return `<p class="brand">${brandMark()}<a href="/" class="ui-link"><span>DevMesh</span><small>Client Operations</small></a></p>`;
}

/**
 * Render one complete application document around its main content: the skip
 * link, the shared top bar (two-line wordmark on a phone, the Location
 * landmark and one New record disclosure), the persistent navy laptop rail
 * with the same navigation, and one `<main id="main">` landmark holding the
 * page title and body. Every value is escaped; the body is already-escaped
 * application markup. The navigation fragment is built once and placed in both
 * presentations, so the rail and the phone Menu can never drift apart.
 */
export function renderLayoutDocument(
  context: LayoutContext,
  title: string,
  body: string,
): string {
  const nav = `${primaryNav(context)}${clientShortcuts(context)}`;
  return [
    "<!doctype html>",
    '<html lang="en">',
    "<head>",
    '<meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width, initial-scale=1">',
    `<title>${escapeHtml(title)}</title>`,
    `<style>${UI_STYLE}</style>`,
    "</head>",
    "<body>",
    link("#main", "Skip to main content", "skip-link ui-link"),
    '<div class="layout">',
    '<header class="masthead app-header">',
    brand(),
    locationHeader(context, title),
    `<details class="phone-menu"><summary>Menu</summary><div class="menu-panel">${nav}</div></details>`,
    newMenu(),
    "</header>",
    `<aside class="sidebar">${brand()}${nav}</aside>`,
    '<div class="content">',
    `<main id="main"><h1>${escapeHtml(title)}</h1>`,
    body,
    "</main>",
    "</div>",
    "</div>",
    "</body>",
    "</html>",
  ].join("\n");
}
