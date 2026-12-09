/**
 * The three workspace collection lists served at the fixed, GET-only paths
 * `/tasks`, `/items` and `/meetings`.
 *
 * One renderer serves all three families. The family's own content — its fixed
 * table, its sort headers, its rows and its empty sentence — lives in
 * `src/workspace-list-content.ts`, which the workspace Tasks document
 * (`src/task-views.ts`, assembled by `src/kanban-pages.ts`) calls too, so the
 * same task table is drawn in the List panel of the composed document without a
 * cycle. A request reads one snapshot and one local reference day; visibility
 * and ordering are delegated entirely to `selectWorkspaceRecords`, so a list
 * shows exactly the records the other workspace views show, in the selector's
 * own order. The client names a row links are read from that same snapshot, and
 * the shell's layout is built from it too, so a response needs no second
 * snapshot.
 *
 * Tasks composes two views: the Tasks branch hands the same snapshot, the same
 * reference day, the requested sort and List as the initial choice to the
 * workspace Tasks renderer, so `/tasks` is one document with a List and Board
 * switch and the address the person opened is kept. Work items and Meetings
 * render the plain list exactly as before.
 */
import { type Page } from "./html.ts";
import { layoutContextFor } from "./layout.ts";
import { localCalendarToday } from "./dashboard.ts";
import { renderWorkspaceTaskPage } from "./kanban-pages.ts";
import { FAMILIES, collectionIntro, renderWorkspaceCollectionContent } from "./workspace-list-content.ts";
import { renderPage } from "./html.ts";
import type { Snapshot } from "./store.ts";

/**
 * The three workspace collection families this module renders. The union is
 * declared once, in the extracted content module that both this page and the
 * composed Tasks document read; this module keeps spelling the public name it
 * has always exported, so every existing importer keeps its import.
 */
export type WorkspaceListFamily = import("./workspace-list-content.ts").WorkspaceListFamily;

/**
 * Render one workspace collection list from one snapshot, the request's
 * injected clock and its optional decoded query. The first `sort` value is read
 * once and handed to the selector, so a repeated parameter reads like a browser
 * form; an absent, empty or unsupported value leaves the family's own default
 * ordering in place.
 *
 * Tasks is the composed Tasks document: it hands List, the local reference day
 * and the requested sort to the workspace renderer, which composes both the
 * list and the board panel and places them under one heading and one switch.
 * The layout of that document is built from the same snapshot at `/tasks`.
 */
export function renderWorkspaceListPage(
  family: WorkspaceListFamily,
  snapshot: Snapshot,
  now: Date,
  query?: URLSearchParams,
): Page {
  if (family === "tasks") {
    return renderWorkspaceTaskPage("list", snapshot, localCalendarToday(now), query?.get("sort") ?? undefined);
  }
  const spec = FAMILIES[family];
  const today = localCalendarToday(now);
  const content = renderWorkspaceCollectionContent(family, snapshot, today, query);
  const body = content.body;
  return renderPage(spec.title, body, {
    ...layoutContextFor(spec.path, snapshot),
    renderHeading: (h1Html: string) => collectionIntro(h1Html, content.action),
  });
}
