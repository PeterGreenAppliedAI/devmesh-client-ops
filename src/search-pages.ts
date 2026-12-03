/**
 * The Search page: one read-only view of the workspace search selector.
 *
 * The page renders the seven selector groups (clients, engagements, projects,
 * tasks, work items, meetings and transcript passages) as compact rows, with
 * every record's original title linked to its detail route and every displayed
 * transcript source's passage bookmarks resolved once per source through
 * `passageSearchLinks`. The query is read from the request's decoded query by
 * `get('q')` alone; the raw value is echoed into the form unchanged, and only
 * its trimmed spelling decides the blank prompt, so case and spaces survive.
 *
 * Selection, bookmark resolution and the layout all read one snapshot, so a
 * response never takes a second snapshot at the boundary and never mutates the
 * store. The page offers one native GET form and no write action.
 */
import { escapeHtml, renderPage, type Page } from "./html.ts";
import { layoutContextFor } from "./layout.ts";
import type { Snapshot } from "./store.ts";
import { passageSearchLinks } from "./transcript-source-pages.ts";
import {
  selectWorkspaceSearch,
  type WorkspaceSearchPassageHit,
  type WorkspaceSearchRecordHit,
} from "./workspace-search.ts";
import { link } from "./work-pages.ts";

/** The detail route family of each record group. */
const FAMILIES = {
  clients: "clients",
  engagements: "engagements",
  projects: "projects",
  tasks: "tasks",
  items: "items",
  meetings: "meetings",
} as const;

/** The board convention for a record without a project. */
const NO_PROJECT = "<em>(no project)</em>";

/** One labelled field inside a row. */
function field(labelText: string, value: string): string {
  return `<div class="field"><span class="field-label">${escapeHtml(labelText)}</span> <span class="field-value">${value}</span></div>`;
}

/** One ancestor field, or its convention when the ancestor is absent. */
function ancestorField(labelText: string, name: string | undefined): string {
  if (name === undefined || name === "") {
    return labelText === "Project" ? field("Project", NO_PROJECT) : field(labelText, escapeHtml(""));
  }
  return field(labelText, escapeHtml(name));
}

/** The labelled ancestry fields a group of records shows. */
function ancestry(kind: keyof typeof FAMILIES, hit: WorkspaceSearchRecordHit): string {
  if (kind === "clients") return "";
  if (kind === "engagements") return ancestorField("Client", hit.client);
  if (kind === "projects") {
    return [ancestorField("Client", hit.client), ancestorField("Engagement", hit.engagement)].join("");
  }
  return [
    ancestorField("Client", hit.client),
    ancestorField("Engagement", hit.engagement),
    ancestorField("Project", hit.project),
  ].join("");
}

/** One record row: its title link, then the ancestor fields for its family. */
function recordRow(kind: keyof typeof FAMILIES, hit: WorkspaceSearchRecordHit): string {
  return [
    `<li class="due-row">`,
    field("Name", link(`/${FAMILIES[kind]}/${encodeURIComponent(hit.id)}`, hit.title)),
    ancestry(kind, hit),
    `</li>`,
  ].join("");
}

/** A passage row: its source filename link, meeting, ancestry and excerpt. */
function passageRow(hit: WorkspaceSearchPassageHit, href: string | undefined): string {
  const source =
    href === undefined
      ? field("Source", escapeHtml(hit.title))
      : field("Source", link(href, hit.title));
  return [
    `<li class="due-row">`,
    source,
    field("Meeting", escapeHtml(hit.meetingTitle)),
    ancestry("tasks", hit),
    field("Excerpt", escapeHtml(hit.excerpt)),
    `</li>`,
  ].join("");
}

/**
 * One group's section, or nothing at all when the group has no hits. The
 * overflow notice appears once, before the rows, only when the group's exact
 * total is larger than the rows the selector kept.
 */
function section(title: string, total: number, rows: readonly string[]): string {
  if (rows.length === 0) return "";
  const notice =
    total > rows.length
      ? `<p class="range">Showing ${String(rows.length)} of ${String(total)} matches.</p>`
      : "";
  return [
    `<section>`,
    `<h2>${escapeHtml(title)}</h2>`,
    notice,
    `<ul class="due-list">`,
    ...rows,
    `</ul>`,
    `</section>`,
  ].join("");
}

/** The request-local key of one displayed source: its three stored ids. */
function sourceKey(meetingId: string, transcriptId: string, sourceId: string): string {
  return JSON.stringify([meetingId, transcriptId, sourceId]);
}

/**
 * Render the Search page from one snapshot and the request's decoded query.
 * Every nonempty group appears once, in the fixed order, and its hits keep the
 * selector's returned order. Passage bookmarks are resolved once per distinct
 * displayed source, before any row is rendered, from the same snapshot.
 */
export function renderSearchPage(snapshot: Snapshot, query?: URLSearchParams): Page {
  const q = query?.get("q") ?? "";
  const layout = layoutContextFor("/search", snapshot);
  const results = selectWorkspaceSearch(snapshot, q);
  const blank = q.trim() === "";

  const batches = new Map<string, { meetingId: string; transcriptId: string; sourceId: string; ids: string[] }>();
  for (const hit of results.passages.hits) {
    const key = sourceKey(hit.meetingId, hit.transcriptId, hit.sourceId);
    const batch = batches.get(key);
    if (batch === undefined) {
      batches.set(key, {
        meetingId: hit.meetingId,
        transcriptId: hit.transcriptId,
        sourceId: hit.sourceId,
        ids: [hit.id],
      });
    } else {
      batch.ids.push(hit.id);
    }
  }
  const bookmarks = new Map<string, ReadonlyMap<string, string>>();
  for (const [key, batch] of batches) {
    bookmarks.set(
      key,
      passageSearchLinks(snapshot, batch.meetingId, batch.transcriptId, batch.sourceId, batch.ids),
    );
  }

  const form = [
    `<form method="get" action="/search">`,
    `<label for="q">Search the workspace</label>`,
    `<input type="search" id="q" name="q" value="${escapeHtml(q)}">`,
    `<button type="submit">Search</button>`,
    `</form>`,
  ].join("");
  const total =
    results.clients.total +
    results.engagements.total +
    results.projects.total +
    results.tasks.total +
    results.items.total +
    results.meetings.total +
    results.passages.total;
  const notice = blank
    ? "<p>Enter a word or phrase to search the workspace.</p>"
    : total === 0
      ? "<p>No matches found.</p>"
      : "";

  const sections = [
    section(
      "Clients",
      results.clients.total,
      results.clients.hits.map((hit) => recordRow("clients", hit)),
    ),
    section(
      "Engagements",
      results.engagements.total,
      results.engagements.hits.map((hit) => recordRow("engagements", hit)),
    ),
    section(
      "Projects",
      results.projects.total,
      results.projects.hits.map((hit) => recordRow("projects", hit)),
    ),
    section(
      "Tasks",
      results.tasks.total,
      results.tasks.hits.map((hit) => recordRow("tasks", hit)),
    ),
    section(
      "Work items",
      results.items.total,
      results.items.hits.map((hit) => recordRow("items", hit)),
    ),
    section(
      "Meetings",
      results.meetings.total,
      results.meetings.hits.map((hit) => recordRow("meetings", hit)),
    ),
    section(
      "Transcript passages",
      results.passages.total,
      results.passages.hits.map((hit) =>
        passageRow(hit, bookmarks.get(sourceKey(hit.meetingId, hit.transcriptId, hit.sourceId))?.get(hit.id)),
      ),
    ),
  ].filter((rendered) => rendered !== "");

  const body = [form, notice, ...sections].join("\n");
  return renderPage("Search", body, layout);
}
