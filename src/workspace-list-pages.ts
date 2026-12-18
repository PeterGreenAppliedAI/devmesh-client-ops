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
import { HISTORY_STYLE } from "./history-controls.ts";
import type { HistoryPreferences } from "./history-preferences.ts";
import type { Snapshot } from "./store.ts";

/**
 * The three workspace collection families this module renders. The union is
 * declared once, in the extracted content module that both this page and the
 * composed Tasks document read; this module keeps spelling the public name it
 * has always exported, so every existing importer keeps its import.
 */
export type WorkspaceListFamily = import("./workspace-list-content.ts").WorkspaceListFamily;

/**
 * The responsive styles of the Meetings collection: page-local, so the shared
 * sheet, the Work items panel and every passage document keep exactly the
 * table defaults they had. The rules name the Meetings table's own
 * `collection-grid` hook and its sort label.
 *
 * At every width the title is the row's first cell, with the linked primary
 * text carrying the semibold body ink and the generated parent context on its
 * own quieter, regular-weight line beneath it. The native automatic table layout
 * keeps the meeting date on one line, gives the client the room its name and
 * intact identifier need, and leaves the remaining room to the title: earlier
 * title words wrap freely, while the final title word and the generated
 * meeting identifier share one shrink-to-fit block that may wrap inside only
 * when an exceptionally long stored word has nowhere else to go. Generated
 * parenthesised identifiers never break. The phone labels a row carries are
 * hidden on a desktop, where the column headings already name each field. At
 * 560 px and narrower the table's shared `32rem` minimum is replaced by
 * `min-width:0` and `width:100%`, the sort headings wrap as one group, and each
 * body row becomes one `minmax(0,1fr)` track: title first, then the labelled
 * date and client values, each wrapping inside the card's own width. Every
 * colour and every measure is an existing token.
 */
export const COLLECTION_GRID_STYLE = [
  ".collection-sort-label{display:none;margin:var(--space-0) 0 var(--space-2);padding:var(--space-2) var(--space-3) var(--space-0);color:var(--muted);font-size:var(--size-xs);font-weight:var(--weight-semibold)}",
  ".collection-grid{table-layout:auto}",
  ".collection-grid th a{display:inline-flex;align-items:center;gap:var(--space-1);text-decoration:none;color:var(--muted)}",
  ".collection-grid .phone-label{display:none}",
  // The row's linked record name is the title a person reads first, so it takes
  // the body ink at rest and after a visit and the semibold weight of every
  // other title; the Client field's own reference keeps the ordinary link
  // treatment, and the shared accent hover and focus feedback still apply.
  ".collection-grid .cell-title a:not(:hover){color:var(--text)}",
  ".collection-grid .cell-title a{font-weight:var(--weight-semibold)}",
  ".collection-grid .cell{overflow-wrap:anywhere;min-width:0}",
  ".collection-grid td.cell-title{min-width:0}",
  // The final title word and the generated meeting identifier travel together in
  // one shrink-to-fit block bounded by the column, so an ordinary title keeps
  // them on the same line while an exceptionally long stored word still wraps
  // inside the available width and the identifier never separates from it.
  ".collection-grid .title-tail{display:inline-block;max-width:100%;overflow-wrap:anywhere}",
  ".collection-grid .meeting-primary{min-width:0;overflow-wrap:anywhere}",
  // The generated parent context sits beneath the primary title on its own line
  // in the shared muted, small, regular-weight tokens, separated by the space a
  // reader expects before the middle dot the label helper generated.
  ".collection-grid .meeting-context{display:block;margin-top:var(--space-1);color:var(--muted);font-size:var(--size-sm);font-weight:var(--weight-normal)}",
  // Generated parenthesised identifiers are protected runs: the meeting, project,
  // engagement and client numbers never split internally at any width.
  ".collection-grid .id-suffix{white-space:nowrap}",
  // The readable meeting date stays on one line at desktop widths; it is a short,
  // content-sized column, so the title keeps the remaining room for wrapping.
  ".collection-grid td.cell-due{white-space:nowrap}",
  ".collection-grid td.cell-client{min-width:0}",
  ".collection-grid th{background:var(--surface-muted);color:var(--muted);border-bottom:1px solid var(--divider)}",
  ".collection-grid time{font-variant-numeric:tabular-nums}",
  "@media (max-width:560px){" +
    ".collection-grid{min-width:0;width:100%;max-width:100%;display:block;border-spacing:0;table-layout:auto}" +
    ".collection-grid>thead,.collection-grid>tbody{display:block;min-width:0;max-width:100%}" +
    ".collection-grid>thead>tr{display:flex;flex-wrap:wrap;align-items:baseline;gap:var(--space-1) var(--space-6);min-width:0;padding:var(--space-2) var(--space-3);border-bottom:1px solid var(--divider)}" +
    ".collection-grid>thead>tr>th{display:block;flex:0 0 auto;padding:var(--space-0);background:var(--surface);border-bottom:var(--space-0) solid var(--divider);font-size:var(--size-xs);max-width:100%}" +
    ".collection-sort-label{display:block}" +
    ".collection-grid>tbody>tr{display:grid;grid-template-columns:minmax(0,1fr);gap:var(--space-2);min-width:0;max-width:100%;padding:var(--space-3) var(--space-3);border-bottom:1px solid var(--divider)}" +
    ".collection-grid>tbody>tr>td{display:flex;flex-wrap:wrap;align-items:baseline;justify-content:space-between;gap:var(--space-1) var(--space-2);grid-column:1;min-width:0;max-width:100%;padding:var(--space-0);border-bottom:var(--space-0) solid var(--divider);overflow-wrap:anywhere;white-space:normal}" +
    ".collection-grid>tbody>tr>td.cell-title{display:block;justify-content:flex-start}" +
    ".collection-grid .meeting-context{display:block}" +
    ".collection-grid .phone-label{display:inline-flex;flex:0 0 auto;color:var(--muted);font-size:var(--size-sm);font-weight:var(--weight-semibold)}" +
    ".collection-grid td.cell-title{order:1}" +
    ".collection-grid td.cell-due{order:2}" +
    ".collection-grid td.cell-client{order:3}" +
    "}",
].join("");

/**
 * The private responsive styles of the Work items collection: page-local, so
 * the shared sheet, the Meetings table and every passage document keep exactly
 * the table defaults they had. Every rule is scoped to the items renderer's
 * own `items-panel` / `items-table` hooks.
 *
 * On a desktop the panel is one rounded table: a muted header over fine row
 * dividers, semibold title links, underlined client links, a tinted glyph tile
 * beside the type word, compact dotted status badges, an active sort control in
 * the accent and blank alignment cells in any retained optional column. On the
 * mockup's narrow ranges (up to 760 px and 961–1079 px, which cover the reduced
 * content width beside the navigation rail) each record becomes a three-track
 * grid: the title across the first two tracks with the status at the trailing
 * edge, then the type beside the client link across a short divider, then any
 * populated Owner and Due date lines spanning the full width in that order.
 * Empty alignment cells leave no space there, plain headings stay in the
 * accessibility tree while being clipped for sight, and the named Sort by
 * strip keeps its two reachable header links above the records.
 */
export const ITEMS_GRID_STYLE = [
  // The heading and its counted history switch form one left-aligned, vertically
  // centred group divided by the mockup's rule, while the primary Add action
  // keeps its own right alignment; the group wraps within itself when narrow.
  ".collection-intro-history{align-items:center}",
  ".collection-intro-group{display:flex;flex-wrap:wrap;align-items:center;gap:var(--space-2) var(--space-4);min-width:0;flex:1 1 20rem}",
  ".collection-intro-group>.collection-intro-text{flex:0 1 auto;min-width:0}",
  ".collection-intro-group>[data-history-switch]{position:relative;margin-left:var(--space-1);padding-left:var(--space-4)}",
  ".collection-intro-group>[data-history-switch]::before{content:\"\";position:absolute;left:0;top:50%;height:24px;width:1px;transform:translateY(-50%);background:var(--divider)}",
  ".collection-intro-history>.collection-action{margin-left:auto}",
  ".items-panel{overflow:hidden}",
  ".items-panel>p.collection-sort-label{display:none;margin:var(--space-0);padding:var(--space-2) var(--space-3) var(--space-0);color:var(--muted);font-size:var(--size-xs);font-weight:var(--weight-semibold)}",
  ".items-panel>p.items-empty{display:block;margin:var(--space-0);padding:var(--space-6) var(--space-4);text-align:center;color:var(--muted);font-size:var(--size-sm)}",
  ".items-table{min-width:0;width:100%;max-width:100%;border-collapse:collapse;border-spacing:0}",
  ".items-table th{background:var(--surface-muted);color:var(--muted);border-bottom:1px solid var(--divider);padding:var(--space-2) var(--space-3);font-size:var(--size-xs);font-weight:var(--weight-semibold);text-align:left}",
  ".items-table th a{display:inline-flex;align-items:center;gap:var(--space-1);text-decoration:none;color:var(--muted);font-weight:var(--weight-semibold)}",
  ".items-table th[aria-sort] a{color:var(--accent)}",
  ".items-table .sort-indicator{width:var(--space-4);height:var(--space-4)}",
  ".items-table td{padding:var(--space-3);border-bottom:1px solid var(--divider);vertical-align:middle;font-size:var(--size-sm);overflow-wrap:anywhere;min-width:0}",
  ".items-table tbody tr:last-child>td{border-bottom:0}",
  ".items-table td.cell-title{font-size:var(--size-base)}",
  ".items-table td.cell-title a{font-weight:var(--weight-semibold);color:var(--text);text-decoration:none}",
  ".items-table td.cell-title a:hover{color:var(--accent);text-decoration:underline}",
  ".items-table td.cell-type{white-space:nowrap}",
  // The Type cell keeps its own table-cell box so the columns stay aligned; the
  // glyph and the kind word sit side by side on the value wrapper inside it,
  // which wraps within the column at any width.
  ".items-table .item-kind{display:inline-block;vertical-align:middle;color:var(--muted);font-size:var(--size-sm);font-weight:var(--weight-semibold)}",
  ".items-table [data-field-value=\"Type\"]{display:inline-flex;align-items:center;gap:var(--space-2);max-width:100%;vertical-align:middle}",
  // The leading and revealed history tables share fixed column widths, so a
  // closed row lines up under the same headings as an open one. Columns follow
  // the pinned items mockup: 40.25% title, 21.8% type, 15.1% status and the
  // remainder for the optional Owner and Due date columns then Client.
  ".items-panel .items-table{table-layout:fixed}",
  ".items-panel .items-table th{height:41px;text-align:left}",
  ".items-table tr>:nth-child(1){width:40.25%}",
  ".items-table tr>:nth-child(2){width:21.8%}",
  ".items-table tr>:nth-child(3){width:15.1%}",
  ".items-table[data-items-columns=\"5\"] tr>:nth-child(4){width:11.425%}",
  ".items-table[data-items-columns=\"5\"] tr>:nth-child(5){width:11.425%}",
  ".items-table[data-items-columns=\"6\"] tr>:nth-child(4){width:8%}",
  ".items-table[data-items-columns=\"6\"] tr>:nth-child(5){width:8%}",
  ".items-table tr>:nth-child(n+4):not(:last-child){width:8%}",
  ".items-table tr>:last-child{width:auto}",
  // The closing date sits beneath the linked title, outside its value wrapper,
  // in the shared muted-success history token.
  ".items-table .item-finished{margin-top:2px}",
  // The revealed periods form one compact panel joined to the leading table.
  ".items-panel>.history{border:0;border-top:1px solid var(--divider);border-radius:0;padding:var(--space-2)}",
  ".items-panel>.history .history-period>summary{border-radius:0;padding-inline:var(--space-3)}",
  ".items-panel>.history .items-table tbody tr:last-child>td{border-bottom:1px solid var(--divider)}",
  ".items-table .glyph{display:inline-grid;place-items:center;width:28px;height:28px;flex:none;border-radius:var(--radius-control);background:var(--surface-muted);color:var(--muted)}",
  ".items-table .glyph .ico{width:18px;height:18px}",
  ".items-table .glyph[data-icon=question]{background:var(--info-bg);color:var(--info-text)}",
  ".items-table .glyph[data-icon=decision]{background:var(--client-initial-bg);color:var(--client-initial-text)}",
  ".items-table .glyph[data-icon=commitment]{background:var(--success-bg);color:var(--success-text)}",
  ".items-table .glyph[data-icon=blocker]{background:var(--danger-bg);color:var(--danger-text)}",
  ".items-table .glyph[data-icon=clock]{background:var(--warning-bg);color:var(--warning-text)}",
  ".items-table .glyph[data-icon=arrow]{background:var(--surface-muted);color:var(--muted)}",
  ".items-table td.cell-client a{font-size:var(--size-sm);text-decoration:underline}",
  ".items-table td.cell-empty{padding-inline:var(--space-3)}",
  ".items-table .phone-label{display:none}",
  ".items-table time{font-variant-numeric:tabular-nums}",
  "@media (max-width:760px){" +
    ".items-panel>p.collection-sort-label{display:block}" +
    ".items-table{display:block;border-spacing:0}" +
    ".items-table>thead,.items-table>tbody{display:block;min-width:0;max-width:100%}" +
    ".items-table>thead>tr{display:flex;flex-wrap:wrap;align-items:center;gap:var(--space-1) var(--space-4);min-width:0;padding:var(--space-2) var(--space-3);background:var(--surface-muted);border-bottom:1px solid var(--divider)}" +
    ".items-table>thead>tr>th{display:block;flex:0 0 auto;padding:var(--space-0);background:var(--surface-muted);border-bottom:0;font-size:var(--size-xs);max-width:100%}" +
    ".items-table>thead>tr>th.col-plain{position:absolute;width:1px;height:1px;margin:0;padding:0;border:var(--space-0) solid var(--divider);overflow:hidden;clip:rect(0 0 0 0);clip-path:inset(50%)}" +
    ".items-table>tbody>tr{display:grid;grid-template-columns:auto minmax(0,1fr) auto;align-items:center;gap:var(--space-1) var(--space-3);min-width:0;max-width:100%;padding:var(--space-3);border-bottom:1px solid var(--divider)}" +
    ".items-table>tbody>tr:last-child{border-bottom:0}" +
    ".items-table>tbody>tr>td{display:block;min-width:0;max-width:100%;padding:var(--space-0);border-bottom:var(--space-0) solid var(--divider);font-size:var(--size-sm);overflow-wrap:anywhere}" +
    ".items-table td.cell-title{grid-row:1;grid-column:1/3;font-size:var(--size-base);line-height:var(--line-height-tight)}" +
    ".items-table td.cell-status{grid-row:1;grid-column:3;justify-self:end;align-self:start}" +
    ".items-table td.cell-type{grid-row:2;grid-column:1;white-space:normal}" +
    ".items-table td.cell-client{grid-row:2;grid-column:2/4;border-left:1px solid var(--border);padding-left:var(--space-3)}" +
    ".items-table td.cell-owner,.items-table td.cell-due{grid-column:1/-1;display:grid;grid-template-columns:4rem minmax(0,1fr);align-items:baseline;gap:var(--space-2)}" +
    ".items-table td.cell-empty{display:none}" +
    ".items-table .phone-label{display:inline;color:var(--muted);font-size:var(--size-sm);font-weight:var(--weight-semibold)}" +
    ".items-table .glyph{width:21px;height:21px;border-radius:var(--radius-badge)}" +
    ".items-table .glyph .ico{width:15px;height:15px}" +
    ".items-panel .items-table tr>:nth-child(n){width:auto}" +
    ".items-panel .items-table [data-field-value=\"Type\"]{gap:var(--space-1)}" +
    ".items-table .item-finished{margin-top:var(--space-1);line-height:var(--line-height-badge)}" +
    ".items-table td.cell-client{padding-left:var(--space-2)}" +
    ".items-table td.cell-client a,.items-table .item-kind{font-size:var(--size-xs)}" +
    ".collection-intro-group{flex:1 1 100%;gap:var(--space-1) var(--space-3)}" +
    ".collection-intro-group>[data-history-switch]{margin-left:var(--space-0);padding-left:var(--space-0)}" +
    ".collection-intro-group>[data-history-switch]::before{display:none}" +
    "}",
].join("");
/** The narrow-layout rules of the two ranges the rail leaves shallow. */
const ITEMS_NARROW = ITEMS_GRID_STYLE.slice(ITEMS_GRID_STYLE.indexOf("@media (max-width:760px){"));
const ITEM_STYLES = ITEMS_GRID_STYLE + ITEMS_NARROW.replace("@media (max-width:760px){", "@media (min-width:961px) and (max-width:1079px){");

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
  history: HistoryPreferences = { showDone: false, showClosed: false },
): Page {
  if (family === "tasks") {
    return renderWorkspaceTaskPage(
      "list",
      snapshot,
      localCalendarToday(now),
      query?.get("sort") ?? undefined,
      history.showDone,
    );
  }
  const spec = FAMILIES[family];
  const today = localCalendarToday(now);
  const content = renderWorkspaceCollectionContent(family, snapshot, today, query, history.showClosed);
  const style = family === "items" ? ITEM_STYLES + HISTORY_STYLE : COLLECTION_GRID_STYLE;
  const body = `<style>${style}</style>\n${content.body}`;
  return renderPage(spec.title, body, {
    ...layoutContextFor(spec.path, snapshot),
    renderHeading: (h1Html: string) => collectionIntro(h1Html, content.action, content.history),
  });
}
