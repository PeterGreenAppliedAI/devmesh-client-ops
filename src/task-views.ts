/**
 * The composed Tasks document: one page at `/tasks` and `/kanban` with the
 * shell's single `Tasks` heading, its counted summary, the paired list-and-board
 * illustration, one segmented Task view switch and one `Add task` link, over
 * two server-rendered panels whose initial selection the entry URL decides.
 *
 * The switch is a native radio group: two same-name radios with visible labels,
 * one checked on arrival, each associated with its own labelled panel through
 * `aria-controls`. Because it is a native group, Tab enters on the checked
 * choice, Left and Right change it and the labels' own checked state shows the
 * selection; the `:has(…:checked)` rules here hide the inactive panel with
 * `display:none`, which removes its descendants from sight, from assistive
 * technology and from sequential focus while leaving the address untouched. The
 * radios stay in the document, so the group is always reachable and the
 * document is one document, not two pages behind a link.
 *
 * The module composes trusted fragments and page-local styles only: it reads no
 * snapshot and selects no record, so the same composed document can be built
 * from the list entry (List selected) or the board entry (Board selected)
 * without a second selection pass. The styles are declared here and rendered
 * only on this document, so the rest of the app pays nothing for them; every
 * colour and measure resolves through the shared tokens `UI_STYLE` defines.
 */
import { createStartHref } from "./create-start-pages.ts";
import { escapeHtml, primaryAddLink, renderPage, type Page } from "./html.ts";
import { layoutContextFor } from "./layout.ts";
import { icon } from "./ui-icons.ts";
import { historySwitch } from "./history-controls.ts";
import type { Snapshot } from "./store.ts";

/** The two views the Task view switch offers, in bar order. */
export type TaskView = "list" | "board";

/** The fixed ids the switch's radios and the two panels are rendered with. */
export const TASK_VIEW_GROUP = "task-view";
export const TASK_LIST_ID = "task-list";
export const TASK_BOARD_ID = "task-board";

/** One panel's trusted fragment and the words that label it. */
export interface TaskPanel {
  readonly id: string;
  readonly label: string;
  readonly fragment: string;
}

/** What the composed document is built from: trusted fragments, a choice and a summary. */
export interface TaskDocument {
  readonly snapshot: Snapshot;
  /** The entry path the document was opened at, so the shell keeps it. */
  readonly path: string;
  /** The choice the entry URL selects. */
  readonly initial: TaskView;
  /** The counted summary sentence, derived from the visible tasks. */
  readonly summary: string;
  readonly list: TaskPanel;
  readonly board: TaskPanel;
  /** Extra stylesheets this document carries after its own, such as the board addition. */
  readonly styles?: readonly string[];
  /** The remembered Show done choice both panels share. */
  readonly showDone?: boolean;
  /** How many finished tasks the switch counts, visible or not. */
  readonly doneCount?: number;
  /** The effective List sort the List view's return form keeps. */
  readonly listSort?: string;
}

/**
 * The paired list-and-board illustration: decorative artwork identifying the
 * one collection of tasks as two views of the same records. It is hidden from
 * assistive technology, and the heading beside it names the page.
 */
export function tasksIllustration(): string {
  return `<svg class="view-art" data-tasks-illustration viewBox="0 0 360 158" fill="none" aria-hidden="true" focusable="false"><g transform="rotate(-10 125 85)" stroke="#a191e2" stroke-width="2"><rect x="40" y="23" width="142" height="105" rx="12" fill="#f7f3ff"/><path d="M40 46h142"/><g fill="#b3a6ec" stroke="none"><circle cx="53" cy="36" r="2.5"/><circle cx="62" cy="36" r="2.5"/><circle cx="71" cy="36" r="2.5"/></g><rect x="53" y="60" width="13" height="13" rx="3" fill="#cfc3ff"/><path d="m56 66 2.5 2.5 4.5-5M77 67h54M77 89h65M77 109h44"/><rect x="53" y="82" width="13" height="13" rx="3"/><rect x="53" y="102" width="13" height="13" rx="3"/></g><g transform="rotate(9 239 82)" stroke="#7062b8" stroke-width="2"><rect x="155" y="24" width="153" height="111" rx="12" fill="#f8f5ff"/><path d="M155 47h153"/><circle cx="169" cy="36" r="2" fill="#9381d4"/><circle cx="178" cy="36" r="2" fill="#9381d4"/><circle cx="187" cy="36" r="2" fill="#9381d4"/><g stroke="none"><rect x="167" y="58" width="37" height="64" rx="4" fill="#ddd4f8"/><rect x="212" y="58" width="37" height="64" rx="4" fill="#e6dff6"/><rect x="257" y="58" width="37" height="64" rx="4" fill="#e6dff6"/><rect x="170" y="65" width="31" height="19" rx="4" fill="#7960c9"/><path d="m180 74 4 4 7-8" stroke="white"/></g></g></svg>`;
}

/** One radio and its visible label, with the panel it controls. */
function choice(view: TaskView, label: string, glyph: string, panelId: string, checked: boolean): string {
  return [
    `<label class="view-choice" data-view="${escapeHtml(view)}">`,
    `<input type="radio" name="${TASK_VIEW_GROUP}" id="view-${escapeHtml(view)}" value="${escapeHtml(view)}" aria-controls="${escapeHtml(panelId)}"${checked ? " checked" : ""}>`,
    `<span>${glyph}${escapeHtml(label)}</span>`,
    `</label>`,
  ].join("");
}

/**
 * The list entry's document header: the shell's single heading and the counted
 * summary on the left, the paired illustration on the right. It is rendered
 * even when the list is empty, so an empty workspace still reads as Tasks with
 * its count.
 */
function hero(h1Html: string, summary: string): string {
  return [
    `<header class="hero" data-tasks-hero>`,
    `<div class="heading"><div class="heading-text">${h1Html}</div>`,
    `<p class="count" data-field="summary">${escapeHtml(summary)}</p></div>`,
    tasksIllustration(),
    `</header>`,
  ].join("");
}

/**
 * The board entry's introduction: the shared illustrated heading and toolbar
 * wrapped in one compact region, so the heading, its count, the Task view
 * switch and the document's one `Add task` action form a single group above the
 * board's own controls. The marker identifies that region; no standalone layout
 * class is used, so the later board stylesheet's own introduction grid cannot
 * take it over.
 */
function boardIntro(heroHtml: string, toolbarHtml: string): string {
  return [
    `<div data-tasks-intro data-board-intro>`,
    heroHtml,
    toolbarHtml,
    `</div>`,
  ].join("");
}

/**
 * The one toolbar under the header: the named Task view switch on the left and
 * the document's one filled `Add task` action on the right. Both entries render
 * the same toolbar, so the switch and the creation action share one row at
 * every width and an empty workspace keeps both.
 */
function toolbar(
  initial: TaskView,
  action: string,
  showDone: boolean,
  doneCount: number,
  listSort: string,
): string {
  const listChecked = initial === "list";
  // The one remembered Show done choice, rendered once per view so the form a
  // person activates posts the canonical destination of the view they see:
  // List returns to `/tasks` keeping its effective sort, Board to `/kanban`.
  // The checked view radio decides which one is visually shown and reachable,
  // so the hidden panel's form leaves the keyboard sequence with it.
  const listForm = historySwitch({
    kind: "done",
    enabled: showDone,
    count: doneCount,
    returnTo: "/tasks",
    sort: listSort,
  });
  const boardForm = historySwitch({
    kind: "done",
    enabled: showDone,
    count: doneCount,
    returnTo: "/kanban",
  });
  return [
    `<div class="toolbar" data-tasks-toolbar>`,
    `<fieldset class="views" data-view-switch>`,
    `<legend class="visually-hidden">Task view</legend>`,
    choice("list", "List", icon("list"), TASK_LIST_ID, listChecked),
    choice("board", "Board", icon("board"), TASK_BOARD_ID, !listChecked),
    `</fieldset>`,
    `<span class="toolbar-divider" aria-hidden="true"></span>`,
    `<div class="toolbar-switch" data-history-switch-view="list">${listForm}</div>`,
    `<div class="toolbar-switch" data-history-switch-view="board">${boardForm}</div>`,
    `<div class="toolbar-action" data-collection-action="tasks">${action}</div>`,
    `</div>`,
  ].join("");
}

/** One labelled panel holding its own trusted fragment. */
function panel(one: TaskPanel): string {
  return `<section id="${escapeHtml(one.id)}" class="task-panel" aria-label="${escapeHtml(one.label)}" data-panel="${escapeHtml(one.id)}">${one.fragment}</section>`;
}

/**
 * Compose the Tasks document from its trusted fragments, its initial choice and
 * its summary. The layout is built from the supplied snapshot at the entry
 * path, so the shell's own navigation marks Tasks current at both entry URLs and
 * the address the person opened is kept. Both entries render the same
 * illustrated heading and the same toolbar, which the board entry additionally
 * wraps in its own introduction marker. The action and the toolbar are built
 * once here, so main holds exactly one creation control at either entry.
 */
export function renderTasksDocument(document: TaskDocument): Page {
  const action = primaryAddLink(createStartHref("task"), "Add task", "add-task");
  const board = document.initial === "board";
  const controls = toolbar(
    document.initial,
    action,
    document.showDone ?? false,
    document.doneCount ?? 0,
    document.listSort ?? "",
  );
  const body = [
    `<style>${TASK_STYLE}</style>`,
    ...(document.styles ?? []).map((one) => `<style>${one}</style>`),
    `<div class="panels" data-tasks-panels>`,
    panel(document.list),
    panel(document.board),
    `</div>`,
  ].join("\n");
  return renderPage(board ? "Kanban" : "Tasks", body, {
    ...layoutContextFor(document.path, document.snapshot),
    renderHeading: (h1Html: string) => {
      const introduction = hero(h1Html, document.summary);
      return board ? boardIntro(introduction, controls) : introduction + controls;
    },
  });
}

/**
 * The Tasks document's own stylesheet additions: the lavender header with its
 * dotted field and paired illustration, the segmented switch whose labels show
 * the checked and focused states, the two panels' surfaces and the phone
 * reflow. It declares no base tokens, so a rendered document contains exactly
 * one definition of each token per theme.
 *
 * The switch's radios are visually hidden but focusable, so Tab lands on the
 * checked choice and the arrow keys move within the group; the labels' own
 * `:focus-visible` ring is what shows the keyboard focus. The panels are chosen
 * by the checked radio through `:has`, so the inactive panel is removed from
 * sight, from assistive technology and from sequential focus, and the address
 * is unchanged through every switch.
 */
export const TASK_STYLE = [
  // The header row: heading and summary on the left, artwork on the right.
  ".hero{display:grid;grid-template-columns:minmax(0,1fr) minmax(0,20.625rem);align-items:center;gap:var(--space-3) var(--space-4);min-width:0}",
  ".hero .heading{min-width:0}",
  ".hero h1{margin-bottom:var(--space-1)}",
  ".hero .count{font-size:var(--size-base);color:var(--text);margin:var(--space-0);max-width:none}",
  ".hero{position:relative;isolation:isolate;overflow:hidden;min-height:157px;background:var(--info-bg);color:var(--text);border:1px solid var(--control-border);border-radius:var(--radius-panel);padding:var(--space-4) var(--space-6)}",
  ".hero::after{content:\"\";position:absolute;inset:0 0 0 52%;background-image:radial-gradient(currentColor 1px,transparent 1px);background-size:15px 15px;z-index:-1;opacity:.28;color:var(--muted);mask-image:linear-gradient(90deg,transparent,#000);-webkit-mask-image:linear-gradient(90deg,transparent,#000)}",
  ".view-art{display:block;width:100%;height:auto;max-height:9.125rem}",
  // The toolbar: the named switch and the one filled creation action.
  ".toolbar{display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:var(--space-3);margin:var(--space-0) var(--space-0) var(--space-4)}",
  ".views{display:flex;flex-wrap:wrap;align-items:center;justify-content:center;gap:var(--space-1);width:fit-content;margin:var(--space-0);min-inline-size:0;padding:var(--space-1);background:var(--surface-muted);border:1px solid var(--control-border);border-radius:var(--radius-control)}",
  ".view-choice{position:relative;cursor:pointer;display:inline-flex;margin-top:0;align-items:center}",
  ".view-choice input{position:absolute;width:1px;height:1px;padding:0;margin:-1px;overflow:hidden;clip:rect(0 0 0 0);clip-path:inset(50%);white-space:nowrap;border:0}",
  ".view-choice span{display:flex;align-items:center;justify-content:center;gap:var(--space-2);min-height:var(--space-8);box-sizing:border-box;padding:var(--space-2) var(--space-4);border-radius:var(--radius-control);color:var(--muted);font-weight:var(--weight-semibold);font-size:var(--size-sm)}",
  ".view-choice span .ico{width:17px;height:17px}",
  ".view-choice:hover span{color:var(--accent)}",
  ".view-choice input:focus-visible+span{outline:2px solid var(--accent);outline-offset:1px}",
  ".view-choice input:checked+span{background:var(--surface);color:var(--accent);box-shadow:none}",
  // The empty Tasks List's example card: one quiet surface after the empty
  // sentence, its header a divided row of tinted task tile, title, quiet badge
  // and separate description, its Notes band a heading row, a disabled composer
  // and the shared connected timeline. Every rule is scoped to the example so no
  // stored task, composer or history panel is touched.
  ".task-example{background:var(--surface);border:1px solid var(--divider);border-radius:var(--radius-panel);overflow-wrap:anywhere;min-width:0}",
  "[data-panel=task-list]>[data-collection-empty]+.task-example{margin-top:var(--space-3)}",
  ".task-summary{display:grid;grid-template-columns:auto minmax(0,1fr) auto;align-items:center;gap:var(--space-1) var(--space-3);padding:var(--space-4) var(--space-4);border-bottom:1px solid var(--divider);min-width:0}",
  ".task-symbol{display:grid;place-items:center;width:30px;height:30px;background:var(--info-bg);color:var(--info-text);border-radius:var(--radius-control);grid-row:1}",
  ".task-symbol .ico{width:20px;height:20px;stroke-width:1.8}",
  ".task-summary h2{margin:var(--space-0);font-size:22px;line-height:var(--line-height-tight);letter-spacing:var(--tracking-heading);min-width:0;overflow-wrap:anywhere}",
  ".task-summary p{grid-column:2/-1;margin:var(--space-0);color:var(--muted);font-size:15px;min-width:0;overflow-wrap:anywhere}",
  ".example{display:inline-flex;align-items:center;padding:3px 9px;font-size:13px;font-weight:var(--weight-semibold);background:var(--surface-muted);color:var(--muted);border-radius:var(--radius-badge);white-space:nowrap}",
  ".task-example .log{padding:var(--space-4) var(--space-4) var(--space-2);min-width:0}",
  ".task-example .log-title{display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:var(--space-2);min-width:0}",
  ".task-example .log-title h3{display:flex;align-items:center;gap:var(--space-2);margin:var(--space-0);font-size:18px;font-weight:var(--weight-bold);line-height:26px;letter-spacing:-.025em}",
  ".task-example .composer{display:grid;grid-template-columns:minmax(0,1fr) auto;align-items:center;gap:var(--space-2) var(--space-4);min-width:0;margin:var(--space-3) var(--space-0) var(--space-2)}",
  ".task-example .composer textarea{display:block;width:100%;min-width:0;height:68px;min-height:60px;padding:var(--space-3) var(--space-3);border:1px solid var(--control-border);border-radius:var(--radius-control);background:var(--surface);color:var(--text);font:inherit;line-height:1.45;resize:vertical}",
  ".task-example .composer textarea::placeholder{color:var(--muted);opacity:1}",
  ".task-example .composer button{display:inline-flex;align-items:center;justify-content:center;gap:var(--space-1);min-height:44px;margin-top:var(--space-0);padding:var(--space-2) var(--space-4);font-size:15px}",
  ".task-example .composer button .ico{width:16px;height:16px}",
  ".task-example .composer textarea:disabled,.task-example .composer button:disabled{cursor:not-allowed}",
  ".task-example .composer textarea:disabled{background:var(--surface-muted);border-color:var(--divider);color:var(--text)}",
  ".task-example .composer button:disabled{background:var(--info-bg);border-color:var(--control-border);color:var(--info-text)}",
  ".task-example time{font-variant-numeric:tabular-nums;font-size:var(--size-sm)}",
  "@media (max-width:560px){" +
    ".task-summary{padding:var(--space-3);grid-template-columns:auto minmax(0,1fr);gap:var(--space-1) var(--space-2)}" +
    ".task-symbol{width:23px;height:23px;border-radius:var(--radius-badge)}" +
    ".task-symbol .ico{width:16px;height:16px}" +
    ".example{grid-column:2;grid-row:1;justify-self:start;padding:var(--space-0);background:var(--surface)}" +
    ".task-summary h2,.task-summary p{grid-column:1/-1}" +
    ".task-summary h2{font-size:20px}" +
    ".task-summary p{font-size:14px}" +
    "}",
  "@media (max-width:650px){" +
    ".task-example .log{padding-top:var(--space-3)}" +
    ".task-example .composer{grid-template-columns:minmax(0,1fr);justify-items:stretch;gap:var(--space-2);margin-bottom:var(--space-0)}" +
    ".task-example .composer textarea{min-height:78px}" +
    ".task-example .composer button{order:2;justify-self:stretch}" +
    "}",
  // The toolbar's divider and the two view-specific switch forms: the checked
  // view radio decides which switch is shown, so the inactive one is out of
  // sight, out of assistive technology and out of sequential focus.
  ".toolbar-divider{display:inline-block;width:1px;height:24px;background:var(--divider);flex:0 0 auto}",
  ".toolbar-switch{display:flex;align-items:center;min-width:0}",
  "[data-tasks-toolbar] [data-history-switch]{margin:var(--space-0)}",
  "main:has(#view-list:checked) [data-history-switch-view=board],main:has(#view-board:checked) [data-history-switch-view=list]{display:none}",
  ".toolbar-action{display:flex;align-items:center;min-width:0;max-width:100%}",
  ".toolbar-action .action-primary{margin-top:0}",
  // The inactive panel is removed from sight, from assistive technology and
  // from sequential focus; the checked radio chooses the visible one.  ".panels{min-width:0}",
  "[data-panel]{min-width:0}",
  "main:has(#view-list:checked) [data-panel=task-board],main:has(#view-board:checked) [data-panel=task-list]{display:none}",
  // The list panel's own surface, table and phone grouping.
  ".collection-table{background:var(--surface);border:1px solid var(--divider);border-radius:var(--radius-panel);overflow:hidden}",
  ".table-scroll{overflow-x:auto}",
  // The List's revealed history keeps the same fixed column tracks as the
  // leading table, so a finished row lines up under the same headings; the
  // finish line sits beneath the linked title outside its marked value.
  "@media (min-width:761px){" +
    ".tasks-table{table-layout:fixed}" +
    ".tasks-table .col-title{width:29.1%}" +
    ".tasks-table .col-status{width:13.95%}" +
    ".tasks-table .col-owner{width:15.65%}" +
    ".tasks-table .col-due{width:25.25%}" +
    ".tasks-table td{overflow-wrap:anywhere}" +
    "}",
  ".task-finished{margin-top:2px}",
  ".collection-table>.history{border:0;border-top:1px solid var(--divider);border-radius:0;padding:var(--space-2)}",
  ".collection-table>.history .history-period>summary{border-radius:0}",
  // The Tasks table reuses the shared responsive Tasks table rules in
  // `UI_STYLE`: only the document-local spacing and surface are added here, so
  // the sheet's own desktop headings and its 560 px query — which shows the
  // three phone sort links in a wrapping strip and hides the Status and Owner
  // headings — stay authoritative at both widths.
  ".tasks-table{width:100%;border-spacing:0;text-align:left;font-size:var(--size-sm)}",
  ".tasks-table th{padding:var(--space-3);background:var(--surface-muted);color:var(--muted);font-size:var(--size-xs);font-weight:var(--weight-semibold);border-bottom:1px solid var(--divider);overflow-wrap:anywhere}",
  ".tasks-table th a{display:inline-flex;align-items:center;gap:var(--space-1);text-decoration:none;color:var(--muted)}",
  ".tasks-table th .sort-indicator{width:var(--space-3);height:var(--space-3)}",
  ".tasks-table td{padding:var(--space-4) var(--space-3)}",
  // The task title is the row's primary record: theme ink whether visited or
  // not and a heavier weight, the same at desktop and phone widths, so it
  // stands out from the row's other values. The ordinary anchor still supplies
  // the underline on hover and the focus ring. The client beside it is the
  // secondary reference: quieter ink, and the ordinary anchor's own resting
  // underline and keyboard focus outline.
  ".tasks-table .cell-title a:link,.tasks-table .cell-title a:visited{color:var(--text);font-weight:650}",
  ".tasks-table .cell-client a:link,.tasks-table .cell-client a:visited{color:var(--muted)}",
  ".tasks-table td:first-child,.tasks-table th:first-child{padding-left:var(--space-4)}",
  // The title value is one first-line-aligned row: the nonshrinking status tile
  // opens it and the title link takes the remaining room and wraps inside it.
  ".tasks-table .cell-title [data-field-value]{display:flex;align-items:flex-start;min-height:var(--space-6)}",
  ".tasks-table .cell-title a{min-width:0;overflow-wrap:anywhere}",
  // The status symbol: one compact rounded tile whose ink and surface follow
  // the stored status, so Open is neutral, In progress takes the information
  // pair, Waiting the warning pair and Done the success pair. The Done tick is
  // stroked in the theme surface, so it reads against its filled disk.
  ".task-glyph{display:inline-flex;align-items:center;justify-content:center;flex:none;color:var(--info-text);background:var(--info-bg);border-radius:var(--radius-control);width:var(--space-6);height:var(--space-6);vertical-align:middle;margin-right:var(--space-2)}",
  ".task-glyph .ico{width:19px;height:19px;stroke-width:2}",
  ".task-glyph[data-icon=circle]{color:var(--muted);background:var(--surface-muted)}",
  ".task-glyph[data-icon=pause]{color:var(--warning-text);background:var(--warning-bg)}",
  ".task-glyph[data-icon=circle-check]{color:var(--success-text);background:var(--success-bg)}",
  ".task-glyph[data-icon=circle-check] .tick{stroke:var(--surface)}",
  ".tasks-table .person{display:inline-flex;align-items:center;gap:var(--space-2)}",
  ".avatar{display:inline-flex;align-items:center;justify-content:center;white-space:nowrap;border-radius:var(--radius-pill);width:var(--space-6);height:var(--space-6);background:var(--info-bg);color:var(--info-text);font-size:var(--size-xs);flex:none;letter-spacing:.02em;font-weight:var(--weight-bold)}",
  ".tasks-table time,.board-column time{font-variant-numeric:tabular-nums}",
  ".phone-label{display:none}",
  // One labelled sorting group stands above the named scroll region: the
  // label, the three segmented field choices with their icons and selected
  // treatment, and the native direction picker showing the current arrow and
  // word plus both absolute choices.
  ".sort-tools{display:flex;align-items:center;gap:var(--space-3);margin:var(--space-0);padding:var(--space-3) var(--space-4) var(--space-1);min-width:0;font-size:var(--size-sm);font-weight:var(--weight-semibold)}",
  ".sort-label{color:var(--muted)}",
  ".field-set{display:flex;gap:var(--space-1);padding:3px;border:1px solid var(--divider);border-radius:var(--radius-control);background:var(--surface-muted);min-width:0;max-width:100%}",
  ".sort-field{display:inline-flex;align-items:center;justify-content:center;gap:var(--space-2);padding:var(--space-2) var(--space-4);min-height:36px;box-sizing:border-box;border-radius:var(--radius-control);color:var(--muted);text-decoration:none;white-space:nowrap}",
  ".sort-field .ico{width:17px;height:17px;flex:none}",
  ".sort-field:hover{color:var(--accent);background:var(--surface)}",
  ".sort-field:focus-visible{outline:3px solid var(--focus);outline-offset:2px}",
  ".sort-field[aria-current]{color:var(--surface);background:var(--info-text);box-shadow:0 1px 3px rgba(19,34,84,.18)}",
  ".sort-field[aria-current]:hover{color:var(--surface);background:var(--info-text)}",
  ".direction{position:relative;display:inline-flex;align-items:center;color:var(--info-text);min-width:0}",
  ".direction>summary{display:inline-flex;align-items:center;gap:var(--space-2);min-height:40px;box-sizing:border-box;padding:var(--space-2) var(--space-8);border:1px solid var(--divider);border-radius:var(--radius-control);background:var(--surface);color:var(--info-text);font-weight:var(--weight-semibold);list-style:none;cursor:pointer}",
  ".direction>summary::-webkit-details-marker{display:none}",
  ".direction>summary:hover{border-color:var(--accent)}",
  ".direction>summary:focus-visible{outline:3px solid var(--focus);outline-offset:2px}",
  ".direction-arrow{width:16px;height:16px;flex:none}",
  ".direction[data-sort-direction=descending] .direction-arrow{transform:scaleY(-1)}",
  ".direction .caret{position:absolute;right:var(--space-2);width:15px;height:15px;pointer-events:none}",
  ".direction-options{position:absolute;top:calc(100% + var(--space-1));left:var(--space-0);z-index:2;display:flex;flex-direction:column;min-width:100%;padding:var(--space-1);background:var(--surface);border:1px solid var(--control-border);border-radius:var(--radius-control);box-shadow:0 6px 18px rgba(19,34,84,.16)}",
  ".direction-option{display:block;padding:var(--space-2) var(--space-3);border-radius:var(--radius-control);color:var(--text);text-decoration:none;font-weight:var(--weight-semibold);white-space:nowrap}",
  ".direction-option:hover{background:var(--surface-muted);color:var(--accent)}",
  ".direction-option:focus-visible{outline:3px solid var(--focus);outline-offset:-2px}",
  ".direction-option[data-selected]{color:var(--accent)}",
  // The history table's heading strip is visually clipped at every width: its
  // semantic headings stay in the document and keep every column association,
  // while the rows follow the expanded summary directly. The task table clips
  // its own headings only at phone width.
  ".tasks-history-table thead{position:absolute;width:1px;height:1px;margin:-1px;padding:0;overflow:hidden;clip:rect(0 0 0 0);clip-path:inset(50%);white-space:nowrap;border:0}",
  // Phone width: the label and the direction picker share one row above the
  // three segmented field choices.
  "@media (max-width:560px){" +
    ".sort-tools{display:grid;grid-template-columns:minmax(0,1fr) auto;align-items:center;gap:var(--space-1) var(--space-2);padding:var(--space-1) var(--space-3) var(--space-3);border-bottom:1px solid var(--divider)}" +
    ".field-set{grid-column:1/-1;display:grid;grid-template-columns:minmax(0,1fr) minmax(0,1.35fr) minmax(0,1fr);gap:var(--space-1)}" +
    ".sort-field{padding:var(--space-2) var(--space-1);gap:6px;min-height:40px;overflow-wrap:anywhere;white-space:normal}" +
    ".direction>summary{border-color:transparent;padding-right:var(--space-6)}" +
    ".direction .caret{right:var(--space-0)}" +
    ".tasks-table thead{position:absolute;width:1px;height:1px;margin:-1px;padding:0;overflow:hidden;clip:rect(0 0 0 0);clip-path:inset(50%);white-space:nowrap;border:0}" +
    ".tasks-table thead>tr{display:block}" +
    "}",
  "@media (max-width:350px){.sort-field .ico{display:none}}",
  "@media (forced-colors:active){.sort-field[aria-current]{border:2px solid Highlight}}",
  // Phone width: the heading and its bounded artwork share one row, so the
  // text can wrap in place while the illustration keeps its own proportional
  // column, and the composed document's own vertical insets shrink around it.
  // The same block keeps one labelled sort group above the cards, then one card
  // per record whose linked title and written status share its first line and
  // whose Owner, Due date and Client follow, each with its own visible label.
  "@media (max-width:560px){" +
    "main{padding-top:var(--space-1)}" +
    ".hero{grid-template-columns:minmax(0,1fr) minmax(0,7.5rem);gap:var(--space-2) var(--space-3);min-height:0;padding:var(--space-1) var(--space-3)}" +
    ".hero h1{margin-bottom:var(--space-0)}" +
    ".hero .count{font-size:var(--size-xs)}" +
    ".view-art{max-height:none}" +
    ".toolbar{gap:var(--space-2);margin:var(--space-1) var(--space-0) var(--space-1)}" +
    ".views{padding:var(--space-0) var(--space-1)}" +
    ".view-choice span{padding:var(--space-1) var(--space-2);min-height:var(--space-8)}" +
    ".toolbar-action{padding:var(--space-0)}" +
    ".toolbar-divider{display:none}" +
    ".toolbar-switch{order:3;flex:1 1 100%}" +
    // The board's own bar would otherwise keep its board padding and phone
    // alignment after this sheet; the composed document sets it compact here.
    "[data-panel=task-board] [data-board-header]{padding:var(--space-1) var(--space-3);margin:var(--space-1) var(--space-0);align-items:center}" +
    ".tasks-table{display:block;min-width:0;width:100%;max-width:100%}" +
    ".tasks-table thead,.tasks-table tbody{display:block}" +
    ".tasks-table tbody{display:block}" +
    ".tasks-table tbody tr{display:grid;grid-template-columns:minmax(0,1fr) auto;grid-auto-flow:row;align-items:start;column-gap:var(--space-2);row-gap:var(--space-1);padding:var(--space-3);border-bottom:1px solid var(--divider)}" +
    ".tasks-table td,.tasks-table td:first-child{display:block;padding:var(--space-0);min-width:0;overflow-wrap:anywhere}" +
    ".tasks-table td.cell-title{grid-column:1;grid-row:1}" +
    ".tasks-table td.cell-status{grid-column:2;grid-row:1;align-self:start;justify-self:end}" +
    ".tasks-table td.cell-owner{grid-column:1/-1;grid-row:2}" +
    ".tasks-table td.cell-due{grid-column:1/-1;grid-row:3}" +
    ".tasks-table td.cell-client{grid-column:1/-1;grid-row:4}" +
    ".tasks-table td.cell-owner,.tasks-table td.cell-due,.tasks-table td.cell-client{display:flex;flex-wrap:wrap;justify-content:space-between;align-items:baseline;gap:var(--space-1) var(--space-2);padding:var(--space-1) var(--space-0)}" +
    ".phone-label{display:inline;color:var(--muted);font-size:var(--size-xs);flex:0 0 auto}" +
    // The symbol stays visible on a phone: a compact 21 px tile holding 17 px
    // artwork, so the shape beside the linked title still differs by status.
    ".task-glyph{display:inline-flex;width:21px;height:21px;margin-right:6px;border-radius:6px}" +
    ".task-glyph .ico{width:17px;height:17px}" +
    "}",
].join("");
