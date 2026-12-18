/**
 * Reading a rendered board the way an operator meets it: one `GET` document,
 * read once, exposing the scope picker, the lanes in the order they are drawn,
 * the cards inside each lane and the movement form inside each card.
 *
 * Every part a test names carries its own hook, written where it is rendered
 * (`src/kanban-pages.ts`): the toolbar, a lane with its status kind, a card with
 * its escaped task id, the face and the facts on it, the `Task options`
 * disclosure with its named fields, and the move form. Nothing here infers a
 * part from a class name, an exact tag or a page position, so a restyle reads
 * the same and a lost part fails the assertion that wanted it.
 *
 * Every lookup is scoped: a card is found inside its lane, a move form inside
 * its own card's disclosure, and a missing scope stays empty rather than
 * falling back to a similar-looking control elsewhere on the page.
 */
import assert from "node:assert/strict";
import { attrOf, glyphIn, Page, readDisclosure, visibleText, type Disclosure, type PageElement } from "./page-reader.ts";
import type { Locator } from "playwright-core";
import { readHistoryPeriodsIn, readHistorySwitch, type HistoryPeriodReading, type HistorySwitchReading } from "./history-page.ts";
import {
  computedPixel,
  computedStyle,
  computedTokens,
  LAYOUT_EPSILON,
  renderedBox,
  restingStyle,
  swapLinkAndVisited,
  usedTracks,
  type BrowserFixture,
  type BrowserPage,
  type PageOptions,
  type PageSource,
} from "./browser-styles.ts";

/** One card's move form, as a browser would show and submit it. */
export interface MoveForm {
  readonly method: string;
  readonly action: string;
  /** Every hidden control the form carries, by name, decoded. */
  readonly hidden: ReadonlyMap<string, string>;
  /** The label the status select is associated with, such as `Move to`. */
  readonly label: string;
  /** Every offered status, in order, as a value and a label. */
  readonly options: readonly { readonly value: string; readonly label: string }[];
  /** The option the select shows as chosen, or "". */
  readonly selected: string;
  /** The submit button's visible text, or "". */
  readonly submit: string;
  /** The id the form's `aria-labelledby` points at, decoded, or "". */
  readonly labelledby: string;
}

/** One card: its face, its disclosed facts and its own move form. */
export interface BoardCard {
  /** The stored task id, decoded. */
  readonly id: string;
  /** The title's own words, decoded, as the face prints them. */
  readonly title: string;
  /** The destination the title links to. */
  readonly href: string;
  /** The id the card's own title element carries, decoded, or "". */
  readonly titleId: string;
  /** The plain priority words on the face. */
  readonly priority: string;
  /**
   * The named glyph drawn beside the priority words, read from the mark the
   * renderer puts around the graphic it emitted inside the card's own marked
   * priority field, such as `flag` for Normal and `low` for Low. A card that
   * draws the wrong glyph names it here, so a word-only comparison cannot pass.
   */
  readonly priorityGlyph: string;
  /** The linked client's own words on the closed face, or "" when none. */
  readonly client: string;
  /** The client link's destination on the closed face, or "". */
  readonly clientHref: string;
  /** The stored owner on the face, or "" when the face shows none. */
  readonly owner: string;
  /** The readable date on the face, or "" when the task is not dated. */
  readonly date: string;
  /** The machine-readable day of the face date, or "". */
  readonly day: string;
  /** The attention badge's words on the face, or "". */
  readonly attention: string;
  /**
   * The tone the face's attention badge carries, read from the same badge the
   * words come from, or "" when the dated task earns none.
   */
  readonly attentionTone: string;
  /**
   * The `Due date` fact's own badge inside `Task options`: its words and the
   * tone it carries, so the face and the disclosure are compared as one pair.
   */
  readonly disclosedDue: { readonly label: string; readonly tone: string };
  /**
   * Every badge on the closed face, in document order: its words and tone. A
   * face carries only the task's own deadline badge and no workflow chip, so a
   * redundant status chip on the face shows up here.
   */
  readonly faceBadges: readonly { readonly label: string; readonly tone: string }[];
  /** The `Task options` disclosure: its summary text and open state. */
  readonly options: Disclosure | undefined;
  /** The disclosed ancestry and missing facts, by their marked names. */
  readonly facts: ReadonlyMap<string, string>;
  /**
   * The destination each disclosed fact links to, by its marked name, or ""
   * when that fact is plain text or a missing record. The ancestry sits in the
   * disclosure, so its three links are read there and never on the face.
   */
  readonly factLinks: ReadonlyMap<string, string>;
  /** The move form in this card's own disclosure, or undefined. */
  readonly move: MoveForm | undefined;
  /** True when the card marks exactly one face and exactly one options disclosure. */
  readonly oneFaceAndOneDisclosure: boolean;
  /** Every destination linked inside the card's closed face, in document order. */
  readonly faceHrefs: readonly string[];
  /** The controls the closed face carries: a face holds none of them. */
  readonly faceControls: {
    readonly selects: number;
    readonly forms: number;
    readonly factTables: number;
  };
  /** True when the priority and options row is read before the face it opens onto. */
  readonly toolsBeforeFace: boolean;
  /**
   * The card's own list-item semantics, read from the elements around it rather
   * than from its markup: a card is a list item inside a list inside its lane,
   * so a card drawn outside a list, or one whose lane grouping is lost, fails
   * the assertion that names it.
   */
  readonly listItem: {
    /** The card's own tag, such as `li`. */
    readonly tag: string;
    /** True when the card sits directly inside a list element. */
    readonly insideList: boolean;
    /** The tag of the list holding the card, such as `ul`, or "" when none holds it. */
    readonly listTag: string;
    /** The status kind of the lane the card is grouped in, or "" when no lane groups it. */
    readonly lane: string;
  };
  /** The status badge the card's own tools row states, with its tone. */
  readonly status: { readonly label: string; readonly tone: string };
  /** The completion line a finished card states, with its wording and stored day. */
  readonly finished: { readonly text: string; readonly day: string };
  /** The card's own raw markup, for the escaping checks that read the bytes emitted. */
  readonly outer: string;
  /** The face's own raw markup, so a test can check what the closed face carries. */
  readonly faceOuter: string;
}

/** One lane: its status kind, its heading, its displayed count and its cards. */
export interface BoardLane {
  /** The lane's status value, such as `in_progress`. */
  readonly kind: string;
  /** The heading's words with the count left out, such as `In progress`. */
  readonly name: string;
  /** The number the heading displays. */
  readonly count: number;
  readonly cards: readonly BoardCard[];
  /** The lane's own raw markup. */
  readonly outer: string;
}

/** One read board page. */
export interface KanbanPage {
  readonly page: Page;
  /** The supplied page heading's own words, such as `Kanban`. */
  readonly heading: string;
  /** The counted summary beside it, such as `6 tasks across 2 clients`. */
  readonly summary: string;
  /** The board header's own title, such as `Task board`. */
  readonly boardHeading: string;
  /** The archived scope's restore sentence, or "" on an active board. */
  readonly restore: string;
  /** The picker's summary text, such as `Scope: Project · Pricing`. */
  readonly picker: string;
  /** True when the picker is open on arrival. */
  readonly pickerOpen: boolean;
  /** The navigation's own accessible name, such as `Board scopes`, or "". */
  readonly navigationLabel: string;
  /**
   * The navigation's groups, in document order: each heading a person reads and
   * the scope links under it, with their words, destinations and current mark.
   */
  readonly groups: readonly {
    readonly heading: string;
    readonly links: readonly { readonly label: string; readonly href: string; readonly current: boolean }[];
  }[];
  /** Every scope link in navigation order, flattened out of its groups. */
  readonly scopes: readonly { readonly label: string; readonly href: string; readonly current: boolean }[];
  /** The scope-wide `Add task` destination from the toolbar, or "". */
  readonly addTask: string;
  /** The `Add task` link's own visible words, or "". */
  readonly addTaskLabel: string;
  /** True when the creation action sits inside the page's own introduction. */
  readonly addTaskInIntroduction: boolean;
  /** Every destination linked inside the introduction, in document order. */
  readonly introHrefs: readonly string[];
  /** The lanes, in document order. */
  readonly lanes: readonly BoardLane[];
  /** The counted history switch the board header carries, or undefined. */
  readonly showDone: HistorySwitchReading | undefined;
  /** The finished-history periods the board reveals, each with its own cards. */
  readonly historyPeriods: readonly BoardHistoryPeriod[];
}

/** One revealed history period: its summary and the cards it holds. */
export interface BoardHistoryPeriod {
  readonly period: string;
  readonly kind: string;
  readonly count: string;
  readonly summary: string;
  readonly open: boolean;
  readonly cards: readonly BoardCard[];
}

/** The five facts one card's disclosure prints, in the order it prints them. */
const FACT_NAMES = ["client", "engagement", "project", "owner", "due-date"] as const;

/** The disclosure element a card carries, found inside that card only. */
function optionsElement(page: Page, card: PageElement): PageElement | undefined {
  return page.within(card, "data-disclosure").find((one) => attrOf(one, "data-disclosure") === "options");
}

/** The one element carrying a marked field inside a scope. */
function fieldElement(page: Page, scope: PageElement | undefined, name: string): PageElement | undefined {
  return page.within(scope, "data-field").find((one) => attrOf(one, "data-field") === name);
}

/**
 * The label the status select is associated with: the one whose `for` names the
 * select's own id, or the one wrapping it when no `for` points at it. Another
 * label in the form is not the select's, so it is never read as its label.
 */
function labelOfSelect(page: Page, form: PageElement, select: PageElement | undefined): string {
  if (select === undefined) return "";
  const wanted = attrOf(select, "id");
  const labels = page.descendants(form).filter((element) => element.tag === "label");
  const named = wanted === "" ? undefined : labels.find((element) => attrOf(element, "for") === wanted);
  const wrapping = labels.find((element) => page.descendants(element).includes(select));
  return visibleText(named ?? wrapping);
}

/** Read one card's move form: its method, action, hidden controls, label and select. */
function moveFormOf(page: Page, form: PageElement): MoveForm {
  const hidden = new Map<string, string>();
  const options: { value: string; label: string }[] = [];
  let selected = "";
  let submit = "";
  let select: PageElement | undefined;
  for (const element of page.descendants(form)) {
    if (element.tag === "input" && attrOf(element, "type") === "hidden") {
      hidden.set(attrOf(element, "name"), attrOf(element, "value"));
    }
    if (element.tag === "select") {
      select = element;
      for (const option of page.descendants(element).filter((child) => child.tag === "option")) {
        options.push({ value: attrOf(option, "value"), label: visibleText(option) });
        if (option.attrs.some((entry) => entry.name === "selected")) selected = attrOf(option, "value");
      }
    }
    if (element.tag === "button" && attrOf(element, "type") === "submit") submit = visibleText(element);
  }
  // A browser submits the first option when none is marked chosen.
  if (selected === "" && options.length > 0) selected = options[0].value;
  return {
    method: attrOf(form, "method").toLowerCase(),
    action: attrOf(form, "action"),
    hidden,
    label: labelOfSelect(page, form, select),
    options,
    selected,
    submit,
    labelledby: attrOf(form, "aria-labelledby"),
  };
}

/**
 * One badge as a person meets it: the words it prints and the semantic tone it
 * carries on that same element, read through the shared `data-tone` hook.
 */
function badgeOf(page: Page, scope: PageElement | undefined): { label: string; tone: string } {
  const marker = page.within(scope, "data-tone")[0];
  return { label: visibleText(marker), tone: attrOf(marker, "data-tone") };
}

/** Read one card's face and its disclosed options. */
function cardOf(page: Page, element: PageElement): BoardCard {
  // A card's face is the element the card itself marks; a card that loses it
  // reads as no title, no client and no date rather than answering with the
  // whole card, so a lost face fails the assertion that named it.
  const faces = page
    .within(element, "data-field")
    .filter((one) => attrOf(one, "data-field") === "face");
  const face = faces.length === 1 ? faces[0] : undefined;
  const title = fieldElement(page, face, "title");
  const anchor = page.links(title)[0];
  const options = optionsElement(page, element);
  // Only this card's own movement form counts: another card's form in another
  // disclosure is not this card's, so a missing one stays missing.
  const form =
    options === undefined
      ? undefined
      : page.within(options, "data-form").find((one) => attrOf(one, "data-form") === "move");
  const facts = new Map<string, string>();
  const factLinks = new Map<string, string>();
  for (const field of page.within(options, "data-field")) {
    // The panel's five labelled facts, and nothing else the panel marks.
    if (!(FACT_NAMES as readonly string[]).includes(attrOf(field, "data-field"))) continue;
    facts.set(attrOf(field, "data-field"), visibleText(field));
    factLinks.set(attrOf(field, "data-field"), page.links(field)[0]?.href ?? "");
  }
  return {
    id: attrOf(element, "data-record-id"),
    title: visibleText(title),
    href: anchor?.href ?? "",
    titleId: attrOf(title, "id"),
    priority: visibleText(fieldElement(page, element, "priority")),
    priorityGlyph: glyphIn(fieldElement(page, element, "priority")),
    client: visibleText(fieldElement(page, face, "client")),
    clientHref: page.links(fieldElement(page, face, "client"))[0]?.href ?? "",
    owner: visibleText(fieldElement(page, face, "owner-name")),
    date: visibleText(fieldElement(page, face, "date")),
    day: attrOf(page.descendants(fieldElement(page, face, "date")).find((one) => one.tag === "time"), "datetime"),
    attention: visibleText(page.within(fieldElement(page, face, "date"), "data-tone")[0]),
    attentionTone: attrOf(page.within(fieldElement(page, face, "date"), "data-tone")[0], "data-tone"),
    disclosedDue: badgeOf(page, fieldElement(page, options, "due-date")),
    faceBadges: page
      .within(face, "data-tone")
      .map((one) => ({ label: visibleText(one), tone: attrOf(one, "data-tone") })),
    options: readDisclosure(page, options),
    facts,
    factLinks,
    move: form === undefined ? undefined : moveFormOf(page, form),
    // One face and one disclosure per card, counted rather than assumed: a
    // duplicate disclosure or a second face fails the count.
    faceHrefs: page.links(face).map((anchor) => anchor.href ?? ""),
    faceControls: {
      selects: page.descendants(face).filter((one) => one.tag === "select").length,
      forms: page.descendants(face).filter((one) => one.tag === "form").length,
      factTables: page.descendants(face).filter((one) => one.tag === "dl").length,
    },
    status: statusOf(page, element),
    finished: finishedOf(page, face),
    toolsBeforeFace:
      options !== undefined &&
      face !== undefined &&
      page.elements.indexOf(options) < page.elements.indexOf(face),
    listItem: listItemOf(element),
    oneFaceAndOneDisclosure:
      faces.length === 1 &&
      page
        .within(element, "data-disclosure")
        .filter((one) => attrOf(one, "data-disclosure") === "options").length === 1,
    outer: element.outer,
    faceOuter: face?.outer ?? "",
  };
}

/** The status badge a card states in its own tools row, with its tone. */
function statusOf(page: Page, element: PageElement): { label: string; tone: string } {
  const badge = page
    .within(element, "data-field")
    .find((one) => attrOf(one, "data-field") === "status");
  if (badge === undefined) return { label: "", tone: "" };
  const tone = page.within(badge, "data-tone")[0] ?? badge;
  return { label: visibleText(badge), tone: attrOf(tone, "data-tone") };
}

/** One finished card's completion line: its wording and stored day. */
function finishedOf(page: Page, face: PageElement | undefined): { text: string; day: string } {
  const line = fieldElement(page, face, "finished");
  if (line === undefined) return { text: "", day: "" };
  const time = page.descendants(line).find((one) => one.tag === "time");
  return { text: visibleText(line), day: attrOf(time, "datetime") };
}

/** One card's identity, grouping and list-item semantics, as a browser nests it. */
function listItemOf(element: PageElement): BoardCard["listItem"] {
  const parent = element.ancestors[element.ancestors.length - 1];
  const lane = element.ancestors.find((one) => attrOf(one, "data-lane") !== "");
  return {
    tag: element.tag,
    insideList: parent !== undefined && (parent.tag === "ul" || parent.tag === "ol"),
    listTag: parent !== undefined && (parent.tag === "ul" || parent.tag === "ol") ? parent.tag : "",
    lane: attrOf(lane, "data-lane"),
  };
}

/**
 * The board a person reads as a laid-out group: the `Board` panel's own group on
 * a composed Tasks document, with a main-scoped fallback for a standalone board.
 * Every geometry and colour reading below starts here, so a lane or card from
 * the hidden List panel can never answer for the board.
 */
export function kanbanBoardOf(view: BrowserPage): Locator {
  return view.locator('[data-panel="task-board"] [role="group"][aria-label="Kanban board"]')
    .or(view.locator('main [role="group"][aria-label="Kanban board"]'))
    .first();
}

/** One lane inside the board group, found by its status kind. */
export function boardLaneOf(view: BrowserPage, kind: string): Locator {
  return kanbanBoardOf(view).locator(`[data-lane="${kind}"]`).first();
}

/** One card inside its lane, found by the stored task id. */
export function boardCardOf(view: BrowserPage, lane: string, taskId: string): Locator {
  return boardLaneOf(view, lane).locator(`[data-record-id="${taskId}"]`).first();
}

/**
 * The Board panel's own history region, holding the revealed finished periods,
 * with a main-scoped fallback for a standalone board.
 */
export function boardHistoryOf(view: BrowserPage): Locator {
  return view
    .locator('[data-panel="task-board"] [data-board-history]')
    .or(view.locator('main [data-board-history]'))
    .first();
}

/** One revealed history period inside the board history, found by its period key. */
export function boardHistoryPeriodOf(view: BrowserPage, period: string): Locator {
  return boardHistoryOf(view).locator(`[data-history-period="${period}"]`).first();
}

/** One card inside a revealed history period, found by the stored task id. */
export function boardHistoryCardOf(view: BrowserPage, period: string, taskId: string): Locator {
  return boardHistoryPeriodOf(view, period).locator(`[data-record-id="${taskId}"]`).first();
}

/** The list of finished cards one revealed period draws, which shares the board's grid. */
export function boardHistoryRowsOf(view: BrowserPage, period: string): Locator {
  return boardHistoryPeriodOf(view, period).locator("ul").first();
}

/** The number of used grid tracks one revealed period draws its cards on. */
export async function historyRowsTracksIn(view: BrowserPage, period: string): Promise<number[]> {
  const rows = boardHistoryRowsOf(view, period);
  const css = await computedStyle(rows, ["grid-template-columns"]);
  return usedTracks(css["grid-template-columns"] ?? "", `${period} history rows`);
}

/**
 * One single finished card's horizontal layout, as its period lays it out: the
 * title and client stacked in the first column, the owner beside them in the
 * second, the finish line above the due line in the third and the priority,
 * Done badge and options tools in the last.
 */
export interface HistoryRowLayout {
  /** True when the title and the client sit in one column, the client below. */
  readonly titleAndClientStacked: boolean;
  /** True when the owner sits right of title and client and left of the dates. */
  readonly ownerBesideTitle: boolean;
  /** True when the finish line and its due line share one column, finish above. */
  readonly finishAboveDue: boolean;
  /** True when the priority, Done badge and options tools sit in their own last column. */
  readonly toolsInOwnColumn: boolean;
  /** The tools' own priority wording, status badge and options summary, in order. */
  readonly toolTexts: readonly string[];
  /** True when every one of those tools is rendered inside the row. */
  readonly toolsShown: boolean;
}

/** Read one revealed finished card's horizontal per-period layout live. */
export async function historyRowLayoutOf(
  view: BrowserPage,
  period: string,
  taskId: string,
): Promise<HistoryRowLayout> {
  const card = boardHistoryCardOf(view, period, taskId);
  const what = `${taskId} finished row`;
  const title = card.locator('[data-field="title"]').first();
  const client = card.locator('[data-field="face"] [data-field="client"]').first();
  const owner = card.locator('[data-field="face"] [data-field="owner"]').first();
  const finished = card.locator('[data-field="finished"]').first();
  const due = card.locator('[data-field="date"]').first();
  const tools = card.locator('[data-field="tools"]').first();
  const [titleBox, clientBox, ownerBox, finishedBox, dueBox, toolsBox] = await Promise.all([
    renderedBox(title, `${what} title`),
    renderedBox(client, `${what} client`),
    renderedBox(owner, `${what} owner`),
    renderedBox(finished, `${what} finished`),
    renderedBox(due, `${what} due`),
    renderedBox(tools, `${what} tools`),
  ]);
  const priority = tools.locator('[data-field="priority"]').first();
  const status = tools.locator('[data-field="status"]').first();
  const options = tools.locator('[data-disclosure="options"] summary').first();
  const toolTexts = [
    (await priority.innerText()).trim(),
    (await status.innerText()).trim(),
    (await options.innerText()).trim(),
  ];
  const toolsShown =
    (await priority.isVisible()) && (await status.isVisible()) && (await options.isVisible());
  const leftAligned = (a: number, b: number): boolean => Math.abs(a - b) <= LAYOUT_EPSILON;
  return {
    titleAndClientStacked: leftAligned(titleBox.left, clientBox.left) && clientBox.top >= titleBox.bottom - LAYOUT_EPSILON,
    ownerBesideTitle: ownerBox.left >= titleBox.right - LAYOUT_EPSILON && ownerBox.left < finishedBox.left,
    finishAboveDue: leftAligned(finishedBox.left, dueBox.left) && dueBox.top >= finishedBox.bottom - LAYOUT_EPSILON,
    toolsInOwnColumn: toolsBox.left >= dueBox.right - LAYOUT_EPSILON && toolsBox.top <= titleBox.bottom,
    toolTexts,
    toolsShown,
  };
}

/** The number of used grid tracks the board itself draws at the live width. */
export async function boardTracksIn(view: BrowserPage, what: string): Promise<number[]> {
  const board = kanbanBoardOf(view);
  const css = await computedStyle(board, ["grid-template-columns"]);
  return usedTracks(css["grid-template-columns"] ?? "", `${what} board columns`);
}

/** One lane heading as a person scans it: dot, words and tally at one edge. */
export interface LaneHeadingReading {
  /** True when the heading's dot, words and tally sit together at its leading edge. */
  readonly atLeadingEdge: boolean;
  /** The ink the heading's own status words paint. */
  readonly nameInk: string;
  /** The ink the tally beside those words paints. */
  readonly countInk: string;
  /** The colour the heading's visible decorative dot paints. */
  readonly dotInk: string;
}

/** Read one lane's heading grouping, inks and dot colour live. */
export async function laneHeadingOf(view: BrowserPage, kind: string): Promise<LaneHeadingReading> {
  const lane = boardLaneOf(view, kind);
  const header = lane.locator("header").first();
  const dot = header.locator("h2 i").first();
  const name = header.locator('[data-field="lane-name"]').first();
  const count = header.locator('[data-field="lane-count"]').first();
  const what = `${kind} lane heading`;
  const [headerBox, dotBox, nameBox, countBox] = await Promise.all([
    renderedBox(header, `${what} header`),
    renderedBox(dot, `${what} dot`),
    renderedBox(name, `${what} name`),
    renderedBox(count, `${what} count`),
  ]);
  const css = await computedStyle(header, ["column-gap", "justify-content", "padding-left"]);
  const gap = computedPixel(css["column-gap"] ?? "0px", `${what} gap`);
  const leading = headerBox.left + computedPixel(css["padding-left"] ?? "0px", `${what} padding-left`);
  const inner = await computedStyle(header.locator("h2").first(), ["column-gap"]);
  const innerGap = computedPixel(inner["column-gap"] ?? "0px", `${what} inner gap`);
  const dotInk = (await computedStyle(dot, ["background-color"]))["background-color"] ?? "";
  const nameInk = (await computedStyle(name, ["color"]))["color"] ?? "";
  const countInk = (await computedStyle(count, ["color"]))["color"] ?? "";
  const dotGap = nameBox.left - dotBox.right;
  const tallyGap = countBox.left - nameBox.right;
  const atLeadingEdge =
    css["justify-content"] !== "space-between" &&
    Math.abs(dotBox.left - leading) <= LAYOUT_EPSILON &&
    Math.abs(dotGap - innerGap) <= LAYOUT_EPSILON &&
    Math.abs(tallyGap - gap) <= LAYOUT_EPSILON &&
    countBox.right <= headerBox.right + LAYOUT_EPSILON &&
    dotBox.bottom <= nameBox.bottom + LAYOUT_EPSILON;
  return { atLeadingEdge, nameInk, countInk, dotInk };
}

/** Read linked card titles' inks on a disposable page whose link states are swapped. */
export async function visitedTitleInks(
  fixture: BrowserFixture,
  source: PageSource,
  options: PageOptions,
  cards: readonly { readonly lane: string; readonly id: string }[],
): Promise<ReadonlyMap<string, string>> {
  return await fixture.withPage(source, options, async (page) => {
    await swapLinkAndVisited(page);
    const inks = new Map<string, string>();
    for (const card of cards) {
      const anchor = boardCardOf(page, card.lane, card.id)
        .locator('[data-field="face"] [data-field="title"] a')
        .first();
      inks.set(card.id, (await restingStyle(page, anchor, ["color"]))["color"] ?? "");
    }
    return inks;
  });
}

/** One card's disclosed panel as the browser lays it out when opened natively. */
export interface CardLayout {
  /** True when opening the disclosure leaves the card's own height unchanged. */
  readonly cardKeepsHeight: boolean;
  /** True when opening the disclosure leaves its lane's height unchanged. */
  readonly laneKeepsHeight: boolean;
  /** The visible panel's rendered width, and its trigger's width. */
  readonly panelWidth: number;
  readonly triggerWidth: number;
  /** Every labelled fact the panel prints, in its own order. */
  readonly factLabels: readonly string[];
  /** The visible values beside those labels, in the same order. */
  readonly factValues: readonly string[];
  /** True when the panel shows one status select and one submit control. */
  readonly oneSelectAndSubmit: boolean;
  /** True when the open summary shows its own close control. */
  readonly closeShown: boolean;
}

/**
 * Open one card's native `Task options` disclosure by clicking its summary and
 * measure what the reader gets: the card and its lane keep their closed heights,
 * the visible panel states its own width beside its trigger, and the five facts
 * with one status selector and one submit are reachable. The disclosure is
 * closed again before returning, so the next card is measured from rest.
 */
export async function cardLayoutOf(
  view: BrowserPage,
  laneKind: string,
  taskId: string,
): Promise<CardLayout> {
  return await cardLayoutIn(
    boardCardOf(view, laneKind, taskId),
    boardLaneOf(view, laneKind),
    taskId,
  );
}

/**
 * One revealed finished card's disclosed panel as the browser lays it out when
 * opened natively: the same five facts, one select and one submit as a lane
 * card, measured against the period that holds it in place of a lane.
 */
export async function historyCardLayoutOf(
  view: BrowserPage,
  period: string,
  taskId: string,
): Promise<CardLayout> {
  return await cardLayoutIn(
    boardHistoryCardOf(view, period, taskId),
    boardHistoryPeriodOf(view, period),
    taskId,
  );
}

/** Measure one card's native options disclosure against the container holding it. */
async function cardLayoutIn(card: Locator, lane: Locator, taskId: string): Promise<CardLayout> {
  const details = card.locator('details[data-disclosure="options"]').first();
  const summary = details.locator("summary").first();
  const what = `${taskId} options`;
  assert.equal(await details.evaluate((element) => (element as HTMLDetailsElement).open), false, `${what}: closed before the click`);
  const before = { card: await renderedBox(card, `${what} card`), lane: await renderedBox(lane, `${what} lane`) };
  await summary.click();
  try {
    assert.equal(await details.evaluate((element) => (element as HTMLDetailsElement).open), true, `${what}: opens on a native click`);
    const after = { card: await renderedBox(card, `${what} card open`), lane: await renderedBox(lane, `${what} lane open`) };
    const panel = details.locator('[data-options-panel]').first();
    const panelBox = await renderedBox(panel, `${what} panel`);
    const triggerBox = await borderedWidth(summary, `${what} trigger`);
    const facts = panel.locator("dl .fact");
    const rows = await facts.all();
    assert.equal(rows.length, 5, `${what}: the panel prints five labelled facts`);
    const labels = await facts.locator("dt").allInnerTexts();
    const values = await facts.locator("dd").allInnerTexts();
    assert.equal(labels.length, 5, `${what}: every fact carries its own label`);
    assert.equal(values.length, 5, `${what}: every fact carries its marked value`);
    const shown = await Promise.all(
      rows.map(async (row) =>
        (await row.locator("dt").first().isVisible()) && (await row.locator("dd").first().isVisible()),
      ),
    );
    const selectCount = await panel.locator("form[data-form='move'] select").count();
    const submitCount = await panel.locator("form[data-form='move'] button[type='submit']").count();
    const closeVisible = await details.locator("summary [data-close]").first().isVisible();
    const allVisible =
      (await panel.isVisible()) &&
      shown.every((one) => one) &&
      (await panel.locator("form[data-form='move'] select").first().isVisible()) &&
      (await panel.locator("form[data-form='move'] button[type='submit']").first().isVisible());
    return {
      cardKeepsHeight: Math.abs(after.card.height - before.card.height) <= LAYOUT_EPSILON,
      laneKeepsHeight: Math.abs(after.lane.height - before.lane.height) <= LAYOUT_EPSILON,
      panelWidth: panelBox.width,
      triggerWidth: triggerBox,
      factLabels: labels.map((one) => one.trim()),
      factValues: values.map((one) => one.trim()),
      oneSelectAndSubmit: allVisible && selectCount === 1 && submitCount === 1,
      closeShown: closeVisible,
    };
  } finally {
    if (await details.evaluate((element) => (element as HTMLDetailsElement).open)) {
      await summary.click();
    }
  }
}

/** One element's rendered border-box width. */
async function borderedWidth(locator: Locator, what: string): Promise<number> {
  return (await renderedBox(locator, what)).width;
}

/** Read one lane's four border edges live: widths and resolved colours. */
export async function laneBordersOf(
  view: BrowserPage,
  kind: string,
): Promise<{
  readonly topWidth: number;
  readonly topColor: string;
  /** The right edge's own resolved colour. */
  readonly sideColor: string;
  /** The left edge's own resolved colour, so both sides answer for themselves. */
  readonly leftColor: string;
}> {
  const lane = boardLaneOf(view, kind);
  const css = await computedStyle(lane, [
    "border-top-width",
    "border-top-color",
    "border-left-color",
    "border-right-color",
  ]);
  return {
    topWidth: computedPixel(css["border-top-width"] ?? "", `${kind} lane top edge`),
    topColor: css["border-top-color"] ?? "",
    sideColor: css["border-right-color"] ?? "",
    leftColor: css["border-left-color"] ?? "",
  };
}

/** The four resolved theme inks the board's own tones compare against. */
export async function boardTokens(
  view: BrowserPage,
): Promise<{
  readonly muted: string;
  readonly text: string;
  readonly info: string;
  readonly warning: string;
  readonly success: string;
  readonly divider: string;
}> {
  const tokens = await computedTokens(view, [
    "--muted",
    "--text",
    "--info-text",
    "--warning-text",
    "--success-text",
    "--divider",
  ]);
  const pick = (name: string): string => {
    const value = tokens.colors[name];
    assert.ok(value !== undefined, `the page resolves ${name}`);
    return value!;
  };
  return {
    muted: pick("--muted"),
    text: pick("--text"),
    info: pick("--info-text"),
    warning: pick("--warning-text"),
    success: pick("--success-text"),
    divider: pick("--divider"),
  };
}

/**
 * Read one lane: its separately marked name and count, its kind and its own
 * cards. The name is the status in words and the count its own numeric box, so
 * a lane that prints its number twice, or not at all, fails here.
 */
function laneOf(page: Page, element: PageElement): BoardLane {
  const name = visibleText(fieldElement(page, element, "lane-name"));
  const count = visibleText(fieldElement(page, element, "lane-count"));
  return {
    kind: attrOf(element, "data-lane"),
    name,
    count: /^\d+$/.test(count) ? Number(count) : Number.NaN,
    cards: page.within(element, "data-row").map((card) => cardOf(page, card)),
    outer: element.outer,
  };
}

/**
 * The boundary of the board a person reads: the Board panel of a composed Tasks
 * document when the page is one document with two panels, or the whole document
 * for a standalone board page. Reading inside this boundary is what keeps a
 * board's counts, cards and picker from ever counting the list panel's rows.
 */
export function boardScope(page: Page): PageElement | undefined {
  const panel = page.having("data-panel", "task-board")[0];
  return panel ?? page.elements.find((element) => element.tag === "main") ?? page.elements[0];
}

/** Read one rendered board page, scoped to its own board panel when it has one. */
export function readKanban(html: string): KanbanPage {
  const page = new Page(html);
  const scope = boardScope(page);
  // The heading, its counted summary and the scope's one creation control are
  // the introduction; the Task board title and the closed picker are its own
  // header. Each part is found where its own region renders it: the board's
  // introduction is the one carrying the page's own h1, so a board entry whose
  // action still sits in the List toolbar reads as no introduction action
  // rather than answering with a control from the other view.
  const intro =
    page.withAttr("data-board-intro").find((element) => page.descendants(element).some((one) => one.tag === "h1")) ??
    page.withAttr("data-board-intro")[0];
  const header =
    scope === undefined
      ? undefined
      : page.within(scope, "data-board-header")[0];
  const pickerElement =
    header === undefined ? undefined : page.within(header, "data-disclosure")[0];
  const picker = readDisclosure(page, pickerElement);
  const navigation =
    pickerElement === undefined
      ? undefined
      : page.descendants(pickerElement).find((element) => element.tag === "nav");
  // The List entry's toolbar holds its own creation action beside the switch;
  // on the Board entry that lookup finds the switch alone, so a Board action
  // left outside the introduction cannot pass as an introduction action.
  const toolbar = page.withAttr("data-tasks-toolbar")[0];
  const toolbarLinks = toolbar === undefined ? [] : page.links(toolbar);
  const introLinks = intro === undefined ? [] : page.links(intro);
  const addTaskLink =
    introLinks.find((anchor) => visibleText(anchor) === "Add task") ??
    toolbarLinks.find((anchor) => visibleText(anchor) === "Add task");
  const groups = navigation === undefined ? [] : groupsOf(page, navigation);
  return {
    page,
    heading: visibleText(page.descendants(intro).find((one) => one.tag === "h1")),
    summary: visibleText(fieldElement(page, intro ?? page.elements[0], "summary")),
    boardHeading: visibleText(fieldElement(page, header, "board-heading")),
    restore: visibleText(page.withAttr("data-field").find((one) => attrOf(one, "data-field") === "restore")),
    picker: picker?.summary ?? "",
    pickerOpen: picker?.open ?? false,
    navigationLabel: attrOf(navigation, "aria-label"),
    groups,
    scopes: groups.flatMap((group) => group.links),
    addTask: addTaskLink?.href ?? "",
    addTaskLabel: visibleText(addTaskLink),
    /** True when the creation action sits inside the page's own introduction. */
    addTaskInIntroduction: introLinks.some((anchor) => visibleText(anchor) === "Add task"),
    /** Every destination of the links inside the introduction, in order. */
    introHrefs: introLinks.map((anchor) => anchor.href ?? ""),
    // A board read from its own lane's fragment starts at the lane itself, so
    // the scope is included as well as its descendants.
    lanes: [...(scope !== undefined && attrOf(scope, "data-lane") !== "" ? [scope] : []), ...page.within(scope, "data-lane")]
      .map((element) => laneOf(page, element)),
    showDone:
      page.withAttr("data-history-switch").some((one) => attrOf(one, "data-history-switch") === "done")
        ? readHistorySwitch(page, "done", "board")
        : undefined,
    historyPeriods: readHistoryPeriodsIn(page, scope, (element) => cardOf(page, element)).map(
      (one: HistoryPeriodReading<BoardCard>): BoardHistoryPeriod => ({
        period: one.period,
        kind: one.kind,
        count: one.count,
        summary: one.summary,
        open: one.open,
        cards: one.rows,
      }),
    ),
  };
}

/**
 * The groups of the named scope navigation, in document order: each heading's
 * words with the scope links drawn under it. A navigation with no headings
 * reads as no groups, so a board that loses its headings fails here rather
 * than answering with a flat run of links.
 */
function groupsOf(
  page: Page,
  navigation: PageElement,
): { heading: string; links: { label: string; href: string; current: boolean }[] }[] {
  const groups: { heading: string; links: { label: string; href: string; current: boolean }[] }[] = [];
  let heading: string | undefined;
  let links: { label: string; href: string; current: boolean }[] = [];
  const close = () => {
    if (heading !== undefined) groups.push({ heading, links });
    heading = undefined;
    links = [];
  };
  for (const element of page.descendants(navigation)) {
    if (element.tag === "h3" || element.tag === "h2" || element.tag === "h4") {
      close();
      heading = visibleText(element);
      continue;
    }
    if (element.tag === "a") {
      if (heading === undefined) continue;
      links.push({
        label: visibleText(element),
        href: element.href ?? "",
        current: attrOf(element, "aria-current") === "page",
      });
    }
  }
  close();
  return groups;
}

/**
 * One card's move form as a browser submits it: its action and every control's
 * submitted value, the hidden controls as rendered and the chosen status.
 */
export function submittedValues(move: MoveForm): Record<string, string> {
  const values: Record<string, string> = {};
  for (const [name, value] of move.hidden) values[name] = value;
  values["status"] = move.selected;
  return values;
}

/** One lane by its status kind, or undefined when the board draws none. */
export function laneOfKind(board: KanbanPage, kind: string): BoardLane | undefined {
  return board.lanes.find((lane) => lane.kind === kind);
}

/** One lane by the heading words a person reads, or undefined. */
export function laneNamed(board: KanbanPage, name: string): BoardLane | undefined {
  return board.lanes.find((lane) => lane.name === name);
}

/** The task ids one lane displays, in board order; no lane shows no ids. */
export function laneTaskIds(board: KanbanPage, name: string): readonly string[] {
  return laneNamed(board, name)?.cards.map((card) => card.id) ?? [];
}

/** The displayed counts of the four lanes in board order. */
export function laneCounts(board: KanbanPage): number[] {
  return board.lanes.map((lane) => lane.count);
}

/** Every card the board displays, active lanes then revealed history. */
export function allCards(board: KanbanPage): readonly BoardCard[] {
  return [...board.lanes.flatMap((lane) => lane.cards), ...board.historyPeriods.flatMap((period) => period.cards)];
}

/** Every displayed card id, active lanes then revealed history. */
export function allCardIds(board: KanbanPage): readonly string[] {
  return allCards(board).map((card) => card.id);
}

/** One card by its stored id, inside any lane or revealed period, or undefined. */
export function cardOfId(board: KanbanPage, id: string): BoardCard | undefined {
  return allCards(board).find((card) => card.id === id);
}

/** One revealed history period by its key, such as `this-week` or `2026-11`. */
export function historyPeriodOf(board: KanbanPage, period: string): BoardHistoryPeriod | undefined {
  const found = board.historyPeriods.filter((one) => one.period === period);
  return found.length === 1 ? found[0] : undefined;
}

/** The lane a stored task id is displayed in, or "" when no lane shows it. */
export function laneOfTask(board: KanbanPage, id: string): string {
  return board.lanes.find((lane) => lane.cards.some((card) => card.id === id))?.kind ?? "";
}
