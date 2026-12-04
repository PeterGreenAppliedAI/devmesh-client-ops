/**
 * The Search page: one query read from the request, one workspace snapshot, and
 * the seven result groups the existing selector returns.
 *
 * The page is a read-only view. It offers a native GET form targeting `/search`,
 * so a submitted search is a plain navigation the browser can bookmark and the
 * shell's ordinary GET guards cover. Selection is delegated to
 * `selectWorkspaceSearch`, so the groups, their order, their totals and their
 * bounded hit lists are exactly the selector's.
 *
 * Record hits link their title to the family detail page with the stored id
 * encoded as one URL segment and name the ancestors the hit carries. Passage
 * hits ask `passageSearchLinks` once per distinct meeting/transcript/source
 * triple for the reader's own bookmark of each displayed passage, then render
 * the ranked hits in the selector's order; a passage the lookup cannot place is
 * shown as plain text rather than a broken link. Nothing here reads an original
 * transcript file: every link and every row comes from the snapshot alone.
 */
import { isEffectivelyArchived } from "./archive.ts";
import { createStartHref } from "./create-start-pages.ts";
import { escapeHtml, renderPage, type Page } from "./html.ts";
import { layoutContextFor } from "./layout.ts";
import type { Snapshot } from "./store.ts";
import { passageSearchLinks } from "./transcript-source-pages.ts";
import { link } from "./work-pages.ts";
import {
  selectWorkspaceSearch,
  type WorkspaceSearchGroup,
  type WorkspaceSearchPassageHit,
  type WorkspaceSearchRecordHit,
  type WorkspaceSearchResults,
} from "./workspace-search.ts";

/** The guidance shown while the query is blank. */
export const SEARCH_PROMPT = "Enter a word or phrase to search the workspace.";

/** The sentence shown when the query matched nothing at all. */
export const SEARCH_NO_RESULTS = "No results. Try another word or phrase.";

/**
 * One record family's section: the group key it reads, the heading it renders
 * and the detail route prefix its title links use.
 */
interface RecordFamily {
  readonly group: "clients" | "engagements" | "projects" | "tasks" | "items" | "meetings";
  readonly heading: string;
  readonly prefix: string;
}

/** The six record families, in the required rendering order. */
const RECORD_FAMILIES: readonly RecordFamily[] = Object.freeze([
  { group: "clients", heading: "Clients", prefix: "/clients" },
  { group: "engagements", heading: "Engagements", prefix: "/engagements" },
  { group: "projects", heading: "Projects", prefix: "/projects" },
  { group: "tasks", heading: "Tasks", prefix: "/tasks" },
  { group: "items", heading: "Work items", prefix: "/items" },
  { group: "meetings", heading: "Meetings", prefix: "/meetings" },
]);

/**
 * The link lookup the passage rows use: `passageSearchLinks` in production, and
 * an injectable stand-in in a focused test. It answers where the reader shows
 * each requested passage id of one source.
 */
export type PassageLinkLookup = (
  snapshot: Snapshot,
  meetingId: string,
  transcriptId: string,
  sourceId: string,
  passageIds: readonly string[],
) => ReadonlyMap<string, string>;

/** One labelled value inside a compact row. */
function field(labelText: string, value: string): string {
  return `<div class="field"><span class="field-label">${escapeHtml(labelText)}</span> <span class="field-value">${value}</span></div>`;
}

/** The names of the ancestors a hit carries, each escaped, in hierarchy order. */
function ancestorFields(hit: WorkspaceSearchRecordHit): string[] {
  const parts: string[] = [];
  if (hit.client !== undefined) parts.push(field("Client", escapeHtml(hit.client)));
  if (hit.engagement !== undefined) parts.push(field("Engagement", escapeHtml(hit.engagement)));
  if (hit.project !== undefined) parts.push(field("Project", escapeHtml(hit.project)));
  return parts;
}

/** One record row: its title link to the family detail page, then its ancestors. */
function renderRecordRow(hit: WorkspaceSearchRecordHit, prefix: string): string {
  return [
    `<li class="row">`,
    field("Title", link(`${prefix}/${encodeURIComponent(hit.id)}`, hit.title)),
    ...ancestorFields(hit),
    `</li>`,
  ].join("");
}

/** One group section: its heading, its count line and its compact rows. */
function renderGroup(
  heading: string,
  shown: number,
  total: number,
  rows: readonly string[],
  actions: readonly string[] = [],
): string {
  return [
    `<section class="section search-group">`,
    `<h2>${escapeHtml(heading)}</h2>`,
    `<p class="range">Showing ${shown} of ${total}</p>`,
    ...actions,
    `<ul class="rows">`,
    ...rows,
    `</ul></section>`,
  ].join("\n");
}

/**
 * One offered creation action: an outlined secondary anchor in its own
 * paragraph, after the group's heading and count line and before its rows. The
 * completed href is escaped as an attribute and the whole label as text.
 */
function actionLink(href: string, label: string): string {
  return `<p><a class="action-secondary" href="${escapeHtml(href)}">${escapeHtml(label)}</a></p>`;
}

/**
 * The creation actions one rendered record group offers, in stored order, or an
 * empty list for a family that has no creation flow of its own. The four work
 * and client families name their one fixed destination through
 * `createStartHref`; an engagements group offers the same per-client
 * new-engagement form Home does, and a projects group offers one new-project
 * form per effectively visible engagement. Each raw parent id is encoded
 * exactly once as one URL segment.
 */
function groupActions(
  family: RecordFamily,
  snapshot: Snapshot,
): readonly string[] {
  switch (family.group) {
    case "clients":
      return [actionLink("/clients/new", "Add client")];
    case "tasks":
      return [actionLink(createStartHref("task"), "Add task")];
    case "items":
      return [actionLink(createStartHref("work-item"), "Add work item")];
    case "meetings":
      return [actionLink(createStartHref("meeting"), "Add meeting")];
    case "engagements":
      return snapshot.clients
        .filter((client) => !isEffectivelyArchived(snapshot, client))
        .map((client) =>
          actionLink(
            `/clients/${encodeURIComponent(client.id)}/engagements/new`,
            `Add engagement for ${client.name}`,
          ),
        );
    case "projects":
      return snapshot.engagements
        .filter((engagement) => !isEffectivelyArchived(snapshot, engagement))
        .map((engagement) =>
          actionLink(
            `/engagements/${encodeURIComponent(engagement.id)}/projects/new`,
            `Add project to ${engagement.name}`,
          ),
        );
  }
}

/** The stable key of one meeting/transcript/source triple. */
function tupleKey(hit: WorkspaceSearchPassageHit): string {
  return JSON.stringify([hit.meetingId, hit.transcriptId, hit.sourceId]);
}

/**
 * One passage row: the source filename (linked to the reader's bookmark when the
 * lookup resolved it), the meeting it belongs to, the ancestors it carries and
 * the exact excerpt the matcher selected. A missing link renders the same
 * content as plain text, so a hit is never dropped or turned into a dead link.
 */
function renderPassageRow(hit: WorkspaceSearchPassageHit, href: string | undefined): string {
  const filename = hit.title;
  const label =
    href === undefined
      ? `<span class="field-value">${escapeHtml(filename)}</span>`
      : field("Source", link(href, filename));
  return [
    `<li class="row">`,
    label,
    field("Meeting", escapeHtml(hit.meetingTitle)),
    ...ancestorFields(hit),
    field("Excerpt", escapeHtml(hit.excerpt)),
    `</li>`,
  ].join("");
}

/** The whole Search page body for one snapshot and one decoded query. */
function searchBody(snapshot: Snapshot, query: URLSearchParams | undefined): string {
  const q = query?.get("q") ?? "";
  const form = [
    `<form method="get" action="/search" class="search-form">`,
    `<label for="search-q">Search the workspace</label>`,
    `<input type="text" id="search-q" name="q" value="${escapeHtml(q)}">`,
    `<button type="submit">Search</button>`,
    `</form>`,
  ].join("\n");
  if (q.trim() === "") {
    return [form, `<p>${escapeHtml(SEARCH_PROMPT)}</p>`].join("\n");
  }
  const results: WorkspaceSearchResults = selectWorkspaceSearch(snapshot, q);
  const sections: string[] = [];
  for (const family of RECORD_FAMILIES) {
    const group = results[family.group];
    if (group.total === 0) continue;
    sections.push(
      renderGroup(
        family.heading,
        group.hits.length,
        group.total,
        group.hits.map((hit) => renderRecordRow(hit, family.prefix)),
        groupActions(family, snapshot),
      ),
    );
  }
  const passages = results.passages;
  if (passages.total > 0) sections.push(renderSearchPassages(snapshot, passages));
  if (sections.length === 0) return [form, `<p>${escapeHtml(SEARCH_NO_RESULTS)}</p>`].join("\n");
  return [form, ...sections].join("\n");
}

/**
 * Render the Passages section from the selector's ranked hits, asking the link
 * lookup once per distinct meeting/transcript/source triple for that triple's
 * whole batch of displayed ids, then walking the original ranked order so the
 * output keeps the selector's sequence even when triples interleave. A shared
 * passage id in another source resolves to that source's own link.
 */
export function renderSearchPassages(
  snapshot: Snapshot,
  group: WorkspaceSearchGroup<WorkspaceSearchPassageHit>,
  lookup: PassageLinkLookup = passageSearchLinks,
): string {
  const batches = new Map<string, { readonly hit: WorkspaceSearchPassageHit; readonly ids: string[] }>();
  for (const hit of group.hits) {
    const key = tupleKey(hit);
    const batch = batches.get(key);
    if (batch === undefined) batches.set(key, { hit, ids: [hit.id] });
    else batch.ids.push(hit.id);
  }
  const links = new Map<string, string>();
  for (const [key, batch] of batches) {
    const resolved = lookup(snapshot, batch.hit.meetingId, batch.hit.transcriptId, batch.hit.sourceId, batch.ids);
    for (const [id, href] of resolved) links.set(`${key}\u0000${id}`, href);
  }
  const rows = group.hits.map((hit) => renderPassageRow(hit, links.get(`${tupleKey(hit)}\u0000${hit.id}`)));
  return renderGroup("Passages", group.hits.length, group.total, rows);
}

/**
 * Render the Search page from one snapshot and the request's decoded query. The
 * first `q` value is read and kept as submitted; it is escaped into the input
 * and used as the selector's only input. A blank query never reads the snapshot
 * for matching and shows the initial guidance; a query whose seven groups are
 * all empty shows the no-results sentence instead. Both keep the form usable.
 */
export function renderSearchPage(snapshot: Snapshot, query?: URLSearchParams): Page {
  const layout = layoutContextFor("/search", snapshot);
  return renderPage("Search", searchBody(snapshot, query), layout);
}
