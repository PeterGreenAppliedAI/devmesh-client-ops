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
import { escapeHtml } from "./html.ts";
import type { Snapshot } from "./store.ts";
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
 * The product header's one New… disclosure: four ordinary creation links.
 * Each work destination is the repository's own `createStartHref` result, so
 * the frame never repeats a URL the chooser routes already build.
 */
const NEW_LINKS = [
  { name: "Client", href: "/clients/new" },
  { name: "Task", href: createStartHref("task") },
  { name: "Work item", href: createStartHref("work-item") },
  { name: "Meeting", href: createStartHref("meeting") },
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
}

/** A record that can name an ancestor chain. */
interface LinkedRecord {
  readonly id: string;
  readonly clientId?: string;
  readonly engagementId?: string;
  readonly projectId?: string;
}

/** The primary destination each record family belongs to. */
const FAMILY_SECTION: Readonly<Record<string, LayoutSection>> = {
  clients: "/clients",
  engagements: "/clients",
  projects: "/clients",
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

/** The fixed prefix of every transcript source segment: never part of base64url. */
const SEGMENT_PREFIX = "~";

/** The three views one transcript source serves, at the end of its path. */
const SOURCE_VIEWS = ["original", "text", "passages"] as const;

/**
 * Decode a transcript source path segment once, or null when it is not the
 * canonical spelling the reader emits.
 *
 * The meeting reader's own URLs carry their three record ids in a reversible
 * single-segment codec: the fixed prefix and the base64url of the id's UTF-16
 * code-unit hex spelling. Its alphabet is letters, digits, `-` and `_`, its
 * canonical form is unique for every stored string, and the decoded value is the
 * exact stored id, so two ids differing in one code unit never decode alike. The
 * layout reads the meeting segment with this so a passage page keeps naming its
 * client, without importing the reader (whose module imports this one).
 */
function decodeSegmentId(rawId: string): string | null {
  if (!rawId.startsWith(SEGMENT_PREFIX)) return null;
  const body = rawId.slice(SEGMENT_PREFIX.length);
  if (body === "" || !/^[A-Za-z0-9_-]+$/.test(body)) return null;
  let hex: string;
  try {
    hex = Buffer.from(body, "base64url").toString("utf8");
  } catch {
    return null;
  }
  if (hex.length % 4 !== 0 || !/^[0-9a-f]*$/.test(hex)) return null;
  let decoded = "";
  for (let index = 0; index < hex.length; index += 4) {
    decoded += String.fromCharCode(parseInt(hex.slice(index, index + 4), 16));
  }
  // Re-encoding is the canonical-form check: it rejects padding, unused tail
  // bits (whose bits spill into the decoded bytes) and any other spelling.
  const canonical = `${SEGMENT_PREFIX}${Buffer.from(hex, "utf8").toString("base64url")}`;
  return canonical === rawId ? decoded : null;
}

/**
 * Whether these segments are one of the transcript source shapes the reader
 * serves: `/meetings/:id/transcripts/:transcriptId/sources/:sourceId/:view`,
 * optionally with `/page/N` for the passages view.
 */
function isSourceShape(segments: readonly string[]): boolean {
  if (segments.length !== 7 && segments.length !== 9) return false;
  if (segments[0] !== "meetings" || segments[2] !== "transcripts" || segments[4] !== "sources") {
    return false;
  }
  const view = segments[6];
  if (!(SOURCE_VIEWS as readonly string[]).includes(view)) return false;
  if (segments.length === 7) return true;
  return view === "passages" && segments[7] === "page" && /^[1-9][0-9]*$/.test(segments[8]);
}

/**
 * The primary destination an accepted path belongs to, or none.
 *
 * Exact global destinations are classified first, so `/clients` is Clients and
 * never a record family fallback. Scoped board paths and the movement endpoint
 * are Kanban, engagement/project child creation paths belong to the child being
 * created, engagement/project/meeting transcript import paths and every deeper
 * meeting transcript page are Meetings, and the remaining hierarchy detail,
 * edit, archive and create paths are Clients. Health and an unknown path have
 * no primary current link.
 */
function sectionFor(pathname: string, segments: readonly string[]): LayoutSection | undefined {
  // One exact global destination, matched against the same query-free path.
  const exact = PRIMARY_LINKS.find((link) => link.href === pathname);
  if (exact !== undefined) return exact.href;
  const newDestination = NEW_DESTINATIONS[pathname];
  if (newDestination !== undefined) return newDestination;

  // Every remaining shape is recognized from the segments already computed by
  // the caller. A shape the router does not serve returns no section, so an
  // unknown path never marks a destination current.
  const [family, , third, fourth] = segments;
  const depth = segments.length;
  if (family === undefined) return "/";

  if (family === "tasks") {
    // The movement endpoint and a task record with its edit form; nothing else.
    if (depth === 2) return "/tasks";
    if (depth === 3 && (third === "edit" || third === "move")) {
      return third === "move" ? "/kanban" : "/tasks";
    }
    return undefined;
  }
  if (family === "items") {
    if (depth === 2) return "/items";
    if (depth === 3 && third === "edit") return "/items";
    return undefined;
  }
  if (family === "meetings") {
    // A meeting record or its edit form, a meeting's transcript import, and
    // every transcript source view including the passages pages are Meetings.
    // Each shape is matched exactly as the router serves it, so a deeper path
    // the reader does not serve marks nothing.
    if (depth === 2) return "/meetings";
    if (depth === 3 && third === "edit") return "/meetings";
    if (depth === 4 && third === "transcripts" && fourth === "import") return "/meetings";
    if (isSourceShape(segments)) return "/meetings";
    return undefined;
  }
  if (family === "clients" || family === "engagements" || family === "projects") {
    // A collection list, a New form and a record's detail page are all Clients,
    // and so are the hierarchy detail, edit, archive and create paths.
    if (depth === 1) return "/clients";
    if (depth === 2) return "/clients";
    if (depth === 3 && third === "edit") return "/clients";
    if (depth === 3 && third === "kanban") return "/kanban";
    // A scoped child-create form belongs to the child it creates.
    if (depth === 4 && fourth === "new") {
      if (third === "engagements" || third === "projects") return "/clients";
      if (third === "tasks" || third === "items" || third === "meetings") {
        return FAMILY_SECTION[third];
      }
    }
    // An import form creates or attaches a meeting.
    if (depth === 4 && third === "transcripts" && fourth === "import") return "/meetings";
    return undefined;
  }
  return undefined;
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
  if (family === "meetings" && isSourceShape(segments)) {
    // A transcript source page names its meeting in the reader's own segment
    // codec, so the stored id comes from that decoding and not from the path
    // text; the chain is the same one every other meeting page uses.
    const id = rawId === undefined ? null : decodeSegmentId(rawId);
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
  const ancestry = ancestryFor(segments, snapshot);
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
 * The primary navigation list: exactly the fixed destinations, in order, with
 * the one destination the accepted path belongs to marked current. It is
 * shared by the sidebar and the phone menu, so both presentations carry the
 * same links in the same order.
 */
function primaryNav(context: LayoutContext): string {
  const items = PRIMARY_LINKS.map((link) => {
    const current = link.href === context.section ? ' aria-current="page"' : "";
    return `<li><a href="${escapeHtml(link.href)}"${current}>${escapeHtml(link.name)}</a></li>`;
  }).join("");
  return `<nav class="primary-nav" aria-label="Primary"><ul>${items}</ul></nav>`;
}

/**
 * The active-client shortcuts, in stored order, a separate landmark from the
 * primary destinations so a client name can never be read as a section. The
 * current page's client is marked as the current location, and an archived
 * client is absent even on its own detail page.
 */
function clientShortcuts(context: LayoutContext): string {
  // Block anchors sit directly in the named navigation: no list wrapper, so the
  // per-client markup that the shared layout repeats in both presentations
  // stays as small as the row it draws.
  const items = context.clients
    .map((client) => {
      const current = client.id === context.activeClientId ? ' aria-current="location"' : "";
      return `<a href="/clients/${encodeURIComponent(client.id)}"${current}>${escapeHtml(client.name)}</a>`;
    })
    .join("");
  return `<nav class="client-shortcuts" aria-label="Client shortcuts">${items}</nav>`;
}

/** The header's one New… disclosure: four ordinary creation links, no form. */
function newMenu(): string {
  const items = NEW_LINKS.map(
    (link) => `<li><a href="${escapeHtml(link.href)}">${escapeHtml(link.name)}</a></li>`,
  ).join("");
  return `<details class="new-menu"><summary>New…</summary><ul>${items}</ul></details>`;
}

/**
 * The location header: the known ancestry chain, or, for a global page, the
 * page's own name. A global page has no ancestors, so its header carries the
 * current location alone rather than an invented chain. The page title is
 * escaped; a global page's location text is its title.
 */
function locationHeader(context: LayoutContext, title: string): string {
  if (context.ancestry.length === 0) {
    return `<header class="location"><nav class="breadcrumb" aria-label="Location"><ol><li><span aria-current="page">${escapeHtml(title)}</span></li></ol></nav></header>`;
  }
  const items = context.ancestry
    .map(
      (link) =>
        `<li><a href="${escapeHtml(link.href)}">${escapeHtml(link.name)}</a></li>`,
    )
    .join("");
  return `<header class="location"><nav class="breadcrumb" aria-label="Location"><ol>${items}</ol></nav></header>`;
}

/**
 * Render one complete application document around its main content: the skip
 * link, the product header (product name, New… disclosure, phone Menu),
 * the persistent laptop sidebar, the location header and one `<main id="main">`
 * landmark holding the page title and body. Every value is escaped; the body is
 * already-escaped application markup.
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
    '<a class="skip-link" href="#main">Skip to main content</a>',
    '<div class="layout">',
    '<header class="masthead app-header">',
    `<p class="product-name"><a href="/">${escapeHtml(PRODUCT_NAME)}</a></p>`,
    newMenu(),
    `<details class="phone-menu"><summary>Menu</summary>${nav}</details>`,
    "</header>",
    `<aside class="sidebar">${nav}</aside>`,
    '<div class="content">',
    locationHeader(context, title),
    `<main id="main"><h1>${escapeHtml(title)}</h1>`,
    body,
    "</main>",
    "</div>",
    "</div>",
    "</body>",
    "</html>",
  ].join("\n");
}
